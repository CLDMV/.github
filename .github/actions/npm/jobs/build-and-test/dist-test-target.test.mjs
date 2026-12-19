/**
 * @fileoverview Static check: the opt-in dist test run (`test_target: dist`,
 * docs/conventions/dist-tests.md) is wired end to end and ordered correctly.
 * The composite's dist-mode sequence must run the build and the cache save
 * before src/ is hidden, snapshot the build output before src/ is hidden,
 * then tests, then an always() restore of src/, then a restore of the
 * post-build snapshot (success only) before the satellites and pack; no
 * NODE_ENV / --conditions injection reaches the dist run; and every hop
 * (workflow-ci, reusable-build-and-test, workflow-publish, the extra-os legs)
 * forwards both inputs.
 * Run: node .github/actions/npm/jobs/build-and-test/dist-test-target.test.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..", "..", "..", "..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const composite = read(".github", "actions", "npm", "jobs", "build-and-test", "action.yml");
const workflowCi = read(".github", "workflows", "workflow-ci.yml");
const reusable = read(".github", "workflows", "reusable-build-and-test.yml");
const workflowPublish = read(".github", "workflows", "workflow-publish.yml");
const localPublish = read(".github", "workflows", "local-publish.yml");
const runTestsYml = read(".github", "actions", "common", "steps", "run-tests", "action.yml");
const runTestsMjs = read(".github", "actions", "common", "steps", "run-tests", "action.mjs");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

/** The composite's steps, one text block per `    - ` item. */
function stepsOf(text) {
	const start = text.indexOf("  steps:");
	const lines = text.slice(start).split("\n").slice(1);
	const blocks = [];
	let current = null;
	for (const line of lines) {
		if (/^ {4}- /.test(line)) {
			current = [line];
			blocks.push(current);
		} else if (/^ {6,}/.test(line) || line.trim() === "" || /^\s*#/.test(line)) {
			if (current) current.push(line);
		} else {
			break;
		}
	}
	return blocks.map((block) => block.join("\n"));
}

const stepByName = (steps, name) => steps.find((step) => step.includes(`- name: ${name}\n`) || step.trimEnd() === `- name: ${name}`);
const stepIf = (step) => step.match(/^ {6}if: (.*)$/m)?.[1];
const withKeys = (step) => [...step.matchAll(/^ {8}([\w-]+): (.*)$/gm)].map(([, key, value]) => [key, value.trim()]);
const withValue = (step, key) => withKeys(step).find(([k]) => k === key)?.[1];

// ── The composite's inputs ──────────────────────────────────────────────────

ok("composite declares the test-target input", /^ {2}test-target:\n/m.test(composite));
ok("composite defaults test-target to src", / {2}test-target:\n(?:.*\n)*? {4}default: "src"/.test(composite));
ok("composite declares the dist-test-command input", /^ {2}dist-test-command:\n/m.test(composite));
ok("composite defaults dist-test-command to empty", / {2}dist-test-command:\n(?:.*\n)*? {4}default: ""/.test(composite));

// ── The resolver step ───────────────────────────────────────────────────────

const steps = stepsOf(composite);
const resolver = stepByName(steps, "Resolve test target");
ok("the composite resolves the test target", Boolean(resolver));
ok("the resolver validates the input", Boolean(resolver && resolver.includes("must be 'src' or 'dist'")));
ok("the resolver outputs the effective target", Boolean(resolver && resolver.includes('echo "target=$target"')));
ok("the resolver outputs the summary reason", Boolean(resolver && resolver.includes('echo "reason=$reason"')));
ok(
	"the resolver lists the summary reasons",
	Boolean(
		resolver &&
		["dist (src hidden)", "src (default)", "src (no build to test)", "src (sharded run)"].every((reason) => resolver.includes(reason))
	)
);
ok("the resolver reports an explicit src as the default", Boolean(resolver && !resolver.includes("test_target=src")));
ok(
	"the resolver falls back to src with a warning when there is no build",
	Boolean(
		resolver &&
		resolver.includes("::warning title=Test target::") &&
		resolver.includes("no build to test") &&
		resolver.includes("BUILD_COMMAND")
	)
);
ok(
	"the resolver reports an invalid target in its outputs before failing",
	Boolean(resolver && resolver.includes("target=invalid") && resolver.includes("reason=invalid (failed validation)"))
);

// ── The dist-mode step order ────────────────────────────────────────────────

