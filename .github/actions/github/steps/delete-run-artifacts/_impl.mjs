/**
 * @fileoverview Selection, error classification and the delete loop for
 * delete-run-artifacts. Selection picks the run's artifacts whose names match
 * the given patterns; each pattern must match the whole name, so
 * `coverage-shard-[0-9]+` never takes `coverage-shard-1-extra` or a
 * `coverage-browser-*` artifact. The delete loop gets the delete call passed
 * in, so it can be tested without the API.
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

/**
 * Delete the targets one by one. A 404 counts as already gone; a plain 403
 * (no Actions write) stops with one notice and a rate limit stops with one
 * warning, since every later delete would fail the same way; any other
 * error warns and carries on. Never throws.
 * @public
 * @param {{ id: number, name: string }[]} targets
 * @param {(id: number) => Promise<unknown>} del - deletes one artifact, throwing the api() helper's error on failure
 * @param {(line: string) => void} log
 * @returns {Promise<{ deleted: number, stopped: "" | "forbidden" | "ratelimited" }>}
 */
export async function deleteTargets(targets, del, log) {
	let deleted = 0;
	for (const { id, name } of targets) {
		try {
			await del(id);
			deleted++;
			log(`🧹 deleted ${name}`);
		} catch (error) {
			const message = String(error?.message ?? error);
			const kind = classifyDeleteError(message);
			if (kind === "gone") {
				log(`${name} was already gone`);
			} else if (kind === "forbidden") {
				log("::notice::Can't delete this run's artifacts (the token has no Actions write); they expire with their retention instead.");
				return { deleted, stopped: "forbidden" };
			} else if (kind === "ratelimited") {
				log("::warning::Rate-limited while deleting this run's artifacts; the rest expire with their retention instead.");
				return { deleted, stopped: "ratelimited" };
			} else {
				log(`::warning::Couldn't delete ${name}: ${message}`);
			}
		}
	}
	return { deleted, stopped: "" };
}
