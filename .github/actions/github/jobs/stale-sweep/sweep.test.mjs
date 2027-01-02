// @Project: @cldmv/.github
// @Filename: /.github/actions/github/jobs/stale-sweep/sweep.test.mjs
// @Date: 2026-12-25
// @Author: Shinrai
// @Last modified: 2026-12-25
// @Copyright: CLDMV

// @fileoverview Runs the whole sweep on one item over several days, against a
// stand-in for GitHub that keeps labels, comments, events and `updated_at` the
// way GitHub does. Checks that the sweep doesn't take its own work for
// activity, and that somebody else's still counts.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { unstale } from "./actor.mjs";
import { buildConfig, effectiveLastActivity, itemMarks } from "./classifier.mjs";

const execFileP = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
function eq(actual, expected, label) {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${label}`);
	} else {
		failures++;
		console.error(`  ❌ ${label}\n     expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}
}

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-01-01T00:00:00Z");

// Loaded into the sweep's process: a clock set to SWEEP_NOW that moves on by
// one second per write, and a fetch that works on the item in SWEEP_STATE.
const STUB = `
	import fs from "node:fs";
	let now = Number(process.env.SWEEP_NOW);
	Date.now = () => now;
	const file = process.env.SWEEP_STATE;
	const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
	const iso = () => new Date(now).toISOString();
	const sweeper = { login: "sweeper[bot]", type: "Bot" };
	const json = (status, body) =>
		new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	globalThis.fetch = async (url, { method = "GET", body } = {}) => {
		const { pathname, searchParams } = new URL(url);
		const p = pathname.replace("/repos/example-org/example", "");
		const state = read();
		if (method === "GET") {
			if (p === "/issues") return json(200, state.item.state === "open" && searchParams.get("page") === "1" ? [state.item] : []);
			if ([].concat(state.failing).includes(method + " " + p)) return json(500, { message: "Server Error" });
			if (p === "/pulls") {
				const ref = searchParams.get("head")?.split(":")[1];
				// Forks are listed too, so that the sweep's own look at the repo is tested.
				const size = Number(searchParams.get("per_page"));
				const start = (Number(searchParams.get("page")) - 1) * size;
				const list = json(200, state.pulls.filter((pull) => pull.head.ref === ref).slice(start, start + size));
				list.headers.set("x-ratelimit-remaining", state.remaining);
				return list;
			}
			if (p === "/issues/1") return json(200, { ...state.item, ...state.meanwhile });
			if (p === "/issues/1/events") {
				const size = Number(searchParams.get("per_page"));
				const start = (Number(searchParams.get("page") || 1) - 1) * size;
				const page = json(200, state.events.slice(start, start + size));
				page.headers.set("x-ratelimit-remaining", state.remaining);
				return page;
			}
			if (p === "/issues/1/comments") {
				const since = Date.parse(searchParams.get("since") || 0);
				return json(200, state.comments.filter((c) => Date.parse(c.updated_at || c.created_at) >= since));
			}
			return json(404, { message: "Not Found" });
		}
		now += 1000;
		const input = body ? JSON.parse(body) : {};
		state.calls.push(method + " " + p);
		if ([].concat(state.failing).includes(method + " " + p) || state.once === method + " " + p) {
			state.once = "";
			fs.writeFileSync(file, JSON.stringify(state));
			return json(500, { message: "Server Error" });
		}
		state.item.updated_at = iso();
		if (p === "/issues/1/labels") {
			const names = state.order.reversed ? [...input.labels].reverse() : input.labels;
			for (const [index, name] of names.entries()) {
				if (index > 0) now += state.order.gap || 0;
				state.item.labels.push({ name });
				state.events.push({ event: "labeled", label: { name }, actor: sweeper, created_at: iso() });
			}
			// A mention in the notice is reported with the mentioned person as actor.
			if (state.comments.at(-1)?.body.includes("@")) {
				for (const event of ["mentioned", "subscribed"]) {
					state.events.push({ event, actor: { login: "someone" }, created_at: iso() });
				}
			}
			// updated_at can be a moment later than the event.
			state.item.updated_at = new Date(now + 2000).toISOString();
		} else if (method === "DELETE") {
			const name = decodeURIComponent(p.split("/").at(-1));
			state.item.labels = state.item.labels.filter((l) => l.name !== name);
			state.events.push({ event: "unlabeled", label: { name }, actor: sweeper, created_at: iso() });
		} else if (p === "/issues/1/comments") {
			state.comments.push({ body: input.body, user: sweeper, created_at: iso() });
		} else if (method === "PATCH") {
			Object.assign(state.item, input);
		}
		fs.writeFileSync(file, JSON.stringify(state));
		return json(200, {});
	};
`;

