import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Static order checks for action.mjs: the fork guard must run right after the repo read, before the archived skip,
// the branch-model guard and the first phase. Each marker is a call site, so moving a call fails the test.
const src = readFileSync(new URL("./action.mjs", import.meta.url), "utf8");
const at = (marker) => {
	const i = src.indexOf(marker);
	assert.notEqual(i, -1, `marker not found in action.mjs: ${marker}`);
	assert.equal(src.indexOf(marker, i + 1), -1, `marker appears more than once in action.mjs: ${marker}`);
	return i;
};

const repoRead = at('repoInfo = await api("GET", "", null, ctx);');
const guardCall = at("forkGuard({");
const guardFail = at('if (forkVerdict.action === "fail") throw');
const archived = at("if (repoInfo.archived)");
const branchModelGuard = at("branchModelSkipReason({");
const firstPhase = at('if (steps.has("branches")) {');

assert.ok(repoRead < guardCall, "the repo read must come before the fork guard");
assert.ok(guardCall < guardFail, "the guard result must be checked right after it runs");
assert.ok(guardFail < archived, "fork guard must come before the archived skip");
assert.ok(guardFail < branchModelGuard, "fork guard must come before the branch-model guard");
assert.ok(guardFail < firstPhase, "fork guard must come before the first phase");

console.log("org-bootstrap-repo fork wiring tests passed");
