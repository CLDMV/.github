/**
 * @fileoverview Pure selection for delete-run-artifacts: which of a run's
 * artifacts match the given name patterns. Each pattern must match the whole
 * name, so `coverage-shard-[0-9]+` never takes `coverage-shard-1-extra` or
 * a `coverage-browser-*` artifact.
 * @module @cldmv/.github.github.steps.delete-run-artifacts.impl
 */

/**
 * Parse the newline-separated pattern input into anchored regular expressions.
 * @public
 * @param {string} input
 * @returns {RegExp[]}
 */
export function parsePatterns(input) {
	return String(input || "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((source) => new RegExp(`^(?:${source})$`));
}

/**
 * The artifacts whose names match one of the patterns. Expired artifacts are
 * left out: they're already gone from storage.
 * @public
 * @param {{ id: number, name: string, expired?: boolean }[]} artifacts
 * @param {RegExp[]} patterns
 * @returns {{ id: number, name: string }[]}
 */
export function selectArtifacts(artifacts, patterns) {
	if (!patterns.length) return [];
	return artifacts.filter((a) => !a.expired && patterns.some((re) => re.test(a.name))).map(({ id, name }) => ({ id, name }));
}

/**
 * Classify a failed delete from the shared api() helper's error message
 * (`DELETE <path> -> <status>: <body>`): `gone` for 404 (already deleted),
 * `ratelimited` for a 429 or a 403 that names a rate limit, `forbidden` for
 * any other 403 (the token has no Actions write), `error` otherwise.
 * @public
 * @param {string} message
 * @returns {"gone" | "forbidden" | "ratelimited" | "error"}
 */
export function classifyDeleteError(message) {
	const text = String(message);
	const status = text.match(/ -> (\d{3}):/)?.[1];
	if (status === "404") return "gone";
	if (status === "429" || (status === "403" && /rate limit/i.test(text))) return "ratelimited";
	if (status === "403") return "forbidden";
	return "error";
}
