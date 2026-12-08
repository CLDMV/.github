// @Project: @cldmv/.github
// @Filename: /community/jobs/cla-check/identity.test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview Fixtures for the CLA identity decisions. The pulls-commits
// entries carry no author_association and their verification object has no
// signer, so membership comes from the pull request opener's association for
// the opener's own commits, or from the org-members check behind a verified
// signature that ties the commit to its author account (committer account ===
// author account). A commit whose author cannot be resolved to an account is
// unsigned; its author name/email come from the commit object for the comment.

import { commitIdentity, memberExempt, tiedToAccount, MEMBER_ASSOCIATIONS } from "./identity.mjs";

let failures = 0;
const eq = (name, actual, expected) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}\n     got: ${JSON.stringify(actual)}\n     want: ${JSON.stringify(expected)}`);
	}
};

const OPEN = { openerLogin: "cldmv-bot[bot]", openerAssociation: "NONE", isMember: (login) => login === "maintainer" };

console.log("fixtures:");

// 1. Unresolved author → counts as unsigned; the comment gets the commit's
//    own name/email.
eq(
	"a commit with no GitHub-resolved author is not exempt",
	await memberExempt(
		commitIdentity({ sha: "abc", commit: { author: { name: "N N", email: "n@example.com" }, verification: { verified: false } } }),
		OPEN
	),
	false
);
eq(
	"an unresolved commit carries the commit object's name and email for the comment",
	(() => {
		const e = commitIdentity({ sha: "abc123", commit: { author: { name: "N N", email: "n@example.com" } } });
		return [e.authorName, e.authorEmail, e.sha];
	})(),
	["N N", "n@example.com", "abc123"]
);

// 2. Unsigned commit with a member's email: GitHub attributes the commit to
//    the member account, but without a verified tie the membership call never
//    runs → not exempt.
eq(
	"an unsigned commit attributed to a member is not exempt (email alone does not vouch)",
	await memberExempt(
		commitIdentity({
			sha: "def",
			author: { login: "maintainer", id: 7, type: "User" },
			committer: { login: "maintainer" },
			commit: { verification: { verified: false } }
		}),
		OPEN
	),
	false
);

// 3. Maintainer verified commit on a bot-opened PR: verified signature, the
//    committer account equals the author account, org-members confirms → exempt.
eq(
	"a verified commit tied to a member account is exempt on a bot-opened PR (all commits of the login tied)",
	await memberExempt(
		{
			...commitIdentity({
				sha: "jkl",
				author: { login: "maintainer", id: 7, type: "User" },
				committer: { login: "maintainer" },
				commit: { verification: { verified: true, reason: "valid" } }
			}),
			allTied: true
		},
		OPEN
	),
	true
);
eq(
	"a verified commit tied to an account that is not a member is not exempt",
	await memberExempt(
		commitIdentity({
			sha: "mno",
			author: { login: "outsider", id: 9, type: "User" },
			committer: { login: "outsider" },
			commit: { verification: { verified: true, reason: "valid" } }
		}),
		OPEN
	),
	false
);

// 4. Verified commit whose committer differs from the author → no tie, not exempt.
eq(
	"a verified commit whose committer account differs from the author is not exempt",
	await memberExempt(
		commitIdentity({
			sha: "pqr",
			author: { login: "maintainer", id: 7, type: "User" },
			committer: { login: "web-flow" },
			commit: { verification: { verified: true, reason: "valid" } }
		}),
		OPEN
	),
	false
);
eq(
	"a web-flow committer is never tied to the author account",
	tiedToAccount(
		commitIdentity({
			sha: "pqr",
			author: { login: "maintainer", id: 7, type: "User" },
			committer: { login: "web-flow" },
			commit: { verification: { verified: true, reason: "valid" } }
		})
	),
	false
);

// 5. Opener path: the opener's own commits in a member PR are exempt.
eq(
	"the opener's own commits in a MEMBER PR are exempt",
	await memberExempt(
		commitIdentity({
			sha: "stu",
			author: { login: "maintainer", id: 7, type: "User" },
			committer: { login: "maintainer" },
			commit: { verification: { verified: false } }
		}),
		{ openerLogin: "maintainer", openerAssociation: "MEMBER" }
	),
	true
);
eq(
	"a different account's commit in the opener's member PR is not exempt",
	await memberExempt(
		commitIdentity({
			sha: "vwx",
			author: { login: "other", id: 10, type: "User" },
			committer: { login: "other" },
			commit: { verification: { verified: false } }
		}),
		{ openerLogin: "maintainer", openerAssociation: "MEMBER" }
	),
	false
);
eq(
	"the opener's commits in a CONTRIBUTOR PR are not exempt",
	await memberExempt(
		commitIdentity({
			sha: "yza",
			author: { login: "contributor", id: 9, type: "User" },
			committer: { login: "contributor" },
			commit: { verification: { verified: false } }
		}),
		{ openerLogin: "contributor", openerAssociation: "CONTRIBUTOR" }
	),
	false
);

// 5b. The tie is per commit; an author is exempt through it only when EVERY
//     commit attributed to the login is tied — in either order.
eq(
	"one tied plus one untied commit for the same login is not exempt via the tie (tied first — the fold's AND result)",
	await memberExempt(
		{
			...commitIdentity({
				sha: "t1",
				author: { login: "maintainer", id: 7, type: "User" },
				committer: { login: "maintainer" },
				commit: { verification: { verified: true, reason: "valid" } }
			}),
			allTied: [true, false].reduce((a, b) => a && b, true)
		},
		OPEN
	),
	false
);
eq(
	"one tied plus one untied commit for the same login is not exempt via the tie (untied first — the fold's AND result)",
	await memberExempt(
		{
			...commitIdentity({
				sha: "t2",
				author: { login: "maintainer", id: 7, type: "User" },
				committer: { login: "maintainer" },
				commit: { verification: { verified: true, reason: "valid" } }
			}),
			allTied: [false, true].reduce((a, b) => a && b, true)
		},
		OPEN
	),
	false
);
eq(
	"all commits tied for the login keeps the exemption",
	await memberExempt(
		{
			...commitIdentity({
				sha: "t3",
				author: { login: "maintainer", id: 7, type: "User" },
				committer: { login: "maintainer" },
				commit: { verification: { verified: true, reason: "valid" } }
			}),
			allTied: true
		},
		OPEN
	),
	true
);

// 6. Bots stay exempt through the existing check (type + login list) — the
//    identity module hands over the type untouched.
eq(
	"bot commits keep their Bot type for the existing exemption",
	commitIdentity({ sha: "bcd", author: { login: "dependabot[bot]", id: 49699333, type: "Bot" }, committer: { login: "dependabot[bot]" } })
		.type,
	"Bot"
);
eq("the member association set is exactly the three GitHub-verified values", [...MEMBER_ASSOCIATIONS].sort(), [
	"COLLABORATOR",
	"MEMBER",
	"OWNER"
]);

// 7. GitHub-made merge commits (committer web-flow, two parents, signed by
//    GitHub) carry the merging account as author: tied, so a maintainer's
//    merges on a bot-opened release PR are exempt.
const webFlowMerge = (extra = {}) =>
	commitIdentity({
		sha: "mrg",
		author: { login: "maintainer", id: 7, type: "User" },
		committer: { login: "web-flow" },
		parents: [{ sha: "p1" }, { sha: "p2" }],
		commit: { verification: { verified: true, reason: "valid" } },
		...extra
	});
eq("a verified web-flow merge commit is tied to its author account", tiedToAccount(webFlowMerge()), true);
eq(
	"an unverified web-flow merge commit is not tied",
	tiedToAccount(webFlowMerge({ commit: { verification: { verified: false } } })),
	false
);
eq("a single-parent web-flow commit (squash or rebase) is not tied", tiedToAccount(webFlowMerge({ parents: [{ sha: "p1" }] })), false);
eq(
	"a two-parent merge committed by another account is not tied",
	tiedToAccount(webFlowMerge({ committer: { login: "someone-else" } })),
	false
);
eq("a web-flow merge with no resolved author is not tied", tiedToAccount(webFlowMerge({ author: null })), false);
eq("a member's web-flow merges on a bot-opened PR are exempt", await memberExempt({ ...webFlowMerge(), allTied: true }, OPEN), true);
eq(
	"a non-member's web-flow merges are not exempt",
	await memberExempt({ ...webFlowMerge({ author: { login: "outsider", id: 9, type: "User" } }), allTied: true }, OPEN),
	false
);

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("cla-check identity: all checks passed");
