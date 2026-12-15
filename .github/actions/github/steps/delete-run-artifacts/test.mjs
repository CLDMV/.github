/**
 * @fileoverview Tests for delete-run-artifacts' selection. Run: node test.mjs.
 * @module @cldmv/.github.github.steps.delete-run-artifacts.test
 */

import { classifyDeleteError, parsePatterns, selectArtifacts } from "./_impl.mjs";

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

const artifacts = [
	{ id: 1, name: "coverage-shard-1" },
	{ id: 2, name: "coverage-shard-12" },
	{ id: 3, name: "coverage-browser-chromium" },
	{ id: 4, name: "test-shard-22-1" },
	{ id: 5, name: "test-shard-24-3" },
	{ id: 6, name: "build-artifacts-22" },
	{ id: 7, name: "coverage-shard-2", expired: true },
	{ id: 8, name: "coverage-shard-1-extra" },
	{ id: 9, name: "x-coverage-shard-1" }
];
const names = (list) => list.map((a) => a.name);

eq(
	names(selectArtifacts(artifacts, parsePatterns("coverage-shard-[0-9]+"))),
	["coverage-shard-1", "coverage-shard-12"],
	"coverage shards only, whole-name match"
);
eq(
	names(selectArtifacts(artifacts, parsePatterns("test-shard-.+-[0-9]+"))),
	["test-shard-22-1", "test-shard-24-3"],
	"test shard manifests only"
);
eq(
	names(selectArtifacts(artifacts, parsePatterns("test-shard-.+-[0-9]+\n  \ncoverage-shard-[0-9]+\n"))),
	["coverage-shard-1", "coverage-shard-12", "test-shard-22-1", "test-shard-24-3"],
	"several patterns, blank lines ignored"
);
eq(selectArtifacts(artifacts, parsePatterns("")), [], "no patterns, nothing selected");
eq(selectArtifacts(artifacts, parsePatterns("\n\n")), [], "blank patterns, nothing selected");

// The shared api() helper throws `${method} ${path} -> ${status}: ${body}`.
eq(classifyDeleteError('DELETE /actions/artifacts/1 -> 404: {"message":"Not Found"}'), "gone", "404 is already gone");
eq(
	classifyDeleteError('DELETE /actions/artifacts/1 -> 403: {"message":"Resource not accessible by integration"}'),
	"forbidden",
	"403 is no Actions write"
);
eq(classifyDeleteError("DELETE /actions/artifacts/1 -> 500: oops"), "error", "500 is an error");
eq(
	classifyDeleteError('DELETE /actions/artifacts/1 -> 403: {"message":"You have exceeded a secondary rate limit."}'),
	"ratelimited",
	"a 403 secondary rate limit is rate-limited, not missing Actions write"
);
eq(
	classifyDeleteError('DELETE /actions/artifacts/1 -> 429: {"message":"API rate limit exceeded"}'),
	"ratelimited",
	"a 429 is rate-limited"
);
eq(
	classifyDeleteError("DELETE /actions/artifacts/4040 -> 500: 403 in the body"),
	"error",
	"an id or body containing 404/403 isn't read as the status"
);
eq(classifyDeleteError("fetch failed"), "error", "a network error is an error");

if (failures) {
	console.log(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll delete-run-artifacts tests passed.");
