// @Project: @cldmv/.github
// @Filename: /community/jobs/cla-check-fork/fork.mjs
// @Date: 2026-12-07
// @Author: Shinrai
// @Last modified: 2026-12-07
// @Copyright: CLDMV

/**
 * @fileoverview Pure decisions for the read-only CLA check on pull requests
 * from forks. The check has no ledger access, so a contributor's signature is
 * the acceptance sentence posted as a comment on this pull request. An author
 * passes when the account is exempt (a listed login, or the
 * pull request opener with an OWNER or MEMBER association read from the
 * payload) or has posted the required sentence. A commit whose author cannot
 * be resolved to a GitHub account counts as unsigned. Nothing here touches
 * the network.
 * @module @cldmv/.github.community.jobs.cla-check-fork.fork
 */

import { commitIdentity, tiedToAccount } from "../cla-check/identity.mjs";
import { isOwnPull } from "../../../github/utilities/own-pulls.mjs";

/** Marker the same-repo CLA check puts in its own request comment. */
export const REQUEST_COMMENT_MARKER = "<!-- cla-bot-request -->";

/** Associations that exempt the pull request opener's own commits. */
export const EXEMPT_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);

/**
 * Normalize a version like "1.0", "v1.0.3" or "2" to "v<major>.<minor>".
 * @param {string} v
 * @returns {string}
 */
export function normalizeVersion(v) {
	const parts = String(v).trim().replace(/^v/i, "").split(".");
	return `v${parts[0] || "0"}.${parts[1] || "0"}`;
}

/**
 * Read the version from the first non-empty line of a CLA file, e.g.
 * "# Contributor License Agreement (CLA) — v1.0" gives "v1.0".
 * @param {string} text
 * @returns {string|null}
 */
export function parseVersionFromCLAHeader(text) {
	if (!text) return null;
	const firstLine = text.split("\n").find((l) => l.trim().length > 0);
	if (!firstLine) return null;
	const m = firstLine.match(/v(\d+)\.(\d+)(?:\.\d+)?\b/i);
	return m ? `v${m[1]}.${m[2]}` : null;
}

/**
 * Whether the pull request's head branch lives outside this repository. A
 * deleted fork has no head repository, which counts as a fork.
 * @param {object} pr - The pull_request payload object.
 * @param {string} repository - `owner/name` of the repository running the check.
 * @returns {boolean}
 */
export function isForkPull(pr, repository) {
	return !isOwnPull(pr, repository);
}

/**
 * The pull request number from GITHUB_REF (the merge ref on the
 * pull_request event). The API paths are built from this rather than from
 * the event payload file.
 *
 * @param {string} ref - GITHUB_REF.
 * @returns {number|null} The number, or null when the ref isn't a pull request merge ref.
 */
export function pullNumberFromRef(ref) {
	const match = /^refs\/pull\/([1-9][0-9]{0,9})\/merge$/.exec(String(ref || ""));
	return match ? Number(match[1]) : null;
}

/**
 * Expand the required-text template for a version.
 * @param {string} template
 * @param {string} version - Normalized version, e.g. "v1.0".
 * @returns {string}
 */
export function requiredTextFor(template, version) {
	return template.replace("${cla_version}", version);
}

/**
 * Split a pull request's commits into resolved authors (unique by login) and
 * commits whose author is not a GitHub account.
 * @param {object[]} commits - Entries from `GET /pulls/{n}/commits`.
 * @returns {{ authors: object[], unresolved: object[] }}
 */
export function collectAuthors(commits) {
	const byLogin = new Map();
	const unresolved = [];
	for (const c of commits) {
		const identity = commitIdentity(c);
		if (identity.login && identity.id != null) {
			// An author is tied to its account only when EVERY commit attributed to
			// the login is (verified, committer account == author account, or a
			// GitHub-made merge commit).
			const existing = byLogin.get(identity.login);
			if (existing) existing.allTied = existing.allTied && tiedToAccount(identity);
			else byLogin.set(identity.login, { ...identity, allTied: tiedToAccount(identity) });
		} else {
			unresolved.push(identity);
		}
	}
	return { authors: [...byLogin.values()], unresolved };
}

/**
 * Whether an author needs no signature. Only two things exempt an author: a
 * login in the `exempt_users` list, or the pull request opener when GitHub's
 * own association on the payload says OWNER or MEMBER. Neither the account
 * type nor a commit email counts, so bots belong in `exempt_users`.
 *
 * The list is matched against the commit's author login, which GitHub
 * resolves from the commit's author email, so a match only counts when every
 * commit by that login is tied to the account: verified, with the committer
 * account equal to the author account (or a merge commit GitHub made). An
 * untied match is ignored, otherwise a contributor could borrow a listed
 * bot's noreply address.
 * @param {object} author - A collectAuthors() entry (a commitIdentity() result plus `allTied`).
 * @param {object} ctx
 * @param {string[]} ctx.exemptList
 * @param {string} [ctx.openerLogin]
 * @param {string} [ctx.openerAssociation]
 * @returns {boolean}
 */
export function isExempt(author, { exemptList, openerLogin = "", openerAssociation = "" }) {
	if (exemptList.includes(author.login) && author.allTied === true) return true;
	return author.login === openerLogin && EXEMPT_ASSOCIATIONS.has(openerAssociation);
}

