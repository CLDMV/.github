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

const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } }];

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
	eq(activityLimited.rateLimited, true, "…reported as rate-limited");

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
		if (method === "PATCH" && url.includes("/pulls/1/reviews/71")) return json(200, { id: 71 });
		throw new Error(`unexpected ${method} ${url}`);
	};
	await protectDependabotPR({ token: "t", owner: OWNER, repo: REPO, prNumber: 1, prNodeId: NODE_ID });
	eq(
		calls.some((c) => c.url === "https://api.github.com/graphql" && c.body?.query?.includes("disablePullRequestAutoMerge")),
		true,
		"auto-merge was turned off"
	);
	eq(
		calls.filter((c) => c.method === "PATCH" && c.url.includes("/pulls/1/reviews")).map((c) => c.url.split("/").pop()),
		["71"],
		"only the bot's own approval was dismissed"
	);
	eq(
		calls.some((c) => c.method === "POST" && c.url.endsWith("/reviews")),
		false,
		"the protection flow posts no approval"
	);
} finally {
	globalThis.fetch = realFetch;
}

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll auto-merge flow tests passed");
