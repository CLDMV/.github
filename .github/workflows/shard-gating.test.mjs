// @fileoverview Node test and coverage sharding (#697) is opt-in. With the
// default `test_shards: 1` / `coverage_shards: 1` the unsharded jobs run
// exactly as before and none of the shard jobs start; the coverage jobs get
// one shard and a non-failing shard result. With more than one, the shard
// jobs run where the unsharded ones would, the check job runs whatever the
// shards did, and a failed or cancelled plan or shard fails coverage. This
// evaluates the real `if:` and `with:` expressions.
// Run: node .github/workflows/shard-gating.test.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ci = fs.readFileSync(path.join(here, "workflow-ci.yml"), "utf8");
const buildAndTest = fs.readFileSync(path.join(here, "reusable-build-and-test.yml"), "utf8");
const badgeReusable = fs.readFileSync(path.join(here, "reusable-coverage-badge.yml"), "utf8");
const commentReusable = fs.readFileSync(path.join(here, "reusable-coverage-pr-comment.yml"), "utf8");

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
		.replace(/'[^']*'|\b(?:inputs|needs|github|vars|steps)(?:\.[\w-]+)+|\binputs_default_branch\b/g, (token) => {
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
const withValue = (text, key) => text.match(new RegExp(`^ {12}${key}: \\$\\{\\{ (.*) \\}\\}$`, "m"))?.[1];
const stepIf = (text, id) => {
	const at = text.indexOf(`id: ${id}\n`);
	if (at === -1) return undefined;
	const line = text.slice(at).match(/^\s+if: (.*)$/m)?.[1];
	return line?.replace(/^\$\{\{ (.*) \}\}$/, "$1");
};

const push = (inputs, needs = {}) => ({
	inputs: {
		enable_coverage_badge: true,
		enable_coverage_pr_comment: true,
		default_branch: "master",
		browser_coverage_browsers: "[]",
		browser_coverage_command: "",
		coverage_merge_command: "",
		skip_browser_coverage: false,
		coverage_shards: 1,
		test_shards: 1,
		shard_merge_command: "",
		shard_check_command: "",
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
		"coverage-shards-plan": { result: "skipped", outputs: {} },
		"coverage-shard": { result: "skipped" },
		...needs
	}
});

const plan = job(ci, "coverage-shards-plan");
const shards = job(ci, "coverage-shard");
const badge = job(ci, "coverage-badge");
const comment = job(ci, "coverage-pr-comment");
const ciCall = job(ci, "ci");

console.log("wiring");
ok("the plan job uses shard-command", plan.includes("shard-command@v4") && plan.includes("mode: plan"));
ok("the shard jobs need the plan", /needs: \[coverage-shards-plan\]/.test(shards));
ok("the shard jobs don't stop each other", /fail-fast: false/.test(shards));
ok(
	"the coverage shards follow max_parallel",
	shards.includes("max-parallel: ${{ inputs.max_parallel > 0 && inputs.max_parallel || 256 }}")
);
ok(
	"each shard uploads coverage-shard-<k> from shard-blobs",
	shards.includes("name: coverage-shard-${{ matrix.shard }}") && shards.includes("path: shard-blobs")
);
{
	const upload = shards.slice(shards.indexOf("- name: Upload coverage shard")).match(/^\s+if: \$\{\{ (.*) \}\}$/m)?.[1];
	ok("a shard uploads when its tests failed", evaluate(upload, { steps: { coverage: { outcome: "failure" } } }) === true, upload);
	ok("a shard that never ran its tests uploads nothing", evaluate(upload, { steps: { coverage: { outcome: "skipped" } } }) === false);
}
for (const [name, text] of [
	["coverage-badge", badge],
	["coverage-pr-comment", comment]
]) {
	ok(`${name} needs the shard plan and the shards`, /needs: \[[^\]]*coverage-shards-plan, coverage-shard \]/.test(text));
	ok(`${name}'s if starts with !cancelled(), so skipped shards don't skip it`, jobIf(text)?.startsWith("!cancelled() &&"));
	ok(`${name} passes the merge command through`, withValue(text, "shard_merge_command") === "inputs.shard_merge_command");
}
ok(
	"ci passes test_shards and shard_check_command",
	withValue(ciCall, "test_shards") === "inputs.test_shards" && withValue(ciCall, "shard_check_command") === "inputs.shard_check_command"
);

