/**
 * Test preload: a fake GitHub for the pull-request lookups. Used with
 * `node --import`. FAKE_GITHUB names a JSON file { pulls, tip, fail }, with
 * `tip` the commit every branch is on (null: no branch exists);
 * every request is appended to FAKE_CALLS as one JSON line.
 *
 * The list is deliberately looser than GitHub's: `head=owner:branch` matches on
 * the branch name alone, so the caller's own filtering is what gets tested.
 */

import fs from "node:fs";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = async (url, init = {}) => {
	const { pathname, searchParams } = new URL(url);
	const path = pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
	const method = init.method || "GET";
	const body = init.body ? JSON.parse(init.body) : null;
	fs.appendFileSync(process.env.FAKE_CALLS, `${JSON.stringify({ method, path, query: Object.fromEntries(searchParams), body })}\n`);
	const state = JSON.parse(fs.readFileSync(process.env.FAKE_GITHUB, "utf8"));
	if (state.fail) return json(state.fail, { message: "Server Error" });

	if (method === "GET" && path === "/pulls") {
		const wanted = searchParams.get("state") || "open";
		const branch = searchParams.get("head")?.split(":")[1];
		const base = searchParams.get("base");
		const size = Number(searchParams.get("per_page") || 30);
		const start = (Number(searchParams.get("page") || 1) - 1) * size;
		const matches = state.pulls.filter(
			(pull) => pull.state === wanted && (!branch || pull.head.ref === branch) && (!base || pull.base.ref === base)
		);
		return json(200, matches.slice(start, start + size));
	}
	if (path.startsWith("/git/ref/")) {
		return state.tip === null ? json(404, { message: "Not Found" }) : json(200, { object: { sha: state.tip || "" } });
	}
	const one = /^\/pulls\/(\d+)$/.exec(path);
	if (one) return json(200, state.pulls.find((pull) => pull.number === Number(one[1])) || {});
	if (method === "GET" && path === "/issues") return json(200, []);
	if (method === "POST" && path === "/pulls") return json(201, { number: 999, html_url: "https://example.com/999" });
	if (method === "POST" && path === "/issues") return json(201, { number: 500 });
	return json(200, []);
};
