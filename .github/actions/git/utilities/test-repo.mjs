// @fileoverview Throwaway git repositories and an action runner for the tests
// that run real action files. Not a test file itself.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseYaml } from "../../../workflows/yaml-subset.mjs";

export const actions = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A scratch directory with its own global git config, applied to this process too. */
export function scratch(prefix) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	const config = path.join(root, "gitconfig");
	fs.writeFileSync(config, "[user]\n\tname = Test Person\n\temail = person@example.com\n[init]\n\tdefaultBranch = master\n");
	Object.assign(process.env, { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" });
	return root;
}

/** git in `cwd`, returning trimmed stdout. */
export const gitIn =
	(cwd) =>
	(...args) =>
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A work tree with a local bare `origin`, both under `root/name`. */
export function repoWithOrigin(root, name) {
	const bare = path.join(root, name, "origin.git");
	const work = path.join(root, name, "work");
	fs.mkdirSync(work, { recursive: true });
	execFileSync("git", ["init", "-q", "--bare", bare]);
	const git = gitIn(work);
	git("init", "-q");
	git("remote", "add", "origin", bare);
	const commit = (message, date) => {
		if (date) Object.assign(process.env, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
		git("commit", "-q", "--allow-empty", "-m", message);
		delete process.env.GIT_AUTHOR_DATE;
		delete process.env.GIT_COMMITTER_DATE;
		return git("rev-parse", "HEAD");
	};
	return { work, bare, git, originGit: gitIn(bare), commit };
}

/** Parse a GITHUB_OUTPUT file, heredoc values included. */
export function readOutputs(file) {
	const outputs = {};
	const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [];
	for (let i = 0; i < lines.length; i++) {
		const heredoc = lines[i].match(/^([\w-]+)<<(.+)$/);
		if (heredoc) {
			const body = [];
			for (i++; i < lines.length && lines[i] !== heredoc[2]; i++) body.push(lines[i]);
			outputs[heredoc[1]] = body.join("\n");
			continue;
		}
		const pair = lines[i].match(/^([\w-]+)=(.*)$/);
		if (pair) outputs[pair[1]] = pair[2];
	}
	return outputs;
}

/**
 * Run an action file in a child node process. `stub` is module source loaded
 * first (used to replace `fetch`).
 */
export function runAction(rel, { root, cwd, env = {}, stub = "" }) {
	const dir = fs.mkdtempSync(path.join(root, "run-"));
	const output = path.join(dir, "output");
	fs.writeFileSync(output, "");
	const stubFile = path.join(dir, "stub.mjs");
	fs.writeFileSync(stubFile, stub);
	const result = spawnSync(process.execPath, ["--import", pathToFileURL(stubFile).href, path.join(actions, rel)], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GITHUB_OUTPUT: output, ...env }
	});
	return { status: result.status, log: `${result.stdout}${result.stderr}`, outputs: readOutputs(output) };
}

/**
 * The outputs the action.yml beside an action file declares, by name. A
 * composite action's entry is the `value` it reads; a node action's is undefined.
 */
export function declaredOutputs(rel) {
	const entry = (map, key) => map?.entries.find((pair) => pair.key === key)?.val;
	const yaml = parseYaml(fs.readFileSync(path.join(actions, path.dirname(rel), "action.yml"), "utf8"));
	return Object.fromEntries((entry(yaml, "outputs")?.entries ?? []).map(({ key, val }) => [key, entry(val, "value")?.value]));
}

/** A tiny assertion counter; `done()` exits non-zero when anything failed. */
export function checks() {
	let failures = 0;
	const eq = (actual, expected, label, detail = "") => {
		if (JSON.stringify(actual) === JSON.stringify(expected)) return console.log(`  ✅ ${label}`);
		failures++;
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
		if (detail) console.error(detail.split("\n").slice(-25).join("\n"));
	};
	const done = (name) => {
		if (failures) {
			console.error(`❌ ${name}: ${failures} check(s) failed`);
			process.exit(1);
		}
		console.log(`${name}: all checks passed`);
	};
	return { eq, done };
}