/** One open item, last active on day 0, and the means to run the sweep on it. */
function simulate({ isPR = false, labels = ["status: needs information"], branches = {}, others = 0 } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "stale-sweep-"));
	const stateFile = path.join(root, "state.json");
	const stubFile = path.join(root, "stub.mjs");
	fs.writeFileSync(stubFile, STUB);
	const item = {
		number: 1,
		title: "Example",
		state: "open",
		labels: labels.map((name) => ({ name })),
		assignees: [],
		milestone: null,
		updated_at: new Date(START).toISOString(),
		...(isPR ? { pull_request: {} } : {})
	};
	const { head = "feat/x", base = "master", from = "example-org/example", defaultBranch = "master" } = branches;
	const pull = {
		number: 1,
		head: { ref: head, repo: from ? { full_name: from } : null },
		base: { ref: base, repo: { full_name: "example-org/example", default_branch: defaultBranch } }
	};
	// `others` adds release pull requests with other numbers, to fill a page of the list.
	const release = { ...pull, number: 2, head: { ref: "next", repo: { full_name: "example-org/example" } } };
	const pulls = [...(isPR ? [pull] : []), ...Array(others).fill(release)];
	let state = { item, pulls, events: [], comments: [], calls: [], failing: "" };
	let exitCode = 0;
	const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
	save();
	return {
		/**
		 * Run the sweep on a day; returns the writes it made. `failing` is a request
		 * that fails (or a list of them), `meanwhile` what changed on the item after it was listed,
		 * `remaining` what is left of the request allowance.
		 */
		async sweep(day, { failing = "", once = "", order = {}, meanwhile = {}, dryRun = false, remaining = 5000, message } = {}) {
			Object.assign(state, { calls: [], failing, once, order, meanwhile, remaining });
			save();
			const env = {
				...process.env,
				GITHUB_REPOSITORY: "example-org/example",
				GITHUB_STEP_SUMMARY: path.join(root, "summary.md"),
				SWEEP_NOW: String(START + day * DAY),
				SWEEP_STATE: stateFile,
				INPUT_GITHUB_TOKEN: "tok",
				INPUT_DAYS_BEFORE_ISSUE_STALE: "60",
				INPUT_DAYS_BEFORE_ISSUE_CLOSE: "14",
				INPUT_STALE_ISSUE_LABEL: "stale",
				INPUT_STALE_ISSUE_MESSAGE: message ?? "Inactive for 60 days.",
				INPUT_CLOSE_ISSUE_MESSAGE: "Closed due to inactivity.",
				INPUT_DAYS_BEFORE_PR_STALE: "30",
				INPUT_DAYS_BEFORE_PR_CLOSE: "7",
				INPUT_STALE_PR_LABEL: "stale",
				INPUT_STALE_PR_MESSAGE: message ?? "Inactive for 30 days.",
				INPUT_CLOSE_PR_MESSAGE: "Closed due to inactivity.",
				INPUT_DAYS_BEFORE_PR_CLOSING: "60",
				INPUT_CLOSING_PR_LABEL: "stale: closing",
				INPUT_CLOSING_PR_MESSAGE: message ?? "Inactive for 60 days, closing in 7.",
				INPUT_ONLY_ISSUE_LABELS: "status: needs information,status: can't reproduce",
				INPUT_OPERATIONS_PER_RUN: "100",
				INPUT_DRY_RUN: String(dryRun)
			};
			const args = ["--import", `file://${stubFile}`, path.join(here, "action.mjs")];
			exitCode = await execFileP(process.execPath, args, { env }).then(
				() => 0,
				(error) => error.code
			);
			state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
			return state.calls.map((call) => call.replace("/issues/1", "").trim());
		},
		/** Somebody else does something on a day. */
		act(day, change) {
			const at = new Date(START + day * DAY).toISOString();
			change(state, at);
			state.item.updated_at = at;
			save();
		},
		/** Somebody comments a few seconds after the label was set. */
		commentAfterLabel(seconds) {
			const at = this.fromLabel(seconds);
			state.comments.push({ body: "Still happens.", user: { login: "someone" }, created_at: at });
			if (Date.parse(at) > Date.parse(state.item.updated_at)) state.item.updated_at = at;
			save();
		},
		/** Somebody does something without a comment, a few seconds after the label was set. */
		eventAfterLabel(seconds, event) {
			const at = this.fromLabel(seconds);
			// Events are kept oldest first.
			const later = state.events.findIndex((e) => Date.parse(e.created_at) > Date.parse(at));
			state.events.splice(later < 0 ? state.events.length : later, 0, { actor: { login: "someone" }, ...event, created_at: at });
			if (Date.parse(at) > Date.parse(state.item.updated_at)) state.item.updated_at = at;
			save();
		},
		/** A time some seconds from when the stale label was last set. */
		fromLabel(seconds) {
			const label = state.events.findLast((e) => e.event === "labeled" && e.label.name === "stale");
			return new Date(Date.parse(label.created_at) + seconds * 1000).toISOString();
		},
		/** The label event loses its actor, as with a deleted account. */
		dropLabelActor() {
			delete state.events.findLast((e) => e.event === "labeled").actor;
			save();
		},
		/** The exit code of the last run. */
		get exitCode() {
			return exitCode;
		},
		/** The names of the item's labels. */
		get labels() {
			return state.item.labels.map((l) => l.name);
		},
		get comments() {
			return state.comments.map((c) => c.body);
		},
		get open() {
			return state.item.state === "open";
		},
		get warnings() {
			return state.comments.filter((c) => c.body.startsWith("Inactive")).length;
		},
		end: () => fs.rmSync(root, { recursive: true, force: true })
	};
}

const MARK = ["POST /comments", "POST /labels"];
const CLOSE = ["PATCH", "POST /comments"];
const UNSTALE = ["DELETE /labels/stale"];
const UNSTALE_CLOSING = ["DELETE /labels/stale%3A%20closing"];
const UNSTALE_BOTH = [...UNSTALE_CLOSING, ...UNSTALE];

for (const { what, isPR, stale, close } of [{ what: "issue", isPR: false, stale: 60, close: 14 }]) {
	const sim = simulate({ isPR });
	eq(await sim.sweep(stale - 1), [], `${what}: nothing happens before day ${stale}`);
	eq(await sim.sweep(stale), MARK, `${what}: the comment is posted first, then the label`);
	eq(await sim.sweep(stale + 1), [], `${what}: the next day the label stays`);
	eq(await sim.sweep(stale + close - 1), [], `${what}: it stays open until the announced day`);
	eq(await sim.sweep(stale + close + 1), CLOSE, `${what}: it is closed after ${close} days`);
	eq(sim.open, false, `${what}: closed`);
	sim.end();
}

