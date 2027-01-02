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

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Set the repository context before importing the action: the commits-API
// author-link resolution (#847) targets GITHUB_REPOSITORY, which the module
// captures at import time.
process.env.GITHUB_REPOSITORY = "example-org/example-repo";

const {
	readVersionChangelogFile,
	findVersionChangelogFile,
	buildCoAuthorTrailers,
	extractTrailingPrNumber,
	writeChangelogFile,
	convertAuthorToGitHubLink,
	buildContributorMentionsDetails,
	generateComprehensiveChangelog,
	extractClosingRefs,
	renderClosingRefsSection
} = await import("./action.mjs");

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

// --- convertAuthorToGitHubLink / buildContributorMentionsDetails: commits-API author link (#847) ---
// A signed commit whose author email is PRIVATE on the account still carries the
// account in the commits API's top-level `author` object; /search/users only
// matches public emails, so these authors used to be dropped from the
// contributors block instead of being mentioned.
async function withFetchMock(handler, run) {
	const realFetch = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url, ...rest) => {
		const target = String(url);
		calls.push(target);
		return handler(target, ...rest);
	};
	try {
		return { result: await run(), calls };
	} finally {
		globalThis.fetch = realFetch;
	}
}
function jsonOk(payload) {
	return { ok: true, status: 200, json: async () => payload };
}
function jsonNotFound() {
	return { ok: false, status: 404, json: async () => ({ message: "Not Found" }), text: async () => "Not Found" };
}

{
	console.log("\nconvertAuthorToGitHubLink — commits-API author link is the primary resolution (#847):");
	const { result, calls } = await withFetchMock(
		(target) =>
			/\/repos\/example-org\/example-repo\/commits\/abc1234$/.test(target)
				? jsonOk({ sha: "abc1234", verified: true, author: { login: "nateperson" } })
				: jsonNotFound(),
		() => convertAuthorToGitHubLink("Nate Person", "nate@private.example.com", "token-1", "abc1234")
	);
	eq(result, "[@nateperson](https://github.com/nateperson)", "a private commit email still resolves through the commits API author.login");
	ok(!calls.some((target) => target.includes("/search/users")), "the /search/users email fallback is not consulted for a linked commit");
}

{
	console.log("\nconvertAuthorToGitHubLink — bot logins normalize to the apps link shape:");
	await withFetchMock(
		(target) =>
			/\/repos\/example-org\/example-repo\/commits\/bot1234$/.test(target)
				? jsonOk({ sha: "bot1234", author: { login: "dependabot[bot]" } })
				: jsonNotFound(),
		async () => {
			eq(
				await convertAuthorToGitHubLink("dependabot[bot]", "49699333+dependabot[bot]@users.noreply.github.com", "token-1", "bot1234"),
				"[@dependabot[bot]](https://github.com/apps/dependabot)",
				"a linked bot login renders as the apps link, not a broken user URL"
			);
		}
	);
}

{
	console.log("\nconvertAuthorToGitHubLink — fallbacks kept for unsigned/unlinked commits:");
	await withFetchMock(
		(target) => {
			if (/\/repos\/example-org\/example-repo\/commits\/def5678$/.test(target)) {
				return jsonOk({ sha: "def5678", author: null }); // unsigned / unlinked
			}
			if (target.includes("/search/users")) {
				return jsonOk({ items: [{ login: "nateperson" }] });
			}
			return jsonNotFound();
		},
		async () => {
			eq(
				await convertAuthorToGitHubLink("Nate Person", "nate@private.example.com", "token-1", "def5678"),
				"[@nateperson](https://github.com/nateperson)",
				"an unlinked commit still resolves through the /search/users email fallback"
			);
		}
	);
	await withFetchMock(
		(target) => {
			if (target.includes("/search/users")) {
				return jsonOk({ items: [] });
			}
			return jsonNotFound();
		},
		async () => {
			eq(
				await convertAuthorToGitHubLink("Nate Person", "nate@private.example.com", "token-1", "no-such-sha"),
				"Nate Person (nate@private.example.com)",
				"an author no lookup can link still resolves to Name (email)"
			);
			eq(
				await convertAuthorToGitHubLink("Shinrai", "7722267+Shinrai@users.noreply.github.com", "token-1", "no-such-sha"),
				"[@Shinrai](https://github.com/Shinrai)",
				"a noreply email still parses locally"
			);
		}
	);
}

