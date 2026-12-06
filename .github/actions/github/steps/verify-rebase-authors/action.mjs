/**
 * @fileoverview Refuse the bot's `rebase` command when the branch carries
 * commits whose author is not the commenter, or whose author cannot be
 * resolved to an account: the rebase re-signs every rebased commit with the
 * bot's key, so it must only ever rebase the commenter's own commits.
 *
 * @module @cldmv/.github.github.steps.verify-rebase-authors
 */

import { getInput, setOutput, debugLog } from "../../../common/common/core.mjs";
import { authorsRefuse } from "./_impl.mjs";

/**
 * Read the pull request's commits, decide, and publish the outputs.
 *
 * @param {object} args
 * @param {string} args.prNumber
 * @param {string} args.commenter
 * @param {string} args.token
 * @param {string} [args.repository] - owner/name; defaults to GITHUB_REPOSITORY.
 * @param {string} [args.apiUrl] - REST root; defaults to GITHUB_API_URL or github.com.
 * @param {(path: string) => Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>} [args.fetchImpl]
 * @returns {Promise<{ refuse: boolean, commits: string[] }>}
 */
export async function run({ prNumber, commenter, token, repository, apiUrl, fetchImpl } = {}) {
	const repo = repository || process.env.GITHUB_REPOSITORY || "";
	const root = apiUrl || process.env.GITHUB_API_URL || "https://api.github.com";
	const doFetch =
		fetchImpl ||
		((path) => fetch(`${root}${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } }));

	let commits;
	try {
		const res = await doFetch(`/repos/${repo}/pulls/${prNumber}/commits?per_page=100`);
		if (!res.ok) {
			// A read failure must not rebase someone else's work: refuse.
			console.log(`::warning::Could not read the pull request's commits (${res.status}) — refusing the rebase.`);
			return finish({ refuse: true, commits: [`the pull request's commits could not be read (${res.status})`] });
		}
		commits = (await res.json()) || [];
	} catch (err) {
		console.log(`::warning::Could not read the pull request's commits (${err.message}) — refusing the rebase.`);
		return finish({ refuse: true, commits: [`the pull request's commits could not be read (${err.message})`] });
	}
	return finish(authorsRefuse(commits, commenter));
}

function finish(verdict) {
	setOutput("refuse", verdict.refuse ? "true" : "");
	setOutput("detail", verdict.commits.join("\n"));
	if (verdict.refuse) {
		console.log(`Rebase refused: ${verdict.commits.length} commit(s) not authored by the commenter.`);
	}
	debugLog(`verify-rebase-authors: refuse=${verdict.refuse}`);
	return verdict;
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
	await run({
		prNumber: getInput("pr-number", { required: true }),
		commenter: getInput("commenter", { required: true }),
		token: getInput("github-token", { required: true })
	});
}
