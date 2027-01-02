#!/usr/bin/env node
// tag/create: signed tag creation pushes a signed, verbatim-message tag; a
// refused push throws (naming the tag) and never falls back to an unsigned tag.
// Run: node .github/actions/github/api/tag/create/test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAndPushTag, run } from "./_impl.mjs";
import { checks, declaredOutputs, repoWithOrigin, runAction, scratch } from "../../../../git/utilities/test-repo.mjs";

const root = mkdtempSync(path.join(tmpdir(), "tag-create-test-"));
const gnupg = path.join(root, "gnupg");
mkdirSync(gnupg, { mode: 0o700 });
const env = { ...process.env, GNUPGHOME: gnupg, GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
const sh = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const savedEnv = {
	GNUPGHOME: process.env.GNUPGHOME,
	GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
	GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
	RUNNER_TEMP: process.env.RUNNER_TEMP
};
Object.assign(process.env, { GNUPGHOME: gnupg, GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: "1", RUNNER_TEMP: root });

try {
	// Throwaway signing key, no passphrase.
	sh("gpg", [
		"--batch",
		"--pinentry-mode",
		"loopback",
		"--passphrase",
		"",
		"--quick-gen-key",
		"Test Bot <bot@example.com>",
		"ed25519",
		"sign",
		"1d"
	]);
	const keyid = sh("gpg", ["--list-secret-keys", "--with-colons"])
		.split("\n")
		.find((l) => l.startsWith("sec:"))
		.split(":")[4];

	// Work repo + bare remote.
	const remote = path.join(root, "remote.git");
	const work = path.join(root, "work");
	sh("git", ["init", "-q", "--bare", remote]);
	sh("git", ["init", "-q", work]);
	for (const [k, v] of [
		["user.name", "Test Bot"],
		["user.email", "bot@example.com"],
		["user.signingkey", keyid],
		["commit.gpgsign", "false"]
	])
		sh("git", ["config", k, v], work);
	sh("git", ["commit", "-q", "--allow-empty", "-m", "release: v1.2.3 - x"], work);
	const sha = sh("git", ["rev-parse", "HEAD"], work).trim();
	const message = "# pkg v1.2.3 Changelog\n\n## Overview\n\nNotes.\n";

	// 1. Signed path: the tag on the remote is signed and keeps the headings.
	createAndPushTag({ tag: "v1.2.3", sha, message, annotate: true, sign: true, remote, cwd: work });
	const obj = sh("git", ["cat-file", "-p", "refs/tags/v1.2.3"], remote);
	assert.match(obj, /-----BEGIN PGP SIGNATURE-----/, "remote tag is signed");
	assert.ok(obj.includes("## Overview") && obj.includes("# pkg v1.2.3 Changelog"), "headings kept verbatim");
	sh("git", ["tag", "-v", "v1.2.3"], work); // throws if the signature doesn't verify

	// 2. Refused push: throws naming the tag and git's reason; nothing on the remote.
	const hook = path.join(remote, "hooks", "pre-receive");
	writeFileSync(
		hook,
		"#!/bin/sh\necho 'refusing to allow a GitHub App to create or update workflow without workflows permission' >&2\nexit 1\n"
	);
	chmodSync(hook, 0o755);
	assert.throws(
		() => createAndPushTag({ tag: "v1.2.4", sha, message, annotate: true, sign: true, remote, cwd: work }),
		(e) => /v1\.2\.4/.test(e.message) && /refused/.test(e.message) && /workflows permission/.test(e.message),
		"refused push throws with tag name and git's error"
	);
	assert.equal(sh("git", ["tag", "-l", "v1.2.4"], remote).trim(), "", "no tag created on the remote");

	// 3. run(): same refusal propagates, and no REST call is attempted (no fallback).
	const realFetch = globalThis.fetch;
	let fetchCalls = 0;
	globalThis.fetch = async () => {
		fetchCalls++;
		throw new Error("unexpected REST call");
	};
	try {
		await assert.rejects(
			run({
				token: "x",
				repo: "o/r",
				tag: "v1.2.5",
				sha,
				message,
				gpg_enabled: true,
				skipPrecheck: true,
				configureRemote: false,
				remote,
				cwd: work
			}),
			/Push of tag v1\.2\.5 was refused/
		);
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.equal(fetchCalls, 0, "no REST fallback");
	assert.equal(sh("git", ["tag", "-l", "v1.2.5"], remote).trim(), "", "no unsigned tag created");

	console.log("tag/create: all checks passed");
} finally {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		execFileSync("gpgconf", ["--kill", "gpg-agent"], { env, stdio: "ignore" });
	} catch {
		// agent may not be running
	}
	rmSync(root, { recursive: true, force: true });
}

// The entry file, started as action.yml starts it.
{
	const entry = "github/api/tag/create/action.mjs";
	const base = scratch("tag-create-entry-");
	const { work, git, originGit, commit } = repoWithOrigin(base, "r");
	const head = commit("release: v1.0.0");
	git("push", "-q", "origin", "master");
	const { eq, done } = checks();
	const start = (inputs) =>
		runAction(entry, {
			root: base,
			cwd: work,
			stub: "globalThis.fetch = async (url) => { throw new Error(`unexpected request: ${url}`); };",
			env: {
				GITHUB_TOKEN: "t",
				GITHUB_REPOSITORY: "example-org/example-repo",
				RUNNER_TEMP: base,
				CLDMV_BOT_GPG_PRIVATE_KEY: "",
				GPG_PRIVATE_KEY: "",
				INPUT_GPG_PRIVATE_KEY: "",
				INPUT_GPG_ENABLED: "true",
				INPUT_TAGGER_NAME: "Test Bot",
				INPUT_TAGGER_EMAIL: "bot@example.com",
				INPUT_PUSH: "false",
				INPUT_REPO: "",
				INPUT_MESSAGE: "",
				"INPUT_MESSAGE-FILE": "",
				INPUT_SHA: head,
				...inputs
			}
		});
	const messageOf = (tag) => git("tag", "-l", "--format=%(contents)", tag);
	const names = Object.keys(declaredOutputs(entry)).sort();

	try {
		console.log("entry file:");
		const inline = start({ INPUT_TAG: "v1.0.0", INPUT_MESSAGE: "inline notes" });
		eq(inline.status, 0, "an inline message: the run succeeds", inline.log);
		eq(messageOf("v1.0.0"), "inline notes", "the tag carries the inline message");
		eq(Object.keys(inline.outputs).sort(), names, "it writes the outputs action.yml declares");
		eq(inline.outputs.ref_sha, head, "ref_sha is the tagged commit");
		eq(originGit("tag", "-l"), "", "with push off, the tag stays local");

		const file = path.join(base, "message.md");
		writeFileSync(file, "## Notes\n\nfrom a file\n");
		const filed = start({ INPUT_TAG: "v1.0.1", INPUT_MESSAGE: "inline notes", "INPUT_MESSAGE-FILE": file });
		eq(filed.status, 0, "a message file: the run succeeds", filed.log);
		eq(messageOf("v1.0.1"), "## Notes\n\nfrom a file", "the tag carries the file, not the inline message");
		eq(Object.keys(filed.outputs).sort(), names, "with a file it writes the declared outputs too");

		const missing = start({ INPUT_TAG: "" });
		eq(missing.status, 1, "no tag: the run fails", missing.log);
		eq(/^::error::.*tag with an unexpected name: ""$/m.test(missing.log), true, "no tag: the error says so", missing.log);
		eq(missing.outputs, {}, "no tag: no outputs");
		eq(git("tag", "-l").split("\n"), ["v1.0.0", "v1.0.1"], "no tag: nothing is tagged");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
	done("tag/create entry file");
}
