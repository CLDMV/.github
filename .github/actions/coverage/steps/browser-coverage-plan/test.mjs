/**
 * @fileoverview Tests for the browser coverage plan (#696).
 * Run: node .github/actions/coverage/steps/browser-coverage-plan/test.mjs
 * @module @cldmv/.github.actions.coverage.steps.browser-coverage-plan.test
 */

import { plan, scriptName } from "./plan.mjs";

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
ok("pnpm and yarn", scriptName("pnpm run a") === "a" && scriptName("yarn run b") === "b");
ok("npx is not a script", scriptName("npx playwright test") === null);
ok("empty is not a script", scriptName("") === null);

console.log("plan");
let r = run({});
ok("configured: runs with the list", r.run && JSON.stringify(r.browsers) === '["chromium","firefox"]' && !r.skipMerge);
r = run({ browsers: "[]" });
ok("empty list: no legs, merge kept", !r.run && !r.skipMerge && !r.error && !r.notice);
r = run({ browsers: "" });
ok("blank list: no legs, merge kept", !r.run && !r.skipMerge && !r.error);
r = run({ browsers: "[ ]" });
ok("'[ ]' is empty, not an error", !r.run && !r.skipMerge && !r.error);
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
ok("no package.json: npm-script command skipped", !r.run && r.skipMerge);
r = run({ command: "npx vitest --browser $COVERAGE_BROWSER", scripts: null, mergeCommand: "node tools/merge.mjs" });
ok("non-script commands run as written", r.run);
r = run({ mergeCommand: "" });
ok("no merge command: skipped with a warning", !r.run && r.skipMerge && /coverage_merge_command is empty/.test(r.warning || ""));
r = run({ mergeCommand: "npm run coverage:missing" });
ok("missing merge script: skipped with a warning", !r.run && r.skipMerge && /"coverage:missing"/.test(r.warning || ""));
r = run({ command: "npm run toString" });
ok("inherited object keys are not scripts", !r.run);

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll tests passed");
