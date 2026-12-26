/**
 * @fileoverview Telling a repo's own release pull requests apart from others.
 * @module @cldmv/.github.common.utilities.release-pr
 */

/** The branches a release pull request comes from. */
export const RELEASE_BRANCHES = ["next", "hotfixes"];

/**
 * Whether a pull request is one of the repo's own release pull requests: from a
 * release branch of the same repo into its default branch.
 *
 * @param {object} [branches] - the PR's `head`, `headRepo`, `base`, `baseRepo` and `defaultBranch`.
 * @returns {boolean}
 */
export function isOwnReleasePr(branches) {
	if (!branches) return false;
	const { head, headRepo, base, baseRepo, defaultBranch } = branches;
	return RELEASE_BRANCHES.includes(head) && headRepo === baseRepo && base === defaultBranch;
}
