/**
 * @fileoverview Compute the average coverage percentage from a
 * coverage-summary.json and write a Shields.io-compatible badge.json. The
 * summary is treated as data: it is validated (size cap, JSON, expected
 * shape) before anything is computed from it. Node entrypoint for the
 * compute-badge action.
 * @module @cldmv/.github.coverage.steps.compute-badge
 */

import fs from "node:fs";
import { getInput, floorToFixed } from "../../../common/common/core.mjs";
import { validateSummary, averagePct, colorFor } from "./_impl.mjs";

try {
	const summaryPath = getInput("coverage-summary-path", { required: true });
	const verdict = validateSummary(fs.readFileSync(summaryPath, "utf8"));
	if (!verdict.ok) {
		console.error(`::error::${verdict.reason}`);
		process.exit(1);
	}
	const avg = floorToFixed(averagePct(verdict.total));
	const color = colorFor(avg);
	fs.writeFileSync("badge.json", JSON.stringify({ schemaVersion: 1, label: "coverage", message: `${avg}%`, color }));
	console.log("Coverage avg:", `${avg}%`, "→ color:", color);
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
