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
 * Reads a command line the way bash splits it into commands: `&&`, `||`, `;`,
 * `|`, `|&`, `&` and newlines end a command outside quotes, `(…)` groups,
 * `$(…)`, `$((…))`, `${…}` and backticks (tracked as a stack, so quotes inside
 * a substitution inside quotes are read right). The `&` and `|` of a
 * redirection (`2>&1`, `&>`, `>|`) don't end one. A backslash-newline joins
 * lines (an escaped backslash before a newline doesn't), and an unescaped `#`
 * at the start of a word starts a comment. One linear pass.
 * @param {string} cmd
 * @returns {{ last: string, operator: boolean, comment: boolean, pipe: boolean, heredoc: boolean, group: boolean }}
 *   The last non-empty command; whether an operator follows it (`npm test &&`);
 *   whether the text ends inside a comment, where appended flags would be
 *   ignored; whether the last command is fed by a pipe (`npm test | tee x`);
 *   whether a here-document (`<<`) appears anywhere; whether the last command
 *   closes a `(…)` or `{…}` group, where appended flags would follow the group.
 */
function scanCommands(cmd) {
	const text = String(cmd);
	const stack = [];
	let segment = "";
	// The segment's last character, kept apart: indexing a string built with
	// += makes V8 flatten it on every read, which turns the scan quadratic.
	let prev = "";
	let escaped = false;
	let closes = false;
	let last = "";
	let comment = false;
	let operator = false;
	let pipe = false;
	let afterPipe = false;
	let heredoc = false;
	let group = false;
	const add = (chars, isEscaped = false) => {
		segment += chars;
		prev = chars[chars.length - 1];
		escaped = isEscaped;
	};
	const end = (isOperator, isPipe = false) => {
		const trimmed = trimShell(segment);
		if (trimmed) {
			last = trimmed;
			operator = false;
			pipe = afterPipe;
			group = closes;
		}
		if (isOperator) operator = true;
		afterPipe = isPipe;
		segment = "";
		prev = "";
		escaped = false;
		closes = false;
	};
	const wordStart = () => prev === "" || ((prev === " " || prev === "\t") && !escaped);
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		const top = stack[stack.length - 1];
		if (comment) {
			if (ch !== "\n") continue;
			comment = false;
		}
		if (top === "'") {
			add(ch);
			if (ch === "'") stack.pop();
			continue;
		}
		if (ch === "\\") {
			if (text[i + 1] === "\n") i++;
			else {
				add(ch + (text[i + 1] ?? ""), true);
				i++;
			}
			continue;
		}
		if (top === '"') {
			if (ch === '"') stack.pop();
			else if (ch === "`") stack.push("`");
			else if (ch === "$" && (text[i + 1] === "(" || text[i + 1] === "{")) {
				stack.push(`$${text[i + 1]}`);
				add(ch);
				i++;
				add(text[i]);
				continue;
			}
			add(ch);
			continue;
		}
		if (ch === "'" || ch === '"') {
			stack.push(ch);
			add(ch);
			continue;
		}
		if (ch === "`") {
			if (top === "`") stack.pop();
			else stack.push("`");
			add(ch);
			continue;
		}
		if (ch === "$" && (text[i + 1] === "(" || text[i + 1] === "{")) {
			stack.push(`$${text[i + 1]}`);
			add(ch);
			i++;
			add(text[i]);
			continue;
		}
		if (top !== undefined && top !== "(" && top !== "{") {
			// Inside $(…), ${…} or backticks: only nesting matters.
			if (ch === "(" && top === "$(") stack.push("$(");
			else if (ch === ")" && top === "$(") stack.pop();
			else if (ch === "}" && top === "${") stack.pop();
			add(ch);
			continue;
		}
		if ((ch === "(" || (ch === "{" && (text[i + 1] === " " || text[i + 1] === "\t" || text[i + 1] === "\n"))) && wordStart()) {
			// A ( or { group at the start of a word.
			stack.push(ch);
			add(ch);
			continue;
		}
		if ((ch === ")" && top === "(") || (ch === "}" && top === "{" && wordStart())) {
			stack.pop();
			add(ch);
			closes = true;
			continue;
		}
		if (ch === "#" && wordStart()) comment = true;
		else if (ch === "\n") end(false);
		else if (ch === "<" && text[i + 1] === "<") {
			// <<< is a here-string, on one line; << starts a here-document.
			if (text[i + 2] === "<") {
				add("<<<");
				i += 2;
			} else {
				heredoc = true;
				add("<<");
				i++;
			}
		} else if (ch === "&" && (((prev === ">" || prev === "<") && !escaped) || text[i + 1] === ">")) add(ch);
		else if (ch === "|" && prev === ">" && !escaped) add(ch);
		else if (ch === "&" && text[i + 1] === "&") {
			i++;
			end(true);
		} else if (ch === "|" && text[i + 1] === "|") {
			i++;
			end(true);
		} else if (ch === "|") {
			if (text[i + 1] === "&") i++;
			end(true, true);
		} else if (ch === ";" || ch === "&") end(true);
		else add(ch);
	}
	end(false);
	return { last, operator, comment, pipe, heredoc, group };
}

