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
	renameSync,
	symlinkSync,
	cpSync,
	rmSync,
	appendFileSync,
	realpathSync
} from "node:fs";
import { dirname, join } from "node:path";
import { getInput, getBooleanInput, setOutputs, appendSummary } from "../../../common/common/core.mjs";
import { enableCorepack } from "../corepack/enable.mjs";
import { buildPlan, parseEnv, repoUrl, authArgs, installArgs } from "./workspace.mjs";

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
		git([...authArgs(serverUrl, token), "-C", dest, "fetch", "-q", "--depth", "1", "--no-tags", "origin", r.ref || "HEAD"]);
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

	// 1. umbrella
	console.log(`📦 Assembling ${plan.umbrella.owner}/${plan.umbrella.repo} at ${root}`);
	const fetched = [fetchRepo(serverUrl, token, plan.umbrella, root)];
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

	// 4. frozen install at the umbrella root
	if (getBooleanInput("install", true)) {
		enableCorepack();
		const args = installArgs();
		console.log(`📦 Installing the umbrella workspace with: pnpm ${args.join(" ")}`);
		execFileSync("pnpm", args, { cwd: realpathSync(root), stdio: "inherit", env: { ...process.env, ...env } });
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
