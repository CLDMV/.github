// @Project: @cldmv/.github
// @Filename: /pull-request-target-templates.test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview Every template and local-* workflow that triggers
// `pull_request_target` must be covered by a pattern in
// data/pull-request-target-workflows.json — the list the bootstrap's
// event-policy check uses. A new shared caller that triggers the event but is
// missing from the data file fails this test, so the policy check can never
// silently ignore it.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

/** Anchor a glob (`*`, `?`) into a RegExp; `*` stops at `/`. */
function globToRegExp(pattern) {
	let out = "";
	for (const ch of pattern) {
		if (ch === "*") out += "[^/]*";
		else if (ch === "?") out += "[^/]";
		else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`, "i");
}

const basename = (p) =>
	String(p || "")
		.split("/")
		.pop();

// ── fixtures: the trigger detection itself ─────────────────────────────────
// A workflow with a pull_request_target trigger on: block is detected; a
// file that only MENTIONS the event (comments, docs) is not.
console.log("fixtures:");
{
	const withTrigger = "on:\n    pull_request_target:\n        types: [created]\njobs: {}\n";
	const withoutTrigger = "on:\n    pull_request:\njobs: {}\n";
	const mentionOnly = "# use pull_request_target carefully\non:\n    issues:\njobs: {}\n";
	ok("a pull_request_target trigger is detected", detectsTrigger(withTrigger) === true);
	ok("a pull_request trigger is not", detectsTrigger(withoutTrigger) === false);
	ok("a comment mentioning the event is not a trigger", detectsTrigger(mentionOnly) === false);
}

function detectsTrigger(text) {
	const lines = text.split("\n");
	let inOn = false;
	for (const line of lines) {
		const m = line.match(/^(\s*)([\w.-]+):/);
		if (!m) continue;
		const indent = m[1].length;
		if (indent === 0) {
			inOn = m[2] === "on";
			continue;
		}
		if (inOn && m[2] === "pull_request_target") return true;
	}
	return false;
}

// ── the real tree ───────────────────────────────────────────────────────────
const data = JSON.parse(fs.readFileSync(path.join(repoRoot, "data", "pull-request-target-workflows.json"), "utf8"));
ok(
	"the data file lists the four events the shared callers use",
	JSON.stringify([...data.allowed_events].sort()) === JSON.stringify(["issue_comment", "issues", "pull_request", "pull_request_target"])
);

const templatesDir = path.join(repoRoot, "examples", "individual-repo-workflows");
function* yamls(dir) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) yield* yamls(p);
		else if (e.isFile() && /\.ya?ml$/.test(e.name) && !/\.test\./.test(e.name)) yield p;
	}
}
const workflowsDir = path.join(repoRoot, ".github", "workflows");

const triggered = [];
for (const file of [
	...yamls(templatesDir),
	...fs
		.readdirSync(workflowsDir)
		.filter((f) => /\.ya?ml$/.test(f) && !/\.test\./.test(f))
		.map((f) => path.join(workflowsDir, f))
]) {
	const rel = path.relative(repoRoot, file);
	if (detectsTrigger(fs.readFileSync(file, "utf8"))) triggered.push(rel);
}

console.log(`\nreal tree (${triggered.length} pull_request_target callers):`);
for (const rel of triggered) {
	const base = basename(rel);
	const covered = data.workflow_patterns.some((p) => {
		const patternBase = basename(p);
		return globToRegExp(patternBase).test(base) || globToRegExp(base).test(patternBase);
	});
	ok(`${rel} is covered by a data pattern`, covered, `not matched by any of: ${data.workflow_patterns.join(", ")}`);
}

if (triggered.length === 0) {
	failures++;
	console.error("  ❌ no pull_request_target callers found — the scan is broken");
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("pull-request-target-templates: all checks passed");
