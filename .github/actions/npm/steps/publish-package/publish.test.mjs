#!/usr/bin/env node
/**
 * @fileoverview Tests for publish.mjs against a stubbed `npm`. The package is
 * published from its folder with the command it was given, run without a
 * shell; a command that needs a shell is refused before anything runs. The
 * script does nothing else: no pack, no registry lookup (those are pack.mjs
 * and match.mjs, in their own steps).
 * Run directly: `node publish.test.mjs`. Exits non-zero on failure.
 * @module @cldmv/.github.npm.steps.publish-package.publish.test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { integrityOf, npmErrorLine, splitPublishCommand } from "./_impl.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const publishScript = path.join(here, "publish.mjs");

let failures = 0;
function ok(name, cond, detail = "") {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "publish-package-test-"));
const stubDir = path.join(scratch, "bin");
fs.mkdirSync(stubDir);

// A stand-in for npm. It records every call (arguments, working directory,
// which tokens were set, whether a .npmrc was present) as one JSON line in
// $STUB_LOG, then behaves as the STUB_* variables say:
//   publish  publishes; STUB_PUBLISH = already | auth | network | unknown
//   view     answers STUB_VIEW (missing = exit 1)
fs.writeFileSync(
	path.join(stubDir, "npm"),
	`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({
	args,
	cwd: process.cwd(),
	tokenSet: Boolean(process.env.NODE_AUTH_TOKEN),
	npmrcExists: fs.existsSync(".npmrc")
}) + "\\n");
const done = (code) => process.stdout.write("", () => process.exit(code));
if (args[0] === "publish") {
	const mode = process.env.STUB_PUBLISH;
	if (mode === "already") {
		console.error("npm error code E403");
		console.error("npm error 403 Forbidden - PUT https://registry.npmjs.org/@cldmv%2fpkg - You cannot publish over the previously published versions: 1.2.3.");
		process.exit(1);
	}
	if (mode === "auth") {
		console.error("npm error code E401");
		console.error("npm error 401 Unauthorized - PUT https://registry.npmjs.org/@cldmv%2fpkg");
		process.exit(1);
	}
	if (mode === "network") {
		console.error("npm error network request failed: ETIMEDOUT");
		process.exit(1);
	}
	if (mode === "unknown") {
		console.error("npm error something else went wrong");
		process.exit(1);
	}
	// A big package: npm lists every file on stdout.
	if (process.env.STUB_NOISE) process.stdout.write("npm notice file\\n".repeat(150000));
	console.log("+ @cldmv/pkg@1.2.3");
	done(0);
} else if (args[0] === "view") {
	process.exit(process.env.STUB_VIEW === "missing" ? 1 : 0);
} else {
	process.exit(0);
}
`,
	{ mode: 0o755 }
);

/**
 * Run publish.mjs in a fresh package directory with the stubbed npm first on PATH.
 * @param {Record<string, string>} extra - Extra environment variables.
 */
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
		REGISTRY_NAME: "NPM",
		REGISTRY_URL: "https://registry.example.com",
		DRY_RUN: "false",
		AUTH_TOKEN: "",
		...extra
	};
	const result = spawnSync(process.execPath, [publishScript], { cwd: pkg, env, encoding: "utf8" });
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
	return { status: result.status, out, calls, runnerTemp, stdout: `${result.stdout}${result.stderr}`, pkg };
}

