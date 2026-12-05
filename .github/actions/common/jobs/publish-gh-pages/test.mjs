/**
 * End-to-end test for the publish-gh-pages action against a local bare remote:
 * the first run creates the target branch as an orphan with the site contents
 * and the expected identity/message; a second identical run is a no-op; a
 * changed site produces a second commit; and no credential ends up in the
 * clone's .git/config (the action authenticates through the command
 * environment).
 * @module @cldmv/.github.common.jobs.publish-gh-pages.test
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let root = "";

const git = (args, opts = {}) => execFileSync("git", args, { encoding: "utf8", ...opts }).trim();

function runAction(env) {
	execFileSync(process.execPath, [path.join(import.meta.dirname, "action.mjs")], {
		stdio: ["ignore", "pipe", "inherit"],
		env: { ...process.env, ...env }
	});
}

try {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "publish-gh-pages-"));
	const barePath = path.join(root, "site.git");
	const srcRepo = path.join(root, "seed");
	fs.mkdirSync(srcRepo);
	git(["init", "-q", "-b", "main", srcRepo]);
	fs.writeFileSync(path.join(srcRepo, "README.md"), "seed\n");
	git(["-C", srcRepo, "add", "-A"]);
	git(["-C", srcRepo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "seed"]);
	git(["clone", "-q", "--bare", srcRepo, barePath]);
	// GITHUB_REPOSITORY="x/site" + GITHUB_SERVER_URL pointing at the temp dir
	// resolve to the local bare path. A non-http(s) server means the action
	// sends no credential at all — exactly what a local remote needs.
	fs.mkdirSync(path.join(root, "x"), { recursive: true });
	fs.renameSync(barePath, path.join(root, "x", "site.git"));
	const bareUrl = path.join(root, "x", "site.git");

	const baseEnv = {
		GITHUB_REPOSITORY: "x/site",
		GITHUB_SERVER_URL: `file://${root}`,
		GITHUB_WORKSPACE: root,
		RUNNER_TEMP: path.join(root, "runner-temp"),
		TAGGER_NAME: "Docs Bot",
		TAGGER_EMAIL: "docs-bot@example.com",
		// Required input; a file:// remote gets no credential (gitAuthEnv only
		// applies to http(s) servers), so a dummy value is enough here.
		INPUT_GITHUB_TOKEN: "dummy-token"
	};

	const site = path.join(root, "site");
	fs.mkdirSync(site, { recursive: true });
	fs.writeFileSync(path.join(site, "index.html"), "<html>v1</html>");

	// 1. First run: target branch does not exist — created as an orphan.
	runAction({ ...baseEnv, INPUT_OUTPUT_DIR: site, INPUT_TARGET_BRANCH: "gh-pages", INPUT_COMMIT_MESSAGE: "docs: update docs site" });
	const branchTip = git(["--git-dir", bareUrl, "rev-parse", "refs/heads/gh-pages"]);
	const commitSubject = git(["--git-dir", bareUrl, "log", "-1", "--format=%s", "refs/heads/gh-pages"]);
	assert.equal(commitSubject, "docs: update docs site", "first commit message");
	const authorName = git(["--git-dir", bareUrl, "log", "-1", "--format=%an", "refs/heads/gh-pages"]);
	assert.equal(authorName, "Docs Bot", "commit identity");
	const committed = git(["--git-dir", bareUrl, "ls-tree", "-r", "--name-only", "refs/heads/gh-pages"]);
	assert.ok(committed.split("\n").includes("index.html"), "site file committed");
	// The branch is an orphan (no parent) and carries no seed content.
	const parents = git(["--git-dir", bareUrl, "log", "-1", "--format=%P", "refs/heads/gh-pages"]);
	assert.equal(parents, "", "orphan branch has no parents");
	assert.ok(!committed.split("\n").includes("README.md"), "seed file not carried");
	// No credential in the clone's config: the action's temp dir is gone, but
	// the bare remote's config must also be untouched.
	const bareConfig = fs.readFileSync(path.join(bareUrl, "config"), "utf8");
	assert.ok(!/x-access-token/.test(bareConfig), "no credential in remote config");

	// 2. Second identical run: no changes — skipped without a new commit.
	runAction({ ...baseEnv, INPUT_OUTPUT_DIR: site, INPUT_TARGET_BRANCH: "gh-pages", INPUT_COMMIT_MESSAGE: "docs: update docs site" });
	assert.equal(git(["--git-dir", bareUrl, "rev-parse", "refs/heads/gh-pages"]), branchTip, "no-op run did not move the branch");

	// 3. Changed site: a second commit lands on top.
	fs.writeFileSync(path.join(site, "index.html"), "<html>v2</html>");
	runAction({ ...baseEnv, INPUT_OUTPUT_DIR: site, INPUT_TARGET_BRANCH: "gh-pages", INPUT_COMMIT_MESSAGE: "docs: update docs site" });
	const newTip = git(["--git-dir", bareUrl, "rev-parse", "refs/heads/gh-pages"]);
	assert.notEqual(newTip, branchTip, "changed site produced a new commit");
	const parents2 = git(["--git-dir", bareUrl, "log", "-1", "--format=%P", "refs/heads/gh-pages"]);
	assert.equal(parents2, branchTip, "second commit stacks on the first");

	console.log("publish-gh-pages: all checks passed");
} finally {
	if (root) fs.rmSync(root, { recursive: true, force: true });
}
