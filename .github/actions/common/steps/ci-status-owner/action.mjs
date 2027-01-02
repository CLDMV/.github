/**
 * @fileoverview Decide whether this CI run owns the `✅ Required PR Check`
 * status for its head SHA (CLDMV/.github#531).
 *
 * The ci.yml caller runs on `push` and on `pull_request`. For an in-repo PR
 * the push run on the head branch tests the head SHA and posts the required
 * check, so the pull_request run must not run CI again. Two pull_request
 * cases still need their own run:
 *   - a fork PR: no push run fires upstream for fork commits;
 *   - a release PR (head `next` / `hotfixes`) whose head commit is the bot's
 *     `chore: bump version`: workflow-ci.yml's commit-gate skips the matrix
 *     on that push, so nothing has tested the SHA.
 * A release PR whose head is any other commit (a feature merge, the base→next
 * sync merge, a lint-format autofix) was tested by its push run, and running
 * the matrix again only doubles the release's wait. That holds only when the
 * push run exists: GitHub sometimes never creates the push event for a merge
 * (seen after a merge API call timed out), and a check from a
 * workflow_dispatch run doesn't satisfy the ruleset. So the pull_request run
 * looks for this workflow's push run on the head SHA, polling briefly since
 * both events fire together, and owns the check when there is none. A
 * close/reopen of the release PR then recovers a lost push event. A failed
 * lookup fails safe like the commit read: the run owns the check. On a
 * private repo the lookup needs `actions: read` on the job (a contents-only
 * token can read workflow runs only on a public repo); without it every
 * release-PR run tests its head again, and the warning says what to grant.
 *
 * The pull_request event payload doesn't carry the head commit's message, so
 * it's read from the API. A lookup failure fails safe: the run owns the
 * status and tests the SHA, a duplicate run at worst.
 *
 * @module @cldmv/.github.common.steps.ci-status-owner
 */

import { getInput, getEventPayload, setOutputs } from "../../../common/common/core.mjs";
import { api, parseRepo } from "../../../github/api/_api/core.mjs";
import { RELEASE_BRANCHES } from "../../utilities/release-pr.mjs";

/**
 * Whether a commit message starts with any of the prefixes.
 *
 * @param {string} message
 * @param {string[]} prefixes
 * @returns {boolean}
 */
export function isBumpCommit(message, prefixes) {
	const msg = String(message || "");
	return prefixes.some((p) => p && msg.startsWith(p));
}

/**
 * Split the comma-separated prefixes input.
 *
 * @param {string} raw
 * @returns {string[]}
 */
export function parsePrefixes(raw) {
	return String(raw || "")
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
}

/**
 * The workflow file's path from GITHUB_WORKFLOW_REF
 * (`owner/repo/.github/workflows/ci.yml@refs/...`), or "" when it can't be read.
 *
 * @param {string} ref
 * @returns {string}
 */
export function workflowPathFromRef(ref) {
	const match = String(ref || "").match(/^[^/]+\/[^/]+\/(.+?)@/);
	return match ? match[1] : "";
}

/**
 * Whether the runs include a push run of this workflow on the SHA, pushed to
 * the given branch. With no workflow path or branch, that filter is skipped.
 * The branch matters because a feature branch cut at the same commit has its
 * own push run, which may have been cancelled by that branch's next push.
 *
 * @param {{ event?: string, head_sha?: string, path?: string, head_branch?: string }[]} runs
 * @param {string} sha
 * @param {string} workflowPath
 * @param {string} [branch]
 * @returns {boolean}
 */
export function pushRunFor(runs, sha, workflowPath, branch = "") {
	return (runs || []).some(
		(run) =>
			run?.event === "push" &&
			run?.head_sha === sha &&
			(!workflowPath || run?.path === workflowPath) &&
			(!branch || run?.head_branch === branch)
	);
}

/**
 * Whether an API error can't go away by asking again: a 4xx other than a
 * rate limit (429, or a 403 that says "rate limit").
 *
 * @param {Error} error
 * @returns {boolean}
 */
export function isPermanentError(error) {
	const message = String(error?.message || "");
	return /-> 4\d\d\b/.test(message) && !/-> 429\b/.test(message) && !/rate limit/i.test(message);
}

/**
 * Look for the push run a few times, waiting between looks, since the push and
 * pull_request events for one push fire together. A look that throws counts as
 * "not seen yet", unless the error is permanent (a 403 for lack of
 * `actions: read`), which is thrown at once; otherwise it throws only when
 * every look failed.
 *
 * @param {object} args
 * @param {() => Promise<boolean>} args.list - One look; true when the push run exists.
 * @param {(ms: number) => Promise<void>} args.sleep
 * @param {number} args.attempts
 * @param {number} args.interval - Milliseconds between looks.
 * @returns {Promise<boolean>}
 */
