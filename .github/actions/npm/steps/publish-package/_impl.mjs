/**
 * @fileoverview Pure, side-effect-free helpers for the publish-package action,
 * factored out so the fragile publish-error classification can be unit-tested
 * (see test.mjs) without running a real publish. Depends only on node:crypto
 * and the publish-command builder.
 * @module @cldmv/.github.npm.steps.publish-package._impl
 */

import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { publishCommandShellProblem } from "../../utilities/publish-command/build.mjs";

/**
 * Whether a failed `npm publish` output means the EXACT version is already
 * published — an idempotent no-op, not a real failure.
 *
 * npm reports this as a 403 whose wording varies across versions and
 * pluralizes with the version list, e.g.
 *   "npm error You cannot publish over the previously published versions: 3.12.2."
 * The previous check used the literal substring
 *   "Cannot publish over previously published version"
 * which did NOT match that message — wrong case ("Cannot" vs npm's "cannot"),
 * missing the word "the", and singular "version" vs npm's plural "versions". So
 * the already-published case fell through to the 403/auth branch and FAILED the
 * job, breaking satellite/extra-package publish idempotency on a re-run or a
 * stray master push (the reported slothlet-i18n / slothlet-types @3.12.2
 * failure — those satellites are intentionally not version-gated, so they reach
 * the publish and must skip cleanly when the version already exists). Match the
 * stable core phrase case-insensitively instead of a brittle exact substring.
 *
 * npm 10 doesn't check for the version itself, so the registry's reply decides.
 * GitHub Packages answers:
 *   "npm error 409 Conflict - PUT https://npm.pkg.github.com/@cldmv%2fuuid - Cannot publish over existing version"
 *
 * @public
 * @param {string} output - Combined stdout/stderr from the publish command.
 * @returns {boolean}
 */
export function isVersionAlreadyPublishedError(output) {
	return /cannot publish over (?:.*previously published|existing) version/i.test(String(output ?? ""));
}

/**
 * The part of a failed publish's output that says what went wrong. Leaves out
 * npm's file list (`npm notice`) and the line naming its log file, whose
 * timestamp and file names can contain "403" or "timeout" by chance.
 *
 * @public
 * @param {string} output - Combined stdout/stderr from the publish command.
 * @returns {string}
 */
export function errorLines(output) {
	return stripVTControlCharacters(String(output ?? ""))
		.split("\n")
		.filter((line) => !/^npm notice\b/.test(line) && !/complete log of this run|_logs[\\/]/.test(line))
		.join("\n");
}

/**
 * Whether npm refused to move `latest` to this version by itself: it's a
 * prerelease, or lower than a published version. Both messages contain
 * "You must specify a tag using --tag".
 *
 * @public
 * @param {string} output - Combined stdout/stderr from the publish command.
 * @returns {boolean}
 */
export function isMissingTagError(output) {
	return /You must specify a tag using --tag/.test(errorLines(output));
}

/**
 * Whether a failed publish was refused for lack of a login or permission.
 *
 * @public
 * @param {string} output - Combined stdout/stderr from the publish command.
 * @returns {boolean}
 */
export function isAuthError(output) {
	return /\bE?40[13]\b|\bENEEDAUTH\b|authentication|Unauthorized|Forbidden/.test(errorLines(output));
}

/**
 * Whether a publish failed on the connection to the registry.
 *
 * @public
 * @param {string} output - Combined stdout/stderr from the publish command.
 * @returns {boolean}
 */
export function isNetworkError(output) {
	return /network|timeout|ENOTFOUND|ETIMEDOUT/.test(errorLines(output));
}

/**
 * Turn the publish command into a program and its arguments, for running
 * without a shell: the text is split on whitespace. A command that needs a
 * shell (see publishCommandShellProblem) or whose program is not npm, pnpm
 * or yarn is refused with a reason.
 *
 * @public
 * @param {string} command - The publish command.
 * @returns {{argv: string[]}|{problem: string}} The words to run, or why not.
 */
export function splitPublishCommand(command) {
	const text = String(command ?? "").trim();
	const problem = publishCommandShellProblem(text);
	if (problem) return { problem };
	const argv = text.split(/\s+/).filter(Boolean);
	if (!["npm", "pnpm", "yarn"].includes(argv[0])) return { problem: "it does not start with npm, pnpm or yarn" };
	return { argv };
}

/**
 * The `sha512-<base64>` integrity string npm records for a file.
 *
 * @public
 * @param {Buffer|Uint8Array} bytes - The file's bytes.
 * @returns {string}
 */
export function integrityOf(bytes) {
	return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/**
 * The most telling line of npm's error output: its `npm error code …` line,
 * else the first `npm error` line, else the first line there is.
 *
 * @public
 * @param {string} text - What npm printed on stderr.
 * @returns {string}
 */
export function npmErrorLine(text) {
	const lines = String(text ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	return (
		lines.find((line) => /^npm error code /.test(line)) ?? lines.find((line) => /^npm error/.test(line)) ?? lines[0] ?? "no error output"
	);
}
