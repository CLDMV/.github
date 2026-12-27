/**
 * @fileoverview Per-item state machine for the stale sweep. Pure functions —
 * no I/O — so the logic is testable in isolation.
 * @module @cldmv/.github.github.jobs.stale-sweep.classifier
 */

import { isOwnReleasePr } from "../../../common/utilities/release-pr.mjs";

/** Decision values emitted by classify(). */
export const Action = Object.freeze({
	SKIP: "skip", // exempt, not waiting, or already in a stable state
	MARK_STALE: "mark-stale", // inactive long enough for a mark; `closing` says which one
	CLOSE: "close", // already labeled stale, grace period elapsed
	UNSTALE: "unstale" // already labeled stale, but new activity arrived
});

/** Parse a comma-sep list of label names. */
export function parseLabelList(raw) {
	return (raw || "")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
}

/** `updated_at` this soon after the label event is taken as the label's own. */
export const LABEL_UPDATE_MS = 5 * 1000;

/**
 * When an item was last active: its `updated_at`, or others' comments and events
 * since the stale warning. Applying the label also moves `updated_at`, so changes
 * that show only there (a body edit, a push, a review, an edited older comment)
 * go unnoticed within five seconds of it.
 *
 * @param {object} item - GitHub issue/PR object.
 * @param {string[]} [activityAt] - ISO times of others' comments and events since the warning.
 * @param {number|null} [staleAddedAtMs] - when the stale label was added.
 * @returns {number} ms since epoch; later than `staleAddedAtMs` when there is any activity.
 */
export function effectiveLastActivity(item, activityAt = [], staleAddedAtMs = null) {
	let updated = item.updated_at ? Date.parse(item.updated_at) : 0;
	if (staleAddedAtMs != null && updated > staleAddedAtMs && updated - staleAddedAtMs <= LABEL_UPDATE_MS) updated = staleAddedAtMs;
	// Anything passed in counts as after the warning, even if it is stamped in
	// the same second as the label or shortly before it.
	const others = activityAt.map((time) => Math.max(Date.parse(time), staleAddedAtMs == null ? 0 : staleAddedAtMs + 1));
	return Math.max(updated, ...others);
}

/** ms since epoch → days from now (positive when past). */
export function daysSince(msSinceEpoch, nowMs) {
	const diffMs = nowMs - msSinceEpoch;
	return diffMs / (1000 * 60 * 60 * 24);
}

/** Whether two label names are the same label to GitHub. */
export function sameLabel(a, b) {
	return a?.toLowerCase() === b?.toLowerCase();
}

/** An item's label names, lowercased. */
function labelNames(item) {
	return (item.labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase());
}

/**
 * The marks an issue or PR carries. An issue has one, `stale`; a PR gets a
 * closing mark as well before it closes.
 *
 * @returns {{ staleName: string, stale: boolean, closing: boolean, on: string[], counting: string|null }}
 *   `on` lists the labels present, the closing one first (the order they come off
 *   in); `counting` is the one the wait and the activity are measured from.
 */
export function itemMarks({ item, isPR, config }) {
	const labels = labelNames(item);
	const has = (name) => labels.includes(name.toLowerCase());
	const staleName = isPR ? config.stalePrLabel : config.staleIssueLabel;
	const stale = has(staleName);
	const closing = isPR && has(config.closingPrLabel);
	const on = [...(closing ? [config.closingPrLabel] : []), ...(stale ? [staleName] : [])];
	return { staleName, stale, closing, on, counting: on[0] ?? null };
}

/**
 * The one place that decides whether an issue or PR may be swept at all.
 *
 * @param {object} args
 * @param {object} args.item - GitHub issue/PR object.
 * @param {boolean} args.isPR - true for PRs, false for issues.
 * @param {object} args.config - parsed config from inputs.
 * @param {object} [args.branches] - a PR's `head`, `headRepo`, `base`, `baseRepo` and `defaultBranch`;
 *   needed for the PRs from a release branch.
 * @returns {string|null} why it may not be swept, or null when it may.
 */
