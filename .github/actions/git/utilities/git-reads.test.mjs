#!/usr/bin/env node
// Ordinary tags and branches through the steps that read and write them.
// Run: node .github/actions/git/utilities/git-reads.test.mjs
import fs from "node:fs";
import { checks, repoWithOrigin, runAction, scratch } from "./test-repo.mjs";

const root = scratch("git-reads-");
const { eq, done } = checks();

try {
	const { work, git, originGit, commit } = repoWithOrigin(root, "r");
	const first = commit("release: v1.0.0", "2026-01-01T00:00:00Z");
	git("tag", "-a", "-m", "one", "v1.0.0");
	git("tag", "v1");
	const second = commit("release: v1.0.1", "2026-01-02T00:00:00Z");
	git("tag", "v1.0.1");
	git("push", "-q", "origin", "master", "--tags");

	console.log("get-detailed-tags:");
	let result = runAction("git/steps/get-detailed-tags/action.mjs", { root, cwd: work });
	const tags = JSON.parse(result.outputs["tags-detailed"] || "[]");
	eq(
		tags.map((t) => [t.name, t.objectType, t.commitSha, t.isOrphaned]),
		[
			["v1.0.1", "commit", second, false],
			["v1.0.0", "tag", first, false],
			["v1", "commit", first, false]
		],
		"types, commits and history",
		result.log
	);
	eq(tags[0]?.tagger, "Test Person <person@example.com>", "a lightweight tag reports the commit author");

	console.log("check-version-tags and update-major-version-tags:");
	result = runAction("git/steps/check-version-tags/action.mjs", { root, cwd: work, env: { GITHUB_SHA: second } });
	eq(result.outputs.version_tags, "v1.0.1", "the tags at the commit", result.log);
	result = runAction("git/steps/update-major-version-tags/action.mjs", { root, cwd: work, env: { TAG_NAME: "v1.0.0" } });
	eq(
		JSON.parse(result.outputs["tags-payload"] || "[]").map((t) => [t.tag, t.sha]),
		[
			["v1", first],
			["v1.0", first]
		],
		"rolling tags point at the tag's commit",
		result.log
	);

	console.log("detect-default-branch and validate-tag-source:");
	result = runAction("git/utilities/detect-default-branch/action.mjs", { root, cwd: work });
	eq(result.outputs["default-branch"], "master", "master", result.log);
	git("checkout", "-q", "-b", "side");
	commit("fix: side");
	git("tag", "v9.0.0");
	result = runAction("git/steps/validate-tag-source/action.mjs", { root, cwd: work, env: { GITHUB_REF: "refs/tags/v9.0.0" } });
	eq(result.outputs["should-proceed"], "false", "a tag off master is not reachable", result.log);
	git("checkout", "-q", "master");

	console.log("fix-orphaned-tags:");
	git("checkout", "-q", "side");
	const lost = commit("release: v2.0.0", "2026-01-03T00:00:00Z");
	git("checkout", "-q", "master");
	const kept = commit("release: v2.0.0", "2026-01-04T00:00:00Z");
	git("tag", "v2.0.0", lost);
	git("push", "-q", "origin", "master", "refs/tags/v2.0.0");
	result = runAction("git/steps/fix-orphaned-tags/action.mjs", {
		root,
		cwd: work,
		env: { INPUT_TAGS_DETAILED: JSON.stringify([{ name: "v2.0.0", commitSha: lost, isOrphaned: true, isAnnotated: false }]) }
	});
	eq(originGit("rev-parse", "refs/tags/v2.0.0"), kept, "the tag moves to the equivalent commit", result.log);

	console.log("fix-unsigned-tags:");
	git("tag", "v3.0.0");
	git("push", "-q", "origin", "refs/tags/v3.0.0");
	result = runAction("git/steps/fix-unsigned-tags/action.mjs", {
		root,
		cwd: work,
		env: {
			INPUT_TAGS_DETAILED: JSON.stringify([{ name: "v3.0.0", isAnnotated: false, isSigned: false }]),
			INPUT_GPG_ENABLED: "true"
		}
	});
	eq(
		[originGit("cat-file", "-t", "refs/tags/v3.0.0"), originGit("rev-parse", "refs/tags/v3.0.0^{commit}")],
		["tag", kept],
		"the commit is looked up and the tag annotated",
		result.log
	);

	console.log("setup-git-identity:");
	const slug = 'my-bot "$x"';
	result = runAction("github/steps/setup-git-identity/action.mjs", {
		root,
		cwd: work,
		env: { "INPUT_APP-SLUG": slug, GITHUB_TOKEN: "t" },
		stub: "globalThis.fetch = async () => new Response(JSON.stringify({ id: 7 }), { status: 200 });"
	});
	eq(
		[git("config", "--global", "user.name"), git("config", "--global", "user.email")],
		[`${slug}[bot]`, `7+${slug}[bot]@users.noreply.github.com`],
		"the identity is written as given",
		result.log
	);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
done("git-reads");
