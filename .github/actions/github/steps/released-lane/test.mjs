#!/usr/bin/env node
/**
 * @fileoverview Which lane released: the workflow-next-reset.yml step, run from
 * its own step text against a fake GitHub (and a fake `gh`).
 * Run: `node test.mjs`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pull, readOutputs, REPO } from "../../utilities/fixtures/fake-pulls.mjs";
import { parseYaml } from "../../../../workflows/yaml-subset.mjs";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

let failures = 0;
const eq = (actual, expected, label) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
	}
};

const entry = (node, key) => node?.entries?.find((e) => e.key === key)?.val;
const text = (node, key) => entry(node, key)?.value ?? "";
const workflow = parseYaml(fs.readFileSync(path.join(repoRoot, ".github/workflows/workflow-next-reset.yml"), "utf8"));
const steps = entry(entry(entry(workflow, "jobs"), "sync-branches"), "steps").items;
const lane = steps.find((step) => text(step, "id") === "lane");

const SHA = "f".repeat(40);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "released-lane-"));
const preload = path.join(scratch, "fetch.mjs");
fs.writeFileSync(
	preload,
	`import fs from "node:fs";
globalThis.fetch = async (url) => {
	const { pathname } = new URL(url);
	const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, "utf8"));
	const call = state.calls++;
	fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state));
	const answer = state.answers[Math.min(call, state.answers.length - 1)];
	if (!pathname.endsWith("/commits/${SHA}/pulls")) return new Response("{}", { status: 404 });
	if (answer.status) return new Response('{"message":"Server Error"}', { status: answer.status });
	return new Response(answer.raw ?? JSON.stringify(answer.pulls), { status: 200 });
};
`
);
const bin = path.join(scratch, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(
	path.join(bin, "gh"),
	`#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const answer = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, "utf8")).answers[0];
if (answer.status) { console.error("HTTP " + answer.status); process.exit(1); }
const input = answer.raw ?? JSON.stringify(answer.pulls);
process.stdout.write(execFileSync("jq", ["-r", args[args.indexOf("--jq") + 1]], { input }));
`,
	{ mode: 0o755 }
);

/** Run the lane step. `answers` are the API's replies in order; the last repeats. */
function run(answers, { branch = "master" } = {}) {
	const dir = fs.mkdtempSync(path.join(scratch, "run-"));
	fs.symlinkSync(repoRoot, path.join(dir, ".cldmv-own"));
	const state = path.join(dir, "state.json");
	const output = path.join(dir, "output");
	fs.writeFileSync(state, JSON.stringify({ calls: 0, answers }));
	fs.writeFileSync(output, "");
	const context = {
		"github.sha": SHA,
		"github.ref_name": branch,
		"steps.app-token.outputs.token": "tok"
	};
	const env = {
		PATH: `${bin}:${process.env.PATH}`,
		HOME: dir,
		RUNNER_TEMP: dir,
		GITHUB_REPOSITORY: REPO,
		GITHUB_OUTPUT: output,
		FAKE_STATE: state,
		NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
		LANE_RETRY_MS: "0"
	};
	for (const { key, val } of entry(lane, "env").entries) {
		env[key] = val.value.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, name) => context[name] ?? "");
	}
	const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", text(lane, "run")], {
		cwd: dir,
		env,
		encoding: "utf8"
	});
	const outputs = readOutputs(output);
	return {
		code: res.status,
		log: `${res.stdout}${res.stderr}`,
		calls: JSON.parse(fs.readFileSync(state, "utf8")).calls,
		outputs,
		result: [outputs.lane, outputs["pr-number"]]
	};
}

/** A merged pull request into `base`. */
function released(number, { head = "next", base = "master", at = "2026-01-02T00:00:00Z", defaultBranch = "master", ...rest } = {}) {
	const record = pull(number, { head, base, state: "closed", merged: true, ...rest });
	record.base.repo = { ...record.base.repo, default_branch: defaultBranch };
	return { ...record, merged_at: at };
}
const one = (...pulls) => [{ pulls }];
const none = ["hotfix", ""];

