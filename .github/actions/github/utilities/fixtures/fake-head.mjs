/**
 * Test preload on top of fake-github.mjs for a branch and a pull request that
 * change between reads. The state file may also hold `tips` (the commit of the
 * branch at each read, null: no branch), `heads` (the head commit at each read
 * of one pull request) and `issues` (the open issues). The last entry repeats.
 * `tips` may also be keyed by branch, and a number in it is that HTTP error.
 */

import "./fake-github.mjs";
import fs from "node:fs";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const inner = globalThis.fetch;
const reads = {};
const take = (list, key) => {
	reads[key] = (reads[key] || 0) + 1;
	return list[Math.min(reads[key], list.length) - 1];
};

globalThis.fetch = async (url, init = {}) => {
	const res = await inner(url, init);
	if ((init.method || "GET") !== "GET") return res;
	const path = new URL(url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
	const state = JSON.parse(fs.readFileSync(process.env.FAKE_GITHUB, "utf8"));
	if (state.tips && path.startsWith("/git/ref/")) {
		const branch = path.split("/heads/")[1];
		const list = Array.isArray(state.tips) ? state.tips : state.tips[branch];
		const sha = take(list, `tips ${branch}`);
		if (typeof sha === "number") return json(sha, { message: "Server Error" });
		return sha === null ? json(404, { message: "Not Found" }) : json(200, { object: { sha } });
	}
	if (state.heads && /^\/pulls\/\d+$/.test(path)) {
		const body = await res.json();
		return json(200, { ...body, head: { ...body.head, sha: take(state.heads, "heads") } });
	}
	if (state.issues && path === "/issues") return json(200, state.issues);
	return res;
};
