#!/usr/bin/env node
/**
 * @fileoverview Unit tests for the stale-sweep classifier and its default
 * exemption lists. Run directly: `node test.mjs` in this directory. Exits
 * non-zero on failure.
 * @module @cldmv/.github.github.jobs.stale-sweep.test
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Action, classify, buildConfig } from "./classifier.mjs";
import { sweepBlocker } from "./classifier.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../..");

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

/** Read an input's `default:` from a flow-style `name: { ..., default: "x" }` line. */
function flowDefault(file, input) {
	const text = fs.readFileSync(path.join(repoRoot, file), "utf8");
	const m = text.match(new RegExp(`^\\s*${input}:\\s*\\{[^}]*default:\\s*"([^"]*)"`, "m"));
	return m ? m[1] : null;
}

// Config built from the action's real defaults, so the tests exercise what a
// caller that overrides nothing actually gets.
const actionYml = ".github/actions/github/jobs/stale-sweep/action.yml";
const defaults = {
	exempt_issue_labels: flowDefault(actionYml, "exempt_issue_labels"),
	exempt_pr_labels: flowDefault(actionYml, "exempt_pr_labels")
};
const config = buildConfig((name) => defaults[name] ?? "");

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-09-28T00:00:00Z");
const issue = (labels, extra = {}) => ({ number: 1, labels: labels.map((name) => ({ name })), assignees: [], milestone: null, ...extra });
const run = (item, { isPR = false, staleDaysAgo = null, inactiveDays = 400 } = {}) =>
	classify({
		item,
		isPR,
		config,
		staleAddedAtMs: staleDaysAgo == null ? null : now - staleDaysAgo * DAY,
		lastActivityMs: now - inactiveDays * DAY,
		nowMs: now
	});

console.log("classify — baseline (no exemption):");
eq(run(issue([])).action, Action.MARK_STALE, "inactive issue is marked stale");
eq(run(issue(["stale"]), { staleDaysAgo: 20 }).action, Action.CLOSE, "stale issue past the grace period is closed");

console.log("classify — `pinned` exempts:");
eq(run(issue(["pinned"])).action, Action.SKIP, "inactive pinned issue is skipped, not marked stale");
eq(run(issue(["Pinned"])).action, Action.SKIP, "label match is case-insensitive");
eq(run(issue(["pinned"]), { isPR: true }).action, Action.SKIP, "inactive pinned PR is skipped");
const pinnedStale = run(issue(["pinned", "stale"]), { staleDaysAgo: 20 });
eq(pinnedStale.action, Action.UNSTALE, "pinned issue already marked stale is un-staled, not closed");
eq(pinnedStale.reason.includes("exempt label: pinned"), true, "un-stale reason names the exemption");

console.log("classify — other exemptions also clear an existing stale label:");
eq(
	run(issue(["stale"], { assignees: [{ login: "someone" }] }), { staleDaysAgo: 20 }).action,
	Action.UNSTALE,
	"assigned + stale → un-stale"
);
eq(run(issue(["stale"], { milestone: { title: "v5" } }), { staleDaysAgo: 20 }).action, Action.UNSTALE, "milestoned + stale → un-stale");
eq(run(issue(["status: blocked"])).action, Action.SKIP, "`status: blocked` (the real org label) exempts");
eq(run(issue(["help wanted"])).action, Action.SKIP, "`help wanted` (the real org label) exempts");
eq(run(issue(["good first issue"])).action, Action.SKIP, "`good first issue` (the real org label) exempts");
eq(run(issue(["release: deferred"])).action, Action.SKIP, "`release: deferred` (the real org label) exempts an issue");
const deferredStale = run(issue(["release: deferred", "stale"]), { staleDaysAgo: 20 });
eq(deferredStale.action, Action.UNSTALE, "deferred issue already marked stale is un-staled, not closed");
eq(
	run(issue(["release: deferred"]), { isPR: true }).action,
	Action.MARK_STALE,
	"`release: deferred` is for issues only: it doesn't exempt a PR"
);
eq(run(issue(["type: dependencies"]), { isPR: true }).action, Action.SKIP, "`type: dependencies` PR exempts");

