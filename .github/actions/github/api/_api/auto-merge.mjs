/**
 * @fileoverview Shared "approve + enable auto-merge" flow: parse the semver
 * bump from a PR title, verify the base branch has CI gating, approve the PR
 * as the bot, and enable auto-merge via GraphQL (falling back to a direct
 * merge when the PR is already mergeable). Factored out of
 * dependabot-auto-merge/action.mjs so redirect-hotfix-pr can drive the same
 * zero-touch flow for the replacement PR it opens against `hotfixes`.
 * @module @cldmv/.github.github.api._api.auto-merge
 */

import { api, paginate } from "./core.mjs";
import {
	parseSemverBump,
	requiredCheckContextsFromRules,
	isNotFoundError,
	allowedMergeMethodsFromRules,
	chooseMergeMethod,
	isAlreadyMergeableError,
	checkDependabotCommits,
	checkPushActors,
	buildCommitGateComment,
	COMMIT_GATE_SENTINEL
} from "../../jobs/dependabot-auto-merge/_impl.mjs";

/** GraphQL helper for enablePullRequestAutoMerge (REST has no equivalent). */
async function graphql(token, query, variables) {
	const res = await fetch("https://api.github.com/graphql", {
		method: "POST",
		headers: {
			"Authorization": `Bearer ${token}`,
			"Accept": "application/vnd.github+json",
			"Content-Type": "application/json"
		},
		body: JSON.stringify({ query, variables })
	});
	if (!res.ok) {
		const text = await res.text();
		throw new Error(`GraphQL ${res.status}: ${text}`);
	}
	const result = await res.json();
	if (result.errors?.length) {
		throw new Error(`GraphQL errors: ${JSON.stringify(result.errors)}`);
	}
	return result.data;
}

/**
 * Approve a PR and enable (or perform) its merge, gated by the same rules
 * dependabot-auto-merge always enforced: a parseable semver bump in the
 * allowed list, and — unless explicitly disabled — required-status-checks
 * on the base branch (an approval-only rule is not sufficient, since this
 * function's own approval would satisfy it).
 *
 * Returns a discriminated result instead of calling process.exit, so both
 * the standalone action and redirect-hotfix-pr's replacement-PR flow can
 * decide their own logging/exit behavior.
 *
 * @public
 * @param {object} opts
 * @param {string} opts.token
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {number} opts.prNumber
 * @param {string} opts.prTitle
 * @param {string} opts.prNodeId
 * @param {string} opts.headSha
 * @param {string} opts.baseRef
 * @param {string[]} [opts.bumpTypes] - Allowed bump types. Default patch+minor.
 * @param {string} [opts.mergeMethod] - Preferred method; narrowed to what the ruleset allows.
 * @param {boolean} [opts.requireBranchProtection] - Refuse if the base has no required checks. Default true.
 * @param {string} [opts.approveBody] - Override the approval review body.
 * @param {string} [opts.commitId] - Pin the approval to this exact head SHA
 *   (the head the commit check ran against). Omitted only by callers that
 *   pinned the head themselves.
 * @returns {Promise<{outcome: "skipped", reason: string, bump?: object} |
 *   {outcome: "auto-merge-enabled"|"merged-directly", bump: object, mergeMethod: string}>}
 */
