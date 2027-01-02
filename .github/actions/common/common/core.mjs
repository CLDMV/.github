/**
 * @fileoverview Common utilities for CLDMV GitHub Actions.
 * @module @cldmv/.github.common.core
 * @public
 *
 * @description
 * Provides shared utilities and logging functions for use across all CLDMV GitHub Actions.
 * Centralizes common functionality to ensure consistency and easy maintenance.
 *
 * @example
 * // Usage in GitHub Actions
 * import { debugLog } from '../../common/common/core.mjs';
 * debugLog('Processing started', { tag: 'v1.0.0' });
 */

import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

/**
 * Run a program with an argument list, without a shell, so every argument
 * reaches it exactly as given. Throws if the program exits non-zero. Its
 * output can be any size: Node's default stops at 1 MiB, which a long git log
 * passes (#855).
 * @public
 * @param {string} file - Program to run (looked up on `PATH`).
 * @param {string[]} [args=[]] - Its arguments.
 * @param {object} [options] - Options.
 * @param {Record<string, string>} [options.env=process.env] - Environment.
 * @param {import("node:child_process").StdioOptions} [options.stdio] - Defaults to capturing stdout, with stderr on the parent's.
 * @param {string} [options.cwd] - Working directory.
 * @returns {string} Trimmed stdout, or "" when stdout is not captured.
 *
 * @example
 * const head = runFile("git", ["rev-parse", "HEAD"]);
 */
export function runFile(file, args = [], { env = process.env, stdio = ["ignore", "pipe", "inherit"], cwd } = {}) {
	const out = execFileSync(file, args, { env, stdio, cwd, maxBuffer: Infinity });
	return out == null ? "" : out.toString().trim();
}

/**
 * Refuse a command Windows would cut short. `execSync` hands it to `cmd.exe`
 * there, which runs only the first line and reports success. Other shells run
 * every line.
 * @public
 * @param {string} cmd - Command about to run.
 * @param {string} [platform=process.platform] - Platform it runs on.
 * @returns {void}
 * @throws {Error} With `code` `ERR_MULTILINE_COMMAND` on win32 when a newline is
 * left after the end of the command is trimmed.
 *
 * @example
 * refuseMultiline("npm run lint\nnpm test", "win32"); // throws
 */
export function refuseMultiline(cmd, platform = process.platform) {
	if (platform !== "win32" || !String(cmd).trimEnd().includes("\n")) return;
	const error = new Error(
		"Multi-line command refused: cmd.exe on Windows would run only its first line and report success. Join the lines with &&."
	);
	error.code = "ERR_MULTILINE_COMMAND";
	throw error;
}

/**
 * Execute a command, streaming its stdout/stderr to the parent process.
 * Throws if the command exits non-zero, or before running it when
 * `refuseMultiline` refuses it.
 * @public
 * @param {string} cmd - Command to execute (run via the system shell).
 * @param {Record<string, string>} [env={}] - Extra environment variables to merge in.
 * @returns {void}
 */
export function exec(cmd, env = {}) {
	refuseMultiline(cmd);
	execSync(cmd, { stdio: "inherit", env: { ...process.env, ...env } });
}

/**
 * Format a number to a fixed number of decimals, rounding DOWN (floor) so the
 * value is never displayed higher than it actually is. Coverage percentages
 * use this: an average of 99.975% must read as "99.9%", never round up to
 * "100.0%" and claim full coverage the suite doesn't have.
 * @public
 * @param {number} value - The value to format.
 * @param {number} [digits=1] - Number of decimal places.
 * @returns {string} The floored value as a fixed-decimal string.
 *
 * @example
 * floorToFixed(99.975); // "99.9"
 * floorToFixed(100);    // "100.0"
 */
export function floorToFixed(value, digits = 1) {
	const factor = 10 ** digits;
	// The tiny epsilon absorbs binary-float representation error (e.g. an exact
	// 88.0 arriving as 87.9999999999) without bridging a real sub-unit gap — it
	// is far too small to nudge 99.975 up to 100.
	return (Math.floor(Number(value) * factor + 1e-9) / factor).toFixed(digits);
}

