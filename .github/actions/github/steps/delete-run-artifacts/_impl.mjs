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
