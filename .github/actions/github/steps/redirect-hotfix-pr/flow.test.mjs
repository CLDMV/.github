/**
 * @fileoverview End-to-end flow tests for redirect-hotfix-pr's commit gate,
 * with a stubbed GitHub API and a local bare remote reached through
 * url.insteadOf: a failing gate redirects nothing (no replacement PR, no
 * cherry-pick, no approval, one gate comment), a passing gate cherry-picks
 * exactly the checked commits and pins the replacement-PR approval to the
 * pushed head (commit_id). Run: `node flow.test.mjs`.
 * @module @cldmv/.github.github.steps.redirect-hotfix-pr.flow-test
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { main } from "./action.mjs";
import { COMMENT_SENTINEL } from "./action.mjs";
import { COMMIT_GATE_SENTINEL } from "../../jobs/dependabot-auto-merge/_impl.mjs";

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

const OWNER = "o";
const REPO = "r";
const TOKEN = "t";

const depCommit = (sha, author = "dependabot[bot]", committer = "web-flow", verified = true) => ({
	sha,
	author: author ? { login: author } : null,
	committer: committer ? { login: committer } : null,
	commit: { verification: { verified } }
});

/** Build the local git landscape: a bare remote with `hotfixes` and the PR's commit chain. */
function makeLandscape(W) {
	const bare = join(W, "remote.git");
	execFileSync("git", ["init", "-q", "--bare", "-b", "master", bare], { env: gitEnv(W), cwd: W });
	// Seed `hotfixes`.
	const seed = join(W, "seed");
	execFileSync("git", ["init", "-q", "-b", "master", seed], { env: gitEnv(W), cwd: W });
	writeFileSync(join(seed, "seed.txt"), "seed\n");
	commitAll(seed, W, "seed");
	execFileSync("git", ["-C", seed, "branch", "hotfixes"], { env: gitEnv(W) });
	execFileSync("git", ["-C", seed, "push", "-q", bare, "hotfixes"], { env: gitEnv(W) });
	// The PR's two-commit chain, pushed as refs/pull/1/head.
	execFileSync("git", ["-C", seed, "checkout", "-q", "-b", "prchain"], { env: gitEnv(W) });
	writeFileSync(join(seed, "dep-1.txt"), "one\n");
	commitAll(seed, W, "deps: bump x from 1.0.0 to 1.5.0");
	const sha1 = execFileSync("git", ["-C", seed, "rev-parse", "HEAD"], { encoding: "utf8", env: gitEnv(W) }).trim();
	writeFileSync(join(seed, "dep-2.txt"), "two\n");
	commitAll(seed, W, "deps: bump x from 1.5.0 to 2.0.0");
	const sha2 = execFileSync("git", ["-C", seed, "rev-parse", "HEAD"], { encoding: "utf8", env: gitEnv(W) }).trim();
	execFileSync("git", ["-C", seed, "push", "-q", bare, `prchain:refs/pull/1/head`], { env: gitEnv(W) });
	return { bare, sha1, sha2 };
}

function gitEnv(home) {
	return {
		...process.env,
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@x",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@x",
		GIT_CONFIG_NOSYSTEM: "1",
		HOME: home
	};
}

function commitAll(dir, home, message) {
	execFileSync("git", ["-C", dir, "add", "-A"], { env: gitEnv(home), cwd: home });
	execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { env: gitEnv(home), cwd: home });
}

let calls = [];
let respond = () => {
	throw new Error("no responder configured");
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
	const method = init.method || "GET";
	const body = init.body ? JSON.parse(init.body) : null;
	calls.push({ method, url: String(url), body });
	return respond({ method, url: String(url), body });
};
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const api = (path) => `https://api.github.com/repos/${OWNER}/${REPO}${path}`;

const rules = [
	{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } },
	{ type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } }
];

