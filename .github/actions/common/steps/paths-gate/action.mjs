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
 * a change is skipped when EVERY changed file is skippable, i.e. it matches
 * the caller's `test_skip_default_paths` list (the built-in default
 * categories: docs, `tools/**`, non-workflow `.github` content) or its
 * `test_skip_include_paths` list, and does NOT match `test_skip_exclude_paths`
 * — a matching exclusion file always runs the tests, whatever else matches
 * it. A skip means the Build & Test matrix, coverage and browser legs don't
 * run, while the type check runs unless it is skipped or the repo has no Node
 * project and lint/format runs on integration-branch pushes. The skip is
 * written to the run summary when the caller opts in (`test_skip_summary`),
 * so a CI run is never silent about it.
 * `.github/workflows/**` is a FIXED exclusion, not a list entry: a change to
 * what CI even runs always runs the matrix, and no input can override it.
 * All three lists are plain glob lists — there is no `!` negation, and
 * `paths_ignore` never had one (a leading `!` matches literally, as it
 * always has).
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
 *   - a PR-files listing that may be cut short — paginate ran out of rate
 *     limit partway through, or it reached the API's 3,000-file cap;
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
 * Split a multiline glob list into its patterns. Blank lines and `#` comment
 * lines are dropped; there is no negation — exclusions live in their own
 * list (`test_skip_exclude_paths`), and `paths_ignore` has none.
 *
 * @param {string} raw - Multiline glob list, `#` comments allowed.
 * @returns {string[]}
 */
function parsePatterns(raw) {
	return raw
		.split("\n")
		.map((s) => s.trim())
		.filter((s) => s && !s.startsWith("#"));
}

/**
 * Does a file match any pattern in the list?
 *
 * @param {string} file
 * @param {string[]} patterns
 * @returns {boolean}
 */
function matchesAny(file, patterns) {
	return patterns.some((p) => globMatch(file, p));
}

/** Prefixes feature-pr.yml routes into `next`. Keep in step with its case arms. */
const NEXT_PREFIXES = ["feat", "feature", "fix", "docs", "chore", "deps", "refactor", "ci", "perf", "test", "style", "release"];

/**
 * Fixed test-skip exclusion (#723): a file under `.github/workflows/**`
 * ALWAYS runs the tests, whatever the caller declares. This is not a list
 * entry and no input can override it — a change to what CI even runs must
 * always run the matrix. The caller's `test_skip_exclude_paths` (and the
 * repo's `CLDMV_TEST_SKIP_EXCLUDE_PATHS` variable, which the CI workflow
 * unions into it) can only add more always-run files, never remove this one.
 */
const FIXED_TEST_EXCLUDE_PATHS = ".github/workflows/**";

/**
 * The compare API lists at most 300 files. A diff that reaches the cap may be
 * truncated, so it can't prove the change is docs-only.
 */
const COMPARE_FILE_CAP = 300;

/**
 * The PR-files API (`GET /pulls/{n}/files`) lists at most 3,000 files. A
 * listing that reaches the cap may be truncated, so it can't prove the
 * change is docs-only or skippable — same reasoning as the compare cap.
 */
