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
//
// A skipped job isn't given its matrix values either, and its `name:` is shown
// as written. A job that can be skipped therefore has no expression in its
// name; GitHub appends the matrix value to a plain name when the job runs.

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

// A job with an `if:` or `needs:` can be skipped.
const expressionNames = {
	"local-ci.yml:required-check": "the required check's name must not appear on a run that doesn't report it",
	"ci.yml:required-check": "the required check's name must not appear on a run that doesn't report it",
	"reusable-publishing.yml:pack-extras": "each matrix entry has several keys: GitHub would list all of them",
	"reusable-publishing.yml:publish-extras": "each matrix entry has several keys: GitHub would list all of them"
};
const ymlIn = (dir) =>
	fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return ymlIn(full);
		return /\.ya?ml$/.test(entry.name) ? [full] : [];
	});

console.log("a job that can be skipped has a readable name:");
const templated = [];
const shared = [];
let scanned = 0;
for (const full of [...ymlIn(here), ...ymlIn(path.join(here, "../../examples"))]) {
	// The parser has no anchors or aliases, and neither changes a job's name.
	const text = fs.readFileSync(full, "utf8").replace(/^( *[\w-]+:) +[&*][\w-]+ *$/gm, "$1");
	const jobs = plain(parseYaml(text))?.jobs ?? {};
	const named = new Map();
	for (const [id, job] of Object.entries(jobs)) {
		scanned++;
		const name = job.name ?? id;
		if (named.has(name)) shared.push(`${path.basename(full)}: ${named.get(name)} and ${id} are both ${name}`);
		named.set(name, id);
		if (("if" in job || "needs" in job) && String(job.name ?? "").includes("${{"))
			templated.push({ key: `${path.basename(full)}:${id}`, name: job.name });
	}
}
const unexpected = templated.filter(({ key }) => !(key in expressionNames));
ok(
	"no expression in the name",
	scanned > 0 && unexpected.length === 0,
	unexpected.map(({ key, name }) => `${key} ${name}`).join("\n     ")
);
// Release-merge keeps the newest check of each name, so a skipped job would
// hide a running or failed one. The onboarding run isn't on a release commit.
const sharedOnPurpose = "org-onboarding.yml: bootstrap and bootstrap-2 are both 🏗️ Bootstrap";
ok("no two jobs of a workflow share a name", shared.join("\n") === sharedOnPurpose, shared.join("\n     "));
for (const [key, reason] of Object.entries(expressionNames))
	ok(
		`${key} keeps its expression: ${reason}`,
		templated.some((job) => job.key === key)
	);

if (failures > 0) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\n✅ Cancelled-run tests passed");
