// @fileoverview The browser coverage legs in workflow-ci.yml (#696) are
// opt-in. With the default `browser_coverage_browsers: "[]"` neither the plan
// nor the legs may run, and the coverage jobs must still run and receive
// exactly what they got before: no browsers, the merge command as given and a
// non-failing leg result. A plan that skips the legs must drop the merge
// command, and a failed plan must fail coverage. This evaluates the real `if:`
// and `with:` expressions.
// Run: node .github/workflows/browser-coverage-gating.test.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workflow = fs.readFileSync(path.join(here, "workflow-ci.yml"), "utf8");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

// Context paths, string literals, ==, !=, !, &&, ||, cancelled() and
// format('refs/heads/{0}', x) mean the same in JavaScript for string operands.
function evaluate(expression, context) {
	const js = expression
		.replace(/format\('refs\/heads\/\{0\}', inputs\.default_branch\)/g, "'refs/heads/' + inputs_default_branch")
		.replace(/'[^']*'|\b(?:inputs|needs|github|vars)(?:\.[\w-]+)+|\binputs_default_branch\b/g, (token) => {
			if (token.startsWith("'")) return token;
			if (token === "inputs_default_branch") return JSON.stringify(context.inputs.default_branch);
			const value = token.split(".").reduce((v, key) => v?.[key], context);
			return typeof value === "boolean" ? String(value) : JSON.stringify(value ?? "");
		});
	return Function("cancelled", `return (${js});`)(() => false);
}

function job(name) {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`    ${name}:`);
	if (start === -1) return "";
	const length = lines.slice(start + 1).findIndex((line) => line !== "" && !line.startsWith("     ") && !line.startsWith("    #"));
	return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join("\n");
}
const jobIf = (text) => {
	const folded = text.match(/^ {8}if: >\n((?: {12}.*\n)+)/m);
	if (folded)
		return folded[1]
			.split("\n")
			.map((line) => line.trim())
			.join(" ")
			.trim();
	return text.match(/^ {8}if: \$\{\{ (.*) \}\}$/m)?.[1];
};
const withValue = (text, key) => text.match(new RegExp(`^ {12}${key}: \\$\\{\\{ (.*) \\}\\}$`, "m"))?.[1];

const push = (inputs, needs = {}) => ({
	inputs: {
		enable_coverage_badge: true,
		enable_coverage_pr_comment: true,
		default_branch: "master",
		browser_coverage_browsers: "[]",
		browser_coverage_command: "",
		coverage_merge_command: "",
		skip_browser_coverage: false,
		...inputs
	},
	vars: {},
	github: { event_name: "push", ref: "refs/heads/next", head_ref: "", repository: "CLDMV/x", event: {} },
	needs: {
		"sync-gate": { outputs: { is_master_sync: "false" } },
		"paths-gate": { outputs: { docs_only: "false", no_node: "false" } },
		"commit-gate": { outputs: { should_skip: "false" } },
		"browser-coverage-plan": { result: "skipped", outputs: {} },
		"browser-coverage": { result: "skipped" },
		...needs
	}
});

const plan = job("browser-coverage-plan");
const legs = job("browser-coverage");
const badge = job("coverage-badge");
const comment = job("coverage-pr-comment");

ok("the plan job exists", plan.includes("browser-coverage-plan@v4"));
ok("the legs need the plan", /needs: \[browser-coverage-plan\]/.test(legs));
for (const [name, text] of [
	["coverage-badge", badge],
	["coverage-pr-comment", comment]
]) {
	ok(
		`${name} needs the plan and the legs`,
		text.includes(
			"needs: [ sync-gate, paths-gate, commit-gate, browser-coverage-plan, browser-coverage, coverage-shards-plan, coverage-shard ]"
		)
	);
	ok(`${name}'s if starts with !cancelled(), so skipped legs don't skip it`, jobIf(text)?.startsWith("!cancelled() &&"), jobIf(text));
}

console.log("default: browser_coverage_browsers = []");
let ctx = push({});
ok("the plan doesn't run", evaluate(jobIf(plan), ctx) === false);
ok("the legs don't run", evaluate(jobIf(legs), ctx) === false);
ok("coverage-badge still runs on a next push", evaluate(jobIf(badge), ctx) === true);
for (const [name, text] of [
	["coverage-badge", badge],
	["coverage-pr-comment", comment]
]) {
	ok(`${name} gets no browsers`, evaluate(withValue(text, "browser_coverage_browsers"), ctx) === "[]");
	ok(`${name} gets a skipped leg result`, evaluate(withValue(text, "browser_coverage_result"), ctx) === "skipped");
	ok(`${name} gets an empty merge command by default`, evaluate(withValue(text, "coverage_merge_command"), ctx) === "");
	ok(
		`${name} keeps a standalone merge command`,
		evaluate(withValue(text, "coverage_merge_command"), push({ coverage_merge_command: "npm run m" })) === "npm run m"
	);
}

console.log("browsers set");
const wanted = { browser_coverage_browsers: '["chromium"]', browser_coverage_command: "npm run b", coverage_merge_command: "npm run m" };
ctx = push(wanted);
ok("the plan runs on a next push", evaluate(jobIf(plan), ctx) === true);

