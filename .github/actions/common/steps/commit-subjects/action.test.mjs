#!/usr/bin/env node
/**
 * @fileoverview Tests for the commit-subjects action: the subject check itself,
 * branch routing, and the action run end to end as a subprocess (as the
 * Actions runner invokes it) with `fetch` replaced by a preloaded mock.
 * Run via `npm test` from the repo root.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isConventionalSubject, resolvePrBase, isUncheckedBranch, newBranchBase, findBadSubjects, tableCell } from "./action.mjs";

const actionPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "action.mjs");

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

console.log("isConventionalSubject — accepted:");
for (const s of [
	"feat: add x",
	"fix(release-pr): keep hand-edited titles",
	"feat!: drop node 20",
	"refactor(core)!: rename option",
	"chore: bump version to 1.2.3",
	"chore(deps): bump vitest from 4 to 5",
	"build(deps-dev): bump eslint",
	"deps: update fix-headers",
	"release: v4.41.1 - keep hand-edited release titles",
	"revert: feat: add x",
	"docs: v4.41.1 changelog",
	"feature: legacy alias",
	"perf: cache the lookup",
	"test: cover the 404 path",
	"ci: pin node",
	"style: format"
]) {
	eq(isConventionalSubject(s), true, s);
}

console.log("isConventionalSubject — rejected:");
for (const s of [
	"agent add: register the bridge",
	"connect test: retry",
	"smoke: run it",
	"bridge: wire the socket",
	"Feat: capitalised type",
	"feat:no space",
	"feat: ",
	"feat(): empty scope",
	"feat (core): space before scope",
	'Revert "feat: add x"',
	"fixup! feat: add x",
	"Initial plan",
	"wip",
	""
]) {
	eq(isConventionalSubject(s), false, JSON.stringify(s));
}

console.log("isUncheckedBranch / newBranchBase:");
for (const b of ["master", "main", "badges", "gh-pages", "dependabot/npm_and_yarn/x", ""])
	eq(isUncheckedBranch(b), true, `${b || "(empty)"} → unchecked`);
for (const b of ["next", "hotfixes", "dev", "copilot/fix-1", "wip/x", "feat/x"]) eq(isUncheckedBranch(b), false, `${b} → checked`);
eq(isUncheckedBranch("trunk", "trunk"), true, "default branch → unchecked");
eq(newBranchBase("copilot/fix-1"), "next", "new copilot branch → compare against next");
eq(newBranchBase("wip/x"), "next", "new wip branch → compare against next");
for (const b of ["dev", "next", "hotfixes"]) eq(newBranchBase(b), null, `new ${b} → skipped`);

console.log("resolvePrBase:");
eq(resolvePrBase("feat/x"), "next", "feat/* → next");
eq(resolvePrBase("docs/v1-notes"), "next", "docs/* → next");
eq(resolvePrBase("hotfix/1.2.3"), "hotfixes", "hotfix/* → hotfixes");
eq(resolvePrBase("next"), null, "next itself → no PR base");
eq(resolvePrBase("master"), null, "master → no PR base");
eq(resolvePrBase("dependabot/npm_and_yarn/x"), null, "dependabot/* → no PR base");
eq(resolvePrBase("copilot/fix-1"), null, "copilot/* → no PR base");
eq(resolvePrBase("dev"), null, "dev → no PR base");

console.log("findBadSubjects:");
const commit = (sha, message, parents = 1) => ({ sha, commit: { message }, parents: Array.from({ length: parents }, () => ({})) });
let res = findBadSubjects([
	commit("a".repeat(40), "feat: good\n\nbody"),
	commit("b".repeat(40), "agent add: bad"),
	commit("c".repeat(40), "Merge branch 'next' into feat/x", 2),
	commit("d".repeat(40), "smoke: bad too\n\nfeat: in the body doesn't count")
]);
eq(
	res.bad.map((b) => b.subject),
	["agent add: bad", "smoke: bad too"],
	"bad subjects listed, body lines ignored"
);
eq(res.checked, 3, "merge commit not counted as checked");
eq(res.merges, 1, "merge commit exempt");

console.log("tableCell:");
eq(tableCell("a | b"), "a \\| b", "pipe escaped");
eq(tableCell("a\\|b"), "a\\\\\\|b", "backslash escaped before the pipe");
eq(tableCell("`x` *y* _z_ <b> [l]"), "\\`x\\` \\*y\\* \\_z\\_ \\<b\\> \\[l\\]", "markdown punctuation escaped");

// ---- subprocess runs -------------------------------------------------------

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "commit-subjects-test-"));
const mockPath = path.join(scratch, "mock-fetch.mjs");
fs.writeFileSync(
	mockPath,
	`const routes = JSON.parse(process.env.MOCK_ROUTES || "{}");
globalThis.fetch = async (url) => {
	for (const [needle, { status, body }] of Object.entries(routes)) {
		if (String(url).includes(needle)) {
			return new Response(typeof body === "string" ? body : JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" }
			});
		}
	}
	return new Response("unmocked " + url, { status: 599 });
};
`
);

const AFTER = "392bff48aeddaa490034c8fe40de7a41f6e6739a";

function run({ eventName, event, routes = {} }) {
	const eventFile = path.join(scratch, "event.json");
	const outFile = path.join(scratch, "output.txt");
	const summaryFile = path.join(scratch, "summary.md");
	fs.writeFileSync(eventFile, JSON.stringify(event));
	fs.rmSync(outFile, { force: true });
	fs.rmSync(summaryFile, { force: true });
	const r = spawnSync(process.execPath, ["--import", pathToFileURL(mockPath).href, actionPath], {
		encoding: "utf8",
		env: {
			...process.env,
			"INPUT_GITHUB-TOKEN": "test-token",
			GITHUB_REPOSITORY: "CLDMV/example",
			GITHUB_EVENT_NAME: eventName,
			GITHUB_EVENT_PATH: eventFile,
			GITHUB_OUTPUT: outFile,
			GITHUB_STEP_SUMMARY: summaryFile,
			GITHUB_SHA: AFTER,
			GITHUB_REF: "",
			MOCK_ROUTES: JSON.stringify(routes)
		}
	});
	const out = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
	const m = out.match(/^ok=(.*)$/m);
	const lines = `${r.stdout}\n${r.stderr}`.split("\n");
	return {
		status: r.status,
		ok: m ? m[1] : undefined,
		errors: lines.filter((l) => l.startsWith("::error")),
		warnings: lines.filter((l) => l.startsWith("::warning")),
		summary: fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, "utf8") : ""
	};
}

const pushTo = (branch) => ({ ref: `refs/heads/${branch}`, after: AFTER });
const compareRoute = `/compare/next...${AFTER}`;

try {
	console.log("push to a feature branch:");
	let r = run({
		eventName: "push",
		event: pushTo("feat/x"),
		routes: {
			[compareRoute]: {
				status: 200,
				body: { total_commits: 2, commits: [commit("a".repeat(40), "feat: x"), commit("c".repeat(40), "Merge next", 2)] }
			}
		}
	});
	eq(r.status, 0, "clean range exits 0");
	eq(r.ok, "true", "ok=true");

	r = run({
		eventName: "push",
		event: pushTo("fix/y"),
		routes: {
			[compareRoute]: {
				status: 200,
				body: { total_commits: 2, commits: [commit("a".repeat(40), "fix: y"), commit("b".repeat(40), "agent add: z")] }
			}
		}
	});
	eq(r.status, 1, "bad subject exits 1");
	eq(r.ok, "false", "ok=false");
	eq(r.errors, ["::error title=Non-conventional commit subject::bbbbbbb agent add: z"], "error names the SHA and subject");
	eq(r.summary.includes("| `bbbbbbb` | agent add: z |"), true, "step summary lists it");

	r = run({
		eventName: "push",
		event: pushTo("hotfix/1.2.3"),
		routes: { [`/compare/hotfixes...${AFTER}`]: { status: 200, body: { total_commits: 1, commits: [commit("a".repeat(40), "smoke: z")] } } }
	});
	eq(r.ok, "false", "hotfix/* is checked against hotfixes");

	r = run({ eventName: "push", event: pushTo("next") });
	eq([r.status, r.ok], [0, ""], "push creating next → not checked");

	console.log("push to dev:");
	const BEFORE = "1".repeat(40);
	const devPush = { ref: "refs/heads/dev", before: BEFORE, after: AFTER };
	const devRoute = `/compare/${BEFORE}...${AFTER}`;
	r = run({
		eventName: "push",
		event: devPush,
		routes: { [devRoute]: { status: 200, body: { status: "ahead", total_commits: 1, commits: [commit("a".repeat(40), "feat: x")] } } }
	});
	eq([r.status, r.ok], [0, "true"], "dev push with clean subjects passes");

	r = run({
		eventName: "push",
		event: devPush,
		routes: {
			[devRoute]: {
				status: 200,
				body: { status: "ahead", total_commits: 2, commits: [commit("a".repeat(40), "feat: x"), commit("b".repeat(40), "agent add: z")] }
			}
		}
	});
	eq([r.status, r.ok], [1, "false"], "dev push with a bad subject fails");

	r = run({ eventName: "push", event: { ...devPush, before: "0".repeat(40) } });
	eq([r.status, r.ok, r.warnings.length], [0, "", 0], "new dev branch → not checked");

	r = run({
		eventName: "push",
		event: devPush,
		routes: {
			[devRoute]: { status: 200, body: { status: "diverged", total_commits: 1, commits: [commit("b".repeat(40), "agent add: z")] } }
		}
	});
	eq([r.status, r.ok, r.warnings.length], [0, "", 1], "force-pushed dev → not checked, with a warning");

	r = run({ eventName: "push", event: devPush, routes: { [devRoute]: { status: 404, body: { message: "Not Found" } } } });
	eq([r.status, r.ok, r.warnings.length], [0, "", 1], "dev compare failure → warning, exit 0");

	console.log("push to next / hotfixes / copilot / wip:");
	const nextRoute = `/compare/${BEFORE}...${AFTER}`;
	const unreleasedRoute = `/compare/master...${AFTER}`;
	r = run({
		eventName: "push",
		event: { ref: "refs/heads/next", before: BEFORE, after: AFTER },
		routes: {
			[unreleasedRoute]: { status: 200, body: { status: "ahead", total_commits: 1, commits: [commit("b".repeat(40), "address review")] } }
		}
	});
	eq([r.status, r.ok], [1, "false"], "direct commit to next with a bad subject fails");

	r = run({
		eventName: "push",
		event: { ref: "refs/heads/next", before: BEFORE, after: AFTER },
		routes: {
			[unreleasedRoute]: {
				status: 200,
				body: {
					status: "ahead",
					total_commits: 2,
					commits: [commit("a".repeat(40), "Merge pull request #9", 2), commit("c".repeat(40), "fix: y")]
				}
			}
		}
	});
	eq([r.status, r.ok], [0, "true"], "PR merge into next passes");

	r = run({
		eventName: "push",
		event: { ref: "refs/heads/hotfixes", before: BEFORE, after: AFTER },
		routes: {
			[unreleasedRoute]: { status: 200, body: { status: "ahead", total_commits: 1, commits: [commit("b".repeat(40), "x")] } },
			[nextRoute]: { status: 200, body: { status: "ahead", total_commits: 0, commits: [] } }
		}
	});
	eq([r.status, r.ok], [1, "false"], "hotfixes checks every unreleased commit, not just this push's range (#583)");

	r = run({
		eventName: "push",
		event: { ref: "refs/heads/next", before: BEFORE, after: AFTER, repository: { default_branch: "main" } },
		routes: {
			[`/compare/main...${AFTER}`]: {
				status: 200,
				body: { status: "ahead", total_commits: 1, commits: [commit("a".repeat(40), "fix: y")] }
			}
		}
	});
	eq([r.status, r.ok], [0, "true"], "next compares against the repo's default branch (main)");

	r = run({
		eventName: "push",
		event: { ref: "refs/heads/copilot/fix-thing", before: "0".repeat(40), after: AFTER },
		routes: {
			[compareRoute]: { status: 200, body: { status: "ahead", total_commits: 1, commits: [commit("b".repeat(40), "Initial plan")] } }
		}
	});
	eq([r.status, r.ok], [1, "false"], "new copilot branch is compared against next and fails on Initial plan");

	r = run({
		eventName: "push",
		event: { ref: "refs/heads/wip/idea", before: BEFORE, after: AFTER },
		routes: { [nextRoute]: { status: 200, body: { status: "ahead", total_commits: 1, commits: [commit("a".repeat(40), "chore: wip")] } } }
	});
	eq([r.status, r.ok], [0, "true"], "wip push with a clean subject passes");

	for (const b of ["master", "main", "badges", "gh-pages"]) {
		r = run({ eventName: "push", event: { ref: `refs/heads/${b}`, before: BEFORE, after: AFTER } });
		eq([r.status, r.ok], [0, ""], `push to ${b} → not checked`);
	}
	r = run({ eventName: "push", event: { ref: "refs/heads/trunk", before: BEFORE, after: AFTER, repository: { default_branch: "trunk" } } });
	eq([r.status, r.ok], [0, ""], "push to the default branch → not checked");

	r = run({ eventName: "push", event: pushTo("dependabot/npm_and_yarn/x") });
	eq([r.status, r.ok], [0, ""], "dependabot branch → not checked");

	r = run({
		eventName: "push",
		event: pushTo("feat/x"),
		routes: { [compareRoute]: { status: 404, body: { message: "No common ancestor" } } }
	});
	eq([r.status, r.ok], [0, ""], "compare failure → not checked, exit 0");
	eq(r.warnings.length, 1, "compare failure → warning");

	r = run({
		eventName: "push",
		event: pushTo("feat/x"),
		routes: { [compareRoute]: { status: 200, body: { total_commits: 300, commits: [commit("a".repeat(40), "feat: x")] } } }
	});
	eq([r.status, r.ok, r.warnings.length], [0, "true", 1], "capped compare → checks what it got, with a warning");

	console.log("pull_request:");
	r = run({
		eventName: "pull_request",
		event: { number: 7, pull_request: { number: 7, head: { ref: "feat/x" } } },
		routes: { "/pulls/7/commits": { status: 200, body: [commit("a".repeat(40), "Initial plan")] } }
	});
	eq([r.status, r.ok], [1, "false"], "fork PR with a bad subject fails");

	r = run({
		eventName: "pull_request",
		event: { number: 8, pull_request: { number: 8, head: { ref: "next", repo: { full_name: "CLDMV/example" } }, base: { ref: "master" } } },
		routes: { "/pulls/8/commits": { status: 200, body: [commit("a".repeat(40), "Initial plan")] } }
	});
	eq([r.status, r.ok], [0, ""], "release PR → not checked");

	const own = { repo: { full_name: "CLDMV/example" } };
	const prInto = (base, head = {}) => ({
		eventName: "pull_request",
		event: {
			number: 9,
			repository: { default_branch: "main" },
			pull_request: { number: 9, head: { ref: "next", ...own, ...head }, base: { ref: base, ...own } }
		},
		routes: { "/pulls/9/commits": { status: 200, body: [commit("a".repeat(40), "Initial plan")] } }
	});
	r = run(prInto("main"));
	eq([r.status, r.ok], [0, ""], "next into main, the default branch → not checked");
	r = run(prInto("main", { repo: { full_name: "cldmv/Example" } }));
	eq([r.status, r.ok], [0, ""], "our repo name in another case → not checked");
	const devDefault = prInto("master");
	devDefault.event.repository.default_branch = "dev";
	r = run(devDefault);
	eq([r.status, r.ok], [0, ""], "next into master, where dev is the default → not checked");
	for (const [what, given] of [
		["a fork's next", prInto("main", { repo: { full_name: "someone/example" } })],
		["next of a deleted repo", prInto("main", { repo: null })],
		["next into another branch", prInto("dev")]
	]) {
		r = run(given);
		eq([r.status, r.ok], [1, "false"], `${what} → checked`);
	}

	r = run({ eventName: "workflow_dispatch", event: {} });
	eq([r.status, r.ok], [0, ""], "workflow_dispatch → not checked");

	console.log("commits already on another branch (#870):");
	// Same routing as above, and every requested URL is written to a log.
	const logPath = path.join(scratch, "requests.log");
	fs.writeFileSync(
		mockPath,
		`import fs from "node:fs";
const routes = JSON.parse(process.env.MOCK_ROUTES || "{}");
const print = console.log;
console.log = (...args) => {
	fs.appendFileSync(${JSON.stringify(logPath)}, args.join(" ") + "\\n");
	print(...args);
};
globalThis.fetch = async (url) => {
	fs.appendFileSync(${JSON.stringify(logPath)}, String(url) + "\\n");
	for (const [needle, { status, body, remaining = 5000 }] of Object.entries(routes)) {
		if (String(url).includes(needle)) {
			const headers = { "content-type": "application/json", "x-ratelimit-remaining": String(remaining) };
			return new Response(JSON.stringify(body), { status, headers });
		}
	}
	return new Response("unmocked " + url, { status: 599 });
};
`
	);
	const logged = (given) => {
		fs.rmSync(logPath, { force: true });
		const result = run(given);
		const lines = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").split("\n") : [];
		const requests = lines.filter((l) => l.startsWith("https://"));
		return { ...result, requests, output: lines.filter((l) => !l.startsWith("https://")) };
	};

	const TIP = "2".repeat(40);
	const old = commit("d".repeat(40), "old dev work");
	const mine = commit("b".repeat(40), "agent add: z");
	const fine = commit("a".repeat(40), "feat: x");
	const shortOf = (c) => `::error title=Non-conventional commit subject::${c.sha.slice(0, 7)} ${c.commit.message}`;
	const list = (commits, extra = {}) => ({ status: 200, body: { status: "ahead", total_commits: commits.length, commits, ...extra } });
	const on = (branch, missing) => ({ [`/compare/${branch}...${AFTER}`]: list(missing) });
	// What each branch lacks of the pushed tip. A route given earlier wins.
	const lacking = ({ dev = [], next = [], hotfixes = [], master = [] }) => ({
		...on("dev", dev),
		...on("next", next),
		...on("hotfixes", hotfixes),
		...on("master", master)
	});
	const repository = { default_branch: "master" };
	const newBranch = (branch) => ({ ref: `refs/heads/${branch}`, before: "0".repeat(40), after: AFTER, repository });
	const pushed = (branch, defaultBranch = "master") => ({
		ref: `refs/heads/${branch}`,
		before: TIP,
		after: AFTER,
		repository: { default_branch: defaultBranch }
	});

	// a new branch cut from dev: the range against next still holds dev's old commits
	r = logged({
		eventName: "push",
		event: newBranch("feat/x"),
		routes: { ...on("next", [old, fine]), ...on("dev", [fine]) }
	});
	eq([r.status, r.ok, r.warnings.length], [0, "true", 0], "new branch from dev, old bad subject on dev → passes");
	eq(r.requests.length, 2, "no more branches are asked once nothing bad is left");

	r = logged({
		eventName: "push",
		event: newBranch("feat/x"),
		routes: lacking({ dev: [mine], next: [old, mine], hotfixes: [old, mine], master: [old, mine] })
	});
	eq([r.status, r.errors], [1, [shortOf(mine)]], "the same branch with its own bad subject → only that one is listed");

	// the last listed commit is the PR's head
	const head = commit(AFTER, "feat: x");
	const releaseLike = (repo, missingOnDev) => ({
		eventName: "pull_request",
		event: {
			number: 11,
			repository,
			pull_request: {
				number: 11,
				commits: 2,
				head: { ref: "dev", sha: AFTER, repo: { full_name: repo } },
				base: { ref: "next", repo: { full_name: "CLDMV/example" } }
			}
		},
		routes: {
			"/pulls/11/commits": { status: 200, body: [old, head] },
			...lacking({ dev: missingOnDev, next: [old, head], hotfixes: [old, head], master: [old, head] })
		}
	});
	r = logged(releaseLike("CLDMV/example", []));
	eq([r.status, r.ok], [0, "true"], "PR dev → next from our repo with old bad subjects → passes");
	r = logged(releaseLike("someone/example", [old, head]));
	eq([r.status, r.errors], [1, [shortOf(old)]], "PR from a fork's dev with a bad subject → fails");

	r = logged({
		eventName: "push",
		event: pushed("next"),
		routes: { ...on("master", [old, fine]), ...on("dev", []) }
	});
	eq([r.status, r.ok], [0, "true"], "push to next after the promotion, bad subjects on dev → passes");
	r = logged({
		eventName: "push",
		event: pushed("next"),
		routes: lacking({ dev: [mine], master: [old, mine], hotfixes: [old, mine] })
	});
	eq([r.status, r.errors], [1, [shortOf(mine)]], "bad direct commit on next → fails");
	eq(
		r.requests.some((u) => u.includes("/compare/next...")),
		false,
		"the pushed branch itself doesn't count"
	);

	const devRange = (commits) => ({ [`/compare/${TIP}...${AFTER}`]: list(commits) });
	for (const defaultBranch of ["master", "dev"]) {
		r = logged({
			eventName: "push",
			event: pushed("dev", defaultBranch),
			routes: { ...devRange([mine]), ...on("next", [mine]), ...on("hotfixes", [mine]), ...on("master", [mine]) }
		});
		eq([r.status, r.errors], [1, [shortOf(mine)]], `bad commit pushed to dev, default branch ${defaultBranch} → fails`);
		eq(
			r.requests.some((u) => u.includes("/compare/dev...")),
			false,
			`dev doesn't count for its own push, default branch ${defaultBranch}`
		);
	}
	r = logged({
		eventName: "push",
		event: pushed("dev"),
		routes: { ...devRange([old, fine]), ...on("next", [fine]) }
	});
	eq([r.status, r.ok], [0, "true"], "merging next into dev with an old bad subject on next → passes");

	for (const [branch, missing] of [
		["hotfixes", { dev: [old], next: [old], master: [old] }],
		["master", { dev: [old], next: [old], hotfixes: [old] }]
	]) {
		r = logged({ eventName: "push", event: newBranch("feat/x"), routes: lacking(missing) });
		eq([r.status, r.ok], [0, "true"], `bad commit on ${branch} only → passes`);
	}
	r = logged({
		eventName: "push",
		event: { ...newBranch("feat/x"), repository: { default_branch: "trunk" } },
		routes: { ...on("trunk", []), ...lacking({ dev: [old], next: [old], hotfixes: [old] }) }
	});
	eq([r.status, r.ok], [0, "true"], "bad commit on a default branch with another name → passes");

	const missingDev = { [`/compare/dev...${AFTER}`]: { status: 404, body: { message: "Not Found" } } };
	r = logged({
		eventName: "push",
		event: newBranch("feat/x"),
		routes: { ...lacking({ next: [mine], hotfixes: [mine], master: [mine] }), ...missingDev }
	});
	eq([r.status, r.errors, r.warnings.length], [1, [shortOf(mine)], 0], "no dev branch → judged by the others, no warning");

	const brokenDev = { [`/compare/dev...${AFTER}`]: { status: 500, body: { message: "Server Error" } } };
	r = logged({
		eventName: "push",
		event: newBranch("feat/x"),
		routes: { ...lacking({ next: [old], hotfixes: [old], master: [old] }), ...brokenDev }
	});
	eq([r.status, r.warnings.length], [1, 1], "error on a branch → stays failed, with a warning");
	eq(r.warnings[0]?.includes("already on dev"), true, "the warning names the branch");

	const cutOff = { [`/compare/dev...${AFTER}`]: list([fine], { total_commits: 5 }) };
	r = logged({
		eventName: "push",
		event: newBranch("feat/x"),
		routes: { ...lacking({ next: [old], hotfixes: [old], master: [old] }), ...cutOff }
	});
	eq([r.status, r.errors, r.warnings.length], [1, [shortOf(old)], 1], "cut-off list of a branch → nothing dropped, with a warning");

	console.log("what the log says:");
	r = logged({ eventName: "push", event: newBranch("feat/x"), routes: { ...on("next", [old, fine]), ...on("dev", [fine]) } });
	eq(
		r.output.filter((l) => l.includes("left out") || l.startsWith(`   ${old.sha.slice(0, 7)}`)),
		["ℹ️ 1 non-conventional commit(s) left out: already on dev", "   ddddddd old dev work"],
		"a left-out commit is listed with its branch, not as an annotation"
	);
	r = logged({ eventName: "push", event: newBranch("feat/x"), routes: { ...lacking({ next: [mine] }), ...missingDev } });
	eq(r.output.filter((l) => l.startsWith("couldn't compare with dev (404)")).length, 1, "a missing branch gets one plain line");

	console.log("the branch the range was compared against:");
	const asked = (result, branch) => result.requests.filter((u) => u.includes(`/compare/${branch}...`)).length;
	r = logged({
		eventName: "push",
		event: pushTo("feat/x"),
		routes: lacking({ dev: [mine], next: [mine], hotfixes: [mine], master: [mine] })
	});
	eq([r.status, asked(r, "next")], [1, 1], "feature push: next is only asked for the range");

	console.log("more than 250 commits:");
	const filler = (from, count) => Array.from({ length: count }, (_, i) => commit(String(from + i).padStart(40, "0"), "fix: y"));
	const newest = [...filler(100, 249), mine];
	r = logged({
		eventName: "push",
		event: pushed("next"),
		routes: {
			...lacking({ dev: [mine], hotfixes: [mine] }),
			...on("master", []),
			[`/compare/master...${AFTER}`]: list(newest, { total_commits: 300 })
		}
	});
	eq([r.status, r.errors], [1, [shortOf(mine)]], "push to next: the newest 250 are judged");
	eq(r.warnings.length === 1 && r.warnings[0].includes("lists 250 of 300 commits"), true, "a warning says how many");
	eq(asked(r, "master"), 1, "push to next: the default branch is only asked for the range");
	eq(
		r.requests.some((u) => u.includes("page=")),
		false,
		"comparisons aren't paged"
	);

	const listedPages = [[old, ...filler(100, 99)], filler(200, 100), filler(300, 50)];
	r = logged({
		eventName: "pull_request",
		event: {
			number: 12,
			repository,
			pull_request: { number: 12, commits: 300, head: { ref: "feat/x", sha: AFTER }, base: { ref: "next" } }
		},
		routes: {
			...Object.fromEntries(listedPages.map((body, i) => [`/pulls/12/commits?per_page=100&page=${i + 1}`, { status: 200, body }])),
			...lacking({ dev: [old], next: [old], hotfixes: [old], master: [old] })
		}
	});
	eq([r.status, r.errors], [1, [shortOf(old)]], "PR above 250: the listed commits are judged, against the PR's head");
	eq(r.warnings.length === 1 && r.warnings[0].includes("250 of 300"), true, "PR above 250: a warning says how many were checked");

	console.log("a PR pushed again while the run is going:");
	const upTo = (sha, missing) => ({ [`...${sha}`]: list(missing) });
	r = logged({
		eventName: "pull_request",
		event: { number: 14, repository, pull_request: { number: 14, commits: 1, head: { ref: "feat/x", sha: AFTER } } },
		routes: {
			"/pulls/14/commits": { status: 200, body: [fine, mine] },
			...upTo(mine.sha, [mine]),
			...upTo(AFTER, [])
		}
	});
	eq([r.status, r.errors], [1, [shortOf(mine)]], "a bad commit newer than the event's head stays reported");

	r = logged({
		eventName: "pull_request",
		event: { number: 13, repository, pull_request: { number: 13, commits: 3, head: { ref: "feat/x", sha: AFTER } } },
		routes: {
			"/pulls/13/commits": { status: 200, body: [fine, mine] },
			...upTo(mine.sha, [mine]),
			...upTo(AFTER, [])
		}
	});
	eq([r.status, r.errors, r.warnings.length], [1, [shortOf(mine)], 0], "a bad commit stays reported when the PR has fewer commits by now");

	const firstPage = [mine, ...filler(400, 99)];
	r = logged({
		eventName: "pull_request",
		event: { number: 15, repository, pull_request: { number: 15, commits: 150, head: { ref: "feat/x", sha: AFTER } } },
		routes: {
			"/pulls/15/commits": { status: 200, body: firstPage, remaining: 150 },
			...upTo(firstPage.at(-1).sha, []),
			...upTo(AFTER, [mine])
		}
	});
	eq(
		[r.status, r.errors, r.warnings.some((w) => w.includes("100 of 150"))],
		[1, [shortOf(mine)], true],
		"a PR list stopped by the rate limit is judged against the PR's head, with a warning"
	);

	console.log("no bad subjects:");
	r = logged({ eventName: "push", event: pushTo("feat/x"), routes: on("next", [fine]) });
	eq([r.status, r.requests.length], [0, 1], "only the range is requested");
} finally {
	fs.rmSync(scratch, { recursive: true, force: true });
}

if (failures) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll commit-subjects tests passed.");
