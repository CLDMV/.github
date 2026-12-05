/**
 * @fileoverview Create or update VERSION_TAGS.md documenting the current major
 * version tag mappings, committed bot-signed on top of the integration branch
 * tip (next, or hotfixes for a hotfix release) and pushed as a fast-forward.
 * Never touches the default branch, and never fails the release: every skip
 * path warns and exits 0. Node entrypoint for the
 * generate-version-documentation action.
 * @module @cldmv/.github.git.steps.generate-version-documentation
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getInput, gitAuthEnv } from "../../../common/common/core.mjs";
import { api, parseRepo } from "../../../github/api/_api/core.mjs";
import { importGpgIfNeeded, configureGitIdentity } from "../../../github/api/_api/gpg.mjs";
import { isPushableSignature } from "../../../github/steps/redirect-hotfix-pr/action.mjs";
import { decideTarget, guardTarget, mergedPrHeadRefs } from "./_impl.mjs";

/** Compare two version-ish strings the way `sort -V` would. */
const versionCompare = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** Run a git command (argument vector) and return trimmed stdout. */
const git = (args, opts = {}) =>
	execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...opts })
		.toString()
		.trim();

/** Run a git command, capturing stdout+stderr so a push rejection carries git's reason. */
const gitCapturing = (args, opts = {}) => {
	try {
		return { ok: true, stdout: execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }), stderr: "" };
	} catch (e) {
		return { ok: false, stdout: e.stdout || "", stderr: e.stderr || e.message };
	}
};

/** Regenerate VERSION_TAGS.md from the local tags. Returns its content. */
function renderVersionTagsDoc() {
	const lines = [
		"# Version Tags",
		"",
		"This repository uses semantic versioning with automated major version tag updates.",
		"",
		"## Current Major Versions",
		""
	];

	// List all major version tags (vN) and map each to its latest patch.
	const majorTags = git(["tag", "-l", "v[0-9]*"])
		.split("\n")
		.map((tag) => tag.trim())
		.filter((tag) => /^v\d+$/.test(tag))
		.sort(versionCompare);

	for (const majorTag of majorTags) {
		const patches = git(["tag", "-l", `${majorTag}.*`])
			.split("\n")
			.map((tag) => tag.trim())
			.filter(Boolean)
			.sort(versionCompare);
		const latestPatch = patches[patches.length - 1];
		lines.push(latestPatch ? `- \`${majorTag}\` → \`${latestPatch}\`` : `- \`${majorTag}\` → \`${majorTag}\``);
	}

	lines.push(
		"",
		"## Usage",
		"",
		"Reference workflows using major version tags for automatic updates:",
		"",
		"```yaml",
		"jobs:",
		"  ci:",
		"    uses: CLDMV/.github/workflows/ci.yml@v4",
		"```",
		"",
		"Or use specific versions for stability:",
		"",
		"```yaml",
		"jobs:",
		"  ci:",
		"    uses: CLDMV/.github/workflows/ci.yml@v4.0.1",
		"```",
		"",
		"Major version tags are automatically updated when new patch/minor releases are published."
	);
	return lines.join("\n") + "\n";
}

/**
 * Decide the target branch from the merged pull requests associated with the
 * release commit. A lookup failure falls back to the default target.
 * @param {object} args
 * @param {string} args.token
 * @param {string} args.owner
 * @param {string} args.repo
 * @param {string} args.sha - The release commit.
 * @returns {Promise<{target: string, reason: string}>}
 */
async function resolveTarget({ token, owner, repo, sha }) {
	let prHeadRefs = [];
	try {
		const pulls = await api("GET", `/commits/${sha}/pulls`, null, { token, owner, repo });
		prHeadRefs = mergedPrHeadRefs(pulls);
	} catch (e) {
		console.log(
			`::warning::Could not look up the release pull request (${e.message.split("\n")[0]}) — falling back to the default documentation target`
		);
	}
	return decideTarget({ prHeadRefs });
}