/**
 * Read a GitHub Actions input (the `INPUT_<NAME>` environment variable).
 * @public
 * @param {string} name - Input name as declared in action.yml.
 * @param {object} [opts] - Options.
 * @param {boolean} [opts.required=false] - Throw if the input is empty.
 * @param {string} [opts.default=""] - Value returned when the input is empty.
 * @returns {string} The trimmed input value.
 *
 * @example
 * const version = getInput("node-version", { default: "lts/*" });
 */
export function getInput(name, { required = false, default: def = "" } = {}) {
	const key = "INPUT_" + String(name).toUpperCase().replace(/ /g, "_");
	const raw = process.env[key];
	const value = (raw == null ? "" : String(raw)).trim();
	if (!value) {
		if (required) throw new Error(`Input '${name}' is required and was not provided`);
		return def;
	}
	return value;
}

/**
 * Read a GitHub Actions input as a boolean.
 * @public
 * @param {string} name - Input name as declared in action.yml.
 * @param {boolean} [def=false] - Value returned when the input is empty.
 * @returns {boolean} The parsed boolean.
 */
export function getBooleanInput(name, def = false) {
	const value = getInput(name).toLowerCase();
	if (!value) return def;
	return value === "true" || value === "1" || value === "yes";
}

/**
 * Read a body-sized input from a file when the caller passed one, else fall
 * back to the inline input. The file variant exists because a body-sized
 * value through a step input tops the OS single-string limit
 * (MAX_ARG_STRLEN, 128 KiB) and fails the action's start with "Argument
 * list too long" (E2BIG) on long histories (#838/#840) — callers hand the
 * content onward as a `<name>-file` path input instead, and this is the one
 * place that decides between the two.
 * @public
 * @param {string} fileInputName - File-path input name (e.g. `body-file`); wins when set.
 * @param {string} inputName - Inline-content input name (e.g. `body`).
 * @param {object} [opts] - Options, forwarded to {@link getInput} for the inline input.
 * @param {boolean} [opts.required=false] - Throw if both are empty.
 * @param {string} [opts.default=""] - Value returned when both are empty.
 * @returns {string} The file's contents, or the inline input value.
 */
export function getInputFromFile(fileInputName, inputName, { required = false, default: def = "" } = {}) {
	const file = getInput(fileInputName, { default: "" });
	if (file) return fs.readFileSync(file, "utf8");
	return getInput(inputName, { required, default: def });
}

/**
 * Append one output to the `GITHUB_OUTPUT` file, handling multiline values.
 * @public
 * @param {string} name - Output name.
 * @param {*} value - Output value (coerced to string).
 * @returns {void}
 */
export function setOutput(name, value) {
	const file = process.env.GITHUB_OUTPUT;
	const str = value == null ? "" : String(value);
	if (!file) {
		console.log(`(no GITHUB_OUTPUT) ${name}=${str}`);
		return;
	}
	if (str.includes("\n")) {
		const delim = `ghadelimiter_${randomUUID()}`;
		fs.appendFileSync(file, `${name}<<${delim}\n${str}\n${delim}\n`);
	} else {
		fs.appendFileSync(file, `${name}=${str}\n`);
	}
}

/**
 * Append multiple outputs to the `GITHUB_OUTPUT` file.
 * @public
 * @param {Record<string, *>} values - Key/value pairs to write.
 * @returns {void}
 */
export function setOutputs(values) {
	for (const [key, value] of Object.entries(values)) {
		setOutput(key, value);
	}
}

/**
 * Append markdown to the GitHub Actions step summary (`GITHUB_STEP_SUMMARY`).
 * @public
 * @param {string} text - Markdown content; a trailing newline is ensured.
 * @returns {void}
 */
export function appendSummary(text) {
	const file = process.env.GITHUB_STEP_SUMMARY;
	const content = text.endsWith("\n") ? text : `${text}\n`;
	if (!file) {
		process.stdout.write(content);
		return;
	}
	fs.appendFileSync(file, content);
}

