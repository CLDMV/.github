// @Project: @cldmv/.github
// @Filename: /yaml-duplicate-keys.test.mjs
// @Date: 2026-12-06
// @Author: Shinrai
// @Last modified: 2026-12-06
// @Copyright: CLDMV

// @fileoverview No mapping in a workflow, composite action or template may
// repeat a key. Generic YAML parsers keep the last value and move on, but the
// Actions runner refuses the whole file ("'env' is already defined"), so a
// repeated key passes every other check here and only fails at run time, in
// every repo that loads the file. This walks every .yml/.yaml file in the repo
// with a small block-YAML reader that tracks the keys of each mapping.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

/**
 * Repeated keys in a block-style YAML document. Each open mapping is a frame
 * holding its indent and the keys seen so far; a key at a shallower indent
 * closes deeper frames, and a list item (`- `) starts a fresh mapping for its
 * entries. Block scalars (`|`, `>`) are skipped, as are comments, flow
 * collections and document markers.
 * @param {string} text - YAML source.
 * @returns {string[]} One message per repeated key.
 */
export function duplicateKeys(text) {
	const problems = [];
	/** @type {{ indent: number, keys: Set<string> }[]} */
	const stack = [];
	let scalarIndent = -1;
	const lines = text.split("\n");
	lines.forEach((raw, i) => {
		const line = raw.replace(/\r$/, "");
		const indent = line.length - line.trimStart().length;
		const body = line.trim();
		if (scalarIndent >= 0) {
			if (body === "" || indent > scalarIndent) return;
			scalarIndent = -1;
		}
		if (body === "" || body.startsWith("#") || body === "---" || body === "...") return;
		let keyIndent = indent;
		let rest = body;
		let newItem = false;
		while (rest.startsWith("- ") || rest === "-") {
			newItem = true;
			rest = rest.slice(1).trimStart();
		}
		if (newItem) keyIndent = rest ? line.trimEnd().length - rest.length : indent + 2;
		while (stack.length && stack[stack.length - 1].indent > keyIndent) stack.pop();
		if (newItem) {
			while (stack.length && stack[stack.length - 1].indent >= keyIndent) stack.pop();
		}
		const m = /^("[^"]*"|'[^']*'|[^\s#'"{[][^:#]*?)\s*:(\s|$)/.exec(rest);
		if (!m) return;
		const key = m[1].replace(/^["']|["']$/g, "");
		let frame = stack[stack.length - 1];
		if (!frame || frame.indent < keyIndent) {
			frame = { indent: keyIndent, keys: new Set() };
			stack.push(frame);
		}
		if (frame.keys.has(key)) problems.push(`line ${i + 1}: '${key}' is already defined in this mapping`);
		frame.keys.add(key);
		const value = rest.slice(m[0].length).trim();
		if (/^[|>][-+0-9]*\s*(#.*)?$/.test(value)) scalarIndent = keyIndent;
	});
	return problems;
}

console.log("Fixtures");
ok(
	"a repeated step key is caught",
	duplicateKeys("steps:\n  - name: a\n    env:\n      A: 1\n    run: x\n    env:\n      B: 2\n").length === 1
);
ok("the same key in two list items passes", duplicateKeys("steps:\n  - name: a\n    env: {}\n  - name: b\n    env: {}\n").length === 0);
ok("the same key in sibling mappings passes", duplicateKeys("a:\n  required: false\nb:\n  required: false\n").length === 0);
ok(
	"a repeated input field is caught",
	duplicateKeys("inputs:\n  x:\n    required: false\n    default: a\n    required: true\n").length === 1
);
ok("block scalar content is ignored", duplicateKeys("run: |\n  env: 1\n  env: 2\nother: 1\n").length === 0);
ok("comments are ignored", duplicateKeys("a: 1\n# a: 2\n").length === 0);

console.log("Repository YAML");
const skip = new Set(["node_modules", ".git", "tmp", "coverage"]);
const files = [];
(function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (skip.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full);
		else if (/\.ya?ml$/.test(entry.name)) files.push(full);
	}
})(repoRoot);
let clean = 0;
for (const file of files.sort()) {
	const problems = duplicateKeys(fs.readFileSync(file, "utf8"));
	if (problems.length) ok(path.relative(repoRoot, file), false, problems.join("\n     "));
	else clean++;
}
ok(`${clean} of ${files.length} YAML files have no repeated keys`, clean === files.length);

if (failures) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nNo repeated keys.");
