/**
 * Release-notes helpers shared by create-release, release/create and the
 * sync-release-notes step.
 *
 * - Locate a committed per-version changelog file at a given commit
 *   (`docs/changelog[s]/v<major>/v<version>.md`, same lookup order the
 *   release-PR opener uses in generate-comprehensive-changelog).
 * - Build a release body from that file, carrying over the coverage and
 *   Contributors blocks from the commit-derived body.
 * - Strip the duplicated `release: vX.Y.Z - …` subject line and the squash
 *   trailers (`Co-authored-by:` …) from commit-derived bodies.
 * - Pin the changelog's relative links to the release tag (`pinRelativeLinks`),
 *   since GitHub resolves a release body against the repo root.
 * - Neutralize accidental `@word` mentions in prose (wrap them in a code span;
 *   a backslash doesn't stop GitHub) while keeping the intended Contributors
 *   handles live. `neutralizeMentionsOutsideCode` asks GitHub's Markdown API
 *   what is code and falls back to the line-based `neutralizeMentions`.
 *
 * Pure functions except `readChangelogAtRef`, which shells out to git, and the
 * `*OutsideCode` ones, which make one Markdown API request when a mention is found.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { findCodeMatches } from "./code-context.mjs";

const CONTRIBUTORS_RE = /<details>\s*<summary>\s*👥 Contributors\s*<\/summary>[\s\S]*?<\/details>/i;
const COVERAGE_RE = /<!-- coverage-start -->[\s\S]*?<!-- coverage-end -->/;
const TRAILER_RE = /^(co-authored-by|signed-off-by|reviewed-by|helped-by):/i;

/**
 * Normalize line endings and strip a single leading `v`.
 * @param {string} version - Version with or without a leading `v`.
 * @returns {string} Bare version, e.g. `1.2.3`.
 */
export function bareVersion(version) {
	return String(version || "")
		.trim()
		.replace(/^v/i, "");
}

/**
 * Resolve one link target from a changelog file to an absolute GitHub URL.
 * Returns null when the target should stay as written: absolute URLs (any
 * scheme, `//host`), `#anchors`, and paths that climb above the repo root.
 * @param {string} target - Raw link target (no surrounding `<>`).
 * @param {object} opts
 * @param {string} opts.repo - `owner/name`.
 * @param {string} opts.filePath - Repo-relative path of the changelog file.
 * @param {(path: string) => string} opts.refFor - Ref to pin a resolved path to.
 * @param {boolean} opts.image - True for an image source (`raw/` instead of `blob/`).
 * @returns {string|null} Absolute URL, or null to leave the target alone.
 */