/** Run main() against the landscape with a per-test responder; returns the recorded GITHUB_OUTPUT. */
async function runMain(W, bare, responder, outputName) {
	calls = [];
	respond = responder;
	const work = join(W, `work-${outputName}`);
	mkdirSync(work, { recursive: true });
	execFileSync("git", ["init", "-q", "-b", "master", work], { env: gitEnv(W), cwd: W });
	execFileSync("git", ["-C", work, "remote", "add", "origin", bare], { env: gitEnv(W), cwd: W });
	const outputFile = join(W, `out-${outputName}`);
	writeFileSync(outputFile, "");
	const eventFile = join(W, `event-${outputName}`);
	writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 1 } }));
	// main() reads process.env directly and runs its git commands in the
	// process cwd, so the environment is set here (and restored in the finally
	// below) and the cwd moves into the temp checkout for the duration.
	const envBackup = { ...process.env };
	const cwdBackup = process.cwd();
	process.chdir(work);
	eq(process.cwd().startsWith(W + "/"), true, "the test's git work runs inside its own temp directory");
	process.env.GITHUB_REPOSITORY = `${OWNER}/${REPO}`;
	process.env.GITHUB_TOKEN = TOKEN;
	process.env.GITHUB_OUTPUT = outputFile;
	process.env.GITHUB_STEP_SUMMARY = join(W, `summary-${outputName}`);
	process.env.GITHUB_EVENT_PATH = eventFile;
	process.env["INPUT_PR-NUMBER"] = "1";
	process.env["INPUT_TARGET-BASE"] = "hotfixes";
	// The per-command git auth token matches the insteadOf rewrite below.
	process.env.GIT_CONFIG_GLOBAL = join(W, "gitconfig");
	process.env.HOME = W;
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	writeFileSync(
		process.env.GIT_CONFIG_GLOBAL,
		[
			"[user]",
			"\tname = test",
			"\temail = t@x",
			"\tsigningkey = keyid",
			"[commit]",
			"\tgpgsign = true",
			"[gpg]",
			`\tprogram = ${join(W, "fakegpg")}`,
			`[url "${bare}"]`,
			"\tinsteadOf = https://x-access-token:t@github.com/o/r.git"
		].join("\n")
	);
	// A stub gpg: signing emits SIG_CREATED; verification (git runs it with
	// --verify, status on fd 1 for verify) reports GOODSIG/VALIDSIG so the
	// commit's %G? reads U — a good signature without a trust path.
	writeFileSync(
		join(W, "fakegpg"),
		[
			"#!/bin/sh",
			'for arg in "$@"; do',
			'\tcase "$arg" in',
			"\t\t--verify)",
			'\t\t\techo "[GNUPG:] GOODSIG keyid Test Signature" 1>&2',
			'\t\t\techo "[GNUPG:] GOODSIG keyid Test Signature"',
			'\t\t\techo "[GNUPG:] VALIDSIG keyid 2026-12-04 1700000000 0 0 1 0 00 keyid" 1>&2',
			'\t\t\techo "[GNUPG:] VALIDSIG keyid 2026-12-04 1700000000 0 0 1 0 00 keyid"',
			"\t\t\texit 0",
			"\t\t;;",
			"\tesac",
			"done",
			"cat >/dev/null",
			'echo "[GNUPG:] SIG_CREATED D 1 8 00 0 0" 1>&2',
			'printf -- "-----BEGIN PGP SIGNATURE-----\\nfake\\n-----END PGP SIGNATURE-----\\n"'
		].join("\n") + "\n"
	);
	chmodSync(join(W, "fakegpg"), 0o755);
	try {
		await main();
	} finally {
		process.chdir(cwdBackup);
		for (const key of Object.keys(envBackup)) process.env[key] = envBackup[key];
		for (const key of [
			"GITHUB_REPOSITORY",
			"GITHUB_TOKEN",
			"GITHUB_OUTPUT",
			"GITHUB_STEP_SUMMARY",
			"GITHUB_EVENT_PATH",
			"INPUT_PR-NUMBER",
			"INPUT_TARGET-BASE",
			"GIT_CONFIG_GLOBAL",
			"HOME",
			"GIT_CONFIG_NOSYSTEM"
		]) {
			delete process.env[key];
		}
	}
	const state = Object.fromEntries(
		readFileSync(outputFile, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
	);
	return { state, work };
}

