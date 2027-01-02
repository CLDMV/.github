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
} finally {
	fs.rmSync(scratch, { recursive: true, force: true });
}

if (failures) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll commit-subjects tests passed.");
