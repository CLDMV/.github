#!/usr/bin/env node
/**
 * @fileoverview Tests for neutralizeMentionsOutsideCode (GitHub's Markdown API
 * decides what is code) and its line-based fallback. The API is stubbed with
 * replies recorded from the real endpoint (fixtures/markdown-api-replies.json); each
 * fixture also holds the output both paths gave, checked against a real
 * rendering (no live mention left except the allow-listed and Co-authored-by ones).
 * Nothing here reaches the network. Run: `node neutralize-mentions.test.mjs`.
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
	buildReleaseBodyOutsideCode,
	contributorHandles,
	neutralizeMentions,
	neutralizeMentionsOutsideCode,
	sameBody
} from "./release-notes.mjs";
import { neutralizeNotes } from "../../git/steps/generate-comprehensive-changelog/action.mjs";

let failures = 0;
function eq(actual, expected, label) {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

// Nothing here may reach the real API: the global fetch throws.
let realCalls = 0;
const throwingFetch = async () => {
	realCalls++;
	throw new Error("real fetch called");
};
globalThis.fetch = throwingFetch;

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

const fixtures = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./fixtures/markdown-api-replies.json", import.meta.url)), "utf8"));
const fixture = (name) => fixtures.find((f) => f.name === name);
const handles = (text) => contributorHandles(text);

const misses = [];

/** fetch stub: answers the recorded reply for the exact marked text. */
function recorded(calls = []) {
	return async (url, init) => {
		const body = JSON.parse(init.body);
		calls.push(body);
		const hit = fixtures.find((f) => f.marked === body.text);
		if (!hit) misses.push(body.text);
		return hit ? { status: 200, text: async () => hit.html } : { status: 404, text: async () => "no recording for this text" };
	};
}

