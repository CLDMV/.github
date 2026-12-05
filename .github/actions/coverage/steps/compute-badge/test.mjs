/**
 * @fileoverview Tests for the coverage-summary validation and badge
 * computation. Run: node test.mjs.
 * @module @cldmv/.github.coverage.steps.compute-badge.test
 */

import { validateSummary, averagePct, colorFor, MAX_SUMMARY_BYTES } from "./_impl.mjs";

let failures = 0;
function eq(got, want, label) {
	const a = JSON.stringify(got);
	const e = JSON.stringify(want);
	if (a === e) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.log(`  ❌ ${label}\n     got:  ${a}\n     want: ${e}`);
	}
}

const good = {
	total: {
		lines: { total: 300, covered: 270, skipped: 0, pct: 90 },
		statements: { total: 300, covered: 285, skipped: 0, pct: 95 },
		functions: { total: 40, covered: 30, skipped: 0, pct: 75 },
		branches: { total: 20, covered: 12, skipped: 0, pct: 60 }
	}
};

eq(validateSummary(JSON.stringify(good)), { ok: true, total: good.total }, "a well-formed summary validates");
eq(validateSummary("not json").ok, false, "non-JSON is rejected");
eq(validateSummary('{"no":"total"}').ok, false, "a missing total is rejected");
eq(validateSummary('{"total":{"lines":{}}}').ok, false, "a missing metric is rejected");
eq(validateSummary('{"total":{"lines":{"pct":"x"},"statements":{"pct":1},"functions":{"pct":1},"branches":{"pct":1}}}').ok, false, "a non-numeric pct is rejected");
eq(validateSummary('{"total":{"lines":{"pct":101},"statements":{"pct":1},"functions":{"pct":1},"branches":{"pct":1}}}').ok, false, "a pct above 100 is rejected");
eq(validateSummary('{"total":{"lines":{"pct":-1},"statements":{"pct":1},"functions":{"pct":1},"branches":{"pct":1}}}').ok, false, "a negative pct is rejected");
eq(validateSummary(JSON.stringify(good), { maxBytes: 10 }).ok, false, "an oversize summary is rejected");
eq(validateSummary("x".repeat(MAX_SUMMARY_BYTES + 1)).ok, false, "a summary over the default cap is rejected");
eq(validateSummary(JSON.stringify({ total: good.total, junk: { a: "x".repeat(100) } })).ok, true, "extra keys are ignored");

eq(averagePct(good.total), 80, "the average of the four metrics");
eq(averagePct({ ...good.total, lines: { total: 0, covered: 0, skipped: 0, pct: 0 } }), 82.5, "a zero-total metric counts as fully covered");
eq(colorFor(91), "brightgreen", ">=90 is brightgreen");
eq(colorFor(80), "green", ">=75 is green");
eq(colorFor(61), "yellow", ">=60 is yellow");
eq(colorFor(10), "red", "below 60 is red");

if (failures) {
	console.log(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll compute-badge tests passed.");
