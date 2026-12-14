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

/** GitHub's cap on the jobs one matrix may generate. */
export const MATRIX_JOB_CAP = 256;

/**
 * Check that `total` shards for each of `legs` matrix legs stay within GitHub's per-matrix job cap.
 * @param {number} total
 * @param {number} legs
 * @throws {TypeError} When the matrix would be too big.
 */
export function checkMatrixSize(total, legs) {
	if (total * legs > MATRIX_JOB_CAP) {
		throw new TypeError(
			`${total} shards × ${legs} Node versions is ${total * legs} jobs, over GitHub's ${MATRIX_JOB_CAP}-job matrix limit; lower test_shards`
		);
	}
}

/**
 * A notice when max_parallel lets only part of the shard jobs run at once.
 * @param {number} jobs - Shard jobs in the matrix.
 * @param {string|number} maxParallel - The run's max_parallel (0 or empty = no cap).
 * @returns {string} The notice, or "" when the cap doesn't hold the shards back.
 */
export function parallelNotice(jobs, maxParallel) {
	const cap = Number(String(maxParallel ?? "").trim() || 0);
	if (!Number.isInteger(cap) || cap <= 0 || cap >= jobs) return "";
	return `max_parallel is ${cap}, so only ${cap} of the ${jobs} shard jobs run at once and the rest queue; raise max_parallel to get the speedup from sharding.`;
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
	let value = String(dir ?? "").trim();
	while (value.endsWith("/")) value = value.slice(0, -1);
	if (!value || value === "." || value.startsWith("/") || value.split("/").includes("..") || !/^[\w./-]+$/.test(value)) {
		throw new TypeError(`blobs-dir must be a folder inside the repo (letters, digits, . _ - /), got '${dir}'`);
	}
	return value;
}

/**
 * The last command of a `&&` / `||` / `;` / newline chain: the one appended
 * flags reach. Separators inside '…' or "…" don't count, and a
 * backslash-newline joins lines (an escaped backslash before a newline
 * doesn't), and an unquoted `#` at the start of a word starts a comment to the
 * end of the line. That's all it reads: for a pipe, a wrapper, a subshell or
 * a trailing comment, use the {shard} and {blobs_dir} placeholders instead.
 * One linear pass.
 * @param {string} cmd
 * @returns {string}
 */
export function lastCommand(cmd) {
	const text = String(cmd);
	let quote = "";
	let segment = "";
	let last = "";
	// The segment's last character and whether it was escaped, kept apart:
	// indexing a string built with += makes V8 flatten it on every read.
	let prev = "";
	let escaped = false;
	let comment = false;
	const end = () => {
		const trimmed = trimShell(segment);
		if (trimmed) last = trimmed;
		segment = "";
		prev = "";
		escaped = false;
	};
	const add = (chars, isEscaped = false) => {
		segment += chars;
		prev = chars[chars.length - 1];
		escaped = isEscaped;
	};
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (comment) {
			if (ch !== "\n") continue;
			comment = false;
		}
		if (quote === "'") {
			add(ch);
			if (ch === "'") quote = "";
		} else if (ch === "\\") {
			if (text[i + 1] !== "\n") add(ch + (text[i + 1] ?? ""), true);
			i++;
		} else if (ch === "#" && quote === "" && (prev === "" || ((prev === " " || prev === "\t") && !escaped))) comment = true;
		else if (quote === '"') {
			add(ch);
			if (ch === '"') quote = "";
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			add(ch);
		} else if (ch === ";" || ch === "\n") end();
		else if ((ch === "&" || ch === "|") && text[i + 1] === ch) {
			i++;
			end();
		} else add(ch);
	}
	end();
	return last;
}

/**
 * Trims the whitespace bash splits words on (space and tab) from both ends.
 * @param {string} text
 * @returns {string}
 */
function trimShell(text) {
	let a = 0;
	let b = text.length;
	while (a < b && (text[a] === " " || text[a] === "\t")) a++;
	while (b > a && (text[b - 1] === " " || text[b - 1] === "\t")) b--;
	return text.slice(a, b);
}

/**
 * The end of the shell word starting at `at`: unquoted pieces and "…" / '…'
 * pieces up to unquoted space or tab (FOO="a"b, A="x"'y'). A backslash escapes
 * the next character outside '…'. An unclosed quote reads up to the next space
 * instead. Linear over a whole command: a quote search that fails means no
 * such quote follows, so it can't fail again later.
 * @param {string} text
 * @param {number} at
 * @returns {number}
 */
