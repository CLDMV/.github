/**
 * @fileoverview Output the running Node.js version (normalized, no leading "v")
 * and a label (the input label, or the version). Node entrypoint for the
 * get-node-version action.
 * @module @cldmv/.github.node.steps.get-node-version
 */

import { execSync } from "node:child_process";
import { getInput, nodeArtifactLabel, setOutput } from "../../../common/common/core.mjs";

try {
	const version = execSync("node --version").toString().trim().replace(/^v/, "");
	setOutput("node-version", version);
	// The label names the build artifact, so it goes through the shared
	// cleaner: an explicit label is cleaned the same way calculate-names
	// cleans node_version, keeping `build-artifacts-<label>` in lockstep with
	// the release flow's `build-artifacts-<major>` lookup. No label falls
	// back to the resolved version.
	setOutput("node-label", getInput("label") ? nodeArtifactLabel(getInput("label")) : version);
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