console.log("defaults — match the org label set and stay in sync:");
const orgLabels = new Set(
	JSON.parse(fs.readFileSync(path.join(repoRoot, "data/github-labels.json"), "utf8")).map((l) => l.name.toLowerCase())
);
for (const name of ["pinned", "help wanted", "good first issue", "status: blocked"]) {
	eq(config.exemptIssueLabels.includes(name), true, `issue default exempts \`${name}\``);
	eq(orgLabels.has(name), true, `\`${name}\` exists in data/github-labels.json`);
}
eq(config.exemptIssueLabels.includes("release: deferred"), true, "issue default exempts `release: deferred`");
eq(orgLabels.has("release: deferred"), true, "`release: deferred` exists in data/github-labels.json");
eq(config.exemptPrLabels.includes("release: deferred"), false, "PR default doesn't exempt `release: deferred`");
for (const name of ["status: confirmed", "status: in progress"]) {
	eq(config.exemptIssueLabels.includes(name), true, `issue default exempts \`${name}\``);
	eq(orgLabels.has(name), true, `\`${name}\` exists in data/github-labels.json`);
	eq(run(issue([name])).action, Action.SKIP, `an inactive \`${name}\` issue is skipped, not marked stale`);
	eq(
		run(issue([name, "stale"]), { staleDaysAgo: 20 }).action,
		Action.UNSTALE,
		`a \`${name}\` issue already marked is un-staled, not closed`
	);
	eq(config.exemptPrLabels.includes(name), false, `PR default doesn't exempt \`${name}\``);
}
for (const name of ["pinned", "status: blocked", "type: dependencies"]) {
	eq(config.exemptPrLabels.includes(name), true, `PR default exempts \`${name}\``);
	eq(orgLabels.has(name), true, `\`${name}\` exists in data/github-labels.json`);
}
// Label sync maps names AND aliases to canonical labels, later entries winning —
// so a name that is also another label's alias gets renamed away (`pinned` used
// to be a `semver: explicit` alias). No name/alias may collide.
const owners = new Map();
for (const label of JSON.parse(fs.readFileSync(path.join(repoRoot, "data/github-labels.json"), "utf8"))) {
	for (const key of [label.name, ...(label.aliases ?? [])].map((k) => k.toLowerCase())) {
		if (!owners.has(key)) owners.set(key, new Set());
		owners.get(key).add(label.name);
	}
}
const collisions = [...owners].filter(([, names]) => names.size > 1).map(([key, names]) => `${key} → ${[...names].join(" / ")}`);
eq(collisions, [], "no label name or alias maps to two different labels");

for (const input of ["exempt_issue_labels", "exempt_pr_labels"]) {
	eq(flowDefault(".github/workflows/reusable-stale.yml", input), defaults[input], `reusable-stale.yml ${input} default matches action.yml`);
}

console.log("only_issue_labels — only issues that wait for somebody else are swept:");
const WAITING = ["status: needs information", "status: can't reproduce"];
const onlyDefault = flowDefault(actionYml, "only_issue_labels");
eq(onlyDefault, WAITING.join(","), "action.yml default is the two waiting labels");
eq(
	flowDefault(".github/workflows/reusable-stale.yml", "only_issue_labels"),
	onlyDefault,
	"reusable-stale.yml only_issue_labels default matches action.yml"
);
eq(
	fs
		.readFileSync(path.join(repoRoot, ".github/workflows/reusable-stale.yml"), "utf8")
		.includes("only_issue_labels: ${{ inputs.only_issue_labels }}"),
	true,
	"reusable-stale.yml passes only_issue_labels to the action"
);
for (const name of WAITING) eq(orgLabels.has(name), true, `\`${name}\` exists in data/github-labels.json`);

const inputs = { ...defaults, only_issue_labels: onlyDefault ?? "" };
const waiting = buildConfig((name) => inputs[name] ?? "");
const sweep = (labels, { extra = {}, ...opts } = {}, cfg = waiting) =>
	classify({
		item: issue(labels, extra),
		isPR: opts.isPR ?? false,
		config: cfg,
		staleAddedAtMs: opts.staleDaysAgo == null ? null : now - opts.staleDaysAgo * DAY,
		lastActivityMs: now - (opts.inactiveDays ?? 400) * DAY,
		nowMs: now
	});

