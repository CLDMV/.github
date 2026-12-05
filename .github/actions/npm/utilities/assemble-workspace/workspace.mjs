/**
 * @fileoverview Pure helpers for the assemble-workspace action: parse the
 * umbrella / member specs, validate the folder layout, and build the git and
 * pnpm invocations. No I/O here, so the rules are unit-testable on their own.
 *
 * Spec formats (see docs/conventions/package-manager.md, "Umbrella workspace installs"):
 *
 *   workspace-repo     owner/repo[@ref]               ref empty = the repo's default branch
 *   workspace-members  one per line:
 *                      owner/repo[@ref] [path]        ref default `dev`, path default = repo name
 *   install-env        one KEY=VALUE per line
 *
 * Blank lines and `#` comments are ignored in the multiline inputs.
 * @module @cldmv/.github.npm.utilities.assemble-workspace.workspace
 */

import { posix } from "node:path";

/** Branch the member repos are checked out from when a line names no ref (the dev-trunk branch). */
export const DEFAULT_MEMBER_REF = "dev";

const NAME = /^[A-Za-z0-9_.-]+$/;
// git ref names: no spaces, no `..`, no leading `-` (would read as an option).
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9_./@{}+-]+$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Split a multiline input into its meaningful lines (trimmed, no blanks, no `#` comments).
 * @public
 * @param {string} text
 * @returns {string[]}
 */
