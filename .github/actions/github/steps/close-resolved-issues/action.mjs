/**
 * @fileoverview Close issues resolved by PRs bundled into a release, once the
 * release lands on the default branch.
 *
 * Why this exists: in the v4 staging-branch flow, GitHub's own keyword
 * auto-close (`Fixes/Closes/Resolves #N`) never fires. Contributor PRs merge
 * into `next`/`hotfixes`, not the default branch, so a keyword there does
 * nothing; the release PR that finally reaches master squash-merges a
 * changelog, not per-issue keyword text, so nothing fires there either. This
 * action does the closing itself, once the release actually lands.
 *
 * What it does:
 *   1. Resolve the release PR (the `next`/`hotfixes` → master squash-merge)
 *      from the trailing `(#N)` on the release commit's subject.
 *   2. Walk that PR's `base.sha..head.sha` range via the compare REST
 *      endpoint. Each commit in the range is one contributor PR's
 *      merge-commit — pull its trailing `(#N)` (the source PR) and sweep its
 *      full message (subject+body) for `Fixes/Closes/Resolves #N` keywords,
 *      attributed to that same source PR.
 *   3. For each source PR found, sweep its description, its comments, AND its
 *      own constituent commit messages (`/pulls/{n}/commits`) for BOTH a
 *      `<!-- gh-broker:resolves:N,M -->` marker and the same keyword forms,
 *      attributed to that source PR. Scanning the PR's commits is essential:
 *      in the v4 merge-flow the closing keyword lives in the PR's individual
 *      commit bodies (whose subjects have no `(#N)`), which step 2 skips.
 *   4. Close every referenced issue that's still open, commenting with the
 *      release version and the resolving PR.
 *
 * Dual signal, both attributed to the actual source PR: the `gh-broker:
 * resolves:` marker (posted by the issue/PR agent) AND native-looking
 * Fixes/Closes/Resolves keywords (however they got into the PR — commit,
 * description, or comment). There is no GraphQL mutation for a closing
 * reference (`addClosingIssueReference` is not a real field — it never
 * existed on GitHub's schema), so this closes issues directly via the REST
 * issues API instead of trying to link them.
 *
 * Best-effort per issue: one issue's failure is logged and skipped, never
 * aborts the rest.
 *
 * @module @cldmv/.github.github.steps.close-resolved-issues
 */

import { api, paginate, parseRepo } from "../../api/_api/core.mjs";
import { getInput, setOutput } from "../../../common/common/core.mjs";

