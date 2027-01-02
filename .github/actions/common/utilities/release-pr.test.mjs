#!/usr/bin/env node
/**
 * @fileoverview Unit tests for the release pull request check.
 * Run directly: `node release-pr.test.mjs` in this directory.
 */

import { isOwnReleasePr } from "./release-pr.mjs";

let failures = 0;
function eq(actual, expected, label) {
	if (actual === expected) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}\n     expected ${expected}, got ${actual}`);
		failures++;
	}
}

const release = { head: "next", headRepo: "example-org/example", base: "main", baseRepo: "example-org/example", defaultBranch: "main" };

console.log("isOwnReleasePr:");
for (const head of ["next", "hotfixes"]) eq(isOwnReleasePr({ ...release, head }), true, `${head} into the default branch`);
for (const [what, facts] of [
	["a fork's next", { headRepo: "someone/example" }],
	["a deleted head repo", { headRepo: null }],
	["another base", { base: "dev" }],
	["another head", { head: "feat/x" }],
	["a head differing in case", { head: "Next" }]
]) {
	eq(isOwnReleasePr({ ...release, ...facts }), false, what);
}
eq(isOwnReleasePr(undefined), false, "no branch facts");
eq(isOwnReleasePr({ ...release, headRepo: release.baseRepo.toUpperCase() }), true, "repo names compare without regard to case");
eq(isOwnReleasePr({ ...release, head: "rc" }, { heads: ["rc"], bases: [release.base] }), true, "other release branches can be given");

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
