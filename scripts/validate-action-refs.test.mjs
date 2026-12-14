// @Project: @cldmv/.github
// @Filename: /validate-action-refs.test.mjs
// @Date: 2026-12-14
// @Author: Shinrai
// @Last modified: 2026-12-14
// @Copyright: CLDMV

// @fileoverview scripts/validate-action-refs.mjs checks this repo's own
// `uses: CLDMV/.github/...@<ref>` references against what that ref holds.
// This repo's local-* runs take the reusable workflows from the pushed
// commit, but every `@v4` action inside them comes from the v4 tag, so a
// new action referenced `@v4` breaks those runs until a release moves v4
// (v4.56.0's publish, #705). Each row builds a throwaway git repo with a
// v4 tag and runs the validator against it:
//   - a `@v4` reference to a path the v4 tag has passes;
//   - a `@v4` reference to a path added after v4 fails, pointing at the
//     pin-then-flip note;
//   - a SHA pin to a commit that has the path passes, and warns once the
//     v4 tag has the path too (time to flip back to @v4);
//   - a SHA pin to a commit without the path fails;
//   - reusable workflow references get the same check;
//   - a ref that doesn't exist fails;
//   - with an origin remote, a stale local v4 is refreshed first;
//   - outside a git checkout the check is skipped with a notice.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "validate-action-refs.mjs");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const git = (cwd, ...args) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "fixture",
			GIT_AUTHOR_EMAIL: "fixture@example.com",
			GIT_COMMITTER_NAME: "fixture",
			GIT_COMMITTER_EMAIL: "fixture@example.com",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1"
		}
	}).trim();

const write = (root, rel, text) => {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
};

const action = (name) =>
	`name: ${name}\ndescription: fixture\nruns:\n  using: composite\n  steps:\n    - run: echo hi\n      shell: bash\n`;
const reusable = "on:\n  workflow_call:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";

// Repo layout: commit A has actions/old + workflows/old-reusable.yml and is
// tagged v4. Commit B adds actions/new + workflows/new-reusable.yml.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "validate-action-refs-"));
git(root, "init", "-q", "-b", "main");
git(root, "config", "commit.gpgsign", "false");
git(root, "config", "tag.gpgsign", "false");
write(root, "package.json", JSON.stringify({ name: "fixture", version: "4.2.0" }) + "\n");
write(root, ".github/actions/old/action.yml", action("old"));
write(root, ".github/workflows/old-reusable.yml", reusable);
write(root, ".github/workflows/caller.yml", "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
git(root, "add", "-A");
git(root, "commit", "-q", "-m", "A");
const shaA = git(root, "rev-parse", "HEAD");
git(root, "tag", "v4");
write(root, ".github/actions/new/action.yml", action("new"));
write(root, ".github/workflows/new-reusable.yml", reusable);
git(root, "add", "-A");
git(root, "commit", "-q", "-m", "B");
const shaB = git(root, "rev-parse", "HEAD");

/** Write caller.yml with the given step/job `uses:` lines, run the validator, return { code, out }. */
const run = (stepUses = [], jobUses = []) => {
	let text = "on: push\njobs:\n";
	jobUses.forEach((u, i) => {
		text += `  call${i}:\n    uses: ${u}\n`;
	});
	text += "  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
	for (const u of stepUses) text += `      - uses: ${u}\n`;
	write(root, ".github/workflows/caller.yml", text);
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...process.env, VALIDATE_ACTION_REFS_ROOT: root, GITHUB_STEP_SUMMARY: "" }
	});
	return { code: res.status, out: `${res.stdout}\n${res.stderr}` };
};

console.log("@v4 references:");
{
	const r = run(["CLDMV/.github/.github/actions/old@v4"]);
	ok("a path the v4 tag has passes", r.code === 0 && !/warning/i.test(r.out), r.out);
}
{
	const r = run(["CLDMV/.github/.github/actions/new@v4"]);
	ok("a path added after v4 fails", r.code === 1, r.out);
	ok("names the finding", /not-on-release-tag/.test(r.out), r.out);
	ok("points at the pin-then-flip note", /docs\/conventions\/new-internal-actions\.md/.test(r.out), r.out);
	ok("says to pin a SHA", /SHA/.test(r.out), r.out);
}
{
	const r = run([], ["CLDMV/.github/.github/workflows/new-reusable.yml@v4"]);
	ok("a reusable workflow added after v4 fails", r.code === 1 && /not-on-release-tag/.test(r.out), r.out);
}
{
	const r = run([], ["CLDMV/.github/.github/workflows/old-reusable.yml@v4"]);
	ok("a reusable workflow the v4 tag has passes", r.code === 0, r.out);
}

console.log("SHA pins:");
{
	const r = run([`CLDMV/.github/.github/actions/new@${shaB}`]);
	ok("a pin to a commit that has the path passes", r.code === 0, r.out);
	ok("and doesn't warn while v4 lacks the path", !/pin-on-release-tag/.test(r.out), r.out);
}
{
	const r = run([`CLDMV/.github/.github/actions/old@${shaA}`]);
	ok("a pin whose path is on v4 still passes", r.code === 0, r.out);
	ok("but warns to flip it back", /pin-on-release-tag/.test(r.out) && /::warning /.test(r.out), r.out);
	ok("the warning says @v4", /@v4/.test(r.out), r.out);
}
{
	const r = run([`CLDMV/.github/.github/actions/new@${shaA}`]);
	ok("a pin to a commit without the path fails", r.code === 1 && /not-at-pinned-ref/.test(r.out), r.out);
}

console.log("unknown refs:");
{
	const r = run(["CLDMV/.github/.github/actions/old@v9"]);
	ok("a ref that doesn't exist fails", r.code === 1 && /v9/.test(r.out), r.out);
}

console.log("origin remote:");
{
	// A clone whose local v4 is stale: origin's v4 has moved to B. With an
	// origin remote the validator fetches v4 first, so new@v4 passes.
	const clone = fs.mkdtempSync(path.join(os.tmpdir(), "validate-action-refs-clone-"));
	git(root, "tag", "-f", "v4", shaB);
	git(clone, "clone", "-q", root, ".");
	git(clone, "tag", "-f", "v4", shaA);
	git(root, "tag", "-f", "v4", shaB);
	write(
		clone,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/new@v4\n"
	);
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...process.env, VALIDATE_ACTION_REFS_ROOT: clone, GITHUB_STEP_SUMMARY: "" }
	});
	ok("a stale local v4 is refreshed from origin", res.status === 0, `${res.stdout}\n${res.stderr}`);
	git(root, "tag", "-f", "v4", shaA);
	fs.rmSync(clone, { recursive: true, force: true });
}

console.log("outside a git checkout:");
{
	const plain = fs.mkdtempSync(path.join(os.tmpdir(), "validate-action-refs-plain-"));
	write(plain, "package.json", JSON.stringify({ name: "fixture", version: "4.2.0" }) + "\n");
	write(plain, ".github/actions/new/action.yml", action("new"));
	write(
		plain,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/new@v4\n"
	);
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...process.env, VALIDATE_ACTION_REFS_ROOT: plain, GITHUB_STEP_SUMMARY: "", GIT_CEILING_DIRECTORIES: path.dirname(plain) }
	});
	const out = `${res.stdout}\n${res.stderr}`;
	ok("skips the self-reference check", res.status === 0, out);
	ok("and says so", /not a git checkout/.test(out), out);
	fs.rmSync(plain, { recursive: true, force: true });
}

fs.rmSync(root, { recursive: true, force: true });

if (failures) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nall checks passed");
