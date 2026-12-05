/**
 * @fileoverview Commit and push badge.json to the badges branch, creating it
 * as an orphan branch on first run and skipping the commit when unchanged.
 * Node entrypoint for the push-badge action.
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
import path from "node:path";
import { execFileSync } from "node:child_process";
import { getInput } from "../../../common/common/core.mjs";

/**
 * Run a git command with its arguments passed as an array — never a shell
 * string. execFileSync spawns git directly (no `sh -c`), so caller-/env-derived
 * values (branch names, the badge filename, the auth'd remote URL) can never be
 * reinterpreted as shell syntax. This is the CodeQL-recommended remediation for
 * js/indirect-command-line-injection.
 * @param {string[]} args - git arguments.
 * @param {object} [opts] - execFileSync options (stdio, env, …).
 * @returns {Buffer|string} execFileSync result.
 */
const git = (args, opts = {}) => execFileSync("git", args, opts);

/** Badge published when the tests failed: no percentage, since none is accurate. */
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
	let publishIndex = false;
	if (indexPath) {
		assertBareName(indexFile, "index-filename");
		if (indexFile === badgeFile) throw new Error(`push-badge: index-filename must differ from badge-filename ("${badgeFile}").`);
		publishIndex = fs.existsSync(indexPath) && fs.statSync(indexPath).isFile();
		console.log(publishIndex ? `Coverage index found at ${indexPath}; publishing it as ${indexFile}.` : `No coverage index at ${indexPath}; publishing the badge only.`);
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

	git(["config", "user.name", botName]);
	git(["config", "user.email", botEmail]);

	// Stash the computed badge outside the work tree before switching branches.
	const stashedBadge = path.join(process.env.RUNNER_TEMP || ".", badgeFile);
	if (publishBadge && testsFailed) {
		fs.writeFileSync(stashedBadge, JSON.stringify(FAILING_BADGE));
	} else if (publishBadge) {
		fs.copyFileSync("badge.json", stashedBadge);
	}
	const stashedIndex = path.join(process.env.RUNNER_TEMP || ".", indexFile);
	if (publishIndex) fs.copyFileSync(indexPath, stashedIndex);

	// The type-check / coverage runs leave the tree dirty; git won't switch
	// branches with a dirty tree, so stash everything first.
	console.log("Stashing working tree before branch switch…");
	try {
		git(["stash", "push", "--include-untracked", "--message", "badge-branch-switch"], { stdio: "inherit" });
	} catch {
		// Nothing to stash is fine.
	}

	// Fetches and pushes both go through the token-bearing remote URL: the
	// checkout may not carry a usable credential (the workspace install
	// removes persisted checkout credentials before this runs, and token-free
	// checkouts never had one).
	const remote = `https://x-access-token:${botToken}@github.com/${repository}.git`;

	let fetched = false;
	try {
		// Fetching by URL (not `origin`) leaves no remote-tracking ref, so the
		// branch checkout goes via FETCH_HEAD.
		git(["fetch", remote, badgesBranch], { stdio: "ignore" });
		git(["checkout", "-B", badgesBranch, "FETCH_HEAD"], { stdio: "inherit" });
		fetched = true;
	} catch {
		fetched = false;
	}

	if (fetched) {
		git(["checkout", badgesBranch], { stdio: "inherit" });
	} else {
		// First run: create an orphan branch with no history.
		git(["checkout", "--orphan", badgesBranch], { stdio: "inherit" });
		try {
			git(["rm", "-rf", ".", "--quiet"], { stdio: "ignore" });
		} catch {
			// Empty tree is fine.
		}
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
			fs.copyFileSync(stashedBadge, badgeFile);
			git(["add", badgeFile]);
		}
		if (publishIndex) {
			fs.copyFileSync(stashedIndex, indexFile);
			git(["add", indexFile]);
		}

		let unchanged = false;
		try {
			git(["diff", "--cached", "--quiet"], { stdio: "ignore" });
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
		git(["commit", "-S", "-m", message], { stdio: "inherit" });

		try {
			// Pipe stderr so a rejection can be classified below; git writes push
			// progress to stderr, so nothing actionable is lost on success.
			git(["push", remote, badgesBranch], { stdio: ["ignore", "inherit", "pipe"] });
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
			git(["fetch", remote, badgesBranch], { stdio: "ignore" });
			git(["reset", "--hard", "FETCH_HEAD"], { stdio: "inherit" });
		}
	}
} catch (error) {
	console.error(`::error::${redact(error.message)}`);
	process.exit(1);
}
