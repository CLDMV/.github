#!/usr/bin/env node
/**
 * @fileoverview Unit tests for mark-implemented-issues pure helpers — source-PR
 * extraction, merged-PR selection, the status-label plan,
 * the issue comment, and the run-summary formatters (commitsSummary,
 * markedSummary). Run: `node action.test.mjs`.
 */

import {
	sourcePRsFromCommits,
	pickMergedInto,
	planLabelChange,
	implementedComment,
	commitsSummary,
	markedSummary,
	exclusiveCommits,
	compareBases,
	selectCommits
} from "./action.mjs";

let failures = 0;
function eq(actual, expected, label) {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}`);
		console.error(`     expected: ${JSON.stringify(expected)}`);
		console.error(`     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

const commit = (sha, message) => ({ sha, commit: { message } });

console.log("\nsourcePRsFromCommits — whole unreleased queue (#519):");
eq(
	sourcePRsFromCommits([
		commit("d", "fix: four (#177)"),
		commit("c", "fix: three (#244)"),
		commit("b", "fix: two (#243)"),
		commit("a", "fix: one (#242)")
	]),
	[177, 244, 243, 242],
	"every PR merged since the last release counts, not just the newest push's"
);

console.log("\nsourcePRsFromCommits:");
eq(
	sourcePRsFromCommits([
		commit("a", "feat: add widgets (#12)\n\nResolves #496"),
		commit("b", "fix: typo\n\nsee (#99) in body"),
		commit("c", "chore: sync (#12)")
	]),
	[12],
	"subject refs only, deduped"
);
eq(sourcePRsFromCommits([commit("a", "chore: bump version to 4.30.0")]), [], "no refs");

console.log("\npickMergedInto:");
const prs = [
	{ number: 5, merged_at: null, base: { ref: "master" } },
	{ number: 7, merged_at: "2026-09-28T01:00:00Z", base: { ref: "next" } },
	{ number: 9, merged_at: "2026-09-28T02:00:00Z", base: { ref: "hotfixes" } }
];
eq(pickMergedInto(prs, "next"), 7, "merged into next, ignores the open release PR");
eq(pickMergedInto(prs, "hotfixes"), 9, "merged into hotfixes");
eq(pickMergedInto([{ number: 5, merged_at: null, base: { ref: "master" } }], "next"), null, "only the release PR → null");
eq(pickMergedInto(null, "next"), null, "null list");

console.log("\nplanLabelChange:");
const L = (...names) => names.map((name) => ({ name }));
eq(planLabelChange(L("type: bug"), "status: implemented"), { skip: false, remove: [] }, "no status label");
eq(
	planLabelChange(L("type: bug", "status: in progress"), "status: implemented"),
	{ skip: false, remove: ["status: in progress"] },
	"replaces in progress"
);
eq(
	planLabelChange(L("status: not started", "status: confirmed", "priority: high"), "status: implemented"),
	{ skip: false, remove: ["status: not started", "status: confirmed"] },
	"removes every other status label"
);
eq(
	planLabelChange(L("status: implemented"), "status: implemented"),
	{ skip: true, reason: 'already labeled "status: implemented"' },
	"idempotent"
);
eq(planLabelChange(L("Status: Implemented"), "status: implemented").skip, true, "case-insensitive match");
eq(planLabelChange(L("status: verified"), "status: implemented").skip, true, "never downgrades verified");
eq(
	planLabelChange(L("status: implemented - dev"), "status: implemented"),
	{ skip: false, remove: ["status: implemented - dev"] },
	"promotes implemented - dev"
);
eq(planLabelChange(["status: in progress"], "status: implemented"), { skip: false, remove: ["status: in progress"] }, "string labels");
eq(planLabelChange(null, "status: implemented"), { skip: false, remove: [] }, "null labels");

