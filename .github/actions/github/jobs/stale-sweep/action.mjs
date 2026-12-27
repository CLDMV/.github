/**
 * @fileoverview Stale-sweep entry. Enumerates open issues and PRs, runs
 * each through the classifier, applies decisions via the actor module.
 * Rate-limit aware (aborts cleanly with summary if remaining gets low).
 * Batch 2.3 from tmp/plan-future-workflows.md.
 * @module @cldmv/.github.github.jobs.stale-sweep.action
 */

import { getInput, appendSummary } from "../../../common/common/core.mjs";
import { api, paginate } from "../../api/_api/core.mjs";
import {
	buildConfig,
	classify,
	effectiveLastActivity,
	itemMarks,
	sameLabel,
	sweepBlocker,
	LABEL_UPDATE_MS,
	Action
} from "./classifier.mjs";
import { markStale, closeItem, unstale } from "./actor.mjs";
import { RELEASE_BRANCHES } from "../../../common/utilities/release-pr.mjs";

/** How long before the label the notice, and activity the sweep missed, can be. */
const LOOKBACK_MS = 60 * 1000;

/** Events that a mention in the notice causes; their actor is the person mentioned. */
const MENTION_EVENTS = new Set(["mentioned", "subscribed"]);

/**
 * The branches of the open PRs that come from a release branch, by number, or
 * null when they can't all be listed. The issues list has no branches.
 */
async function findReleaseBranches(owner, repo, token) {
	const maxPages = 10;
	const branches = new Map();
	try {
		for (const head of RELEASE_BRANCHES) {
			const path = `/pulls?state=open&head=${owner}:${head}`;
			const { items, rateLimitedOut } = await paginate(path, { token, owner, repo, maxPages });
			if (rateLimitedOut || items.length >= maxPages * 100) throw new Error("the list was cut short");
			for (const pull of items) {
				branches.set(pull.number, {
					head: pull.head.ref,
					headRepo: pull.head.repo?.full_name ?? null,
					base: pull.base.ref,
					baseRepo: pull.base.repo.full_name,
					defaultBranch: pull.base.repo.default_branch
				});
			}
		}
		return branches;
	} catch (err) {
		console.log(`::warning::Could not list the pull requests, so none is swept in this run: ${err.message.split("\n")[0]}`);
		return null;
	}
}

/** Find the events that last added each of these labels to an issue. Also returns all its events. */
async function findLabelsAdded(owner, repo, token, issueNumber, names) {
	try {
		// Events come oldest first, so all pages are needed to find the newest label.
		const { items: events, rateLimitedOut } = await paginate(`/issues/${issueNumber}/events`, { token, owner, repo });
		if (rateLimitedOut) return null;
		const added = new Map();
		// Walk events in reverse-chronological order; first matching `labeled` event wins.
		for (let i = events.length - 1; i >= 0; i--) {
			const e = events[i];
			const name = names.find((wanted) => sameLabel(wanted, e.label?.name));
			if (e.event === "labeled" && name && !added.has(name)) added.set(name, e);
		}
		return { events, added };
	} catch (err) {
		console.log(`::warning::Could not fetch events for #${issueNumber}: ${err.message}`);
		return null;
	}
}

/** The comments since shortly before the label. Throws when they can't be read. */
async function findComments(owner, repo, token, issueNumber, labelEvent) {
	const since = encodeURIComponent(new Date(Date.parse(labelEvent.created_at) - LOOKBACK_MS).toISOString());
	return api("GET", `/issues/${issueNumber}/comments?since=${since}&per_page=100`, null, { token, owner, repo });
}

/**
 * Times of what counts as activity since the warning: comments and events from
 * shortly before the label on. Not counted: the label event itself, mention
 * events, and what the labeler did up to the label: their other events, and
 * their last comment (the notice). Nor the labeler's other mark from the same
 * request, which can be recorded just after.
 *
 * @returns {{ activityAt: string[], hasNotice: boolean }}
 */
