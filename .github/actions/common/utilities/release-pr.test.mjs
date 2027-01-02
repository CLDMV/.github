#!/usr/bin/env node
/**
 * @fileoverview Unit tests for the release pull request check.
 * Run directly: `node release-pr.test.mjs` in this directory.
 */

import { isOwnReleasePr } from "./release-pr.mjs";
import { branchesOf } from "./release-pr.mjs";
import { isReleasePr } from "../../github/jobs/release-merge/action.mjs";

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

console.log("\ntarget branches:");
const unknown = { ...release, defaultBranch: undefined };
for (const base of ["master", "main"]) eq(isOwnReleasePr({ ...unknown, base }), true, `next into ${base}, default branch unknown`);
eq(isOwnReleasePr({ ...unknown, base: "dev" }), false, "next into dev");
eq(isOwnReleasePr({ ...release, base: "master", defaultBranch: "dev" }), true, "next into master, where dev is the default");
eq(isOwnReleasePr({ ...release, base: "dev", defaultBranch: "dev" }), true, "next into the default branch");
eq(isOwnReleasePr({ ...release, base: "master" }, { bases: ["dev"] }), false, "given targets replace the usual ones");
eq(isOwnReleasePr({ head: "next", base: "main" }), true, "branch names alone");

console.log("\nbranchesOf:");
const repo = "example-org/example";
const pr = { head: { ref: "next", repo: { full_name: repo } }, base: { ref: "main", repo: { full_name: repo, default_branch: "main" } } };
eq(isOwnReleasePr(branchesOf(pr)), true, "next into main, from a pull object");
eq(branchesOf(pr, { defaultBranch: "trunk" }).defaultBranch, "trunk", "a given default branch wins");
eq(branchesOf({ ...pr, base: { ref: "main" } }, { repository: repo }).baseRepo, repo, "the base repo falls back to the repository");
const deleted = { ...pr, head: { ref: "next", repo: null } };
eq(isOwnReleasePr(branchesOf(deleted)), false, "a deleted head repo");
eq(isOwnReleasePr(branchesOf({ head: deleted.head, base: { ref: "main" } })), false, "a deleted head repo, base repo unknown");
eq(isOwnReleasePr(branchesOf({ head: { ref: "next" }, base: { ref: "main" } })), true, "a pull object with branch names only");

console.log("\nrelease-merge:");
const lanes = { integrationBranches: new Set(["next", "hotfixes"]), releaseBaseBranches: new Set(["master", "main"]), repository: repo };
eq(isReleasePr(pr, lanes), true, "next into main is a release PR");

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
