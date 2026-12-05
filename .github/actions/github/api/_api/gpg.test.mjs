/**
 * @fileoverview Tests for the GPG key-handling lifecycle: the private key
 * never lands in a shared temp directory or outlives its import, the
 * passphrase never appears in any gpg argv, and the signing wrapper carries
 * no key material of its own. Runs a fake `gpg` on PATH that records its
 * argv, so no real keyring is touched.
 * @module @cldmv/.github.github.api._api.gpg.test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";

const execFileP = promisify(execFile);

const W = fs.mkdtempSync(path.join(os.tmpdir(), "gpg-test-"));

let failures = 0;
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.log(`  ❌ ${label}\n     expected: ${e}\n     actual:   ${a}`);
	}
}

/** Fake gpg: records argv, answers the listing, succeeds everywhere. */
const binDir = path.join(W, "bin");
fs.mkdirSync(binDir);
fs.writeFileSync(
	path.join(binDir, "gpg"),
	`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_GPG_LOG"
case " $* " in
  *" --list-secret-keys "*|*" --list-packets "*)
    echo "sec   rsa3072/ABCDEF0123456789 2026-01-01 [SC]"
    echo "ssb   rsa3072/FEDCBA9876543210 2026-01-01 [E]"
    ;;
esac
exit 0
`,
	{ mode: 0o755 }
);

