/**
 * @fileoverview Policy for the version-bump patch: which paths a legitimate
 * `chore: bump version` commit may touch, judged over what git itself reports
 * about the patch (apply --numstat -z --summary plus the tracked modes) —
 * never over the patch text. Uses the same parsing as apply-lint-patch.
 * @module @cldmv/.github.git.steps.validate-bump-patch
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Paths whose change is never a version bump (they don't carry this package's own version). */
export const FORBIDDEN_LOCKFILES = new Set(["pnpm-lock.yaml", "yarn.lock", "npm-shrinkwrap.json"]);

/** The version string a bump commit may carry. */
export const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Declaration-file extensions allowed under types/ (with their source maps). */
export const TYPES_EXTENSIONS = [".d.ts", ".d.mts", ".d.cts", ".d.ts.map", ".d.mts.map", ".d.cts.map"];

/** Run git in `repo`, output to the caller. */
export const gitRun = (repo, args, opts = {}) =>
	execFileSync("git", args, {
		cwd: repo,
		...opts,
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...(opts.env || {}) }
	});

/** Run git in `repo`, capturing stdout as text. */
export const gitOut = (repo, args, opts = {}) =>
	gitRun(repo, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).toString();

/** Escape literal text for interpolation into a RegExp pattern. */
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Quote a git-reported path for a refusal message: quoted, newline-free. */
const quote = (p) =>
	`"${String(p)
		.replace(/[\r\n]+/g, " ")
		.slice(0, 200)}"`;

/**
 * Classify `git apply --numstat -z --summary` output — the same parsing as
 * apply-lint-patch: with -z the numstat records are NUL-separated with no
 * newline between them, and ALL summary notes arrive in ONE final record
 * separated by newlines, so every NUL segment is split on newlines and every
 * non-empty line that is not a numstat or binary record is a note.
 *
 * @param {string} stdout
 * @returns {{paths: string[], binaries: string[], summaries: string[]}}
 */
export function parseNumstatZ(stdout) {
	const paths = [];
	const binaries = [];
	const summaries = [];
	for (const segment of String(stdout).split("\0")) {
		for (const line of segment.split("\n")) {
			if (!line) continue;
			const stat = line.split("\t");
			const added = stat[0]?.trim() || "";
			const deleted = stat[1]?.trim() || "";
			if (stat.length >= 3 && /^\d+$/.test(added) && /^\d+$/.test(deleted)) {
				paths.push(stat.slice(2).join("\t"));
			} else if (stat.length >= 3 && added === "-" && deleted === "-") {
				binaries.push(stat.slice(2).join("\t"));
			} else {
				const note = line.trim();
				if (note) summaries.push(note);
			}
		}
	}
	return { paths, binaries, summaries };
}

/**
 * Whether a types/ path is an allowed declaration file (or its map).
 *
 * @param {string} p
 * @returns {boolean}
 */
export function isTypesDeclaration(p) {
	if (!p.startsWith("types/")) return false;
	return TYPES_EXTENSIONS.some((ext) => p.endsWith(ext));
}

/**
 * Whether a summary note is an allowed create/delete of a declaration file
 * under types/ — when the repository already commits its type output, new
 * and deleted declaration files ride the bump, but only as regular 100644
 * (create) or 100644/100755 (delete) files, never symlinks.
 *
 * @param {string} note A git summary line, e.g. `create mode 100644 types/src/x.d.ts`.
 * @returns {boolean}
 */
export function isAllowedTypesNote(note) {
	const m = /^(create|delete) mode (100644|100755) (.+)$/.exec(note.trim());
	if (!m) return false;
	return isTypesDeclaration(m[3]);
}

/**
 * Validate the staged change set against the bump allowlist.
 *
 * @param {object} args
 * @param {string[]} args.paths Paths reported by git's numstat.
 * @param {string[]} args.binaries Binary sections reported by git.
 * @param {string[]} args.summaries Summary notes reported by git (create/delete/rename/copy/mode).
 * @param {string} args.repo The checkout to read the tracked state from.
 * @returns {{ok: boolean, reason?: string}}
 */
