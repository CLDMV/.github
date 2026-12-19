/**
 * @fileoverview Fork handling for the org label sync. The org's tooling only runs on the org's own repos, never on forks.
 * Pure helpers; sync.mjs does the API calls. Off by default (`skip_forks` input).
 *
 * @module @cldmv/.github.github.jobs.sync-org-labels.fork-filter
 */

/**
 * Parse a boolean input that may arrive as a real boolean or the string "true".
 * @param {unknown} value
 * @returns {boolean}
 */
export function parseSkipForks(value) {
	return (
		String(value ?? "")
			.trim()
			.toLowerCase() === "true"
	);
}

/**
 * Split a `repos` input into unique bare repo names (optional `owner/` prefix stripped).
 * @param {string} input
 * @returns {string[]}
 */
export function parseRepoNames(input) {
	if (!input) return [];
	return [
		...new Set(
			String(input)
				.split(/[\s,]+/)
				.map((n) => n.replace(/^.*\//, "").trim())
				.filter(Boolean)
		)
	];
}

/**
 * Full-org sweep: drop forks when `skip` is on.
 * @param {Array<{name: string, fork?: boolean}>} repos
 * @param {boolean} skip
 * @returns {{ kept: Array<object>, forks: string[] }}
 */
export function splitForks(repos, skip) {
	if (!skip) return { kept: repos, forks: [] };
	const kept = [];
	const forks = [];
	for (const r of repos) {
		if (r.fork === true) forks.push(r.name);
		else kept.push(r);
	}
	return { kept, forks };
}

/**
 * Explicit repo list: with `skip` on, any fork or unreadable repo fails the whole run before anything is written.
 * @param {Array<{name: string, data?: {fork?: boolean}|null, status: number}>} resolved - one entry per named repo
 * @param {boolean} skip
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function checkExplicitRepos(resolved, skip) {
	if (!skip) return { ok: true };
	const forks = resolved.filter((r) => r.status === 200 && r.data?.fork === true).map((r) => r.name);
	const unread = resolved.filter((r) => r.status !== 200).map((r) => r.name);
	const problems = [];
	if (forks.length) problems.push(`fork${forks.length === 1 ? "" : "s"}: ${forks.join(", ")}`);
	if (unread.length) problems.push(`could not be read: ${unread.join(", ")}`);
	if (!problems.length) return { ok: true };
	return {
		ok: false,
		message: `skip_forks is on and the repos list names ${problems.join("; ")}. The org's tooling only runs on the org's own repos, never on forks. No repo was changed.`
	};
}

/**
 * The token diagnostic in sync.mjs writes a temporary label to the org's `.github` repo.
 * With `skip` on: a fork fails the run before any write; a repo that can't be read only skips the diagnostic write
 * (a notice is returned) and the sync carries on.
 * @param {{ status: number, data?: {fork?: boolean}|null }} read - result of `GET /repos/{org}/.github`
 * @param {boolean} skip
 * @param {string} slug - `org/.github`, used in the message
 * @returns {{ ok: true, diagnostic: boolean, notice?: string } | { ok: false, message: string }}
 */
export function checkDiagnosticRepo(read, skip, slug) {
	if (!skip) return { ok: true, diagnostic: true };
	if (read.status !== 200) {
		return {
			ok: true,
			diagnostic: false,
			notice: `${slug} could not be read (HTTP ${read.status}), so the token diagnostic that writes a temporary label there is skipped.`
		};
	}
	if (read.data?.fork === true) {
		return {
			ok: false,
			message: `skip_forks is on and ${slug} is a fork. The org's tooling only runs on the org's own repos, never on forks. No repo was changed.`
		};
	}
	return { ok: true, diagnostic: true };
}
