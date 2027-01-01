/**
 * @fileoverview Update the package.json version using the appropriate package
 * manager, skipping the write when it is already current. Node entrypoint for
 * the update-package-version action.
 * @module @cldmv/.github.npm.steps.update-package-version
 */

import fs from "node:fs";
import { getInput, runFile } from "../../../common/common/core.mjs";
import { resolvePackageManager } from "../../utilities/detect-package-manager/resolve.mjs";
import { enableCorepack } from "../../utilities/corepack/enable.mjs";

try {
	const newVersion = getInput("new-version", { required: true });
	const pm = resolvePackageManager(getInput("package-manager", { default: "auto" }), ".");

	const currentVersion = JSON.parse(fs.readFileSync("package.json", "utf8")).version;

	if (currentVersion === newVersion) {
		console.log(`📝 Package.json already at version ${newVersion} - no update needed`);
	} else {
		console.log(`📝 Updating package.json from ${currentVersion} to ${newVersion}`);
		// Provision pnpm/yarn via corepack (installed from npm on Node 25+, where it isn't bundled).
		if (pm !== "npm") enableCorepack();
		if (pm === "yarn") {
			runFile("yarn", ["version", "--new-version", newVersion, "--no-git-tag-version"], { stdio: "inherit" });
		} else if (pm === "pnpm") {
			runFile("pnpm", ["version", newVersion, "--no-git-tag-version"], { stdio: "inherit" });
		} else {
			runFile("npm", ["version", newVersion, "--no-git-tag-version"], { stdio: "inherit" });
		}
		console.log(`📝 Updated package.json to version ${newVersion}`);
	}
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