export async function approveAndEnableAutoMerge({
	token,
	owner,
	repo,
	prNumber,
	prTitle,
	prNodeId,
	headSha,
	baseRef,
	bumpTypes = ["patch", "minor"],
	mergeMethod: mergeMethodInput = "merge",
	requireBranchProtection = true,
	approveBody,
	commitId
}) {
	const bump = parseSemverBump(prTitle);
	if (!bump) {
		return { outcome: "skipped", reason: `Could not parse bump type from title: "${prTitle}"` };
	}
	if (!bumpTypes.includes(bump.type)) {
		return { outcome: "skipped", reason: `Bump type "${bump.type}" not in allowed list (${bumpTypes.join(", ")})`, bump };
	}

	let allowedMerge = [];
	if (requireBranchProtection) {
		let rules;
		try {
			rules = await api("GET", `/rules/branches/${encodeURIComponent(baseRef)}`, null, { token, owner, repo });
		} catch (err) {
			if (isNotFoundError(err.message)) {
				throw new Error(
					`Base branch "${baseRef}" has no effective branch rules (classic protection and rulesets both empty). Refusing to enable auto-merge — this would merge without CI gating. Add a ruleset / branch-protection rule or set require_branch_protection: false to override.`,
					{ cause: err }
				);
			}
			throw new Error(
				`Could not read branch rules for "${baseRef}" (${err.message}). Refusing to enable auto-merge — protection state is unknown. Ensure the token has "Administration: read" (repository rules) on the repo, or set require_branch_protection: false to override.`,
				{ cause: err }
			);
		}

		const requiredCheckContexts = requiredCheckContextsFromRules(rules);
		if (requiredCheckContexts.length === 0) {
			throw new Error(
				`Base branch "${baseRef}" has no effective required status checks (checked classic protection + rulesets). Refusing to enable auto-merge — without CI gating it would merge immediately, and the bot's own approval satisfies any approval-only rule. Add a required-status-checks ruleset / branch protection, or set require_branch_protection: false to override.`
			);
		}
		allowedMerge = allowedMergeMethodsFromRules(rules);
	}

	const mergeMethod = chooseMergeMethod(mergeMethodInput, allowedMerge);

	await api(
		"POST",
		`/pulls/${prNumber}/reviews`,
		{
			event: "APPROVE",
			body: approveBody || `Auto-approved by CLDMV-bot: ${bump.type} bump from ${bump.from} to ${bump.to}.`,
			// Pin the approval to the exact head that was checked: a push that
			// lands between the check and this call dismisses the review
			// instead of carrying it onto unseen commits.
			...(commitId ? { commit_id: commitId } : {})
		},
		{ token, owner, repo }
	);

	const mutation = `
		mutation EnableAutoMerge($prId: ID!, $method: PullRequestMergeMethod!, $headOid: GitObjectID!) {
			enablePullRequestAutoMerge(input: { pullRequestId: $prId, mergeMethod: $method, expectedHeadOid: $headOid }) {
				pullRequest { autoMergeRequest { enabledAt } }
			}
		}
	`;
	try {
		await graphql(token, mutation, { prId: prNodeId, method: mergeMethod.toUpperCase(), headOid: headSha });
		return { outcome: "auto-merge-enabled", bump, mergeMethod };
	} catch (autoMergeError) {
		// Only fall back to a direct merge when auto-merge couldn't queue *because
		// the PR is already mergeable* (GitHub: "clean"/"unstable status"). Any
		// other failure must surface, not trigger a merge.
		if (!isAlreadyMergeableError(autoMergeError.message)) {
			throw autoMergeError;
		}
		try {
			await api("PUT", `/pulls/${prNumber}/merge`, { merge_method: mergeMethod, sha: headSha }, { token, owner, repo });
		} catch (mergeError) {
			throw new Error(
				`Could not auto-merge or directly merge PR #${prNumber}. Auto-merge: ${autoMergeError.message} | Direct merge: ${mergeError.message}`,
				{ cause: mergeError }
			);
		}
		return { outcome: "merged-directly", bump, mergeMethod };
	}
}

/**
 * Turn a PR's auto-merge OFF. Idempotent: when auto-merge was never enabled
 * (or the PR already merged) the mutation fails and this logs and reports
 * false instead of throwing.
 * @public
 * @param {string} token
 * @param {string} prNodeId
 * @returns {Promise<boolean>} True when the disable succeeded.
 */
export async function disablePullRequestAutoMerge(token, prNodeId) {
	try {
		await graphql(
			token,
			`
				mutation DisableAutoMerge($prId: ID!) {
					disablePullRequestAutoMerge(input: { pullRequestId: $prId }) {
						pullRequest {
							autoMergeRequest {
								enabledAt
							}
						}
					}
				}
			`,
			{ prId: prNodeId }
		);
		return true;
	} catch (error) {
		console.log(`ℹ️ Could not disable auto-merge (likely never enabled): ${error.message}`);
		return false;
	}
}

/**
 * Post the commit-gate comment on a PR, or refresh the existing one: exactly
 * ONE comment carries the sentinel, so a re-run updates it instead of
 * stacking duplicates.
 * @public
 * @param {object} opts
 * @param {string} opts.token
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {number} opts.prNumber
 * @param {Array<{ sha: string, reason: string }>} opts.failures
 * @param {string[]} opts.allowedLogins
 * @returns {Promise<void>}
 */
export async function postOrUpdateCommitGateComment({ token, owner, repo, prNumber, failures, allowedLogins, intro }) {
	const body = buildCommitGateComment(failures, allowedLogins, intro);
	const { items: comments } = await paginate(`/issues/${prNumber}/comments`, { token, owner, repo });
	// Only refresh a comment the bot itself posted: a user quoting the
	// sentinel in their own comment must never become the refresh target.
	const existing = comments.find(
		(c) =>
			typeof c?.body === "string" &&
			c.body.includes(COMMIT_GATE_SENTINEL) &&
			(c.user?.type === "Bot" || Boolean(c.performed_via_github_app))
	);
	if (existing) {
		await api("PATCH", `/issues/comments/${existing.id}`, { body }, { token, owner, repo });
		return;
	}
	await api("POST", `/issues/${prNumber}/comments`, { body }, { token, owner, repo });
}

/**
 * The commit gate a PR must pass before the bot approves it: every commit
 * comes from an allowed bot account ( Dependabot's own commits are committed
 * by `web-flow`) and carries GitHub's verification. On a failing check the
 * PR's auto-merge is turned off and ONE comment naming the failing short
 * SHAs is posted or refreshed; nothing is approved. On success the PR's
 * current head SHA is returned so the caller can approve exactly that head.
 * @public
 * @param {object} opts
 * @param {string} opts.token
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {number} opts.prNumber
 * @param {string} opts.prNodeId
 * @param {string[]} opts.allowedLogins
 * @returns {Promise<{ ok: true, headSha: string, commits: Array<object> } | { ok: false, failures: Array<{ sha: string, reason: string }> }>}
 */
