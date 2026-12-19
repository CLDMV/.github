// @Project: @cldmv/.github
// @Filename: /pr-write-token-scope.test.mjs
// @Date: 2026-12-06
// @Author: Shinrai
// @Last modified: 2026-12-06
// @Copyright: CLDMV

// @fileoverview A scoped App token that comments on or labels a pull request
// needs pull-requests write. The issues API serves PRs as issues, but on a PR
// GitHub answers a token holding only issues write with 403 "Resource not
// accessible by integration". This test finds every job that runs an action
// known to write comments or labels on a pull request and requires each scoped
// `create-app-token` mint in that job to request `permission_pull_requests`.
// A mint with no `permission_*` flags gets every App permission and passes.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

/**
 * Actions that post comments or labels on a pull request through the issues
 * API. A job running one of these needs pull-requests write on its token.
 * @type {string[]}
 */
const PR_WRITERS = [
	"github/steps/sync-pr-labels",
	"github/jobs/welcome-contributor",
	"npm/jobs/bundle-size",
	"github/steps/pending-release-reminder",
	"community/jobs/cla-check",
	"community/jobs/cla-record",
	"github/steps/resolve-header-conflicts",
	"github/steps/normalize-pr-title",
	"github/steps/redirect-hotfix-pr",
	"github/jobs/stale-sweep",
	"actions/github-script"
];

/**
 * Split a workflow's text into its jobs: each entry is a job name and the text
 * up to the next job at the same indent.
 * @param {string} text - Workflow file contents.
 * @returns {{ name: string, body: string }[]}
 */
function jobsOf(text) {
	const start = text.search(/^jobs:\s*$/m);
	if (start < 0) return [];
	const lines = text.slice(start).split("\n").slice(1);
	const jobs = [];
	for (const line of lines) {
		const m = /^ {4}([A-Za-z0-9_-]+):\s*$/.exec(line);
		if (m) jobs.push({ name: m[1], body: "" });
		else if (/^\S/.test(line)) break;
		else if (jobs.length) jobs[jobs.length - 1].body += `${line}\n`;
	}
	return jobs;
}

/**
 * The `with:` entries of every create-app-token step in a job.
 * @param {string} body - Job text.
 * @returns {Record<string, string>[]}
 */
