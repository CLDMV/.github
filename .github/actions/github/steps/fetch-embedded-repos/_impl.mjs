/**
 * @fileoverview Pure helpers for the embedded-repo fetch: the App JWT used to
 * probe repository existence before any installation token exists, the
 * gitlink parser, and the deterministic candidate list the fetch token must
 * be scoped to.
 *
 * @module @cldmv/.github.actions.github.steps.fetch-embedded-repos._impl
 */

import { createSign } from "node:crypto";

/**
 * Create a short-lived GitHub App JWT (RS256) for the given PEM private key.
 * The JWT authenticates as the App for the read-only convention probes; it
 * is never written to a step output, a log, or a file.
 *
 * @param {string} privateKey - PEM-encoded private key of the bot App.
 * @param {string} clientId - The App's client id; required as the JWT's `iss`
 *   claim, without which GitHub rejects every App-authenticated request.
 * @returns {string} The signed JWT.
 */
export function createAppJwt(privateKey, clientId) {
	if (!clientId) {
		throw new Error("createAppJwt requires the App's client id for the JWT's iss claim");
	}
	const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
	const now = Math.floor(Date.now() / 1000);
	const input = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iss: clientId, iat: now - 60, exp: now + 540 })}`;
	const signature = createSign("RSA-SHA256").update(input).sign(privateKey, "base64url");
	return `${input}.${signature}`;
}

/**
 * Classify a probe failure: the HTTP status when the API answered with one
 * (api() includes it in the thrown message as `-> <status>:`), else 0 for
 * network and other failures that never produced a response.
 *
 * @param {unknown} err - The error thrown by an api() probe.
 * @returns {number} The HTTP status, or 0 when none was reported.
 */
export function probeStatus(err) {
	const m = /-> (\d{3}):/.exec((err && err.message) || "");
	return m ? Number(m[1]) : 0;
}

/**
 * Whether a probe failure means the probed repository is absent or forbidden
 * to the App: a 404, or a 403 that is a plain denial. GitHub also answers 403
 * with "API rate limit exceeded"; that is a transient failure, not an
 * absence, and api() embeds the response body after the status in the thrown
 * message.
 *
 * @param {unknown} err - The error thrown by an api() probe.
 * @returns {boolean} True when the failure reads as an absence.
 */
export function probeAbsent(err) {
	const status = probeStatus(err);
	return status === 404 || (status === 403 && !/rate limit/i.test((err && err.message) || ""));
}

/**
 * Parse `git ls-tree -r HEAD` output into its gitlink entries. Lines with
 * type `commit` (mode 160000) are gitlinks; the output format is
 * `<mode> SP <type> SP <sha> TAB <path>`.
 *
 * @param {string} lsTree - The raw `git ls-tree -r HEAD` output.
 * @returns {Array<{sha: string, path: string}>} Gitlink entries in tree order.
 */
export function parseGitlinks(lsTree) {
	return (lsTree || "")
		.split("\n")
		.map((line) => {
			const m = line.match(/^(\d+)\s+(\w+)\s+([a-f0-9]+)\t(.+)$/);
			if (!m) return null;
			const [, , type, sha, path] = m;
			return type === "commit" ? { sha, path } : null;
		})
		.filter(Boolean);
}

/**
 * Map gitlink paths to the private repository names they fetch from, per the
 * two conventions of docs/conventions/embedded-tests-ci.md:
 *
 *   per-path:      `<owner>/<parent>-<dashed-path>` for each gitlink
 *   consolidated:  the single `<owner>/<parent>-embedded` repository
 *
 * Entries are deduplicated and `owner/`-prefixed, ready for the
 * `create-app-token` `repositories` input (comma or newline separated).
 *
 * @param {Array<{path: string}>} gitlinks - Gitlink entries in tree order.
 * @param {string} parentName - The parent repository's name.
 * @param {string} owner - The parent repository's owner.
 * @param {string} convention - "per-path" or "consolidated".
 * @returns {string[]} The repository list, empty only when `gitlinks` is.
 */
export function embeddedRepoList(gitlinks, parentName, owner, convention) {
	if (convention === "consolidated") return [`${owner}/${parentName}-embedded`];
	const names = new Set();
	for (const { path } of gitlinks || []) {
		names.add(`${owner}/${parentName}-${pathToSuffix(path)}`);
	}
	return [...names];
}

/**
 * A gitlink path's per-path repository suffix: trailing slash stripped,
 * every `/` replaced with `-`.
 *
 * @param {string} p - Gitlink path.
 * @returns {string} The suffix.
 */
export function pathToSuffix(p) {
	return p.replace(/\/$/, "").replace(/\//g, "-");
}