export async function enforceCommitGate({ token, owner, repo, prNumber, prNodeId, allowedLogins, commentIntro }) {
	const { items: commits, rateLimitedOut } = await paginate(`/pulls/${prNumber}/commits`, { token, owner, repo });
	// A rate-limited listing is a PARTIAL listing: an all-allowed prefix must
	// never approve the PR. Skip — the next run re-checks.
	if (rateLimitedOut) {
		console.log(
			`ℹ️ PR #${prNumber}: the commit listing hit the rate-limit floor after ${commits.length} commits; skipping rather than approving a partially checked PR.`
		);
		return { ok: false, rateLimited: true, failures: [] };
	}
	// A Dependabot PR carries one commit per update; a listing this long is
	// not what a Dependabot update looks like — too many commits to check.
	if (commits.length >= 250) {
		console.log(`ℹ️ PR #${prNumber}: ${commits.length} commits is too many to check; skipping.`);
		return { ok: false, tooMany: true, failures: [] };
	}
	const check = checkDependabotCommits(commits, allowedLogins);
	if (!check.ok) {
		await disablePullRequestAutoMerge(token, prNodeId);
		await postOrUpdateCommitGateComment({ token, owner, repo, prNumber, failures: check.failures, allowedLogins, intro: commentIntro });
		return { ok: false, failures: check.failures };
	}
	// The head must still be the last listed commit: a push that landed between
	// the listing and this read means the checked set no longer describes the
	// PR. Skip — the next run re-checks. The caller re-reads the head once more
	// immediately before approving and compares it against the last checked
	// commit, closing the remaining gap.
	const live = await api("GET", `/pulls/${prNumber}`, null, { token, owner, repo });
	const headSha = live?.head?.sha || "";
	if (!headSha || headSha !== (commits[commits.length - 1]?.sha || "")) {
		console.log(
			`ℹ️ PR #${prNumber}: the head moved between the commit listing and this read (${(commits[commits.length - 1]?.sha || "?").slice(0, 7)} → ${headSha.slice(0, 7) || "?"}); skipping rather than approving a partially checked PR.`
		);
		return { ok: false, moved: true, headSha, commits, failures: [] };
	}
	// Commit metadata alone can name a bot: check WHO pushed. The repository
	// activity feed lists every push and force-push on the head branch with
	// the account that performed it; every one of them must be an allowed bot
	// account.
	const { items: activity, rateLimitedOut: activityLimited } = await paginate(
		`/activity?ref=${encodeURIComponent(`refs/heads/${live.head?.ref || ""}`)}`,
		{ token, owner, repo }
	);
	if (activityLimited) {
		console.log(
			`ℹ️ PR #${prNumber}: the push-activity listing hit the rate-limit floor after ${activity.length} entries; skipping rather than approving a partially checked PR.`
		);
		return { ok: false, rateLimited: true, failures: [] };
	}
	const pushCheck = checkPushActors(activity, allowedLogins);
	if (!pushCheck.ok) {
		await disablePullRequestAutoMerge(token, prNodeId);
		await postOrUpdateCommitGateComment({ token, owner, repo, prNumber, failures: pushCheck.failures, allowedLogins, intro: commentIntro });
		return { ok: false, failures: pushCheck.failures };
	}
	// The listed commits travel with the result so a caller that acts on them
	// (the redirector's cherry-pick) acts on exactly the checked set.
	return { ok: true, headSha, commits };
}

/**
 * Protect a Dependabot PR from merging without a fresh commit check: turn
 * auto-merge off and dismiss the bot's own approval (which would otherwise
 * satisfy the review requirement while the head carries unchecked commits).
 * Never approves and never comments — the caller decides the messaging.
 * @public
 * @param {object} opts
 * @param {string} opts.token
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {number} opts.prNumber
 * @param {string} opts.prNodeId
 * @returns {Promise<void>}
 */
export async function protectDependabotPR({ token, owner, repo, prNumber, prNodeId }) {
	await disablePullRequestAutoMerge(token, prNodeId);
	const { items: reviews } = await paginate(`/pulls/${prNumber}/reviews`, { token, owner, repo });
	for (const review of reviews) {
		if (review?.user?.type !== "Bot" || review?.state !== "APPROVED") continue;
		try {
			await api(
				"PATCH",
				`/pulls/${prNumber}/reviews/${review.id}`,
				{ event: "DISMISS", body: "Dismissing the bot approval: the PR head changed after the bot's commit check." },
				{ token, owner, repo }
			);
			console.log(`🔒 dismissed the bot's approval (review ${review.id})`);
		} catch (error) {
			console.log(`ℹ️ Could not dismiss review ${review.id}: ${error.message}`);
		}
	}
}
