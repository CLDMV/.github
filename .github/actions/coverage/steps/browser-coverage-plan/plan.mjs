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
// Flags known to take no value, and flags known to take the next token as
// their value. Any other flag before the script name makes the name
// uncertain, so the command is run as written instead of checked.
const noValue = /^(?:-s|--silent|-q|--quiet|--if-present|--ignore-scripts|--no-bail|--reporter-silent)$/;
const takesValue = /^(?:--loglevel)$/;
// Built-in pnpm / yarn commands. `pnpm <x>` and `yarn <x>` run the script
// `<x>` when `<x>` isn't one of these.
const builtins = new Set(
	(
		"add audit autoclean bin c cache check config create dedupe deploy dlx doctor env exec explain fetch " +
		"generate-lock-entry global help i import info init install install-test it licenses link list ln login " +
		"logout ls node npm outdated owner pack patch patch-commit patch-remove plugin policies prune publish rb " +
		"rebuild remove rm root run run-script server set setup stage store tag team un uninstall unlink unplug up " +
		"update upgrade upgrade-interactive version versions why workspace workspaces x"
	).split(" ")
);

const unquote = (token) => token.replace(/^(['"])(.*)\1$/, "$2");

/**
 * The npm script one command runs, or null when it isn't a plain script run
 * this can be sure about (then it runs as written). Understood: leading `env`
 * and `NAME=value` assignments; `npm|pnpm|yarn run[-script] [flags] <script>`;
 * `npm test` / `npm t`; and `pnpm <script>` / `yarn <script>` for names that
 * aren't built-in commands (`pnpm test` and `yarn test` mean the test
 * script). A command aimed at another workspace package (`-w`, `--filter`,
 * `--prefix`, ...) or with an unknown flag before the name returns null.
 * @param {string} command - a single command, no `&&` / `;` / `|`
 * @returns {string|null}
 */
function scriptOf(command) {
	let rest = String(command || "").trim();
	const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/;
	for (;;) {
		if (/^env\s+/.test(rest)) rest = rest.replace(/^env\s+/, "");
		else if (assignment.test(rest)) rest = rest.replace(assignment, "");
		else break;
	}
	const tokens = rest.split(/\s+/).filter(Boolean).map(unquote);
	const [tool, verb, ...args] = tokens;
	if (!["npm", "pnpm", "yarn"].includes(tool) || !verb) return null;
	if (tokens.some((token) => otherPackage.test(token))) return null;
	if (verb === "test" || (tool === "npm" && verb === "t")) return "test";
	if (verb !== "run" && verb !== "run-script") {
		if (tool === "npm" || verb.startsWith("-") || builtins.has(verb)) return null;
		return verb;
	}
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--") return null;
		if (takesValue.test(args[i])) {
			i++;
			continue;
		}
		if (noValue.test(args[i]) || /^--loglevel=/.test(args[i])) continue;
		if (args[i].startsWith("-")) return null;
		return args[i];
	}
	return null;
}

/**
 * Every npm script a command line runs, one per command in a `&&` / `||` /
 * `;` / `|` chain; commands that aren't plain script runs are left out.
 * @param {string} command
 * @returns {string[]}
 */
export function scriptNames(command) {
	return String(command || "")
		.split(/\s*(?:&&|\|\||;|\|)\s*/)
		.map(scriptOf)
		.filter(Boolean);
}

/**
 * The first npm script a command line runs, or null.
 * @param {string} command
 * @returns {string|null}
 */
export function scriptName(command) {
	return scriptNames(command)[0] ?? null;
}

// Matches the job `if:` in workflow-ci.yml, which skips on 1 or true.
const truthy = (value) => ["1", "true"].includes(String(value || "").trim().toLowerCase());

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
	// Deduplicated without regard to case: the names become job and artifact
	// names, and two that differ only in case would collide.
	const seen = new Set();
	list = list
		.map((entry) => entry.trim())
		.filter((entry) => entry && !seen.has(entry.toLowerCase()) && seen.add(entry.toLowerCase()));
	const bad = list.find((entry) => !/^[A-Za-z0-9._-]+$/.test(entry));
	if (bad) {
		return { run: false, browsers: [], skipMerge: true, error: `browser_coverage_browsers entry "${bad}" may only use letters, digits, ".", "_" and "-" (it names the job and the artifact).` };
	}
	if (list.length === 0) return skipped("browser_coverage_browsers lists no browsers; skipping the browser coverage legs.");

	// package.json is read only from here on, so a skip never depends on it.
	const readScripts = typeof scripts === "function" ? scripts : () => scripts;
	const missing = (cmd) => {
		const names = scriptNames(cmd);
		if (names.length === 0) return null;
		const found = readScripts();
		return names.find((name) => !(found && Object.hasOwn(found, name))) ?? null;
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
