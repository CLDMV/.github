#!/usr/bin/env node
/**
 * @fileoverview Tests for the paths-gate action: the docs_only decision on a
 * normal diff, and the fall-back-to-full-CI paths when the diff can't be
 * trusted (zero/missing `before`, `404 No common ancestor`, a `before` removed
 * by a force-push, a non-ancestor `before`). Each case runs action.mjs as a
 * subprocess, exactly as the Actions runner invokes it, with `fetch` replaced
 * by a preloaded mock that answers from a canned route table.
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
 * A second mock-fetch module for rows that need response headers or exact
 * page matching (the PR-files pagination rows). The base mock matches by
 * substring, which lets `page=31` satisfy a `page=3` needle — harmless for
 * rows whose routes can't collide, wrong for rows that pin the pagination
 * boundary. A route key here matches only when the request URL ends with it
 * (a paginated URL always ends in `&page=N`, so `page=3` can no longer
 * match page 31), or — for a query-less key — when the request's query-less
 * path ends with it. Routes are still supplied per row via MOCK_ROUTES.
 * @returns {string} Path to the generated mock module, for `runWith`'s `mock`.
 */
function mockFetchWithHeaders() {
	const mockFile = path.join(scratch, "mock-fetch-headers.mjs");
	fs.writeFileSync(
		mockFile,
		`const routes = JSON.parse(process.env.MOCK_ROUTES || "{}");
globalThis.fetch = async (url) => {
	const target = String(url);
	for (const [needle, { status, body, headers }] of Object.entries(routes)) {
		const matched = needle.includes("page=") ? target.endsWith(needle) : target.split("?")[0].endsWith(needle);
		if (matched) {
			return new Response(typeof body === "string" ? body : JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json", ...(headers || {}) }
			});
		}
	}
	return new Response("unmocked " + url, { status: 599 });
};
`
	);
	return mockFile;
}

/**
 * Run the action against a synthetic event.
 * @param {object} opts
 * @param {string} opts.eventName - GITHUB_EVENT_NAME.
 * @param {object} opts.event - Event payload written to GITHUB_EVENT_PATH.
 * @param {object} [opts.routes] - Mock fetch route table.
 * @returns {{ status: number|null, stdout: string, stderr: string, docsOnly: string|undefined, notices: string[], errors: string[] }}
 */
function run({ eventName, event, routes = {} }) {
	const eventFile = path.join(scratch, "event.json");
	const outFile = path.join(scratch, "output.txt");
	fs.writeFileSync(eventFile, JSON.stringify(event));
	fs.rmSync(outFile, { force: true });
	const r = spawnSync(process.execPath, ["--import", pathToFileURL(mockPath).href, actionPath], {
		encoding: "utf8",
		env: {
			...process.env,
			INPUT_PATHS_IGNORE: PATTERNS,
			"INPUT_GITHUB-TOKEN": "test-token",
			GITHUB_REPOSITORY: "CLDMV/example",
			GITHUB_EVENT_NAME: eventName,
			GITHUB_EVENT_PATH: eventFile,
			GITHUB_OUTPUT: outFile,
			GITHUB_SHA: AFTER,
			GITHUB_REF: "",
			MOCK_ROUTES: JSON.stringify(routes)
		}
	});
	const out = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
	const m = out.match(/^docs_only=(.*)$/m);
	const lines = `${r.stdout}\n${r.stderr}`.split("\n");
	return {
		status: r.status,
		stdout: r.stdout,
		stderr: r.stderr,
		docsOnly: m ? m[1] : undefined,
		notices: lines.filter((l) => l.startsWith("::notice")),
		errors: lines.filter((l) => l.startsWith("::error"))
	};
}

