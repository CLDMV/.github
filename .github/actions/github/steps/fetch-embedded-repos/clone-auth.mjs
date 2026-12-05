/**
 * One-shot authentication for cloning an embedded repo: the token rides the
 * clone's environment as `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` /
 * `GIT_CONFIG_VALUE_0` (the same shape assemble-workspace uses for its
 * fetches), which git applies to that command only — it never lands in the
 * clone's .git/config the way a tokenized remote URL does, and it stays out
 * of the process argv. Pure helpers, unit-testable on their own.
 * @module @cldmv/.github.actions.github.steps.fetch-embedded-repos.clone-auth
 */

/**
 * The env additions that authenticate one git command with `token`. Empty for
 * a non-http(s) server or no token.
 * @param {string} serverUrl - GITHUB_SERVER_URL (e.g. https://github.com).
 * @param {string} token
 * @returns {Record<string, string>}
 */
export function cloneAuthEnv(serverUrl, token) {
	if (!token || !/^https?:\/\//.test(String(serverUrl || ""))) return {};
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	return {
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: `http.${String(serverUrl).replace(/\/+$/, "")}/.extraheader`,
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`
	};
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
