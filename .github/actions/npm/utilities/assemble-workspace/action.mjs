/**
 * @fileoverview Assemble an umbrella pnpm workspace around the calling repo and
 * run a frozen install from the umbrella's lockfile.
 *
 * For repos that only build inside another repo's pnpm workspace (e.g. the
 * CLDMV/electron apps, whose `workspace:*` deps resolve only there):
 *
 *   1. clone the umbrella (`workspace-repo`) into $RUNNER_TEMP/cldmv-workspace;
 *   2. clone each `workspace-members` repo into its folder inside it;
 *   3. move the calling repo's checkout (the commit under test) to
 *      `workspace-path` inside the umbrella, and leave a symlink at
 *      $GITHUB_WORKSPACE pointing there, so every later step still runs from
 *      $GITHUB_WORKSPACE, i.e. from the member's own folder;
 *   4. `pnpm install --frozen-lockfile` at the umbrella root.
 *
 * The post step (post.mjs) moves the checkout back to $GITHUB_WORKSPACE.
 *
 * The install is always frozen. CLDMV_SKIP_FROZEN_LOCKFILE is not read here:
 * an umbrella lockfile that is missing or out of date fails the step.
 * @module @cldmv/.github.npm.utilities.assemble-workspace
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	cpSync,
	rmSync,
	appendFileSync,
	realpathSync
} from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { getInput, getBooleanInput, setOutputs, appendSummary, repoUrl, gitAuthEnv } from "../../../common/common/core.mjs";
import { enableCorepack } from "../corepack/enable.mjs";
import { buildPlan, parseEnv, installArgs, installEnv } from "./workspace.mjs";
import { revokeInstallationToken } from "../../../github/api/installation-token/revoke.mjs";

const git = (args, opts = {}) => execFileSync("git", args, { stdio: ["ignore", "inherit", "inherit"], ...opts });

function saveState(name, value) {
	if (process.env.GITHUB_STATE) appendFileSync(process.env.GITHUB_STATE, `${name}=${value}\n`);
}

function nonEmptyDir(p) {
	return existsSync(p) && (!lstatSync(p).isDirectory() || readdirSync(p).length > 0);
}

/** Shallow-fetch one commit of `r` into `dest` (an empty or missing folder). */
function fetchRepo(serverUrl, token, r, dest) {
	const label = `${r.owner}/${r.repo}${r.ref ? `@${r.ref}` : ""}`;
	mkdirSync(dest, { recursive: true });
	git(["init", "-q", dest]);
	git(["-C", dest, "remote", "add", "origin", repoUrl(serverUrl, r)]);
	try {
		git(["-C", dest, "fetch", "-q", "--depth", "1", "--no-tags", "origin", r.ref || "HEAD"], {
			env: { ...process.env, ...gitAuthEnv(process.env, serverUrl, token) }
		});
	} catch {
		throw new Error(
			`Could not fetch ${label}. Check the repo and ref exist and that the bot App can read it (a fork PR has no App token, so private repos can't be fetched there).`
		);
	}
	git(["-C", dest, "checkout", "-q", "--detach", "FETCH_HEAD"]);
	const sha = execFileSync("git", ["-C", dest, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	console.log(`  ✓ ${label} → ${dest} (${sha.slice(0, 12)})`);
	return { label, sha };
}

/** Whether `p` sits inside the runner temp dir (the umbrella root does). */
function insideRunnerTemp(p, runnerTemp) {
	const base = `${runnerTemp.replace(/\/+$/, "")}${sep}`;
	return p === runnerTemp || p.startsWith(base);
}

/**
 * Every `.git/config` file under `root` (one per fetched repo and the moved
 * checkout). A `.git` pointer file (submodule-style or worktree checkout) is
 * resolved to the config it points at — a worktree's gitdir has no config of
 * its own, so its `commondir` file points at the shared config in the main
 * repo. Configs outside the runner temp dir are skipped with a warning: this
 * action only edits git config inside its own temp space.
 */
function gitConfigs(root, runnerTemp) {
	const found = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === ".git") {
				const gitPath = join(dir, entry.name);
				if (entry.isDirectory()) {
					const cfg = join(gitPath, "config");
					if (existsSync(cfg)) found.push(cfg);
				} else if (entry.isFile()) {
					const match = readFileSync(gitPath, "utf8").match(/^gitdir:\s*(.+)\s*$/m);
					if (match) {
						let gitdir = isAbsolute(match[1]) ? match[1] : join(dir, match[1]);
						if (!existsSync(join(gitdir, "config")) && existsSync(join(gitdir, "commondir"))) {
							const common = readFileSync(join(gitdir, "commondir"), "utf8").trim();
							gitdir = isAbsolute(common) ? common : join(gitdir, common);
						}
						const cfg = join(gitdir, "config");
						if (!insideRunnerTemp(cfg, runnerTemp)) {
							console.log(`::warning::skipping the checkout's git config outside the runner temp dir: ${cfg}`);
						} else if (existsSync(cfg)) {
							found.push(cfg);
						}
					}
				}
				continue;
			}
			if (!entry.isDirectory()) continue;
			if (entry.name === "node_modules") continue;
			walk(join(dir, entry.name));
		}
	};
	walk(root);
	return found;
}

