#!/usr/bin/env node
/**
 * @fileoverview Tests for the ci-status-owner action's decision.
 * Run via `npm test` from the repo root.
 */

import { decide, isBumpCommit, isPermanentError, parsePrefixes, pollPushRun, pushRunFor, workflowPathFromRef } from "./action.mjs";

let failures = 0;
function eq(actual, expected, label) {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (ok) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}`);
		console.error(`     expected: ${JSON.stringify(expected)}`);
		console.error(`     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

const SHA = "f8be6af2" + "0".repeat(32);
const prefixes = parsePrefixes("chore: bump version");
const pr = (head, fork = false) => ({ pull_request: { head: { ref: head, sha: SHA, repo: { fork } } } });
const msg = (m) => async () => m;
const boom = async () => {
	throw new Error("GitHub API 500");
};
const never = async () => {
	throw new Error("should not read the commit");
};

console.log("parsePrefixes / isBumpCommit:");
eq(parsePrefixes(" chore: bump version , release: ,"), ["chore: bump version", "release:"], "trims and drops empties");
eq(isBumpCommit("chore: bump version to 1.2.3\n\nbody", prefixes), true, "bump commit matches");
eq(isBumpCommit("Merge pull request #947 from x/y", prefixes), false, "merge commit doesn't");
eq(isBumpCommit("feat: chore: bump version", prefixes), false, "prefix must lead");

console.log("decide:");
const owns = async (args) => (await decide({ prefixes, readMessage: never, ...args })).owns;
eq(await owns({ eventName: "push", event: {} }), true, "push owns");
eq(await owns({ eventName: "workflow_dispatch", event: {} }), true, "workflow_dispatch owns");
eq(await owns({ eventName: "pull_request", event: pr("feat/x", true) }), true, "fork PR owns");
eq(await owns({ eventName: "pull_request", event: pr("next", true) }), true, "fork PR named next owns without a lookup");
eq(await owns({ eventName: "pull_request", event: pr("feat/x") }), false, "in-repo feature PR doesn't own");
eq(
	await owns({ eventName: "pull_request", event: pr("next"), readMessage: msg("chore: bump version to 3.13.0") }),
	true,
	"release PR at a bump commit owns"
);
eq(
	await owns({ eventName: "pull_request", event: pr("hotfixes"), readMessage: msg("chore: bump version to 3.12.4") }),
	true,
	"hotfix release PR at a bump commit owns"
);
eq(
	await owns({ eventName: "pull_request", event: pr("next"), readMessage: msg("feat(api): x (#947)\n\nMerge body") }),
	false,
	"release PR at a feature merge doesn't own (the #531 case)"
);
eq(
	await owns({ eventName: "pull_request", event: pr("next"), readMessage: msg("Merge branch 'master' into next") }),
	false,
	"release PR at the base→next sync merge doesn't own"
);
const intoMain = pr("next");
intoMain.pull_request.base = { ref: "main" };
eq(
	await owns({ eventName: "pull_request", event: intoMain, readMessage: msg("chore: bump version to 3.13.0") }),
	true,
	"release PR into main at a bump commit owns"
);
let r = await decide({ eventName: "pull_request", event: pr("next"), prefixes, readMessage: boom });
eq([r.owns, r.warn], [true, true], "lookup failure fails safe: owns, with a warning");
r = await decide({
	eventName: "pull_request",
	event: { pull_request: { head: { ref: "next", repo: { fork: false } } } },
	prefixes,
	readMessage: never
});
eq([r.owns, r.warn], [true, true], "missing head SHA fails safe");

console.log("lost push event (a push run never fired for the release PR's head):");
const asked = [];
const pushRun = (found) => async (sha, branch) => (asked.push([sha, branch]), found);
r = await decide({
	eventName: "pull_request",
	event: pr("next"),
	prefixes,
	readMessage: msg("docs: notes (#101)"),
	hasPushRun: pushRun(true)
});
eq(r.owns, false, "release PR head with a push run: the push run reports the check");
eq(asked, [[SHA, "next"]], "the push-run lookup is asked about the PR's head SHA and branch");
r = await decide({
	eventName: "pull_request",
	event: pr("next"),
	prefixes,
	readMessage: msg("docs: notes (#101)"),
	hasPushRun: pushRun(false)
});
eq(r.owns, true, "release PR head with no push run: this run owns the check");
eq(/no push run/.test(r.reason), true, "the reason says the push run is missing");
r = await decide({
	eventName: "pull_request",
	event: pr("hotfixes"),
	prefixes,
	readMessage: msg("fix: y (#12)"),
	hasPushRun: pushRun(false)
});
eq(r.owns, true, "hotfix release PR head with no push run owns too");
r = await decide({ eventName: "pull_request", event: pr("next"), prefixes, readMessage: msg("docs: notes (#101)"), hasPushRun: boom });
eq([r.owns, r.warn], [true, true], "a failed push-run lookup fails safe: owns, with a warning");
const denied = async () => {
	throw new Error("GET /actions/runs?head_sha=x&event=push -> 403: Resource not accessible by integration");
};
r = await decide({ eventName: "pull_request", event: pr("next"), prefixes, readMessage: msg("docs: notes (#101)"), hasPushRun: denied });
eq(
	[r.owns, r.warn, /actions: read/.test(r.reason)],
	[true, true, true],
	"a token that can't read runs owns, and says to grant actions: read"
);
r = await decide({
	eventName: "pull_request",
	event: pr("next"),
	prefixes,
	readMessage: msg("chore: bump version to 1.1.4"),
	hasPushRun: never
});
eq([r.owns, r.warn], [true, undefined], "a bump head owns without looking for a push run");
r = await decide({ eventName: "pull_request", event: pr("feat/x"), prefixes, readMessage: never, hasPushRun: never });
eq(r.owns, false, "a feature PR never looks for a push run");
r = await decide({ eventName: "push", event: {}, prefixes, readMessage: never, hasPushRun: never });
eq([r.owns, r.warn], [true, undefined], "a push run never looks for another push run");

