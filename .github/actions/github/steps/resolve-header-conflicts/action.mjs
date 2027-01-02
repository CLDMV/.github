/**
 * @fileoverview Resolve header-only merge conflicts on open pull requests.
 *
 * Every PR runs fix-headers, so two branches that touch the same file both
 * rewrite its `@Last modified time` / `@Last modified by` lines. Once one of
 * them merges into the base branch (next / hotfixes), the other conflicts on
 * exactly those lines even when the real changes don't overlap.
 *
 * For each open PR into the base branch this action merges the base into the
 * PR's head locally (`git merge-tree`, no working-tree changes). When every
 * conflict is a stamp-only hunk, it keeps the side with the later
 * `@Last modified time` and publishes the two-parent merge commit (parents:
 * PR head, base) through the Git Data API, the same way
 * merge-master-into-branch does, so the commit is signed by GitHub for the bot
 * App. The ref update is a fast-forward (`force: false`): if the branch moved
 * meanwhile, the update is refused and the next run tries again.
 *
 * Any other conflict gets one comment per PR and base commit, deduplicated by
 * a hidden marker, and nothing else.
 *
 * The bot's merge dismisses existing approvals (dismiss_stale_reviews_on_push).
 * When an approver App token is given, a human approval on exactly the
 * pre-merge head, with no outstanding change request, is restored on the merge
 * commit. Without that token the approval step alone is skipped.
 *
 * Merging the base into the branch (rather than rebasing) keeps the
 * contributor's own signed commits untouched and needs no force-push. The
 * release changelog, the feature-pr body and the title normalizer all skip
 * commits with two or more parents.
 *
 * Pure helpers are exported for test.mjs; side-effecting main is gated to
 * script entry.
 *
 * @module @cldmv/.github.github.steps.resolve-header-conflicts
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { api, paginate, parseRepo } from "../../api/_api/core.mjs";
import { isOwnPull } from "../../utilities/own-pulls.mjs";
import { getInput, getBooleanInput, setOutputs, appendSummary } from "../../../common/common/core.mjs";
import { gitAuthEnv } from "../../../common/common/core.mjs";
import { parseMergeTreeOutput, publishMergeCommit } from "../merge-master-into-branch/action.mjs";

/** Hidden marker prefix for this action's PR comments. */
export const COMMENT_MARKER = "cldmv:header-conflicts";

/** Branch prefixes this action never pushes to: their own bots rebase them. */
export const SKIPPED_BRANCH_PREFIXES = Object.freeze(["dependabot/", "copilot/"]);

const STAMP_RE = /^[\s*#/;%!<-]*@Last modified (time|by)\s*:\s*(.*?)\s*(?:-->|\*\/)?\s*$/;

/**
 * Classify one line as a fix-headers stamp line.
 *
 * Matches `@Last modified time:` and `@Last modified by:` after any comment
 * leader (`*`, `#`, `//`, `;`, `%`, `<!--`, `--`).
 *
 * @public
 * @param {string} line
 * @returns {{ kind: "time" | "by", value: string } | null}
 */
export function parseStampLine(line) {
	const m = STAMP_RE.exec(String(line).replace(/\r$/, ""));
	return m ? { kind: m[1], value: m[2] } : null;
}

/**
 * Read a `@Last modified time` value as epoch milliseconds. fix-headers writes
 * the epoch seconds in parentheses (`2026-11-28T04:30:36-08:00 (1795869036)`);
 * that wins when present, otherwise the text before it is parsed as a date.
 *
 * @public
 * @param {string} value
 * @returns {number | null}
 */
export function parseStampTime(value) {
	const epoch = /\((\d{9,})\)\s*$/.exec(value);
	if (epoch) return Number(epoch[1]) * 1000;
	const text = value.replace(/\([^)]*\)\s*$/, "").trim();
	if (!text) return null;
	const ms = Date.parse(text.replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, "$1T$2").replace(/ ([+-]\d{2}:?\d{2})$/, "$1"));
	return Number.isNaN(ms) ? null : ms;
}

/**
 * Split merged text (merge-style markers, no diff3 base section) into clean
 * runs and conflict hunks.
 *
 * @public
 * @param {string} text
 * @returns {{ ok: true, parts: Array<{ clean: string[] } | { ours: string[], theirs: string[] }> } | { ok: false, reason: string }}
 */
