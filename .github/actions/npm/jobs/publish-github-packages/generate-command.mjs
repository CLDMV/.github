/**
 * @fileoverview Generate the npm/yarn publish command for GitHub Packages,
 * honouring a custom command or deriving --access from repository visibility.
 * Node delegation step of the publish-github-packages action.
 * @module @cldmv/.github.npm.jobs.publish-github-packages.generate-command
 */

import { getEventPayload, setOutput } from "../../../common/common/core.mjs";
import { resolvePackageManager } from "../../utilities/detect-package-manager/resolve.mjs";
import { buildPublishCommand, customPublishCommandProblem } from "../../utilities/publish-command/build.mjs";

const customCommand = process.env.CUSTOM_CMD || "";
const packageManager = resolvePackageManager(process.env.PACKAGE_MANAGER || "auto", ".");

let finalCommand;
if (customCommand) {
	console.log("🔧 Using custom publish command");
	// A custom command runs inside the job that holds the registry token,
	// against the downloaded package-contents directory — no lifecycle
	// script has legitimate work left there, and none is run: a custom
	// command must carry --ignore-scripts as its own token itself.
	const problem = customPublishCommandProblem(customCommand);
	if (problem) {
		console.error(
			`::error::The custom publish_command is not safe to run inside the token-holding job: ${problem}. Change the command (it needs --ignore-scripts as its own token and nothing a shell would interpret) or pass an empty publish_command to use the generated one.`
		);
		process.exit(1);
	}
	finalCommand = customCommand;
} else {
	console.log("🔧 Generating GitHub Packages publish command");
	// GitHub Packages access should match repo visibility; "public" only when
	// `private` is explicitly false.
	const isPrivate = getEventPayload().repository?.private;
	const visibility = isPrivate === false ? "public" : "private";
	console.log(`📊 Repository visibility: ${visibility}`);
	const accessLevel = visibility === "public" ? "public" : "restricted";
	console.log(`🔒 Package access level: ${accessLevel}`);
	// Shared with the authoritative builder in utilities/repo-detection
	// (--ignore-scripts always; no provenance on GitHub Packages).
	finalCommand = buildPublishCommand({ packageManager, isPrivate: visibility !== "public", registry: "github-packages" });
}

console.log(`📝 Final publish command: ${finalCommand}`);
setOutput("command", finalCommand);
