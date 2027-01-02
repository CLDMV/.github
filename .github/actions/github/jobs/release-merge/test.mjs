#!/usr/bin/env node
/**
 * @fileoverview Unit tests for the pure helpers of the release-merge action:
 * isReleasePr (head/base classification), latestApprovalPresent (review
 * reduction with supersede/blocking semantics), and evaluateChecks (the
 * full-check-set gate: self-exclusion, pending vs failed vs passed, allow-list,
 * empty legacy statuses ignored, stale reruns superseded). Run: `node test.mjs`.
 */

import { isReleasePr, latestApprovalPresent, evaluateChecks, latestCheckRuns } from "./action.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fake, pull } from "../../utilities/fixtures/fake-pulls.mjs";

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
function ok(cond, label) {
	if (cond) console.log(`  ✅ ${label}`);
	else {
		console.error(`  ❌ ${label}`);
		failures++;
	}
}

const integrationBranches = new Set(["next", "hotfixes"]);
const releaseBaseBranches = new Set(["master", "main"]);
const opts = { integrationBranches, releaseBaseBranches };

console.log("isReleasePr — head/base classification:");
ok(isReleasePr({ head: { ref: "next" }, base: { ref: "master" } }, opts), "next → master is a release PR");
ok(isReleasePr({ head: { ref: "hotfixes" }, base: { ref: "master" } }, opts), "hotfixes → master is a release PR");
ok(!isReleasePr({ head: { ref: "feat/x" }, base: { ref: "next" } }, opts), "feat/x → next is NOT a release PR");
ok(!isReleasePr({ head: { ref: "next" }, base: { ref: "develop" } }, opts), "next → develop is NOT a release PR");
ok(!isReleasePr({ head: {}, base: {} }, opts), "missing refs → not a release PR");

console.log("\nlatestApprovalPresent — the approval's commit_id ties it to the head:");
{
	const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const older = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
	const approved = (sha) => ({ user: { login: "maintainer" }, state: "APPROVED", author_association: "MEMBER", commit_id: sha });
	const assoc = new Set(["MEMBER"]);

	eq(
		latestApprovalPresent([approved(older), approved(head)], { allowedAssociations: assoc, headSha: head }),
		true,
		"an approval of the current head counts even after an older one"
	);
	eq(
		latestApprovalPresent([approved(older)], { allowedAssociations: assoc, headSha: head }),
		false,
		"an approval of an earlier head does not stand for the current one"
	);
	eq(latestApprovalPresent([approved(head)], { allowedAssociations: assoc, headSha: head }), true, "a head-only approval still counts");
	eq(
		latestApprovalPresent([approved(older), approved(head)], { allowedAssociations: assoc }),
		true,
		"without headSha the pre-existing behavior is unchanged"
	);
}

console.log("\nlatestApprovalPresent — review reduction:");
const AA = { allowedAssociations: new Set(["MEMBER", "OWNER"]) };
ok(latestApprovalPresent([{ user: { login: "a" }, state: "APPROVED", author_association: "OWNER" }], AA), "single owner approval → true");
ok(
	!latestApprovalPresent([{ user: { login: "a" }, state: "APPROVED", author_association: "CONTRIBUTOR" }], AA),
	"approval from a non-allowed association → false"
);
ok(
	latestApprovalPresent(
		[
			{ user: { login: "a" }, state: "CHANGES_REQUESTED", author_association: "OWNER" },
			{ user: { login: "a" }, state: "APPROVED", author_association: "OWNER" }
		],
		AA
	),
	"later approval supersedes the same user's earlier change-request → true"
);
ok(
	!latestApprovalPresent(
		[
			{ user: { login: "a" }, state: "APPROVED", author_association: "OWNER" },
			{ user: { login: "b" }, state: "CHANGES_REQUESTED", author_association: "MEMBER" }
		],
		AA
	),
	"an outstanding change-request from another reviewer blocks → false"
);
ok(
	latestApprovalPresent(
		[
			{ user: { login: "a" }, state: "APPROVED", author_association: "OWNER" },
			{ user: { login: "a" }, state: "COMMENTED", author_association: "OWNER" }
		],
		AA
	),
	"a later COMMENTED does not un-approve → true"
);
ok(!latestApprovalPresent([], AA), "no reviews → false");
ok(
	latestApprovalPresent([{ user: { login: "a" }, state: "APPROVED", author_association: "CONTRIBUTOR" }], {
		allowedAssociations: new Set(),
		requireAssociation: false
	}),
	"requireAssociation:false accepts any approver → true"
);

