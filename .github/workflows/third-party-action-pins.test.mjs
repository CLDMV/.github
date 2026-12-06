// @Project: @cldmv/.github
// @Filename: /third-party-action-pins.test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview Every third-party `uses:` reference — in workflows, composite
// actions and the example templates — must be pinned to a full 40-character
// commit SHA. Rolling tags resolve to whatever the tag points at when the
// workflow runs; a pin makes the executed code immutable and lets the
// dependabot github-actions ecosystem move the pin deliberately. Our own
// `CLDMV/.github/...@v4` refs stay on the rolling major tag, and the SLSA
// generator stays on its tag (it verifies its own ref).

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

const USES = /^\s*(?:-\s+)?uses:\s*(\S+)/;
function refParts(token) {
	// Split on the LAST @: refs themselves never contain @, versions follow it.
	const i = token.lastIndexOf("@");
	return i < 0 ? [token, ""] : [token.slice(0, i), token.slice(i + 1)];
}

console.log("fixtures:");
{
	const pinned = "      uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.0.0";
	const tagged = "      uses: actions/checkout@v6";
	const own = "      uses: CLDMV/.github/.github/actions/github/steps/create-app-token@v4";
	ok(
		"a SHA pin passes",
		(() => {
			const [, version] = refParts(pinned.match(USES)[1]);
			return /^[0-9a-f]{40}$/.test(version);
		})()
	);
	ok(
		"a rolling tag fails",
		(() => {
			const [, version] = refParts(tagged.match(USES)[1]);
			return !/^[0-9a-f]{40}$/.test(version);
		})()
	);
	ok(
		"our own @v4 refs are exempt",
		(() => {
			const [ref] = refParts(own.match(USES)[1]);
			return ref.startsWith("CLDMV/.github");
		})()
	);
}

function* yamls(dir) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) yield* yamls(p);
		else if (e.isFile() && /\.ya?ml$/.test(e.name) && !/\.test\./.test(e.name)) yield p;
	}
}

const OWN = "CLDMV/.github";
const ALLOWED_TAGS = new Set([
	// The SLSA generator verifies its own ref — a SHA pin would change what it
	// verifies. See the comment on the uses line in reusable-provenance.yml.
	"slsa-framework/slsa-github-generator/.github/workflows/generator_generic_slsa3.yml"
]);

const roots = [
	path.join(repoRoot, ".github", "workflows"),
	path.join(repoRoot, ".github", "actions"),
	path.join(repoRoot, "examples", "individual-repo-workflows")
];
const violations = [];
let checked = 0;
for (const root of roots) {
	for (const file of yamls(root)) {
		const rel = path.relative(repoRoot, file);
		fs.readFileSync(file, "utf8")
			.split("\n")
			.forEach((line, i) => {
				const m = line.match(USES);
				if (!m) return;
				checked++;
				const [ref, version] = refParts(m[1]);
				if (ref.startsWith(OWN) || ref.startsWith("./")) return;
				if (ALLOWED_TAGS.has(ref)) return;
				if (!/^[0-9a-f]{40}$/.test(version)) {
					violations.push(`${rel}:${i + 1}: ${line.trim()}`);
				}
			});
	}
}

console.log(`\nreal tree (${checked} uses: lines scanned):`);
ok("every third-party uses: is pinned to a 40-character SHA", violations.length === 0, violations.join("\n     "));
ok(
	"the SLSA generator keeps its tag with the deliberate-ref comment",
	(() => {
		const t = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "reusable-provenance.yml"), "utf8");
		return t.includes("generator_generic_slsa3.yml@v2.1.0") && /verifies its own ref/.test(t);
	})()
);
ok(
	"the dependabot github-actions ecosystem is configured",
	(() => {
		const p = path.join(repoRoot, ".github", "dependabot.yml");
		return fs.existsSync(p) && /package-ecosystem:\s*"?github-actions"?/.test(fs.readFileSync(p, "utf8"));
	})()
);

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("third-party-action-pins: all checks passed");
