/**
 * @fileoverview Decide whether a triggering change is entirely covered by a
 * caller-supplied `paths_ignore` glob list. Emits `docs_only=true` if every
 * file in the diff matches at least one ignore glob; otherwise `docs_only=false`.
 *
 * Why this exists: putting `paths-ignore:` at the workflow trigger level skips
 * the workflow entirely when only ignored files change, which means the
 * Required PR Check status never posts and branch protection blocks the PR.
 * Moving the decision inside the workflow lets us short-circuit heavy jobs
 * while still posting a green Required PR Check on docs-only PRs.
 *
 * Test-skip paths (#723): the same changed-file set also decides `test_skip` —
 * every changed file matching the built-in default categories (docs, dev
 * tooling, non-workflow `.github` content), the caller's `test_skip_paths`
 * input or its `CLDMV_TEST_SKIP_PATHS` variable means the Build & Test matrix,
 * coverage and browser legs don't run, while the type check runs unless it is
 * skipped or the repo has no Node project and lint/format runs on
 * integration-branch pushes. The skip is written to the run summary when the caller opts in
 * (`test_skip_summary`), so a CI run is never silent about it.
 * Patterns starting with `!` exclude a file from a test-skip list (the
 * built-in default keeps `.github/workflows/**` out of its `.github/**`
 * skip); `paths_ignore` has no negation and matches a leading `!` literally,
 * as it always has.
 *
 * Event handling:
 *   - pull_request / pull_request_target → GET /pulls/{n}/files (paginated)
 *   - push to a feature branch           → GET /compare/{base}...{after}, where
 *     {base} is the branch its PR targets, routed like feature-pr.yml:
 *     `hotfix/**` → hotfixes, the captured prefixes → next, anything else →
 *     the default branch. That is the PR's own diff, so it is right on the
 *     first push (zero `before`) and on every later push. `before..after`
 *     only sees the latest push and would call a branch docs-only after a
 *     docs commit lands on top of a code commit. A base that doesn't exist
 *     (a repo with no `next`) falls back to the default branch.
 *   - push to an integration branch      → GET /compare/{before}...{after}
 *     (next, hotfixes, master/main or the default branch, where the push
 *     itself is the change set)
 *   - workflow_dispatch / schedule       → no diff context; output is empty
 *     (callers should treat empty as "not docs_only" — i.e. run normally)
 *
 * Fallback: whenever the diff can't be trusted, the gate emits
 * `docs_only=false` plus a `::notice::` naming the reason, so the full CI runs.
 * It never fails the run because of the comparison. That covers:
 *   - a push to an integration branch whose `before` is missing or the zero
 *     SHA (new branch / new ref);
 *   - a feature-branch push whose compare fails against both the PR base and
 *     the default branch;
 *   - a compare that lists 300 files, the API's cap (the list may be cut short);
 *   - a compare API failure — `404 No common ancestor` when the pushed ref's
 *     history was rewritten (e.g. a new root commit force-pushed over the old
 *     tip), `404 Not Found` when `before` no longer exists, or any other error;
 *   - a compare whose `status` is not `ahead`/`identical` (`diverged` or
 *     `behind`), i.e. `before` is not an ancestor of `after` after a
 *     force-push. A three-dot diff there would describe the wrong change set
 *     (a force-push back to an older commit diffs as empty → docs_only=true).
 *   - a failure listing a pull request's files.
 *
 * Glob semantics mirror GitHub's `paths-ignore`: `*` matches non-slash, a
 * `**` followed by a slash crosses whole path segments (`**` glued to text
 * matches anything mid-pattern; at the end of a pattern it needs its own
 * segment boundary — see globMatch). Patterns are anchored at the path
 * root.
 *
 * @module @cldmv/.github.common.steps.paths-gate
 */

import { getInput, getEventPayload, setOutputs, appendSummary } from "../../../common/common/core.mjs";
import { api, paginate, parseRepo } from "../../../github/api/_api/core.mjs";

/**
 * Convert a paths-ignore glob to an anchored RegExp.
 * A `**` followed by a slash matches zero or more whole leading path
 * segments, a `**` at the end matches zero or more whole trailing segments,
 * `*` matches non-slash and `?` matches a single non-slash. A `**` glued to
 * other characters (e.g. `**.md`) matches anything; at the end of a
 * pattern, though, a glued `**` needs its own segment boundary (`src**`
 * matches `src/a` but not `srcfile`). Other regex
 * metacharacters are escaped. This mirrors GitHub's `paths-ignore` segment
 * semantics: `**` + `/generated/**` matches `src/generated/out.ts` but not
 * `src/regenerated-helper.ts`, and `dist/**` does not match `distfoo`.
 * Patterns are anchored at the path root. The branch-retention and
 * compute-path-labels matchers still match `**` as any characters — keep
 * the difference in mind when copying globs between them.
 *
 * @param {string} name - Filename to test (forward-slash separated).
 * @param {string} pattern - Glob pattern.
 * @returns {boolean}
 */
