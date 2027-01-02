// @Project: @cldmv/.github
// @Filename: /community/jobs/cla-check-fork/test.mjs
// @Date: 2026-12-07
// @Author: Shinrai
// @Last modified: 2026-12-07
// @Copyright: CLDMV

// @fileoverview Fixtures for the read-only CLA check on fork pull requests:
// the author set, an unresolved author, exemptions, signature matching and the
// failure text, plus a guard that the action only ever reads.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	collectAuthors,
	evaluate,
	failureText,
	hasPosted,
	listingProblem,
	isExempt,
	isForkPull,
	normalizeVersion,
	parseVersionFromCLAHeader,
	pullNumberFromRef,
	requiredTextFor
} from "./fork.mjs";

let failures = 0;
const eq = (name, actual, expected) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}\n     got: ${JSON.stringify(actual)}\n     want: ${JSON.stringify(expected)}`);
	}
};

const commit = (login, id, extra = {}) => ({
	sha: `sha-${login}-${id}`,
	author: { login, id, type: "User" },
	commit: { author: { name: login, email: `${login}@example.com` } },
	...extra
});
const unresolvedCommit = { sha: "abcdef0123", commit: { author: { name: "N N", email: "n@example.com" } } };
const say = (login, id, body, type = "User") => ({ user: { login, id, type }, body });

const SENTENCE = "I have read and I agree to the CLA v1.0";
const base = { exemptList: ["dependabot[bot]"], openerLogin: "outsider", openerAssociation: "NONE", requiredText: SENTENCE };

console.log("fork detection and versions:");
eq("a head in another repository is a fork", isForkPull({ head: { repo: { full_name: "fork/x" } } }, "org/x"), true);
eq("a head in this repository is not", isForkPull({ head: { repo: { full_name: "org/x" } } }, "org/x"), false);
eq("a deleted fork (no head repo) counts as a fork", isForkPull({ head: { repo: null } }, "org/x"), true);
eq("our repo name in another case is not a fork", isForkPull({ head: { repo: { full_name: "Org/X" } } }, "org/x"), false);
eq(
	"normalizeVersion trims to major.minor",
	[normalizeVersion("1.0"), normalizeVersion("v2.3.4"), normalizeVersion("3")],
	["v1.0", "v2.3", "v3.0"]
);
eq("a CLA header version is read", parseVersionFromCLAHeader("\n# Contributor License Agreement — v2.1\nbody"), "v2.1");
eq("a header with no version gives null", parseVersionFromCLAHeader("# Contributor License Agreement\n"), null);
eq("the sentence expands the version", requiredTextFor("I agree to ${cla_version}", "v1.0"), "I agree to v1.0");

console.log("author set:");
{
	const { authors, unresolved } = collectAuthors([commit("a", 1), commit("a", 1), commit("b", 2), unresolvedCommit]);
	eq(
		"authors are unique by login",
		authors.map((x) => x.login),
		["a", "b"]
	);
	eq(
		"a commit with no GitHub account is unresolved",
		unresolved.map((x) => x.sha),
		["abcdef0123"]
	);
}

console.log("exemptions:");
const author = (login, id, type = "User", allTied = true) => ({ login, id: String(id), type, allTied });
// A commit verified for its author account (committer account equals author account).
const tiedCommit = (login, id) =>
	commit(login, id, {
		committer: { login },
		commit: { author: { name: login, email: `${login}@example.com` }, verification: { verified: true } }
	});
eq("a listed login tied to its account is exempt", isExempt(author("dependabot[bot]", 5), base), true);
eq("a listed login whose commits are not tied is not exempt", isExempt(author("dependabot[bot]", 5, "User", false), base), false);
eq(
	"the opener exemption does not need a tie",
	isExempt(author("outsider", 7, "User", false), { ...base, openerAssociation: "MEMBER" }),
	true
);
eq("an untied opener without a member association is not exempt", isExempt(author("outsider", 7, "User", false), base), false);
eq("a Bot account is not exempt unless listed", isExempt(author("Copilot", 6, "Bot"), base), false);
eq("a Bot account in the exempt list is exempt", isExempt(author("Copilot", 6, "Bot"), { ...base, exemptList: ["Copilot"] }), true);
eq("the opener with a MEMBER association is exempt", isExempt(author("outsider", 7), { ...base, openerAssociation: "MEMBER" }), true);
eq("the opener with an OWNER association is exempt", isExempt(author("outsider", 7), { ...base, openerAssociation: "OWNER" }), true);
eq(
	"the opener with a COLLABORATOR association is not",
	isExempt(author("outsider", 7), { ...base, openerAssociation: "COLLABORATOR" }),
	false
);
eq(
	"another author is not exempt through the opener's association",
	isExempt(author("someone", 8), { ...base, openerAssociation: "MEMBER" }),
	false
);
eq("an author with a member-looking email is not exempt", isExempt(author("outsider", 7), base), false);

console.log("signature matching:");
eq("the exact sentence from the author passes", hasPosted(author("a", 1), [say("a", 1, SENTENCE)], SENTENCE), true);
eq(
	"the sentence on its own line among other text passes",
	hasPosted(author("a", 1), [say("a", 1, `Hi\n${SENTENCE}\nthanks`)], SENTENCE),
	true
);
eq("the sentence from another account does not", hasPosted(author("a", 1), [say("b", 2, SENTENCE)], SENTENCE), false);
eq("a renamed account still matches by id", hasPosted(author("old-name", 1), [say("new-name", 1, SENTENCE)], SENTENCE), true);
eq("a different sentence does not", hasPosted(author("a", 1), [say("a", 1, "I agree to the CLA v0.9")], SENTENCE), false);
eq("the sentence inside a longer line does not", hasPosted(author("a", 1), [say("a", 1, `${SENTENCE} maybe`)], SENTENCE), false);
eq("a bot comment quoting the sentence does not", hasPosted(author("a", 1), [say("a", 1, SENTENCE, "Bot")], SENTENCE), false);
eq(
	"the request comment's quote does not",
	hasPosted(author("a", 1), [say("a", 1, `<!-- cla-bot-request -->\n${SENTENCE}`)], SENTENCE),
	false
);

console.log("evaluation:");
{
	const r = evaluate({ ...base, commits: [commit("a", 1)], comments: [say("a", 1, SENTENCE)] });
	eq("a signed author passes", [r.ok, r.rows], [true, [{ login: "a", state: "posted" }]]);
}
{
	const r = evaluate({ ...base, commits: [commit("a", 1), commit("b", 2)], comments: [say("a", 1, SENTENCE)] });
	eq("an author with no comment fails and is named", [r.ok, r.missing], [false, ["b"]]);
}
{
	const r = evaluate({ ...base, commits: [commit("a", 1), unresolvedCommit], comments: [say("a", 1, SENTENCE)] });
	eq("an unresolved author fails the check", [r.ok, r.unresolved.length], [false, 1]);
}
{
	const r = evaluate({
		...base,
		commits: [tiedCommit("dependabot[bot]", 9), commit("outsider", 7)],
		comments: [],
		openerAssociation: "MEMBER"
	});
	eq("a tied listed bot and a member opener need no comment", [r.ok, r.rows.map((x) => x.state)], [true, ["exempt", "exempt"]]);
}
{
	// A contributor borrowing the bot's noreply address: the login matches, the commit isn't verified for that account.
	const r = evaluate({ ...base, commits: [commit("dependabot[bot]", 9)], comments: [] });
	eq("an untied listed match is not exempt and is named", [r.ok, r.missing], [false, ["dependabot[bot]"]]);
	const { summary } = failureText({ result: r, requiredText: SENTENCE, claVersion: "v1.0" });
	eq(
		"the summary says the exempt_users match was ignored",
		summary.includes("exempt_users match ignored: commit not verified for that account"),
		true
	);
}
{
	const r = evaluate({ ...base, commits: [tiedCommit("dependabot[bot]", 9), commit("dependabot[bot]", 9)], comments: [] });
	eq("one untied commit by a listed login voids the exemption", r.ok, false);
}
{
	const r = evaluate({ ...base, commits: [commit("dependabot[bot]", 9)], comments: [say("dependabot[bot]", 9, SENTENCE)] });
	eq("an untied listed login can still pass by posting the sentence", [r.ok, r.rows[0].state], [true, "posted"]);
}
{
	const r = evaluate({ ...base, commits: [commit("outsider", 7)], comments: [say("someone", 8, SENTENCE)] });
	eq("a comment from someone else does not cover the author", r.ok, false);
}

console.log("failure text:");
{
	const result = evaluate({ ...base, commits: [commit("a", 1), commit("b", 2), unresolvedCommit], comments: [say("a", 1, SENTENCE)] });
	const { annotation, summary } = failureText({ result, requiredText: SENTENCE, claVersion: "v1.0" });
	eq(
		"the annotation is an error naming the missing author and the sentence",
		annotation.startsWith("::error::") && annotation.includes("@b") && annotation.includes(SENTENCE),
		true
	);
	eq("the annotation names the unresolved commit", annotation.includes("N N <n@example.com> (commit abcdef0)"), true);
	eq("the summary quotes the sentence in a code block", summary.includes("```\n" + SENTENCE + "\n```"), true);
	eq(
		"the summary marks who posted and who did not",
		summary.includes("- @a: ✅ posted the sentence") && summary.includes("- @b: ❌ signature required"),
		true
	);
}

console.log("partial listings:");
eq("a complete listing is fine", listingProblem("commits", { items: [1, 2, 3] }, 1000, 3), null);
eq("comments need no count", listingProblem("comments", { items: [1] }, 1000), null);
eq("a short comments listing is not a problem", listingProblem("comments", { items: [1, 2] }, 1000, 5), null);
eq("a rate-limited listing fails", /rate limit/.test(listingProblem("commits", { items: [1], rateLimitedOut: true }, 1000)), true);
eq(
	"a rate-limited comments listing fails",
	/rate limit/.test(listingProblem("comments", { items: [1], rateLimitedOut: true }, 1000)),
	true
);
eq("a listing that hit its cap fails", /limit of 3/.test(listingProblem("comments", { items: [1, 2, 3] }, 3)), true);
eq(
	"fewer commits than reported, under the GitHub limit, is not judged by count",
	listingProblem("commits", { items: [1, 2] }, 1000, 5),
	null
);
{
	const items = Array.from({ length: 250 }, (_, i) => i);
	const problem = listingProblem("commits", { items }, 1000, 300);
	eq(
		"a pull request over GitHub's 250 commit limit fails",
		problem,
		"GitHub lists at most 250 commits for a pull request; this one has 300, so the check can't verify every author."
	);
	eq("exactly 250 commits is fine", listingProblem("commits", { items }, 1000, 250), null);
}

console.log("pull request number:");
eq("a merge ref gives its number", pullNumberFromRef("refs/pull/42/merge"), 42);
eq("a head ref is refused", pullNumberFromRef("refs/pull/42/head"), null);
eq("a branch ref is refused", pullNumberFromRef("refs/heads/main"), null);
eq("a missing ref is refused", pullNumberFromRef(undefined), null);
eq("a zero number is refused", pullNumberFromRef("refs/pull/0/merge"), null);
eq("trailing text is refused", pullNumberFromRef("refs/pull/42/merge/x"), null);

console.log("read-only guard:");
{
	const dir = path.dirname(fileURLToPath(import.meta.url));
	const source = fs.readFileSync(path.join(dir, "action.mjs"), "utf8");
	eq("action.mjs makes no write request", /"(POST|PUT|PATCH|DELETE)"/.test(source), false);
	eq("action.mjs never posts a status", /\/statuses\//.test(source), false);
	eq("action.mjs builds API paths from the ref, not the event payload", /\$\{pr\.number\}\/(commits|comments)/.test(source), false);
	eq("action.mjs fails on a partial listing before evaluating", source.indexOf("listingProblem(") < source.indexOf("evaluate({"), true);
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("cla-check-fork: all checks passed");
