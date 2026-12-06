/**
 * @fileoverview Tests for the shared approve/auto-merge flow with a stubbed
 * fetch: the approval is pinned to the exact head (commit_id), a failing
 * commit gate approves nothing (auto-merge off, one gate comment, no review),
 * and the gate comment refreshes instead of stacking. Run: `node test.mjs`.
 * @module @cldmv/.github.github.api._api.auto-merge.test
 */

import { approveAndEnableAutoMerge, enforceCommitGate, postOrUpdateCommitGateComment, protectDependabotPR } from "./auto-merge.mjs";
import { COMMIT_GATE_SENTINEL } from "../../jobs/dependabot-auto-merge/_impl.mjs";

let failures = 0;
function eq(actual, expected, label) {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (ok) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}`);
		console.error(`     expected: ${JSON.stringify(expected)}`);
		console.error(`     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

const OWNER = "o";
const REPO = "r";
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const NODE_ID = "PR_1";

const depCommit = (sha, author = "dependabot[bot]", committer = "web-flow", verified = true) => ({
	sha,
	author: author ? { login: author } : null,
	committer: committer ? { login: committer } : null,
	commit: { verification: { verified } }
});

const rules = [
	{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } },
	{ type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } }
];

/** Record every request; answer from a per-test responder. */
let calls = [];
let respond = () => {
	throw new Error("no responder configured");
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
	const method = init.method || "GET";
	const body = init.body ? JSON.parse(init.body) : null;
	calls.push({ method, url: String(url), body });
	return respond({ method, url: String(url), body });
};
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

