/**
 * @fileoverview Tests for the PR coverage block: validation reuse, escaping,
 * and the length cap. Run: node test.mjs.
 * @module @cldmv/.github.coverage.steps.update-pr-coverage.test
 */

import { escapeCell, coverageBlock, MAX_BLOCK_CHARS, MAX_LABEL_CHARS } from "./_impl.mjs";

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

const total = {
	lines: { total: 300, covered: 270, skipped: 0, pct: 90 },
	statements: { total: 300, covered: 285, skipped: 0, pct: 95 },
	functions: { total: 40, covered: 30, skipped: 0, pct: 75 },
	branches: { total: 20, covered: 12, skipped: 0, pct: 60 }
};

eq(escapeCell("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;", "angle brackets are escaped");
eq(escapeCell("a|b"), "a&#124;b", "pipes are escaped so the table cannot be broken");
eq(escapeCell("`rm -rf`"), "&#96;rm -rf&#96;", "backticks are escaped so no code span forms");
eq(escapeCell("@someone"), "@&#8203;someone", "mentions get a zero-width space so no user is pinged");
eq(escapeCell("plain"), "plain", "plain text passes through");
eq(escapeCell("a&b"), "a&amp;b", "ampersands are escaped first");

const built = coverageBlock({ total, sha: "abcdef1234567", nodeVersion: "24.15.0" });
eq(built.ok, true, "a valid total builds the block");
eq(built.block.startsWith("<!-- coverage-start -->"), true, "the block is marker-fenced");
eq(built.block.includes("| Statements | 95.0% |"), true, "the statement cell is a validated number");
eq(built.block.includes("`abcdef1`"), true, "the sha is truncated to 7 chars");
eq(built.block.includes("<img") || built.block.includes("<script"), false, "no raw HTML lands in the block");

const escaped = coverageBlock({ total, sha: "a@b.cde", nodeVersion: "24 | `x`" });
eq(escaped.ok, true, "labels with markup characters still build");
eq(escaped.block.includes("`x`"), false, "the label backticks are escaped");
eq(escaped.block.includes("| `x`"), false, "the label pipe cannot break the table");
eq(escaped.block.includes("@&#8203;"), true, "a mention inside the sha is defused");
const angle = coverageBlock({ total, sha: "<script>@x</script>", nodeVersion: "y" });
eq(angle.block.includes("<script"), false, "the sha angle brackets are escaped (and the 7-char truncation bounds them)");

const long = coverageBlock({ total, sha: "x".repeat(MAX_LABEL_CHARS + 10), nodeVersion: "y".repeat(MAX_LABEL_CHARS + 10) });
eq(long.ok, true, "over-long labels are truncated, not rejected");
eq(long.block.length <= MAX_BLOCK_CHARS, true, "the block respects the length cap");

const huge = coverageBlock({ total, sha: "x".repeat(4000), nodeVersion: "y" });
eq(huge.ok, true, "even a 4000-char sha is truncated into a valid block");
eq(huge.block.length <= MAX_BLOCK_CHARS, true, "…and still respects the length cap");

if (failures) {
	console.log(`\\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\\nAll update-pr-coverage tests passed.");
