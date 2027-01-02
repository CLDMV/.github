#!/usr/bin/env node
/**
 * @fileoverview Unit tests for normalize-pr-title pure logic.
 * Run: `node test.mjs`. No network — only exercises exported functions.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	extractTitleParts,
	shouldSkip,
	titleConforms,
	buildNewTitle,
	summaryFromSubject,
	findRepresentativeCommit,
	titleMatchesCommit,
	decideTitle,
	COMMENT_SENTINEL
} from "./action.mjs";

let failures = 0;

function eq(actual, expected, label) {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (ok) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}`);
		console.error(`     expected: ${JSON.stringify(expected)}`);
		console.error(`     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

console.log("extractTitleParts:");
eq(extractTitleParts("feat: add foo"), { type: "feat", scope: "", breakingMark: false, summary: "add foo" }, "plain feat title");
eq(
	extractTitleParts("fix(parser): handle empty input"),
	{ type: "fix", scope: "parser", breakingMark: false, summary: "handle empty input" },
	"fix with scope"
);
eq(
	extractTitleParts("chore(deps)!: bump major dep"),
	{ type: "chore", scope: "deps", breakingMark: true, summary: "bump major dep" },
	"scoped breaking"
);
eq(extractTitleParts("Some random title"), null, "non-conventional → null");
eq(extractTitleParts(""), null, "empty title → null");

console.log("\nshouldSkip:");
eq(
	shouldSkip({ userType: "Bot", userLogin: "dependabot[bot]", baseRef: "next", headRef: "deps/x", title: "chore: x" }),
	{ skip: true, reason: "PR author is a Bot" },
	"non-allowlisted bot user → skip"
);
eq(
	shouldSkip({ userType: "Bot", userLogin: "cldmv-bot[bot]", baseRef: "next", headRef: "feat/x", title: "test: x" }),
	{ skip: false, reason: "" },
	"cldmv-bot is allowlisted → no skip (our auto-PRs need normalization)"
);
eq(
	shouldSkip({ userType: "Bot", userLogin: "cldmv-bot[bot]", baseRef: "master", headRef: "next", title: "release: v3.3.0" }),
	{ skip: true, reason: "Release PR (next/hotfixes → master) — owned by the release flow" },
	"cldmv-bot release PR still skipped by the base/head rule"
);
eq(
	shouldSkip({ userType: "User", baseRef: "master", headRef: "next", title: "release: v3.3.0" }),
	{ skip: true, reason: "Release PR (next/hotfixes → master) — owned by the release flow" },
	"next → master → skip"
);
eq(
	shouldSkip({ userType: "User", baseRef: "master", headRef: "hotfixes", title: "release: v3.2.5" }),
	{ skip: true, reason: "Release PR (next/hotfixes → master) — owned by the release flow" },
	"hotfixes → master → skip"
);
eq(
	shouldSkip({ userType: "User", baseRef: "next", headRef: "feat/x", title: "release: emergency override" }),
	{ skip: true, reason: "Title starts with 'release:' — escape-hatch override" },
	"release: prefix → skip"
);
eq(
	shouldSkip({ userType: "User", baseRef: "next", headRef: "feat/x", title: "feat: add x" }),
	{ skip: false, reason: "" },
	"normal contributor PR → no skip"
);
eq(
	shouldSkip({ userType: "User", baseRef: "master", headRef: "feat/x", title: "feat: x" }),
	{ skip: false, reason: "" },
	"feature PR to master (rare) is not skipped — only release-PRs from next/hotfix are"
);
const releaseSkip = { skip: true, reason: "Release PR (next/hotfixes → master) — owned by the release flow" };
const ours = { userType: "User", headRef: "next", headRepo: "Org/repo", baseRepo: "org/repo", title: "chore: x" };
eq(shouldSkip({ ...ours, baseRef: "main", defaultBranch: "main" }), releaseSkip, "next → main, the default branch → skip");
eq(shouldSkip({ ...ours, baseRef: "main" }), releaseSkip, "next → main, default branch unknown → skip");
for (const [what, facts] of [
	["a fork's next", { headRepo: "someone/repo" }],
	["a deleted head repo", { headRepo: null }],
	["next into another branch", { baseRef: "trunk", defaultBranch: "dev" }]
]) {
	eq(shouldSkip({ ...ours, baseRef: "master", ...facts }), { skip: false, reason: "" }, `${what} → no skip`);
}
eq(shouldSkip({ ...ours, baseRef: "master", defaultBranch: "dev" }), releaseSkip, "next → master, where dev is the default → skip");

console.log("\ntitleConforms:");
eq(titleConforms("feat: x", "feat", false), true, "exact match");
eq(titleConforms("feat: x", "fix", false), true, "title type ranks higher (feat > fix)");
eq(titleConforms("chore: x", "feat", false), false, "title type ranks lower (chore < feat)");
eq(titleConforms("chore: restamp headers", "deps", false), false, "chore title on a deps PR is retitled to deps (#597)");
eq(titleConforms("deps: bump x", "deps", false), true, "deps title on a deps PR is kept (#597)");
eq(titleConforms("deps: bump x", "ci", false), false, "deps title is retitled when a ci commit outranks it");
eq(titleConforms("feat!: x", "feat", true), true, "breaking required + breaking marked");
eq(titleConforms("feat: x", "feat", true), false, "breaking required but not marked");
eq(titleConforms("Some title", "feat", false), false, "non-conventional title");
eq(titleConforms("feat: x", "", false), true, "no required type → conventional passes");

console.log("\nbuildNewTitle:");
eq(buildNewTitle({ type: "feat", isBreaking: false, summary: "add foo" }), "feat: add foo", "plain feat");
eq(buildNewTitle({ type: "feat", isBreaking: true, summary: "rip out v1" }), "feat!: rip out v1", "breaking feat");
eq(buildNewTitle({ type: "fix", isBreaking: false, summary: "bar", scope: "parser" }), "fix(parser): bar", "with scope");

console.log("\nsummaryFromSubject:");
eq(summaryFromSubject("feat: add foo"), "add foo", "plain feat strips prefix");
eq(summaryFromSubject("fix(scope)!: bar"), "bar", "scoped+breaking strips prefix");
eq(summaryFromSubject("just a regular subject"), "just a regular subject", "non-conventional passes through");

console.log("\nfindRepresentativeCommit (PR commits API order = oldest-first):");
const fixturesChrono = [
	{ subject: "feat: add foo", body: "" }, // oldest feat — should be picked
	{ subject: "fix: a small fix", body: "" },
	{ subject: "feat: add bar", body: "" }, // newer feat — not picked
	{ subject: "chore: cleanup", body: "" } // newest
];
eq(
	findRepresentativeCommit(fixturesChrono, "feat")?.subject,
	"feat: add foo",
	"oldest matching feat picked (title stays pinned to original intent)"
);
eq(findRepresentativeCommit(fixturesChrono, "fix")?.subject, "fix: a small fix", "matches a non-feat type too");
eq(findRepresentativeCommit(fixturesChrono, "docs"), null, "no docs commit → null");
eq(findRepresentativeCommit([], "feat"), null, "empty input → null");
eq(findRepresentativeCommit(null, "feat"), null, "null input → null");

console.log("\ntitleMatchesCommit:");
const depsPair = [
	{ subject: "deps: bump the CLDMV dev tools", body: "" },
	{ subject: "deps: bump @eslint/markdown to 9.0.0", body: "" }
];
eq(titleMatchesCommit("deps: bump the CLDMV dev tools", depsPair), true, "summary matches a commit");
eq(titleMatchesCommit("deps: bump @eslint/markdown to 9.0.0", depsPair), true, "summary matches another commit");
eq(titleMatchesCommit("deps: bump something else", depsPair), false, "summary matches no commit");
eq(titleMatchesCommit("feat: bump the CLDMV dev tools", depsPair), true, "a raised type keeps a commit's summary");
eq(
	titleMatchesCommit("fix(parser)!: handle empty input", [{ subject: "fix(parser)!: handle empty input" }]),
	true,
	"scope and breaking mark"
);
eq(titleMatchesCommit("deps: bump the CLDMV dev tools ", depsPair), true, "trailing whitespace ignored");
eq(titleMatchesCommit("Some title", depsPair), false, "non-conventional title");
eq(titleMatchesCommit("deps: x", []), false, "no commits");

console.log("\ndecideTitle:");
eq(
	decideTitle("deps: bump @eslint/markdown to 9.0.0", [{ subject: "deps: bump the CLDMV dev tools", body: "" }]),
	{ action: "rewrite", newTitle: "deps: bump the CLDMV dev tools", highestType: "deps", reason: "stale" },
	"conforming title whose commit was folded away is replaced (#601, node-android-tv-remote#123)"
);
eq(
	decideTitle("deps: bump @eslint/markdown to 9.0.0", depsPair),
	{ action: "keep", newTitle: "deps: bump @eslint/markdown to 9.0.0", highestType: "deps", reason: "conforms" },
	"a title chosen from one of several commits is kept"
);
eq(
	decideTitle("feat: add foo", [{ subject: "fix: add foo", body: "" }]),
	{ action: "keep", newTitle: "feat: add foo", highestType: "fix", reason: "conforms" },
	"a raised type over a commit's summary is kept"
);
eq(
	decideTitle("chore: add foo", [
		{ subject: "feat: add foo", body: "" },
		{ subject: "chore: tidy", body: "" }
	]),
	{ action: "rewrite", newTitle: "feat: add foo", highestType: "feat", reason: "type" },
	"a lower-ranked type is still replaced"
);
eq(
	decideTitle("feat: add foo", [{ subject: "feat!: drop v1", body: "" }]),
	{ action: "rewrite", newTitle: "feat!: drop v1", highestType: "feat", reason: "type" },
	"a missing breaking mark is still replaced"
);
eq(
	decideTitle("Update stuff", [{ subject: "fix: bar", body: "" }]),
	{ action: "rewrite", newTitle: "fix: bar", highestType: "fix", reason: "type" },
	"non-conventional title is replaced"
);
eq(
	decideTitle("whatever", [{ subject: "Merge branch x", body: "" }]),
	{ action: "skip", newTitle: "whatever", highestType: "", reason: "no-conventional-commits" },
	"no conventional commits → skip"
);

console.log("\nmain(), a release PR into the default branch named by the event:");
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "normalize-pr-title-"));
	const event = path.join(dir, "event.json");
	const output = path.join(dir, "output");
	fs.writeFileSync(event, JSON.stringify({ repository: { default_branch: "trunk" } }));
	fs.writeFileSync(output, "");
	// The PR names no default branch, so only the event's can make `trunk` a target.
	const repo = { full_name: "org/repo" };
	const pr = { title: "chore: x", head: { ref: "next", repo }, base: { ref: "trunk", repo }, user: { type: "User", login: "someone" } };
	const stub = `globalThis.fetch = async (url) =>
	new Response(JSON.stringify(String(url).endsWith("/pulls/5") ? ${JSON.stringify(pr)} : []), { status: 200 });`;
	const action = fileURLToPath(new URL("./action.mjs", import.meta.url));
	spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, action], {
		env: {
			"PATH": process.env.PATH,
			"GITHUB_TOKEN": "tok",
			"INPUT_PR-NUMBER": "5",
			"GITHUB_REPOSITORY": "org/repo",
			"GITHUB_EVENT_PATH": event,
			"GITHUB_OUTPUT": output
		}
	});
	eq(/^skip-reason=Release PR/m.test(fs.readFileSync(output, "utf8")), true, "skipped as our release PR");
	fs.rmSync(dir, { recursive: true, force: true });
}

console.log("\nCOMMENT_SENTINEL:");
eq(typeof COMMENT_SENTINEL === "string" && COMMENT_SENTINEL.length > 0, true, "sentinel is a non-empty string");

if (failures > 0) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ all tests passed");
