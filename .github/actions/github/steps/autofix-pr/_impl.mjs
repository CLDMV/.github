/**
 * @fileoverview Pure decision helpers for the lint/format autofix pull
 * request: which branch carries the fixes for a given integration branch,
 * and what to do about that branch's pull request for a given fix state.
 * @module @cldmv/.github.github.steps.autofix-pr.impl
 */

/**
 * The branch that carries the automated lint/format fixes for an integration
 * branch. Empty for any other ref — those runs skip the autofix pull request
 * entirely.
 * @param {string} integrationBranch - The ref the run is on (e.g. `next`).
 * @returns {string} `style/autofix` for `next`, `style/autofix-hotfixes` for
 *   `hotfixes`, otherwise "".
 */
export function autofixBranch(integrationBranch) {
	switch (integrationBranch) {
		case "next":
			return "style/autofix";
		case "hotfixes":
			return "style/autofix-hotfixes";
		default:
			return "";
	}
}

/**
 * What to do about the autofix pull request, given the fix state and whether
 * an open pull request already exists for the autofix branch.
 * @param {object} args
 * @param {string} args.state - The fix job's state: `dirty` or `clean`.
 * @param {boolean} args.openPr - Whether an open pull request exists with
 *   the autofix branch as head and the integration branch as base.
 * @returns {string} For `dirty`: `open` when no pull request exists yet (the
 *   force-push already updated an existing one), else `none`. For `clean`:
 *   `close` (close the pull request, then delete the branch) when one
 *   exists, else `delete-branch`. Never touches any other branch or pull
 *   request.
 */
export function decide({ state, openPr }) {
	if (state === "dirty") return openPr ? "none" : "open";
	if (state === "clean") return openPr ? "close" : "delete-branch";
	throw new Error(`Unexpected fix state ${JSON.stringify(state)}`);
}
