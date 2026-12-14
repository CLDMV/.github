// @fileoverview Shard Command (#697): the shard list, the command one shard
// runs, and the command that checks or merges every shard.
// Run: node .github/actions/common/steps/shard-command/test.mjs

import {
	blobsDir,
	browserExtra,
	checkMatrixSize,
	parallelNotice,
	collectCommand,
	lastCommand,
	runCommand,
	runsThroughNpm,
	shardCount,
	shardList
} from "./shard.mjs";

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
eq(
	"a non-npm command with both placeholders",
	runCommand({ command: "make test SHARD={shard} OUT={blobs_dir}", pm: "npm", index: 1, total: 2 }),
	"make test SHARD=1/2 OUT=shard-blobs"
);
eq(
	"a custom blobs folder",
	runCommand({ command: "npm test", pm: "npm", index: 1, total: 2, dir: "out/blobs" }),
	"npm test -- --shard=1/2 --blobs-dir=out/blobs"
);
throws("an empty command is refused", () => runCommand({ command: "", pm: "npm", index: 1, total: 2 }), /empty/);
throws("shard 0 is refused", () => runCommand({ command: "npm test", pm: "npm", index: 0, total: 2 }), /outside/);
throws("a shard past the total is refused", () => runCommand({ command: "npm test", pm: "npm", index: 3, total: 2 }), /outside/);
throws("a non-number shard is refused", () => runCommand({ command: "npm test", pm: "npm", index: NaN, total: 2 }), /outside/);

console.log("runCommand: env prefixes, npm flags and placeholders");
eq(
	"an env prefix still gets -- for npm",
	runCommand({ command: "NODE_ENV=test npm test", pm: "npm", index: 1, total: 4 }),
	"NODE_ENV=test npm test -- --shard=1/4 --blobs-dir=shard-blobs"
);
eq(
	"an npm flag before the script still gets --",
	runCommand({ command: "npm --silent test", pm: "npm", index: 2, total: 4 }),
	"npm --silent test -- --shard=2/4 --blobs-dir=shard-blobs"
);
eq(
	"two env assignments and npm run",
	runCommand({ command: "NODE_ENV=test NODE_OPTIONS='x' npm run cov", pm: "npm", index: 1, total: 2 }),
	"NODE_ENV=test NODE_OPTIONS='x' npm run cov -- --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"an env-prefixed npm command under pnpm stays npm and gets --",
	runCommand({ command: "NODE_ENV=test npm test", pm: "pnpm", index: 1, total: 2 }),
	"NODE_ENV=test npm test -- --shard=1/2 --blobs-dir=shard-blobs"
);
eq("runsThroughNpm sees npm past assignments", runsThroughNpm("A=1 B=2 npm test"), true);
eq("runsThroughNpm ignores npx", runsThroughNpm("npx vitest-runner"), false);
eq("runsThroughNpm ignores a word that only starts with npm", runsThroughNpm("npmx test"), false);
throws(
	"{shard} without {blobs_dir} is refused",
	() => runCommand({ command: "npm test -- --shard={shard}", pm: "npm", index: 1, total: 2 }),
	/both/
);
throws(
	"{blobs_dir} without {shard} is refused",
	() => runCommand({ command: "npm test -- --out={blobs_dir}", pm: "npm", index: 1, total: 2 }),
	/both/
);

eq(
	"a quoted env value still gets -- for npm",
	runCommand({ command: "FOO=\"a b\" BAR='c d' npm test", pm: "npm", index: 1, total: 2 }),
	"FOO=\"a b\" BAR='c d' npm test -- --shard=1/2 --blobs-dir=shard-blobs"
);

console.log("runCommand: chains");
eq(
	"a cd before npm test still gets --",
	runCommand({ command: "cd packages/x && npm test", pm: "npm", index: 1, total: 4 }),
	"cd packages/x && npm test -- --shard=1/4 --blobs-dir=shard-blobs"
);
eq(
	"a -- in an earlier command doesn't block one for the last",
	runCommand({ command: "npm run build -- --prod && npm test", pm: "npm", index: 2, total: 4 }),
	"npm run build -- --prod && npm test -- --shard=2/4 --blobs-dir=shard-blobs"
);
eq(
	"npm ci then a node harness gets no stray --",
	runCommand({ command: "npm ci && node tests/run-vitest.mjs", pm: "npm", index: 1, total: 2 }),
	"npm ci && node tests/run-vitest.mjs --shard=1/2 --blobs-dir=shard-blobs"
);
eq("lastCommand splits on && || ;", lastCommand("a; b || c && d e"), "d e");

