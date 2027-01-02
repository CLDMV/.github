#!/usr/bin/env node
/**
 * @fileoverview Tests for own-pulls.mjs and the find-own-pull script: the
 * lookup only considers our own branches. Run: `node own-pulls.test.mjs`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fake, pull, REPO } from "./fixtures/fake-pulls.mjs";

let failures = 0;
const eq = (actual, expected, label) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
	}
};

const SCRIPT = fileURLToPath(new URL("../steps/find-own-pull/action.mjs", import.meta.url));
const SHA = "1".repeat(40);
const OTHER = "2".repeat(40);
const fork = { from: "someone/example" };

/** Run the script for fix/x → next at SHA. */
function find(state, extra = {}) {
	const sim = fake(state);
	const res = sim.node(SCRIPT, { GH_TOKEN: "tok", HEAD_BRANCH: "fix/x", BASE_BRANCH: "next", HEAD_SHA: SHA, ...extra });
	res.calls = sim.calls();
	sim.end();
	return res;
}
const found = (pulls, extra) => {
	const { code, outputs } = find({ pulls }, extra);
	return code === 0 ? [outputs.open, outputs.merged, outputs.reopenable, outputs.done] : ["exit", code];
};
const NONE = ["", "", "", "false"];

console.log("the open one:");
eq(found([pull(1)]), ["1", "", "", "false"], "our own open PR");
eq(found([pull(1, fork)]), NONE, "a fork's PR with the same branch name is not ours");
eq(found([pull(2, fork), pull(1)]), ["1", "", "", "false"], "with ours beside it, ours is found");
eq(found([pull(1, { from: REPO.toLowerCase() })]), ["1", "", "", "false"], "the repo name compares without regard to case");
eq(found([pull(1, { from: null })]), NONE, "a deleted fork (head.repo null) is not ours");
eq(found([pull(1, { from: "Example-Org/other-fork" })]), NONE, "a fork under the same owner is not ours");
eq(found([pull(1, { base: "hotfixes" })]), NONE, "a PR into another base doesn't count");
eq(found([pull(1, { head: "fix/X" })]), NONE, "the branch name is matched exactly");
eq(
	found([...Array.from({ length: 100 }, (_, i) => pull(200 + i, fork)), pull(1)]),
	["1", "", "", "false"],
	"ours is found on the second page"
);

console.log("\nmerged and closed:");
const merged = { state: "closed", merged: true, sha: SHA };
eq(found([pull(3, merged)]), ["", "3", "", "true"], "merged at the same commit");
eq(found([pull(3, { ...merged, sha: OTHER })]), NONE, "merged at another commit doesn't count");
eq(found([pull(3, { ...merged, ...fork })]), NONE, "a fork's merged PR at the same commit doesn't count");
eq(found([pull(3, { ...merged, base: "hotfixes" })]), NONE, "merged into another base doesn't count");
eq(found([pull(3, merged), pull(4)]), ["4", "3", "", "false"], "an open PR keeps the run going");
eq(found([pull(3, merged)], { HEAD_SHA: "" }), NONE, "no commit given, no merged match");
eq(
	found([pull(5, { state: "closed" }), pull(7, { state: "closed" }), pull(9, { state: "closed", ...fork })]),
	["", "", "7", "false"],
	"the newest closed, unmerged PR of ours is the one to reopen"
);

console.log("\na later push merged while the run was waiting:");
{
	const later = (state) => {
		const { outputs } = find(state);
		return [outputs.open, outputs.merged, outputs.done];
	};
	const mergedLater = pull(3, { ...merged, sha: OTHER });
	eq(later({ pulls: [mergedLater], tip: OTHER }), ["", "3", "true"], "merged at the commit the branch is on now");
	eq(later({ pulls: [mergedLater], tip: null }), ["", "", "true"], "the branch is gone");
	eq(later({ pulls: [mergedLater], tip: "3".repeat(40) }), ["", "", "false"], "the branch has moved on since the merge");
	eq(later({ pulls: [pull(4)], tip: null }), ["4", "", "false"], "an open PR keeps the run going");
}

