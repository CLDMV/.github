/** Test helpers: pull-request records and a scratch state for fake-github.mjs. */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = "Example-Org/example";
export const FAKE_GITHUB = fileURLToPath(new URL("./fake-github.mjs", import.meta.url));

/** A pull request as the API lists it. `from: null` is a deleted fork. */
export function pull(
	number,
	{ head = "fix/x", base = "next", from = REPO, state = "open", merged = false, sha = "a".repeat(40), title = "t" } = {}
) {
	return {
		number,
		title,
		body: "b",
		state,
		merged_at: merged ? "2026-01-01T00:00:00Z" : null,
		labels: [],
		head: { ref: head, sha, repo: from ? { full_name: from } : null },
		base: { ref: base, repo: { full_name: REPO } }
	};
}

/** A scratch folder holding the fake's state and its request log. */
export function fake(state) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-pulls-"));
	const stateFile = path.join(dir, "state.json");
	const callsFile = path.join(dir, "calls.jsonl");
	fs.writeFileSync(stateFile, JSON.stringify({ pulls: [], ...state }));
	fs.writeFileSync(callsFile, "");
	const env = { PATH: process.env.PATH, GITHUB_REPOSITORY: REPO, FAKE_GITHUB: stateFile, FAKE_CALLS: callsFile };
	return {
		dir,
		env,
		calls: () =>
			fs
				.readFileSync(callsFile, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
		/** Run a script with the fake in place of fetch. */
		node(script, extra = {}, cwd = dir) {
			const output = path.join(dir, "output");
			fs.writeFileSync(output, "");
			const res = spawnSync(process.execPath, ["--import", pathToFileURL(FAKE_GITHUB).href, script], {
				cwd,
				env: { ...env, GITHUB_OUTPUT: output, ...extra },
				encoding: "utf8"
			});
			return { code: res.status, log: `${res.stdout}${res.stderr}`, outputs: readOutputs(output) };
		},
		end: () => fs.rmSync(dir, { recursive: true, force: true })
	};
}

/** Parse a GITHUB_OUTPUT file, both `k=v` and heredoc form. */
export function readOutputs(file) {
	const outputs = {};
	const lines = fs.readFileSync(file, "utf8").split("\n");
	for (let i = 0; i < lines.length; i++) {
		const heredoc = /^([\w-]+)<<(.+)$/.exec(lines[i]);
		if (heredoc) {
			const value = [];
			while (++i < lines.length && lines[i] !== heredoc[2]) value.push(lines[i]);
			outputs[heredoc[1]] = value.join("\n");
			continue;
		}
		const eq = lines[i].indexOf("=");
		if (eq > 0) outputs[lines[i].slice(0, eq)] = lines[i].slice(eq + 1);
	}
	return outputs;
}
