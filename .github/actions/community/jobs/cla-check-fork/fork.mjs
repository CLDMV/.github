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

import { commitIdentity } from "../cla-check/identity.mjs";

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
	return pr?.head?.repo?.full_name !== repository;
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
			if (!byLogin.has(identity.login)) byLogin.set(identity.login, identity);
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
 * type nor a commit email counts, so bots belong in `exempt_users`. The list is
 * matched against the commit's author login, which GitHub resolves from the
 * commit's author email.
 * @param {object} author - A commitIdentity() result.
 * @param {object} ctx
 * @param {string[]} ctx.exemptList
 * @param {string} [ctx.openerLogin]
 * @param {string} [ctx.openerAssociation]
 * @returns {boolean}
 */
export function isExempt(author, { exemptList, openerLogin = "", openerAssociation = "" }) {
	if (exemptList.includes(author.login)) return true;
	return author.login === openerLogin && EXEMPT_ASSOCIATIONS.has(openerAssociation);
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
			rows.push({ login: a.login, state: "missing" });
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
		const label = r.state === "missing" ? "❌ signature required" : r.state === "posted" ? "✅ posted the sentence" : "✅ exempt";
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

/**
 * A reason the check can't trust a listing it fetched, or null. A partial list
 * of commits or comments could hide an author or a signature, so the check
 * fails instead of judging it.
 * @param {string} label - "commits" or "comments".
 * @param {{ items: object[], rateLimitedOut?: boolean }} listing - A paginate() result.
 * @param {number|undefined} expected - The count the pull request payload reports, when it has one.
 * @param {number} cap - The most items the fetch is allowed to collect.
 * @returns {string|null}
 */
export function listingProblem(label, listing, expected, cap) {
	if (listing.rateLimitedOut) {
		return `The ${label} listing stopped early because the API rate limit is nearly used up, so the check can't judge a partial list. Re-run it later.`;
	}
	if (Number.isInteger(expected) && listing.items.length < expected) {
		return `The ${label} listing returned ${listing.items.length} of the ${expected} the pull request has, so the check can't judge a partial list.`;
	}
	if (listing.items.length >= cap) {
		return `The ${label} listing reached its limit of ${cap}, so it may be incomplete and the check can't judge it.`;
	}
	return null;
}
