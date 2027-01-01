/**
 * @fileoverview Two modes around one job — scope the fetch token to the
 * embedded repos before it exists, then clone with it:
 *
 *   detect: read the gitlinks in the parent's HEAD, probe which private
 *           convention applies with a short-lived App JWT (the JWT never
 *           leaves this step), and emit the exact owner/repo list the fetch
 *           token must be scoped to. No installation token is created here.
 *           Probes use GET /repos/{owner}/{repo}/installation — the one
 *           repository endpoint a JWT can authenticate; it answers 200 when
 *           the App is installed with access to the repo and 404 when the
 *           repo doesn't exist or the App can't reach it.
 *   fetch:  clone each embedded repo into its expected directory with a
 *           pre-minted, list-scoped bot App token.
 *
 * Two conventions are supported (auto-detected per the design in
 * docs/conventions/embedded-tests-ci.md):
 *
 *   1. Per-path:      each gitlink path → <org>/<repo>-<dashed-path>
 *   2. Consolidated:  all gitlinks → subdirs of <org>/<repo>-embedded
 *
 * Selection: probe for <org>/<repo>-embedded; if accessible, use consolidated
 * for all gitlinks. Otherwise use per-path. If both per-path repos AND
 * <repo>-embedded exist, prefer consolidated and warn.
 *
 * @module @cldmv/.github.actions.github.steps.fetch-embedded-repos
 */

