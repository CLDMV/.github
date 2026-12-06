// @Project: @cldmv/.github
// @Filename: /feature-pr-input-safety.test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview The feature-pr workflow receives the pushed ref's branch name
// and the head commit message — values the pusher controls. Every `run:`
// step must take them through the `env:` mapping instead of interpolating
// expressions into the script text, so the shell only ever sees environment
// variables. This test fails the workflow if any `${{ }}` appears inside a
// `run:` block, and checks the branch-name validation exists and runs before
// the token mint.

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

/** Split a workflow into run-blocks: [{ start, lines }] plus their env blocks. */
function runBlocks(text) {
	const lines = text.split("\n");
	const blocks = [];
	let current = null;
	let indent = 0;
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^(\s*)run: \|/);
		if (m) {
			current = { start: i, lines: [] };
			indent = m[1].length;
			blocks.push(current);
			continue;
		}
		if (current) {
			const l = lines[i];
			if (l.trim() && l.trim() !== "#" && l.length - l.trimStart().length <= indent && !l.trimStart().startsWith("#")) {
				current = null;
				continue;
			}
			current.lines.push({ n: i + 1, text: l });
		}
	}
	return blocks;
}

console.log("fixtures:");
{
	const clean = "steps:\n  - name: x\n    run: |\n      echo ok\n  - uses: y@v1\n";
	const interpolated = "steps:\n  - name: x\n    run: |\n      echo ${{ steps.a.outputs.b }}\n  - uses: y@v1\n";
	ok("a clean run block passes", runBlocks(clean).length === 1 && runBlocks(clean)[0].lines.length === 1);
	ok(
		"an interpolation inside a run block is caught",
		runBlocks(interpolated)[0].lines.some((l) => l.text.includes("${{"))
	);
}

const wf = path.join(repoRoot, ".github", "workflows", "workflow-feature-pr.yml");
const text = fs.readFileSync(wf, "utf8");
const blocks = runBlocks(text);

console.log("\nreal tree:");
const hits = blocks.flatMap((b) => b.lines.filter((l) => l.text.includes("${{")).map((l) => `${l.n}: ${l.text.trim()}`));
ok("no run: step interpolates an expression", hits.length === 0, hits.join("\n     "));

// The branch-name validation runs in the target step, before the token mint.
const validateIdx = text.indexOf("Refusing branch name with unexpected characters");
const mintIdx = text.indexOf("Create App token");
ok(
	"the branch-name validation exists and precedes the token mint",
	validateIdx >= 0 && mintIdx >= 0 && validateIdx < mintIdx,
	`validate at char ${validateIdx}, mint at ${mintIdx}`
);
ok(
	"the validation enforces the expected character set",
	text.includes("^[A-Za-z0-9._/-]+$"),
	"expected ^[A-Za-z0-9._/-]+$ in the workflow"
);
ok(
	"the branch reaches run: steps through env only (HEAD_BRANCH/BASE_BRANCH mappings present)",
	(text.match(/HEAD_BRANCH: \$\{\{ steps\.target\.outputs\.branch \}\}/g) || []).length >= 2
);

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("feature-pr-input-safety: all checks passed");