console.log("\nplanLabelChange — never downgrades (#658):");
eq(
	planLabelChange(L("status: implemented"), "status: implemented - dev"),
	{ skip: true, reason: 'already "status: implemented"' },
	"a later dev push never pulls an implemented issue back to implemented - dev"
);
eq(planLabelChange(L("Status: Implemented"), "status: implemented - dev").skip, true, "case-insensitive implemented skip");
eq(
	planLabelChange(L("status: implemented", "status: implemented - dev"), "status: implemented - dev"),
	{ skip: true, reason: 'already labeled "status: implemented - dev"' },
	"target-label skip still wins when both are present"
);
eq(
	planLabelChange(L("status: verified"), "status: implemented - dev"),
	{ skip: true, reason: 'already "status: verified"' },
	"verified ranks above the dev target too"
);
eq(
	planLabelChange(L("status: not started"), "status: implemented - dev"),
	{ skip: false, remove: ["status: not started"] },
	"the normal not started → implemented - dev move"
);
eq(
	planLabelChange(L("status: in progress", "priority: high"), "status: implemented - dev"),
	{ skip: false, remove: ["status: in progress"] },
	"dev move replaces the other status labels only"
);
eq(
	planLabelChange(L("status: implemented - dev"), "status: implemented"),
	{ skip: false, remove: ["status: implemented - dev"] },
	"promotion to implemented is still a forward move"
);
eq(
	planLabelChange(L("status: verified"), "type: something-else"),
	{ skip: true, reason: 'already "status: verified"' },
	"an out-of-ladder target keeps the old verified protection"
);

console.log("\nimplementedComment:");
eq(
	implementedComment({ label: "status: implemented", source: 12, branch: "next" }),
	"Marked `status: implemented` — resolved by #12, merged into `next`. This issue closes automatically when that work ships to the default branch.",
	"PR source"
);
eq(
	implementedComment({ label: "status: implemented", source: "abcdef1234567", branch: "hotfixes" }).includes(
		"resolved by `abcdef1`, merged into `hotfixes`"
	),
	true,
	"commit source"
);

console.log("\nimplementedComment — dev variant (#658):");
eq(
	implementedComment({ label: "status: implemented - dev", source: 12, branch: "dev" }),
	"Marked `status: implemented - dev` — resolved by #12, merged into `dev`. The work has landed on `dev` and still has to go through `next` — this issue closes automatically when that release ships to the default branch.",
	"dev comment names the branch and the next hop"
);
eq(
	implementedComment({ label: "status: implemented", source: 12, branch: "next" }).includes(
		"This issue closes automatically when that work ships to the default branch."
	),
	true,
	"next comment text unchanged"
);

console.log("\nexclusiveCommits — multi-base range (#658):");
// Each list is a base's ahead-of-base commit list (`base...head`); a commit
// counts only when it is ahead of EVERY base (i.e. on none of them).
const c = (sha) => ({ sha });
eq(
	exclusiveCommits([[c("dev-only"), c("promoted")], [c("dev-only")]]),
	[c("dev-only")],
	"a commit already on the second base (promoted) is excluded, the dev-only commit is kept"
);
eq(
	exclusiveCommits([
		[c("a"), c("b")],
		[c("a"), c("b")]
	]),
	[c("a"), c("b")],
	"commits ahead of both bases are on neither base — kept"
);
eq(exclusiveCommits([[c("a"), c("b")]]), [c("a"), c("b")], "single base is the identity (today's behavior)");
eq(exclusiveCommits([[c("a")], []]), [], "head fully contained in any base → nothing to walk");
eq(exclusiveCommits([]), [], "no lists at all");
eq(exclusiveCommits([null, [c("a")]]), [c("a")], "a base that failed to compare is skipped");

console.log("\ncompareBases — every base is advisory except a lone one (#658):");
const ok = (base, commits) => ({ base, ok: true, commits });
const failed = (base) => ({ base, ok: false, commits: [] });
const rejecting = (base) => async () => {
	throw new Error(`${base} is unreachable`);
};
const serving = (map) => async (base) => {
	if (!(base in map)) throw new Error(`${base} is unreachable`);
	return map[base];
};
eq(
	(await compareBases(["master", "next"], serving({ next: [c("dev-only")] }))).map((r) => r.ok),
	[false, true],
	"an unrelated master fails softly; next compares"
);
eq(await compareBases(["next"], serving({ next: [c("a")] })).then((r) => r[0].ok), true, "a lone succeeding base is ok");
let loneThrew = false;
try {
	await compareBases(["master"], rejecting("master"));
} catch {
	loneThrew = true;
}
eq(loneThrew, true, "a lone base that fails still throws (next/hotfixes contract)");