export function splitConflicts(text) {
	const parts = [];
	let clean = [];
	let hunk = null;
	let side = null;
	for (const line of String(text).split("\n")) {
		if (line.startsWith("<<<<<<<")) {
			if (hunk) return { ok: false, reason: "nested conflict markers" };
			if (clean.length) parts.push({ clean });
			clean = [];
			hunk = { ours: [], theirs: [] };
			side = "ours";
		} else if (line.startsWith("|||||||") && hunk) {
			return { ok: false, reason: "diff3 base section in conflict markers" };
		} else if (line.startsWith("=======") && hunk && side === "ours") {
			side = "theirs";
		} else if (line.startsWith(">>>>>>>") && hunk && side === "theirs") {
			parts.push(hunk);
			hunk = null;
			side = null;
		} else if (hunk) {
			hunk[side].push(line);
		} else {
			clean.push(line);
		}
	}
	if (hunk) return { ok: false, reason: "unterminated conflict hunk" };
	parts.push({ clean });
	return { ok: true, parts };
}

/**
 * Decide one conflict hunk. Both sides must hold only stamp lines. The side
 * whose `@Last modified time` is later wins, taking its `time` and `by` lines
 * together; a tie keeps the PR's side. When neither side carries a time (only
 * `@Last modified by` differs), the PR's side is kept.
 *
 * @public
 * @param {{ ours: string[], theirs: string[] }} hunk - ours = PR head, theirs = base.
 * @returns {{ ok: true, lines: string[], side: "ours" | "theirs" } | { ok: false, reason: string }}
 */
export function resolveStampHunk({ ours, theirs }) {
	const read = (lines) => {
		const stamps = lines.map(parseStampLine);
		if (lines.length === 0 || stamps.some((s) => s === null)) return null;
		const time = stamps.find((s) => s.kind === "time");
		return { time: time ? parseStampTime(time.value) : undefined, hasTime: Boolean(time) };
	};
	const o = read(ours);
	const t = read(theirs);
	if (!o || !t) return { ok: false, reason: "conflict hunk changes more than the @Last modified lines" };
	if (o.hasTime !== t.hasTime) return { ok: false, reason: "only one side of a stamp conflict carries @Last modified time" };
	if (!o.hasTime) return { ok: true, lines: ours, side: "ours" };
	if (o.time === null || t.time === null) return { ok: false, reason: "a @Last modified time could not be parsed" };
	return t.time > o.time ? { ok: true, lines: theirs, side: "theirs" } : { ok: true, lines: ours, side: "ours" };
}

/**
 * Resolve every hunk in one conflicted file, or explain why not.
 *
 * @public
 * @param {string} path
 * @param {string} text - The merged text with conflict markers.
 * @returns {{ ok: true, resolvedText: string, hunks: number } | { ok: false, reason: string }}
 */
export function resolveStampFile(path, text) {
	const split = splitConflicts(text);
	if (!split.ok) return { ok: false, reason: `${path}: ${split.reason}` };
	const out = [];
	let hunks = 0;
	for (const part of split.parts) {
		if (part.clean) {
			out.push(...part.clean);
			continue;
		}
		const r = resolveStampHunk(part);
		if (!r.ok) return { ok: false, reason: `${path}: ${r.reason}` };
		out.push(...r.lines);
		hunks++;
	}
	if (hunks === 0) return { ok: false, reason: `${path}: reported as conflicted but has no conflict hunks` };
	return { ok: true, resolvedText: out.join("\n"), hunks };
}

/**
 * Decide, from a parsed merge-tree result, whether every conflict is a
 * stamp-only content conflict. Other conflict types (modify/delete, rename,
 * add/add, binary, submodule) and non-regular files fail.
 *
 * @public
 * @param {ReturnType<typeof parseMergeTreeOutput>} parsed
 * @param {(path: string) => string} readConflicted
 * @returns {{ ok: true, resolutions: Array<{ path: string, mode: string, resolvedText: string, hunks: number }> } | { ok: false, reasons: string[] }}
 */