export function validateBumpPaths({ paths, binaries, summaries, repo }) {
	const refuse = (reason) => ({ ok: false, reason });

	if (binaries.length > 0) {
		return refuse(`the patch contains a binary change to ${quote(binaries[0])} — a version bump is text only`);
	}
	for (const note of summaries) {
		if (/^rename|^copy/.test(note.trim())) {
			return refuse(`the patch renames or copies a file — a version bump only modifies existing text files (git reported: ${quote(note)})`);
		}
		if (/^(create|delete) mode/.test(note.trim())) {
			if (isAllowedTypesNote(note)) continue;
			const p = note.trim().split(/\s+/).slice(2).join(" ");
			if (/^create mode (?!100644)/.test(note.trim())) {
				return refuse(`new files must be regular files (mode 100644), git reported: ${quote(note)}`);
			}
			return refuse(
				`${/^create/.test(note.trim()) ? "creating" : "deleting"} ${quote(p)} is not part of a version bump (declaration files under types/ are the only exception)`
			);
		}
		if (/^mode change/.test(note.trim())) {
			return refuse(`the patch changes a file's mode — a version bump only modifies existing text files (git reported: ${quote(note)})`);
		}
		return refuse(`the patch contains a change git reports as ${quote(note)} — a version bump only modifies existing text files`);
	}
	if (paths.length === 0) {
		return { ok: true };
	}

	const typesTracked = gitOut(repo, ["ls-files", "--", "types/"]).trim().length > 0;

	for (const p of paths) {
		if (path.isAbsolute(p) || p.includes("..")) {
			return refuse(`${quote(p)} escapes the checkout`);
		}
		// Every path's index mode at the base must be a regular file — a
		// symlink retarget rides a mode of 120000 and is refused here.
		const idx = gitOut(repo, ["ls-files", "-s", "--", p]).trim();
		if (idx) {
			const mode = idx.split(/\s+/)[0];
			if (mode !== "100644" && mode !== "100755") {
				return refuse(
					`${quote(p)} is not a regular file in the base commit (mode ${mode}) — a version bump touches regular text files only`
				);
			}
		}
		if (FORBIDDEN_LOCKFILES.has(p)) {
			return refuse(`${quote(p)} must not change in a version bump — it does not carry this package's own version`);
		}
		if (p === "package.json") continue;
		if (p === "package-lock.json") continue;
		if (p.endsWith("/package.json")) {
			return refuse(`${quote(p)} — only the root package.json changes in a version bump`);
		}
		if (p.startsWith("types/")) {
			if (!typesTracked) {
				return refuse(`${quote(p)} — this repository does not commit its type output, so types/ must not change in a version bump`);
			}
			if (!isTypesDeclaration(p)) {
				return refuse(`${quote(p)} — only declaration files (.d.ts/.d.mts/.d.cts and their .map files) may change under types/`);
			}
			continue;
		}
		if (p.startsWith("docs/changelog/")) {
			return refuse(`${quote(p)} — changelogs reach the branch through their own docs change, not the version bump`);
		}
		if (p.startsWith("dist/")) {
			return refuse(`${quote(p)} — build output is not committed by a version bump`);
		}
		return refuse(`${quote(p)} is not part of a version bump`);
	}
	return { ok: true };
}

/**
 * The top-level key indentation of a JSON document, from its structure: the
 * shallowest indent any quoted key line uses. Root keys sit there; every
 * nested key is deeper, so matching at this indent cannot reach into
 * packages entries.
 *
 * @param {string} text
 * @returns {string}
 */
export function topLevelIndent(text) {
	let best = null;
	for (const line of text.split("\n")) {
		const m = /^([ \t]+)"[^"]+":/.exec(line);
		if (m && (best === null || m[1].length < best.length)) best = m[1];
	}
	return best || "";
}

/**
 * The `"version": "…"` line inside the self-entry block — the `
"": {` line under `"packages"` up to that block's closing brace — with its
 * value replaced. Matched on STRUCTURE, not indentation, so lockfile v2/v3
 * dependency entries (which sit at the same indent as the self entry) cannot
 * be mistaken for it.
 *
 * @param {string} text
 * @param {string} expected
 * @returns {{text?: string, error?: string}}
 */
