/**
 * @fileoverview Pure identity decisions for the CLA signature check.
 *
 * The `GET /pulls/{n}/commits` entries carry no `author_association`, and the
 * `commit.verification` object has no `signer` — only `verified`, `reason`,
 * `signature`, `payload` and `verified_at`. Membership therefore cannot come
 * from the commit entry alone. A commit is exempt from signing when:
 *   - its author is the pull request opener and the opener's
 *     `author_association` (GitHub-computed, on the pull request) is a
 *     member association, or
 *   - the commit is TIED to an account — `commit.verification.verified` is
 *     true AND the entry's `committer.login` equals the `author.login` (the
 *     signature verifies a key of the account matching the committer email) —
 *     AND the org-members check confirms that account. A merge commit GitHub
 *     itself made and signed (committer `web-flow`, two or more parents) is
 *     tied too: GitHub writes the acting account as its author, so it is the
 *     account that merged the pull request.
 * A commit whose author cannot be resolved to an account at all is unsigned
 * for the purposes of the check.
 *
 * @module @cldmv/.github.community.jobs.cla-check.identity
 */

/** author_association values GitHub vouches as write access to the repo. */
export const MEMBER_ASSOCIATIONS = new Set(["MEMBER", "OWNER", "COLLABORATOR"]);

/**
 * Normalize one commit's author identity from the `GET /pulls/{n}/commits`
 * entry shape.
 *
 * @param {object} c - One commit entry from the pulls commits API.
 * @returns {{ login: string|null, id: string|null, type: string, verified: boolean,
 *   committerLogin: string|null, parentCount: number, authorName: string, authorEmail: string, sha: string,
 *   allTied?: boolean }}
 */
export function commitIdentity(c) {
	return {
		login: c?.author?.login || null,
		id: c?.author?.id != null ? String(c.author.id) : null,
		type: c?.author?.type || "",
		verified: c?.commit?.verification?.verified === true,
		committerLogin: c?.committer?.login || null,
		parentCount: Array.isArray(c?.parents) ? c.parents.length : 0,
		authorName: c?.commit?.author?.name || "",
		authorEmail: c?.commit?.author?.email || "",
		sha: c?.sha || ""
	};
}

/** The account GitHub commits as when it writes a commit itself (merges, web edits). */
export const GITHUB_COMMITTER = "web-flow";

/**
 * Whether a commit is tied to its author account by a verified signature:
 * either the committer account is the author account, or the commit is a
 * GitHub-made merge commit (committer `web-flow`, two or more parents), whose
 * author GitHub sets to the account that merged. Squash and rebase commits
 * are also committed by `web-flow`, but carry the original author, so a
 * single-parent `web-flow` commit is not tied.
 */
export function tiedToAccount(entry) {
	if (entry.verified !== true || entry.login == null || entry.committerLogin == null) return false;
	if (entry.committerLogin === entry.login) return true;
	return entry.committerLogin === GITHUB_COMMITTER && entry.parentCount >= 2;
}

/**
 * Whether a commit's author is exempt from signing as a member, by a verified
 * identity signal only. `isMember` resolves org membership for an account and
 * may be async; it is called only for commits tied to their account.
 *
 * @param {object} entry - A commitIdentity() result.
 * @param {object} args
 * @param {string} [args.openerLogin]
 * @param {string} [args.openerAssociation]
 * @param {(login: string) => boolean|Promise<boolean>} args.isMember
 * @returns {Promise<boolean>}
 */
export async function memberExempt(entry, { openerLogin = "", openerAssociation = "", isMember } = {}) {
	if (!entry.login || entry.id == null) return false;
	const openerMember = MEMBER_ASSOCIATIONS.has(openerAssociation);
	if (entry.login === openerLogin && openerMember) return true;
	// The caller folds the per-commit tie across every commit attributed to
	// the login; the exemption rides on ALL of them being tied.
	if (entry.allTied === true && isMember) return Boolean(await isMember(entry.login));
	return false;
}
