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
const otherPackage =
	/^(?:-w|-ws|--workspaces?(?:=.*)?|--include-workspace-root|--filter(?:-prod)?(?:=.*)?|-F|-C|--prefix(?:=.*)?|--dir(?:=.*)?|--cwd(?:=.*)?|-r|--recursive)$/;
// Flags known to take no value, and flags known to take the next token as
// their value. Any other flag before the script name makes the name
// uncertain, so the command is run as written instead of checked.
const noValue = /^(?:-s|--silent|-q|--quiet|--if-present|--ignore-scripts|--no-bail|--reporter-silent)$/;
const takesValue = /^(?:--loglevel)$/;

const unquote = (token) => token.replace(/^(['"])(.*)\1$/, "$2");
// A script name this check can be sure of: no shell expansion, globbing or
// quoting left in it.
const plainName = /^[A-Za-z0-9@:._/+-]+$/;
// Anything that makes a command line more than one simple command (chains,
// pipes, background jobs, newlines, subshells, groups, command substitution).
const compound = /[\n\r;&|(){}`]|\$\(/;

/**
 * The npm script a single, plain command runs, when it can only mean "run
 * that script" and fails outright if the script is missing:
 * `npm run[-script] [flags] <script>`, `npm test` / `npm t`,
 * `pnpm run[-script] [flags] <script>` or `pnpm test`, after any leading
 * `env` and `NAME=value` assignments. Everything else returns null and runs
 * as written: pnpm / yarn shorthands and `yarn run` (they fall back to a
 * package binary), a command aimed at another workspace package (`-w`,
 * `-ws`, `--filter`, `--prefix`, ... or an `npm_config_*` assignment), an
 * unknown flag before the name, and a name with any shell expansion in it.
 * @param {string} command - a single command
 * @returns {string|null}
 */
function scriptOf(command, context = {}) {
	let rest = String(command || "").trim();
	const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|\S*)\s+/;
	for (;;) {
		if (/^env\s+/.test(rest)) {
			rest = rest.replace(/^env\s+/, "");
			continue;
		}
		const match = rest.match(assignment);
		if (!match) break;
		if (/^npm_config_/i.test(match[1])) return null;
		rest = rest.slice(match[0].length);
	}
	const tokens = rest.split(/\s+/).filter(Boolean).map(unquote);
	const [tool, verb, ...args] = tokens;
	if (!["npm", "pnpm"].includes(tool) || !verb) return null;
	// CI runs a leading `npm` through the repo's package manager; under yarn
	// that is `yarn run`, which falls back to a package binary. A root .npmrc
	// can also move npm to another package (workspace / workspaces / prefix).
	if (tool === "npm" && (context.packageManager === "yarn" || context.npmrcMoves)) return null;
	if (tokens.some((token) => otherPackage.test(token))) return null;
	if (verb === "test" || (tool === "npm" && verb === "t")) return "test";
	if (verb !== "run" && verb !== "run-script") return null;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--") return null;
		if (takesValue.test(args[i])) {
			i++;
			continue;
		}
		if (noValue.test(args[i]) || /^--loglevel=/.test(args[i])) continue;
		if (args[i].startsWith("-")) return null;
		const name = args[i];
		// A /regex/ selector (pnpm) and the names npm and pnpm can run with no
		// script (start falls back to `node server.js`, restart to stop and
		// start, env prints the environment) can't be checked against scripts.
		if (!plainName.test(name) || /^\/.*\/$/.test(name) || ["start", "restart", "stop", "env"].includes(name)) return null;
		return name;
	}
	return null;
}

/**
 * The npm script a command line runs, as a list of at most one: only a
 * single plain command is checked. A compound command line (chains, pipes,
 * newlines, subshells, groups, command substitution) returns [] and runs as
 * written, because a `cd` or a subshell anywhere in it can move the script
 * to another package.json.
 * @param {string} command
 * @returns {string[]}
 */
export function scriptNames(command, context = {}) {
	const text = String(command || "");
	if (compound.test(text)) return [];
	const name = scriptOf(text, context);
	return name ? [name] : [];
}

/**
 * The first npm script a command line runs, or null.
 * @param {string} command
 * @returns {string|null}
 */
export function scriptName(command, context = {}) {
	return scriptNames(command, context)[0] ?? null;
}

// Matches the job `if:` in workflow-ci.yml, which skips on 1 or true.
const truthy = (value) => ["1", "true"].includes(String(value || "").trim().toLowerCase());

/**
 * Parse a JSON list of browser names: trimmed, empty names dropped, and
 * deduplicated without regard to case, since the names become job and artifact
 * names and two that differ only in case would collide.
 *
 * @param {string} raw - the list as given
 * @param {string} input - the workflow input's name, for the error message
 * @returns {{list: string[], error?: string}}
 */
export function parseBrowsers(raw, input) {
	let list;
	try {
		list = JSON.parse(String(raw).trim() || "[]");
	} catch {
		return { list: [], error: `${input} is not valid JSON: ${raw}` };
	}
	if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string")) {
		return { list: [], error: `${input} must be a JSON list of browser names, got: ${raw}` };
	}
	const seen = new Set();
	list = list
		.map((entry) => entry.trim())
		.filter((entry) => entry && !seen.has(entry.toLowerCase()) && seen.add(entry.toLowerCase()));
	const bad = list.find((entry) => !/^[A-Za-z0-9._-]+$/.test(entry));
	if (bad) {
		return { list: [], error: `${input} entry "${bad}" may only use letters, digits, ".", "_" and "-" (it names the job and the artifact).` };
	}
	return { list };
}

/**
 * @param {object} options
 * @param {string} options.browsers - the JSON list as given
 * @param {string} options.command - browser_coverage_command
 * @param {string} options.mergeCommand - coverage_merge_command
 * @param {string|boolean} options.skip - skip_browser_coverage
 * @param {string} options.skipVariable - CLDMV_SKIP_BROWSER_COVERAGE
 * @param {Record<string,string>|null|(() => Record<string,string>|null)} options.scripts - package.json scripts (or a function returning them), null when there is no package.json
 * @param {string} [options.packageManager] - the resolved package manager (npm, pnpm or yarn)
 * @param {string} [options.npmrc] - the root .npmrc contents, if any
 * @returns {{run: boolean, browsers: string[], skipMerge: boolean, notice?: string, warning?: string, error?: string}}
 */
export function plan({ browsers, command, mergeCommand, skip, skipVariable, scripts, packageManager = "npm", npmrc = "" }) {
	const skipped = (message, level = "notice") => ({ run: false, browsers: [], skipMerge: true, [level]: message });
	// Untrimmed, matching the workflow's job conditions, which compare the raw
	// input to "" and "[]".
	const raw = String(browsers ?? "");

	// Browser coverage never asked for: the merge command, if any, still runs
	// on its own.
	// Only exactly "" or "[]" means off, the same test the workflow's job
	// conditions use; "[ ]" counts as asked for and skips below.
	if (raw === "" || raw === "[]") return { run: false, browsers: [], skipMerge: false };

	// The switches win over everything else, a malformed list included.
	if (truthy(skip)) return skipped("skip_browser_coverage is set; skipping the browser coverage legs.");
	if (truthy(skipVariable)) return skipped("CLDMV_SKIP_BROWSER_COVERAGE is set; skipping the browser coverage legs.");

	const parsed = parseBrowsers(raw, "browser_coverage_browsers");
	if (parsed.error) return { run: false, browsers: [], skipMerge: true, error: parsed.error };
	const list = parsed.list;
	if (list.length === 0) return skipped("browser_coverage_browsers lists no browsers; skipping the browser coverage legs.");

	// package.json is read only from here on, so a skip never depends on it.
	const readScripts = typeof scripts === "function" ? scripts : () => scripts;
	const context = {
		packageManager,
		npmrcMoves: /^\s*(?:workspaces?|prefix|include-workspace-root)\s*(?:\[\])?\s*=/im.test(String(npmrc || ""))
	};
	const missing = (cmd) => {
		const names = scriptNames(cmd, context);
		if (names.length === 0) return null;
		const found = readScripts();
		// No package.json (or a package.yaml / package.json5 manifest): the
		// scripts are unknown, so the command runs as written.
		if (!found) return null;
		return names.find((name) => !Object.hasOwn(found, name)) ?? null;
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
