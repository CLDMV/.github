import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, existsSync, realpathSync, writeSync } from "fs";
import os from "node:os";
import path from "node:path";
import { gitCommand } from "../../utilities/git-utils.mjs";
import { getHumanContributors, isBotAuthor } from "../../../common/utilities/bot-detection.mjs";
import { categorizeCommits } from "../get-commit-range/action.mjs";
import { filterBotCommits, isDependencyUpdate } from "../../../common/utilities/bot-detection.mjs";
import { api } from "../../../github/api/_api/core.mjs";
import { branchesOf, isOwnReleasePr } from "../../../common/utilities/release-pr.mjs";
import { contributorHandles, neutralizeMentionsOutsideCode, pinRelativeLinks } from "../../../github/utilities/release-notes.mjs";

// Get inputs from environment.
// COMMITS_FILE is preferred over COMMITS_INPUT to avoid "Argument list too long" errors
// when the JSON payload is large (many commits).
const COMMITS_FILE = process.env.COMMITS_FILE;
const COMMITS_INPUT = (() => {
	if (COMMITS_FILE) {
		try {
			return readFileSync(COMMITS_FILE, "utf8");
		} catch (err) {
			console.log(`⚠️ Failed to read commits file '${COMMITS_FILE}': ${err.message}. Falling back to COMMITS_INPUT env var.`);
		}
	}
	return process.env.COMMITS_INPUT;
})();
const COMMIT_RANGE_INPUT = process.env.COMMIT_RANGE_INPUT;
const USE_SINGLE_COMMIT_MESSAGE = process.env.USE_SINGLE_COMMIT_MESSAGE === "true";
const GROUP_BY_PR = process.env.GROUP_BY_PR === "true";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY;
// Release version being resolved for this PR (e.g. "4.21.1"). Drives the
// committed-changelog-file lookup below; empty on non-release callers, which
// keeps the file lookup a no-op so the generated changelog is used as before.
const NEW_VERSION = process.env.NEW_VERSION || "";
// Base directory for committed per-version changelog files. Empty (default) =
// search the built-in defaults (`docs/changelog` AND `docs/changelogs`), so
// either the singular or plural convention works out of the box; set it to
// search one specific directory instead.
const CHANGELOG_DIR = process.env.CHANGELOG_DIR || "";
// Optional explicit path template overriding the default lookup order. Supports
// `{version}` and `{major}` placeholders (e.g. `docs/notes/{version}.md`).
const CHANGELOG_FILE = process.env.CHANGELOG_FILE || "";
// Ref the committed changelog's relative links are pinned to. The release-PR
// callers pass the head branch (`next`/`hotfixes`) so the links work during
// review; release-merge moves them to the tag in the squash commit. Empty =
// the release tag `v<version>`.
const CHANGELOG_LINK_REF = process.env.CHANGELOG_LINK_REF || "";
// The caller's own commit-signing bot identity — the same BOT_NAME/BOT_EMAIL
// used elsewhere (e.g. reusable-lint-format.yml) to author+GPG-sign a commit
// locally. That identity is a real GitHub user account, not a GitHub App, so
// it carries no "[bot]" marker and the static patterns in bot-detection.mjs
// can't recognize it. Threading the actual configured values through here —
// rather than hardcoding one org's literal name/email — lets any caller's
// signing identity be recognized correctly. Empty (default) = no additional
// identity beyond the static third-party-bot patterns.
const BOT_NAME = process.env.BOT_NAME || "";
const BOT_EMAIL = process.env.BOT_EMAIL || "";
const KNOWN_BOT = BOT_NAME || BOT_EMAIL ? { name: BOT_NAME, email: BOT_EMAIL } : undefined;

// Collapse CR/LF in caller-influenced values before logging: a newline in
// CHANGELOG_DIR/CHANGELOG_FILE could otherwise emit extra log lines or a GitHub
// Actions workflow command (a line starting with `::`). Formatting only — the
// path-resolution logic still uses the raw value.
const oneLine = (s) => String(s).replace(/[\r\n]+/g, " ");

/**
 * Locate a committed, hand-authored changelog file for the release version and
 * return its contents. Once a maintainer commits the version's changelog to
 * `next`/`hotfixes`, that file — not the auto-generated commit summary — becomes
 * the release-PR body (and, via the repo's `squash_merge_commit_message: PR_BODY`
 * setting, the squash-merge commit message on the release branch). The caller
 * still appends the same contributor block either way, so contributors are never
 * lost when the file omits them. Returns null when no matching, non-empty file
 * exists, so the generator falls back to the commit-derived changelog.
 *
 * Matched by EXACT resolved version — a release NEVER falls back to a different
 * version's file (e.g. 5.7.8 will not use v5.7.0.md); when no file matches the
 * resolved version, the generated changelog is used instead. Lookup (first hit
 * wins), rooted at GITHUB_WORKSPACE, over each base directory (an explicit `dir`
 * searches only it; unset searches both the singular `docs/changelog` and the
 * plural `docs/changelogs`):
 *   0. `fileTemplate` (when set) with `{version}`/`{major}` substituted.
 *   1. `<dir>/v<major>/v<version>.md`  (nested-by-major layout, e.g. slothlet)
 *   2. `<dir>/v<version>.md`           (flat layout, e.g. this repo's docs/changelogs)
 *   3. `<dir>/<version>.md`
 *
 * @param {string} rawVersion - Resolved release version, with or without a leading `v`.
 * @param {string} dir - Changelog base directory; empty searches both `docs/changelog` and `docs/changelogs`.
 * @param {string} fileTemplate - Optional explicit path-template override.
 * @returns {string|null} Trimmed file contents, or null when absent/empty.
 */
function readVersionChangelogFile(rawVersion, dir, fileTemplate) {
	const found = findVersionChangelogFile(rawVersion, dir, fileTemplate);
	return found ? found.content : null;
}

/**
 * Same lookup as readVersionChangelogFile, also returning where the file was
 * found (repo-relative, `/`-separated) so its relative links can be pinned.
 * @param {string} rawVersion - Resolved release version, with or without a leading `v`.
 * @param {string} dir - Changelog base directory; empty searches both defaults.
 * @param {string} fileTemplate - Optional explicit path-template override.
 * @returns {{path: string, content: string}|null} The first non-empty match, or null.
 */
function findVersionChangelogFile(rawVersion, dir, fileTemplate) {
	const version = String(rawVersion || "")
		.trim()
		.replace(/^v/i, "");
	if (!version) return null;
	const root = path.resolve(process.env.GITHUB_WORKSPACE || process.cwd());
	// True when `p` is `root` itself or lies within it. Uses path.relative rather
	// than a `startsWith(root + sep)` prefix test, which mishandles a root that
	// already ends in a separator (e.g. GITHUB_WORKSPACE = "/", where root + sep
	// is "//") and cross-drive paths on Windows (path.relative returns an
	// absolute path there).
	const isInsideRoot = (p) => {
		const rel = path.relative(root, p);
		return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
	};
	const major = version.split(".")[0];
	// An explicit dir searches only that dir; unset searches both the singular
	// and plural spellings of the default so either convention works out of the box.
	const bases = String(dir || "").trim() ? [String(dir).trim().replace(/\/+$/, "")] : ["docs/changelog", "docs/changelogs"];
	const subst = (t) => t.replace(/\{version\}/g, version).replace(/\{major\}/g, major);
	const candidates = [];
	if (fileTemplate && fileTemplate.trim()) candidates.push(subst(fileTemplate.trim()));
	// Exact-version match only. A release must never fall back to a different
	// version's changelog (e.g. 5.7.8 must not use v5.7.0.md — misleading); when
	// nothing matches the resolved version, the generated changelog is used.
	for (const base of bases) {
		candidates.push(`${base}/v${major}/v${version}.md`, `${base}/v${version}.md`, `${base}/${version}.md`);
	}
	for (const rel of candidates) {
		// Resolve and confine to the workspace root. CHANGELOG_DIR/CHANGELOG_FILE
		// are caller-controlled, so a `../` or absolute value could otherwise read
		// files outside GITHUB_WORKSPACE and leak them into the release-PR body
		// (and the squash-merge message). Reject anything that escapes.
		const abs = path.resolve(root, rel);
		if (!isInsideRoot(abs)) {
			console.log(`⚠️ Ignoring changelog path outside the workspace: ${oneLine(rel)}`);
			continue;
		}
		try {
			if (!existsSync(abs)) continue;
			// `abs` is within the workspace, but it may be a symlink whose target
			// is not: readFileSync would follow it and leak external content into
			// the PR body. Resolve the real path and re-confine before reading.
			const real = realpathSync(abs);
			if (!isInsideRoot(real)) {
				console.log(`⚠️ Ignoring changelog path that resolves outside the workspace: ${oneLine(rel)}`);
				continue;
			}
			const content = readFileSync(real, "utf8").trim();
			if (content) {
				console.log(`📄 Found committed changelog file for the release: ${oneLine(rel)}`);
				return { path: path.relative(root, abs).split(path.sep).join("/"), content };
			}
			console.log(`⚠️ Changelog file '${oneLine(rel)}' exists but is empty — ignoring.`);
		} catch (err) {
			console.log(`⚠️ Could not read changelog file '${oneLine(rel)}': ${oneLine(err.message)}`);
		}
	}
	return null;
}