export function sweepBlocker({ item, isPR, config, branches }) {
	if (isPR && isOwnReleasePr(branches)) return "release pull request";
	const labels = labelNames(item);
	// Exemptions come first, so they win over `only_issue_labels`.
	const exemptLabel = (isPR ? config.exemptPrLabels : config.exemptIssueLabels).find((name) => labels.includes(name));
	if (exemptLabel) return `exempt label: ${exemptLabel}`;
	if (config.exemptAllAssignees && Array.isArray(item.assignees) && item.assignees.length > 0) {
		return `has assignee: ${item.assignees.map((a) => a.login).join(",")}`;
	}
	if (config.exemptAllMilestones && item.milestone) return `has milestone: ${item.milestone.title}`;
	// Issues only: an empty list sweeps every issue.
	if (!isPR && config.onlyIssueLabels.length > 0 && !config.onlyIssueLabels.some((name) => labels.includes(name))) {
		return `not waiting on anyone (no label of: ${config.onlyIssueLabels.join(", ")})`;
	}
	return null;
}

/**
 * Decide what to do with one issue or PR.
 *
 * @param {object} args
 * @param {object} args.item - GitHub issue/PR object (must have labels, assignee, milestone, updated_at).
 * @param {boolean} args.isPR - true for PRs, false for issues.
 * @param {object} args.config - parsed config from inputs.
 * @param {number} args.staleAddedAtMs - timestamp of when stale label was added; null if not stale yet.
 * @param {number|null} [args.markedAtMs] - when the mark that counts (`itemMarks`) was added;
 *   defaults to `staleAddedAtMs`.
 * @param {boolean} [args.staleByBot] - whether a bot added the stale label, so the item had been quiet until then.
 * @param {boolean} [args.hasNotice] - whether the labeller's notice sits with that label.
 * @param {object} [args.branches] - a PR's branches, as `sweepBlocker` takes them.
 * @param {number} args.lastActivityMs - last real activity, from effectiveLastActivity().
 * @param {number} args.nowMs - current time.
 * @returns {{ action: string, reason: string, closing: boolean }} `closing` is true
 *   when the mark to add is the closing one.
 */
export function classify({ staleAddedAtMs, markedAtMs = staleAddedAtMs, staleByBot = false, hasNotice = false, ...args }) {
	return { closing: false, ...decide({ ...args, markedAtMs, staleByBot, hasNotice }) };
}

