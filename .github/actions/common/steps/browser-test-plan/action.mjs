/**
 * @fileoverview Entry point for the Browser Test Plan step (#719). Writes run
 * and browsers for workflow-ci.yml's browser test legs.
 * @module @cldmv/.github.common.steps.browser-test-plan
 */

import { getInput, setOutputs } from "../../../common/common/core.mjs";
import { plan } from "./plan.mjs";

const result = plan({
	browsers: process.env.INPUT_BROWSERS ?? "",
	coverageRun: getInput("coverage_run"),
	coverageBrowsers: getInput("coverage_browsers", { default: "[]" })
});

if (result.error) {
	console.log(`::error title=Browser test plan::${result.error.replace(/%/g, "%25").replace(/\r?\n/g, " ")}`);
	process.exit(1);
}
console.log(`Browser test legs: ${result.browsers.join(", ") || "none"}`);
if (result.covered.length) console.log(`Run by their coverage leg instead: ${result.covered.join(", ")}`);

setOutputs({
	run: String(result.browsers.length > 0),
	browsers: JSON.stringify(result.browsers)
});