const indexOf = (name) => steps.findIndex((step) => step.includes(`- name: ${name}`));
const preTests = indexOf("Run pre-build tests");
const saveCache = indexOf("Save build cache");
const snapshot = indexOf("Snapshot the build output for pack");
const hide = indexOf("Hide src for the dist test run");
const warn = indexOf("Warn on a hard-coded dev condition");
const postTests = indexOf("Run tests against dist");
const restore = indexOf("Restore src after the dist test run");
const restoreOutput = indexOf("Restore the build output for pack");
const satellites = indexOf("Build satellite packages");

ok(
	"every dist-mode step exists",
	[preTests, saveCache, snapshot, hide, warn, postTests, restore, restoreOutput, satellites].every((index) => index !== -1)
);
ok("pre-build tests run before the build (src order unchanged)", preTests < saveCache);
ok("dist mode: the cache save comes before the snapshot", saveCache !== -1 && saveCache < snapshot);
ok("dist mode: the snapshot comes before src/ is hidden", snapshot !== -1 && snapshot < hide);
ok("dist mode: src/ is hidden before the tests", hide < postTests);
ok("dist mode: the dev-condition warning comes before the tests", warn < postTests);
ok("dist mode: the tests come before the src/ restore", postTests < restore);
ok("dist mode: src/ is restored before the satellites run", restore < satellites);
ok(
	"dist mode: the build output is restored from the snapshot after the src/ restore and before the satellites",
	restore < restoreOutput && restoreOutput < satellites
);
ok(
	"the snapshot copies the published build output dirs",
	Boolean(steps[snapshot] && steps[snapshot].includes("for dir in dist lib build dist-packages") && steps[snapshot].includes("cp -a")),
	steps[snapshot]
);
// Pin the actual manifest write, not just the filename — the `: >` truncate
// lines also contain the filename, so a contains-check alone would pass with
// the write deleted.
ok("the snapshot records what it copied", Boolean(steps[snapshot] && steps[snapshot].includes('echo "$dir" >> "$snapshot/dirs.list"')));
ok(
	"the restore replaces the test-touched output with the snapshot",
	Boolean(
		steps[restoreOutput] && steps[restoreOutput].includes('rm -rf "$dir"') && steps[restoreOutput].includes('cp -a "$snapshot/$dir" "$dir"')
	),
	steps[restoreOutput]
);
ok(
	"a failed snapshot copy fails the job instead of skipping the dir in the manifest",
	Boolean(steps[snapshot] && steps[snapshot].includes("Snapshot build output failed")),
	steps[snapshot]
);
ok(
	"a failed restore copy fails the job instead of leaving a partial dir that passes the existence guard",
	Boolean(steps[restoreOutput] && steps[restoreOutput].includes("could not copy the snapshot")),
	steps[restoreOutput]
);
ok(
	"the restore fails when a snapshotted dir is missing after the restore",
	Boolean(steps[restoreOutput] && steps[restoreOutput].includes("was snapshotted but is missing")),
	steps[restoreOutput]
);
ok(
	"the restore is gated on dist mode and success only (no always(), unlike the src/ restore)",
	stepIf(steps[restoreOutput]) === "steps.test-target.outputs.target == 'dist'",
	stepIf(steps[restoreOutput])
);
ok(
	"the snapshot step is gated on dist mode (an always() here would snapshot mid-src-mode too)",
	stepIf(steps[snapshot]) === "steps.test-target.outputs.target == 'dist'",
	stepIf(steps[snapshot])
);
ok(
	"the hide-src step is gated on dist mode (hiding src/ in src mode would break the suite)",
	stepIf(steps[hide]) === "steps.test-target.outputs.target == 'dist'",
	stepIf(steps[hide])
);
ok(
	"the dev-condition warning step is gated on dist mode",
	stepIf(steps[warn]) === "steps.test-target.outputs.target == 'dist'",
	stepIf(steps[warn])
);
ok(
	"the run-tests-against-dist step is gated on dist mode (it injects CLDMV_TEST_TARGET=dist)",
	stepIf(steps[postTests]) === "steps.test-target.outputs.target == 'dist'",
	stepIf(steps[postTests])
);
// Pin the actual absence write, not just the filename — the `: >` truncate
// line also contains the filename, so a contains-check alone would pass with
// the write deleted.
ok(
	"the snapshot records the output dirs the build did not produce",
	Boolean(steps[snapshot] && steps[snapshot].includes('echo "$dir" >> "$snapshot/absent.list"')),
	steps[snapshot]
);
ok(
	"the restore removes output dirs the tests created that the build did not produce",
	Boolean(steps[restoreOutput] && steps[restoreOutput].includes("the build did not produce it and the tests created it")),
	steps[restoreOutput]
);
ok(
	"the snapshot clears a leftover snapshot dir before creating the fresh one",
	Boolean(steps[snapshot] && steps[snapshot].includes('rm -rf "$snapshot"\n        mkdir -p "$snapshot"')),
	steps[snapshot]
);
ok(
	"the hide step fails when a leftover hidden src copy exists instead of overwriting it",
	Boolean(steps[hide] && steps[hide].includes('if [ -e "$RUNNER_TEMP/src-hidden" ]') && steps[hide].includes("Hide src failed")),
	steps[hide]
);

