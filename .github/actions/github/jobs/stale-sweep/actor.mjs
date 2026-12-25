/**
 * @fileoverview Apply stale-sweep decisions: add/remove labels, post
 * comments, close items. Each function is dry-run aware. Talks to the
 * GitHub REST API via the shared `api` helper.
 * @module @cldmv/.github.github.jobs.stale-sweep.actor
 */

import { api } from "../../api/_api/core.mjs";

/**
 * Post the notice, then apply the stale label. The label comes last: whatever
 * happens after it counts as activity, so the sweep's own comment must not. If
 * the comment fails, nothing is labeled, and nothing gets closed unannounced.
 *
 * If the label fails after the comment, the comment counts as activity on the next
 * run and the count starts again. The item only stays open longer and the run
 * fails; avoiding it would mean reading the comments of every quiet item.
 */
export async function markStale({ owner, repo, token, item, label, message, dryRun }) {
	const number = item.number;
	console.log(`  → ${dryRun ? "[dry-run] " : ""}MARK STALE: #${number} "${item.title}"`);
	if (dryRun) return;

	if (message) {
		await api("POST", `/issues/${number}/comments`, { body: message }, { token, owner, repo });
	}
	await api("POST", `/issues/${number}/labels`, { labels: [label] }, { token, owner, repo });
}

/**
 * Close the item, then post the closing comment, so a close that fails leaves no
 * "closed" notice on an open item.
 */
export async function closeItem({ owner, repo, token, item, message, dryRun }) {
	const number = item.number;
	console.log(`  → ${dryRun ? "[dry-run] " : ""}CLOSE: #${number} "${item.title}"`);
	if (dryRun) return;

	await api("PATCH", `/issues/${number}`, { state: "closed", state_reason: "not_planned" }, { token, owner, repo });
	if (!message) return;
	try {
		await api("POST", `/issues/${number}/comments`, { body: message }, { token, owner, repo });
	} catch (err) {
		throw new Error(`closed, but the closing comment failed: ${err.message.split("\n")[0]}`, { cause: err });
	}
}

/** Remove the stale label: activity resumed, or the item may no longer be swept. */
export async function unstale({ owner, repo, token, item, label, dryRun }) {
	const number = item.number;
	console.log(`  → ${dryRun ? "[dry-run] " : ""}UN-STALE: #${number} "${item.title}"`);
	if (dryRun) return;

	try {
		await api("DELETE", `/issues/${number}/labels/${encodeURIComponent(label)}`, null, { token, owner, repo });
	} catch (err) {
		// Label may have been removed between scan and apply — ignore 404.
		if (err.status !== 404) throw err;
	}
}
