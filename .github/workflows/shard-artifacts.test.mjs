// @Project: @cldmv/.github
// @Filename: /shard-artifacts.test.mjs
// @Date: 2026-12-14
// @Author: Shinrai
// @Last modified: 2026-12-14
// @Copyright: CLDMV

// @fileoverview Shard artifacts (#711) mustn't pile up in the org's artifact
// storage: both shard uploads keep 1 day, and workflow-ci.yml's
// `shard-artifacts` job deletes them once every job that reads them has
// succeeded. This checks the retention, that the job waits on every reader,
// that its deletion patterns match exactly the names the uploads write, and
// runs its real plan step for each combination of results that matters.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parsePatterns, selectArtifacts } from "../actions/github/steps/delete-run-artifacts/_impl.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");
const workflow = fs.readFileSync(path.join(here, "workflow-ci.yml"), "utf8");
const buildAndTest = fs.readFileSync(path.join(repoRoot, ".github", "actions", "npm", "jobs", "build-and-test", "action.yml"), "utf8");
const lines = workflow.split("\n");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

// The `with:` block of the upload whose name starts as given.
function uploadBlock(text, namePrefix) {
	const at = text.indexOf(`name: ${namePrefix}`);
	if (at === -1) return null;
	const end = text.indexOf("\n\n", at);
	return text.slice(at, end === -1 ? undefined : end);
}

console.log("shard artifact retention:");
const coverageUpload = uploadBlock(workflow, "coverage-shard-${{ matrix.shard }}");
const testUpload = uploadBlock(buildAndTest, "test-shard-${{ steps.get_node_version.outputs.node-label }}-${{ inputs.shard }}");
ok("the coverage-shard upload exists", Boolean(coverageUpload));
ok("the test-shard upload exists", Boolean(testUpload));
ok("coverage shards are kept 1 day", /retention-days: 1\b/.test(coverageUpload ?? ""), coverageUpload);
ok("test shard manifests are kept 1 day", /retention-days: 1\b/.test(testUpload ?? ""), testUpload);

// The shard-artifacts job's lines.
const jobStart = lines.findIndex((l) => l === "    shard-artifacts:");
let jobEnd = lines.length;
for (let i = jobStart + 1; i < lines.length; i++) {
	if (/^ {4}[a-z][\w-]*:$/.test(lines[i])) {
		jobEnd = i;
		break;
	}
}
const job = lines.slice(jobStart, jobEnd).join("\n");

console.log("shard-artifacts job:");
ok("the job exists", jobStart !== -1);
const needs = (job.match(/needs: \[([^\]]*)\]/)?.[1] ?? "").split(",").map((s) => s.trim());
for (const reader of ["sync-gate", "paths-gate", "commit-gate", "ci", "coverage-shard", "coverage-badge", "coverage-pr-comment"]) {
	ok(`it waits for ${reader}`, needs.includes(reader), needs.join(", "));
}
const jobIf = job.match(/\n {8}if: >\n([\s\S]*?)\n {8}continue-on-error/)?.[1] ?? "";
ok("it runs whatever the readers did, but not on a cancelled run", /!cancelled\(\)/.test(jobIf) && !/always\(\)/.test(jobIf), jobIf);
ok("it runs only when sharding is on", /\(inputs\.test_shards > 1 \|\| inputs\.coverage_shards > 1\)/.test(jobIf), jobIf);
for (const gate of [
	"needs.sync-gate.outputs.is_master_sync != 'true'",
	"needs.paths-gate.outputs.docs_only != 'true'",
	"needs.paths-gate.outputs.no_node != 'true'",
	"needs.commit-gate.outputs.should_skip != 'true'"
]) {
	ok(`it skips when the gates skipped the tests (${gate})`, jobIf.includes(gate), jobIf);
}
const deleteStep = job.slice(job.indexOf("- name: Delete the shard artifacts"));
ok(
	"it deletes only with a minted App token",
	/if: .*steps\.token\.outcome == 'success' && steps\.token\.outputs\.using_app_token == 'true'/.test(deleteStep),
	deleteStep.split("\n")[1]
);
ok("a step failure can't fail the run", /continue-on-error: true/.test(job.split("steps:")[0]));
ok(
	"it asks the bot App for Actions write on this repo only",
	/permission_actions: "true"/.test(job) && /repositories: \$\{\{ github\.repository \}\}/.test(job)
);

// The patterns the plan writes select exactly the uploaded names.
const artifacts = [
	"coverage-shard-1",
	"coverage-shard-3",
	"test-shard-22-1",
	"test-shard-24-2",
	"coverage-browser-chromium",
	"coverage-final",
	"build-artifacts-22"
].map((name, id) => ({ id, name }));

