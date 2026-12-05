/**
 * @fileoverview Pure helpers for the update-pr-coverage action: the coverage
 * summary is validated as data (same rules as the badge flow) and the PR
 * comment is built only from validated numbers and fixed strings — anything
 * else (the node-version label, the sha) is escaped and length-capped, so no
 * artifact content can inject markdown, HTML or a mention.
 * @module @cldmv/.github.coverage.steps.update-pr-coverage._impl
 */

import { validateSummary } from "../compute-badge/_impl.mjs";
import { floorToFixed } from "../../../common/common/core.mjs";

export { validateSummary };

/** The generated block is length-capped: a PR body must not balloon. */
export const MAX_BLOCK_CHARS = 2000;
/** A label longer than this adds nothing and is truncated. */
export const MAX_LABEL_CHARS = 64;

/**
 * Escape text for safe inclusion in a GitHub markdown table cell: HTML angle
 * brackets and backticks become entities, pipes become the escaped form, and
 * `@` gets a zero-width space so no mention can be formed.
 * @public
 * @param {string} text
 * @returns {string}
 */
export function escapeCell(text) {
	return String(text ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/`/g, "&#96;")
		.replace(/\|/g, "&#124;")
		.replace(/@/g, "@&#8203;");
}

/**
 * Build the marker-fenced coverage block from a VALIDATED total object plus
 * fixed strings. The metric cells are floorToFixed'd numbers; the two labels
 * are escaped and length-capped.
 * @public
 * @param {object} opts
 * @param {object} opts.total - Validated `total` object (see validateSummary).
 * @param {string} opts.sha - The head sha shown in the block (workflow context).
 * @param {string} opts.nodeVersion - The node-version label (workflow input).
 * @param {string} [opts.start] - Block start marker.
 * @param {string} [opts.end] - Block end marker.
 * @returns {{ ok: true, block: string } | { ok: false, reason: string }}
 */
export function coverageBlock({ total, sha, nodeVersion, start = "<!-- coverage-start -->", end = "<!-- coverage-end -->" }) {
	const fmt = (metric) => (metric.total === 0 ? "100.0" : floorToFixed(metric.pct));
	const st = fmt(total.statements);
	const br = fmt(total.branches);
	const fn = fmt(total.functions);
	const ln = fmt(total.lines);
	const avg = floorToFixed((Number.parseFloat(st) + Number.parseFloat(br) + Number.parseFloat(fn) + Number.parseFloat(ln)) / 4);
	const color = avg >= 90 ? "brightgreen" : avg >= 75 ? "green" : avg >= 60 ? "yellow" : "red";
	const badgeUrl =
		`https://img.shields.io/badge/coverage-${encodeURIComponent(`${avg}%`)}-${color}` + "?style=for-the-badge&logo=vitest&logoColor=white";
	const block = [
		start,
		"",
		`![coverage](${badgeUrl})`,
		"",
		"| Metric | Coverage |",
		"|--------|----------|",
		`| Statements | ${st}% |`,
		`| Branches   | ${br}% |`,
		`| Functions  | ${fn}% |`,
		`| Lines      | ${ln}% |`,
		"",
		`*Avg: **${avg}%** · \`${escapeCell(String(sha || "").slice(0, 7))}\` · Node ${escapeCell(String(nodeVersion || "").slice(0, MAX_LABEL_CHARS))}*`,
		"",
		end
	].join("\n");
	if (block.length > MAX_BLOCK_CHARS) return { ok: false, reason: `the coverage block exceeds the ${MAX_BLOCK_CHARS}-character cap` };
	return { ok: true, block };
}