export function meaningfulLines(text) {
	return String(text || "")
		.split(/\r?\n/)
		.map((line) => line.replace(/(^|\s)#.*$/, "").trim())
		.filter(Boolean);
}

/**
 * Parse `owner/repo[@ref]`.
 * @public
 * @param {string} spec
 * @param {string} [defaultRef=""] - Ref used when the spec names none ("" = default branch).
 * @returns {{ owner: string, repo: string, ref: string }}
 */
export function parseRepoSpec(spec, defaultRef = "") {
	const raw = String(spec || "").trim();
	const at = raw.indexOf("@");
	const name = at === -1 ? raw : raw.slice(0, at);
	const ref = at === -1 ? defaultRef : raw.slice(at + 1);
	const parts = name.split("/");
	if (parts.length !== 2 || !NAME.test(parts[0]) || !NAME.test(parts[1])) {
		throw new Error(`'${raw}' is not an owner/repo[@ref] spec`);
	}
	if (at !== -1 && !ref) throw new Error(`'${raw}' has an empty ref after '@'`);
	if (ref && !REF.test(ref)) throw new Error(`'${raw}' has an invalid ref '${ref}'`);
	return { owner: parts[0], repo: parts[1], ref };
}

/**
 * Normalize and validate a folder path inside the umbrella. It must be relative,
 * stay inside the umbrella, and not touch a `.git` directory.
 * @public
 * @param {string} p
 * @param {string} what - Label for error messages.
 * @returns {string} The normalized path (no leading `./`, no trailing `/`).
 */
export function normalizeWorkspacePath(p, what) {
	const raw = String(p || "").trim();
	if (!raw) throw new Error(`${what}: empty path`);
	if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("\\")) {
		throw new Error(`${what}: '${raw}' must be a relative path with forward slashes`);
	}
	const norm = posix.normalize(raw).replace(/\/+$/, "");
	if (!norm || norm === "." || norm === ".." || norm.startsWith("../")) {
		throw new Error(`${what}: '${raw}' must stay inside the umbrella workspace`);
	}
	if (norm.split("/").some((seg) => seg === ".git")) {
		throw new Error(`${what}: '${raw}' may not touch a .git directory`);
	}
	return norm;
}

/**
 * Parse the workspace-members input.
 * @public
 * @param {string} text
 * @returns {Array<{ owner: string, repo: string, ref: string, path: string }>}
 */
export function parseMembers(text) {
	return meaningfulLines(text).map((line) => {
		const fields = line.split(/\s+/);
		if (fields.length > 2) throw new Error(`workspace-members: '${line}' has more than two fields (owner/repo[@ref] [path])`);
		const spec = parseRepoSpec(fields[0], DEFAULT_MEMBER_REF);
		const path = normalizeWorkspacePath(fields[1] || spec.repo, `workspace-members '${line}'`);
		return { ...spec, path };
	});
}

/**
 * Parse the install-env input into an env object.
 * @public
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseEnv(text) {
	const env = {};
	for (const line of meaningfulLines(text)) {
		const eq = line.indexOf("=");
		const key = eq === -1 ? line : line.slice(0, eq).trim();
		if (eq === -1 || !ENV_KEY.test(key)) throw new Error(`install-env: '${line}' is not a KEY=VALUE line`);
		env[key] = line.slice(eq + 1).trim();
	}
	return env;
}

/** Whether path `a` equals `b` or one contains the other. */
function overlaps(a, b) {
	return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Keys always dropped from the install environment, regardless of their suffix. */
const DROP_KEYS = new Set([
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"ACTIONS_RUNTIME_TOKEN",
	"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
	"ACTIONS_ID_TOKEN_REQUEST_URL"
]);

/** Keys dropped from the install environment by suffix (case-insensitive). */
const DROP_SUFFIX = /(?:PRIVATE_KEY|PASSPHRASE|_TOKEN)$/i;

/**
 * The environment for the umbrella `pnpm install`: the step's environment
 * minus everything that belongs to the runner plumbing (step inputs
 * `INPUT_*`) or names a credential (`GITHUB_TOKEN`, `GH_TOKEN`,
 * `ACTIONS_*` token variables, anything ending in PRIVATE_KEY, PASSPHRASE or
 * _TOKEN), with the parsed `install-env` lines applied last so a caller can
 * still pass the variables its install needs.
 * @public
 * @param {Record<string, string>} base - The step's environment (process.env).
 * @param {Record<string, string>} extra - The parsed `install-env` lines.
 * @returns {Record<string, string>}
 */
export function installEnv(base, extra) {
	const env = {};
	for (const [key, value] of Object.entries(base || {})) {
		if (key.startsWith("INPUT_")) continue;
		if (DROP_KEYS.has(key)) continue;
		if (DROP_SUFFIX.test(key)) continue;
		env[key] = value;
	}
	return { ...env, ...extra };
}

/**
 * Turn the raw inputs into a checked plan.
 * @public
 * @param {object} args
 * @param {string} args.workspaceRepo - workspace-repo input.
 * @param {string} args.workspacePath - workspace-path input ("" = the calling repo's name).
 * @param {string} args.members - workspace-members input.
 * @param {string} args.callerRepo - GITHUB_REPOSITORY (owner/repo).
 * @returns {{ umbrella: { owner: string, repo: string, ref: string }, callerPath: string, members: Array<{ owner: string, repo: string, ref: string, path: string }> }}
 */
export function buildPlan({ workspaceRepo, workspacePath, members, callerRepo }) {
	const caller = parseRepoSpec(callerRepo);
	const umbrella = parseRepoSpec(workspaceRepo);
	const callerPath = normalizeWorkspacePath(workspacePath || caller.repo, "workspace-path");
	const list = parseMembers(members);

	// The bot App token is minted for the calling repo's owner, so every extra
	// checkout has to live in that owner too.
	for (const r of [umbrella, ...list]) {
		if (r.owner.toLowerCase() !== caller.owner.toLowerCase()) {
			throw new Error(`${r.owner}/${r.repo} is outside ${caller.owner}; the umbrella and every member must be in the calling repo's owner`);
		}
	}
	if (umbrella.repo.toLowerCase() === caller.repo.toLowerCase()) {
		throw new Error("workspace-repo is the calling repo itself; workspace mode is for a member of another repo's workspace");
	}

	const seen = [{ path: callerPath, label: `the calling repo (${callerRepo})`, name: caller.repo.toLowerCase() }];
	for (const m of list) {
		const label = `${m.owner}/${m.repo}`;
		const name = m.repo.toLowerCase();
		if (name === caller.repo.toLowerCase()) {
			throw new Error(`workspace-members lists ${label}, the calling repo; its PR checkout is placed at workspace-path automatically`);
		}
		if (name === umbrella.repo.toLowerCase()) throw new Error(`workspace-members lists ${label}, the umbrella itself`);
		for (const s of seen) {
			if (s.name === name) throw new Error(`workspace-members lists ${label} twice`);
			if (overlaps(s.path, m.path)) throw new Error(`${label} at '${m.path}' overlaps ${s.label} at '${s.path}'`);
		}
		seen.push({ path: m.path, label, name });
	}
	return { umbrella, callerPath, members: list };
}

/**
 * The clone URL for a repo on the given server.
 * @public
 * @param {string} serverUrl - GITHUB_SERVER_URL (e.g. https://github.com).
 * @param {{ owner: string, repo: string }} r
 * @returns {string}
 */
export function repoUrl(serverUrl, { owner, repo }) {
	return `${String(serverUrl || "https://github.com").replace(/\/+$/, "")}/${owner}/${repo}.git`;
}

/**
 * git `-c` arguments that authenticate one command with the token, without
 * writing it to the clone's .git/config (the same header actions/checkout uses).
 * Empty for a non-http(s) server or no token.
 * @public
 * @param {string} serverUrl
 * @param {string} token
 * @returns {string[]}
 */
export function authArgs(serverUrl, token) {
	if (!token || !/^https?:\/\//.test(String(serverUrl || ""))) return [];
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	return ["-c", `http.${String(serverUrl).replace(/\/+$/, "")}/.extraheader=AUTHORIZATION: basic ${basic}`];
}

/**
 * The frozen pnpm install. Always frozen: there is deliberately no switch here,
 * and CLDMV_SKIP_FROZEN_LOCKFILE is never consulted on this path.
 * @public
 * @returns {string[]} argv for `pnpm`.
 */
export function installArgs() {
	return ["install", "--frozen-lockfile"];
}