const preTestsStep = steps[preTests];
const postTestsStep = steps[postTests];
const restoreStep = steps[restore];

ok("pre-build tests only run in src mode", stepIf(preTestsStep) === "steps.test-target.outputs.target == 'src'", stepIf(preTestsStep));
ok(
	"the src restore step runs always()",
	Boolean(restoreStep && stepIf(restoreStep)?.startsWith("always() && steps.test-target.outputs.target == 'dist'")),
	stepIf(restoreStep)
);
ok(
	"the dist run passes test-target: dist to run-tests",
	withValue(postTestsStep, "test-target") === "dist",
	JSON.stringify(withKeys(postTestsStep))
);
ok(
	"the dist run sets no environment input (no NODE_ENV / --conditions injection)",
	!("environment" in Object.fromEntries(withKeys(postTestsStep))),
	JSON.stringify(withKeys(postTestsStep))
);
ok(
	"the dist run reuses test-command when dist-test-command is empty",
	withValue(postTestsStep, "test-command") === "${{ inputs.dist-test-command != '' && inputs.dist-test-command || inputs.test-command }}",
	withValue(postTestsStep, "test-command")
);
ok("the hide step moves src/ to RUNNER_TEMP", Boolean(steps[hide] && steps[hide].includes('mv src "$RUNNER_TEMP/src-hidden"')));
ok("the restore step moves src/ back from RUNNER_TEMP", Boolean(restoreStep && restoreStep.includes('mv "$RUNNER_TEMP/src-hidden" src')));
ok("the restore step refuses a recreated src/", Boolean(restoreStep && restoreStep.includes("if [ -e src ]")));

// ── No --conditions injection in the dist run ───────────────────────────────

const warnStep = steps[warn];
ok(
	"the dev-condition warning matches the --conditions= form",
	Boolean(warnStep && warnStep.includes("*--conditions=*")),
	"the warn step must catch the inline form"
);
ok(
	"the dev-condition warning matches the space form and -C",
	Boolean(warnStep && warnStep.includes('" --conditions "') && warnStep.includes('" -C "')),
	"the warn step must catch both split forms"
);
ok(
	"the dev-condition warning matches the attached -C forms",
	Boolean(warnStep && warnStep.includes('" -C="*') && warnStep.includes("attached_conditions=' -C[0-9A-Za-z]'")),
	"the warn step must catch -C=<value> and -C<value>"
);

ok(
	"run-tests decides the env through the pure helper",
	runTestsMjs.includes("resolveTestEnv({ testTarget, environment, command: testCommand })")
);
ok(
	"run-tests sets CLDMV_TEST_TARGET=dist in dist mode",
	read(".github", "actions", "common", "steps", "run-tests", "env.mjs").includes('CLDMV_TEST_TARGET: "dist"')
);
ok("run-tests declares the test-target input", /^ {2}test-target:\n/m.test(runTestsYml));

// ── The summary ─────────────────────────────────────────────────────────────

const summaryStep = steps.find((step) => step.includes("summary.mjs"));
ok(
	"the summary reads the test target reason",
	Boolean(summaryStep && withValue(summaryStep, "TEST_TARGET") === "${{ steps.test-target.outputs.reason }}")
);
ok(
	"the summary's test outcome covers either run position",
	Boolean(
		summaryStep &&
		withValue(summaryStep, "PRE_TESTS_OUTCOME")?.includes("steps.post-tests.outcome") &&
		withValue(summaryStep, "PRE_TESTS_OUTCOME")?.includes("steps.pre-tests.outcome")
	),
	withValue(summaryStep, "PRE_TESTS_OUTCOME")
);
const summaryMjs = read(".github", "actions", "npm", "jobs", "build-and-test", "summary.mjs");
ok("the summary prints the target and the reason", summaryMjs.includes("Test target:"));
ok("the summary labels the dist run's tests", summaryMjs.includes("against dist/"));

// ── Every hop forwards both inputs ──────────────────────────────────────────

