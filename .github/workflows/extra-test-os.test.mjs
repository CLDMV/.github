// @Project: @cldmv/.github
// @Filename: /.github/workflows/extra-test-os.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview The opt-in 🧱 Prebuild and 🧪 Test (<os>) jobs in
// workflow-ci.yml (#798). Runs the real pack and unpack scripts from the YAML
// in a temp folder, evaluates the real job conditions and the summary's
// run-failed expression, and checks the wiring.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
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
const workflow = plain(parseYaml(fs.readFileSync(path.join(here, "workflow-ci.yml"), "utf8")));
const inputs = workflow.on.workflow_call.inputs;
const { prebuild, "extra-test": extraTest, "extra-os": extraOs, summary } = workflow.jobs;
const step = (job, name) => job?.steps.find((s) => s.name === name) ?? {};

// GitHub expressions built from context paths, string literals, ==, !=, !, &&,
// || and cancelled() mean the same in JavaScript for string operands.
function evaluate(expression, context) {
	const js = expression
		.replace(/^\$\{\{\s*|\s*\}\}$/g, "")
		.replace(/'[^']*'|\b(?:inputs|needs)(?:\.[\w-]+)+/g, (token) =>
			token.startsWith("'") ? token : JSON.stringify(token.split(".").reduce((value, key) => value?.[key], context) ?? "")
		);
	return Function(
		"cancelled",
		"fromJSON",
		`return (${js});`
	)(
		() => context.cancelled === true,
		(value) => JSON.parse(String(value))
	);
}

console.log("defaults are off:");
for (const [name, fallback] of [
	["prebuild_command", ""],
	["prebuild_paths", ""],
	["extra_test_os", "[]"],
	["extra_test_command", ""]
]) {
	const input = inputs[name];
	ok(
		`${name} is an optional string, default ${JSON.stringify(fallback)}`,
		String(input?.required) === "false" && input.type === "string" && (input.default ?? "").replace(/^"|"$/g, "") === fallback,
		JSON.stringify(input?.default)
	);
}

const context = ({
	command = "",
	testOs = "[]",
	docsOnly = "false",
	noNode = "false",
	sync = "",
	bump = "false",
	result = "skipped",
	cancelled = false
}) => ({
	cancelled,
	inputs: { prebuild_command: command, extra_test_os: testOs },
	needs: {
		"commit-gate": { outputs: { should_skip: bump } },
		"paths-gate": { outputs: { docs_only: docsOnly, no_node: noNode } },
		"sync-gate": { outputs: { is_master_sync: sync } },
		prebuild: { result }
	}
});
const runs = (job, options) => Boolean(evaluate(job.if, context(options)));
const testOs = '["windows-latest"]';
const command = "npm run build:wasm";

console.log("when the jobs run:");
ok("defaults: no prebuild", !runs(prebuild, {}));
ok("defaults: no test job", !runs(extraTest, {}));
ok("extra_test_os empty string: no test job", !runs(extraTest, { testOs: "" }));
ok("prebuild_command set with a test OS: prebuild runs", runs(prebuild, { command, testOs }));
ok("prebuild_command without a test OS: no prebuild", !runs(prebuild, { command }));
ok("prebuild_command with an empty test OS string: no prebuild", !runs(prebuild, { command, testOs: "" }));
ok("test OS without a prebuild: test job runs", runs(extraTest, { testOs }));
ok("prebuild succeeded: test job runs", runs(extraTest, { testOs, command, result: "success" }));
for (const result of ["failure", "cancelled", "skipped"])
	ok(`wanted prebuild ${result}: no test job`, !runs(extraTest, { testOs, command, result }));
for (const result of ["failure", "cancelled"])
	ok(`no prebuild_command but prebuild ${result}: no test job`, !runs(extraTest, { testOs, result }));
for (const [label, gate] of [
	["docs-only", { docsOnly: "true" }],
	["no Node project or test-skip", { noNode: "true" }],
	["master sync", { sync: "true" }],
	["bump commit", { bump: "true" }],
	["cancelled run", { cancelled: true }]
]) {
	ok(`${label}: no prebuild`, !runs(prebuild, { command, testOs, ...gate }));
	ok(`${label}: no test job`, !runs(extraTest, { testOs, ...gate }));
}

