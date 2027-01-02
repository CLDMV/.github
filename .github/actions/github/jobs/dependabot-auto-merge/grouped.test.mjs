/**
 * @fileoverview Grouped Dependabot updates: the real action and the redirector
 * against a stubbed GitHub API. A group is approved only when every package in
 * it is a patch or minor update. Run: `node grouped.test.mjs`.
 * @module @cldmv/.github.github.jobs.dependabot-auto-merge.grouped-test
 */

import fs from "node:fs";
import path from "node:path";
import { checks, runAction, scratch } from "../../../git/utilities/test-repo.mjs";
import { parseGroupedBump } from "./_impl.mjs";

const { eq, done } = checks();
const SHA = "a".repeat(40);

/** A package entry: name, from, to, and what Dependabot calls the update (absent for indirect packages). */
const pkg = (name, from, to, type) => ({ name, from, to, type });

/** The commit message Dependabot writes for a group. `lines` replaces the "Updates …" lines. */
function message(title, packages, { lines } = {}) {
	const updates = lines || packages.map((p) => `Updates \`${p.name}\` from ${p.from} to ${p.to}\n- [Release notes](https://example.com)\n`);
	const entries = packages.map((p) =>
		[
			`- dependency-name: ${p.name.startsWith("@") ? `"${p.name}"` : p.name}`,
			`  dependency-version: ${p.to}`,
			`  dependency-type: ${p.type ? "direct:development" : "indirect"}`,
			...(p.type ? [`  update-type: version-update:semver-${p.type}`] : []),
			"  dependency-group: some-group"
		].join("\n")
	);
	return `${title}\n\nBumps the group:\n\n${updates.join("\n")}\n---\nupdated-dependencies:\n${entries.join("\n")}\n...\n\nSigned-off-by: dependabot[bot] <support@github.com>`;
}

const PATCH = "deps: bump the patch group across 1 directory with 2 updates";
const MINOR = "deps: bump the minor group across 1 directory with 2 updates";
const SECURITY = "chore(deps-dev): bump the npm_and_yarn group across 1 directory with 2 updates";
const TWO_DIRS = "deps: bump the minor group across 2 directories with 2 updates";
const a = pkg("@eslint/css", "2.0.1", "2.0.4", "patch");
const b = pkg("eslint", "10.14.0", "10.17.0", "minor");
const major = pkg("vite", "7.3.1", "8.0.0", "major");

const allowed = [
	["every package a patch", PATCH, [message(PATCH, [a, pkg("globals", "17.14.0", "17.14.1", "patch")])], "patch", 2],
	["patch plus minor", MINOR, [message(MINOR, [a, b])], "minor", 2],
	[
		"indirect packages, which carry no update type",
		SECURITY,
		[message(SECURITY, [pkg("qs", "6.15.1", "6.16.1"), pkg("tmp", "0.2.5", "0.2.7")])],
		"minor",
		2
	],
	[
		"several directories, one package in both",
		TWO_DIRS,
		[
			message(TWO_DIRS, [a, b, b], {
				lines: [
					"Updates `@eslint/css` from 2.0.1 to 2.0.4",
					"Updates `eslint` from 10.14.0 to 10.17.0",
					"Bumps the minor group with 1 update in the /docs directory:",
					"Updates `eslint` from 10.16.0 to 10.17.0",
					"| Package | From | To |",
					"| --- | --- | --- |",
					"| [eslint](https://example.com/eslint) | `10.16.0` | `10.17.0` |"
				]
			})
		],
		"minor",
		2
	],
	[
		"one package on different majors in two directories",
		TWO_DIRS,
		[message(TWO_DIRS, [a, pkg("x", "1.0.0", "1.1.0", "minor"), pkg("x", "2.4.0", "2.5.0", "minor")])],
		"minor",
		2
	],
	["two commits", MINOR, [message(MINOR, [a]), message(MINOR, [b])], "minor", 2]
];