function resolveLinkTarget(target, { repo, filePath, refFor, image }) {
	const t = String(target || "").trim();
	if (!t || t.startsWith("#") || t.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(t)) return null;
	const cut = t.search(/[?#]/);
	const rawPath = cut === -1 ? t : t.slice(0, cut);
	const suffix = cut === -1 ? "" : t.slice(cut);
	if (!rawPath) return null;
	const baseDir = rawPath.startsWith("/") ? "" : path.posix.dirname(String(filePath || ""));
	const joined = path.posix.normalize(path.posix.join("/", baseDir === "." ? "" : baseDir, rawPath));
	const resolved = joined.replace(/^\/+/, "");
	// path.posix.join("/", …) clamps "..", so detect an escape on the unclamped form.
	const unclamped = path.posix.normalize(path.posix.join(baseDir === "." ? "" : baseDir, rawPath.replace(/^\/+/, "")));
	if (!rawPath.startsWith("/") && (unclamped === ".." || unclamped.startsWith("../"))) return null;
	const ref = refFor(resolved);
	if (!ref) return null;
	const kind = image ? "raw" : "blob";
	const encoded = resolved
		.split("/")
		.map((seg) => encodeURIComponent(decodeSafe(seg)))
		.join("/");
	return `https://github.com/${repo}/${kind}/${encodeURIComponent(ref).replace(/%2F/g, "/")}/${encoded}${suffix}`.replace(/\/$/, "");
}

/**
 * decodeURIComponent that returns its input on malformed escapes.
 * @param {string} s - Possibly percent-encoded text.
 * @returns {string} Decoded text.
 */
function decodeSafe(s) {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

/**
 * Rewrite the relative links and images of a changelog file into absolute
 * GitHub URLs pinned to a ref (normally the release tag), so they work where
 * GitHub renders the text against something other than the file's own folder:
 * the Release page (resolved against the repo root) and the release PR body
 * (resolved against the PR URL).
 *
 * Covers inline links and images (`[t](x)`, `![a](x)`), reference definitions
 * (`[id]: x`) and HTML `href`/`src` attributes. Images become `raw/` URLs,
 * everything else `blob/`. Left alone: absolute URLs, `//host`, `#anchors`,
 * `mailto:` and other schemes, fenced code blocks, inline code spans, and
 * paths that climb above the repository root. Idempotent: rewritten links are
 * absolute and skipped next time.
 *
 * @param {string} markdown - Changelog content.
 * @param {object} opts
 * @param {string} opts.repo - `owner/name`; missing → content returned unchanged.
 * @param {string} opts.filePath - Repo-relative path the content was read from.
 * @param {string|((path: string) => string)} opts.ref - Ref (e.g. `v1.2.3`) or a function picking one per resolved path.
 * @returns {string} Content with relative links pinned.
 */
export function pinRelativeLinks(markdown, { repo = "", filePath = "", ref = "" } = {}) {
	if (!markdown || !/^[\w.-]+\/[\w.-]+$/.test(String(repo)) || !filePath || !ref) return markdown || "";
	const refFor = typeof ref === "function" ? ref : () => ref;
	const opts = (image) => ({ repo, filePath, refFor, image });
	const inline = (text) =>
		text
			// Inline links and images: [text](target "title") / ![alt](<target>)
			.replace(
				/(!?)\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*(<[^<>\n]*>|[^\s()<>]+)((?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*)\)/g,
				(m, bang, label, rawTarget, title) => {
					const angled = rawTarget.startsWith("<");
					const target = angled ? rawTarget.slice(1, -1) : rawTarget;
					const url = resolveLinkTarget(target, opts(bang === "!"));
					return url ? `${bang}[${label}](${url}${title})` : m;
				}
			)
			// HTML attributes: <a href="x">, <img src="x">
			.replace(/(<(img|source)\b[^>]*?\s(?:src|srcset)=|<a\b[^>]*?\shref=)(["'])([^"'\n]*)\3/gi, (m, head, tag, q, target) => {
				const url = resolveLinkTarget(target, opts(Boolean(tag)));
				return url ? `${head}${q}${url}${q}` : m;
			});
	let fence = null;
	return String(markdown)
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const fm = line.match(/^\s{0,3}(`{3,}|~{3,})/);
			if (fence) {
				if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && line.trim() === fm[1]) fence = null;
				return line;
			}
			if (fm) {
				fence = fm[1];
				return line;
			}
			// Reference definition: [id]: target "title"
			const def = line.match(/^(\s{0,3}\[[^\]\n]+\]:\s*)(<[^<>\n]*>|\S+)(.*)$/);
			if (def) {
				const angled = def[2].startsWith("<");
				const url = resolveLinkTarget(angled ? def[2].slice(1, -1) : def[2], opts(false));
				return url ? `${def[1]}${url}${def[3]}` : line;
			}
			// Leave inline code spans untouched: rewrite only the text between them.
			return line
				.split(/(`+[^`]*?`+)/)
				.map((part, i) => (i % 2 ? part : inline(part)))
				.join("");
		})
		.join("\n");
}

/**
 * Move this repository's `blob/<from>/…`, `raw/<from>/…` and `tree/<from>/…`
 * links to `<to>`. The open release PR body pins a changelog's relative links
 * to its head branch (`next`/`hotfixes`) so they work during review; once the
 * release is tagged, this turns them into tag links for the squash commit and
 * the merged PR. Links to other repositories and other refs are untouched, and
 * a body that already carries tag links is returned unchanged.
 * @param {string} markdown - Body text.
 * @param {object} opts
 * @param {string} opts.repo - `owner/name`.
 * @param {string} opts.from - Branch the links currently point at.
 * @param {string} opts.to - Ref to point them at (normally the release tag).
 * @returns {string} Body with the branch links moved.
 */
export function repinBranchLinks(markdown, { repo = "", from = "", to = "" } = {}) {
	if (!markdown || !/^[\w.-]+\/[\w.-]+$/.test(String(repo)) || !from || !to || from === to) return markdown || "";
	const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const enc = (s) => encodeURIComponent(s).replace(/%2F/g, "/");
	const re = new RegExp(`(https://github\\.com/${esc(repo)}/(?:blob|raw|tree)/)${esc(enc(from))}(?=[/?#)\\s"'>]|$)`, "gi");
	return String(markdown).replace(re, (_m, head) => `${head}${enc(to)}`);
}

/**
 * Index merged release PRs by the version in their title (`release: vX.Y.Z - …`).
 * Only PRs merged into the default branch count; when two claim one version
 * (a re-cut release), the most recently merged wins. This is the fallback for
 * resolveReleasePr when the commit link finds nothing.
 * @param {object[]} prs - Closed pull requests (`GET /pulls?state=closed&base=<default>`).
 * @param {string} defaultBranch - Release branch name.
 * @returns {Map<string, object>} Bare version → pull request.
 */
export function indexReleasePrs(prs, defaultBranch) {
	const out = new Map();
	for (const p of Array.isArray(prs) ? prs : []) {
		if (!p || !p.merged_at || p.base?.ref !== defaultBranch) continue;
		const v = releaseTitleVersion(p.title);
		if (!v) continue;
		const prev = out.get(v);
		if (!prev || String(p.merged_at) > String(prev.merged_at)) out.set(v, p);
	}
	return out;
}

/**
 * Release PR candidates for a release commit, from `GET /commits/{sha}/pulls`.
 * A listing can come back with fields left out (seen with the bot App token),
 * so a PR is only dropped when a field it does carry rules it out: a different
 * `merge_commit_sha` or another base branch. The caller confirms each one on the
 * full PR. Exact `merge_commit_sha` matches come first; at most 5 are returned.
 * @param {object[]} prs - Listed pull requests.
 * @param {object} opts
 * @param {string} opts.defaultBranch - Release branch name.
 * @param {string} opts.releaseCommit - Release commit SHA.
 * @returns {object[]} Candidates, best first.
 */
export function releasePrCandidates(prs, { defaultBranch = "", releaseCommit = "" } = {}) {
	const open = (Array.isArray(prs) ? prs : []).filter(
		(p) => p && p.number && (!p.merge_commit_sha || p.merge_commit_sha === releaseCommit) && (!p.base?.ref || p.base.ref === defaultBranch)
	);
	return [...open.filter((p) => p.merge_commit_sha === releaseCommit), ...open.filter((p) => p.merge_commit_sha !== releaseCommit)].slice(
		0,
		5
	);
}

/**
 * One-line description of what a commit lookup returned, for the run log when
 * it didn't resolve the release PR.
 * @param {object[]} prs - Listed pull requests.
 * @returns {string} e.g. `2 listed: #149 merged_at=set base=master merge_commit_sha=missing; …`.
 */
export function describeListedPulls(prs) {
	const list = Array.isArray(prs) ? prs : [];
	if (!list.length) return "0 listed";
	const field = (v) => (v === undefined ? "missing" : v === null ? "null" : "set");
	return `${list.length} listed: ${list
		.slice(0, 5)
		.map(
			(p) =>
				`#${p?.number} merged_at=${field(p?.merged_at)} base=${p?.base?.ref ?? "missing"} merge_commit_sha=${p?.merge_commit_sha ? String(p.merge_commit_sha).slice(0, 7) : field(p?.merge_commit_sha)}`
		)
		.join("; ")}`;
}

/**
 * Find a release's PR. The commit link is authoritative: a PR from
 * `GET /commits/{sha}/pulls` merged into the default branch with the release
 * commit as its merge commit, confirmed on the full PR when the listing leaves
 * fields out. Only when that finds nothing does the title index (indexReleasePrs)
 * answer, which is what the bot token gets on llm-translator.
 * @param {object} opts
 * @param {string} opts.version - Bare release version.
 * @param {string} opts.releaseCommit - Release commit SHA ("" skips the commit lookup).
 * @param {string} opts.defaultBranch - Release branch name.
 * @param {(sha: string) => Promise<object[]>} opts.commitPulls - `GET /commits/{sha}/pulls`.
 * @param {(n: number) => Promise<object>} opts.getPull - `GET /pulls/{n}`.
 * @param {() => Promise<Map<string, object>>} opts.titleIndex - Lazily built title index.
 * @returns {Promise<{pr: object|null, via: string, listed: object[], checked?: string[]}>} The PR, the path that found it (`commit`, `title` or ""), what the commit lookup listed and, on a miss, why each candidate was rejected.
 */
export async function resolveReleasePr({ version, releaseCommit, defaultBranch, commitPulls, getPull, titleIndex }) {
	let listed = [];
	const checked = [];
	if (releaseCommit) {
		listed = (await commitPulls(releaseCommit)) || [];
		for (const cand of releasePrCandidates(listed, { defaultBranch, releaseCommit })) {
			const full = cand.merge_commit_sha && cand.merged_at && cand.base?.ref ? cand : await getPull(cand.number);
			// The bot App token gets PRs back without merge_commit_sha (#468). The PR came
			// from listing the release commit, so a merged PR into the default branch with
			// no merge_commit_sha still matches; a different merge_commit_sha does not.
			const shaOk = full?.merge_commit_sha ? full.merge_commit_sha === releaseCommit : Boolean(full);
			if (shaOk && full.merged_at && full.base?.ref === defaultBranch) return { pr: full, via: "commit", listed };
			checked.push(`#${cand.number}: full PR ${describeListedPulls([full]).replace(/^1 listed: #\S+ /, "")}`);
		}
	}
	const pr = (await titleIndex()).get(version) || null;
	return { pr, via: pr ? "title" : "", listed, checked };
}

