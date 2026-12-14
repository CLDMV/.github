/**
 * @fileoverview Shard commands for workflow-ci.yml's opt-in Node test and
 * coverage sharding (#697). Pure functions, so the workflow's behaviour is
 * testable without a runner: the shard list a matrix fans out over, the
 * command one shard runs, and the command that checks or merges every shard.
 * @module @cldmv/.github.actions.common.steps.shard-command.shard
 */

import { pmCommand } from "../../../npm/utilities/detect-package-manager/resolve.mjs";

/** The folder every shard writes its manifest (and coverage blobs) to, and the one the check and merge jobs collect them into. */
export const DEFAULT_BLOBS_DIR = "shard-blobs";

/** The most shards one leg may ask for. GitHub's matrix cap is 256 jobs; the org's hosted-runner pool is far smaller. */
export const MAX_SHARDS = 64;

/**
 * Read a shard count. Empty means 1 (not sharded).
 * @param {string|number|undefined} value
 * @returns {number} A whole number from 1 to {@link MAX_SHARDS}.
 * @throws {TypeError} On anything else.
 */
export function shardCount(value) {
	const text = String(value ?? "").trim();
	if (text === "") return 1;
	if (!/^\d+$/.test(text)) throw new TypeError(`shard count must be a whole number from 1 to ${MAX_SHARDS}, got '${text}'`);
	const n = Number(text);
	if (n < 1 || n > MAX_SHARDS) throw new TypeError(`shard count must be a whole number from 1 to ${MAX_SHARDS}, got ${n}`);
	return n;
}

/**
 * The shard numbers a matrix fans out over.
 * @param {number} total
 * @returns {number[]} `[1, 2, …, total]`.
 */
export function shardList(total) {
	return Array.from({ length: total }, (_, i) => i + 1);
}

/**
 * Check the blobs folder: a plain relative folder inside the checkout.
 * @param {string} dir
 * @returns {string} The folder, trimmed and without a trailing slash.
 * @throws {TypeError} On an absolute path, `.`, `..` or a character that needs shell quoting.
 */
export function blobsDir(dir) {
	const value = String(dir ?? "")
		.trim()
		.replace(/\/+$/, "");
	if (!value || value === "." || value.startsWith("/") || value.split("/").includes("..") || !/^[\w./-]+$/.test(value)) {
		throw new TypeError(`blobs-dir must be a folder inside the repo (letters, digits, . _ - /), got '${dir}'`);
	}
	return value;
}

/**
 * The command one shard runs. The repo's command, routed through the package
 * manager, with the shard and blobs folder filled in: `{shard}` becomes `k/n`
 * and `{blobs_dir}` the folder wherever they appear; with neither,
 * `--shard=k/n --blobs-dir=<dir>` is appended (after `--` for an `npm`
 * script that has no `--` yet, so npm hands them to the script).
 * @param {{ command: string, pm: "npm"|"yarn"|"pnpm", index: number, total: number, dir?: string }} opts
 * @returns {string}
 * @throws {TypeError} On an empty command or a shard outside 1..total.
 */
export function runCommand({ command, pm, index, total, dir = DEFAULT_BLOBS_DIR }) {
	const cmd = pmCommand(pm, command);
	if (!cmd) throw new TypeError("the test or coverage command is empty");
	if (!Number.isInteger(index) || index < 1 || index > total) throw new TypeError(`shard ${index} is outside 1..${total}`);
	const folder = blobsDir(dir);
	const shard = `${index}/${total}`;
	if (cmd.includes("{shard}") || cmd.includes("{blobs_dir}")) return cmd.replaceAll("{shard}", shard).replaceAll("{blobs_dir}", folder);
	const args = `--shard=${shard} --blobs-dir=${folder}`;
	const npmScript = /^npm\s+(run|test|start)(\s|$)/.test(cmd) || /^npm\s+run-script\s/.test(cmd);
	return npmScript && !/\s--(\s|$)/.test(cmd) ? `${cmd} -- ${args}` : `${cmd} ${args}`;
}

/**
 * The command that checks (`check`) or merges (`merge`) every shard. An empty
 * command runs the repo's own `vitest-runner` over the blobs folder through
 * the package manager's local-bin runner (never a download); a given command
 * is routed through the package manager and gets `{blobs_dir}` filled in.
 * @param {{ mode: "check"|"merge", command?: string, pm: "npm"|"yarn"|"pnpm", dir?: string }} opts
 * @returns {string}
 * @throws {TypeError} On an unknown mode.
 */
export function collectCommand({ mode, command = "", pm, dir = DEFAULT_BLOBS_DIR }) {
	if (mode !== "check" && mode !== "merge") throw new TypeError(`mode must be check or merge, got '${mode}'`);
	const folder = blobsDir(dir);
	const given = String(command ?? "").trim();
	if (given) return pmCommand(pm, given).replaceAll("{blobs_dir}", folder);
	const bin = pm === "pnpm" ? "pnpm exec vitest-runner" : pm === "yarn" ? "yarn vitest-runner" : "npx --no vitest-runner";
	return `${bin} ${mode} ${folder}`;
}
