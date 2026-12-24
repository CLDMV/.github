#!/usr/bin/env node
/**
 * @fileoverview Tests for the Markdown-API lookup (code-context.mjs). GitHub's
 * API is stubbed, so nothing here reaches the network. Run: `node code-context.test.mjs`.
 */

import { LOOKUP_TIMEOUT_MS, MARKDOWN_API_URL, findCodeMatches, markMatches, markerContexts } from "./code-context.mjs";

let failures = 0;
function eq(actual, expected, label) {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

// Nothing in this file may reach the real API: the global fetch throws.
let realCalls = 0;
globalThis.fetch = async () => {
	realCalls++;
	throw new Error("real fetch called");
};

async function withLog(fn) {
	const lines = [];
	const orig = console.log;
	console.log = (...a) => lines.push(a.join(" "));
	try {
		return { result: await fn(), warnings: lines.filter((l) => l.startsWith("::warning::")) };
	} finally {
		console.log = orig;
	}
}

const M = "qzzzzzzzzzzzzz";
const pattern = () => /@[a-z]+/g;
const reply = (html) => async () => ({ status: 200, text: async () => html });

console.log("\nmarkerContexts — where each marker landed:");
{
	const [a, b, c] = [`${M}aaaa`, `${M}aaab`, `${M}aaac`];
	eq(markerContexts(`<p>x ${a} y</p>`, [a]), ["text"], "plain text");
	eq(markerContexts(`<code>${a}</code>`, [a]), ["code"], "inside <code>");
	eq(markerContexts(`<pre class="x">${a}</pre>`, [a]), ["code"], "inside <pre>");
	eq(markerContexts(`<CODE>${a}</CODE>`, [a]), ["code"], "upper-case tag names");
	eq(markerContexts(`<a href="/${a}">l</a>`, [a]), ["attr"], "only in an attribute");
	eq(markerContexts(`<pre><a href="/${a}">l</a></pre>`, [a]), ["attr"], "an attribute inside code is still an attribute");
	eq(markerContexts(`<pre><code>x</code></pre><p>${a}</p>`, [a]), ["text"], "after the code closed");
	eq(markerContexts(`<p>x</p>`, [a]), ["missing"], "dropped");
	eq(markerContexts(`<code>${a}</code> ${a}`, [a]), ["repeated"], "twice");
	eq(markerContexts(`<code>${a}</code> <a href="${a}">l</a>`, [a]), ["repeated"], "in code and in an attribute");
	eq(
		markerContexts(`<p>${a} <code>${b}</code></p><!-- ${c} -->`, [a, b, c]),
		["text", "code", "text"],
		"several markers, a comment counts as text"
	);
	eq(markerContexts("<p>x</p>", []), [], "no markers");
}

console.log("\nmarkMatches:");
{
	const text = "a @one b @two c";
	const matches = [...text.matchAll(pattern())];
	eq(
		markMatches(text, matches, "qq"),
		{ marked: "a qqaaaa b qqaaab c", markers: ["qqaaaa", "qqaaab"] },
		"sequential, fixed-width, letters-only names"
	);
}

console.log("\nfindCodeMatches — request:");
{
	const calls = [];
	const fetchImpl = async (url, init) => {
		const body = JSON.parse(init.body);
		calls.push({ url, init, body });
		return { status: 200, text: async () => `<p>${body.text}</p>` };
	};
	const text = "a @one b @two c";
	const found = await findCodeMatches(text, pattern(), { token: "t0ken", fetchImpl });
	eq(found.contexts, ["text", "text"], "one context per match");
	eq(calls[0].init.headers["X-GitHub-Api-Version"], "2026-03-10", "API version header");
	eq(calls.length, 1, "one request for the whole text");
	eq(calls[0].url, "https://api.github.com/markdown", "endpoint");
	eq(MARKDOWN_API_URL, "https://api.github.com/markdown", "endpoint constant");
	eq(calls[0].init.method, "POST", "POST");
	eq(calls[0].init.headers.Authorization, "Bearer t0ken", "token sent");
	eq(calls[0].body.mode, "gfm", "gfm mode");
	eq(Object.keys(calls[0].body).sort(), ["mode", "text"], "no context repository");
	eq(calls[0].init.signal instanceof AbortSignal, true, "request has a timeout signal");
	eq(LOOKUP_TIMEOUT_MS, 15000, "timeout is 15 s");
	const prefix = calls[0].body.text.match(/^a ([a-z]+)aaaa b /)[1];
	eq([/^[a-z]+$/.test(prefix), text.includes(prefix)], [true, false], "markers are letters only and not in the text");
	eq(/@/.test(calls[0].body.text), false, "no mention is sent");

	const kept = await findCodeMatches(text, pattern(), { token: "t", fetchImpl, filter: (m) => m[0] === "@two" });
	eq([kept.matches.map((m) => m[0]), calls[1].body.text.includes("@one")], [["@two"], true], "a filtered-out match is not marked");
}

console.log("\nfindCodeMatches — a reply without any marker, and the failure counter:");
{
	const logs = [];
	const orig = console.log;
	console.log = (...a) => logs.push(a.join(" "));
	let calls = 0;
	const fetchImpl = async () => {
		calls++;
		return { status: 200, text: async () => "<p>x</p>" };
	};
	const breaker = { failures: 0, limit: 2 };
	const results = [];
	for (let i = 0; i < 4; i++) results.push(await findCodeMatches("a @one b", pattern(), { token: "t", fetchImpl, breaker }));
	console.log = orig;
	eq(results, [null, null, null, null], "no marker in a 200 reply: the caller falls back");
	eq(calls, 2, "after two failures in a row it stops asking");
	eq([logs.length, logs.every((l) => l.startsWith("::warning::"))], [3, true], "two lookup warnings, one 'stopped asking'");
	const ok = async (url, init) => ({ status: 200, text: async () => `<p>${JSON.parse(init.body).text}</p>` });
	const reset = { failures: 1, limit: 2 };
	await findCodeMatches("a @one b", pattern(), { token: "t", fetchImpl: ok, breaker: reset });
	eq(reset.failures, 0, "a success resets the counter");
}

console.log("\nfindCodeMatches — nothing to ask:");
{
	let n = 0;
	const fetchImpl = async () => {
		n++;
		return { status: 200, text: async () => "x" };
	};
	const none = await findCodeMatches("no mention here", pattern(), { token: "t", fetchImpl });
	eq([none.matches.length, none.contexts.length, n], [0, 0, 0], "no match, no request");
	const filtered = await findCodeMatches("a @one", pattern(), { token: "t", fetchImpl, filter: () => false });
	eq([filtered.matches.length, n], [0, 0], "every match filtered out, no request");
}

console.log("\nfindCodeMatches — failures return null with one warning:");
{
	const text = "a @one b";
	const cases = {
		"no token": { token: "", fetchImpl: reply("<p>x</p>") },
		"network error": { token: "t", fetchImpl: async () => Promise.reject(new Error("offline")) },
		"HTTP 403": { token: "t", fetchImpl: async () => ({ status: 403, text: async () => "denied" }) },
		"HTTP 500": { token: "t", fetchImpl: async () => ({ status: 500, text: async () => "" }) },
		"timeout": {
			token: "t",
			timeoutMs: 20,
			fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)))
		},
		"empty reply": { token: "t", fetchImpl: reply("  ") },
		"unreadable reply": {
			token: "t",
			fetchImpl: async () => ({
				status: 200,
				text: async () => {
					throw new Error("bad body");
				}
			})
		},
		"marker prefix inside the text": { token: "t", prefix: "one", fetchImpl: reply("<p>x</p>") }
	};
	for (const [name, o] of Object.entries(cases)) {
		// AbortSignal.timeout's timer is unref'd; a real fetch keeps the loop alive, the stub needs this.
		const keepAlive = setTimeout(() => {}, 5000);
		const { result, warnings } = await withLog(() => findCodeMatches(text, pattern(), { ...o, fallback: "using the scanner" }));
		clearTimeout(keepAlive);
		eq(
			[result, warnings.length, warnings[0]?.endsWith("using the scanner.")],
			[null, 1, true],
			`${name}: null, one warning naming the fallback`
		);
	}
	const big = await withLog(() =>
		findCodeMatches(`a @one ${"word ".repeat(80001)}`, pattern(), { token: "t", fetchImpl: reply("<p>x</p>") })
	);
	eq([big.result, big.warnings.length], [null, 1], "text over the size limit: null, one warning");
	eq(realCalls, 0, "the real fetch was never called");
}

if (failures > 0) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ all tests passed");
