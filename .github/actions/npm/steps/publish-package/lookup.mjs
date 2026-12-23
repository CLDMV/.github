/**
 * @fileoverview Ask a registry for the sha512 integrity of one published
 * version, with a direct request. The per-version document comes first
 * (<registry>/<name, / as %2f>/<version>); it is served uncached. The package
 * document (versions[<version>].dist.integrity) is asked in the same round
 * whatever the first answered (GitHub Packages answers 405 for the first),
 * and can be up to 5 minutes old. Used by the match step of the publish-package action.
 * @module @cldmv/.github.npm.steps.publish-package.lookup
 */

/** How long to keep asking for a version to appear, in milliseconds. Above npm's 5 minute document cache. */
export const LOOKUP_LIMIT_MS = 6 * 60 * 1000;
/** Pause between rounds, in milliseconds. */
export const LOOKUP_INTERVAL_MS = 10 * 1000;
/** Limit for a single request, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 15 * 1000;

const MAX_REDIRECTS = 3;

/**
 * @param {string} registry - Registry URL.
 * @param {string} name - Package name, scoped or not.
 * @returns {string} <registry>/<name with / as %2f>
 */
export function packageUrl(registry, name) {
	return `${registry.replace(/\/+$/, "")}/${name.replaceAll("/", "%2f")}`;
}

/**
 * @param {string} registry - Registry URL.
 * @param {string} name - Package name.
 * @param {string} version - Version.
 * @returns {string} The per-version document URL.
 */
export function versionUrl(registry, name, version) {
	return `${packageUrl(registry, name)}/${encodeURIComponent(version)}`;
}

/**
 * One GET. Redirects are followed by hand: the token goes only to the
 * registry's own origin, and stops at the first hop that leaves it.
 *
 * @param {string} url - What to fetch.
 * @param {{token: string, origin: string, timeoutMs: number}} options - Token, the registry's origin, per-request limit.
 * @returns {Promise<{status?: number, json?: any, unreadable?: boolean, path: string, error?: string}>}
 */
async function get(url, { token, origin, timeoutMs }) {
	let current = new URL(url);
	const path = current.pathname;
	let sendToken = Boolean(token) && current.origin === origin;
	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			const response = await fetch(current, {
				headers: { accept: "application/json", ...(sendToken ? { authorization: `Bearer ${token}` } : {}) },
				redirect: "manual",
				signal: AbortSignal.timeout(timeoutMs)
			});
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400 && location) {
				current = new URL(location, current);
				sendToken = sendToken && current.origin === origin;
				continue;
			}
			let json;
			let unreadable = false;
			if (response.status === 200) {
				try {
					json = await response.json();
				} catch {
					// A cut-off reply or one that is not JSON.
					unreadable = true;
				}
			} else {
				await response.body?.cancel();
			}
			return { status: response.status, json, unreadable, path };
		}
		return { path, error: "too many redirects" };
	} catch (error) {
		return {
			path,
			error: error?.name === "TimeoutError" ? `no answer within ${Math.round(timeoutMs / 1000)} s` : String(error?.message ?? error)
		};
	}
}

const SHA512 = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const pick = (value) => (typeof value === "string" && SHA512.test(value) ? value : "");

/**
 * Wait for the registry to list the version, then compare its integrity.
 *
 * @param {object} options
 * @param {string} options.registry - Registry URL the package was published to.
 * @param {string} options.name - Package name.
 * @param {string} options.version - Published version.
 * @param {string} options.expected - The packed file's `sha512-…` integrity.
 * @param {string} [options.token] - Registry token, only if the publish had one.
 * @param {number} [options.limitMs] - Total time to keep asking.
 * @param {number} [options.intervalMs] - Pause between rounds.
 * @param {number} [options.timeoutMs] - Limit per request.
 * @returns {Promise<{outcome: "match"|"differs"|"refused"|"missing", detail: string, integrity: string}>}
 */
export async function matchRegistryIntegrity({
	registry,
	name,
	version,
	expected,
	token = "",
	limitMs = LOOKUP_LIMIT_MS,
	intervalMs = LOOKUP_INTERVAL_MS,
	timeoutMs = REQUEST_TIMEOUT_MS
}) {
	const origin = new URL(registry).origin;
	const deadline = Date.now() + limitMs;
	let last = "no answer yet";
	for (;;) {
		// What this round found out, for the message if the limit is reached.
		let servedWithout = "";
		let unreadable = "";
		// Both documents are tried every round, whatever the first one answered:
		// GitHub Packages answers 405 for the per-version URL, and a 404 or a
		// document without an integrity there still leaves the package document.
		for (const [url, version_doc] of [
			[versionUrl(registry, name, version), true],
			[packageUrl(registry, name), false]
		]) {
			const answer = await get(url, { token, origin, timeoutMs });
			if (answer.error) {
				last = `${answer.error} for ${answer.path}`;
			} else if (answer.status === 401 || answer.status === 403) {
				return { outcome: "refused", integrity: "", detail: `the registry refused the lookup (HTTP ${answer.status} for ${answer.path})` };
			} else if (answer.status === 200 && answer.unreadable) {
				unreadable = answer.path;
				last = `HTTP 200 for ${answer.path} could not be read`;
			} else if (answer.status === 200) {
				// The per-version document is the version itself; the package document lists versions.
				const entry = version_doc ? answer.json : answer.json?.versions?.[version];
				const integrity = pick(entry?.dist?.integrity);
				if (integrity) {
					return integrity === expected
						? { outcome: "match", integrity, detail: "" }
						: { outcome: "differs", integrity, detail: `the digests differ (packed file ${expected}, registry ${integrity})` };
				}
				if (version_doc || (entry && typeof entry === "object")) {
					servedWithout = answer.path;
					last = `HTTP 200 for ${answer.path} lists no sha512 integrity`;
				} else {
					last = `HTTP 200 for ${answer.path} does not list version ${version} yet`;
				}
			} else {
				last = `HTTP ${answer.status} for ${answer.path}`;
			}
		}
		if (Date.now() + intervalMs >= deadline) {
			const waited = limitMs >= 60000 ? `${Math.round(limitMs / 60000)} minutes` : `${Math.round(limitMs / 1000)} s`;
			return {
				outcome: "missing",
				integrity: "",
				detail: servedWithout
					? `the registry serves the version but without any sha512 integrity (HTTP 200 for ${servedWithout}), after ${waited}`
					: unreadable
						? `the registry's answer for ${unreadable} could not be read (cut off or not JSON), after ${waited}`
						: `the version was not found with an integrity after ${waited} (last answer: ${last})`
			};
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}
