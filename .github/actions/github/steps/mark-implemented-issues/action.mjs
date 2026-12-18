/**
 * @fileoverview Move issues resolved by work that just landed on an
 * integration branch (`next`/`hotfixes`) or a dev working branch to the
 * branch's status label (`status: implemented`, or `status: implemented - dev`
 * on a dev-branch push).
 *
 * Why this exists: in the v4 staging-branch flow an issue's fix merges into
 * `next`/`hotfixes` long before it ships. close-resolved-issues closes the
 * issue once the release reaches the default branch; until then nothing on the
 * issue says the work is done, so it reads as still open and unstarted. This
 * action fills that gap at merge time: the issue stays OPEN (the release closes
 * it) but its status label moves to `status: implemented` — "built, not yet
 * shipped/verified", per data/github-labels.json. On a dev-trunk repo's `dev`
 * branch it moves to `status: implemented - dev` instead — "built, not yet on
 * the integration branch" — via reusable-mark-implemented-dev.yml.
 *
 * What it does:
 *   1. List every commit on `after` not yet on the base branch(es)
 *      (`base...after`, comma-separated bases intersected; every base is
 *      advisory and a no-common-ancestor base excludes nothing; when no base
 *      compares, the push's own `before..after` range is walked): the whole
 *      unreleased queue, so PRs whose own run was cancelled by a newer push
 *      are still covered (#519). The exclusion keeps a hotfix-release
 *      master→next sync, or a reset, from re-marking shipped work.
 *   2. Source PRs = the trailing `(#N)` on each commit subject in that range
 *      (the merge/squash commit GitHub writes per PR), falling back to the
 *      commit→PR association of the head commit when no subject carries one.
 *   3. Sweep each source PR's description, comments, and constituent commits
 *      for `Fixes/Closes/Resolves #N` keywords and `gh-broker:resolves:`
 *      markers (attributed to that PR), then every commit message in the range
 *      itself (covers direct pushes with no PR).
 *   4. For each referenced open issue: skip when it already carries the target
 *      label or is at a later lifecycle stage (`status: implemented`,
 *      `status: verified`); otherwise drop its other `status:` labels, add the
 *      target label, and comment with the resolving PR.
 *
 * Best-effort per issue: one issue's failure is logged and skipped.
 *
 * @module @cldmv/.github.github.steps.mark-implemented-issues
 */

import { api, paginate, parseRepo } from "../../api/_api/core.mjs";
import { getInput, setOutput } from "../../../common/common/core.mjs";
import {
	extractMergedPRRefs,
	extractResolvesMarkers,
	extractCloseKeywords,
	sourcePRTexts,
	pickReleasePR,
	listRangeCommits
} from "../close-resolved-issues/action.mjs";

const ZERO_SHA_RE = /^0+$/;
const STATUS_PREFIX = "status:";
const DEV_LABEL = "status: implemented - dev";

/**
 * The `status:` lifecycle ladder, per data/github-labels.json. `planLabelChange`
 * never moves an issue DOWN this ladder: it skips when the issue's current
 * status ranks at or above the target, so a next/hotfixes push still promotes
 * `status: implemented - dev` to `status: implemented`, while a later
 * dev-branch push cannot pull an issue back from `status: implemented` (or
 * `status: verified`) to `status: implemented - dev`. Exact matches only —
 * `"status: implemented - dev"` starts with `"status: implemented"` but is a
 * DIFFERENT, lower rung.
 */
const STATUS_RANK = new Map([
	["status: not started", 0],
	["status: in progress", 1],
	["status: implemented - dev", 2],
	["status: implemented", 3],
	["status: verified", 4]
]);

/**
 * Every `(#N)` PR ref on the subjects of `commits`, in first-seen order. Pure.
 * @public
 */
export function sourcePRsFromCommits(commits) {
	const found = new Set();
	for (const c of commits || []) {
		const subject = (c?.commit?.message || "").split("\n", 1)[0];
		for (const n of extractMergedPRRefs(subject)) found.add(n);
	}
	return [...found];
}

/**
 * From a commit's associated PRs, the one merged INTO `branch` (most recent
 * merge wins). Never the open `branch → master` release PR, which is also
 * associated with every commit on `branch`. Pure.
 * @public
 */
export function pickMergedInto(prs, branch) {
	return pickReleasePR((Array.isArray(prs) ? prs : []).filter((p) => p?.merged_at && p?.base?.ref === branch));
}

