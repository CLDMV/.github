// @fileoverview Shard Command (#697): the shard list, the command one shard
// runs, and the command that checks or merges every shard.
// Run: node .github/actions/common/steps/shard-command/test.mjs

import { blobsDir, collectCommand, runCommand, shardCount, shardList } from "./shard.mjs";

let failures = 0;
const eq = (name, actual, expected) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.error(`  ❌ ${name}\n     expected ${JSON.stringify(expected)}\n     got      ${JSON.stringify(actual)}`);
	}
};
const throws = (name, fn, pattern) => {
	try {
		fn();
		failures++;
		console.error(`  ❌ ${name}: did not throw`);
	} catch (error) {
		if (pattern.test(error.message)) console.log(`  ✅ ${name}`);
		else {
			failures++;
			console.error(`  ❌ ${name}: threw '${error.message}'`);
		}
	}
};

console.log("shardCount");
eq("empty is 1", shardCount(""), 1);
eq("undefined is 1", shardCount(undefined), 1);
eq("a number", shardCount(4), 4);
eq("a padded string", shardCount(" 3 "), 3);
eq("64 is allowed", shardCount("64"), 64);
throws("0 is refused", () => shardCount("0"), /1 to 64/);
throws("65 is refused", () => shardCount("65"), /1 to 64/);
throws("a fraction is refused", () => shardCount("2.5"), /whole number/);
throws("a negative is refused", () => shardCount("-2"), /whole number/);
throws("text is refused", () => shardCount("two"), /whole number/);

console.log("shardList");
eq("one shard", shardList(1), [1]);
eq("three shards", shardList(3), [1, 2, 3]);

console.log("blobsDir");
eq("default shape", blobsDir("shard-blobs"), "shard-blobs");
eq("a trailing slash is dropped", blobsDir("out/blobs/"), "out/blobs");
throws("absolute is refused", () => blobsDir("/tmp/x"), /inside the repo/);
throws(". is refused", () => blobsDir("."), /inside the repo/);
throws(".. is refused", () => blobsDir("a/../b"), /inside the repo/);
throws("a space is refused", () => blobsDir("a b"), /inside the repo/);
throws("a shell character is refused", () => blobsDir("a;rm"), /inside the repo/);
throws("empty is refused", () => blobsDir(""), /inside the repo/);

console.log("runCommand");
eq(
	"npm script gets -- before the flags",
	runCommand({ command: "npm test", pm: "npm", index: 2, total: 3 }),
	"npm test -- --shard=2/3 --blobs-dir=shard-blobs"
);
eq(
	"npm run script gets -- before the flags",
	runCommand({ command: "npm run ci:coverage", pm: "npm", index: 1, total: 4 }),
	"npm run ci:coverage -- --shard=1/4 --blobs-dir=shard-blobs"
);
eq(
	"an npm script that already has -- gets no second one",
	runCommand({ command: "npm run coverage -- --workers 2", pm: "npm", index: 1, total: 2 }),
	"npm run coverage -- --workers 2 --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"pnpm passes the flags straight on",
	runCommand({ command: "npm run ci:coverage", pm: "pnpm", index: 3, total: 3 }),
	"pnpm run ci:coverage --shard=3/3 --blobs-dir=shard-blobs"
);
eq(
	"yarn passes the flags straight on",
	runCommand({ command: "npm test", pm: "yarn", index: 1, total: 2 }),
	"yarn test --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"a non-npm command gets the flags appended",
	runCommand({ command: "node tests/run.mjs", pm: "npm", index: 1, total: 2 }),
	"node tests/run.mjs --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"placeholders are filled in and nothing is appended",
	runCommand({ command: "npm run cov -- --shard={shard} --out={blobs_dir}/x", pm: "npm", index: 2, total: 5 }),
	"npm run cov -- --shard=2/5 --out=shard-blobs/x"
);
eq("{shard} alone is filled in", runCommand({ command: "make test SHARD={shard}", pm: "npm", index: 1, total: 2 }), "make test SHARD=1/2");
eq(
	"a custom blobs folder",
	runCommand({ command: "npm test", pm: "npm", index: 1, total: 2, dir: "out/blobs" }),
	"npm test -- --shard=1/2 --blobs-dir=out/blobs"
);
throws("an empty command is refused", () => runCommand({ command: "", pm: "npm", index: 1, total: 2 }), /empty/);
throws("shard 0 is refused", () => runCommand({ command: "npm test", pm: "npm", index: 0, total: 2 }), /outside/);
throws("a shard past the total is refused", () => runCommand({ command: "npm test", pm: "npm", index: 3, total: 2 }), /outside/);
throws("a non-number shard is refused", () => runCommand({ command: "npm test", pm: "npm", index: NaN, total: 2 }), /outside/);

console.log("collectCommand");
eq(
	"npm default check uses the local bin, never a download",
	collectCommand({ mode: "check", pm: "npm" }),
	"npx --no vitest-runner check shard-blobs"
);
eq("npm default merge", collectCommand({ mode: "merge", pm: "npm" }), "npx --no vitest-runner merge shard-blobs");
eq(
	"pnpm default merge uses pnpm exec, not dlx",
	collectCommand({ mode: "merge", pm: "pnpm" }),
	"pnpm exec vitest-runner merge shard-blobs"
);
eq("yarn default check", collectCommand({ mode: "check", pm: "yarn" }), "yarn vitest-runner check shard-blobs");
eq(
	"a given command gets {blobs_dir} and the package manager",
	collectCommand({ mode: "merge", command: "npm run cov:merge -- {blobs_dir}", pm: "pnpm" }),
	"pnpm run cov:merge -- shard-blobs"
);
eq(
	"a given command without a placeholder runs as given",
	collectCommand({
		mode: "merge",
		command: "npx vitest-runner merge shard-blobs --extra coverage-browser-chromium/coverage-final.json",
		pm: "npm"
	}),
	"npx vitest-runner merge shard-blobs --extra coverage-browser-chromium/coverage-final.json"
);
throws("an unknown mode is refused", () => collectCommand({ mode: "run", pm: "npm" }), /check or merge/);

if (failures) {
	console.error(`\n${failures} failed`);
	process.exit(1);
}
console.log("\nall passed");