/**
 * Parse and return the triggering event payload (`GITHUB_EVENT_PATH`).
 * @public
 * @returns {object} The parsed event payload, or an empty object if unavailable.
 */
export function getEventPayload() {
	const eventPath = process.env.GITHUB_EVENT_PATH;
	if (!eventPath || !fs.existsSync(eventPath)) return {};
	try {
		return JSON.parse(fs.readFileSync(eventPath, "utf8"));
	} catch {
		return {};
	}
}

/**
 * Check if debug logging is currently enabled
 * @private
 * @returns {boolean} True if debug logging is enabled
 */
function isDebugEnabledInternal() {
	// Check both runtime override and environment variable
	if (globalThis.CI_DEBUG_ENABLED !== undefined) {
		return globalThis.CI_DEBUG_ENABLED;
	}

	// Check multiple environment variable patterns
	// CI_DEBUG=false explicitly disables debug
	if (process.env.CI_DEBUG === "false") {
		return false;
	}

	// CI_DEBUG=true explicitly enables debug
	if (process.env.CI_DEBUG === "true") {
		return true;
	}

	// Check INPUT_DEBUG for GitHub Actions step inputs
	if (process.env.INPUT_DEBUG === "true") {
		return true;
	}

	if (process.env.INPUT_DEBUG === "false") {
		return false;
	}

	// Default behavior: enabled unless explicitly disabled
	return true;
}

/**
 * Centralized debug logging function for GitHub Actions
 * @public
 * @param {string} message - The debug message to log
 * @param {any} [data] - Optional data to include in the log output
 *
 * @description
 * Provides consistent debug logging across all CLDMV GitHub Actions.
 * Can be controlled by setting CI_DEBUG environment variable to 'false' to disable.
 * Automatically formats messages with debug prefix and optional data.
 *
 * @example
 * // Simple message
 * debugLog('Starting tag processing');
 *
 * @example
 * // Message with data
 * debugLog('Processing tag', { name: 'v1.0.0', sha: 'abc123' });
 *
 * @example
 * // Multi-line content
 * debugLog('Raw tag info', tagInfoString);
 *
 * @example
 * // Disable debug logging
 * process.env.CI_DEBUG = 'false';
 * debugLog('This will not appear');
 */
export function debugLog(message, data = undefined) {
	if (!isDebugEnabledInternal()) return;

	const prefix = "🔍 DEBUG:";

	if (data !== undefined) {
		console.log(`${prefix} ${message}`, data);
	} else {
		console.log(`${prefix} ${message}`);
	}
}

/**
 * Toggle debug logging on or off
 * @public
 * @param {boolean} enabled - Whether to enable debug logging
 *
 * @description
 * Allows runtime control of debug logging. Useful for conditional debugging
 * based on environment variables or action inputs.
 *
 * @example
 * // Enable debug logging conditionally
 * setDebugEnabled(process.env.DEBUG_MODE === 'true');
 */
export function setDebugEnabled(enabled) {
	// Note: This modifies the module-level constant
	// In practice, you might want to use a different approach for runtime control
	Object.defineProperty(globalThis, "CI_DEBUG_ENABLED", {
		value: enabled,
		writable: true,
		configurable: true
	});
}

/**
 * Check if debug logging is currently enabled
 * @public
 * @returns {boolean} True if debug logging is enabled
 *
 * @description
 * Allows other parts of the codebase to conditionally execute
 * expensive debug operations only when logging is enabled.
 *
 * @example
 * // Conditional expensive debug operation
 * if (isDebugEnabled()) {
 *   const expensiveDebugData = generateDetailedReport();
 *   debugLog('Detailed report', expensiveDebugData);
 * }
 */
export function isDebugEnabled() {
	return isDebugEnabledInternal();
}

/**
 * The clone/fetch URL for a repo on the given git server.
 * @public
 * @param {string} serverUrl - GITHUB_SERVER_URL (e.g. https://github.com).
 * @param {{ owner: string, repo: string }} r
 * @returns {string}
 */