/**
 * Decide what to do with one issue's labels. Returns `{ skip, reason }` when
 * nothing should change, else `{ skip: false, remove }` — the other `status:`
 * labels to drop before adding `target`. Status is single-valued in the org
 * taxonomy, so every other `status:` label goes; the change never moves an
 * issue DOWN the lifecycle ladder (see STATUS_RANK): a status ranking at or
 * above the target is kept, so `status: implemented - dev` still promotes to
 * `status: implemented` but a later dev-branch push cannot pull an issue back
 * from `status: implemented` or `status: verified`. A target outside the
 * ladder is unaffected (behaves as before the rank guard existed). Pure.
 * @public
 */
export function planLabelChange(labels, target) {
	const names = (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
	const lower = (s) => s.toLowerCase();
	if (names.some((n) => lower(n) === lower(target))) return { skip: true, reason: `already labeled "${target}"` };
	// A target outside the ladder keeps the old protection: `status: verified`
	// was never downgraded before the rank guard existed and still is not.
	const targetRank = STATUS_RANK.get(lower(target)) ?? STATUS_RANK.get("status: verified");
	const later = names.find((n) => (STATUS_RANK.get(lower(n)) ?? -1) >= targetRank);
	if (later) return { skip: true, reason: `already "${lower(later)}"` };
	const remove = names.filter((n) => lower(n).startsWith(STATUS_PREFIX));
	return { skip: false, remove };
}

/**
 * The comment posted on a marked issue. Pure. The `status: implemented - dev`
 * variant says the work landed on the dev branch and still has to go through
 * `next`; the integration-branch variant says the issue closes when the work
 * ships to the default branch.
 * @public
 */
export function implementedComment({ label, source, branch }) {
	const by = typeof source === "number" ? `#${source}` : source ? `\`${String(source).slice(0, 7)}\`` : "a commit";
	if (label === DEV_LABEL) {
		return `Marked \`${label}\` — resolved by ${by}, merged into \`${branch}\`. The work has landed on \`${branch}\` and still has to go through \`next\` — this issue closes automatically when that release ships to the default branch.`;
	}
	return `Marked \`${label}\` — resolved by ${by}, merged into \`${branch}\`. This issue closes automatically when that work ships to the default branch.`;
}

/**
 * The one-line summary of how many unreleased commits the run found. When at
 * least one base branch compared, the commits are "not yet on" those bases.
 * When no base could be compared, the run walked the push's own range — the
 * commits ARE that range, so the line says so instead of the misleading
 * "not yet on this push's range". Pure.
 * @public
 */
export function commitsSummary({ count, branch, compared, pushed }) {
	const bases = Array.isArray(compared) ? compared : [];
	return bases.length
		? `📋 ${count} unreleased commit(s) on ${branch} not yet on ${bases.join(", ")} (this push: ${pushed}).`
		: `📋 ${count} commit(s) in this push's range (${pushed}); no base branch could be compared.`;
}

/**
 * The closing summary line. Skipped candidates (a pull request, a closed
 * issue, or an issue already at or above the target status) are counted and
 * listed, so a "Marked 0" that skipped everything doesn't read like a miss.
 * Errored candidates are counted and listed too — the ⚠️ log lines above
 * carry the details — so the line never implicitly claims completeness.
 * Pure.
 * @public
 */
export function markedSummary(marked, skipped, errored = []) {
	const markedList = (marked || []).map((n) => `#${n}`).join(", ") || "<none>";
	const skippedNote = (skipped || []).length
		? ` ${skipped.length} skipped (already at or above the target status, closed or a pull request): ${skipped.map((n) => `#${n}`).join(", ")}.`
		: "";
	const erroredNote = (errored || []).length
		? ` ${errored.length} errored — may be partly updated (see ⚠️ above): ${errored.map((n) => `#${n}`).join(", ")}.`
		: "";
	return `✅ Marked ${(marked || []).length} issue(s): ${markedList}.${skippedNote}${erroredNote}`;
}

/**
 * From one commit list per base branch, keep the commits present in EVERY
 * list (same sha in all of them): the commits on the head that no base
 * already contains. The first list fixes the order. With a single list this
 * is the identity — the pre-multi-base behavior. Pure.
 * @public
 */
export function exclusiveCommits(lists) {
	const kept = (lists || []).filter((l) => Array.isArray(l));
	if (kept.length === 0) return [];
	const [first, ...rest] = kept;
	if (rest.length === 0) return first;
	const otherSets = rest.map((list) => new Set(list.map((c) => c?.sha).filter(Boolean)));
	return first.filter((c) => c?.sha && otherSets.every((set) => set.has(c.sha)));
}

/**
 * Compare the head against every base branch, in order. Every base is
 * advisory except when it is the ONLY one: a failed compare is recorded as
 * `{ ok: false }` and skipped (a base with no common ancestor excludes
 * nothing — nothing on the head can already be on an unrelated branch), but a
 * lone base that fails throws, unchanged from the single-base contract the
 * `next`/`hotfixes` callers rely on. Pure apart from `fetchOne`.
 * @public
 */
export async function compareBases(bases, fetchOne) {
	const results = [];
	for (let i = 0; i < bases.length; i++) {
		try {
			results.push({ base: bases[i], ok: true, commits: await fetchOne(bases[i]) });
		} catch (err) {
			if (bases.length === 1) throw err;
			results.push({ base: bases[i], ok: false, commits: [] });
		}
	}
	return results;
}

/**
 * The commits a run should walk, given the per-base compare results and the
 * push's `before` sha. Every successfully compared base's ahead-list is
 * intersected (see {@link exclusiveCommits}); when NO base compares — an
 * unrelated `master`, no `next`, exactly the young dev-trunk case — the
 * push's own range (`before..after`) is used instead, so the feature still
 * works on its target audience; when `before` is missing or all zeros (new
 * branch, workflow_dispatch) there is no range and nothing is marked, which
 * the caller reports. Returns null for "nothing to mark". Pure apart from
 * `fetchOne`.
 * @public
 */
export async function selectCommits({ results, before, fetchOne }) {
	const okLists = (results || []).filter((r) => r?.ok).map((r) => r.commits);
	if (okLists.length > 0) return exclusiveCommits(okLists);
	if (before && !ZERO_SHA_RE.test(before)) return fetchOne(before);
	return null;
}

/** Add every number `extract(text)` finds to `map`, keeping the first source seen per issue. */
function collectInto(map, extract, text, source) {
	for (const n of extract(text)) {
		if (!map.has(n)) map.set(n, source);
	}
}

/** Create `name` in the repo when it's missing (org label sync may not have run yet). */
async function ensureLabel(name, color, ctx) {
	try {
		await api("GET", `/labels/${encodeURIComponent(name)}`, null, ctx);
	} catch (err) {
		if (!/-> 404:/.test(err.message)) throw err;
		console.log(`🏷️ Label "${name}" missing — creating it.`);
		await api("POST", "/labels", { name, color }, ctx);
	}
}

async function main() {
	const token = getInput("github-token", { required: true });
	const baseBranch = getInput("base-branch", { required: true });
	const label = getInput("label") || "status: implemented";
	const labelColor = getInput("label-color") || "1d76db";
	const after = getInput("after") || process.env.GITHUB_SHA;
	const before = getInput("before");
	const branch = getInput("branch") || process.env.GITHUB_REF_NAME || "next";
	const { owner, repo } = parseRepo(process.env.GITHUB_REPOSITORY);
	const ctx = { token, owner, repo };
	const closeKeywords = (text) => extractCloseKeywords(text, { owner, repo });

	if (!after) throw new Error("No head SHA — pass `after` or run where GITHUB_SHA is set.");

	// Everything on `after` not yet on the base branch(es): the whole unreleased
	// queue, not just this push. Several PRs merged within seconds each start a
	// run, concurrency cancels all but the newest, and a run that only looked at
	// its own `before..after` lost the cancelled pushes' PRs (CLDMV/.github#519).
	// Issues already at the target label are skipped below, so re-walking the
	// queue on every push changes nothing for work already marked. Commits that
	// arrived via a master→next sync (a hotfix release) or already shipped are
	// on the base branch and never count. With several base branches
	// (comma-separated, e.g. a dev-branch push excluding everything already on
	// `next` and on the default branch) a commit counts only when it is on
	// neither: each base's ahead-list is intersected, every base is advisory —
	// a base that cannot be compared (branch missing, no common ancestor)
	// excludes nothing — and when no base compares at all, the push's own
	// range is walked instead (a lone base that fails still throws, the
	// single-base contract).
	const bases = baseBranch
		.split(",")
		.map((b) => b.trim())
		.filter(Boolean);
	if (bases.length === 0) throw new Error("No base branch — pass `base-branch`.");
	const results = await compareBases(bases, (base) => listRangeCommits(owner, repo, base, after, token));
	const commits = await selectCommits({
		results,
		before,
		fetchOne: (base) => listRangeCommits(owner, repo, base, after, token)
	});
	if (commits === null) {
		console.log(
			`⚠️ None of the base branch(es) (${bases.join(", ")}) could be compared and there is no push range to fall back to — nothing to mark.`
		);
		setOutput("marked", "");
		return;
	}
	if (!results.some((r) => r.ok)) {
		console.log(`⚠️ None of the base branch(es) (${bases.join(", ")}) could be compared — walking this push's own range instead.`);
	}
	const pushed = before && !ZERO_SHA_RE.test(before) ? `${before.slice(0, 7)}..${after.slice(0, 7)}` : `<new>..${after.slice(0, 7)}`;
	const compared = results.filter((r) => r.ok).map((r) => r.base);
	console.log(commitsSummary({ count: commits.length, branch, compared, pushed }));
	if (commits.length === 0) {
		setOutput("marked", "");
		return;
	}

	let sourcePRs = sourcePRsFromCommits(commits);
	if (sourcePRs.length === 0) {
		try {
			const pr = pickMergedInto(await api("GET", `/commits/${encodeURIComponent(after)}/pulls`, null, ctx), branch);
			if (pr) sourcePRs = [pr];
		} catch (err) {
			console.log(`⚠️ commit→PR lookup for ${after.slice(0, 7)} failed: ${err.message}`);
		}
	}
	console.log(`🔗 Source PR(s): ${sourcePRs.map((n) => `#${n}`).join(", ") || "<none>"}`);

	// issue number -> resolving PR number (or commit sha for a PR-less push)
	const issueSources = new Map();
	for (const sourcePR of sourcePRs) {
		try {
			const [prData, comments, prCommits] = await Promise.all([
				api("GET", `/pulls/${sourcePR}`, null, ctx),
				paginate(`/issues/${sourcePR}/comments`, ctx),
				paginate(`/pulls/${sourcePR}/commits`, ctx)
			]);
			for (const text of sourcePRTexts({ body: prData?.body, comments: comments.items, commits: prCommits.items })) {
				collectInto(issueSources, extractResolvesMarkers, text, sourcePR);
				collectInto(issueSources, closeKeywords, text, sourcePR);
			}
		} catch (err) {
			console.log(`⚠️ Could not read PR #${sourcePR} (description/comments/commits): ${err.message}`);
		}
	}
	// Commit messages in the range — catches direct pushes that carry a keyword
	// with no PR behind them. PR-attributed hits above win (first source kept).
	for (const c of commits) {
		const message = c?.commit?.message || "";
		const subjectPRs = [...extractMergedPRRefs(message.split("\n", 1)[0])];
		const source = subjectPRs.length ? subjectPRs[subjectPRs.length - 1] : sourcePRs.length === 1 ? sourcePRs[0] : c.sha;
		collectInto(issueSources, closeKeywords, message, source);
		collectInto(issueSources, extractResolvesMarkers, message, source);
	}
	console.log(`🎯 Candidate issue(s): ${[...issueSources.keys()].map((n) => `#${n}`).join(", ") || "<none>"}`);
	if (issueSources.size === 0) {
		setOutput("marked", "");
		return;
	}

	await ensureLabel(label, labelColor, ctx);

	const marked = [];
	const skipped = [];
	const errored = [];
	for (const [issueNumber, source] of [...issueSources.entries()].sort((a, b) => a[0] - b[0])) {
		try {
			const issue = await api("GET", `/issues/${issueNumber}`, null, ctx);
			if (issue?.pull_request) {
				console.log(`⏭️ #${issueNumber} is a pull request — skipping.`);
				skipped.push(issueNumber);
				continue;
			}
			if (!issue || issue.state !== "open") {
				console.log(`⏭️ #${issueNumber} already ${issue?.state || "missing"} — skipping.`);
				skipped.push(issueNumber);
				continue;
			}
			const plan = planLabelChange(issue.labels, label);
			if (plan.skip) {
				console.log(`⏭️ #${issueNumber} ${plan.reason} — skipping.`);
				skipped.push(issueNumber);
				continue;
			}
			for (const name of plan.remove) {
				await api("DELETE", `/issues/${issueNumber}/labels/${encodeURIComponent(name)}`, null, ctx);
			}
			await api("POST", `/issues/${issueNumber}/labels`, { labels: [label] }, ctx);
			await api("POST", `/issues/${issueNumber}/comments`, { body: implementedComment({ label, source, branch }) }, ctx);
			marked.push(issueNumber);
			console.log(
				`✅ #${issueNumber} → "${label}"${plan.remove.length ? ` (removed ${plan.remove.map((n) => `"${n}"`).join(", ")})` : ""}.`
			);
		} catch (err) {
			console.log(`⚠️ Could not mark #${issueNumber}: ${err.message}`);
			errored.push(issueNumber);
		}
	}

	console.log(markedSummary(marked, skipped, errored));
	setOutput("marked", marked.join(","));
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((err) => {
		console.error(`::error::${err.message}`);
		process.exit(1);
	});
}