export function replaceSelfEntryVersion(text, expected) {
	const lines = text.split("\n");
	const packagesLine = lines.findIndex((l) => /^\s*"packages":\s*\{/.test(l));
	if (packagesLine === -1) return { error: 'the package-lock.json has no "packages" block' };
	const selfLine = lines.findIndex((l, i) => i > packagesLine && /^\s*"":\s*\{/.test(l));
	if (selfLine === -1)
		return { error: 'the package-lock.json packages block has no "" (self) entry — a version bump needs an npm 7+ lockfile' };
	const selfIndent = (/^(\s*)"":/.exec(lines[selfLine]) || ["", ""])[1];
	const closeRe = new RegExp(`^${escapeRegExp(selfIndent)}\\},?`);
	const endLine = lines.findIndex((l, i) => i > selfLine && closeRe.test(l));
	if (endLine === -1) return { error: 'the package-lock.json "" entry block is not closed' };
	const block = lines.slice(selfLine + 1, endLine);
	const vIdx = block.findIndex((l) => /^\s*"version":\s*"[^"]*"/.test(l));
	if (vIdx === -1) return { error: 'the package-lock.json "" entry has no "version" field' };
	const count = block.filter((l) => /^\s*"version":/.test(l)).length;
	if (count > 1) return { error: 'the package-lock.json "" entry has more than one "version" field' };
	block[vIdx] = block[vIdx].replace(/"version":\s*"[^"]*"/, `"version": "${expected}"`);
	return { text: [...lines.slice(0, selfLine + 1), ...block, ...lines.slice(endLine)].join("\n") };
}

/**
 * The version-value replacement for an exact-text compare: at a given
 * indentation, the `"version": "…"` field must appear EXACTLY once, and its
 * value is replaced with `expected`. Refuses duplicates at the same indent.
 *
 * @param {string} text
 * @param {string} indent The literal indentation of the root-level field.
 * @param {string} expected
 * @param {string} what Label for error messages.
 * @returns {{text?: string, error?: string}}
 */
export function replaceVersionAtIndent(text, indent, expected, what) {
	const re = new RegExp(`^${escapeRegExp(indent)}"version":\\s*"[^"]*"`, "gm");
	const matches = text.match(re);
	if (!matches) return { error: `${what} has no "version" field at the expected indentation` };
	if (matches.length > 1)
		return { error: `${what} has more than one "version" field at the same indentation — refusing a possibly duplicated key` };
	return { text: text.replace(re, `${indent}"version": "${expected}"`) };
}

/**
 * Exact-text validation of the version fields: the patched package.json (and
 * lockfile) must equal the base text with ONLY the version value(s) replaced
 * — a duplicate key, a changed number, a \\u escape or any whitespace change
 * elsewhere all refuse.
 *
 * @param {object} args
 * @param {string} args.repo The checkout holding the APPLIED tree.
 * @param {string} args.baseSha The commit the patch was built against.
 * @param {string} args.expectedVersion
 * @returns {{ok: boolean, reason?: string}}
 */
export function validateVersionFields({ repo, baseSha, expectedVersion }) {
	const refuse = (reason) => ({ ok: false, reason });
	if (!VERSION_RE.test(expectedVersion)) {
		return refuse(`the computed version "${expectedVersion}" is not a plain semver version`);
	}
	const baseText = gitOut(repo, ["show", `${baseSha}:package.json`]);
	const afterText = fs.readFileSync(path.join(repo, "package.json"), "utf8");

	// The root version field's indentation comes from the document's
	// structure (the top-level key indent), not from the first "version"
	// line — a lockfile can order packages before version.
	const indent = topLevelIndent(baseText);
	if (!indent) return refuse("the base package.json has no keys");
	const root = replaceVersionAtIndent(baseText, indent, expectedVersion, "package.json");
	if (root.error) return refuse(root.error);
	if (afterText !== root.text) {
		return refuse("the patched package.json is not the base text with only its version value replaced");
	}

	// The lockfile is optional (a repo with no lockfile doesn't bump one).
	const hasLock = gitOut(repo, ["ls-files", "--", "package-lock.json"]).trim().length > 0;
	if (!hasLock) return { ok: true };
	const baseLock = gitOut(repo, ["show", `${baseSha}:package-lock.json`]);
	const afterLock = fs.readFileSync(path.join(repo, "package-lock.json"), "utf8");
	if (!/^\s*"packages":\s*\{/m.test(afterLock)) {
		return refuse("the package-lock.json has no packages block — a version bump needs an npm 7+ lockfile (lockfileVersion 2 or 3)");
	}
	const lockIndent = topLevelIndent(baseLock);
	if (!lockIndent) return refuse("the base package-lock.json has no keys");
	const lockRoot = replaceVersionAtIndent(baseLock, lockIndent, expectedVersion, "package-lock.json");
	if (lockRoot.error) return refuse(lockRoot.error);
	const selfEntry = replaceSelfEntryVersion(lockRoot.text, expectedVersion);
	if (selfEntry.error) return refuse(selfEntry.error);
	if (afterLock !== selfEntry.text) {
		return refuse("the patched package-lock.json is not the base text with only its version values replaced");
	}
	return { ok: true };
}