/**
 * Run the documentation update. Every skip path logs a warning and returns
 * normally — a documentation update never fails the release.
 * @param {object} args
 * @param {boolean} args.createDocumentation
 * @param {string} args.token - The job's App token (contents write).
 * @param {string} args.taggerName
 * @param {string} args.taggerEmail
 * @param {string} args.gpgPrivateKey
 * @param {string} args.gpgPassphrase
 * @param {string} args.repository - owner/repo.
 * @param {string} args.sha - The release commit the run is on.
 * @param {string} [args.cwd] - The checkout to work in.
 * @returns {Promise<string>} What happened: skipped | committed | noop.
 */
export async function run({
	createDocumentation,
	token,
	taggerName,
	taggerEmail,
	gpgPrivateKey,
	gpgPassphrase,
	repository,
	sha,
	cwd = process.cwd()
}) {
	const skip = (reason) => {
		console.log(`::warning::Skipping VERSION_TAGS.md documentation: ${reason}`);
		return "skipped";
	};
	if (!createDocumentation) {
		console.log("Skipping version documentation (create-documentation != 'true')");
		return "skipped";
	}
	if (!token) return skip("no App token was provided");
	if (!gpgPrivateKey) return skip("no bot GPG key is configured — the documentation commit is never pushed unsigned");

	if (!taggerName || !taggerEmail)
		return skip("no bot identity is configured — the documentation commit is never made under the runner's identity");
	const { owner, repo } = parseRepo(repository);
	const serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com";
	const authEnv = { ...process.env, ...gitAuthEnv(process.env, serverUrl, token) };

	try {
		return await work({ token, owner, repo, taggerName, taggerEmail, gpgPrivateKey, gpgPassphrase, sha, cwd, authEnv, skip });
	} catch (e) {
		// A documentation update never fails the release: an unexpected
		// failure (a dirty tree, a signing or commit error, anything else)
		// warns and skips — the next run redoes the work.
		return skip((e.message || String(e)).split("\n")[0]);
	}
}