export function repoUrl(serverUrl, { owner, repo }) {
	return `${String(serverUrl || "https://github.com").replace(/\/+$/, "")}/${owner}/${repo}.git`;
}

/**
 * Environment additions that authenticate ONE git command with `token`
 * through git's `GIT_CONFIG_*` config mechanism: the credential applies to
 * that command only — git never writes it into any `.git/config` the way a
 * tokenized remote URL would, and it stays out of the process argv. The
 * additions append after any `GIT_CONFIG_COUNT` the base environment already
 * carries. Empty for a non-http(s) server or no token.
 * @public
 * @param {Record<string, string>} baseEnv - The command's base environment.
 * @param {string} serverUrl - GITHUB_SERVER_URL (e.g. https://github.com).
 * @param {string} token
 * @returns {Record<string, string>}
 */
export function gitAuthEnv(baseEnv, serverUrl, token) {
	if (!token || !/^https?:\/\//.test(String(serverUrl || ""))) return {};
	const key = `http.${String(serverUrl).replace(/\/+$/, "")}/.extraheader`;
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	const authValue = `AUTHORIZATION: basic ${basic}`;
	const total = Number((baseEnv && baseEnv.GIT_CONFIG_COUNT) || 0);
	// git sends EVERY value of the header — a second one makes GitHub answer
	// `400 Duplicate header: "Authorization"` — and an EMPTY value resets the
	// header list, dropping any header a checkout persisted into .git/config.
	// So the env always ends up as exactly [empty reset, auth header], reusing
	// the slots a previous call in this process (or a repeated merge by a
	// caller) already claimed instead of appending. Unrelated GIT_CONFIG_*
	// entries are left untouched; further same-key slots are neutralized to an
	// inert key so they carry no header at all.
	const sameKey = [];
	for (let i = 0; i < total; i++) {
		if (baseEnv[`GIT_CONFIG_KEY_${i}`] === key) sameKey.push(i);
	}
	const env = { GIT_CONFIG_COUNT: String(total) };
	if (sameKey.length === 0) {
		env.GIT_CONFIG_COUNT = String(total + 2);
		env[`GIT_CONFIG_KEY_${total}`] = key;
		env[`GIT_CONFIG_VALUE_${total}`] = "";
		env[`GIT_CONFIG_KEY_${total + 1}`] = key;
		env[`GIT_CONFIG_VALUE_${total + 1}`] = authValue;
	} else {
		env[`GIT_CONFIG_VALUE_${sameKey[0]}`] = "";
		if (sameKey.length === 1) {
			env.GIT_CONFIG_COUNT = String(total + 1);
			env[`GIT_CONFIG_KEY_${total}`] = key;
			env[`GIT_CONFIG_VALUE_${total}`] = authValue;
		} else {
			env[`GIT_CONFIG_VALUE_${sameKey[1]}`] = authValue;
			for (const slot of sameKey.slice(2)) {
				env[`GIT_CONFIG_KEY_${slot}`] = `${key}.unused-${slot}`;
				env[`GIT_CONFIG_VALUE_${slot}`] = "";
			}
		}
	}
	return env;
}

/**
 * The artifact-name label for a Node version selection: "lts" for the lts/*
 * (or lts) selection, else the version with matrix suffixes stripped
 * ("24.x" -> "24", "24.15.x" -> "24.15", "24" -> "24"). Shared by the build
 * job's artifact upload and the release flow's artifact lookup so both name
 * the same artifact identically.
 * @public
 * @param {string} nodeVersion - The node_version selection (e.g. "lts/*", "24.x").
 * @returns {string}
 */
export function nodeArtifactLabel(nodeVersion) {
	const v = String(nodeVersion || "").trim();
	if (v === "lts/*" || v === "lts") return "lts";
	const label = v.replace(/\.x$/, "").replace(/\*$/, "");
	if (/^[A-Za-z0-9._-]+$/.test(label)) return label;
	// An unsafe label (an artifact name may only carry [A-Za-z0-9._-]) falls
	// back to the resolved major version.
	const major = label.match(/^v?(\d+)/);
	return major ? major[1] : "lts";
}