/**
 * Run the action with a row-supplied INPUT_* environment, for the test-skip
 * rows (#723). The base rows keep `run` itself untouched, so this wrapper
 * re-spawns the action with the row's inputs applied LAST — after the same
 * env `run` sets — which also lets a row override INPUT_PATHS_IGNORE. A
 * `null` value deletes the variable entirely (a missing input).
 * @param {object} inputs - INPUT_* env vars for this row.
 * @param {object} opts - Same shape as `run`'s (eventName, event, routes),
 *   plus `mock`: the mock module to preload (default: the base substring mock;
 *   the pagination rows pass {@link mockFetchWithHeaders}'s module instead).
 * @returns {{ status: number|null, stdout: string, stderr: string, docsOnly: string|undefined, testSkip: string|undefined, notices: string[], errors: string[] }}
 */
function runWith(inputs, { eventName, event, routes = {}, mock = mockPath }) {
	const eventFile = path.join(scratch, "event.json");
	const outFile = path.join(scratch, "output.txt");
	fs.writeFileSync(eventFile, JSON.stringify(event));
	fs.rmSync(outFile, { force: true });
	const env = {
		...process.env,
		INPUT_PATHS_IGNORE: PATTERNS,
		"INPUT_GITHUB-TOKEN": "test-token",
		GITHUB_REPOSITORY: "CLDMV/example",
		GITHUB_EVENT_NAME: eventName,
		GITHUB_EVENT_PATH: eventFile,
		GITHUB_OUTPUT: outFile,
		GITHUB_SHA: AFTER,
		GITHUB_REF: "",
		MOCK_ROUTES: JSON.stringify(routes),
		...Object.fromEntries(Object.entries(inputs).filter(([, v]) => v !== null))
	};
	for (const [key, value] of Object.entries(inputs)) if (value === null) delete env[key];
	const r = spawnSync(process.execPath, ["--import", pathToFileURL(mock).href, actionPath], {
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

	console.log("test_skip — the shipped defaults (#723):");
	const DEFAULTS = "**.md\n*.md\ndocs/**\nLICENSE\n.gitignore\ntools/**\n.github/**";
	// The slothlet#1596 shape: a docs file plus a tooling script.
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: {
				[compareRoute]: {
					status: 200,
					body: { status: "ahead", files: [{ filename: "CONTRIBUTING.md" }, { filename: "tools/dev/precommit-headers.mjs" }] }
				}
			}
		}
	);
	eq(r.docsOnly, "false", "a tooling file means not docs_only (the old gate ran the full matrix)");
	eq(r.testSkip, "true", "docs + tooling diff → test_skip=true (defaults only)");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: ".github/dependabot.yml" }] } } }
		}
	);
	eq(r.docsOnly, "false", "non-workflow .github file is not docs_only");
	eq(r.testSkip, "true", "non-workflow .github file → test_skip=true");
	eq(r.stdout.includes("CI test legs skipped"), false, "the summary section is absent without test_skip_summary (opt-in)");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS, INPUT_TEST_SKIP_SUMMARY: "true" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: ".github/dependabot.yml" }] } } }
		}
	);
	eq(r.stdout.includes("CI test legs skipped"), true, "the summary section is written when test_skip_summary=true");
	eq(r.stdout.includes("unless it is skipped"), true, "the summary section qualifies the type-check claim");
	eq(r.stdout.includes("the repo has no Node project"), true, "the summary section qualifies the cheap-legs claim");
	eq(r.stdout.includes("lint/format runs on integration-branch pushes"), true, "the summary section states lint/format's push-only scope");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: {
				[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }, { filename: "src/index.mjs" }] } }
			}
		}
	);
	eq(r.testSkip, "false", "any file with tests → test_skip=false");

	console.log("test_skip — precedence (#723): exclude wins, then defaults ∪ include:");
	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "dist/**\ncoverage/**" },
		{
			eventName: "push",
			event: push(),
			routes: {
				[compareRoute]: {
					status: 200,
					body: { status: "ahead", files: [{ filename: "dist/bundle.js" }, { filename: "coverage/lcov.info" }] }
				}
			}
		}
	);
	eq(r.testSkip, "true", "include-only globs skip their paths (no default list passed → none apply)");

	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "dist/**" },
		{
			eventName: "push",
			event: push(),
			routes: {
				[compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "dist/bundle.js" }, { filename: "src/index.mjs" }] } }
			}
		}
	);
	eq(r.testSkip, "false", "a file outside the include globs → test_skip=false");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: "tools/**", INPUT_TEST_SKIP_EXCLUDE_PATHS: "tools/dev/inspect-api-structure.mjs" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "tools/dev/inspect-api-structure.mjs" }] } } }
		}
	);
	eq(r.testSkip, "false", "an exclusion beats a default that would match the file (slothlet's inspect script)");

	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "generated/**", INPUT_TEST_SKIP_EXCLUDE_PATHS: "generated/schema.ts" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "generated/schema.ts" }] } } }
		}
	);
	eq(r.testSkip, "false", "an exclusion beats an include that would match the file");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: "**" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: ".github/workflows/ci.yml" }] } } }
		}
	);
	eq(r.testSkip, "false", ".github/workflows/** always runs the tests — a fixed rule, so defaults replaced by ** can't skip it");

	console.log("test_skip — the Actions variables are unioned into the lists:");
	// The CI workflow unions the repo's CLDMV_TEST_SKIP_INCLUDE_PATHS /
	// CLDMV_TEST_SKIP_EXCLUDE_PATHS variables into the two lists before the
	// gate sees them; these rows pass the merged lists the gate receives.
	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "dist/**\ngenerated/**" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "generated/schema.ts" }] } } }
		}
	);
	eq(r.testSkip, "true", "the CLDMV_TEST_SKIP_INCLUDE_PATHS variable content is unioned into the include list");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: "**.md", INPUT_TEST_SKIP_EXCLUDE_PATHS: "NOTES.md\nARCHITECTURE.md" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "ARCHITECTURE.md" }] } } }
		}
	);
	eq(r.testSkip, "false", "the CLDMV_TEST_SKIP_EXCLUDE_PATHS variable content is unioned into the exclude list");

	console.log("test_skip — glob segment semantics (GitHub paths-ignore):");
	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "**/generated/**" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "src/regenerated-helper.ts" }] } } }
		}
	);
	eq(r.testSkip, "false", "`**/generated/**` does not match a name that merely contains the segment");

	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "**/generated/**" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "src/generated/out.ts" }] } } }
		}
	);
	eq(r.testSkip, "true", "`**/generated/**` matches the segment at any depth");

	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "dist/**" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "distfoo/index.mjs" }] } } }
		}
	);
	eq(r.testSkip, "false", "`dist/**` does not match a sibling whose name starts with `dist`");

	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "**/**" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "a/b" }] } } }
		}
	);
	eq(r.testSkip, "true", "`**/**` matches everything (a `**` right after a `**/` group still takes any remainder)");

	r = runWith(
		{ INPUT_TEST_SKIP_INCLUDE_PATHS: "src**" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "srcfile.ts" }] } } }
		}
	);
	eq(r.testSkip, "false", "an end-anchored glued `**` needs its own segment boundary (`src**` does not match `srcfile.ts`)");

	console.log("test_skip — the default list is replaced or switched off as a whole:");
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: null },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
		}
	);
	eq(r.testSkip, "false", "a missing default list → no defaults apply");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: "" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
		}
	);
	eq(r.testSkip, "false", "an explicit empty default list turns the built-in defaults off");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
		}
	);
	eq(r.testSkip, "true", "a default list of globs applies");

	console.log("test_skip — renames are judged by BOTH paths (#723):");
	// A rename entry arrives as one file list row carrying previous_filename;
	// judging only the new path would let `git mv src/lib/util.mjs tools/`
	// skip the tests while every importer breaks.
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: {
				[compareRoute]: {
					status: 200,
					body: { status: "ahead", files: [{ filename: "tools/util.mjs", previous_filename: "src/lib/util.mjs" }] }
				}
			}
		}
	);
	eq(r.testSkip, "false", "rename src/** → tools/** runs the tests (the old path is not skippable)");
	eq(r.docsOnly, "false", "a rename out of source is not docs_only");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: {
				[compareRoute]: {
					status: 200,
					body: { status: "ahead", files: [{ filename: "docs/b.md", previous_filename: "docs/a.md" }] }
				}
			}
		}
	);
	eq(r.docsOnly, "true", "rename docs/** → docs/** is docs_only (both paths match paths_ignore)");
	eq(r.testSkip, "true", "rename docs/** → docs/** skips the tests (both paths skippable)");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: {
				[compareRoute]: {
					status: 200,
					body: { status: "ahead", files: [{ filename: ".github/ci-helper.yml", previous_filename: ".github/workflows/ci.yml" }] }
				}
			}
		}
	);
	eq(r.testSkip, "false", "renaming a workflow out of .github/workflows/** runs the tests (the fixed rule sees the old path)");

	// The docs_only shape of the same hole, pre-existing before #723: judging
	// only the new path would call this docs-only while the deleted source
	// still needs its tests.
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: {
				[compareRoute]: {
					status: 200,
					body: { status: "ahead", files: [{ filename: "docs/a.md", previous_filename: "src/util.mjs" }] }
				}
			}
		}
	);
	eq(r.docsOnly, "false", "rename src/** → docs/** is not docs_only (the old path is tracked)");
	eq(r.testSkip, "false", "rename src/** → docs/** runs the tests");

	console.log("test_skip — the PR-files side judges renames by BOTH paths too (#723):");
	// The PR-files branch builds its file list separately from the compare
	// branch, so it needs its own rename coverage: judging only the new path
	// would let `git mv src/x.mjs tools/` skip the tests while every importer
	// of the old path breaks.
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "pull_request",
			event: { number: 9, pull_request: { number: 9 } },
			routes: { "/pulls/9/files": { status: 200, body: [{ filename: "tools/x.mjs", previous_filename: "src/x.mjs" }] } }
		}
	);
	eq(r.testSkip, "false", "a PR-files rename src/** → tools/** runs the tests (the old path is not skippable)");
	eq(r.docsOnly, "false", "a PR-files rename out of source is not docs_only");

	console.log("test_skip — a truncated PR-files listing falls back to full CI:");
	// Two shapes arrive truncated: paginate aborts mid-listing when the rate
	// limit dips below its floor (handing back a partial list), and GitHub's
	// PR-files API stops at 3,000 entries. Either way the list can't prove
	// the change is docs-only or skippable, so the gate runs the full CI —
	// the same trust rule as the compare cap.
	const hundredDocs = () => Array.from({ length: 100 }, (_, i) => ({ filename: `docs/p-${i}.md` }));
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "pull_request",
			event: { number: 11, pull_request: { number: 11 } },
			routes: { "/pulls/11/files": { status: 200, body: hundredDocs(), headers: { "x-ratelimit-remaining": "5" } } },
			mock: mockFetchWithHeaders()
		}
	);
	eq(r.status, 0, "a rate-limited partial listing exits 0");
	eq(r.docsOnly, "false", "a rate-limited partial listing → docs_only=false (the list is cut short)");
	eq(r.testSkip, "false", "a rate-limited partial listing → test_skip=false");
	eq(/rate limit/.test(r.notices[0] || ""), true, "notice names the rate-limit cut-off");

	// Pin BOTH sides of the 3,000-file cap. The routes are matched exactly by
	// the pagination mock (a needle ending in `page=N` matches only that
	// page, so page 31 cannot satisfy the `page=3` route): pages 1..30 return
	// full pages of 100 (a final partial page for the under-cap row) and page
	// 31 returns nothing (the API's cap).
	const capRoutes = (lastPageCount) => {
		const routes = {};
		for (let page = 1; page <= 30; page++) {
			routes[`/pulls/12/files?per_page=100&page=${page}`] = {
				status: 200,
				body: Array.from({ length: page === 30 ? lastPageCount : 100 }, (_, i) => ({ filename: `docs/p${page}-${i}.md` }))
			};
		}
		routes["/pulls/12/files?per_page=100&page=31"] = { status: 200, body: [] };
		return routes;
	};

	// Exactly at the cap: the listing reaches 3,000 entries, so the gate
	// can't prove it wasn't cut short and falls back to full CI. The notice
	// carries the collected count, so asserting it pins that page 31 really
	// returned nothing — under the old substring matching it returned a
	// repeat of page 3 and the gate collected 5,000 entries instead.
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "pull_request",
			event: { number: 12, pull_request: { number: 12 } },
			routes: capRoutes(100),
			mock: mockFetchWithHeaders()
		}
	);
	eq(r.status, 0, "a 3,000-entry PR listing exits 0");
	eq(r.docsOnly, "false", "exactly 3,000 entries (the API cap) → docs_only=false (the fallback fires at the boundary)");
	eq(r.testSkip, "false", "exactly 3,000 entries → test_skip=false");
	eq(/cap/.test(r.notices[0] || ""), true, "notice names the file cap");
	eq(/lists 3000 files/.test(r.notices[0] || ""), true, "the gate collected exactly 3,000 entries (page 31 returned nothing)");

	// One under the cap: the final page is partial (99 of 100), which is how
	// GitHub ends the listing without the cap, so the gate trusts the list —
	// 2,999 docs files are all skippable and no fallback fires.
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "pull_request",
			event: { number: 12, pull_request: { number: 12 } },
			routes: capRoutes(99),
			mock: mockFetchWithHeaders()
		}
	);
	eq(r.status, 0, "a 2,999-entry PR listing exits 0");
	eq(r.docsOnly, "true", "2,999 entries (a final partial page, under the cap) → docs_only=true");
	eq(r.testSkip, "true", "2,999 entries → test_skip=true (no fallback one under the cap)");
	eq(r.notices, [], "no fallback notice under the cap");

	console.log("test_skip — independent of paths_ignore:");
	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: "tools/**" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "tools/dev/x.mjs" }] } } }
		}
	);
	eq(r.docsOnly, "false", "a tooling file is not docs_only under the default paths_ignore");
	eq(r.testSkip, "true", "the test-skip lists apply independently of paths_ignore");

	console.log("paths_ignore — legacy semantics (no `!` negation):");
	r = runWith(
		{ INPUT_PATHS_IGNORE: "!README.md" },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "ahead", files: [{ filename: "README.md" }] } } }
		}
	);
	eq(r.docsOnly, "false", "a leading `!` in paths_ignore is an inert literal pattern, not an exclusion");

	console.log("test_skip — full opt-out early-exits without the API:");
	r = runWith({ INPUT_PATHS_IGNORE: null, INPUT_TEST_SKIP_DEFAULT_PATHS: null }, { eventName: "push", event: push() });
	eq(r.status, 0, "both lists empty exits 0");
	eq(r.docsOnly, "false", "both lists empty → docs_only=false");
	eq(r.testSkip, "false", "both lists empty → test_skip=false");

	console.log("test_skip — fallback and no-diff-context carry over:");
	r = runWith({ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS }, { eventName: "push", event: push(ZERO) });
	eq(r.testSkip, "false", "zero-SHA fallback → test_skip=false");

	r = runWith({ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS }, { eventName: "workflow_dispatch", event: {} });
	eq(r.testSkip, "", "workflow_dispatch → empty test_skip");

	r = runWith(
		{ INPUT_TEST_SKIP_DEFAULT_PATHS: DEFAULTS },
		{
			eventName: "push",
			event: push(),
			routes: { [compareRoute]: { status: 200, body: { status: "identical", files: [] } } }
		}
	);
	eq(r.testSkip, "true", "identical compare (empty diff) → test_skip=true, as before");
} finally {
	fs.rmSync(scratch, { recursive: true, force: true });
}

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
