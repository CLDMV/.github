#!/usr/bin/env node
// fetch mode against local repositories: each gitlink is cloned and pinned,
// whatever punctuation its path carries.
// Run: node .github/actions/github/steps/fetch-embedded-repos/fetch.test.mjs
import fs from "node:fs";
import path from "node:path";
import { checks, gitIn, repoWithOrigin, runAction, scratch } from "../../../git/utilities/test-repo.mjs";
import { pathToSuffix } from "./_impl.mjs";

const root = scratch("embedded-fetch-");
const { eq, done } = checks();

try {
	for (const [name, link] of [
		["plain", "tests"],
		["punctuated", "dir/a $b"]
	]) {
		const server = path.join(root, `${name}-server`);
		const embedded = path.join(server, "o", `parent-${pathToSuffix(link)}.git`);
		const source = repoWithOrigin(root, `${name}-source`);
		fs.writeFileSync(path.join(source.work, "file.txt"), "content\n");
		source.git("add", "file.txt");
		const sha = source.commit("first");
		gitIn(root)("clone", "-q", "--bare", source.work, embedded);

		const parent = repoWithOrigin(root, `${name}-parent`);
		parent.git("update-index", "--add", "--cacheinfo", `160000,${sha},${link}`);
		parent.git("commit", "-q", "-m", "link");

		const result = runAction("github/steps/fetch-embedded-repos/action.mjs", {
			root,
			cwd: parent.work,
			env: { INPUT_TOKEN: "t", INPUT_CONVENTION: "per-path", GITHUB_REPOSITORY: "o/parent", GITHUB_SERVER_URL: server }
		});
		eq([result.status, result.outputs.fetched_paths], [0, link], `${name}: fetched`, result.log);
		const file = path.join(parent.work, link, "file.txt");
		eq(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", "content\n", `${name}: checked out`);
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
done("fetch-embedded-repos fetch");
