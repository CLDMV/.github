#!/usr/bin/env node
// get-commit-range over ordinary repositories: which base it picks, the
// outputs, the categorized commits, and where the commits file goes.
// Run: node .github/actions/git/steps/get-commit-range/test.mjs
import fs from "node:fs";
import path from "node:path";
import { checks, repoWithOrigin, runAction, scratch } from "../../utilities/test-repo.mjs";

const root = scratch("commit-range-");
const { eq, done } = checks();
const temp = path.join(root, "runner-temp");
fs.mkdirSync(temp);

const range = (work, env = {}) => {
	const result = runAction("git/steps/get-commit-range/action.mjs", { root, cwd: work, env: { RUNNER_TEMP: temp, ...env } });
	eq(result.status, 0, "the step succeeds", result.log);
	return result;
};
const picked = ({ outputs }) => [outputs["base-ref"], outputs["commit-range"], outputs["commit-count"], outputs["has-commits"]];
const subjects = ({ outputs }) => JSON.parse(outputs.commits || "[]").map((c) => `${c.category}:${c.subject}`);

try {
	console.log("latest version tag:");
	const { work, git, commit } = repoWithOrigin(root, "tags");
	commit("chore: start");
	git("tag", "v1.9.0");
	commit("fix: nine");
	git("tag", "-a", "-m", "ten", "v1.10.0");
	commit('feat: something\n\nA body with $dollars, "quotes" and %H.');
	git("tag", "v1.10.0-rc.1");
	commit("fix: last");
	git("push", "-q", "origin", "master", "--tags");

	let result = range(work);
	eq(picked(result), ["v1.10.0", "v1.10.0..HEAD", "2", "true"], "v1.10.0 is newer than v1.9.0; the rc tag is no version");
	eq(subjects(result), ["fix:fix: last", "feature:feat: something"], "the commits are categorized");
	const [, feature] = JSON.parse(result.outputs.commits);
	eq(
		[feature.body, feature.author, feature.email],
		['feat: something\n\nA body with $dollars, "quotes" and %H.', "Test Person", "person@example.com"],
		"body, author and email"
	);
	eq(feature.date.length > 0 && feature.hash.length === 7, true, "date and short hash");

	const file = result.outputs["commits-file"];
	eq(path.basename(file), "gh-commits.json", "the commits file keeps its name");
	eq(path.dirname(path.dirname(file)), temp, "inside a folder of its own under RUNNER_TEMP");
	eq(fs.statSync(file).mode & 0o777, 0o600, "readable by its owner only");
	eq(fs.readFileSync(file, "utf8"), result.outputs.commits, "the file holds the commits");
	eq(range(work).outputs["commits-file"] !== file, true, "a second run gets another folder");

	console.log("exclude-version:");
	result = range(work, { EXCLUDE_VERSION: "v1.10.0" });
	eq(picked(result), ["v1.9.0", "v1.9.0..HEAD", "3", "true"], "the excluded tag is skipped");

	console.log("head-ref and an override:");
	result = range(work, { BASE_REF_OVERRIDE: "v1.9.0", HEAD_REF: "v1.10.0" });
	eq(picked(result), ["v1.9.0", "v1.9.0..v1.10.0", "1", "true"], "the range ends at head-ref");
	eq(subjects(result), ["fix:fix: nine"], "only those commits");

	console.log("no tags:");
	const plain = repoWithOrigin(root, "none");
	const first = plain.commit("chore: start");
	plain.commit("fix: one");
	plain.git("push", "-q", "origin", "master");
	result = range(plain.work);
	eq(picked(result), [first, `${first}..HEAD`, "1", "true"], "the initial commit is the base");

	console.log("orphaned tag:");
	const orphan = repoWithOrigin(root, "orphan");
	orphan.commit("chore: start", "2026-01-01T00:00:00Z");
	orphan.git("checkout", "-q", "-b", "side");
	orphan.commit("release: v2.0.0", "2026-01-02T00:00:00Z");
	orphan.git("tag", "v2.0.0");
	orphan.git("checkout", "-q", "master");
	const squash = orphan.commit("release: v2.0.0 squashed", "2026-01-03T00:00:00Z");
	orphan.git("push", "-q", "origin", "master", "--tags");
	orphan.git("checkout", "-q", "-b", "next");
	orphan.commit("fix: after", "2026-01-04T00:00:00Z");
	result = range(orphan.work);
	eq(picked(result), [squash, `${squash}..HEAD`, "1", "true"], "the merge base with origin/master replaces it");

	console.log("empty range falls back to the merge base:");
	orphan.git("tag", "v3.0.0");
	result = range(orphan.work);
	eq(picked(result), [squash, `${squash}..HEAD`, "1", "true"], "the fallback range is used");
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
done("get-commit-range");