console.log("wiring:");
ok("job names", prebuild.name.includes("🧱 Prebuild") && extraTest.name.includes("🧪 Test (${{ matrix.os }})"));
ok("prebuild needs the gates", prebuild.needs.replace(/\s/g, "") === extraOs.needs.replace(/\s/g, ""));
ok(
	"test job needs the gates and prebuild, not the matrix",
	extraTest.needs.replace(/\s/g, "") === "[sync-gate,paths-gate,commit-gate,prebuild]"
);
ok("fail-fast is off", String(extraTest.strategy["fail-fast"]) === "false");
ok(
	"one job per label, and the matrix stays valid when the input is empty",
	extraTest.strategy.matrix.os ===
		"${{ fromJson(inputs.extra_test_os != '' && inputs.extra_test_os != '[]' && inputs.extra_test_os || '[\"ubuntu-latest\"]') }}" &&
		extraTest["runs-on"] === "${{ matrix.os }}",
	extraTest.strategy.matrix.os
);
ok("prebuild uses the normal runner expression", prebuild["runs-on"] === summary["runs-on"]);
for (const [name, job] of [
	["prebuild", prebuild],
	["extra-test", extraTest]
]) {
	ok(`${name}: contents: read only`, JSON.stringify(job.permissions) === '{"contents":"read"}');
	ok(`${name}: checkout keeps no credential`, /false/.test(step(job, "Checkout code").with?.["persist-credentials"]));
	ok(`${name}: Node is the latest LTS`, /^"?lts\/\*"?$/.test(step(job, "Setup Node.js").with?.["node-version"]));
	ok(
		`${name}: frozen install, with the repo's opt-out`,
		step(job, "Install dependencies").env?.CLDMV_SKIP_FROZEN_LOCKFILE === "${{ vars.CLDMV_SKIP_FROZEN_LOCKFILE }}"
	);
	ok(`${name}: plain install without workspace_repo`, step(job, "Install dependencies").if === "inputs.workspace_repo == ''");
	ok(
		`${name}: umbrella install only with workspace_repo`,
		step(job, "Install dependencies (umbrella workspace)").if === "inputs.workspace_repo != ''"
	);
	ok(
		`${name}: run steps use bash`,
		job.steps.filter((s) => s.run).every((s) => s.shell === "bash")
	);
	ok(
		`${name}: no input is written into a script`,
		job.steps.every((s) => !s.run?.includes("${{"))
	);
}
const testSteps = extraTest.steps.map((s) => s.uses ?? s.name).join("\n");
ok(
	"test job builds, packs and uploads nothing",
	!/build-project|build-and-test|build-cache|upload-artifact|create-package/.test(testSteps)
);
ok(
	"test command falls back to test_command and runs like it",
	step(extraTest, "Run tests").uses?.includes("/run-tests@") &&
		step(extraTest, "Run tests").with["test-command"] ===
			"${{ inputs.extra_test_command != '' && inputs.extra_test_command || inputs.test_command }}"
);
ok("test_environment is forwarded", step(extraTest, "Run tests").with.environment === "${{ inputs.test_environment }}");
ok("Prebuild runs prebuild_command", step(prebuild, "Prebuild").with["build-command"] === "${{ inputs.prebuild_command }}");
const order = extraTest.steps.map((s) => s.name);
ok(
	"install, download, unpack, test, in that order",
	["Install dependencies", "Download the prebuilt files", "Unpack the prebuilt files", "Run tests"]
		.map((name) => order.indexOf(name))
		.every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]))
);
for (const name of ["Download the prebuilt files", "Unpack the prebuilt files"])
	ok(`${name}: only with a prebuild`, step(extraTest, name).if === "inputs.prebuild_command != ''");
const upload = step(prebuild, "Upload the prebuilt files").with ?? {};
ok("one-day artifact, fails when empty", String(upload["retention-days"]) === "1" && upload["if-no-files-found"] === "error");
ok("the tar is what gets uploaded", upload.path === "${{ runner.temp }}/cldmv-prebuild/prebuild.tar", upload.path);
ok("it lands where the unpack step reads it", step(extraTest, "Download the prebuilt files").with.path === ".cldmv-prebuild");
ok(
	"upload and download use the packed name",
	upload.name === "${{ steps.pack.outputs.artifact }}" &&
		prebuild.outputs.artifact === upload.name &&
		step(extraTest, "Download the prebuilt files").with["artifact-name"] === "${{ needs.prebuild.outputs.artifact }}"
);
const cache = step(prebuild, "Restore build cache").with ?? {};
ok(
	"the build cache is restored and saved around the command",
	cache.paths === "${{ inputs.build_cache_paths }}" &&
		cache["key-files"] === "${{ inputs.build_cache_key_files }}" &&
		cache["build-command"] === "${{ inputs.prebuild_command }}" &&
		step(prebuild, "Save build cache").if === "steps.build-cache.outputs.save == 'true'"
);
const saved = step(prebuild, "Save build cache").with ?? {};
ok(
	"the cache is saved under the restored key",
	saved.mode === "save" && saved.key === "${{ steps.build-cache.outputs.key }}" && saved.paths === cache.paths
);

