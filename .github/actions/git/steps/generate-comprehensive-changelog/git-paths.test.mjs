#!/usr/bin/env node
// The changelog paths that read git themselves, and the author link lookup.
// Run: node .github/actions/git/steps/generate-comprehensive-changelog/git-paths.test.mjs
import fs from "node:fs";
import { checks, repoWithOrigin, scratch } from "../../utilities/test-repo.mjs";

process.env.GITHUB_REPOSITORY = "example-org/example-repo";
const { generateComprehensiveChangelog, convertAuthorToGitHubLink } = await import("./action.mjs");

const root = scratch("changelog-git-");
const cwd = process.cwd();
const { eq, done } = checks();

try {
	const { work, git, commit } = repoWithOrigin(root, "r");
	commit("chore: start");
	git("tag", "v1.0.0");
	git("checkout", "-q", "-b", "side");
	commit("fix: on the side");
	git("checkout", "-q", "master");
	git("merge", "-q", "--no-ff", "-m", "feat: merge title", "side");
	commit("feat: direct");
	process.chdir(work);

	console.log("from a range:");
	const ranged = await generateComprehensiveChangelog("v1.0.0..HEAD", null, null);
	eq([ranged.includes("on the side"), ranged.includes("direct")], [true, true], "both commits");
	eq(ranged.includes("merge title"), false, "the merge commit is left out");
	console.log("from the last tag:");
	eq((await generateComprehensiveChangelog()) === ranged, true, "the same notes without a range");
	console.log("single commit message:");
	const single = await generateComprehensiveChangelog(null, [], null, true);
	eq(single.startsWith("feat: direct"), true, "the current commit's subject");
	console.log("a range that is not here:");
	let message = "";
	try {
		await generateComprehensiveChangelog("0000000000000000000000000000000000000001..HEAD", null, null);
	} catch (error) {
		message = error.message;
	}
	eq(message.includes("is not present in this checkout"), true, "is refused");

	console.log("the PR a commit is attributed to:");
	const own = { full_name: "example-org/example-repo" };
	const record = (number, head, base, from = own) => ({
		number,
		merged_at: "2026-01-01T00:00:00Z",
		head: { ref: head, repo: from },
		base: { ref: base, repo: { ...own, default_branch: "main" } }
	});
	const attributed = async (...pulls) => {
		globalThis.fetch = async (url) => new Response(JSON.stringify(String(url).endsWith("/pulls") ? pulls : {}), { status: 200 });
		const notes = await generateComprehensiveChangelog("v1.0.0..HEAD", null, "t");
		return /direct \(#(\d+)\)/.exec(notes)?.[1] ?? "";
	};
	for (const branch of ["", "main"]) {
		process.env.DEFAULT_BRANCH = branch;
		const how = branch ? "default branch given" : "default branch from the PR";
		eq(await attributed(record(3, "next", "main"), record(7, "feat/x", "next")), "7", `${how}: the release PR into main is passed over`);
		eq(await attributed(record(3, "next", "trunk"), record(7, "feat/x", "next")), "3", `${how}: next into another branch counts`);
		const fork = { full_name: "someone/example-repo" };
		eq(await attributed(record(3, "next", "main", fork), record(7, "feat/x", "next")), "3", `${how}: a fork's next counts`);
	}
	process.env.DEFAULT_BRANCH = "dev";
	eq(
		await attributed(record(3, "next", "master"), record(7, "feat/x", "next")),
		"7",
		"dev is the default: next into master is passed over"
	);
	delete process.env.DEFAULT_BRANCH;

	console.log("author lookup:");
	const asked = [];
	let items = [{ login: "found" }];
	globalThis.fetch = async (url) => {
		asked.push(url);
		return new Response(JSON.stringify({ items }), { status: 200 });
	};
	eq(await convertAuthorToGitHubLink("A Person", "a@example.com", "t"), "[@found](https://github.com/found)", "a match links");
	items = [];
	eq(await convertAuthorToGitHubLink("A Person", "a@example.com", "t"), "A Person (a@example.com)", "no match keeps the name");
	eq(asked.length, 2, "both asked the API");
	eq(await convertAuthorToGitHubLink("A Person", "a@example.com", null), "A Person (a@example.com)", "no token, no lookup");
	eq(await convertAuthorToGitHubLink("A Person", "", "t"), "A Person", "no email, no lookup");
	eq(asked.length, 2, "neither asked the API");
} finally {
	process.chdir(cwd);
	fs.rmSync(root, { recursive: true, force: true });
}
done("changelog git paths");