ok("workflow-ci declares test_target", /^ {12}test_target:\n/m.test(workflowCi));
ok("workflow-ci declares dist_test_command", /^ {12}dist_test_command:\n/m.test(workflowCi));
ok("workflow-ci forwards test_target to the reusable", workflowCi.includes("test_target: ${{ inputs.test_target }}"));
ok("workflow-ci forwards dist_test_command to the reusable", workflowCi.includes("dist_test_command: ${{ inputs.dist_test_command }}"));
ok("workflow-ci forwards test-target to the extra-os legs", workflowCi.includes("test-target: ${{ inputs.test_target }}"));
ok(
	"workflow-ci forwards dist-test-command to the extra-os legs",
	workflowCi.includes("dist-test-command: ${{ inputs.dist_test_command }}")
);

ok("the reusable declares test_target", /^ {12}test_target:\n/m.test(reusable));
ok("the reusable declares dist_test_command", /^ {12}dist_test_command:\n/m.test(reusable));
ok(
	"the reusable forwards test-target on both composite call sites",
	(reusable.match(/test-target: \$\{\{ inputs\.test_target \}\}/g) || []).length === 2
);
ok(
	"the reusable forwards dist-test-command on both composite call sites",
	(reusable.match(/dist-test-command: \$\{\{ inputs\.dist_test_command \}\}/g) || []).length === 2
);

ok("workflow-publish declares test_target", /^ {12}test_target:\n/m.test(workflowPublish));
ok("workflow-publish declares dist_test_command", /^ {12}dist_test_command:\n/m.test(workflowPublish));
ok("workflow-publish forwards test_target", workflowPublish.includes("test_target: ${{ inputs.test_target }}"));
ok("workflow-publish forwards dist_test_command", workflowPublish.includes("dist_test_command: ${{ inputs.dist_test_command }}"));

// workflow-publish runs from the pushed commit on this repo, but its
// reusable-build-and-test call resolves @v4 to the release tag, whose copy
// predates test_target/dist_test_command ("Pin, then flip" in
// docs/conventions/new-internal-actions.md). The call must stay pinned to a
// next SHA — with the pin comment — until a release moves v4, then flip back.
const publishBuildAndTestUses = workflowPublish.match(
	/^ *# pinned until the next release, then @v4\n *uses: CLDMV\/\.github\/\.github\/workflows\/reusable-build-and-test\.yml@([0-9a-f]{40})$/m
);
ok(
	"workflow-publish pins the reusable-build-and-test call to a SHA with the pin comment",
	publishBuildAndTestUses !== null,
	publishBuildAndTestUses ? "" : "expected '# pinned until the next release, then @v4' above a 40-char-SHA uses line"
);

// local-publish.yml mirrors workflow-publish's with: keys (the drift test
// requires it), and calls the local reusable directly.
ok("local-publish mirrors test_target", localPublish.includes('test_target: "src"'));
ok("local-publish mirrors dist_test_command", localPublish.includes('dist_test_command: ""'));

// ── Descriptions say what each mode does ────────────────────────────────────

ok(
	"the stale test_environment description is gone everywhere",
	[composite, workflowCi, reusable, workflowPublish].every((text) => !text.includes("affects NODE_ENV"))
);
ok("the stale test-command description is gone", !composite.includes("Command to run pre-build tests"));
const descNear = (text, decl, within = 1200) => {
	const at = text.indexOf(decl);
	return at === -1 ? "" : text.slice(at, at + within);
};
ok(
	"the composite's test-environment description names both modes",
	descNear(composite, "  test-environment:\n").includes("src mode") && descNear(composite, "  test-environment:\n").includes("dist mode")
);
ok(
	"workflow-ci's test-environment description names both modes",
	descNear(workflowCi, "            test_environment:\n").includes("src mode") &&
		descNear(workflowCi, "            test_environment:\n").includes("dist mode")
);

// ── Satellites and docs notes ───────────────────────────────────────────────

const doc = read("docs", "conventions", "dist-tests.md");
ok("the doc records that satellites are not tested separately", doc.includes("not tested separately"));
ok("the doc records that browser tests are unchanged", doc.includes("browser-test job is unchanged"));
ok("the doc records that coverage stays on src", doc.includes("Coverage stays on src"));
ok("the doc records the future default flip and devCondition()", doc.includes("devCondition()"));
ok(
	"the examples ci.yml lists the opt-in lines commented out",
	/# test_target: "dist"/.test(read("examples", "individual-repo-workflows", "core-cicd", "ci.yml")) &&
		/# dist_test_command:/.test(read("examples", "individual-repo-workflows", "core-cicd", "ci.yml"))
);

if (failures > 0) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll dist-test-target checks passed");