console.log("default: coverage_shards = 1");
let ctx = push({});
ok("the plan doesn't run", evaluate(jobIf(plan), ctx) === false);
ok("the shards don't run", evaluate(jobIf(shards), ctx) === false);
ok("coverage-badge still runs on a next push", evaluate(jobIf(badge), ctx) === true);
for (const [name, text] of [
	["coverage-badge", badge],
	["coverage-pr-comment", comment]
]) {
	ok(`${name} gets one shard`, evaluate(withValue(text, "coverage_shards"), ctx) === 1);
	ok(`${name} gets a skipped shard result`, evaluate(withValue(text, "coverage_shards_result"), ctx) === "skipped");
}

console.log("coverage_shards = 4");
ctx = push({ coverage_shards: 4 });
ok("the plan runs on a next push", evaluate(jobIf(plan), ctx) === true);
ok(
	"the plan doesn't run on a feature push",
	evaluate(jobIf(plan), { ...ctx, github: { ...ctx.github, ref: "refs/heads/feat/x" } }) === false
);
const planned = (result, shardResult) =>
	push(
		{ coverage_shards: 4 },
		{ "coverage-shards-plan": { result, outputs: { shards: "[1,2,3,4]" } }, "coverage-shard": { result: shardResult } }
	);
ok("the shards run after a successful plan", evaluate(jobIf(shards), planned("success", "success")) === true);
ok("the shards don't run after a failed plan", evaluate(jobIf(shards), planned("failure", "skipped")) === false);
ok("coverage gets four shards", evaluate(withValue(badge, "coverage_shards"), planned("success", "success")) === 4);
ok("passing shards pass", evaluate(withValue(badge, "coverage_shards_result"), planned("success", "success")) === "success");
ok("a failed shard fails coverage", evaluate(withValue(comment, "coverage_shards_result"), planned("success", "failure")) === "failure");
ok(
	"a cancelled shard fails coverage",
	evaluate(withValue(badge, "coverage_shards_result"), planned("success", "cancelled")) === "cancelled"
);
ok("a failed plan fails coverage", evaluate(withValue(badge, "coverage_shards_result"), planned("failure", "skipped")) === "failure");
ok(
	"a cancelled plan fails coverage",
	evaluate(withValue(comment, "coverage_shards_result"), planned("cancelled", "skipped")) === "failure"
);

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
								const c = push({ coverage_shards: 3, enable_coverage_badge: badgeOn, enable_coverage_pr_comment: commentOn }, gate);
								c.github = {
									event_name: event,
									ref,
									head_ref: headRef,
									repository: "CLDMV/x",
									event: { pull_request: { head: { repo: { full_name: fork ? "someone/x" : "CLDMV/x" } } } }
								};
								if (evaluate(jobIf(plan), c) !== (evaluate(jobIf(badge), c) || evaluate(jobIf(comment), c))) mismatches++;
							}
	ok(
		"plan if == (coverage-badge if || coverage-pr-comment if) across events, refs and gates",
		mismatches === 0,
		`${mismatches} mismatch(es)`
	);
}

console.log("browser plan: {browser_extra} in the shard merge reads the legs");
{
	const browserPlan = job(ci, "browser-coverage-plan");
	const mergeFor = (inputs) => evaluate(browserPlan.match(/^ {18}merge_command: \$\{\{ (.*) \}\}$/m)?.[1], push(inputs));
	ok("unsharded: the plan gets coverage_merge_command", mergeFor({ coverage_merge_command: "npm run m" }) === "npm run m");
	ok(
		"unsharded: {browser_extra} alone doesn't count",
		mergeFor({ shard_merge_command: "npx --no vitest-runner merge {blobs_dir} {browser_extra}" }) === ""
	);
	ok(
		"sharded: a shard merge with {browser_extra} counts as the reader",
		mergeFor({ coverage_shards: 2, shard_merge_command: "npx --no vitest-runner merge {blobs_dir} {browser_extra}" }) ===
			"npx --no vitest-runner merge {blobs_dir} {browser_extra}"
	);
	ok(
		"sharded: a shard merge without {browser_extra} doesn't count",
		mergeFor({ coverage_shards: 2, shard_merge_command: "npx --no vitest-runner merge {blobs_dir}" }) === ""
	);
	ok(
		"sharded: coverage_merge_command still wins when set",
		mergeFor({ coverage_shards: 2, coverage_merge_command: "npm run m", shard_merge_command: "x {browser_extra}" }) === "npm run m"
	);
	ok("default: nothing", mergeFor({}) === "");
}

