// @Project: @cldmv/.github
// @Filename: /python-test-gating.test.mjs
// @Date: 2026-12-11
// @Author: Shinrai
// @Last modified: 2026-12-11
// @Copyright: CLDMV

// @fileoverview The opt-in Python Tests job in workflow-ci.yml (#688) has to
// run with `node_project: false`, and its failure has to reach the caller's
// `✅ Required PR Check`. That check passes on `no_node=true` before it looks
// at the CI result, so the reusable must report `no_node=false` whenever a
// Python command is set. This evaluates the real output and `if:` expressions,
// then runs the mirror script from the caller template with the result.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");
const workflow = fs.readFileSync(path.join(here, "workflow-ci.yml"), "utf8");
const template = fs.readFileSync(path.join(repoRoot, "examples", "individual-repo-workflows", "core-cicd", "ci.yml"), "utf8");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

// Evaluate a GitHub expression that only uses context paths, string literals,
// ==, !=, !, &&, || and cancelled(). Those mean the same in JavaScript for
// string operands, so only the context paths need rewriting.
function evaluate(expression, context) {
	const js = expression.replace(/'[^']*'|\b(?:inputs|needs|jobs)(?:\.[\w-]+)+/g, (token) =>
		token.startsWith("'") ? token : JSON.stringify(token.split(".").reduce((value, key) => value?.[key], context) ?? "")
	);
	return Function("cancelled", `return (${js});`)(() => false);
}

function block(text, key, indent) {
	const lines = text.split("\n");
	const pad = " ".repeat(indent);
	const start = lines.indexOf(`${pad}${key}:`);
	if (start === -1) return "";
	const length = lines.slice(start + 1).findIndex((line) => line !== "" && !line.startsWith(`${pad} `));
	return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join("\n");
}

// The folded no_node expression lives in the required-check rollup job
// (#723); the workflow-level output only forwards it.
const noNodeValue = block(workflow, "required-check", 4).match(/^\s+no_node: \$\{\{ (.*) \}\}$/m)?.[1];
const pythonJob = block(workflow, "python-test", 4);
const ciJob = block(workflow, "ci", 4);
const jobIf = (job) => job.match(/^ {8}if: \|\n((?: {12}.*\n)+)/m)?.[1];
const mirror = template
	.slice(template.indexOf("- name: Mirror reusable result"))
	.match(/run: \|\n((?: {16}.*\n?|\n)+)/)?.[1]
	.replace(/^ {16}/gm, "");

ok(
	"the no_node output, both job conditions and the mirror script were found",
	Boolean(noNodeValue && jobIf(pythonJob) && jobIf(ciJob) && mirror)
);

const noNode = ({ command = "", nodeProject = true, subjectsOk = "true", testSkip = "false", failedLeg = "" }) =>
	evaluate(noNodeValue, {
		inputs: { python_test_command: command, node_project: nodeProject },
		needs: {
			"commit-subjects": { result: failedLeg === "commit-subjects" ? "failure" : "success", outputs: { ok: subjectsOk } },
			ci: { result: failedLeg === "ci" ? "failure" : "success" },
			"type-check": { result: failedLeg === "type-check" ? "failure" : "success" },
			"lint-format": { result: failedLeg === "lint-format" ? "failure" : "success" },
			summary: { result: failedLeg === "summary" ? "failure" : "success" },
			"sync-gate": { result: "success", outputs: { is_master_sync: "" } },
			"paths-gate": { result: "success", outputs: { no_node: String(!nodeProject), test_skip: testSkip } },
			"commit-gate": { result: "success", outputs: { should_skip: "false" } }
		}
	});
const runs = (job, { command = "", nodeProject = true, docsOnly = "false", masterSync = "", bump = "false" }) =>
	evaluate(jobIf(job), {
		inputs: { python_test_command: command },
		needs: {
			"commit-gate": { outputs: { should_skip: bump } },
			"paths-gate": { outputs: { docs_only: docsOnly, no_node: String(!nodeProject) } },
			"sync-gate": { outputs: { is_master_sync: masterSync } }
		}
	});
const requiredCheck = (env) =>
	spawnSync("bash", ["-e", "-c", mirror], {
		env: { PATH: process.env.PATH, OWNS_STATUS: "true", OWNER_RESULT: "success", IS_MASTER_SYNC: "", DOCS_ONLY: "false", ...env }
	}).status;

const command = "python3 -m unittest";

console.log("when the job runs:");
ok("no command: skipped", runs(pythonJob, {}) === false);
ok("command set: runs", runs(pythonJob, { command }) === true);
ok("command set, node_project false: Python runs", runs(pythonJob, { command, nodeProject: false }) === true);
ok("command set, node_project false: the Node matrix still skips", runs(ciJob, { command, nodeProject: false }) === false);
ok("docs-only change: skipped", runs(pythonJob, { command, docsOnly: "true" }) === false);
ok("master sync: skipped", runs(pythonJob, { command, masterSync: "true" }) === false);
ok("bump commit: skipped", runs(pythonJob, { command, bump: "true" }) === false);

console.log("no_node output:");
ok("Node repo: false", noNode({}) === "false");
ok("node_project false, no command: true (unchanged)", noNode({ nodeProject: false }) === "true");
ok("node_project false, bad commit subject: false (unchanged)", noNode({ nodeProject: false, subjectsOk: "false" }) === "false");
ok("node_project false, command set: false", noNode({ nodeProject: false, command }) === "false");
ok("test-skipped change: true (the matrix is skipped by design, #723)", noNode({ testSkip: "true" }) === "true");
ok("test-skipped change with a python command: true (the python job skips too)", noNode({ command, testSkip: "true" }) === "true");
ok("command set on a tested change: false (unchanged)", noNode({ command }) === "false");
ok(
	"test-skipped change with a failed type check: false (a failed leg red-lights every mirror)",
	noNode({ testSkip: "true", failedLeg: "type-check" }) === "false"
);
ok("test-skipped change with a failed ci leg: false", noNode({ testSkip: "true", failedLeg: "ci" }) === "false");
ok("test-skipped change with a failed summary job: false", noNode({ testSkip: "true", failedLeg: "summary" }) === "false");

console.log("Required PR Check in the caller template:");
const NO_NODE = noNode({ nodeProject: false, command });
ok("failing Python tests fail it", requiredCheck({ NO_NODE, CI_RESULT: "failure" }) === 1);
ok("passing Python tests pass it", requiredCheck({ NO_NODE, CI_RESULT: "success" }) === 0);
ok("a docs-only change passes it", requiredCheck({ NO_NODE, DOCS_ONLY: "true", CI_RESULT: "success" }) === 0);
ok("no Node and no Python still passes it", requiredCheck({ NO_NODE: noNode({ nodeProject: false }), CI_RESULT: "success" }) === 0);

if (failures) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\n✅ python-test gating checks passed");