function mintsOf(body) {
	const lines = body.split("\n");
	const mints = [];
	lines.forEach((line, i) => {
		const m = /^(\s*)(?:-\s+)?uses:\s*\S*create-app-token@/.exec(line);
		if (!m) return;
		const indent = m[1].length;
		const entries = {};
		for (let k = i + 1; k < lines.length; k++) {
			const l = lines[k];
			if (!l.trim() || /^\s*#/.test(l)) continue;
			const ind = l.length - l.trimStart().length;
			// The step ends at the next list item (`- …`) at or above its own
			// indent, or at anything shallower; `with:` sits at the same indent
			// as `uses:` and belongs to it.
			if (ind < indent || (ind <= indent + 2 && /^\s*-\s/.test(l))) break;
			const kv = /^\s*([A-Za-z0-9_-]+):\s*(.*)$/.exec(l);
			if (kv) entries[kv[1]] = kv[2].replace(/\s+#.*$/, "").replace(/^"(.*)"$/, "$1");
		}
		mints.push(entries);
	});
	return mints;
}

/**
 * Problems in one workflow: a PR-writing job whose scoped mint lacks
 * pull-requests write.
 * @param {string} file - Label for messages.
 * @param {string} text - Workflow file contents.
 * @returns {string[]}
 */
function check(file, text) {
	const problems = [];
	for (const job of jobsOf(text)) {
		const used = [...job.body.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
		const writes = PR_WRITERS.filter((w) => used.some((u) => u.includes(`${w}@`)));
		if (!writes.length) continue;
		for (const mint of mintsOf(job.body)) {
			const scoped = Object.keys(mint).some((k) => k.startsWith("permission_"));
			if (scoped && mint.permission_pull_requests !== "true") {
				problems.push(`${file}:${job.name} runs ${writes.join(", ")} but its token has no permission_pull_requests`);
			}
		}
	}
	return problems;
}

console.log("Fixtures");
const mk = (flags) => `jobs:
    label:
        steps:
            - id: app-token
              uses: CLDMV/.github/.github/actions/github/steps/create-app-token@v4
              with:
                  repositories: \${{ github.repository }}
${flags}
            - uses: CLDMV/.github/.github/actions/github/steps/sync-pr-labels@v4
`;
ok(
	"issues write alone is flagged",
	check("f", mk('                  permission_issues: "true"\n                  permission_pull_requests_read: "true"')).length === 1
);
ok(
	"pull-requests write passes",
	check("f", mk('                  permission_issues: "true"\n                  permission_pull_requests: "true"')).length === 0
);
ok("an unscoped mint passes", check("f", mk("")).length === 0);
ok(
	"a job that writes nothing to PRs is ignored",
	check("f", mk('                  permission_issues: "true"').replace("sync-pr-labels", "mark-implemented-issues")).length === 0
);

console.log("Workflows");
for (const name of fs
	.readdirSync(here)
	.filter((n) => n.endsWith(".yml"))
	.sort()) {
	const problems = check(name, fs.readFileSync(path.join(here, name), "utf8"));
	ok(`${name}: PR-writing jobs carry pull-requests write`, problems.length === 0, problems.join("\n     "));
}

console.log("mark-implemented-dev dispatch gate");
// Static rows pinning reusable-mark-implemented-dev.yml's job gate: a push
// runs as before, and a workflow_dispatch runs only when it was dispatched
// from the dev branch itself. On a dispatch `after` falls back to the
// dispatched ref's tip, so a dispatch from any other branch would treat that
// branch's own commits as dev work and mislabel its issues.
{
	const reusableJob = jobsOf(fs.readFileSync(path.join(here, "reusable-mark-implemented-dev.yml"), "utf8")).find(
		(job) => job.name === "mark-implemented-dev"
	);
	ok("the mark-implemented-dev job exists", Boolean(reusableJob));
	const gate = reusableJob?.body.match(/^ {8}if: (.*)$/m)?.[1] ?? "";
	ok("the push half is ungated (unchanged)", gate.startsWith("github.event_name == 'push' ||"));
	ok(
		"the dispatch half requires the dev branch",
		gate.includes("github.event_name == 'workflow_dispatch' && github.ref_name == inputs.branch")
	);
	// Evaluate the real gate against the trigger shapes it must split.
	const evaluateGate = (expression, context) => {
		const js = expression.replace(/'[^']*'|\b(?:github|inputs)(?:\.[\w-]+)+/g, (token) => {
			if (token.startsWith("'")) return token;
			const value = token.split(".").reduce((acc, key) => acc?.[key], context);
			return JSON.stringify(value ?? "");
		});
		return Function(`"use strict"; return (${js});`)();
	};
	const gateContext = (eventName, refName) => ({ github: { event_name: eventName, ref_name: refName }, inputs: { branch: "dev" } });
	ok("dispatch from dev runs", evaluateGate(gate, gateContext("workflow_dispatch", "dev")) === true);
	ok("dispatch from another branch skips", evaluateGate(gate, gateContext("workflow_dispatch", "feature/x")) === false);
	ok("push to dev runs unchanged", evaluateGate(gate, gateContext("push", "dev")) === true);
	// `gateContext` pins the branch input to "dev"; a custom input follows the
	// same shape — the dispatched ref just has to match that input.
	ok(
		"dispatch from a custom branch input runs on that branch",
		evaluateGate(gate, { github: { event_name: "workflow_dispatch", ref_name: "trunk" }, inputs: { branch: "trunk" } }) === true
	);
}

if (failures) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nAll PR-writing tokens carry pull-requests write.");