/**
 * The last command of a `&&` / `||` / `;` / `|` / newline chain: the one
 * appended flags reach.
 * @param {string} cmd
 * @returns {string}
 */
export function lastCommand(cmd) {
	return scanCommands(cmd).last;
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
 * Whether a command runs through npm, past any leading `NAME=value`
 * assignments (`NODE_ENV=test npm test`, quoted values included). npm reads
 * arguments before a `--` as its own config, so a script only sees the shard
 * flags after one. `!`, `time`, `exec`, `command`, `env`, `nice`, `nohup`,
 * `stdbuf`, `timeout` and `xvfb-run` in front are skipped.
 * `$'…'` values containing `\\'` and a quoted or escaped `npm` word are read
 * as not npm; runCommand refuses a command that still names npm then.
 * @param {string} cmd
 * @returns {boolean}
 */
export function runsThroughNpm(cmd) {
	// A linear scan, one assignment at a time: a single regex with a repeated
	// group over the assignments backtracks exponentially on some inputs.
	const text = String(cmd);
	const name = /[A-Za-z_][A-Za-z0-9_]*=/y;
	// What bash splits words on; newlines are command breaks, handled by lastCommand.
	const isSpace = (ch) => ch === " " || ch === "\t";
	const skipSpace = (at) => {
		while (at < text.length && isSpace(text[at])) at++;
		return at;
	};
	const wordEnd = (at) => {
		while (at < text.length && !isSpace(text[at])) at++;
		return at;
	};
	// `!`, `time [-p]`, `exec` and `command` run the next word as the command;
	// `env`, `nice`, `nohup`, `stdbuf`, `timeout` and `xvfb-run` do too, after
	// their options (-x / --x words) and a number or duration (`nice -n 10`,
	// `timeout 600`).
	const skipWrappers = (at) => {
		for (let moved = true; moved;) {
			moved = false;
			for (const word of ["!", "time -p", "time", "exec", "command"]) {
				const next = at + word.length;
				if (text.startsWith(word, at) && next < text.length && isSpace(text[next])) {
					at = skipSpace(next);
					moved = true;
					break;
				}
			}
			if (moved) continue;
			for (const word of ["env", "nice", "nohup", "stdbuf", "timeout", "xvfb-run"]) {
				const next = at + word.length;
				if (text.startsWith(word, at) && next < text.length && isSpace(text[next])) {
					at = skipSpace(next);
					for (;;) {
						const stop = wordEnd(at);
						if (stop === at || !(text[at] === "-" || /^\d+(\.\d+)?[smhd]?$/.test(text.slice(at, stop)))) break;
						at = skipSpace(stop);
					}
					moved = true;
					break;
				}
			}
		}
		return at;
	};
	let i = 0;
	for (;;) {
		i = skipWrappers(i);
		name.lastIndex = i;
		if (!name.test(text)) break;
		i = name.lastIndex;
		// The value, as the shell reads it: unquoted pieces, "…" / '…' pieces
		// and $(…) / ${…} / backtick substitutions up to unquoted whitespace
		// (FOO="a"b, A="x"'y', A=$(echo "x y")). A backslash escapes the next
		// character outside '…'. An unclosed quote or substitution falls back to
		// reading up to the next whitespace.
		const start = i;
		const stack = [];
		while (i < text.length && (stack.length > 0 || !isSpace(text[i]))) {
			const ch = text[i];
			const top = stack[stack.length - 1];
			if (top === "'") {
				if (ch === "'") stack.pop();
				i++;
			} else if (ch === "\\") i += 2;
			else if (top === '"') {
				if (ch === '"') stack.pop();
				else if (ch === "`") stack.push("`");
				else if (ch === "$" && (text[i + 1] === "(" || text[i + 1] === "{")) stack.push(`$${text[++i]}`);
				i++;
			} else if (ch === "'" || ch === '"') {
				stack.push(ch);
				i++;
			} else if (ch === "`") {
				if (top === "`") stack.pop();
				else stack.push("`");
				i++;
			} else if (ch === "$" && (text[i + 1] === "(" || text[i + 1] === "{")) {
				stack.push(`$${text[i + 1]}`);
				i += 2;
			} else {
				if (ch === "(" && top === "$(") stack.push("$(");
				else if ((ch === ")" && top === "$(") || (ch === "}" && top === "${")) stack.pop();
				i++;
			}
		}
		if (stack.length > 0 || i > text.length) i = wordEnd(start);
		if (i >= text.length || !isSpace(text[i])) return false;
		i = skipSpace(i);
	}
	return text.startsWith("npm", i) && (i + 3 >= text.length || isSpace(text[i + 3]));
}

/**
 * Whether `npm` appears as a word in a command, other than as an option's
 * value (`--pm npm`). Used to refuse a command that runs npm in a way
 * runsThroughNpm can't read, rather than guess where the flags go.
 * @param {string} cmd
 * @returns {boolean}
 */
function namesNpm(cmd) {
	const words = String(cmd).split(/[ \t]+/);
	for (let k = 0; k < words.length; k++) {
		if (words[k] === "npm" && !(words[k - 1] ?? "").startsWith("-")) return true;
	}
	return false;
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
 * @throws {TypeError} On an empty command, one placeholder without the other, or a shard outside 1..total.
 */
export function runCommand({ command, pm, index, total, dir = DEFAULT_BLOBS_DIR }) {
	const cmd = pmCommand(pm, command);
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
	const { last, operator, comment, pipe, heredoc, group } = scanCommands(cmd);
	const first = last.split(/[ \t]/, 1)[0];
	if (operator || comment || pipe || heredoc || group || ["fi", "done", "esac", "}", ")"].includes(first) || /^[({]/.test(last)) {
		throw new TypeError(
			"the shard flags are appended to the command, but it ends in an operator, a comment, a pipe, a group or compound command, or contains a here-document; put {shard} and {blobs_dir} where they belong instead"
		);
	}
	if (!runsThroughNpm(last) && namesNpm(last)) {
		throw new TypeError(
			"the shard flags are appended to the command, which runs npm behind something this action can't read (a substitution in an env value, or a wrapper such as env -u), so it can't tell whether they need --; put {shard} and {blobs_dir} where they belong instead"
		);
	}
	return runsThroughNpm(last) && !/\s--(\s|$)/.test(last) ? `${cmd} -- ${args}` : `${cmd} ${args}`;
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
		if (pm === "pnpm") cmd = cmd.replace(/^pnpm dlx --no\s+/, "pnpm exec ");
		return cmd;
	}
	const bin = pm === "pnpm" ? "pnpm exec vitest-runner" : pm === "yarn" ? "yarn vitest-runner" : "npx --no vitest-runner";
	return `${bin} ${mode} ${folder}`;
}
