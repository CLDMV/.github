/**
 * @fileoverview Pure, side-effect-free helpers for the dependabot-auto-merge
 * action, factored out so the safety-critical parsing can be unit-tested
 * (see test.mjs) without running the action. Dependency-free.
 * @module @cldmv/.github.github.jobs.dependabot-auto-merge._impl
 */

/**
 * Parse a Dependabot PR title ("… from X.Y.Z to A.B.C …") into a semver bump.
 * @public
 * @param {string} title - PR title.
 * @returns {{ type: "major"|"minor"|"patch", from: string, to: string } | null}
 *   The bump, or null when the title has no parseable version transition.
 */
export function parseSemverBump(title) {
	const match = String(title ?? "").match(/from (\d+)\.(\d+)\.(\d+)\b.*?\bto (\d+)\.(\d+)\.(\d+)\b/);
	if (!match) return null;
	const [, om, on, op, nm, nn, np] = match.map((s, i) => (i === 0 ? s : Number(s)));
	if (om !== nm) return { type: "major", from: `${om}.${on}.${op}`, to: `${nm}.${nn}.${np}` };
	if (on !== nn) return { type: "minor", from: `${om}.${on}.${op}`, to: `${nm}.${nn}.${np}` };
	return { type: "patch", from: `${om}.${on}.${op}`, to: `${nm}.${nn}.${np}` };
}

/** Bump types, smallest first. */
const BUMP_ORDER = ["patch", "minor", "major"];

/** A full version, with an optional prerelease or build part. */
const FULL_VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;

/**
 * Read the bump of a grouped Dependabot update from its commit messages (the
 * title of a group has no versions, #820). Each message lists its packages in
 * an `updated-dependencies:` block and names each one's versions in the text,
 * once per directory. The update type in the block is missing for indirect
 * packages, so the versions count too, and the highest one wins.
 * @public
 * @param {string[]} messages - The full message of every commit on the PR.
 * @returns {{ type: "major"|"minor"|"patch", count: number } | null} The
 *   highest bump and the number of packages, or null when any commit, package
 *   or version can't be read.
 */
export function parseGroupedBump(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return null;
	const packages = new Set();
	const ranks = [];
	/** Count an update; false when a version or its type can't be read. */
	const count = (from, to) => {
		const bump = FULL_VERSION.test(from) && FULL_VERSION.test(to) && parseSemverBump(`from ${from} to ${to}`);
		if (bump) ranks.push(BUMP_ORDER.indexOf(bump.type));
		return Boolean(bump);
	};
	for (const message of messages) {
		const text = String(message ?? "").replace(/\r\n/g, "\n");
		const block = text.match(/^---\nupdated-dependencies:\n([\s\S]*?)^\.\.\.$/m);
		if (!block) return null;
		const updates = readUpdates(text.slice(0, block.index));
		if (!updates) return null;
		const listed = new Set();
		for (const entry of block[1].split(/^(?=- )/m)) {
			const name = entry.match(/^- dependency-name: "?([^"\n]+)"?$/m)?.[1];
			const version = entry.match(/^ {2}dependency-version: (.*)$/m)?.[1];
			const froms = updates.filter((update) => update.name === name);
			if (!name || !version || froms.length === 0) return null;
			listed.add(name);
			if (!froms.every(({ from, to }) => count(from, to))) return null;
			// The listed version can differ from every one in the text.
			if (!froms.some(({ to }) => to === version) && !froms.every(({ from }) => count(from, version))) return null;
			const declared = entry.match(/^ {2}update-type: (.*)$/m)?.[1];
			if (declared === undefined) continue;
			const rank = BUMP_ORDER.indexOf(declared.replace(/^version-update:semver-/, ""));
			if (rank < 0) return null;
			ranks.push(rank);
		}
		if (!updates.every(({ name }) => listed.has(name))) return null;
		for (const name of listed) packages.add(name);
	}
	return { type: BUMP_ORDER[Math.max(...ranks)], count: packages.size };
}

/**
 * The updates named in the text of a group's commit message: its "Updates
 * `name` from X to Y" lines and the rows of its Package/From/To table.
 * @private
 * @param {string} text
 * @returns {Array<{ name: string, from: string, to: string }> | null} Null when
 *   a line can't be read or a package is removed.
 */