for (const [what, change] of [
	["a comment", (state, at) => state.comments.push({ body: "Still happens.", created_at: at })],
	["an edit", () => {}]
]) {
	const sim = simulate();
	await sim.sweep(60);
	sim.act(65, change);
	eq(await sim.sweep(66), UNSTALE, `${what} by somebody else removes the label`);
	eq(await sim.sweep(125), [], `after ${what}, the 60 days start again`);
	eq(await sim.sweep(127), MARK, `after ${what} and 60 more days it is marked again`);
	eq(sim.warnings, 2, `after ${what}, the second marking has its own warning`);
	eq(await sim.sweep(128), [], `after ${what}, the second marking stays`);
	eq(await sim.sweep(140), [], `after ${what}, it isn't closed before the second 14 days are over`);
	eq(await sim.sweep(142), CLOSE, `after ${what}, it is closed when they are`);
	sim.end();
}

{
	const sim = simulate();
	eq(await sim.sweep(60, { failing: "POST /issues/1/comments" }), ["POST /comments"], "without the warning there is no label");
	eq(await sim.sweep(61), MARK, "the next run marks it");
	sim.end();
}

{
	const sim = simulate();
	eq(
		await sim.sweep(60, { failing: "POST /issues/1/labels" }),
		[...MARK, "POST /labels"],
		"a label that fails is tried again after the comment"
	);
	eq(sim.exitCode, 1, "and the run fails when it fails twice");
	eq(await sim.sweep(75), [], "without the label nothing is closed");
	sim.end();
}

{
	const sim = simulate();
	eq(await sim.sweep(60, { dryRun: true }), [], "a dry run writes nothing");
	await sim.sweep(60);
	eq(await sim.sweep(75, { dryRun: true }), [], "nor when it would close");
	sim.end();
}

{
	const sim = simulate();
	sim.act(0, (state, at) => {
		state.events.push({ event: "labeled", label: { name: "stale" }, created_at: at });
		for (let i = 0; i < 250; i++) state.events.push({ event: "mentioned", created_at: at });
	});
	eq(await sim.sweep(60), MARK, "an item with 250 events, one of them an earlier stale label, is marked");
	eq(await sim.sweep(75, { remaining: 100 }), [], "it waits when there aren't enough requests left to read them all");
	eq(await sim.sweep(75), CLOSE, "and closed: the label is found on the last page");
	sim.end();
}

{
	const sim = simulate();
	const meanwhile = { updated_at: new Date(START + 60 * DAY).toISOString() };
	eq(await sim.sweep(60, { meanwhile }), [], "an item that changed after it was listed isn't marked");
	await sim.sweep(60);
	eq(await sim.sweep(75, { meanwhile: { updated_at: new Date(START + 75 * DAY).toISOString() } }), [], "nor closed");
	eq(await sim.sweep(75, { failing: "GET /issues/1" }), [], "nor closed when it can't be read again");
	eq(await sim.sweep(75, { failing: "GET /issues/1/comments" }), [], "nor closed when its comments can't be read");
	eq(await sim.sweep(75, { failing: "GET /issues/1/events" }), [], "nor closed when its events can't be read");
	eq(await sim.sweep(75), CLOSE, "the next run closes it");
	sim.end();
}

for (const seconds of [3, 30]) {
	const sim = simulate();
	await sim.sweep(60);
	sim.commentAfterLabel(seconds);
	eq(await sim.sweep(75), UNSTALE, `a comment ${seconds} seconds after the label keeps the item open`);
	sim.end();
}

for (const { what, isPR, stale, close } of [
	{ what: "issue", isPR: false, stale: 60, close: 14 },
	{ what: "PR", isPR: true, stale: 60, close: 7 }
]) {
	for (const [change, apply] of [
		["a reopen 2 seconds after the label", (sim) => sim.eventAfterLabel(2, { event: "reopened" })],
		["a relabel 2 seconds after the label", (sim) => sim.eventAfterLabel(2, { event: "labeled", label: { name: "type: bug" } })],
		["a comment 1 second before the label", (sim) => sim.commentAfterLabel(-1)],
		["a comment in the same second as the label", (sim) => sim.commentAfterLabel(0)]
	]) {
		const sim = simulate({ isPR });
		await sim.sweep(stale);
		apply(sim);
		eq(await sim.sweep(stale + close + 1), isPR ? UNSTALE_BOTH : UNSTALE, `${what}: ${change} keeps it open`);
		sim.end();
	}
	const sim = simulate({ isPR });
	await sim.sweep(stale);
	eq(await sim.sweep(stale + close + 1), CLOSE, `${what}: the sweep's own notice and label alone still lead to a close`);
	sim.end();
}

for (const { what, isPR, stale, close } of [
	{ what: "issue", isPR: false, stale: 60, close: 14 },
	{ what: "PR", isPR: true, stale: 60, close: 7 }
]) {
	const run = async (label, expected, apply, options = {}) => {
		const sim = simulate({ isPR });
		await sim.sweep(stale, options);
		apply(sim);
		eq(await sim.sweep(stale + close + 1, options), isPR && expected === UNSTALE ? UNSTALE_BOTH : expected, `${what}: ${label}`);
		sim.end();
	};
	const mention = { message: "Inactive, @someone." };
	await run("a notice with a mention still leads to a close", CLOSE, () => {}, mention);
	await run("a reopen 1 second before the label keeps it open", UNSTALE, (sim) => sim.eventAfterLabel(-1, { event: "reopened" }));
	await run("a relabel 1 second before the label keeps it open", UNSTALE, (sim) =>
		sim.eventAfterLabel(-1, { event: "labeled", label: { name: "type: bug" } })
	);
	await run("somebody's comment next to the notice keeps it open", UNSTALE, (sim) => sim.commentAfterLabel(-1));
	await run("a label event without an actor doesn't close", UNSTALE, (sim) => sim.dropLabelActor());

	const changed = simulate({ isPR });
	await changed.sweep(stale, { message: "Inactive on run 1." });
	eq(await changed.sweep(stale + close + 1, { message: "Inactive on run 2." }), CLOSE, `${what}: a changed notice still leads to a close`);
	changed.end();

	const rounds = simulate({ isPR });
	await rounds.sweep(stale, mention);
	rounds.act(stale + 1, () => {});
	eq(await rounds.sweep(stale + 2, mention), isPR ? UNSTALE_BOTH : UNSTALE, `${what}: with a mention, activity removes the label`);
	eq(await rounds.sweep(2 * stale + 3, mention), MARK, `${what}: with a mention, it is marked again`);
	eq(await rounds.sweep(2 * stale + close + 4, mention), CLOSE, `${what}: with a mention, and then closed`);
	rounds.end();

	// An earlier round's label pair inside the lookback removes the label once, not every round.
	const pair = simulate({ isPR });
	await pair.sweep(stale);
	pair.eventAfterLabel(-30, { event: "labeled", label: { name: "stale" } });
	pair.eventAfterLabel(-20, { event: "unlabeled", label: { name: "stale" } });
	eq(await pair.sweep(stale + 1), isPR ? UNSTALE_BOTH : UNSTALE, `${what}: an old stale label pair just before the label counts`);
	eq(await pair.sweep(2 * stale + 2), MARK, `${what}: the next round marks it`);
	eq(await pair.sweep(2 * stale + close + 3), CLOSE, `${what}: and closes it`);
	pair.end();
}

