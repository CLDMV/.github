// @Project: @cldmv/.github
// @Filename: /.github/actions/common/common/core.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview `exec()` refuses a multi-line command on Windows, where cmd.exe
// would run only its first line (#799). Checks the rule, what `exec()` does
// with it on a stubbed platform, how the actions report it, and that the extra
// OS jobs in workflow-ci.yml run their commands through it.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exec, getInputFromFile, refuseMultiline } from "./core.mjs";
import { installCommand } from "../../npm/utilities/detect-package-manager/resolve.mjs";
import { parseYaml } from "../../../workflows/yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const actions = path.resolve(here, "..", "..");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};
const thrown = (run) => {
	try {
		run();
	} catch (error) {
		return error;
	}
	return null;
};

console.log("the rule:");
for (const cmd of ["npm run a\nnpm test", "npm run a\r\nnpm test\r\n", "\r\nnpm test"]) {
	const error = thrown(() => refuseMultiline(cmd, "win32"));
	ok(
		`win32 refuses ${JSON.stringify(cmd)}, saying why and what to do`,
		error?.code === "ERR_MULTILINE_COMMAND" &&
			error.message.includes("first line") &&
			error.message.includes("&&") &&
			!error.message.includes("\n"),
		error?.message
	);
}
for (const cmd of ["npm test", "npm test\n", "npm test\r\n\n", "npm run a && npm test"])
	ok(`win32 accepts ${JSON.stringify(cmd)}`, !thrown(() => refuseMultiline(cmd, "win32")));
for (const platform of ["linux", "darwin"]) ok(`${platform} accepts several lines`, !thrown(() => refuseMultiline("a\nb", platform)));
for (const pm of ["npm", "pnpm", "yarn"])
	for (const frozen of [true, false])
		ok(
			`the ${pm} ${frozen ? "frozen " : ""}install command is one line`,
			!thrown(() => refuseMultiline(installCommand(pm, frozen), "win32"))
		);

console.log("exec:");
const base = fs.mkdtempSync(path.join(os.tmpdir(), "core-exec-"));
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const onPlatform = (value, run) => {
	Object.defineProperty(process, "platform", { ...platform, value });
	try {
		return thrown(run);
	} finally {
		Object.defineProperty(process, "platform", platform);
	}
};
try {
	const mark = path.join(base, "ran");
	const twoLines = `echo one >> "${mark}"\necho two >> "${mark}"`;
	const refused = onPlatform("win32", () => exec(twoLines));
	ok("on win32 it throws before running anything", refused?.code === "ERR_MULTILINE_COMMAND" && !fs.existsSync(mark), refused?.message);
	for (const value of ["linux", "darwin"]) {
		fs.rmSync(mark, { force: true });
		const error = onPlatform(value, () => exec(twoLines));
		ok(`on ${value} it runs every line`, !error && fs.readFileSync(mark, "utf8") === "one\ntwo\n", error?.message);
	}

	console.log("the actions report it:");
	const win32 = 'data:text/javascript,Object.defineProperty(process,"platform",{value:"win32"})';
	for (const [action, input] of [
		["run-tests", "INPUT_TEST-COMMAND"],
		["build-project", "INPUT_BUILD-COMMAND"]
	]) {
		const run = spawnSync(process.execPath, ["--import", win32, path.join(actions, "common", "steps", action, "action.mjs")], {
			cwd: base,
			encoding: "utf8",
			env: { PATH: process.env.PATH, "INPUT_PACKAGE-MANAGER": "npm", [input]: "echo one\necho two" }
		});
		ok(
			`${action} fails the step with the reason as an ::error::`,
			run.status === 1 && /^::error::Multi-line command refused: .*&&\.$/m.test(run.stderr) && !/^(one|two)$/m.test(run.stdout),
			`status ${run.status}: ${run.stderr}`
		);
	}
} finally {
	fs.rmSync(base, { recursive: true, force: true });
}

console.log("the extra OS jobs run their commands through it:");
const plain = (node) => {
	if (node?.t === "map") return Object.fromEntries(node.entries.map((e) => [e.key, plain(e.val)]));
	if (node?.t === "seq") return node.items.map(plain);
	return node?.value;
};
const yaml = (...parts) => plain(parseYaml(fs.readFileSync(path.join(actions, ...parts), "utf8")));
const uses = (steps, action) => steps.filter((s) => s.uses?.includes(`/actions/${action}@`));
const jobs = yaml("..", "workflows", "workflow-ci.yml").jobs;
const composite = yaml("npm", "jobs", "build-and-test", "action.yml").runs.steps;
ok("extra_build_os goes through build-and-test", uses(jobs["extra-os"].steps, "npm/jobs/build-and-test").length === 1);
ok(
	"build-and-test runs its build and both test runs through the actions",
	uses(composite, "common/steps/build-project").some((s) => s.with["build-command"] === "${{ inputs.build-command }}") &&
		uses(composite, "common/steps/run-tests").length === 2
);
ok("extra_test_os goes through run-tests", uses(jobs["extra-test"].steps, "common/steps/run-tests").length === 1);
for (const [action, variable] of [
	["run-tests", "testCommand"],
	["build-project", "buildCommand"]
]) {
	const source = fs.readFileSync(path.join(actions, "common", "steps", action, "action.mjs"), "utf8");
	ok(
		`${action} runs its command with exec from core`,
		/import \{[^}]*\bexec\b[^}]*\} from "\.\.\/\.\.\/\.\.\/common\/common\/core\.mjs"/.test(source) && source.includes(`exec(${variable}`)
	);
}

console.log("getInputFromFile — the file-vs-inline input precedence (#840):");
{
	// A body-sized input travels as a `<name>-file` path instead; this helper
	// is the one place that decides between the two. Exercise it against a
	// real temp file, with the INPUT_ env vars saved and restored.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "core-input-file-"));
	const bodyFile = path.join(dir, "body.md");
	fs.writeFileSync(bodyFile, "## 🚀 What's Changed\n\n- fix: something (abc1234)\n");
	const saved = { "INPUT_BODY-FILE": process.env["INPUT_BODY-FILE"], "INPUT_BODY-CONTENT": process.env["INPUT_BODY-CONTENT"] };
	try {
		delete process.env["INPUT_BODY-CONTENT"];
		process.env["INPUT_BODY-FILE"] = bodyFile;
		ok(getInputFromFile("body-file", "body-content") === fs.readFileSync(bodyFile, "utf8"), "file input wins and returns the file content");

		delete process.env["INPUT_BODY-FILE"];
		process.env["INPUT_BODY-CONTENT"] = "inline body";
		ok(getInputFromFile("body-file", "body-content") === "inline body", "falls back to the inline input when no file is given");

		delete process.env["INPUT_BODY-FILE"];
		delete process.env["INPUT_BODY-CONTENT"];
		ok(getInputFromFile("body-file", "body-content") === "", "both empty → default");
		ok(
			thrown(() => getInputFromFile("body-file", "body-content", { required: true }))?.message ===
				"Input 'body-content' is required and was not provided",
			"both empty + required → the inline input's required error"
		);
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

if (failures) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\n✅ core checks passed");
