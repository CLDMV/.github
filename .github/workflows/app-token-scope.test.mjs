// @Project: @cldmv/.github
// @Filename: /app-token-scope.test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview Every App-token mint must name its repositories and the
// permissions it actually uses. A mint without a `repositories` list hands the
// token to every repository the App is installed on, and one without
// `permission_*` flags inherits ALL the App's permissions. This test walks the
// real workflows, composite actions and examples, and proves the rules bite on
// embedded fixtures first.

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

// ── The checker ─────────────────────────────────────────────────────────────

/**
 * Collect the `with:`-block entries that follow a `uses:` line: every
 * `key: value` pair indented deeper than the `uses:` line itself, up to the
 * first line at the same or shallower indent.
 */
function withBlockOf(text, usesIndex) {
	const lines = text.split("\n");
	let i = 0,
		offset = 0;
	while (i < lines.length && !(usesIndex >= offset && usesIndex < offset + lines[i].length + 1)) {
		offset += lines[i].length + 1;
		i++;
	}
	const usesLine = lines[i];
	const usesIndent = (usesLine.match(/^\s*/) || [""])[0].length;
	const entries = {};
	let inWith = false;
	for (let j = i + 1; j < lines.length; j++) {
		const line = lines[j];
		if (!line.trim()) continue;
		const indent = (line.match(/^\s*/) || [""])[0].length;
		if (indent < usesIndent) break;
		if (indent === usesIndent) {
			// A `with:` sibling line continues the block; anything else at the
			// same indent (the next step, env:, …) ends it.
			if (/^\s*with:\s*$/.test(line)) inWith = true;
			else if (inWith) break;
			continue;
		}
		if (!inWith) continue;
		const m = line.match(/^\s*([\w.-]+):\s*(.*)$/);
		if (m) entries[m[1]] = m[2].trim();
	}
	return entries;
}

/** The rules, applied to one mint's with-block. Returns a list of violations. */
export function checkMint(entries) {
	const violations = [];
	const repos = entries.repositories;
	if (!repos || repos === '""' || repos === "''") {
		violations.push("no repositories list");
	}
	if (!Object.keys(entries).some((k) => k.startsWith("permission_"))) {
		violations.push("no permission_* flag");
	}
	return violations;
}

// ── Fixtures (the rules must bite: each fixture fails its own rule) ─────────

const SCOPED = `uses: org/repo/create-app-token@v4
with:
  client_id: x
  private_key: y
  repositories: \${{ github.repository }}
  permission_contents: "true"`;
const NO_REPOS = `uses: org/repo/create-app-token@v4
with:
  client_id: x
  private_key: y
  permission_contents: "true"`;
const NO_PERMS = `uses: org/repo/create-app-token@v4
with:
  client_id: x
  private_key: y
  repositories: \${{ github.repository }}`;

console.log("fixtures:");
ok("a scoped mint passes", checkMint(withBlockOf(SCOPED, 0)).length === 0);
ok("a mint without repositories fails", checkMint(withBlockOf(NO_REPOS, 0)).join("; ").includes("no repositories list"));
ok("a mint without permission flags fails", checkMint(withBlockOf(NO_PERMS, 0)).join("; ").includes("no permission_* flag"));
ok("an empty repositories value fails", checkMint({ repositories: '""', permission_contents: "true" }).length > 0);

// ── The real tree ───────────────────────────────────────────────────────────

