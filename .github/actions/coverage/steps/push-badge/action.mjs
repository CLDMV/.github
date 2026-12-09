/**
 * @fileoverview Commit and push badge.json to the badges branch, creating it
 * as an orphan branch on first run and skipping the commit when unchanged.
 * Node entrypoint for the push-badge action.
 *
 * The work happens in a FRESH temp repository — never inside a repo
 * checkout. The temp repo gets no hooks (core.hooksPath=/dev/null), no
 * borrowed config, and authenticates through git's environment-based
 * configuration (GIT_CONFIG_*), so no token lands in any remote URL or
 * config file, and no code from the checked-out repository can run between
 * the fetch and the push.
 *
 * Optionally publishes the repo's coverage index next to it (`index-path` →
 * `index-filename`, CLDMV/.github#540), in the same commit. A repo that
 * doesn't produce the index is skipped silently.
 *
 * `tests-failed: true` publishes a `tests failing` badge with no percentage
 * in place of the computed one (CLDMV/.github#565): a failing run's coverage
 * isn't accurate and the last good number would be stale. The next passing
 * run publishes a number again. `publish-badge: false` publishes the index
 * alone and leaves the badge as it is.
 *
 * @module @cldmv/.github.coverage.steps.push-badge
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { getInput, gitAuthEnv } from "../../../common/common/core.mjs";

/**
 * Run a git command with its arguments passed as an array — never a shell
 * string. execFileSync spawns git directly (no `sh -c`), so caller-/env-derived
 * values (branch names, the badge filename, the auth'd remote URL) can never be
 * reinterpreted as shell syntax.
 * @param {string[]} args - git arguments.
 * @param {object} [opts] - execFileSync options (cwd, stdio, env, …).
 * @returns {Buffer|string} execFileSync result.
 */
const git = (args, opts = {}) => execFileSync("git", args, opts);

/**
 * Warn that the coverage index is over the cap and won't be published. An
 * oversized index is skipped, not an error: the badge still publishes and the
 * coverage job stays green (CLDMV/.github#681). The cap exists so a huge index
 * isn't committed to the badges branch on every run; whatever index the
 * branch already holds is left as it is (its `commit` field says how old it is).
 * @param {number} maxBytes - The index-size cap in bytes.
 * @param {number} size - The index's size in bytes.
 */
function warnOverCap(maxBytes, size) {
	console.log(
		`::warning::push-badge: the coverage index is ${size} bytes, over the index-max-bytes cap of ${maxBytes}; publishing the badge without it. The index on the badges branch is left as it is.`
	);
}

/**
 * Read the coverage index through ONE file descriptor: no
 * exists/stat-then-read race, and the size cap is enforced on the opened
 * file before any byte is read. Returns null for the skip cases (no such
 * file; not a regular file; over the cap) and throws for anything else.
 * @param {string} indexPath
 * @param {number} maxBytes - The index-size cap in bytes (the index-max-bytes input).
 * @returns {string | null}
 */
