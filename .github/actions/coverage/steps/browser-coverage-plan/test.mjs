/**
 * @fileoverview Tests for the browser coverage plan (#696).
 * Run: node .github/actions/coverage/steps/browser-coverage-plan/test.mjs
 * @module @cldmv/.github.actions.coverage.steps.browser-coverage-plan.test
 */

import { plan, scriptName, scriptNames } from "./plan.mjs";

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};
const scripts = { "coverage:browser": "x", "coverage:merge": "y" };
const base = {
	browsers: '["chromium","firefox"]',
	command: "SLOTHLET_BROWSER_ENGINES=$COVERAGE_BROWSER npm run coverage:browser",
	mergeCommand: "npm run coverage:merge",
	skip: "false",
	skipVariable: "",
	scripts
};
const run = (overrides) => plan({ ...base, ...overrides });

console.log("scriptName");
ok("plain npm run", scriptName("npm run coverage:merge") === "coverage:merge");
ok("after env assignments", scriptName("A=1 B='x y' npm run cov -- --flag") === "cov");
ok("pnpm run names a script; yarn run may run a binary", scriptName("pnpm run a") === "a" && scriptName("yarn run b") === null);
ok("npx is not a script", scriptName("npx playwright test") === null);
ok("empty is not a script", scriptName("") === null);
ok("flags before the script name are skipped", scriptName("npm run -s cov") === "cov" && scriptName("npm run --silent cov") === "cov");
ok("a flag with a value before the name", scriptName("npm run --loglevel warn cov") === "cov");
ok("workspace flags: run as written", scriptName("npm run cov -w packages/web") === null);
ok("--workspace=: run as written", scriptName("npm run --workspace=web cov") === null);
ok("pnpm --filter: run as written", scriptName("pnpm run --filter web cov") === null);
ok("--prefix: run as written", scriptName("npm --prefix web run cov") === null);
ok("leading env is stripped", scriptName("env A=1 npm run cov") === "cov");
ok("npm test / npm t", scriptName("npm test") === "test" && scriptName("npm t -- x") === "test");
ok("run-script", scriptName("npm run-script cov") === "cov");
ok("a chain runs as written", scriptNames("npm run a && npm run b; node x").length === 0);
ok("a newline-separated command runs as written", scriptNames("npm ci\ncd web && npm run cov").length === 0);
ok("a subshell runs as written", scriptNames("(cd web && npm run cov)").length === 0);
ok("a group runs as written", scriptNames("{ cd web; npm run cov; }").length === 0);
ok("a pipe runs as written", scriptNames("npm run cov | tee log").length === 0);
ok("command substitution runs as written", scriptNames("npm run $(echo cov)").length === 0);
ok("a shell variable in the name runs as written", scriptName("npm run coverage:$COVERAGE_BROWSER") === null && scriptName("npm run coverage:${COVERAGE_BROWSER}") === null);
ok("a glob in the name runs as written", scriptName("npm run cov:*") === null);
ok("a shell variable in an assignment is fine", scriptName("ENGINES=$COVERAGE_BROWSER npm run cov") === "cov");
ok("a /regex/ selector runs as written", scriptName("pnpm run /cov:browser/") === null);
ok("start / restart / stop / env run as written", ["start", "restart", "stop", "env"].every((n) => scriptName(`npm run ${n}`) === null));
ok("npm under yarn runs as written", scriptName("npm run vitest", { packageManager: "yarn" }) === null);
ok("pnpm run under yarn is still checked", scriptName("pnpm run cov", { packageManager: "yarn" }) === "cov");
ok("npm under pnpm is still checked", scriptName("npm run cov", { packageManager: "pnpm" }) === "cov");
ok("an .npmrc that moves npm: run as written", scriptName("npm run cov", { npmrcMoves: true }) === null);
ok("npm_config_* assignments run as written", scriptName("npm_config_workspace=web npm run cov") === null && scriptName("NPM_CONFIG_PREFIX=web npm test") === null);
ok("pnpm / yarn shorthands can run a binary: run as written", scriptName("pnpm vitest run") === null && scriptName("yarn playwright test") === null);
ok("yarn run can run a binary: run as written", scriptName("yarn run vitest --coverage") === null);
ok("pnpm test", scriptName("pnpm test") === "test");
ok("pnpm built-ins aren't scripts", scriptName("pnpm exec vitest") === null && scriptName("pnpm install") === null);
ok("-ws, --workspaces=true and --filter-prod: run as written", scriptName("npm run cov -ws") === null && scriptName("npm run cov --workspaces=true") === null && scriptName("pnpm run --filter-prod web cov") === null);
ok("npm built-ins aren't scripts", scriptName("npm ci") === null && scriptName("npm exec x") === null);
ok("an unknown flag before the name: run as written", scriptName("npm run --registry https://r.example cov") === null && scriptName("npm run --cache .npm cov") === null);
ok("a quoted name is unquoted", scriptName('npm run "coverage:browser"') === "coverage:browser");
ok("--loglevel=x before the name", scriptName("npm run --loglevel=warn cov") === "cov");

