/**
 * @fileoverview Command-line entry to own-pulls.mjs for the workflows that run
 * it from their own checkout of this repo (`node …/find-own-pull/action.mjs`).
 * There is no action.yml: docs/conventions/new-internal-actions.md.
 *
 * Reads GH_TOKEN, GITHUB_REPOSITORY, HEAD_BRANCH, BASE_BRANCH and HEAD_SHA.
 * Writes the outputs `open` (number of our open PR), `merged` (number of our PR
 * already merged at HEAD_SHA), `reopenable` (newest one closed without merging)
 * and `done` (`true` when merged and nothing is open).
 * @module @cldmv/.github.github.steps.find-own-pull
 */

import { setOutputs } from "../../../common/common/core.mjs";
import { parseRepo } from "../../api/_api/core.mjs";
import { findClosedPulls, findOpenPull } from "../../utilities/own-pulls.mjs";

try {
	const { GH_TOKEN: token, HEAD_BRANCH: head, BASE_BRANCH: base, HEAD_SHA: sha } = process.env;
	if (!token || !base) throw new Error("GH_TOKEN and BASE_BRANCH are required");
	const ctx = { token, ...parseRepo(process.env.GITHUB_REPOSITORY) };

	const open = await findOpenPull(ctx, { head, base });
	const { merged, unmerged } = await findClosedPulls(ctx, { head, base, sha });

	if (open) console.log(`::notice::Existing PR #${open.number} (${head} → ${base}).`);
	if (merged) console.log(`::notice::PR #${merged.number} already merged ${head} at ${sha} into ${base}.`);
	setOutputs({
		open: String(open?.number ?? ""),
		merged: String(merged?.number ?? ""),
		reopenable: String(unmerged?.number ?? ""),
		done: String(Boolean(merged) && !open)
	});
} catch (error) {
	console.error(`::error::Could not look up the pull requests: ${error.message}`);
	process.exit(1);
}
