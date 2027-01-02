#!/usr/bin/env node
/**
 * @fileoverview Unit tests for check-release-commit pure helpers, focused on
 * title-suffix generation — specifically the fix that stops the version from
 * doubling on an explicit `release: vX.Y.Z - <desc>` commit. Run: `node test.mjs`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	stripConventionalPrefix,
	stripLeadingVersion,
	computeTitleSuffix,
	titleSuffixCandidates,
	isAlreadyBumped,
	analyzeVersionBump,
	parseReleaseOverride,
	pickLastCommit,
	compareVersions,
	explicitVersionError
} from "./action.mjs";
import { CONVENTIONAL_TYPES } from "../../../common/steps/commit-subjects/action.mjs";
import { bumpFor } from "../compute-highest-commit-type/action.mjs";
import { categorizeCommits } from "../get-commit-range/action.mjs";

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

console.log("stripConventionalPrefix:");
eq(stripConventionalPrefix("feat!: adopt flow"), "adopt flow", "feat! prefix");
eq(stripConventionalPrefix("release: v4.0.0 - adopt flow"), "v4.0.0 - adopt flow", "release: prefix (version still present)");
eq(stripConventionalPrefix("fix(api): bar"), "bar", "scoped prefix");

console.log("\nstripLeadingVersion:");
eq(stripLeadingVersion("v4.0.0 - adopt flow"), "adopt flow", "v-prefixed version + dash");
eq(stripLeadingVersion("4.0.0 - adopt flow"), "adopt flow", "bare version + dash");
eq(stripLeadingVersion("1.2.3: foo"), "foo", "version + colon");
eq(stripLeadingVersion("v4.0.0"), "", "version only → empty");
eq(stripLeadingVersion("adopt flow"), "adopt flow", "no leading version → unchanged");
eq(stripLeadingVersion("v2 only"), "v2 only", "partial (not X.Y.Z) → unchanged");
eq(stripLeadingVersion(""), "", "empty");

console.log("\ncomputeTitleSuffix — explicit release: commit (the dedup fix):");
eq(
	computeTitleSuffix({ normalRelease: { subject: "release: v4.0.0 - adopt staging-branch flow" } }, [], {}),
	"adopt staging-branch flow",
	"release: vX.Y.Z - desc → desc (no version doubling)"
);
eq(
	computeTitleSuffix({ breakingRelease: { subject: "release!: v5.0.0 - big break" } }, [], {}),
	"big break",
	"breaking release! also strips version"
);

console.log("\ncomputeTitleSuffix — no explicit release (falls back to bump-type commit):");
eq(
	computeTitleSuffix({}, [{ subject: "feat: add widgets", category: "feature" }], { versionBump: "minor" }),
	"add widgets",
	"minor bump → feat subject (unaffected by the version strip)"
);

console.log("\ncomputeTitleSuffix — not truncated (the cap applies to the finished title, #523):");
eq(
	computeTitleSuffix(
		{},
		[{ subject: "feat(k3s-test): --stall stops a run with no output, --hold keeps the pod for --exec", category: "feature" }],
		{ versionBump: "minor" }
	),
	"--stall stops a run with no output, --hold keeps the pod for --exec",
	"long feat subject comes back whole"
);

console.log("\ntitleSuffixCandidates:");
{
	const commits = [
		{ subject: "chore: tidy", category: "chore" },
		{ subject: "fix: a bug", category: "fix" },
		{ subject: "feat: newer feature", category: "feature" },
		{ subject: "release: v2.0.0 - explicit desc", category: "release" },
		{ subject: "docs: oldest commit", category: "docs" }
	];
	const c = titleSuffixCandidates(commits);
	for (const want of ["a bug", "newer feature", "explicit desc", "v2.0.0 - explicit desc", "oldest commit", "tidy"]) {
		eq(c.includes(want), true, `includes "${want}"`);
	}
	eq(new Set(c).size, c.length, "no duplicates");
	const capped = titleSuffixCandidates(commits, 40);
	eq(capped[0], "a bug", "byte cap keeps suffix-driving commits first");
	eq(capped.includes("tidy"), false, "byte cap drops the rest");
}

console.log("\nisAlreadyBumped:");
eq(isAlreadyBumped(new Set(["0.0.1"]), "0.0.1", "0.0.1"), true, "bumped and package.json matches → applied");
eq(isAlreadyBumped(new Set(["0.0.1", "0.0.2"]), "0.0.1", "0.0.2"), false, "bumped earlier but package.json moved on → bump again");
eq(isAlreadyBumped(new Set(["0.0.1"]), "0.0.1", ""), true, "package.json unreadable → trust the bump commit");
eq(isAlreadyBumped(new Set(), "0.0.1", "0.0.1"), false, "no bump commit for the target → not applied");
eq(isAlreadyBumped(new Set(["0.0.2"]), "0.0.1", "0.0.2"), false, "only a different version bumped → not applied");

console.log("\nparseReleaseOverride:");
eq(parseReleaseOverride("release: v1.1.2"), "1.1.2", "plain release: vX.Y.Z");
eq(parseReleaseOverride("release: v1.1.2 - restore the CJS names"), "1.1.2", "with a description");
eq(parseReleaseOverride("release: v1.1.2 (#40)"), "1.1.2", "with a PR suffix");
eq(parseReleaseOverride("release: v1.1.2 - restore names (#40)"), "1.1.2", "description and PR suffix");
eq(parseReleaseOverride("release: 1.1.2"), "1.1.2", "no v prefix");
eq(parseReleaseOverride("release!: v2.0.0"), null, "breaking release! doesn't count");
eq(parseReleaseOverride("release(api): v1.1.2"), null, "scoped release doesn't count");
eq(parseReleaseOverride("release: bump to v1.1.2"), null, "version not first doesn't count");
eq(parseReleaseOverride("release: v1.1.2.4"), null, "trailing junk after the version");
eq(parseReleaseOverride("fix: v1.1.2"), null, "not a release commit");
eq(parseReleaseOverride(null), null, "no subject");

console.log("\npickLastCommit (first-parent log, newest first):");
eq(pickLastCommit([{ hash: "r", parents: ["a"], subject: "release: v1.1.2" }]), "r", "direct push → that commit");
eq(
	pickLastCommit([
		{ hash: "b", parents: ["r"], subject: "chore: bump version to 1.1.2" },
		{ hash: "s", parents: ["r"], subject: "style: apply automated lint/format fixes" },
		{ hash: "r", parents: ["a"], subject: "release: v1.1.2" }
	]),
	"r",
	"bot bump and lint autofix commits are skipped"
);
eq(pickLastCommit([{ hash: "m", parents: ["a", "r"], subject: "release: v1.1.2 (#40)" }]), "r", "PR merge commit → the PR's newest commit");
eq(pickLastCommit([{ hash: "b", parents: ["a"], subject: "chore: bump version to 1.1.2" }]), null, "only bot commits → none");
eq(pickLastCommit([]), null, "empty log → none");

console.log("\ncompareVersions / explicitVersionError:");
eq(compareVersions("1.1.2", "1.1.1") > 0, true, "1.1.2 > 1.1.1");
eq(compareVersions("1.10.0", "1.9.9") > 0, true, "numeric, not lexical");
eq(compareVersions("2.0.0", "2.0.0"), 0, "equal");
eq(explicitVersionError("1.1.2", "1.1.1"), null, "above master → ok");
eq(typeof explicitVersionError("1.1.1", "1.1.1"), "string", "same as master → error");
eq(typeof explicitVersionError("1.0.9", "1.1.1"), "string", "below master → error");
eq(explicitVersionError("1.1.2", ""), null, "no base version → nothing to check");

console.log("\nanalyzeVersionBump — last-commit release override:");
{
	const breaking = { subject: "refactor!: share the generic CJS shim", category: "breaking", isBreaking: true };
	const fix = { subject: "fix: keep the CJS names", category: "fix" };
	const release = { subject: "release: v1.1.2", category: "maintenance", type: "release" };
	const overridden = analyzeVersionBump([release, fix, breaking], { lastSubject: release.subject });
	eq(
		[overridden.versionBump, overridden.explicitVersion, overridden.hasBreaking],
		["explicit", "1.1.2", false],
		"release last, breaking earlier → explicit 1.1.2"
	);

	const notLast = analyzeVersionBump([fix, release, breaking], { lastSubject: fix.subject });
	eq(notLast.versionBump, "major", "release commit not last → normal bump (major from the breaking commit)");

	const oldRelease = { subject: "release: v1.1.1 - previous release", category: "maintenance", type: "release" };
	const postSquash = analyzeVersionBump([fix, oldRelease], { lastSubject: fix.subject });
	eq(postSquash.versionBump, "patch", "old master release commit + new fix → patch");

	const sole = analyzeVersionBump([release]);
	eq([sole.versionBump, sole.explicitVersion], ["explicit", "1.1.2"], "sole release commit still sets the version");
}

console.log("\nanalyzeVersionBump — one bump per type:");
{
	const commitsOf = (...subjects) =>
		categorizeCommits(
			"a..b",
			subjects
				.map((s) => `COMMIT_START\n${"a".repeat(40)}\n${s}\n${s}\nAUTHOR:A\nEMAIL:a@example.com\nDATE:d\nPARENTS:p\nCOMMIT_END\n`)
				.join("")
		);
	const bumpOf = (...subjects) => analyzeVersionBump(commitsOf(...subjects)).versionBump;
	const expected = {
		feat: "minor",
		feature: "minor",
		fix: "patch",
		perf: "patch",
		revert: "patch",
		refactor: "none",
		test: "none",
		docs: "none",
		chore: "none",
		ci: "none",
		build: "none",
		style: "none",
		deps: "none",
		release: "none"
	};
	eq(Object.keys(expected).sort(), [...CONVENTIONAL_TYPES].sort(), "every conventional type has an expected bump");
	for (const type of CONVENTIONAL_TYPES) {
		const subject = `${type}: add a new fix for the bug`;
		eq(bumpFor(type, false), expected[type], `bumpFor ${type} → ${expected[type]}`);
		// Every commit ships, so a release is at least a patch.
		const released = expected[type] === "none" ? "patch" : expected[type];
		eq(bumpOf(subject), released, `a release of ${type} → ${released}`);
		if (type !== "release") eq(bumpOf(`${type}!: add x`), "major", `${type}! → major`);
	}
	eq(bumpOf("fix: a", "ci: add a new job", "deps: require minimatch 11.0.25 or newer"), "patch", "fix + ci + deps → patch");
	eq(bumpOf("deps: require minimatch 11.0.25 or newer", "perf: address padding", "build: add x"), "patch", "deps + perf + build → patch");
	eq(bumpOf("docs: a", "feature: b", "fix: c"), "minor", "the highest commit wins");
	eq(bumpOf("fix: x\n\nBREAKING CHANGE: y"), "major", "a breaking footer alone → major");
	eq(bumpOf("Add x", "deps: y"), "minor", "untyped add → minor");
	eq(bumpOf("agent: add x"), "minor", "unknown word before the colon is still guessed");
	eq(bumpOf("Fix x"), "patch", "untyped fix → patch");
	eq(analyzeVersionBump([{ subject: "x", category: "feature" }]).versionBump, "minor", "a category alone stands for its type");

	console.log("\ncomputeTitleSuffix — patch release with deps, perf and revert:");
	const titleOf = (...subjects) => computeTitleSuffix({}, commitsOf(...subjects), { versionBump: "patch" });
	eq(titleOf("fix: a real one", "deps: fix y"), "a real one", "a fix wins over an older deps commit");
	eq(titleOf("fix: c", "perf: b", "docs: a"), "b", "the oldest commit that asks for a patch names the release");
	eq(titleOf("docs: z", "deps: fix y"), "fix y", "without one, the oldest commit");
}

console.log("\nend to end (git repo + action.mjs):");
{
	const actionPath = join(dirname(fileURLToPath(import.meta.url)), "action.mjs");
	const dir = mkdtempSync(join(tmpdir(), "check-release-commit-"));
	const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
	const commit = (subject, version) => {
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version }) + "\n");
		writeFileSync(join(dir, "f.txt"), subject + "\n");
		git("add", "-A");
		git("commit", "-q", "--no-gpg-sign", "-m", subject);
		return git("rev-parse", "HEAD");
	};
	const run = (baseRef, baseVersion, commits) => {
		const out = join(dir, ".out");
		const commitsFile = join(dir, ".commits.json");
		writeFileSync(out, "");
		writeFileSync(commitsFile, JSON.stringify(commits));
		const res = spawnSync("node", [actionPath], {
			cwd: dir,
			encoding: "utf8",
			env: {
				...process.env,
				GITHUB_OUTPUT: out,
				COMMITS_FILE: commitsFile,
				HAS_COMMITS: "true",
				ALLOW_ALREADY_BUMPED: "true",
				BASE_REF: baseRef,
				BASE_VERSION: baseVersion
			}
		});
		const outputs = Object.fromEntries(
			readFileSync(out, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
		);
		return { status: res.status, outputs, stdout: res.stdout };
	};
	try {
		git("init", "-q", "-b", "next");
		git("config", "user.email", "test@example.invalid");
		git("config", "user.name", "test");
		const base = commit("release: v1.1.1 - previous release", "1.1.1");
		commit("refactor!: share the generic CJS shim", "1.1.1");
		git("checkout", "-q", "-b", "release/1.1.2");
		commit("release: v1.1.2", "1.1.1");
		git("checkout", "-q", "next");
		git("merge", "-q", "--no-ff", "--no-gpg-sign", "-m", "release: v1.1.2 (#40)", "release/1.1.2");
		const commits = [
			{ hash: "m", subject: "release: v1.1.2 (#40)", category: "merge" },
			{ hash: "r", subject: "release: v1.1.2", category: "maintenance", type: "release" },
			{ hash: "b", subject: "refactor!: share the generic CJS shim", category: "breaking", isBreaking: true }
		];

		const merged = run(base, "1.1.1", commits);
		eq(
			[merged.status, merged.outputs["version-bump"], merged.outputs["explicit-version"], merged.outputs["title-suffix"]],
			[0, "explicit", "1.1.2", ""],
			"release commit merged through a PR → explicit 1.1.2"
		);

		const sameVersion = run(base, "1.1.2", commits);
		eq(sameVersion.status, 1, "explicit version not above master → exits 1");
		eq(/::error::release: v1\.1\.2 is not above/.test(sameVersion.stdout), true, "and says why");

		commit("chore: bump version to 1.1.2", "1.1.2");
		const bumped = run(base, "1.1.1", [{ hash: "c", subject: "chore: bump version to 1.1.2", category: "maintenance" }, ...commits]);
		eq(
			[bumped.status, bumped.outputs["version-bump"], bumped.outputs["bump-already-applied"]],
			[0, "explicit", "true"],
			"after the bot bump → still explicit, bump already applied"
		);

		commit("fix: a later fix", "1.1.2");
		const later = run(base, "1.1.1", [{ hash: "f", subject: "fix: a later fix", category: "fix" }, ...commits]);
		eq(later.outputs["version-bump"], "major", "a commit after the release commit → normal bump again");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (failures > 0) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ all tests passed");
