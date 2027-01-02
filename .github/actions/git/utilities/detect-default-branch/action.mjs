/**
 * @fileoverview Detect the repository's default branch (master or main).
 * Node entrypoint for the detect-default-branch action.
 * @module @cldmv/.github.git.utilities.detect-default-branch
 */

import { setOutput, runFile } from "../../../common/common/core.mjs";
import { refExists } from "../git-utils.mjs";

try {
	// Primary: ask the remote for its HEAD branch.
	let defaultBranch = "";
	let remote = "";
	try {
		remote = runFile("git", ["remote", "show", "origin"], { stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		// no reachable origin; the local refs below decide
	}
	const match = remote.match(/HEAD branch:\s*(\S+)/);
	if (match) defaultBranch = match[1];

	// Fallback: check whether master or main exists (prefer master).
	if (!defaultBranch) {
		if (refExists("refs/remotes/origin/master")) defaultBranch = "master";
		else if (refExists("refs/remotes/origin/main")) defaultBranch = "main";
		else defaultBranch = "master";
	}

	setOutput("default-branch", defaultBranch);
	console.log(`🎯 Default branch detected: ${defaultBranch}`);
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
