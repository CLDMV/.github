#!/usr/bin/env node
/**
 * @fileoverview The branch clean-up after a merge, run from the real action
 * against a fake GitHub: only branches of this repo are cleaned up. Run: `node test.mjs`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fake, pull, REPO } from "../../../github/utilities/fixtures/fake-pulls.mjs";

const ACTION = fileURLToPath(new URL("./action.mjs", import.meta.url));

let failures = 0;
const eq = (actual, expected, label) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
	}
};

const other = { from: "someone/example" };
/** A merged PR; a higher number was merged later. */
const merged = (number, options = {}) => ({
	...pull(number, { state: "closed", merged: true, ...options }),
	merged_at: `2026-01-${String(number).padStart(2, "0")}T00:00:00Z`
});

/** Run the action for `event` (a merged PR); returns what it deleted and its exit code. */
function run(event, { pulls = [], rules = [], exempt = [] } = {}) {
	const sim = fake({ pulls: [event, ...pulls] });
	const eventFile = path.join(sim.dir, "event.json");
	fs.writeFileSync(eventFile, JSON.stringify({ pull_request: { ...event, merged: Boolean(event.merged_at) } }));
	const res = sim.node(ACTION, {
		GITHUB_EVENT_PATH: eventFile,
		GITHUB_STEP_SUMMARY: path.join(sim.dir, "summary"),
		INPUT_GITHUB_TOKEN: "tok",
		INPUT_RETENTION_RULES: JSON.stringify(rules),
		INPUT_EXEMPT_PATTERNS: JSON.stringify(exempt)
	});
	const deleted = sim
		.calls()
		.filter((call) => call.method !== "GET")
		.map((call) => `${call.method} ${decodeURIComponent(call.path).replace("/git/refs/heads/", "")}`);
	sim.end();
	return [res.code, deleted];
}

console.log("the merged branch:");
eq(run(merged(1)), [0, ["DELETE fix/x"]], "a branch of this repo is deleted");
eq(run(merged(1, { from: REPO.toUpperCase() })), [0, ["DELETE fix/x"]], "the repo name's case doesn't matter");
eq(run(pull(1, { state: "closed" })), [0, []], "closed without merging: kept");
eq(run(merged(1), { exempt: ["fix/*"] }), [0, []], "an exempt branch is kept");
eq(run(merged(1, { head: "next", base: "master" })), [0, []], "a permanent branch is kept");
eq(run(merged(1, other)), [0, []], "head in another repo: nothing is deleted");
eq(run(merged(1, { from: null })), [0, []], "no head repo: nothing is deleted");

console.log("\nolder branches under a retention rule:");
{
	const rules = [{ pattern: "release/*", keep_last: 2 }];
	const release = (number, options = {}) => merged(number, { head: `release/${number}.0.0`, ...options });
	const newest = release(9);
	eq(
		run(newest, { rules, pulls: [release(8), release(7), release(6)] }),
		[0, ["DELETE release/7.0.0", "DELETE release/6.0.0"]],
		"beyond keep_last: deleted"
	);
	eq(
		run(newest, { rules, pulls: [release(8), release(7, other), release(6, { from: null })] }),
		[0, []],
		"head in another repo, or none: not considered"
	);
	eq(
		run(newest, { rules, pulls: [release(8, other), release(7), release(6)] }),
		[0, ["DELETE release/6.0.0"]],
		"keep_last counts only branches of this repo"
	);
	eq(
		run(release(9, other), { rules, pulls: [release(8), release(7), release(6)] }),
		[0, []],
		"merged head in another repo: nothing is pruned"
	);
	eq(
		run(newest, { rules: [{ pattern: "release/*", keep_last: 1 }], exempt: ["release/lts"], pulls: [merged(1, { head: "release/lts" })] }),
		[0, []],
		"an older exempt branch is kept"
	);
	eq(
		run(newest, { rules, exempt: ["release/lts"], pulls: [merged(8, { head: "release/lts" }), release(7)] }),
		[0, []],
		"an exempt branch takes no keep_last place"
	);
	eq(
		run(merged(9), {
			rules: [{ pattern: "**", keep_last: 2 }],
			pulls: [merged(8, { head: "next", base: "master" }), merged(7, { head: "fix/y" })]
		}),
		[0, []],
		"a permanent branch takes no keep_last place"
	);
	eq(
		run(merged(9), { rules: [{ pattern: "**", keep_last: 1 }], pulls: [merged(8, { head: "next", base: "master" })] }),
		[0, []],
		"an older permanent branch is kept"
	);
	eq(
		run(newest, { rules, pulls: [merged(2, { head: "release/7.0.0" }), merged(8, { head: "release/7.0.0" }), release(5)] }),
		[0, ["DELETE release/5.0.0"]],
		"a branch merged twice counts by its latest merge"
	);
}

if (failures > 0) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nbranch-retention: all checks passed");