/** The actual work, split out so run() can guarantee the never-fail wrap. */
async function work({ token, owner, repo, taggerName, taggerEmail, gpgPrivateKey, gpgPassphrase, sha, cwd, authEnv, skip }) {
	const { target, reason: targetReason } = await resolveTarget({ token, owner, repo, sha });
	const guard = guardTarget(target);
	if (!guard.ok) return skip(guard.reason);
	console.log(`📌 Documentation target: ${target} (${targetReason})`);

	// Fetch the target branch with the credential in the command environment —
	// never in a URL, an argv or .git/config. Returns a skip result when the
	// branch cannot be documented on: a missing remote branch ("couldn't find
	// remote ref" — checked alone, so an access failure like "Repository not
	// found" keeps its own message) skips right here, and any other fetch
	// error skips with its reason. The branch's existence is judged ONLY by
	// the fetch itself — never by a local remote-tracking ref, which can be
	// stale and would make the step push a branch the remote does not have.
	const fetchTarget = () => {
		const r = gitCapturing(["fetch", "origin", `+refs/heads/${target}:refs/remotes/origin/${target}`], { cwd, env: authEnv });
		if (!r.ok) {
			if (/couldn't find remote ref/.test(r.stderr)) {
				return skip(`the ${target} branch does not exist on the remote`);
			}
			console.log(`::warning::Could not fetch ${target} (${(r.stderr || "").trim().split("\n")[0]}) — skipping the documentation update`);
			return "skipped";
		}
		return "";
	};

	// Two attempts: the push is a plain fast-forward, so if the branch moved
	// mid-run the first push is refused, the branch is re-fetched and the
	// commit remade on the new tip before the second push.
	const maxAttempts = 2;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const fetchResult = fetchTarget();
		if (fetchResult) return fetchResult;

		// All work happens in a TEMPORARY worktree on the target's tip: the
		// release job's own checkout is never switched, dirtied or committed
		// to. The worktree shares this repo's refs and config, so the tags
		// renderVersionTagsDoc reads are the same ones. The worktree lives
		// under a PRIVATE parent directory (0700, unique by construction) so
		// only the runner user can read what it holds.
		const parent = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "version-tags-"));
		const worktree = path.join(parent, "wt");
		execFileSync("git", ["worktree", "add", "--detach", worktree, `refs/remotes/origin/${target}`], {
			cwd,
			stdio: ["ignore", "inherit", "inherit"]
		});
		try {
			const wt = (args, opts = {}) => git(args, { cwd: worktree, ...opts });
			const wtCapturing = (args, opts = {}) => gitCapturing(args, { cwd: worktree, ...opts });
			fs.writeFileSync(path.join(worktree, "VERSION_TAGS.md"), renderVersionTagsDoc(), "utf8");
			// A brand-new (untracked) file is invisible to git diff alone;
			// status covers untracked, modified and staged.
			if (wt(["status", "--porcelain", "--", "VERSION_TAGS.md"]).length === 0) {
				console.log(`ℹ️ VERSION_TAGS.md on ${target} is already up to date — nothing to commit.`);
				return "noop";
			}
			wt(["add", "VERSION_TAGS.md"]);

			const keyid = importGpgIfNeeded({ gpg_private_key: gpgPrivateKey, gpg_passphrase: gpgPassphrase });
			// configureGitIdentity writes the repo-LOCAL config (shared by
			// every worktree) from process.cwd() — the job's checkout. Same
			// repo, same config file, so the identity applies inside the
			// worktree; it never writes global or system config.
			configureGitIdentity({ tagger_name: taggerName, tagger_email: taggerEmail, keyid, enableSign: true });
			wt(["commit", "-S", "-m", "docs: update version tags documentation"]);

			// A signature that the branch's rules would reject must never be
			// pushed: verify the commit is signed the way the pushable-signature
			// gate requires.
			const sigStatus = wt(["log", "-1", "--format=%G?"]);
			if (!isPushableSignature(sigStatus)) {
				return skip(`the documentation commit is not verifiably signed (git '%G?' = '${sigStatus || "<empty>"}') — nothing was pushed`);
			}

			const push = wtCapturing(["push", "origin", `HEAD:refs/heads/${target}`], { env: authEnv });
			if (push.ok) {
				console.log(`🚀 VERSION_TAGS.md committed and pushed to ${target} (fast-forward).`);
				return "committed";
			}
			const nonFastForward = /\[rejected\]|fetch first|non-fast-forward|updates were rejected/i.test(push.stderr);
			if (!nonFastForward || attempt === maxAttempts) {
				console.log(
					`::warning::Pushing VERSION_TAGS.md to ${target} was refused (${(push.stderr || "").trim().split("\n")[0]}) — nothing was pushed; the next run redoes the work.`
				);
				return "skipped";
			}
			console.log(
				`⚠️ ${target} moved while this run was working — re-fetching and remaking the commit (attempt ${attempt + 1}/${maxAttempts}).`
			);
		} finally {
			try {
				execFileSync("git", ["worktree", "remove", "--force", worktree], { cwd, stdio: ["ignore", "ignore", "ignore"] });
			} catch {
				// best-effort cleanup; a leftover worktree is removed by the
				// next run's add or by the runner's temp cleanup.
			}
			try {
				fs.rmSync(parent, { recursive: true, force: true });
			} catch {
				// best-effort as well — the runner clears its temp directory.
			}
		}
	}
	return "skipped";
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
	try {
		const result = await run({
			createDocumentation: getInput("create-documentation", { default: "false" }) === "true",
			token: getInput("github_token"),
			taggerName: getInput("tagger-name"),
			taggerEmail: getInput("tagger-email"),
			gpgPrivateKey: getInput("gpg_private_key"),
			gpgPassphrase: getInput("gpg_passphrase"),
			repository: process.env.GITHUB_REPOSITORY || "",
			sha: process.env.GITHUB_SHA || ""
		});
		const { setOutputs } = await import("../../../common/common/core.mjs");
		setOutputs({ result });
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exit(1);
	}
}