console.log("\nevaluateChecks — full-check-set gate:");
const passOne = [{ name: "CI", status: "completed", conclusion: "success" }];
eq(evaluateChecks(passOne, [], {}).state, "passed", "single passing check → passed");
eq(evaluateChecks([{ name: "CI", status: "in_progress", conclusion: null }], [], {}).state, "pending", "an in-progress check → pending");
eq(
	evaluateChecks([{ name: "Commit Gate", status: "in_progress", conclusion: "success", completed_at: "2026-11-22T07:44:25Z" }], [], {})
		.state,
	"passed",
	"a stale in_progress status with a success conclusion counts as finished (#514)"
);
eq(
	evaluateChecks([{ name: "Commit Gate", status: "in_progress", conclusion: "failure", completed_at: "2026-11-22T07:44:25Z" }], [], {})
		.state,
	"failed",
	"a stale in_progress status with a failure conclusion counts as failed (#514)"
);
eq(
	evaluateChecks(
		[
			{ name: "CI", status: "completed", conclusion: "success" },
			{ name: "Coverage", status: "queued", conclusion: null }
		],
		[],
		{}
	).state,
	"pending",
	"a queued non-required check keeps it pending (waits for ALL, not just required)"
);
eq(
	evaluateChecks(
		[
			{ name: "CI", status: "completed", conclusion: "success" },
			{ name: "Docs", status: "completed", conclusion: "failure" }
		],
		[],
		{}
	).state,
	"failed",
	"any failing check → failed"
);
eq(
	evaluateChecks([{ name: "Flaky", status: "completed", conclusion: "failure" }], [], { allowFailing: new Set(["Flaky"]) }).state,
	"passed",
	"an allow-listed failing check does not block"
);
eq(
	evaluateChecks(
		[
			{ name: "Skipped job", status: "completed", conclusion: "skipped" },
			{ name: "Neutral job", status: "completed", conclusion: "neutral" }
		],
		[],
		{}
	).state,
	"passed",
	"skipped/neutral conclusions pass"
);
{
	// The merge workflow's own in-progress run must be excluded, or it deadlocks.
	const withSelf = [
		{ name: "CI", status: "completed", conclusion: "success" },
		{ name: "🚦 Release Merge", status: "in_progress", conclusion: null }
	];
	eq(evaluateChecks(withSelf, [], { selfPattern: "Release Merge" }).state, "passed", "self check-run is excluded from the gate");
	eq(evaluateChecks(withSelf, [], {}).state, "pending", "without self-exclusion it would (wrongly) wait on itself");
}
eq(
	evaluateChecks(passOne, [{ context: "legacy/status", state: "pending" }], {}).state,
	"pending",
	"a pending legacy commit status also gates"
);
eq(evaluateChecks(passOne, [{ context: "legacy/status", state: "failure" }], {}).state, "failed", "a failing legacy commit status blocks");
eq(evaluateChecks([], [], {}).state, "passed", "no checks at all → passed (empty legacy statuses ignored)");
{
	// Dependabot's own update job on the head never gates the release (#620).
	const ci = { name: "CI", status: "completed", conclusion: "success" };
	eq(
		evaluateChecks([ci, { name: "Dependabot", status: "completed", conclusion: "failure", app: { slug: "github-actions" } }], [], {}).state,
		"passed",
		"a failed Dependabot update job does not block"
	);
	eq(
		evaluateChecks([ci, { name: "Dependabot", status: "in_progress", conclusion: null, app: { slug: "github-actions" } }], [], {}).state,
		"passed",
		"a running Dependabot update job is not waited on"
	);
	eq(
		evaluateChecks([ci, { name: "Dependabot", status: "completed", conclusion: "failure", app: { slug: "some-other-app" } }], [], {}).state,
		"failed",
		"a check named Dependabot from another app still gates"
	);
}

