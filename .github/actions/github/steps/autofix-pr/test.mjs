/**
 * Tests for the autofix pull-request step: the pure branch/decision helpers,
 * and the full run() against a stubbed GitHub REST boundary (open / none /
 * close / delete-branch, plus the absent-branch tolerance).
 * @module @cldmv/.github.github.steps.autofix-pr.test
 */

import { autofixBranch, decide } from "./_impl.mjs";
import { run, PR_TITLE, PR_BODY } from "./action.mjs";

let failures = 0;
function ok(name, cond, detail = "") {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

// ── _impl: branch derivation ────────────────────────────────────────────────
ok("next → style/autofix", autofixBranch("next") === "style/autofix");
ok("hotfixes → style/autofix-hotfixes", autofixBranch("hotfixes") === "style/autofix-hotfixes");
ok("any other ref carries no autofix branch", autofixBranch("master") === "" && autofixBranch("feature/x") === "");

// ── _impl: decisions ────────────────────────────────────────────────────────
ok("dirty + no PR → open", decide({ state: "dirty", openPr: false }) === "open");
ok("dirty + existing PR → none (the force-push updated it)", decide({ state: "dirty", openPr: true }) === "none");
ok("clean + existing PR → close", decide({ state: "clean", openPr: true }) === "close");
ok("clean + no PR → delete the branch", decide({ state: "clean", openPr: false }) === "delete-branch");
let threw = "";
try {
	decide({ state: "whatever", openPr: false });
} catch (e) {
	threw = e.message;
}
ok("an unknown state is refused", /Unexpected fix state/.test(threw), threw);

// ── run() against a stubbed REST boundary ───────────────────────────────────
/**
 * Stub globalThis.fetch to answer the api() helper's calls, recording every
 * request. `routes` maps `${method} ${pathPrefix}` → response body/status.
 */
async function withStub(routes, fn) {
	const calls = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const path = String(url).replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, "");
		calls.push({ method: opts.method || "GET", path, body: opts.body ? JSON.parse(opts.body) : null });
		for (const [key, res] of Object.entries(routes)) {
			const [method, prefix] = key.split(" ");
			if ((opts.method || "GET") === method && path.startsWith(prefix)) {
				const status = res.status || 200;
				// A 204 has no body by definition; the Response constructor
				// rejects a body alongside it.
				if (status === 204) return new Response(null, { status });
				return new Response(JSON.stringify(res.body ?? {}), {
					status,
					headers: { "content-type": "application/json" }
				});
			}
		}
		return new Response(JSON.stringify({ message: "stub: no route" }), { status: 500 });
	};
	try {
		return { result: await fn(), calls };
	} finally {
		globalThis.fetch = realFetch;
	}
}

const TOKEN = "tok-test";
const BASE = { state: "dirty", integrationBranch: "next", token: TOKEN, repository: "o/r" };

// 1. dirty, no PR → one created with the expected title/body/head/base.
{
	const { result, calls } = await withStub({ "GET /pulls": { body: [] }, "POST /pulls": { body: { number: 7 } } }, () => run(BASE));
	ok("dirty + none: opens the PR", result.action === "open" && result.prNumber === 7);
	const create = calls.find((c) => c.method === "POST" && c.path.startsWith("/pulls"));
	ok(
		"the created PR carries the expected title, body, head and base",
		create &&
			create.body.title === PR_TITLE &&
			create.body.body === PR_BODY &&
			create.body.head === "o:style/autofix" &&
			create.body.base === "next",
		JSON.stringify(create && create.body)
	);
}

// 2. dirty, PR already open → nothing written.
{
	const { result, calls } = await withStub(
		{ "GET /pulls": { body: [{ number: 7, head: { ref: "style/autofix", repo: { full_name: "o/r" } }, base: { ref: "next" } }] } },
		() => run(BASE)
	);
	ok("dirty + existing: no new PR", result.action === "none" && result.prNumber === 7);
	ok("dirty + existing: no write call", !calls.some((c) => c.method === "POST" || c.method === "PATCH" || c.method === "DELETE"));
}

// 3. clean, PR open → closed and the branch deleted.
{
	const { result, calls } = await withStub(
		{
			"GET /pulls": { body: [{ number: 7, head: { ref: "style/autofix", repo: { full_name: "o/r" } }, base: { ref: "next" } }] },
			"PATCH /pulls/7": { body: {} },
			"DELETE /git/refs": { status: 204, body: null }
		},
		() => run({ ...BASE, state: "clean" })
	);
	ok("clean + existing: closes the PR and deletes the branch", result.action === "close");
	ok(
		"clean + existing: PATCH state=closed on #7",
		calls.some((c) => c.method === "PATCH" && c.path.startsWith("/pulls/7") && c.body.state === "closed")
	);
	ok(
		"clean + existing: DELETE refs/heads/style/autofix",
		calls.some((c) => c.method === "DELETE" && c.path.includes("/git/refs/heads/style/autofix"))
	);
}

// 4. clean, no PR → branch deletion only.
{
	const { result, calls } = await withStub({ "GET /pulls": { body: [] }, "DELETE /git/refs": { status: 204, body: null } }, () =>
		run({ ...BASE, state: "clean" })
	);
	ok("clean + none: deletes the branch", result.action === "delete-branch");
	ok("clean + none: no PR write", !calls.some((c) => c.method === "PATCH" || c.method === "POST"));
}

// 5. clean, branch already gone → 404 tolerated.
{
	const { result } = await withStub(
		{ "GET /pulls": { body: [] }, "DELETE /git/refs": { status: 404, body: { message: "not found" } } },
		() => run({ ...BASE, state: "clean" })
	);
	ok("clean + branch already gone: 404 tolerated", result.action === "delete-branch");
}

// 6. a ref that carries no autofix branch skips without any call.
{
	const { result, calls } = await withStub({}, () => run({ ...BASE, integrationBranch: "master" }));
	ok("a non-integration ref skips", result.action === "skipped" && result.autofixBranch === "");
	ok("a skipped run makes no calls", calls.length === 0);
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("autofix-pr: all checks passed");
