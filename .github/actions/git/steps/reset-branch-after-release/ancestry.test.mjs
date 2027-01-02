#!/usr/bin/env node
// Each ancestry check of reset-branch-after-release, driven by running the
// action over a throwaway repository with a local bare origin, so the two
// commits of a check are told apart.
// Run: node .github/actions/git/steps/reset-branch-after-release/ancestry.test.mjs
import fs from "node:fs";
import path from "node:path";
import { checks, repoWithOrigin, runAction, scratch } from "../../utilities/test-repo.mjs";

const root = scratch("reset-ancestry-");
const { eq, done } = checks();

/** An `o/r.git` origin with master and next, and a release squash on master. */
function released(name) {
	const repo = repoWithOrigin(root, name);
	const { work, git, commit } = repo;
	const origin = path.join(root, name, "srv", "o", "r.git");
	fs.mkdirSync(path.dirname(origin), { recursive: true });
	fs.renameSync(repo.bare, origin);
	git("remote", "set-url", "origin", origin);
	const base = commit("chore: start");
	git("checkout", "-q", "-b", "next");
	const first = commit("fix: one (#1)");
	const head = commit("fix: two (#2)");
	git("checkout", "-q", "master");
	// On master only: in the release, not under the release head.
	const hotfix = commit("fix: hotfix (#3)");
	const release = commit("release: v1.0.0");
	git("push", "-q", "origin", "master", "next");
	return { work, git, commit, origin, server: path.join(root, name, "srv"), base, first, head, hotfix, release };
}

/**
 * Run the action. The stub refuses GraphQL (so the lease push moves the branch)
 * and, when the merged PRs are listed, runs `before` in the origin and reports
 * the one PR it names.
 */
function reset(repo, { merged, before = [] }) {
	const stub = `import { execFileSync } from "node:child_process";
globalThis.fetch = async (url) => {
	if (String(url).endsWith("/graphql")) return new Response("refused", { status: 403 });
	if (!String(url).includes("/pulls?")) return Response.json([]);
	for (const args of ${JSON.stringify(before)}) execFileSync("git", ["-C", ${JSON.stringify(repo.origin)}, ...args]);
	const pulls = ${JSON.stringify(merged ? [{ number: 7, title: "the pr", merge_commit_sha: merged }] : [])};
	return Response.json(pulls.map((pull) => ({ ...pull, merged_at: new Date().toISOString() })));
};`;
	const dir = fs.mkdtempSync(path.join(root, "summary-"));
	return runAction("git/steps/reset-branch-after-release/action.mjs", {
		root,
		cwd: repo.work,
		stub,
		env: {
			"GITHUB_WORKSPACE": repo.work,
			"GITHUB_SERVER_URL": repo.server,
			"GITHUB_STEP_SUMMARY": path.join(dir, "summary"),
			"GITHUB_RUN_ID": "",
			"INPUT_TARGET-BRANCH": "next",
			"INPUT_RELEASE-SHA": repo.release,
			"INPUT_RELEASE-HEAD-SHA": repo.head,
			"INPUT_GITHUB-TOKEN": "t",
			"INPUT_REPOSITORY": "o/r",
			"INPUT_OPEN-ISSUE-ON-FAILURE": "false"
		}
	});
}
const verdict = ({ status, outputs }) => [status, outputs.result];
const nextIn = (repo) => repo.git("ls-remote", repo.origin, "refs/heads/next").split("\t")[0];

try {
	console.log("next already contains the release:");
	let repo = released("noop");
	repo.git("checkout", "-q", "-B", "next", repo.release);
	const ahead = repo.commit("fix: after the release");
	repo.git("push", "-q", "-f", "origin", "next");
	let result = reset(repo, {});
	eq([...verdict(result), nextIn(repo)], [0, "noop", ahead], "it is left as it is", result.log);

	console.log("a merged commit only the new tip has:");
	repo = released("tip");
	// next is gone by the time of the audit, so only the new tip can hold it.
	result = reset(repo, { merged: repo.hotfix, before: [["update-ref", "-d", "refs/heads/next"]] });
	eq(verdict(result), [0, "reset"], "it is found on the new tip", result.log);

	console.log("a merged commit that landed on the branch after the update:");
	repo = released("current");
	repo.git("checkout", "-q", "-B", "later", repo.release);
	const landed = repo.commit("fix: landed (#7)");
	const after = repo.commit("fix: and another");
	repo.git("push", "-q", "origin", "later");
	result = reset(repo, { merged: landed, before: [["update-ref", "refs/heads/next", after]] });
	eq(verdict(result), [0, "reset"], "it is found on the branch as it is now", result.log);

	console.log("a merged commit that shipped in the release:");
	repo = released("head");
	result = reset(repo, { merged: repo.first });
	eq(verdict(result), [0, "reset"], "it is found under the release head", result.log);

	console.log("a merged commit that is nowhere:");
	repo = released("lost");
	repo.git("checkout", "-q", "-B", "aside", repo.base);
	const aside = repo.commit("fix: aside (#7)");
	repo.git("push", "-q", "origin", "aside");
	result = reset(repo, { merged: aside });
	eq(verdict(result), [1, "lost"], "the step reports it", result.log);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
done("reset-branch-after-release ancestry");
