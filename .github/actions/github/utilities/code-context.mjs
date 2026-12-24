/**
 * @fileoverview Tell where each match of a pattern sits in a Markdown text
 * (code, attribute, prose), by asking GitHub's own Markdown API instead of
 * parsing Markdown here.
 *
 * Each match is swapped for a unique letters-only marker, the marked text is
 * rendered once with `POST /markdown` (mode `gfm`), and the HTML says where each
 * marker landed: inside `<code>` or `<pre>`, in a tag attribute, in plain text,
 * not at all, or more than once. Any failure returns `null` from
 * {@link findCodeMatches}; the caller falls back to its own scanner, so a lookup
 * problem never fails a release.
 *
 * @module @cldmv/.github.github.utilities.code-context
 */

import { randomBytes } from "node:crypto";

/** Markdown API endpoint. */
export const MARKDOWN_API_URL = "https://api.github.com/markdown";

/** How long the lookup may take before it is given up, in milliseconds. */
export const LOOKUP_TIMEOUT_MS = 15000;

/** Largest marked text sent, in bytes; the API refuses much larger bodies. */
export const MAX_TEXT_BYTES = 400000;

/**
 * Name of marker number `index`: a letters-only string made of `prefix` and a
 * fixed-width index, so no marker is a prefix of another.
 * @param {string} prefix - Letters shared by all markers of one lookup.
 * @param {number} index - Marker number.
 * @returns {string} Marker.
 */
function markerName(prefix, index) {
	let n = index;
	let tail = "";
	for (let i = 0; i < 4; i++) {
		tail = String.fromCharCode(97 + (n % 26)) + tail;
		n = Math.floor(n / 26);
	}
	return prefix + tail;
}

/**
 * Pick a marker prefix that does not occur in `text`.
 * @param {string} text - Text the markers go into.
 * @returns {string} Letters-only prefix.
 */
function pickPrefix(text) {
	const lower = text.toLowerCase();
	for (;;) {
		// Each hex digit maps to one of 16 letters: no modulo, so no digit is likelier than another.
		const letters = [...randomBytes(7).toString("hex")].map((digit) => "abcdefghijklmnop"[Number.parseInt(digit, 16)]).join("");
		const prefix = `q${letters}`;
		if (!lower.includes(prefix)) return prefix;
	}
}

/**
 * Replace each match by a marker.
 * @param {string} text - Original text.
 * @param {RegExpMatchArray[]} matches - Matches of a global pattern on `text`.
 * @param {string} prefix - Marker prefix.
 * @returns {{ marked: string, markers: string[] }} Marked text and the marker of each match.
 */
export function markMatches(text, matches, prefix) {
	let marked = "";
	let at = 0;
	const markers = matches.map((m, i) => {
		const marker = markerName(prefix, i);
		marked += text.slice(at, m.index) + marker;
		at = m.index + m[0].length;
		return marker;
	});
	return { marked: marked + text.slice(at), markers };
}

/**
 * Say where each marker landed in the rendered HTML.
 * - `code`: exactly once, as text inside `<code>` or `<pre>`.
 * - `attr`: only in tag attributes (a link target, an image source, a reference
 *   definition used several times), or in the text of a link whose target holds
 *   the same marker (an autolinked URL).
 * - `text`: exactly once, as ordinary text.
 * - `missing` / `repeated`: not at all, or more than once in any other way.
 * @param {string} html - Rendered HTML.
 * @param {string[]} markers - Markers to look for.
 * @returns {Array<"code"|"attr"|"text"|"missing"|"repeated">} One entry per marker.
 */
