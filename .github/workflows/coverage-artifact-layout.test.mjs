/**
 * @fileoverview Pin the coverage summary's artifact layout: the summary is
 * staged under fixed names into one directory, uploaded as that directory
 * (so the artifact's root holds exactly those names — upload-artifact roots
 * the artifact at the least common ancestor of the found paths, which a
 * multi-path upload would make layout-dependent), and every consumer reads
 * the fixed names. Run: node coverage-artifact-layout.test.mjs
 * @module @cldmv/.github.workflows.coverage-artifact-layout.test
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
function ok(name, condition, detail) {
	if (condition) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

const badge = readFileSync(path.join(here, "reusable-coverage-badge.yml"), "utf8");
const comment = readFileSync(path.join(here, "reusable-coverage-pr-comment.yml"), "utf8");

for (const [name, text] of [
	["reusable-coverage-badge.yml", badge],
	["reusable-coverage-pr-comment.yml", comment]
]) {
	ok(
		`${name}: the summary is staged to the fixed name`,
		text.includes('cp "$SUMMARY_PATH" "${RUNNER_TEMP}/summary/coverage-summary.json"') &&
			text.includes("SUMMARY_PATH: ${{ inputs.coverage_summary_path }}")
	);
	ok(
		`${name}: the upload is the staged directory (contents become the artifact root)`,
		/path:\s*\$\{\{ runner\.temp \}\}\/summary/.test(text)
	);
	ok(`${name}: the consumer reads the fixed artifact-root name`, text.includes("coverage-summary-path: summary/coverage-summary.json"));
}

ok("the badge flow publishes the index from the fixed artifact-root name", badge.includes("index-path: summary/coverage-index.json"));
ok(
	"the index is staged to the fixed name",
	badge.includes('cp "$INDEX_PATH" "${RUNNER_TEMP}/summary/coverage-index.json"') &&
		badge.includes("INDEX_PATH: ${{ inputs.coverage_index_path }}")
);
ok(
	"the badge flow forwards the index-size cap to the push-badge step",
	badge.includes("index-max-bytes: ${{ inputs.coverage_index_max_bytes }}") && badge.includes("coverage_index_max_bytes:")
);

if (failures) {
	console.log(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll coverage-artifact-layout tests passed.");
