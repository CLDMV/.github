#!/usr/bin/env node
/**
 * @fileoverview The PR lookup in feature-pr and the two release openers, run
 * from the real workflow step text against a fake GitHub (and a fake `gh`),
 * plus the guard that keeps every lookup by head branch in own-pulls.mjs.
 * Run: `node own-pr-lookup.test.mjs`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fake, pull, readOutputs, FAKE_GITHUB } from "../actions/github/utilities/fixtures/fake-pulls.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

let failures = 0;
const eq = (actual, expected, label) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
	}
};

/** The steps of a workflow, in order: name, id, if, env, run and the raw text. */
function steps(file) {
	const text = fs.readFileSync(path.join(here, file), "utf8");
	return text
		.split(/^ {12}- name: /m)
		.slice(1)
		.map((chunk) => {
			const raw = chunk.split(/^ {4}[\w-]+:$/m)[0];
			const field = (key) => new RegExp(`^ {14}${key}: (.*)$`, "m").exec(raw)?.[1] || "";
			const env = {};
			for (const line of (/^ {14}env:\n((?: {18}.*\n)+)/m.exec(raw)?.[1] || "").split("\n")) {
				const pair = /^ {18}([\w-]+): (.*)$/.exec(line);
				if (pair) env[pair[1]] = pair[2];
			}
			const block = /^ {14}run: \|\n((?: {18}.*\n|\s*\n)+)/m.exec(raw)?.[1];
			const run = block ? block.replace(/^ {18}/gm, "") : field("run");
			return { name: raw.split("\n")[0], id: field("id"), if: field("if"), env, run, raw };
		});
}

/** `a != '' && b == 'c'` over the recorded step outputs. */
function holds(condition, outputs) {
	return condition
		.split("&&")
		.filter((part) => part.trim())
		.every((part) => {
			const m = /^\s*steps\.([\w-]+)\.outputs\.([\w-]+) (==|!=) '([^']*)'\s*$/.exec(part);
			if (!m) throw new Error(`condition this test can't read: ${part}`);
			const equal = (outputs[m[1]]?.[m[2]] || "") === m[4];
			return m[3] === "==" ? equal : !equal;
		});
}

const expand = (value, outputs, context) =>
	value.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression) => {
		const step = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(expression);
		return step ? outputs[step[1]]?.[step[2]] || "" : (context[expression] ?? "");
	});

