/**
 * @fileoverview Pure decision for the browser coverage legs (#696): whether
 * they run, the normalised browser list, and whether the coverage job should
 * drop its merge command. A skip is a pass: the legs' job is skipped and the
 * coverage job runs as it did before browser coverage existed.
 * @module @cldmv/.github.actions.coverage.steps.browser-coverage-plan.plan
 */

// Flags that point the package manager at another package. The script then
// lives in that package's package.json, not the root one, so the command is
// run as written instead of checked here.
const otherPackage = /^(?:-w|--workspace(?:=.*)?|--workspaces|--filter(?:=.*)?|-F|-C|--prefix(?:=.*)?|--dir(?:=.*)?|--cwd(?:=.*)?|-r|--recursive)$/;
// Flags that take a separate value, so the token after them isn't the script.
const takesValue = /^(?:-w|--workspace|--filter|-F|-C|--prefix|--dir|--cwd|--loglevel)$/;

/**
 * The npm script a command runs, when it is `npm|pnpm|yarn run[-script]
 * [flags] <script>` or `npm test` / `npm t`, after any leading `env` and
 * `NAME=value` assignments. Anything else (npx, node, a pnpm/yarn shorthand,
 * a shell pipeline) returns null and is run as written. So does a command
 * aimed at another workspace package (`-w`, `--filter`, `--prefix`, ...).
 * @param {string} command
 * @returns {string|null}
 */
export function scriptName(command) {
	let rest = String(command || "").trim();
	const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/;
	for (;;) {
		if (/^env\s+/.test(rest)) rest = rest.replace(/^env\s+/, "");
		else if (assignment.test(rest)) rest = rest.replace(assignment, "");
		else break;
	}
	// Only the first command of a chain or pipeline.
	const tokens = rest.split(/\s*(?:&&|\|\||;|\|)\s*/)[0].split(/\s+/).filter(Boolean);
	const [tool, verb, ...args] = tokens;
	if (!["npm", "pnpm", "yarn"].includes(tool)) return null;
	if (tokens.some((token) => otherPackage.test(token))) return null;
	if (tool === "npm" && (verb === "test" || verb === "t") ) return "test";
	if (verb !== "run" && verb !== "run-script") return null;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--") return null;
		if (args[i].startsWith("-")) {
			if (takesValue.test(args[i])) i++;
			continue;
		}
		return args[i];
	}
	return null;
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
	const raw = String(browsers || "").trim();

	// Browser coverage never asked for: the merge command, if any, still runs
	// on its own.
	if (raw === "" || /^\[\s*\]$/.test(raw)) return { run: false, browsers: [], skipMerge: false };

	// The switches win over everything else, a malformed list included.
	if (truthy(skip)) return skipped("skip_browser_coverage is set; skipping the browser coverage legs.");
	if (truthy(skipVariable)) return skipped("CLDMV_SKIP_BROWSER_COVERAGE is set; skipping the browser coverage legs.");

	let list;
	try {
		list = JSON.parse(raw);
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
	if (list.length === 0) return skipped("browser_coverage_browsers lists no browsers; skipping the browser coverage legs.");

	// package.json is read only from here on, so a skip never depends on it.
	const readScripts = typeof scripts === "function" ? scripts : () => scripts;
	const missing = (cmd) => {
		const name = scriptName(cmd);
		if (!name) return null;
		const found = readScripts();
		return found && Object.hasOwn(found, name) ? null : name;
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