function globMatch(name, pattern) {
	let re = "^";
	let i = 0;
	while (i < pattern.length) {
		const c = pattern[i];
		if (c === "*" && pattern[i + 1] === "*") {
			if (pattern[i + 2] === "/") {
				// `**/` — zero or more whole leading segments
				re += "(?:[^/]*/)*";
				i += 3;
			} else if (i + 2 === pattern.length) {
				// `**` at the end — everything after what came before: a `**`
				// right after a `/` (or at the pattern start) takes any
				// remainder, otherwise it needs its own segment boundary.
				re += re === "^" || pattern[i - 1] === "/" ? ".*" : "(?:/.*)?";
				i += 2;
			} else {
				// `**` glued to other characters (e.g. `**.md`) — anything
				re += ".*";
				i += 2;
			}
			continue;
		}
		if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else if (".\\+()|^$[]{}".includes(c)) re += "\\" + c;
		else re += c;
		i++;
	}
	return new RegExp(re + "$").test(name);
}

/**
 * Split a glob list into positive patterns and negated (`!`) exclusions.
 * A file matches such a list when it matches at least one positive pattern
 * and no negated one — the exclusion always wins. GitHub's own
 * paths-ignore has no negation; this is a local extension the built-in
 * test-skip default uses to keep `.github/workflows/**` out of a `.github/**`
 * skip.
 *
 * @param {string} raw - Multiline glob list, `#` comments allowed.
 * @returns {{include: string[], exclude: string[]}}
 */
function compilePatterns(raw) {
	const include = [];
	const exclude = [];
	for (const s of raw
		.split("\n")
		.map((s) => s.trim())
		.filter((s) => s && !s.startsWith("#"))) {
		if (s.startsWith("!")) exclude.push(s.slice(1));
		else include.push(s);
	}
	return { include, exclude };
}

/**
 * Does a file match a compiled pattern list?
 *
 * @param {string} file
 * @param {{include: string[], exclude: string[]}} set
 * @returns {boolean}
 */
function matchesAny(file, { include, exclude }) {
	if (exclude.some((p) => globMatch(file, p))) return false;
	return include.some((p) => globMatch(file, p));
}

/** Prefixes feature-pr.yml routes into `next`. Keep in step with its case arms. */
const NEXT_PREFIXES = ["feat", "feature", "fix", "docs", "chore", "deps", "refactor", "ci", "perf", "test", "style", "release"];

/**
 * Built-in default test-skip paths (#723): categories whose changes have no
 * covering tests in a typical repo — docs, the repo's own metadata, dev
 * tooling and non-workflow `.github` content. Applied only when the caller
 * passes `test_skip_default: true` (the CI workflow does by default; other
 * consumers of this action stay off, as does a missing or empty input);
 * extend with `test_skip_paths` and the caller's `CLDMV_TEST_SKIP_PATHS`
 * variable. The negation keeps CI configuration (workflow edits change what
 * CI even runs) out of the skip.
 */
const DEFAULT_TEST_SKIP_PATHS = [
	"**.md",
	"*.md",
	"docs/**",
	"LICENSE",
	".gitignore",
	"tools/dev/**",
	".github/**",
	"!.github/workflows/**"
];

/**
 * The compare API lists at most 300 files. A diff that reaches the cap may be
 * truncated, so it can't prove the change is docs-only.
 */
const COMPARE_FILE_CAP = 300;

/**
 * Pick the branch a pushed branch's PR will target, mirroring feature-pr.yml.
 * Returns null for integration branches, whose push is diffed against `before`.
 *
 * @param {string} branch - Pushed branch name (without refs/heads/).
 * @param {string} defaultBranch - Repository default branch.
 * @returns {string|null}
 */
function resolvePrBase(branch, defaultBranch) {
	if (!branch) return null;
	const integration = new Set(["next", "hotfixes", "master", "main", defaultBranch].filter(Boolean));
	if (integration.has(branch)) return null;
	if (branch.startsWith("hotfix/")) return "hotfixes";
	if (NEXT_PREFIXES.some((p) => branch.startsWith(`${p}/`))) return "next";
	return defaultBranch || null;
}

