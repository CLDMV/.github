// @fileoverview CI test-skip paths (#723): repo-declared globs whose changes
// run only the cheap legs. The heavy jobs (ci, coverage, browser legs,
// extra-os, python-test, shard artifacts) must skip on test_skip, while type
// check, lint/format and the summary must NOT — they read `node_project`
// directly instead of the no_node output, which folds test_skip in for the
// heavy jobs and for the caller's Required PR Check mirror. This evaluates
// the real `if:` and `with:` expressions and asserts the output wiring.
// Run: node .github/workflows/test-skip-gating.test.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ci = fs.readFileSync(path.join(here, "workflow-ci.yml"), "utf8");
const summaryAction = fs.readFileSync(path.join(here, "../actions/workflows/ci-summary/action.mjs"), "utf8");
const summaryActionYml = fs.readFileSync(path.join(here, "../actions/workflows/ci-summary/action.yml"), "utf8");
const pathsGateYml = fs.readFileSync(path.join(here, "../actions/common/steps/paths-gate/action.yml"), "utf8");
const pathsGateMjs = fs.readFileSync(path.join(here, "../actions/common/steps/paths-gate/action.mjs"), "utf8");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

// Context paths, literals, comparisons, !, &&, ||, always(), cancelled() and
// format('refs/heads/{0}', x) mean the same in JavaScript here.
function evaluate(expression, context) {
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
		() => false,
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
const jobIf = (text) => {
	const folded = text.match(/^ {8}if: [>|]\n((?: {12}.*\n)+)/m);
	if (folded)
		return folded[1]
			.split("\n")
			.map((line) => line.trim())
			.join(" ")
			.trim();
	return text.match(/^ {8}if: \$\{\{ (.*) \}\}$/m)?.[1] ?? text.match(/^ {8}if: (.*)$/m)?.[1];
};
const withValue = (text, key) => text.match(new RegExp(`^\\s+${key}: \\$\\{\\{ (.*) \\}\\}$`, "m"))?.[1];

const base = (inputs = {}, needs = {}) => ({
	inputs: {
		node_project: true,
		python_test_command: "",
		skip_type_check: false,
		browser_test_command: "",
		browser_test_browsers: "[]",
		browser_coverage_browsers: "[]",
		browser_coverage_command: "",
		coverage_shards: 1,
		test_shards: 1,
		enable_coverage_badge: true,
		enable_coverage_pr_comment: true,
		default_branch: "master",
		...inputs
	},
	vars: {},
	github: { event_name: "push", ref: "refs/heads/next", head_ref: "", repository: "CLDMV/x", event: {} },
	needs: {
		"sync-gate": { result: "success", outputs: { is_master_sync: "false" } },
		"paths-gate": { result: "success", outputs: { docs_only: "false", no_node: "false", test_skip: "false" } },
		"commit-gate": { result: "success", outputs: { should_skip: "false" } },
		"commit-subjects": { result: "success", outputs: { ok: "true" } },
		"type-check": { result: "success" },
		summary: { result: "success" },
		"browser-coverage-plan": { result: "skipped", outputs: {} },
		"browser-coverage": { result: "skipped" },
		"coverage-shards-plan": { result: "skipped", outputs: {} },
		"coverage-shard": { result: "skipped" },
		ci: { result: "success" },
		browserTest: { result: "skipped" },
		"browser-test": { result: "skipped" },
		"browser-test-plan": { result: "skipped" },
		"browser-test-legs": { result: "skipped" },
		"extra-os": { result: "skipped" },
		"lint-format": { result: "skipped" },
		"coverage-badge": { result: "success" },
		"coverage-pr-comment": { result: "success" },
		...needs
	}
});
// The workflow-level outputs read the `jobs` context, not `needs` — mirror
// the jobs the no_node expression reads from the same overrides.
const withJobs = (ctx) => ({
	...ctx,
	jobs: {
		"commit-subjects": ctx.needs["commit-subjects"],
		"paths-gate": ctx.needs["paths-gate"],
		ci: ctx.needs.ci,
		"type-check": ctx.needs["type-check"],
		"lint-format": ctx.needs["lint-format"]
	}
});

console.log("paths-gate job wiring");
const pathsGate = job(ci, "paths-gate");
ok("the gate emits test_skip", pathsGate.includes("test_skip: ${{ steps.gate.outputs.test_skip }}"));
ok(
	"the gate's no_node folds test_skip in",
	pathsGate.includes(
		"(inputs.node_project == false || inputs.node_project == 'false' || steps.gate.outputs.test_skip == 'true') && 'true' || 'false'"
	),
	pathsGate.match(/no_node: .*/)?.[0]
);
for (const [key, expected] of [
	["paths_ignore", "inputs.paths_ignore"],
	["test_skip_paths", "inputs.test_skip_paths"],
	["test_skip_paths_variable", "vars.CLDMV_TEST_SKIP_PATHS"],
	["test_skip_default", "inputs.default_test_skip_paths"]
]) {
	ok(`the gate step passes ${key}`, withValue(pathsGate, key) === expected, withValue(pathsGate, key));
}
ok(
	"the node_project note keeps its own condition",
	pathsGate.includes("if: inputs.node_project == false || inputs.node_project == 'false'")
);

console.log("workflow outputs");
ok("the workflow-level no_node reads the required-check rollup", /value: \$\{\{ jobs\.required-check\.outputs\.no_node \}\}/.test(ci));
ok("a test_skip output exists", /test_skip:\n {16}description: "true when every changed file matched/.test(ci));

const rollup = job(ci, "required-check");
const noNodeLine = rollup.split("\n").find((l) => l.includes("no_node: ${{ ((needs.ci.result != 'success'")) ?? "";
const noNodeExpr = noNodeLine.replace(/^\s*no_node: \$\{\{ /, "").replace(/ \}\}$/, "");
if (noNodeExpr) {
	const inner = noNodeExpr.replace(/^no_node: \$\{\{ /, "").replace(/ \}\}$/, "");
	ok(
		"a failed or cancelled leg or gate folds no_node to false (gates, ci, type check, lint/format, commit subjects, summary)",
		/needs\.ci\.result != 'success' && needs\.ci\.result != 'skipped' \|\| needs\.type-check\.result != 'success' && needs\.type-check\.result != 'skipped' \|\| needs\.lint-format\.result != 'success' && needs\.lint-format\.result != 'skipped' \|\| needs\.commit-subjects\.result != 'success' && needs\.commit-subjects\.result != 'skipped' \|\| needs\.summary\.result != 'success' && needs\.summary\.result != 'skipped' \|\| needs\.paths-gate\.result != 'success' && needs\.paths-gate\.result != 'skipped' \|\| needs\.sync-gate\.result != 'success' && needs\.sync-gate\.result != 'skipped' \|\| needs\.commit-gate\.result != 'success' && needs\.commit-gate\.result != 'skipped'/.test(
			inner
		)
	);
	ok(
		"the rollup still folds test_skip in (with the python guard)",
		/inputs\.python_test_command != '' && needs\.paths-gate\.outputs\.test_skip != 'true'\) && 'false' \|\| \(\(inputs\.node_project == false \|\| inputs\.node_project == 'false' \|\| needs\.paths-gate\.outputs\.test_skip == 'true'\) && 'true' \|\| 'false'\)/.test(
			inner
		)
	);
	ok("the rollup runs even when legs skip or fail (if: always())", /^ {8}if: always\(\)$/m.test(rollup));
	ok(
		"the rollup needs the legs and gates it folds",
		/needs: \[sync-gate, paths-gate, commit-gate, commit-subjects, type-check, lint-format, ci, summary\]/.test(rollup)
	);
	ok(
		"no_node=false when the type check was cancelled (old mirrors red-light a cancelled run too)",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "", node_project: true },
					{
						"paths-gate": { result: "success", outputs: { test_skip: "true" } },
						"type-check": { result: "cancelled" },
						"lint-format": { result: "success" },
						ci: { result: "success" },
						"commit-subjects": { result: "success", outputs: { ok: "true" } }
					}
				)
			)
		) === "false"
	);
	ok(
		"no_node=false when the summary job failed on a test-skipped change",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "", node_project: true },
					{
						"paths-gate": { result: "success", outputs: { test_skip: "true" } },
						"type-check": { result: "success" },
						"lint-format": { result: "success" },
						ci: { result: "success" },
						summary: { result: "failure" },
						"commit-subjects": { result: "success", outputs: { ok: "true" } }
					}
				)
			)
		) === "false"
	);
	ok(
		"no_node=false when the paths-gate job failed (its outputs are empty; the expression must not compute true from the inputs alone)",
		evaluate(
			inner,
			withJobs(base({ python_test_command: "", node_project: "false" }, { "paths-gate": { result: "failure", outputs: {} } }))
		) === "false"
	);
	ok(
		"no_node=false on a test-skipped change whose type check failed (old mirrors red-light too)",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "", node_project: true },
					{
						"paths-gate": { result: "success", outputs: { test_skip: "true" } },
						"type-check": { result: "failure" },
						"lint-format": { result: "success" },
						ci: { result: "success" },
						"commit-subjects": { result: "success", outputs: { ok: "true" } }
					}
				)
			)
		) === "false"
	);
	ok(
		"no_node=false when the ci leg failed on a test-skipped change",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "", node_project: true },
					{
						"paths-gate": { result: "success", outputs: { test_skip: "true" } },
						"type-check": { result: "success" },
						"lint-format": { result: "success" },
						ci: { result: "failure" },
						"commit-subjects": { result: "success", outputs: { ok: "true" } }
					}
				)
			)
		) === "false"
	);
	ok(
		"no_node=true on a test-skipped change without a python command",
		evaluate(
			inner,
			withJobs(
				base({ python_test_command: "", node_project: true }, { "paths-gate": { result: "success", outputs: { test_skip: "true" } } })
			)
		) === "true"
	);
	ok(
		"no_node=true on a test-skipped change WITH a python command (python skips too)",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "python3 -m unittest discover", node_project: true },
					{ "paths-gate": { result: "success", outputs: { test_skip: "true" } } }
				)
			)
		) === "true"
	);
	ok(
		"no_node=false with a python command on a tested change (mirror the python result)",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "python3 -m unittest discover", node_project: true },
					{ "paths-gate": { result: "success", outputs: { test_skip: "false" } } }
				)
			)
		) === "false"
	);
	ok(
		"no_node=false on a tested change",
		evaluate(inner, withJobs(base({}, { "paths-gate": { result: "success", outputs: { test_skip: "false" } } }))) === "false"
	);
	ok(
		"no_node=false when commit subjects failed",
		evaluate(inner, withJobs(base({}, { "commit-subjects": { result: "success", outputs: { ok: "false" } } }))) === "false"
	);
	ok(
		"no_node=false when a test-skipped run was cancelled before the cheap legs started (their !cancelled() ifs skip them, so the leg fold can't see it — the type-check-skipped fold does; old mirrors read no_node before CI_RESULT and fall through past the skip branches to the non-success result, red)",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "", node_project: true },
					{
						"paths-gate": { result: "success", outputs: { test_skip: "true" } },
						"type-check": { result: "skipped" },
						"lint-format": { result: "skipped" },
						ci: { result: "skipped" },
						summary: { result: "skipped" }
					}
				)
			)
		) === "false"
	);
	ok(
		"the cancellation fold only fires for a real test-skip (a docs-only change keeps no_node=true — its type check is skipped by design)",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "", node_project: true },
					{
						"paths-gate": { result: "success", outputs: { test_skip: "true", docs_only: "true" } },
						"type-check": { result: "skipped" },
						"lint-format": { result: "skipped" },
						ci: { result: "skipped" },
						summary: { result: "skipped" }
					}
				)
			)
		) === "true"
	);
	ok(
		"the cancellation fold does not fire when skip_type_check explains the skipped type check",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "", node_project: true, skip_type_check: true },
					{
						"paths-gate": { result: "success", outputs: { test_skip: "true" } },
						"type-check": { result: "skipped" },
						"lint-format": { result: "skipped" },
						ci: { result: "skipped" },
						summary: { result: "skipped" }
					}
				)
			)
		) === "true"
	);
	ok(
		"the cancellation fold does not fire when the type check ran (a completed cheap leg means the run wasn't cancelled before it)",
		evaluate(
			inner,
			withJobs(
				base(
					{ python_test_command: "", node_project: true },
					{ "paths-gate": { result: "success", outputs: { test_skip: "true" } }, "type-check": { result: "success" } }
				)
			)
		) === "true"
	);
} else {
	ok("the no_node output expression was found", false, `could not extract the value line: ${noNodeLine}`);
}