console.log("failures reach the summary and the run:");
const needs = summary.needs.replace(/[[\]\s]/g, "").split(",");
ok("summary needs both jobs", needs.includes("prebuild") && needs.includes("extra-test"));
const runFailed = step(summary, "Generate CI Summary").with["run-failed"];
const failed = (overrides) =>
	evaluate(runFailed, { needs: { ...Object.fromEntries(needs.map((n) => [n, { result: "skipped" }])), ...overrides } });
ok("both skipped (defaults) doesn't fail the run", failed({}) === "false");
ok("both passing doesn't fail the run", failed({ prebuild: { result: "success" }, "extra-test": { result: "success" } }) === "false");
for (const job of ["prebuild", "extra-test"])
	for (const result of ["failure", "cancelled"]) ok(`${job} ${result} fails the run`, failed({ [job]: { result } }) === "true");

console.log("time limits:");
const limit = inputs.extra_test_timeout_minutes;
ok(
	"extra_test_timeout_minutes is an optional number, default 60",
	String(limit?.required) === "false" && limit.type === "number" && String(limit.default) === "60"
);
for (const [name, job] of [
	["prebuild", prebuild],
	["extra-test", extraTest]
]) {
	const minutes = (value) => job["timeout-minutes"] && evaluate(job["timeout-minutes"], { inputs: { extra_test_timeout_minutes: value } });
	for (const [value, expected] of [
		[60, 60],
		[15, 15],
		["30", 30],
		["", 60],
		[undefined, 60],
		[0, 60]
	])
		ok(`${name}: ${JSON.stringify(value)} gives ${expected} minutes`, minutes(value) === expected, String(minutes(value)));
}

// A timed-out job ends as cancelled or failure while the run goes on. The
// summary's run-failed is covered above; this is the caller's Required PR Check.
const template = fs.readFileSync(path.join(here, "..", "..", "examples", "individual-repo-workflows", "core-cicd", "ci.yml"), "utf8");
const mirror = template
	.slice(template.indexOf("- name: Mirror reusable result"))
	.match(/run: \|\n((?: {16}.*\n?|\n)+)/)?.[1]
	.replace(/^ {16}/gm, "");
const requiredCheck = (CI_RESULT) =>
	spawnSync("bash", ["-e", "-c", mirror ?? "exit 99"], {
		env: { PATH: process.env.PATH, OWNS_STATUS: "true", OWNER_RESULT: "success", CI_RESULT }
	}).status;
ok("the Required PR Check passes a successful run", requiredCheck("success") === 0);
for (const result of ["failure", "cancelled"]) ok(`the Required PR Check fails a ${result} run`, requiredCheck(result) === 1);

console.log("multi-line commands on Windows:");
const guard = step(extraTest, "Refuse a multi-line command on Windows");
ok("the guard reads the command the tests run", guard.env?.CMD === step(extraTest, "Run tests").with["test-command"]);
ok("the guard comes before the tests", order.indexOf(guard.name) >= 0 && order.indexOf(guard.name) < order.indexOf("Run tests"));
const guarded = (CMD, RUNNER_OS = "Windows") =>
	spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", guard.run ?? "exit 99"], {
		encoding: "utf8",
		env: { PATH: process.env.PATH, CMD, RUNNER_OS }
	});
for (const multi of ["npm run a\nnpm run b", "npm run a\r\nnpm run b\r\n"]) {
	const run = guarded(multi);
	ok(
		`Windows refuses ${JSON.stringify(multi)}`,
		run.status === 1 && run.stderr.includes("::error title=Multi-line test command::") && run.stderr.includes("extra_test_command"),
		run.stderr
	);
}
for (const single of ["npm test", "npm test\n", "npm test\r\n\n", "npm run a && npm run b"])
	ok(`Windows accepts ${JSON.stringify(single)}`, guarded(single).status === 0);
for (const other of ["Linux", "macOS"]) ok(`${other} accepts several lines`, guarded("npm run a\nnpm run b", other).status === 0);

console.log("pack and unpack:");
const pack = step(prebuild, "Pack prebuild_paths").run;
const unpack = step(extraTest, "Unpack the prebuilt files").run;
const base = fs.mkdtempSync(path.join(os.tmpdir(), "extra-test-os-"));
let count = 0;
const write = (root, file, content = file) => {
	fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
	fs.writeFileSync(path.join(root, file), content);
};
const bash = (script, cwd, env = {}) =>
	spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
		cwd,
		encoding: "utf8",
		env: { PATH: process.env.PATH, ...env }
	});