/**
 * Turn a compare response into a file list, refusing one the API may have cut short.
 *
 * @param {object} compare - GET /compare response.
 * @param {string} label - Range description for the log.
 * @returns {{files: string[] | null, reason: string, fallback?: boolean}}
 */
function compareFiles(compare, label) {
	const files = (compare?.files || []).map((f) => f.filename);
	if (files.length >= COMPARE_FILE_CAP) {
		return { files: null, fallback: true, reason: `${label} lists ${files.length} files, the API's cap, so the list may be truncated` };
	}
	return { files, reason: label };
}

/**
 * Collect changed-file paths for the current event from the GitHub REST API.
 *
 * @param {object} args
 * @param {string} args.token
 * @param {string} args.owner
 * @param {string} args.repo
 * @returns {Promise<{files: string[] | null, reason: string, fallback?: boolean}>}
 *          `files` is `null` when the event has no diff context. `fallback` is
 *          true when a diff was expected but can't be trusted — the caller
 *          must then run the full CI (`docs_only=false`).
 */
async function collectChangedFiles({ token, owner, repo }) {
	const eventName = process.env.GITHUB_EVENT_NAME || "";
	const event = getEventPayload();

	if (eventName === "pull_request" || eventName === "pull_request_target") {
		const prNumber = event.pull_request?.number ?? event.number;
		if (!prNumber) return { files: null, reason: "pull_request event without PR number" };
		try {
			const { items } = await paginate(`/pulls/${prNumber}/files`, { token, owner, repo });
			return { files: items.map((f) => f.filename), reason: `PR #${prNumber}` };
		} catch (error) {
			return { files: null, fallback: true, reason: `listing PR #${prNumber} files failed (${error.message})` };
		}
	}

	if (eventName === "push") {
		const before = event.before || "";
		const after = event.after || process.env.GITHUB_SHA || "";
		const ref = event.ref || process.env.GITHUB_REF || "";
		const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
		const defaultBranch = event.repository?.default_branch || "";
		const prBase = resolvePrBase(branch, defaultBranch);

		if (prBase) {
			const bases = [...new Set([prBase, defaultBranch].filter(Boolean))];
			const failures = [];
			for (const base of bases) {
				try {
					const compare = await api("GET", `/compare/${encodeURIComponent(base)}...${after}`, null, { token, owner, repo });
					return compareFiles(compare, `compare ${base}...${branch} (PR base)`);
				} catch (error) {
					failures.push(`${base}: ${error.message}`);
				}
			}
			return { files: null, fallback: true, reason: `compare against the PR base failed (${failures.join("; ")})` };
		}

		// next/hotfixes: judge the push by everything it would release (the
		// default branch compared to the pushed tip), not by this push alone.
		// The release PR takes its required check from this run, so a docs-only
		// last merge (the changelog PR) must not skip the tests for the code
		// merged before it (#588). If that compare fails, fall through to the
		// push's own range below.
		if ((branch === "next" || branch === "hotfixes") && defaultBranch && before && !/^0+$/.test(before)) {
			try {
				const unreleased = await api("GET", `/compare/${encodeURIComponent(defaultBranch)}...${after}`, null, { token, owner, repo });
				return compareFiles(unreleased, `compare ${defaultBranch}...${branch} (unreleased changes)`);
			} catch (error) {
				console.log(`ℹ️ compare ${defaultBranch}...${branch} failed (${error.message}); using the push's own range.`);
			}
		}

		if (!before || /^0+$/.test(before)) {
			return {
				files: null,
				fallback: true,
				reason: `push has no usable \`before\` SHA (${before ? "zero SHA — new branch or ref" : "missing"})`
			};
		}
		let compare;
		try {
			compare = await api("GET", `/compare/${before}...${after}`, null, { token, owner, repo });
		} catch (error) {
			const noAncestor = /no common ancestor/i.test(error.message);
			const why = noAncestor
				? "no common ancestor — the pushed ref's history was rewritten"
				: / -> 404:/.test(error.message)
					? "`before` not found — likely removed by a force-push"
					: "compare API error";
			return { files: null, fallback: true, reason: `compare ${before}...${after} failed: ${why} (${error.message})` };
		}
		const status = compare?.status || "";
		if (status && status !== "ahead" && status !== "identical") {
			return {
				files: null,
				fallback: true,
				reason: `compare ${before}...${after} status=${status} — \`before\` is not an ancestor of \`after\` (force-push)`
			};
		}
		return compareFiles(compare, `compare ${before}...${after}`);
	}

	return { files: null, reason: `event=${eventName} has no diff context` };
}

