#!/usr/bin/env node
/**
 * @fileoverview Unit tests for readVersionChangelogFile — the committed-changelog
 * lookup that sources the release-PR body. Covers in-workspace discovery (nested
 * + flat layouts), the default search of both `docs/changelog` and the plural
 * `docs/changelogs`, exact-version matching (a patch never falls back to a
 * different version's file), the empty-file fallback to the generated changelog,
 * and the path confinement that keeps caller-controlled CHANGELOG_DIR/CHANGELOG_FILE
 * inputs from escaping GITHUB_WORKSPACE. Run: `node test.mjs`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	readVersionChangelogFile,
	findVersionChangelogFile,
	buildCoAuthorTrailers,
	extractTrailingPrNumber,
	writeChangelogFile
} from "./action.mjs";

let failures = 0;
function eq(actual, expected, label) {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}`);
		console.error(`     expected: ${JSON.stringify(expected)}`);
		console.error(`     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}
function ok(cond, label) {
	if (cond) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}`);
		failures++;
	}
}

// Build a throwaway workspace with changelog fixtures, plus a secret file that
// lives OUTSIDE the workspace root so traversal attempts have something real to
// (fail to) reach.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "changelog-test-"));
const ws = path.join(scratch, "ws");
fs.mkdirSync(path.join(ws, "docs/changelog/v9"), { recursive: true });
fs.writeFileSync(path.join(ws, "docs/changelog/v9/v9.9.9.md"), "# Notes 9.9.9\n\nnested layout\n");
fs.writeFileSync(path.join(ws, "docs/changelog/v8.0.0.md"), "# Notes 8.0.0\n\nflat layout\n");
fs.writeFileSync(path.join(ws, "docs/changelog/v7.0.0.md"), "   \n\n"); // whitespace-only → treated as empty
// Plural spelling (docs/changelogs) — this repo's convention; must be found by
// default. v5.7.0 also seeds the exact-version test (5.7.8 must NOT use it).
fs.mkdirSync(path.join(ws, "docs/changelogs"), { recursive: true });
fs.writeFileSync(path.join(ws, "docs/changelogs/v4.20.0.md"), "# Notes 4.20.0\n\nplural dir\n");
fs.writeFileSync(path.join(ws, "docs/changelogs/v5.7.0.md"), "# Notes 5.7.0\n\nminor rollup\n");
fs.writeFileSync(path.join(scratch, "SECRET.txt"), "TOP-SECRET\n"); // one level above the workspace root

process.env.GITHUB_WORKSPACE = ws;
const D = "docs/changelog";

console.log("readVersionChangelogFile — in-workspace discovery:");
eq(readVersionChangelogFile("9.9.9", D, ""), "# Notes 9.9.9\n\nnested layout", "nested v<major>/v<version>.md");
eq(findVersionChangelogFile("9.9.9", D, "")?.path, "docs/changelog/v9/v9.9.9.md", "find returns the repo-relative path");
eq(findVersionChangelogFile("4.20.0", "", "")?.path, "docs/changelogs/v4.20.0.md", "find returns the plural-dir path");
eq(readVersionChangelogFile("v8.0.0", D, ""), "# Notes 8.0.0\n\nflat layout", "flat v<version>.md (leading v stripped)");
eq(readVersionChangelogFile("6.6.6", D, ""), null, "no matching file → null (falls back to generated changelog)");
eq(readVersionChangelogFile("7.0.0", D, ""), null, "empty/whitespace-only file → null (falls back)");

console.log("\nreadVersionChangelogFile — default dirs (singular + plural) when dir is unset:");
eq(readVersionChangelogFile("9.9.9", "", ""), "# Notes 9.9.9\n\nnested layout", "unset dir finds singular docs/changelog (nested)");
eq(readVersionChangelogFile("8.0.0", "", ""), "# Notes 8.0.0\n\nflat layout", "unset dir finds singular docs/changelog (flat)");
eq(readVersionChangelogFile("4.20.0", "", ""), "# Notes 4.20.0\n\nplural dir", "unset dir finds plural docs/changelogs");
// Explicit dir searches ONLY that dir — the plural-only file is not found when
// the caller pins the singular dir.
eq(
	readVersionChangelogFile("4.20.0", "docs/changelog", ""),
	null,
	"explicit dir searches only that dir (plural file not found under singular)"
);

console.log("\nreadVersionChangelogFile — EXACT version only (never a different version's file):");
eq(readVersionChangelogFile("5.7.0", "", ""), "# Notes 5.7.0\n\nminor rollup", "exact v5.7.0 resolves to its own file");
eq(readVersionChangelogFile("5.7.8", "", ""), null, "patch 5.7.8 does NOT fall back to v5.7.0.md → null (generated changelog used)");

console.log("\nreadVersionChangelogFile — explicit file template:");
eq(
	readVersionChangelogFile("9.9.9", D, "docs/changelog/v{major}/v{version}.md"),
	"# Notes 9.9.9\n\nnested layout",
	"{version}/{major} placeholders resolve"
);

console.log("\nreadVersionChangelogFile — path confinement (never escapes GITHUB_WORKSPACE):");
const escFile = readVersionChangelogFile("5.5.5", D, "../SECRET.txt");
ok(escFile === null, "../ file template rejected → null");
ok(!(escFile || "").includes("TOP-SECRET"), "no secret content leaked via ../ file template");
eq(readVersionChangelogFile("5.5.5", D, "/etc/hostname"), null, "absolute file template rejected");
eq(readVersionChangelogFile("5.5.5", "../..", ""), null, "../ dir input rejected");
// An in-workspace file whose real target is OUTSIDE the workspace (symlink):
// abs passes the prefix check, but the resolved real path must be re-confined.
fs.symlinkSync(path.join(scratch, "SECRET.txt"), path.join(ws, "docs/changelog/v4.4.4.md"));
const linked = readVersionChangelogFile("4.4.4", D, "");
ok(linked === null, "in-workspace symlink whose target escapes the workspace → null");
ok(!(linked || "").includes("TOP-SECRET"), "no secret leaked via escaping symlink");

console.log("\nreadVersionChangelogFile — log sanitization (no CR/LF / workflow-command injection):");
{
	const captured = [];
	const origLog = console.log;
	console.log = (...args) => captured.push(args.join(" "));
	// A caller-influenced value carrying a newline + a GitHub Actions workflow
	// command; the rejection path logs it, so it must be collapsed to one line.
	readVersionChangelogFile("5.5.5", D, "../evil\n::set-output name=x::y");
	console.log = origLog;
	ok(!captured.some((line) => /[\r\n]/.test(line)), "no raw CR/LF survives into a logged value");
	ok(
		!captured
			.join("\n")
			.split("\n")
			.some((line) => line.startsWith("::")),
		"no logged line starts with :: (workflow-command injection blocked)"
	);
}

// --- buildCoAuthorTrailers: release-commit Co-authored-by trailer block ---
{
	console.log("\nbuildCoAuthorTrailers — release-commit contributor credit:");
	const commits = [
		{ author: "Alice", email: "alice@example.com", body: "" },
		{ author: "Alice", email: "alice@example.com", body: "" }, // repeat → deduped
		{ author: "cldmv-bot", email: "bot@cldmv.net", body: "" }, // caller's signing bot (knownBot)
		{ author: "dependabot[bot]", email: "49699333+dependabot[bot]@users.noreply.github.com", body: "" }, // static-pattern bot
		{ author: "Bob", email: "bob@example.com", body: "Co-authored-by: Carol <carol@example.com>" } // Carol via body trailer
	];
	const out = buildCoAuthorTrailers(commits, { name: "cldmv-bot", email: "bot@cldmv.net" });
	ok(out.startsWith("<!-- co-authors -->\n\n"), "leads with the <!-- co-authors --> marker");
	ok(/\n\nCo-authored-by:[^\n]+(\nCo-authored-by:[^\n]+)*$/.test(out), "trailers are the final paragraph (GitHub-creditable)");
	ok(out.includes("Co-authored-by: Alice <alice@example.com>"), "credits a commit author");
	ok(out.includes("Co-authored-by: Bob <bob@example.com>"), "credits a commit author (Bob)");
	ok(out.includes("Co-authored-by: Carol <carol@example.com>"), "credits a body Co-authored-by contributor");
	ok((out.match(/alice@example\.com/g) || []).length === 1, "dedupes a repeated contributor");
	ok(!out.includes("bot@cldmv.net"), "excludes the caller's signing bot (knownBot)");
	ok(!out.toLowerCase().includes("dependabot"), "excludes a static-pattern bot (dependabot)");
	eq(buildCoAuthorTrailers([], undefined), "", "empty when there are no human contributors");
}

// --- buildCoAuthorTrailers: same GitHub account, plain vs. ID-prefixed noreply email ---
{
	console.log("\nbuildCoAuthorTrailers — collapses one account's noreply email variants:");
	// Real-world shape: a local commit under the bare noreply address, plus that same account's
	// GitHub-generated merge commit under the ID-prefixed form and a different local display name —
	// same person, three differently-spelled trailers pre-fix.
	const commits = [
		{ author: "Shinrai", email: "Shinrai@users.noreply.github.com", body: "" },
		{ author: "Nathaniel H", email: "7722267+Shinrai@users.noreply.github.com", body: "" },
		{ author: "Nate Corcoran", email: "Shinrai@users.noreply.github.com", body: "" }
	];
	const out = buildCoAuthorTrailers(commits, undefined);
	ok((out.match(/Co-authored-by:/g) || []).length === 1, "one trailer line for one GitHub account, not three");
	ok(
		out.includes("Co-authored-by: Nathaniel H <7722267+Shinrai@users.noreply.github.com>"),
		"prefers the ID-prefixed noreply variant + its paired name"
	);
	// Case-insensitive login match: same account, differently-cased login in the bare form.
	const caseCommits = [
		{ author: "shinrai", email: "shinrai@users.noreply.github.com", body: "" },
		{ author: "Shinrai", email: "Shinrai@users.noreply.github.com", body: "" }
	];
	const caseOut = buildCoAuthorTrailers(caseCommits, undefined);
	ok((caseOut.match(/Co-authored-by:/g) || []).length === 1, "dedupes case-differing logins on the same bare noreply form");
	// A DIFFERENT account's noreply email must never collapse with this one.
	const distinctCommits = [
		{ author: "Shinrai", email: "Shinrai@users.noreply.github.com", body: "" },
		{ author: "Someone Else", email: "42+someone-else@users.noreply.github.com", body: "" }
	];
	const distinctOut = buildCoAuthorTrailers(distinctCommits, undefined);
	ok((distinctOut.match(/Co-authored-by:/g) || []).length === 2, "keeps two distinct accounts as two trailers");
}

// --- extractTrailingPrNumber: recover the release PR ref from a squash subject ---
{
	console.log("\nextractTrailingPrNumber — trailing (#N) PR ref from a squash subject:");
	eq(extractTrailingPrNumber("release: v3.16.2 - define an @callback typedef for… (#387)"), 387, "trailing (#N) parsed");
	eq(extractTrailingPrNumber("release: v3.16.2 - fix (#387)  "), 387, "tolerates trailing whitespace");
	eq(extractTrailingPrNumber("fix: something without a pr ref"), null, "no ref → null");
	eq(extractTrailingPrNumber("chore: mentions (#12) mid-subject but ends here"), null, "a mid-subject (#N) is not the trailing ref → null");
	eq(extractTrailingPrNumber(""), null, "empty subject → null");
	eq(extractTrailingPrNumber(undefined), null, "undefined subject → null");
}

// --- writeChangelogFile: body handed onward through a file, not an env var ---
{
	console.log("\nwriteChangelogFile — writes the body and returns the path:");
	// Point RUNNER_TEMP at the scratch dir so the test never touches the real
	// os temp dir, then clean the written file up with the scratch dir.
	const tempDir = path.join(scratch, "runner-temp");
	fs.mkdirSync(tempDir, { recursive: true });
	const previousTemp = process.env.RUNNER_TEMP;
	process.env.RUNNER_TEMP = tempDir;
	const body = "## 🚀 What's Changed\n\n- fix: something (abc1234)\n";
	const written = writeChangelogFile(body);
	// Secure creation: a fresh random gh-changelog-* directory under
	// RUNNER_TEMP (never a predictable path in the shared os temp dir) and an
	// exclusive owner-only file (#152).
	ok(written.startsWith(path.join(tempDir, "gh-changelog-")), "file lives in a fresh gh-changelog-* dir under RUNNER_TEMP");
	eq(path.basename(written), "body.md", "file name is not predictable per run");
	eq(fs.readFileSync(written, "utf8"), body, "file content matches the body verbatim (trailing newlines preserved)");
	eq(fs.statSync(written).mode & 0o777, 0o600, "file mode is owner-only (0600)");
	process.env.RUNNER_TEMP = previousTemp;
}

fs.rmSync(scratch, { recursive: true, force: true });

if (failures > 0) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ all tests passed");
