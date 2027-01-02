/**
 * @fileoverview The one answer to "which pull request of ours has this head
 * branch". The lookup only considers our own branches: a pull request counts
 * when its head is in this repo.
 * @module @cldmv/.github.github.utilities.own-pulls
 */

import { paginate } from "../api/_api/core.mjs";

const PER_PAGE = 100;
const MAX_PAGES = 50;

/**
 * Every pull request of ours with this head branch, newest first.
 * @public
 * @param {{token: string, owner: string, repo: string}} ctx
 * @param {object} query
 * @param {string} query.head - Branch name, without an owner.
 * @param {string} [query.base] - Base branch. Empty = any.
 * @param {"open"|"closed"|"all"} [query.state="open"]
 * @returns {Promise<object[]>}
 * @throws When the list can't be read in full, so a failure never reads as "no PR".
 */
export async function listOwnPulls({ token, owner, repo }, { head, base = "", state = "open" }) {
	if (!head) throw new Error("listOwnPulls: a head branch is required");
	const query = new URLSearchParams({ state, head: `${owner}:${head}` });
	if (base) query.set("base", base);
	// No rate-limit floor: a partial list is no answer.
	const ctx = { token, owner, repo, perPage: PER_PAGE, maxPages: MAX_PAGES, rateLimitFloor: 0 };
	const { items } = await paginate(`/pulls?${query}`, ctx);
	if (items.length >= PER_PAGE * MAX_PAGES) throw new Error(`The pull requests with head ${head} were cut short at ${items.length}`);
	const ours = `${owner}/${repo}`.toLowerCase();
	return items.filter(
		(pull) => pull.head?.repo?.full_name?.toLowerCase() === ours && pull.head.ref === head && (!base || pull.base?.ref === base)
	);
}

/**
 * Our open pull request from `head` (into `base`), or null.
 * @public
 */
export async function findOpenPull(ctx, { head, base = "" }) {
	return (await listOwnPulls(ctx, { head, base }))[0] || null;
}

/**
 * Our closed pull requests from `head` (into `base`).
 * @public
 * @returns {Promise<{merged: object|null, unmerged: object|null}>} `merged` is
 *   the one merged with exactly `sha` as its head; `unmerged` is the newest one
 *   closed without merging.
 */
export async function findClosedPulls(ctx, { head, base = "", sha = "" }) {
	const closed = await listOwnPulls(ctx, { head, base, state: "closed" });
	const merged = closed.find((pull) => pull.merged_at && sha && pull.head.sha === sha) || null;
	const unmerged = closed.filter((pull) => !pull.merged_at).sort((a, b) => b.number - a.number)[0] || null;
	return { merged, unmerged };
}