import { runFile, getInput, setOutput, appendSummary, debugLog, repoUrl, gitAuthEnv } from "../../../common/common/core.mjs";
import { api, parseRepo } from "../../api/_api/core.mjs";
import { mkdtempSync, rmSync, mkdirSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { createAppJwt, parseGitlinks, embeddedRepoList, pathToSuffix, probeStatus, probeAbsent } from "./_impl.mjs";

// Fetch-flow state, assigned by run() before dispatch and closed over by the
// clone helpers below. Undefined outside the action entrypoint (tests import
// detect() and pass their own context).
let token = "";
let serverUrl = "https://github.com";
let debug = false;
let owner = "";
let parentName = "";

// Cloned gitlink paths, recorded for the fetched_paths output and the step
// summary. Module-level: the fetch helpers below append to it.
const fetched = [];

/**
 * Resolve the embedded repository list before any token exists.
 *
 * Probes run against `GET /repos/{owner}/{repo}/installation` with the App
 * JWT: 200 means the App is installed with access to that repository, 404
 * means the repo doesn't exist or the App can't reach it. A 401 is a rejected
 * JWT (wrong client id or private key) and is always a hard error, never an
 * absence; a rate-limited 403 is transient, not an absence.
 *
 * @param {object} ctx
 * @param {string} ctx.clientId - The App's client id (the JWT's iss claim).
 * @param {string} ctx.privateKey - PEM private key of the bot App.
 * @param {Array<{sha: string, path: string}>} ctx.gitlinks - Gitlinks in the parent's HEAD.
 * @param {string} ctx.owner - The parent repository's owner.
 * @param {string} ctx.parentName - The parent repository's name.
 * @param {(method: string, path: string, body: unknown, opts: {token: string, owner: string, repo: string}) => Promise<unknown>} [ctx.api]
 *   API implementation override (tests inject a recording stub).
 * @returns {Promise<{skipped_reason?: string, convention?: string, repositories?: string[]}>}
 *   `skipped_reason` is set (and nothing else) when detection skips silently;
 *   otherwise the resolved convention and the exact repository list.
 * @throws {Error} On any condition that must fail the step loudly.
 */
export async function detect({ clientId, privateKey, gitlinks, owner: ctxOwner, parentName: ctxParent, api: apiImpl = api }) {
	// ── Short-circuit on missing App credentials (the fork-PR case). ──
	if (!clientId || !privateKey) {
		return { skipped_reason: "no-secrets" };
	}

	// ── Short-circuit when there is nothing to fetch. ──
	if (!gitlinks || gitlinks.length === 0) {
		return { skipped_reason: "no-gitlinks" };
	}

	const jwt = createAppJwt(privateKey, clientId);

	// ── Determine the convention by probing <org>/<repo>-embedded with the
	// App JWT: repository existence and access are resolved before any
	// installation token is minted, so the token can be scoped to the exact
	// list. ──
	let convention = "per-path";
	try {
		await apiImpl("GET", "/installation", null, { token: jwt, owner: ctxOwner, repo: `${ctxParent}-embedded` });
		convention = "consolidated";
	} catch (e) {
		const status = probeStatus(e);
		if (status === 401) {
			throw new Error("The bot App rejected the JWT (HTTP 401) — check the App's client id and private key", { cause: e });
		}
		if (probeAbsent(e)) {
			// Repo doesn't exist or isn't accessible to the App — fall back to per-path.
			debugLog(`Probe for ${ctxOwner}/${ctxParent}-embedded returned ${status}; assuming per-path convention.`, e.message);
		} else {
			// A probe that could not run (rate limit, network, server error) must
			// not silently pick a convention.
			throw new Error(
				`Could not probe ${ctxOwner}/${ctxParent}-embedded${status ? ` (HTTP ${status})` : ""} — cannot resolve the embedded convention`,
				{ cause: e }
			);
		}
	}

	const repositories = embeddedRepoList(gitlinks, ctxParent, ctxOwner, convention);

	// The list is derived one-per-gitlink (or the single consolidated repo),
	// so it is non-empty whenever gitlinks exist. The mint must never see an
	// empty list — that would hand the token to every repository the App is
	// installed on — so refuse loudly rather than emit one.
	if (repositories.length === 0) {
		throw new Error("No embedded repository names could be derived from the gitlinks — refusing to continue without a repository list");
	}

	if (convention === "consolidated") {
		console.log(`::notice::Using consolidated convention: ${ctxOwner}/${ctxParent}-embedded`);

		// Detect per-path conflicts (warn if both exist for any gitlink). The
		// JWT sees every repository the App can access, so the probe is exact.
		const conflicts = [];
		for (const { path } of gitlinks) {
			const perPathRepo = `${ctxParent}-${pathToSuffix(path)}`;
			try {
				await apiImpl("GET", "/installation", null, { token: jwt, owner: ctxOwner, repo: perPathRepo });
				conflicts.push(`${ctxOwner}/${perPathRepo}`);
			} catch (e) {
				const status = probeStatus(e);
				if (status === 401) {
					throw new Error("The bot App rejected the JWT (HTTP 401) — check the App's client id and private key", { cause: e });
				}
				if (probeAbsent(e)) {
					// Doesn't exist or not accessible — no conflict.
				} else {
					// Advisory check only: a probe that could not run is logged,
					// not treated as either a conflict or an absence.
					debugLog(`Could not check per-path conflict for ${ctxOwner}/${perPathRepo}${status ? ` (HTTP ${status})` : ""}.`, e.message);
				}
			}
		}
		if (conflicts.length > 0) {
			console.log(`::warning::Both '${ctxOwner}/${ctxParent}-embedded' AND per-path repos exist; using consolidated.`);
			for (const c of conflicts) {
				console.log(`  - ${c}`);
			}
			console.log("Consider removing the per-path repos to make the convention choice unambiguous.");
		}
	} else {
		console.log("::notice::Using per-path convention (one private repo per gitlink)");

		// Every per-path candidate must exist and be accessible to the App
		// before the mint runs: the fetch would fail loudly later anyway, and
		// the mint must not be handed a repository the installation cannot
		// serve. Fail here, naming the repo.
		for (const fullName of repositories) {
			const name = fullName.split("/")[1];
			try {
				await apiImpl("GET", "/installation", null, { token: jwt, owner: ctxOwner, repo: name });
			} catch (e) {
				const status = probeStatus(e);
				if (status === 401) {
					throw new Error("The bot App rejected the JWT (HTTP 401) — check the App's client id and private key", { cause: e });
				}
				if (probeAbsent(e)) {
					throw new Error(
						`App does not have access to ${fullName} (or the repository does not exist); install the bot App on it, or create it following one of the two conventions in docs/conventions/embedded-tests-ci.md`,
						{ cause: e }
					);
				}
				throw new Error(
					`Could not verify access to ${fullName}${status ? ` (HTTP ${status})` : ""} — the fetch token must not be minted unverified`,
					{ cause: e }
				);
			}
		}
	}

	return { convention, repositories };
}

// ──────────────────────────────────────────────────────────────────────
// fetch — clone each embedded repo with the pre-minted, list-scoped token.
// Script-only: invoked by run() below.
// ──────────────────────────────────────────────────────────────────────

async function fetchRepos({ gitlinks, conventionInput }) {
	// ── Determine the convention. ──
	// Standalone path only: the build-and-test composite always passes the
	// convention the detect invocation resolved, so this probe runs only when
	// the action is used by itself. It reads with the installation token
	// passed in `token` — NOT a JWT: GET /repos/{owner}/{repo} is a repository
	// endpoint an installation token can authenticate.
	let convention;
	if (conventionInput) {
		convention = conventionInput;
	} else {
		let embeddedRepoExists = false;
		try {
			await api("GET", "", null, { token, owner, repo: `${parentName}-embedded` });
			embeddedRepoExists = true;
		} catch (e) {
			const status = probeStatus(e);
			if (status === 401) {
				throw new Error("The bot rejected the token (HTTP 401) — check the App token passed to the fetch step", { cause: e });
			}
			if (probeAbsent(e)) {
				// Repo doesn't exist or isn't accessible to the App — fall back to per-path.
				debugLog(`Probe for ${owner}/${parentName}-embedded returned ${status}; assuming per-path convention.`, e.message);
			} else {
				// A probe that could not run (rate limit, network, server error) must
				// not silently pick a convention.
				throw new Error(
					`Could not probe ${owner}/${parentName}-embedded${status ? ` (HTTP ${status})` : ""} — cannot resolve the embedded convention`,
					{ cause: e }
				);
			}
		}

		if (embeddedRepoExists) {
			convention = "consolidated";
			console.log(`::notice::Using consolidated convention: ${owner}/${parentName}-embedded`);

			// Detect per-path conflicts (warn if both exist for any gitlink).
			const conflicts = [];
			for (const { path } of gitlinks) {
				const perPathRepo = `${parentName}-${pathToSuffix(path)}`;
				try {
					await api("GET", "", null, { token, owner, repo: perPathRepo });
					conflicts.push(`${owner}/${perPathRepo}`);
				} catch (e) {
					const status = probeStatus(e);
					if (status === 401) {
						throw new Error("The bot rejected the token (HTTP 401) — check the App token passed to the fetch step", { cause: e });
					}
					if (probeAbsent(e)) {
						// Doesn't exist or not accessible — no conflict.
					} else {
						// Advisory check only: a probe that could not run is logged,
						// not treated as either a conflict or an absence.
						debugLog(`Could not check per-path conflict for ${owner}/${perPathRepo}${status ? ` (HTTP ${status})` : ""}.`, e.message);
					}
				}
			}
			if (conflicts.length > 0) {
				console.log(`::warning::Both '${owner}/${parentName}-embedded' AND per-path repos exist; using consolidated.`);
				for (const c of conflicts) {
					console.log(`  - ${c}`);
				}
				console.log("Consider removing the per-path repos to make the convention choice unambiguous.");
			}
		} else {
			convention = "per-path";
			console.log("::notice::Using per-path convention (one private repo per gitlink)");
		}
	}
	setOutput("convention", convention);

	// ── Fetch each embedded repo. ──
	// Partial success is NOT acceptable — any failure exits the action with
	// the partial fetched_paths recorded for diagnosis.
	try {
		if (convention === "consolidated") {
			await fetchConsolidated(gitlinks);
		} else {
			await fetchPerPath(gitlinks);
		}
	} catch (e) {
		console.log(`::error::${e.message}`);
		setOutput("fetched_paths", fetched.join("\n"));
		process.exit(1);
	}

	setOutput("fetched_paths", fetched.join("\n"));

	// ── Summary to $GITHUB_STEP_SUMMARY. ──
	const lines = ["### 📦 Embedded private repos", "", `**Convention:** \`${convention}\``, "", "**Fetched:**"];
	for (const p of fetched) {
		lines.push(`- \`${p}\``);
	}
	appendSummary(lines.join("\n") + "\n");
}

// ──────────────────────────────────────────────────────────────────────
// action entrypoint
// ──────────────────────────────────────────────────────────────────────

async function run() {
	const mode = getInput("mode") || "fetch";
	debug = getInput("debug") === "true";
	serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com";
	({ owner, repo: parentName } = parseRepo(process.env.GITHUB_REPOSITORY));
	const gitlinks = parseGitlinks(runFile("git", ["ls-tree", "-r", "HEAD"]));

	if (gitlinks.length > 0) {
		console.log(`::notice::Found ${gitlinks.length} embedded gitlink(s) to fetch`);
		if (debug) {
			for (const { sha, path } of gitlinks) {
				console.log(`  ${sha} → ${path}`);
			}
		}
	}

	if (mode === "detect") {
		const clientId = getInput("client-id") || process.env.BOT_APP_CLIENT_ID || "";
		const privateKey = getInput("private-key") || process.env.BOT_APP_PRIVATE_KEY || "";
		const r = await detect({ clientId, privateKey, gitlinks, owner, parentName });
		setOutput("skipped_reason", r.skipped_reason || "");
		setOutput("repositories", r.repositories ? r.repositories.join("\n") : "");
		setOutput("convention", r.convention || "");
		if (r.skipped_reason === "no-secrets") {
			console.log(
				"::notice::No bot App credentials available; skipping embedded-repo detection (typical for fork-PR runs without secrets)"
			);
			appendSummary("### 📦 Embedded private repos\n\n**Skipped:** no bot App credentials available (typical for fork PRs).\n");
		} else if (r.skipped_reason === "no-gitlinks") {
			console.log("::notice::No embedded gitlinks found in HEAD; nothing to fetch");
			appendSummary("### 📦 Embedded private repos\n\n**Skipped:** no embedded gitlinks found in HEAD.\n");
		} else {
			console.log(`::notice::Embedded fetch token will be scoped to: ${r.repositories.join(", ")}`);
		}
		return;
	}

	// ── fetch mode ──
	token = getInput("token");
	const conventionInput = getInput("convention");

	// Short-circuit on missing token (the fork-PR case, standalone use).
	if (!token) {
		console.log("::notice::No bot App token available; skipping embedded-repo fetch (typical for fork-PR runs without secrets)");
		setOutput("skipped_reason", "no-secrets");
		setOutput("fetched_paths", "");
		setOutput("convention", "");
		appendSummary("### 📦 Embedded private repos\n\n**Skipped:** no bot App token available (typical for fork PRs).\n");
		return;
	}

	// Short-circuit when there is nothing to fetch.
	if (gitlinks.length === 0) {
		console.log("::notice::No embedded gitlinks found in HEAD; nothing to fetch");
		setOutput("skipped_reason", "no-gitlinks");
		setOutput("fetched_paths", "");
		setOutput("convention", "");
		appendSummary("### 📦 Embedded private repos\n\n**Skipped:** no embedded gitlinks found in HEAD.\n");
		return;
	}

	await fetchRepos({ gitlinks, conventionInput });
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
	await run().catch((e) => {
		console.log(`::error::${e.message}`);
		process.exit(1);
	});
}

// ──────────────────────────────────────────────────────────────────────
// helpers
// ──────────────────────────────────────────────────────────────────────

/**
 * Clone `repoFullName` into `dest`, authenticating the one command through
 * the clone's environment (gitAuthEnv) so the token never lands in the
 * clone's .git/config the way a tokenized remote URL would, and stays out of
 * the process argv.
 */
function cloneRepo(repoFullName, dest, extraArgs = []) {
	execFileSync("git", ["clone", ...extraArgs, "--quiet", repoUrl(serverUrl, parseRepo(repoFullName)), dest], {
		stdio: "inherit",
		env: { ...process.env, ...gitAuthEnv(process.env, serverUrl, token) }
	});
}

async function fetchConsolidated(gitlinks) {
	const embeddedRepo = `${owner}/${parentName}-embedded`;
	const tmpDir = mkdtempSync(join(tmpdir(), "git-embedded-"));

	try {
		try {
			cloneRepo(embeddedRepo, tmpDir);
		} catch {
			throw new Error(`Failed to clone ${embeddedRepo} (check that the bot App is installed on this repo)`);
		}

		for (const { sha, path } of gitlinks) {
			const cleanPath = path.replace(/\/$/, "");

			// Pin the tmp clone to this gitlink's SHA. Each gitlink in the
			// parent can pin a different SHA of -embedded; the tmp gets
			// re-pinned per gitlink before extracting its subdir.
			try {
				runFile("git", ["-C", tmpDir, "checkout", "--quiet", "--detach", sha], { stdio: "inherit" });
			} catch {
				throw new Error(`SHA ${sha} not found on ${embeddedRepo}; push the missing commit for path '${path}'`);
			}

			const src = join(tmpDir, cleanPath);
			if (!existsSync(src)) {
				throw new Error(`Path '${path}' not found in ${embeddedRepo}@${sha} (expected directory at ${src})`);
			}

			// Stage into parent's working tree at the gitlink path.
			const parent = dirname(cleanPath);
			if (parent && parent !== ".") {
				mkdirSync(parent, { recursive: true });
			}
			rmSync(cleanPath, { recursive: true, force: true });
			cpSync(src, cleanPath, { recursive: true });

			fetched.push(cleanPath);
			console.log(`  ✓ ${cleanPath}  ←  ${embeddedRepo}@${sha.slice(0, 8)}/${cleanPath}`);
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function fetchPerPath(gitlinks) {
	for (const { sha, path } of gitlinks) {
		const cleanPath = path.replace(/\/$/, "");
		const suffix = pathToSuffix(path);
		const repoFullName = `${owner}/${parentName}-${suffix}`;

		try {
			cloneRepo(repoFullName, cleanPath, ["--no-checkout"]);
		} catch {
			throw new Error(`Failed to clone ${repoFullName} for gitlink '${path}' (check bot App installation and that the repo exists)`);
		}

		try {
			runFile("git", ["-C", cleanPath, "checkout", "--quiet", "--detach", sha], { stdio: "inherit" });
		} catch {
			throw new Error(`SHA ${sha} not found on ${repoFullName}; push the missing commit`);
		}

		// Verify the checkout landed at the expected SHA.
		const actual = runFile("git", ["-C", cleanPath, "rev-parse", "HEAD"]);
		if (actual !== sha) {
			throw new Error(`${repoFullName} checkout landed at ${actual}, expected ${sha}`);
		}

		fetched.push(cleanPath);
		console.log(`  ✓ ${cleanPath}  ←  ${repoFullName}@${sha.slice(0, 8)}`);
	}
}