// Sites that may break a rule, each with the reason it is deliberately left
// unscoped. Keyed by repo-relative file and the 1-based index of the mint
// within that file, so line moves do not break the test.
const ALLOWLIST = [
	{
		file: ".github/workflows/workflow-sync-org-labels.yml",
		index: 1,
		reason: "org-wide by design: the job syncs labels across every repository in the org, so no repository list applies"
	},
	{
		file: "examples/individual-repo-workflows/packaging-docs/org-onboarding.yml",
		index: 1,
		reason: "auto-discovery reads the org's repository list; the target set is the org itself"
	},
	{
		file: ".github/workflows/reusable-cla.yml",
		index: 1,
		reason:
			"the CLA check reads org membership, which has no repository-permission equivalent; it is scoped by its two-repository list alone"
	},
	{
		file: "examples/individual-repo-workflows/release-flow-v4/v4-bootstrap.yml",
		index: 1,
		reason:
			"full-permissions mode scoped by repositories alone: the bootstrap's repo Actions variables need the repository Variables permission, which create-github-app-token cannot request"
	},
	{
		file: ".github/workflows/local-v4-bootstrap.yml",
		index: 1,
		reason:
			"same as the v4-bootstrap template: the repository Variables permission is not requestable, so the mint stays in full-permissions mode"
	},
	{
		file: "examples/individual-repo-workflows/packaging-docs/org-onboarding.yml",
		index: 2,
		reason: "bootstrap-self: same variables limitation; scoped by the owner/.github repository list"
	},
	{
		file: "examples/individual-repo-workflows/packaging-docs/org-onboarding.yml",
		index: 3,
		reason: "per-target bootstrap: same variables limitation; scoped by the target repository list"
	}
];

const SCAN_ROOTS = [
	path.join(repoRoot, ".github", "workflows"),
	path.join(repoRoot, ".github", "actions"),
	path.join(repoRoot, "examples", "individual-repo-workflows")
];

function* yamls(dir) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) yield* yamls(p);
		else if (e.isFile() && /\.ya?ml$/.test(e.name) && !/\.test\./.test(e.name)) yield p;
	}
}

const USE_RE = /^\s*uses:\s*(.+)$/;
const MINT_RE = /create-app-token@/;

const mints = [];
for (const root of SCAN_ROOTS) {
	for (const file of yamls(root)) {
		const rel = path.relative(repoRoot, file);
		const text = fs.readFileSync(file, "utf8");
		// Any skip-token-revoke anywhere is a violation, mint or not.
		const lines = text.split("\n");
		lines.forEach((line, n) => {
			if (/skip-token-revoke:\s*true/.test(line)) {
				failures++;
				console.error(
					`  ❌ skip-token-revoke: true in ${rel}:${n + 1} — upstream revokes at job end by default; an override must carry its own reason and is banned`
				);
			}
		});
		lines.forEach((line, n) => {
			const m = line.match(USE_RE);
			if (!m || !MINT_RE.test(m[1])) return;
			mints.push({ rel, line: n + 1, entries: withBlockOf(text, text.indexOf(line)) });
		});
	}
}

console.log(`\nreal tree (${mints.length} mint sites):`);
for (const a of ALLOWLIST) {
	const sites = mints.filter((m) => m.rel === a.file);
	ok(`allowlisted: ${a.file} — ${a.reason}`, sites.length >= a.index, `only ${sites.length} mint(s) in the file`);
}

for (const mint of mints) {
	const inAllowlist = ALLOWLIST.some((a) => a.file === mint.rel);
	if (inAllowlist) continue;
	const violations = checkMint(mint.entries);
	ok(`${mint.rel}:${mint.line} is scoped`, violations.length === 0, violations.join("; "));
}

// The embedded-tests mint takes its repository list from the detection step
// that reads the gitlinks, so the token never covers more than the repos the
// fetch clones.
const bat = fs.readFileSync(path.join(repoRoot, ".github", "actions", "npm", "jobs", "build-and-test", "action.yml"), "utf8");
const batMintLine = bat.split("\n").findIndex((l) => /^\s*uses:\s*.*create-app-token@/.test(l));
ok("the embedded-tests mint exists in build-and-test", batMintLine !== -1);
if (batMintLine !== -1) {
	const batEntries = withBlockOf(bat, bat.split("\n").slice(0, batMintLine).join("\n").length);
	ok(
		"the embedded-tests mint is scoped to the detected repository list",
		batEntries.repositories === "${{ steps.embedded-detect.outputs.repositories }}",
		`got: ${batEntries.repositories}`
	);
	ok(
		"the embedded-tests mint requests contents read only",
		batEntries.permission_contents_read === '"true"' &&
			!Object.keys(batEntries).some((k) => k.startsWith("permission_") && k !== "permission_contents_read"),
		`got: ${Object.keys(batEntries)
			.filter((k) => k.startsWith("permission_"))
			.join(", ")}`
	);
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("app-token-scope: all checks passed");