export async function pollPushRun({ list, sleep, attempts, interval }) {
	let lastError = null;
	let answered = false;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			if (await list()) return true;
			answered = true;
		} catch (error) {
			// One failed look (a 5xx, a rate limit) doesn't end the search; the
			// API is often degraded right when a push event goes missing.
			if (isPermanentError(error)) throw error;
			lastError = error;
		}
		if (attempt < attempts) await sleep(interval);
	}
	if (!answered && lastError) throw lastError;
	return false;
}

/**
 * Decide ownership for an event, reading the head commit only when needed.
 *
 * @param {object} args
 * @param {string} args.eventName - GITHUB_EVENT_NAME.
 * @param {object} args.event - Event payload.
 * @param {string[]} args.prefixes - Bump-commit prefixes.
 * @param {(sha: string) => Promise<string>} args.readMessage - Returns the commit message for a SHA.
 * @param {(sha: string, branch: string) => Promise<boolean>} [args.hasPushRun] - Whether this workflow's push run exists for a SHA on the PR's head branch. Without it, a release PR at a non-bump head assumes the push run exists.
 * @returns {Promise<{owns: boolean, reason: string, warn?: boolean}>}
 */
export async function decide({ eventName, event, prefixes, readMessage, hasPushRun }) {
	if (eventName !== "pull_request" && eventName !== "pull_request_target") {
		return { owns: true, reason: `event=${eventName || "<unknown>"}: this run tests its own SHA` };
	}
	const pr = event?.pull_request || {};
	if (pr.head?.repo?.fork === true) {
		return { owns: true, reason: "fork PR: no push run fires upstream for fork commits" };
	}
	const headRef = pr.head?.ref || "";
	if (!RELEASE_BRANCHES.includes(headRef)) {
		return { owns: false, reason: `in-repo PR from ${headRef || "<unknown>"}: the push run on that branch reports the check` };
	}
	const sha = pr.head?.sha || "";
	if (!sha) {
		return { owns: true, warn: true, reason: `release PR from ${headRef} with no head SHA in the payload; running CI to be safe` };
	}
	let message;
	try {
		message = await readMessage(sha);
	} catch (error) {
		return {
			owns: true,
			warn: true,
			reason: `release PR from ${headRef}: reading ${sha.slice(0, 7)} failed (${error.message}); running CI to be safe`
		};
	}
	const subject = String(message || "").split("\n")[0];
	if (isBumpCommit(message, prefixes)) {
		return { owns: true, reason: `release PR head ${sha.slice(0, 7)} is "${subject}", which the push run skips` };
	}
	if (hasPushRun) {
		let found;
		try {
			found = await hasPushRun(sha, headRef);
		} catch (error) {
			const denied = /-> 403\b|not accessible by integration/i.test(error.message) && !/rate limit/i.test(error.message);
			return {
				owns: true,
				warn: true,
				reason: denied
					? `release PR head ${sha.slice(0, 7)} ("${subject}"): this token can't read workflow runs; running CI to be safe. Grant \`actions: read\` to the status-owner job to skip the duplicate run`
					: `release PR head ${sha.slice(0, 7)} ("${subject}"): looking for its push run failed (${error.message}); running CI to be safe`
			};
		}
		if (!found) {
			return {
				owns: true,
				reason: `release PR head ${sha.slice(0, 7)} ("${subject}") has no push run (the push event never fired); this run reports the check`
			};
		}
	}
	return { owns: false, reason: `release PR head ${sha.slice(0, 7)} ("${subject}") was tested by its push run, which reports the check` };
}

async function main() {
	const token = getInput("github-token", { required: true });
	const prefixes = parsePrefixes(getInput("bump_prefixes", { default: "chore: bump version" }));
	const { owner, repo } = parseRepo(process.env.GITHUB_REPOSITORY);
	const workflowPath = workflowPathFromRef(process.env.GITHUB_WORKFLOW_REF);

	const { owns, reason, warn } = await decide({
		eventName: process.env.GITHUB_EVENT_NAME || "",
		event: getEventPayload(),
		prefixes,
		readMessage: async (sha) => (await api("GET", `/commits/${sha}`, null, { token, owner, repo }))?.commit?.message || "",
		hasPushRun: (sha, branch) =>
			pollPushRun({
				list: async () => {
					const res = await api("GET", `/actions/runs?head_sha=${sha}&event=push&branch=${encodeURIComponent(branch)}&per_page=100`, null, {
						token,
						owner,
						repo
					});
					return pushRunFor(res?.workflow_runs, sha, workflowPath, branch);
				},
				sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
				attempts: 4,
				interval: 15000
			})
	});

	if (warn) console.log(`::warning title=CI Status Owner::${reason.replace(/%/g, "%25").replace(/\r?\n/g, " ")}`);
	console.log(`${owns ? "✅" : "⏭️"} owns=${owns}: ${reason}`);
	setOutputs({ owns: owns ? "true" : "false", reason });
	return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		process.exitCode = await main();
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
