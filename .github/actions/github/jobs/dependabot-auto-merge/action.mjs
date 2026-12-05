/**
 * @fileoverview For a Dependabot (or other configured-bot) PR, parse the PR
 * title to determine the semver bump type, verify the base branch has CI
 * gating, approve the PR as the bot, and enable auto-merge via GraphQL.
 * Branch protection still controls when the merge actually fires. The
 * approve/gate/enable-or-merge flow itself lives in api/_api/auto-merge.mjs,
 * shared with redirect-hotfix-pr's replacement-PR flow.
 * Batch 3.2 from tmp/plan-future-workflows.md.
 * @module @cldmv/.github.github.jobs.dependabot-auto-merge
 */

import { getInput, appendSummary } from "../../../common/common/core.mjs";
import { api } from "../../api/_api/core.mjs";
import { approveAndEnableAutoMerge, enforceCommitGate, protectDependabotPR } from "../../api/_api/auto-merge.mjs";
import { isProtectedBase } from "./_impl.mjs";

try {
	const bumpTypesRaw = getInput("bump_types") || "patch,minor";
	const mergeMethodInput = (getInput("merge_method") || "merge").toLowerCase();
	const alsoActorsRaw = getInput("also_for_actors") || "";
	const disableOnly = (getInput("disable_only") || "").toLowerCase() === "true";
	const botLogin = getInput("bot_login") || "";
	const disableReason = getInput("disable_reason") || "";
	const requireBP = (getInput("require_branch_protection") || "true").toLowerCase() === "true";
	const token = getInput("github_token", { required: true });

	const allowedBumps = bumpTypesRaw
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
	const exemptActors = [
		"dependabot[bot]",
		...alsoActorsRaw
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean)
	];

	// Read the triggering event payload
	const eventPath = process.env.GITHUB_EVENT_PATH;
	if (!eventPath) throw new Error("GITHUB_EVENT_PATH not set");
	const fs = await import("node:fs");
	const event = JSON.parse(fs.readFileSync(eventPath, "utf8"));
	const pr = event.pull_request;
	if (!pr) {
		console.log("ℹ️ No pull_request in event; skipping.");
		process.exit(0);
	}

	const author = (pr.user?.login || "").toLowerCase();
	if (!exemptActors.includes(author)) {
		console.log(`ℹ️ PR author ${author} not in auto-merge list (${exemptActors.join(", ")}); skipping.`);
		process.exit(0);
	}

	const repository = process.env.GITHUB_REPOSITORY || "";
	const [owner, repo] = repository.split("/");
	// Fail safe if the env didn't parse to owner/repo — otherwise api() would fall
	// back to a repo-less URL and a 404 there would be misread as "no branch rules".
	if (!owner || !repo) {
		throw new Error(
			`GITHUB_REPOSITORY is not in "owner/repo" form (got "${repository}"). Refusing to act — cannot resolve the repository for protection checks.`
		);
	}
	const prNumber = pr.number;

	// Protection mode (the caller's actor gate declined this run): no
	// approval, no comment — turn auto-merge off and dismiss the bot's own
	// approval so the PR cannot ride an earlier review to a merge.
	if (disableOnly) {
		await protectDependabotPR({ token, owner, repo, prNumber, prNodeId: pr.node_id, botLogin, reason: disableReason });
		appendSummary(
			`🔒 PR #${prNumber}: auto-merge turned off and the bot approval dismissed (${disableReason || "head changed"}); the PR needs a fresh commit check.`
		);
		process.exit(0);
	}

	// Re-fetch the PR for its LIVE state. `event.pull_request` (read from
	// GITHUB_EVENT_PATH) is a snapshot frozen when the run first triggered, and a
	// "Re-run" replays that original payload — so its base.ref is stale whenever the
	// PR was retargeted after the event fired. Concretely: Dependabot opens a
	// SECURITY update against the default branch (master), the base is later moved
	// to hotfixes, and a re-run STILL sees base.ref="master" from the snapshot —
	// checking (and potentially auto-merging against) the wrong branch. Gate on the
	// freshly-read base/state instead of the snapshot.
	const livePr = await api("GET", `/pulls/${prNumber}`, null, { token, owner, repo });
	if (livePr.state !== "open" || livePr.merged) {
		console.log(`ℹ️ PR #${prNumber} is no longer open (state=${livePr.state}, merged=${Boolean(livePr.merged)}); skipping.`);
		appendSummary(`ℹ️ PR #${prNumber}: no longer open; nothing to auto-merge.`);
		process.exit(0);
	}
	const baseRef = livePr.base?.ref ?? pr.base?.ref;
	const prNodeId = livePr.node_id ?? pr.node_id;
	// Fail safe on an unexpected payload rather than calling /rules/branches/undefined
	// or sending prId: undefined to GraphQL.
	if (!baseRef || !prNodeId) {
		throw new Error(
			`Could not resolve the live base branch or node id for PR #${prNumber} (base=${JSON.stringify(baseRef)}, nodeId present=${Boolean(prNodeId)}). Refusing to act — the GitHub API returned an unexpected PR payload.`
		);
	}
	if (baseRef !== pr.base?.ref) {
		console.log(`🔎 PR #${prNumber} base is now "${baseRef}" (event snapshot said "${pr.base?.ref}") — using the live base.`);
	}

	// Defense-in-depth: never auto-merge onto a protected release branch. In the
	// v4 staging-branch flow the default branch (master/main) receives commits
	// only via the release/hotfix lanes — never a direct Dependabot merge. GitHub
	// opens Dependabot SECURITY updates against the default branch (ignoring
	// dependabot.yml's target-branch); redirect-hotfix-pr normally reroutes them
	// to hotfixes, but if that misses, this backstop leaves the PR open for manual
	// handling instead of auto-landing it. Only next/hotfixes are valid targets.
	const defaultBranch = livePr.base?.repo?.default_branch ?? pr.base?.repo?.default_branch ?? "";
	if (isProtectedBase(baseRef, defaultBranch)) {
		const where =
			defaultBranch && baseRef === defaultBranch ? `the default branch "${baseRef}"` : `the protected release branch "${baseRef}"`;
		const msg = `PR #${prNumber} targets ${where}; refusing to auto-merge. Only 'next'/'hotfixes' are valid auto-merge targets in the staging-branch flow — leaving this PR open for manual handling.`;
		console.log(`⏭️  ${msg}`);
		console.log(`::warning::${msg}`);
		appendSummary(
			`⚠️ **Auto-merge declined** — PR #${prNumber} targets ${where}. A Dependabot PR must not auto-land on the release branch; retarget it to \`hotfixes\` or merge it deliberately.`
		);
		process.exit(0);
	}

	// The commit gate: approve only when EVERY commit on the PR comes from an
	// allowed bot account (Dependabot's own commits are committed by web-flow)
	// and carries GitHub's verification. A failing check turns auto-merge off,
	// leaves ONE comment naming the failing commits, and exits 0 — not a CI
	// failure.
	const gate = await enforceCommitGate({
		token,
		owner,
		repo,
		prNumber,
		prNodeId,
		allowedLogins: exemptActors,
		botLogin
	});
	if (!gate.ok) {
		// A rate-limited listing, a head that moved between the listing and
		// the gate's read, a listing too large to check, or a push-activity
		// feed that doesn't cover this head leaves the PR only PARTIALLY
		// checked: skip without approving — the next run re-checks. The gate
		// has already turned auto-merge off in every incomplete case. A
		// genuine check failure has additionally posted the gate comment.
		if (gate.rateLimited || gate.moved || gate.tooMany || gate.incomplete) {
			console.log(`⏭️  PR #${prNumber}: the commit check is incomplete; skipping — the next run re-checks.`);
			appendSummary(`ℹ️ PR #${prNumber}: commit check incomplete; nothing approved this run.`);
			process.exit(0);
		}
		const names = gate.failures.map((f) => `\`${f.sha}\``).join(", ");
		console.log(
			`⏭️  PR #${prNumber}: not every commit comes from an allowed bot account (${gate.failures.length} failing) — nothing approved.`
		);
		appendSummary(
			`⚠️ **Auto-merge declined** — PR #${prNumber}: not every commit comes from an allowed bot account. Failing commits: ${names}. See the PR comment for details.`
		);
		process.exit(0);
	}

	// Approve exactly the head the gate checked: re-read the head right before
	// approving and compare it against the LAST CHECKED commit. If it moved
	// since the commits were listed, skip — the next synchronize run re-checks
	// the new commits.
	const freshPr = await api("GET", `/pulls/${prNumber}`, null, { token, owner, repo });
	const headSha = freshPr?.head?.sha || "";
	const checkedHead = gate.commits[gate.commits.length - 1]?.sha || "";
	if (!headSha || headSha !== checkedHead) {
		console.log(
			`ℹ️ PR #${prNumber} head moved while checking (${checkedHead.slice(0, 7) || "?"} → ${headSha.slice(0, 7) || "?"}); skipping — the next run re-checks.`
		);
		appendSummary(`ℹ️ PR #${prNumber}: head moved during the check; nothing approved this run.`);
		process.exit(0);
	}

	const result = await approveAndEnableAutoMerge({
		token,
		owner,
		repo,
		prNumber,
		prTitle: livePr.title ?? pr.title,
		prNodeId,
		headSha,
		commitId: headSha,
		baseRef,
		bumpTypes: allowedBumps,
		mergeMethod: mergeMethodInput,
		requireBranchProtection: requireBP,
		botLogin
	});

	if (result.outcome === "skipped") {
		console.log(`ℹ️ ${result.reason}`);
		appendSummary(`ℹ️ PR #${prNumber}: ${result.reason}`);
		process.exit(0);
	}

	if (result.outcome === "auto-merge-enabled") {
		console.log(`🚀 Auto-merge enabled on PR #${prNumber} (${result.mergeMethod})`);
		appendSummary(`🚀 **Auto-merge enabled** on PR #${prNumber}: ${result.bump.type} bump ${result.bump.from} → ${result.bump.to}`);
	} else {
		console.log(`🚀 Merged PR #${prNumber} directly (${result.mergeMethod}) — required gates already satisfied.`);
		appendSummary(
			`🚀 **Merged** PR #${prNumber} (${result.mergeMethod}): ${result.bump.type} bump ${result.bump.from} → ${result.bump.to}`
		);
	}
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