console.log("reusable-build-and-test.yml");
const unsharded = job(buildAndTest, "build-and-test");
const sharded = job(buildAndTest, "build-and-test-shard");
const check = job(buildAndTest, "test-shards");
const bt = (inputs, needs = {}) => ({ inputs: { run_build_and_test: true, test_shards: 1, ...inputs }, needs, github: {}, vars: {} });
ok("default: the unsharded job runs", evaluate(jobIf(unsharded), bt({})) === true);
ok("default: the shard jobs don't run", evaluate(jobIf(sharded), bt({})) === false);
ok("default: the check job doesn't run", evaluate(jobIf(check), bt({})) === false);
ok("default: the unsharded job keeps its name", /^ {8}name: "🏗️ Build & Test"$/m.test(unsharded));
ok("test_shards 3: the unsharded job doesn't run", evaluate(jobIf(unsharded), bt({ test_shards: 3 })) === false);
ok("test_shards 3: the shard jobs run", evaluate(jobIf(sharded), bt({ test_shards: 3 })) === true);
ok("test_shards 3: the check job runs", evaluate(jobIf(check), bt({ test_shards: 3 })) === true);
ok("the check job runs whatever the shards did (!cancelled())", jobIf(check)?.startsWith("!cancelled() &&"));
ok("the check job needs the shard jobs", /needs: \[set-matrix, build-and-test-shard\]/.test(check));
ok("the shard jobs don't stop each other", /fail-fast: false/.test(sharded));
{
	const cancelledStep = check.slice(check.indexOf("- name: Fail when the shard jobs were cancelled"));
	const cond = cancelledStep.match(/^\s+if: (.*)$/m)?.[1];
	ok(
		"the check job fails before installing when the shards were cancelled",
		evaluate(cond, { needs: { "build-and-test-shard": { result: "cancelled" } } }) === true &&
			check.indexOf("were cancelled") < check.indexOf("- name: Checkout code")
	);
	ok(
		"the cancelled guard doesn't fire on failed shards",
		evaluate(cond, { needs: { "build-and-test-shard": { result: "failure" } } }) === false
	);
}
{
	const failedStep = check.slice(check.indexOf("- name: Fail when a shard job failed"));
	const cond = failedStep.match(/^\s+if: \$\{\{ (.*) \}\}$/m)?.[1];
	ok(
		"the check job fails when a shard job failed, even with complete manifests",
		evaluate(cond, { needs: { "build-and-test-shard": { result: "failure" } } }) === true
	);
	ok(
		"the failed-shard guard doesn't fire when the shards passed",
		evaluate(cond, { needs: { "build-and-test-shard": { result: "success" } } }) === false
	);
}
ok(
	"the shard matrix crosses Node versions with shards",
	sharded.includes("node-version: ${{ fromJson(needs.set-matrix.outputs.node-matrix) }}") &&
		sharded.includes("shard: ${{ fromJson(needs.set-matrix.outputs.shards || '[1]') }}")
);
ok(
	"the shard jobs pass shard and shard-total",
	sharded.includes("shard: ${{ matrix.shard }}") && sharded.includes("shard-total: ${{ inputs.test_shards }}")
);
ok(
	"the check job fails when set-matrix didn't succeed",
	check.includes("needs.set-matrix.result != 'success'") && check.includes("exit 1")
);
ok(
	"the plan step only runs when sharded",
	buildAndTest.includes("if: inputs.test_shards > 1\n              uses: CLDMV/.github/.github/actions/common/steps/shard-command@v4")
);
ok(
	"not run_build_and_test: nothing runs",
	[unsharded, sharded, check].every((t) => evaluate(jobIf(t), bt({ run_build_and_test: false, test_shards: 3 })) === false)
);

console.log("build-and-test composite");
{
	const composite = fs.readFileSync(path.join(here, "..", "actions", "npm", "jobs", "build-and-test", "action.yml"), "utf8");
	const condAfter = (marker) => composite.slice(composite.indexOf(marker)).match(/^\s+if: (.*)$/m)?.[1];
	const norm = (expr) => expr.replace(/inputs\.build-cache-paths/g, "inputs.paths");
	const ctx = (shard, saveFrom = "build-cache") => ({
		inputs: { paths: "dist", shard },
		steps: {
			"build-cache": { outputs: saveFrom === "build-cache" ? { save: "true" } : {} },
			"build-cache-shard": { outputs: saveFrom === "build-cache-shard" ? { save: "true" } : {} }
		}
	});
	const early = norm(condAfter("id: build-cache\n"));
	const late = norm(condAfter("id: build-cache-shard\n"));
	const save = condAfter("- name: Save build cache");
	ok(
		"unsharded: the cache is restored before the tests",
		evaluate(early, ctx("")) === true && composite.indexOf("id: build-cache\n") < composite.indexOf("id: pre-tests")
	);
	ok(
		"sharded: no shard restores the cache before its tests",
		["1", "2", "5"].every((k) => evaluate(early, ctx(k)) === false)
	);
	ok(
		"sharded: shard 1 restores it after its tests, before the build",
		evaluate(late, ctx("1")) === true &&
			composite.indexOf("id: pre-tests") < composite.indexOf("id: build-cache-shard") &&
			composite.indexOf("id: build-cache-shard") < composite.indexOf("id: build\n")
	);
	ok("sharded: the other shards never restore it", evaluate(late, ctx("2")) === false && evaluate(late, ctx("")) === false);
	ok("unsharded saves from the early restore", evaluate(save, ctx("")) === true);
	ok("shard 1 saves from its own restore", evaluate(save, ctx("1", "build-cache-shard")) === true);
	ok("other shards never save", evaluate(save, ctx("2", "build-cache-shard")) === false);
	ok(
		"the save key falls back to shard 1's restore",
		composite.includes("key: ${{ steps.build-cache.outputs.key || steps.build-cache-shard.outputs.key }}")
	);
}
{
	const restore = shards.slice(shards.indexOf("- name: Restore build cache"));
	ok(
		"coverage shards restore the build cache before their build",
		shards.indexOf("- name: Restore build cache") !== -1 &&
			shards.indexOf("- name: Restore build cache") < shards.indexOf("- name: Build\n") &&
			restore.includes("mode: restore")
	);
	ok("coverage shards never save the build cache", !shards.includes("mode: save"));
}

