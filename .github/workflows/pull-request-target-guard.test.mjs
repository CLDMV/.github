// @Project: @cldmv/.github
// @Filename: /pull-request-target-guard.test.mjs
// @Date: 2026-12-07
// @Author: Shinrai
// @Last modified: 2026-12-07
// @Copyright: CLDMV

// @fileoverview Static guard for workflows that run on `pull_request_target`,
// which run with the repository's secrets and a write token. It parses every
// workflow in .github/workflows/ and examples/individual-repo-workflows/ and
// every composite action under .github/actions/, and fails on:
//   1. a job that can run on pull_request_target without the same-repo test in
//      its `if:` (a fork pull request must never reach it);
//   2. an actions/checkout or checkout-code step whose `ref` is neither a
//      literal nor the base branch, or a `git fetch` of pull/* or refs/pull/*;
//   3. a `${{ github.event.* }}`, `${{ github.head_ref }}` or
//      `${{ steps.*.outputs.* }}` expression inside `run:` or a `script:` input.
//      Those values go through `env:`.
// Rules 4 (mixed jobs) and 5 (unscoped App tokens) live in
// credential-scope.test.mjs and app-token-scope.test.mjs.
//
// Allow-list entries need a reason, and an entry that no longer matches a live
// finding fails the run, so the lists can't rot. Embedded fixtures prove the
// rules bite before the real tree is scanned.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

// ── Allow-lists ─────────────────────────────────────────────────────────────

/** Rule 1: jobs that may run on pull_request_target without the same-repo test. */
const UNGATED_JOB_ALLOWLIST = [];

/**
 * Rule 2: checkout steps with a non-literal ref, and pull-ref fetches. `match`
 * is a `<file>:<job>` string (`composite` stands for a composite action's own
 * steps) or a RegExp tested against it.
 */
const CHECKOUT_ALLOWLIST = [
	{
		match: ".github/workflows/workflow-next-reset.yml:sync-branches",
		count: 2,
		reason:
			"checks out this repo's own scripts at job.workflow_repository / job.workflow_sha, the commit the workflow runs from, never a pull request ref"
	},
	{
		match: ".github/workflows/workflow-feature-pr.yml:open-pr",
		count: 2,
		reason:
			"checks out this repo's own scripts at job.workflow_repository / job.workflow_sha, the commit the workflow runs from, never a pull request ref"
	},
	{
		match: ".github/workflows/workflow-next-release.yml:plan",
		count: 2,
		reason:
			"checks out this repo's own scripts at job.workflow_repository / job.workflow_sha, the commit the workflow runs from, never a pull request ref"
	},
	{
		match: ".github/workflows/workflow-hotfixes-release.yml:plan",
		count: 2,
		reason:
			"checks out this repo's own scripts at job.workflow_repository / job.workflow_sha, the commit the workflow runs from, never a pull request ref"
	},
	{
		match: ".github/workflows/reusable-bundle-size.yml:build-head",
		reason:
			"the size build measures the pull request head, so it checks out the head sha; it runs on pull_request, where a fork run has a read-only token and no secrets"
	},
	{
		match: ".github/workflows/reusable-bundle-size.yml:build-base",
		reason:
			"the size build measures the base sha the pull request targets; it runs on pull_request with the same read-only, secret-free token as build-head"
	},
	{
		match: /^\.github\/workflows\/reusable-lint-format\.yml:(fix|publish)$/,
		reason:
			"github.sha is the commit of the push to next or hotfixes that this job runs for; the workflow is not reachable from a pull request event"
	},
	{
		match: /^\.github\/workflows\/reusable-tag-health\.yml:/,
		reason: "github.sha is the default branch commit of a scheduled or manual run; tag-health is not reachable from a pull request event"
	},
	{
		match: ".github/workflows/workflow-bot-commands.yml:command",
		reason:
			"the head sha of a pull request in this repository: the preceding step refuses fork pull requests (head repo must equal this repo), requires write access for the commenter and a 40-character hex sha"
	},
	{
		match: ".github/workflows/workflow-docker-publish.yml:build-and-push",
		reason:
			"github.sha is the commit of the push, tag or release the image is built for; the workflow is not reachable from a pull request event"
	},
	{
		match: ".github/workflows/workflow-header-conflicts.yml:resolve",
		reason: "matrix.base is a base branch name chosen by the plan job (next, hotfixes or the pushed branch), never a pull request head"
	},
	{
		match: ".github/workflows/workflow-hotfix-redirector.yml:redirect",
		reason: "inputs.target_base is the hotfix integration branch (default hotfixes), a base branch name set by the caller"
	},
	{
		match: ".github/actions/github/steps/redirect-hotfix-pr/action.mjs:script",
		count: 1,
		reason:
			"cherryPickOntoBranch fetches pull/<n>/head only to read the commits it cherry-picks onto a fresh branch cut from the target base; it is reached only for a pull request opened by dependabot[bot] whose base isn't Dependabot's routine target branch. Nothing from the pull request is checked out or executed"
	},
	{
		match: ".github/actions/github/steps/resolve-header-conflicts/action.mjs:script",
		count: 1,
		reason:
			"workflow-header-conflicts runs on push to next/hotfixes, pull_request (synchronize) and manual dispatch, never pull_request_target. skipReason() skips pull requests whose head is not in this repository, and the fetched head is only merged with the base and checked for header-line conflicts, never executed"
	},
	{
		match: ".github/actions/common/steps/checkout-code/action.yml:composite",
		reason: "the checkout wrapper passes its caller's ref through; every caller's ref is checked at the caller's own step"
	},
	{
		match: ".github/actions/github/jobs/update-release-pr/action.yml:composite",
		reason:
			"github.sha and inputs.head-ref name the release branch (next or hotfixes) the release PR is built from; they are never a contributor's pull request head"
	}
];

