/**
 * @fileoverview The one answer to "which pull request of ours has this head
 * branch". The lookup only considers our own branches: a pull request counts
 * when its head is in this repo.
 * @module @cldmv/.github.github.utilities.own-pulls
 */

import { setTimeout as sleep } from "node:timers/promises";
import { sameRepo } from "../../common/utilities/release-pr.mjs";
import { api, paginate } from "../api/_api/core.mjs";

const PER_PAGE = 100;
const MAX_PAGES = 50;

/**
 * Whether a pull request's head is in `repository` (`owner/repo`).
 * @public
 */
export function isOwnPull(pull, repository) {
	return Boolean(pull?.head?.repo) && sameRepo(pull.head.repo.full_name, repository);
}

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
	return items.filter((pull) => isOwnPull(pull, `${owner}/${repo}`) && pull.head.ref === head && (!base || pull.base?.ref === base));
}

/**
 * Our open pull request from `head` (into `base`), or null.
 * @public
 */
export async function findOpenPull(ctx, { head, base = "" }) {
	return (await listOwnPulls(ctx, { head, base }))[0] || null;
}

/**
 * The commit a branch of ours is on now, or null when the branch is gone.
 * @public
 */
export async function branchTip(ctx, branch) {
	try {
		const ref = await api("GET", `/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, null, ctx);
		return ref?.object?.sha || "";
	} catch (error) {
		if (error.status === 404) return null;
		throw error;
	}
}

/** Tries that add up to about a minute at the default wait. @public */
export const HEAD_CHECK_TRIES = 7;

/**
 * Whether a pull request's head is the commit its branch is on. GitHub can drop
 * a push event and leave the pull request on an old head while the branch has
 * moved on. A missing branch counts as behind.
 * @public
 * @param {{token: string, owner: string, repo: string}} ctx
 * @param {{number: number, head: {ref: string, sha: string}}} pull
 * @param {{tries?: number, wait?: number}} [options] - `wait` is the
 *   milliseconds between tries; the pull request is read again after each.
 * @returns {Promise<{head: string, tip: string|null, behind: boolean}>}
 * @throws When the API still fails on the last try.
 */
export async function headAgainstBranch(ctx, pull, { tries = HEAD_CHECK_TRIES, wait = 10_000 } = {}) {
	let head = pull.head.sha;
	for (let attempt = 1; ; attempt++) {
		try {
			if (attempt > 1) head = (await api("GET", `/pulls/${pull.number}`, null, ctx)).head.sha;
			const tip = await branchTip(ctx, pull.head.ref);
			const behind = head !== tip;
			if (!behind || attempt >= tries) return { head, tip, behind };
		} catch (error) {
			if (attempt >= tries) throw error;
		}
		await sleep(wait);
	}
}

/**
 * The milliseconds between head checks: HEAD_CHECK_WAIT, else ten seconds.
 * @public
 */
export function headCheckWait(value = process.env.HEAD_CHECK_WAIT) {
	return value ? Number(value) : 10_000;
}

/** What to do about a pull request that stayed behind its branch. @public */
export const BEHIND_ADVICE = "Push to the branch again, or close and reopen the pull request.";

/**
 * One sentence naming both commits of a pull request that is behind its branch.
 * @public
 */
export function describeBehind(pull, { head, tip }) {
	const now = tip ? `is at ${tip.slice(0, 9)}` : "no longer exists";
	return `PR #${pull.number} is at ${head.slice(0, 9)}, but ${pull.head.ref} ${now}.`;
}

/**
 * Our closed pull requests from `head` (into `base`).
 * @public
 * @returns {Promise<{merged: object|null, unmerged: object|null}>} `merged` is
 *   the one merged with exactly one of `shas` as its head; `unmerged` is the newest one
 *   closed without merging.
 */
export async function findClosedPulls(ctx, { head, base = "", shas = [] }) {
	const closed = await listOwnPulls(ctx, { head, base, state: "closed" });
	const merged = closed.find((pull) => pull.merged_at && shas.includes(pull.head.sha)) || null;
	const unmerged = closed.filter((pull) => !pull.merged_at).sort((a, b) => b.number - a.number)[0] || null;
	return { merged, unmerged };
}
