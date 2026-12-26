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

/** Get the latest comment timestamp for an item (or its updated_at as fallback). */
export function effectiveLastActivity(item, latestCommentAt) {
	const updated = item.updated_at ? Date.parse(item.updated_at) : 0;
	const commented = latestCommentAt ? Date.parse(latestCommentAt) : 0;
	return Math.max(updated, commented);
}

/** ms since epoch → days from now (positive when past). */
export function daysSince(msSinceEpoch, nowMs) {
	const diffMs = nowMs - msSinceEpoch;
	return diffMs / (1000 * 60 * 60 * 24);
}

/**
 * The one place that decides whether an issue or PR may be swept at all.
 *
 * @param {object} args
 * @param {object} args.item - GitHub issue/PR object.
 * @param {string[]} args.labels - the item's label names, lowercased.
 * @param {boolean} args.isPR - true for PRs, false for issues.
 * @param {object} args.config - parsed config from inputs.
 * @returns {string|null} why it may not be swept, or null when it may.
 */
function sweepBlocker({ item, labels, isPR, config }) {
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
 * @param {number} args.lastActivityMs - timestamp of last real activity (max(updated_at, last comment)).
 * @param {number} args.nowMs - current time.
 * @returns {{ action: string, reason: string }}
 */
export function classify({ item, isPR, config, staleAddedAtMs, lastActivityMs, nowMs }) {
	const labels = (item.labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase());
	const staleLabel = (isPR ? config.stalePrLabel : config.staleIssueLabel).toLowerCase();
	const daysBeforeStale = isPR ? config.daysBeforePrStale : config.daysBeforeIssueStale;
	const daysBeforeClose = isPR ? config.daysBeforePrClose : config.daysBeforeIssueClose;

	const isStale = labels.includes(staleLabel);

	// An issue or PR that may not be swept is never marked or closed. One that was
	// marked stale earlier (e.g. someone added `pinned` during the grace period, or
	// the label it was waiting under was removed) gets the stale label removed, so
	// it doesn't sit labeled stale forever.
	const blocked = sweepBlocker({ item, labels, isPR, config });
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
