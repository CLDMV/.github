// @Project: @cldmv/.github
// @Filename: /scripts/test-chain.test.mjs
// @Date: 2026-12-22
// @Author: Shinrai
// @Last modified: 2026-12-22
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview Every test file in this repo is in package.json's `test`
// chain, and local-ci.yml runs that chain in the required check. A test file
// nobody listed would otherwise never run, without any sign of it.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const isTest = (name) => /(?:^|[.-])(?:tests?|spec|e2e)\.(?:[cm]?[jt]s|sh|py)$/.test(name);
const SKIP = new Set(["node_modules", "tmp", ".git", ".archive"]);

function* testFiles(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (SKIP.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) yield* testFiles(full);
		else if (isTest(entry.name)) yield path.relative(root, full).split(path.sep).join("/");
	}
}

/** What's wrong between the test files on disk and the chain that runs them. */
function problems(files, chain) {
	const commands = chain.split(" && ").map((command) => command.trim());
	const listed = commands.map((command) => command.match(/^(?:node|bash) (\S+)$/)?.[1]);
	return {
		missing: files.filter((file) => !listed.includes(file)),
		absent: listed.filter((file) => file && !files.includes(file)),
		// `a || true`, `a; b`, flags: anything that could hide a failure.
		unreadable: commands.filter((command, i) => !listed[i])
	};
}
const clean = (found) => Object.values(found).every((list) => list.length === 0);

console.log("fixtures:");
ok("a complete chain passes", clean(problems(["a/test.mjs", "b.test.mjs"], "node a/test.mjs && node b.test.mjs")));
ok("an unlisted test file is reported", problems(["a/test.mjs", "b.test.mjs"], "node a/test.mjs").missing.join() === "b.test.mjs");
ok("a listed file that doesn't exist is reported", problems([], "node a/test.mjs").absent.join() === "a/test.mjs");
ok("a command that could hide a failure is reported", problems(["a/test.mjs"], "node a/test.mjs || true").unreadable.length === 1);
for (const name of [
	"test.mjs",
	"x.test.mjs",
	"test.sh",
	"e2e.mjs",
	"x.e2e.mjs",
	"x-test.mjs",
	"x.spec.mjs",
	"x.test.mts",
	"tests.mjs",
	"x.test.py"
])
	ok(`${name} counts as a test file`, isTest(name));
for (const name of ["action.mjs", "latest.mjs", "test-chain.mjs", "test.md"]) ok(`${name} doesn't`, !isTest(name));

console.log("\nthis repo:");
const { scripts } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const files = [...testFiles(root)];
const found = problems(files, scripts.test);
ok(
	`all ${files.length} test files are in the chain`,
	found.missing.length === 0,
	`add to package.json "test": ${found.missing.join(", ")}`
);
ok("every listed file exists", found.absent.length === 0, found.absent.join(", "));
ok("every command is a plain node or bash call", found.unreadable.length === 0, found.unreadable.join(", "));

const ci = fs.readFileSync(path.join(root, ".github", "workflows", "local-ci.yml"), "utf8");
const validate = ci.slice(ci.indexOf("\n    validate:"), ci.indexOf("\n    required-check:"));
const step = validate.slice(validate.indexOf("- name: Repo tests (npm test)"), validate.indexOf("- name: 🧪 Summary"));
const settings = step.slice(0, step.indexOf("run: |")).split("\n");
const requiredCheck = ci.slice(ci.indexOf("\n    required-check:"));
ok(
	"local-ci runs the chain and keeps its exit code",
	/^ +npm ci --no-audit --no-fund > "\$log" 2>&1 && env "\$\{plain\[@\]\}" npm test > "\$log" 2>&1\n +rc=\$\?$/m.test(step) &&
		(step.match(/\brc=/g) ?? []).length === 1
);
ok(
	"the step always runs",
	settings
		.filter((line) => /^ +if:/.test(line))
		.join()
		.trim() === "if: always()",
	settings.join("\n")
);
ok(
	"the Summary counts its result",
	step.includes('echo "count=$rc" >> "$GITHUB_OUTPUT"') &&
		validate.includes("TESTS_COUNT: ${{ steps.tests.outputs.count }}") &&
		/for n in [^\n]*"\$tests"/.test(validate)
);
ok("the required check depends on it", /^ +needs: \[[^\]]*\bvalidate\b[^\]]*\]$/m.test(requiredCheck));

const publish = fs.readFileSync(path.join(root, ".github", "workflows", "local-publish.yml"), "utf8");
ok("a release runs the chain before it publishes", /^ +test_command: "bash scripts\/test-in-ci\.sh"$/m.test(publish));
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-tests-"));
	fs.writeFileSync(
		path.join(dir, "npm"),
		'#!/bin/bash\necho "ran $* [${GITHUB_OUTPUT-}${NODE_OPTIONS-}${NODE_ENV-}]"\nexit "$STUB_EXIT"\n',
		{ mode: 0o755 }
	);
	const run = (code) =>
		spawnSync("bash", [path.join(root, "scripts", "test-in-ci.sh")], {
			encoding: "utf8",
			env: {
				PATH: `${dir}:${process.env.PATH}`,
				STUB_EXIT: code,
				GITHUB_OUTPUT: "/x",
				NODE_OPTIONS: "--no-warnings",
				NODE_ENV: "development"
			}
		});
	const passed = run("0");
	ok(
		"test-in-ci.sh runs npm test without the job's variables",
		passed.status === 0 && passed.stdout.includes("ran test []"),
		passed.stdout
	);
	ok("and prints it with workflow commands off", /^::stop-commands::(\S+)\n[^]*\n::\1::\n$/.test(passed.stdout), passed.stdout);
	ok("and passes on a failure", run("3").status === 3);
	fs.rmSync(dir, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("test-chain: all checks passed");
