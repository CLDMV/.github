/**
 * @fileoverview Tests for which check runs count in the release-merge gate once
 * the workflow runs are known. A matrix job cancelled before it started leaves
 * a check under its unfilled name that no rerun reports again (#832). It stops
 * counting when a green rerun replaced it, and only then. The names and results
 * follow https://github.com/CLDMV/.github/actions/runs/52167288809.
 *
 * Run: `node .github/actions/github/jobs/release-merge/replaced-checks.test.mjs`
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluateChecks, latestCheckRuns, listWorkflowRuns } from "./action.mjs";

let failures = 0;
function eq(actual, expected, message) {
	const good = JSON.stringify(actual) === JSON.stringify(expected);
	if (!good) failures++;
	console.log(`  ${good ? "✅" : "❌"} ${message}${good ? "" : ` (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
}

const LEFTOVER = "CI / 🧩 Test Shards (${{ matrix.node-version }})";
const FILLED = "CI / 🧩 Test Shards (24)";
const MIRROR = "✅ Required PR Check";
const T = { first: "2026-12-27T20:45:00Z", rerun: "2026-12-27T21:00:00Z", after: "2026-12-27T21:05:00Z" };

let id = 0;
const check = (suite, name, conclusion, started_at) => ({
	id: ++id,
	name,
	status: conclusion ? "completed" : "in_progress",
	conclusion,
	started_at,
	completed_at: conclusion ? started_at : null,
	app: { id: 15368, slug: "github-actions" },
	check_suite: { id: suite }
});
const run = (suite, conclusion, over = {}) => ({
	check_suite_id: suite,
	workflow_id: 100,
	event: "push",
	head_branch: "next",
	run_number: suite,
	run_attempt: 1,
	status: conclusion ? "completed" : "in_progress",
	conclusion,
	run_started_at: T.first,
	pull_requests: [],
	...over
});
const verdict = (checks, workflowRuns) => evaluateChecks(checks, [], { workflowRuns }).state;

const cancelled = (suite) => [check(suite, LEFTOVER, "cancelled", T.first), check(suite, MIRROR, "failure", T.first)];
const green = (suite) => [check(suite, FILLED, "success", T.after), check(suite, MIRROR, "success", T.after)];

console.log("cancelled, then started again on the same commit:");
eq(verdict([...cancelled(1), ...green(2)], [run(1, "cancelled"), run(2, "success")]), "passed", "a new run that ended green replaces it");
eq(verdict([...green(2), ...cancelled(1)], [run(2, "success"), run(1, "cancelled")]), "passed", "in any order of the API's answer");
eq(
	verdict([...cancelled(1), ...green(1)], [run(1, "success", { run_attempt: 2, run_started_at: T.rerun })]),
	"passed",
	"so does a green re-run of the same run"
);

eq(
	verdict([...cancelled(1), ...green(2)], [run(1, "cancelled"), run(2, "success"), run(3, null, { workflow_id: 200 })]),
	"passed",
	"also while another workflow's run is still going"
);

console.log("still blocked:");
eq(verdict(cancelled(1), [run(1, "cancelled")]), "failed", "cancelled and never started again");
eq(verdict([cancelled(1)[0]], [run(1, "cancelled")]), "failed", "the leftover check alone");
eq(
	verdict(
		[...cancelled(1), check(2, FILLED, "failure", T.after), check(2, MIRROR, "failure", T.after)],
		[run(1, "cancelled"), run(2, "failure")]
	),
	"failed",
	"the newest run failed"
);
eq(
	verdict([...cancelled(1), check(2, MIRROR, null, T.after)], [run(1, "cancelled"), run(2, null)]) === "passed",
	false,
	"the newest run is still going"
);
eq(verdict(cancelled(1), [run(1, "cancelled"), run(2, null)]) === "passed", false, "the newest run has no checks yet");
eq(verdict([...cancelled(1), ...cancelled(2)], [run(1, "cancelled"), run(2, "cancelled")]), "failed", "the newest run was cancelled too");
eq(verdict([...green(1), ...cancelled(2)], [run(1, "success"), run(2, "cancelled")]), "failed", "a green run followed by a cancelled one");
eq(
	verdict([check(1, LEFTOVER, "cancelled", T.first)], [run(1, "cancelled"), run(2, "cancelled", { run_started_at: T.rerun })]),
	"failed",
	"the newest run was cancelled while it waited and has no checks"
);
eq(
	verdict([...cancelled(1), ...green(1)], [run(1, null, { run_attempt: 2, run_started_at: T.rerun })]) === "passed",
	false,
	"a re-run of the same run that hasn't ended"
);
eq(
	verdict([check(1, LEFTOVER, "failure", T.first), ...green(2)], [run(1, "failure"), run(2, "success")]),
	"failed",
	"a failed check under a name the new run doesn't report"
);
eq(
	verdict([...green(1), check(1, "CI / Optional", "cancelled", T.after)], [run(1, "success", { run_attempt: 2, run_started_at: T.rerun })]),
	"failed",
	"a check cancelled in the current attempt of a green run"
);

eq(
	verdict([check(1, LEFTOVER, "cancelled", T.rerun), ...green(1)], [run(1, "success", { run_attempt: 2, run_started_at: T.rerun })]),
	"failed",
	"a check cancelled the moment the current attempt started"
);
eq(
	verdict([check(1, LEFTOVER, "cancelled", undefined), ...green(1)], [run(1, "success", { run_attempt: 2, run_started_at: T.rerun })]),
	"failed",
	"a cancelled check without a start time"
);
{
	const current = run(1, "success", { run_attempt: 2, run_started_at: T.rerun });
	eq(
		verdict([check(1, LEFTOVER, "cancelled", T.after)], [current, { ...current }]),
		"failed",
		"a check cancelled in the current attempt, with the run listed twice"
	);
}

console.log("an older run started again after a newer one:");
{
	const again = (conclusion) => run(1, conclusion, { run_attempt: 2, run_started_at: T.rerun });
	eq(
		verdict([...green(2), check(1, LEFTOVER, "cancelled", T.after)], [run(2, "success"), again("cancelled")]),
		"failed",
		"it was cancelled: the newer run's pass doesn't cover it"
	);
	eq(
		verdict([...green(2), check(1, LEFTOVER, "cancelled", T.first)], [run(2, "success"), again(null)]) === "passed",
		false,
		"it hasn't ended yet"
	);
	eq(
		verdict([...cancelled(2), ...green(1)], [run(2, "cancelled"), again("success")]),
		"passed",
		"it ended green: it replaces the newer run that was cancelled"
	);
	eq(
		verdict([check(2, LEFTOVER, "cancelled", T.first), ...green(1)], [run(2, null), again("success")]),
		"failed",
		"it ended green while the newer run is still going"
	);
	eq(
		verdict(
			[...green(2), check(1, LEFTOVER, "cancelled", T.after)],
			[run(2, "success", { run_started_at: undefined }), again("cancelled")]
		),
		"failed",
		"it was cancelled, and the newer run has no start time"
	);
}

console.log("only a run of the same workflow, event, branch and PR replaces it:");
for (const [what, over] of [
	["another workflow", { workflow_id: 200 }],
	["another event", { event: "pull_request" }],
	["another branch", { head_branch: "hotfixes" }],
	["another PR", { pull_requests: [{ number: 7 }] }]
])
	eq(verdict([check(1, LEFTOVER, "cancelled", T.first), ...green(2)], [run(1, "cancelled"), run(2, "success", over)]), "failed", what);

console.log("two workflows whose jobs share a name:");
{
	const runs = [run(1, "failure"), run(2, "success", { workflow_id: 200 })];
	const older = check(1, "build", "failure", T.first);
	const newer = check(2, "build", "success", T.after);
	eq(verdict([older, newer], runs), "failed", "a newer pass in one doesn't hide the other's failure");
	eq(latestCheckRuns([older, newer], runs).length, 2, "both count");
	eq(verdict([check(1, "build", null, T.first), newer], [run(1, null), runs[1]]), "pending", "nor the other's unfinished check");
	const rerun = check(3, "build", "success", T.after);
	eq(
		verdict([older, rerun], [run(1, "failure"), run(3, "success", { event: "pull_request" })]),
		"passed",
		"the same workflow's newer run of a job still replaces the old one"
	);
}

console.log("without the workflow runs:");
eq(verdict([...cancelled(1), ...green(2)], []), "failed", "the leftover check blocks, as before");

console.log("listWorkflowRuns:");
{
	const realFetch = globalThis.fetch;
	const realLog = console.log;
	const opts = { token: "t", owner: "o", repo: "r" };
	const asked = [];
	const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const quiet = async (fn) => {
		console.log = () => {};
		try {
			return await fn();
		} finally {
			console.log = realLog;
		}
	};
	try {
		globalThis.fetch = async (url) => {
			asked.push(String(url));
			const page = Number(new URL(url).searchParams.get("page"));
			return json(200, { workflow_runs: Array.from({ length: page === 1 ? 100 : 3 }, (_, i) => ({ id: page * 1000 + i })) });
		};
		const all = await quiet(() => listWorkflowRuns("abc123", opts));
		eq(all.length, 103, "reads every page");
		eq(
			asked.length === 2 && asked.every((u) => u.includes("/repos/o/r/actions/runs?head_sha=abc123")),
			true,
			"asks for the head commit's runs only"
		);
		globalThis.fetch = async () => json(403, { message: "Resource not accessible by integration" });
		eq(await quiet(() => listWorkflowRuns("abc123", opts)), [], "goes on without them when they can't be read");
	} finally {
		globalThis.fetch = realFetch;
	}
}

console.log("the whole action:");
{
	const sha = "a".repeat(40);
	const base = "https://api.github.com/repos/o/r";
	/** Run action.mjs against canned answers; returns its log and the requests it made. */
	const runAction = ({ runs, runsToken = "" }) => {
		const checks = [...cancelled(1), ...green(2)];
		const stub = `
			const pr = { number: 5, state: "open", title: "release: v1.2.3 - x", body: "b", labels: [], head: { ref: "next", sha: "${sha}", repo: { full_name: "o/r" } }, base: { ref: "master" } };
			const checks = ${JSON.stringify(checks)};
			const runs = ${JSON.stringify(runs)};
			globalThis.fetch = async (url, init = {}) => {
				const p = String(url).replace("${base}", "");
				const auth = new Headers(init.headers).get("authorization") || "";
				console.log("REQ " + (init.method || "GET") + " " + p + " " + auth.split(" ").pop());
				const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
				if (p === "/pulls/5/merge") return json(200, { merged: true });
				if (p === "/pulls/5") return json(200, pr);
				if (p === "/git/ref/heads/next") return json(200, { object: { sha: "${sha}" } });
				if (p.includes("/check-runs")) return json(200, { check_runs: checks });
				if (p.startsWith("/actions/runs")) return runs ? json(200, { workflow_runs: runs }) : json(403, { message: "Resource not accessible by integration" });
				if (p.endsWith("/status")) return json(200, { statuses: [] });
				return json(404, { message: "Not Found" });
			};`;
		const env = {
			PATH: process.env.PATH,
			GITHUB_REPOSITORY: "o/r",
			INPUT_GITHUB_TOKEN: "main-token",
			INPUT_RUNS_TOKEN: runsToken,
			INPUT_PR_NUMBER: "5",
			INPUT_REQUIRE_APPROVAL: "false"
		};
		const args = ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, fileURLToPath(new URL("./action.mjs", import.meta.url))];
		const res = spawnSync(process.execPath, args, { env, encoding: "utf8" });
		return `${res.stdout}${res.stderr}`;
	};
	const both = [run(1, "cancelled"), run(2, "success", { run_started_at: T.rerun })];
	const merged = (log) => log.includes("REQ PUT /pulls/5/merge");
	const askedWith = (log, token) => new RegExp(`REQ GET /actions/runs\\?head_sha=${sha}\\S* ${token}\\n`).test(log);

	const green2 = runAction({ runs: both });
	eq(merged(green2), true, "merges once a green rerun replaced the cancelled check");
	eq(askedWith(green2, "main-token"), true, "reads the runs with the main token by default");
	const own = runAction({ runs: both, runsToken: "runs-token" });
	eq(askedWith(own, "runs-token") && merged(own), true, "reads them with runs_token when there is one");
	const unreadable = runAction({ runs: null });
	eq(merged(unreadable), false, "doesn't merge when the runs can't be read");
	eq(/Could not read the workflow runs/.test(unreadable), true, "and says so");
}

if (failures) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ Replaced-check tests passed");