/**
 * Remove the persisted checkout credentials reachable from a git config file,
 * permanently: the `http.<url>/.extraheader` entries in the file and in every
 * config it includes (`include.path` / `includeIf.<condition>.path` — since
 * actions/checkout v6 the credential lives in a separate file under the
 * runner temp dir that .git/config only references, and
 * `git config --file --list` does not follow includes), the include lines
 * that reference those files, and the referenced files themselves once they
 * hold no other settings. Nothing is restored afterwards: any later step
 * that needs git or API auth mints its own scoped token instead. Include
 * paths are resolved the way git does: absolute, or relative to the
 * including file's directory.
 */
/**
 * Remove the persisted checkout credentials reachable from a git config file,
 * permanently (see the call site for the full picture). Include targets
 * outside the runner temp dir are skipped with a warning, and files in
 * `protectedPaths` (the checkouts' own configs) are never deleted even when
 * they end up empty.
 */
function clearPersistedCredentials(cfg, runnerTemp, protectedPaths) {
	const queue = [cfg];
	const seen = new Set();
	const files = new Map(); // file → { keys: Set<extraheader key>, includes: [{ key, target }] }
	while (queue.length) {
		const file = queue.shift();
		if (seen.has(file)) continue;
		seen.add(file);
		const out = execFileSync("git", ["config", "--file", file, "--list", "-z"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		const info = { keys: new Set(), includes: [] };
		files.set(file, info);
		for (const pair of out.split("\0").filter(Boolean)) {
			const nl = pair.indexOf("\n");
			const key = pair.slice(0, nl);
			const value = pair.slice(nl + 1);
			if (/^include(?:if\..+)?\.path$/i.test(key)) {
				const target = isAbsolute(value) ? value : join(dirname(file), value);
				info.includes.push({ key, target });
				if (!insideRunnerTemp(target, runnerTemp)) {
					console.log(`::warning::skipping a git config include outside the runner temp dir: ${target}`);
				} else if (existsSync(target)) {
					queue.push(target);
				}
			} else if (key.startsWith("http.") && key.endsWith(".extraheader")) {
				info.keys.add(key);
			}
		}
	}
	// A file is a credentials file when it holds extraheader entries itself or
	// includes one; its include line has to go as well, so no reference to the
	// removed entries survives.
	const credFiles = new Set([...files.entries()].filter(([, info]) => info.keys.size > 0).map(([file]) => file));
	let changed = true;
	while (changed) {
		changed = false;
		for (const [file, info] of files) {
			if (!credFiles.has(file) && info.includes.some((inc) => credFiles.has(inc.target))) {
				credFiles.add(file);
				changed = true;
			}
		}
	}
	for (const [file, info] of files) {
		for (const key of info.keys) unsetConfigKey(file, key);
		for (const inc of info.includes) {
			if (credFiles.has(inc.target)) unsetConfigKey(file, inc.key);
		}
	}
	for (const file of credFiles) {
		if (protectedPaths.has(file)) continue;
		const remaining = execFileSync("git", ["config", "--file", file, "--list", "-z"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"]
		});
		if (remaining.trim() === "") rmSync(file, { force: true });
	}
}

function unsetConfigKey(cfg, key) {
	execFileSync("git", ["config", "--file", cfg, "--unset-all", key], { stdio: ["ignore", "pipe", "inherit"] });
}

try {
	if (process.platform === "win32") {
		throw new Error("Umbrella workspace installs need a Linux or macOS runner (the checkout is relinked with a symlink).");
	}
	const workspace = process.env.GITHUB_WORKSPACE;
	const runnerTemp = process.env.RUNNER_TEMP;
	if (!workspace || !runnerTemp) throw new Error("GITHUB_WORKSPACE and RUNNER_TEMP must be set");

	const plan = buildPlan({
		workspaceRepo: getInput("workspace-repo", { required: true }),
		workspacePath: getInput("workspace-path"),
		members: getInput("workspace-members"),
		callerRepo: process.env.GITHUB_REPOSITORY || ""
	});
	const env = parseEnv(getInput("install-env"));
	const token = getInput("token");
	const serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com";
	const root = join(runnerTemp, "cldmv-workspace");
	const memberDir = join(root, plan.callerPath);

	if (lstatSync(workspace).isSymbolicLink()) {
		throw new Error(`${workspace} is already a symlink; the workspace was assembled earlier in this job`);
	}
	if (existsSync(root)) throw new Error(`${root} already exists; refusing to assemble over it`);

	// Saved first so the post step cleans up a half-assembled umbrella too.
	saveState("root", root);

	// The fetches and the checkout move are the only consumers of the App
	// token: whatever happens to them, the token is revoked in the finally
	// below, before the install (and any repo code) runs. Only a real App
	// token may be revoked (the revoke-token input); a GitHub-token fallback
	// must stay valid. A failed revoke warns and continues.
	const fetched = [];
	try {
		// 1. umbrella
		console.log(`📦 Assembling ${plan.umbrella.owner}/${plan.umbrella.repo} at ${root}`);
		fetched.push(fetchRepo(serverUrl, token, plan.umbrella, root));
		if (!existsSync(join(root, "pnpm-lock.yaml"))) {
			throw new Error(
				`${plan.umbrella.owner}/${plan.umbrella.repo} has no pnpm-lock.yaml at its root; a frozen install needs the committed umbrella lockfile`
			);
		}
		if (!existsSync(join(root, "pnpm-workspace.yaml"))) {
			throw new Error(`${plan.umbrella.owner}/${plan.umbrella.repo} has no pnpm-workspace.yaml at its root`);
		}

		// 2. members
		for (const m of plan.members) {
			const dest = join(root, m.path);
			if (nonEmptyDir(dest)) throw new Error(`'${m.path}' already exists in the umbrella; it can't take ${m.owner}/${m.repo}`);
			fetched.push(fetchRepo(serverUrl, token, m, dest));
		}

		// 3. the calling repo's checkout
		if (nonEmptyDir(memberDir)) throw new Error(`workspace-path '${plan.callerPath}' already exists in the umbrella`);
		rmSync(memberDir, { recursive: true, force: true });
		mkdirSync(dirname(memberDir), { recursive: true });
		try {
			renameSync(workspace, memberDir);
		} catch (error) {
			if (error.code !== "EXDEV") throw error;
			cpSync(workspace, memberDir, { recursive: true, verbatimSymlinks: true });
			rmSync(workspace, { recursive: true, force: true });
		}
		symlinkSync(memberDir, workspace, "dir");
		saveState("workspace", workspace);
		saveState("member_dir", memberDir);
		console.log(`  ✓ ${process.env.GITHUB_REPOSITORY} (this checkout) → ${memberDir}`);
		console.log(`  ↪ ${workspace} now links to it; later steps run from the member's folder`);
	} finally {
		if (getBooleanInput("revoke-token")) await revokeInstallationToken(fetch, serverUrl, token);
	}

	// 4. frozen install at the umbrella root
	if (getBooleanInput("install", true)) {
		enableCorepack();
		// actions/checkout (persist-credentials, the default) leaves the
		// workflow token as an `http.<url>/.extraheader` entry reachable from
		// the calling checkout's .git/config — since checkout v6 the entry
		// itself lives in a separate config file under the runner temp dir
		// that .git/config references with an include — and that checkout is
		// moved into the umbrella above. The entries, the include lines that
		// reference them and the referenced files are removed for good before
		// the install runs, so no checkout carries a persisted credential
		// while the install, build and test steps run. Steps that need git or
		// API auth afterwards mint their own scoped tokens instead. (The
		// fetched repos are authenticated per command via gitAuthEnv, so they
		// never have one.)
		const configs = gitConfigs(root, runnerTemp);
		const protectedConfigs = new Set(configs);
		for (const cfg of configs) {
			clearPersistedCredentials(cfg, runnerTemp, protectedConfigs);
		}
		const args = installArgs();
		console.log(`📦 Installing the umbrella workspace with: pnpm ${args.join(" ")}`);
		execFileSync("pnpm", args, { cwd: realpathSync(root), stdio: "inherit", env: installEnv(process.env, env) });
	}

	const callerSha = execFileSync("git", ["-C", memberDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	setOutputs({ root, "member-dir": memberDir });
	appendSummary(
		[
			"### 📦 Umbrella workspace",
			"",
			`Installed frozen from \`${plan.umbrella.owner}/${plan.umbrella.repo}\`'s \`pnpm-lock.yaml\`; this repo runs from \`${plan.callerPath}\`.`,
			"",
			"| Repo | Commit |",
			"| --- | --- |",
			...fetched.map((f) => `| \`${f.label}\` | \`${f.sha.slice(0, 12)}\` |`),
			`| \`${process.env.GITHUB_REPOSITORY}\` (this checkout) | \`${callerSha.slice(0, 12)}\` |`
		].join("\n")
	);
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