console.log("the lane of the released pull request:");
const next = run(one(released(1, { sha: "1".repeat(40) })));
eq(
	next.outputs,
	{ "lane": "other", "head-sha": "1".repeat(40), "pr-number": "1", "merged-at": "2026-01-02T00:00:00Z" },
	"next: other, with the PR's outputs"
);
eq(run(one(released(2, { head: "hotfixes" }))).result, ["hotfix", "2"], "hotfixes: hotfix");
eq(run(one(released(3, { head: "release/1.2.3" }))).result, ["other", "3"], "a release/x branch: other");
eq(run(one(released(4, { base: "main", defaultBranch: "main" })), { branch: "main" }).result, ["other", "4"], "next into main, released");
eq(
	run(one(released(5, { head: "hotfixes", base: "main", defaultBranch: "main" })), { branch: "main" }).result,
	["hotfix", "5"],
	"hotfixes into main, released"
);
const devDefault = run(one(released(20, { defaultBranch: "dev", sha: "3".repeat(40) })));
eq(
	devDefault.outputs,
	{ "lane": "other", "head-sha": "3".repeat(40), "pr-number": "20", "merged-at": "2026-01-02T00:00:00Z" },
	"dev is the default, next into master released: other, with the PR's outputs"
);
eq(run(one(released(6, { from: REPO.toUpperCase(), head: "hotfixes" }))).result, ["hotfix", "6"], "our repo name in another case");

console.log("\nonly our own merged pull requests into the released branch count:");
const other = "someone/example";
for (const [what, record] of [
	["a fork's hotfixes", released(7, { head: "hotfixes", from: other })],
	["a fork's next", released(8, { from: other })],
	["a deleted head repo", released(9, { from: null })],
	["a merge into another branch", released(10, { base: "dev" })],
	["a merge into the default branch, not the released one", released(21, { base: "dev", defaultBranch: "dev" })],
	["an unmerged PR", pull(11, { head: "next", base: "master" })]
]) {
	const res = run(one(record));
	eq([res.code, res.result, res.outputs["head-sha"], res.outputs["merged-at"]], [0, none, "", ""], `${what}: hotfix, no PR`);
}
eq(
	run(one(released(12, { head: "next", from: other, at: "2026-01-03T00:00:00Z" }), released(13, { head: "hotfixes" }))).result,
	["hotfix", "13"],
	"ours is taken beside a fork's"
);

console.log("\nseveral pull requests for one commit:");
const early = "2026-01-01T00:00:00Z";
const late = "2026-01-05T00:00:00Z";
eq(
	run(one(released(14, { head: "feat/x", at: late }), released(15, { head: "hotfixes", at: early }))).result,
	["hotfix", "15"],
	"a release PR comes before a later feature PR"
);
eq(
	run(one(released(16, { head: "hotfixes", at: early }), released(17, { at: late }))).result,
	["other", "17"],
	"of two release PRs, the one merged last"
);

console.log("\nwhen the answer is late or can't be read:");
const lateAnswer = run([{ pulls: [] }, { pulls: [] }, { pulls: [released(18)] }]);
eq([lateAnswer.result, lateAnswer.calls], [["other", "18"], 3], "a late association is waited for");
const unmergedFirst = run([{ pulls: [pull(19, { head: "next", base: "master" })] }, { pulls: [released(19)] }]);
eq(unmergedFirst.result, ["other", "19"], "a PR not yet shown as merged is waited for");
for (const [what, answer] of [
	["no PR", { pulls: [] }],
	["an API error", { status: 500 }],
	["an unreadable answer", { raw: "<html>" }],
	["an answer that isn't a list", { raw: "{}" }]
]) {
	const res = run([answer]);
	eq([res.code, res.result, res.calls], [0, none, 5], `${what}: five looks, then hotfix`);
	eq(/::warning::/.test(res.log), true, `${what}: a warning is printed`);
}
eq(/500/.test(run([{ status: 500 }]).log), true, "the warning carries the error");

console.log("\nthe script's checkout:");
const index = steps.indexOf(lane);
const own = steps.findIndex((step) => text(entry(step, "with"), "path") === ".cldmv-own");
const full = steps.findIndex((step) => /steps\/checkout-code@/.test(text(step, "uses")));
const ownWith = entry(steps[own], "with");
eq(
	[
		/^actions\/checkout@[0-9a-f]{40}/.test(text(steps[own], "uses")),
		text(ownWith, "repository"),
		text(ownWith, "ref"),
		text(ownWith, "sparse-checkout"),
		text(ownWith, "persist-credentials")
	],
	[true, "${{ job.workflow_repository }}", "${{ job.workflow_sha }}", ".github/actions", "false"],
	"pinned, from the running commit, sparse, no stored credential"
);
eq(own >= 0 && own < index && index < full, true, "used before the full checkout, which clears the folder");

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nreleased-lane: all checks passed");