export function planStampOnlyResolution(parsed, readConflicted) {
	const reasons = parsed.messages
		.filter((m) => m.type.startsWith("CONFLICT") && m.type !== "CONFLICT (contents)")
		.map((m) => `${m.paths.join(", ")}: ${m.type}`);

	const byPath = new Map();
	for (const e of parsed.entries) {
		if (!byPath.has(e.path)) byPath.set(e.path, []);
		byPath.get(e.path).push(e);
	}

	const resolutions = [];
	for (const [path, stages] of byPath) {
		const stageSet = stages
			.map((s) => s.stage)
			.sort()
			.join(",");
		const modes = new Set(stages.map((s) => s.mode));
		const mode = [...modes][0];
		if (stageSet !== "1,2,3" || modes.size !== 1 || !["100644", "100755"].includes(mode)) {
			reasons.push(`${path}: not a plain both-modified file conflict`);
			continue;
		}
		const r = resolveStampFile(path, readConflicted(path));
		if (r.ok) resolutions.push({ path, mode, resolvedText: r.resolvedText, hunks: r.hunks });
		else reasons.push(r.reason);
	}
	if (reasons.length > 0 || resolutions.length === 0) {
		return { ok: false, reasons: reasons.length ? reasons : ["no conflicted files found"] };
	}
	return { ok: true, resolutions };
}

/**
 * Which open PRs this action may touch, and why it skips the rest.
 *
 * @public
 * @param {object} pr - A pulls API object.
 * @param {string} fullName - owner/repo of this repository.
 * @returns {string | null} The skip reason, or null to process it.
 */
export function skipReason(pr, fullName) {
	if (pr.draft) return "draft";
	if (!isOwnPull(pr, fullName)) return "head is in a fork";
	const ref = pr.head?.ref || "";
	const prefix = SKIPPED_BRANCH_PREFIXES.find((p) => ref.startsWith(p));
	if (prefix) return `${prefix}* branches are rebased by their own bot`;
	return null;
}

/**
 * Build the hidden marker that keeps the comment to one per PR and base commit
 * (see hasMarkerForBase).
 *
 * @public
 * @param {string} headSha
 * @param {string} baseSha
 * @returns {string}
 */
export function commentMarker(headSha, baseSha) {
	return `<!-- ${COMMENT_MARKER} head=${headSha} base=${baseSha} -->`;
}

/** Log line when no approver App token is configured. */
export const APPROVER_NOT_CONFIGURED = "approver not configured; approval not restored";

/**
 * Whether a review comes from a bot account (an App or a `[bot]` login).
 *
 * @param {{ user?: { login?: string, type?: string } | null }} review
 * @returns {boolean}
 */
function isBotReview(review) {
	const user = review.user;
	if (!user) return true;
	return user.type === "Bot" || /\[bot\]$/.test(user.login || "");
}

/**
 * Decide whether to restore an approval after the bot's merge into the PR.
 *
 * Each human reviewer's latest APPROVED / CHANGES_REQUESTED / DISMISSED review
 * is their current state (comments don't change it). The approval is restored
 * only when at least one human's current state is APPROVED on exactly
 * `headSha` (the head right before the merge) and no human's current state is
 * CHANGES_REQUESTED. Bot reviews, including an earlier restored approval, never
 * count.
 *
 * @public
 * @param {Array<{ id?: number, state: string, commit_id?: string, submitted_at?: string, user?: { login?: string, type?: string } | null }>} reviews
 * @param {string} headSha
 * @returns {{ restore: true, approvers: string[] } | { restore: false, reason: string }}
 */
export function approvalToRestore(reviews, headSha) {
	const states = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
	const ordered = [...(reviews || [])]
		.filter((r) => states.has(r.state) && !isBotReview(r))
		.sort((a, b) => String(a.submitted_at || "").localeCompare(String(b.submitted_at || "")) || (a.id || 0) - (b.id || 0));
	const latest = new Map();
	for (const r of ordered) latest.set(r.user.login, r);
	const current = [...latest.values()];
	const blocking = current.filter((r) => r.state === "CHANGES_REQUESTED").map((r) => r.user.login);
	if (blocking.length) return { restore: false, reason: `changes requested by ${blocking.join(", ")}` };
	const approvers = current.filter((r) => r.state === "APPROVED" && r.commit_id === headSha).map((r) => r.user.login);
	if (!approvers.length) return { restore: false, reason: "no human approval on the pre-merge head" };
	return { restore: true, approvers };
}