/**
 * Remove a duplicated leading subject line from a commit body.
 * @param {string} subject - Commit subject line.
 * @param {string} body - Commit body text.
 * @returns {string} Body with duplicated leading subject removed.
 */
function removeDuplicatedLeadingSubject(subject, body) {
	if (!body || !subject) {
		return body || "";
	}

	const normalizedBody = body.replace(/\r\n/g, "\n");
	const lines = normalizedBody.split("\n");
	const firstNonEmptyIndex = lines.findIndex((line) => line.trim().length > 0);

	if (firstNonEmptyIndex === -1) {
		return "";
	}

	if (lines[firstNonEmptyIndex].trim().toLowerCase() !== subject.trim().toLowerCase()) {
		return body;
	}

	lines.splice(firstNonEmptyIndex, 1);
	return lines.join("\n").trim();
}

/**
 * Remove internal placeholder contributor lines from markdown release notes.
 * @param {string} content - Markdown release notes content.
 * @returns {string} Sanitized content.
 */
function stripInternalContributorLines(content) {
	if (!content) {
		return "";
	}

	const internalLinePattern = /^\s*(?:[-*]\s*)?(?:\[@?internal\]\([^)]*\)|@?internal)(?:\s*\([^)]*\))?\s*$/i;
	return content
		.replace(/\r\n/g, "\n")
		.split("\n")
		.filter((line) => !internalLinePattern.test(line))
		.join("\n")
		.trim();
}

/**
 * Wrap stray `@name` mentions in a code span so GitHub doesn't ping accounts
 * that only appear in the notes (JSDoc tags such as `@param`, package names).
 * The Contributors block's handles stay live. GitHub's Markdown API says what is
 * code; without it the line-based scanner runs.
 * @param {string} content - Markdown content.
 * @param {string} [token] - GitHub token for the Markdown API.
 * @returns {Promise<string>} Content with prose mentions in code spans.
 */
async function neutralizeNotes(content, token) {
	return neutralizeMentionsOutsideCode(content, contributorHandles(content), { token });
}

/**
 * Remove co-author trailers from rendered markdown body.
 * Contributor attribution is handled in the deduped details section.
 * @param {string} content - Markdown content that may include trailers.
 * @returns {string} Content without Co-authored-by trailer lines.
 */
