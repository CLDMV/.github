// @Project: @cldmv/.github
// @Filename: /lint-format-state.test.mjs
// @Date: 2026-12-14
// @Author: Shinrai
// @Last modified: 2026-12-14
// @Copyright: CLDMV

// @fileoverview reusable-lint-format.yml's fix job reports a `state` that the
// publish job and the autofix-pr action act on: `dirty` pushes the fixes and
// opens the autofix pull request, `clean` closes it. This runs the real "Set
// the fix state" step for both diff results and checks the value it writes is
// one the publish job's `if:` and its steps accept (#707: it wrote the raw
// `true`/`false`, so publish was skipped on every run since v4.50.1).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workflow = fs.readFileSync(path.join(here, "reusable-lint-format.yml"), "utf8");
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

// The `run: |` block of the step with the given name.
function stepScript(name) {
	const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
	if (start === -1) throw new Error(`step "${name}" not found`);
	const stepIndent = lines[start].indexOf("-");
	let i = start + 1;
	while (i < lines.length && !/^\s*run:\s*\|/.test(lines[i])) {
		if (lines[i].trim().startsWith("- ") && lines[i].indexOf("-") === stepIndent) throw new Error(`step "${name}" has no run block`);
		i++;
	}
	const body = [];
	let indent = -1;
	for (i++; i < lines.length; i++) {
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

// Run the step with DIRTY set as the diff step would, return what it wrote.
function stateFor(dirty) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-format-state-"));
	try {
		const out = path.join(dir, "output");
		fs.writeFileSync(out, "");
		const r = spawnSync("bash", ["-e", "-c", stepScript("Set the fix state")], {
			env: { PATH: process.env.PATH, DIRTY: dirty, GITHUB_OUTPUT: out },
			encoding: "utf8"
		});
		if (r.status !== 0) throw new Error(`step exited ${r.status}: ${r.stderr}`);
		const line = fs
			.readFileSync(out, "utf8")
			.split("\n")
			.find((l) => l.startsWith("state="));
		return line?.slice("state=".length);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// Run the step with a diff result it shouldn't get: it must fail and write no state.
function strayFor(dirty) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-format-state-"));
	try {
		const out = path.join(dir, "output");
		fs.writeFileSync(out, "");
		const r = spawnSync("bash", ["-e", "-c", stepScript("Set the fix state")], {
			env: { PATH: process.env.PATH, DIRTY: dirty, GITHUB_OUTPUT: out },
			encoding: "utf8"
		});
		return { status: r.status, wrote: fs.readFileSync(out, "utf8").includes("state=") };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// Every value the workflow compares the fix state against.
const compared = new Set([...workflow.matchAll(/needs\.fix\.outputs\.state == '([^']*)'/g)].map((m) => m[1]));

console.log("reusable-lint-format fix state:");
ok("the workflow compares against dirty and clean", compared.has("dirty") && compared.has("clean"), [...compared].join(", "));
const dirty = stateFor("true");
const clean = stateFor("false");
ok("a dirty tree reports state=dirty", dirty === "dirty", `got ${JSON.stringify(dirty)}`);
ok("a clean tree reports state=clean", clean === "clean", `got ${JSON.stringify(clean)}`);
ok("every state the step writes is one the publish job accepts", compared.has(dirty) && compared.has(clean));

for (const stray of ["", "yes"]) {
	const r = strayFor(stray);
	ok(`an unexpected diff result (${JSON.stringify(stray)}) fails and writes no state`, r.status !== 0 && !r.wrote, JSON.stringify(r));
}

// The publish job's gate, evaluated for each state.
const gate = workflow.match(
	/if: \$\{\{ (!cancelled\(\) && \(needs\.fix\.outputs\.state == 'dirty' \|\| needs\.fix\.outputs\.state == 'clean'\)) \}\}/
);
ok("the publish job's gate is the one this test evaluates", Boolean(gate));
if (gate) {
	const runs = (state) =>
		new Function(`return ${gate[1].replace("!cancelled()", "true").replaceAll("needs.fix.outputs.state", JSON.stringify(state))}`)();
	ok("publish runs for a dirty tree", runs(dirty) === true);
	ok("publish runs for a clean tree", runs(clean) === true);
	ok("publish skips an empty state (a broken fix job)", runs("") === false);
}

// Without the bot App secrets the publish job skips with a notice instead of
// failing every push on a read-only token.
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-format-state-"));
	try {
		const out = path.join(dir, "output");
		fs.writeFileSync(out, "");
		const r = spawnSync("bash", ["-c", stepScript("Verify the branch still points at this commit")], {
			env: { PATH: process.env.PATH, HAS_BOT_APP: "false", GITHUB_REF: "refs/heads/next", GITHUB_OUTPUT: out },
			encoding: "utf8"
		});
		ok("no bot App secrets: the base check exits 0", r.status === 0, r.stderr);
		ok("no bot App secrets: publish is skipped (ok=false)", fs.readFileSync(out, "utf8").includes("ok=false"));
		ok("no bot App secrets: it says why", /bot App and signing secrets/.test(r.stdout), r.stdout);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// Files the autofix may not change are put back before the tree is measured.
const restoreAt = lines.findIndex((l) => l.trim() === "- name: Leave out files the autofix may not change");
const detectAt = lines.findIndex((l) => l.trim() === "- name: Detect changes");
ok("the restore step runs right before the diff is measured", restoreAt !== -1 && restoreAt < detectAt);

if (failures) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nall checks passed");
