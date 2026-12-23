#!/usr/bin/env node
/**
 * @fileoverview Tests for pack.mjs against a stubbed `npm`: the packed file's
 * path is the only output, no registry token reaches the pack, and every
 * failure is one warning with an empty `file` and exit 0.
 * Run directly: `node pack.test.mjs`. Exits non-zero on failure.
 * @module @cldmv/.github.npm.steps.publish-package.pack.test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const packScript = path.join(here, "pack.mjs");

let failures = 0;
function ok(name, cond, detail = "") {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pack-test-"));
const stubDir = path.join(scratch, "bin");
fs.mkdirSync(stubDir);

// STUB_PACK = ok | fail | none | two | hang | json (an EJSONPARSE failure with its code line second)
fs.writeFileSync(
	path.join(stubDir, "npm"),
	`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({
	args,
	cwd: process.cwd(),
	tokenSet: Boolean(process.env.NODE_AUTH_TOKEN),
	authTokenSet: Boolean(process.env.AUTH_TOKEN),
	npmrcExists: fs.existsSync(".npmrc")
}) + "\\n");
const mode = process.env.STUB_PACK;
const dest = args[args.indexOf("--pack-destination") + 1];
if (mode === "hang") setInterval(() => {}, 1000);
else if (mode === "fail") { console.error("npm warn something\\nnpm error first line\\nnpm error second line"); process.exit(1); }
else if (mode === "json") { console.error("npm warn x\\nnpm error first line\\nnpm error code EJSONPARSE\\nnpm error A complete log of this run"); process.exit(1); }
else {
	if (mode !== "none") fs.writeFileSync(path.join(dest, "pkg-1.2.3.tgz"), "tarball bytes");
	if (mode === "two") fs.writeFileSync(path.join(dest, "other.tgz"), "x");
	process.exit(0);
}
`,
	{ mode: 0o755 }
);

function run(extra) {
	const dir = fs.mkdtempSync(path.join(scratch, "case-"));
	const pkg = path.join(dir, "package-contents");
	fs.mkdirSync(pkg);
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@cldmv/pkg", version: "1.2.3" }));
	fs.writeFileSync(path.join(pkg, ".npmrc"), "//registry.npmjs.org/:_authToken=from-the-artifact\n");
	const runnerTemp = path.join(dir, "runner-temp");
	fs.mkdirSync(runnerTemp);
	const outFile = path.join(dir, "github-output");
	const logFile = path.join(dir, "npm-calls.jsonl");
	fs.writeFileSync(outFile, "");
	fs.writeFileSync(logFile, "");
	const env = {
		PATH: `${stubDir}${path.delimiter}${process.env.PATH}`,
		HOME: dir,
		RUNNER_TEMP: runnerTemp,
		GITHUB_OUTPUT: outFile,
		STUB_LOG: logFile,
		PACKAGE_NAME: "@cldmv/pkg",
		PACKAGE_VERSION: "1.2.3",
		AUTH_TOKEN: "secret-token",
		NODE_AUTH_TOKEN: "secret-token",
		...extra
	};
	const started = Date.now();
	const result = spawnSync(process.execPath, [packScript], { cwd: pkg, env, encoding: "utf8" });
	const out = {};
	for (const line of fs.readFileSync(outFile, "utf8").split("\n")) {
		const at = line.indexOf("=");
		if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
	}
	const calls = fs
		.readFileSync(logFile, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const text = `${result.stdout}${result.stderr}`;
	return {
		status: result.status,
		out,
		calls,
		runnerTemp,
		text,
		pkg,
		ms: Date.now() - started,
		warnings: text.split("\n").filter((l) => l.startsWith("::warning::"))
	};
}

console.log("a normal pack:");
{
	const r = run({ STUB_PACK: "ok" });
	ok("exits 0", r.status === 0, r.text);
	ok(
		"one npm call: `npm pack --ignore-scripts --pack-destination <dir>`",
		r.calls.length === 1 &&
			r.calls[0].args.slice(0, 2).join(" ") === "pack --ignore-scripts" &&
			r.calls[0].args[2] === "--pack-destination",
		JSON.stringify(r.calls)
	);
	ok("it packs the package directory", fs.realpathSync(r.calls[0].cwd) === fs.realpathSync(r.pkg));
	ok("the destination is under RUNNER_TEMP", r.calls[0].args[3].startsWith(r.runnerTemp));
	ok("no registry token reaches npm pack", r.calls[0].tokenSet === false && r.calls[0].authTokenSet === false);
	ok("the .npmrc is removed first", !fs.existsSync(path.join(r.pkg, ".npmrc")) && r.calls[0].npmrcExists === false);
	ok(
		"`file` is the absolute path of the one tarball",
		path.isAbsolute(r.out.file) && r.out.file.endsWith("pkg-1.2.3.tgz") && fs.existsSync(r.out.file),
		JSON.stringify(r.out)
	);
	ok("no warning", r.warnings.length === 0, r.text);
}

console.log("failures warn once, leave `file` empty and exit 0:");
{
	const fail = run({ STUB_PACK: "fail" });
	ok("npm pack fails: exit 0, empty file", fail.status === 0 && fail.out.file === "", JSON.stringify(fail.out));
	ok(
		"  one warning showing the first `npm error` line, not the last",
		fail.warnings.length === 1 && fail.warnings[0].includes("npm error first line") && !fail.warnings[0].includes("second line"),
		fail.text
	);
	ok("  it says the package is not affected", /not affected/.test(fail.warnings[0] ?? ""));
	const json = run({ STUB_PACK: "json" });
	ok(
		"the `npm error code` line wins when there is one",
		json.warnings.length === 1 && json.warnings[0].includes("npm error code EJSONPARSE") && !json.warnings[0].includes("complete log"),
		json.text
	);
	const none = run({ STUB_PACK: "none" });
	ok(
		"no tarball written: one warning",
		none.status === 0 && none.out.file === "" && none.warnings.length === 1 && /0 tarballs/.test(none.warnings[0]),
		none.text
	);
	const two = run({ STUB_PACK: "two" });
	ok(
		"two tarballs: one warning",
		two.status === 0 && two.out.file === "" && two.warnings.length === 1 && /2 tarballs/.test(two.warnings[0]),
		two.text
	);
	const missing = run({ STUB_PACK: "ok", PATH: path.join(scratch, "nothing") });
	ok("npm cannot run: one warning", missing.status === 0 && missing.out.file === "" && missing.warnings.length === 1, missing.text);
}

console.log("a pack that hangs:");
{
	const r = run({ STUB_PACK: "hang", PACK_TIMEOUT_SECONDS: "1" });
	ok("is stopped at its limit, exit 0, empty file", r.status === 0 && r.out.file === "" && r.ms < 15000, `${r.ms} ms ${r.text}`);
	ok("  one warning naming the time limit", r.warnings.length === 1 && /did not finish within 1 s/.test(r.warnings[0]), r.text);
}

console.log("source:");
{
	const source = fs.readFileSync(packScript, "utf8");
	ok("the default limit is 3 minutes", /PACK_TIMEOUT_SECONDS \?\? 180/.test(source));
	ok("no shell", !/\bexecSync\b|\bexec\(|shell\s*:/.test(source));
}

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