try {
	console.log("approveAndEnableAutoMerge pins the approval to the head:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.endsWith("/rules/branches/next")) return json(200, rules);
		if (method === "GET" && url.endsWith("/branches/next/protection")) return json(404, { message: "Not Found" });
		if (method === "POST" && url.endsWith("/pulls/1/reviews")) return json(200, { id: 1 });
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "x" } } } } });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const result = await approveAndEnableAutoMerge({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prTitle: "Bump x from 1.0.0 to 1.1.0",
		prNodeId: NODE_ID,
		headSha: SHA,
		commitId: SHA,
		baseRef: "next"
	});
	eq(result.outcome, "auto-merge-enabled", "approval + auto-merge succeeded");
	const review = calls.find((c) => c.url.endsWith("/pulls/1/reviews"));
	eq(review?.body?.commit_id, SHA, "the approval carries the exact head as commit_id");
	eq(review?.body?.event, "APPROVE", "the review is an approval");

	console.log("enforceCommitGate, failing check:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) {
			return json(200, [depCommit(SHA), depCommit(OTHER_SHA, "someone-else")]);
		}
		if (method === "GET" && url.endsWith("/pulls/1")) return json(200, { number: 1, head: { sha: OTHER_SHA }, node_id: NODE_ID });
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
		if (method === "GET" && url.includes("/issues/1/comments")) return json(200, []);
		if (method === "POST" && url.includes("/issues/1/comments")) return json(201, { id: 9 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const failed = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(failed.ok, false, "the gate fails on a foreign-author commit");
	eq(
		failed.failures,
		[{ sha: OTHER_SHA.slice(0, 7), reason: "author someone-else is not an allowed bot account" }],
		"the failure names the SHA and reason"
	);
	eq(
		calls.some((c) => c.url.endsWith("/pulls/1/reviews")),
		false,
		"no approval was posted"
	);
	eq(
		calls.some((c) => c.url === "https://api.github.com/graphql" && c.body?.query?.includes("disablePullRequestAutoMerge")),
		true,
		"auto-merge was turned off"
	);
	const gateComment = calls.find((c) => c.method === "POST" && c.url.includes("/issues/1/comments"));
	eq(
		Boolean(
			gateComment && gateComment.body?.body?.includes(COMMIT_GATE_SENTINEL) && gateComment.body?.body?.includes(OTHER_SHA.slice(0, 7))
		),
		true,
		"one gate comment names the failing commit"
	);

	console.log("enforceCommitGate, head moved between listing and read:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1")) return json(200, { number: 1, head: { sha: OTHER_SHA }, node_id: NODE_ID });
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
		if (method === "GET" && url.includes("/issues/1/comments")) return json(200, []);
		throw new Error(`unexpected ${method} ${url}`);
	};
	const moved = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(moved.ok, false, "a head that no longer matches the last listed commit fails the gate");
	eq(moved.moved, true, "…as a moved-head skip, not a check failure");
	eq(
		calls.some((c) => c.url === "https://api.github.com/graphql"),
		false,
		"auto-merge is NOT turned off for a moved head"
	);
	eq(
		calls.some((c) => c.method === "POST" && c.url.includes("/issues/1/comments")),
		false,
		"no gate comment for a moved head"
	);

	console.log("enforceCommitGate, rate-limited partial listing:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) {
			// A full page with the rate-limit floor hit: paginate aborts with a
			// PARTIAL listing.
			return new Response(JSON.stringify(Array.from({ length: 100 }, (_, i) => depCommit((i % 16).toString(16).repeat(40)))), {
				status: 200,
				headers: { "content-type": "application/json", "x-ratelimit-remaining": "5" }
			});
		}
		if (method === "GET" && url.endsWith("/pulls/1")) return json(200, { number: 1, head: { sha: SHA }, node_id: NODE_ID });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const limited = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(limited.ok, false, "a rate-limited partial listing never passes the gate");
	eq(limited.rateLimited, true, "…reported as rate-limited");
	eq(limited.commits, undefined, "…and carries no commit set to act on");

	console.log("enforceCommitGate, passing check (commits and pushes all from the bot):");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=")) {
			return json(200, [
				{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" }, after: SHA },
				{ activity_type: "force_push", actor: { login: "DEPENDABOT[BOT]" }, after: SHA }
			]);
		}
		throw new Error(`unexpected ${method} ${url}`);
	};
	const passed = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(passed.ok, true, "the gate passes when commits AND pushes come from the bot");
	eq(passed.headSha, SHA, "…and returns the live head the caller must approve");
	eq(passed.commits?.length, 1, "…and carries the checked commits for callers that act on them");
	eq(
		calls.some((c) => c.url.endsWith("/pulls/1/reviews")),
		false,
		"the gate itself posts no approval"
	);
	eq(
		calls.some((c) => c.method === "GET" && c.url.includes("/activity?ref=refs%2Fheads%2Fdependabot%2Fx")),
		true,
		"the push-activity feed was queried for the head branch"
	);

	console.log("enforceCommitGate, a push from someone else's account:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=")) {
			return json(200, [{ activity_type: "push", actor: { login: "someone-else" }, after: SHA }]);
		}
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
		if (method === "GET" && url.includes("/issues/1/comments")) return json(200, []);
		if (method === "POST" && url.includes("/issues/1/comments")) return json(201, { id: 9 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const pushed = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(pushed.ok, false, "a push by a foreign account fails the gate");
	eq(pushed.failures, [{ sha: SHA.slice(0, 7), reason: "pushed by someone-else" }], "the failure names who pushed");

	console.log("enforceCommitGate, rate-limited push-activity listing:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=")) {
			// A full page with the rate-limit floor hit: paginate aborts with a
			// PARTIAL listing.
			return new Response(
				JSON.stringify(
					Array.from({ length: 100 }, (_, i) => ({
						activity_type: "push",
						actor: { login: "dependabot[bot]" },
						after: (i % 16).toString(16).repeat(40)
					}))
				),
				{
					status: 200,
					headers: { "content-type": "application/json", "x-ratelimit-remaining": "5" }
				}
			);
		}
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const activityLimited = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(activityLimited.ok, false, "a rate-limited activity listing never passes the gate");
	eq(activityLimited.incomplete, true, "…reported as incomplete");
	eq(
		calls.some((c) => c.url === "https://api.github.com/graphql" && c.body?.query?.includes("disablePullRequestAutoMerge")),
		true,
		"auto-merge is turned off on the incomplete result"
	);

	console.log("the gate comment refreshes instead of stacking:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/issues/1/comments")) {
			return json(200, [
				{
					id: 7,
					user: { type: "Bot", login: "cldmv-bot[bot]" },
					performed_via_github_app: { slug: "cldmv-bot" },
					body: `${COMMIT_GATE_SENTINEL}\nold body`
				}
			]);
		}
		if (method === "PATCH" && url.includes("/issues/comments/7")) return json(200, { id: 7 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	await postOrUpdateCommitGateComment({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		failures: [{ sha: "abc1234", reason: "unverified" }],
		allowedLogins: ["dependabot[bot]"]
	});
	eq(
		calls.some((c) => c.method === "POST"),
		false,
		"no second comment was posted"
	);
	const patch = calls.find((c) => c.method === "PATCH" && c.url.includes("/issues/comments/7"));
	eq(Boolean(patch?.body?.body?.includes("abc1234")), true, "the existing comment was refreshed with the new failures");

	console.log("a user quoting the sentinel is not treated as the bot's comment:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/issues/1/comments")) {
			return json(200, [{ id: 30, user: { type: "User" }, body: `${COMMIT_GATE_SENTINEL}\nlook at this` }]);
		}
		if (method === "POST" && url.includes("/issues/1/comments")) return json(201, { id: 31 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	await postOrUpdateCommitGateComment({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		failures: [{ sha: "abc1234", reason: "unverified" }],
		allowedLogins: ["dependabot[bot]"]
	});
	eq(
		calls.some((c) => c.method === "POST" && c.url.includes("/issues/1/comments")),
		true,
		"a fresh comment is posted instead of rewriting the user's"
	);

	console.log("the enablement mutation pins the expected head OID:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.endsWith("/rules/branches/next")) return json(200, rules);
		if (method === "GET" && url.endsWith("/branches/next/protection")) return json(404, { message: "Not Found" });
		if (method === "POST" && url.endsWith("/pulls/1/reviews")) return json(200, { id: 1 });
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "x" } } } } });
		throw new Error(`unexpected ${method} ${url}`);
	};
	await approveAndEnableAutoMerge({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prTitle: "Bump x from 1.0.0 to 1.1.0",
		prNodeId: NODE_ID,
		headSha: SHA,
		commitId: SHA,
		baseRef: "next"
	});
	const enable = calls.find((c) => c.url === "https://api.github.com/graphql");
	eq(enable?.body?.variables?.headOid, SHA, "the enablement mutation pins the expected head OID");

	console.log("the protection flow turns auto-merge off and dismisses the bot's approval:");
	calls = [];
	respond = ({ method, url }) => {
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
		if (method === "GET" && url.includes("/pulls/1/reviews")) {
			return json(200, [
				{ id: 71, state: "APPROVED", user: { type: "Bot", login: "cldmv-bot[bot]" } },
				{ id: 72, state: "APPROVED", user: { type: "User", login: "a-human" } },
				{ id: 73, state: "COMMENTED", user: { type: "Bot", login: "cldmv-bot[bot]" } }
			]);
		}
		if (method === "PUT" && url.endsWith("/pulls/1/reviews/71/dismissals")) return json(200, { id: 71 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	await protectDependabotPR({ token: "t", owner: OWNER, repo: REPO, prNumber: 1, prNodeId: NODE_ID });
	eq(
		calls.some((c) => c.url === "https://api.github.com/graphql" && c.body?.query?.includes("disablePullRequestAutoMerge")),
		true,
		"auto-merge was turned off"
	);
	eq(
		calls.filter((c) => c.method === "PUT" && c.url.includes("/pulls/1/reviews/")).map((c) => c.url.split("/reviews/")[1].split("/")[0]),
		["71"],
		"only the bot's own approval was dismissed"
	);
	eq(
		calls.some((c) => c.method === "POST" && c.url.endsWith("/reviews")),
		false,
		"the protection flow posts no approval"
	);
	console.log("B3: an activity feed that does not cover the head is retried, then incomplete:");
	calls = [];
	const sleeps = [];
	const gateResponder =
		(entriesFor) =>
		({ method, url }) => {
			if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
			if (method === "GET" && url.endsWith("/pulls/1"))
				return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
			if (method === "GET" && url.includes("/activity?ref=")) return json(200, entriesFor());
			if (url === "https://api.github.com/graphql")
				return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
			throw new Error(`unexpected ${method} ${url}`);
		};
	respond = gateResponder(() => []);
	const lagging = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"],
		sleep: async (ms) => sleeps.push(ms)
	});
	eq(lagging.ok, false, "a feed that never covers the head is not a pass");
	eq(lagging.incomplete, true, "…reported as incomplete");
	eq(sleeps, [5000, 10000, 20000], "…after the three backoff waits");
	eq(
		calls.some((c) => c.url === "https://api.github.com/graphql" && c.body?.query?.includes("disablePullRequestAutoMerge")),
		true,
		"auto-merge is turned off on an incomplete check"
	);
	eq(
		calls.some((c) => c.method === "POST" && c.url.includes("/issues/1/comments")),
		false,
		"an incomplete check posts no comment"
	);

	console.log("B3: a lagging feed that catches up passes:");
	calls = [];
	let fetched = 0;
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=")) {
			fetched++;
			return json(200, fetched === 1 ? [] : [{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: SHA }]);
		}
		throw new Error(`unexpected ${method} ${url}`);
	};
	const caughtUp = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"],
		sleep: async (ms) => sleeps.push(ms)
	});
	eq(caughtUp.ok, true, "a lagging feed that catches up passes");
	eq(fetched, 2, "…after one retry");
	eq(sleeps[sleeps.length - 1], 5000, "…with the first backoff wait");

	console.log("B5: the feed's newest push not landing on the head is an incomplete result:");
	calls = [];
	const headSleeps = [];
	const OLD_SHA = "7".repeat(40);
	const NEW_HEAD = "e".repeat(40);
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(NEW_HEAD)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: NEW_HEAD, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=")) {
			return json(200, [
				{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: OLD_SHA },
				{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" } }
			]);
		}
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const staleFeed = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"],
		sleep: async (ms) => headSleeps.push(ms)
	});
	eq(staleFeed.ok, false, "a feed whose newest push is an older commit never passes");
	eq(staleFeed.incomplete, true, "…reported as incomplete");
	eq(headSleeps, [5000, 10000, 20000], "…after the three backoff waits");
	eq(
		calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls/1/reviews")),
		false,
		"no approval was posted"
	);
	eq(
		calls.some((c) => c.url === "https://api.github.com/graphql" && c.body?.query?.includes("disablePullRequestAutoMerge")),
		true,
		"auto-merge is turned off"
	);
	eq(
		calls.some((c) => c.method === "POST" && c.url.includes("/issues/1/comments")),
		false,
		"no gate comment"
	);

	console.log("I5: pushes on an older same-named branch don't block:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=")) {
			return json(200, [
				{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: SHA },
				{ activity_type: "branch_creation", actor: { login: "dependabot[bot]" }, after: SHA },
				{ activity_type: "push", actor: { login: "someone-else" }, after: "9".repeat(40) }
			]);
		}
		throw new Error(`unexpected ${method} ${url}`);
	};
	const lifetime = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(lifetime.ok, true, "only the current branch's lifetime is checked");

	console.log("B4: the activity feed follows Link-header cursors:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=") && !url.includes("cursor=2")) {
			// Page 1 holds the newest entries: the head push itself.
			return new Response(JSON.stringify([{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: SHA }]), {
				status: 200,
				headers: {
					"content-type": "application/json",
					link: `<https://api.github.com/repos/${OWNER}/${REPO}/activity?ref=refs%2Fheads%2Fdependabot%2Fx&cursor=2>; rel="next"`
				}
			});
		}
		if (method === "GET" && url.includes("/activity?ref=")) {
			return json(200, [{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: "8".repeat(40) }]);
		}
		throw new Error(`unexpected ${method} ${url}`);
	};
	const paged = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(paged.ok, true, "the cursor walk reaches the head entry on the second page");
	eq(
		calls.some((c) => c.url.includes("/activity?ref=refs%2Fheads%2Fdependabot%2Fx&cursor=2")),
		true,
		"the next-page URL was followed"
	);

	console.log("B4: a Link walk that never ends is an incomplete result:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=")) {
			return new Response(JSON.stringify([{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: SHA }]), {
				status: 200,
				headers: {
					"content-type": "application/json",
					link: `<https://api.github.com/repos/${OWNER}/${REPO}/activity?ref=refs%2Fheads%2Fdependabot%2Fx&page=${Math.random()}>; rel="next"`
				}
			});
		}
		throw new Error(`unexpected ${method} ${url}`);
	};
	const capped = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(capped.ok, false, "a capped Link walk never passes");
	eq(capped.incomplete, true, "…reported as incomplete");

	console.log("I7: auto-merge requires dismiss-stale-reviews on the base:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.endsWith("/rules/branches/next")) {
			return json(200, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } }]);
		}
		if (method === "GET" && url.endsWith("/branches/next/protection")) return json(404, { message: "Not Found" });
		if (method === "POST" && url.endsWith("/pulls/1/reviews")) return json(200, { id: 1 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	let dismissError = "";
	try {
		await approveAndEnableAutoMerge({
			token: "t",
			owner: OWNER,
			repo: REPO,
			prNumber: 1,
			prTitle: "Bump x from 1.0.0 to 1.1.0",
			prNodeId: NODE_ID,
			headSha: SHA,
			commitId: SHA,
			baseRef: "next"
		});
	} catch (error) {
		dismissError = error.message;
	}
	eq(dismissError.includes("does not dismiss stale reviews on push"), true, "the refusal names the missing guarantee");
	eq(
		calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls/1/reviews")),
		false,
		"nothing was approved"
	);

	console.log("N10: classic branch protection can satisfy dismiss-stale too:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.endsWith("/rules/branches/next")) {
			return json(200, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } }]);
		}
		if (method === "GET" && url.endsWith("/branches/next/protection")) {
			return json(200, { required_pull_request_reviews: { dismiss_stale_reviews: true } });
		}
		if (method === "POST" && url.endsWith("/pulls/1/reviews")) return json(200, { id: 1 });
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "x" } } } } });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const classic = await approveAndEnableAutoMerge({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prTitle: "Bump x from 1.0.0 to 1.1.0",
		prNodeId: NODE_ID,
		headSha: SHA,
		commitId: SHA,
		baseRef: "next"
	});
	eq(classic.outcome, "auto-merge-enabled", "classic protection's dismiss-stale satisfies the check");
	eq(
		calls.some((c) => c.method === "GET" && c.url.endsWith("/branches/next/protection")),
		true,
		"the classic protection endpoint was queried"
	);

	console.log("N10: neither source dismissing fails closed:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.endsWith("/rules/branches/next")) {
			return json(200, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } }]);
		}
		if (method === "GET" && url.endsWith("/branches/next/protection")) {
			return json(200, { required_pull_request_reviews: { dismiss_stale_reviews: false } });
		}
		if (method === "POST" && url.endsWith("/pulls/1/reviews")) return json(200, { id: 1 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	let neitherError = "";
	try {
		await approveAndEnableAutoMerge({
			token: "t",
			owner: OWNER,
			repo: REPO,
			prNumber: 1,
			prTitle: "Bump x from 1.0.0 to 1.1.0",
			prNodeId: NODE_ID,
			headSha: SHA,
			commitId: SHA,
			baseRef: "next"
		});
	} catch (error) {
		neitherError = error.message;
	}
	eq(neitherError.includes("neither its ruleset nor classic branch protection"), true, "the refusal names both sources");
	eq(
		calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls/1/reviews")),
		false,
		"nothing was approved"
	);

	console.log("N10: rulesets covering dismiss-stale skip the classic read entirely:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.endsWith("/rules/branches/next")) return json(200, rules);
		if (method === "GET" && url.endsWith("/branches/next/protection")) return json(403, { message: "Forbidden" });
		if (method === "POST" && url.endsWith("/pulls/1/reviews")) return json(200, { id: 1 });
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "x" } } } } });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const rulesetCovered = await approveAndEnableAutoMerge({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prTitle: "Bump x from 1.0.0 to 1.1.0",
		prNodeId: NODE_ID,
		headSha: SHA,
		commitId: SHA,
		baseRef: "next"
	});
	eq(rulesetCovered.outcome, "auto-merge-enabled", "a ruleset-covered branch proceeds despite the classic endpoint being unreadable");
	eq(
		calls.some((c) => c.method === "GET" && c.url.endsWith("/branches/next/protection")),
		false,
		"the classic protection endpoint was never called"
	);

	console.log("N10: a classic-protection read failure fails closed:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.endsWith("/rules/branches/next")) {
			return json(200, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } }]);
		}
		if (method === "GET" && url.endsWith("/branches/next/protection")) return json(403, { message: "Forbidden" });
		throw new Error(`unexpected ${method} ${url}`);
	};
	let classicError = "";
	try {
		await approveAndEnableAutoMerge({
			token: "t",
			owner: OWNER,
			repo: REPO,
			prNumber: 1,
			prTitle: "Bump x from 1.0.0 to 1.1.0",
			prNodeId: NODE_ID,
			headSha: SHA,
			commitId: SHA,
			baseRef: "next"
		});
	} catch (error) {
		classicError = error.message;
	}
	eq(classicError.includes("the dismiss-stale-reviews state is unknown"), true, "an unreadable protection state fails closed");
	eq(
		calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls/1/reviews")),
		false,
		"nothing was approved"
	);

	console.log("N9: a 250-commit listing is too many to check:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) {
			return json(
				200,
				Array.from({ length: 250 }, (_, i) => depCommit((i % 16).toString(16).repeat(40)))
			);
		}
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const tooMany = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(tooMany.ok, false, "a 250-commit listing never passes");
	eq(tooMany.tooMany, true, "…reported as too many to check");
	eq(
		calls.some((c) => c.method === "POST"),
		false,
		"nothing was posted"
	);

	console.log("N6: the comment lookup matches only the bot's own login:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/issues/1/comments")) {
			return json(200, [
				{
					id: 7,
					user: { type: "Bot", login: "other-bot[bot]" },
					performed_via_github_app: { id: 999 },
					body: `${COMMIT_GATE_SENTINEL}\nother app`
				},
				{
					id: 8,
					user: { type: "Bot", login: "cldmv-bot[bot]" },
					performed_via_github_app: { id: 123 },
					body: `${COMMIT_GATE_SENTINEL}\nours`
				}
			]);
		}
		if (method === "PATCH" && url.includes("/issues/comments/8")) return json(200, { id: 8 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	await postOrUpdateCommitGateComment({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		failures: [{ sha: "abc1234", reason: "unverified" }],
		allowedLogins: ["dependabot[bot]"],
		botLogin: "cldmv-bot[bot]"
	});
	eq(
		calls.some((c) => c.method === "PATCH" && c.url.includes("/issues/comments/8")),
		true,
		"the bot's own comment was refreshed"
	);
	eq(
		calls.some((c) => c.method === "PATCH" && c.url.includes("/issues/comments/7")),
		false,
		"another app's comment was left alone"
	);

	console.log("N7: an existing approval of the current head is not duplicated:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.endsWith("/rules/branches/next")) return json(200, rules);
		if (method === "GET" && url.endsWith("/branches/next/protection")) return json(404, { message: "Not Found" });
		if (method === "GET" && url.includes("/pulls/1/reviews")) {
			return json(200, [{ id: 90, state: "APPROVED", user: { login: "cldmv-bot[bot]" }, commit_id: SHA }]);
		}
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "x" } } } } });
		throw new Error(`unexpected ${method} ${url}`);
	};
	const dedup = await approveAndEnableAutoMerge({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prTitle: "Bump x from 1.0.0 to 1.1.0",
		prNodeId: NODE_ID,
		headSha: SHA,
		commitId: SHA,
		baseRef: "next",
		botLogin: "cldmv-bot[bot]"
	});
	eq(dedup.outcome, "auto-merge-enabled", "the merge is still enabled");
	eq(
		calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls/1/reviews")),
		false,
		"no duplicate approval was posted"
	);
	console.log("I8: the protection dismisses only the bot's own approval, with the cause:");
	calls = [];
	respond = ({ method, url }) => {
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
		if (method === "GET" && url.includes("/pulls/1/reviews")) {
			return json(200, [
				{ id: 81, state: "APPROVED", user: { login: "cldmv-bot[bot]" } },
				{ id: 82, state: "APPROVED", user: { login: "other-bot[bot]" } },
				{ id: 83, state: "APPROVED", user: { login: "a-human" } }
			]);
		}
		if (method === "PUT" && url.endsWith("/pulls/1/reviews/81/dismissals")) return json(200, { id: 81 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	await protectDependabotPR({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		botLogin: "cldmv-bot[bot]",
		reason: "base"
	});
	eq(
		calls.filter((c) => c.method === "PUT" && c.url.includes("/pulls/1/reviews/")).map((c) => c.url.split("/reviews/")[1].split("/")[0]),
		["81"],
		"only the bot's own approval was dismissed"
	);
	eq(
		calls.find((c) => c.method === "PUT" && c.url.includes("/pulls/1/reviews/81/dismissals"))?.body?.message,
		"Dismissing the bot approval: the base branch changed.",
		"the dismissal names the base change"
	);

	console.log("I8: without a bot login, an App-performed review still matches:");
	calls = [];
	respond = ({ method, url }) => {
		if (url === "https://api.github.com/graphql")
			return json(200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
		if (method === "GET" && url.includes("/pulls/1/reviews")) {
			return json(200, [
				{ id: 91, state: "APPROVED", user: { login: "someone[bot]" }, performed_via_github_app: { id: 123 } },
				{ id: 92, state: "APPROVED", user: { login: "a-human" } }
			]);
		}
		if (method === "PUT" && url.endsWith("/pulls/1/reviews/91/dismissals")) return json(200, { id: 91 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	await protectDependabotPR({ token: "t", owner: OWNER, repo: REPO, prNumber: 1, prNodeId: NODE_ID, reason: "push" });
	eq(
		calls.filter((c) => c.method === "PUT" && c.url.includes("/pulls/1/reviews/")).map((c) => c.url.split("/reviews/")[1].split("/")[0]),
		["91"],
		"an App-performed review was dismissed"
	);
	eq(
		calls.find((c) => c.method === "PUT" && c.url.includes("/pulls/1/reviews/91/dismissals"))?.body?.message,
		"Dismissing the bot approval: a commit was pushed by someone other than Dependabot.",
		"the dismissal names the push"
	);

	console.log("N11: a next URL off the API origin is refused before the token is sent:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=") && !url.includes("evil")) {
			return new Response(JSON.stringify([{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: SHA }]), {
				status: 200,
				headers: { "content-type": "application/json", link: `<https://evil.example/activity?cursor=2>; rel="next"` }
			});
		}
		throw new Error(`unexpected ${method} ${url}`);
	};
	const offOrigin = await enforceCommitGate({
		token: "t",
		owner: OWNER,
		repo: REPO,
		prNumber: 1,
		prNodeId: NODE_ID,
		allowedLogins: ["dependabot[bot]"]
	});
	eq(offOrigin.ok, false, "an off-origin next URL is an incomplete result");
	eq(offOrigin.incomplete, true, "…reported as incomplete");
	eq(
		calls.some((c) => String(c.url).includes("evil.example")),
		false,
		"no request was sent to the foreign origin"
	);

	console.log("N12: the activity listing requests full pages:");
	calls = [];
	respond = ({ method, url }) => {
		if (method === "GET" && url.includes("/pulls/1/commits")) return json(200, [depCommit(SHA)]);
		if (method === "GET" && url.endsWith("/pulls/1"))
			return json(200, { number: 1, head: { sha: SHA, ref: "dependabot/x" }, node_id: NODE_ID });
		if (method === "GET" && url.includes("/activity?ref=")) {
			eq(url.includes("per_page=100"), true, "the activity listing carries per_page=100");
			return json(200, [{ activity_type: "push", actor: { login: "dependabot[bot]" }, after: SHA }]);
		}
		throw new Error(`unexpected ${method} ${url}`);
	};
	await enforceCommitGate({ token: "t", owner: OWNER, repo: REPO, prNumber: 1, prNodeId: NODE_ID, allowedLogins: ["dependabot[bot]"] });
	eq(calls.length > 0, true, "the gate ran");
} finally {
	globalThis.fetch = realFetch;
}

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll auto-merge flow tests passed");