const declined = [
	["one major among them", MINOR, [message(MINOR, [a, b, major])], "major"],
	["an indirect major", SECURITY, [message(SECURITY, [pkg("qs", "6.15.1", "6.16.1"), pkg("tmp", "0.2.5", "1.0.0")])], "major"],
	[
		"a major in the second directory only",
		TWO_DIRS,
		[
			message(TWO_DIRS, [b, b], {
				lines: ["Updates `eslint` from 10.14.0 to 10.17.0", "Updates `eslint` from 9.39.0 to 10.17.0"]
			})
		],
		"major"
	],
	["a major in the second commit", MINOR, [message(MINOR, [a]), message(MINOR, [major])], "major"],
	["Dependabot calls it major, the versions don't", MINOR, [message(MINOR, [a, pkg("x", "1.0.0", "1.1.0", "major")])], "major"],
	[
		"an indirect package listed at a second, major version",
		SECURITY,
		[message(SECURITY, [pkg("x", "1.0.0", "1.1.0"), pkg("x", "1.0.0", "2.0.0")], { lines: ["Updates `x` from 1.0.0 to 1.1.0"] })],
		"major"
	],
	[
		"versions in a group's title",
		"deps: bump x from 1.0.0 to 1.0.1 in the g group across 2 directories",
		[message(MINOR, [major])],
		"major"
	],
	["a group whose title doesn't say so", "deps: bump vite from 8.0.0 to 8.0.1", [message(MINOR, [major])], "major"],
	[
		"a package only in the text",
		MINOR,
		[message(MINOR, [a], { lines: ["Updates `@eslint/css` from 2.0.1 to 2.0.4", "Updates `y` from 1.0.0 to 1.0.1"] })],
		null
	],
	[
		"a package only in the table",
		MINOR,
		[message(MINOR, [a], { lines: ["| [vite](https://example.com) | `7.3.1` | `8.0.0` |", "Updates `@eslint/css` from 2.0.1 to 2.0.4"] })],
		null
	],
	[
		"a removed package that isn't listed",
		MINOR,
		[message(MINOR, [a], { lines: ["Updates `@eslint/css` from 2.0.1 to 2.0.4", "Removes `y`"] })],
		null
	],
	["a version with four parts", MINOR, [message(MINOR, [a, pkg("x", "1.2.3.4", "1.2.3.9")])], null],
	[
		"text after the versions",
		MINOR,
		[message(MINOR, [pkg("x", "1.2.3", "9.0.0")], { lines: ["Updates `x` from 1.2.3 to 9 (see to 1.2.4)"] })],
		null
	],
	["one version that isn't a full version", MINOR, [message(MINOR, [a, pkg("actions/cache", "4", "5", "minor")])], null],
	["one package without a version line", MINOR, [message(MINOR, [a, b], { lines: ["Updates `eslint` from 10.14.0 to 10.17.0"] })], null],
	[
		"a removed package",
		MINOR,
		[message(MINOR, [a, b], { lines: ["Updates `@eslint/css` from 2.0.1 to 2.0.4", "Removes `eslint`"] })],
		null
	],
	["one unknown update type", MINOR, [message(MINOR, [a, pkg("x", "1.0.0", "1.1.0", "epoch")])], null],
	[
		"a version line for a package that isn't listed",
		MINOR,
		[message(MINOR, [a], { lines: ["Updates `@eslint/css` from 2.0.1 to 2.0.4", "Updates `vite` from latest to next"] })],
		null
	],
	["a package list that was cut off", MINOR, [message(MINOR, [a, b]).replace(/\n\.\.\.[\s\S]*$/, "")], null],
	["no package list", MINOR, [`${MINOR}\n\nUpdates \`eslint\` from 10.14.0 to 10.17.0`], null],
	["an empty package list", MINOR, [message(MINOR, [])], null],
	["a second commit without a package list", MINOR, [message(MINOR, [a]), "deps: something else"], null],
	["no commits", MINOR, [], null]
];

console.log("parseGroupedBump:");
for (const [name, , messages, type, count] of allowed) eq(parseGroupedBump(messages), { type, count }, name);
for (const [name, , messages, type] of declined) eq(parseGroupedBump(messages)?.type ?? null, type, name);
eq(parseGroupedBump([message(MINOR, [a, b]).replace(/\n/g, "\r\n")]), { type: "minor", count: 2 }, "Windows line endings");
eq(parseGroupedBump(undefined), null, "no messages");

const root = scratch("grouped-auto-merge-");

