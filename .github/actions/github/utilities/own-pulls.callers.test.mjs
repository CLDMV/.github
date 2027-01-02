#!/usr/bin/env node
/**
 * @fileoverview The actions that look up a pull request by head branch, run
 * against a fake GitHub.
 * Run: `node own-pulls.callers.test.mjs`.
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fake, pull } from "./fixtures/fake-pulls.mjs";

let failures = 0;
const eq = (actual, expected, label) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
	}
};
const script = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const writes = (calls) => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);
const other = { from: "someone/example" };

console.log("api/pull-requests:");
{
	const env = {
		"INPUT_TITLE": "t",
		"INPUT_BASE-BRANCH": "master",
		"INPUT_HEAD-BRANCH": "next",
		"INPUT_BODY-CONTENT": "b",
		"INPUT_LABELS": " ,",
		"INPUT_GITHUB-TOKEN": "tok"
	};
	const release = { head: "next", base: "master" };
	const run = (pulls) => {
		const sim = fake({ pulls });
		const res = sim.node(script("../api/pull-requests/action.mjs"), env);
		const out = [res.outputs["pr-number"], writes(sim.calls())];
		sim.end();
		return out;
	};
	eq(run([pull(2, { ...release, ...other })]), ["999", ["POST /pulls"]], "with none of ours, one is created");
	eq(run([pull(2, { ...release, ...other }), pull(1, release)]), ["1", ["PATCH /pulls/1"]], "ours is the one updated");
}

console.log("\ncheck-release-changelog:");
{
	const sim = fake({ pulls: [pull(2, { head: "next", base: "master", title: "release: v9.9.9", ...other })] });
	const res = sim.node(script("../steps/check-release-changelog/action.mjs"), {
		INPUT_BRANCH: "next",
		INPUT_BASE: "master",
		"INPUT_GITHUB-TOKEN": "tok",
		GITHUB_WORKSPACE: sim.dir
	});
	eq([res.code, /nothing to check/.test(res.log)], [0, true], "with none of ours, there is nothing to check");
	sim.end();
}

console.log("\npending-release-reminder:");
{
	const run = (pulls) => {
		const sim = fake({ pulls, tip: "a".repeat(40) });
		const git = (...args) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
				cwd: sim.dir,
				env: { PATH: process.env.PATH, HOME: sim.dir, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" },
				stdio: "ignore"
			});
		git("init", "-q");
		git("commit", "-q", "--allow-empty", "-m", "release: v1.0.0");
		const res = sim.node(script("../steps/pending-release-reminder/action.mjs"), {
			"INPUT_GITHUB-TOKEN": "tok",
			"INPUT_DEFAULT-BRANCH": "master"
		});
		const out = [res.outputs["reminders-filed"], writes(sim.calls())];
		sim.end();
		return out;
	};
	const release = { head: "next", base: "master" };
	eq(run([pull(2, { ...release, ...other })]), ["0", []], "with none of ours, no reminder");
	eq(run([pull(2, { ...release, ...other }), pull(1, release)]), ["1", ["POST /issues", "POST /issues/1/comments"]], "ours gets it");
}

console.log("\nrelease-merge, finding the release PR:");
{
	const resolved = (pulls, extra = {}) => {
		const sim = fake({ pulls });
		const res = sim.node(script("../jobs/release-merge/action.mjs"), {
			INPUT_GITHUB_TOKEN: "tok",
			INPUT_REQUIRE_APPROVAL: "true",
			...extra
		});
		sim.end();
		return res.outputs["pr-number"];
	};
	const release = { head: "next", base: "master" };
	const unrelated = pull(9, { ...release, ...other });
	const head = { INPUT_HEAD_BRANCH: "next" };
	eq(resolved([unrelated], { INPUT_PR_NUMBER: "9", INPUT_REQUIRE_APPROVAL: "false" }), "9", "by number: the number is reported");
	{
		const sim = fake({ pulls: [unrelated] });
		const res = sim.node(script("../jobs/release-merge/action.mjs"), { INPUT_GITHUB_TOKEN: "tok", INPUT_PR_NUMBER: "9" });
		eq([/not a release PR/.test(res.log), writes(sim.calls())], [true, []], "by number: a PR that isn't ours is not a release PR");
		sim.end();
	}
	eq(resolved([unrelated], head), "", "by head branch: with none of ours, nothing is picked");
	eq(resolved([unrelated, pull(1, release)], head), "1", "by head branch: ours is picked");
	eq(resolved([unrelated]), "", "by scan: with none of ours, nothing is picked");
	eq(resolved([unrelated, pull(1, release)]), "1", "by scan: ours is picked");
	eq(resolved([pull(4, { head: "hotfixes", base: "master" }), pull(1, release)]), "4", "by scan: the newest of ours comes first");
	eq(resolved([pull(1, release), pull(4, { head: "next", base: "main" })]), "1", "by scan: master comes before main");
}

if (failures > 0) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nown-pulls callers: all checks passed");
