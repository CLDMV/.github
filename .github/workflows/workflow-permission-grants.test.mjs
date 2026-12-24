// @Project: @cldmv/.github
// @Filename: /.github/workflows/workflow-permission-grants.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview GitHub refuses to start a run when a called workflow asks for
// a permission its caller doesn't grant. That includes the called workflow's
// own top-level `permissions:`, even when every job in it sets its own, and it
// includes `contents: read`: a caller job that lists other scopes grants
// `contents: none`. Checks every call to one of our workflows, from the
// workflows here and from the templates, nested calls included.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const LEVEL = { none: 0, read: 1, write: 2 };
const get = (map, key) => map?.entries?.find((e) => e.key === key)?.val;
const text = (node) => (node?.t === "scalar" ? node.value : undefined);

/** A permissions block as { scope: level }, or null when there is none. */
const scopesOf = (map) => {
	const node = get(map, "permissions");
	if (node === undefined) return null;
	if (text(node) === "{}") return {};
	if (node?.t !== "map") throw new Error(`can't read permissions: ${text(node)}`);
	const scopes = Object.fromEntries(node.entries.map((e) => [e.key, text(e.val)]));
	for (const [scope, level] of Object.entries(scopes)) if (!(level in LEVEL)) throw new Error(`unknown level ${scope}: ${level}`);
	return scopes;
};

/** Every problem in one caller: `read(name)` returns a called workflow's text. */
function problems(source, read, granted = null, trail = "") {
	// The parser takes no anchors; none of ours touches a permission or a call.
	const root = parseYaml(source.replace(/^(\s*[\w-]+:) &[\w-]+$/gm, "$1").replace(/^(\s*[\w-]+:) \*[\w-]+$/gm, "$1 alias"));
	const found = [];
	const top = scopesOf(root);
	const missing = (asked, who) => {
		if (!granted) return;
		for (const [scope, level] of Object.entries(asked ?? {})) {
			if (LEVEL[level] > LEVEL[granted[scope] ?? "none"])
				found.push(`${who} asks for ${scope}: ${level}, granted ${granted[scope] ?? "none"}`);
		}
	};
	missing(top, `${trail}top level`);
	for (const { key, val: job } of get(root, "jobs")?.entries ?? []) {
		const own = scopesOf(job);
		missing(own, `${trail}job ${key}`);
		const called = text(get(job, "uses"))?.match(/^(?:CLDMV\/\.github\/|\.\/)\.github\/workflows\/([\w.-]+\.ya?ml)(?:@|$)/)?.[1];
		if (called) found.push(...problems(read(called), read, own ?? top ?? granted, `${trail}${key} -> ${called} `));
	}
	return found;
}

console.log("the check itself:");
const called = (top, job) => `on:\n    workflow_call:\n${top}jobs:\n    a:\n${job}        runs-on: x\n`;
const caller = (grant) => `jobs:\n    c:\n${grant}        uses: CLDMV/.github/.github/workflows/w.yml@v4\n`;
const signing = "        permissions:\n            id-token: write\n";
const read = "permissions:\n    contents: read\n";
ok(
	"a top-level contents: read the caller doesn't grant is found, though the job sets its own",
	problems(caller(signing), () => called(read, signing)).join() === "c -> w.yml top level asks for contents: read, granted none"
);
ok(
	"it's fine once the caller grants it",
	problems(caller(`${signing}            contents: read\n`), () => called(read, signing)).length === 0
);
ok("a caller without permissions of its own isn't judged", problems(caller(""), () => called(read, signing)).length === 0);
ok(
	"read isn't enough for write",
	problems(caller("        permissions:\n            id-token: read\n"), () => called("", signing)).length === 1
);
ok(
	"a nested call is judged by the job that makes it",
	problems(caller(signing), (n) =>
		n === "w.yml" ? called("", signing) + caller(signing).slice(6).replace("w.yml", "n.yml") : called(read, signing)
	).join() === "c -> w.yml c -> n.yml top level asks for contents: read, granted none"
);

ok("`permissions: {}` asks for nothing", problems(caller(signing), () => called("permissions: {}\n", signing)).length === 0);

let refused = false;
try {
	problems(caller("        permissions:\n            id-token: wirte\n"), () => called("", signing));
} catch {
	refused = true;
}
ok("a mistyped level stops the check", refused);

console.log("\nevery caller here:");
const files = [];
const collect = (dir) => {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		if (e.isDirectory()) collect(path.join(dir, e.name));
		else if (/\.ya?ml$/.test(e.name)) files.push(path.join(dir, e.name));
	}
};
collect(here);
collect(path.join(repo, "examples", "individual-repo-workflows"));
let calls = 0;
const readCalled = (name) => {
	calls++;
	return fs.readFileSync(path.join(here, name), "utf8");
};
for (const file of files) {
	const source = fs.readFileSync(file, "utf8");
	if (!/^jobs:/m.test(source)) continue;
	const found = problems(source, readCalled);
	if (found.length) ok(path.relative(repo, file), false, found.join("\n     "));
}
ok(`calls were checked (${calls} in ${files.length} files)`, calls > 50);

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("workflow-permission-grants: all checks passed");