function readIndexText(indexPath, maxBytes) {
	let fd;
	let text;
	try {
		try {
			fd = fs.openSync(indexPath, "r");
		} catch (e) {
			if (e && e.code === "ENOENT") {
				console.log(`No coverage index at ${indexPath}; publishing the badge only.`);
				return null;
			}
			throw e;
		}
		const st = fs.fstatSync(fd);
		if (!st.isFile()) {
			console.log(`No coverage index at ${indexPath} (not a regular file); publishing the badge only.`);
			return null;
		}
		if (st.size > maxBytes) {
			warnOverCap(maxBytes, st.size);
			return null;
		}
		text = fs.readFileSync(fd, "utf8");
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	if (Buffer.byteLength(text, "utf8") > maxBytes) {
		warnOverCap(maxBytes, Buffer.byteLength(text, "utf8"));
		return null;
	}
	return text;
}


/** Read the standard GitHub Actions environment input. */
export const FAILING_BADGE = Object.freeze({ schemaVersion: 1, label: "coverage", message: "tests failing", color: "red" });

// The push token is read inside the try below (so a missing token surfaces as a
// clear, caught error instead of an `...:undefined@...` auth failure). It's
// declared here at module scope only so `redact` — used by the top-level catch
// handler — can scrub it from any log line: git errors can echo the
// token-bearing remote URL. App tokens are also GitHub-Actions-masked, so this
// is defense-in-depth.
let botToken;
const redact = (value) => (botToken ? String(value).split(botToken).join("***") : String(value));

try {
	botToken = process.env.BOT_TOKEN || getInput("bot-token");
	if (!botToken) {
		throw new Error("push-badge: a push token is required — set the BOT_TOKEN env var or the bot-token input.");
	}

	const badgesBranch = getInput("badges-branch", { default: "badges" });
	const badgeFile = getInput("badge-filename", { default: "coverage.json" });
	// badge-filename becomes a filesystem path segment (the RUNNER_TEMP stash
	// path and the file committed to the badges branch). Require a bare filename
	// so a misconfigured caller can't write outside the temp dir or fail on a
	// missing intermediate directory via separators/traversal (`../x.json`,
	// `a/b.json`). Callers in this repo already pass plain basenames.
	if (!badgeFile || badgeFile !== path.basename(badgeFile) || badgeFile === "." || badgeFile === "..") {
		throw new Error(`push-badge: badge-filename must be a bare filename with no path separators (got "${badgeFile}").`);
	}
	/** Reject anything that isn't a bare filename (no separators or traversal). */
	const assertBareName = (name, input) => {
		if (!name || name !== path.basename(name) || name === "." || name === "..") {
			throw new Error(`push-badge: ${input} must be a bare filename with no path separators (got "${name}").`);
		}
	};
	const indexPath = getInput("index-path");
	const indexFile = getInput("index-filename", { default: "coverage-index.json" });
	const maxBytesRaw = getInput("index-max-bytes", { default: "10485760" });
	const maxBytes = Number(maxBytesRaw);
	if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
		throw new Error(`push-badge: index-max-bytes must be a positive integer (got "${maxBytesRaw}").`);
	}
	let publishIndex = false;
	/** The index, validated and re-serialized (never copied byte for byte). */
	let indexData;
	if (indexPath) {
		assertBareName(indexFile, "index-filename");
		if (indexFile === badgeFile) throw new Error(`push-badge: index-filename must differ from badge-filename ("${badgeFile}").`);
		const text = readIndexText(indexPath, maxBytes);
		if (text === null) {
			// the skip reason is printed by readIndexText
		} else {
			let parsed;
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new Error("push-badge: the coverage index is not valid JSON");
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("push-badge: the coverage index is not an object");
			// The index is @cldmv/vitest-runner's versioned function-level
			// format. Key text from the parsed index is never echoed into an
			// error message: a source path is labelled <a source path> (or
			// <dot path>) and a function name <a function name> — only the
			// expected shape is spelled out.
			const EXPECTED_INDEX =
				'{"version":1,"commit":"<sha or null>","files":{"<a source path>":{"<a function name>":["<test file names>"]}}}';
			if (parsed.version !== 1) throw new Error(`push-badge: the coverage index must be a versioned function-level index: ${EXPECTED_INDEX}.`);
			if (parsed.commit !== null && typeof parsed.commit !== "string") throw new Error(`push-badge: the coverage index's commit must be a sha string or null: ${EXPECTED_INDEX}.`);
			if (!parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
				throw new Error(`push-badge: the coverage index's files must be an object of per-source objects: ${EXPECTED_INDEX}.`);
			}
			for (const [file, funcs] of Object.entries(parsed.files)) {
				const fileLabel = typeof file === "string" && file.startsWith(".") ? "<dot path>" : "<a source path>";
				if (!funcs || typeof funcs !== "object" || Array.isArray(funcs)) {
					throw new Error(`push-badge: the coverage index entry for ${fileLabel} is not an object of function names to test file lists: ${EXPECTED_INDEX}.`);
				}
				for (const [, files] of Object.entries(funcs)) {
					if (!Array.isArray(files) || files.some((v) => typeof v !== "string")) {
						throw new Error(`push-badge: the coverage index entry for ${fileLabel} has a function whose value is not a list of test file names: ${EXPECTED_INDEX}.`);
					}
				}
			}
			indexData = parsed;
			publishIndex = true;
			console.log(`Coverage index found at ${indexPath}; publishing it as ${indexFile}.`);
		}
	}
	const testsFailed = getInput("tests-failed", { default: "false" }) === "true";
	const publishBadge = getInput("publish-badge", { default: "true" }) !== "false";
	if (!publishBadge && !publishIndex) {
		console.log("Badge not published (publish-badge: false) and no coverage index to publish — nothing to do.");
		process.exit(0);
	}
	const botName = getInput("bot-name", { required: true });
	const botEmail = getInput("bot-email", { required: true });
	const repository = getInput("repository", { required: true });

	console.log("::notice::push coverage badge (Node)");

	// A fresh temp repository: no hooks, no borrowed config, no persisted
	// credential — the fetch and push authenticate through the environment.
	const workDir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "badge-push-"));
	fs.chmodSync(workDir, 0o700);
	const remote = `https://github.com/${repository}.git`;
	const authEnv = gitAuthEnv(process.env, "https://github.com", botToken);

	/** git inside the temp repo, with the auth env merged in. */
	const gitIn = (args, opts = {}) =>
		git(args, {
			...opts,
			cwd: workDir,
			// Nothing from the runner's global or system git config is read:
			// no hook, alias or setting from the runner can run here, and no
			// runner setting can affect the push.
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...(opts.env || {}), ...authEnv }
		});

	gitIn(["init", "-q", "--initial-branch", badgesBranch]);
	// Nothing from any checkout may run here: no hooks at all, no sign config
	// inherited from elsewhere, and the identity is the bot's.
	gitIn(["config", "core.hooksPath", "/dev/null"]);
	gitIn(["config", "commit.gpgsign", "false"]);
	gitIn(["config", "tag.gpgsign", "false"]);
	gitIn(["config", "user.name", botName]);
	gitIn(["config", "user.email", botEmail]);

	// The signing key comes from the imported bot keyring, not from any
	// config file — or from an explicit input, for callers (and tests) that
	// provision the key themselves.
	const signingKey =
		getInput("signing-key") ||
		(execFileSync("gpg", ["--list-secret-keys", "--with-colons"], { encoding: "utf8" })
			.split("\n")
			.find((l) => l.startsWith("sec:"))
			?.split(":")[4] || "");
	if (!signingKey) throw new Error("push-badge: no signing key available — import the bot GPG key before this action or pass the signing-key input.");

	// Stage the badge outside any work tree first: the temp repo starts empty,
	// so the files are copied in per attempt (a retry re-copies over the
	// re-synced tip).
	const badgeSource = testsFailed ? null : path.join(process.cwd(), "badge.json");

	// Seed the branch from the remote when it exists (a first-run repo has no
	// badges branch — the commit then creates the orphan history).
	try {
		gitIn(["fetch", "--depth", "1", remote, badgesBranch], { stdio: "ignore" });
		gitIn(["checkout", "-q", "-B", badgesBranch, "FETCH_HEAD"]);
	} catch {
		console.log(`No ${badgesBranch} branch on the remote yet — creating it.`);
	}

	// Commit + push with retry. The coverage-badge trigger fires on the
	// default branch, `next`, AND `hotfixes`, so several branch runs can
	// target the shared `badges` branch at once. Each writes a DISTINCT
	// filename (coverage.json / coverage-next.json / coverage-hotfixes.json),
	// so there is never a content conflict — but a concurrent job can still
	// advance the branch tip between our fetch and our push, rejecting ours
	// as non-fast-forward. On that rejection, re-sync onto the latest tip and
	// replay our badge on top so a concurrent loser never drops its badge.
	const maxAttempts = 5;
	/** Synchronous, dependency-free sleep so retries don't collide in lockstep. */
	const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		if (publishBadge) {
			const target = path.join(workDir, badgeFile);
			if (testsFailed) {
				fs.writeFileSync(target, JSON.stringify(FAILING_BADGE));
			} else {
				fs.copyFileSync(badgeSource, target);
			}
			gitIn(["add", badgeFile]);
		}
		if (publishIndex) {
			// Re-serialized from the validated object: the committed file is
			// the index git reported, not bytes from the artifact.
			fs.writeFileSync(path.join(workDir, indexFile), JSON.stringify(indexData));
			gitIn(["add", indexFile]);
		}

		let unchanged = false;
		try {
			gitIn(["diff", "--cached", "--quiet"], { stdio: "ignore" });
			unchanged = true;
		} catch {
			unchanged = false;
		}
		if (unchanged) {
			console.log(`${publishBadge ? (publishIndex ? "Badge and coverage index" : "Badge") : "Coverage index"} unchanged — skipping commit.`);
			process.exit(0);
		}

		const message = testsFailed
			? publishBadge
				? `ci: mark coverage badge as tests failing${publishIndex ? " and update index" : ""}`
				: "ci: update coverage index (tests failed)"
			: !publishBadge
				? "ci: update coverage index"
				: publishIndex
				? "ci: update coverage badge and index"
				: "ci: update coverage badge";
		// The commit is signed with the bot's GPG key: the key was imported
		// into the runner's keyring by the publishing workflow before this
		// action runs. The signing key is passed with -c, not read from any
		// config file (global config is /dev/null here).
		gitIn(["-c", `user.signingkey=${signingKey}`, "commit", "-S", "-m", message], { stdio: "inherit" });

		try {
			// Pipe stderr so a rejection can be classified below; git writes push
			// progress to stderr, so nothing actionable is lost on success.
			gitIn(["push", remote, `${badgesBranch}:${badgesBranch}`], { stdio: ["ignore", "inherit", "pipe"] });
			process.exit(0);
		} catch (pushError) {
			const stderr = pushError.stderr ? redact(pushError.stderr.toString()).trim() : "";
			// Only a non-fast-forward rejection (a concurrent badge job advanced
			// the shared `badges` tip) is retryable. Auth / permission / network
			// failures are surfaced immediately rather than retried behind a
			// misleading "rejected" warning.
			const nonFastForward = /\[rejected\]|fetch first|non-fast-forward|updates were rejected/i.test(stderr);
			if (!nonFastForward || attempt === maxAttempts) {
				throw new Error(stderr || redact(pushError.message), { cause: pushError });
			}
			console.log(
				`::warning::badge push rejected (non-fast-forward, attempt ${attempt}/${maxAttempts}) — re-syncing '${badgesBranch}' and retrying…`
			);
			// Move onto the tip the concurrent job advanced (dropping our
			// just-made commit) and let the loop replay our badge file on the new
			// base — distinct per-branch filenames guarantee a clean replay.
			sleepSync(200 + Math.floor(Math.random() * 400));
			gitIn(["fetch", "--depth", "1", remote, badgesBranch], { stdio: "ignore" });
			gitIn(["reset", "--hard", "FETCH_HEAD"], { stdio: "inherit" });
		}
	}
} catch (error) {
	console.error(`::error::${redact(error.message)}`);
	process.exit(1);
}