function readUpdates(text) {
	const updates = [];
	for (const line of text.split("\n")) {
		if (/^Removes `/.test(line)) return null;
		const isRow = /^\|/.test(line) && !/^\| (Package|---) \|/.test(line);
		if (!isRow && !/^Updates `/.test(line)) continue;
		const match = isRow
			? line.match(/^\| \[?([^\]|\s]+)(?:\]\([^)]*\))? \| `?([^`|\s]+)`? \| `?([^`|\s]+)`? \|$/)
			: line.match(/^Updates `([^`]+)` from (\S+) to (\S+)$/);
		if (!match) return null;
		updates.push({ name: match[1], from: match[2], to: match[3] });
	}
	return updates;
}

/**
 * The bump of a Dependabot PR: for a group from its commits, even when the
 * title has versions, otherwise from the title.
 * @public
 * @param {string} title - PR title.
 * @param {Array<object>} [commits] - `GET /pulls/{n}/commits` entries that passed the commit check.
 * @returns {ReturnType<typeof parseSemverBump> | ReturnType<typeof parseGroupedBump>}
 */
export function readBump(title, commits = []) {
	const messages = commits.map((commit) => String(commit?.commit?.message ?? ""));
	const isGroup = /\bthe \S+ group\b/i.test(String(title ?? "")) || messages.some((text) => /^ {2}dependency-group: /m.test(text));
	return isGroup ? parseGroupedBump(messages) : parseSemverBump(title);
}

/**
 * A bump in words, for the approval and the run summary.
 * @public
 * @param {{ type: string, from?: string, to?: string, count?: number }} bump
 * @returns {string} e.g. "minor bump from 1.0.0 to 1.1.0" or "minor group of 2 packages".
 */
export function describeBump({ type, from, to, count }) {
	if (count === undefined) return `${type} bump from ${from} to ${to}`;
	return `${type} group of ${count} ${count === 1 ? "package" : "packages"}`;
}

/**
 * Extract the required-status-check contexts from a `GET /rules/branches/<b>`
 * response (the effective rules from classic protection + rulesets). Tolerant
 * of a non-array or malformed payload — anything unexpected yields no contexts.
 * @public
 * @param {unknown} rules - The parsed API response.
 * @returns {string[]} The required check context names, trimmed; blank,
 *   whitespace-only, missing, or non-string contexts are dropped.
 */
export function requiredCheckContextsFromRules(rules) {
	const effective = Array.isArray(rules) ? rules : [];
	return effective
		.filter((r) => r && r.type === "required_status_checks")
		.flatMap((r) => (r.parameters && Array.isArray(r.parameters.required_status_checks) ? r.parameters.required_status_checks : []))
		.map((c) => (c && typeof c.context === "string" ? c.context.trim() : ""))
		.filter((ctx) => ctx.length > 0);
}

/**
 * Whether an `api()` error message denotes a 404 (branch has no effective rules)
 * versus any other failure (permission/network → protection state unknown).
 * `api()` throws `<METHOD> <path> -> <status>: <body>`.
 * @public
 * @param {unknown} message - The thrown error's message.
 * @returns {boolean} True only for a 404.
 */
export function isNotFoundError(message) {
	return typeof message === "string" && message.includes("-> 404");
}

/**
 * Extract the merge methods a branch's ruleset permits, from a
 * `GET /rules/branches/<b>` response — the `pull_request` rule's
 * `allowed_merge_methods`. Returns lowercase names (merge|squash|rebase); an
 * empty array means the ruleset does not restrict the method (honor the config).
 * @public
 * @param {unknown} rules - The parsed API response.
 * @returns {string[]}
 */
export function allowedMergeMethodsFromRules(rules) {
	const effective = Array.isArray(rules) ? rules : [];
	const prRule = effective.find((r) => r && r.type === "pull_request");
	const methods =
		prRule && prRule.parameters && Array.isArray(prRule.parameters.allowed_merge_methods) ? prRule.parameters.allowed_merge_methods : [];
	return methods.map((m) => String(m).toLowerCase()).filter(Boolean);
}

/**
 * Choose a merge method the branch actually permits: honor the configured method
 * when it is allowed (or when the ruleset doesn't restrict methods), else fall
 * back to the first allowed one (e.g. squash → merge on a merge-only branch).
 * @public
 * @param {string} configured - Configured method (any case).
 * @param {string[]} allowed - Lowercase allowed methods; empty = unrestricted.
 * @returns {string} Lowercase merge method (merge|squash|rebase).
 */
export function chooseMergeMethod(configured, allowed) {
	const want = String(configured || "merge").toLowerCase();
	if (!Array.isArray(allowed) || allowed.length === 0) return want;
	return allowed.includes(want) ? want : allowed[0];
}

/**
 * Whether an enablePullRequestAutoMerge error means the PR is ALREADY mergeable
 * (no required gate left to wait on) — GitHub reports "clean status" or "unstable
 * status" in that case. Only then is a direct-merge fallback appropriate; other
 * failures (repo auto-merge disabled, missing permissions, …) must surface, not
 * trigger a merge.
 * @public
 * @param {unknown} message - The thrown error's message.
 * @returns {boolean}
 */
export function isAlreadyMergeableError(message) {
	return typeof message === "string" && /\b(?:clean|unstable) status\b/i.test(message);
}

/**
 * Whether a PR's base branch is a protected release branch that must NEVER
 * receive a direct auto-merge. In the v4 staging-branch flow the default branch
 * (master/main) takes commits only via the release/hotfix lanes — only `next`
 * and `hotfixes` are valid auto-merge targets. GitHub opens Dependabot SECURITY
 * updates against the default branch (ignoring dependabot.yml's `target-branch`),
 * and redirect-hotfix-pr normally reroutes them to `hotfixes`; if that misses,
 * auto-merge must decline and leave the PR open for manual handling rather than
 * land it on the release branch. This is the defense-in-depth backstop behind
 * redirect-hotfix-pr.
 *
 * Refuses the repository's live default branch (whatever it's named, when
 * known) AND the conventional release-branch names `master`/`main` — the latter
 * unconditionally, so the guard still fires when the default branch can't be
 * resolved from the PR payload and never silently opens up.
 * @public
 * @param {string} baseRef - The PR's (live) base branch.
 * @param {string} [defaultBranch] - The repository's default branch, when known.
 * @returns {boolean} True when the base is protected (auto-merge must be refused).
 */
export function isProtectedBase(baseRef, defaultBranch) {
	if (!baseRef) return false;
	if (defaultBranch && baseRef === defaultBranch) return true;
	return baseRef === "master" || baseRef === "main";
}

/** Marker for the single comment the commit gate posts on a PR (refreshed, never duplicated). */
export const COMMIT_GATE_SENTINEL = "<!-- dependabot-commit-gate -->";

/**
 * Whether every commit on a PR was authored and committed by an allowed bot
 * account and carries GitHub's own verification. Dependabot's commits are
 * authored by `dependabot[bot]` and committed by `web-flow` (GitHub commits
 * Dependabot's changes as its web-flow identity), and GitHub signs them.
 * `allowedLogins` widens the author/committer set for other configured bots.
 *
 * @public
 * @param {Array<object>} commits - `GET /pulls/{n}/commits` entries.
 * @param {string[]} allowedLogins - Logins allowed as author or committer
 *   (e.g. `dependabot[bot]` plus the configured actors). `web-flow` is always
 *   allowed as committer only.
 * @returns {{ ok: boolean, failures: Array<{ sha: string, reason: string }> }}
 *   `ok` is true only when there is at least one commit and every commit
 *   passes; each failure names the short SHA and the reason.
 */
export function checkDependabotCommits(commits, allowedLogins) {
	// GitHub logins are case-insensitive; compare normalized on both sides.
	// `web-flow` is never allowed as an AUTHOR regardless of configuration —
	// it is the identity GitHub commits Dependabot's changes AS, so it may
	// only appear as committer.
	const allowed = new Set((Array.isArray(allowedLogins) ? allowedLogins : []).filter(Boolean).map((login) => String(login).toLowerCase()));
	const list = Array.isArray(commits) ? commits : [];
	const failures = [];
	for (const commit of list) {
		const sha = String(commit?.sha || "").slice(0, 7) || "unknown";
		const author = String(commit?.author?.login || "").toLowerCase();
		const committer = String(commit?.committer?.login || "").toLowerCase();
		const verified = commit?.commit?.verification?.verified === true;
		const reasons = [];
		if (author === "web-flow" || !allowed.has(author)) reasons.push(`author ${author || "<none>"} is not an allowed bot account`);
		if (committer !== "web-flow" && !allowed.has(committer))
			reasons.push(`committer ${committer || "<none>"} is not an allowed bot account or web-flow`);
		if (!verified) reasons.push("the commit carries no GitHub verification");
		if (reasons.length > 0) failures.push({ sha, reason: reasons.join("; ") });
	}
	return { ok: list.length > 0 && failures.length === 0, failures };
}

/**
 * The body of the commit-gate comment: names every failing short SHA and why
 * it failed, in the same neutral terms the check uses. The sentinel first
 * line lets a re-run refresh this comment instead of posting another.
 * @public
 * @param {Array<{ sha: string, reason: string }>} failures
 * @param {string[]} allowedLogins
 * @returns {string}
 */
export function buildCommitGateComment(
	failures,
	allowedLogins,
	intro = "🤖 Auto-merge is off for this PR: not every commit comes from an allowed bot account or carries GitHub's verification."
) {
	const lines = (Array.isArray(failures) ? failures : []).map((f) => `- \`${f.sha}\` — ${f.reason}`);
	return [
		COMMIT_GATE_SENTINEL,
		intro,
		"",
		...lines,
		"",
		`Allowed accounts: ${allowedLogins.join(", ")} — plus \`web-flow\` as committer (GitHub commits Dependabot's changes). Once every commit qualifies, the next run re-checks.`
	].join("\n");
}