// Run the real plan step with the given needs results.
const planStart = lines.findIndex((l, i) => i > jobStart && l.trim() === "- name: Decide which shard artifacts are done with");
function planScript() {
	let i = planStart;
	while (!/^\s*run:\s*\|/.test(lines[i])) i++;
	const body = [];
	let indent = -1;
	for (i++; i < jobEnd; i++) {
		if (lines[i].trim() === "") {
			body.push("");
			continue;
		}
		const lead = lines[i].match(/^(\s*)/)[1].length;
		if (indent === -1) indent = lead;
		if (lead < indent) break;
		body.push(lines[i].slice(indent));
	}
	return body.join("\n");
}
function plan(env) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shard-artifacts-"));
	try {
		const out = path.join(dir, "output");
		fs.writeFileSync(out, "");
		const r = spawnSync("bash", ["-e", "-c", planScript()], {
			env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, TEST_SHARDS: "1", COVERAGE_SHARDS: "1", ...env },
			encoding: "utf8"
		});
		if (r.status !== 0) throw new Error(`plan exited ${r.status}: ${r.stderr}`);
		const text = fs.readFileSync(out, "utf8");
		const patterns = text.match(/patterns<<SHARD_PATTERNS_EOF\n([\s\S]*?)SHARD_PATTERNS_EOF/)?.[1] ?? "";
		return selectArtifacts(artifacts, parsePatterns(patterns)).map((a) => a.name);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log("what gets deleted:");
const all = {
	TEST_SHARDS: "2",
	COVERAGE_SHARDS: "3",
	CI_RESULT: "success",
	SHARD_RESULT: "success",
	BADGE_RESULT: "success",
	PR_RESULT: "skipped"
};
let got = plan(all);
ok(
	"everything read and passed: both kinds go",
	same(got, ["coverage-shard-1", "coverage-shard-3", "test-shard-22-1", "test-shard-24-2"]),
	got.join(", ")
);
got = plan({ ...all, BADGE_RESULT: "skipped", PR_RESULT: "success" });
ok(
	"a PR run (only the PR coverage job read them): both kinds go",
	same(got, ["coverage-shard-1", "coverage-shard-3", "test-shard-22-1", "test-shard-24-2"]),
	got.join(", ")
);
got = plan({ ...all, CI_RESULT: "failure" });
ok("a failed test shard or check keeps the test manifests", same(got, ["coverage-shard-1", "coverage-shard-3"]), got.join(", "));
got = plan({ ...all, CI_RESULT: "skipped" });
ok("a skipped ci job keeps the test manifests", same(got, ["coverage-shard-1", "coverage-shard-3"]), got.join(", "));
got = plan({ ...all, CI_RESULT: "cancelled" });
ok("a cancelled ci job keeps the test manifests", same(got, ["coverage-shard-1", "coverage-shard-3"]), got.join(", "));
got = plan({ ...all, PR_RESULT: "failure" });
ok(
	"a failed PR coverage merge keeps the coverage shards even when the badge merge passed",
	same(got, ["test-shard-22-1", "test-shard-24-2"]),
	got.join(", ")
);
got = plan({ ...all, BADGE_RESULT: "failure" });
ok("a failed coverage merge keeps the coverage shards", same(got, ["test-shard-22-1", "test-shard-24-2"]), got.join(", "));
got = plan({ ...all, PR_RESULT: "cancelled" });
ok("a cancelled reader keeps the coverage shards", same(got, ["test-shard-22-1", "test-shard-24-2"]), got.join(", "));
got = plan({ ...all, SHARD_RESULT: "failure" });
ok("a failed coverage shard keeps the coverage shards", same(got, ["test-shard-22-1", "test-shard-24-2"]), got.join(", "));
got = plan({ ...all, BADGE_RESULT: "skipped", PR_RESULT: "skipped" });
ok("coverage shards nobody read are kept", same(got, ["test-shard-22-1", "test-shard-24-2"]), got.join(", "));
got = plan({ ...all, TEST_SHARDS: "1" });
ok("unsharded tests: only coverage shards go", same(got, ["coverage-shard-1", "coverage-shard-3"]), got.join(", "));
got = plan({ ...all, COVERAGE_SHARDS: "1" });
ok("unsharded coverage: only test manifests go", same(got, ["test-shard-22-1", "test-shard-24-2"]), got.join(", "));
ok("browser coverage, the coverage report and build artifacts are never selected", !plan(all).some((n) => /browser|final|build/.test(n)));

if (failures) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nall checks passed");
