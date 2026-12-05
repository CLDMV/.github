/**
 * Revoke a GitHub App installation token (DELETE /installation/token) so it
 * stops working immediately — before repo code runs, not at job end. A
 * failed revoke warns and never throws.
 * @module @cldmv/.github.actions.github.api.installation-token.revoke
 */

/**
 * The REST API base for a git server URL (github.com → api.github.com, a
 * GitHub Enterprise Server host keeps its own /api/v3). GITHUB_API_URL wins
 * when the runner provides it.
 * @param {string} serverUrl
 * @returns {string}
 */
export function apiBase(serverUrl) {
	if (process.env.GITHUB_API_URL) return String(process.env.GITHUB_API_URL).replace(/\/+$/, "");
	const base = String(serverUrl || "https://github.com").replace(/\/+$/, "");
	if (base === "https://github.com" || base === "http://github.com") return "https://api.github.com";
	return `${base}/api/v3`;
}

/**
 * Revoke `token`. Resolves true when the token was revoked (or was empty —
 * nothing to revoke), false when the revoke failed; callers warn and
 * continue either way.
 * @param {typeof fetch} fetchImpl - Injectable for tests.
 * @param {string} serverUrl - GITHUB_SERVER_URL (e.g. https://github.com).
 * @param {string} token
 * @returns {Promise<boolean>}
 */
export async function revokeInstallationToken(fetchImpl, serverUrl, token) {
	if (!token) return true;
	try {
		const res = await fetchImpl(`${apiBase(serverUrl)}/installation/token`, {
			method: "DELETE",
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2026-03-10"
			}
		});
		if (res.ok) {
			console.log("🔒 installation token revoked");
			return true;
		}
		console.log(`::warning::installation token revoke returned ${res.status}; continuing`);
		return false;
	} catch (error) {
		console.log(`::warning::installation token revoke failed: ${error.message}; continuing`);
		return false;
	}
}