for (const { what, isPR, close } of [
	{ what: "issue", isPR: false, close: 14 },
	{ what: "PR", isPR: true, close: 7 }
]) {
	// A maintainer sets `stale` and another label in one go, on day 1.
	const maintainer = { login: "maintainer", type: "User" };
	for (const names of [
		["priority: low", "stale"],
		["stale", "priority: low"]
	]) {
		const labelled = () => {
			const sim = simulate({ isPR });
			sim.act(1, (state, at) => {
				for (const name of names) {
					state.item.labels.push({ name });
					state.events.push({ event: "labeled", label: { name }, actor: maintainer, created_at: at });
				}
			});
			return sim;
		};
		const run = async (label, expected, apply) => {
			const sim = labelled();
			apply(sim);
			eq(await sim.sweep(close + 2), expected, `${what}, ${names.join(" then ")}: ${label}`);
			sim.end();
		};
		if (isPR) {
			const sim = labelled();
			eq(await sim.sweep(62), MARK, `${what}, ${names.join(" then ")}: gets the closing mark`);
			eq(await sim.sweep(69.01), CLOSE, `${what}, ${names.join(" then ")}: closes after the grace period`);
			sim.end();
		} else await run("closes after the grace period", CLOSE, () => {});
		await run("another person's relabel 1 second before removes the label", UNSTALE, (sim) =>
			sim.eventAfterLabel(-1, { event: "labeled", label: { name: "type: bug" } })
		);
		await run("the maintainer's own relabel 2 seconds later removes the label", UNSTALE, (sim) =>
			sim.eventAfterLabel(2, { event: "labeled", label: { name: "type: bug" }, actor: maintainer })
		);
	}
}

{
	// Marked by the released code, which swept every issue: the label first, the notice a second later.
	const released = () => {
		const sim = simulate({ labels: [] });
		sim.act(60, (state, at) => {
			state.item.labels.push({ name: "stale" });
			state.events.push({ event: "labeled", label: { name: "stale" }, actor: { login: "sweeper[bot]", type: "Bot" }, created_at: at });
			const after = new Date(Date.parse(at) + 1000).toISOString();
			state.comments.push({ body: "Inactive for 60 days.", user: { login: "sweeper[bot]" }, created_at: after });
		});
		return sim;
	};
	for (const [how, failing] of [
		["with everything readable", ""],
		["without its events", "GET /issues/1/events"],
		["without its comments", "GET /issues/1/comments"]
	]) {
		const sim = released();
		eq(await sim.sweep(75, { failing }), UNSTALE, `marked without a waiting label, ${how}: the stale label is removed`);
		eq(await sim.sweep(400), [], `marked without a waiting label, ${how}: never marked or closed again`);
		eq(sim.open, true, `marked without a waiting label, ${how}: still open`);
		sim.end();
	}
}

for (const label of ["status: needs information", "status: can't reproduce"]) {
	const sim = simulate({ labels: [label] });
	eq(await sim.sweep(60), MARK, `\`${label}\`: marked`);
	eq(await sim.sweep(73), [], `\`${label}\`: waits out the grace period`);
	eq(await sim.sweep(75), CLOSE, `\`${label}\`: closed`);
	sim.end();

	const answered = simulate({ labels: [label] });
	await answered.sweep(60);
	answered.act(65, (state) => {
		state.item.labels = state.item.labels.filter((l) => l.name !== label);
	});
	eq(await answered.sweep(66), UNSTALE, `\`${label}\` removed during the grace period: the stale label goes`);
	eq(await answered.sweep(400), [], `\`${label}\` removed during the grace period: never marked or closed again`);
	eq(answered.open, true, `\`${label}\` removed during the grace period: still open`);
	answered.end();
}

{
	const sim = simulate({ isPR: true, labels: [] });
	eq(await sim.sweep(60), MARK, "a PR needs no waiting label to be marked");
	eq(await sim.sweep(68), CLOSE, "or closed");
	sim.end();
}

// Pull requests get two marks: \`stale\` at 30 days, \`stale: closing\` as well at 60.
const BOTH = ["stale", "stale: closing"];
const pr = (options = {}) => simulate({ isPR: true, labels: [], ...options });

{
	const sim = pr();
	const days = [];
	// One run a day, each a few seconds later than the last, as a schedule drifts.
	for (let day = 1; day <= 70 && sim.open; day++) {
		const calls = await sim.sweep(day + day / 10000);
		if (calls.length) days.push([day, calls, sim.labels]);
	}
	eq(
		days,
		[
			[30, MARK, ["stale"]],
			[60, MARK, BOTH],
			[67, CLOSE, BOTH]
		],
		"PR: marked on day 30, the closing mark on day 60, closed on day 67"
	);
	eq(
		sim.comments,
		["Inactive for 30 days.", "Inactive for 60 days, closing in 7.", "Closed due to inactivity."],
		"PR: three comments in total"
	);
	sim.end();
}