/**
 * Whether every push on the PR's head branch came from an allowed bot
 * account. The repository activity feed lists every push and force-push on a
 * branch with the account that performed it — commit metadata alone can name
 * a bot while the push itself came from someone else's credentials.
 * @public
 * @param {Array<object>} entries - `GET /repos/{o}/{r}/activity?ref=...`
 *   entries (activity_type, actor, before, after).
 * @param {string[]} allowedLogins - Logins allowed to push (case-insensitive).
 * @returns {{ ok: boolean, failures: Array<{ sha: string, reason: string }> }}
 */
export function checkPushActors(entries, allowedLogins) {
	const allowed = new Set((Array.isArray(allowedLogins) ? allowedLogins : []).filter(Boolean).map((login) => String(login).toLowerCase()));
	const list = Array.isArray(entries) ? entries : [];
	if (list.length === 0) return { ok: false, failures: [] }; // an empty feed covers nothing
	const failures = [];
	for (const entry of list) {
		const login = String(entry?.actor?.login || "").toLowerCase();
		if (!allowed.has(login)) {
			failures.push({ sha: String(entry?.after || "").slice(0, 7) || "unknown", reason: `pushed by ${login || "<none>"}` });
		}
	}
	return { ok: failures.length === 0, failures };
}

/**
 * Whether the activity feed has caught up with the commit being checked: its
 * newest push-type entry (push, force_push, branch_creation) must land on
 * `headSha`. SHAs compare case-insensitively.
 * @public
 * @param {Array<object>} entries - Activity feed entries, newest first.
 * @param {string} headSha - The head the commit check ran against.
 * @returns {boolean}
 */