function wordEnd(text, at) {
	const blank = (ch) => ch === " " || ch === "\t";
	let i = at;
	while (i < text.length && !blank(text[i])) {
		const ch = text[i];
		if (ch === "\\") i += 2;
		else if (ch === "'" || ch === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== ch) j += ch === '"' && text[j] === "\\" ? 2 : 1;
			if (j >= text.length) {
				i = at;
				while (i < text.length && !blank(text[i])) i++;
				return i;
			}
			i = j + 1;
		} else i++;
	}
	return Math.min(i, text.length);
}

/**
 * Reads a command as `[NAME=value ...] npm ...`: whether its command word is
 * a plain `npm` or `npx`, and whether an unquoted `--` word follows it (up to
 * a pipe). npm reads
 * arguments before a `--` as its own config, so a script only sees the shard
 * flags after one.
 * @param {string} cmd
 * @returns {{ npm: boolean, separated: boolean }}
 */
function npmCall(cmd) {
	const text = String(cmd);
	const name = /[A-Za-z_][A-Za-z0-9_]*=/y;
	const skip = (at) => {
		while (at < text.length && (text[at] === " " || text[at] === "\t")) at++;
		return at;
	};
	let i = skip(0);
	for (;;) {
		name.lastIndex = i;
		if (!name.test(text)) break;
		i = skip(wordEnd(text, i));
	}
	let stop = wordEnd(text, i);
	if (stop - i === 3 && text.startsWith("npx", i)) {
		// npx puts its own -- before the first positional word, so the flags
		// reach the runner as written, except after --no, which takes that
		// word as its value and leaves the flags to npm.
		const next = skip(stop);
		const after = wordEnd(text, next);
		const noDash = after - next === 4 && text.startsWith("--no", next);
		const dashAfter = noDash && wordEnd(text, skip(after)) - skip(after) === 2 && text.startsWith("--", skip(after));
		return { npm: false, separated: false, npxNo: noDash && !dashAfter };
	}
	if (stop - i !== 3 || !text.startsWith("npm", i)) return { npm: false, separated: false };
	for (i = skip(stop); i < text.length; i = skip(stop)) {
		// A pipe ends npm's own arguments.
		if (text[i] === "|") break;
		stop = wordEnd(text, i);
		if (stop - i === 2 && text.startsWith("--", i)) return { npm: true, separated: true };
	}
	return { npm: true, separated: false };
}

/**
 * Whether a command runs through npm: a plain `npm` command word after any
 * leading `NAME=value` assignments (`NODE_ENV=test npm test`, quoted values
 * included). Anything else in front (a wrapper such as `env` or `nice`, a
 * substitution) reads as not npm.
 * @param {string} cmd
 * @returns {boolean}
 */
export function runsThroughNpm(cmd) {
	return npmCall(cmd).npm;
}

/**
 * The command one shard runs. The repo's command, routed through the package
 * manager, with the shard and blobs folder filled in: `{shard}` becomes `k/n`
 * and `{blobs_dir}` the folder (a command that uses one must use both, or the
 * manifest would land outside the uploaded folder). With neither,
 * `--shard=k/n --blobs-dir=<dir>` is appended, after `--` when the chain's
 * last command runs through npm and has no `--` yet, so npm hands them to the
 * script.
 * @param {{ command: string, pm: "npm"|"yarn"|"pnpm", index: number, total: number, dir?: string }} opts
 * @returns {string}
 * @throws {TypeError} On an empty command, one placeholder without the other, a trailing backslash, or a shard outside 1..total.
 */