console.log("\nlatestCheckRuns — a rerun in a new check suite supersedes the old run (#574):");
{
	const app = { id: 15368 };
	const stale = {
		id: 1,
		name: "review / 🔒 Dependency Review",
		app,
		status: "completed",
		conclusion: "failure",
		started_at: "2026-11-25T10:00:00Z"
	};
	const fresh = {
		id: 2,
		name: "review / 🔒 Dependency Review",
		app,
		status: "completed",
		conclusion: "success",
		started_at: "2026-11-25T11:00:00Z"
	};
	eq(evaluateChecks([stale, fresh], [], {}).state, "passed", "an old failing run is ignored once a newer run of the same check passed");
	eq(evaluateChecks([fresh, stale], [], {}).state, "passed", "order of the API response does not matter");
	const newerFailure = { ...stale, id: 3, started_at: "2026-11-25T12:00:00Z" };
	eq(evaluateChecks([fresh, newerFailure], [], {}).state, "failed", "a newer failing run still blocks");
	const rerunning = { ...fresh, id: 4, status: "in_progress", conclusion: null, started_at: "2026-11-25T13:00:00Z" };
	eq(evaluateChecks([fresh, rerunning], [], {}).state, "pending", "a rerun still in progress waits");
	const sameTime = { ...stale, id: 5, started_at: fresh.started_at };
	eq(latestCheckRuns([sameTime, { ...fresh, id: 6 }])[0].id, 6, "same started_at → the higher id wins");
	const otherApp = { ...stale, id: 7, app: { id: 999 } };
	eq(latestCheckRuns([fresh, otherApp]).length, 2, "same name from a different app is a different check");
	eq(evaluateChecks([fresh, otherApp], [], {}).state, "failed", "and its failure still blocks");
	eq(
		latestCheckRuns([
			{ id: 8, name: "A" },
			{ id: 9, name: "B" }
		]).length,
		2,
		"different names are kept"
	);
}

console.log("\nthe head against its branch, before the squash:");
{
	const ACTION = fileURLToPath(new URL("./action.mjs", import.meta.url));
	const FAKE_HEAD = new URL("../../utilities/fixtures/fake-head.mjs", import.meta.url).href;
	const GATED = "1".repeat(40);
	const MOVED = "2".repeat(40);
	const merge = (state) => {
		const sim = fake({ pulls: [pull(5, { head: "next", base: "master", sha: GATED, title: "release: v1.2.3 - x" })], ...state });
		const summary = path.join(sim.dir, "summary");
		const res = sim.node(ACTION, {
			INPUT_GITHUB_TOKEN: "tok",
			INPUT_PR_NUMBER: "5",
			INPUT_REQUIRE_APPROVAL: "false",
			HEAD_CHECK_WAIT: "0",
			NODE_OPTIONS: `--import ${FAKE_HEAD}`,
			GITHUB_STEP_SUMMARY: summary
		});
		res.summary = fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "";
		res.reads = sim.calls().filter((c) => c.path.startsWith("/git/ref/")).length;
		res.squashed = sim.calls().some((c) => c.method === "PUT" && c.path === "/pulls/5/merge");
		sim.end();
		return res;
	};
	const result = (res) => [res.code, res.squashed, res.outputs.merged];
	const names = (text) => text.includes(GATED.slice(0, 9)) && text.includes(MOVED.slice(0, 9));

	eq(result(merge({ tips: [GATED] })), [0, true, "true"], "same head: merged");
	const behind = merge({ tips: [MOVED] });
	eq([...result(behind), behind.reads], [1, false, "false", 6], "behind at every try: not merged, and the run fails");
	const error = behind.log.split("\n").find((line) => line.startsWith("::error::")) || "";
	eq([names(error), names(behind.summary)], [true, true], "the error and the summary name both commits");
	eq(/push to .* again|close and reopen/i.test(error), true, "and say what to do");
	const moved = merge({ tips: [MOVED], heads: [GATED, MOVED] });
	eq(result(moved), [0, false, "false"], "the PR catches up with a new head: left for a later event");
	eq(/head moved/.test(moved.log), true, "and says the head moved");
	eq(result(merge({ tips: [MOVED, GATED] })), [0, true, "true"], "a branch read that settles on the gated head: merged");
	const gone = merge({ tips: [null] });
	eq(result(gone), [1, false, "false"], "a missing branch: not merged");
	eq(/approved again/.test(error), true, "says the PR has to be approved again");
	eq(result(merge({ tips: [500, GATED] })), [0, true, "true"], "one API error, then fine: merged");
	const broken = merge({ tips: [500] });
	eq([broken.code, broken.squashed, broken.reads], [1, false, 6], "errors on every try: nothing merged, and the run fails");
}

if (failures > 0) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ all tests passed");
