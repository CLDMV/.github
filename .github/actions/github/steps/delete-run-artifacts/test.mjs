/**
 * @fileoverview Tests for delete-run-artifacts: selection, error
 * classification and the delete loop. Run: node test.mjs.
 * @module @cldmv/.github.github.steps.delete-run-artifacts.test
 */

import { classifyDeleteError, deleteTargets, parsePatterns, selectArtifacts } from "./_impl.mjs";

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

// The delete loop, with a fake delete that fails as the api() helper does.
const fail = (status, body = "{}") => new Error(`DELETE /actions/artifacts/x -> ${status}: ${body}`);
async function runLoop(outcomes) {
	const targets = outcomes.map((_, i) => ({ id: i, name: `a${i}` }));
	const calls = [];
	const lines = [];
	const result = await deleteTargets(
		targets,
		async (id) => {
			calls.push(id);
			if (outcomes[id] !== "ok") throw outcomes[id];
		},
		(line) => lines.push(line)
	);
	return { ...result, calls, lines };
}
let loop = await runLoop(["ok", "ok", "ok"]);
eq([loop.deleted, loop.stopped, loop.calls], [3, "", [0, 1, 2]], "all deleted");
loop = await runLoop(["ok", fail(404), "ok"]);
eq([loop.deleted, loop.stopped, loop.calls], [2, "", [0, 1, 2]], "a 404 carries on and isn't counted");
loop = await runLoop(["ok", fail(403, '{"message":"Resource not accessible by integration"}'), "ok"]);
eq([loop.deleted, loop.stopped, loop.calls], [1, "forbidden", [0, 1]], "a plain 403 stops");
eq(loop.lines.filter((l) => l.startsWith("::notice::")).length, 1, "a plain 403 gives one notice");
loop = await runLoop([fail(429), "ok", "ok"]);
eq([loop.deleted, loop.stopped, loop.calls], [0, "ratelimited", [0]], "a 429 stops");
loop = await runLoop(["ok", fail(403, '{"message":"You have exceeded a secondary rate limit."}'), "ok"]);
eq([loop.deleted, loop.stopped, loop.calls], [1, "ratelimited", [0, 1]], "a rate-limit 403 stops");
eq(loop.lines.filter((l) => l.startsWith("::warning::")).length, 1, "a rate limit gives one warning");
loop = await runLoop([fail(500), "ok"]);
eq([loop.deleted, loop.stopped, loop.calls], [1, "", [0, 1]], "a 500 warns and carries on");
eq(loop.lines.filter((l) => l.startsWith("::warning::")).length, 1, "a 500 gives one warning");

if (failures) {
	console.log(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll delete-run-artifacts tests passed.");