for (const name of WAITING) {
	eq(sweep([name]).action, Action.MARK_STALE, `\`${name}\` is marked stale`);
	eq(sweep([name.toUpperCase()]).action, Action.MARK_STALE, `\`${name}\` matches in any case`);
	eq(sweep([name, "stale"], { staleDaysAgo: 20 }).action, Action.CLOSE, `\`${name}\` past 14 days is closed`);
	eq(sweep([name, "stale"], { staleDaysAgo: 5 }).action, Action.SKIP, `\`${name}\` within 14 days waits`);
}
eq(sweep([]).action, Action.SKIP, "an issue with no labels is left alone");
eq(sweep(["type: bug", "status: in progress"]).action, Action.SKIP, "a bug in progress is left alone");
for (const staleDaysAgo of [5, 20]) {
	const result = sweep(["type: bug", "stale"], { staleDaysAgo });
	eq(result.action, Action.UNSTALE, `no longer qualifying, ${staleDaysAgo} days stale → un-stale, not closed`);
	eq(result.reason.includes(WAITING[0]), true, `the reason names what is missing (${staleDaysAgo} days)`);
}
const exemptWaiting = sweep(["pinned", WAITING[0], "stale"], { staleDaysAgo: 20 });
eq(exemptWaiting.action, Action.UNSTALE, "exempt + qualifying + stale → un-stale");
eq(exemptWaiting.reason.includes("exempt label: pinned"), true, "the exemption is the reason");
eq(sweep(["pinned", WAITING[0]]).action, Action.SKIP, "exempt + qualifying is not marked");
eq(sweep([WAITING[0]], { extra: { assignees: [{ login: "someone" }] } }).action, Action.SKIP, "assigned + qualifying is not marked");
eq(
	sweep([WAITING[0], "stale"], { staleDaysAgo: 20, inactiveDays: 3 }).action,
	Action.UNSTALE,
	"a comment after the stale label → un-stale, not closed"
);
const everyIssue = buildConfig((name) => ({ ...inputs, only_issue_labels: "" })[name] ?? "");
eq(sweep([], {}, everyIssue).action, Action.MARK_STALE, "empty input: any issue is marked stale");
eq(sweep(["stale"], { staleDaysAgo: 20 }, everyIssue).action, Action.CLOSE, "empty input: any stale issue is closed");
for (const labels of [[], [WAITING[0]]]) {
	const which = labels.length ? "with" : "without";
	eq(sweep(labels, { isPR: true }).action, Action.MARK_STALE, `PR ${which} a waiting label is marked stale`);
	eq(
		sweep([...labels, "stale"], { isPR: true, staleDaysAgo: 61 }).closing,
		true,
		`stale PR ${which} a waiting label gets the closing mark`
	);
}

console.log("pull requests — the closing mark:");
/** An input's default, quoted or not. */
const anyDefault = (file, input) => {
	const text = fs.readFileSync(path.join(repoRoot, file), "utf8");
	const m = text.match(new RegExp(`^\\s*${input}:\\s*\\{.*default:\\s*(?:"([^"]*)"|([^\\s,}]+))\\s*\\}`, "m"));
	return m ? (m[1] ?? m[2]) : null;
};
const reusable = ".github/workflows/reusable-stale.yml";
const fallback = buildConfig(() => "");
for (const [input, key, expected] of [
	["days_before_pr_stale", "daysBeforePrStale", "30"],
	["days_before_pr_closing", "daysBeforePrClosing", "60"],
	["days_before_pr_close", "daysBeforePrClose", "7"],
	["closing_pr_label", "closingPrLabel", "stale: closing"]
]) {
	eq(anyDefault(actionYml, input), expected, `action.yml ${input} default`);
	eq(anyDefault(reusable, input), expected, `reusable-stale.yml ${input} default`);
	eq(String(fallback[key]), expected, `buildConfig falls back to the same ${input}`);
}
const reusableText = fs.readFileSync(path.join(repoRoot, reusable), "utf8");
for (const input of ["days_before_pr_closing", "closing_pr_label", "closing_pr_message"]) {
	eq(reusableText.includes(`${input}: \${{ inputs.${input} }}`), true, `reusable-stale.yml passes ${input} on`);
}
const daysIn = (text) => (text ?? "").match(/\d+(?= days)/g);
for (const [input, days] of [
	["stale_issue_message", ["60", "14"]],
	// A first mark is followed by the closing one, closing minus stale days later.
	["stale_pr_message", ["30", String(60 - 30), "7"]],
	["closing_pr_message", ["60", "7"]],
	["close_pr_message", ["7"]]
]) {
	eq(daysIn(flowDefault(actionYml, input)), days, `the days in ${input} match the defaults`);
	eq(flowDefault(reusable, input), flowDefault(actionYml, input), `reusable-stale.yml ${input} default matches action.yml`);
}
eq(orgLabels.has("stale: closing"), true, "`stale: closing` exists in data/github-labels.json");
let clash = "";
try {
	buildConfig((name) => (name === "closing_pr_label" ? "Stale" : ""));
} catch (error) {
	clash = error.message;
}
eq(clash.includes("closing_pr_label"), true, "the two marks can't share a label");
eq(run(issue([]), { isPR: true }).closing, true, "a PR quiet for 400 days gets the closing mark");
eq(run(issue([]), { isPR: true, inactiveDays: 45 }).closing, false, "a PR quiet for 45 days gets the first mark only");
eq(run(issue([]), {}).closing, false, "an issue never gets a closing mark");

