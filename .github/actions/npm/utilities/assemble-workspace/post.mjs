/**
 * @fileoverview Post step for assemble-workspace: put the calling repo's
 * checkout back at $GITHUB_WORKSPACE (replacing the symlink) and remove the
 * assembled umbrella, so later post steps (actions/checkout's credential
 * cleanup) and a reused self-hosted runner see a normal workspace again.
 * Best effort: a failure here is logged as a warning, never fails the job.
 * @module @cldmv/.github.npm.utilities.assemble-workspace.post
 */

import { existsSync, lstatSync, renameSync, rmSync, unlinkSync, cpSync } from "node:fs";

const workspace = process.env.STATE_workspace || "";
const memberDir = process.env.STATE_member_dir || "";
const root = process.env.STATE_root || "";

try {
	if (workspace && memberDir && existsSync(memberDir) && lstatSync(workspace, { throwIfNoEntry: false })?.isSymbolicLink()) {
		unlinkSync(workspace);
		try {
			renameSync(memberDir, workspace);
		} catch (error) {
			if (error.code !== "EXDEV") throw error;
			cpSync(memberDir, workspace, { recursive: true, verbatimSymlinks: true });
		}
		console.log(`↩ Moved the checkout back to ${workspace}`);
	}
	if (root && existsSync(root)) {
		rmSync(root, { recursive: true, force: true });
		console.log(`🧹 Removed ${root}`);
	}
} catch (error) {
	console.log(`::warning::Restoring the workspace after the umbrella install failed: ${error.message}`);
}