export function runCommand({ command, pm, index, total, dir = DEFAULT_BLOBS_DIR }) {
	// `npx --no x` means the installed x; pnpm dlx would download it instead.
	const cmd = pm === "pnpm" ? pmCommand(pm, command).replace(/^pnpm dlx --no\s+(--\s+)?/, "pnpm exec ") : pmCommand(pm, command);
	if (!cmd) throw new TypeError("the test or coverage command is empty");
	if (!Number.isInteger(index) || index < 1 || index > total) throw new TypeError(`shard ${index} is outside 1..${total}`);
	const folder = blobsDir(dir);
	const shard = `${index}/${total}`;
	const hasShard = cmd.includes("{shard}");
	const hasDir = cmd.includes("{blobs_dir}");
	if (hasShard !== hasDir) {
		throw new TypeError(
			"a command that uses {shard} or {blobs_dir} must use both, so the shard's manifest lands in the folder that is uploaded"
		);
	}
	if (hasShard) return cmd.replaceAll("{shard}", shard).replaceAll("{blobs_dir}", folder);
	const args = `--shard=${shard} --blobs-dir=${folder}`;
	let backslashes = 0;
	while (backslashes < cmd.length && cmd[cmd.length - 1 - backslashes] === "\\") backslashes++;
	if (backslashes % 2 === 1) throw new TypeError("the command ends in a backslash, which would escape the appended shard flags");
	const call = npmCall(lastCommand(cmd));
	if (call.npxNo)
		throw new TypeError("npx --no hands the appended shard flags to npm; write npx --no -- vitest-runner (or use an npm script)");
	return call.npm && !call.separated ? `${cmd} -- ${args}` : `${cmd} ${args}`;
}

/**
 * `--extra` flags for the browser coverage legs that ran: one
 * `coverage-browser-<browser>/coverage-final.json` per leg whose folder
 * arrived (`exists`), nothing when none ran. A leg whose folder never arrived
 * is left out, so the merge still reports the rest, and the coverage job's
 * arrival check fails on it. A folder that arrived without the map keeps its
 * flag, so vitest-runner's merge fails on the missing file.
 * @param {string} browsers - The JSON list the coverage job got (`[]` when the legs were skipped).
 * @param {(folder: string) => boolean} [exists] - Whether a leg's folder is on disk.
 * @returns {string}
 * @throws {TypeError} On a list that isn't JSON names.
 */
export function browserExtra(browsers, exists = () => true) {
	const text = String(browsers ?? "").trim() || "[]";
	let list;
	try {
		list = JSON.parse(text);
	} catch {
		throw new TypeError(`browsers must be a JSON list of names, got '${text}'`);
	}
	if (!Array.isArray(list) || !list.every((b) => typeof b === "string" && /^[\w.-]+$/.test(b))) {
		throw new TypeError(`browsers must be a JSON list of names, got '${text}'`);
	}
	return list
		.filter((b) => exists(`coverage-browser-${b}`))
		.map((b) => `--extra coverage-browser-${b}/coverage-final.json`)
		.join(" ");
}

/**
 * The command that checks (`check`) or merges (`merge`) every shard. An empty
 * command runs the repo's own `vitest-runner` over the blobs folder through
 * the package manager's local-bin runner (never a download); a given command
 * is routed through the package manager and gets `{blobs_dir}` filled in, and
 * `{browser_extra}` (merge) becomes an `--extra` flag per browser coverage leg
 * that ran, or nothing when the legs were skipped.
 * @param {{ mode: "check"|"merge", command?: string, pm: "npm"|"yarn"|"pnpm", dir?: string, browsers?: string }} opts
 * @returns {string}
 * @throws {TypeError} On an unknown mode.
 */
export function collectCommand({ mode, command = "", pm, dir = DEFAULT_BLOBS_DIR, browsers = "[]", exists = () => true }) {
	if (mode !== "check" && mode !== "merge") throw new TypeError(`mode must be check or merge, got '${mode}'`);
	const folder = blobsDir(dir);
	const given = String(command ?? "").trim();
	if (given) {
		let cmd = pmCommand(pm, given).replaceAll("{blobs_dir}", folder);
		// Any case, like the workflow's contains() that lets the legs run for it.
		if (/\{browser_extra\}/i.test(cmd)) cmd = cmd.replace(/\{browser_extra\}/gi, browserExtra(browsers, exists)).trimEnd();
		// `npx --no` keeps npx on the installed runner; pnpm's rewrite to `pnpm dlx` has no --no and would fetch a package.
		if (pm === "pnpm") cmd = cmd.replace(/^pnpm dlx --no\s+(--\s+)?/, "pnpm exec ");
		return cmd;
	}
	const bin = pm === "pnpm" ? "pnpm exec vitest-runner" : pm === "yarn" ? "yarn vitest-runner" : "npx --no vitest-runner";
	return `${bin} ${mode} ${folder}`;
}
