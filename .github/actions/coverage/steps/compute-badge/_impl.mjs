/**
 * @fileoverview Pure, side-effect-free helpers for the compute-badge action:
 * validation of the downloaded coverage summary (treated as data — the badge
 * publish job runs no repo code) and the average computation. Dependency-free.
 * @module @cldmv/.github.coverage.steps.compute-badge._impl
 */

/** The summary is read as data; anything bigger than this is rejected. */
export const MAX_SUMMARY_BYTES = 1_000_000;

/**
 * Validate a coverage-summary.json payload as data: parseable JSON, no larger
 * than the size cap, carrying the expected `total` shape with numeric
 * percentages in 0-100. Everything else in the file is ignored.
 * @public
 * @param {string} text - The file's text.
 * @param {object} [opts]
 * @param {number} [opts.maxBytes=MAX_SUMMARY_BYTES] - Size cap.
 * @returns {{ ok: true, total: object } | { ok: false, reason: string }}
 */
export function validateSummary(text, { maxBytes = MAX_SUMMARY_BYTES } = {}) {
	if (typeof text !== "string") return { ok: false, reason: "the coverage summary is not text" };
	if (Buffer.byteLength(text, "utf8") > maxBytes) return { ok: false, reason: `the coverage summary exceeds the ${maxBytes}-byte size cap` };
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, reason: "the coverage summary is not valid JSON" };
	}
	const total = parsed && typeof parsed === "object" ? parsed.total : undefined;
	if (!total || typeof total !== "object") return { ok: false, reason: "the coverage summary has no total object" };
	for (const metric of ["lines", "statements", "functions", "branches"]) {
		const m = total[metric];
		if (!m || typeof m !== "object") return { ok: false, reason: `the coverage summary has no total.${metric} object` };
		if (typeof m.pct !== "number" || !Number.isFinite(m.pct) || m.pct < 0 || m.pct > 100) {
			return { ok: false, reason: `total.${metric}.pct is not a number in 0-100` };
		}
	}
	return { ok: true, total };
}

/**
 * The floor-rounded average of the four validated metric percentages. A
 * metric with zero total counts as fully covered.
 * @public
 * @param {object} total - The validated `total` object.
 * @returns {number} Average percentage (floorToFixed, 1 decimal).
 */
export function averagePct(total) {
	const safePct = (metric) => (metric.total === 0 ? 100 : metric.pct);
	return Number((safePct(total.statements) + safePct(total.branches) + safePct(total.functions) + safePct(total.lines)) / 4);
}

/**
 * The Shields.io color for an average percentage.
 * @public
 * @param {number} avg
 * @returns {"brightgreen"|"green"|"yellow"|"red"}
 */
export function colorFor(avg) {
	return avg >= 90 ? "brightgreen" : avg >= 75 ? "green" : avg >= 60 ? "yellow" : "red";
}