/** Files the shared YAML-subset parser can't read, skipped with a reason. */
const PARSE_SKIP_ALLOWLIST = [
	{
		match: "examples/individual-repo-workflows/packaging-docs/org-onboarding.yml",
		reason: "uses YAML anchors, which are outside the parser subset; it triggers on workflow_dispatch and schedule only"
	}
];

/**
 * Rule 3: expressions that may sit inside a script. `expression` is matched
 * against the trimmed expression text; `file` is the workflow or action path
 * relative to the repository root.
 */
const INTERPOLATION_ALLOWLIST = [];

// ── Parsed-tree helpers ─────────────────────────────────────────────────────

const entryOf = (node, key) => (node && node.t === "map" ? node.entries.find((e) => e.key === key) : undefined);
const scalarOf = (node, key) => {
	const e = entryOf(node, key);
	return e && e.val && e.val.t === "scalar" ? String(e.val.value) : "";
};

/** The event names a workflow triggers on. */
function triggersOf(root) {
	const on = entryOf(root, "on");
	if (!on || !on.val) return new Set();
	if (on.val.t === "scalar") return new Set([on.val.value.trim()]);
	if (on.val.t === "seq") return new Set(on.val.items.filter((i) => i.t === "scalar").map((i) => i.value.trim()));
	return new Set(on.val.entries.map((e) => e.key));
}

function jobsOf(root) {
	const jobs = entryOf(root, "jobs");
	return jobs && jobs.val && jobs.val.t === "map" ? jobs.val.entries.filter((e) => e.val && e.val.t === "map") : [];
}

/** Steps of a workflow job or a composite action (`runs.steps`). */
function stepsOf(node) {
	const direct = entryOf(node, "steps");
	const runs = entryOf(node, "runs");
	const e = direct || (runs && runs.val && entryOf(runs.val, "steps"));
	return e && e.val && e.val.t === "seq" ? e.val.items.filter((s) => s && s.t === "map") : [];
}

/** The workflow file a `uses:` points at, or "". */
function calledWorkflow(uses) {
	const m = /(?:^|\/)\.github\/workflows\/([\w.-]+\.ya?ml)(?:@[\w./-]+)?$/.exec(uses.trim());
	return m ? m[1] : "";
}

// ── Rule 1: gated jobs ──────────────────────────────────────────────────────

const SAME_REPO_TEST = /^github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/;
const NOT_PRT_TEST = /^github\.event_name != 'pull_request_target'$/;
const EVENT_PIN = /^github\.event_name == '([\w]+)'$/;

function ifOf(job) {
	return scalarOf(job, "if");
}

/** Split an expression on a top-level operator, ignoring parentheses and quoted strings. */
export function splitTopLevel(expr, op) {
	const parts = [];
	let depth = 0;
	let quote = "";
	let last = 0;
	for (let i = 0; i < expr.length; i++) {
		const ch = expr[i];
		if (quote) {
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "(") depth++;
		else if (ch === ")") depth--;
		else if (depth === 0 && expr.startsWith(op, i)) {
			parts.push(expr.slice(last, i));
			i += op.length - 1;
			last = i + 1;
		}
	}
	parts.push(expr.slice(last));
	return parts.map((p) => p.trim());
}

/** Drop parentheses that wrap the whole expression. */
function stripOuterParens(expr) {
	let e = expr.trim();
	while (e.startsWith("(") && e.endsWith(")")) {
		let depth = 0;
		let wraps = true;
		let quote = "";
		for (let i = 0; i < e.length; i++) {
			const ch = e[i];
			if (quote) {
				if (ch === quote) quote = "";
				continue;
			}
			if (ch === "'" || ch === '"') quote = ch;
			else if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0 && i < e.length - 1) {
					wraps = false;
					break;
				}
			}
		}
		if (!wraps) break;
		e = e.slice(1, -1).trim();
	}
	return e;
}