console.log("workflowPathFromRef / pushRunFor:");
eq(
	workflowPathFromRef("CLDMV/sizeofvar/.github/workflows/ci.yml@refs/pull/98/merge"),
	".github/workflows/ci.yml",
	"path from GITHUB_WORKFLOW_REF"
);
eq(workflowPathFromRef(""), "", "no ref, no path");
eq(workflowPathFromRef("garbage"), "", "unparsable ref, no path");
const runs = [
	{ event: "workflow_dispatch", head_sha: SHA, path: ".github/workflows/ci.yml" },
	{ event: "pull_request", head_sha: SHA, path: ".github/workflows/ci.yml" },
	{ event: "push", head_sha: SHA, path: ".github/workflows/next-release.yml" }
];
eq(pushRunFor(runs, SHA, ".github/workflows/ci.yml"), false, "dispatch, pull_request and other workflows' push runs don't count");
eq(
	pushRunFor([...runs, { event: "push", head_sha: SHA, path: ".github/workflows/ci.yml" }], SHA, ".github/workflows/ci.yml"),
	true,
	"this workflow's push run counts"
);
eq(
	pushRunFor([{ event: "push", head_sha: "f".repeat(40), path: ".github/workflows/ci.yml" }], SHA, ".github/workflows/ci.yml"),
	false,
	"a push run on another SHA doesn't count"
);
eq(
	pushRunFor([{ event: "push", head_sha: SHA, path: ".github/workflows/next-release.yml" }], SHA, ""),
	true,
	"with no workflow path, any push run on the SHA counts"
);

eq(
	pushRunFor(
		[{ event: "push", head_sha: SHA, path: ".github/workflows/ci.yml", head_branch: "feat/x" }],
		SHA,
		".github/workflows/ci.yml",
		"next"
	),
	false,
	"a push run on another branch at the same SHA doesn't count"
);
eq(
	pushRunFor(
		[{ event: "push", head_sha: SHA, path: ".github/workflows/ci.yml", head_branch: "next" }],
		SHA,
		".github/workflows/ci.yml",
		"next"
	),
	true,
	"a push run on the PR's head branch counts"
);

console.log("isPermanentError:");
eq(isPermanentError(new Error("GET /x -> 403: Resource not accessible by integration")), true, "a permission 403 is permanent");
eq(isPermanentError(new Error("GET /x -> 404: Not Found")), true, "a 404 is permanent");
eq(isPermanentError(new Error("GET /x -> 403: You have exceeded a secondary rate limit")), false, "a rate-limit 403 isn't");
eq(isPermanentError(new Error("GET /x -> 429: Too Many Requests")), false, "a 429 isn't");
eq(isPermanentError(new Error("GET /x -> 502: Bad Gateway")), false, "a 5xx isn't");
eq(isPermanentError(new Error("fetch failed")), false, "a network error isn't");

console.log("pollPushRun:");
let listed = 0;
let slept = [];
const sleep = async (ms) => void slept.push(ms);
eq(await pollPushRun({ list: async () => (++listed, true), sleep, attempts: 4, interval: 15000 }), true, "found on the first look");
eq([listed, slept.length], [1, 0], "no waiting once found");
listed = 0;
slept = [];
let seq = [false, false, true];
eq(await pollPushRun({ list: async () => seq[listed++], sleep, attempts: 4, interval: 15000 }), true, "found on the third look");
eq([listed, slept], [3, [15000, 15000]], "waits between looks");
listed = 0;
slept = [];
eq(await pollPushRun({ list: async () => (++listed, false), sleep, attempts: 4, interval: 15000 }), false, "never found");
eq([listed, slept.length], [4, 3], "four looks, no wait after the last");
listed = 0;
slept = [];
seq = [new Error("502"), false, false, false];
const flaky = async () => {
	const step = seq[listed++];
	if (step instanceof Error) throw step;
	return step;
};
eq(await pollPushRun({ list: flaky, sleep, attempts: 4, interval: 15000 }), false, "a failed look is retried; an answered 'none' stands");
eq([listed, slept], [4, [15000, 15000, 15000]], "all four looks happen after a failed first look");
listed = 0;
seq = [new Error("502"), true];
eq(await pollPushRun({ list: flaky, sleep, attempts: 4, interval: 15000 }), true, "a failed look then a hit finds it");
listed = 0;
let threw = "";
try {
	await pollPushRun({ list: async () => Promise.reject(new Error(`e${++listed}`)), sleep, attempts: 4, interval: 15000 });
} catch (error) {
	threw = error.message;
}
eq([threw, listed], ["e4", 4], "every look failing throws the last error");
listed = 0;
slept = [];
threw = "";
try {
	await pollPushRun({
		list: async () => (++listed, Promise.reject(new Error("GET /actions/runs -> 403: Resource not accessible by integration"))),
		sleep,
		attempts: 4,
		interval: 15000
	});
} catch (error) {
	threw = error.message;
}
eq([/403/.test(threw), listed, slept.length], [true, 1, 0], "a permission 403 stops after one look, with no waiting");
r = await decide({
	eventName: "pull_request",
	event: pr("next"),
	prefixes,
	readMessage: msg("docs: notes (#101)"),
	hasPushRun: async () => {
		throw new Error("GET /actions/runs -> 403: You have exceeded a secondary rate limit");
	}
});
eq([r.owns, /actions: read/.test(r.reason)], [true, false], "a rate-limit 403 owns without advising actions: read");

if (failures) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll ci-status-owner tests passed.");
