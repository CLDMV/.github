/**
 * @fileoverview Telling a repo's own release pull requests apart from others.
 * @module @cldmv/.github.common.utilities.release-pr
 */

/** The branches a release pull request comes from. */
export const RELEASE_BRANCHES = ["next", "hotfixes"];

/** The usual release targets. A repo's default branch counts besides them. */
const USUAL_TARGETS = ["master", "main"];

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
 * release branch of the same repo into `master`, `main` or its default branch.
 * The default branch can be another one (say `dev`) while releases go into
 * `master`, so it adds to the usual targets and doesn't replace them.
 *
 * @param {object} [branches] - the PR's `head`, `headRepo`, `base`, `baseRepo` and `defaultBranch`.
 * @param {object} [lanes] - other release branches (`heads`) and targets (`bases`) than the usual ones.
 *   `bases` replaces all the usual targets, the default branch included.
 * @returns {boolean}
 */
export function isOwnReleasePr(branches, { heads = RELEASE_BRANCHES, bases } = {}) {
	if (!branches) return false;
	const { head, headRepo, base, baseRepo, defaultBranch } = branches;
	const targets = bases ?? [...USUAL_TARGETS, defaultBranch].filter(Boolean);
	// A null head repo is a deleted one; undefined is one the caller doesn't know.
	return heads.includes(head) && headRepo !== null && sameRepo(headRepo, baseRepo) && targets.includes(base);
}

/**
 * The `branches` argument of `isOwnReleasePr` for a GitHub pull request object.
 *
 * @param {object} pull - from the API or an event payload.
 * @param {object} [known]
 * @param {string} [known.repository] - `owner/repo`, used when the pull request names no base repo.
 * @param {string} [known.defaultBranch] - wins over the one on the pull request.
 * @returns {{head: string, headRepo: string|null, base: string, baseRepo: string, defaultBranch: string}}
 */
export function branchesOf(pull, { repository = "", defaultBranch = "" } = {}) {
	const { head, base } = pull || {};
	return {
		head: head?.ref,
		headRepo: head?.repo === null ? null : (head?.repo?.full_name ?? ""),
		base: base?.ref,
		baseRepo: base?.repo?.full_name ?? repository,
		defaultBranch: defaultBranch || base?.repo?.default_branch || ""
	};
}