/**
 * The body of the restored approval. Logins go in code spans so nobody is
 * mentioned.
 *
 * @public
 * @param {{ approvers: string[], headSha: string, baseBranch: string }} args
 * @returns {string}
 */
export function buildApprovalBody({ approvers, headSha, baseBranch }) {
	const who = approvers.map((a) => `\`${a}\``).join(", ");
	return `Restoring the approval from ${who} on ${headSha.slice(0, 7)}. The only change since is a merge of \`${baseBranch}\` whose conflicts were \`@Last modified\` header lines.`;
}

/**
 * The comment for a conflict this action won't resolve.
 *
 * @public
 * @param {object} args
 * @param {string} args.baseBranch
 * @param {string} args.headSha
 * @param {string} args.baseSha
 * @param {string[]} args.reasons
 * @param {"conflict" | "stale"} [args.kind]
 * @returns {string}
 */
export function buildComment({ baseBranch, headSha, baseSha, reasons, kind = "conflict" }) {
	const lines = [commentMarker(headSha, baseSha)];
	if (kind === "stale") {
		lines.push(
			`This branch was cut from \`${baseBranch}\` before its last release, so merging \`${baseBranch}\` in would carry already-released commits. Rebase it onto the current \`${baseBranch}\` instead.`
		);
	} else {
		lines.push(
			`This PR conflicts with \`${baseBranch}\` outside the \`@Last modified\` header lines, so it needs a manual merge or rebase:`,
			"",
			...reasons.slice(0, 20).map((r) => `- ${r}`)
		);
		if (reasons.length > 20) lines.push(`- …and ${reasons.length - 20} more`);
	}
	return lines.join("\n");
}

/**
 * Merge commit message for a resolved PR.
 *
 * @public
 * @param {string} baseBranch
 * @param {string} headBranch
 * @param {Array<{ path: string }>} resolutions
 * @returns {string}
 */
export function buildCommitMessage(baseBranch, headBranch, resolutions) {
	const files = resolutions.map((r) => `- ${r.path}`);
	return [
		`Merge branch '${baseBranch}' into ${headBranch}`,
		"",
		"Only the @Last modified header lines conflicted; each keeps the newer stamp:",
		"",
		...files
	].join("\n");
}

/**
 * Escape text for one markdown table cell: backslashes first, then pipes, and
 * newlines as spaces.
 *
 * @public
 * @param {unknown} text
 * @returns {string}
 */
export function tableCell(text) {
	return String(text ?? "")
		.replace(/\\/g, "\\\\")
		.replace(/\|/g, "\\|")
		.replace(/\r?\n/g, " ");
}

function git(cwd, args, { input, env } = {}) {
	const r = spawnSync("git", args, { cwd, input, encoding: "utf8", maxBuffer: 1024 * 1024 * 256, env: { ...process.env, ...env } });
	return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || r.error?.message || "" };
}

/** Read a blob's exact text (untrimmed); throws when it can't be read. */
function readBlob(cwd, spec) {
	const r = git(cwd, ["cat-file", "blob", spec]);
	if (r.status !== 0) throw new Error(`git cat-file blob ${spec} failed: ${r.stderr.trim()}`);
	return r.stdout;
}

