#!/usr/bin/env node
// Values are passed to commands as an argument list: execSync and exec take
// only a plain string literal (or a call listed below), nothing runs through a
// shell option or `-c`, and no `run:` block of an action takes an expression
// from inputs, steps or the event.
// Run: node .github/workflows/command-argument-lists.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The text of the first argument of the call whose "(" is at `open`. */
function firstArgument(code, open) {
	let depth = 0;
	let quote = "";
	for (let i = open + 1; i < code.length; i++) {
		const ch = code[i];
		if (quote) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
		else if ("([{".includes(ch)) depth++;
		else if (")]}".includes(ch)) {
			if (depth === 0) return code.slice(open + 1, i).trim();
			depth--;
		} else if (ch === "," && depth === 0) return code.slice(open + 1, i).trim();
	}
	return code.slice(open + 1).trim();
}

// Calls whose command is not a literal, by file and first argument.
const EXCEPTIONS = [
	[".github/actions/common/common/core.mjs", "execSync(cmd)", "the exec helper itself; its callers are checked"],
	[".github/actions/common/steps/build-project/action.mjs", "exec(buildCommand)", "the repo's configured build command"],
	[".github/actions/common/steps/run-tests/action.mjs", "exec(testCommand)", "the repo's configured test command"],
	[".github/actions/npm/steps/install-dependencies/action.mjs", "exec(cmd)", "installCommand() returns fixed commands"],
	[
		".github/actions/npm/steps/create-package/action.mjs",
		'execSync(pm === "yarn" ? "yarn pack" : pm === "pnpm" ? "pnpm pack" : "npm pack")',
		"one of three fixed commands, picked by the repo's package manager"
	],
	[".github/actions/npm/utilities/corepack/enable.mjs", "execSync(cmd)", "its two callers pass fixed commands"],
	[".github/actions/git/steps/find-divergence/action.mjs", "execSync(cmd)", "inside tryGit; its callers are checked"],
	[".github/actions/github/jobs/create-release-pr/divergence.mjs", "execSync(cmd)", "inside tryGit; its callers are checked"],
	[".github/workflows/provenance-test-kit.mjs", 'spawn("bash", ["-c"', "test helper that runs a workflow's run block"]
];

/** Whether `argument` is one string literal with nothing filled in. */
const isLiteral = (argument) => /^(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\$]|\\.|\$(?!\{))*`)$/.test(argument);

/** The calls in `source` that don't pass their values as an argument list. */
function builtCommands(source) {
	const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
	const found = [];
	// `.exec(` on anything but a child_process namespace is RegExp.exec.
	const call = /(?<![\w$])(execSync|sh|tryGit|gitCommand|(?<!\.)exec|(?<=\b(?:cp|childProcess|child_process)\.)exec)\s*\(/g;
	let match;
	while ((match = call.exec(code))) {
		if (/function\s+$/.test(code.slice(0, match.index))) continue;
		const argument = firstArgument(code, match.index + match[0].length - 1);
		// gitCommand takes an array, so only a string built or written in place is wrong there.
		// Each tryGit takes either a command string or an array.
		const list = /^\[[\s\S]*\]$/.test(argument);
		const wrong =
			match[1] === "gitCommand"
				? /^["'`]/.test(argument) || /\.join\(\s*["'`] ["'`]\s*\)$/.test(argument)
				: !isLiteral(argument) && !(match[1] === "tryGit" && list);
		if (wrong) found.push(`${match[1]}(${argument})`);
	}
	for (const shell of code.matchAll(/\bshell\s*:\s*true\b/g)) found.push(shell[0]);
	const viaShell =
		/(?<![\w$])(?:spawnSync|spawn|execFileSync|execFile|runFile)\s*\(\s*["'`](?:\/(?:usr\/)?bin\/)?(?:sh|bash|dash|zsh|cmd|cmd\.exe|pwsh|powershell)["'`]\s*,\s*\[[^\]]*?["'`](?:-[a-z]*c|\/c|-Command)["'`]/g;
	for (const run of code.matchAll(viaShell)) found.push(run[0]);
	return found;
}

/** The `run:` blocks of an action.yml, as text. */
function runBlocks(source) {
	const lines = source.split("\n");
	const blocks = [];
	for (let i = 0; i < lines.length; i++) {
		const match = lines[i].match(/^(\s*(?:- )?)run:\s*(.*)$/);
		if (!match) continue;
		const body = [match[2]];
		if (/^[|>]/.test(match[2])) {
			while (i + 1 < lines.length && (!lines[i + 1].trim() || lines[i + 1].search(/\S/) > match[1].length)) body.push(lines[++i]);
		}
		blocks.push(body.join("\n"));
	}
	return blocks;
}

// Expressions a `run:` block may hold, by action.
const RUN_EXCEPTIONS = {
	// Boolean permission flags, only compared with "true".
	".github/actions/github/steps/create-app-token/action.yml": /^inputs\.permission_\w+$/
};

/** The input, step and event expressions in the `run:` blocks of `source`. */
const runExpressions = (source, allowed) =>
	runBlocks(source)
		.flatMap((block) => [...block.matchAll(/\$\{\{\s*((?:inputs\.|steps\.|github\.event)[^}]*?)\s*\}\}/g)])
		.map((match) => match[1])
		.filter((expression) => !allowed?.test(expression));

