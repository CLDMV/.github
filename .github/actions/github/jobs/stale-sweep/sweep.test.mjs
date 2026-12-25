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
import { effectiveLastActivity } from "./classifier.mjs";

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
		if ([].concat(state.failing).includes(method + " " + p)) {
			fs.writeFileSync(file, JSON.stringify(state));
			return json(500, { message: "Server Error" });
		}
		state.item.updated_at = iso();
		if (p === "/issues/1/labels") {
			for (const name of input.labels) {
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
			state.item.labels = state.item.labels.filter((l) => l.name !== "stale");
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
function simulate({ isPR = false, labels = ["status: needs information"] } = {}) {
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
	let state = { item, events: [], comments: [], calls: [], failing: "" };
	let exitCode = 0;
	const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
	save();
	return {
		/**
		 * Run the sweep on a day; returns the writes it made. `failing` is a request
		 * that fails (or a list of them), `meanwhile` what changed on the item after it was listed,
		 * `remaining` what is left of the request allowance.
		 */
		async sweep(day, { failing = "", meanwhile = {}, dryRun = false, remaining = 5000, message } = {}) {
			Object.assign(state, { calls: [], failing, meanwhile, remaining });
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

for (const { what, isPR, stale, close } of [
	{ what: "issue", isPR: false, stale: 60, close: 14 },
	{ what: "PR", isPR: true, stale: 30, close: 7 }
]) {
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
	eq(await sim.sweep(60, { failing: "POST /issues/1/labels" }), MARK, "a label that fails is tried after the comment");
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
	{ what: "PR", isPR: true, stale: 30, close: 7 }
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
		eq(await sim.sweep(stale + close + 1), UNSTALE, `${what}: ${change} keeps it open`);
		sim.end();
	}
	const sim = simulate({ isPR });
	await sim.sweep(stale);
	eq(await sim.sweep(stale + close + 1), CLOSE, `${what}: the sweep's own notice and label alone still lead to a close`);
	sim.end();
}

for (const { what, isPR, stale, close } of [
	{ what: "issue", isPR: false, stale: 60, close: 14 },
	{ what: "PR", isPR: true, stale: 30, close: 7 }
]) {
	const run = async (label, expected, apply, options = {}) => {
		const sim = simulate({ isPR });
		await sim.sweep(stale, options);
		apply(sim);
		eq(await sim.sweep(stale + close + 1, options), expected, `${what}: ${label}`);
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
	eq(await rounds.sweep(stale + 2, mention), UNSTALE, `${what}: with a mention, activity removes the label`);
	eq(await rounds.sweep(2 * stale + 3, mention), MARK, `${what}: with a mention, it is marked again`);
	eq(await rounds.sweep(2 * stale + close + 4, mention), CLOSE, `${what}: with a mention, and then closed`);
	rounds.end();

	// An earlier round's label pair inside the lookback removes the label once, not every round.
	const pair = simulate({ isPR });
	await pair.sweep(stale);
	pair.eventAfterLabel(-30, { event: "labeled", label: { name: "stale" } });
	pair.eventAfterLabel(-20, { event: "unlabeled", label: { name: "stale" } });
	eq(await pair.sweep(stale + 1), UNSTALE, `${what}: an old stale label pair just before the label counts`);
	eq(await pair.sweep(2 * stale + 2), MARK, `${what}: the next round marks it`);
	eq(await pair.sweep(2 * stale + close + 3), CLOSE, `${what}: and closes it`);
	pair.end();
}

for (const { what, isPR, close } of [
	{ what: "issue", isPR: false, close: 14 },
	{ what: "PR", isPR: true, close: 7 }
]) {
	// A maintainer sets `stale` and another label in one go, on day 1.
	const maintainer = { login: "maintainer" };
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
		await run("closes after the grace period", CLOSE, () => {});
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
			state.events.push({ event: "labeled", label: { name: "stale" }, actor: { login: "sweeper[bot]" }, created_at: at });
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
	eq(await sim.sweep(30), MARK, "a PR needs no waiting label to be marked");
	eq(await sim.sweep(38), CLOSE, "or closed");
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
				item.events.push({ event: "labeled", label: { name }, actor: { login: "sweeper[bot]" }, created_at: iso() });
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
		events: [{ event: "labeled", label: { name: "stale" }, actor: { login: "sweeper[bot]" }, created_at: day(10) }],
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