{
	console.log("\nbuildContributorMentionsDetails — private-email linked author is not dropped (#847):");
	const { result: out } = await withFetchMock(
		(target) =>
			/\/repos\/example-org\/example-repo\/commits\/(abc1234|def5678)$/.test(target)
				? jsonOk(target.endsWith("abc1234") ? { sha: "abc1234", author: { login: "nateperson" } } : { sha: "def5678", author: null })
				: jsonNotFound(),
		() =>
			buildContributorMentionsDetails(
				[
					{ author: "Nate Person", email: "nate@private.example.com", body: "", hash: "abc1234" },
					{ author: "Unlinked Person", email: "unlinked@private.example.com", body: "", hash: "def5678" }
				],
				"token-1",
				false
			)
	);
	ok(out.includes("- @nateperson"), "a linked author with a private commit email appears as a mention");
	ok(!out.includes("Nate Person ("), "the linked author is not downgraded to Name (email)");
	ok(!out.includes("Unlinked Person"), "an author the API cannot link still cannot be @mentioned (kept out, not fabricated)");
}

// --- extractClosingRefs: closing-keyword references in commit messages (#849) ---
// The feature-PR body refresh regenerates the PR body on every push and used to
// discard a hand-added closing keyword (`Resolves #N`). The keyword's durable
// home is the commit message, so the generator re-surfaces every
// fix/fixes/fixed, close/closes/closed, resolve/resolves/resolved reference it
// finds in the range's commit messages as the regenerated body's final section.
{
	console.log("\nextractClosingRefs — closing-keyword references in commit messages (#849):");
	const self = { owner: "example-org", repo: "example-repo" };

	// The keyword lives in the commit BODY (its durable home), not the subject.
	eq(
		extractClosingRefs(["fix: the bug\n\nResolves #80"], self),
		[{ keyword: "Resolves", owner: null, repo: null, number: 80 }],
		"a closing keyword in the commit body is extracted"
	);

	eq(
		extractClosingRefs(
			[
				"fix: bare ref\n\nfixes #81",
				"fix: qualified ref\n\nFixes other-owner/other-repo#12",
				"fix: link label\n\nCloses [#13](https://github.com/example-org/example-repo/issues/13)",
				"fix: issue url\n\nresolved https://github.com/example-org/example-repo/issues/14"
			],
			self
		),
		[
			{ keyword: "fixes", owner: null, repo: null, number: 81 },
			{ keyword: "Fixes", owner: "other-owner", repo: "other-repo", number: 12 },
			{ keyword: "Closes", owner: null, repo: null, number: 13 },
			{ keyword: "resolved", owner: null, repo: null, number: 14 }
		],
		"bare #N, owner/repo#N, [#N](url) and issue-URL forms are all extracted"
	);

	eq(
		extractClosingRefs(["fix: not closing\n\nRefs #1954\nFor #7\nPart of #9\ncloses #999"], self),
		[{ keyword: "closes", owner: null, repo: null, number: 999 }],
		"Refs #N / For #N / Part of #N never match — only the closing family counts"
	);

	eq(
		extractClosingRefs(["fix: dupes\n\nResolves #80\nresolves #80\nRESOLVES #80"], self),
		[{ keyword: "Resolves", owner: null, repo: null, number: 80 }],
		"identical keyword+ref pairs dedupe (case-insensitively), first written form kept"
	);

	eq(
		extractClosingRefs(["fix: same issue, two keywords\n\nFixes #5\nResolves #5"], self),
		[
			{ keyword: "Fixes", owner: null, repo: null, number: 5 },
			{ keyword: "Resolves", owner: null, repo: null, number: 5 }
		],
		"different keywords on the same issue are distinct pairs"
	);

	eq(
		extractClosingRefs(["fix: self-qualified ref\n\nFixes example-org/example-repo#5\nFixes #5"], self),
		[{ keyword: "Fixes", owner: null, repo: null, number: 5 }],
		"a qualified ref naming this repo dedupes with its bare #N form"
	);

	eq(
		extractClosingRefs(["fix: cross-repo url\n\nfixes https://github.com/other-owner/other-repo/issues/42"], self),
		[{ keyword: "fixes", owner: "other-owner", repo: "other-repo", number: 42 }],
		"a cross-repo issue URL keeps its owner/repo"
	);

	eq(extractClosingRefs(["fix: no refs here\n\nsee the discussion"], self), [], "no closing keyword → no refs");
	eq(extractClosingRefs([], self), [], "no messages → no refs");
	eq(extractClosingRefs(undefined, self), [], "undefined input → no refs");

	console.log("\nrenderClosingRefsSection — the appended section's shape:");
	eq(renderClosingRefsSection([], "example-org/example-repo"), "", "no refs → no section");
	eq(
		renderClosingRefsSection([
			{ keyword: "Resolves", owner: null, repo: null, number: 80 },
			{ keyword: "Fixes", owner: "other-owner", repo: "other-repo", number: 81 }
		]),
		"### 🔗 Resolves\n- Resolves #80\n- Fixes other-owner/other-repo#81\n",
		"same-repo refs render bare, cross-repo refs render owner/repo#N"
	);
}