/**
 * Release version named by a release PR or commit title (`release: v1.2.3 - …`).
 * @param {string} title - PR title or commit subject.
 * @returns {string} Bare version, or "" when the title names none.
 */
export function releaseTitleVersion(title) {
	const m = String(title || "").match(/^release:\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/i);
	return m ? m[1] : "";
}

/**
 * Candidate changelog paths for a version, first hit wins. Mirrors the
 * release-PR opener (generate-comprehensive-changelog readVersionChangelogFile)
 * so a file that became the release-PR body is also found here.
 * @param {string} version - Release version.
 * @returns {string[]} Repo-relative candidate paths.
 */
export function changelogCandidates(version) {
	const v = bareVersion(version);
	if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(v)) return [];
	const major = v.split(".")[0];
	const out = [];
	for (const base of ["docs/changelog", "docs/changelogs"]) {
		out.push(`${base}/v${major}/v${v}.md`, `${base}/v${v}.md`, `${base}/${v}.md`);
	}
	return out;
}

/**
 * Read the committed changelog file for `version` as it exists at `ref`.
 * Uses `git show <ref>:<path>` so it works for any commit in a full-history
 * checkout (a release tag, a release commit, or the default-branch tip where a
 * changelog was backfilled later).
 * @param {string} version - Release version.
 * @param {string} ref - Commit-ish to read from.
 * @param {string} [cwd] - Repository working directory.
 * @returns {{path: string, content: string}|null} The first non-empty match, or null.
 */