/** A `gh` that lists by branch name as `gh pr list --head` does, and logs writes. */
const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : "");
if (args[1] === "list") {
	const { pulls, fail } = JSON.parse(fs.readFileSync(process.env.FAKE_GITHUB, "utf8"));
	if (fail) process.exit(1);
	const list = pulls
		.filter((p) => p.head.ref === opt("--head") && p.base.ref === opt("--base") && p.state === opt("--state"))
		.map((p) => ({ number: p.number, mergedAt: p.merged_at }));
	process.stdout.write(execFileSync("jq", ["-r", opt("--jq")], { input: JSON.stringify(list) }));
} else {
	fs.appendFileSync(process.env.GH_LOG, args.slice(1, 3).join(" ") + "\\n");
	if (args[1] === "create") console.log("https://example.com/999");
}
`;

/**
 * Run the named steps of a workflow as the runner would, with `.cldmv-own`
 * standing for this repo's checkout. Returns the outputs and what `gh` wrote.
 */
function runSteps(file, names, { pulls, tip, fail, prepare, outputs = {}, context = {} }) {
	const sim = fake({ pulls, tip, fail });
	const work = path.join(sim.dir, "work");
	const bin = path.join(sim.dir, "bin");
	const ghLog = path.join(sim.dir, "gh.log");
	fs.mkdirSync(work);
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
	fs.writeFileSync(ghLog, "");
	const head = prepare ? prepare(work) : "";
	fs.symlinkSync(repoRoot, path.join(work, ".cldmv-own"));
	let failed = "";
	let log = "";
	for (const step of steps(file)) {
		if (!names.includes(step.name) || !holds(step.if, outputs)) continue;
		const output = path.join(sim.dir, "output");
		fs.writeFileSync(output, "");
		const env = {
			...sim.env,
			PATH: `${bin}:${process.env.PATH}`,
			HOME: sim.dir,
			GH_LOG: ghLog,
			NODE_OPTIONS: `--import ${pathToFileURL(FAKE_GITHUB).href}`,
			GITHUB_OUTPUT: output,
			GITHUB_STEP_SUMMARY: path.join(sim.dir, "summary")
		};
		for (const [key, value] of Object.entries(step.env)) env[key] = expand(value, outputs, context);
		const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { cwd: work, env, encoding: "utf8" });
		log += `${res.stdout}${res.stderr}`;
		if (step.id) outputs[step.id] = readOutputs(output);
		if (res.status !== 0) {
			failed = step.name;
			break;
		}
	}
	const gh = fs.readFileSync(ghLog, "utf8").split("\n").filter(Boolean);
	sim.end();
	return { outputs, gh, failed, log, head };
}

const SHA = "1".repeat(40);
const fork = { from: "someone/example" };

console.log("feature-pr:");
{
	const FILE = "workflow-feature-pr.yml";
	const names = ["Check for existing PR", "Create PR (first push)", "Refresh existing PR body"];
	const run = (pulls, extra = {}) =>
		runSteps(FILE, names, {
			pulls,
			outputs: { "target": { target: "next", branch: "fix/x", flow_label: "" }, "app-token": { token: "tok" } },
			context: { "github.sha": SHA, "github.event.head_commit.message": "fix: x" },
			...extra
		});
	const did = (res) => res.gh.map((line) => line.trim());

	eq(did(run([])), ["create --repo"], "no PR: one is created");
	eq(did(run([pull(1)])), ["edit 1"], "our open PR is refreshed");
	eq(did(run([pull(2, fork)])), ["create --repo"], "a fork's PR with our branch name is left alone");
	eq(did(run([pull(2, fork), pull(1)])), ["edit 1"], "beside a fork's PR, ours is refreshed");
	const done = run([pull(3, { state: "closed", merged: true, sha: SHA })]);
	eq([did(done), done.failed], [[], ""], "merged at the pushed commit: no PR is created");
	eq(/::notice::.*#3\b/.test(done.log), true, "and a notice names it");
	eq(did(run([pull(3, { state: "closed", merged: true })])), ["create --repo"], "merged at an older commit: created");
	const older = run([pull(3, { state: "closed", merged: true, sha: "2".repeat(40) })], { tip: "2".repeat(40) });
	eq([did(older), older.failed], [[], ""], "a later push was merged meanwhile: no PR is created");
	const broken = run([], { fail: 500 });
	eq([broken.failed, did(broken)], ["Check for existing PR", []], "a failed lookup stops the job");

	const all = steps(FILE);
	const after = all.slice(all.findIndex((s) => s.name === "Check for existing PR") + 1);
	eq(
		after.filter((s) => s.name !== "Refresh existing PR body" && !/steps\.existing\.outputs\.done != 'true'/.test(s.if)).map((s) => s.name),
		[],
		"every later step that builds or opens a PR is skipped for merged work"
	);
}

for (const [file, branch] of [
	["workflow-next-release.yml", "next"],
	["workflow-hotfixes-release.yml", "hotfixes"]
]) {
	console.log(`\n${file}:`);
	const resolveName = `Resolve persistent ${branch}→base PR`;
	const names = ["Look up the release PRs", `Detect base..${branch} changes`, resolveName];
	/** A checkout of the branch, one commit ahead of origin/master. */
	const prepare = (work) => {
		const env = { PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1" };
		const git = (cwd, ...args) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
				cwd,
				env,
				encoding: "utf8"
			}).trim();
		const origin = path.join(work, "..", "origin");
		fs.mkdirSync(origin);
		git(origin, "init", "-q", "-b", "master");
		git(origin, "commit", "-q", "--allow-empty", "-m", "base");
		git(work, "clone", "-q", origin, ".");
		git(work, "commit", "-q", "--allow-empty", "-m", "fix: x");
		return git(work, "rev-parse", "HEAD");
	};
	const release = { head: branch, base: "master" };
	const other = { from: "someone/example" };
	const run = (pulls, extra = {}) =>
		runSteps(file, names, { pulls, prepare, outputs: { "base": { "default-branch": "master" }, "app-token": { token: "tok" } }, ...extra });
	const plan = (res) => [res.outputs.detect?.["has-changes"], res.outputs.resolve?.["pr-number"] ?? null];
	/** Same, for a PR merged at whatever commit the checkout ends up on. */
	const runMerged = (extra = []) => {
		let seen;
		return runSteps(file, names, {
			pulls: [],
			outputs: { "base": { "default-branch": "master" }, "app-token": { token: "tok" } },
			prepare: (work) => {
				seen = prepare(work);
				const stateFile = path.join(work, "..", "state.json");
				fs.writeFileSync(
					stateFile,
					JSON.stringify({ pulls: [pull(3, { ...release, state: "closed", merged: true, sha: seen }), ...extra] })
				);
				return seen;
			}
		});
	};

	eq(plan(run([])), ["true", ""], "no PR: one will be created");
	eq(plan(run([pull(1, release)])), ["true", "1"], "our open release PR is refreshed");
	eq(plan(run([pull(2, { ...release, ...other })])), ["true", ""], "with none of ours, a release PR is to be created");
	eq(plan(run([pull(2, { ...release, ...other }), pull(1, release)])), ["true", "1"], "ours is picked");
	eq(plan(runMerged()), ["false", null], "HEAD already merged by a PR of ours: nothing to release");
	eq(plan(runMerged([pull(4, release)])), ["true", "4"], "an open release PR is still refreshed");
	eq(plan(run([pull(3, { ...release, state: "closed", merged: true })])), ["true", ""], "an earlier release doesn't count");
	const broken = run([], { fail: 500 });
	eq([broken.failed !== "", broken.outputs.resolve?.["pr-number"] ?? null], [true, null], "a failed lookup stops the job");

	const closed = run([pull(5, { ...release, state: "closed" }), pull(8, { ...release, state: "closed", ...other })]);
	if (branch === "next") {
		eq([plan(closed)[1], closed.gh], ["5", ["reopen 5"]], "our closed, unmerged release PR is reopened");
	} else {
		eq([plan(closed)[1], closed.gh], ["", []], "hotfixes reopens nothing");
	}
}

console.log("\nthe script is checked out from the commit the workflow runs from:");
for (const file of ["workflow-feature-pr.yml", "workflow-next-release.yml", "workflow-hotfixes-release.yml"]) {
	const all = steps(file);
	const own = all.findIndex((s) => s.raw.includes("repository: ${{ job.workflow_repository }}"));
	const use = all.findIndex((s) => s.run.includes(".cldmv-own/.github/actions/github/steps/find-own-pull/action.mjs"));
	const raw = all[own]?.raw || "";
	eq(
		[
			/uses: actions\/checkout@[0-9a-f]{40} /.test(raw),
			raw.includes("ref: ${{ job.workflow_sha }}"),
			raw.includes("path: .cldmv-own"),
			raw.includes("sparse-checkout: .github/actions"),
			raw.includes("persist-credentials: false"),
			own >= 0 && own < use
		],
		[true, true, true, true, true, true],
		`${file}: pinned, sparse, no stored credential, before its use`
	);
	const caller = all.findIndex((s) => /steps\/checkout-code@/.test(s.raw));
	// A checkout of the caller's repo cleans the workspace: the script must run
	// before it, or be checked out after it.
	eq(caller > use || caller < own, true, `${file}: the caller's checkout doesn't remove it before use`);
	eq(
		all.some((s) => /git add|git commit/.test(s.run)),
		false,
		`${file}: no step stages files, so the extra folder can't be committed`
	);
}

