#!/usr/bin/env node
/**
 * @fileoverview Tests for the paths-gate action: the docs_only decision on a
 * normal diff, and the fall-back-to-full-CI paths when the diff can't be
 * trusted (zero/missing `before`, `404 No common ancestor`, a `before` removed
 * by a force-push, a non-ancestor `before`). Also the test_skip decision
 * (#723): the built-in default categories, the negation that keeps
 * .github/workflows/** out of a .github/** skip, the caller's extra globs and
 * the CLDMV_TEST_SKIP_PATHS variable, and the default opt-out. Each case runs
 * action.mjs as a subprocess, exactly as the Actions runner invokes it, with
 * `fetch` replaced by a preloaded mock that answers from a canned route table.
 * Run via `npm test` from the repo root.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const actionPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "action.mjs");

let failures = 0;
function eq(actual, expected, label) {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (ok) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}`);
		console.error(`     expected: ${JSON.stringify(expected)}`);
		console.error(`     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

const BEFORE = "fd7d98bc6e3c42151ff6e04381a3bfaf7b9974a4";
const AFTER = "392bff48aeddaa490034c8fe40de7a41f6e6739a";
const ZERO = "0000000000000000000000000000000000000000";
const PATTERNS = "**.md\ndocs/**\nLICENSE";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "paths-gate-test-"));

// Preloaded into the action's process: replaces global fetch with a lookup in
// the MOCK_ROUTES table ({ "<url substring>": { status, body } }). Any request
// with no matching route is a test bug, so it answers 599.
const mockPath = path.join(scratch, "mock-fetch.mjs");
fs.writeFileSync(
	mockPath,
	`const routes = JSON.parse(process.env.MOCK_ROUTES || "{}");
globalThis.fetch = async (url) => {
	for (const [needle, { status, body }] of Object.entries(routes)) {
		if (String(url).includes(needle)) {
			return new Response(typeof body === "string" ? body : JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" }
			});
		}
	}
	return new Response("unmocked " + url, { status: 599 });
};
`
);

/**
 * Run the action against a synthetic event.
 * @param {object} opts
 * @param {string} opts.eventName - GITHUB_EVENT_NAME.
 * @param {object} opts.event - Event payload written to GITHUB_EVENT_PATH.
 * @param {object} [opts.routes] - Mock fetch route table.
 * @param {object} [opts.inputs] - Extra INPUT_* env vars (INPUT_PATHS_IGNORE
 *        defaults to PATTERNS; pass `inputs: { INPUT_PATHS_IGNORE: "" }` to
 *        override).
 * @returns {{ status: number|null, stdout: string, stderr: string, docsOnly: string|undefined, testSkip: string|undefined, notices: string[], errors: string[] }}
 */
function run({ eventName, event, routes = {}, inputs = {} }) {
	const eventFile = path.join(scratch, "event.json");
	const outFile = path.join(scratch, "output.txt");
	fs.writeFileSync(eventFile, JSON.stringify(event));
	fs.rmSync(outFile, { force: true });
	const env = {
		...process.env,
		INPUT_PATHS_IGNORE: PATTERNS,
		// The CI workflow (workflow-ci.yml) passes test_skip_default:
		// inputs.default_test_skip_paths, whose default is true — the rows
		// below test that caller. A row overrides it, or sets it to
		// `undefined` to drop the variable entirely and pin the
		// missing/empty behaviour.
		INPUT_TEST_SKIP_DEFAULT: "true",
		"INPUT_GITHUB-TOKEN": "test-token",
		GITHUB_REPOSITORY: "CLDMV/example",
		GITHUB_EVENT_NAME: eventName,
		GITHUB_EVENT_PATH: eventFile,
		GITHUB_OUTPUT: outFile,
		GITHUB_SHA: AFTER,
		GITHUB_REF: "",
		MOCK_ROUTES: JSON.stringify(routes),
		...inputs
	};
	for (const [key, value] of Object.entries(inputs)) if (value === undefined) delete env[key];
	const r = spawnSync(process.execPath, ["--import", pathToFileURL(mockPath).href, actionPath], {
		encoding: "utf8",
		env
	});
	const out = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
	const docs = out.match(/^docs_only=(.*)$/m);
	const skip = out.match(/^test_skip=(.*)$/m);
	const lines = `${r.stdout}\n${r.stderr}`.split("\n");
	return {
		status: r.status,
		stdout: r.stdout,
		stderr: r.stderr,
		docsOnly: docs ? docs[1] : undefined,
		testSkip: skip ? skip[1] : undefined,
		notices: lines.filter((l) => l.startsWith("::notice")),
		errors: lines.filter((l) => l.startsWith("::error"))
	};
}