function activityTimes({ labelEvent, events }, comments, marks) {
	const labelMs = Date.parse(labelEvent.created_at);
	// `since` goes by the last edit, so older comments can be among them.
	const recent = (entry) => Date.parse(entry.created_at) >= labelMs - LOOKBACK_MS;
	const labeler = labelEvent.actor?.login;
	const byLabeler = (who, entry) => Boolean(labeler) && who?.login === labeler && Date.parse(entry.created_at) <= labelMs;
	const samePair = (e) =>
		Boolean(labeler) &&
		e.actor?.login === labeler &&
		e.event === "labeled" &&
		marks.some((mark) => sameLabel(mark, e.label?.name)) &&
		Date.parse(e.created_at) - labelMs <= LABEL_UPDATE_MS;
	const notice = comments.findLast((c) => recent(c) && byLabeler(c.user, c));
	const activityAt = [
		...comments.filter((c) => c !== notice),
		...events.filter((e) => e !== labelEvent && !MENTION_EVENTS.has(e.event) && !byLabeler(e.actor, e) && !samePair(e))
	]
		.filter(recent)
		.map((entry) => entry.created_at);
	return { activityAt, hasNotice: Boolean(notice) };
}

/** Whether an item is still as it was listed. Throws when it can't be read. */
async function isUnchanged(owner, repo, token, item) {
	const current = await api("GET", `/issues/${item.number}`, null, { token, owner, repo });
	return current.updated_at === item.updated_at;
}