/** fetch stub for texts that have no recording: a marker on a line inside a ``` fence is code, any other is prose. */
function byShape(calls = []) {
	return async (url, init) => {
		const { text } = JSON.parse(init.body);
		calls.push(text);
		let fenced = false;
		const html = text
			.split("\n")
			.map((line) => {
				if (/^\s*```/.test(line)) {
					fenced = !fenced;
					return "";
				}
				return fenced ? `<pre><code>${line}</code></pre>` : `<p>${line.replace(/(`+)([^`]*?)\1/g, "<code>$2</code>")}</p>`;
			})
			.join("\n");
		return { status: 200, text: async () => html };
	};
}

const M = "qzzzzzzzzzzzzz";
/** fetch stub with one fixed html reply. */
const reply = (html) => async () => ({ status: 200, text: async () => html });
const one = (text, html) => neutralizeMentionsOutsideCode(text, [], { token: "t", prefix: M, fetchImpl: reply(html) });

console.log("\nrecorded replies from GitHub's Markdown API:");
for (const f of fixtures) {
	const calls = [];
	misses.length = 0;
	const { result: out, warnings } = await withLog(() =>
		neutralizeMentionsOutsideCode(f.text, handles(f.text), { token: "t", prefix: f.prefix, fetchImpl: recorded(calls) })
	);
	eq(out, f.expected, `${f.name}: output`);
	eq([calls.length, misses.length, warnings.length], [1, 0, 0], `${f.name}: one request, it matches the recording, no warning`);
}

console.log("\nthe cases, from those replies:");
{
	const out = (name) => fixture(name).expected;
	const has = (name, line, label) => eq(out(name).split("\n").includes(line) || out(name).includes(line), true, label);
	has("code-contexts", "Prose mentions `@param` here and `@license` there.", "prose: wrapped");
	has("code-contexts", "function f() { // @returns nothing", "highlighted fence: kept");
	has("code-contexts", "plain @example fence", "plain fence: kept");
	has("code-contexts", "A span `use @deprecated here` and a multi-line `span with @see", "code span and multi-line span: kept");
	has("code-contexts", "<code>@since this</code>", "HTML code: kept");
	has("code-contexts", "@yields in html pre", "HTML pre: kept");
	has("code-contexts", "[see `@version`](https://example.com/a)", "link text: wrapped inside, the link stays");
	has("code-contexts", "[docs](https://example.com/a/@version)", "link target: kept");
	has("code-contexts", "and `@param` again.", "a repeated name: wrapped each time");
	has("nested-fences", "  @param in a list fence", "fence in a list: kept");
	has("nested-fences", "> quoted prose `@return`", "prose in a quote: wrapped");
	has("nested-fences", "> @throws in a quote fence", "fence in a quote: kept");
	has("nested-fences", "@todo in a tilde fence", "tilde fence: kept");
	has("nested-fences", "    @property in an indented block", "indented code block: kept");
	has("nested-fences", "@alias in the middle", "three-line span: kept");
	has("nested-fences", "``double `tick @name`` span.", "double-backtick span: kept");
	has(
		"contexts-before",
		"Call (`@param`) or src/`@types/node` or end.`@license` and -`@example` and @`@author` here.",
		"after ( / . - @: wrapped"
	);
	has(
		"contexts-before",
		"Mail me@mail.test, URL https://example.test/@deprecated, www.example.test/@default, <https://example.test/@type> and `@name` kept.",
		"e-mail, URLs: kept"
	);
	has("contexts-before", "<!-- a comment with @file inside -->", "comment: kept");
	has("contexts-before", "a multi-line comment with @function", "multi-line comment: kept");
	has("contexts-before", "Kept by the allow-list: @contributor-one and stripped `@returns`.", "allow-listed handle: kept");
	has("contexts-before", "- @contributor-one", "Contributors block: kept");
	has("contexts-before", "Co-authored-by: @event <e@example.test>", "Co-authored-by: kept");
	has(
		"escaped",
		"One `@param`, two \\\\`@license`, three \\\\`@example`, four \\\\\\\\`@author`.",
		"odd run loses one backslash, even run keeps its backslashes"
	);
	has(
		"escaped",
		"Done before: `@name` and \\`<code>@file</code>` and ``@function``.",
		"an escaped backtick does not open a span: the mention after it is live, so <code>"
	);
	has("escaped", "In code: `\\@see` and", "escaped tag in a span: kept");
	has("escaped", "\\@todo", "escaped tag in a fence: kept");
	has("scoped", "Install `@scope/name`, `@scope/name@3.0.1`, `@name@1.2.3`, `@scope/name@latest`.", "scope, version, dist-tag: one span");
	has(
		"scoped",
		"See `@scope/name`. Then `@scope/pkg-two`, and (`@scope/name@2.0.0-rc.1`).",
		"sentence dot and brackets stay outside the span"
	);
	has("stray-backtick", "A stray ` tick and then ``@param`` in prose.", "a lone backtick in the paragraph: a longer span");
	has("stray-backtick", "A normal `@license` paragraph.", "the next paragraph: one backtick");
}

console.log("\nthe line-based fallback gives the same, but for nested code:");
for (const f of fixtures) {
	eq(neutralizeMentions(f.text, handles(f.text)), f.fallback, `${f.name}: fallback output`);
}
{
	const diff = fixtures.filter((f) => f.fallback !== f.expected).map((f) => f.name);
	eq(
		diff,
		["nested-fences", "escaped"],
		"the scanner differs in the indented block, and in a mention after an escaped backtick (it reads that as a span)"
	);
	eq(fixture("nested-fences").fallback.includes("    `@property` in an indented block"), true, "it wraps inside the indented block");
	eq(
		neutralizeMentions("a @cldmv/uuid@3.0.1 b and @name@1.2.3."),
		"a `@cldmv/uuid@3.0.1` b and `@name@1.2.3`.",
		"version stays in the span"
	);
	eq(neutralizeMentions("x \\@param y"), "x `@param` y", "an escaped tag is wrapped, one backslash dropped");
	eq(neutralizeMentions("- i\n  ```\n  c @a\nnext @b"), "- i\n  ```\n  c @a\nnext `@b`", "a fence in a list ends with the item");
	eq(
		neutralizeMentions("```js @a``` and @b\n\nnext @c"),
		"```js @a``` and `@b`\n\nnext `@c`",
		"a one-line ```span``` at the start of a line does not open a fence"
	);
	eq(neutralizeMentions("`start\n@a mid\nend` and @b"), "`start\n@a mid\nend` and `@b`", "a span over three lines");
	eq(neutralizeMentions("<code>x @a y</code> @b"), "<code>x @a y</code> `@b`", "<code> is code");
	eq(neutralizeMentions("Co-authored-by: @a <a@b.test>\n@c"), "Co-authored-by: @a <a@b.test>\n`@c`", "Co-authored-by lines are left alone");
}

console.log("\nrunning it again changes nothing:");
{
	for (const f of fixtures) {
		const sent = [];
		const allCode = async (url, init) => {
			const { text } = JSON.parse(init.body);
			sent.push(text);
			return { status: 200, text: async () => `<pre><code>${text}</code></pre>` };
		};
		// Every mention left is asked about again (the API decides, so one in a code span is a candidate too): all code, so nothing changes.
		const again = await neutralizeMentionsOutsideCode(f.expected, handles(f.expected), { token: "t", fetchImpl: allCode });
		eq([again, sent.length <= 1], [f.expected, true], `${f.name}: second pass: same output`);
		eq(neutralizeMentions(f.fallback, handles(f.fallback)), f.fallback, `${f.name}: fallback output through the fallback`);
		const viaScanner = neutralizeMentions(f.expected, handles(f.expected));
		eq(
			viaScanner === f.expected,
			f.name !== "nested-fences",
			`${f.name}: API output through the scanner${f.name === "nested-fences" ? " (it wraps inside the indented block)" : ""}`
		);
	}
}

console.log("\nwhere the API puts a marker:");
{
	const t = "x @param y";
	const m = `${M}aaaa`;
	eq(await one(t, `<p>x <code>${m}</code> y</p>`), "x @param y", "code: kept");
	eq(await one(t, `<p>x ${m} y</p>`), "x `@param` y", "prose: wrapped");
	eq(await one(t, `<p>x <a href="/q">${m}</a> y</p>`), "x `@param` y", "link text: wrapped");
	eq(await one(t, `<p>x <a href="/${m}">l</a> y</p>`), "x @param y", "only in an attribute: kept");
	eq(await one(t, "<p>x y</p>"), "x `@param` y", "dropped: wrapped");
	eq(await one(t, `<p>${m} ${m}</p>`), "x `@param` y", "repeated: wrapped");
	eq(await one("x \\@param y", `<p>x ${m} y</p>`), "x `@param` y", "odd backslash run: dropped one, wrapped");
	eq(await one("x \\\\@param y", `<p>x ${m} y</p>`), "x \\\\`@param` y", "even backslash run: kept, wrapped");
	eq(await one("x \\\\\\@param y", `<p>x ${m} y</p>`), "x \\\\`@param` y", "three backslashes: two stay");
	eq(await one("x \\@param y", `<code>${m}</code>`), "x \\@param y", "an escaped tag in code: kept as written");
}

console.log("\nno request when there is nothing to ask:");
{
	const calls = [];
	const fetchImpl = recorded(calls);
	const texts = [
		["", "empty"],
		["no mention and me@mail.test", "no mention, e-mail"],
		["<!-- @a -->\n\nCo-authored-by: @b <b@example.test>", "comment and trailer"],
		[
			"only @contributor-one\n\n<details>\n<summary>👥 Contributors</summary>\n\n- @contributor-one\n\n</details>",
			"only an allow-listed handle"
		]
	];
	for (const [text, label] of texts) {
		const { result, warnings } = await withLog(() => neutralizeMentionsOutsideCode(text, handles(text), { token: "t", fetchImpl }));
		eq([result, warnings.length], [text, 0], `${label}: unchanged, no warning`);
	}
	eq(calls.length, 0, "no request was made");
	// A URL or an already wrapped mention is still a candidate: the API says it is not prose, and nothing changes.
	for (const text of ["see https://example.test/@a and www.example.test/@b", "`@a` and \\`@b` and ``@c`` already wrapped"]) {
		const sent = [];
		const allCode = async (url, init) => {
			sent.push(1);
			return { status: 200, text: async () => `<pre><code>${JSON.parse(init.body).text}</code></pre>` };
		};
		eq(
			[await neutralizeMentionsOutsideCode(text, [], { token: "t", fetchImpl: allCode }), sent.length],
			[text, 1],
			`${text.slice(0, 20)}: asked once, unchanged`
		);
	}
}

console.log("\nwhole names, and what stands next to a mention:");
{
	const api = (text) => neutralizeMentionsOutsideCode(text, [], { token: "t", fetchImpl: byShape() });
	const both = async (text, want, label) => eq([await api(text), neutralizeMentions(text)], [want, want], label);
	await both("x @scope/pkg@dev y", "x `@scope/pkg@dev` y", "a dist-tag after a scoped name is one span");
	await both("x @scope/pkg@v3 and @scope/pkg@3.x z", "x `@scope/pkg@v3` and `@scope/pkg@3.x` z", "@v3 and @3.x too");
	await both("x @param@see y", "x `@param@see` y", "a second name after the first");
	await both("x @my_decorator y", "x `@my_decorator` y", "an underscore inside a name");
	await both("Done by @scope/pkg.", "Done by `@scope/pkg`.", "the closing dot stays outside");
	await both("x _@param_ y", "x _`@param`_ y", "after an underscore it is still a mention");
	await both(
		"x &#64;param and &commat;author and &#x40;since y",
		"x `@param` and `@author` and `@since` y",
		"entity forms are wrapped as @name"
	);
	const fb = (text, want, label) => eq(neutralizeMentions(text), want, `scanner: ${label}`);
	fb("> ```\n> in @a\nafter @b", "> ```\n> in @a\nafter `@b`", "a fence ends where its quote ends");
	fb("x <@param> y", "x <`@param`> y", "inside angle brackets");
	await both("x @param@ y", "x `@param`@ y", "a trailing @ stays outside");
	await both("x a@param.test y", "x a@param.test y", "after a letter it is an e-mail address");
	// next to a backtick a span would merge with it: <code> is used instead
	await both("x `a`@param y", "x `a`<code>@param</code> y", "a mention right after a code span");
	await both("x @param`a` y", "x <code>@param</code>`a` y", "a mention right before a code span");
	// a stray backtick in the same block pairs with ours unless the span is longer
	await both("- a ` b @param\n- c ` d", "- a ` b ``@param``\n- c ` d", "a stray backtick in a list item does not reach into the next item");
	await both("> a ` b @param\n\n> c ` d", "> a ` b ``@param``\n\n> c ` d", "nor into the next quote");
	// block starts and fences with a prefix
	fb("> ```js @param\n> x\n> ```", "> ```js @param\n> x\n> ```", "a mention on a fence line in a quote");
	fb("- ```js @param\n  x\n  ```", "- ```js @param\n  x\n  ```", "a mention on a fence line in a list item");
	// URLs stop at a table cell's pipe
	await both(
		"| a | b |\n| - | - |\n| https://e.test/x | @param |",
		"| a | b |\n| - | - |\n| https://e.test/x | `@param` |",
		"a URL ends at the cell's pipe"
	);
	// the definition's target is not prose; its label is
	fb("[a][r] and [b][r]\n\n[r]: docs/@param.md", "[a][r] and [b][r]\n\n[r]: docs/@param.md", "a reference definition's target");
	await both('x <span title="@param">t</span> y', 'x <span title="@param">t</span> y', "an HTML attribute");
	await both("a `<!--` b and @param", "a `<!--` b and `@param`", "<!-- in a code span does not open a comment");
}

console.log("\nthe API path in the cases it must not wrap:");
{
	const m = "qzzzzzzzzzzzzz";
	const run = (text, html) => neutralizeMentionsOutsideCode(text, [], { token: "t", prefix: m, fetchImpl: reply(html) });
	eq(
		await run("[a][r] [b][r]\n\n[r]: docs/@param.md", `<p><a href="docs/${m}aaaa">a</a> <a href="docs/${m}aaaa">b</a></p>`),
		"[a][r] [b][r]\n\n[r]: docs/@param.md",
		"a definition used twice (the marker only in attributes)"
	);
	eq(
		await run("```js @param\nx\n```", `<pre><code>x</code></pre>`),
		"```js @param\nx\n```",
		"a mention on a fence's opening line (the API drops it)"
	);
	eq(
		await run("see https://e.test/@param ok", `<p>see <a href="https://e.test/${m}aaaa">https://e.test/${m}aaaa</a> ok</p>`),
		"see https://e.test/@param ok",
		"an autolinked URL (the marker in the link and in its text)"
	);
	eq(
		await run("x `<!--` y @param z", `<p>x <code>&lt;!--</code> y ${m}aaaa z</p>`),
		"x `<!--` y `@param` z",
		"a comment opener in code skips nothing"
	);
	eq(await run("<!-- @param -->\n\nafter", `<p>after</p>`), "<!-- @param -->\n\nafter", "a mention in a comment the API dropped");
	eq(await run("x @param --> y", `<p>x ${m}aaaa --&gt; y</p>`), "x `@param` --> y", "a stray --> is no comment");
	const warned = await withLog(() => neutralizeMentionsOutsideCode("x @param y", [], { token: "t", fetchImpl: reply("<p>x</p>") }));
	eq([warned.result, warned.warnings.length], ["x `@param` y", 1], "a reply with no marker: the scanner and one warning");
}

console.log("\na generated sweep (every punctuation mark around @name, and in each kind of block):");
{
	// fixtures/markdown-api-generated.json: two documents, the reply GitHub gave for each one's marked text, and both paths' output.
	// Both outputs were rendered by the real API and compared with a rendering of the same text with plain words in place of the
	// mentions. The only live mention left is a name between two `$` signs (math): GitHub renders it inside the math element, also from
	// inside a code span, and no change to the text keeps it from being one.
	const generated = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./fixtures/markdown-api-generated.json", import.meta.url)), "utf8"));
	for (const g of generated) {
		const calls = [];
		const stub = async (url, init) => {
			const body = JSON.parse(init.body);
			calls.push(body);
			return body.text === g.marked ? { status: 200, text: async () => g.html } : { status: 404, text: async () => "unexpected text" };
		};
		const { result: out, warnings } = await withLog(() =>
			neutralizeMentionsOutsideCode(g.text, [], { token: "t", prefix: g.prefix, fetchImpl: stub })
		);
		eq([out === g.expected, calls.length, warnings.length], [true, 1, 0], `${g.name}: API path output, one request`);
		eq(neutralizeMentions(g.text) === g.fallback, true, `${g.name}: scanner output`);
		eq(neutralizeMentions(g.fallback) === g.fallback, true, `${g.name}: the scanner leaves its own output alone`);
	}
}

console.log("\nthe release body is neutralized once, after composing:");
{
	const f = fixture("nested-fences");
	const calls = [];
	const page = await buildReleaseBodyOutsideCode(
		{ baseBody: f.text, name: "v1.0.0", version: "1.0.0" },
		{ token: "t", prefix: f.prefix, fetchImpl: recorded(calls) }
	);
	eq([page, calls.length], [f.expected, 1], "nested fences: the recorded answer decides, not the scanner");
}

console.log("\ninputs that made the patterns slow:");
{
	const inputs = [
		"@a/" + "-".repeat(50000),
		"@" + "a".repeat(50000),
		"a@b" + ".c".repeat(25000),
		"<code>" + "x".repeat(50000),
		"[x](" + "y".repeat(50000),
		"`" + "z ".repeat(25000),
		"@a@b".repeat(10000)
	];
	for (const text of inputs) {
		const t0 = Date.now();
		neutralizeMentions(text);
		eq(Date.now() - t0 < 10000, true, `scanner: ${JSON.stringify(text.slice(0, 12))}… (${text.length} chars) in under 10 s`);
	}
}

console.log("\nevery failure uses the line-based scanner, with one warning:");
{
	const text = "see @param and `x @return y`\n\nand @scope/name@1.0.0";
	const expected = neutralizeMentions(text);
	eq(expected, "see `@param` and `x @return y`\n\nand `@scope/name@1.0.0`", "scanner reference");
	const cases = {
		"no token": { token: "", fetchImpl: recorded() },
		"network error": { token: "t", fetchImpl: async () => Promise.reject(new Error("offline")) },
		"HTTP 403": { token: "t", fetchImpl: async () => ({ status: 403, text: async () => "denied" }) },
		"timeout": {
			token: "t",
			timeoutMs: 20,
			fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)))
		},
		"empty reply": { token: "t", fetchImpl: reply("") },
		"text over the size limit": { token: "t", fetchImpl: recorded(), big: true }
	};
	for (const [name, o] of Object.entries(cases)) {
		const input = o.big ? `${text}\n\n${"word ".repeat(80001)}` : text;
		const keepAlive = setTimeout(() => {}, 5000);
		const { result, warnings } = await withLog(() => neutralizeMentionsOutsideCode(input, [], o));
		clearTimeout(keepAlive);
		eq([result === neutralizeMentions(input), warnings.length], [true, 1], `${name}: scanner output and one warning`);
	}
	eq(realCalls, 0, "the real fetch was never called");
}

