// @Project: @cldmv/.github
// @Filename: /header-conflicts-read-only-pr.test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview On the pull_request path the header-conflicts workflow must
// be read-only: no step may mint the approver App token, and the resolver
// must receive publish=false. The push path keeps full resolution.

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

/** The step blocks of a workflow file: [{ name, if, entries }] keyed loosely. */
function steps(text) {
	const lines = text.split("\n");
	const out = [];
	let current = null;
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^(\s*)- name: (.*)$/);
		if (m) {
			current = { name: m[2].trim(), if: "", entries: [], indent: m[1].length, start: i };
			out.push(current);
			continue;
		}
		if (current) {
			const l = lines[i];
			const indent = l.length - l.trimStart().length;
			if (l.trim() && indent <= current.indent && !/^\s*- name:/.test(l)) {
				current = null;
				continue;
			}
			if (/^\s*if:/.test(l)) current.if += ` ${l.trim().slice(3).trim()}`;
			current.entries.push({ n: i + 1, text: l.trim() });
		}
	}
	return out;
}

console.log("fixtures:");
{
	const twoSteps = [
		"steps:",
		"    - name: A",
		"      if: github.event_name != 'pull_request'",
		"      uses: x@v1",
		"    - name: B",
		"      uses: y@v1"
	].join("\n");
	const found = steps(twoSteps).find((s) => s.name === "A");
	ok("a step's if line is captured", found?.if.includes("github.event_name != 'pull_request'"));
}

const wf = path.join(repoRoot, ".github", "workflows", "workflow-header-conflicts.yml");
const text = fs.readFileSync(wf, "utf8");
const all = steps(text);

console.log("\nreal tree:");
const approver = all.find((s) => s.name === "Create approver App token");
ok(
	"the approver-token mint is gated off pull_request (via the detect step's allowed output)",
	!!approver && approver.if.includes("steps.approver-config.outputs.allowed == 'true'"),
	approver?.if || "(step not found)"
);
const detect = all.find((s) => s.name === "Detect approver App configuration");
ok(
	"the detect step requires the push path for allowed",
	!!detect && detect.entries.some((e) => e.text.includes("github.event_name != 'pull_request'")),
	detect?.entries.map((e) => e.text).join(" | ")
);

const mint = all.find((s) => s.name === "Create App token");
ok(
	"the bot mint's contents write is gated off pull_request",
	!!mint && mint.entries.some((e) => e.text === "permission_contents: ${{ github.event_name != 'pull_request' }}"),
	mint?.entries.map((e) => e.text).join(" | ")
);
ok(
	"the bot mint's workflows write is gated off pull_request",
	!!mint && mint.entries.some((e) => e.text === "permission_workflows: ${{ github.event_name != 'pull_request' }}")
);
ok("the bot mint carries contents read for the fetches", !!mint && mint.entries.some((e) => e.text === 'permission_contents_read: "true"'));
ok(
	"the bot mint keeps pull_requests and issues write for the comment path",
	!!mint &&
		mint.entries.some((e) => e.text === 'permission_pull_requests: "true"') &&
		mint.entries.some((e) => e.text === 'permission_issues: "true"')
);

const resolve = all.find((s) => s.name === "Resolve");
ok(
	"the resolver receives publish=false on pull_request",
	!!resolve && resolve.entries.some((e) => e.text === "publish: ${{ github.event_name != 'pull_request' }}"),
	resolve?.entries.map((e) => e.text).join(" | ")
);
ok(
	"the resolver's publish gate matches the approver gate's condition",
	!!resolve && resolve.entries.some((e) => e.text.includes("github.event_name != 'pull_request'"))
);
ok(
	"the header comment documents the read-only pull_request path",
	/resolved on the next\s*\n?#?\s*push to the integration branch|read-only: detects and comments/.test(text)
);
ok(
	"the bot-token mint is NOT gated off pull_request (the comment path needs it)",
	(() => {
		const mint = all.find((s) => s.name === "Create App token");
		return !!mint && !mint.if.includes("pull_request");
	})()
);

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("header-conflicts-read-only-pr: all checks passed");
