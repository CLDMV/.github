// @fileoverview Fleet-safety contract for the #723 test-skip rollup: the OLD
// template mirror must never green-light a run that didn't pass. The old
// mirror checks NO_NODE before CI_RESULT, so the reusable's `no_node` output
// is the only thing that can green-light a cancelled run — the rollup has to
// fold cancelled runs away from `true` (and away from a green light of any
// kind). The script below is the old template's mirror embedded verbatim from
// examples/individual-repo-workflows/core-cicd/ci.yml at 8054e92f8 — the
// commit #723 branches from, i.e. the last template state every current
// consumer runs until it re-syncs. Embedded as a fixture rather than
// extracted with `git show` so the test is hermetic: the test chain runs in
// pods that carry no .git directory.
// Run: node .github/workflows/test-skip-old-mirror.test.mjs

import { spawnSync } from "node:child_process";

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

/**
 * Run the old mirror script against one rollup-output scenario.
 * @param {Record<string, string>} env - The values the old mirror reads.
 * @returns {number|null} Exit status.
 */
function runMirror(env) {
	return spawnSync("bash", ["-c", OLD_MIRROR], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			OWNS_STATUS: "true",
			OWNER_RESULT: "success",
			IS_MASTER_SYNC: "",
			DOCS_ONLY: "",
			NO_NODE: "",
			CI_RESULT: "",
			...env
		}
	}).status;
}

let failures = 0;
const cases = [
	{
		name: "a passing run green-lights",
		env: { CI_RESULT: "success", DOCS_ONLY: "false", NO_NODE: "false" },
		expected: 0
	},
	{
		name: 'a test-skipped change green-lights on no_node (the old mirror can\'t name the reason — its log says "No Node project")',
		env: { CI_RESULT: "skipped", NO_NODE: "true", TEST_SKIP: "true" },
		expected: 0
	},
	{
		name: "a docs-only change green-lights (an empty diff sets docs_only and no_node; the old mirror checks no_node first, so the reason line is wrong there too)",
		env: { CI_RESULT: "skipped", DOCS_ONLY: "true", NO_NODE: "true" },
		expected: 0
	},
	{
		name: "a repo with no Node project green-lights on no_node",
		env: { CI_RESULT: "skipped", NO_NODE: "true" },
		expected: 0
	},
	{
		name: "a failed ci leg on a test-skipped change goes red (the rollup folds a failed leg to no_node=false)",
		env: { CI_RESULT: "failure", DOCS_ONLY: "false", NO_NODE: "false", TEST_SKIP: "true" },
		expected: 1
	},
	{
		name: "a run cancelled while a cheap leg was running goes red (the cancelled leg folds no_node=false)",
		env: { CI_RESULT: "cancelled", DOCS_ONLY: "false", NO_NODE: "false", TEST_SKIP: "true" },
		expected: 1
	},
	{
		name: "a run cancelled before the cheap legs started goes red (#724: the rollup's cancellation fold keeps no_node=false — before the fold it computed true here and the old mirror exited 0 on a cancelled run)",
		env: { CI_RESULT: "cancelled", DOCS_ONLY: "false", NO_NODE: "false", TEST_SKIP: "true" },
		expected: 1
	},
	{
		name: 'a skipped ci result with no skip reason goes red ("produced no pass/fail")',
		env: { CI_RESULT: "skipped", DOCS_ONLY: "false", NO_NODE: "false" },
		expected: 1
	}
];

for (const { name, env, expected } of cases) {
	const status = runMirror(env);
	if (status === expected) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.error(`  ❌ ${name}\n     expected exit ${expected}, got ${status}`);
	}
}

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
