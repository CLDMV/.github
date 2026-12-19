// @fileoverview Fleet-safety contract for the #723 test-skip rollup: the OLD
// template mirror must never green-light a run that didn't pass. The old
// mirror checks NO_NODE before CI_RESULT, so the reusable's `no_node` output
// is the only thing that can green-light a cancelled run — the rollup has to
// keep it away from `true` on every incomplete run. Each scenario's NO_NODE
// here is DERIVED the way the workflow derives it — the rollup job's `if`
// (a skipped rollup leaves the workflow-level output empty) applied first,
// then the `no_node` output expression — and only that value is fed to the
// mirror, so a rollup change that green-lights an incomplete run fails this
// test on its own (hand-written NO_NODE values would keep passing). The
// script below is the old template's mirror embedded verbatim from
// examples/individual-repo-workflows/core-cicd/ci.yml at 8054e92f8 — the
// commit #723 branches from, i.e. the last template state every current
// consumer runs until it re-syncs. Embedded as a fixture rather than
// extracted with `git show` so the test is hermetic: the test chain runs in
// pods that carry no .git directory.
// Run: node .github/workflows/test-skip-old-mirror.test.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const ci = fs.readFileSync(path.join(here, "workflow-ci.yml"), "utf8");

// Verbatim `run: |` body of the old template's required-check job at
// 8054e92f8, dedented from its 16-space YAML indent. Backticks in the
// comments are escaped for the template literal.
const OLD_MIRROR = `# In-repo PR whose head SHA the push run tested (a feature PR, or
# a release PR at anything but the bump commit): the push run
# reports \`✅ Required PR Check\`. This job runs under the
# \`⏭️ Required PR Check (reported by the push run)\` name and
# must not gate anything.
if [ "$OWNS_STATUS" != "true" ]; then
  echo "In-repo PR event — the push run reports ✅ Required PR Check for this SHA."
  exit 0
fi
# The ownership decision itself failed; ci never ran.
if [ "$OWNER_RESULT" != "success" ]; then
  echo "🧭 CI Status Owner did not succeed ($OWNER_RESULT), so CI didn't run; treating as failure."
  exit 1
fi
echo "ci.result=$CI_RESULT  docs_only=$DOCS_ONLY  is_master_sync=$IS_MASTER_SYNC  no_node=$NO_NODE"
# next/hotfixes was force-synced to master — head SHA matches the
# default branch, nothing new to test, green-light without running CI.
if [ "$IS_MASTER_SYNC" = "true" ]; then
  echo "Branch tip matches master — Required PR Check passes without running CI."
  exit 0
fi
# Repo has no Node project (\`node_project: false\`) — the reusable
# skipped the Node chain on purpose and exported no_node=true.
if [ "$NO_NODE" = "true" ]; then
  echo "No Node project (node_project: false) — Required PR Check passes without running the Node chain."
  exit 0
fi
# Docs-only PR — the reusable skipped the heavy chain and exported
# docs_only=true. Green-light Required PR Check so the ruleset
# doesn't block a docs change.
if [ "$DOCS_ONLY" = "true" ]; then
  echo "Docs-only change — Required PR Check passes without running CI."
  exit 0
fi
if [ "$CI_RESULT" = "success" ]; then
  echo "Reusable CI passed."
  exit 0
elif [ "$CI_RESULT" = "failure" ] || [ "$CI_RESULT" = "cancelled" ]; then
  echo "Reusable CI did not pass."
  exit 1
else
  # covers 'skipped' or undefined; force red to avoid silent green
  echo "Reusable CI produced no pass/fail; treating as failure."
  exit 1
fi`;