try {
	const W = mkdtempSync(join(tmpdir(), "redirect-flow-"));
	try {
		const { bare, sha1, sha2 } = makeLandscape(W);
		const prPayload = (headSha) => ({
			number: 1,
			node_id: "PR_1",
			title: "Bump x from 1.0.0 to 1.1.0",
			state: "open",
			head: { ref: "dependabot/npm_and_yarn/x-2.0.0", sha: headSha },
			base: { ref: "master" },
			user: { login: "dependabot[bot]", type: "Bot" },
			body: "Bump x to 2.0.0 to fix GHSA-aaaa-bbbb-cccc.",
			labels: [{ name: "dependencies" }]
		});

		console.log("failing gate: no redirect, no cherry-pick, no approval, one comment:");
		const bad = await runMain(
			W,
			bare,
			({ method, url }) => {
				if (method === "GET" && url === api("/pulls/1")) return json(200, prPayload(sha2));
				if (method === "GET" && url.includes("/pulls/1/commits")) {
					return json(200, [depCommit(sha1), depCommit(sha2, "someone-else")]);
				}
				if (method === "GET" && url.includes("/issues/1/comments")) return json(200, []);
				if (method === "POST" && url.includes("/issues/1/comments")) return json(201, { id: 1 });
				throw new Error(`unexpected ${method} ${url}`);
			},
			"fail"
		);
		eq(bad.state.redirected, "false", "the PR is not redirected");
		eq(bad.state["skip-reason"], "commit-gate-failed", "the outputs name the failing gate");
		eq(
			calls.some(
				(c) =>
					c.method === "POST" &&
					c.url === api("/issues/1/comments") &&
					c.body?.body?.includes(COMMIT_GATE_SENTINEL) &&
					c.body?.body?.includes("someone-else")
			),
			true,
			"one gate comment names the failing account"
		);
		eq(
			calls.some((c) => c.method === "POST" && c.url === api("/pulls")),
			false,
			"no replacement PR was opened"
		);
		eq(
			calls.some((c) => c.method === "PATCH" && c.url === api("/pulls/1")),
			false,
			"the original PR was not closed"
		);
		eq(
			execFileSync("git", ["--git-dir", bare, "for-each-ref", "refs/heads/hotfix-redirect"], { encoding: "utf8" }).trim(),
			"",
			"nothing was cherry-picked or pushed"
		);

		console.log("passing gate: cherry-picks exactly the checked commits, approval pinned to the pushed head:");
		const good = await runMain(
			W,
			bare,
			({ method, url }) => {
				if (method === "GET" && url === api("/pulls/1")) return json(200, prPayload(sha2));
				if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(sha1), depCommit(sha2)]);
				if (method === "GET" && url.includes("/activity?ref=")) {
					// Newest first: the head push, then the branch's creation.
					return json(200, [
						{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: sha2 },
						{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" }, after: sha1 }
					]);
				}
				if (method === "GET" && url.includes("/issues/1/comments")) return json(200, []);
				if (method === "POST" && url.includes("/issues/1/comments")) return json(201, { id: 1 });
				if (method === "POST" && url === api("/pulls"))
					return json(201, { number: 2, node_id: "PR_2", title: "Bump x from 1.0.0 to 1.1.0" });
				if (method === "POST" && url === api("/issues/2/labels")) return json(200, {});
				if (method === "PATCH" && url === api("/pulls/1")) return json(200, {});
				if (method === "GET" && url === api("/rules/branches/hotfixes")) return json(200, rules);
				if (method === "GET" && url === api("/branches/hotfixes/protection")) return json(404, { message: "Not Found" });
				if (method === "POST" && url === api("/pulls/2/reviews")) return json(200, { id: 5 });
				if (url === "https://api.github.com/graphql") {
					return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "x" } } } } });
				}
				throw new Error(`unexpected ${method} ${url}`);
			},
			"good"
		);
		eq(good.state.redirected, "true", "the PR is redirected");
		eq(good.state["replacement-pr"], "2", "the replacement PR is reported");
		const pushedTip = execFileSync("git", ["--git-dir", bare, "rev-parse", "refs/heads/hotfix-redirect/pr-1"], { encoding: "utf8" }).trim();
		eq(Boolean(pushedTip), true, "the replacement branch was pushed");
		const pushedCount = Number(
			execFileSync("git", ["--git-dir", bare, "rev-list", "--count", `refs/heads/hotfixes..refs/heads/hotfix-redirect/pr-1`], {
				encoding: "utf8"
			}).trim()
		);
		eq(pushedCount, 2, "exactly the two checked commits were cherry-picked");
		const review = calls.find((c) => c.method === "POST" && c.url === api("/pulls/2/reviews"));
		eq(review?.body?.commit_id, pushedTip, "the replacement-PR approval is pinned to the pushed head");
		eq(
			calls.some((c) => c.method === "POST" && c.url === api("/issues/1/comments") && c.body?.body?.includes(COMMENT_SENTINEL)),
			true,
			"the original PR gets the superseded comment"
		);
		eq(
			calls.some((c) => c.method === "PATCH" && c.url === api("/pulls/1") && c.body?.state === "closed"),
			true,
			"the original PR is closed"
		);
		eq(
			calls.some((c) => c.method === "POST" && c.url === api("/issues/1/comments") && c.body?.body?.includes(COMMIT_GATE_SENTINEL)),
			false,
			"no gate comment on a passing gate"
		);

		// A grouped security update: the versions are in its commit messages.
		const groupTitle = "Bump the npm_and_yarn group across 1 directory with 1 update";
		const groupCommit = (sha, name, from, to) => {
			const commit = depCommit(sha);
			commit.commit.message = `${groupTitle}\n\nUpdates \`${name}\` from ${from} to ${to}\n\n---\nupdated-dependencies:\n- dependency-name: ${name}\n  dependency-version: ${to}\n  dependency-type: indirect\n  dependency-group: npm_and_yarn\n...\n`;
			return commit;
		};
		for (const [label, to, approved] of [
			["patch and minor", "3.1.9", true],
			["one major", "4.0.0", false]
		]) {
			console.log(`grouped security update, ${label}:`);
			execFileSync("git", ["--git-dir", bare, "update-ref", "-d", "refs/heads/hotfix-redirect/pr-1"]);
			const grouped = await runMain(
				W,
				bare,
				({ method, url }) => {
					if (method === "GET" && url === api("/pulls/1")) return json(200, { ...prPayload(sha2), title: groupTitle });
					if (method === "GET" && url.includes("/pulls/1/commits"))
						return json(200, [groupCommit(sha1, "qs", "6.15.1", "6.16.1"), groupCommit(sha2, "fast-uri", "3.1.2", to)]);
					if (method === "GET" && url.includes("/activity?ref="))
						return json(200, [{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" }, after: sha2 }]);
					if (method === "GET" && url.includes("/issues/1/comments")) return json(200, []);
					if (method === "POST" && url.includes("/issues/1/comments")) return json(201, { id: 1 });
					if (method === "POST" && url === api("/pulls")) return json(201, { number: 2, node_id: "PR_2", title: groupTitle });
					if (method === "POST" && url === api("/issues/2/labels")) return json(200, {});
					if (method === "PATCH" && url === api("/pulls/1")) return json(200, {});
					if (method === "GET" && url === api("/rules/branches/hotfixes")) return json(200, rules);
					if (method === "POST" && url === api("/pulls/2/reviews")) return json(200, { id: 5 });
					if (url === "https://api.github.com/graphql")
						return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "x" } } } } });
					throw new Error(`unexpected ${method} ${url}`);
				},
				`group-${to}`
			);
			eq(grouped.state["replacement-pr"], "2", "the replacement PR is opened");
			eq(
				calls.some((c) => c.method === "POST" && c.url === api("/pulls/2/reviews")),
				approved,
				approved ? "and approved" : "and left for a person"
			);
		}

		console.log("incomplete check: the run fails with a red X, no comment:");
		calls = [];
		let threw = "";
		try {
			await runMain(
				W,
				bare,
				({ method, url }) => {
					if (method === "GET" && url === api("/pulls/1"))
						return json(200, { ...prPayload(sha2), head: { ref: "dependabot/npm_and_yarn/x-2.0.0", sha: "e".repeat(40) } });
					if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(sha1), depCommit(sha2)]);
					throw new Error(`unexpected ${method} ${url}`);
				},
				"moved"
			);
		} catch (error) {
			threw = error.message;
		}
		eq(threw.includes("the head moved while checking"), true, "a moved head fails the run loudly");
		eq(
			calls.some((c) => c.method === "POST" && c.url.includes("/issues/1/comments")),
			false,
			"an incomplete check posts no comment"
		);
		eq(
			readFileSync(join(W, "out-moved"), "utf8").includes("skip-reason=commit-check-incomplete"),
			true,
			"the outputs name the incomplete check"
		);
	} finally {
		rmSync(W, { recursive: true, force: true });
	}
} finally {
	globalThis.fetch = realFetch;
}

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll redirect-hotfix-pr flow tests passed");
