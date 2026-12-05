#!/usr/bin/env node
/**
 * @fileoverview Unit tests for dependabot-auto-merge pure helpers.
 * Run directly: `node test.mjs` in this directory. Exits non-zero on failure.
 */

import {
	parseSemverBump,
	requiredCheckContextsFromRules,
	isNotFoundError,
	allowedMergeMethodsFromRules,
	chooseMergeMethod,
	isAlreadyMergeableError,
	isProtectedBase,
	checkDependabotCommits,
	checkPushActors,
	headPushConfirmed,
	entriesUpToBranchCreation,
	dismissStaleReviewsFromRules,
	buildCommitGateComment,
	COMMIT_GATE_SENTINEL
} from "./_impl.mjs";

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

console.log("parseSemverBump:");
eq(parseSemverBump("Bump esbuild from 0.28.0 to 0.28.1"), { type: "patch", from: "0.28.0", to: "0.28.1" }, "patch bump");
eq(parseSemverBump("bump x from 1.2.0 to 1.3.0"), { type: "minor", from: "1.2.0", to: "1.3.0" }, "minor bump");
eq(parseSemverBump("bump x from 1.0.0 to 2.0.0"), { type: "major", from: "1.0.0", to: "2.0.0" }, "major bump");
eq(parseSemverBump("chore: unrelated title"), null, "unparseable → null");
eq(parseSemverBump(undefined), null, "undefined title → null");

console.log("requiredCheckContextsFromRules:");
eq(
	requiredCheckContextsFromRules([
		{ type: "pull_request", parameters: { required_approving_review_count: 0 } },
		{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }, { context: "lint" }] } }
	]),
	["test", "lint"],
	"extracts contexts from a ruleset array"
);
eq(
	requiredCheckContextsFromRules([{ type: "pull_request", parameters: { required_approving_review_count: 1 } }]),
	[],
	"pull_request-only → no checks"
);
eq(requiredCheckContextsFromRules([]), [], "empty array → no checks");
eq(requiredCheckContextsFromRules(null), [], "non-array (null) → no checks");
eq(requiredCheckContextsFromRules({ message: "Not Found" }), [], "object payload → no checks");
eq(
	requiredCheckContextsFromRules([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "" }, {}] } }]),
	[],
	"blank/missing contexts filtered out"
);
eq(
	requiredCheckContextsFromRules([
		{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "  " }, { context: " ci " }] } }
	]),
	["ci"],
	"whitespace-only dropped, surrounding whitespace trimmed"
);

console.log("isNotFoundError:");
eq(isNotFoundError("GET /rules/branches/next -> 404: Not Found"), true, "404 → true");
eq(isNotFoundError("GET /rules/branches/next -> 403: Forbidden"), false, "403 → false");
eq(isNotFoundError("GET /rules/branches/next -> 500: error"), false, "500 → false");
eq(isNotFoundError(undefined), false, "non-string → false");

console.log("allowedMergeMethodsFromRules:");
eq(
	allowedMergeMethodsFromRules([{ type: "pull_request", parameters: { allowed_merge_methods: ["merge"] } }]),
	["merge"],
	"reads allowed_merge_methods from the pull_request rule"
);
eq(
	allowedMergeMethodsFromRules([{ type: "pull_request", parameters: { allowed_merge_methods: ["SQUASH", "Merge"] } }]),
	["squash", "merge"],
	"lowercases method names"
);
eq(allowedMergeMethodsFromRules([{ type: "required_status_checks", parameters: {} }]), [], "no pull_request rule → empty");
eq(allowedMergeMethodsFromRules(null), [], "non-array → empty");

console.log("chooseMergeMethod:");
eq(chooseMergeMethod("squash", ["merge"]), "merge", "configured squash not allowed → falls back to merge");
eq(chooseMergeMethod("squash", ["squash", "merge"]), "squash", "configured squash allowed → kept");
eq(chooseMergeMethod("SQUASH", ["merge"]), "merge", "case-insensitive configured input");
eq(chooseMergeMethod("squash", []), "squash", "unrestricted ruleset → honor config");
eq(chooseMergeMethod("", ["rebase"]), "rebase", "empty config → first allowed");
eq(chooseMergeMethod("", []), "merge", "empty config + unrestricted → defaults to merge");
eq(chooseMergeMethod("", ["merge", "squash"]), "merge", "empty config → merge default when allowed");

