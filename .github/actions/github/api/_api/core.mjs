// Generic ESM helpers for GitHub REST API
import { debugLog } from "../../../common/common/core.mjs";

export function parseRepo(repoStr) {
	const [owner, repo] = (repoStr || "").split("/");
	if (!owner || !repo) throw new Error(`Invalid repo "${repoStr}" (expected owner/repo)`);
	return { owner, repo };
}

export async function api(method, path, body, { token, owner, repo }) {
	// Handle installation-level endpoints that don't require repo context
	const url = owner && repo ? `https://api.github.com/repos/${owner}/${repo}${path}` : `https://api.github.com${path}`;

	debugLog(`API URL: ${method} ${url}`);

	if (body) {
		debugLog("API request body:", JSON.stringify(body, null, 2));
	}

	const res = await fetch(url, {
		method,
		headers: {
			"Authorization": `Bearer ${token}`,
			"Accept": "application/vnd.github+json",
			"X-GitHub-Api-Version": "2026-03-10"
		},
		body: body ? JSON.stringify(body) : undefined
	});

	debugLog(`API response: ${res.status} ${res.statusText}`);

	if (!res.ok) {
		const text = await res.text();
		debugLog("API error response:", text);
		const error = new Error(`${method} ${path} -> ${res.status}: ${text}`);
		error.status = res.status;
		throw error;
	}

	const result = res.status === 204 ? null : await res.json();
	if (result) {
		debugLog("API success response:", JSON.stringify(result, null, 2));
	}

	return result;
}

/**
 * Paginate a GET endpoint and return all results as a single array.
 * Honors GitHub's Link headers; stops at maxPages as a safety cap.
 * Tracks X-RateLimit-Remaining and aborts (returning what's been collected
 * so far) if remaining drops below `rateLimitFloor`. Used by the stale
 * sweep and any other action that walks a paginated listing.
 *
 * @param {string} path - GET path including any base query params; pagination is appended.
 * @param {object} ctx - { token, owner, repo, maxPages?, perPage?, rateLimitFloor? }
 * @returns {Promise<{items: any[], rateLimitedOut: boolean, lastRemaining: number}>}
 */
export async function paginate(path, ctx) {
	const { token, owner, repo, maxPages = 50, perPage = 100, rateLimitFloor = 200 } = ctx;
	const items = [];
	let rateLimitedOut = false;
	let lastRemaining = Infinity;

	for (let page = 1; page <= maxPages; page++) {
		const sep = path.includes("?") ? "&" : "?";
		const url =
			owner && repo
				? `https://api.github.com/repos/${owner}/${repo}${path}${sep}per_page=${perPage}&page=${page}`
				: `https://api.github.com${path}${sep}per_page=${perPage}&page=${page}`;
		debugLog(`paginate GET ${url}`);
		const res = await fetch(url, {
			headers: {
				"Authorization": `Bearer ${token}`,
				"Accept": "application/vnd.github+json",
				"X-GitHub-Api-Version": "2026-03-10"
			}
		});
		if (!res.ok) {
			const text = await res.text();
			throw new Error(`paginate GET ${path} (page ${page}) -> ${res.status}: ${text}`);
		}
		const remaining = Number(res.headers.get("x-ratelimit-remaining") || Infinity);
		lastRemaining = remaining;
		const batch = await res.json();
		if (!Array.isArray(batch)) {
			throw new Error(`paginate: expected array response, got ${typeof batch}`);
		}
		items.push(...batch);
		if (batch.length < perPage) break;
		if (remaining < rateLimitFloor) {
			console.log(
				`::warning::Rate limit remaining=${remaining} below floor=${rateLimitFloor}; aborting pagination at page ${page} with ${items.length} items collected.`
			);
			rateLimitedOut = true;
			break;
		}
	}
	return { items, rateLimitedOut, lastRemaining };
}

export async function revokeAppToken(token) {
	try {
		await api("DELETE", "/installation/token", null, { token });
		debugLog("Token revoked successfully");
	} catch (error) {
		console.warn(`Token revocation failed: ${error.message}`);
	}
}

/**
 * Extract the `rel="next"` URL from a Link header.
 * @private
 * @param {string|null} link
 * @returns {string|null}
 */
function linkHeaderNext(link) {
	if (!link) return null;
	for (const part of String(link).split(",")) {
		const segments = part.split(";");
		const ref = segments[0]?.trim().replace(/^</, "").replace(/>$/, "") || "";
		if (segments.some((segment) => /\s*rel="next"/.test(segment))) return ref;
	}
	return null;
}

/**
 * Paginate an endpoint that ignores `page` and uses Link-header cursors
 * instead (e.g. the repository activity feed): follow `rel="next"` until it
 * disappears, capped at `maxPages` pages. A hit cap is reported so the
 * caller can treat the listing as partial.
 * @public
 * @param {string} path - API path, optionally with a query string.
 * @param {object} ctx
 * @param {string} ctx.token
 * @param {string} [ctx.owner]
 * @param {string} [ctx.repo]
 * @param {number} [ctx.maxPages=10]
 * @param {number} [ctx.rateLimitFloor=200]
 * @returns {Promise<{items: any[], rateLimitedOut: boolean, pagesCapped: boolean}>}
 */
export async function paginateByLink(path, ctx) {
	const { token, owner, repo, maxPages = 10, rateLimitFloor = 200 } = ctx;
	const base = owner && repo ? `https://api.github.com/repos/${owner}/${repo}` : "https://api.github.com";
	let url = `${base}${path}`;
	const baseOrigin = new URL(url).origin;
	const items = [];
	let rateLimitedOut = false;
	for (let page = 1; page <= maxPages; page++) {
		// Never send the token to an origin the Link header pointed somewhere
		// else: a next URL off the API base's origin is refused up front and
		// the walk reports a partial listing.
		if (page > 1) {
			let nextOrigin;
			try {
				nextOrigin = new URL(url).origin;
			} catch {
				nextOrigin = "?";
			}
			if (nextOrigin !== baseOrigin) {
				console.log(
					`::warning::Refusing to follow the listing's next URL (origin ${nextOrigin} != ${baseOrigin}); the listing stays partial.`
				);
				return { items, rateLimitedOut, pagesCapped: true };
			}
		}
		const res = await fetch(url, {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2026-03-10"
			}
		});
		if (!res.ok) {
			const text = await res.text();
			throw new Error(`paginateByLink GET ${path} (page ${page}) -> ${res.status}: ${text}`);
		}
		const remaining = Number(res.headers.get("x-ratelimit-remaining") || Infinity);
		if (remaining < rateLimitFloor) {
			console.log(
				`::warning::Rate limit remaining=${remaining} below floor=${rateLimitFloor}; aborting the listing at page ${page} with ${items.length} items collected.`
			);
			rateLimitedOut = true;
			return { items, rateLimitedOut, pagesCapped: false };
		}
		const batch = await res.json();
		if (!Array.isArray(batch)) throw new Error(`paginateByLink: expected array response, got ${typeof batch}`);
		items.push(...batch);
		const next = linkHeaderNext(res.headers.get("link"));
		if (!next) return { items, rateLimitedOut, pagesCapped: false };
		url = next;
	}
	return { items, rateLimitedOut, pagesCapped: true };
}
