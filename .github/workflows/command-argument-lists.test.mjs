#!/usr/bin/env node
// Values are passed to commands as an argument list: no execSync, exec or sh
// call (nor gitCommand) takes a command string built from a value.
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

/** The calls in `source` that build a command string. */
function builtCommands(source) {
	const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
	const found = [];
	// `.exec(` on anything but a child_process namespace is RegExp.exec.
	const call = /(?<![\w$])(execSync|sh|gitCommand|(?<!\.)exec|(?<=\b(?:cp|childProcess|child_process)\.)exec)\s*\(/g;
	let match;
	while ((match = call.exec(code))) {
		if (/function\s+$/.test(code.slice(0, match.index))) continue;
		const argument = firstArgument(code, match.index + match[0].length - 1);
		const interpolated = argument.startsWith("`") && argument.includes("${");
		const joined = /(["'`]\s*\+)|(\+\s*["'`])/.test(argument);
		const commandString = match[1] === "gitCommand" && /^["'`]/.test(argument);
		if (interpolated || joined || commandString) found.push(`${match[1]}(${argument})`);
	}
	return found;
}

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
	'gitCommand("git tag -l");'
])
	ok(`reported: ${line}`, builtCommands(line).length === 1);
for (const line of [
	'execSync("git fetch --tags --force", { env: { ...process.env } });',
	"exec(testCommand);",
	"PATTERN.exec(`${a}`);",
	'gitCommand(["tag", "-l", name]);',
	'runFile("git", ["tag", `refs/tags/${name}`]);',
	"// execSync(`git ${x}`)"
])
	ok(`allowed: ${line}`, builtCommands(line).length === 0);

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
const violations = files.flatMap((file) =>
	builtCommands(fs.readFileSync(file, "utf8")).map((call) => `${path.relative(root, file)}: ${call}`)
);
ok("action and script sources are scanned", files.length > 100, `only ${files.length}`);
ok("no command string is built from a value", violations.length === 0, violations.join("\n     "));

if (failures) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("command-argument-lists: all checks passed");