let failures = 0;
const ok = (name, condition, detail = "") => {
	if (condition) return console.log(`  ✅ ${name}`);
	failures++;
	console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
};

console.log("fixtures:");
for (const line of [
	"execSync(`git tag ${name}`);",
	'execSync("git tag " + name);',
	'execSync(command + " -f");',
	'sh(`git rev-list -n 1 "${ref}"`);',
	"exec(`npm version ${version}`);",
	"childProcess.exec(`ls ${dir}`);",
	'gitCommand("git tag -l");',
	'const command = "git tag " + name; execSync(command);',
	"const command = `git tag ${name}`; exec(command);",
	'execSync(["git", "tag", name].join(" "));',
	'execSync("git tag ".concat(name));',
	'gitCommand(["tag", name].join(" "));',
	"tryGit(`git merge-base HEAD ${ref}`);",
	"spawnSync(command, { shell: true });",
	'spawnSync("bash", ["-c", command]);',
	'spawn("/bin/sh", ["-c", command]);',
	'runFile("sh", ["-c", command]);',
	'execFileSync("bash", ["-eo", "pipefail", "-c", command]);',
	'execFileSync("cmd", ["/c", command]);'
])
	ok(`reported: ${line}`, builtCommands(line).length === 1);
for (const line of [
	'execSync("git fetch --tags --force", { env: { ...process.env } });',
	"execSync(`git log --grep='^release:' -n 1`);",
	'spawnSync("bash", [script, name]);',
	'tryGit("git merge-base HEAD origin/main");',
	'tryGit(["show", `${commit}:package.json`]);',
	"PATTERN.exec(`${a}`);",
	'gitCommand(["tag", "-l", name]);',
	'runFile("git", ["tag", `refs/tags/${name}`]);',
	"// execSync(`git ${x}`)"
])
	ok(`allowed: ${line}`, builtCommands(line).length === 0);
for (const yaml of [
	'    run: echo "${{ inputs.name }}"',
	'    - run: |\n        echo hi\n\n        x="${{ steps.a.outputs.b }}"\n',
	"      run: >\n        echo ${{ github.event.pull_request.title }}"
])
	ok(`reported: ${JSON.stringify(yaml)}`, runExpressions(yaml).length === 1);
for (const yaml of [
	'    env:\n      A: ${{ inputs.a }}\n    run: node "${{ github.action_path }}/action.mjs"',
	'    run: |\n      echo "$A"\n    env:\n      A: ${{ inputs.a }}'
])
	ok(`allowed: ${JSON.stringify(yaml)}`, runExpressions(yaml).length === 0);

console.log("this repo:");
function* sources(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules") yield* sources(full);
		} else if (/\.(mjs|js)$/.test(entry.name) && !/(^|[.-])(test|e2e)\.(mjs|js)$/.test(entry.name)) yield full;
	}
}
const files = [...sources(path.join(root, ".github")), ...sources(path.join(root, "scripts"))];
const relative = (file) => path.relative(root, file).split(path.sep).join("/");
const used = new Set();
const excepted = (file, call) => EXCEPTIONS.find(([where, text]) => where === file && call === text);
const violations = files.flatMap((file) =>
	builtCommands(fs.readFileSync(file, "utf8")).flatMap((call) => {
		const entry = excepted(relative(file), call);
		if (!entry) return [`${relative(file)}: ${call}`];
		used.add(entry);
		return [];
	})
);
ok("action and script sources are scanned", files.length > 100, `only ${files.length}`);
ok("no command string is built from a value", violations.length === 0, violations.join("\n     "));
const stale = EXCEPTIONS.filter((entry) => !used.has(entry)).map(([where, text]) => `${where}: ${text}`);
ok("every exception is still in use", stale.length === 0, stale.join("\n     "));

function* actionFiles(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) yield* actionFiles(full);
		else if (entry.name === "action.yml") yield full;
	}
}
const actionYmls = [...actionFiles(path.join(root, ".github", "actions"))];
const expressions = actionYmls.flatMap((file) =>
	runExpressions(fs.readFileSync(file, "utf8"), RUN_EXCEPTIONS[relative(file)]).map((found) => `${relative(file)}: ${found}`)
);
ok("action.yml files are scanned", actionYmls.length > 50, `only ${actionYmls.length}`);
ok("no run block takes an input, step or event expression", expressions.length === 0, expressions.join("\n     "));

if (failures) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("command-argument-lists: all checks passed");