const marked = (args) =>
	classify({
		item: issue(["stale"]),
		isPR: true,
		config,
		staleAddedAtMs: now - 40 * DAY,
		lastActivityMs: now - 400 * DAY,
		nowMs: now,
		...args
	});
eq(marked({ staleByBot: true }).closing, true, "`stale` from the sweep: the closing mark 30 days after it");
eq(marked({}).action, Action.SKIP, "`stale` from anyone else: the full 60 days after it");

console.log("release pull requests:");
const branches = { head: "next", headRepo: "example-org/example", base: "main", baseRepo: "example-org/example", defaultBranch: "main" };
const blocker = (facts, isPR = true) => sweepBlocker({ item: issue([]), isPR, config, branches: facts });
for (const head of ["next", "hotfixes"]) eq(blocker({ ...branches, head }), "release pull request", `${head} into the default branch`);
for (const [what, facts] of [
	["a fork's next", { headRepo: "someone/example" }],
	["a deleted head repo", { headRepo: null }],
	["another base", { base: "dev" }],
	["another head", { head: "feat/x" }],
	["a head differing in case", { head: "Next" }]
]) {
	eq(blocker({ ...branches, ...facts }), null, what);
}
eq(blocker(undefined), null, "no branch facts");
eq(blocker(branches, false), null, "an issue");
eq(
	classify({
		item: issue(["stale", "stale: closing"]),
		isPR: true,
		config,
		branches,
		staleAddedAtMs: now - 400 * DAY,
		markedAtMs: now - 300 * DAY,
		lastActivityMs: now - 500 * DAY,
		nowMs: now
	}).action,
	Action.UNSTALE,
	"old marks come off"
);

console.log("numbers — a bad one stops the run and never closes:");
for (const input of [
	"days_before_issue_stale",
	"days_before_issue_close",
	"days_before_pr_stale",
	"days_before_pr_closing",
	"days_before_pr_close",
	"operations_per_run"
]) {
	for (const bad of ["abc", "-1", "Infinity"]) {
		let message = "";
		try {
			buildConfig((name) => (name === input ? bad : ""));
		} catch (error) {
			message = error.message;
		}
		eq(message.includes(input), true, `${input}: "${bad}" is refused by name`);
	}
	eq(typeof buildConfig((name) => (name === input ? "0" : "")), "object", `${input}: 0 is accepted`);
}
const broken = { ...config, daysBeforePrClose: NaN, daysBeforeIssueClose: NaN };
const old = { staleAddedAtMs: now - 400 * DAY, markedAtMs: now - 300 * DAY, lastActivityMs: now - 500 * DAY, nowMs: now };
eq(
	classify({ item: issue(["stale", "stale: closing"]), isPR: true, config: broken, ...old }).action,
	Action.SKIP,
	"a PR isn't closed on a bad number"
);
eq(classify({ item: issue(["stale"]), isPR: false, config: broken, ...old }).action, Action.SKIP, "nor an issue");

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