const PR_FILES_CAP = 3000;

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
 * The paths a diff entry touches. A rename (or any entry carrying a
 * `previous_filename`) touches BOTH its old and new path, so both are
 * returned and both are judged: an entry is only ignored/skippable when
 * every path it touches is (#723) — a rename out of a docs/tools/.github
 * area still runs the tests, and a rename out of `.github/workflows/**`
 * trips the fixed exclusion on its old path.
 *
 * @param {object} entry - A compare or PR-files entry.
 * @returns {string[]} The entry's changed paths (one, or two for a rename).
 */
function entryPaths(entry) {
	return [entry?.filename, entry?.previous_filename].filter(Boolean);
}

/**
 * Turn a compare response into a changed-path list, refusing one the API may
 * have cut short. Rename entries contribute both of their paths (see
 * {@link entryPaths}).
 *
 * @param {object} compare - GET /compare response.
 * @param {string} label - Range description for the log.
 * @returns {{files: string[] | null, reason: string, fallback?: boolean}}
 */
function compareFiles(compare, label) {
	const entries = compare?.files || [];
	const files = [...new Set(entries.flatMap(entryPaths))];
	if (entries.length >= COMPARE_FILE_CAP) {
		return { files: null, fallback: true, reason: `${label} lists ${entries.length} files, the API's cap, so the list may be truncated` };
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
			const { items, rateLimitedOut } = await paginate(`/pulls/${prNumber}/files`, { token, owner, repo });
			// A listing that was cut short can't prove the change is docs-only
			// or skippable — run the full CI, like the compare cap. paginate
			// hands back a PARTIAL list when the rate limit dips below its
			// floor mid-walk, and GitHub's API stops at 3,000 files even when
			// asked for more.
			if (rateLimitedOut) {
				return {
					files: null,
					fallback: true,
					reason: `PR #${prNumber} file listing was cut short by the rate limit (${items.length} entries collected)`
				};
			}
			if (items.length >= PR_FILES_CAP) {
				return {
					files: null,
					fallback: true,
					reason: `PR #${prNumber} lists ${items.length} files, the API's cap, so the list may be truncated`
				};
			}
			return { files: [...new Set(items.flatMap(entryPaths))], reason: `PR #${prNumber}` };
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
	// paths_ignore: a plain glob list, no negation — a leading `!` is an
	// inert literal pattern here, as it always has been.
	const ignorePatterns = parsePatterns(getInput("paths_ignore"));
	// Test-skip set (#723): a file is skippable when it matches the default
	// paths or the include paths and none of the exclusions. The caller's
	// `CLDMV_TEST_SKIP_INCLUDE_PATHS` / `CLDMV_TEST_SKIP_EXCLUDE_PATHS`
	// variables are unioned into these two lists by the CI workflow before
	// they get here. The fixed `.github/workflows/**` exclusion rides in the
	// exclusion list, so it wins over both.
	const skipInclude = [...parsePatterns(getInput("test_skip_default_paths")), ...parsePatterns(getInput("test_skip_include_paths"))];
	const skipExclude = [...parsePatterns(getInput("test_skip_exclude_paths")), FIXED_TEST_EXCLUDE_PATHS];

	if (ignorePatterns.length === 0 && skipInclude.length === 0) {
		console.log("ℹ️ paths_ignore and the test-skip paths are empty — opting out (docs_only=false, test_skip=false).");
		setOutputs({ docs_only: "false", test_skip: "false" });
		process.exit(0);
	}

	const token = getInput("github-token", { required: true });
	const { owner, repo } = parseRepo(process.env.GITHUB_REPOSITORY);

	console.log("📑 Ignore patterns:");
	for (const p of ignorePatterns) console.log(`  ${p}`);
	console.log("⏭️ Test-skip include patterns:");
	for (const p of skipInclude) console.log(`  ${p}`);
	console.log("⏭️ Test-skip exclude patterns (matching files always run the tests):");
	for (const p of skipExclude) console.log(`  ${p}`);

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
		// `files` is a flat path list in which a rename contributes both its
		// old and new path (#723), so an entry counts as tracked/skipped only
		// when BOTH of its paths are — judged per path below, the aggregate
		// `docs_only` / `test_skip` come out right either way.
		let tracked = 0;
		let withTests = 0;
		for (const f of files) {
			const ignored = matchesAny(f, ignorePatterns);
			// Precedence (#723): an exclusion (including the fixed
			// .github/workflows/** rule) wins over everything; a file is
			// skippable only when it matches the include set.
			const skipped = !matchesAny(f, skipExclude) && matchesAny(f, skipInclude);
			if (!ignored) tracked++;
			if (!skipped) withTests++;
			console.log(`  ${ignored ? "✓ ignored" : skipped ? "⏭️ skip" : "✗ tracked"}  ${f}`);
		}
		const docsOnly = tracked === 0 ? "true" : "false";
		const testSkip = withTests === 0 ? "true" : "false";
		console.log(`📌 docs_only=${docsOnly} (${tracked} tracked / ${files.length} total)`);
		console.log(`📌 test_skip=${testSkip} (${withTests} with tests / ${files.length} total)`);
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