console.log("\nPR body, then release page:");
{
	const body =
		"Fixes the @param handling in @scope/pkg@2.0.0.\n\n```js\n// @returns nothing\n```\n\n<details>\n<summary>👥 Contributors</summary>\n\n- @contributor-one\n\n</details>";
	const calls = [];
	const pr = await neutralizeMentionsOutsideCode(body, handles(body), { token: "t", fetchImpl: byShape(calls) });
	eq(
		pr.includes("`@param`") && pr.includes("`@scope/pkg@2.0.0`") && pr.includes("// @returns nothing") && pr.includes("- @contributor-one"),
		true,
		"PR step: prose wrapped, code and contributor kept"
	);
	const more = [];
	const page = await buildReleaseBodyOutsideCode(
		{ baseBody: pr, name: "v1.0.0", version: "1.0.0" },
		{ token: "t", fetchImpl: byShape(more) }
	);
	eq([sameBody(page, pr), more.length], [true, 1], "release step: same body; it asks once, about the mention in the code fence only");
	const again = await buildReleaseBodyOutsideCode(
		{ baseBody: page, name: "v1.0.0", version: "1.0.0" },
		{ token: "t", fetchImpl: byShape(more) }
	);
	eq([sameBody(again, page), more.length], [true, 2], "the sync over an existing page: the same body, so nothing to patch");
	const fromChangelog = await buildReleaseBodyOutsideCode(
		{ changelog: "# v1.0.0\n\nUses @param.", baseBody: pr, name: "v1.0.0", version: "1.0.0" },
		{ token: "t", fetchImpl: byShape([]) }
	);
	eq(
		fromChangelog.includes("Uses `@param`.") && fromChangelog.includes("- @contributor-one"),
		true,
		"changelog file: its mentions wrapped, the Contributors block carried over live"
	);

	// The changelog action's own call.
	globalThis.fetch = byShape([]);
	const notes = await neutralizeNotes(body, "t");
	eq(notes, pr, "the changelog action gives the same as the shared function");
	const { result, warnings } = await withLog(() => neutralizeNotes("a @param b", ""));
	eq([result, warnings.length], ["a `@param` b", 1], "no token: scanner, one warning");
	globalThis.fetch = throwingFetch;
}