/**
 * Whether an `if:` expression is false for every pull_request_target run whose
 * head is outside this repository. An `||` is false only when every
 * alternative is; an `&&` is false when any operand is. The atoms that are
 * false there: the same-repo test, `github.event_name != 'pull_request_target'`
 * and `github.event_name == '<other event>'`. Anything else (`always()`,
 * `true`, an actor check) is not.
 */
export function falseOnForkPrt(expr) {
	// Actions compares strings case-insensitively, so compare the pins lowercased.
	const e = stripOuterParens(expr).toLowerCase();
	const ors = splitTopLevel(e, "||");
	if (ors.length > 1) return ors.every(falseOnForkPrt);
	const ands = splitTopLevel(e, "&&");
	if (ands.length > 1) return ands.some(falseOnForkPrt);
	if (SAME_REPO_TEST.test(e) || NOT_PRT_TEST.test(e)) return true;
	const pin = EVENT_PIN.exec(e);
	return Boolean(pin) && pin[1] !== "pull_request_target";
}

/** An `if:` as one expression: whitespace joined, `${{ }}` wrapper removed. */
function conditionOf(job) {
	return ifOf(job)
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
}

/**
 * Whether a job is kept off fork pull requests: its `if:` is false for them,
 * or every job it `needs` is gated and its own `if:` can't override a skipped need.
 */
