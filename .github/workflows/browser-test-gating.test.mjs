// @fileoverview The browser test legs in workflow-ci.yml (#719): off by
// default, on every run the single browser test job covers once
// `browser_test_browsers` is set, independent of coverage, and never alongside
// that single job. This evaluates the real `if:` and `with:` expressions.
// Run: node .github/workflows/browser-test-gating.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const lines = fs.readFileSync(path.join(here, "workflow-ci.yml"), "utf8").split("\n");

function job(name) {
	const start = lines.indexOf(`    ${name}:`);
	assert.notEqual(start, -1, `job ${name} exists`);
	const length = lines.slice(start + 1).findIndex((line) => /^ {4}\S/.test(line));
	return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join("\n");
}
function jobIf(text) {
	const block = text.match(/^ {8}if: \|\n((?: {12}.*\n)+)/m);
	const expression = block ? block[1].replace(/\s+/g, " ").trim() : text.match(/^ {8}if: \$\{\{ (.*) \}\}$/m)?.[1];
	assert.ok(expression, "job has an if:");
	return expression;
}
function evaluate(expression, context) {
	const js = expression.replace(/'[^']*'|\b(?:inputs|needs)(?:\.[\w-]+)+/g, (token) =>
		token.startsWith("'") ? token : JSON.stringify(String(token.split(".").reduce((value, key) => value?.[key], context) ?? ""))
	);
	return Function("cancelled", `return (${js});`)(() => false);
}
const context = (inputs = {}, needs = {}) => ({
	inputs: { browser_test_command: "npm run b", browser_test_browsers: "[]", ...inputs },
	needs: {
		"sync-gate": { outputs: { is_master_sync: "false" } },
		"paths-gate": { outputs: { docs_only: "false", no_node: "false" } },
		"commit-gate": { outputs: { should_skip: "false" } },
		"browser-test": { result: "skipped" },
		"browser-test-plan": { result: "skipped", outputs: {} },
		"browser-test-legs": { result: "skipped" },
		...needs
	}
});
const check = (name, actual, expected) => {
	assert.deepEqual(actual, expected, name);
	console.log(`  ✅ ${name}`);
};

const single = job("browser-test");
const plan = job("browser-test-plan");
const legs = job("browser-test-legs");
const summary = job("summary");
const LIST = '["chromium","firefox"]';
const starts = (ctx) => [evaluate(jobIf(single), ctx), evaluate(jobIf(plan), ctx)];

check("list off: only the single job", starts(context()), [true, false]);
check("list empty: only the single job", starts(context({ browser_test_browsers: "" })), [true, false]);
check("list set: only the plan", starts(context({ browser_test_browsers: LIST })), [false, true]);
check("no command: neither", starts(context({ browser_test_command: "", browser_test_browsers: LIST })), [false, false]);
for (const [name, gate] of [
	["docs-only", { "paths-gate": { outputs: { docs_only: "true", no_node: "false" } } }],
	["no Node project", { "paths-gate": { outputs: { docs_only: "false", no_node: "true" } } }],
	["master sync", { "sync-gate": { outputs: { is_master_sync: "true" } } }],
	["bump commit", { "commit-gate": { outputs: { should_skip: "true" } } }]
]) {
	check(`${name}: no single job`, evaluate(jobIf(single), context({}, gate)), false);
	check(`${name}: no plan`, evaluate(jobIf(plan), context({ browser_test_browsers: LIST }, gate)), false);
}
check("the plan's if reads neither the event nor coverage", /github\.|coverage/.test(jobIf(plan)), false);
check("the plan survives a skipped coverage plan", jobIf(plan).startsWith("!cancelled() &&"), true);
check("the plan waits for the coverage plan", /needs: \[sync-gate, paths-gate, commit-gate, browser-coverage-plan\]/.test(plan), true);
for (const [input, output] of [
	["coverage_run", "run"],
	["coverage_browsers", "browsers"]
]) {
	check(
		`the plan reads the coverage plan's ${output}`,
		plan.includes(`${input}: \${{ needs.browser-coverage-plan.outputs.${output} }}`),
		true
	);
}

const planned = (outputs, result = "success", legResult = "skipped") =>
	context({ browser_test_browsers: LIST }, { "browser-test-plan": { result, outputs }, "browser-test-legs": { result: legResult } });
check("legs run when the plan says so", evaluate(jobIf(legs), planned({ run: "true" })), true);
check("legs don't run when coverage has them all", evaluate(jobIf(legs), planned({ run: "false" })), false);
check("legs don't run after a failed plan", evaluate(jobIf(legs), planned({}, "failure")), false);
check("legs set TEST_BROWSER", legs.includes("TEST_BROWSER: ${{ matrix.browser }}"), true);
check("one failed leg doesn't cancel the others", legs.includes("fail-fast: false"), true);
const steps = (text) =>
	text
		.slice(text.indexOf("        steps:\n"))
		.replace(/^ *#.*\n/gm, "")
		.trim();
check("the legs run the same steps as the single job", steps(legs), steps(single));

const result = summary.match(/browser-test-result: \$\{\{ (.*) \}\}/)?.[1];
check("the summary waits for the legs", /needs: \[.* browser-test-plan, browser-test-legs,/.test(summary), true);
check("summary: no command, no row", evaluate(result, context({ browser_test_command: "" })), "");
check("summary: single job's result", evaluate(result, context({}, { "browser-test": { result: "failure" } })), "failure");
check("summary: legs' result", evaluate(result, planned({ run: "true" }, "success", "failure")), "failure");
check("summary: legs passed", evaluate(result, planned({ run: "true" }, "success", "success")), "success");
check("summary: a failed plan is a failure", evaluate(result, planned({}, "failure")), "failure");

console.log("\nAll browser test gating checks passed");