export function markerContexts(html, markers) {
	const seen = new Map(markers.map((m) => [m, []]));
	const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)[^>]*>|<!--[\s\S]*?--!?>|[^<]+|</g;
	const markerRe = new RegExp(markers.length ? markers.join("|") : "(?!)", "g");
	let depth = 0;
	let anchor = new Set();
	for (const piece of html.matchAll(re)) {
		const [whole, closing, name] = piece;
		const isTag = name !== undefined;
		const lower = isTag ? name.toLowerCase() : "";
		if (isTag && (lower === "code" || lower === "pre")) {
			if (closing) depth = Math.max(0, depth - 1);
			else if (!whole.endsWith("/>")) depth++;
		}
		if (isTag && lower === "a") anchor = closing ? new Set() : new Set(whole.match(markerRe) ?? []);
		for (const hit of whole.matchAll(markerRe)) {
			seen.get(hit[0]).push(isTag ? "attr" : anchor.has(hit[0]) ? "attr" : depth > 0 ? "code" : "text");
		}
	}
	return markers.map((m) => {
		const hits = seen.get(m);
		if (!hits.length) return "missing";
		if (hits.every((h) => h === "attr")) return "attr";
		return hits.length > 1 ? "repeated" : hits[0];
	});
}

/**
 * Find where each match of `pattern` in `text` sits, using GitHub's Markdown API.
 * @param {string} text - Markdown text.
 * @param {RegExp} pattern - Global pattern for the matches to classify.
 * @param {object} [options]
 * @param {string} [options.token] - GitHub token; without one there is no lookup.
 * @param {(match: RegExpMatchArray) => boolean} [options.filter] - Keep only matches it accepts; the others are not sent.
 * @param {typeof fetch} [options.fetchImpl] - fetch to use (default: global fetch).
 * @param {number} [options.timeoutMs] - Request timeout.
 * @param {string} [options.url] - Endpoint (default: the public Markdown API).
 * @param {string} [options.prefix] - Fixed marker prefix, for tests.
 * @param {{ failures: number, limit?: number }} [options.breaker] - Shared across calls: counts failures in a row; at `limit` (2) no more requests are made.
 * @param {string} [options.fallback] - What the caller does on failure, for the warning.
 * @returns {Promise<{ matches: RegExpMatchArray[], contexts: string[] } | null>} The kept matches and where each sits (see {@link markerContexts}); no matches when there is nothing to look up (no request); `null` after a failure, with one `::warning::` printed.
 */
export async function findCodeMatches(text, pattern, options = {}) {
	const { token, filter, breaker, fetchImpl = globalThis.fetch, timeoutMs = LOOKUP_TIMEOUT_MS, url = MARKDOWN_API_URL } = options;
	const matches = [...text.matchAll(pattern)].filter((m) => !filter || filter(m));
	if (!matches.length) return { matches, contexts: [] };
	// A run that asks many times (the release-notes sync) stops after a few failures in a row.
	if (breaker && breaker.failures >= (breaker.limit ?? 2)) {
		if (!breaker.reported)
			console.log(
				`::warning::Stopped asking GitHub which release-note mentions are code after ${breaker.failures} failures in a row; ${options.fallback || "using the fallback"} for the rest of the run.`
			);
		breaker.reported = true;
		return null;
	}
	try {
		if (!token) throw new Error("no token");
		const prefix = options.prefix ?? pickPrefix(text);
		if (options.prefix && text.toLowerCase().includes(prefix)) throw new Error("marker occurs in the text");
		if (matches.length > 26 ** 4) throw new Error("too many mentions");
		const { marked, markers } = markMatches(text, matches, prefix);
		if (Buffer.byteLength(marked) > MAX_TEXT_BYTES) throw new Error("text is over the size limit");
		const res = await fetchImpl(url, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "text/html",
				"Content-Type": "application/json",
				"User-Agent": "cldmv-release-notes",
				"X-GitHub-Api-Version": "2026-03-10"
			},
			body: JSON.stringify({ text: marked, mode: "gfm" }),
			signal: AbortSignal.timeout(timeoutMs)
		});
		if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
		const html = await res.text();
		if (typeof html !== "string" || !html.trim()) throw new Error("empty reply");
		const contexts = markerContexts(html, markers);
		if (contexts.every((c) => c === "missing")) throw new Error("no marker in the reply");
		if (breaker) breaker.failures = 0;
		return { matches, contexts };
	} catch (err) {
		if (breaker) breaker.failures++;
		console.log(
			`::warning::Could not ask GitHub which release-note mentions are code (${err?.message || err}); ${options.fallback || "using the fallback"}.`
		);
		return null;
	}
}
