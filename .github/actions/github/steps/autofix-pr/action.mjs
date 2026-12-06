/**
 * @fileoverview Keep one rolling lint/format autofix pull request per
 * integration branch. On a `dirty` fix state the fixes were already
 * force-pushed to the autofix branch by the caller; this step opens the pull
 * request if none exists (an existing one is updated by that push). On a
 * `clean` state it closes the pull request and deletes the autofix branch.
 * Nothing else is touched.
 * @module @cldmv/.github.github.steps.autofix-pr
 */

import { getInput } from "../../../common/common/core.mjs";
import { api, parseRepo } from "../../api/_api/core.mjs";
import { autofixBranch, decide } from "./_impl.mjs";

/** The pull request title and body used when one is created. */
export const PR_TITLE = "style: apply automated lint and format fixes";
export const PR_BODY = "Automated lint and format fixes, regenerated from the current tip on every push. Safe to close.";

/** List the open pull requests with the given head and base. */
async function findOpenPr({ token, owner, repo, head, base }) {
	const query = `/pulls?head=${encodeURIComponent(head)}&base=${encodeURIComponent(base)}&state=open&per_page=100`;
	const pulls = await api("GET", query, null, { token, owner, repo });
	return Array.isArray(pulls) ? pulls : [];
}

/** Delete a branch, treating an absent or already-deleted branch as done. */
async function deleteBranch({ token, owner, repo, branch }) {
	try {
		await api("DELETE", `/git/refs/heads/${branch}`, null, { token, owner, repo });
	} catch (e) {
		if (/-> 404\b|-> 422\b/.test(e.message)) return; // already gone
		throw e;
	}
}

/**
 * Run the autofix pull-request update.
 * @param {object} args
 * @param {string} args.state - The fix job's state: `dirty` or `clean`.
 * @param {string} args.integrationBranch - The integration branch the run
 *   is on (e.g. `next`).
 * @param {string} args.token - Minted token with contents + pull-requests
 *   write on this repository.
 * @param {string} args.repository - `owner/repo`.
 * @returns {Promise<{autofixBranch: string, action: string, prNumber: number|null}>}
 */
export async function run({ state, integrationBranch, token, repository }) {
	const branch = autofixBranch(integrationBranch);
	if (!branch) {
		console.log(`::notice::${integrationBranch} carries no autofix branch — nothing to do.`);
		return { autofixBranch: "", action: "skipped", prNumber: null };
	}
	const { owner, repo } = parseRepo(repository);
	const head = `${owner}:${branch}`;
	const open = await findOpenPr({ token, owner, repo, head, base: integrationBranch });
	const openPr = open.length > 0 ? open[0] : null;
	const action = decide({ state, openPr: Boolean(openPr) });
	let prNumber = openPr ? openPr.number : null;

	if (action === "open") {
		const created = await api("POST", "/pulls", { title: PR_TITLE, body: PR_BODY, head, base: integrationBranch }, { token, owner, repo });
		prNumber = created.number;
		console.log(`Opened #${prNumber} (${head} → ${integrationBranch}).`);
	} else if (action === "none") {
		console.log(`#${prNumber} already tracks ${head} → ${integrationBranch}; the force-push updated it.`);
	} else if (action === "close") {
		await api("PATCH", `/pulls/${prNumber}`, { state: "closed" }, { token, owner, repo });
		console.log(`Closed #${prNumber} — ${integrationBranch} no longer carries fixes to apply.`);
		await deleteBranch({ token, owner, repo, branch });
	} else if (action === "delete-branch") {
		await deleteBranch({ token, owner, repo, branch });
	}
	return { autofixBranch: branch, action, prNumber };
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
	try {
		const result = await run({
			state: getInput("state", { required: true }),
			integrationBranch: getInput("integration-branch", { required: true }),
			token: getInput("token", { required: true }),
			repository: process.env.GITHUB_REPOSITORY || ""
		});
		const { setOutputs } = await import("../../../common/common/core.mjs");
		setOutputs({
			"autofix-branch": result.autofixBranch,
			action: result.action,
			"pr-number": result.prNumber == null ? "" : String(result.prNumber)
		});
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exit(1);
	}
}