const compareRoute = `/compare/${BEFORE}...${AFTER}`;
const push = (before = BEFORE) => ({ before, after: AFTER });

try {
	console.log("push — normal diff (comparison works, behaviour unchanged):");
	let r = run({
		eventName: "push",
		event: push(),
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }, { filename: "docs/a.md" }] } } }
	});
	eq(r.status, 0, "docs-only diff exits 0");
	eq(r.docsOnly, "true", "docs-only diff → docs_only=true");
	eq(r.notices, [], "no fallback notice");

	r = run({
		eventName: "push",
		event: push(),
		routes: {
			[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }, { filename: "src/index.mjs" }] } }
		}
	});
	eq(r.status, 0, "mixed diff exits 0");
	eq(r.docsOnly, "false", "a tracked file → docs_only=false");
	eq(r.notices, [], "no fallback notice");

	r = run({
		eventName: "push",
		event: push(),
		routes: { [compareRoute]: { status: 200, body: { status: "identical", files: [] } } }
	});
	eq(r.docsOnly, "true", "identical compare (empty diff) → docs_only=true, as before");

	console.log("push — 404 No common ancestor (rewritten history):");
	r = run({
		eventName: "push",
		event: push(),
		routes: {
			[compareRoute]: {
				status: 404,
				body: {
					message: `No common ancestor between ${BEFORE} and ${AFTER}.`,
					documentation_url: "https://docs.github.com/rest/commits/commits#compare-two-commits",
					status: "404"
				}
			}
		}
	});
	eq(r.status, 0, "exits 0 (the gate does not fail the run)");
	eq(r.errors, [], "no ::error:: line");
	eq(r.docsOnly, "false", "falls back to docs_only=false (full CI)");
	eq(r.notices.length, 1, "emits one ::notice::");
	eq(/no common ancestor/.test(r.notices[0] || ""), true, "notice names the no-common-ancestor reason");

	console.log("push — zero `before` SHA (new branch / new ref):");
	r = run({ eventName: "push", event: push(ZERO) });
	eq(r.status, 0, "exits 0");
	eq(r.docsOnly, "false", "falls back to docs_only=false");
	eq(/zero SHA/.test(r.notices[0] || ""), true, "notice names the zero-SHA reason");

	console.log("push — missing `before`:");
	r = run({ eventName: "push", event: { after: AFTER } });
	eq(r.status, 0, "exits 0");
	eq(r.docsOnly, "false", "falls back to docs_only=false");
	eq(/missing/.test(r.notices[0] || ""), true, "notice names the missing-before reason");

	console.log("push — `before` removed by a force-push (404 Not Found):");
	r = run({
		eventName: "push",
		event: push(),
		routes: { [compareRoute]: { status: 404, body: { message: "Not Found", status: "404" } } }
	});
	eq(r.status, 0, "exits 0");
	eq(r.docsOnly, "false", "falls back to docs_only=false");
	eq(/not found/.test(r.notices[0] || ""), true, "notice names the unreachable-before reason");

	console.log("push — `before` not an ancestor (force-push, compare succeeds):");
	for (const status of ["diverged", "behind"]) {
		r = run({
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status, files: [] } } }
		});
		eq(r.status, 0, `status=${status} exits 0`);
		eq(r.docsOnly, "false", `status=${status} → docs_only=false (an empty three-dot diff is not trusted)`);
		eq(new RegExp(`status=${status}`).test(r.notices[0] || ""), true, `notice names status=${status}`);
	}

	console.log("push — any other compare error:");
	r = run({
		eventName: "push",
		event: push(),
		routes: { [compareRoute]: { status: 500, body: { message: "Server Error" } } }
	});
	eq(r.status, 0, "500 exits 0");
	eq(r.docsOnly, "false", "500 → docs_only=false");
	eq(r.notices.length, 1, "500 emits a ::notice::");

	console.log("push to a feature branch — diffed against the PR base (#423):");
	const branchPush = (branch, before = ZERO) => ({
		ref: `refs/heads/${branch}`,
		before,
		after: AFTER,
		repository: { default_branch: "master" }
	});
	const docsFiles = { status: "ahead", files: [{ filename: "README.md" }, { filename: "docs/changelog/v0/v0.3.1.md" }] };
	r = run({
		eventName: "push",
		event: branchPush("docs/v0.3.1-release-notes"),
		routes: { [`/compare/next...${AFTER}`]: { status: 200, body: docsFiles } }
	});
	eq(r.docsOnly, "true", "first push (zero before) of a docs-only branch → docs_only=true");
	eq(r.notices, [], "no fallback notice on the first push");

	r = run({
		eventName: "push",
		event: branchPush("fix/thing", BEFORE),
		routes: {
			[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } },
			[`/compare/next...${AFTER}`]: {
				status: 200,
				body: { status: "ahead", files: [{ filename: "README.md" }, { filename: "src/a.mjs" }] }
			}
		}
	});
	eq(r.docsOnly, "false", "docs commit on top of a code commit → docs_only=false (whole branch, not before..after)");

	r = run({
		eventName: "push",
		event: branchPush("hotfix/1.2.3"),
		routes: { [`/compare/hotfixes...${AFTER}`]: { status: 200, body: docsFiles } }
	});
	eq(r.docsOnly, "true", "hotfix/** is diffed against hotfixes");

	r = run({
		eventName: "push",
		event: branchPush("dev"),
		routes: { [`/compare/master...${AFTER}`]: { status: 200, body: docsFiles } }
	});
	eq(r.docsOnly, "true", "an uncaptured branch is diffed against the default branch");

	r = run({
		eventName: "push",
		event: branchPush("feat/x"),
		routes: {
			[`/compare/next...${AFTER}`]: { status: 404, body: { message: "Not Found" } },
			[`/compare/master...${AFTER}`]: { status: 200, body: { status: "ahead", files: [{ filename: "src/a.mjs" }] } }
		}
	});
	eq(r.docsOnly, "false", "no next → falls back to the default branch's diff");
	eq(r.notices, [], "the default-branch fallback is not a full-CI fallback");

	r = run({
		eventName: "push",
		event: branchPush("feat/x"),
		routes: {
			[`/compare/next...${AFTER}`]: { status: 404, body: { message: "Not Found" } },
			[`/compare/master...${AFTER}`]: { status: 500, body: { message: "Server Error" } }
		}
	});
	eq(r.status, 0, "both compares failing exits 0");
	eq(r.docsOnly, "false", "both compares failing → docs_only=false");
	eq(/PR base failed/.test(r.notices[0] || ""), true, "notice names the PR-base failure");

	const manyDocs = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/${i}.md` }));
	r = run({
		eventName: "push",
		event: branchPush("docs/big"),
		routes: { [`/compare/next...${AFTER}`]: { status: 200, body: { status: "ahead", files: manyDocs } } }
	});
	eq(r.docsOnly, "false", "a 300-file compare (API cap) → docs_only=false");
	eq(/cap/.test(r.notices[0] || ""), true, "notice names the file cap");

	console.log("push to next / hotfixes — judged by the unreleased range (#588):");
	r = run({
		eventName: "push",
		event: branchPush("next", BEFORE),
		routes: {
			[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "docs/changelogs/v1.2.3.md" }] } },
			[`/compare/master...${AFTER}`]: {
				status: 200,
				body: { status: "ahead", files: [{ filename: "docs/changelogs/v1.2.3.md" }, { filename: "src/a.mjs" }] }
			}
		}
	});
	eq(r.docsOnly, "false", "docs-only last merge on top of unreleased code → docs_only=false");

	r = run({
		eventName: "push",
		event: branchPush("hotfixes", BEFORE),
		routes: { [`/compare/master...${AFTER}`]: { status: 200, body: docsFiles } }
	});
	eq(r.docsOnly, "true", "hotfixes with only docs unreleased → docs_only=true");

	r = run({
		eventName: "push",
		event: branchPush("next", BEFORE),
		routes: {
			[`/compare/master...${AFTER}`]: { status: 500, body: { message: "Server Error" } },
			[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } }
		}
	});
	eq(r.docsOnly, "true", "unreleased compare failing → the push's own range decides");

	r = run({ eventName: "push", event: branchPush("next") });
	eq(r.docsOnly, "false", "push to next with a zero before still falls back (integration branch)");
	eq(/zero SHA/.test(r.notices[0] || ""), true, "notice names the zero-SHA reason");

	console.log("pull_request:");
	r = run({
		eventName: "pull_request",
		event: { number: 7, pull_request: { number: 7 } },
		routes: { "/pulls/7/files": { status: 200, body: [{ filename: "docs/guide.md" }] } }
	});
	eq(r.docsOnly, "true", "docs-only PR → docs_only=true");
	eq(r.notices, [], "no fallback notice");

	r = run({
		eventName: "pull_request",
		event: { number: 7, pull_request: { number: 7 } },
		routes: { "/pulls/7/files": { status: 404, body: { message: "Not Found" } } }
	});
	eq(r.status, 0, "PR files failure exits 0");
	eq(r.docsOnly, "false", "PR files failure → docs_only=false");
	eq(r.notices.length, 1, "PR files failure emits a ::notice::");

	console.log("no diff context (unchanged):");
	r = run({ eventName: "workflow_dispatch", event: {} });
	eq(r.status, 0, "workflow_dispatch exits 0");
	eq(r.docsOnly, "", "workflow_dispatch → empty docs_only");
	eq(r.notices, [], "no notice");

	console.log("test_skip — built-in defaults (#723):");
	// The slothlet#1596 shape: a docs file plus a dev-tool script.
	r = run({
		eventName: "push",
		event: push(),
		routes: {
			[compareRoute]: {
				status: 200,
				body: { status: "ahead", files: [{ filename: "CONTRIBUTING.md" }, { filename: "tools/dev/precommit-headers.mjs" }] }
			}
		}
	});
	eq(r.docsOnly, "false", "a dev-tool file means not docs_only (the old gate ran the full matrix)");
	eq(r.testSkip, "true", "docs + dev-tool diff → test_skip=true (built-in defaults)");
	eq(r.notices, [], "a plain skip emits no fallback notice");

	r = run({
		eventName: "push",
		event: push(),
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: ".github/dependabot.yml" }] } } }
	});
	eq(r.docsOnly, "false", "non-workflow .github file is not docs_only");
	eq(r.testSkip, "true", "non-workflow .github file → test_skip=true");
	eq(r.stdout.includes("CI test legs skipped"), false, "the summary section is absent without test_skip_summary (opt-in)");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_SUMMARY: "true" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: ".github/dependabot.yml" }] } } }
	});
	eq(r.stdout.includes("CI test legs skipped"), true, "the summary section is written when test_skip_summary=true");
	eq(r.stdout.includes("unless it is skipped"), true, "the summary section qualifies the type-check claim");
	eq(r.stdout.includes("the repo has no Node project"), true, "the summary section qualifies the cheap-legs claim");
	eq(r.stdout.includes("lint/format runs on integration-branch pushes"), true, "the summary section states lint/format's push-only scope");

	r = run({
		eventName: "push",
		event: push(),
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: ".github/workflows/ci.yml" }] } } }
	});
	eq(r.testSkip, "false", ".github/workflows/** is excluded from the built-in .github/** skip");

	r = run({
		eventName: "push",
		event: push(),
		routes: {
			[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }, { filename: "src/index.mjs" }] } }
		}
	});
	eq(r.testSkip, "false", "any file with tests → test_skip=false");

	console.log("test_skip — caller-declared globs:");
	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS: "dist/**\ncoverage/**" },
		routes: {
			[compareRoute]: {
				status: 200,
				body: { status: "ahead", files: [{ filename: "dist/bundle.js" }, { filename: "coverage/lcov.info" }] }
			}
		}
	});
	eq(r.testSkip, "true", "repo-declared globs skip their paths");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS: "dist/**" },
		routes: {
			[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "dist/bundle.js" }, { filename: "src/index.mjs" }] } }
		}
	});
	eq(r.testSkip, "false", "a file outside the declared globs → test_skip=false");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS_VARIABLE: "generated/**" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "generated/schema.ts" }] } } }
	});
	eq(r.testSkip, "true", "the CLDMV_TEST_SKIP_PATHS variable content is unioned in");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS: "!tools/dev/vitest-runner/**" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "tools/dev/vitest-runner/plan.mjs" }] } } }
	});
	eq(r.testSkip, "false", "a `!` exclusion beats the built-in default that would match the file");

	console.log("test_skip — glob segment semantics (GitHub paths-ignore):");
	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS: "**/generated/**" },
		routes: {
			[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "src/regenerated-helper.ts" }] } }
		}
	});
	eq(r.testSkip, "false", "`**/generated/**` does not match a name that merely contains the segment");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS: "**/generated/**" },
		routes: {
			[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "src/generated/out.ts" }] } }
		}
	});
	eq(r.testSkip, "true", "`**/generated/**` matches the segment at any depth");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS: "dist/**" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "distfoo/index.mjs" }] } } }
	});
	eq(r.testSkip, "false", "`dist/**` does not match a sibling whose name starts with `dist`");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS: "**/**" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "a/b" }] } } }
	});
	eq(r.testSkip, "true", "`**/**` matches everything (a `**` right after a `**/` group still takes any remainder)");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_PATHS: "src**" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "srcfile.ts" }] } } }
	});
	eq(r.testSkip, "false", "an end-anchored glued `**` needs its own segment boundary (`src**` does not match `srcfile.ts`)");

	console.log("test_skip — default opt-out:");
	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_DEFAULT: "false" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
	});
	eq(r.docsOnly, "true", "opting out of the defaults leaves docs_only untouched");
	eq(r.testSkip, "false", "opting out of the defaults → test_skip=false for the same diff");

	console.log("test_skip — test_skip_default semantics (missing/empty is OFF, only an explicit true turns it on):");
	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_DEFAULT: undefined },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
	});
	eq(r.testSkip, "false", "a missing test_skip_default → the built-in defaults stay off");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_DEFAULT: "" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
	});
	eq(r.testSkip, "false", "an empty test_skip_default → the built-in defaults stay off");

	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_TEST_SKIP_DEFAULT: "true" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
	});
	eq(r.testSkip, "true", "an explicit test_skip_default=true → the built-in defaults apply");

	console.log("test_skip — independent of paths_ignore:");
	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_PATHS_IGNORE: "" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "tools/dev/x.mjs" }] } } }
	});
	eq(r.docsOnly, "false", "empty paths_ignore → docs_only=false");
	eq(r.testSkip, "true", "the built-in defaults still apply with paths_ignore empty");

	console.log("paths_ignore — legacy semantics (no `!` negation):");
	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_PATHS_IGNORE: "!README.md" },
		routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
	});
	eq(r.docsOnly, "false", "a leading `!` in paths_ignore is an inert literal pattern, not an exclusion");

	console.log("test_skip — full opt-out early-exits without the API:");
	r = run({
		eventName: "push",
		event: push(),
		inputs: { INPUT_PATHS_IGNORE: "", INPUT_TEST_SKIP_DEFAULT: "false" }
	});
	eq(r.status, 0, "both lists empty exits 0");
	eq(r.docsOnly, "false", "both lists empty → docs_only=false");
	eq(r.testSkip, "false", "both lists empty → test_skip=false");

	console.log("test_skip — fallback and no-diff-context carry over:");
	r = run({ eventName: "push", event: push(ZERO) });
	eq(r.testSkip, "false", "zero-SHA fallback → test_skip=false");

	r = run({ eventName: "workflow_dispatch", event: {} });
	eq(r.testSkip, "", "workflow_dispatch → empty test_skip");

	r = run({
		eventName: "push",
		event: push(),
		routes: { [compareRoute]: { status: 200, body: { status: "identical", files: [] } } }
	});
	eq(r.testSkip, "true", "identical compare (empty diff) → test_skip=true, as before");
} finally {
	fs.rmSync(scratch, { recursive: true, force: true });
}

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