console.log("coverage reusables");
for (const [name, text] of [
	["reusable-coverage-badge", badgeReusable],
	["reusable-coverage-pr-comment", commentReusable]
]) {
	const s = (inputs, steps = {}) => ({
		inputs: { coverage_shards: 1, browser_coverage_browsers: "[]", coverage_shards_result: "", ...inputs },
		steps,
		needs: {},
		github: {},
		vars: {}
	});
	ok(`${name}: default doesn't download shards`, evaluate(stepIf(text, "shards-download"), s({})) === false);
	ok(`${name}: default doesn't resolve a merge`, evaluate(stepIf(text, "shard-merge"), s({})) === false);
	{
		const cmd = text.match(/^ {18}CMD: \$\{\{ (inputs\.coverage_shards > 1 .*) \}\}$/m)?.[1];
		ok(
			`${name}: default runs coverage_command`,
			evaluate(cmd, {
				inputs: { coverage_shards: 1, coverage_command: "npm run ci:coverage" },
				steps: { "shard-merge": { outputs: {} } }
			}) === "npm run ci:coverage",
			cmd
		);
		ok(
			`${name}: sharded runs the merge`,
			evaluate(cmd, {
				inputs: { coverage_shards: 2, coverage_command: "npm run ci:coverage" },
				steps: { "shard-merge": { outputs: { command: "npx --no vitest-runner merge shard-blobs" } } }
			}) === "npx --no vitest-runner merge shard-blobs"
		);
	}
	ok(`${name}: sharded downloads the shards`, evaluate(stepIf(text, "shards-download"), s({ coverage_shards: 2 })) === true);
	ok(
		`${name}: sharded with browsers fetches them before the merge`,
		evaluate(stepIf(text, "browser-download-early"), s({ coverage_shards: 2, browser_coverage_browsers: '["chromium"]' })) === true
	);
	ok(
		`${name}: the early browser download sits before the tests step`,
		text.indexOf("id: browser-download-early") < text.indexOf("id: tests")
	);
	ok(
		`${name}: unsharded keeps the late browser download`,
		evaluate(stepIf(text, "browser-download"), s({ browser_coverage_browsers: '["chromium"]' }, { tests: { outcome: "success" } })) === true
	);
	ok(
		`${name}: sharded skips the late browser download`,
		evaluate(
			stepIf(text, "browser-download"),
			s({ coverage_shards: 2, browser_coverage_browsers: '["chromium"]' }, { tests: { outcome: "success" } })
		) === false
	);
	ok(
		`${name}: a failed shard fails the job`,
		text.includes("inputs.coverage_shards_result == 'failure' || inputs.coverage_shards_result == 'cancelled'") &&
			text.includes("title=Coverage shard failed")
	);
}
for (const [name, text] of [
	["reusable-coverage-badge", badgeReusable],
	["reusable-coverage-pr-comment", commentReusable]
]) {
	const at = text.indexOf("id: shard-merge");
	ok(
		`${name}: the merge command gets the browser legs that ran`,
		at !== -1 && text.slice(at, text.indexOf("- name:", at)).includes("browsers: ${{ inputs.browser_coverage_browsers }}")
	);
}
ok("the badge marks a shard failure as tests failing", /tests-failed: .*inputs\.coverage_shards_result == 'failure'/.test(badgeReusable));

if (failures) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll tests passed");
