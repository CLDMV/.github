#!/usr/bin/env node
// Values reach git as an argument list, so a tag name with any punctuation git
// allows is read and written as that one name. Runs the real action files in
// throwaway repositories with a local bare origin.
// Run: node .github/actions/git/utilities/tag-names.test.mjs
import fs from "node:fs";
import path from "node:path";
import { actions, checks, repoWithOrigin, runAction, scratch } from "./test-repo.mjs";
import { getTagInfo, tagExists } from "./git-utils.mjs";
import { run as updateTag } from "../../github/api/tag/update/_impl.mjs";

const NAMES = ["v1.0.0-a;b", "v1.0.0-a&b", "v1.0.0-$x", "v1.0.0-(c)", "v1.0.0-'q", 'v1.0.0-"q'];

const root = scratch("tag-names-");
const cwd = process.cwd();
const { eq, done } = checks();
// tag/update falls back to the API when git fails; there is none here.
globalThis.fetch = async () => {
	throw new Error("no network in this test");
};

/** Argument lists that write an annotated or signed tag without the shared builder. */
const handBuilt = (source) =>
	[...source.matchAll(/\[\s*["'`]tag["'`][^\]]*\]/g)]
		.map((match) => match[0])
		.filter((list) => /["'`](?:-[asumF]|--(?:annotate|sign|message|file|local-user)\b[^"'`]*)["'`]/.test(list));

try {
	console.log("one builder for annotated and signed tags:");
	eq(handBuilt('git(["tag", "-a", "-F", file, tag, sha])').length, 1, "a hand-built list is found");
	eq(handBuilt('git(["tag", "-f", tag, sha]); gitCommand(["tag", "-d", "--", tag])'), [], "a lightweight tag or delete is not one");
	for (const file of [
		"github/api/tag/create/_impl.mjs",
		"github/api/tag/update/_impl.mjs",
		"github/steps/fix-orphaned-releases/action.mjs"
	]) {
		const source = fs.readFileSync(path.join(actions, file), "utf8");
		eq([/\bannotatedTagArgs\(\{/.test(source), handBuilt(source)], [true, []], `${file} builds them with annotatedTagArgs`);
	}

	let index = 0;
	for (const name of NAMES) {
		console.log(`tag ${name}:`);
		const { work, git, originGit, commit } = repoWithOrigin(root, `n${index++}`);
		const sha = commit("first");
		git("tag", "-a", "-m", "the message", name);
		git("push", "-q", "origin", "master", `refs/tags/${name}`);

		const detailed = runAction("git/steps/get-detailed-tags/action.mjs", { root, cwd: work });
		const [meta] = JSON.parse(detailed.outputs["tags-detailed"] || "[{}]");
		eq(
			[meta.name, meta.objectType, meta.commitSha, meta.isAnnotated, meta.isOrphaned],
			[name, "tag", sha, true, false],
			"get-detailed-tags reads it",
			detailed.log
		);

		process.chdir(work);
		const info = getTagInfo(name);
		eq(tagExists(name), true, "tagExists");
		eq([info?.commit, info?.isAnnotated, info?.message], [sha, true, "the message"], "getTagInfo reads it");
		process.chdir(cwd);

		const valid = runAction("git/steps/validate-tag-source/action.mjs", {
			root,
			cwd: work,
			env: { GITHUB_REF: `refs/tags/${name}` }
		});
		eq(valid.outputs["should-proceed"], "true", "validate-tag-source finds it on master", valid.log);

		const orphans = runAction("github/jobs/fix-orphaned-version-tags/action.mjs", { root, cwd: work });
		eq(
			JSON.parse(orphans.outputs["orphaned-tags-json"] || "[]"),
			[
				{ tag: "v1.0", sha },
				{ tag: "v1", sha }
			],
			"fix-orphaned-version-tags reads its commit",
			orphans.log
		);

		for (const annotate of [false, true]) {
			const next = commit(`next ${annotate}`);
			process.chdir(work);
			let error = "";
			try {
				await updateTag({ token: "t", repo: "o/r", tag: name, sha: next, message: "## Heading\n\nbody", gpg_enabled: annotate });
			} catch (e) {
				error = e.message;
			}
			process.chdir(cwd);
			const ref = `refs/tags/${name}`;
			eq(
				[error, originGit("cat-file", "-t", ref), originGit("rev-parse", `${ref}^{commit}`)],
				["", annotate ? "tag" : "commit", next],
				`tag/update writes it (${annotate ? "annotated" : "lightweight"})`
			);
			if (annotate) eq(originGit("cat-file", "-p", ref).endsWith("\n\n## Heading\n\nbody"), true, "the message is whole");
		}

		// The tag is gone, its release is not.
		git("tag", "-d", name);
		git("push", "-q", "origin", `:refs/tags/${name}`);
		git("push", "-q", "origin", "master");
		const release = { id: 1, tag_name: name, name: `## Release ${name}`, draft: false, target_commitish: "master" };
		for (const annotate of [false, true]) {
			const head = git("rev-parse", "HEAD");
			const fixed = runAction("github/steps/fix-orphaned-releases/action.mjs", {
				root,
				cwd: work,
				env: {
					GITHUB_REPOSITORY: "o/r",
					INPUT_GITHUB_TOKEN: "t",
					INPUT_GPG_ENABLED: String(annotate),
					INPUT_GPG_PRIVATE_KEY: "",
					TEST_RELEASES: JSON.stringify([release])
				},
				stub: "globalThis.fetch = async () => new Response(process.env.TEST_RELEASES, { status: 200 });"
			});
			const ref = `refs/tags/${name}`;
			let written = [];
			try {
				written = [originGit("cat-file", "-t", ref), originGit("rev-parse", `${ref}^{commit}`)];
			} catch {
				// not on the remote
			}
			eq(
				[fixed.status, ...written],
				[0, annotate ? "tag" : "commit", head],
				`fix-orphaned-releases writes it (${annotate ? "annotated" : "lightweight"})`,
				fixed.log
			);
			if (annotate && written.length) eq(originGit("cat-file", "-p", ref).endsWith(`\n\n${release.name}`), true, "the heading is kept");
			for (const remove of [
				["tag", "-d", name],
				["push", "-q", "origin", `:refs/tags/${name}`]
			]) {
				try {
					git(...remove);
				} catch {
					// the step did not write it
				}
			}
		}
	}
} finally {
	process.chdir(cwd);
	fs.rmSync(root, { recursive: true, force: true });
}
done("tag-names");