{
	const sim = pr();
	eq(await sim.sweep(29), [], "PR: nothing on day 29");
	eq(await sim.sweep(30), MARK, "PR: the first mark on day 30");
	eq(await sim.sweep(59), [], "PR: no closing mark on day 59");
	eq(await sim.sweep(60.01), MARK, "PR: the closing mark on day 60");
	eq(sim.labels, BOTH, "PR: `stale` stays on");
	eq(await sim.sweep(66), [], "PR: open 6 days after the closing mark");
	eq(await sim.sweep(67.02), CLOSE, "PR: closed 7 days after it");
	eq(sim.labels, BOTH, "PR: both labels stay on");
	sim.act(70, (state, at) => {
		state.item.state = "open";
		state.events.push({ event: "reopened", actor: { login: "someone" }, created_at: at });
	});
	eq(await sim.sweep(71), UNSTALE_BOTH, "PR: reopening takes both marks off");
	eq(await sim.sweep(100), [], "PR: and the count starts again");
	sim.end();
}

{
	const sim = pr();
	eq(await sim.sweep(100), MARK, "PR, unmarked for 100 days: one comment and one labelling");
	eq(sim.labels, BOTH, "PR, unmarked for 100 days: both labels");
	eq(sim.comments, ["Inactive for 60 days, closing in 7."], "PR, unmarked for 100 days: only the closing comment");
	eq(await sim.sweep(101), [], "PR, unmarked for 100 days: not closed the next day");
	eq(await sim.sweep(107.01), CLOSE, "PR, unmarked for 100 days: closed 7 days later");
	sim.end();
}

/** A pull request that has had `stale` alone, with its notice, since day 1. */
const staleOnly = () => {
	const sim = pr();
	sim.act(1, (state, at) => {
		state.item.labels.push({ name: "stale" });
		state.events.push({ event: "labeled", label: { name: "stale" }, actor: { login: "sweeper[bot]", type: "Bot" }, created_at: at });
		state.comments.push({ body: "Inactive for 30 days.", user: { login: "sweeper[bot]" }, created_at: at });
	});
	return sim;
};

{
	const sim = staleOnly();
	eq(await sim.sweep(101), MARK, "PR, `stale` for 100 days: gets the closing mark, isn't closed");
	eq(sim.labels, BOTH, "PR, `stale` for 100 days: both labels");
	sim.end();
}

const activity = [
	["a push", (sim, day) => sim.act(day, () => {})],
	["a review", (sim, day) => sim.act(day, () => {})],
	["a comment", (sim, day) => sim.act(day, (state, at) => state.comments.push({ body: "On it.", created_at: at }))],
	[
		"a label by another person",
		(sim, day) =>
			sim.act(day, (state, at) => {
				state.item.labels.push({ name: "type: bug" });
				state.events.push({ event: "labeled", label: { name: "type: bug" }, actor: { login: "someone" }, created_at: at });
			})
	]
];
const exemptions = [
	["`pinned`", (sim, day) => sim.act(day, (state) => state.item.labels.push({ name: "pinned" }))],
	["an assignee", (sim, day) => sim.act(day, (state) => (state.item.assignees = [{ login: "someone" }]))],
	["a milestone", (sim, day) => sim.act(day, (state) => (state.item.milestone = { title: "v5" }))]
];
for (const [what, apply] of [...activity, ...exemptions]) {
	const first = pr();
	await first.sweep(30);
	apply(first, 40);
	eq(await first.sweep(41), UNSTALE, `PR: ${what} after the first mark takes it off`);
	eq(await first.sweep(62), [], `PR: after ${what}, no closing mark`);
	first.end();

	const second = pr();
	await second.sweep(30);
	await second.sweep(60.01);
	apply(second, 62);
	eq(await second.sweep(63), UNSTALE_BOTH, `PR: ${what} after the closing mark takes both off`);
	eq(await second.sweep(68), [], `PR: after ${what}, not closed`);
	eq(second.open, true, `PR: after ${what}, still open`);
	second.end();
}

for (const [what, day] of [
	["the next day", 62],
	["long after", 200]
]) {
	const sim = pr();
	await sim.sweep(100);
	sim.act(61 + 40, (state) => (state.item.labels = state.item.labels.filter((l) => l.name !== "stale")));
	eq(await sim.sweep(day + 40), UNSTALE_CLOSING, `PR, closing mark left alone, ${what}: it goes, nothing is closed`);
	eq(sim.labels, [], `PR, closing mark left alone, ${what}: no marks left`);
	eq(sim.open, true, `PR, closing mark left alone, ${what}: open`);
	sim.end();
}

{
	const sim = pr();
	await sim.sweep(100);
	sim.act(101, () => {});
	eq(await sim.sweep(102, { failing: "DELETE /issues/1/labels/stale" }), UNSTALE_BOTH, "PR: the closing mark is taken off first");
	eq(sim.labels, ["stale"], "PR: `stale` is left when its removal fails");
	eq(await sim.sweep(103), UNSTALE, "PR: the next run takes it off");
	eq(await sim.sweep(110), [], "PR: and nothing is closed");
	sim.end();
}

{
	const sim = pr();
	const mention = { message: "Inactive, @someone." };
	await sim.sweep(30, mention);
	eq(await sim.sweep(60.01, mention), MARK, "PR: a mention in the first notice doesn't stop the closing mark");
	eq(await sim.sweep(67.02, mention), CLOSE, "PR: a mention in the closing notice doesn't stop the close");
	sim.end();
}

