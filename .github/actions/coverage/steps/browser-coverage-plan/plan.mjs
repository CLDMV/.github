/**
 * @fileoverview Pure decision for the browser coverage legs (#696): whether
 * they run, the normalised browser list, and whether the coverage job should
 * drop its merge command. A skip is a pass: the legs' job is skipped and the
 * coverage job runs as it did before browser coverage existed.
 * @module @cldmv/.github.actions.coverage.steps.browser-coverage-plan.plan
 */

/**
 * The npm script a command runs, if it is a plain `npm|pnpm|yarn run <script>`
 * after any leading `NAME=value` environment assignments. Anything else
 * (npx, node, a shell pipeline) returns null and is run as written.
 * @param {string} command
 * @returns {string|null}
 */
export function scriptName(command) {
	let rest = String(command || "").trim();
	const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/;
	while (assignment.test(rest)) rest = rest.replace(assignment, "");
	const match = rest.match(/^(?:npm|pnpm|yarn) run(?:-script)? ([^\s;&|]+)/);
	return match ? match[1] : null;
}

const truthy = (value) => ["1", "true", "yes"].includes(String(value || "").trim().toLowerCase());

/**
 * @param {object} options
 * @param {string} options.browsers - the JSON list as given
 * @param {string} options.command - browser_coverage_command
 * @param {string} options.mergeCommand - coverage_merge_command
 * @param {string|boolean} options.skip - skip_browser_coverage
 * @param {string} options.skipVariable - CLDMV_SKIP_BROWSER_COVERAGE
 * @param {Record<string,string>|null} options.scripts - package.json scripts, null when there is no package.json
 * @returns {{run: boolean, browsers: string[], skipMerge: boolean, notice?: string, warning?: string, error?: string}}
 */
export function plan({ browsers, command, mergeCommand, skip, skipVariable, scripts }) {
	const skipped = (message, level = "notice") => ({ run: false, browsers: [], skipMerge: true, [level]: message });

	let list;
	try {
		list = JSON.parse(String(browsers || "").trim() || "[]");
	} catch {
		return { run: false, browsers: [], skipMerge: true, error: `browser_coverage_browsers is not valid JSON: ${browsers}` };
	}
	if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string")) {
		return { run: false, browsers: [], skipMerge: true, error: `browser_coverage_browsers must be a JSON list of browser names, got: ${browsers}` };
	}
	list = [...new Set(list.map((entry) => entry.trim()).filter(Boolean))];
	const bad = list.find((entry) => !/^[A-Za-z0-9._-]+$/.test(entry));
	if (bad) {
		return { run: false, browsers: [], skipMerge: true, error: `browser_coverage_browsers entry "${bad}" may only use letters, digits, ".", "_" and "-" (it names the job and the artifact).` };
	}
	// An empty list means browser coverage was never asked for: the merge
	// command, if any, still runs on its own.
	if (list.length === 0) return { run: false, browsers: [], skipMerge: false };

	if (truthy(skip)) return skipped("skip_browser_coverage is set; skipping the browser coverage legs.");
	if (truthy(skipVariable)) return skipped("CLDMV_SKIP_BROWSER_COVERAGE is set; skipping the browser coverage legs.");

	const missing = (cmd) => {
		const name = scriptName(cmd);
		return name && !(scripts && Object.hasOwn(scripts, name)) ? name : null;
	};
	if (!String(command || "").trim()) return skipped("browser_coverage_command is empty; skipping the browser coverage legs.");
	const missingLeg = missing(command);
	if (missingLeg) return skipped(`No "${missingLeg}" script in package.json; skipping the browser coverage legs.`);
	// Nothing would read the legs' output without a merge, so running them
	// would only cost time.
	if (!String(mergeCommand || "").trim()) {
		return skipped("browser_coverage_browsers is set but coverage_merge_command is empty, so nothing would merge the legs; skipping them.", "warning");
	}
	const missingMerge = missing(mergeCommand);
	if (missingMerge) return skipped(`No "${missingMerge}" script in package.json for coverage_merge_command; skipping the browser coverage legs.`, "warning");

	return { run: true, browsers: list, skipMerge: false };
}
