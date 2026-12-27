// @Project: @cldmv/.github
// @Filename: /.github/workflows/cancelled-run.test.mjs
// @Date: 2026-12-27
// @Author: Shinrai
// @Last modified: 2026-12-27
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview A cancelled CI run holds its concurrency group until its last
// job has ended, so the run that replaced it stays pending that long. A job
// with `always()` still waits for a runner after the cancel; one with
// `!cancelled()` ends at once (#829). Checks that no job in the shared CI
// workflows uses `always()`, and that the jobs that report results still run
// after a failed or skipped job.
//
// The caller's Required PR Check keeps `always()` on purpose: GitHub doesn't
// evaluate the `name:` of a job it ends that way, so the commit would keep a
// cancelled check under the raw expression, which no later run replaces.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const plain = (node) => {
	if (node?.t === "map") return Object.fromEntries(node.entries.map((e) => [e.key, plain(e.val)]));
	if (node?.t === "seq") return node.items.map(plain);
	return node?.value;
};
const jobsOf = (file) => plain(parseYaml(fs.readFileSync(path.join(here, file), "utf8"))).jobs;

const files = {
	"workflow-ci.yml": jobsOf("workflow-ci.yml"),
	"reusable-build-and-test.yml": jobsOf("reusable-build-and-test.yml")
};

console.log("no job waits for a runner after a cancel:");
for (const [file, jobs] of Object.entries(files)) {
	const waiting = Object.entries(jobs).filter(([, job]) => /\balways\(\)/.test(String(job.if ?? "")));
	ok(`${file}: no job-level always()`, Object.keys(jobs).length > 0 && waiting.length === 0, waiting.map(([id]) => id).join(", "));
}

// Context paths, literals, comparisons, !, && and the status functions mean
// the same in JavaScript here.
function runs(job, context, cancelled) {
	const js = String(job.if)
		.replace(/^\$\{\{\s*|\s*\}\}$/g, "")
		.replace(/'[^']*'|\b(?:inputs|needs)(?:\.[\w-]+)+/g, (token) =>
			token.startsWith("'") ? token : JSON.stringify(token.split(".").reduce((value, key) => value?.[key], context) ?? "")
		);
	return Boolean(
		Function(
			"cancelled",
			"always",
			`return (${js});`
		)(
			() => cancelled,
			() => true
		)
	);
}

const reporters = [
	["🧩 Test Shards", files["reusable-build-and-test.yml"]["test-shards"], "build-and-test-shard"],
	["📊 CI Summary", files["workflow-ci.yml"].summary, "ci"]
];
const context = (need, result) => ({
	inputs: { run_build_and_test: true, test_shards: 4, node_project: true },
	needs: {
		"commit-gate": { outputs: { should_skip: "false" } },
		"paths-gate": { outputs: { docs_only: "false" } },
		"sync-gate": { outputs: {} },
		[need]: { result }
	}
});

console.log("the caller's Required PR Check still reports in a cancelled run:");
for (const [name, file] of [
	["ci.yml template", "../../examples/individual-repo-workflows/core-cicd/ci.yml"],
	["local-ci.yml", "local-ci.yml"]
])
	ok(`${name}: always()`, jobsOf(file)["required-check"].if === "always()");

console.log("the jobs that report results:");
for (const [name, job, need] of reporters) {
	// A single job can end as `cancelled` without the run being cancelled: a
	// job that hits its timeout does.
	for (const result of ["success", "failure", "skipped", "cancelled"])
		ok(`${name}: runs when ${need} ended as ${result}`, runs(job, context(need, result), false));
	ok(`${name}: doesn't run in a cancelled run`, !runs(job, context(need, "cancelled"), true));
}

if (failures > 0) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\n✅ Cancelled-run tests passed");