// --- generateComprehensiveChangelog: the closing refs are the body's final section (#849) ---
{
	console.log("\ngenerateComprehensiveChangelog — closing refs appended at the end of the body (#849):");
	const body = await generateComprehensiveChangelog(
		null,
		[
			{
				subject: "fix: the first bug",
				body: "Resolves #80",
				author: "Alice",
				email: "alice@example.com",
				category: "fix",
				hash: "aaa1111"
			},
			{
				subject: "chore: tidy up",
				body: "Fixes other-owner/other-repo#81\n\nRefs #1954",
				author: "Bob",
				email: "bob@example.com",
				category: "other",
				hash: "bbb2222"
			}
		],
		null
	);
	ok(
		body.includes("### 🔧 Other Changes") && body.indexOf("### 🔧 Other Changes") < body.indexOf("### 🔗 Resolves"),
		"the section comes after the grouped commit sections"
	);
	ok(body.trimEnd().endsWith("- Resolves #80\n- Fixes other-owner/other-repo#81"), "the section is the body's final content");
	ok(!body.includes("#1954"), "Refs #N is not surfaced");
	ok(/### 🔗 Resolves\n- Resolves #80\n- Fixes other-owner\/other-repo#81\n$/.test(body), "one keyword line per pair");

	// No closing reference in the range → no section, body otherwise unchanged.
	const plain = await generateComprehensiveChangelog(
		null,
		[{ subject: "chore: tidy", body: "", author: "Bob", email: "bob@example.com", category: "other", hash: "ccc3333" }],
		null
	);
	ok(!plain.includes("### 🔗 Resolves"), "no closing refs → no section appended");

	// The one returned body string feeds BOTH outputs: changelog-content (the
	// return value above) and changelog-file (writeChangelogFile). Verify the
	// file copy carries the section too.
	const previousTemp = process.env.RUNNER_TEMP;
	fs.mkdirSync(path.join(scratch, "runner-temp"), { recursive: true });
	process.env.RUNNER_TEMP = path.join(scratch, "runner-temp");
	const written = writeChangelogFile(body);
	ok(
		fs.readFileSync(written, "utf8").includes("### 🔗 Resolves\n- Resolves #80\n- Fixes other-owner/other-repo#81"),
		"the file output carries the section too"
	);
	process.env.RUNNER_TEMP = previousTemp;
}

// --- the signing bot: every caller names it, and a run without a name says so ---
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

{
	console.log("\nbot identity — every caller of the changelog action passes it:");
	const dirs = [".github/actions", ".github/workflows"];
	const files = dirs.flatMap((dir) =>
		fs
			.readdirSync(path.join(repoRoot, dir), { recursive: true })
			.filter((name) => name.endsWith(".yml"))
			.map((name) => path.join(dir, name))
	);
	let callers = 0;
	for (const file of files) {
		const lines = fs.readFileSync(path.join(repoRoot, file), "utf8").split("\n");
		for (const [index, line] of lines.entries()) {
			if (!/^\s*(- )?uses:.*\/generate-comprehensive-changelog(@|\s*$)/.test(line)) continue;
			callers++;
			const indent = line.search(/\S/);
			const step = [];
			for (const next of lines.slice(index + 1)) {
				if (next.trim() && next.search(/\S/) < indent) break;
				step.push(next);
			}
			for (const input of ["bot-name", "bot-email"]) {
				ok(
					step.some((entry) => new RegExp(`^\\s*${input}: (?!["']{2}\\s*$)\\S`).test(entry)),
					`${file}:${index + 1} passes ${input}`
				);
			}
		}
	}
	ok(callers >= 4, "the callers were found");

	for (const name of ["local-feature-pr", "local-next-release", "local-hotfixes-release"]) {
		const text = fs.readFileSync(path.join(repoRoot, ".github/workflows", `${name}.yml`), "utf8");
		ok(/^\s*BOT_NAME: \$\{\{ secrets\.CLDMV_BOT_NAME \}\}$/m.test(text), `${name}.yml passes BOT_NAME`);
		ok(/^\s*BOT_EMAIL: \$\{\{ secrets\.CLDMV_BOT_EMAIL \}\}$/m.test(text), `${name}.yml passes BOT_EMAIL`);
	}
}

// Run the entry file on one bot commit, the way create-release does, with the
// API answered by a preloaded fetch.
function runEntry(bot) {
	const dir = fs.mkdtempSync(path.join(scratch, "entry-"));
	const preload = path.join(dir, "fetch.mjs");
	fs.writeFileSync(
		preload,
		`globalThis.fetch = async (url) => {
	const found = String(url).endsWith("/repos/example-org/example-repo/commits/b07b07b");
	return new Response(JSON.stringify(found ? { author: { login: "signing-login" } } : {}), { status: found ? 200 : 404 });
};
`
	);
	const output = path.join(dir, "output");
	const commits = [
		{ subject: "fix: signed by the bot", body: "Details.", author: "Signing Bot", email: "bot@private.example.com", hash: "b07b07b" }
	];
	const run = spawnSync(
		process.execPath,
		["--import", pathToFileURL(preload).href, path.join(repoRoot, ".github/actions/git/steps/generate-comprehensive-changelog/action.mjs")],
		{
			cwd: dir,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				RUNNER_TEMP: dir,
				GITHUB_OUTPUT: output,
				GITHUB_REPOSITORY: "example-org/example-repo",
				GITHUB_TOKEN: "token-1",
				USE_SINGLE_COMMIT_MESSAGE: "true",
				COMMITS_INPUT: JSON.stringify(commits),
				...bot
			}
		}
	);
	eq(run.status, 0, "the entry file exits cleanly");
	return { log: run.stdout, output: fs.readFileSync(output, "utf8") };
}

