import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Static order checks for sync.mjs: the fork checks must run before the token diagnostic writes
// a label and before any repo is synced. Each marker is a call site, so moving a call fails the test.
const src = readFileSync(new URL("./sync.mjs", import.meta.url), "utf8");
const at = (marker) => {
	const i = src.indexOf(marker);
	assert.notEqual(i, -1, `marker not found in sync.mjs: ${marker}`);
	assert.equal(src.indexOf(marker, i + 1), -1, `marker appears more than once in sync.mjs: ${marker}`);
	return i;
};

const explicitCheck = at("checkExplicitRepos(explicitResolved, SKIP_FORKS)");
const diagnosticCheck = at("checkDiagnosticRepo(");
const tokenCall = at("await validateToken();");
const firstSync = at("await syncRepo(ORG");

assert.ok(explicitCheck < tokenCall, "explicit-list fork check must come before validateToken()");
assert.ok(diagnosticCheck < tokenCall, ".github fork check must come before validateToken()");
assert.ok(explicitCheck < firstSync, "explicit-list fork check must come before the first repo sync");
assert.ok(tokenCall < firstSync, "validateToken() must come before the first repo sync");

console.log("sync-org-labels wiring tests passed");