const GENERATED = "npm publish --access public --ignore-scripts --provenance";
const GENERATED_ARGS = ["publish", "--access", "public", "--ignore-scripts", "--provenance"];
const sameArgs = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log("helpers:");
{
	ok("a plain command is split on whitespace", sameArgs(splitPublishCommand(GENERATED).argv, ["npm", ...GENERATED_ARGS]));
	ok(
		"extra spaces and a trailing newline are not words",
		sameArgs(splitPublishCommand("  npm   publish  --tag next \n").argv, ["npm", "publish", "--tag", "next"])
	);
	ok(
		"pnpm and yarn are accepted as the program",
		splitPublishCommand("pnpm publish --ignore-scripts").argv?.[0] === "pnpm" && splitPublishCommand("yarn publish").argv?.[0] === "yarn"
	);
	ok("another program is refused", Boolean(splitPublishCommand("node publish.js").problem));
	ok("a path to a program is refused", Boolean(splitPublishCommand("npm/evil publish").problem));
	ok("an empty command is refused", Boolean(splitPublishCommand("").problem));
	const needsShell = {
		"a double quote": 'npm publish --tag "x"',
		"a single quote": "npm publish --tag 'x'",
		"a backslash": "npm publish --tag a\\b",
		"a dollar sign": "npm publish --tag $TAG",
		"a backtick": "npm publish --tag `x`",
		"an asterisk": "npm publish ./*.tgz",
		"a question mark": "npm publish --tag x?",
		"an opening bracket": "npm publish --tag [x",
		"a closing bracket": "npm publish --tag x]",
		"an opening brace": "npm publish --tag {x",
		"a closing brace": "npm publish --tag x}",
		"a tilde": "npm publish ~/pkg",
		"an opening parenthesis": "npm publish (x",
		"a closing parenthesis": "npm publish x)",
		"an ampersand": "npm publish & echo",
		"a pipe": "npm publish | tee",
		"a semicolon": "npm publish; echo",
		"a less-than sign": "npm publish < in",
		"a greater-than sign": "npm publish > out",
		"a hash": "npm publish --ignore-scripts # comment",
		"a newline": "npm publish\necho x",
		"a leading VAR=value": "NODE_ENV=production npm publish"
	};
	for (const [what, command] of Object.entries(needsShell)) {
		const { problem, argv } = splitPublishCommand(command);
		ok(`${what} needs a shell and is refused`, Boolean(problem) && !argv, JSON.stringify({ problem, argv }));
	}
	const q = splitPublishCommand('npm publish --tag "x"').problem;
	ok("the reason names the character and says what to do instead", q.includes('"') && /publishConfig/.test(q) && /space/.test(q), q);
	ok("a flag with a value is fine", sameArgs(splitPublishCommand("npm publish --tag=next").argv, ["npm", "publish", "--tag=next"]));
	ok(
		"integrityOf matches node's own sha512",
		integrityOf(Buffer.from("abc")) === `sha512-${createHash("sha512").update("abc").digest("base64")}`
	);
	ok(
		"npmErrorLine prefers the `npm error code` line, even when it is not first",
		npmErrorLine("npm warn x\nnpm error first\nnpm error code EJSONPARSE\nnpm error A complete log of this run") ===
			"npm error code EJSONPARSE"
	);
	ok(
		"without a code line it is the first `npm error` line, not the last",
		npmErrorLine("npm warn x\nnpm error first\nnpm error second\nnpm error A complete log of this run") === "npm error first"
	);
	ok("without any npm error line it is the first line", npmErrorLine("\nboom\nlater") === "boom");
	ok("empty output has a stand-in text", npmErrorLine("") === "no error output");
}

console.log("generated command:");
{
	const r = run({ PUBLISH_COMMAND: GENERATED, AUTH_TOKEN: "secret-token" });
	const [publish] = r.calls;
	ok("exits 0", r.status === 0, r.stdout);
	ok("npm is called once: no pack, no registry lookup", r.calls.length === 1 && publish?.args[0] === "publish", JSON.stringify(r.calls));
	ok(
		"publishes the folder with the same command and flags, no tarball operand",
		sameArgs(publish?.args, GENERATED_ARGS) && fs.realpathSync(publish?.cwd ?? "/") === fs.realpathSync(r.pkg),
		JSON.stringify(publish)
	);
	ok("the token reaches publish", publish?.tokenSet === true);
	ok("published=true with no error", r.out.published === "true" && r.out["error-type"] === "" && r.out["is-registry-available"] === "true");
	ok("it writes no tarball output (the match step owns that)", !("tarball" in r.out), JSON.stringify(r.out));
	ok("the .npmrc shipped in the artifact is removed first", !fs.existsSync(path.join(r.pkg, ".npmrc")) && publish?.npmrcExists === false);
	ok("no tarball folder is created", fs.readdirSync(r.runnerTemp).length === 0);
}

console.log("custom command:");
{
	const custom = "npm publish --tag next --access public --ignore-scripts";
	const r = run({ PUBLISH_COMMAND: custom });
	ok("exits 0", r.status === 0, r.stdout);
	ok("runs exactly as given, split on whitespace", sameArgs(r.calls[0]?.args, custom.split(" ").slice(1)), JSON.stringify(r.calls));
	const eq = run({ PUBLISH_COMMAND: "npm publish --tag=next --ignore-scripts" });
	ok("a flag with =value is passed as one argument", eq.calls[0]?.args.includes("--tag=next"));
}