function packed(paths, arrange = () => {}) {
	const dir = path.join(base, String(count++));
	const workspace = path.join(dir, "work space");
	const temp = path.join(dir, "temp");
	const output = path.join(dir, "output");
	fs.mkdirSync(workspace, { recursive: true });
	fs.mkdirSync(temp);
	write(dir, "outside.txt");
	write(workspace, ".cache/build/nested/lib.wasm");
	write(workspace, ".cache/build/.hidden");
	write(workspace, "a folder/a file.txt");
	write(workspace, "-dash.txt");
	write(workspace, "not-listed.txt");
	arrange(workspace, dir);
	const run = bash(pack, workspace, { PREBUILD_PATHS: paths, RUNNER_TEMP: temp, GITHUB_OUTPUT: output });
	return {
		...run,
		tar: path.join(temp, "cldmv-prebuild", "prebuild.tar"),
		output: fs.existsSync(output) ? fs.readFileSync(output, "utf8") : ""
	};
}

try {
	const good = packed("  .cache/build/ \r\n\n./a folder/a file.txt\n-dash.txt", (w) =>
		fs.linkSync(path.join(w, ".cache/build/.hidden"), path.join(w, ".cache/build/hard"))
	);
	ok("packs nested, hidden, spaced and dash-led paths", good.status === 0, good.stderr);
	const target = path.join(base, "target");
	write(target, ".cldmv-prebuild/.keep", "");
	if (good.status === 0) fs.copyFileSync(good.tar, path.join(target, ".cldmv-prebuild", "prebuild.tar"));
	const restored = bash(unpack, target);
	ok("unpacks", restored.status === 0, restored.stderr);
	ok("says which tar it used", /^\/\S*tar\ntar .*\d/.test(restored.stdout), restored.stdout);
	const read = (file) => (fs.existsSync(path.join(target, file)) ? fs.readFileSync(path.join(target, file), "utf8") : null);
	for (const file of [".cache/build/nested/lib.wasm", ".cache/build/.hidden", "a folder/a file.txt", "-dash.txt"])
		ok(`${file} is back at the same path`, read(file) === file);
	ok("a hard link comes back as a file with the same content", read(".cache/build/hard") === ".cache/build/.hidden");
	ok("unlisted files stay out", read("not-listed.txt") === null);
	ok("the download folder is removed", !fs.existsSync(path.join(target, ".cldmv-prebuild")));
	const listed = spawnSync("tar", ["-tvf", good.tar || ""], { encoding: "utf8" }).stdout;
	ok("the tar holds no links", listed !== "" && !/^[lh]/m.test(listed), listed);
	const second = packed(".cache/build");
	ok(
		"each run gets its own artifact name",
		/^artifact=prebuild-files-[0-9a-f-]{36}\n$/.test(good.output) && good.output !== second.output,
		good.output
	);

	const refused = (label, paths, message, arrange) => {
		const run = packed(paths, arrange);
		ok(
			label,
			run.status === 1 && run.stderr.includes("::error title=prebuild_paths::") && run.stderr.includes(message) && !fs.existsSync(run.tar),
			`status ${run.status}: ${run.stderr}`
		);
	};
	const link = (from, to) => (w) => fs.symlinkSync(from, path.join(w, to));
	refused("empty list", "", "is empty");
	refused("only blank lines", "\n   \n", "is empty");
	refused("missing path", ".cache/build\nnope", "'nope' does not exist");
	refused("glob is literal", ".cache/*", "does not exist");
	refused("'..' segment", "a folder/../not-listed.txt", "must not contain '..'");
	refused("'..' out of the workspace", "../outside.txt", "must not contain '..'");
	refused("absolute path", "/etc/hostname", "must be a relative path");
	refused("drive letter", "C:/x", "must be a relative path");
	refused("backslash", ".cache\\build", "must be a relative path");
	refused("the workspace itself", ".", "inside the workspace");
	refused("symlink out of the workspace", "out", "inside the workspace", link("../outside.txt", "out"));
	refused("symlink inside the workspace", "alias", "goes through a symlink", link("not-listed.txt", "alias"));
	refused("symlinked parent", "alias/build", "goes through a symlink", link(".cache", "alias"));
	refused("symlink under a listed folder", ".cache/build", "'.cache/build/so' is a symlink", link(".hidden", ".cache/build/so"));
	refused("dangling symlink under a listed folder", ".cache/build", "is a symlink", link("gone", ".cache/build/so"));
} finally {
	fs.rmSync(base, { recursive: true, force: true });
}

if (failures) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\n✅ extra-test-os checks passed");
