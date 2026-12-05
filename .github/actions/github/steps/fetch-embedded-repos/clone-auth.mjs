/**
 * One-shot authentication for cloning an embedded repo: the token rides a
 * process-level `http.<server>/.extraheader` config (the same shape
 * assemble-workspace uses for its fetches), which git applies to that command
 * only — it never lands in the clone's .git/config the way a tokenized
 * remote URL does. Pure helpers, unit-testable on their own.
 * @module @cldmv/.github.actions.github.steps.fetch-embedded-repos.clone-auth
 */

/**
 * The process-level `-c` args that authenticate one git command with `token`.
 * Empty for a non-http(s) server or no token.
 * @param {string} serverUrl - GITHUB_SERVER_URL (e.g. https://github.com).
 * @param {string} token
 * @returns {string[]}
 */
export function cloneAuthArgs(serverUrl, token) {
	if (!token || !/^https?:\/\//.test(String(serverUrl || ""))) return [];
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	return ["-c", `http.${String(serverUrl).replace(/\/+$/, "")}/.extraheader=AUTHORIZATION: basic ${basic}`];
}

/**
 * The plain (token-free) clone URL for a repo on the given server.
 * @param {string} serverUrl
 * @param {string} repoFullName - `owner/repo`.
 * @returns {string}
 */
export function plainUrl(serverUrl, repoFullName) {
	return `${String(serverUrl || "https://github.com").replace(/\/+$/, "")}/${repoFullName}.git`;
}