{
	const sim = simulate();
	await sim.sweep(60);
	eq(await sim.sweep(75, { failing: "PATCH /issues/1" }), ["PATCH"], "a close that fails posts no closing comment");
	eq([sim.open, sim.comments.length, sim.exitCode], [true, 1, 1], "the item stays open and the run fails");
	eq(await sim.sweep(76), CLOSE, "the next run closes it");
	sim.end();
}

{
	const sim = simulate();
	await sim.sweep(60);
	eq(await sim.sweep(75, { failing: "POST /issues/1/comments" }), CLOSE, "a closing comment is posted after the close");
	eq([sim.open, sim.exitCode], [false, 1], "if it fails the item stays closed and the run fails");
	sim.end();
}

// Several items, the first of which can't be commented on.
const MANY = `
	import fs from "node:fs";
	let now = Number(process.env.SWEEP_NOW);
	Date.now = () => now;
	const file = process.env.SWEEP_STATE;
	const iso = () => new Date(now).toISOString();
	const json = (status, body) =>
		new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	globalThis.fetch = async (url, { method = "GET", body } = {}) => {
		const { pathname, searchParams } = new URL(url);
		const p = pathname.replace("/repos/example-org/example", "");
		const state = JSON.parse(fs.readFileSync(file, "utf8"));
		const first = searchParams.get("page") === "1" || !searchParams.has("page");
		if (p === "/issues") return json(200, first ? state.items.filter((i) => i.state === "open") : []);
		if (p === "/pulls") return json(500, { message: "Server Error" });
		const [, , number, rest = ""] = p.match(/^\\/(issues)\\/(\\d+)(.*)$/);
		const item = state.items[number - 1];
		if (method === "GET") {
			if (rest === "/events") return json(200, first ? item.events : []);
			return json(200, rest === "/comments" ? item.comments : item);
		}
		now += 1000;
		state.calls.push("#" + number + " " + method + (rest ? " " + rest.split("/")[1] : ""));
		if (number === "1" && rest === "/comments") {
			fs.writeFileSync(file, JSON.stringify(state));
			return json(403, { message: "Forbidden" });
		}
		const input = body ? JSON.parse(body) : {};
		item.updated_at = iso();
		if (method === "PATCH") Object.assign(item, input);
		else if (method === "DELETE") item.labels = item.labels.filter((l) => l.name !== "stale");
		else if (rest === "/comments") item.comments.push({ body: input.body, user: { login: "sweeper[bot]" }, created_at: iso() });
		else {
			for (const name of input.labels) {
				item.labels.push({ name });
				item.events.push({ event: "labeled", label: { name }, actor: { login: "sweeper[bot]", type: "Bot" }, created_at: iso() });
			}
		}
		fs.writeFileSync(file, JSON.stringify(state));
		return json(200, {});
	};
`;