console.log("\nthe request:");
{
	const { calls } = find({ pulls: [] }, { HEAD_BRANCH: "fix/a&b#c" });
	eq(calls[0].query.head, "Example-Org:fix/a&b#c", "head is owner:branch, encoded");
	eq(calls[0].query.base, "next", "the base is sent");
}

console.log("\nfailures:");
{
	const res = find({ pulls: [], fail: 500 });
	eq([res.code !== 0, res.outputs.open], [true, undefined], "an API failure fails the run, and is never read as no PR");
	eq(find({ pulls: [] }, { HEAD_BRANCH: "" }).code !== 0, true, "no head branch fails the run");
}

if (fs.existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "own-pulls.mjs"))) {
	const { listOwnPulls } = await import("./own-pulls.mjs");
	const realFetch = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response(JSON.stringify(Array.from({ length: 100 }, (_, i) => pull(i + 1))), {
			headers: { "content-type": "application/json" }
		});
	let threw = "";
	try {
		await listOwnPulls({ token: "t", owner: "Example-Org", repo: "example" }, { head: "fix/x" });
	} catch (error) {
		threw = error.message;
	}
	globalThis.fetch = realFetch;
	eq(/cut short/.test(threw), true, "a list that hits the page cap throws");
} else {
	eq("missing", "present", "own-pulls.mjs exists");
}

console.log("\nthe release PR head against its branch (check-release-head):");
{
	const CHECK = fileURLToPath(new URL("../steps/check-release-head/action.mjs", import.meta.url));
	const FAKE_HEAD = new URL("./fixtures/fake-head.mjs", import.meta.url).href;
	const check = (state) => {
		const sim = fake({ pulls: [pull(5, { head: "next", base: "master", sha: SHA })], ...state });
		const summary = path.join(sim.dir, "summary");
		const res = sim.node(CHECK, {
			GH_TOKEN: "tok",
			PR_NUMBER: "5",
			HEAD_CHECK_WAIT: "0",
			NODE_OPTIONS: `--import ${FAKE_HEAD}`,
			GITHUB_STEP_SUMMARY: summary
		});
		res.summary = fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "";
		res.reads = sim.calls().filter((c) => c.path.startsWith("/git/ref/")).length;
		sim.end();
		return res;
	};
	const warned = (res) => /^::warning::/m.test(res.log);
	const names = (text) => text.includes(SHA.slice(0, 9)) && text.includes(OTHER.slice(0, 9));

	const same = check({ tips: [SHA] });
	eq([same.code, warned(same), same.reads], [0, false, 1], "same commit: nothing to say");
	const behind = check({ tips: [OTHER] });
	eq([behind.code, warned(behind), behind.reads], [0, true, 7], "behind at every try: a warning, and no failure");
	eq([names(behind.log), names(behind.summary)], [true, true], "the warning and the summary name both commits");
	const caught = check({ tips: [OTHER], heads: [SHA, OTHER] });
	eq([caught.code, warned(caught), caught.reads], [0, false, 2], "caught up on the second try: nothing to say");
	const gone = check({ tips: [null] });
	eq([gone.code, warned(gone), /no longer exists/.test(gone.log)], [0, true, true], "a missing branch counts as behind");
	const flaky = check({ tips: [500, SHA] });
	eq([flaky.code, warned(flaky), flaky.reads], [0, false, 2], "an API error is a used try: read again");
	const broken = check({ tips: [500] });
	eq([broken.code, warned(broken), broken.reads], [0, true, 7], "errors on every try: a warning, and no failure");
	eq(/approved again/.test(behind.log), false, "the warning doesn't speak of approval");
}

if (failures > 0) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nown-pulls: all checks passed");