const PR_REF_RE = /\(#(\d+)\)/g;
const RESOLVES_MARKER_RE = /<!--\s*gh-broker:resolves:\s*([\d,\s#]+?)\s*-->/gi;
// One issue reference in any form GitHub accepts as a closing reference: `#N`,
// `owner/repo#N`, a full issue URL, or either of the first two wrapped as a
// markdown link label (`[#N](url)`). Groups: 1/2 = owner/repo of a qualified
// ref, 3 = its number; 4/5/6 = owner/repo/number of an issue URL.
const ISSUE_REF = String.raw`\[?(?:(?:([\w.-]+)\/([\w.-]+))?#(\d+)\b|https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\b)`;
// A keyword, whitespace, then one reference. Every keyword takes exactly one
// reference: no colon after the keyword and no comma-separated list. Group 1 is
// the keyword, group 2 is set when it is a closing one.
const KEYWORD_REF_RE = new RegExp(String.raw`\b((fix(?:es|ed)?|close[sd]?|resolve[sd]?)|refs?)\s+${ISSUE_REF}`, "gi");

/**
 * Extract every `(#N)` PR reference from a commit subject. Conservative —
 * only counts parenthesized refs that GitHub itself appends on merge/squash,
 * not bare `#N` inline mentions that could refer to anything.
 * @public
 */
export function extractMergedPRRefs(subject) {
	const found = new Set();
	if (typeof subject !== "string" || !subject) return found;
	let m;
	const re = new RegExp(PR_REF_RE.source, PR_REF_RE.flags);
	while ((m = re.exec(subject)) !== null) found.add(Number(m[1]));
	return found;
}

/**
 * The trailing `(#N)` in a subject — the PR ref GitHub appends on
 * merge/squash (`merge_commit_title: PR_TITLE` / `squash_merge_commit_title:
 * PR_TITLE`), as opposed to any earlier inline mention. Mirrors the
 * `grep -oE '#[0-9]+' | tail -1` extraction local-next-reset.yml already uses
 * to find the released lane from a release commit's subject.
 * @public
 */
export function extractTrailingPRRef(subject) {
	const refs = [...extractMergedPRRefs(subject)];
	return refs.length ? refs[refs.length - 1] : null;
}

/**
 * Extract every issue number named by `<!-- gh-broker:resolves:N,M --> `
 * marker comments in a block of text. Numbers inside one marker may be
 * separated by commas, whitespace, and/or a leading `#`; multiple markers
 * (e.g. across different comments) all contribute to the result.
 * @public
 */
export function extractResolvesMarkers(text) {
	const found = new Set();
	if (typeof text !== "string" || !text) return found;
	let m;
	const re = new RegExp(RESOLVES_MARKER_RE.source, RESOLVES_MARKER_RE.flags);
	while ((m = re.exec(text)) !== null) {
		for (const piece of m[1].split(/[,\s#]+/)) {
			if (!piece) continue;
			const n = Number(piece);
			if (Number.isInteger(n) && n > 0) found.add(n);
		}
	}
	return found;
}

/**
 * Every issue reference in `text`, in order: `Refs` and closing keywords alike.
 * `owner`/`repo` of a result are null when the reference is to the repo passed
 * in (a bare `#N`, or a qualified ref or URL naming it, case-insensitive), and
 * name the repo otherwise. Without a repo passed in, only a bare `#N` is null.
 * @public
 */
export function readIssueRefs(text, { owner, repo } = {}) {
	if (typeof text !== "string") return [];
	const self = owner && repo ? `${owner}/${repo}`.toLowerCase() : null;
	return Array.from(text.matchAll(KEYWORD_REF_RE), (match) => {
		const [, keyword, closing, refOwner, refRepo, refNum, urlOwner, urlRepo, urlNum] = match;
		const named = refOwner ?? urlOwner;
		const namedRepo = refRepo ?? urlRepo;
		const own = named === undefined || `${named}/${namedRepo}`.toLowerCase() === self;
		return {
			keyword,
			number: Number(refNum ?? urlNum),
			closes: closing !== undefined,
			owner: own ? null : named,
			repo: own ? null : namedRepo
		};
	});
}

/** The numbers of this repo's issues that `text` names with a closing or a `Refs` keyword. */
function ownIssueNumbers(text, repository, closes) {
	const refs = readIssueRefs(text, repository).filter((ref) => ref.owner === null && ref.closes === closes);
	return new Set(refs.map((ref) => ref.number));
}

/**
 * Pull every issue number off a block of text via the
 * `(fix(es|ed)?|close[sd]?|resolve[sd]?) <ref>` keyword regex — the same forms
 * GitHub's own native auto-close recognizes. `<ref>` is `#N`, `[#N](url)`,
 * `owner/repo#N`, `[owner/repo#N](url)` or
 * `https://github.com/owner/repo/issues/N`. See {@link readIssueRefs} for how
 * qualified refs and URLs are matched against `owner`/`repo`.
 * @public
 */
export function extractCloseKeywords(text, { owner, repo } = {}) {
	return ownIssueNumbers(text, { owner, repo }, true);
}

/**
 * The issues a text names with `Ref` / `Refs`: work toward an issue that does
 * not resolve it. Reads references exactly as {@link extractCloseKeywords} does,
 * one per keyword.
 * @public
 */
export function extractRefsKeywords(text, { owner, repo } = {}) {
	return ownIssueNumbers(text, { owner, repo }, false);
}

/**
 * Gather every text blob to sweep for one source PR: its description, each of
 * its comment bodies, and each of its constituent commit messages. Including
 * the commit messages is the whole point — in the v4 merge-flow the closing
 * keyword lives only in a PR's individual commit bodies (see the module
 * overview), never in its auto-generated changelog description or its merge
 * commit, so a source PR that omits commit messages here silently drops every
 * issue it resolves.
 * @public
 */
export function sourcePRTexts({ body, comments, commits } = {}) {
	return [body || "", ...(comments || []).map((c) => c?.body || ""), ...(commits || []).map((c) => c?.commit?.message || "")];
}

/**
 * The issues one source PR (or one commit, as `{ commits: [c] }`) resolves:
 * closing keywords and `gh-broker:resolves:` markers over {@link sourcePRTexts}.
 * The title is not read.
 * @public
 */
export function extractResolvedIssues(source, { owner, repo } = {}) {
	const found = new Set();
	for (const text of sourcePRTexts(source)) {
		for (const n of extractResolvesMarkers(text)) found.add(n);
		for (const n of extractCloseKeywords(text, { owner, repo })) found.add(n);
	}
	return found;
}

/** The comment a release leaves on an issue just before closing it. @public */
export const releaseCloseComment = (version, sourcePR) => `Closed in ${version} — resolved by #${sourcePR}.`;

/** Whether `body` is such a comment. @public */
export const isReleaseCloseComment = (body) => /^Closed in \S+ — resolved by #\d+\.$/.test(String(body || "").trim());

/**
 * List every commit in `base...head` via the compare REST endpoint, paging
 * until the reported total is reached (20-page safety cap).
 * @public
 */
export async function listRangeCommits(owner, repo, base, head, token) {
	const all = [];
	let page = 1;
	while (true) {
		const data = await api("GET", `/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=250&page=${page}`, null, {
			token,
			owner,
			repo
		});
		const commits = data?.commits || [];
		all.push(...commits);
		const total = data?.total_commits ?? all.length;
		if (commits.length === 0 || all.length >= total) break;
		page++;
		if (page > 20) break;
	}
	return all;
}

/**
 * From the PRs associated with a commit (GitHub's "list pull requests
 * associated with a commit" API), pick the release PR: the most-recently-merged
 * one, falling back to the last entry when none report a merge time. Pure — the
 * network fetch lives in {@link resolveReleasePRFromCommit}. Returns the PR
 * number or null when the list is empty / has no usable number.
 * @public
 */
export function pickReleasePR(prs) {
	if (!Array.isArray(prs) || prs.length === 0) return null;
	const merged = prs.filter((p) => p && p.merged_at);
	const pick = (merged.length ? merged : prs)
		.slice()
		.sort((a, b) => String(a?.merged_at || "").localeCompare(String(b?.merged_at || "")))
		.pop();
	return pick && Number.isInteger(pick.number) ? pick.number : null;
}

/**
 * Resolve the release PR that produced this squash/merge commit, via the
 * commit→PR association API — independent of the commit message. The v4 release
 * squash message is fully custom (subject = the release PR title, body = the
 * changelog) and carries NO trailing "(#N)", so parsing the subject finds
 * nothing and every release then closes zero issues. This reads the PR
 * association directly instead. Returns the release PR number, or null when none
 * is found / the lookup fails.
 * @public
 */
export async function resolveReleasePRFromCommit(sha, token, owner, repo) {
	try {
		const prs = await api("GET", `/commits/${encodeURIComponent(sha)}/pulls`, null, { token, owner, repo });
		return pickReleasePR(prs);
	} catch (err) {
		console.log(`⚠️ commit→PR lookup for ${String(sha).slice(0, 7)} failed: ${err.message}`);
		return null;
	}
}

/** Add every number `extract(text)` finds to `map`, keeping the first source PR seen per issue. */
function collectInto(map, extract, text, sourcePR) {
	for (const n of extract(text)) {
		if (!map.has(n)) map.set(n, sourcePR);
	}
}

async function main() {
	const token = getInput("github-token", { required: true });
	const releaseVersion = getInput("release-version", { required: true });
	const sha = getInput("commit-sha") || process.env.GITHUB_SHA;
	const { owner, repo } = parseRepo(process.env.GITHUB_REPOSITORY);

	const closeKeywords = (text) => extractCloseKeywords(text, { owner, repo });

	if (!sha) throw new Error("No commit SHA available — pass commit-sha or run this action where GITHUB_SHA is set.");

	console.log(`🔍 Resolving the release PR for ${sha.slice(0, 7)}...`);
	const commit = await api("GET", `/commits/${sha}`, null, { token, owner, repo });
	const subject = (commit?.commit?.message || "").split("\n", 1)[0] || "";

	// Identify the release PR from the squash commit itself via the commit→PR
	// association API — NOT the trailing "(#N)" on the subject. The v4 release
	// squash message is fully custom (subject = the release PR title, body = the
	// changelog) and carries no trailing "(#N)", so a subject parse finds nothing
	// and closes zero issues (the bug this fixes). Fall back to the subject
	// "(#N)" only when the API yields nothing — e.g. a plain feat → master squash
	// that kept its "(#N)".
	const releasePR = (await resolveReleasePRFromCommit(sha, token, owner, repo)) ?? extractTrailingPRRef(subject);

	if (!releasePR) {
		console.log(`ℹ️ Could not resolve a release PR for ${sha.slice(0, 7)} ("${subject}") — nothing to close.`);
		setOutput("closed", "");
		return;
	}
	console.log(`🔗 Release PR: #${releasePR} ("${subject}")`);

	const pr = await api("GET", `/pulls/${releasePR}`, null, { token, owner, repo });
	const commitRange = `${pr.base.sha}..${pr.head.sha}`;
	console.log(`🔍 Walking commit range ${commitRange} for bundled source PRs...`);

	const commits = await listRangeCommits(owner, repo, pr.base.sha, pr.head.sha, token);
	console.log(`📋 Walked ${commits.length} commit(s).`);

	// issue number -> resolving source PR (first signal found wins)
	const issueSources = new Map();
	const sourcePRs = new Set();

	// Pass 1: each merge commit in the range IS one contributor PR. Pull its
	// trailing PR ref AND sweep its full message (subject+body) for
	// Fixes/Closes/Resolves keywords, attributed to that same PR — this is
	// what GitHub's native keyword auto-close would already have done if the
	// commit had landed straight on the default branch.
	for (const c of commits) {
		const fullMessage = c?.commit?.message || "";
		const firstLine = fullMessage.split("\n", 1)[0] || "";
		const prRefs = [...extractMergedPRRefs(firstLine)].filter((n) => n !== releasePR);
		for (const n of prRefs) sourcePRs.add(n);

		const attributedPR = prRefs[prRefs.length - 1];
		if (attributedPR == null) continue;
		collectInto(issueSources, closeKeywords, fullMessage, attributedPR);
	}
	console.log(
		`🔗 Source PR(s) bundled in this release: ${
			sourcePRs.size
				? [...sourcePRs]
						.sort((a, b) => a - b)
						.map((n) => `#${n}`)
						.join(", ")
				: "<none>"
		}`
	);

	// Pass 2: for each source PR, sweep its description, its comments, AND its
	// own constituent commit messages for the gh-broker:resolves: marker AND the
	// same keyword forms, all attributed to that source PR.
	//
	// The commit-message sweep is the part Pass 1 cannot do. In the v4 merge-flow
	// a PR lands on next/hotfixes as a merge commit whose subject carries the (#N)
	// but whose message does NOT repeat the Fixes/Closes/Resolves #N keyword; the
	// keyword lives in the PR's individual (parents==1) commits, whose
	// conventional-commit subjects have no (#N). Pass 1 attributes a commit only
	// via a subject (#N), so it skips those commits and their keyword is lost.
	// Reading /pulls/{n}/commits recovers every keyword from the PR's real
	// commits, which is what GitHub's native auto-close would have done had they
	// landed on the default branch. GitHub keeps the pre-squash commits on the PR
	// too, so this also covers squash-flow repos.
	for (const sourcePR of sourcePRs) {
		try {
			const [sourcePRData, comments, prCommits] = await Promise.all([
				api("GET", `/pulls/${sourcePR}`, null, { token, owner, repo }),
				paginate(`/issues/${sourcePR}/comments`, { token, owner, repo }),
				paginate(`/pulls/${sourcePR}/commits`, { token, owner, repo })
			]);
			const source = { body: sourcePRData?.body, comments: comments.items, commits: prCommits.items };
			for (const n of extractResolvedIssues(source, { owner, repo })) {
				if (!issueSources.has(n)) issueSources.set(n, sourcePR);
			}
		} catch (err) {
			console.log(`⚠️ Could not read PR #${sourcePR} (description/comments/commits): ${err.message}`);
		}
	}
	console.log(`🎯 Candidate issue(s) to close: ${issueSources.size}`);

	const closed = [];
	for (const [issueNumber, sourcePR] of [...issueSources.entries()].sort((a, b) => a[0] - b[0])) {
		try {
			const issue = await api("GET", `/issues/${issueNumber}`, null, { token, owner, repo });
			if (issue?.pull_request) {
				console.log(`⏭️ #${issueNumber} is a pull request, not an issue — skipping.`);
				continue;
			}
			if (!issue || issue.state !== "open") {
				console.log(`⏭️ #${issueNumber} already ${issue?.state || "missing"} — skipping.`);
				continue;
			}
			await api("POST", `/issues/${issueNumber}/comments`, { body: releaseCloseComment(releaseVersion, sourcePR) }, { token, owner, repo });
			await api("PATCH", `/issues/${issueNumber}`, { state: "closed", state_reason: "completed" }, { token, owner, repo });
			closed.push(issueNumber);
			console.log(`✅ Closed #${issueNumber} (resolved by #${sourcePR}).`);
		} catch (err) {
			console.log(`⚠️ Could not close #${issueNumber}: ${err.message}`);
		}
	}

	console.log(`✅ Closed ${closed.length} issue(s): ${closed.map((n) => `#${n}`).join(", ") || "<none>"}.`);
	setOutput("closed", closed.join(","));
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((err) => {
		console.error(`::error::${err.message}`);
		process.exit(1);
	});
}