console.log("isAlreadyMergeableError:");
eq(isAlreadyMergeableError('GraphQL errors: [{"message":"Pull request is in unstable status"}]'), true, "unstable status → fall back");
eq(isAlreadyMergeableError('GraphQL errors: [{"message":"Pull request is in clean status"}]'), true, "clean status → fall back");
eq(
	isAlreadyMergeableError('GraphQL errors: [{"message":"Auto merge is not allowed for this repository"}]'),
	false,
	"auto-merge disabled → rethrow"
);
eq(isAlreadyMergeableError("GraphQL 403: Resource not accessible by integration"), false, "permission error → rethrow");
eq(isAlreadyMergeableError(undefined), false, "non-string → rethrow");

console.log("isProtectedBase:");
// The whole point of the guard: a Dependabot security PR that GitHub opened
// against the default branch (master) must be refused so it can't auto-land.
eq(isProtectedBase("master", "master"), true, "base == detected default branch → protected");
eq(isProtectedBase("main", "main"), true, "base == detected default (main) → protected");
eq(isProtectedBase("trunk", "trunk"), true, "base == detected default (renamed 'trunk') → protected");
eq(isProtectedBase("next", "master"), false, "next is a valid auto-merge target → not protected");
eq(isProtectedBase("hotfixes", "master"), false, "hotfixes is a valid auto-merge target → not protected");
// master/main are refused unconditionally, even when the default can't be read
// from the PR payload — the guard must never silently open up.
eq(isProtectedBase("master", ""), true, "master with unknown default → protected (fallback)");
eq(isProtectedBase("main", undefined), true, "main with unknown default → protected (fallback)");
eq(isProtectedBase("next", ""), false, "next with unknown default → not protected");
// A default named neither master nor main is still refused when detected...
eq(isProtectedBase("trunk", ""), false, "unknown default + non-conventional base → not protected");
// ...and master/main stay protected even when the real default is something else.
eq(isProtectedBase("master", "next"), true, "master always protected even if default is 'next'");
eq(isProtectedBase("", "master"), false, "empty base → not protected (handled elsewhere)");

console.log("\ncheckDependabotCommits:");
const depCommit = (sha, author, committer, verified = true) => ({
	sha,
	author: author ? { login: author } : null,
	committer: committer ? { login: committer } : null,
	commit: { verification: { verified } }
});
const allowed = ["dependabot[bot]"];

eq(
	checkDependabotCommits([depCommit("a".repeat(40), "dependabot[bot]", "web-flow")], allowed),
	{ ok: true, failures: [] },
	"Dependabot-authored, web-flow-committed, verified → ok"
);
eq(
	checkDependabotCommits([depCommit("a".repeat(40), "dependabot[bot]", "dependabot[bot]")], allowed),
	{ ok: true, failures: [] },
	"Dependabot as its own committer → ok"
);
eq(
	checkDependabotCommits([depCommit("b".repeat(40), "renovate[bot]", "web-flow")], ["dependabot[bot]", "renovate[bot]"]),
	{ ok: true, failures: [] },
	"a configured additional bot as author → ok"
);
eq(checkDependabotCommits([depCommit("c".repeat(40), "someone-else", "web-flow")], allowed).ok, false, "foreign author → fails");
eq(
	checkDependabotCommits([depCommit("d".repeat(40), "dependabot[bot]", "someone-else")], allowed).failures[0].reason,
	"committer someone-else is not an allowed bot account or web-flow",
	"foreign committer → named"
);
eq(
	checkDependabotCommits([depCommit("e".repeat(40), "dependabot[bot]", "web-flow", false)], allowed).failures[0].reason,
	"the commit carries no GitHub verification",
	"unverified commit → named"
);
eq(
	checkDependabotCommits(
		[
			depCommit("f".repeat(40), "dependabot[bot]", "web-flow"),
			depCommit("1".repeat(40), "someone-else", "web-flow"),
			depCommit("2".repeat(40), "dependabot[bot]", "web-flow")
		],
		allowed
	),
	{ ok: false, failures: [{ sha: "1111111", reason: "author someone-else is not an allowed bot account" }] },
	"one bad commit of three → only that one listed"
);
eq(checkDependabotCommits([], allowed), { ok: false, failures: [] }, "empty commit list → fails");
eq(
	checkDependabotCommits([depCommit("g".repeat(40), "web-flow", "web-flow")], allowed).failures[0].reason,
	"author web-flow is not an allowed bot account",
	"web-flow as AUTHOR (it is committer-only) → fails"
);
eq(
	checkDependabotCommits([depCommit("g".repeat(40), "web-flow", "web-flow")], [...allowed, "web-flow"]).failures[0].reason,
	"author web-flow is not an allowed bot account",
	"web-flow in also_for_actors does NOT make it allowed as author"
);
eq(
	checkDependabotCommits([depCommit("i".repeat(40), "Dependabot[Bot]", "Web-Flow")], allowed),
	{ ok: true, failures: [] },
	"login case is normalized on both sides"
);
eq(
	checkDependabotCommits([{ sha: "h".repeat(40) }], allowed).failures[0].reason,
	"author <none> is not an allowed bot account; committer <none> is not an allowed bot account or web-flow; the commit carries no GitHub verification",
	"a commit with no login info fails on every part"
);