try {
	const token = getInput("github_token", { required: true });
	const config = buildConfig(getInput);
	const repository = process.env.GITHUB_REPOSITORY || "";
	const [owner, repo] = repository.split("/");
	if (!owner || !repo) throw new Error(`Invalid GITHUB_REPOSITORY: "${repository}"`);

	const nowMs = Date.now();
	console.log(`🍂 Stale-sweep starting on ${owner}/${repo} (dry_run=${config.dryRun})`);
	console.log(
		`📋 Config: issues ${config.daysBeforeIssueStale}d+${config.daysBeforeIssueClose}d; PRs ${config.daysBeforePrStale}d/${config.daysBeforePrClosing}d+${config.daysBeforePrClose}d; ops cap ${config.operationsPerRun}`
	);

	// Enumerate open issues AND PRs (REST returns PRs as issues with pull_request key).
	const {
		items: openIssues,
		rateLimitedOut,
		lastRemaining
	} = await paginate("/issues?state=open&filter=all", { token, owner, repo, maxPages: 20, perPage: 100, rateLimitFloor: 200 });
	console.log(`📊 Found ${openIssues.length} open issues/PRs (rate-limit remaining=${lastRemaining})`);
	if (rateLimitedOut) {
		appendSummary(`⚠️ Stale-sweep aborted enumeration early due to rate limit. ${openIssues.length} items scanned.`);
	}

	// Release PRs are never swept, and only their branches tell them apart.
	const releases = openIssues.some((item) => item.pull_request) ? await findReleaseBranches(owner, repo, token) : new Map();
	if (!releases) appendSummary("⚠️ Could not list the pull requests, so none of the pull requests was swept in this run.");

	let operationsUsed = 0;
	const stats = { skip: 0, mark: 0, closing: 0, close: 0, unstale: 0, failed: 0 };

	for (const item of openIssues) {
		if (operationsUsed >= config.operationsPerRun) {
			console.log(`⛔ Operations cap (${config.operationsPerRun}) reached; deferring remaining items to next run.`);
			break;
		}

		const isPR = !!item.pull_request;
		if (isPR && !releases) {
			console.log(`PR #${item.number}: skip — could be a release PR; deferring`);
			stats.skip++;
			continue;
		}
		const branches = isPR ? releases.get(item.number) : undefined;
		const { staleName: labelName, stale, on: marks, counting } = itemMarks({ item, isPR, config });

		// Find when the marks were applied. An item that may not be swept, or has
		// lost the stale label, just loses its marks, so nothing is read.
		const readActivity = stale && !sweepBlocker({ item, isPR, config, branches });
		const found = readActivity ? await findLabelsAdded(owner, repo, token, item.number, marks) : null;
		const staleByBot = found?.added.get(labelName)?.actor?.type === "Bot";
		const labelEvent = found?.added.get(counting);
		const markedAtMs = labelEvent ? Date.parse(labelEvent.created_at) : null;

		// Last activity = the later of updated_at (without what the stale label
		// itself did to it) and what others did since the warning. Comments and
		// events only matter once the item is stale. Whatever can't be read leaves
		// the item for the next run: marking or closing needs to be sure that nobody was active.
		let decision;
		try {
			const { activityAt, hasNotice } = labelEvent
				? activityTimes({ labelEvent, events: found.events }, await findComments(owner, repo, token, item.number, labelEvent), marks)
				: { activityAt: [], hasNotice: false };
			const lastActivityMs = effectiveLastActivity(item, activityAt, markedAtMs);
			decision = classify({ item, isPR, config, branches, markedAtMs, staleByBot, hasNotice, lastActivityMs, nowMs });
			const needsCheck = decision.action === Action.MARK_STALE || decision.action === Action.CLOSE;
			if (needsCheck && !(await isUnchanged(owner, repo, token, item))) {
				decision = { action: Action.SKIP, reason: "changed since it was listed" };
			}
		} catch (err) {
			console.log(`::warning::Could not check #${item.number} for activity: ${err.message.split("\n")[0]}`);
			decision = { action: Action.SKIP, reason: "activity unknown; deferring" };
		}

		const prefix = isPR ? "PR" : "issue";
		console.log(`${prefix} #${item.number}: ${decision.action} — ${decision.reason}`);

		// A write that fails is this item's problem alone: report it, count it and
		// go on, or one item would keep everything after it from being swept.
		try {
			switch (decision.action) {
				case Action.SKIP:
					stats.skip++;
					break;
				case Action.MARK_STALE: {
					const message = decision.closing ? config.closingPrMessage : isPR ? config.stalePrMessage : config.staleIssueMessage;
					// A closing mark brings the stale label with it if that isn't on yet.
					const add = decision.closing ? [labelName, config.closingPrLabel].filter((name) => !marks.includes(name)) : [labelName];
					await markStale({ owner, repo, token, item, labels: add, message, dryRun: config.dryRun });
					stats[decision.closing ? "closing" : "mark"]++;
					operationsUsed++;
					break;
				}
				case Action.CLOSE:
					await closeItem({
						owner,
						repo,
						token,
						item,
						message: isPR ? config.closePrMessage : config.closeIssueMessage,
						dryRun: config.dryRun
					});
					stats.close++;
					operationsUsed++;
					break;
				case Action.UNSTALE:
					await unstale({
						owner,
						repo,
						token,
						item,
						labels: marks,
						dryRun: config.dryRun
					});
					stats.unstale++;
					operationsUsed++;
					break;
			}
		} catch (err) {
			console.log(`::error::#${item.number}: ${err.message.split("\n")[0]}`);
			stats.failed++;
			operationsUsed++;
		}
	}

	const lines = [
		`## 🍂 Stale Sweep Summary`,
		``,
		`- ⏭️ Skipped (active, exempt or not waiting): **${stats.skip}**`,
		`- 🏷️ Marked stale: **${stats.mark}**`,
		`- ⏳ Given the closing mark: **${stats.closing}**`,
		`- 🔒 Closed: **${stats.close}**`,
		`- 🔄 Un-staled (activity resumed or no longer eligible): **${stats.unstale}**`,
		`- ❌ Failed: **${stats.failed}**`,
		`- Operations cap: ${operationsUsed}/${config.operationsPerRun}`,
		config.dryRun ? `- 🧪 DRY RUN — no changes were made` : ``
	].filter(Boolean);
	for (const line of lines) appendSummary(line);

	console.log("");
	console.log(
		`✅ Done. ${stats.mark} marked, ${stats.closing} given the closing mark, ${stats.close} closed, ${stats.unstale} un-staled, ${stats.skip} skipped, ${stats.failed} failed.`
	);
	if (stats.failed > 0) process.exitCode = 1;
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