console.log("skips the inputs already settle: the plan doesn't start, coverage runs as before");
for (const [name, c] of [
	["empty command", push({ ...wanted, browser_coverage_command: "" })],
	["skip_browser_coverage: true", push({ ...wanted, skip_browser_coverage: true })],
	["skip_browser_coverage: 'true'", push({ ...wanted, skip_browser_coverage: "true" })],
	["CLDMV_SKIP_BROWSER_COVERAGE=1", { ...push(wanted), vars: { CLDMV_SKIP_BROWSER_COVERAGE: "1" } }],
	["CLDMV_SKIP_BROWSER_COVERAGE=true", { ...push(wanted), vars: { CLDMV_SKIP_BROWSER_COVERAGE: "true" } }]
]) {
	ok(`${name}: the plan doesn't run`, evaluate(jobIf(plan), c) === false);
	ok(`${name}: coverage still runs`, evaluate(jobIf(badge), c) === true);
	ok(`${name}: the merge command is dropped`, evaluate(withValue(badge, "coverage_merge_command"), c) === "");
	ok(`${name}: no browsers`, evaluate(withValue(comment, "browser_coverage_browsers"), c) === "[]");
	ok(`${name}: not a failure`, evaluate(withValue(comment, "browser_coverage_result"), c) === "skipped");
}
ok(
	"the plan doesn't run on a feature push",
	evaluate(jobIf(plan), { ...ctx, github: { ...ctx.github, ref: "refs/heads/feat/x" } }) === false
);

const planned = (outputs, result = "success", legResult = "success") =>
	push(
		{ browser_coverage_browsers: '["chromium"]', coverage_merge_command: "npm run m" },
		{ "browser-coverage-plan": { result, outputs }, "browser-coverage": { result: legResult } }
	);
ctx = planned({ run: "true", browsers: '["chromium"]', skip_merge: "false" });
ok("legs run when the plan says so", evaluate(jobIf(legs), ctx) === true);
ok("coverage gets the planned list", evaluate(withValue(badge, "browser_coverage_browsers"), ctx) === '["chromium"]');
ok("coverage keeps the merge command", evaluate(withValue(badge, "coverage_merge_command"), ctx) === "npm run m");

ctx = planned({ run: "false", browsers: "[]", skip_merge: "true" }, "success", "skipped");
ok("a skipping plan skips the legs", evaluate(jobIf(legs), ctx) === false);
ok("a skipping plan drops the merge command", evaluate(withValue(badge, "coverage_merge_command"), ctx) === "");
ok("a skipping plan sends no browsers", evaluate(withValue(comment, "browser_coverage_browsers"), ctx) === "[]");
ok("a skipping plan is not a failure", evaluate(withValue(comment, "browser_coverage_result"), ctx) === "skipped");

ctx = planned({}, "failure", "skipped");
ok("a failed plan fails coverage", evaluate(withValue(badge, "browser_coverage_result"), ctx) === "failure");
ctx = planned({}, "cancelled", "skipped");
ok("a cancelled plan fails coverage", evaluate(withValue(badge, "browser_coverage_result"), ctx) === "failure");
ok("a cancelled plan fails coverage (pr-comment)", evaluate(withValue(comment, "browser_coverage_result"), ctx) === "failure");
ok("a cancelled plan drops the merge command", evaluate(withValue(badge, "coverage_merge_command"), ctx) === "");
ctx = planned({}, "failure", "skipped");
ok("a failed plan drops the merge command", evaluate(withValue(comment, "coverage_merge_command"), ctx) === "");
ctx = planned({ run: "true", browsers: '["chromium"]', skip_merge: "false" }, "success", "failure");
ok("a failed leg fails coverage", evaluate(withValue(comment, "browser_coverage_result"), ctx) === "failure");

console.log("the plan runs exactly where a coverage job runs");
{
	let mismatches = 0;
	for (const event of ["push", "pull_request"])
		for (const ref of ["refs/heads/next", "refs/heads/hotfixes", "refs/heads/master", "refs/heads/feat/x", "refs/pull/1/merge"])
			for (const headRef of ["", "next", "hotfixes", "feat/x"])
				for (const fork of [false, true])
					for (const badgeOn of [true, false, "true", "false"])
						for (const commentOn of [true, false])
							for (const gate of [
								{},
								{ "paths-gate": { outputs: { docs_only: "true", no_node: "false" } } },
								{ "sync-gate": { outputs: { is_master_sync: "true" } } },
								{ "commit-gate": { outputs: { should_skip: "true" } } }
							]) {
								const c = push({ ...wanted, enable_coverage_badge: badgeOn, enable_coverage_pr_comment: commentOn }, gate);
								c.github = {
									event_name: event,
									ref,
									head_ref: headRef,
									repository: "CLDMV/x",
									event: { pull_request: { head: { repo: { full_name: fork ? "someone/x" : "CLDMV/x" } } } }
								};
								const planRuns = evaluate(jobIf(plan), c);
								const coverageRuns = evaluate(jobIf(badge), c) || evaluate(jobIf(comment), c);
								if (planRuns !== coverageRuns) mismatches++;
							}
	ok(
		"plan if == (coverage-badge if || coverage-pr-comment if) across events, refs and gates",
		mismatches === 0,
		`${mismatches} mismatch(es)`
	);
}

if (failures) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll tests passed");