console.log("checkMatrixSize");
eq("64 × 4 fits", (checkMatrixSize(64, 4), "ok"), "ok");
throws("64 × 5 is over 256", () => checkMatrixSize(64, 5), /256/);

console.log("parallelNotice");
eq("no cap, no notice", parallelNotice(8, "0"), "");
eq("empty cap, no notice", parallelNotice(8, ""), "");
eq("a cap at or above the jobs, no notice", parallelNotice(8, 8), "");
eq("a cap below the jobs gets a notice", /only 2 of the 24 shard jobs/.test(parallelNotice(24, "2")), true);

eq("runsThroughNpm: an unclosed quote with a space in it isn't npm", runsThroughNpm('FOO="a b npm test'), false);
eq("runsThroughNpm: an unclosed quote reads up to the next space", runsThroughNpm('FOO="abc npm test'), true);
eq("runsThroughNpm: an unclosed single quote too", runsThroughNpm("FOO='abc npm test"), true);
eq("runsThroughNpm: a quoted piece then more text", runsThroughNpm('FOO="a"b npm test'), true);
eq("runsThroughNpm: two quoted pieces", runsThroughNpm(`A="x"'y' npm test`), true);
eq("runsThroughNpm: an escaped space outside quotes", runsThroughNpm("A=a\\ b npm test"), true);
eq("runsThroughNpm: an escaped quote inside double quotes", runsThroughNpm('A="a\\" b" npm test'), true);
eq("runsThroughNpm: escaped quotes outside quotes don't open a quoted piece", runsThroughNpm('A=\\"x y\\" npm test'), false);
eq("runsThroughNpm: no escapes inside single quotes", runsThroughNpm("A='a\\' npm test"), true);
eq("runsThroughNpm: a carriage return doesn't split words", runsThroughNpm("A=1\rnpm test"), false);
eq("runsThroughNpm: npm followed by a carriage return isn't npm", runsThroughNpm("A=1 npm\r"), false);
eq("lastCommand: a newline ends a command", lastCommand("npm ci\nnode x"), "node x");
eq("lastCommand: a trailing newline is skipped", lastCommand("node x\nnpm test\n"), "npm test");
eq("lastCommand: a backslash-newline joins lines", lastCommand("A=1 \\\nnpm test"), "A=1 npm test");
eq("lastCommand: a newline inside double quotes isn't a break", lastCommand('A="x\ny" npm test'), 'A="x\ny" npm test');
eq("lastCommand: a newline inside single quotes isn't a break", lastCommand("A='x\ny' npm test"), "A='x\ny' npm test");
eq("lastCommand: an escaped backslash before a newline isn't a continuation", lastCommand("echo a\\\\\nnpm test"), "npm test");
eq("lastCommand: a single pipe isn't a break", lastCommand("npm test | tee out"), "npm test | tee out");
eq("lastCommand: 2>&1 isn't a break", lastCommand("cd . && npm test 2>&1"), "npm test 2>&1");
eq("lastCommand: an escaped ; isn't a break", lastCommand("echo a\\; npm test"), "echo a\\; npm test");
eq(
	'A="x\\ny" npm test gets --',
	runCommand({ command: 'A="x\ny" npm test', pm: "npm", index: 1, total: 2 }),
	'A="x\ny" npm test -- --shard=1/2 --blobs-dir=shard-blobs'
);
for (const command of ["npm test 2>&1", "NODE_ENV=test npm test 2>&1", "npm run test:$(echo x)", "cd . && npm test"]) {
	eq(
		`${JSON.stringify(command)} gets --`,
		runCommand({ command, pm: "npm", index: 1, total: 2 }),
		`${command} -- --shard=1/2 --blobs-dir=shard-blobs`
	);
}
for (const command of ["env -- npm test", "nice npm test", "node run.mjs npm", 'vitest-runner -t "falls back to npm when"']) {
	eq(
		`${JSON.stringify(command)} gets the flags as written`,
		runCommand({ command, pm: "npm", index: 1, total: 2 }),
		`${command} --shard=1/2 --blobs-dir=shard-blobs`
	);
}
for (const command of [
	"npx vitest-runner",
	"npx --no vitest-runner run",
	"npx --no --yes vitest-runner",
	"npx --no-install vitest-runner",
	"npx -y vitest-runner",
	"npx --no -- vitest-runner",
	"FOO=1 npx vitest-runner"
]) {
	eq(
		`${JSON.stringify(command)} gets the flags with no --`,
		runCommand({ command, pm: "npm", index: 1, total: 2 }),
		`${command} --shard=1/2 --blobs-dir=shard-blobs`
	);
}
eq(
	"npx --no under pnpm runs the installed runner",
	runCommand({ command: "npx --no vitest-runner", pm: "pnpm", index: 1, total: 2 }),
	"pnpm exec vitest-runner --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"npx --no-install under pnpm runs the installed runner",
	runCommand({ command: "npx --no-install vitest-runner", pm: "pnpm", index: 1, total: 2 }),
	"pnpm exec vitest-runner --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"npx under yarn keeps the flags as written",
	runCommand({ command: "npx --no -- vitest-runner", pm: "yarn", index: 1, total: 2 }),
	"npx --no -- vitest-runner --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"npx --no -- under pnpm runs the installed runner",
	runCommand({ command: "npx --no -- vitest-runner", pm: "pnpm", index: 1, total: 2 }),
	"pnpm exec vitest-runner --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"a comment line with an apostrophe is skipped",
	runCommand({ command: "# don't forget\nnpm test", pm: "npm", index: 1, total: 2 }),
	"# don't forget\nnpm test -- --shard=1/2 --blobs-dir=shard-blobs"
);
eq("lastCommand: a comment line is skipped", lastCommand("npm ci\n# then\nnpm test"), "npm test");
eq("lastCommand: # inside a word isn't a comment", lastCommand("npm test --grep=a#b"), "npm test --grep=a#b");
eq("lastCommand: an escaped space before # isn't a comment", lastCommand("npm test \\ #x"), "npm test \\ #x");
eq(
	"a -- after a pipe isn't npm's",
	runCommand({ command: "npm test | tee -- log", pm: "npm", index: 1, total: 2 }),
	"npm test | tee -- log -- --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"a quoted -- isn't npm's separator",
	runCommand({ command: 'npm test --x="a -- b"', pm: "npm", index: 1, total: 2 }),
	'npm test --x="a -- b" -- --shard=1/2 --blobs-dir=shard-blobs'
);
eq(
	"a -- after npm counts",
	runCommand({ command: "npm test -- -t x", pm: "npm", index: 1, total: 2 }),
	"npm test -- -t x --shard=1/2 --blobs-dir=shard-blobs"
);
throws(
	"a trailing backslash is refused",
	() => runCommand({ command: "npm test \\", pm: "npm", index: 1, total: 2 }),
	/ends in a backslash/
);
eq(
	"an escaped trailing backslash is fine",
	runCommand({ command: "echo a\\\\", pm: "npm", index: 1, total: 2 }),
	"echo a\\\\ --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"runCommand allows placeholders in a compound command",
	runCommand({ command: "(npm test -- --shard={shard} --blobs-dir={blobs_dir})", pm: "npm", index: 1, total: 2 }),
	"(npm test -- --shard=1/2 --blobs-dir=shard-blobs)"
);
eq("lastCommand: a carriage return isn't trimmed", lastCommand("npm\r"), "npm\r");
eq(
	"npm ci then node on the next line gets no --",
	runCommand({ command: "npm ci\nnode x", pm: "npm", index: 1, total: 2 }),
	"npm ci\nnode x --shard=1/2 --blobs-dir=shard-blobs"
);
eq(
	"node then npm test on the next line gets --",
	runCommand({ command: "node x\nnpm test", pm: "npm", index: 1, total: 2 }),
	"node x\nnpm test -- --shard=1/2 --blobs-dir=shard-blobs"
);
eq("runsThroughNpm: a newline isn't a word break", runsThroughNpm("npm\ntest"), false);
eq("runsThroughNpm: a non-breaking space doesn't split words", runsThroughNpm("A=1\u00a0npm test"), false);
eq("runsThroughNpm: npm followed by a non-breaking space isn't npm", runsThroughNpm("npm\u00a0test"), false);
eq("runsThroughNpm: a quoted value with a space, then text", runsThroughNpm('A="x y"z npm test'), true);
eq("runsThroughNpm: an unclosed quote then a closed assignment", runsThroughNpm('A="x B="y npm'), true);
eq(
	'FOO="a"b npm test gets --',
	runCommand({ command: 'FOO="a"b npm test', pm: "npm", index: 1, total: 2 }),
	'FOO="a"b npm test -- --shard=1/2 --blobs-dir=shard-blobs'
);
eq("runsThroughNpm: an assignment with nothing after it isn't npm", runsThroughNpm("FOO=1"), false);
eq("runsThroughNpm: an empty quoted value", runsThroughNpm('FOO="" npm test'), true);
{
	const started = Date.now();
	runsThroughNpm(`A=${'"" A='.repeat(5000)}x`);
	runsThroughNpm(`A="${"x".repeat(1000000)}`);
	runsThroughNpm(`${'A="x"'.repeat(200000)} npm`);
	lastCommand(`${" ".repeat(200000)}x`);
	blobsDir(`a${"/".repeat(200000)}b`);
	collectCommand({ mode: "merge", command: `x {blobs_dir} {browser_extra}${" ".repeat(200000)}y`, pm: "npm", browsers: "[]" });
	// Guards the new escape loop (an unclosed quote over a long run of backslashes).
	runsThroughNpm(`A="${"\\".repeat(400000)}`);
	runsThroughNpm(`A=" ${"A=' ".repeat(200000)}npm`);
	lastCommand(`${"'a';".repeat(200000)}`);
	runCommand({ command: `npm test${" x".repeat(200000)}`, pm: "npm", index: 1, total: 2 });
	runCommand({ command: `x ${"\\".repeat(400000)}`, pm: "npm", index: 1, total: 2 });
	eq("runsThroughNpm stays fast on long assignment runs", Date.now() - started < 1000, true);
}