function decide({ item, isPR, config, branches, markedAtMs, staleByBot, hasNotice, lastActivityMs, nowMs }) {
	const daysBeforeStale = isPR ? config.daysBeforePrStale : config.daysBeforeIssueStale;
	const daysBeforeClose = isPR ? config.daysBeforePrClose : config.daysBeforeIssueClose;

	const { stale: isStale, closing: hasClosing, on } = itemMarks({ item, isPR, config });
	const marked = on.length > 0;
	const unmark = (reason) => ({ action: Action.UNSTALE, reason });

	// An issue or PR that may not be swept is never marked or closed. One that was
	// marked earlier (e.g. someone added `pinned` during the grace period, or the
	// label it was waiting under was removed) has its marks removed, so it doesn't
	// sit labeled stale forever.
	const blocked = sweepBlocker({ item, isPR, config, branches });
	if (blocked) {
		return marked ? unmark(`${blocked}; removing stale label`) : { action: Action.SKIP, reason: blocked };
	}
	// `stale` was taken off and the closing mark left behind.
	if (hasClosing && !isStale) return unmark("closing label without the stale label");

	if (isStale) {
		if (markedAtMs == null) {
			// Label is present but we couldn't find when it was added (event log missing).
			// Treat as just-applied to avoid premature closure.
			return { action: Action.SKIP, reason: "stale label present but timestamp unknown; deferring" };
		}
		// If real activity happened AFTER the mark that counts, take the marks off.
		if (lastActivityMs > markedAtMs) return unmark("activity since stale-label was applied");

		// Otherwise check how long that mark has been on. A `stale` label somebody
		// else set says nothing about how long the PR was quiet before it.
		const closingNext = isPR && !hasClosing;
		const quietBefore = staleByBot ? config.daysBeforePrStale : 0;
		const wait = closingNext ? config.daysBeforePrClosing - quietBefore : daysBeforeClose;
		const since = daysSince(markedAtMs, nowMs);
		const reason = `${since.toFixed(1)}/${wait} days since the ${hasClosing ? "closing label" : "stale label"}`;
		// Only a wait that is known to be over closes: a bad number never does.
		if (!(since >= wait)) return { action: Action.SKIP, reason: `in grace period (${reason})` };
		if (closingNext) return { action: Action.MARK_STALE, closing: true, reason };
		// A bot's label on an issue may have come without a new notice. It comes
		// off instead, and the next marking posts one. With no notice configured
		// there is none to wait for, and a label set by hand never had one.
		if (!isPR && staleByBot && config.staleIssueMessage && !hasNotice) return unmark("no notice with the stale label");
		return { action: Action.CLOSE, reason };
	}

	// Not yet stale — check inactivity.
	const daysInactive = daysSince(lastActivityMs, nowMs);
	if (daysInactive >= daysBeforeStale) {
		return {
			action: Action.MARK_STALE,
			closing: isPR && daysInactive >= config.daysBeforePrClosing,
			reason: `${daysInactive.toFixed(1)} days inactive (threshold ${daysBeforeStale})`
		};
	}
	return { action: Action.SKIP, reason: `active (${daysInactive.toFixed(1)}/${daysBeforeStale} days)` };
}

/** Parse inputs into a typed config object. */
export function buildConfig(getInput) {
	/** A day count or cap: a finite number, 0 or more. */
	const count = (input, fallback) => {
		const value = Number(getInput(input) || fallback);
		if (Number.isFinite(value) && value >= 0) return value;
		throw new Error(`${input} must be a number of 0 or more (got "${getInput(input)}")`);
	};
	const config = {
		daysBeforeIssueStale: count("days_before_issue_stale", 60),
		daysBeforeIssueClose: count("days_before_issue_close", 14),
		staleIssueLabel: getInput("stale_issue_label") || "stale",
		staleIssueMessage: getInput("stale_issue_message") || "",
		closeIssueMessage: getInput("close_issue_message") || "",
		daysBeforePrStale: count("days_before_pr_stale", 30),
		daysBeforePrClosing: count("days_before_pr_closing", 60),
		daysBeforePrClose: count("days_before_pr_close", 7),
		stalePrLabel: getInput("stale_pr_label") || "stale",
		stalePrMessage: getInput("stale_pr_message") || "",
		closingPrLabel: getInput("closing_pr_label") || "stale: closing",
		closingPrMessage: getInput("closing_pr_message") || "",
		closePrMessage: getInput("close_pr_message") || "",
		onlyIssueLabels: parseLabelList(getInput("only_issue_labels")),
		exemptIssueLabels: parseLabelList(getInput("exempt_issue_labels")),
		exemptPrLabels: parseLabelList(getInput("exempt_pr_labels")),
		exemptAllMilestones: (getInput("exempt_all_milestones") || "true").toLowerCase() === "true",
		exemptAllAssignees: (getInput("exempt_all_assignees") || "true").toLowerCase() === "true",
		operationsPerRun: count("operations_per_run", 100),
		dryRun: (getInput("dry_run") || "false").toLowerCase() === "true"
	};
	if (sameLabel(config.closingPrLabel, config.stalePrLabel)) {
		throw new Error(`closing_pr_label and stale_pr_label must differ (both are "${config.stalePrLabel}")`);
	}
	return config;
}