{
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "stale-sweep-many-"));
	const stateFile = path.join(root, "state.json");
	const stubFile = path.join(root, "stub.mjs");
	fs.writeFileSync(stubFile, MANY);
	const day = (n) => new Date(START + n * DAY).toISOString();
	const item = (number, extra = {}) => ({
		number,
		title: `Example ${number}`,
		state: "open",
		labels: [{ name: "status: needs information" }],
		assignees: [],
		milestone: null,
		updated_at: day(0),
		events: [],
		comments: [],
		...extra
	});
	// The third was marked on day 10 and answered on day 20.
	const answered = item(3, {
		labels: [{ name: "status: needs information" }, { name: "stale" }],
		updated_at: day(20),
		events: [{ event: "labeled", label: { name: "stale" }, actor: { login: "sweeper[bot]", type: "Bot" }, created_at: day(10) }],
		comments: [{ body: "Here you go.", user: { login: "someone" }, created_at: day(20) }]
	});
	fs.writeFileSync(stateFile, JSON.stringify({ items: [item(1), item(2), answered], calls: [] }));
	const sweep = async (n, cap = 100) => {
		const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
		fs.writeFileSync(stateFile, JSON.stringify({ ...state, calls: [] }));
		const summary = path.join(root, `summary-${n}-${cap}.md`);
		const env = {
			...process.env,
			GITHUB_REPOSITORY: "example-org/example",
			GITHUB_STEP_SUMMARY: summary,
			SWEEP_NOW: String(START + n * DAY),
			SWEEP_STATE: stateFile,
			INPUT_GITHUB_TOKEN: "tok",
			INPUT_STALE_ISSUE_MESSAGE: "Inactive for 60 days.",
			INPUT_CLOSE_ISSUE_MESSAGE: "Closed due to inactivity.",
			INPUT_OPERATIONS_PER_RUN: String(cap)
		};
		const args = ["--import", `file://${stubFile}`, path.join(here, "action.mjs")];
		const result = await execFileP(process.execPath, args, { env }).then(
			({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
			(error) => ({ code: error.code, output: error.stdout + error.stderr })
		);
		return {
			...result,
			calls: JSON.parse(fs.readFileSync(stateFile, "utf8")).calls,
			summary: fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : ""
		};
	};

	const capped = await sweep(60, 1);
	eq(capped.calls, ["#1 POST comments"], "a failed item counts towards the operations cap");

	const run = await sweep(60);
	eq(
		run.calls,
		["#1 POST comments", "#2 POST comments", "#2 POST labels", "#3 DELETE labels"],
		"one item's failed comment doesn't stop the others being marked and un-staled"
	);
	eq(run.code, 1, "the run fails at the end");
	eq(run.output.includes("::error::#1"), true, "the error names the item");
	eq(run.summary.includes("Failed: **1**"), true, "the summary counts it");

	const later = await sweep(75);
	eq(later.calls, ["#1 POST comments", "#2 PATCH", "#2 POST comments"], "nor being closed");
	eq(later.code, 1, "and the run still fails");
	// The pull requests can't be listed; the issue is swept all the same.
	fs.writeFileSync(stateFile, JSON.stringify({ items: [item(1, { pull_request: {} }), item(2)], calls: [] }));
	const blind = await sweep(400);
	eq(blind.calls, ["#2 POST comments", "#2 POST labels"], "without the pull request list, the PR is left and the issue is marked");
	eq(blind.code, 0, "a warning, not a failed run");
	eq(blind.output.includes("::warning::Could not list the pull requests"), true, "the log says so");
	eq(blind.summary.includes("pull requests"), true, "and so does the summary");
	fs.rmSync(root, { recursive: true, force: true });
}

/** `stale` put on an issue on a day by `actor`, without a comment. */
const labelOnly = (sim, day, actor) =>
	sim.act(day, (state, at) => {
		state.item.labels.push({ name: "stale" });
		state.events.push({ event: "labeled", label: { name: "stale" }, actor, created_at: at });
	});

{
	// Marked again by the released code, which left its comment out because an
	// identical one from the earlier round was there already.
	const sim = simulate();
	sim.act(0, (state, at) => state.comments.push({ body: "Inactive for 60 days.", user: { login: "sweeper[bot]" }, created_at: at }));
	labelOnly(sim, 60, { login: "sweeper[bot]", type: "Bot" });
	eq(await sim.sweep(75), UNSTALE, "issue, a bot's label without a fresh notice: the label comes off");
	eq(sim.open, true, "issue, a bot's label without a fresh notice: it isn't closed");
	eq(await sim.sweep(76), [], "issue, after that: nothing the next day");
	eq(await sim.sweep(135.02), MARK, "issue, after that: marked again, with a notice");
	eq(sim.warnings, 2, "issue, after that: the notice is posted although an identical one exists");
	eq(await sim.sweep(149.03), CLOSE, "issue, after that: and closed");
	sim.end();
}

{
	const sim = simulate();
	eq(await sim.sweep(60, { message: "" }), ["POST /labels"], "issue, no notice message: only the label");
	eq(await sim.sweep(75, { message: "" }), CLOSE, "issue, no notice message: it is closed, not unmarked again and again");
	sim.end();
}

{
	const sim = simulate();
	labelOnly(sim, 1, { login: "someone", type: "User" });
	eq(await sim.sweep(15.01), CLOSE, "issue, `stale` set by hand: closed after 14 days without a notice");
	sim.end();
}

{
	const original = globalThis.fetch;
	for (const [status, what] of [
		[500, "is reported"],
		[404, "means the label is gone already"]
	]) {
		globalThis.fetch = async () => new Response("{}", { status });
		const args = { owner: "example-org", repo: "example", token: "tok", item: { number: 404 }, label: "stale", labels: ["stale"] };
		const outcome = await unstale(args).then(
			() => "ignored",
			(error) => error.status
		);
		eq(outcome, status === 404 ? "ignored" : 500, `#404: a ${status} on removing the label ${what}`);
	}
	globalThis.fetch = original;
}

{
	const sim = simulate();
	eq(
		await sim.sweep(60, { once: "POST /issues/1/labels" }),
		[...MARK, "POST /labels"],
		"a label that fails once is added on the second try"
	);
	eq([sim.labels.includes("stale"), sim.exitCode], [true, 0], "and the run succeeds");
	sim.end();
}

/** `stale` put on a quiet pull request on day 1, by `actor`. */
const setByHand = (actor) => {
	const sim = pr();
	sim.act(1, (state, at) => {
		state.item.labels.push({ name: "stale" });
		state.events.push({ event: "labeled", label: { name: "stale" }, ...(actor ? { actor } : {}), created_at: at });
	});
	return sim;
};

for (const [who, actor] of [
	["a person", { login: "someone", type: "User" }],
	["nobody known", undefined]
]) {
	const sim = setByHand(actor);
	eq(await sim.sweep(31.01), [], `PR, stale set by ${who} on day 1: no closing mark on day 31`);
	eq(await sim.sweep(60), [], `PR, stale set by ${who} on day 1: none on day 60`);
	eq(await sim.sweep(61.01), MARK, `PR, stale set by ${who} on day 1: there on day 61`);
	eq(sim.labels, BOTH, `PR, stale set by ${who} on day 1: both labels`);
	sim.end();
}

{
	const sim = pr();
	eq(await sim.sweep(45), MARK, "PR first swept at 45 quiet days: the first mark");
	eq(sim.labels, ["stale"], "PR first swept at 45: that mark only");
	eq(await sim.sweep(74), [], "PR first swept at 45: no closing mark before 30 more days");
	eq(await sim.sweep(75.01), MARK, "PR first swept at 45: the closing mark 30 days later");
	eq(await sim.sweep(82), [], "PR first swept at 45: still open 6 days after it");
	eq(await sim.sweep(82.02), CLOSE, "PR first swept at 45: closed 7 days after it");
	sim.end();
}

{
	const sim = pr();
	await sim.sweep(100);
	sim.act(101, (state, at) => state.comments.push({ body: "On it.", user: { login: "someone" }, created_at: at }));
	sim.act(102, (state, at) => {
		for (const event of ["unlabeled", "labeled"]) {
			state.events.push({ event, label: { name: "stale" }, actor: { login: "someone", type: "User" }, created_at: at });
		}
	});
	eq(await sim.sweep(103), UNSTALE_BOTH, "PR: a comment, then `stale` set again after the closing mark, takes both off");
	eq(await sim.sweep(108), [], "PR: and it isn't closed");
	sim.end();
}

for (const [how, order] of [
	["`stale` first", {}],
	["`stale` last", { reversed: true }],
	["`stale` first, a second apart", { gap: 1000 }],
	["`stale` last, a second apart", { reversed: true, gap: 1000 }]
]) {
	const sim = pr();
	eq(await sim.sweep(100, { order }), MARK, `PR, both labels, ${how}: marked`);
	eq(await sim.sweep(101), [], `PR, both labels, ${how}: its own events aren't activity`);
	eq(await sim.sweep(107.02), CLOSE, `PR, both labels, ${how}: closed on time`);
	sim.end();
}

/** Marked by the released code: the label, then its notice a second later. */
const releasedMark = (sim, day) =>
	sim.act(day, (state, at) => {
		state.item.labels.push({ name: "stale" });
		state.events.push({ event: "labeled", label: { name: "stale" }, actor: { login: "sweeper[bot]", type: "Bot" }, created_at: at });
		const after = new Date(Date.parse(at) + 1000).toISOString();
		state.comments.push({ body: "Inactive.", user: { login: "sweeper[bot]" }, created_at: after });
	});

{
	const sim = pr();
	releasedMark(sim, 30);
	eq(await sim.sweep(31), UNSTALE, "PR marked by the released code: `stale` comes off once");
	eq(await sim.sweep(61.01), MARK, "PR marked by the released code: then a normal first mark");
	eq(await sim.sweep(91.02), MARK, "PR marked by the released code: the closing mark");
	eq(await sim.sweep(98.03), CLOSE, "PR marked by the released code: and the close");
	sim.end();

	const waiting = simulate();
	releasedMark(waiting, 60);
	eq(await waiting.sweep(61), UNSTALE, "issue marked by the released code: `stale` comes off once");
	eq(await waiting.sweep(121.01), MARK, "issue marked by the released code: then marked again");
	eq(await waiting.sweep(135.02), CLOSE, "issue marked by the released code: and closed");
	waiting.end();
}

{
	const config = buildConfig(() => "");
	const item = { labels: [{ name: "Stale: Closing" }, { name: "STALE" }] };
	eq(itemMarks({ item, isPR: true, config }).on, ["stale: closing", "stale"], "the marks on a pull request, closing one first");
	eq(itemMarks({ item, isPR: false, config }).on, ["stale"], "an issue has the one mark");
}

/** Both marks, put on by the sweep on day 1. */
const oldMarks = (sim, names = BOTH) =>
	sim.act(1, (state, at) => {
		for (const name of names) {
			state.item.labels.push({ name });
			state.events.push({ event: "labeled", label: { name }, actor: { login: "sweeper[bot]", type: "Bot" }, created_at: at });
		}
	});

for (const head of ["next", "hotfixes"]) {
	for (const defaultBranch of ["master", "main"]) {
		const what = `release PR, ${head} into ${defaultBranch}`;
		const release = () => pr({ branches: { head, base: defaultBranch, defaultBranch } });
		const sim = release();
		for (const day of [30, 60, 400]) eq(await sim.sweep(day), [], `${what}: not marked on day ${day}`);
		sim.end();

		const marked = release();
		oldMarks(marked);
		eq(await marked.sweep(100), UNSTALE_BOTH, `${what}: old marks come off, and it isn't closed`);
		eq(await marked.sweep(200), [], `${what}: and stay off`);
		marked.end();

		const stale = release();
		oldMarks(stale, ["stale"]);
		eq(await stale.sweep(100), UNSTALE, `${what}: a lone \`stale\` comes off`);
		stale.end();
	}
}

{
	const sim = pr({ branches: { head: "next", base: "master", defaultBranch: "dev" } });
	for (const day of [30, 60, 400])
		eq(await sim.sweep(day), [], `release PR, next into master where dev is the default: not marked on day ${day}`);
	sim.end();
}

for (const [what, branches] of [
	["a fork's next", { head: "next", from: "someone/example" }],
	["next of a deleted repo", { head: "next", from: null }],
	["next into another branch", { head: "next", base: "dev" }],
	["a feature branch into the default branch", { head: "feat/x" }],
	["`Next` into the default branch", { head: "Next" }],
	["next into trunk where main is the default", { head: "next", base: "trunk", defaultBranch: "main" }]
]) {
	const sim = pr({ branches });
	eq(await sim.sweep(30), MARK, `PR, ${what}: treated like any other`);
	sim.end();
}

for (const [how, options, run] of [
	["the list fails", {}, { failing: "GET /pulls" }],
	["the list is cut short", { others: 100 }, { remaining: 10 }],
	["the list is at the page cap", { others: 1000 }, {}]
]) {
	const sim = pr({ branches: { head: "next" }, ...options });
	eq(await sim.sweep(400, run), [], `PR, ${how}: not marked`);
	sim.end();

	const marked = pr(options);
	oldMarks(marked);
	eq(await marked.sweep(100, run), [], `PR, ${how}: not closed`);
	eq([marked.labels, marked.exitCode], [BOTH, 0], `PR, ${how}: left as it was`);
	// Past the page cap the list stays too long, run after run; the others are passing troubles.
	const lasting = options.others === 1000;
	eq(
		await marked.sweep(101),
		lasting ? [] : CLOSE,
		`PR, ${how}: ${lasting ? "still left the next day" : "closed by the next run that can read it"}`
	);
	marked.end();
}

{
	const sim = simulate();
	eq(await sim.sweep(60, { failing: "GET /pulls" }), MARK, "an issue isn't affected");
	sim.end();
}

// A comment or event right after the label counts, although `updated_at` is ignored there.
const added = START;
const at = (ms) => new Date(added + ms).toISOString();
eq(effectiveLastActivity({ updated_at: at(3000) }, [], added), added, "the label's own update is not activity");
eq(effectiveLastActivity({ updated_at: at(3000) }, [at(3000)], added), added + 3000, "a comment or event seconds after the label is");
eq(effectiveLastActivity({ updated_at: at(3000) }, [at(0)], added), added + 1, "one in the same second counts as after the label");
eq(effectiveLastActivity({ updated_at: at(6000) }, [], added), added + 6000, "an update more than five seconds later is");
eq(effectiveLastActivity({ updated_at: at(-5000) }, [], added), added - 5000, "an earlier update stays as it is");
eq(effectiveLastActivity({ updated_at: at(3000) }, []), added + 3000, "without a stale label every update counts");

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("stale-sweep run: all checks passed");