function stripCoAuthorTrailers(content) {
	if (!content) {
		return "";
	}

	const lines = content.replace(/\r\n/g, "\n").split("\n");
	const normalizedLines = [];

	for (const line of lines) {
		if (!/^\s*co-authored-by\s*:/i.test(line)) {
			normalizedLines.push(line);
		}
	}

	return normalizedLines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * Remove existing contributor details sections from markdown.
 * This prevents duplicated contributor blocks when regenerating notes.
 * @param {string} content - Markdown content that may include contributor details blocks.
 * @returns {string} Content without contributor details sections.
 */
function stripContributorDetailsSections(content) {
	if (!content) {
		return "";
	}

	return content
		.replace(/\n?<details>\s*\n<summary>\s*👥\s*Contributors\s*<\/summary>[\s\S]*?<\/details>\s*/gi, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * Convert a contributor identity to a GitHub @mention where possible.
 * @param {string} linkedAuthor - Normalized linked author string.
 * @param {string} fallbackAuthor - Raw author fallback.
 * @returns {string|null} GitHub mention (e.g. @user) or null.
 */
function toGitHubMention(linkedAuthor, fallbackAuthor) {
	const normalizedLinkedAuthor = (linkedAuthor || "").trim();
	const normalizedFallbackAuthor = (fallbackAuthor || "").trim();

	const linkMatch = normalizedLinkedAuthor.match(/^\[@([^\]]+)\]\(https:\/\/github\.com\/(?:apps\/)?[^)]+\)$/i);
	if (linkMatch) {
		return `@${linkMatch[1]}`;
	}

	if (normalizedLinkedAuthor.startsWith("@")) {
		return normalizedLinkedAuthor.split(/\s+/)[0];
	}

	if (normalizedFallbackAuthor.startsWith("@")) {
		return normalizedFallbackAuthor.split(/\s+/)[0];
	}

	return null;
}

/**
 * Extract a pull request number from release text.
 * @param {string} text - Subject/body text potentially containing PR reference.
 * @returns {number|null} Parsed PR number.
 */
/**
 * Look up a commit's associated pull request via GitHub's REST API.
 * Returns the first associated PR number, or null when none / on error.
 * Used to annotate commit lines in the changelog with `(#N)` when the
 * commit's subject doesn't already carry the reference (e.g. commits
 * brought in by a "create a merge commit" PR rather than a rebase-merge).
 * @param {string} sha - Commit SHA.
 * @param {string} owner - Repo owner.
 * @param {string} repo - Repo name.
 * @param {string} token - GitHub token.
 * @returns {Promise<number|null>}
 */
/**
 * Filter out commits whose patch content is already on the base branch.
 *
 * Stacked PRs that target `next`/`hotfixes` can carry commits that have
 * since been merged into the target via earlier PRs — under "Create a
 * merge commit" the original commits land on the target with their
 * original SHAs preserved, so a simple `git log base..HEAD` range still
 * includes them in subsequent stacked PRs because they're not in the
 * old PR-branch's history.
 *
 * `git cherry <base> <head>` marks each commit in `base..head` with `+`
 * (patch not yet on base) or `-` (patch already on base, by patch-id).
 * Filtering out the `-` entries removes the duplicates from the rendered
 * changelog body without depending on SHA equality.
 *
 * Best-effort: any failure (e.g. ranges that can't be cherry-checked)
 * returns the input commits unchanged and logs a warning.
 *
 * @param {Array} commits
 * @param {string} commitRange - "base..head" string.
 * @returns {Array}
 */
/**
 * Drop merge commits from the changelog list. Under v4's merge-commit-only
 * policy on `next`/`hotfixes`, every merged PR leaves both a merge commit
 * (with a subject like `<PR title> (#N)`) AND the original commits intact
 * on the target branch. The merge commit is structural — it joins the two
 * histories — but it isn't a real change-bearing commit; the contributor's
 * original commits are what describe the change. Listing both produces the
 * duplicated lines we see in release PR bodies today.
 *
 * Identifies merge commits via `git rev-parse --no-merges` — or equivalently
 * `git log --merges --format=%H <range>` to enumerate the merges then filter
 * those SHAs out of the commits array. One git call total.
 *
 * Best-effort: any failure returns the input commits unchanged and logs a
 * warning. Runs before augmentCommitsWithPRRefs so the merge commits don't
 * cost API lookups.
 *
 * @param {Array} commits
 * @param {string} commitRange - "base..head" string for the merge enumeration.
 * @returns {Array}
 */
function filterMergeCommits(commits, commitRange) {
	if (!Array.isArray(commits) || commits.length === 0) return commits;
	if (!commitRange || !commitRange.includes("..")) return commits;
	try {
		// `%h` (short SHA) matches what get-commit-range stores in c.hash
		// (sliced to 7 chars). Using `%H` (full 40-char) here would silently
		// no-op the filter: mergeSet.has(c.hash) is always false when one
		// side is 40 chars and the other 7.
		const out = gitCommand(["log", "--merges", "--format=%h", "--end-of-options", commitRange], true);
		const mergeSet = new Set(
			String(out)
				.split("\n")
				.map((s) => s.trim())
				.filter(Boolean)
		);
		if (mergeSet.size === 0) return commits;
		const kept = commits.filter((c) => {
			const sha = c?.hash || c?.sha;
			if (!sha) return true;
			return !mergeSet.has(sha);
		});
		console.log(`🌳 Dropped ${commits.length - kept.length} merge commit(s) from changelog.`);
		return kept;
	} catch (err) {
		console.log(`⚠️ Merge-commit filter skipped: ${err.message}`);
		return commits;
	}
}

function filterAlreadyAppliedByPatchId(commits, commitRange) {
	if (!Array.isArray(commits) || commits.length === 0) return commits;
	if (!commitRange || !commitRange.includes("..")) return commits;
	const match = commitRange.match(/^(.+?)\.{2,3}(.+)$/);
	if (!match) return commits;
	const [, baseRef, headRef] = match;
	try {
		const out = gitCommand(["cherry", "--end-of-options", baseRef, headRef], true);
		const alreadyApplied = new Set();
		for (const line of String(out).split("\n")) {
			const m = line.match(/^-\s+([0-9a-f]{7,40})/);
			if (m) alreadyApplied.add(m[1]);
		}
		if (alreadyApplied.size === 0) return commits;
		const kept = commits.filter((c) => {
			const sha = c?.hash || c?.sha;
			if (!sha) return true;
			return !alreadyApplied.has(sha);
		});
		console.log(`🔁 Dropped ${commits.length - kept.length} commits already on ${baseRef} (by patch-id).`);
		return kept;
	} catch (err) {
		console.log(`⚠️ Patch-id dedup skipped: ${err.message}`);
		return commits;
	}
}

/**
 * Resolve a commit SHA to its introducing PR number, ignoring the long-running
 * release PR. GitHub's /commits/{sha}/pulls returns every PR a commit appears
 * in (introducing PR AND any release PR currently bundling it), in arbitrary
 * order. Picking prs[0] blindly misattributes ~half the commits to the release
 * PR; this helper filters our own release PRs (`next` / `hotfixes` into
 * `master`, `main` or the default branch) and prefers merged-then-oldest within what remains.
 *
 * @param {string} sha - Commit SHA (any length GitHub accepts).
 * @param {string} owner
 * @param {string} repo
 * @param {string} token - PAT or App installation token.
 * @returns {Promise<number|null>} Introducing PR number, or null on no-match / lookup failure.
 */
async function findAssociatedPullNumber(sha, owner, repo, token) {
	// Caller (augmentCommitsWithPRRefs) already validates sha/owner/repo/token,
	// so no internal precondition check — CodeQL would flag it as dead code.
	try {
		const prs = await api("GET", `/commits/${sha}/pulls`, null, { token, owner, repo });
		if (!Array.isArray(prs) || prs.length === 0) return null;

		// A commit can appear in BOTH the feature PR that introduced it AND
		// the long-running release PR (next→master / hotfixes→master) that
		// currently bundles it. GitHub returns both in arbitrary order, so
		// picking prs[0] blindly misattributes commits to the release PR ~
		// half the time and even causes the release PR to show up as a
		// "group" inside its own changelog body.
		//
		// Filter out our own release PRs so only introducing PRs remain.
		// Within what's left, prefer merged over open (the introducing PR is
		// almost always merged by the time we render), then prefer the
		// lowest number (the oldest PR — the one that actually introduced
		// the commit, in the stacked-PR case).
		// DEFAULT_BRANCH, when set, is the default branch; otherwise the PR's own.
		// master and main count besides it.
		const known = { repository: `${owner}/${repo}`, defaultBranch: (process.env.DEFAULT_BRANCH || "").trim() };
		const candidates = prs.filter((p) => !isOwnReleasePr(branchesOf(p, known)) && typeof p?.number === "number");
		if (candidates.length === 0) return null;
		candidates.sort((a, b) => {
			const aMerged = !!a.merged_at;
			const bMerged = !!b.merged_at;
			if (aMerged !== bMerged) return aMerged ? -1 : 1; // merged first
			return a.number - b.number; // older PR first
		});
		return candidates[0].number;
	} catch (err) {
		console.log(`⚠️ Could not look up PR for ${String(sha).slice(0, 7)}: ${err.message}`);
		return null;
	}
}

/**
 * For each commit, ensure its subject carries a `(#N)` PR reference. When
 * the subject already has one (rebase-merged from a feature PR), it's left
 * alone. When it doesn't, the bot queries the GitHub API to find the
 * associated PR and appends the ref. Failures are logged and ignored —
 * the changelog falls back to just the subject + sha in that case.
 *
 * Mutates and returns the same array (so categorization that already ran
 * is preserved).
 *
 * @param {Array} commits
 * @param {string} owner
 * @param {string} repo
 * @param {string} token
 * @returns {Promise<Array>}
 */
async function augmentCommitsWithPRRefs(commits, owner, repo, token) {
	if (!Array.isArray(commits) || commits.length === 0) return commits;
	if (!owner || !repo || !token) {
		console.log("⚠️ Skipping PR-ref augmentation (missing owner/repo/token).");
		return commits;
	}
	let augmented = 0;
	for (const c of commits) {
		if (!c || typeof c.subject !== "string") continue;
		if (/\(#\d+\)/.test(c.subject)) continue;
		const sha = c.hash || c.sha;
		if (!sha) continue;
		const prNumber = await findAssociatedPullNumber(sha, owner, repo, token);
		if (prNumber) {
			c.subject = `${c.subject} (#${prNumber})`;
			augmented++;
		}
	}
	if (augmented > 0) {
		console.log(`🔗 Augmented ${augmented} commit subject(s) with PR refs.`);
	}
	return commits;
}

/**
 * Render a section's commits grouped by their associated PR number. Each PR
 * group looks like:
 *
 *   - #48
 *     - fix(changelog): drop merge commits... (7ccdfde)
 *     - fix(changelog): another commit... (deadbee)
 *
 * PRs are sorted newest-first by number. Commits that don't carry a `(#N)`
 * ref — direct pushes to the integration branch, augmentation failures —
 * are emitted at the bottom of the section as flat bullets.
 *
 * @param {Array} sectionCommits
 * @param {string} owner
 * @param {string} repo
 * @param {string} token
 * @returns {Promise<string>}
 */
async function renderSectionGroupedByPR(sectionCommits, owner, repo, token) {
	if (!Array.isArray(sectionCommits) || sectionCommits.length === 0) return "";

	const byPR = new Map();
	const noPR = [];
	for (const c of sectionCommits) {
		const subject = (c && typeof c.subject === "string" ? c.subject : "") || "";
		const m = subject.match(/\(#(\d+)\)/);
		let prNumber = m ? Number(m[1]) : null;
		// Belt-and-suspenders: when the subject doesn't already carry a
		// `(#N)` ref AND augmentCommitsWithPRRefs didn't get to inject one
		// (e.g. the token wasn't passed, or the API call failed for this
		// SHA), try the lookup one more time here. Cheap on cache hits;
		// degrades gracefully when offline.
		if (!prNumber && owner && repo && token) {
			const sha = c?.hash || c?.sha;
			if (sha) prNumber = await findAssociatedPullNumber(sha, owner, repo, token);
		}
		if (prNumber) {
			if (!byPR.has(prNumber)) byPR.set(prNumber, []);
			byPR.get(prNumber).push(c);
		} else {
			noPR.push(c);
		}
	}

	const prNumbers = Array.from(byPR.keys()).sort((a, b) => b - a);

	// Blank line between PR groups makes GitHub render each group as its own
	// "loose" list item — visually separated, but the nested commits stay
	// attached to their parent bullet. The parent `#N` is only a GitHub
	// render-time link; the children carry the searchable subject text +
	// commit SHAs.
	const groups = [];
	for (const n of prNumbers) {
		let group = `- #${n}\n`;
		for (const c of byPR.get(n)) {
			// Strip the trailing `(#N)` since it's already on the parent line.
			const subject = (c.subject || "").replace(/\s*\(#\d+\)\s*$/, "");
			group += `  - ${subject} (${c.hash})\n`;
		}
		groups.push(group);
	}

	let out = groups.join("\n");

	if (noPR.length > 0) {
		if (out.length > 0) out += "\n";
		for (const c of noPR) {
			out += `- ${c.subject} (${c.hash})\n`;
		}
	}

	return out;
}

function extractPullRequestNumber(text) {
	if (!text) {
		return null;
	}

	const parenMatch = text.match(/\(#(\d+)\)/);
	if (parenMatch) {
		return Number(parenMatch[1]);
	}

	const hashMatch = text.match(/(?:^|\s)#(\d+)(?:\s|$)/);
	if (hashMatch) {
		return Number(hashMatch[1]);
	}

	return null;
}

/**
 * Get contributor @mentions from a pull request's commits.
 * @param {number|null} pullNumber - Pull request number.
 * @param {string} token - GitHub API token.
 * @param {string} repository - Repository in owner/repo format.
 * @param {{name?: string, email?: string}} [knownBot] - Caller's signing-bot identity, excluded.
 * @returns {Promise<Set<string>>} Set of @mention strings.
 */
async function getContributorMentionsFromPullRequest(pullNumber, token, repository, knownBot) {
	const mentions = new Set();

	if (!pullNumber || !token || !repository) {
		return mentions;
	}

	try {
		let page = 1;
		const perPage = 100;

		while (true) {
			const prCommits = await api("GET", `/repos/${repository}/pulls/${pullNumber}/commits?per_page=${perPage}&page=${page}`, null, {
				token
			});

			if (!Array.isArray(prCommits) || prCommits.length === 0) {
				break;
			}

			for (const prCommit of prCommits) {
				const login = prCommit?.author?.login;
				if (!login || isBotAuthor(prCommit.commit?.author?.name, prCommit.commit?.author?.email, knownBot)) {
					continue;
				}

				const lowerLogin = login.toLowerCase();
				if (lowerLogin === "internal" || lowerLogin.includes("[bot]")) {
					continue;
				}

				mentions.add(`@${login}`);
			}

			if (prCommits.length < perPage) {
				break;
			}

			page += 1;
		}
	} catch (error) {
		console.warn(`Failed to load PR contributors for #${pullNumber}:`, error.message);
	}

	return mentions;
}

/**
 * Extract the trailing `(#N)` PR reference from a squash-merge commit subject.
 * GitHub appends `(#N)` to a squash commit's subject, so a release commit like
 * `release: v3.16.2 - … (#387)` yields 387. Anchored to the end so a `(#N)` that
 * happens to appear inside the description isn't mistaken for the PR ref.
 * @param {string} subject - Commit subject line.
 * @returns {number|null} The PR number, or null when absent.
 */
function extractTrailingPrNumber(subject) {
	const m = (subject || "").match(/\(#(\d+)\)\s*$/);
	return m ? Number(m[1]) : null;
}

/**
 * Recover a release's notes from its source PR body. A `next → master` (or
 * `hotfixes → master`) squash can land title-only — an empty commit body despite
 * the repo's `squash_merge_commit_message: PR_BODY` setting — which strips the
 * curated changelog + coverage from the Release and tag. When that happens the
 * release PR still holds the full artifact, so fetch its body via the trailing
 * `(#N)` ref. Best-effort: returns "" on any miss/failure (no ref, no token, API
 * error) so callers fall back to the commit-message behaviour. See #298.
 * @param {string} subject - Release commit subject (carries the `(#N)` ref).
 * @param {string} token - GitHub API token (needs `pull-requests: read`).
 * @returns {Promise<string>} The PR body (trimmed), or "" when unavailable.
 */
async function recoverReleaseNotesFromPullBody(subject, token) {
	if (!token || !GITHUB_REPOSITORY) return "";
	const pullNumber = extractTrailingPrNumber(subject);
	if (!pullNumber) return "";
	const [owner, repo] = GITHUB_REPOSITORY.split("/");
	try {
		const pr = await api("GET", `/pulls/${pullNumber}`, null, { token, owner, repo });
		const body = pr && typeof pr.body === "string" ? pr.body.trim() : "";
		if (body) {
			console.log(`📝 Release commit body empty — recovered notes from PR #${pullNumber} body (${body.length} chars) [#298]`);
		}
		return body;
	} catch (error) {
		console.log(`⚠️ Could not fetch PR #${pullNumber} body for release notes: ${error.message}`);
		return "";
	}
}

/**
 * Extract co-author identities from commit body text.
 * @param {string} body - Commit message body.
 * @returns {Array<{author: string, email: string}>} Co-author identities.
 */
function extractCoAuthorIdentitiesFromBody(body) {
	if (!body) {
		return [];
	}

	const identities = [];
	const coAuthorRegex = /^\s*co-authored-by\s*:\s*(.+?)\s*<([^>]+)>\s*$/gim;
	let match = coAuthorRegex.exec(body);

	while (match) {
		identities.push({
			author: (match[1] || "").trim(),
			email: (match[2] || "").trim()
		});
		match = coAuthorRegex.exec(body);
	}

	return identities;
}

/**
 * Extract @mentions from existing contributor details sections in markdown text.
 * @param {string} body - Markdown body content.
 * @returns {Set<string>} Set of @mention strings found in contributor details blocks.
 */
function extractMentionsFromContributorDetailsSections(body) {
	const mentions = new Set();

	if (!body) {
		return mentions;
	}

	const detailsPattern = /<details>\s*\n<summary>\s*👥\s*Contributors\s*<\/summary>([\s\S]*?)<\/details>/gi;
	let detailsMatch = detailsPattern.exec(body);

	while (detailsMatch) {
		const sectionBody = detailsMatch[1] || "";
		const mentionPattern = /(^|[^\w])@([a-z\d](?:[a-z\d-]{0,38}))/gim;
		let mentionMatch = mentionPattern.exec(sectionBody);

		while (mentionMatch) {
			mentions.add(`@${mentionMatch[2]}`);
			mentionMatch = mentionPattern.exec(sectionBody);
		}

		detailsMatch = detailsPattern.exec(body);
	}

	return mentions;
}

/**
 * Collect contributor @mentions from existing contributor details sections in commits.
 * @param {Array} commits - Commit objects.
 * @returns {Set<string>} Set of @mention strings.
 */
function getExistingDetailsMentionsFromCommits(commits) {
	const mentions = new Set();

	for (const commit of commits) {
		const existingMentions = extractMentionsFromContributorDetailsSections(commit?.body || "");
		for (const mention of existingMentions) {
			mentions.add(mention);
		}
	}

	return mentions;
}

/**
 * Convert co-author commit trailers into GitHub @mentions.
 * @param {Array} commits - Commit objects.
 * @param {string} token - GitHub token for optional user lookup.
 * @param {{name?: string, email?: string}} [knownBot] - Caller's signing-bot identity, excluded.
 * @returns {Promise<Set<string>>} Set of @mention strings.
 */
async function getCoAuthorMentionsFromCommits(commits, token, knownBot) {
	const mentions = new Set();

	for (const commit of commits) {
		const coAuthors = extractCoAuthorIdentitiesFromBody(commit?.body || "");
		for (const coAuthor of coAuthors) {
			if (isBotAuthor(coAuthor.author, coAuthor.email, knownBot)) continue;
			const linkedAuthor = await convertAuthorToGitHubLink(coAuthor.author, coAuthor.email, token);
			const mention = toGitHubMention(linkedAuthor, coAuthor.author);

			if (!mention) {
				continue;
			}

			const normalizedMention = mention.toLowerCase();
			if (normalizedMention === "@internal" || normalizedMention.includes("internal") || normalizedMention.includes("[bot]")) {
				continue;
			}

			mentions.add(mention);
		}
	}

	return mentions;
}

/**
 * Build a collapsible contributors section with @mentions.
 * @param {Array} commits - Commit objects.
 * @param {string} token - GitHub token for user lookups.
 * @param {boolean} enablePullRequestLookup - Whether PR-based contributor lookup should run.
 * @param {{name?: string, email?: string}} [knownBot] - Caller's own signing-bot identity (BOT_NAME/BOT_EMAIL), excluded from contributors the same way the static bot patterns are.
 * @returns {Promise<string>} Markdown details section or empty string.
 */
async function buildContributorMentionsDetails(commits, token, enablePullRequestLookup = false, knownBot) {
	const contributors = getHumanContributors(commits, knownBot);
	// First commit SHA per contributor identity (`author|email`, the same key
	// getHumanContributors dedupes on), so each contributor can be resolved
	// through the commits API's author link (#847).
	const contributorShaByKey = new Map();
	for (const commit of commits || []) {
		const sha = commit?.hash || commit?.sha;
		if (!sha || contributorShaByKey.has(`${commit.author || ""}|${commit.email || ""}`)) {
			continue;
		}
		contributorShaByKey.set(`${commit.author || ""}|${commit.email || ""}`, sha);
	}
	const uniqueMentions = new Set();
	let prMentions = new Set();
	const coAuthorMentions = await getCoAuthorMentionsFromCommits(commits, token, knownBot);
	const existingDetailsMentions = getExistingDetailsMentionsFromCommits(commits);

	if (enablePullRequestLookup) {
		const releaseCommitWithPr = commits.find((commit) => commit?.subject && /\(#\d+\)/.test(commit.subject));
		const pullNumber = releaseCommitWithPr ? extractPullRequestNumber(releaseCommitWithPr.subject) : null;
		prMentions = await getContributorMentionsFromPullRequest(pullNumber, token, GITHUB_REPOSITORY, knownBot);
	}

	for (const mention of prMentions) {
		const normalizedMention = mention.toLowerCase();
		if (normalizedMention === "@internal" || normalizedMention.includes("internal")) {
			continue;
		}

		uniqueMentions.add(mention);
	}

	for (const mention of coAuthorMentions) {
		const normalizedMention = mention.toLowerCase();
		if (normalizedMention === "@internal" || normalizedMention.includes("internal")) {
			continue;
		}

		uniqueMentions.add(mention);
	}

	for (const mention of existingDetailsMentions) {
		const normalizedMention = mention.toLowerCase();
		if (normalizedMention === "@internal" || normalizedMention.includes("internal") || normalizedMention.includes("[bot]")) {
			continue;
		}

		uniqueMentions.add(mention);
	}

	for (const contributor of contributors) {
		const sha = contributorShaByKey.get(`${contributor.author}|${contributor.email}`);
		const linkedAuthor = await convertAuthorToGitHubLink(contributor.author, contributor.email, token, sha);
		const mention = toGitHubMention(linkedAuthor, contributor.author);

		if (!mention) {
			continue;
		}

		const normalizedMention = mention.toLowerCase();
		if (normalizedMention === "@internal" || normalizedMention.includes("internal")) {
			continue;
		}

		uniqueMentions.add(mention);
	}

	if (uniqueMentions.size === 0) {
		return "";
	}

	const mentionLines = Array.from(uniqueMentions)
		.sort((a, b) => a.localeCompare(b))
		.map((mention) => `- ${mention}`)
		.join("\n");

	return `\n\n<details>\n<summary>👥 Contributors</summary>\n\n${mentionLines}\n\n</details>`;
}

/**
 * Stash for the release commit's `Co-authored-by:` trailer block. Set at each site that builds the
 * contributor @mention details (same commits, same execution path), then emitted by `main()` as the
 * `co-authors` output so `update-pr-changelog` can place it dead-last in the PR body.
 * @type {string}
 */
let coAuthorsBlock = "";

/**
 * Derive the co-author dedup key for an email. A GitHub noreply address
 * (`{id}+{login}@users.noreply.github.com` or bare `{login}@users.noreply.github.com`) identifies the
 * SAME account either way — which variant a given commit carries depends only on whether the "keep my
 * email private" ID-prefixed form was active on the machine/account that made it, not on who the
 * contributor is. Keying dedup on the raw email (as a plain string) treats those as two different
 * people; keying on the extracted login collapses them to one. A non-noreply email has no such
 * variant and dedupes on itself, as before.
 * @param {string} email - Commit author (or trailer) email.
 * @returns {{key: string, idPrefixed: boolean}} Lowercased dedup key, and whether this variant carries
 *   the numeric ID prefix (preferred when two variants collide — see {@link buildCoAuthorTrailers}).
 */
function coAuthorIdentityKey(email) {
	const mail = (email || "").trim();
	const noreplyMatch = mail.match(/^(?:(\d+)\+)?([^@]+)@users\.noreply\.github\.com$/i);
	if (noreplyMatch) return { key: `gh:${noreplyMatch[2].toLowerCase()}`, idPrefixed: Boolean(noreplyMatch[1]) };
	return { key: `email:${mail.toLowerCase()}`, idPrefixed: false };
}

/**
 * Build the release commit's `Co-authored-by:` trailer block for the human contributors — a markdown
 * @mention gives no contributor-graph credit, only a trailer does. Returned with a leading
 * `<!-- co-authors -->` marker line and the trailers as the final paragraph; the marker is a separate
 * preceding paragraph (blank line between), so it lets other body editors (e.g. update-pr-coverage)
 * find and stay ABOVE this block without breaking GitHub's rule that co-author trailers must be the
 * commit message's last paragraph. Deduped by GitHub login where the email is a noreply address (so the
 * same account's ID-prefixed and bare noreply variants collapse to one trailer instead of crediting the
 * account twice under different-looking lines — see {@link coAuthorIdentityKey}), else by email; bots
 * and the caller's own signing bot excluded.
 * @param {Array<{author?: string, email?: string, body?: string}>} commits - Release-range commits.
 * @param {{name?: string, email?: string}} [knownBot] - Caller's signing-bot identity, excluded.
 * @returns {string} The `<!-- co-authors -->` block, or "" when there are no human contributors.
 */
function buildCoAuthorTrailers(commits, knownBot) {
	const byKey = new Map();
	const add = (author, email) => {
		const name = (author || "").trim();
		const mail = (email || "").trim();
		if (!name || !mail) return;
		if (isBotAuthor(name, mail, knownBot)) return;
		const { key, idPrefixed } = coAuthorIdentityKey(mail);
		const existing = byKey.get(key);
		// Prefer the ID-prefixed noreply variant (the form GitHub's own merge/squash commits use) when
		// two variants of the same account collide, so the choice is deterministic rather than whichever
		// commit happened to be seen first; otherwise keep the first-seen entry so re-runs stay stable.
		if (!existing || (idPrefixed && !existing.idPrefixed)) byKey.set(key, { name, mail, idPrefixed });
	};
	// Commit authors (getHumanContributors already drops bots + internal placeholders) plus any
	// Co-authored-by trailers carried in the commit bodies, deduped by identity.
	for (const c of getHumanContributors(commits || [], knownBot)) add(c.author, c.email);
	for (const c of commits || []) {
		for (const co of extractCoAuthorIdentitiesFromBody(c?.body || "")) add(co.author, co.email);
	}
	const lines = Array.from(byKey.values())
		.map(({ name, mail }) => `Co-authored-by: ${name} <${mail}>`)
		.sort((a, b) => a.localeCompare(b));
	return lines.length ? `<!-- co-authors -->\n\n${lines.join("\n")}` : "";
}

/**
 * Cache of commit SHA → the login GitHub's commits API links to the commit's
 * author (the top-level `author.login`). Populated by fetchCommitAuthorLogin.
 * @type {Map<string, string|null>}
 */
const commitAuthorLoginCache = new Map();

/**
 * Resolve the login GitHub links a commit's author to, from the commits API's
 * top-level `author` object. GitHub computes that link against emails VERIFIED
 * on the account (a signed "Verified" commit always carries it), so it works
 * even when the commit email is private on the account — which the
 * /search/users lookup in convertAuthorToGitHubLink cannot see (#847).
 * Results are cached per SHA; failures resolve to null so callers fall through
 * to the email-based paths.
 *
 * The single caller (convertAuthorToGitHubLink) guarantees `sha` and `token`
 * are set before calling — this does not duplicate that check. Only
 * `GITHUB_REPOSITORY` can be missing here.
 * @param {string} sha - Commit SHA (any length GitHub accepts); guaranteed set by the caller.
 * @param {string} token - GitHub API token; guaranteed set by the caller.
 * @returns {Promise<string|null>} The linked login, or null when unlinked/unavailable.
 */
async function fetchCommitAuthorLogin(sha, token) {
	if (!GITHUB_REPOSITORY) {
		return null;
	}

	const key = String(sha);
	if (commitAuthorLoginCache.has(key)) {
		return commitAuthorLoginCache.get(key);
	}

	let login = null;
	try {
		const commitData = await api("GET", `/repos/${GITHUB_REPOSITORY}/commits/${key}`, null, { token });
		login = commitData?.author?.login || null;
	} catch (error) {
		console.warn(`Could not resolve the linked account for commit ${key.slice(0, 7)}:`, error.message);
	}

	commitAuthorLoginCache.set(key, login);
	return login;
}

/**
 * Look up GitHub username from email address using GitHub API.
 * The one caller, convertAuthorToGitHubLink, only calls this with a non-empty
 * email and a token.
 * @param {string} email - Email address to look up (non-empty)
 * @param {string} token - GitHub API token (non-empty)
 * @returns {Promise<string|null>} GitHub username or null if not found
 */
async function lookupGitHubUsernameByEmail(email, token) {
	try {
		// Use GitHub search API to find users by email
		// Note: This only works for public emails or emails in commits
		const searchResult = await api("GET", `/search/users?q=${encodeURIComponent(email)}+in:email`, null, { token });

		if (searchResult && searchResult.items && searchResult.items.length > 0) {
			// Return the first match (most relevant)
			return searchResult.items[0].login;
		}

		return null;
	} catch (error) {
		console.warn(`Failed to lookup username for email ${email}:`, error.message);
		return null;
	}
}

/**
 * Convert an author identity to a GitHub username/link.
 * The PRIMARY resolution is the commits API's top-level `author.login` for the
 * commit itself (pass `sha`) — the verification-backed link GitHub computes,
 * present even when the commit email is private on the account (#847). Kept as
 * fallbacks for unsigned/unlinked commits: local noreply-email parsing, then
 * the /search/users email lookup (public emails only), then `Name (email)`.
 * @param {string} author - Author name from git commit
 * @param {string} email - Author email from git commit
 * @param {string} token - GitHub API token for lookups
 * @param {string} [sha] - The commit's own SHA, enabling the commits-API
 *   author-link resolution. Only pass a commit's own SHA — a co-author trailer
 *   must not be attributed to the commit author's account.
 * @returns {Promise<string>} GitHub user link or original name if can't convert
 */
async function convertAuthorToGitHubLink(author, email, token, sha) {
	if (sha && token) {
		const linkedLogin = await fetchCommitAuthorLogin(sha, token);
		if (linkedLogin) {
			return linkedLogin.endsWith("[bot]")
				? `[@${linkedLogin}](https://github.com/apps/${linkedLogin.replace(/\[bot\]$/, "")})`
				: `[@${linkedLogin}](https://github.com/${linkedLogin})`;
		}
	}

	if (!email) {
		return author; // fallback to name if no email
	}

	// Handle GitHub noreply emails which contain the actual username
	const noreplyMatch = email.match(/^(\d+\+)?([^@]+)@users\.noreply\.github\.com$/);
	if (noreplyMatch) {
		const username = noreplyMatch[2];
		if (username.endsWith("[bot]")) {
			// Bot users
			const botName = username.replace("[bot]", "");
			return `[@${username}](https://github.com/apps/${botName})`;
		} else {
			// Regular users
			return `[@${username}](https://github.com/${username})`;
		}
	}

	// Handle GitHub app bot emails: {user-id}+{app-slug}[bot]@users.noreply.github.com
	const botMatch = email.match(/^(\d+)\+([^@]+\[bot\])@users.noreply.github\.com$/);
	if (botMatch) {
		const botUsername = botMatch[2];
		const botName = botUsername.replace("[bot]", "");
		return `[@${botUsername}](https://github.com/apps/${botName})`;
	}

	// Handle action@github.com (GitHub Actions bot)
	if (email === "action@github.com" || email === "actions@github.com") {
		return "[@github-actions[bot]](https://github.com/apps/github-actions)";
	}

	// For any other email, try GitHub API lookup
	if (token) {
		try {
			const username = await lookupGitHubUsernameByEmail(email, token);
			if (username) {
				return `[@${username}](https://github.com/${username})`;
			}
		} catch (error) {
			console.warn(`API lookup failed for ${email}:`, error.message);
		}
	}

	// Fallback to original author name with email info
	return `${author} (${email})`;
}

/**
 * Fail loud when a commit-range endpoint isn't present in this checkout.
 *
 * Git can't read a range whose base or head sha is missing locally. Checking
 * here names the missing one before any changelog is written. One goes missing
 * when an upstream step feeds a sha created via the GitHub API but never
 * fetched into this job's local .git
 * (see github/steps/get-pr-commit-range). A range that resolves but simply
 * matches no commits is legitimate and passes. Only proper `base..head` ranges
 * with both endpoints present are checked; anything else (a bare ref, a
 * tag-less `..HEAD`) is left untouched.
 * @param {string} range - "base..head" (or "base...head") range string.
 * @throws {Error} When an endpoint doesn't resolve to a commit locally.
 */
function assertRangeResolvable(range) {
	if (!range) return;
	const m = range.match(/^(.+?)\.{2,3}(.+)$/);
	if (!m) return;
	for (const endpoint of [m[1], m[2]]) {
		const resolved = gitCommand(["rev-parse", "--verify", "--quiet", "--end-of-options", `${endpoint}^{commit}`], true);
		if (!resolved) {
			throw new Error(
				`Commit range endpoint '${endpoint}' (from range '${range}') is not present in this checkout — ` +
					`refusing to generate an empty changelog from an unresolvable range. This usually means a commit ` +
					`was created via the GitHub API but never fetched locally (see get-pr-commit-range).`
			);
		}
	}
}

// Closing keywords + issue-reference forms, mirroring the closing-keyword regex
// in github/steps/close-resolved-issues (`ISSUE_REF` + `CLOSE_KW_RE` — the
// enforcement side of the same rule): fix/fixes/fixed, close/closes/closed,
// resolve/resolves/resolved, case-insensitive, each followed by `#N`,
// `[#N](url)`, `owner/repo#N`, `[owner/repo#N](url)` or an issue URL. Bare
// `Refs #N` / `For #N` / `Part of #N` never match — no keyword. The
// markdown-link label wins over its URL, so `[#N](<other-repo url>)` reads as a
// same-repo ref, exactly as extractCloseKeywords reads it. Unlike the
// enforcement side this keeps cross-repo refs and preserves the keyword as
// written, because the section it feeds is display text, not an issue close.
// Groups: 1 = keyword; 2/3/4 = owner/repo/number of a `#N`-style ref;
// 5/6/7 = owner/repo/number of an issue URL.
const CLOSING_REF_RE =
	/\b(fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s+\[?(?:(?:([\w.-]+)\/([\w.-]+))?#(\d+)\b|https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\b)/gi;

/**
 * One closing-keyword issue reference (`Resolves #80`, `fixes
 * other-owner/other-repo#81`, …) found in a commit message.
 * @typedef {object} ClosingRef
 * @property {string} keyword - The keyword exactly as written in the commit.
 * @property {string|null} owner - Repository owner; null for a bare same-repo `#N` ref.
 * @property {string|null} repo - Repository name; null for a bare same-repo `#N` ref.
 * @property {number} number - Issue number.
 */

/**
 * Extract every closing-keyword issue reference from a list of commit messages
 * (each the FULL message — subject + body), keeping first-seen order and
 * deduplicating identical keyword+ref pairs (case-insensitively; a qualified
 * ref naming `repository` collapses to its bare `#N` form, so `Fixes #5` and
 * `Fixes owner/repo#5` don't list the same issue twice). This is the
 * display-side counterpart of close-resolved-issues' extractCloseKeywords: the
 * PR-body refresh used to discard a hand-added closing keyword, so the
 * generator re-surfaces the keyword from its durable home — the commit
 * message — on every refresh (#849).
 * @param {string[]} messages - Commit messages (subject + body).
 * @param {{owner?: string, repo?: string}} [repository] - The PR's own repo, for same-repo normalization.
 * @returns {ClosingRef[]}
 */
function extractClosingRefs(messages, repository = {}) {
	const found = [];
	const seen = new Set();
	const self = repository?.owner && repository?.repo ? `${repository.owner}/${repository.repo}`.toLowerCase() : "";
	const re = new RegExp(CLOSING_REF_RE.source, CLOSING_REF_RE.flags);
	for (const message of Array.isArray(messages) ? messages : []) {
		if (typeof message !== "string" || !message) continue;
		let match;
		while ((match = re.exec(message)) !== null) {
			const keyword = match[1];
			const refOwner = match[2] !== undefined ? match[2] : match[5];
			const refRepo = match[3] !== undefined ? match[3] : match[6];
			const refNumber = Number(match[4] !== undefined ? match[4] : match[7]);
			const isSelf = Boolean(refOwner) && self && `${refOwner}/${refRepo}`.toLowerCase() === self;
			const owner = isSelf || !refOwner ? null : refOwner;
			const repo = isSelf || !refOwner ? null : refRepo;
			const key = `${keyword.toLowerCase()}|${owner ? `${owner}/${repo}`.toLowerCase() : ""}|${refNumber}`;
			if (seen.has(key)) continue;
			seen.add(key);
			found.push({ keyword, owner, repo, number: refNumber });
		}
	}
	return found;
}

/**
 * Render the closing-references section appended to the end of a regenerated
 * PR body: one `- <keyword> #N` line per pair, cross-repo refs rendered as
 * `owner/repo#N`. Same-repo refs arrive already normalized to the bare `#N`
 * form by extractClosingRefs's dedupe. Empty when no reference was found, so
 * bodies without any closing keyword keep their exact previous shape.
 * @param {ClosingRef[]} refs
 * @returns {string} The section (with a trailing newline), or "" when empty.
 */
function renderClosingRefsSection(refs) {
	if (!Array.isArray(refs) || refs.length === 0) return "";
	const lines = refs.map(({ keyword, owner, repo, number }) => `- ${keyword} ${owner && repo ? `${owner}/${repo}#` : "#"}${number}`);
	return `### 🔗 Resolves\n${lines.join("\n")}\n`;
}

/**
 * Generate comprehensive changelog based on git commit history
 * @param {string} commitRange - Git commit range (e.g., "v1.0.0..HEAD")
 * @param {Array} commits - Optional pre-categorized commits array for testing
 * @param {string} token - GitHub API token for user lookups
 * @returns {Promise<string>} Generated changelog content
 */
async function generateComprehensiveChangelog(
	commitRange = null,
	commits = null,
	token = null,
	useSingleCommitMessage = false,
	groupByPR = false
) {
	console.log(`🔍 DEBUG: generateComprehensiveChangelog called with:`);
	console.log(`  - commitRange: ${commitRange}`);
	console.log(`  - commits: ${commits ? (Array.isArray(commits) ? commits.length + " commits" : "provided but not array") : "null"}`);
	console.log(`  - useSingleCommitMessage: ${useSingleCommitMessage}`);

	if (commits && Array.isArray(commits)) {
		console.log(
			`  - commits preview: ${commits
				.slice(0, 3)
				.map((c) => c.subject || c)
				.join(", ")}${commits.length > 3 ? "..." : ""}`
		);
	}

	// Handle edge case: if no commits provided and single commit message requested,
	// get the current commit message as release notes
	if ((!commits || commits.length === 0) && useSingleCommitMessage) {
		console.log(`📝 No commits in range but single commit message requested - using current commit`);

		try {
			const currentCommitInfo = gitCommand(["log", "-1", "--pretty=format:%s|%b"], true);
			if (currentCommitInfo) {
				const [subject, body] = currentCommitInfo.split("|");
				const cleanedBody = stripContributorDetailsSections(stripCoAuthorTrailers(removeDuplicatedLeadingSubject(subject, body)));
				let releaseNotes = subject;
				if (cleanedBody && cleanedBody.trim()) {
					releaseNotes += "\n\n" + cleanedBody.trim();
				}

				const syntheticCommit = [{ subject, body: body || "", author: "", email: "" }];
				const contributorDetails = await buildContributorMentionsDetails(syntheticCommit, token, true, KNOWN_BOT);
				coAuthorsBlock = buildCoAuthorTrailers(syntheticCommit, KNOWN_BOT);
				if (contributorDetails) {
					releaseNotes += contributorDetails;
				}

				console.log(`📝 Using current commit message: ${subject}`);
				return await neutralizeNotes(stripInternalContributorLines(releaseNotes), token);
			}
		} catch (error) {
			console.log(`⚠️ Failed to get current commit message: ${error.message}`);
		}
	}
	let lastTag;
	let range;

	if (!commitRange && !commits) {
		// Try to find the last release tag
		try {
			lastTag = gitCommand(["describe", "--tags", "--abbrev=0"], true);
			console.log(`Last tag: ${lastTag}`);
			range = `${lastTag}..HEAD`;
		} catch (_) {
			console.log("No previous tags found, using initial commit");
			const initialCommit = gitCommand(["rev-list", "--max-parents=0", "HEAD"], true);
			range = `${initialCommit}..HEAD`;
		}
	} else {
		range = commitRange || "HEAD";
	}

	if (!commits) {
		assertRangeResolvable(range);
		console.log(`⚠️ No commits provided, using categorizeCommits with range: ${range}`);
		commits = categorizeCommits(range);
		console.log(`📋 Categorized ${commits.length} commits from git history`);
	}

	// If only one commit AND flag is enabled (like a PR squash and merge for publish),
	// use its message directly as it's usually more descriptive than auto-generated changelog
	if (commits.length === 1 && useSingleCommitMessage) {
		const commit = commits[0];
		console.log(`📝 Single commit detected with flag enabled, using commit message as changelog`);

		// A release squash can land title-only — an empty commit body despite
		// squash_merge_commit_message: PR_BODY — which strips the curated
		// changelog + coverage from the Release and tag (#298). When the commit
		// body is empty, recover the full artifact from the release PR body and
		// use it verbatim: it already carries the changelog, coverage, and a
		// human-only contributor block, so we neither strip nor re-append a
		// contributor block (re-deriving one from the single bot-authored
		// release commit would list the signing bot).
		if (!commit.body || !commit.body.trim()) {
			const recoveredBody = await recoverReleaseNotesFromPullBody(commit.subject, token);
			if (recoveredBody) {
				coAuthorsBlock = buildCoAuthorTrailers(commits, KNOWN_BOT);
				return await neutralizeNotes(stripInternalContributorLines(`${commit.subject}\n\n${recoveredBody}`), token);
			}
		}

		const cleanedBody = stripContributorDetailsSections(stripCoAuthorTrailers(removeDuplicatedLeadingSubject(commit.subject, commit.body)));

		let singleCommitChangelog = commit.subject;
		if (cleanedBody && cleanedBody.trim()) {
			singleCommitChangelog += "\n\n" + cleanedBody.trim();
		}

		singleCommitChangelog = stripInternalContributorLines(singleCommitChangelog);
		singleCommitChangelog = await neutralizeNotes(singleCommitChangelog, token);
		const contributorDetails = await buildContributorMentionsDetails(commits, token, true, KNOWN_BOT);
		coAuthorsBlock = buildCoAuthorTrailers(commits, KNOWN_BOT);
		if (contributorDetails) {
			singleCommitChangelog += contributorDetails;
		}

		return singleCommitChangelog;
	}

	// Note: When there are multiple commits, we should ALWAYS generate a comprehensive
	// categorized changelog regardless of the useSingleCommitMessage flag, because users
	// need to see all the changes (fixes, features, etc.) in the PR/release notes.

	// Strip the release flow's own bot-trail (version bumps, `release:` commits,
	// merge commits) and other bot noise — but KEEP dependency updates.
	// filterBotCommits keeps a commit when it is human-authored OR a
	// Dependabot/Renovate dependency bump (isDependencyUpdate); everything else
	// flagged by isBotCommit (bot author, or an automation subject like
	// 'chore: bump version' / 'release:' / 'merge …') is dropped. Dependency
	// updates are real changelog content — a release is often named after one,
	// so dropping them (the prior behaviour) left them missing from the notes
	// while the title still mentioned the bump. The PR title communicates the
	// version; the section bodies describe the human + dependency changes.
	// KNOWN_BOT additionally drops the caller's own signing-bot commits (e.g.
	// "style: apply automated lint/format fixes") that carry no "[bot]" marker
	// and no subject the static isAutomatedCommit patterns recognize — without
	// it, those commits would show up as ordinary "Other Changes" bullets.
	commits = filterBotCommits(commits, KNOWN_BOT);

	// Drop merge commits — they're structural artifacts of the v4
	// merge-commit-only policy on next/hotfixes, not real change-bearing
	// commits. The contributor's original commits already describe the
	// change; listing the merge commit too duplicates every entry.
	commits = filterMergeCommits(commits, range);

	// Drop commits whose patch is already on the base branch. Happens for
	// stacked PRs targeting `next`/`hotfixes`: an earlier PR in the stack
	// has merged via "Create a merge commit", so its commits are already
	// on the target with their original SHAs, but they still appear in the
	// later PR's base..HEAD range. Patch-id dedup (via `git cherry`)
	// removes them from the rendered changelog without affecting the
	// release-to-master changelog (where master has no equivalent patches
	// for commits in master..next, so the dedup is a no-op there).
	commits = filterAlreadyAppliedByPatchId(commits, range);

	// Annotate each commit's subject with its associated PR reference
	// `(#N)` whenever possible. Rebase-merged commits already carry the
	// ref because GitHub appends it on merge; commits that landed via
	// "Create a merge commit" don't, so the bot looks them up via
	// /commits/{sha}/pulls. Augmentation is best-effort: API failures
	// or absent owner/repo/token degrade gracefully to the un-annotated
	// subject.
	const [augOwner, augRepo] = (GITHUB_REPOSITORY || "").split("/");
	commits = await augmentCommitsWithPRRefs(commits, augOwner, augRepo, token);

	/**
	 * Emit a section's commit list. When groupByPR is on, commits are grouped
	 * under their PR number with each commit as an indented child. Otherwise
	 * the original flat `- subject (hash)` form is preserved.
	 * @param {Array} sectionCommits
	 * @returns {Promise<string>}
	 */
	async function renderSection(sectionCommits) {
		if (groupByPR) {
			return renderSectionGroupedByPR(sectionCommits, augOwner, augRepo, token);
		}
		let out = "";
		for (const c of sectionCommits) {
			out += `- ${c.subject} (${c.hash})\n`;
		}
		return out;
	}

	// Once a maintainer commits the release's changelog file to `next`/`hotfixes`,
	// that hand-authored file becomes the PR body (and thus the squash-merge
	// message on the release branch) in place of the commit-derived summary. When
	// no such file exists yet, fall back to the generated sections (unchanged
	// behaviour). Either way, the contributor block below is still appended, so
	// contributors are never dropped when the file omits them.
	const found = findVersionChangelogFile(NEW_VERSION, CHANGELOG_DIR, CHANGELOG_FILE);
	let changelog;
	if (found) {
		// Strip any leading "v" so an explicit NEW_VERSION of "v4.21.2" doesn't log "vv4.21.2".
		const displayVersion = String(NEW_VERSION).trim().replace(/^v/i, "");
		console.log(`📄 Using committed changelog file as the release-PR body (v${displayVersion}).`);
		// GitHub resolves relative links in a PR body against the PR URL, so pin
		// them: to the head branch for an open release PR (release-merge moves
		// them to the tag in the squash commit), else to the release tag.
		const fileBody = pinRelativeLinks(found.content, {
			repo: GITHUB_REPOSITORY || "",
			filePath: found.path,
			ref: CHANGELOG_LINK_REF || `v${displayVersion}`
		});
		changelog = `${fileBody}\n\n`;
	} else {
		changelog = "## 🚀 What's Changed\n\n";

		// Breaking Changes - use proper categorization (merge commits are already categorized separately)
		changelog += "### 💥 Breaking Changes\n";
		const breakingCommits = commits.filter((c) => (c.category === "breaking" || c.isBreaking) && !isDependencyUpdate(c.subject));
		if (breakingCommits.length > 0) {
			changelog += await renderSection(breakingCommits);
		} else {
			changelog += "_No breaking changes_\n";
		}
		changelog += "\n";

		// Features - use proper categorization (exclude merge commits)
		changelog += "### ✨ Features\n";
		const featureCommits = commits.filter((c) => c.category === "feature" && !isDependencyUpdate(c.subject));
		if (featureCommits.length > 0) {
			changelog += await renderSection(featureCommits);
		} else {
			changelog += "_No new features_\n";
		}
		changelog += "\n";

		// Bug Fixes - use proper categorization (exclude merge commits)
		changelog += "### 🐛 Bug Fixes\n";
		const fixCommits = commits.filter((c) => c.category === "fix" && !isDependencyUpdate(c.subject));
		if (fixCommits.length > 0) {
			changelog += await renderSection(fixCommits);
		} else {
			changelog += "_No bug fixes_\n";
		}
		changelog += "\n";

		// Dependencies - Dependabot/Renovate dependency bumps get their own section
		// rather than being folded into Other Changes. Merge commits are already
		// filtered out above, so this only picks up the real bump commits.
		changelog += "### 📦 Dependencies\n";
		const dependencyCommits = commits.filter((c) => c.category !== "merge" && isDependencyUpdate(c.subject));
		if (dependencyCommits.length > 0) {
			changelog += await renderSection(dependencyCommits);
		} else {
			changelog += "_No dependency updates_\n";
		}
		changelog += "\n";

		// Other Changes - maintenance and other categories (but NOT release, merge,
		// or dependency-update commits — those have their own section above)
		changelog += "### 🔧 Other Changes\n";
		const otherCommits = commits.filter(
			(c) =>
				(c.category === "maintenance" || c.category === "other") &&
				c.type !== "release" &&
				c.category !== "merge" &&
				!isDependencyUpdate(c.subject)
		);
		if (otherCommits.length > 0) {
			changelog += await renderSection(otherCommits);
		} else {
			changelog += "_No other changes_\n";
		}
		changelog += "\n";

		// Release Information - show release commits that triggered this PR
		const releaseCommits = commits.filter(
			(c) => c.type === "release" || (c.category === "maintenance" && c.subject.toLowerCase().startsWith("release"))
		);
		if (releaseCommits.length > 0) {
			changelog += "### 🏷️ Release Information\n";
			changelog += await renderSection(releaseCommits);
			changelog += "\n";
		}
	}

	const contributorDetails = await buildContributorMentionsDetails(commits, token, false, KNOWN_BOT);
	coAuthorsBlock = buildCoAuthorTrailers(commits, KNOWN_BOT);
	if (contributorDetails) {
		changelog += contributorDetails + "\n";
	}

	// The regenerated body's final section: the closing-keyword references
	// found in the range's commit messages (#849). The PR-body refresh wipes a
	// hand-added closing keyword, so every refresh re-surfaces it from its
	// durable home — the commit messages — instead of discarding it. Both
	// outputs below (the `changelog-content` output and the `changelog-file`
	// file write) come from this one returned string, so this single append
	// covers both.
	const closingSection = renderClosingRefsSection(
		extractClosingRefs(
			commits.map((c) => `${c?.subject || ""}\n${c?.body || ""}`),
			{ owner: augOwner, repo: augRepo }
		)
	);
	if (closingSection) {
		changelog += (changelog.endsWith("\n\n") ? "" : changelog.endsWith("\n") ? "\n" : "\n\n") + closingSection;
	}

	return await neutralizeNotes(changelog, token);
}

/**
 * Write the generated changelog body to a file and return its path. Callers
 * that route the body onward (e.g. the feature-PR opener's `gh pr create
 * --body-file`, the release-PR creator's `body-file` input) read this file
 * instead of the `changelog-content` output: a full body through an env var
 * tops Linux's 128 KB single-string limit (MAX_ARG_STRLEN) and fails the
 * receiving step's execve with "Argument list too long" (E2BIG) on long
 * histories (#838). The file is created securely — a fresh random directory
 * (the job-owned RUNNER_TEMP when the runner provides it, the os temp dir
 * otherwise) and an exclusive, owner-only open — never a predictable path in
 * the shared os temp dir, which is both clobberable and flagged by CodeQL's
 * insecure-temporary-file check (#152).
 * @param {string} changelog - Generated changelog body.
 * @returns {string} Absolute path of the written file.
 */
function writeChangelogFile(changelog) {
	const dir = mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "gh-changelog-"));
	const filePath = path.join(dir, "body.md");
	const fd = openSync(filePath, "wx", 0o600);
	try {
		writeSync(fd, changelog);
	} finally {
		closeSync(fd);
	}
	console.log(`📄 Wrote the changelog body to ${filePath} (${changelog.length} chars)`);
	return filePath;
}

// Main logic - only run if this script is executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
	async function main() {
		let commits = null;
		let commitRange = null;

		if (!KNOWN_BOT) {
			console.log("::notice::Commits by a signing bot may be listed as a contributor because bot-name isn't set.");
		}

		// Try to parse commits from input
		if (COMMITS_INPUT) {
			try {
				commits = JSON.parse(COMMITS_INPUT);
				console.log(`📋 Using provided commits: ${commits.length} commits`);
			} catch (_) {
				console.log("⚠️ Failed to parse commits input, falling back to git commands");
				console.log(`Debug: COMMITS_INPUT = ${COMMITS_INPUT}`);
			}
		} else {
			console.log("⚠️ No commits input provided, falling back to git commands");
		}

		// Use commit range if provided
		if (COMMIT_RANGE_INPUT) {
			commitRange = COMMIT_RANGE_INPUT;
			console.log(`📋 Using commit range: ${commitRange}`);
		}

		const changelog = await generateComprehensiveChangelog(commitRange, commits, GITHUB_TOKEN, USE_SINGLE_COMMIT_MESSAGE, GROUP_BY_PR);
		console.log("📄 Generated comprehensive changelog");

		// Output the changelog content using a unique delimiter
		const delimiter = `EOF_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
		appendFileSync(process.env.GITHUB_OUTPUT, `changelog-content<<${delimiter}\n${changelog}\n${delimiter}\n`);

		// Also write the body to a file and output its path, so downstream
		// steps can hand it onward without routing a body-sized string through
		// an env var (E2BIG on long histories, #838). `changelog-content`
		// remains set for consumers that read it directly.
		const changelogFilePath = writeChangelogFile(changelog);
		appendFileSync(process.env.GITHUB_OUTPUT, `changelog-file=${changelogFilePath}\n`);

		// Output the Co-authored-by trailer block separately (set by generateComprehensiveChangelog
		// alongside the contributor @mentions). update-pr-changelog places it dead-last in the PR body,
		// below the sticky (coverage) blocks, so GitHub credits the contributors on the release commit.
		const coDelimiter = `EOF_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
		appendFileSync(process.env.GITHUB_OUTPUT, `co-authors<<${coDelimiter}\n${coAuthorsBlock}\n${coDelimiter}\n`);
	}

	// Run the main function
	main().catch((error) => {
		console.error("Failed to generate changelog:", error);
		process.exit(1);
	});
}

// Export functions for testing
export {
	generateComprehensiveChangelog,
	readVersionChangelogFile,
	findVersionChangelogFile,
	buildCoAuthorTrailers,
	extractTrailingPrNumber,
	neutralizeNotes,
	writeChangelogFile,
	convertAuthorToGitHubLink,
	buildContributorMentionsDetails,
	extractClosingRefs,
	renderClosingRefsSection
};