console.log("\nlookups by head branch live in own-pulls.mjs:");
{
	const MODULE = ".github/actions/github/utilities/own-pulls.mjs";
	// Still their own query; each entry says why.
	const ALLOWED = {
		".github/actions/github/jobs/stale-sweep/action.mjs": "lists every head repo on purpose and hands each one to isOwnReleasePr to judge"
	};
	/** Whether a file's text asks for pull requests by head branch. */
	const looksUp = (text) => {
		const joined = text
			.replace(/\\\n\s*/g, " ")
			.split("\n")
			.filter((line) => !/^\s*(#|\/\/|\*|\/\*)/.test(line));
		return joined.some((line) => (/gh pr list\b/.test(line) && /\s(--head|-H)\b/.test(line)) || /\/pulls\?[^"'`]*\bhead=/.test(line));
	};
	eq(looksUp('pr=$(gh pr list --repo "$R" \\\n   --head "$B")'), true, "fixture: gh pr list --head over two lines");
	eq(looksUp("api(`/pulls?state=open&head=${o}:${b}`)"), true, "fixture: a /pulls?…head= query");
	eq(looksUp('gh pr list --repo "$R" --base next\napi(`/pulls?base=${b}`)'), false, "fixture: by base is fine");

	const files = execFileSync("find", [".github", "-type", "f", "(", "-name", "*.yml", "-o", "-name", "*.mjs", "-o", "-name", "*.sh", ")"], {
		cwd: repoRoot,
		encoding: "utf8"
	})
		.split("\n")
		.filter((file) => file && !/(^|[./-])(test|e2e)\.(mjs|sh)$/.test(file) && !file.includes("/fixtures/") && file !== MODULE);
	const hits = files.filter((file) => looksUp(fs.readFileSync(path.join(repoRoot, file), "utf8"))).sort();
	eq(
		hits.filter((file) => !ALLOWED[file]),
		[],
		"no other workflow or action looks up a PR by head branch"
	);
	eq(
		Object.keys(ALLOWED).filter((file) => !hits.includes(file)),
		[],
		"the allowed list holds nothing that no longer does"
	);
}

console.log("\nthe release openers check the release PR head:");
for (const [file, branch] of [
	["workflow-next-release.yml", "next"],
	["workflow-hotfixes-release.yml", "hotfixes"]
]) {
	const all = steps(file);
	const at = all.findIndex((s) => s.name === "Check the release PR head");
	const step = all[at];
	eq(
		[
			at > all.findIndex((s) => s.id === "resolve"),
			step?.if,
			step?.raw.includes("continue-on-error: true"),
			step?.run.trim(),
			step?.env.PR_NUMBER
		],
		[
			true,
			"steps.resolve.outputs.pr-number != ''",
			true,
			"node .cldmv-own/.github/actions/github/steps/check-release-head/action.mjs",
			"${{ steps.resolve.outputs.pr-number }}"
		],
		`${file}: after the PR is resolved, skipped without one, never failing the job`
	);
	const res = runSteps(file, ["Check the release PR head"], {
		pulls: [pull(1, { head: branch, base: "master" })],
		tip: "a".repeat(40),
		outputs: { "resolve": { "pr-number": "1" }, "app-token": { token: "tok" } }
	});
	eq([res.failed, /::warning::/.test(res.log)], ["", false], `${file}: the step runs, quiet when up to date`);
}

if (failures > 0) {
	console.error(`\n❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nown-pr-lookup: all checks passed");