console.log("a command that needs a shell:");
{
	for (const command of [
		'npm publish --tag "a b" --ignore-scripts',
		"npm publish --ignore-scripts && npm view x",
		"NODE_ENV=x npm publish",
		"npm publish --tag $TAG",
		"npm publish --ignore-scripts # note"
	]) {
		const r = run({ PUBLISH_COMMAND: command });
		ok(`refused before anything runs: ${JSON.stringify(command)}`, r.status === 1 && r.calls.length === 0, JSON.stringify(r.calls));
		ok(
			"  published=false, error-type unsupported-command",
			r.out.published === "false" && r.out["error-type"] === "unsupported-command",
			JSON.stringify(r.out)
		);
		ok(
			"  one ::error:: that says nothing was published",
			r.stdout.split("\n").filter((l) => l.startsWith("::error::")).length === 1 && /Nothing was published/.test(r.stdout),
			r.stdout
		);
	}
	const quoted = run({ PUBLISH_COMMAND: 'npm publish --tag "x"' });
	ok("the error names the character", quoted.stdout.includes('contains """'), quoted.stdout);
	const hash = run({ PUBLISH_COMMAND: "npm publish #x" });
	ok("the error names the hash", hash.stdout.includes('contains "#"'), hash.stdout);
	const dry = run({ PUBLISH_COMMAND: "npm publish && echo hi", DRY_RUN: "true" });
	ok("a dry run refuses it too", dry.status === 1 && dry.calls.length === 0);
	const other = run({ PUBLISH_COMMAND: "node evil.js" });
	ok("a program other than npm, pnpm or yarn is refused before anything runs", other.status === 1 && other.calls.length === 0);
}

console.log("dry run:");
{
	const r = run({ PUBLISH_COMMAND: GENERATED, DRY_RUN: "true" });
	ok("exits 0", r.status === 0, r.stdout);
	ok("runs no npm command at all", r.calls.length === 0, JSON.stringify(r.calls));
	ok("published=true, no tarball output", r.out.published === "true" && !("tarball" in r.out));
}

console.log("version already published:");
{
	const r = run({ PUBLISH_COMMAND: GENERATED, STUB_PUBLISH: "already" });
	ok("npm's message is still recognised: exits 0", r.status === 0, r.stdout);
	ok(
		"classified as already published",
		r.out["error-type"] === "version-already-published" && r.out.published === "true" && r.out["is-registry-available"] === "true",
		JSON.stringify(r.out)
	);
	ok(
		"the registry availability check is `npm view <name>@<version> version` as an argument array",
		sameArgs(r.calls[1]?.args, ["view", "@cldmv/pkg@1.2.3", "version"]) && r.calls.length === 2,
		JSON.stringify(r.calls)
	);
	const tokened = run({ PUBLISH_COMMAND: GENERATED, STUB_PUBLISH: "already", AUTH_TOKEN: "secret-token" });
	ok("the availability check runs with the publish's own token", tokened.calls[1]?.tokenSet === true, JSON.stringify(tokened.calls));
	const hidden = run({ PUBLISH_COMMAND: GENERATED, STUB_PUBLISH: "already", STUB_VIEW: "missing" });
	ok(
		"an already-published version the registry no longer serves still fails",
		hidden.status === 1 && hidden.out["error-type"] === "version-conflict"
	);
}

console.log("failures keep their classification:");
{
	const auth = run({ PUBLISH_COMMAND: GENERATED, STUB_PUBLISH: "auth" });
	ok("an auth failure is auth-error", auth.status === 1 && auth.out["error-type"] === "auth-error", JSON.stringify(auth.out));
	const net = run({ PUBLISH_COMMAND: GENERATED, STUB_PUBLISH: "network" });
	ok("a network failure is network-error", net.status === 1 && net.out["error-type"] === "network-error", JSON.stringify(net.out));
	const unknown = run({ PUBLISH_COMMAND: GENERATED, STUB_PUBLISH: "unknown" });
	ok("anything else is unknown", unknown.status === 1 && unknown.out["error-type"] === "unknown");
	const missing = run({ PUBLISH_COMMAND: "" });
	ok("no command is missing-command", missing.status === 1 && missing.out["error-type"] === "missing-command");
}

console.log("large output:");
{
	const r = run({ PUBLISH_COMMAND: GENERATED, STUB_NOISE: "1" });
	ok("more than 1 MB printed by publish: the publish still succeeds", r.status === 0 && r.out.published === "true", r.stdout.slice(-300));
}

console.log("what the script does not do:");
{
	const source = fs.readFileSync(publishScript, "utf8");
	ok("it never starts a shell: no execSync, exec( or shell option", !/\bexecSync\b|\bexec\(|shell\s*:/.test(source));
	ok("it packs nothing and asks the registry nothing", !/"pack"|dist\.integrity|fetch\(/.test(source));
}

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
