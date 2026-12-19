import assert from "node:assert/strict";
import { parseSkipForks, parseRepoNames, splitForks, checkExplicitRepos, checkDiagnosticRepo } from "./fork-filter.mjs";

// parseSkipForks
assert.equal(parseSkipForks("true"), true);
assert.equal(parseSkipForks(true), true);
assert.equal(parseSkipForks(" True "), true);
for (const v of ["", "false", false, undefined, null, "1"]) assert.equal(parseSkipForks(v), false);

// parseRepoNames
assert.deepEqual(parseRepoNames("example-org/a, b\nexample-org/a"), ["a", "b"]);
assert.deepEqual(parseRepoNames(""), []);
assert.deepEqual(parseRepoNames(",example-org/"), []);

// splitForks
const repos = [{ name: "a", fork: false }, { name: "b", fork: true }, { name: "c" }];
assert.deepEqual(splitForks(repos, false), { kept: repos, forks: [] });
assert.deepEqual(splitForks(repos, true), { kept: [repos[0], repos[2]], forks: ["b"] });

// checkExplicitRepos
const ok = { name: "a", status: 200, data: { fork: false } };
const fork = { name: "b", status: 200, data: { fork: true } };
const gone = { name: "c", status: 404, data: null };
assert.deepEqual(checkExplicitRepos([ok, fork, gone], false), { ok: true });
assert.deepEqual(checkExplicitRepos([ok], true), { ok: true });
const bad = checkExplicitRepos([ok, fork], true);
assert.equal(bad.ok, false);
assert.match(bad.message, /fork: b/);
assert.doesNotMatch(bad.message, /:\s*a\b|,\s*a\b/);
assert.match(bad.message, /names fork: b\./);
const bad2 = checkExplicitRepos([fork, gone], true);
assert.match(bad2.message, /could not be read: c/);

// checkDiagnosticRepo
const diagSlug = "example-org/.github";
assert.deepEqual(checkDiagnosticRepo({ status: 500, data: null }, false, diagSlug), { ok: true, diagnostic: true });
assert.deepEqual(checkDiagnosticRepo({ status: 200, data: { fork: true } }, false, diagSlug), { ok: true, diagnostic: true });
assert.deepEqual(checkDiagnosticRepo({ status: 200, data: { fork: false } }, true, diagSlug), { ok: true, diagnostic: true });
const diagFork = checkDiagnosticRepo({ status: 200, data: { fork: true } }, true, diagSlug);
assert.equal(diagFork.ok, false);
assert.match(diagFork.message, /example-org\/\.github is a fork/);
// unreadable: carry on, but skip the diagnostic write
const diagGone = checkDiagnosticRepo({ status: 404, data: null }, true, diagSlug);
assert.equal(diagGone.ok, true);
assert.equal(diagGone.diagnostic, false);
assert.match(diagGone.notice, /could not be read \(HTTP 404\)/);
assert.match(diagGone.notice, /skipped/);

console.log("fork-filter tests passed");
