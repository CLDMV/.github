/**
 * @fileoverview Shared "approve + enable auto-merge" flow: parse the semver
 * bump of a PR, verify the base branch has CI gating, approve the PR
 * as the bot, and enable auto-merge via GraphQL (falling back to a direct
 * merge when the PR is already mergeable). Factored out of
 * dependabot-auto-merge/action.mjs so redirect-hotfix-pr can drive the same
 * zero-touch flow for the replacement PR it opens against `hotfixes`.
 * @module @cldmv/.github.github.api._api.auto-merge
 */

import { api, paginate, paginateByLink } from "./core.mjs";
import {
	readBump,
	describeBump,
	requiredCheckContextsFromRules,
	isNotFoundError,
	allowedMergeMethodsFromRules,
	chooseMergeMethod,
	isAlreadyMergeableError,
	checkDependabotCommits,
	checkPushActors,
	headPushConfirmed,
	entriesUpToBranchCreation,
	dismissStaleReviewsFromRules,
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
 * @param {Array<object>} [opts.commits] - The PR's checked commits. A grouped
 *   update's versions are only in their messages; without them it is skipped.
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
 * @param {string} [opts.botLogin] - The bot's own login (App slug + "[bot]").
 *   When set, an existing approval of this head is not duplicated.
 * @returns {Promise<{outcome: "skipped", reason: string, bump?: object} |
 *   {outcome: "auto-merge-enabled"|"merged-directly", bump: object, mergeMethod: string}>}
 */
export async function approveAndEnableAutoMerge({
	token,
	owner,
	repo,
	prNumber,
	prTitle,
	commits = [],
	prNodeId,
	headSha,
	baseRef,
	bumpTypes = ["patch", "minor"],
	mergeMethod: mergeMethodInput = "merge",
	requireBranchProtection = true,
	approveBody,
	commitId,
	botLogin
}) {
	const bump = readBump(prTitle, commits);
	if (!bump) {
		return { outcome: "skipped", reason: `Could not read the bump type: "${prTitle}"` };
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
		// The commit gate's real guarantee: an approval from an earlier head
		// must not survive new commits. Without dismiss-stale-reviews a push
		// by someone else would keep riding the bot's earlier approval. The
		// rules endpoint surfaces ruleset rules only — classic branch
		// protection has its own endpoint. Read it only when the rulesets
		// DON'T already dismiss stale reviews: the classic endpoint needs
		// Administration read, which not every caller's token carries, and a
		// ruleset-covered branch must not refuse just because the token
		// can't read its classic protection. When the classic read does run,
		// it fails closed on anything but a 404.
		let classicDismiss = false;
		if (!dismissStaleReviewsFromRules(rules)) {
			try {
				const protection = await api("GET", `/branches/${encodeURIComponent(baseRef)}/protection`, null, { token, owner, repo });
				classicDismiss = protection?.required_pull_request_reviews?.dismiss_stale_reviews === true;
			} catch (err) {
				if (!isNotFoundError(err.message)) {
					throw new Error(
						`Could not read classic branch protection for "${baseRef}" (${err.message}). Refusing to enable auto-merge — the dismiss-stale-reviews state is unknown. Ensure the token has "Administration: read" on the repo, or set require_branch_protection: false to override.`,
						{ cause: err }
					);
				}
				// 404: the branch has no classic protection.
			}
		}
		if (!dismissStaleReviewsFromRules(rules) && !classicDismiss) {
			throw new Error(
				`Base branch "${baseRef}" does not dismiss stale reviews on push (neither its ruleset nor classic branch protection does). Refusing to enable auto-merge: an approval from an earlier head could satisfy the review requirement after the head changes. Enable dismiss-stale-reviews on the base branch's ruleset (pull_request rule) or classic branch protection.`
			);
		}
		allowedMerge = allowedMergeMethodsFromRules(rules);
	}

	const mergeMethod = chooseMergeMethod(mergeMethodInput, allowedMerge);

	// When the bot already approved this exact head, posting another approval
	// adds nothing — enable the merge and move on.
	if (botLogin) {
		const { items: reviews } = await paginate(`/pulls/${prNumber}/reviews`, { token, owner, repo });
		const alreadyApproved = reviews.some(
			(r) =>
				r?.state === "APPROVED" &&
				String(r?.user?.login || "").toLowerCase() === botLogin.toLowerCase() &&
				String(r?.commit_id || "") === String(commitId || headSha || "")
		);
		if (alreadyApproved) {
			console.log(`ℹ️ PR #${prNumber}: the bot already approved this head; skipping the duplicate approval.`);
		} else {
			await postApproval({ token, owner, repo, prNumber, bump, approveBody, commitId });
		}
	} else {
		await postApproval({ token, owner, repo, prNumber, bump, approveBody, commitId });
	}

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
 * Post the bot's approval, pinned to the exact head that was checked: a push
 * that lands between the check and this call dismisses the review instead of
 * carrying it onto unseen commits.
 * @private
 */
async function postApproval({ token, owner, repo, prNumber, bump, approveBody, commitId }) {
	await api(
		"POST",
		`/pulls/${prNumber}/reviews`,
		{
			event: "APPROVE",
			body: approveBody || `Auto-approved by CLDMV-bot: ${describeBump(bump)}.`,
			...(commitId ? { commit_id: commitId } : {})
		},
		{ token, owner, repo }
	);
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
export async function postOrUpdateCommitGateComment({ token, owner, repo, prNumber, failures, allowedLogins, intro, botLogin }) {
	const body = buildCommitGateComment(failures, allowedLogins, intro);
	const { items: comments } = await paginate(`/issues/${prNumber}/comments`, { token, owner, repo });
	// Only refresh a comment the bot itself posted (its own App login, or —
	// when the caller can't name the login — a comment performed through an
	// App): a user quoting the sentinel in their own comment must never
	// become the refresh target, and neither may another app's.
	const existing = comments.find(
		(c) =>
			typeof c?.body === "string" &&
			c.body.includes(COMMIT_GATE_SENTINEL) &&
			((botLogin && String(c.user?.login || "").toLowerCase() === botLogin.toLowerCase()) ||
				(!botLogin && Boolean(c.performed_via_github_app)))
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
/**
 * Verify the push-activity feed for the head branch: the branch's CURRENT
 * lifetime only, every push from an allowed bot account, and the newest push
 * landing on the head being checked. The feed can lag behind the push that
 * just happened, so a listing that doesn't cover the head is retried a few
 * times with short waits before being reported as incomplete — never as a
 * pass.
 * @public
 * @param {object} opts
 * @param {string} opts.token
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {string} opts.headRef - The head branch name.
 * @param {string} opts.headSha - The head the commit check ran against.
 * @param {string[]} opts.allowedLogins
 * @param {number} [opts.retries=3] - Extra fetch attempts while the feed lags.
 * @param {(ms: number) => Promise<void>} [opts.sleep] - Injectable wait.
 * @returns {Promise<{ ok: true } | { ok: false, failures: Array<{ sha: string, reason: string }> } | { ok: false, incomplete: true }>}
 */
export async function checkPushActivity({
	token,
	owner,
	repo,
	headRef,
	headSha,
	allowedLogins,
	retries = 3,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
	const waits = [5000, 10000, 20000];
	for (let attempt = 0; ; attempt++) {
		const { items, rateLimitedOut, pagesCapped } = await paginateByLink(
			`/activity?ref=${encodeURIComponent(`refs/heads/${headRef}`)}&per_page=100`,
			{
				token,
				owner,
				repo
			}
		);
		if (rateLimitedOut || pagesCapped) return { ok: false, incomplete: true };
		const lifetime = entriesUpToBranchCreation(items);
		const pushCheck = checkPushActors(lifetime, allowedLogins);
		if (!pushCheck.ok && pushCheck.failures.length > 0) return { ok: false, failures: pushCheck.failures };
		// A foreign push blocks immediately; an empty or lagging feed retries —
		// the push may simply not be in the feed yet.
		if (pushCheck.ok && headPushConfirmed(lifetime, headSha)) return { ok: true };
		if (attempt >= retries) return { ok: false, incomplete: true };
		await sleep(waits[Math.min(attempt, waits.length - 1)]);
	}
}

export async function enforceCommitGate({ token, owner, repo, prNumber, prNodeId, allowedLogins, commentIntro, botLogin, sleep }) {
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
	// The feed must cover this head, from the branch's current lifetime, with
	// every push performed by an allowed bot account. An incomplete result
	// (feed lagging, rate-limited, or capped) means the PR is only partially
	// checked: turn auto-merge off if it is on, approve nothing, comment
	// nothing — the next run re-checks.
	const activity = await checkPushActivity({ token, owner, repo, headRef: live.head?.ref || "", headSha, allowedLogins, sleep });
	if (!activity.ok && activity.incomplete) {
		await disablePullRequestAutoMerge(token, prNodeId);
		console.log(
			`ℹ️ PR #${prNumber}: the push-activity feed does not cover this head yet; the PR is only partially checked — turning auto-merge off and leaving the approval for the next run.`
		);
		return { ok: false, incomplete: true, failures: [] };
	}
	if (!activity.ok) {
		await disablePullRequestAutoMerge(token, prNodeId);
		await postOrUpdateCommitGateComment({
			token,
			owner,
			repo,
			prNumber,
			failures: activity.failures,
			allowedLogins,
			intro: commentIntro,
			botLogin
		});
		return { ok: false, failures: activity.failures };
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
export async function protectDependabotPR({ token, owner, repo, prNumber, prNodeId, botLogin, reason }) {
	const dismissBody =
		reason === "push"
			? "Dismissing the bot approval: a commit was pushed by someone other than Dependabot."
			: reason === "base"
				? "Dismissing the bot approval: the base branch changed."
				: "Dismissing the bot approval: the PR head changed after the bot's commit check.";
	await disablePullRequestAutoMerge(token, prNodeId);
	const { items: reviews } = await paginate(`/pulls/${prNumber}/reviews`, { token, owner, repo });
	for (const review of reviews) {
		const isOwnBot = botLogin
			? String(review?.user?.login || "").toLowerCase() === botLogin.toLowerCase()
			: Boolean(review?.performed_via_github_app) || review?.user?.type === "Bot";
		if (!isOwnBot || review?.state !== "APPROVED") continue;
		try {
			await api("PUT", `/pulls/${prNumber}/reviews/${review.id}/dismissals`, { message: dismissBody }, { token, owner, repo });
			console.log(`🔒 dismissed the bot's approval (review ${review.id})`);
		} catch (error) {
			console.log(`ℹ️ Could not dismiss review ${review.id}: ${error.message}`);
		}
	}
}
