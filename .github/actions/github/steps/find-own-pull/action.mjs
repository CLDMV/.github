/**
 * @fileoverview Command-line entry to own-pulls.mjs for the workflows that run
 * it from their own checkout of this repo (`node …/find-own-pull/action.mjs`).
 * There is no action.yml: docs/conventions/new-internal-actions.md.
 *
 * Reads GH_TOKEN, GITHUB_REPOSITORY, HEAD_BRANCH, BASE_BRANCH and HEAD_SHA.
 * Writes the outputs `open` (number of our open PR), `merged` (number of our PR
 * already merged at HEAD_SHA or at the commit the branch is on by now),
 * `reopenable` (newest one closed without merging) and `done` (`true` when
 * nothing is open and the branch is merged or gone).
 * @module @cldmv/.github.github.steps.find-own-pull
 */

import { setOutputs } from "../../../common/common/core.mjs";
import { parseRepo } from "../../api/_api/core.mjs";
import { branchTip, findClosedPulls, findOpenPull } from "../../utilities/own-pulls.mjs";

try {
	const { GH_TOKEN: token, HEAD_BRANCH: head, BASE_BRANCH: base, HEAD_SHA: sha } = process.env;
	if (!token || !base) throw new Error("GH_TOKEN and BASE_BRANCH are required");
	const ctx = { token, ...parseRepo(process.env.GITHUB_REPOSITORY) };

	const open = await findOpenPull(ctx, { head, base });
	// A later push may have been merged while this run was waiting.
	const tip = await branchTip(ctx, head);
	const { merged, unmerged } = await findClosedPulls(ctx, { head, base, shas: [sha, tip].filter(Boolean) });

	if (open) console.log(`::notice::Existing PR #${open.number} (${head} → ${base}).`);
	if (merged) console.log(`::notice::PR #${merged.number} already merged ${head} at ${merged.head.sha} into ${base}.`);
	if (tip === null) console.log(`::notice::${head} no longer exists.`);
	setOutputs({
		open: String(open?.number ?? ""),
		merged: String(merged?.number ?? ""),
		reopenable: String(unmerged?.number ?? ""),
		done: String(!open && (Boolean(merged) || tip === null))
	});
} catch (error) {
	console.error(`::error::Could not look up the pull requests: ${error.message}`);
	process.exit(1);
}