function gitOk(cwd, args, opts) {
	const r = git(cwd, args, opts);
	if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim() || `exit ${r.status}`}`);
	return r.stdout.trim();
}

/**
 * Whether the head was cut from the base before the base's last release. In
 * the v4 flow a release squashes next into one `release: vX.Y.Z` commit and
 * next is reset to it, so a branch cut earlier from a next that had queued
 * work carries that work's commits as its own. Merging next in would ship
 * them twice.
 *
 * Git alone can't tell those commits from the PR's own (both sit between the
 * merge-base and the head), so each commit not on the base is looked up: one
 * that belongs to another, already-merged PR marks the branch as stale. When
 * the last release commit is already an ancestor of the head, no lookup is
 * needed.
 *
 * @public
 * @param {object} args
 * @param {string} args.cwd
 * @param {number} args.prNumber
 * @param {string} args.headSha
 * @param {string} args.baseSha
 * @param {(sha: string) => Promise<Array<{ number: number, merged_at?: string | null }>>} args.pullsForCommit
 * @param {number} [args.maxCommits] - Beyond this many commits the branch is treated as stale.
 * @returns {Promise<boolean>}
 */
export async function predatesLastRelease({ cwd, prNumber, headSha, baseSha, pullsForCommit, maxCommits = 100 }) {
	const release = git(cwd, ["log", "--first-parent", "-1", "--format=%H", "--grep=^release: v", baseSha]).stdout.trim();
	if (!release) return false;
	if (git(cwd, ["merge-base", "--is-ancestor", release, headSha]).status === 0) return false;
	const commits = git(cwd, ["rev-list", headSha, `^${baseSha}`])
		.stdout.split("\n")
		.filter(Boolean);
	if (commits.length > maxCommits) return true;
	for (const sha of commits) {
		const pulls = await pullsForCommit(sha);
		if (pulls.some((p) => p.number !== prNumber && p.merged_at)) return true;
	}
	return false;
}

/**
 * Merge `baseSha` into `headSha` locally and, when every conflict is
 * stamp-only, write the resolved tree to the object store.
 *
 * @public
 * @param {{ cwd: string, headSha: string, baseSha: string }} args
 * @returns {{ status: "clean" } | { status: "resolved", tree: string, resolutions: Array<{ path: string, hunks: number }> } | { status: "conflict", reasons: string[] }}
 */
export function planHeaderMerge({ cwd, headSha, baseSha }) {
	const mt = git(cwd, ["-c", "merge.conflictStyle=merge", "merge-tree", "--write-tree", "-z", "--messages", headSha, baseSha]);
	if (mt.status !== 0 && mt.status !== 1)
		throw new Error(`git merge-tree failed (needs git >= 2.38): ${mt.stderr.trim() || `exit ${mt.status}`}`);
	if (mt.status === 0) return { status: "clean" };

	const parsed = parseMergeTreeOutput(mt.stdout);
	const plan = planStampOnlyResolution(parsed, (path) => readBlob(cwd, `${parsed.tree}:${path}`));
	if (!plan.ok) return { status: "conflict", reasons: plan.reasons };

	const indexFile = gitOk(cwd, ["rev-parse", "--absolute-git-dir"]) + `/cldmv-header-conflicts-${process.pid}.index`;
	const env = { GIT_INDEX_FILE: indexFile };
	try {
		gitOk(cwd, ["read-tree", parsed.tree], { env });
		for (const r of plan.resolutions) {
			const blob = gitOk(cwd, ["hash-object", "-w", "--stdin"], { input: r.resolvedText });
			gitOk(cwd, ["update-index", "--cacheinfo", `${r.mode},${blob},${r.path}`], { env });
		}
		const tree = gitOk(cwd, ["write-tree"], { env });
		return { status: "resolved", tree, resolutions: plan.resolutions.map(({ path, hunks }) => ({ path, hunks })) };
	} finally {
		fs.rmSync(indexFile, { force: true });
	}
}

/**
 * Whether a comment body already carries this action's marker for `baseSha`.
 * Any head counts, so pushes to a PR that still conflicts with the same base
 * commit don't add a comment each time.
 *
 * @public
 * @param {string} body
 * @param {string} baseSha
 * @returns {boolean}
 */
export function hasMarkerForBase(body, baseSha) {
	return new RegExp(`<!-- ${COMMENT_MARKER} head=[0-9a-f]+ base=${baseSha} -->`).test(String(body || ""));
}

async function commentOnce({ pr, body, baseSha, ctx, dryRun }) {
	const { items: comments } = await paginate(`/issues/${pr.number}/comments`, ctx);
	if (comments.some((c) => hasMarkerForBase(c.body, baseSha))) return "already commented";
	if (dryRun) return "would comment";
	await api("POST", `/issues/${pr.number}/comments`, { body }, ctx);
	return "commented";
}

/**
 * Process one PR end to end.
 *
 * @param {object} args
 * @returns {Promise<{ number: number, outcome: string, detail?: string }>}
 */
async function processPull({ pr, cwd, baseBranch, baseSha, fullName, ctx, approverCtx, dryRun, publish, authEnv }) {
	const skip = skipReason(pr, fullName);
	if (skip) return { number: pr.number, outcome: "skipped", detail: skip };

	const headSha = pr.head.sha;
	const fetched = git(cwd, ["fetch", "--quiet", "--no-tags", "origin", `+refs/pull/${pr.number}/head:refs/remotes/cldmv-pr/${pr.number}`], {
		env: authEnv
	});
	if (fetched.status !== 0) return { number: pr.number, outcome: "skipped", detail: `fetch failed: ${fetched.stderr.trim()}` };
	if (gitOk(cwd, ["rev-parse", `refs/remotes/cldmv-pr/${pr.number}`]) !== headSha) {
		return { number: pr.number, outcome: "skipped", detail: "head moved while fetching; next run retries" };
	}

	const plan = planHeaderMerge({ cwd, headSha, baseSha });
	if (plan.status === "clean") return { number: pr.number, outcome: "clean" };

	const pullsForCommit = async (sha) => (await api("GET", `/commits/${sha}/pulls`, null, ctx)) || [];
	if (await predatesLastRelease({ cwd, prNumber: pr.number, headSha, baseSha, pullsForCommit })) {
		const body = buildComment({ baseBranch, headSha, baseSha, reasons: [], kind: "stale" });
		return { number: pr.number, outcome: "stale", detail: await commentOnce({ pr, body, baseSha, ctx, dryRun }) };
	}
	if (plan.status === "conflict") {
		const body = buildComment({ baseBranch, headSha, baseSha, reasons: plan.reasons });
		return { number: pr.number, outcome: "conflict", detail: await commentOnce({ pr, body, baseSha, ctx, dryRun }) };
	}
	// The read-only path (pull_request): the comment above is the whole
	// outcome — no merge commit, no branch update, no approval restore.
	if (!publish && !dryRun) {
		return { number: pr.number, outcome: "up to date", detail: "no conflict with the base" };
	}

	const files = plan.resolutions.map((r) => r.path).join(", ");
	// Read the reviews before the merge: the push dismisses the approvals.
	const { items: reviews } = await paginate(`/pulls/${pr.number}/reviews`, ctx);
	const decision = approvalToRestore(reviews, headSha);
	if (dryRun) {
		const approval = !decision.restore
			? `not restored: ${decision.reason}`
			: approverCtx
				? `would restore (${decision.approvers.join(", ")})`
				: APPROVER_NOT_CONFIGURED;
		return { number: pr.number, outcome: "would resolve", detail: files, approval };
	}
	let sha;
	try {
		sha = await publishMergeCommit({
			cwd,
			targetBranch: pr.head.ref,
			targetSha: headSha,
			sourceSha: baseSha,
			tree: plan.tree,
			message: buildCommitMessage(baseBranch, pr.head.ref, plan.resolutions),
			ctx
		});
	} catch (error) {
		if (/-> 422/.test(error.message))
			return { number: pr.number, outcome: "skipped", detail: "branch moved before the update; next run retries" };
		throw error;
	}
	const approval = await restoreApproval({ pr, newSha: sha, headSha, baseBranch, decision, ctx, approverCtx });
	return { number: pr.number, outcome: "resolved", detail: `${sha} (${files})`, approval };
}

/**
 * After the merge commit is published, restore the approval it dismissed when
 * `decision` allows it. Re-checks the PR first: the head must still be the
 * merge commit, and no change request may have arrived meanwhile.
 *
 * @returns {Promise<string>} what happened, for the log and summary; a
 *   string starting with "failed" fails the run.
 */
async function restoreApproval({ pr, newSha, headSha, baseBranch, decision, ctx, approverCtx }) {
	if (!decision.restore) return `not restored: ${decision.reason}`;
	if (!approverCtx) {
		console.log(`#${pr.number}: ${APPROVER_NOT_CONFIGURED}`);
		return APPROVER_NOT_CONFIGURED;
	}
	if (approverCtx.missing) return "failed: the approver App token couldn't be created";
	try {
		// The PR can report the old head for a moment after the ref update.
		let current = await api("GET", `/pulls/${pr.number}`, null, ctx);
		for (let i = 0; i < 5 && current?.head?.sha === headSha; i++) {
			await new Promise((resolve) => setTimeout(resolve, 2000));
			current = await api("GET", `/pulls/${pr.number}`, null, ctx);
		}
		if (current?.head?.sha !== newSha) return "not restored: the head moved after the merge";
		const { items: reviews } = await paginate(`/pulls/${pr.number}/reviews`, ctx);
		const recheck = approvalToRestore(reviews, headSha);
		if (!recheck.restore && recheck.reason.startsWith("changes requested")) return `not restored: ${recheck.reason}`;
		await api(
			"POST",
			`/pulls/${pr.number}/reviews`,
			{ commit_id: newSha, event: "APPROVE", body: buildApprovalBody({ approvers: decision.approvers, headSha, baseBranch }) },
			approverCtx
		);
		return `restored (${decision.approvers.join(", ")})`;
	} catch (error) {
		return `failed: ${error.message}`;
	}
}