console.log("\nbuildCommitGateComment:");
const comment = buildCommitGateComment([{ sha: "abc1234", reason: "author someone-else is not an allowed bot account" }], allowed);
eq(comment.startsWith(COMMIT_GATE_SENTINEL), true, "comment starts with the sentinel");
eq(comment.includes("`abc1234` — author someone-else is not an allowed bot account"), true, "comment names the failing SHA and reason");
eq(comment.includes("dependabot[bot]"), true, "comment names the allowed accounts");

console.log("\nheadPushConfirmed:");
eq(
	headPushConfirmed([{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: "A".repeat(40) }], "a".repeat(40)),
	true,
	"the newest push lands on the head (case-insensitive)"
);
eq(
	headPushConfirmed([{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: "b".repeat(40) }], "a".repeat(40)),
	false,
	"the newest push is an older commit → not confirmed"
);
eq(
	headPushConfirmed([{ activity_type: "pr_merge", actor: { login: "x" }, after: "a".repeat(40) }], "a".repeat(40)),
	false,
	"a non-push entry never confirms"
);
eq(headPushConfirmed([], "a".repeat(40)), false, "an empty feed never confirms");
eq(
	headPushConfirmed(
		[
			{ activity_type: "force_push", actor: { login: "dependabot[bot]" }, after: "a".repeat(40) },
			{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: "b".repeat(40) }
		],
		"a".repeat(40)
	),
	true,
	"the NEWEST push-type entry decides"
);

console.log("\nentriesUpToBranchCreation:");
eq(
	entriesUpToBranchCreation([
		{ activity_type: "push", actor: { login: "someone-else" }, after: "1".repeat(40) },
		{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" }, after: "2".repeat(40) },
		{ activity_type: "push", actor: { login: "someone-else" }, after: "3".repeat(40) }
	]),
	[
		{ activity_type: "push", actor: { login: "someone-else" }, after: "1".repeat(40) },
		{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" }, after: "2".repeat(40) }
	],
	"an old same-named branch's entries are cut at the creation"
);
eq(
	entriesUpToBranchCreation([{ activity_type: "push", actor: { login: "dependabot[bot]" } }]).length,
	1,
	"no creation entry keeps everything"
);
eq(entriesUpToBranchCreation([]), [], "empty stays empty");

console.log("\ndismissStaleReviewsFromRules:");
eq(
	dismissStaleReviewsFromRules([
		{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } },
		{ type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } }
	]),
	true,
	"ruleset pull_request flag"
);
eq(
	dismissStaleReviewsFromRules([{ type: "required_pull_request_reviews", parameters: { dismiss_stale_reviews: true } }]),
	true,
	"classic protection flag"
);
eq(
	dismissStaleReviewsFromRules([{ type: "pull_request", parameters: { dismiss_stale_reviews_on_push: false } }]),
	false,
	"explicitly false ruleset flag"
);
eq(dismissStaleReviewsFromRules([{ type: "required_status_checks", parameters: { required_status_checks: [] } }]), false, "absent → false");

console.log("\ncheckPushActors:");
eq(
	checkPushActors(
		[
			{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" }, after: "a".repeat(40) },
			{ activity_type: "force_push", actor: { login: "DEPENDABOT[BOT]" }, after: "b".repeat(40) }
		],
		["dependabot[bot]"]
	),
	{ ok: true, failures: [] },
	"creation and force-push from the bot (any case) → ok"
);
eq(
	checkPushActors([{ activity_type: "push", actor: { login: "someone-else" }, after: "c".repeat(40) }], ["dependabot[bot]"]),
	{ ok: false, failures: [{ sha: "ccccccc", reason: "pushed by someone-else" }] },
	"a push by a foreign account is named"
);
eq(
	checkPushActors([{ activity_type: "push", actor: { login: "Web-Flow" }, after: "d".repeat(40) }], ["dependabot[bot]"]),
	{ ok: false, failures: [{ sha: "ddddddd", reason: "pushed by web-flow" }] },
	"web-flow pushing directly is not allowed"
);
eq(checkPushActors([], ["dependabot[bot]"]), { ok: false, failures: [] }, "an empty activity feed covers nothing → fails");

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
