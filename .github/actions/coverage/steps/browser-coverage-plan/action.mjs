/**
 * @fileoverview Entry point for the Browser Coverage Plan step (#696). Reads
 * the inputs and the repo's package.json scripts, and writes run / browsers /
 * skip_merge. Fails only on a malformed browser list.
 * @module @cldmv/.github.actions.coverage.steps.browser-coverage-plan
 */

import { existsSync, readFileSync } from "node:fs";
import { getInput, setOutputs } from "../../../common/common/core.mjs";
import { resolvePackageManager } from "../../../npm/utilities/detect-package-manager/resolve.mjs";
import { plan } from "./plan.mjs";

// Read only when the plan reaches a script check, so a skip switch never
// depends on package.json. A package.json that can't be parsed fails the
// step there.
function readScripts() {
	if (!existsSync("package.json")) return null;
	try {
		return JSON.parse(readFileSync("package.json", "utf8")).scripts || {};
	} catch (error) {
		console.log(`::error title=Browser coverage plan::package.json could not be parsed: ${error.message}`);
		process.exit(1);
	}
}

const result = plan({
	// Read untrimmed: the workflow's job conditions compare the raw input to
	// "[]", so "[]\n" (a folded YAML scalar) must count as asked for here too.
	browsers: process.env.INPUT_BROWSERS ?? "[]",
	command: getInput("command"),
	mergeCommand: getInput("merge_command"),
	skip: getInput("skip", { default: "false" }),
	skipVariable: getInput("skip_variable"),
	scripts: readScripts,
	// Resolved the same way the legs and the coverage job resolve it, since
	// they rewrite a leading `npm` to it.
	packageManager: resolvePackageManager(getInput("package_manager", { default: "auto" })),
	npmrc: existsSync(".npmrc") ? readFileSync(".npmrc", "utf8") : ""
});

if (result.error) {
	console.log(`::error title=Browser coverage plan::${result.error}`);
	process.exit(1);
}
if (result.notice) console.log(`::notice title=Browser coverage skipped::${result.notice}`);
if (result.warning) console.log(`::warning title=Browser coverage skipped::${result.warning}`);
if (result.run) console.log(`Browser coverage legs: ${result.browsers.join(", ")}`);

setOutputs({
	run: String(result.run),
	browsers: JSON.stringify(result.browsers),
	skip_merge: String(result.skipMerge)
});