console.log("\nselectCommits — advisory bases and the push-range fallback (#658):");
eq(
	await selectCommits({
		results: [failed("master"), ok("next", [c("dev-only")])],
		before: "1111111",
		fetchOne: async () => [c("fallback")]
	}),
	[c("dev-only")],
	"first base fails, second succeeds → the second's list"
);
eq(
	await selectCommits({ results: [failed("master"), failed("next")], before: "1111111aaaa", fetchOne: async () => [c("push-range")] }),
	[c("push-range")],
	"all bases fail with a real before → the push's own range"
);
eq(
	await selectCommits({
		results: [failed("master"), failed("next")],
		before: "0000000000000000000000000000000000000000",
		fetchOne: async () => [c("never")]
	}),
	null,
	"all bases fail with a zero before → nothing is marked, no throw"
);
eq(
	await selectCommits({ results: [failed("master"), failed("next")], before: undefined, fetchOne: async () => [c("never")] }),
	null,
	"a dispatch run with no before → nothing is marked, no throw"
);
eq(
	await selectCommits({
		results: [ok("master", [c("a"), c("b")]), ok("next", [c("b")])],
		before: "1111111",
		fetchOne: async () => [c("never")]
	}),
	[c("b")],
	"when bases compare, the intersection wins (only the commit ahead of both) and before is ignored"
);

console.log("\ncommitsSummary — the fallback says the commits ARE the push range:");
eq(
	commitsSummary({ count: 3, branch: "dev", compared: ["next"], pushed: "aaa1111..bbb2222" }),
	"📋 3 unreleased commit(s) on dev not yet on next (this push: aaa1111..bbb2222).",
	"a compared base keeps the existing wording"
);
eq(
	commitsSummary({ count: 3, branch: "dev", compared: [], pushed: "aaa1111..bbb2222" }),
	"📋 3 commit(s) in this push's range (aaa1111..bbb2222); no base branch could be compared.",
	"no compared base → the commits are the push range, not 'not yet on' it"
);
eq(
	commitsSummary({ count: 3, branch: "dev", compared: ["next", "hotfixes"], pushed: "aaa1111..bbb2222" }),
	"📋 3 unreleased commit(s) on dev not yet on next, hotfixes (this push: aaa1111..bbb2222).",
	"several compared bases join with ', '"
);
eq(
	commitsSummary({ count: 3, branch: "dev", compared: "next", pushed: "aaa1111..bbb2222" }),
	"📋 3 commit(s) in this push's range (aaa1111..bbb2222); no base branch could be compared.",
	"a non-array compared falls back to the push-range wording"
);

console.log("\nmarkedSummary — skips are counted, not read as a miss:");
eq(markedSummary([12, 13], []), "✅ Marked 2 issue(s): #12, #13.", "no skips → the line is unchanged");
eq(markedSummary([], []), "✅ Marked 0 issue(s): <none>.", "nothing marked and nothing skipped → the line is unchanged");
eq(
	markedSummary([], [1188, 1194, 1195, 1199, 1041]),
	"✅ Marked 0 issue(s): <none>. 5 skipped (already at or above the target status, closed or a pull request): #1188, #1194, #1195, #1199, #1041.",
	"every candidate skipped → the line says so and lists the numbers"
);
eq(
	markedSummary([12], [13]),
	"✅ Marked 1 issue(s): #12. 1 skipped (already at or above the target status, closed or a pull request): #13.",
	"mixed marked and skipped → both halves of the real-world shape"
);
eq(
	markedSummary([12], [13], [14]),
	"✅ Marked 1 issue(s): #12. 1 skipped (already at or above the target status, closed or a pull request): #13. 1 errored — may be partly updated (see ⚠️ above): #14.",
	"marked, skipped and errored all present → errored are counted, not silently dropped"
);

if (failures) {
	console.error(`\n❌ ${failures} failure(s)`);
	process.exit(1);
}
console.log("\n✅ all passed");