console.log("browserExtra");
eq("no legs, no flags", browserExtra("[]"), "");
eq("empty is no legs", browserExtra(""), "");
eq(
	"one flag per leg",
	browserExtra('["chromium","firefox"]'),
	"--extra coverage-browser-chromium/coverage-final.json --extra coverage-browser-firefox/coverage-final.json"
);
throws("a malformed list is refused", () => browserExtra("chromium"), /JSON list/);
eq(
	"a leg whose folder didn't arrive is left out",
	browserExtra('["chromium","firefox"]', (f) => f === "coverage-browser-chromium"),
	"--extra coverage-browser-chromium/coverage-final.json"
);
eq(
	"{browser_extra} with no leg folders on disk is empty",
	collectCommand({
		mode: "merge",
		command: "npx --no vitest-runner merge {blobs_dir} {browser_extra}",
		pm: "npm",
		browsers: '["webkit"]',
		exists: () => false
	}),
	"npx --no vitest-runner merge shard-blobs"
);
throws("a name with a space is refused", () => browserExtra('["a b"]'), /JSON list/);

eq(
	"a leg whose folder arrived keeps its flag even without the map, so the merge fails loudly",
	browserExtra('["chromium"]', (f) => f === "coverage-browser-chromium"),
	"--extra coverage-browser-chromium/coverage-final.json"
);
{
	const asked = [];
	browserExtra('["webkit"]', (f) => (asked.push(f), true));
	eq("the exists check is asked about folders, not maps", asked, ["coverage-browser-webkit"]);
}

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
eq(
	"{browser_extra} expands to the legs that ran",
	collectCommand({ mode: "merge", command: "npx vitest-runner merge {blobs_dir} {browser_extra}", pm: "npm", browsers: '["webkit"]' }),
	"npx vitest-runner merge shard-blobs --extra coverage-browser-webkit/coverage-final.json"
);
eq(
	"{browser_extra} is empty when the legs were skipped",
	collectCommand({ mode: "merge", command: "npx vitest-runner merge {blobs_dir} {browser_extra}", pm: "npm", browsers: "[]" }),
	"npx vitest-runner merge shard-blobs"
);
eq(
	"{BROWSER_EXTRA} in any case is filled in",
	collectCommand({ mode: "merge", command: "npx --no vitest-runner merge {blobs_dir} {BROWSER_EXTRA}", pm: "npm", browsers: '["webkit"]' }),
	"npx --no vitest-runner merge shard-blobs --extra coverage-browser-webkit/coverage-final.json"
);
eq(
	"npx --no on pnpm runs the installed runner",
	collectCommand({ mode: "merge", command: "npx --no vitest-runner merge {blobs_dir}", pm: "pnpm" }),
	"pnpm exec vitest-runner merge shard-blobs"
);
throws("an unknown mode is refused", () => collectCommand({ mode: "run", pm: "npm" }), /check or merge/);

if (failures) {
	console.error(`\n${failures} failed`);
	process.exit(1);
}
console.log("\nall passed");