console.log("heavy jobs skip on test_skip (via the folded no_node)");
for (const name of [
	"ci",
	"browser-test",
	"browser-test-plan",
	"browser-coverage-plan",
	"coverage-shards-plan",
	"coverage-badge",
	"coverage-pr-comment",
	"extra-os",
	"shard-artifacts"
]) {
	const text = job(ci, name);
	ok(
		`${name} reads needs.paths-gate.outputs.no_node`,
		text.length > 0 && /needs\.paths-gate\.outputs\.no_node != 'true'/.test(jobIf(text) ?? ""),
		"missing no_node guard"
	);
}

console.log("cheap jobs still run on test_skip (they read node_project directly)");
for (const name of ["type-check", "lint-format", "summary"]) {
	const text = job(ci, name);
	const cond = jobIf(text) ?? "";
	ok(
		`${name} checks inputs.node_project directly`,
		text.length > 0 && /\(inputs\.node_project == false \|\| inputs\.node_project == 'false'\)/.test(cond),
		cond
	);
	ok(`${name} does not read the folded no_node`, !/needs\.paths-gate\.outputs\.no_node != 'true'/.test(cond));
}

console.log("python-test gates on test_skip explicitly");
const python = job(ci, "python-test");
ok(
	"python-test's if includes needs.paths-gate.outputs.test_skip != 'true'",
	/needs\.paths-gate\.outputs\.test_skip != 'true'/.test(jobIf(python) ?? "")
);