export function readChangelogAtRef(version, ref, cwd = process.cwd()) {
	if (!ref || !/^[\w./@^~-]+$/.test(ref)) return null;
	for (const rel of changelogCandidates(version)) {
		const res = spawnSync("git", ["show", `${ref}:${rel}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		if (res.status === 0) {
			const content = String(res.stdout || "").trim();
			if (content) return { path: rel, content };
		}
	}
	return null;
}

/**
 * Remove a leading line that just repeats the release title: the release name
 * itself (`v1.2.3`) or the squash subject (`release: v1.2.3 - …`).
 * @param {string} body - Release body.
 * @param {{name?: string, version?: string}} [opts] - Release name / version.
 * @returns {string} Body without the duplicated subject line.
 */
export function stripReleaseSubject(body, { name = "", version = "" } = {}) {
	if (!body) return "";
	const lines = String(body).replace(/\r\n/g, "\n").split("\n");
	const idx = lines.findIndex((l) => l.trim().length > 0);
	if (idx === -1) return lines.join("\n");
	const first = lines[idx].trim();
	const v = bareVersion(version);
	const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const isTitle =
		(name && first.toLowerCase() === String(name).trim().toLowerCase()) ||
		(v && new RegExp(`^release:\\s*v?${escaped}(\\b|\\s|$)`, "i").test(first)) ||
		/^release:\s*v?\d+\.\d+\.\d+/i.test(first);
	if (!isTitle) return lines.join("\n");
	lines.splice(idx, 1);
	while (lines.length > idx && lines[idx].trim() === "") lines.splice(idx, 1);
	return lines.join("\n");
}

/**
 * Drop the git trailer tail a squash merge appends (`---------` separator,
 * `Co-authored-by:` lines). Only the trailing run is removed; a `---` rule in
 * the middle of the body is untouched.
 * @param {string} body - Release body.
 * @returns {string} Body without trailing trailers.
 */
export function stripCommitTrailers(body) {
	if (!body) return "";
	const lines = String(body).replace(/\r\n/g, "\n").split("\n");
	while (lines.length > 0) {
		const t = lines[lines.length - 1].trim();
		if (t === "" || TRAILER_RE.test(t) || /^-{5,}$/.test(t)) lines.pop();
		else break;
	}
	return lines.join("\n");
}

/**
 * @param {string} body - Release body.
 * @returns {string} The `<details>👥 Contributors…</details>` block, or "".
 */
export function extractContributorsBlock(body) {
	const m = String(body || "").match(CONTRIBUTORS_RE);
	return m ? m[0] : "";
}

/**
 * @param {string} body - Release body.
 * @returns {string} The `<!-- coverage-start -->…<!-- coverage-end -->` block, or "".
 */
export function extractCoverageBlock(body) {
	const m = String(body || "").match(COVERAGE_RE);
	return m ? m[0] : "";
}

/**
 * Handles listed in the Contributors block — the only mentions a generated
 * release body intends to make.
 * @param {string} body - Release body.
 * @returns {Set<string>} Lower-cased GitHub logins.
 */
export function contributorHandles(body) {
	const handles = new Set();
	const block = extractContributorsBlock(body);
	for (const m of block.matchAll(/@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g)) handles.add(m[1].toLowerCase());
	return handles;
}

/**
 * One mention: its backslashes, an `@` (or the entity for it, which GitHub also
 * renders as a mention), then `name`, `name/slug`, and any `@suffix` after it
 * (`@scope/pkg@3.0.1`, `@scope/pkg@dev`, `@a@b`), so the whole token becomes one
 * code span. Group 1 is the backslashes, group 2 the name with slug and suffixes.
 * Every part is length-capped so a long run of name characters can't make the
 * match quadratic. A part ends on a letter or digit, so a sentence's closing dot
 * or an emphasis underscore stays outside the span.
 */
const MENTION_SRC = String.raw`(\\*)(?:@|&#0*64;|&#[xX]0*40;|&commat;)([A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?(?:\/[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?)?(?:@[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?){0,4})`;

/** A character before a mention that makes it part of a word (an e-mail address), so GitHub doesn't treat it as a mention. */
const NOT_A_MENTION_BEFORE = /[A-Za-z0-9]/;

/** A line that opens a code fence, possibly inside a quote or a list item. */
const FENCE_LINE = /^(?:[ \t]{0,3}>)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/;

/**
 * How deeply a line is quoted.
 * @param {string} line - One line.
 * @returns {number} Number of leading `>` markers.
 */
function quoteDepth(line) {
	const m = line.match(/^(?:[ \t]{0,3}>)+/);
	return m ? m[0].split(">").length - 1 : 0;
}

/** A line that starts a new block: a list item or a heading. */
const BLOCK_START = /^\s*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)|^\s{0,3}#{1,6}(?:[ \t]|$)/;

/** A link reference definition (`[label]: target`), which is not prose. Footnote definitions (`[^1]: …`) are. */
const DEFINITION_LINE = /^\s{0,3}\[(?!\^)[^\]]{1,200}\]:[ \t]*\S/;

/**
 * Whether `line` starts a new block after `prev`: after a blank line, at a list item or heading, or where the quote depth changes.
 * @param {string} line - The line.
 * @param {string|undefined} prev - The line before it.
 * @returns {boolean} True when a code span can't run from `prev` into `line`.
 */
function startsBlock(line, prev) {
	return prev === undefined || !prev.trim() || !line.trim() || quoteDepth(line) !== quoteDepth(prev) || BLOCK_START.test(line);
}

/**
 * How to write the code span around a mention. One backtick, unless the
 * paragraph has a backtick that closes nothing: a lone backtick would pair with
 * ours and leave the mention outside code, so the span then uses a longer run.
 * @param {string} paragraph - Text around the mention, up to the nearest blank lines.
 * @returns {string} The backtick run to put on both sides.
 */
function spanDelimiter(paragraph) {
	const stray = paragraph.replace(/(`+)[^`]*?\1/g, "");
	if (!stray.includes("`")) return "`";
	const longest = Math.max(...(paragraph.match(/`+/g) || [""]).map((run) => run.length));
	return "`".repeat(longest + 1);
}

/**
 * What a mention becomes: a code span. Backslashes never stopped GitHub: `\@name`
 * is a mention with the backslash eaten. An odd run is an escape someone added
 * to stop it, so one backslash goes; an even run is literal backslashes and stays.
 * Next to a backtick a span would merge with that run (and a text node that
 * starts right after a code span still makes a mention), so `<code>` is used there.
 * @param {string} slashes - The backslashes before the `@`.
 * @param {string} name - The name after the `@`.
 * @param {string} delimiter - Backtick run for the span.
 * @param {string} before - The character before the mention.
 * @param {string} after - The character after it.
 * @returns {string} The replacement text.
 */
function wrapMention(slashes, name, delimiter, before = "", after = "") {
	const keep = "\\".repeat(slashes.length % 2 ? slashes.length - 1 : slashes.length);
	if (before === "`" || after === "`") return `${keep}<code>@${name}</code>`;
	return `${keep}${delimiter}@${name}${delimiter}`;
}

/** The code spans that open a comment in a line don't count: `<!--` in a span is not a comment. */
function withoutSpans(line) {
	return line.replace(/(`+)[^`]*?\1/g, "");
}

/**
 * Wrap accidental `@word` / `@org/team` mentions in a code span so GitHub
 * neither pings the account nor adds it to the release's Contributors avatars.
 * Line-based fallback for {@link neutralizeMentionsOutsideCode}, used when
 * GitHub's Markdown API can't be reached.
 * Leaves alone: handles in `allowed` (the Contributors list), anything inside
 * fenced code blocks (also inside a list item or a quote), inline code spans
 * (also across lines), `<code>` / `<pre>`, HTML comments, link targets, URLs,
 * e-mail addresses and `Co-authored-by` lines. It may put a code span inside
 * code it can't recognize (an indented block), and in raw HTML blocks (`<div>`,
 * `<details>`), where Markdown isn't read, the backticks show. A name directly
 * between two `$` signs renders as math and stays a live mention, in code or not
 * (also in the API path). A mention in prose is a code span next time, so a second
 * run changes nothing; one inside a raw HTML block gets its backticks in the first
 * run and is only stable from the second.
 * @param {string} body - Markdown body.
 * @param {Iterable<string>} [allowed] - Logins that may stay live mentions.
 * @returns {string} Body with prose mentions neutralized.
 */
export function neutralizeMentions(body, allowed = []) {
	if (!body) return "";
	const allow = new Set([...allowed].map((h) => String(h).toLowerCase()));
	// The release-PR generator used to put a zero-width space after the `@`;
	// turn those back into plain text first so they get the code-span treatment
	// instead of carrying an invisible character.
	const lines = String(body)
		.replace(/\r\n/g, "\n")
		.replace(/@\u200b/g, "@")
		.split("\n");
	let fence = null;
	let fenceIndent = 0;
	let fenceQuote = 0;
	let inComment = false;
	const token = new RegExp(
		[
			"(`+)[^`]*?\\1",
			"<!--[\\s\\S]{0,5000}?--!?>",
			"<(code|pre)(?:\\s[^>]*)?>[\\s\\S]{0,5000}?<\\/\\2>",
			"\\]\\([^)\\n]{0,2000}\\)",
			"<\\/?[A-Za-z][^<>]{0,1000}>",
			"https?:\\/\\/[^\\s)<>|]+",
			"www\\.[^\\s)<>|]+",
			"[\\w.+-]{1,64}@[\\w-]{1,63}(?:\\.[\\w-]{1,63}){1,8}",
			MENTION_SRC
		].join("|"),
		"g"
	);
	const scan = (text) => {
		const delimiter = spanDelimiter(text);
		return text.replace(token, (match, _ticks, _tag, slashes, name, offset, whole) => {
			if (name === undefined) return match;
			const prev = offset > 0 ? whole[offset - 1] : "";
			if (prev && NOT_A_MENTION_BEFORE.test(prev)) return match;
			if (!name.includes("/") && allow.has(name.toLowerCase())) return match;
			return wrapMention(slashes, name, delimiter, prev, whole[offset + match.length] || "");
		});
	};
	const out = [];
	let group = [];
	// A paragraph is scanned as one text, so a code span that runs over several lines is seen whole.
	// A table is scanned cell by cell: its cells are split before any code span is read.
	const flush = () => {
		if (!group.length) return;
		const lines = group;
		group = [];
		if (lines.some((l) => /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(l) && l.includes("|"))) {
			out.push(
				lines
					.map((l) =>
						l
							.split(/(?<!\\)\|/)
							.map(scan)
							.join("|")
					)
					.join("\n")
			);
		} else {
			out.push(scan(lines.join("\n")));
		}
	};
	for (const line of lines) {
		let fm = line.match(FENCE_LINE);
		// An opening backtick fence has no backtick after it: ```x``` is a code span.
		if (fm && fm[1][0] === "`" && line.slice(fm[0].length).includes("`")) fm = null;
		// A fence ends where its quote or list item does.
		if (fence && fenceQuote && quoteDepth(line) < fenceQuote) fence = null;
		else if (fence && !fenceQuote && line.trim() && line.match(/^\s*/)[0].length < fenceIndent) fence = null;
		if (fence) {
			if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && line.slice(fm[0].length).trim() === "") fence = null;
			out.push(line);
			continue;
		}
		if (fm) {
			flush();
			fence = fm[1];
			fenceQuote = quoteDepth(line);
			fenceIndent = line.match(/^\s*/)[0].length;
			out.push(line);
			continue;
		}
		if (inComment) {
			if (/--!?>/.test(line)) inComment = false;
			out.push(line);
			continue;
		}
		if (!line.trim() || /^\s*co-authored-by\s*:/i.test(line) || DEFINITION_LINE.test(line)) {
			flush();
			out.push(line);
			continue;
		}
		// A new block starts: a list item, a heading, or a different quote depth. A backtick can't pair across it.
		if (group.length && startsBlock(line, group[group.length - 1])) flush();
		group.push(line);
		const bare = withoutSpans(line);
		if (bare.includes("<!--") && !/--!?>/.test(bare.slice(bare.lastIndexOf("<!--")))) {
			inComment = true;
			flush();
		}
	}
	flush();
	return out.join("\n");
}

/**
 * Same as {@link neutralizeMentions}, but GitHub's Markdown API says what is code,
 * so a mention is wrapped only where it renders as prose: code spans and fences of
 * any kind (nested in lists and quotes, over several lines), `<code>` / `<pre>`,
 * link targets and URLs are left as written. Covers every stray `@name`, also after
 * a `/`, `.`, `(`, `_` or in link text, and `@scope/name@version` as one span.
 * A mention whose marker the API drops or repeats is wrapped, except one in an
 * HTML comment or on a code fence's opening line (the API drops those). One request
 * per body; with no mention there is none. When the lookup fails (no token, network,
 * HTTP error, timeout, text too long, a reply with none of the markers) one
 * `::warning::` is printed and the line-based {@link neutralizeMentions} runs
 * instead, so a release never fails. Idempotent.
 * @param {string} body - Markdown body.
 * @param {Iterable<string>} [allowed] - Logins that may stay live mentions.
 * @param {object} [options] - Options of `findCodeMatches` (`token`, `breaker`, `fetchImpl`, ...).
 * @returns {Promise<string>} Body with prose mentions neutralized.
 */
export async function neutralizeMentionsOutsideCode(body, allowed = [], options = {}) {
	if (!body) return "";
	const allow = new Set([...allowed].map((h) => String(h).toLowerCase()));
	const text = String(body)
		.replace(/\r\n/g, "\n")
		.replace(/@\u200b/g, "@");
	// Comments without a blank line in them, and Co-authored-by lines, are not looked at.
	const skip = [];
	for (const m of text.matchAll(/<!--(?:(?!--!?>)[^\n]|\n(?![ \t]*\n))*--!?>|^[ \t]*co-authored-by[ \t]*:.*$/gim))
		skip.push([m.index, m.index + m[0].length]);
	// Every terminated comment, to tell a comment the API dropped from a mention it lost.
	const comments = [...text.matchAll(/<!--[\s\S]*?--!?>/g)].map((m) => [m.index, m.index + m[0].length]);
	const within = (ranges, index) => ranges.some(([from, to]) => index >= from && index < to);
	const filter = (m) => {
		const prev = m.index > 0 ? text[m.index - 1] : "";
		if (prev && NOT_A_MENTION_BEFORE.test(prev)) return false;
		if (!m[2].includes("/") && allow.has(m[2].toLowerCase())) return false;
		return !within(skip, m.index);
	};
	const found = await findCodeMatches(text, new RegExp(MENTION_SRC, "g"), {
		...options,
		filter,
		fallback: "using the line-based scanner, which can put a code span inside an indented code block"
	});
	if (!found) return neutralizeMentions(body, allowed);
	// The block around each wrapped mention, to pick a span delimiter that a stray backtick can't break.
	const rows = text.split("\n");
	const rowStart = [];
	const blockOf = [];
	let offset = 0;
	let block = -1;
	rows.forEach((row, i) => {
		rowStart.push(offset);
		offset += row.length + 1;
		if (startsBlock(row, rows[i - 1])) block++;
		blockOf.push(block);
	});
	const blockText = (index) => {
		let lo = 0;
		let hi = rows.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (rowStart[mid] <= index) lo = mid;
			else hi = mid - 1;
		}
		let from = lo;
		let to = lo;
		while (from > 0 && blockOf[from - 1] === blockOf[lo]) from--;
		while (to < rows.length - 1 && blockOf[to + 1] === blockOf[lo]) to++;
		return rows.slice(from, to + 1).join("\n");
	};
	const lineAt = (index) => rows[rowStart.findLastIndex((start) => start <= index)];
	let out = "";
	let at = 0;
	found.matches.forEach((m, i) => {
		out += text.slice(at, m.index);
		at = m.index + m[0].length;
		const where = found.contexts[i];
		const keep =
			where === "code" ||
			where === "attr" ||
			(where === "missing" && (within(comments, m.index) || FENCE_LINE.test(lineAt(m.index)) || DEFINITION_LINE.test(lineAt(m.index))));
		out += keep ? m[0] : wrapMention(m[1], m[2], spanDelimiter(blockText(m.index)), text[m.index - 1] || "", text[at] || "");
	});
	return out + text.slice(at);
}

/**
 * Build the release body.
 * - With a changelog file: the file, plus the coverage and Contributors blocks
 *   from the commit-derived body when the file doesn't carry them itself.
 * - Without one: the commit-derived body minus the duplicated subject line and
 *   the squash trailers.
 * Mentions are neutralized either way, keeping the Contributors handles live.
 * @param {object} opts
 * @param {string} [opts.changelog] - Changelog file content (may be empty).
 * @param {string} [opts.baseBody] - Commit-derived / existing body.
 * @param {string} [opts.name] - Release name (e.g. `v1.2.3`).
 * @param {string} [opts.version] - Release version.
 * @param {string} [opts.repo] - `owner/name`, for pinning the changelog's relative links.
 * @param {string} [opts.changelogPath] - Repo-relative path the changelog was read from.
 * @param {string|((path: string) => string)} [opts.linkRef] - Ref the links are pinned to (default: `name`).
 * @returns {string} Final body.
 */
export function buildReleaseBody(opts = {}) {
	const out = composeReleaseBody(opts);
	return neutralizeMentions(out, contributorHandles(out));
}

/**
 * Same as {@link buildReleaseBody}, with the mentions neutralized by
 * {@link neutralizeMentionsOutsideCode}.
 * @param {object} opts - Options of {@link buildReleaseBody}.
 * @param {object} [lookup] - Options of `findCodeMatches` (`token`, ...).
 * @returns {Promise<string>} Final body.
 */
export async function buildReleaseBodyOutsideCode(opts = {}, lookup = {}) {
	const out = composeReleaseBody(opts);
	return neutralizeMentionsOutsideCode(out, contributorHandles(out), lookup);
}

/**
 * Assemble the release body before mentions are neutralized.
 * @param {object} opts - Options of {@link buildReleaseBody}.
 * @returns {string} Body with its mentions still live.
 */
function composeReleaseBody({ changelog = "", baseBody = "", name = "", version = "", repo = "", changelogPath = "", linkRef = "" } = {}) {
	const base = stripCommitTrailers(stripReleaseSubject(baseBody, { name, version })).trim();
	let out;
	if (changelog && changelog.trim()) {
		out = stripReleaseSubject(changelog, { name, version }).trim();
		out = pinRelativeLinks(out, { repo, filePath: changelogPath, ref: linkRef || name });
		const coverage = extractCoverageBlock(base);
		if (coverage && !extractCoverageBlock(out)) out += `\n\n---\n\n${coverage}`;
		const contributors = extractContributorsBlock(base);
		if (contributors && !extractContributorsBlock(out)) out += `\n\n${contributors}`;
	} else {
		out = base;
	}
	return out;
}

/**
 * Compare two bodies ignoring line-ending and surrounding-whitespace noise.
 * @param {string} a - First body.
 * @param {string} b - Second body.
 * @returns {boolean} True when equivalent.
 */
export function sameBody(a, b) {
	const n = (s) =>
		String(s || "")
			.replace(/\r\n/g, "\n")
			.replace(/[ \t]+$/gm, "")
			.trim();
	return n(a) === n(b);
}

/**
 * Make arbitrary text safe for one cell of a markdown table: backslashes are
 * escaped first (so an input `\|` can't turn into an unescaped pipe), then
 * the pipe that would end the cell, and line breaks collapse to a space.
 * @param {unknown} value - Cell text (git output, API error text, …).
 * @returns {string} Escaped single-line cell content.
 */
export function escapeTableCell(value) {
	return String(value ?? "")
		.replace(/\\/g, "\\\\")
		.replace(/\|/g, "\\|")
		.replace(/[\r\n]+/g, " ");
}
