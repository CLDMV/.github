// @Project: @cldmv/.github
// @Filename: /github/actions/github/jobs/org-bootstrap-repo/prt-policy.e2e.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview End-to-end fixtures for the pull_request_target policy check
// inside the bootstrap: a covered repo (no warning), an uncovered repo (the
// warning with the missing pieces), an unreadable policy list (403 — a
// warning, never a failure), and a private repo (the check is skipped). The
// action runs as a child process with a stubbed fetch; the bootstrap's other
// phases run dry.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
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

/** Run the bootstrap action with the given stubbed GitHub responses. */
async function runBootstrap({ privateRepo, policies, policiesStatus = 200 }) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "prt-e2e-"));
	const outFile = path.join(root, "out.txt");
	fs.writeFileSync(outFile, "");

	const stub = `
		globalThis.__policies = ${JSON.stringify(policies)};
		globalThis.__policiesStatus = ${policiesStatus};
		globalThis.fetch = async (url, opts) => {
			const u = String(url);
			const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
			if (/\\/repos\\/[^/]+\\/[^/]+$/.test(u)) return json(200, { private: ${privateRepo}, archived: false, default_branch: "master" });
			if (/\\/git\\/ref\\/heads\\//.test(u)) return json(200, { object: { sha: "abc" } });
			if (/\\/actions\\/policies/.test(u)) {
				if (globalThis.__policiesStatus !== 200) return json(globalThis.__policiesStatus, { message: "forbidden" });
				return json(200, globalThis.__policies);
			}
			if (/\\/orgs\\//.test(u) && /properties/.test(u)) return json(404, { message: "Not Found" });
			if (/\\/rulesets$/.test(u)) return json(200, []);
			if (/\\/languages$/.test(u)) return json(200, {});
			return json(404, { message: "Not Found" });
		};
	`;
	const stubFile = path.join(root, "stub.mjs");
	fs.writeFileSync(stubFile, stub);

	try {
		const { stdout } = await execFileP(process.execPath, ["--import", `file://${stubFile}`, path.join(here, "action.mjs")], {
			cwd: root,
			env: {
				...process.env,
				GITHUB_WORKSPACE: root,
				GITHUB_OUTPUT: outFile,
				"INPUT_GITHUB_TOKEN": "tok",
				"INPUT_TARGET_REPO": "example-org/electron",
				"INPUT_DRY_RUN": "true"
			}
		});
		return { stdout, outputs: fs.readFileSync(outFile, "utf8") };
	} catch (err) {
		return { stdout: err.stdout || "", outputs: fs.readFileSync(outFile, "utf8"), error: err };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const covered = [
	{
		id: 1,
		name: "shared callers",
		target: "actions",
		enforcement: "active",
		conditions: {
			repository_name: { include: ["~ALL"], exclude: [] },
			workflow_path: {
				include: [
					".github/workflows/*cla.yml",
					".github/workflows/dependabot-recreate.yml",
					".github/workflows/hotfix-redirector.yml",
					".github/workflows/labeler.yml",
					".github/workflows/member-auto-merge.yml",
					".github/workflows/pr-title-normalizer.yml",
					".github/workflows/welcome.yml"
				],
				exclude: []
			}
		},
		rules: [
			{ type: "restrict_action_events", parameters: { allowed_events: ["pull_request_target", "issue_comment", "issues", "pull_request"] } }
		]
	}
];

// 1. Covered → the ✅ line, no warning, exit 0.
{
	const { stdout, outputs } = await runBootstrap({ privateRepo: false, policies: covered });
	ok(
		"a covered repo reports the policy check as passing",
		/Actions event policy allows pull_request_target/.test(stdout) && !/no active Actions event policy/.test(stdout),
		stdout
			.split("\n")
			.filter((l) => /policy|⚠️/.test(l))
			.join(" | ")
	);
	ok("a covered repo's bootstrap still succeeds", outputs.includes("status=succeeded"));
}

// 2. Uncovered → the ⚠️ warning with the missing pieces; never fails.
{
	const { stdout, outputs } = await runBootstrap({ privateRepo: false, policies: [] });
	ok("an uncovered repo warns", /no active Actions event policy allows the pull_request_target workflows/.test(stdout));
	ok("an uncovered repo's bootstrap still succeeds", outputs.includes("status=succeeded"));
}

// 3. Unreadable (403) → a warning naming the read failure; never fails.
{
	const { stdout, outputs } = await runBootstrap({ privateRepo: false, policies: [], policiesStatus: 403 });
	ok("a 403 on the policy read warns instead of failing", /could not read the Actions event policies/.test(stdout));
	ok("a 403 leaves the bootstrap successful", outputs.includes("status=succeeded"));
}

// 4. Private repo → the check is skipped entirely.
{
	const { stdout } = await runBootstrap({ privateRepo: true, policies: [] });
	ok(
		"a private repo skips the policy check",
		!/Actions event policy/.test(stdout) && !/could not read the Actions event policies/.test(stdout)
	);
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("prt-policy e2e: all checks passed");