console.log("the summary reports the skip");
ok("the summary passes test-skip to the action", job(ci, "summary").includes("test-skip: ${{ needs.paths-gate.outputs.test_skip }}"));
ok("the ci-summary action declares test-skip", summaryActionYml.includes("test-skip:"));
ok(
	"the ci-summary action renders a skip instead of a failure",
	/testSkip === "true"/.test(summaryAction) && /CI test legs skipped/.test(summaryAction)
);

console.log("failures surface before any skip green-light");
const mirror = fs.readFileSync(path.join(here, "../../examples/individual-repo-workflows/core-cicd/ci.yml"), "utf8");
const mirrorRed = mirror.indexOf('"$CI_RESULT" = "failure"');
const mirrorSkip = mirror.indexOf('"$TEST_SKIP" = "true"');
ok("the mirror's CI_RESULT red check precedes the TEST_SKIP green-light", mirrorRed !== -1 && mirrorSkip !== -1 && mirrorRed < mirrorSkip);
const mirrorDocs = mirror.indexOf('"$DOCS_ONLY" = "true"');
ok(
	"the mirror's DOCS_ONLY green-light precedes TEST_SKIP (an empty diff sets both, and docs-only is the accurate reason)",
	mirrorDocs !== -1 && mirrorSkip !== -1 && mirrorDocs < mirrorSkip
);
const localCi = fs.readFileSync(path.join(here, "local-ci.yml"), "utf8");
ok(
	"this repo's own CI opts out of the built-in test-skip defaults (its tests cover its .github content)",
	localCi.includes('test_skip_default: "false"')
);
ok("the summary job passes run-failed to the action", /run-failed: \$\{\{ \(\(/.test(job(ci, "summary")));
const summaryJob = job(ci, "summary");
for (const leg of [
	"paths-gate",
	"sync-gate",
	"commit-gate",
	"ci",
	"type-check",
	"lint-format",
	"commit-subjects",
	"python-test",
	"extra-os",
	"browser-test-plan",
	"browser-test",
	"browser-test-legs",
	"browser-coverage-plan",
	"browser-coverage",
	"coverage-shards-plan",
	"coverage-shard",
	"coverage-badge",
	"coverage-pr-comment"
]) {
	ok(`run-failed folds ${leg}`, summaryJob.includes(`needs.${leg}.result != 'success' && needs.${leg}.result != 'skipped'`));
}
ok("the ci-summary action declares run-failed", summaryActionYml.includes("run-failed:"));
const summaryFailed = summaryAction.indexOf('runFailed === "true"');
const summarySkip = summaryAction.indexOf('testSkip === "true"');
ok(
	"the ci-summary reports a failed run before the skip branch (run-failed — the skipped ci job's result can't carry a cheap leg's failure)",
	summaryFailed !== -1 && summarySkip !== -1 && summaryFailed < summarySkip
);
const summarySuccess = summaryAction.indexOf('ciResult === "success"');
ok(
	"the ci-summary reports a failed run before the success branch (a failed gate fails the heavy legs open, so ci can pass on a red run)",
	summarySuccess !== -1 && summaryFailed < summarySuccess
);

console.log("the paths-gate action carries the skip logic");
ok("the action declares test_skip_paths", pathsGateYml.includes("test_skip_paths:"));
ok("the action declares test_skip_paths_variable", pathsGateYml.includes("test_skip_paths_variable:"));
ok("the action declares test_skip_default", pathsGateYml.includes("test_skip_default:"));
ok(
	"the action declares the test_skip output",
	/test_skip:\n {4}description: "true if every changed file matches the test-skip paths/.test(pathsGateYml)
);
ok("the action defines the built-in defaults", pathsGateMjs.includes("DEFAULT_TEST_SKIP_PATHS"));
ok("the built-in defaults exclude .github/workflows", pathsGateMjs.includes('"!.github/workflows/**"'));
ok("the action writes a run-summary section on the skip", pathsGateMjs.includes("writeSkipSummary"));
ok(
	"the gate step opts the CI run's summary in (other paths-gate consumers, e.g. CodeQL gating, stay off)",
	pathsGate.includes('test_skip_summary: "true"')
);
ok("the summary section is opt-in in the action", pathsGateMjs.includes('getInput("test_skip_summary") === "true"'));

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