function jobGated(jobEntry, jobs, seen = new Set()) {
	const cond = conditionOf(jobEntry.val);
	if (cond && falseOnForkPrt(cond)) return true;
	const needsEntry = entryOf(jobEntry.val, "needs");
	if (!needsEntry || !needsEntry.val || seen.has(jobEntry.key)) return false;
	if (/\b(always|cancelled|failure|success)\s*\(/.test(cond)) return false;
	const names =
		needsEntry.val.t === "scalar"
			? [needsEntry.val.value.trim()]
			: needsEntry.val.items.filter((i) => i.t === "scalar").map((i) => i.value.trim());
	if (names.length === 0) return false;
	seen.add(jobEntry.key);
	return names.every((n) => {
		const dep = jobs.find((j) => j.key === n);
		return dep ? jobGated(dep, jobs, seen) : false;
	});
}

/**
 * Names of the workflow files that can run on pull_request_target: those that
 * trigger on it, plus every reusable they call, transitively.
 * @param {Map<string, object>} roots - Workflow basename to parsed root.
 */
function prtReachable(roots) {
	const reach = new Set();
	const queue = [];
	for (const [name, root] of roots) {
		if (triggersOf(root).has("pull_request_target")) {
			reach.add(name);
			queue.push(name);
		}
	}
	while (queue.length) {
		const root = roots.get(queue.pop());
		for (const job of jobsOf(root)) {
			const target = calledWorkflow(scalarOf(job.val, "uses"));
			if (target && roots.has(target) && !reach.has(target)) {
				reach.add(target);
				queue.push(target);
			}
		}
	}
	return reach;
}

/** Findings for rule 1 over a set of workflow roots. `files` maps basename to display path. */
export function checkUngatedJobs(roots, files = new Map()) {
	const findings = [];
	for (const name of prtReachable(roots)) {
		const jobs = jobsOf(roots.get(name));
		for (const job of jobs) {
			if (!jobGated(job, jobs))
				findings.push({
					key: `${name}:${job.key}`,
					text: `${files.get(name) || name}: job '${job.key}' can run on pull_request_target without the same-repo test`
				});
		}
	}
	return findings;
}

// ── Rule 2: checkout refs and pull-ref fetches ──────────────────────────────

const CHECKOUT_USES = /(?:^|\/)(?:actions\/checkout|common\/steps\/checkout-code)(?:@|$)/;
const BASE_REF = /^\$\{\{\s*(?:github\.event\.pull_request\.base\.ref|github\.base_ref)\s*\}\}$/;
const PULL_FETCH = /\bgit\s+fetch\b[^\n]*(?:refs\/)?pull\//;
// In node actions: a pull ref (`pull/<n>/head`, `refs/pull/…`) or a `gh pr checkout` call.
// A `/pull/<n>` URL has no `/head` and a `/` in front, so it doesn't match.
const NODE_PULL_REF =
	/(?<![\w/])\+?(?:refs\/)?pull\/[^\s"'`]*\/head\b|refs\/pull\/|\bgh\s+pr\s+checkout\b|["']pr["']\s*,\s*["']checkout["']/;
const CHECKOUT_REPOSITORY = /^\$\{\{\s*github\.repository\s*\}\}$/;

/** Findings for rule 2 in one workflow job or composite action. */
export function checkCheckouts(displayPath, scopeName, steps) {
	const findings = [];
	for (const step of steps) {
		const uses = scalarOf(step, "uses");
		if (CHECKOUT_USES.test(uses)) {
			const withEntry = entryOf(step, "with");
			const ref = withEntry && withEntry.val ? scalarOf(withEntry.val, "ref").trim() : "";
			if (ref && ref.includes("${{") && !BASE_REF.test(ref)) {
				findings.push({
					key: `${displayPath}:${scopeName}`,
					text: `${displayPath}: ${scopeName}: checkout ref '${ref}' is neither a literal nor the base branch`
				});
			}
			const repository = withEntry && withEntry.val ? scalarOf(withEntry.val, "repository").trim() : "";
			if (repository && repository.includes("${{") && !CHECKOUT_REPOSITORY.test(repository)) {
				findings.push({
					key: `${displayPath}:${scopeName}`,
					text: `${displayPath}: ${scopeName}: checkout repository '${repository}' is neither a literal nor github.repository`
				});
			}
		}
		// Join backslash-continued lines so a fetch split over lines is still one command.
		const run = scalarOf(step, "run").replace(/\\\r?\n\s*/g, " ");
		if (run && (PULL_FETCH.test(run) || NODE_PULL_REF.test(run))) {
			findings.push({ key: `${displayPath}:${scopeName}`, text: `${displayPath}: ${scopeName}: a pull/* ref in a script` });
		}
	}
	return findings;
}

/** Findings for rule 2 in one node action source file. */
export function checkNodePullRefs(displayPath, source) {
	const global = new RegExp(NODE_PULL_REF.source, "g");
	return [...source.matchAll(global)].map(() => ({
		key: `${displayPath}:script`,
		text: `${displayPath}: a pull/* ref fetch or gh pr checkout in a node action`
	}));
}

// ── Rule 3: interpolation into scripts ──────────────────────────────────────

/** `${{ ... }}` expressions in a script, scanned quote-aware. */
export function extractExpressions(text) {
	const out = [];
	for (let j = 0; j < text.length; j++) {
		if (text[j] !== "$" || text[j + 1] !== "{" || text[j + 2] !== "{") continue;
		let k = j + 3;
		let quote = "";
		let content = "";
		while (k < text.length) {
			const ch = text[k];
			if (quote) {
				content += ch;
				if (ch === quote) quote = "";
				k++;
				continue;
			}
			if (ch === "'" || ch === '"') {
				quote = ch;
				content += ch;
				k++;
				continue;
			}
			if (ch === "}" && text[k + 1] === "}") {
				k += 2;
				break;
			}
			content += ch;
			k++;
		}
		out.push(content.trim());
		j = k - 1;
	}
	return out;
}

// github.event / github.head_ref (dot or bracket form), and the outputs of steps and needs (also
// whole-object use such as toJSON(steps.x.outputs), and bracket access).
const UNSAFE_EXPRESSION =
	/\bgithub\.event\b|\bgithub\s*\[\s*['"](?:event|head_ref)['"]\s*\]|\bgithub\.head_ref\b|\bsteps\.[\w-]+\.outputs\b|\bneeds\.[\w-]+\.outputs\b|\b(?:steps|needs)\s*\[/i;

/** Findings for rule 3 in one list of steps. */
export function checkInterpolation(displayPath, scopeName, steps) {
	const findings = [];
	for (const step of steps) {
		const scripts = [];
		const run = entryOf(step, "run");
		if (run && run.val && run.val.t === "scalar") scripts.push(run.val);
		const withEntry = entryOf(step, "with");
		const script = withEntry && withEntry.val ? entryOf(withEntry.val, "script") : undefined;
		if (script && script.val && script.val.t === "scalar") scripts.push(script.val);
		for (const s of scripts) {
			for (const expression of extractExpressions(s.value)) {
				if (UNSAFE_EXPRESSION.test(expression)) {
					findings.push({
						key: `${displayPath}\0${expression}`,
						text: `${displayPath}:${s.line}: '${expression}' interpolated into a script (${scopeName}); pass it through env:`
					});
				}
			}
		}
	}
	return findings;
}

// ── Allow-list application ──────────────────────────────────────────────────

function applyAllowlist(findings, list, matches) {
	const live = [];
	for (const f of findings) {
		const entry = list.find((a) => matches(a, f));
		if (entry) {
			entry.used = true;
			entry.seen = (entry.seen || 0) + 1;
		} else live.push(f);
	}
	return live;
}

function staleEntries(list, label) {
	return list.filter((a) => !a.used).map((a) => `stale ${label} allow-list entry: ${JSON.stringify(a.match ?? a)} (${a.reason})`);
}

/** Entries that pin an expected number of matches must still see exactly that many. */
function countMismatches(list, label) {
	return list
		.filter((a) => a.count !== undefined && a.used && a.seen !== a.count)
		.map((a) => `${label} allow-list entry ${JSON.stringify(a.match)} expects ${a.count} match(es) but found ${a.seen}`);
}

// ── Fixtures ────────────────────────────────────────────────────────────────

console.log("fixtures:");
{
	const wf = (text) => parseYaml(text);
	const roots = (text) => new Map([["w.yml", wf(text)]]);
	const gatedJob = "if: github.event_name != 'pull_request_target' || github.event.pull_request.head.repo.full_name == github.repository";

	ok(
		"an ungated job on pull_request_target is flagged",
		checkUngatedJobs(roots("on:\n  pull_request_target:\njobs:\n  a:\n    runs-on: x\n")).length === 1
	);
	ok(
		"the same-repo test clears it",
		checkUngatedJobs(roots(`on:\n  pull_request_target:\njobs:\n  a:\n    ${gatedJob}\n    runs-on: x\n`)).length === 0
	);
	ok("a workflow without the trigger is not scanned", checkUngatedJobs(roots("on:\n  push:\njobs:\n  a:\n    runs-on: x\n")).length === 0);
	ok(
		"a job pinned to issue_comment is not reachable from a fork pull request",
		checkUngatedJobs(
			roots("on:\n  pull_request_target:\n  issue_comment:\njobs:\n  a:\n    if: github.event_name == 'issue_comment'\n    runs-on: x\n")
		).length === 0
	);
	ok(
		"a job that needs a gated job is gated",
		checkUngatedJobs(
			roots(`on:\n  pull_request_target:\njobs:\n  a:\n    ${gatedJob}\n    runs-on: x\n  b:\n    needs: a\n    runs-on: x\n`)
		).length === 0
	);
	ok(
		"a needs job that overrides with always() is flagged",
		checkUngatedJobs(
			roots(
				`on:\n  pull_request_target:\njobs:\n  a:\n    ${gatedJob}\n    runs-on: x\n  b:\n    needs: a\n    if: always()\n    runs-on: x\n`
			)
		).length === 1
	);
	{
		const callers = new Map([
			[
				"caller.yml",
				wf(
					"on:\n  pull_request_target:\njobs:\n  c:\n    if: github.event.pull_request.head.repo.full_name == github.repository\n    uses: org/repo/.github/workflows/reuse.yml@v4\n"
				)
			],
			["reuse.yml", wf("on:\n  workflow_call:\njobs:\n  r:\n    runs-on: x\n")]
		]);
		ok(
			"an ungated job in a reusable called from a pull_request_target caller is flagged",
			checkUngatedJobs(callers)
				.map((f) => f.key)
				.join() === "reuse.yml:r"
		);
	}
	{
		const callers = new Map([
			["caller.yml", wf("on:\n  workflow_dispatch:\njobs:\n  c:\n    uses: ./.github/workflows/reuse.yml\n")],
			["reuse.yml", wf("on:\n  workflow_call:\njobs:\n  r:\n    runs-on: x\n")]
		]);
		ok("a reusable only reachable from other triggers is not flagged", checkUngatedJobs(callers).length === 0);
	}

	const steps = (text) => stepsOf(wf(text).entries.find((e) => e.key === "jobs").val.entries[0].val);
	const job = (stepText) => `on:\n  push:\njobs:\n  j:\n    runs-on: x\n    steps:\n${stepText}`;
	ok(
		"a checkout of the pull request head ref is flagged",
		checkCheckouts(
			"f",
			"j",
			steps(job("      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n"))
		).length === 1
	);
	ok(
		"a checkout-code step with a head_ref is flagged",
		checkCheckouts(
			"f",
			"j",
			steps(
				job(
					"      - uses: CLDMV/.github/.github/actions/common/steps/checkout-code@v4\n        with:\n          ref: ${{ github.head_ref }}\n"
				)
			)
		).length === 1
	);
	ok(
		"a literal ref passes",
		checkCheckouts("f", "j", steps(job("      - uses: actions/checkout@v4\n        with:\n          ref: next\n"))).length === 0
	);
	ok(
		"the base ref passes",
		checkCheckouts(
			"f",
			"j",
			steps(job("      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.base.ref }}\n"))
		).length === 0
	);
	ok("a checkout with no ref passes", checkCheckouts("f", "j", steps(job("      - uses: actions/checkout@v4\n"))).length === 0);
	ok(
		"a git fetch of a pull ref is flagged",
		checkCheckouts("f", "j", steps(job("      - run: git fetch origin pull/${PR}/head:pr\n"))).length === 1
	);
	ok(
		"a git fetch of refs/pull is flagged",
		checkCheckouts("f", "j", steps(job("      - run: |\n          git fetch origin refs/pull/1/head\n"))).length === 1
	);
	ok("a git fetch of a branch passes", checkCheckouts("f", "j", steps(job("      - run: git fetch origin next\n"))).length === 0);

	ok(
		"github.event.* inside run is flagged",
		checkInterpolation("f", "j", steps(job("      - run: echo ${{ github.event.pull_request.title }}\n"))).length === 1
	);
	ok(
		"github.head_ref inside run is flagged",
		checkInterpolation("f", "j", steps(job("      - run: git checkout ${{ github.head_ref }}\n"))).length === 1
	);
	ok(
		"a step output inside run is flagged",
		checkInterpolation("f", "j", steps(job("      - id: a\n        run: echo\n      - run: echo ${{ steps.a.outputs.v }}\n"))).length === 1
	);
	ok(
		"an expression inside a script input is flagged",
		checkInterpolation(
			"f",
			"j",
			steps(
				job(
					"      - uses: actions/github-script@v7\n        with:\n          script: |\n            const t = '${{ github.event.issue.title }}';\n"
				)
			)
		).length === 1
	);
	ok(
		"the same value through env passes",
		checkInterpolation("f", "j", steps(job('      - env:\n          T: ${{ github.event.pull_request.title }}\n        run: echo "$T"\n')))
			.length === 0
	);
	ok(
		"github.event_name and inputs are not flagged",
		checkInterpolation("f", "j", steps(job("      - run: echo ${{ github.event_name }} ${{ inputs.x }} ${{ github.repository }}\n")))
			.length === 0
	);
	ok(
		"an expression after a string containing braces is still seen",
		extractExpressions("${{ format('}}', 'x') }} ${{ github.head_ref }}").length === 2
	);

	// Rule 1: the shape of the `if:`.
	const ungated = (cond) => checkUngatedJobs(roots(`on:\n  pull_request_target:\njobs:\n  a:\n    if: ${cond}\n    runs-on: x\n`)).length;
	const SAME = "github.event.pull_request.head.repo.full_name == github.repository";
	ok(
		"a fork-only if on a pull_request_target job is flagged",
		ungated("github.event.pull_request.head.repo.full_name != github.repository") === 1
	);
	ok("the same-repo test alone passes", ungated(SAME) === 0);
	ok("an event pin to pull_request_target is flagged", ungated("github.event_name == 'pull_request_target'") === 1);
	ok("an OR around the gate is flagged", ungated(`${SAME} || github.actor == 'x'`) === 1);
	ok("always() ORed with the gate is flagged", ungated(`always() || ${SAME}`) === 1);
	ok("a pull_request pin ORed with true is flagged", ungated("github.event_name == 'pull_request' || true") === 1);
	ok(
		"a pull_request_target pin ORed with another event pin is flagged",
		ungated("github.event_name == 'pull_request_target' || github.event_name == 'issue_comment'") === 1
	);
	ok("the standard OR form passes", ungated(`github.event_name != 'pull_request_target' || ${SAME}`) === 0);
	ok(
		"a parenthesized OR of pins and a gated AND passes",
		ungated(`github.event_name == 'issue_comment' || (github.event_name == 'pull_request_target' && ${SAME})`) === 0
	);
	ok("an AND with one gating operand passes", ungated(`github.actor == 'x' && ${SAME}`) === 0);
	ok(
		"a pull_request pin ANDed with the fork-only test passes",
		ungated("github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository") === 0
	);
	ok("an OR inside a string is not split", splitTopLevel("a == 'x||y' || b", "||").length === 2);
	{
		const multiline = checkUngatedJobs(
			roots(
				`on:\n  pull_request_target:\njobs:\n  a:\n    if: |\n      ${SAME} &&\n      github.event.pull_request.draft == false\n    runs-on: x\n`
			)
		);
		ok("a multiline if: | with the gate passes", multiline.length === 0);
		const multilineBad = checkUngatedJobs(
			roots(
				`on:\n  pull_request_target:\njobs:\n  a:\n    if: |\n      github.event.pull_request.draft == false ||\n      ${SAME}\n    runs-on: x\n`
			)
		);
		ok("a multiline if: | whose OR has an ungated side is flagged", multilineBad.length === 1);
	}

	// Rule 2: repository, continuation lines, node actions.
	ok(
		"a checkout of another repository expression is flagged",
		checkCheckouts(
			"f",
			"j",
			steps(
				job(
					"      - uses: actions/checkout@v4\n        with:\n          repository: ${{ github.event.pull_request.head.repo.full_name }}\n"
				)
			)
		).length === 1
	);
	ok(
		"a checkout of github.repository passes",
		checkCheckouts(
			"f",
			"j",
			steps(job("      - uses: actions/checkout@v4\n        with:\n          repository: ${{ github.repository }}\n"))
		).length === 0
	);
	ok(
		"a git fetch split over a continued line is flagged",
		checkCheckouts("f", "j", steps(job("      - run: |\n          git fetch origin \\\n            refs/pull/1/head\n"))).length === 1
	);
	ok("gh pr checkout in a run is flagged", checkCheckouts("f", "j", steps(job("      - run: gh pr checkout 5\n"))).length === 1);
	ok(
		"a node action fetching pull/<n>/head is flagged",
		checkNodePullRefs("a.mjs", 'run("git", ["fetch", "origin", `pull/${n}/head`]);').length === 1
	);
	ok("a node action fetching refs/pull is flagged", checkNodePullRefs("a.mjs", 'git(["fetch", `+refs/pull/${n}/head:x`]);').length === 1);
	ok("a node action running gh pr checkout is flagged", checkNodePullRefs("a.mjs", 'run("gh", ["pr", "checkout", "5"]);').length === 1);
	ok("a pull request URL in a node action is not", checkNodePullRefs("a.mjs", "const url = `${server}/${repo}/pull/${n}`;").length === 0);

	// Rule 3: needs outputs, and a composite action's runs.steps.
	ok(
		"a needs output inside run is flagged",
		checkInterpolation("f", "j", steps(job("      - run: echo ${{ needs.a.outputs.v }}\n"))).length === 1
	);
	{
		const composite = parseYaml(
			"name: x\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo ${{ github.head_ref }}\n    - uses: actions/checkout@v4\n      with:\n        ref: ${{ github.head_ref }}\n"
		);
		const compositeSteps = stepsOf(composite);
		ok("a composite action's runs.steps are read", compositeSteps.length === 2);
		ok("rule 3 sees an expression in a composite step", checkInterpolation("a.yml", "composite", compositeSteps).length === 1);
		ok("rule 2 sees a head ref checkout in a composite step", checkCheckouts("a.yml", "composite", compositeSteps).length === 1);
	}

	// Allow-lists: an entry that matches nothing must fail the run.
	{
		const list = [{ match: "gone.yml:job", reason: "no longer needed" }];
		ok("an allow-list entry that matched no finding is reported stale", staleEntries(list, "fixture").length === 1);
		applyAllowlist([{ key: "gone.yml:job", text: "t" }], list, (a, f) => a.match === f.key);
		ok("a matched entry is not stale", staleEntries(list, "fixture").length === 0);
	}

	// Round 2 fixtures.
	{
		const needsJob = (cond) =>
			checkUngatedJobs(
				roots(
					`on:\n  pull_request_target:\njobs:\n  a:\n    if: github.event.pull_request.head.repo.full_name == github.repository\n    runs-on: x\n  b:\n    needs: a\n    if: ${cond}\n    runs-on: x\n`
				)
			).length;
		ok(
			"success() ORed with a skipped-need check overrides the gate and is flagged",
			needsJob("success() || needs.a.result == 'skipped'") === 1
		);
		ok("a needs job with no status function stays gated", needsJob("needs.a.outputs.x == 'y'") === 0);
	}
	ok("event pins compare case-insensitively (other event)", falseOnForkPrt("github.event_name == 'Issue_Comment'") === true);
	ok(
		"event pins compare case-insensitively (pull_request_target is flagged)",
		falseOnForkPrt("github.event_name == 'Pull_Request_Target'") === false
	);
	ok(
		"the same-repo test compares case-insensitively",
		falseOnForkPrt("GitHub.Event.Pull_Request.Head.Repo.Full_Name == GitHub.Repository") === true
	);
	ok("the not-prt clause compares case-insensitively", falseOnForkPrt("github.event_name != 'PULL_REQUEST_TARGET'") === true);
	{
		const entry = { match: "a.mjs:script", count: 1, reason: "r", used: true, seen: 2 };
		ok("a pinned count that no longer matches is reported", countMismatches([entry], "fixture").length === 1);
		ok("a pinned count that matches is not", countMismatches([{ ...entry, seen: 1 }], "fixture").length === 0);
		ok(
			"two pull refs in one node action are two findings",
			checkNodePullRefs("a.mjs", "run(`pull/${a}/head`); run(`+refs/pull/${b}/head`);").length === 2
		);
	}
	ok(
		"a pull ref anywhere in a run script is flagged",
		checkCheckouts("f", "j", steps(job('      - run: |\n          url=refs/pull/${N}/head\n          echo "$url"\n'))).length === 1
	);
	ok(
		"a pull/<n>/head ref in a run script is flagged",
		checkCheckouts("f", "j", steps(job("      - run: git ls-remote origin pull/12/head\n"))).length === 1
	);
	ok(
		"a pull request URL in a run script is not",
		checkCheckouts("f", "j", steps(job("      - run: echo https://github.com/o/r/pull/12\n"))).length === 0
	);
	const inter = (expr) => checkInterpolation("f", "j", steps(job(`      - run: echo \${{ ${expr} }}\n`))).length;
	ok("whole steps outputs object is flagged", inter("toJSON(steps.x.outputs)") === 1);
	ok("steps outputs bracket access is flagged", inter("steps.x.outputs['v']") === 1);
	ok("github bracket event access is flagged", inter("github['event']['issue']['title']") === 1);
	ok("github.event bracket access is flagged", inter("github.event['issue']['title']") === 1);
	ok("whole github.event object is flagged", inter("toJSON(github.event)") === 1);
	ok("needs outputs bracket access is flagged", inter("needs.a.outputs['v']") === 1);
	ok("github.event_name is not flagged", inter("github.event_name") === 0);
}

// ── The real tree ───────────────────────────────────────────────────────────

function ymlFilesIn(dir, { recursive = false, only } = {}) {
	if (!fs.existsSync(dir)) return [];
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (recursive && entry.name !== "node_modules") out.push(...ymlFilesIn(full, { recursive, only }));
		} else if (/\.ya?ml$/.test(entry.name) && (!only || only.test(entry.name))) {
			out.push(full);
		}
	}
	return out;
}

const rel = (p) => path.relative(repoRoot, p).split(path.sep).join("/");
const parse = (file) => {
	try {
		return parseYaml(fs.readFileSync(file, "utf8"));
	} catch (error) {
		const skip = PARSE_SKIP_ALLOWLIST.find((a) => a.match === rel(file));
		if (skip) {
			skip.used = true;
			return null;
		}
		failures++;
		console.error(`  ❌ ${rel(file)}: parse error: ${error.message}`);
		return null;
	}
};

console.log("real tree:");
const workflowFiles = [
	...ymlFilesIn(path.join(repoRoot, ".github", "workflows")),
	...ymlFilesIn(path.join(repoRoot, "examples", "individual-repo-workflows"), { recursive: true })
];
const actionFiles = ymlFilesIn(path.join(repoRoot, ".github", "actions"), { recursive: true, only: /^action\.ya?ml$/ });

// Reusables and callers are resolved by basename; the example templates share
// basenames with nothing under .github/workflows, but check anyway.
const roots = new Map();
const displayOf = new Map();
const parsed = [];
for (const file of workflowFiles) {
	const root = parse(file);
	if (!root) continue;
	parsed.push({ file, root });
	const name = path.basename(file);
	// Only .github/workflows files can be a `uses:` target.
	if (rel(file).startsWith(".github/workflows/")) {
		roots.set(name, root);
		displayOf.set(name, rel(file));
	}
}
// Templates are callers too: scan them as roots keyed by their own path.
const templateRoots = new Map(
	parsed.filter(({ file }) => !rel(file).startsWith(".github/workflows/")).map(({ file, root }) => [rel(file), root])
);
const allRoots = new Map([...roots, ...templateRoots]);
const allDisplay = new Map([...displayOf, ...[...templateRoots.keys()].map((k) => [k, k])]);

let rule1 = checkUngatedJobs(allRoots, allDisplay);
rule1 = applyAllowlist(rule1, UNGATED_JOB_ALLOWLIST, (a, f) => a.match === f.key);
for (const f of rule1) ok(f.text, false);
ok("every job that can run on pull_request_target is kept off fork pull requests", rule1.length === 0);

const rule2 = [];
const rule3 = [];
for (const { file, root } of parsed) {
	const display = rel(file);
	for (const job of jobsOf(root)) {
		const steps = stepsOf(job.val);
		rule2.push(...checkCheckouts(display, job.key, steps));
		rule3.push(...checkInterpolation(display, `job ${job.key}`, steps));
	}
}
for (const file of actionFiles) {
	const root = parse(file);
	if (!root) continue;
	const display = rel(file);
	const steps = stepsOf(root);
	rule2.push(...checkCheckouts(display, "composite", steps));
	rule3.push(...checkInterpolation(display, "composite", steps));
}
function mjsFilesIn(dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules") out.push(...mjsFilesIn(full));
		} else if (/\.mjs$/.test(entry.name) && !/(^|\.)(test|e2e)\.mjs$/.test(entry.name)) {
			out.push(full);
		}
	}
	return out;
}
for (const file of mjsFilesIn(path.join(repoRoot, ".github", "actions"))) {
	rule2.push(...checkNodePullRefs(rel(file), fs.readFileSync(file, "utf8")));
}

