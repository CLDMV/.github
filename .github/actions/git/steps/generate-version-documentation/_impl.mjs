/**
 * @fileoverview Pure decision helpers for the VERSION_TAGS.md documentation
 * step: which integration branch carries the documentation commit, and which
 * targets are refused outright.
 * @module @cldmv/.github.git.steps.generate-version-documentation.impl
 */

/** The only branches a documentation commit may ever target. */
export const ALLOWED_TARGETS = new Set(["next", "hotfixes"]);

/**
 * Pull the head refs of the MERGED pull requests associated with a commit,
 * from the `GET /repos/{repo}/commits/{sha}/pulls` response.
 * @param {Array<{head?: {ref?: string}, merged?: boolean}>} pulls
 * @returns {string[]}
 */
export function mergedPrHeadRefs(pulls) {
	if (!Array.isArray(pulls)) return [];
	return pulls.filter((p) => p && p.merged && p.head && p.head.ref).map((p) => p.head.ref);
}

/**
 * Decide which integration branch the documentation commit targets. The
 * release flow merges release PRs into `next` by default and into `hotfixes`
 * for hotfix releases, so the associated pull request's head ref says which
 * lane the release came from. Anything else — or a lookup that came back
 * empty — falls back to `next`.
 * @param {object} args
 * @param {string[]} args.prHeadRefs - Head refs of the merged PRs associated
 *   with the release commit (empty when the lookup failed or found none).
 * @returns {{target: string, reason: string}}
 */
export function decideTarget({ prHeadRefs = [] }) {
	if (prHeadRefs.includes("hotfixes")) {
		return { target: "hotfixes", reason: "the release pull request came from hotfixes" };
	}
	return { target: "next", reason: "default documentation target" };
}

/**
 * Hard guard: a documentation commit is never pushed to the default branch
 * or anything else — only the integration branches.
 * @param {string} target
 * @returns {{ok: boolean, reason: string}}
 */
export function guardTarget(target) {
	if (ALLOWED_TARGETS.has(target)) return { ok: true, reason: "" };
	return {
		ok: false,
		reason: `refusing to target ${target ? JSON.stringify(target) : "(no branch)"} — documentation commits only ever go to next or hotfixes`
	};
}