// Context paths, literals, comparisons, !, &&, ||, always(), cancelled() and
// format('refs/heads/{0}', x) mean the same in JavaScript here (same
// evaluator as test-skip-gating.test.mjs, with cancelled() parameterized so
// a scenario can model a cancelled run).
function evaluate(expression, context, { cancelled = false } = {}) {
	const js = expression
		.replace(/format\('refs\/heads\/\{0\}', inputs\.default_branch\)/g, "'refs/heads/' + inputs_default_branch")
		.replace(/'[^']*'|\b(?:inputs|needs|github|vars|steps|jobs)(?:\.[\w-]+)+|\binputs_default_branch\b/g, (token) => {
			if (token.startsWith("'")) return token;
			if (token === "inputs_default_branch") return JSON.stringify(context.inputs.default_branch);
			const value = token.split(".").reduce((v, key) => v?.[key], context);
			return typeof value === "boolean" || typeof value === "number" ? String(value) : JSON.stringify(value ?? "");
		});
	return Function(
		"cancelled",
		"always",
		"contains",
		`return (${js});`
	)(
		() => cancelled,
		() => true,
		(haystack, needle) => String(haystack).toLowerCase().includes(String(needle).toLowerCase())
	);
}

function job(text, name) {
	const lines = text.split("\n");
	const start = lines.indexOf(`    ${name}:`);
	if (start === -1) return "";
	const length = lines.slice(start + 1).findIndex((line) => line !== "" && !line.startsWith("     ") && !line.startsWith("    #"));
	return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join("\n");
}

const rollup = job(ci, "required-check");
// The `if` is read with or without its `${{ }}` wrapper, so a rollup whose
// if no longer evaluates per-run (a bare `always()` again, say) still runs
// the scenarios and fails them on the derived no_node, instead of bailing
// out at the extraction guard.
const rollupIf = rollup.match(/^ {8}if: \$\{\{ (.*) \}\}$/m)?.[1] ?? rollup.match(/^ {8}if: (.*)$/m)?.[1] ?? "";
const noNodeExpr = rollup.match(/^\s*no_node: \$\{\{ (.*) \}\}$/m)?.[1] ?? "";

// The rollup's `needs`, per scenario. The defaults model a healthy run; a
// scenario overrides the leg/gate results and the paths-gate outputs it
// changes.
const defaultNeeds = {
	"sync-gate": { result: "success", outputs: { is_master_sync: "false" } },
	"paths-gate": { result: "success", outputs: { docs_only: "false", no_node: "false", test_skip: "false" } },
	"commit-gate": { result: "success", outputs: { should_skip: "false" } },
	"commit-subjects": { result: "success", outputs: { ok: "true" } },
	"type-check": { result: "success" },
	"lint-format": { result: "success" },
	ci: { result: "success" },
	summary: { result: "success" }
};

/**
 * Compute the workflow-level no_node output for one scenario, exactly as the
 * workflow computes it: the rollup job's `if` runs first (a skipped rollup
 * leaves the workflow-level output empty), then the output expression.
 * @param {object} scenario
 * @param {boolean} [scenario.cancelled] - The run was cancelled.
 * @param {object} [scenario.needs] - Per-job result/output overrides.
 * @param {object} [scenario.inputs] - Workflow-input overrides.
 * @returns {string} The no_node value the caller's mirror reads.
 */
function rollupNoNode({ cancelled = false, needs = {}, inputs = {} } = {}) {
	const context = {
		inputs: { python_test_command: "", node_project: true, default_branch: "master", ...inputs },
		needs: { ...defaultNeeds, ...needs }
	};
	if (!evaluate(rollupIf, context, { cancelled })) return "";
	return String(evaluate(noNodeExpr, context));
}

/**
 * Run the old mirror script against one rollup-output scenario.
 * @param {object} env - The values the old mirror reads.
 * @returns {number|null} Exit status.
 */
function runMirror({ noNode, docsOnly, isMasterSync, ciResult }) {
	return spawnSync("bash", ["-c", OLD_MIRROR], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			OWNS_STATUS: "true",
			OWNER_RESULT: "success",
			IS_MASTER_SYNC: isMasterSync ?? "",
			DOCS_ONLY: docsOnly ?? "",
			NO_NODE: noNode ?? "",
			CI_RESULT: ciResult ?? ""
		}
	}).status;
}