const live2 = applyAllowlist(rule2, CHECKOUT_ALLOWLIST, (a, f) => (a.match instanceof RegExp ? a.match.test(f.key) : a.match === f.key));
for (const f of live2) ok(f.text, false);
ok("no checkout takes a pull request ref and nothing fetches pull/* refs", live2.length === 0);

const live3 = applyAllowlist(rule3, INTERPOLATION_ALLOWLIST, (a, f) => `${a.file}\0${a.expression}` === f.key);
for (const f of live3) ok(f.text, false);
ok("no script interpolates event, head_ref or step-output values", live3.length === 0);

const stale = [
	...staleEntries(UNGATED_JOB_ALLOWLIST, "ungated-job"),
	...staleEntries(CHECKOUT_ALLOWLIST, "checkout"),
	...countMismatches(CHECKOUT_ALLOWLIST, "checkout"),
	...staleEntries(PARSE_SKIP_ALLOWLIST, "parse-skip"),
	...staleEntries(INTERPOLATION_ALLOWLIST, "interpolation")
];
for (const s of stale) ok(s, false);
ok("every allow-list entry still matches a finding", stale.length === 0);
ok(
	"every allow-list entry carries a reason",
	[...UNGATED_JOB_ALLOWLIST, ...CHECKOUT_ALLOWLIST, ...PARSE_SKIP_ALLOWLIST, ...INTERPOLATION_ALLOWLIST].every(
		(a) => typeof a.reason === "string" && a.reason.trim().length > 0
	)
);

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("pull-request-target-guard: all checks passed");
