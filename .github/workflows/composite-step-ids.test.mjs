/**
 * @fileoverview Static check: step ids must be unique within one composite
 * action.yml and within one workflow job — a repeated id makes the runner
 * reject the whole composite (every job that calls it fails).
 * @module @cldmv/.github.composite-step-ids
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { parseYaml } = await import("./credential-scope.test.mjs");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (!cond) {
		console.error(`❌ ${name}${detail ? ` — ${detail}` : ""}`);
		failures++;
	} else {
		console.log(`✅ ${name}`);
	}
};

/** The repeated ids in one composite action.yml's steps, or []. */
export function duplicateStepIdsInComposite(yamlText) {
	const root = parseYaml(yamlText);
	const steps = root.entries.find((e) => e.key === "runs")?.val.entries.find((e) => e.key === "steps")?.val.items || [];
	const seen = new Map();
	for (const step of steps) {
		if (!step || step.t !== "map") continue;
		const id = step.entries.find((e) => e.key === "id")?.val.value;
		if (id) seen.set(id, (seen.get(id) || 0) + 1);
	}
	return [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);
}

/** The repeated step ids within any single job of a workflow, or []. */
export function duplicateStepIdsInWorkflow(yamlText) {
	const root = parseYaml(yamlText);
	const dupes = [];
	const jobs = root.entries.find((e) => e.key === "jobs")?.val.entries || [];
	for (const job of jobs) {
		const seen = new Map();
		const steps = job.val.entries.find((e) => e.key === "steps")?.val.items || [];
		for (const step of steps) {
			if (!step || step.t !== "map") continue;
			const id = step.entries.find((e) => e.key === "id")?.val.value;
			if (id) seen.set(id, (seen.get(id) || 0) + 1);
		}
		for (const [id, n] of seen.entries()) if (n > 1) dupes.push(`${job.key}:${id}`);
	}
	return dupes;
}

// ── fixtures ─────────────────────────────────────────────────────────────────
const dupComposite = `
name: "Dup"
runs:
  using: composite
  steps:
    - name: A
      id: version
      shell: bash
      run: echo a
    - name: B
      id: version
      shell: bash
      run: echo b
`;
ok("fixture: a composite with a repeated step id is flagged", duplicateStepIdsInComposite(dupComposite).join(",") === "version");

const uniqueComposite = `
name: "Unique"
runs:
  using: composite
  steps:
    - name: A
      id: version-prep
      shell: bash
      run: echo a
    - name: B
      id: version
      shell: bash
      run: echo b
`;
ok("fixture: distinct step ids pass", duplicateStepIdsInComposite(uniqueComposite).length === 0);

const dupWorkflow = `
on:
    workflow_call:
jobs:
    a:
        runs-on: ubuntu-latest
        steps:
            - name: A
              id: base-check
              shell: bash
              run: echo a
            - name: B
              id: base-check
              shell: bash
              run: echo b
`;
ok("fixture: a workflow job with a repeated step id is flagged", duplicateStepIdsInWorkflow(dupWorkflow).join(",") === "a:base-check");

// ── the whole repo ───────────────────────────────────────────────────────────
const actionsDir = path.join(here, "..", "actions");
let compositeCount = 0;
const walk = (dir) => {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full);
		else if (entry.name === "action.yml") {
			compositeCount++;
			const dupes = duplicateStepIdsInComposite(fs.readFileSync(full, "utf8"));
			ok(`composite ${path.relative(path.join(here, ".."), full)} has unique step ids`, dupes.length === 0, dupes.join(", "));
		}
	}
};
walk(actionsDir);

const workflowsDir = path.join(here);
let workflowCount = 0;
for (const entry of fs.readdirSync(workflowsDir, { withFileTypes: true })) {
	if (!entry.name.endsWith(".yml") || entry.name.endsWith(".test.mjs")) continue;
	workflowCount++;
	const dupes = duplicateStepIdsInWorkflow(fs.readFileSync(path.join(workflowsDir, entry.name), "utf8"));
	ok(`workflow ${entry.name} has unique step ids per job`, dupes.length === 0, dupes.join(", "));
}

console.log(`\n${compositeCount} composite(s) + ${workflowCount} workflow(s) scanned`);
if (failures > 0) {
	console.error(`${failures} failure(s)`);
	process.exit(1);
}
console.log("All composite step-id checks passed");
