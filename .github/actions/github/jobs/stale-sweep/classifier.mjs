/**
 * @fileoverview Per-item state machine for the stale sweep. Pure functions —
 * no I/O — so the logic is testable in isolation.
 * @module @cldmv/.github.github.jobs.stale-sweep.classifier
 */

/** Decision values emitted by classify(). */
export const Action = Object.freeze({
	SKIP: "skip", // exempt, not waiting, or already in a stable state
	MARK_STALE: "mark-stale", // not yet stale, but inactive long enough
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
const LABEL_UPDATE_MS = 5 * 1000;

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

/** An item's label names, lowercased. */
function labelNames(item) {
	return (item.labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase());
}

/**
 * The one place that decides whether an issue or PR may be swept at all.
 *
 * @param {object} args
 * @param {object} args.item - GitHub issue/PR object.
 * @param {boolean} args.isPR - true for PRs, false for issues.
 * @param {object} args.config - parsed config from inputs.
 * @returns {string|null} why it may not be swept, or null when it may.
 */
export function sweepBlocker({ item, isPR, config }) {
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
 * @param {boolean} [args.staleByBot] - whether a bot added the stale label.
 * @param {boolean} [args.hasNotice] - whether the labeller's notice sits with that label.
 * @param {number} args.lastActivityMs - last real activity, from effectiveLastActivity().
 * @param {number} args.nowMs - current time.
 * @returns {{ action: string, reason: string }}
 */
export function classify({ item, isPR, config, staleAddedAtMs, staleByBot = false, hasNotice = false, lastActivityMs, nowMs }) {
	const labels = labelNames(item);
	const staleLabel = (isPR ? config.stalePrLabel : config.staleIssueLabel).toLowerCase();
	const daysBeforeStale = isPR ? config.daysBeforePrStale : config.daysBeforeIssueStale;
	const daysBeforeClose = isPR ? config.daysBeforePrClose : config.daysBeforeIssueClose;

	const isStale = labels.includes(staleLabel);

	// An issue or PR that may not be swept is never marked or closed. One that was
	// marked stale earlier (e.g. someone added `pinned` during the grace period, or
	// the label it was waiting under was removed) gets the stale label removed, so
	// it doesn't sit labeled stale forever.
	const blocked = sweepBlocker({ item, isPR, config });
	if (blocked) {
		return isStale ? { action: Action.UNSTALE, reason: `${blocked}; removing stale label` } : { action: Action.SKIP, reason: blocked };
	}

	if (isStale) {
		if (staleAddedAtMs == null) {
			// Label is present but we couldn't find when it was added (event log missing).
			// Treat as just-applied to avoid premature closure.
			return { action: Action.SKIP, reason: "stale label present but timestamp unknown; deferring" };
		}
		// If real activity happened AFTER stale was applied, un-stale it.
		if (lastActivityMs > staleAddedAtMs) {
			return { action: Action.UNSTALE, reason: "activity since stale-label was applied" };
		}
		// Otherwise check grace period.
		const daysSinceStale = daysSince(staleAddedAtMs, nowMs);
		if (daysSinceStale >= daysBeforeClose) {
			// A bot's label on an issue may have come without a new notice. It comes
			// off instead, and the next marking posts one. With no notice configured
			// there is none to wait for, and a label set by hand never had one.
			if (!isPR && staleByBot && config.staleIssueMessage && !hasNotice) {
				return { action: Action.UNSTALE, reason: "no notice with the stale label" };
			}
			return { action: Action.CLOSE, reason: `${daysSinceStale.toFixed(1)} days since stale-label applied (threshold ${daysBeforeClose})` };
		}
		return { action: Action.SKIP, reason: `in grace period (${daysSinceStale.toFixed(1)}/${daysBeforeClose} days)` };
	}

	// Not yet stale — check inactivity.
	const daysInactive = daysSince(lastActivityMs, nowMs);
	if (daysInactive >= daysBeforeStale) {
		return { action: Action.MARK_STALE, reason: `${daysInactive.toFixed(1)} days inactive (threshold ${daysBeforeStale})` };
	}
	return { action: Action.SKIP, reason: `active (${daysInactive.toFixed(1)}/${daysBeforeStale} days)` };
}

/** Parse inputs into a typed config object. */
export function buildConfig(getInput) {
	return {
		daysBeforeIssueStale: Number(getInput("days_before_issue_stale") || 60),
		daysBeforeIssueClose: Number(getInput("days_before_issue_close") || 14),
		staleIssueLabel: getInput("stale_issue_label") || "stale",
		staleIssueMessage: getInput("stale_issue_message") || "",
		closeIssueMessage: getInput("close_issue_message") || "",
		daysBeforePrStale: Number(getInput("days_before_pr_stale") || 30),
		daysBeforePrClose: Number(getInput("days_before_pr_close") || 7),
		stalePrLabel: getInput("stale_pr_label") || "stale",
		stalePrMessage: getInput("stale_pr_message") || "",
		closePrMessage: getInput("close_pr_message") || "",
		onlyIssueLabels: parseLabelList(getInput("only_issue_labels")),
		exemptIssueLabels: parseLabelList(getInput("exempt_issue_labels")),
		exemptPrLabels: parseLabelList(getInput("exempt_pr_labels")),
		exemptAllMilestones: (getInput("exempt_all_milestones") || "true").toLowerCase() === "true",
		exemptAllAssignees: (getInput("exempt_all_assignees") || "true").toLowerCase() === "true",
		operationsPerRun: Number(getInput("operations_per_run") || 100),
		dryRun: (getInput("dry_run") || "false").toLowerCase() === "true"
	};
}
