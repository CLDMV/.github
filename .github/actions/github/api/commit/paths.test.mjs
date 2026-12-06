/**
 * @fileoverview Paths-input semantics for github/api/commit: a present
 * `paths` list stages exactly that list (an empty list means nothing to
 * commit, even with a dirty tree); an absent input stages the whole tree as
 * before. The GitHub API is stubbed at the fetch boundary.
 * @module @cldmv/.github.github.api.commit.paths
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const W = fs.mkdtempSync(path.join(os.tmpdir(), "commit-paths-"));
const ACTION = path.join(new URL(".", import.meta.url).pathname, "action.mjs");
let passed = 0;
const ok = (name, cond, detail = "") => {
	if (!cond) {
		console.error(`❌ ${name}${detail ? ` — ${detail}` : ""}`);
		process.exitCode = 1;
	} else {
		passed++;
		console.log(`✅ ${name}`);
	}
};

/** A repo with a committed base and one dirty, uncommitted file. */
const makeRepo = (name) => {
	const repo = path.join(W, name);
	fs.mkdirSync(repo, { recursive: true });
	const g = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
	execFileSync("git", ["init", "-q", "-b", "next"], { cwd: repo });
	g(["config", "user.email", "t@example.com"]);
	g(["config", "user.name", "t"]);
	g(["config", "commit.gpgsign", "false"]);
	fs.writeFileSync(path.join(repo, "package.json"), '{"version":"1.0.0"}\n');
	fs.writeFileSync(path.join(repo, "stray.txt"), "stray\n");
	g(["add", "-A"]);
	g(["commit", "-q", "-m", "base"]);
	fs.writeFileSync(path.join(repo, "package.json"), '{"version":"1.1.0"}\n');
	fs.writeFileSync(path.join(repo, "stray.txt"), "stray edited\n");
	return repo;
};

const stub = `
import fs from "node:fs";
const calls = [];
const json = (body) => ({ ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify(body), json: async () => body });
globalThis.fetch = async (url, opts = {}) => {
	calls.push({ url: String(url).replace("https://api.github.com", ""), method: opts.method || "GET" });
	if (String(url).endsWith("/git/blobs")) return json({ sha: "blob" });
	if (String(url).endsWith("/git/trees")) return json({ sha: "treesha" });
	if (String(url).endsWith("/git/commits")) return json({ sha: "commitsha", verification: { verified: true, reason: "valid" } });
	if (String(url).includes("/git/refs/heads/")) return json({ ref: "refs/heads/next", object: { sha: "commitsha" } });
	throw new Error("unexpected " + url);
};
process.on("exit", () => fs.writeFileSync(process.env.E2E_CALLS_FILE, JSON.stringify(calls)));
`;

/** Run the action with the fetch stub; return {out, calls}. */
const run = (repo, paths) => {
	const callsFile = path.join(W, `calls-${Math.random().toString(36).slice(2)}`);
	const stubFile = path.join(W, `stub-${Math.random().toString(36).slice(2)}.mjs`);
	fs.writeFileSync(stubFile, stub);
	const env = {
		...process.env,
		GITHUB_REPOSITORY: "o/r",
		GITHUB_REF_NAME: "next",
		GITHUB_OUTPUT: path.join(W, `out-${Math.random().toString(36).slice(2)}`),
		"INPUT_COMMIT-MESSAGE": "chore: bump version to 1.1.0",
		"INPUT_GITHUB-TOKEN": "tok",
		E2E_CALLS_FILE: callsFile
	};
	if (paths === undefined) delete env["INPUT_PATHS"];
	else env["INPUT_PATHS"] = paths;
	const out = execFileSync("node", ["--import", stubFile, ACTION], { cwd: repo, env, encoding: "utf8" });
	return { out, calls: JSON.parse(fs.readFileSync(callsFile, "utf8")) };
};

// 1. paths present with a non-empty list: the stray file is NOT staged
{
	const repo = makeRepo("list");
	const { out, calls } = run(repo, '["package.json"]');
	ok(
		"a paths list commits (the tree call happened)",
		calls.some((c) => c.url.endsWith("/git/trees")),
		out.split("\n").slice(-3).join(" | ")
	);
	ok("the stray file is not staged", !/stray/.test(out), out);
	const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" });
	ok("only the listed file is staged", staged.trim() === "package.json", JSON.stringify(staged));
}

// 2. paths = [] with a dirty tree: nothing staged, no commit, no API calls
{
	const repo = makeRepo("empty");
	const { out, calls } = run(repo, "[]");
	ok("an empty paths list is a clean no-op", /No changes to commit/.test(out), out.trim());
	ok("an empty paths list makes no API calls", calls.length === 0, JSON.stringify(calls));
	const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" });
	ok("nothing is staged with an empty list", staged.trim() === "", JSON.stringify(staged));
}

// 3. paths absent: today's behaviour — the whole tree, including the stray
{
	const repo = makeRepo("absent");
	const { out, calls } = run(repo);
	ok(
		"an absent paths input commits",
		calls.some((c) => c.url.endsWith("/git/trees")),
		out.split("\n").slice(-3).join(" | ")
	);
	const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" });
	ok("the whole tree is staged without a list", /stray\.txt/.test(staged), JSON.stringify(staged));
}

console.log(`\n${passed} check(s) passed`);
fs.rmSync(W, { recursive: true, force: true });
