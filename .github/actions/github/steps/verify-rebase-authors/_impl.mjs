/**
 * @fileoverview Pure decision for the rebase author guard: the `rebase`
 * command re-signs every rebased commit with the bot's key, so it must only
 * ever rebase commits authored by the commenter. A commit whose author cannot
 * be resolved to an account also refuses (the bot can't tell whose it is).
 *
 * @module @cldmv/.github.github.steps.verify-rebase-authors._impl
 */

/**
 * Decide whether the branch may be rebased by the bot.
 *
 * @param {Array<{sha?: string, author?: {login?: string|null} | null, commit?: {author?: {name?: string} | null}, parents?: Array<unknown>} | null>} commits
 *   The entries from `GET /repos/{owner}/{repo}/pulls/{n}/commits`, in order.
 * @param {string} commenter - The login of the user who issued the command.
 * @returns {{ refuse: boolean, offenders: string[], count: number }}
 *   `offenders` lists the offending commits as `shortsha name` for the log;
 *   `count` is the same number as a plain integer. Neither value is written
 *   to a step output — the action publishes only `refuse` and the count, so
 *   nothing read from the API response reaches `GITHUB_OUTPUT`.
 */
export function authorsRefuse(commits, commenter) {
	const offenders = [];
	let count = 0;
	for (const c of commits || []) {
		// Merge commits are dropped by `git rebase` — it never replays them,
		// so they are never re-signed — and the bot's own integration merges
		// (e.g. `Merge branch 'next' into …`) legitimately live on PR
		// branches. They carry no one's authorship into the rebase; exclude
		// them from the check.
		if ((c?.parents?.length || 0) > 1) continue;
		const login = c?.author?.login || null;
		const name = c?.commit?.author?.name || "unknown author";
		if (!login || login !== commenter) {
			offenders.push(`${(c?.sha || "").slice(0, 7)} ${name}`);
			count++;
		}
	}
	return { refuse: count > 0, offenders, count };
}
