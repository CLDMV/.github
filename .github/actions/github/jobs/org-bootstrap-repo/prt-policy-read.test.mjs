// @Project: @cldmv/.github
// @Filename: /.github/actions/github/jobs/org-bootstrap-repo/prt-policy-read.test.mjs
// @Date: 2026-12-25
// @Author: Shinrai
// @Last modified: 2026-12-25
// @Copyright: CLDMV

// @fileoverview Reading the Actions policies in the shape GitHub really sends:
// a `{ total_count, policies }` object whose entries have no conditions and no
// rules. Checks readPolicies() on its own and the whole bootstrap action, run
// as a child process with a stubbed fetch.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { evaluatePolicies, readPolicies } from "./prt-policy.mjs";

const execFileP = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const { workflow_patterns: patterns, allowed_events: events } = JSON.parse(
	fs.readFileSync(path.join(here, "../../../../../data/pull-request-target-workflows.json"), "utf8")
);

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const LIST = "/actions/policies?per_page=100";
const DETAIL = "/actions/policies/101";

// A list entry with the fields GitHub sends, and the same policy read by id.
const entry = {
	id: 101,
	name: "Allow pull_request_target",
	target: "actions",
	source_type: "Organization",
	source: "example-org",
	enforcement: "active",
	node_id: "MDE0OkFjdGlvbnNSdWxlc2V0MTAx",
	_links: { self: { href: "https://api.github.com/repos/example-org/electron/actions/policies/101" } },
	created_at: "2026-12-05T00:57:00.009Z",
	updated_at: "2026-12-05T01:13:36.128Z"
};
const full = {
	...entry,
	conditions: { repository_name: { include: ["~ALL"], exclude: [] }, workflow_path: { include: patterns, exclude: [] } },
	rules: [{ type: "restrict_action_events", parameters: { allowed_events: events } }]
};
const list = { total_count: 1, policies: [entry] };

/** A request function that answers from a map and records what was asked. */
function reader(answers) {
	const asked = [];
	const get = async (p) => {
		asked.push(p);
		if (!(p in answers)) throw new Error(`GET ${p} -> 404: Not Found`);
		return answers[p];
	};
	return { get, asked };
}

/** The message of the error a promise rejects with, or "" when it resolves. */
const rejection = (promise) =>
	promise.then(
		() => "",
		(err) => err.message
	);

// ── readPolicies ────────────────────────────────────────────────────────
{
	const { get, asked } = reader({ [LIST]: list, [DETAIL]: full });
	const policies = await readPolicies(get);
	ok("the wrapped list is unpacked and each policy read by id", JSON.stringify(policies) === JSON.stringify([full]));
	ok("one request for the list, one for the policy", asked.join(" ") === `${LIST} ${DETAIL}`, asked.join(" "));
	ok("the policy read this way covers the repo", evaluatePolicies(policies, { repoName: "electron", patterns, events }).covered);
}
{
	const { get, asked } = reader({ [LIST]: { total_count: 1, policies: [full] } });
	ok("an entry that is already complete isn't read again", (await readPolicies(get))[0] === full && asked.length === 1);
}
{
	const { get } = reader({ [LIST]: { total_count: 0, policies: [] } });
	ok("an empty list stays empty", (await readPolicies(get)).length === 0);
}
ok(
	"an answer without a list is refused",
	/no list of policies/.test(await rejection(readPolicies(reader({ [LIST]: { total_count: 1 } }).get)))
);
for (const missing of ["conditions", "rules"]) {
	const { [missing]: _, ...partial } = full;
	const { get, asked } = reader({ [LIST]: { total_count: 1, policies: [partial] }, [DETAIL]: full });
	ok(`an entry without ${missing} is read by id`, (await readPolicies(get))[0] === full && asked.length === 2);
	ok(
		`a policy that comes without ${missing} is refused`,
		/came without its conditions or rules/.test(await rejection(readPolicies(reader({ [LIST]: list, [DETAIL]: partial }).get)))
	);
}
ok("a policy that can't be read is reported", /-> 404/.test(await rejection(readPolicies(reader({ [LIST]: list }).get))));

// ── an org policy as the repo endpoint returns it (#831) ────────────────
// The repository condition is left out. Shape from
// https://github.com/CLDMV/digby-ext-health/actions/runs/52181418587
{
	const applies = { ...full, conditions: { workflow_path: { include: patterns, exclude: [] } } };
	const judge = async (policy) =>
		evaluatePolicies(await readPolicies(reader({ [LIST]: list, [DETAIL]: policy }).get), {
			repoName: "electron",
			repoId: 42,
			patterns,
			events
		});
	ok("a policy without a repository condition covers the repo", (await judge(applies)).covered);
	const evaluate = await judge({ ...applies, enforcement: "evaluate" });
	ok("it still has to be active", !evaluate.covered && /evaluate/.test(evaluate.missing.join()), evaluate.missing.join());
	const fewer = await judge({ ...applies, rules: [{ type: "restrict_action_events", parameters: { allowed_events: ["issues"] } }] });
	ok("it still has to allow every event", !fewer.covered && /does not allow the events/.test(fewer.missing.join()), fewer.missing.join());
	const other = await judge({ ...applies, conditions: { workflow_path: { include: [".github/workflows/other.yml"], exclude: [] } } });
	ok("it still has to cover every workflow", !other.covered && /does not cover/.test(other.missing.join()), other.missing.join());
}

// ── the bootstrap action ────────────────────────────────────────────────

/** Run the bootstrap against a public repo; `answers` maps policy paths to bodies. */
async function runBootstrap(answers) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "prt-read-"));
	const outFile = path.join(root, "out.txt");
	const stubFile = path.join(root, "stub.mjs");
	fs.writeFileSync(outFile, "");
	fs.writeFileSync(
		stubFile,
		`
		const answers = ${JSON.stringify(answers)};
		globalThis.fetch = async (url) => {
			const p = String(url).replace("https://api.github.com/repos/example-org/electron", "");
			const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
			if (p === "") return json(200, { private: false, archived: false, default_branch: "master" });
			if (p in answers) return json(200, answers[p]);
			if (p.startsWith("/git/ref/heads/")) return json(200, { object: { sha: "abc" } });
			if (p.endsWith("/rulesets")) return json(200, []);
			if (p.endsWith("/languages")) return json(200, {});
			return json(404, { message: "Not Found" });
		};
	`
	);
	try {
		const env = {
			...process.env,
			GITHUB_WORKSPACE: root,
			GITHUB_OUTPUT: outFile,
			INPUT_GITHUB_TOKEN: "tok",
			INPUT_TARGET_REPO: "example-org/electron",
			INPUT_DRY_RUN: "true"
		};
		const args = ["--import", `file://${stubFile}`, path.join(here, "action.mjs")];
		const { stdout } = await execFileP(process.execPath, args, { cwd: root, env }).catch((err) => ({ stdout: err.stdout || "" }));
		return { stdout, succeeded: fs.readFileSync(outFile, "utf8").includes("status=succeeded") };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

{
	const { stdout, succeeded } = await runBootstrap({ [LIST]: list, [DETAIL]: full });
	ok("the bootstrap gets through with GitHub's real answer", succeeded);
	ok("and reports the policy as covering the repo", /an Actions event policy allows pull_request_target/.test(stdout));
	ok("without a policy warning", !/no active Actions event policy|could not read the Actions event policies/.test(stdout));
}
{
	const { stdout, succeeded } = await runBootstrap({ [LIST]: { total_count: 1 } });
	ok("an unknown answer is only a warning", succeeded && /could not read the Actions event policies/.test(stdout));
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("prt-policy read: all checks passed");