async function main() {
	const token = process.env.GITHUB_TOKEN || getInput("github-token", { required: true });
	const baseBranch = getInput("base-branch", { required: true });
	const only = getInput("pr");
	const dryRun = getBooleanInput("dry-run", false);
	const publish = getBooleanInput("publish", true);
	const cwd = process.cwd();
	const fullName = process.env.GITHUB_REPOSITORY;
	const { owner, repo } = parseRepo(fullName);
	const ctx = { token, owner, repo };
	// The base-branch and PR-head fetches are network git operations; they
	// authenticate through the command environment so the checkout never
	// needs a persisted credential.
	const authEnv = gitAuthEnv(process.env, process.env.GITHUB_SERVER_URL || "https://github.com", token);
	const approverToken = getInput("approver-token");
	// A dry run creates no approver token; a configured approver still counts.
	const approverCtx = approverToken
		? { token: approverToken, owner, repo }
		: getBooleanInput("approver-configured", false)
			? { missing: !dryRun }
			: null;
	if (!approverCtx) console.log(`ℹ️  ${APPROVER_NOT_CONFIGURED} on any PR this run updates`);
	else if (approverCtx.missing) console.error("::error::approver App secrets are set but its token couldn't be created");

	gitOk(cwd, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`], { env: authEnv });
	const baseSha = gitOk(cwd, ["rev-parse", `refs/remotes/origin/${baseBranch}`]);
	console.log(`▶️  ${baseBranch} is at ${baseSha}${dryRun ? " (dry run)" : ""}`);

	let { items: pulls } = await paginate(`/pulls?state=open&base=${encodeURIComponent(baseBranch)}`, ctx);
	if (only) pulls = pulls.filter((p) => String(p.number) === String(only).replace(/^#/, ""));

	const results = [];
	let failed = 0;
	for (const pr of pulls) {
		try {
			const r = await processPull({ pr, cwd, baseBranch, baseSha, fullName, ctx, approverCtx, dryRun, publish, authEnv });
			results.push(r);
			console.log(`#${r.number}: ${r.outcome}${r.detail ? ` — ${r.detail}` : ""}${r.approval ? `; approval ${r.approval}` : ""}`);
			if (r.approval?.startsWith("failed")) {
				failed++;
				console.error(`::error::#${r.number}: approval ${r.approval}`);
			}
		} catch (error) {
			failed++;
			results.push({ number: pr.number, outcome: "error", detail: error.message });
			console.error(`::error::#${pr.number}: ${error.message}`);
		}
	}

	const resolved = results.filter((r) => r.outcome === "resolved").map((r) => r.number);
	setOutputs({ "resolved-prs": JSON.stringify(resolved), "results": JSON.stringify(results) });
	appendSummary(
		[
			`### 🧷 Header conflicts on \`${baseBranch}\``,
			"",
			"| PR | Outcome | Detail | Approval |",
			"| --- | --- | --- | --- |",
			...results.map((r) => `| #${r.number} | ${r.outcome} | ${tableCell(r.detail)} | ${tableCell(r.approval)} |`),
			""
		].join("\n")
	);
	if (failed > 0) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(`::error::${error.message}`);
		process.exit(1);
	});
}