let failures = 0;
const cases = [
	{
		name: "a passing run green-lights",
		ciResult: "success",
		expected: 0
	},
	{
		name: 'a test-skipped change green-lights on no_node (the old mirror can\'t name the reason — its log says "No Node project")',
		needs: {
			"paths-gate": { result: "success", outputs: { docs_only: "false", test_skip: "true" } },
			ci: { result: "skipped" }
		},
		ciResult: "skipped",
		expected: 0
	},
	{
		name: "a docs-only change green-lights (an empty diff sets docs_only and no_node; the old mirror checks no_node first, so the reason line is wrong there too)",
		needs: {
			"paths-gate": { result: "success", outputs: { docs_only: "true", test_skip: "true" } },
			"type-check": { result: "skipped" },
			"lint-format": { result: "skipped" },
			ci: { result: "skipped" },
			summary: { result: "skipped" }
		},
		ciResult: "skipped",
		expected: 0
	},
	{
		name: "a repo with no Node project green-lights on no_node",
		inputs: { node_project: "false" },
		needs: {
			"type-check": { result: "skipped" },
			"lint-format": { result: "skipped" },
			ci: { result: "skipped" },
			summary: { result: "skipped" }
		},
		ciResult: "skipped",
		expected: 0
	},
	{
		name: "a failed ci leg on a test-skipped change goes red (the rollup folds a failed leg to no_node=false)",
		needs: {
			"paths-gate": { result: "success", outputs: { docs_only: "false", test_skip: "true" } },
			ci: { result: "failure" }
		},
		ciResult: "failure",
		expected: 1
	},
	{
		name: "a run cancelled while a cheap leg was running goes red (the rollup's !cancelled() if skips it, so no_node is empty and the mirror falls through to the cancelled result)",
		cancelled: true,
		needs: {
			"paths-gate": { result: "success", outputs: { docs_only: "false", test_skip: "true" } },
			"type-check": { result: "cancelled" }
		},
		ciResult: "cancelled",
		expected: 1
	},
	{
		name: "a run cancelled before the cheap legs started goes red (#724: the skipped rollup keeps no_node empty — before the !cancelled() if the rollup computed true here and the old mirror exited 0 on a cancelled run)",
		cancelled: true,
		needs: {
			"paths-gate": { result: "success", outputs: { docs_only: "false", test_skip: "true" } },
			"type-check": { result: "skipped" },
			"lint-format": { result: "skipped" },
			ci: { result: "skipped" },
			summary: { result: "skipped" }
		},
		ciResult: "cancelled",
		expected: 1
	},
	{
		name: 'a skipped ci result with no skip reason goes red ("produced no pass/fail")',
		needs: {
			"commit-gate": { result: "success", outputs: { should_skip: "true" } },
			"type-check": { result: "skipped" },
			"lint-format": { result: "skipped" },
			ci: { result: "skipped" },
			summary: { result: "skipped" }
		},
		ciResult: "skipped",
		expected: 1
	}
];

if (!rollupIf || !noNodeExpr) {
	console.error("  ❌ could not extract the rollup's `if` or `no_node` expression from workflow-ci.yml");
	console.error(`     if: ${JSON.stringify(rollupIf)}`);
	console.error(`     no_node: ${JSON.stringify(noNodeExpr.slice(0, 80))}…`);
	process.exit(1);
}

for (const { name, cancelled = false, needs = {}, inputs = {}, ciResult, expected } of cases) {
	const gate = needs["paths-gate"]?.outputs ?? {};
	const noNode = rollupNoNode({ cancelled, needs, inputs });
	const status = runMirror({
		noNode,
		docsOnly: gate.docs_only ?? "",
		isMasterSync: needs["sync-gate"]?.outputs?.is_master_sync ?? "",
		ciResult
	});
	if (status === expected) console.log(`  ✅ ${name} (no_node=${JSON.stringify(noNode)})`);
	else {
		failures++;
		console.error(`  ❌ ${name}\n     derived no_node=${JSON.stringify(noNode)}, expected exit ${expected}, got ${status}`);
	}
}

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
