/**
 * @fileoverview Fork guard for the per-repo bootstrap. The org's tooling only runs on the org's own repos, never on forks.
 * Off by default (`refuse_forks` input); when on, a fork (or a repo that can't be read) fails the job before any phase runs.
 * `force` and `dry_run` do not change the outcome.
 *
 * @module @cldmv/.github.github.jobs.org-bootstrap-repo.fork-guard
 */

/**
 * Parse the `refuse_forks` input. Anything but the string "true" (any case) is off.
 * @param {unknown} value
 * @returns {boolean}
 */
export function parseRefuseForks(value) {
	return (
		String(value ?? "")
			.trim()
			.toLowerCase() === "true"
	);
}

/**
 * Decide what to do about forks for one target repo.
 * @param {object} args
 * @param {boolean} args.refuse - the parsed `refuse_forks` flag
 * @param {object|null|undefined} args.repo - the repo object from `GET /repos/{owner}/{repo}`
 * @param {string} [args.error] - read error message when the repo couldn't be read
 * @param {string} args.slug - `owner/name`, used in the message
 * @returns {{ action: "proceed" } | { action: "fail", message: string }}
 */
export function forkGuard({ refuse, repo, error = "", slug }) {
	if (!refuse) return { action: "proceed" };
	if (error || !repo || typeof repo !== "object") {
		return {
			action: "fail",
			message: `refuse_forks is on and ${slug} could not be read${error ? ` (${error})` : ""}, so it can't be confirmed as not a fork. Nothing was changed.`
		};
	}
	if (repo.fork === true) {
		return {
			action: "fail",
			message: `${slug} is a fork. The org's tooling only runs on the org's own repos, never on forks. Nothing was changed.`
		};
	}
	return { action: "proceed" };
}