export function headPushConfirmed(entries, headSha) {
	const list = Array.isArray(entries) ? entries : [];
	const pushTypes = new Set(["push", "force_push", "branch_creation"]);
	const newest = list.find((e) => pushTypes.has(String(e?.activity_type || "")));
	return Boolean(newest) && String(newest?.after || "").toLowerCase() === String(headSha || "").toLowerCase();
}

/**
 * Cut the activity feed down to the branch's CURRENT lifetime: the `?ref=`
 * feed lists every push ever made to a branch with this name, and Dependabot
 * reuses branch names — older same-named branches must not block today's PR.
 * Walks the newest-first list up to and including the most recent
 * `branch_creation` entry; a feed without one (older repos predate the
 * endpoint) keeps everything.
 * @public
 * @param {Array<object>} entries - Activity feed entries, newest first.
 * @returns {Array<object>}
 */
export function entriesUpToBranchCreation(entries) {
	const list = Array.isArray(entries) ? entries : [];
	const cut = list.findIndex((e) => String(e?.activity_type || "") === "branch_creation");
	return cut === -1 ? list : list.slice(0, cut + 1);
}

/**
 * Whether a base branch's RULESET rules dismiss stale reviews on push —
 * the real guarantee behind the whole commit gate: an approval from an
 * earlier head must not survive new commits. `GET /rules/branches/<b>`
 * returns ruleset rules only; classic branch protection lives on its own
 * endpoint and is checked separately (the classic branch below is kept for
 * direct callers of this helper, but the rules endpoint never produces it).
 * @public
 * @param {unknown} rules - The parsed `GET /rules/branches/<b>` response.
 * @returns {boolean}
 */
export function dismissStaleReviewsFromRules(rules) {
	const effective = Array.isArray(rules) ? rules : [];
	return effective.some((r) => {
		if (!r) return false;
		if (r.type === "pull_request") return r.parameters?.dismiss_stale_reviews_on_push === true;
		if (r.type === "required_pull_request_reviews") return r.parameters?.dismiss_stale_reviews === true;
		return false;
	});
}