{
	console.log("\nbot identity — one bot commit with a private email:");
	const notice = /^::notice::.*bot-name isn't set/gm;

	const unnamed = runEntry({ BOT_NAME: "", BOT_EMAIL: "" });
	ok(unnamed.output.includes("- @signing-login"), "without bot-name the bot is listed");
	eq((unnamed.log.match(notice) || []).length, 1, "without bot-name one notice is shown");

	const named = runEntry({ BOT_NAME: "Signing Bot", BOT_EMAIL: "bot@private.example.com" });
	ok(!named.output.includes("@signing-login"), "with bot-name the bot is not listed");
	ok(!named.output.includes("Co-authored-by:"), "with bot-name the bot gets no trailer");
	eq((named.log.match(notice) || []).length, 0, "with bot-name there is no notice");

	const emailOnly = runEntry({ BOT_EMAIL: "bot@private.example.com" });
	eq((emailOnly.log.match(notice) || []).length, 0, "with only bot-email there is no notice");

	const realFetch = globalThis.fetch;
	const signer = { name: "Signing Bot", email: "bot@private.example.com" };
	const person = { name: "Alice", email: "alice@example.com" };
	globalThis.fetch = async (url) => {
		const address = String(url);
		let answer = {};
		if (address.includes("/pulls/7/commits")) {
			answer = [
				{ author: { login: "signing-login" }, commit: { author: signer } },
				{ author: { login: "alice-login" }, commit: { author: person } }
			];
		} else if (address.includes("/search/users")) {
			answer = { items: [{ login: address.includes("bot%40") ? "signing-login" : "alice-login" }] };
		}
		return new Response(JSON.stringify(answer), { status: 200 });
	};
	try {
		const inPull = [{ subject: "release: v1.0.0 (#7)", body: "", author: "github-actions[bot]", email: "" }];
		const trailer = "Co-authored-by: Signing Bot <bot@private.example.com>\nCo-authored-by: Alice <alice@example.com>";
		const inTrailer = [{ subject: "fix: together", body: trailer, author: "github-actions[bot]", email: "" }];
		for (const [commits, place] of [
			[inPull, "its commit is in the release's pull request"],
			[inTrailer, "a co-author line names it"]
		]) {
			const without = await buildContributorMentionsDetails(commits, "token-1", true);
			ok(without.includes("- @signing-login"), `without bot-name the bot is listed when ${place}`);
			const withName = await buildContributorMentionsDetails(commits, "token-1", true, signer);
			ok(!withName.includes("@signing-login"), `with bot-name the bot is not listed when ${place}`);
			ok(withName.includes("- @alice-login"), "and the person beside it still is");
		}
	} finally {
		globalThis.fetch = realFetch;
	}

	const captured = [];
	const origLog = console.log;
	console.log = (...args) => captured.push(args.join(" "));
	await generateComprehensiveChangelog(null, [{ subject: "chore: tidy", body: "", author: "Bob", email: "bob@example.com" }], null);
	console.log = origLog;
	ok(!captured.some((line) => line.startsWith("::notice::")), "the exported function shows no notice");
}

fs.rmSync(scratch, { recursive: true, force: true });

if (failures > 0) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ all tests passed");