/** A login in the exempt list whose commits aren't all tied to the account: the match is ignored. */
export function untiedListedMatch(author, exemptList) {
	return exemptList.includes(author.login) && author.allTied !== true;
}

function escapeRegex(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether the author has posted the required sentence as a comment on this
 * pull request. The comment must come from the same account (matched by
 * numeric id), not from a bot, and carry the sentence on a line of its own.
 * @param {object} author - A commitIdentity() result.
 * @param {object[]} comments - Issue comments on the pull request.
 * @param {string} requiredText
 * @returns {boolean}
 */
export function hasPosted(author, comments, requiredText) {
	const line = new RegExp(`^\\s*${escapeRegex(requiredText)}\\s*$`, "m");
	return comments.some(
		(c) =>
			c?.user?.id != null &&
			String(c.user.id) === author.id &&
			c.user.type !== "Bot" &&
			!(c.body || "").includes(REQUEST_COMMENT_MARKER) &&
			line.test(c.body || "")
	);
}

/**
 * Decide the check for one pull request.
 * @param {object} args
 * @param {object[]} args.commits
 * @param {object[]} args.comments
 * @param {string[]} args.exemptList
 * @param {string} [args.openerLogin]
 * @param {string} [args.openerAssociation]
 * @param {string} args.requiredText
 * @returns {{ ok: boolean, rows: object[], missing: string[], unresolved: object[] }}
 */
export function evaluate({ commits, comments, exemptList, openerLogin, openerAssociation, requiredText }) {
	const { authors, unresolved } = collectAuthors(commits);
	const rows = [];
	const missing = [];
	for (const a of authors) {
		if (isExempt(a, { exemptList, openerLogin, openerAssociation })) {
			rows.push({ login: a.login, state: "exempt" });
		} else if (hasPosted(a, comments, requiredText)) {
			rows.push({ login: a.login, state: "posted" });
		} else {
			rows.push({ login: a.login, state: "missing", exemptIgnored: untiedListedMatch(a, exemptList) });
			missing.push(a.login);
		}
	}
	return { ok: missing.length === 0 && unresolved.length === 0, rows, missing, unresolved };
}

function describeUnresolved(u) {
	const who = [u.authorName, u.authorEmail && `<${u.authorEmail}>`].filter(Boolean).join(" ") || "unknown author";
	return `${who} (commit ${u.sha.slice(0, 7)})`;
}

/**
 * The failure text: a one-line `::error::` annotation and a job summary that
 * quotes the exact sentence and names who still has to post it.
 * @param {object} args
 * @param {{ missing: string[], unresolved: object[], rows: object[] }} args.result
 * @param {string} args.requiredText
 * @param {string} args.claVersion
 * @returns {{ annotation: string, summary: string }}
 */
export function failureText({ result, requiredText, claVersion }) {
	const names = [...result.missing.map((l) => `@${l}`), ...result.unresolved.map(describeUnresolved)];
	const annotation = `::error::CLA ${claVersion} signature required from ${names.join(", ")}. Post this exact sentence as a comment on this pull request: ${requiredText}`;
	const lines = [
		`## ❌ CLA signature check failed (${claVersion})`,
		"",
		"Each person listed below has to post this exact sentence as a comment on this pull request:",
		"",
		"```",
		requiredText,
		"```",
		"",
		"### Signature status",
		""
	];
	for (const r of result.rows) {
		const label =
			r.state === "missing"
				? `❌ signature required${r.exemptIgnored ? " (exempt_users match ignored: commit not verified for that account)" : ""}`
				: r.state === "posted"
					? "✅ posted the sentence"
					: "✅ exempt";
		lines.push(`- @${r.login}: ${label}`);
	}
	for (const u of result.unresolved) {
		lines.push(`- ${describeUnresolved(u)}: ❌ the commit author is not a GitHub account, so no one can post for it`);
	}
	lines.push(
		"",
		"A comment from a returning contributor is needed on each pull request; this check does not consult the signature ledger."
	);
	return { annotation, summary: lines.join("\n") };
}

/** The most commits GitHub lists for one pull request. */
export const COMMIT_LIST_LIMIT = 250;

/**
 * A reason the check can't trust a listing it fetched, or null. A partial
 * list could hide an author, so the check fails instead of judging it. For
 * comments only the rate limit and the page cap matter: a short list can only
 * drop signatures, and a deleted comment must not fail every re-run.
 * @param {string} label - "commits" or "comments".
 * @param {{ items: object[], rateLimitedOut?: boolean }} listing - A paginate() result.
 * @param {number} cap - The most items the fetch is allowed to collect.
 * @param {number} [commitCount] - For commits: the count the pull request payload reports.
 * @returns {string|null}
 */
export function listingProblem(label, listing, cap, commitCount) {
	if (listing.rateLimitedOut) {
		return `The ${label} listing stopped early because the API rate limit is nearly used up, so the check can't judge a partial list. Re-run it later.`;
	}
	if (
		label === "commits" &&
		Number.isInteger(commitCount) &&
		commitCount > COMMIT_LIST_LIMIT &&
		listing.items.length >= COMMIT_LIST_LIMIT
	) {
		return `GitHub lists at most ${COMMIT_LIST_LIMIT} commits for a pull request; this one has ${commitCount}, so the check can't verify every author.`;
	}
	if (listing.items.length >= cap) {
		return `The ${label} listing reached its limit of ${cap}, so it may be incomplete and the check can't judge it.`;
	}
	return null;
}
