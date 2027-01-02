/**
 * @fileoverview Telling a repo's own release pull requests apart from others.
 * @module @cldmv/.github.common.utilities.release-pr
 */

/** The branches a release pull request comes from. */
export const RELEASE_BRANCHES = ["next", "hotfixes"];

/**
 * Whether two repo names (`owner/repo`) are the same repo. GitHub ignores case.
 *
 * @param {string} [a]
 * @param {string} [b]
 * @returns {boolean}
 */
export function sameRepo(a, b) {
	return String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
}

/**
 * Whether a pull request is one of the repo's own release pull requests: from a
 * release branch of the same repo into its default branch.
 *
 * @param {object} [branches] - the PR's `head`, `headRepo`, `base`, `baseRepo` and `defaultBranch`.
 * @param {object} [lanes] - other release branches (`heads`) and targets (`bases`) than the usual ones.
 * @returns {boolean}
 */
export function isOwnReleasePr(branches, { heads = RELEASE_BRANCHES, bases = [branches?.defaultBranch] } = {}) {
	if (!branches) return false;
	const { head, headRepo, base, baseRepo } = branches;
	return heads.includes(head) && sameRepo(headRepo, baseRepo) && bases.includes(base);
}