const realEnv = { ...process.env };
const realCwd = process.cwd();
const realPath = process.env.PATH;
try {
	const runDir = path.join(W, "run");
	fs.mkdirSync(runDir);
	// A git repo so `git config gpg.program` has a local config to write to.
	execFileSync("git", ["init", "-q", runDir], { cwd: runDir });
	// The git config calls inside gpg.mjs run in the process cwd, so the test
	// moves its own cwd into the temp repo — and asserts it got there.
	process.chdir(runDir);
	if (!process.cwd().startsWith(W + path.sep)) throw new Error("the test's git work must run inside its own temp directory");
	// RUNNER_TEMP points inside the test's own scratch; HOME gets its own .gnupg.
	const runnerTemp = path.join(W, "runner-temp");
	fs.mkdirSync(runnerTemp);
	const home = path.join(W, "home");
	fs.mkdirSync(home);
	process.env.RUNNER_TEMP = runnerTemp;
	process.env.HOME = home;
	process.env.FAKE_GPG_LOG = path.join(W, "argv.log");
	fs.writeFileSync(process.env.FAKE_GPG_LOG, "");
	process.env.PATH = `${binDir}:${realPath}`;

	const { importGpgIfNeeded } = await import("./gpg.mjs");
	const keyid = importGpgIfNeeded({
		gpg_private_key: "-----BEGIN PGP PRIVATE KEY BLOCK-----\nfake\n-----END PGP PRIVATE KEY BLOCK-----",
		gpg_passphrase: "S3cr3t-Passphrase!"
	});

	eq(keyid, "ABCDEF0123456789", "the imported key id is returned");

	const argvLog = fs.readFileSync(process.env.FAKE_GPG_LOG, "utf8");
	eq(argvLog.includes("S3cr3t-Passphrase!"), false, "no gpg argv contains the passphrase");
	eq(argvLog.includes("--passphrase-fd 0"), true, "the import reads the passphrase from stdin");
	eq(argvLog.includes("/tmp/private.key"), false, "no gpg argv names the old shared key file");
	eq(fs.existsSync("/tmp/private.key"), false, "no key file was written to the shared /tmp");

	// The import directory is gone: no gpg-import-* dir left under RUNNER_TEMP.
	eq(
		fs.readdirSync(runnerTemp).filter((n) => n.startsWith("gpg-import-")),
		[],
		"the key-file directory was deleted after the import"
	);

	// The wrapper lives under RUNNER_TEMP (a private 0700 dir), not /tmp, and
	// carries no key material — only the environment variable's NAME.
	const wrapperPath = execFileSync("git", ["config", "--get", "gpg.program"], { cwd: runDir, encoding: "utf8" }).trim();
	eq(wrapperPath.startsWith(runnerTemp), true, "the signing wrapper lives under RUNNER_TEMP, not the shared temp");
	eq(fs.existsSync(wrapperPath), true, "the wrapper exists");
	const wrapperMode = fs.statSync(path.dirname(wrapperPath)).mode & 0o777;
	eq(wrapperMode, 0o700, "the wrapper's directory is 0700");
	const wrapperBody = fs.readFileSync(wrapperPath, "utf8");
	eq(wrapperBody.includes("S3cr3t-Passphrase!"), false, "the wrapper script contains no passphrase literal");
	eq(wrapperBody.includes("GPG_PASSPHRASE"), true, "the wrapper reads the passphrase from the environment");
	eq(wrapperBody.includes("--passphrase-fd 3"), true, "the wrapper feeds the passphrase on a spare fd, not stdin");

	eq(
		fs.readdirSync(runnerTemp).some((n) => n.startsWith("gpg-wrapper-")),
		true,
		"the wrapper directory is under RUNNER_TEMP"
	);

	// ensureGitAuthRemote keeps the token out of .git/config.
	const { ensureGitAuthRemote } = await import("./gpg.mjs");
	const { gitAuthEnv } = await import("../../../common/common/core.mjs");
	execFileSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: runDir });
	try {
		// The fetch against this never-configured remote fails; the config
		// write and the env injection already happened by then.
		ensureGitAuthRemote("o/r", "tok-123456");
	} catch {
		// expected: the fetch has nothing real to fetch from
	}
	const remoteUrl = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: runDir, encoding: "utf8" }).trim();
	eq(remoteUrl, "https://github.com/o/r.git", "the remote URL carries no credential");
	eq(remoteUrl.includes("tok-123456"), false, "the token is not in the remote URL");
	eq(process.env.GIT_CONFIG_COUNT === "2", true, "the auth env injects exactly the reset and the auth slots");
	eq(
		Object.keys(process.env).some((k) => k.startsWith("GIT_CONFIG_VALUE_") && process.env[k].startsWith("AUTHORIZATION: basic ")),
		true,
		"the push credential travels through the environment, not disk"
	);
	eq(
		Object.values(process.env).some((v) => String(v).includes("tok-123456")),
		false,
		"the raw token appears in no environment value (gitAuthEnv encodes it)"
	);
	eq(fs.readFileSync(path.join(runDir, ".git", "config"), "utf8").includes("tok-123456"), false, ".git/config holds no token");

	// A repo whose checkout already persisted an extraheader: repeated calls
	// must reuse their slots — the resolved header list ends up exactly one
	// non-empty value after the empty reset, never a duplicate.
	execFileSync("git", ["config", "http.https://github.com/.extraheader", "AUTHORIZATION: basic cGVyc2lzdGVk"], { cwd: runDir });
	const countBefore = process.env.GIT_CONFIG_COUNT;
	try {
		ensureGitAuthRemote("o/r", "tok-123456");
	} catch {
		// the fetch has nothing real to fetch from
	}
	try {
		ensureGitAuthRemote("o/r", "tok-123456");
	} catch {
		// as above
	}
	eq(process.env.GIT_CONFIG_COUNT === countBefore, true, "a repeat call reuses its slots instead of appending");
	// The env carries exactly the empty reset and the auth header for the
	// host key — the header-level effect is proven live by the HTTP push
	// below (the empty value resets the list http.c has accumulated).
	const hostSlots = Object.keys(process.env)
		.filter((k) => k.startsWith("GIT_CONFIG_KEY_") && process.env[k] === "http.https://github.com/.extraheader")
		.map((k) => Number(k.slice("GIT_CONFIG_KEY_".length)));
	eq(hostSlots.length, 2, "exactly two slots carry the host's extraheader key");
	eq(process.env[`GIT_CONFIG_VALUE_${hostSlots[0]}`] === "", true, "the first slot is the empty reset");
	eq(process.env[`GIT_CONFIG_VALUE_${hostSlots[1]}`].startsWith("AUTHORIZATION: basic "), true, "the second slot is the auth header");
	eq(
		Object.values(process.env).some((v) => String(v).includes("cGVyc2lzdGVk")),
		false,
		"no env value carries the persisted header"
	);

	// An unrelated GIT_CONFIG_* entry already in the environment survives.
	const unrelated = { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.agentCustom", GIT_CONFIG_VALUE_0: "unrelated-value" };
	const withAuth = { ...unrelated, ...gitAuthEnv(unrelated, "https://github.com", "tok-999") };
	eq(
		withAuth.GIT_CONFIG_KEY_0 === "user.agentCustom" && withAuth.GIT_CONFIG_VALUE_0 === "unrelated-value",
		true,
		"an unrelated env entry survives the injection"
	);
	eq(withAuth.GIT_CONFIG_COUNT === "3", true, "the auth slots were appended after the unrelated entry");

	// A repo whose checkout already persisted an extraheader, pushing over a
	// REAL git-over-HTTP connection through the shared gitAuthEnv: every
	// request carries exactly one Authorization header, and it is ours.
	const { gitAuthEnv: sharedGitAuthEnv } = await import("../../../common/common/core.mjs");
	const bareRoot = path.join(W, "http-root");
	fs.mkdirSync(path.join(bareRoot, "repo.git"), { recursive: true });
	execFileSync("git", ["init", "-q", "--bare", path.join(bareRoot, "repo.git")]);
	execFileSync("git", ["-C", path.join(bareRoot, "repo.git"), "config", "http.receivepack", "true"]);
	const pushWork = path.join(W, "push-work");
	fs.mkdirSync(pushWork);
	execFileSync("git", ["init", "-q", pushWork], { cwd: pushWork });
	execFileSync("git", ["-C", pushWork, "config", "user.email", "t@example.com"]);
	execFileSync("git", ["-C", pushWork, "config", "user.name", "t"]);
	const records = [];
	let backend;
	const httpPort = await new Promise((resolve) => {
		backend = http.createServer(async (req, res) => {
			const chunks = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", async () => {
				const body = Buffer.concat(chunks);
				// rawHeaders keeps duplicates (Node collapses req.headers), so a
				// double Authorization header is actually countable here.
				const authHeaders = [];
				for (let i = 0; i < req.rawHeaders.length; i += 2) {
					if (req.rawHeaders[i].toLowerCase() === "authorization") authHeaders.push(req.rawHeaders[i + 1]);
				}
				records.push(authHeaders);
				const [pathInfo, queryString = ""] = req.url.split("?");
				const env = {
					...process.env,
					REQUEST_METHOD: req.method,
					PATH_INFO: pathInfo,
					QUERY_STRING: queryString,
					GIT_PROJECT_ROOT: bareRoot,
					GIT_HTTP_EXPORT_ALL: "1",
					CONTENT_TYPE: req.headers["content-type"] || "",
					CONTENT_LENGTH: String(body.length)
				};
				if (req.headers["git-protocol"]) env.GIT_PROTOCOL = req.headers["git-protocol"];
				// Async on purpose: the client commands below run while the event
				// loop must stay free to answer them.
				let out;
				try {
					out = await new Promise((resolve, reject) => {
						const child = spawn("git", ["http-backend"], { env });
						const parts = [Buffer.alloc(0)];
						child.stdout.on("data", (c) => parts.push(c));
						child.stderr.on("data", () => {});
						child.on("error", reject);
						child.on("close", () => resolve(Buffer.concat(parts)));
						child.stdin.end(body);
					});
				} catch (error) {
					// The response carries a fixed message only — an error stack
					// goes to the test's stderr, never to the HTTP client.
					console.error(String(error.stack || error));
					out = Buffer.from("Status: 500 Internal Server Error\r\n\r\nInternal Server Error");
				}
				const sep = out.indexOf("\r\n\r\n");
				const text = out.subarray(0, sep).toString();
				// A success carries no Status line (defaults to 200); only errors do.
				const status = Number((text.match(/Status:\s+(\d+)/) || [])[1] || 200);
				const headers = text
					.split("\r\n")
					.filter((l) => l.includes(":"))
					.map((l) => {
						const [k, ...rest] = l.split(":");
						return [k.trim(), rest.join(":").trim()];
					});
				res.writeHead(status, headers);
				res.end(out.subarray(sep + 4));
			});
		});
		backend.listen(0, "127.0.0.1", () => resolve(backend.address().port));
	});
	const recorded = await new Promise((resolve) => setTimeout(() => resolve(records), 300));
	const httpUrl = `http://127.0.0.1:${httpPort}`;
	execFileSync("git", ["-C", pushWork, "remote", "add", "origin", `${httpUrl}/repo.git`], { cwd: pushWork });
	execFileSync("git", ["-C", pushWork, "config", `http.${httpUrl}/.extraheader`, "AUTHORIZATION: basic cGVyc2lzdGVk"], { cwd: pushWork });
	execFileSync("git", ["-C", pushWork, "commit", "--allow-empty", "-m", "x"], { cwd: pushWork });
	const pushEnv = { ...process.env, ...sharedGitAuthEnv(process.env, httpUrl, "tok-987654") };
	// Async client calls: the server answers from the same event loop.
	await execFileP("git", ["ls-remote", "origin"], { cwd: pushWork, env: pushEnv });
	await execFileP("git", ["push", "-q", "origin", "HEAD"], { cwd: pushWork, env: pushEnv });
	eq(recorded.length >= 2, true, "the push made its requests");
	eq(
		recorded.every((headers) => headers.length === 1),
		true,
		"every request carries exactly one Authorization header"
	);
	eq(
		recorded.flat().every((h) => h === `basic ${Buffer.from("x-access-token:tok-987654").toString("base64")}`),
		true,
		"the only Authorization header is the env-injected one"
	);
	eq(
		recorded.flat().some((h) => h.includes("cGVyc2lzdGVk")),
		false,
		"the persisted header never reached the server"
	);
	backend.close();

	// A REAL signing round trip: generate a passphrase-protected key, import
	// it through importGpgIfNeeded, sign a tag through the wrapper, verify.
	// Real gpg from here on — the fake on PATH answered the lifecycle checks
	// above but must not answer a signature.
	process.env.PATH = realPath;
	const realHome = path.join(W, "real-home");
	fs.mkdirSync(realHome);
	const keyHome = path.join(W, "key-home");
	fs.mkdirSync(keyHome);
	const genEnv = { ...process.env, GNUPGHOME: keyHome, HOME: realHome };
	let keyArmored = "";
	try {
		execFileSync(
			"gpg",
			[
				"--batch",
				"--pinentry-mode",
				"loopback",
				"--passphrase",
				"real-sign-pass",
				"--quick-generate-key",
				"Test Signer <test@example.com>",
				"rsa2048",
				"sign",
				"1d"
			],
			{ env: genEnv, stdio: ["ignore", "ignore", "pipe"] }
		);
		const fprLine = execFileSync("gpg", ["--list-secret-keys", "--with-colons"], { env: genEnv, encoding: "utf8" })
			.split("\n")
			.find((l) => l.startsWith("fpr:"));
		// A protected key exports only through the agent with loopback pinentry
		// and the passphrase supplied — no tty is available here.
		keyArmored = execFileSync(
			"gpg",
			[
				"--batch",
				"--pinentry-mode",
				"loopback",
				"--passphrase",
				"real-sign-pass",
				"--armor",
				"--export-secret-keys",
				fprLine.split(":").filter(Boolean).pop()
			],
			{ env: genEnv, encoding: "utf8" }
		);
	} catch (error) {
		console.log(
			`  ⚠️ skipped the real-sign round trip (key generation failed: ${
				String(error.stderr || error.message)
					.trim()
					.split("\n")[0]
			})`
		);
	}
	if (keyArmored) {
		const signDir = path.join(W, "real-sign");
		fs.mkdirSync(signDir);
		execFileSync("git", ["init", "-q", signDir], { cwd: signDir });
		execFileSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: signDir });
		process.chdir(signDir);
		const realRunnerTemp = path.join(W, "real-runner-temp");
		fs.mkdirSync(realRunnerTemp);
		process.env.RUNNER_TEMP = realRunnerTemp;
		process.env.GNUPGHOME = path.join(W, "sign-home");
		fs.mkdirSync(process.env.GNUPGHOME, { recursive: true });
		const keyid2 = importGpgIfNeeded({ gpg_private_key: keyArmored, gpg_passphrase: "real-sign-pass" });
		eq(keyid2.length >= 16, true, "the real key imported and returned its id");
		execFileSync("git", ["config", "user.name", "Test Signer"], { cwd: signDir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: signDir });
		execFileSync("git", ["commit", "--allow-empty", "-m", "empty"], { cwd: signDir });
		execFileSync("git", ["tag", "-s", "v1", "-m", "signed test tag"], { cwd: signDir });
		// gpg's verification output goes to stderr.
		const verify = spawnSync("git", ["verify-tag", "v1"], { cwd: signDir, encoding: "utf8" });
		eq(
			verify.status === 0 && `${verify.stdout}${verify.stderr}`.includes("Good signature"),
			true,
			"the tag signed through the wrapper verifies with a good signature"
		);
	}

	// The header-recording server must not keep the process alive.
	if (backend) {
		try {
			backend.close();
		} catch {
			// already closed
		}
	}

	// Kill every gpg-agent started against the test's temp homes before the
	// directories are removed, so nothing holds or rewrites files in them.
	for (const home of [keyHome, process.env.GNUPGHOME].filter(Boolean)) {
		try {
			execFileSync("gpgconf", ["--kill", "gpg-agent"], { env: { ...process.env, GNUPGHOME: home } });
		} catch {
			// no agent running for that home is fine
		}
	}
} finally {
	process.env.PATH = realPath;
	for (const k of ["RUNNER_TEMP", "HOME", "FAKE_GPG_LOG", "GNUPGHOME", "GPG_PASSPHRASE"]) delete process.env[k];
	Object.assign(process.env, realEnv);
	process.chdir(realCwd);
	fs.rmSync(W, { recursive: true, force: true });
}

if (failures) {
	console.log(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll gpg tests passed.");