console.log("plan");
let r = run({});
ok("configured: runs with the list", r.run && JSON.stringify(r.browsers) === '["chromium","firefox"]' && !r.skipMerge);
r = run({ browsers: "[]" });
ok("empty list: no legs, merge kept", !r.run && !r.skipMerge && !r.error && !r.notice);
r = run({ browsers: "[]\n" });
ok("'[]' with a trailing newline counts as asked for, like the workflow's conditions", !r.run && r.skipMerge && !r.error);
r = run({ browsers: "" });
ok("blank list: no legs, merge kept", !r.run && !r.skipMerge && !r.error);
r = run({ browsers: "[ ]" });
ok("'[ ]' counts as asked for and skips, like the workflow's conditions", !r.run && r.skipMerge && !r.error);
r = run({ browsers: '[" chromium ","chromium",""]' });
ok("trimmed and deduplicated", r.run && JSON.stringify(r.browsers) === '["chromium"]');
r = run({ browsers: "chromium" });
ok("not JSON: error", !r.run && /not valid JSON/.test(r.error || ""));
r = run({ browsers: '"chromium"' });
ok("not a list: error", !r.run && /JSON list/.test(r.error || ""));
r = run({ browsers: '["chrom ium"]' });
ok("bad name: error", !r.run && /may only use/.test(r.error || ""));
r = run({ skip: "true" });
ok("skip input: skipped, merge dropped", !r.run && r.skipMerge && /skip_browser_coverage/.test(r.notice || ""));
r = run({ skipVariable: "1" });
ok("CLDMV_SKIP_BROWSER_COVERAGE=1: skipped", !r.run && r.skipMerge && /CLDMV_SKIP_BROWSER_COVERAGE/.test(r.notice || ""));
r = run({ skipVariable: "TRUE" });
ok("CLDMV_SKIP_BROWSER_COVERAGE=TRUE: skipped", !r.run && r.skipMerge);
r = run({ skipVariable: "0" });
ok("CLDMV_SKIP_BROWSER_COVERAGE=0: runs", r.run);
r = run({ command: "" });
ok("empty command: skipped", !r.run && r.skipMerge && /browser_coverage_command is empty/.test(r.notice || ""));
r = run({ command: "npm run coverage:nope" });
ok("missing leg script: skipped", !r.run && r.skipMerge && /"coverage:nope"/.test(r.notice || ""));
r = run({ scripts: null });
ok("no package.json: scripts unknown, the command runs as written", r.run);
r = run({ command: "npx vitest --browser $COVERAGE_BROWSER", scripts: null, mergeCommand: "node tools/merge.mjs" });
ok("non-script commands run as written", r.run);
r = run({ mergeCommand: "" });
ok("no merge command: skipped with a warning", !r.run && r.skipMerge && /coverage_merge_command is empty/.test(r.warning || ""));
r = run({ mergeCommand: "npm run coverage:missing" });
ok("missing merge script: skipped with a warning", !r.run && r.skipMerge && /"coverage:missing"/.test(r.warning || ""));
r = run({ skip: "true", browsers: "not json" });
ok("skip input wins over a malformed list", !r.run && r.skipMerge && !r.error);
r = run({ skipVariable: "1", scripts: () => { throw new Error("package.json read"); } });
ok("a skip never reads package.json", !r.run && r.skipMerge && !r.error);
r = run({ command: "npm run -s coverage:browser" });
ok("flagged leg command with a real script runs", r.run);
r = run({ command: "npm run coverage:browser -w packages/web", scripts: {} });
ok("workspace leg command runs as written", r.run === false && /"coverage:merge"/.test(r.warning || ""));
r = run({ command: "npm run coverage:browser -w packages/web", scripts: {}, mergeCommand: "npm run coverage:merge -w packages/web" });
ok("workspace commands both run as written", r.run);
r = run({ browsers: '["chromium","Chromium"," chromium "]' });
ok("deduplicated without regard to case", r.run && JSON.stringify(r.browsers) === '["chromium"]');
r = run({ command: "pnpm vitest run --browser.name=$COVERAGE_BROWSER", scripts: {} , mergeCommand: "node merge.mjs" });
ok("a pnpm binary command with no matching script runs", r.run);
r = run({ command: "cd packages/web && npm run coverage:browser", scripts: {}, mergeCommand: "node merge.mjs" });
ok("a cd'd command isn't checked against the root package.json", r.run);
r = run({ command: "npm run vitest", packageManager: "yarn", scripts: {} });
ok("yarn repo: npm run <bin> runs (yarn falls back to the binary)", r.run);
r = run({ command: "npm run vitest", mergeCommand: "npm run nyc", packageManager: "yarn", scripts: {} });
ok("yarn repo: npm run <bin> for both commands runs", r.run);
r = run({ npmrc: "workspace=packages/web\n", scripts: {} });
ok(".npmrc workspace=: npm commands run as written", r.run);
r = run({ npmrc: "workspace[]=packages/browser\n", scripts: {} });
ok(".npmrc workspace[]=: npm commands run as written", r.run);
r = run({ npmrc: "registry=https://r.example\n", scripts: {} });
ok("an unrelated .npmrc doesn't change the check", !r.run && /"coverage:browser"/.test(r.notice || ""));
r = run({ command: "npm run coverage:browser && npm run coverage:gone" });
ok("a chain isn't checked, so it runs (and fails loudly if broken)", r.run);
r = run({ command: "npm run coverage:$COVERAGE_BROWSER", scripts: { "coverage:chromium": "x", "coverage:merge": "y" } });
ok("a per-browser script name built from COVERAGE_BROWSER runs", r.run);
r = run({ skipVariable: "yes" });
ok("CLDMV_SKIP_BROWSER_COVERAGE=yes is not a switch (matches the job if)", r.run);
r = run({ browsers: '[" "]' });
ok("a list of blanks skips", !r.run && r.skipMerge && !r.error);
r = run({ scripts: () => scripts });
ok("scripts may be read lazily", r.run);
r = run({ command: "npm run toString" });
ok("inherited object keys are not scripts", !r.run);

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll tests passed");