/** Run the real action for a PR with this title and these commit messages. */
function run(title, messages, env = {}) {
	const shas = messages.map((_, i) => (i === messages.length - 1 ? SHA : String(i).repeat(40)));
	const pr = {
		number: 1,
		node_id: "PR_1",
		state: "open",
		title,
		user: { login: "dependabot[bot]" },
		head: { ref: "dependabot/npm_and_yarn/next/group", sha: SHA },
		base: { ref: "next", repo: { default_branch: "master" } }
	};
	const commits = messages.map((text, i) => ({
		sha: shas[i],
		author: { login: "dependabot[bot]" },
		committer: { login: "web-flow" },
		commit: { message: text, verification: { verified: true } }
	}));
	const rules = [
		{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } },
		{ type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true, allowed_merge_methods: ["merge"] } }
	];
	const dir = fs.mkdtempSync(path.join(root, "pr-"));
	const event = path.join(dir, "event.json");
	const log = path.join(dir, "calls");
	const summary = path.join(dir, "summary");
	fs.writeFileSync(event, JSON.stringify({ pull_request: pr }));
	fs.writeFileSync(log, "");
	const stub = `import fs from "node:fs";
const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
const data = ${JSON.stringify({ pr, commits, rules, activity: [{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" }, after: SHA }] })};
globalThis.fetch = async (url, init = {}) => {
	const method = init.method || "GET";
	fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, url: String(url), body: init.body ? JSON.parse(init.body) : null }) + "\\n");
	const at = String(url).replace("https://api.github.com/repos/o/r", "");
	if (at === "https://api.github.com/graphql") return json({ data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "x" } } } } });
	if (method === "GET" && at.startsWith("/pulls/1/commits")) return json(data.commits);
	if (method === "GET" && at === "/pulls/1") return json(data.pr);
	if (method === "GET" && at.startsWith("/activity")) return json(data.activity);
	if (method === "GET" && at === "/rules/branches/next") return json(data.rules);
	if (method === "POST" && at === "/pulls/1/reviews") return json({ id: 1 });
	throw new Error("unexpected " + method + " " + url);
};`;
	const result = runAction("github/jobs/dependabot-auto-merge/action.mjs", {
		root,
		cwd: dir,
		stub,
		env: {
			GITHUB_EVENT_PATH: event,
			GITHUB_REPOSITORY: "o/r",
			GITHUB_STEP_SUMMARY: summary,
			INPUT_GITHUB_TOKEN: "t",
			...env
		}
	});
	const calls = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
	return {
		status: result.status,
		log: result.log,
		approval: calls.find((c) => c.url.endsWith("/pulls/1/reviews") && c.method === "POST")?.body ?? null,
		enabled: calls.some((c) => c.body?.query?.includes("enablePullRequestAutoMerge")),
		summary: fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : ""
	};
}

try {
	console.log("the action, updates that merge on their own:");
	for (const [name, title, messages, type, count] of allowed) {
		const result = run(title, messages);
		eq([result.status, result.enabled, result.approval?.commit_id], [0, true, SHA], name, result.log);
		eq(
			[result.approval?.body, result.summary.includes(`${type} group of ${count} packages`)],
			[`Auto-approved by CLDMV-bot: ${type} group of ${count} packages.`, true],
			"  and says what it approved"
		);
	}

	console.log("the action, updates that wait for a person:");
	for (const [name, title, messages] of declined.filter(([, , messages]) => messages.length > 0)) {
		const result = run(title, messages);
		eq([result.status, result.enabled, result.approval], [0, false, null], name, result.log);
	}

	console.log("bump_types still decides:");
	let result = run(MINOR, [message(MINOR, [a, b])], { INPUT_BUMP_TYPES: "patch" });
	eq([result.status, result.enabled, result.approval], [0, false, null], "a minor group is skipped when only patch is allowed", result.log);

	console.log("titles that aren't a group:");
	const single = "deps: bump eslint from 10.11.0 to 10.17.0";
	result = run(single, [`${single}\n\nBumps [eslint](https://example.com) from 10.11.0 to 10.17.0.`]);
	eq(
		[result.enabled, result.approval?.body],
		[true, "Auto-approved by CLDMV-bot: minor bump from 10.11.0 to 10.17.0."],
		"a single update is handled as before",
		result.log
	);
	result = run("deps: something else", ["deps: something else"]);
	eq([result.enabled, result.approval], [false, null], "a title without versions or a group is skipped as before", result.log);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
done("grouped updates");
