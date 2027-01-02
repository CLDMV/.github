import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gitAuthEnv, runFile } from "../../../common/common/core.mjs";

/**
 * A fresh private directory under RUNNER_TEMP for this run's GPG material
 * (the OS temp dir when RUNNER_TEMP is absent, e.g. in unit tests). Mode
 * 0700; files created inside are 0600. The shared /tmp is never used.
 * @private
 */
function ephemeralDir(prefix) {
	const base = process.env.RUNNER_TEMP || os.tmpdir();
	const dir = fs.mkdtempSync(path.join(base, prefix));
	fs.chmodSync(dir, 0o700);
	return dir;
}

/**
 * The key id of the first secret key in the text of
 * `gpg --list-secret-keys --keyid-format LONG`.
 * @public
 * @param {string} listing - The command's output.
 * @returns {string} The key id, or "" when no secret key is listed.
 */
export function parseSecretKeyId(listing) {
	const line = listing.split("\n").find((l) => l.startsWith("sec"));
	return (line?.trim().split(/\s+/)[1] || "").replace(/.*\//, "");
}

/** The first secret key id gpg lists, or "" when it lists none. */
function listedKeyId() {
	try {
		return parseSecretKeyId(runFile("gpg", ["--list-secret-keys", "--keyid-format", "LONG"]));
	} catch (error) {
		// gpg can exit non-zero and still print the listing, so read what it wrote.
		return parseSecretKeyId(String(error.stdout || ""));
	}
}

export function importGpgIfNeeded({ gpg_private_key, gpg_passphrase }) {
	if (!gpg_private_key) return "";
	if (typeof gpg_passphrase === "string") {
		process.env.GPG_PASSPHRASE = gpg_passphrase;
	}
	// also ensure GNUPGHOME is consistent
	const home = process.env.HOME || "/home/runner";
	process.env.GNUPGHOME = process.env.GNUPGHOME || `${home}/.gnupg`;

	// Import from a 0600 key file in a fresh private directory, passphrase
	// piped to gpg's stdin (--passphrase-fd 0) so it never appears in argv.
	// The key file is deleted before this call returns, whatever the outcome.
	const dir = ephemeralDir("gpg-import-");
	let keyid;
	try {
		const keyFile = path.join(dir, "key.asc");
		fs.writeFileSync(keyFile, gpg_private_key, { mode: 0o600 });
		execFileSync("gpg", ["--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--import", keyFile], {
			input: gpg_passphrase || "",
			stdio: ["pipe", "ignore", "pipe"],
			env: process.env
		});
		keyid = listedKeyId();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	if (!keyid) throw new Error("No secret key imported");
	// The wrapper reads the passphrase from the environment (set above); the
	// setup needs no argument of its own.
	setupNonInteractiveGpg();
	return keyid;
}

export function setupNonInteractiveGpg() {
	const home = process.env.HOME || "/home/runner";
	fs.mkdirSync(`${home}/.gnupg`, { recursive: true });
	fs.writeFileSync(`${home}/.gnupg/gpg-agent.conf`, `allow-loopback-pinentry\n`);
	fs.writeFileSync(`${home}/.gnupg/gpg.conf`, `pinentry-mode loopback\n`);
	try {
		runFile("gpgconf", ["--reload", "gpg-agent"]);
	} catch {
		// best-effort; no agent running yet is fine, config below still gets written
	}
	try {
		runFile("gpgconf", ["--launch", "gpg-agent"]);
	} catch {
		// best-effort; a subsequent gpg invocation will launch the agent itself if needed
	}

	// Signing wrapper: feeds the passphrase to gpg on a spare file descriptor
	// from its own environment, so the passphrase never appears in the wrapper
	// script, in gpg's argv, or in a file on disk. (stdin is unusable here —
	// git pipes the payload to sign through it.)
	const wrapperDir = ephemeralDir("gpg-wrapper-");
	const wrapper = path.join(wrapperDir, "gpg-wrap.sh");
	fs.writeFileSync(
		wrapper,
		`#!/usr/bin/env bash
if [ -n "\${GPG_PASSPHRASE:-}" ]; then
	exec gpg --batch --no-tty --pinentry-mode loopback --passphrase-fd 3 3< <(printf '%s' "$GPG_PASSPHRASE") "$@"
fi
exec gpg --batch --no-tty --pinentry-mode loopback "$@"
`
	);
	fs.chmodSync(wrapper, 0o700);
	// The wrapper holds no secret, but its directory should not outlive the
	// run: remove it when the process exits (a synchronous cleanup is all an
	// exit handler may do — rmSync is).
	process.on("exit", () => {
		try {
			fs.rmSync(wrapperDir, { recursive: true, force: true });
		} catch {
			// best-effort cleanup; the runner wipes its temp dir anyway
		}
	});
	runFile("git", ["config", "gpg.program", wrapper]);

	const keyid = listedKeyId();
	if (keyid) {
		runFile("git", ["config", "user.signingkey", keyid]);
		runFile("git", ["config", "tag.gpgsign", "true"]);
		runFile("git", ["config", "commit.gpgsign", "true"]);
	}
}

export function shouldSign({ sign, gpg_private_key }) {
	if (sign === "true") return true;
	if (sign === "false") return false;
	return Boolean(gpg_private_key && gpg_private_key.length);
}

export function configureGitIdentity({ tagger_name, tagger_email, keyid, enableSign }) {
	if (tagger_name) runFile("git", ["config", "user.name", tagger_name]);
	if (tagger_email) runFile("git", ["config", "user.email", tagger_email]);
	if (enableSign) {
		if (keyid) runFile("git", ["config", "user.signingkey", keyid]);
		runFile("git", ["config", "commit.gpgsign", "true"]);
		runFile("git", ["config", "tag.gpgsign", "true"]);
	}
}

/**
 * Refresh the checkout's tags from the remote. The fetch authenticates through
 * the command environment (gitAuthEnv) instead of a tokenized remote URL: a
 * URL credential is written into `.git/config`, where it stays for every later
 * git command in the job, and a persisted http.extraheader would override it
 * anyway. Nothing is written into process.env either: every later push passes
 * its own credential through gitAuthEnv on that one command.
 * @param {string} repo - `owner/repo` (unused now that no URL is rewritten; kept
 *   for signature compatibility with existing callers).
 * @param {string} token - Credential for the fetch.
 * @returns {void}
 */
export function ensureGitAuthRemote(repo, token) {
	const serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com";
	execFileSync("git", ["fetch", "--tags", "--prune", "--force"], {
		stdio: ["ignore", "pipe", "inherit"],
		env: { ...process.env, ...gitAuthEnv(process.env, serverUrl, token) }
	});
}