/**
 * Merge compiled pattern lists into one (later exclusions apply globally).
 *
 * @param {...{include: string[], exclude: string[]}} sets
 * @returns {{include: string[], exclude: string[]}}
 */
function mergeSets(...sets) {
	return {
		include: sets.flatMap((s) => s.include),
		exclude: sets.flatMap((s) => s.exclude)
	};
}

/**
 * Write the test-skip section to the run summary. Only called when the skip
 * is the actual reason the heavy legs didn't run — a docs-only change skips
 * everything anyway and needs no second explanation.
 *
 * @param {string[]} files
 * @param {string} reason - Where the changed-file list came from.
 */
function writeSkipSummary(files, reason) {
	appendSummary("## ⏭️ CI test legs skipped");
	appendSummary("");
	appendSummary(
		`Every changed file matches the declared test-skip paths (source: ${reason}) — the Build & Test matrix, coverage and browser legs did not run. The type check runs unless it is skipped or the repo has no Node project; lint/format runs on integration-branch pushes.`
	);
	appendSummary("");
	for (const f of files) appendSummary(`- \`${f}\``);
}

try {
	// Legacy behaviour for paths_ignore: a plain glob list, no `!` negation —
	// a leading `!` was always an inert literal pattern here. The `!`
	// exclusion extension applies to the test-skip lists only (#723).
	const ignoreSet = {
		include: getInput("paths_ignore")
			.split("\n")
			.map((s) => s.trim())
			.filter((s) => s && !s.startsWith("#")),
		exclude: []
	};
	const skipSet = mergeSets(
		getInput("test_skip_default") === "true" ? compilePatterns(DEFAULT_TEST_SKIP_PATHS.join("\n")) : { include: [], exclude: [] },
		compilePatterns(getInput("test_skip_paths")),
		compilePatterns(getInput("test_skip_paths_variable"))
	);

	if (ignoreSet.include.length === 0 && skipSet.include.length === 0) {
		console.log("ℹ️ paths_ignore and the test-skip paths are empty — opting out (docs_only=false, test_skip=false).");
		setOutputs({ docs_only: "false", test_skip: "false" });
		process.exit(0);
	}

	const token = getInput("github-token", { required: true });
	const { owner, repo } = parseRepo(process.env.GITHUB_REPOSITORY);

	console.log("📑 Ignore patterns:");
	for (const p of ignoreSet.include) console.log(`  ${p}`);
	console.log("⏭️ Test-skip patterns:");
	for (const p of skipSet.include) console.log(`  ${p}`);
	for (const p of skipSet.exclude) console.log(`  !${p}`);

	const { files, reason, fallback } = await collectChangedFiles({ token, owner, repo });

	if (fallback) {
		// Workflow commands are single-line; `%` must be escaped as `%25`.
		const message = reason.replace(/%/g, "%25").replace(/\s*[\r\n]+\s*/g, " ");
		console.log(`::notice title=Paths Gate::Running full CI (docs_only=false, test_skip=false): ${message}`);
		setOutputs({ docs_only: "false", test_skip: "false" });
	} else if (files === null) {
		console.log(`ℹ️ No diff context (${reason}) — emitting empty docs_only and test_skip.`);
		setOutputs({ docs_only: "", test_skip: "" });
	} else if (files.length === 0) {
		console.log("ℹ️ Empty diff — treating as docs_only and test_skip.");
		setOutputs({ docs_only: "true", test_skip: "true" });
	} else {
		console.log(`📂 Changed files (${files.length}, source: ${reason}):`);
		let tracked = 0;
		let skippable = 0;
		for (const f of files) {
			const ignored = matchesAny(f, ignoreSet);
			const skipped = matchesAny(f, skipSet);
			if (!ignored) tracked++;
			if (!skipped) skippable++;
			console.log(`  ${ignored ? "✓ ignored" : skipped ? "⏭️ skip" : "✗ tracked"}  ${f}`);
		}
		const docsOnly = tracked === 0 ? "true" : "false";
		const testSkip = skippable === 0 ? "true" : "false";
		console.log(`📌 docs_only=${docsOnly} (${tracked} tracked / ${files.length} total)`);
		console.log(`📌 test_skip=${testSkip} (${skippable} with tests / ${files.length} total)`);
		// The summary section is opt-in (#723): the CI workflow sets it;
		// other consumers of this action (CodeQL gating, docs-only gating)
		// don't describe a Build & Test matrix they don't have.
		if (testSkip === "true" && docsOnly !== "true" && getInput("test_skip_summary") === "true") writeSkipSummary(files, reason);
		setOutputs({ docs_only: docsOnly, test_skip: testSkip });
	}
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
