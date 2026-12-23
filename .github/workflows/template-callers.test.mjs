// @Project: @cldmv/.github
// @Filename: /.github/workflows/template-callers.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview Every example template has to be able to start: it may only
// pass secrets and inputs the workflow it calls declares, and it has to grant
// every permission that workflow (and what it calls in turn) asks for. GitHub
// refuses the whole run otherwise.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const templates = path.join(here, "..", "..", "examples", "individual-repo-workflows");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const clean = (text) => text.split("\n").filter((line) => line.trim() && !line.trim().startsWith("#"));
/** The lines nested under the line at `at`. */
function under(lines, at) {
	const indent = lines[at].search(/\S/);
	const length = lines.slice(at + 1).findIndex((line) => line.search(/\S/) <= indent);
	return lines.slice(at + 1, length < 0 ? undefined : at + 1 + length);
}
/** `key: value` pairs one level below the first `name:` line at `indent`. */
function block(lines, name, indent) {
	const at = lines.findIndex((line) => line.search(/\S/) === indent && line.trim().startsWith(`${name}:`));
	if (at < 0) return null;
	const nested = under(lines, at);
	const depth = nested[0]?.search(/\S/);
	return Object.fromEntries(
		nested
			.filter((line) => line.search(/\S/) === depth)
			.map((line) => line.trim().match(/^([\w-]+):\s*([^\s#]*)/))
			.filter(Boolean)
			.map((match) => [match[1], match[2]])
	);
}
/** The permissions block at `indent`, or null. Only plain `scope: level` maps are read. */
function permissions(lines, indent) {
	const line = lines.find((entry) => entry.search(/\S/) === indent && entry.trim().startsWith("permissions:"));
	if (!line) return null;
	const inline = line.trim().slice("permissions:".length).replace(/\s#.*/, "").trim();
	if (inline === "{}") return {};
	const scopes = inline ? null : block(lines, "permissions", indent);
	const levels = Object.values(scopes ?? { unread: "" });
	if (!levels.every((level) => /^(?:read|write|none)$/.test(level)))
		throw new Error(`can't read "${line.trim()}": write it as scope: level lines`);
	return scopes;
}
/** Names a workflow declares under `on.workflow_call.<key>` with `required: true`. */
function required(lines, key) {
	const at = lines.findIndex((line) => line.search(/\S/) === 8 && line.trim() === `${key}:`);
	if (at < 0) return [];
	const nested = under(lines, at);
	return nested.flatMap((line, i) =>
		/^ {12}[\w-]+:/.test(line) &&
		(/\brequired: true\b/.test(line) || under(nested, i).some((entry) => /^\s*required:\s*true\b/.test(entry)))
			? [line.trim().replace(/:.*/, "")]
			: []
	);
}
function jobs(lines) {
	const body = under(lines, lines.indexOf("jobs:"));
	return body.flatMap((line, i) => (/^ {4}[\w-]+:/.test(line) ? [{ name: line.trim().replace(/:.*/, ""), lines: under(body, i) }] : []));
}
const called = (job) =>
	job.lines.find((line) => /^ {8}uses:/.test(line))?.match(/CLDMV\/\.github\/\.github\/workflows\/([\w-]+\.yml)@/)?.[1];

/** Every permission a called workflow's jobs declare, nested calls included. */
function needed(read, file, seen = new Set()) {
	if (seen.has(file)) return {};
	seen.add(file);
	const lines = clean(read(file));
	const needs = {};
	const add = (scopes) => {
		for (const [scope, level] of Object.entries(scopes ?? {})) {
			if (level === "write" || (level === "read" && !needs[scope])) needs[scope] = level;
		}
	};
	for (const job of jobs(lines)) {
		add(permissions(job.lines, 8) ?? permissions(lines, 0));
		const nested = called(job);
		if (nested) add(needed(read, nested, seen));
	}
	return needs;
}

/** What would stop a template from starting. */
function problems(text, read) {
	const lines = clean(text);
	const found = [];
	for (const job of jobs(lines)) {
		const file = called(job);
		if (!file) continue;
		const target = clean(read(file));
		for (const [key, what] of [
			["secrets", "secret"],
			["with", "input"]
		]) {
			const declared = block(target, key === "with" ? "inputs" : key, 8) ?? {};
			const passed = block(job.lines, key, 8) ?? {};
			for (const name of Object.keys(passed)) {
				if (!(name in declared)) found.push(`${job.name}: ${file} declares no ${what} ${name}`);
			}
			const inherits = job.lines.some((line) => /^ {8}secrets:\s*inherit\b/.test(line));
			for (const name of required(target, key === "with" ? "inputs" : key)) {
				if (!(name in passed) && !(key === "secrets" && inherits)) found.push(`${job.name}: ${file} requires ${what} ${name}`);
			}
		}
		const granted = permissions(job.lines, 8) ?? permissions(lines, 0) ?? {};
		for (const [scope, level] of Object.entries(needed(read, file))) {
			const has = granted[scope];
			if (!has || has === "none" || (level === "write" && has !== "write"))
				found.push(`${job.name}: ${file} needs ${scope}: ${level}, granted ${has ?? "none"}`);
		}
	}
	return found;
}

console.log("fixtures:");
{
	const target = {
		"a.yml":
			"on:\n    workflow_call:\n        inputs:\n            x:\n                type: string\n        secrets:\n            S:\n                required: false\njobs:\n    one:\n        permissions:\n            contents: write\n        uses: CLDMV/.github/.github/workflows/b.yml@v4\n",
		"b.yml":
			"on:\n    workflow_call:\npermissions:\n    contents: read\njobs:\n    two:\n        permissions:\n            packages: write # why\n        steps: []\n"
	};
	const caller = (permissions, extra = "") =>
		`jobs:\n    call:\n        permissions:\n${permissions}        uses: CLDMV/.github/.github/workflows/a.yml@v4\n${extra}`;
	const read = (file) => target[file];
	const full = "            contents: write\n            packages: write\n";
	ok(
		"a matching caller passes",
		problems(caller(full, "        with:\n            x: 1\n        secrets:\n            S: 2\n"), read).length === 0
	);
	ok(
		"an undeclared secret is reported",
		problems(caller(full, "        secrets:\n            T: 2\n"), read).join().includes("no secret T")
	);
	ok("an undeclared input is reported", problems(caller(full, "        with:\n            y: 2\n"), read).join().includes("no input y"));
	const strict = (file) => target[file].replace("type: string", "required: true");
	ok("a missing required input is reported", problems(caller(full), strict).join().includes("requires input x"));
	ok("a passed required input is fine", problems(caller(full, "        with:\n            x: 1\n"), strict).length === 0);
	let refused = false;
	try {
		problems(caller(full), (file) => target[file].replace("packages: write # why", 'packages: "write"'));
	} catch (error) {
		refused = /can't read/.test(error.message);
	}
	ok("a permission it can't read stops the check", refused);
	ok("a missing nested permission is reported", problems(caller("            contents: write\n"), read).join().includes("packages: write"));
	ok(
		"read isn't enough for write",
		problems(caller("            contents: read\n            packages: write\n"), read).join().includes("contents: write, granted read")
	);
}

console.log("\ntemplates:");
let checked = 0;
for (const folder of fs.readdirSync(templates, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
	for (const file of fs
		.readdirSync(path.join(templates, folder.name))
		.filter((name) => /\.ya?ml$/.test(name) && name !== "dependabot.yml")) {
		const text = fs.readFileSync(path.join(templates, folder.name, file), "utf8");
		if (!/uses: CLDMV\/\.github\/\.github\/workflows\//.test(text)) continue;
		checked++;
		const found = problems(text, (name) => fs.readFileSync(path.join(here, name), "utf8"));
		ok(`${folder.name}/${file} can start`, found.length === 0, found.join("\n     "));
	}
}
ok("templates were found", checked > 15, String(checked));

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("template-callers: all checks passed");