console.log("\nthe callers:");
{
	const read = (rel) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
	const count = (src, re) => src.match(re)?.length ?? 0;
	const action = read("../../git/steps/generate-comprehensive-changelog/action.mjs");
	eq(
		count(action, /await neutralizeNotes\(/g),
		4,
		"changelog action: all four paths neutralize through the shared function, with the token"
	);
	eq(count(action, /await neutralizeNotes\(.*, token\)/g), 4, "changelog action: each passes its token");
	const impl = read("../api/release/create/_impl.mjs");
	eq(
		[
			/neutralizeMentionsOutsideCode\(cleaned, contributorHandles\(cleaned\), \{ token \}\)/.test(impl),
			/await normalizeReleaseBody\(body, name, tag_name, token\)/.test(impl)
		],
		[true, true],
		"release create: awaits it with the run's token"
	);
	const sync = read("../steps/sync-release-notes/action.mjs");
	eq(
		[
			count(sync, /await buildReleaseBodyOutsideCode\(/g),
			count(sync, /,\s*lookup\s*\)|^\s*lookup$/gm) >= 2 && /breaker/.test(sync),
			/[^.\w]buildReleaseBody\(/.test(sync)
		],
		[2, true, false],
		"sync: both release bodies use it with the token"
	);
	const resolve = read("../jobs/create-release/resolve-notes.mjs");
	eq(
		[
			/await buildReleaseBodyOutsideCode\(/.test(resolve),
			/token: process\.env\.GITHUB_TOKEN/.test(resolve),
			/[^.\w]buildReleaseBody\(/.test(resolve)
		],
		[true, true, false],
		"resolve-notes: uses it with GITHUB_TOKEN"
	);
	const step = read("../jobs/create-release/action.yml").match(/- name: Resolve release notes\n[\s\S]*?(?=\n {4}- name: )/)?.[0] ?? "";
	eq(/\n {8}GITHUB_TOKEN: \$\{\{ inputs\.github-token \}\}/.test(step), true, "and its step passes the token");
	eq(realCalls, 0, "the real fetch was never called");
}

if (failures > 0) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ all tests passed");
