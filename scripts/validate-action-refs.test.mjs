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
// (v4.56.0's publish, #705). Each row runs the validator against a clone of
// a throwaway upstream repo whose v4 tag lacks the newest action:
//   - a `@v4` reference to a path the v4 tag has passes;
//   - a `@v4` reference to a path added after v4 fails, pointing at the
//     pin-then-flip note, for actions and reusable workflows;
//   - a SHA pin to a commit that has the path passes, and warns once the
//     v4 tag has the path too (time to flip back to @v4);
//   - a SHA pin to a commit without the path fails;
//   - another tag or branch without the path fails with its own wording;
//   - a ref that doesn't exist fails;
//   - a stale local v4 is read fresh from origin;
//   - a depth-1, no-tags clone (CI's checkout) gets the same answers;
//   - a full clone stays full, and its tags and refs are untouched;
//   - an unreachable origin fails once, not once per line;
//   - an origin that isn't CLDMV/.github (a fork) is ignored, and the
//     origin URL forms that are CLDMV/.github are recognised;
//   - Ctrl-C (to the whole process group) during a fetch or a version check
//     stops the run with 130, no finding and no scratch refs left;
//   - `with:` inputs are read at 2- and 4-space indents;
//   - .git/shallow is put back after a fetch in a shallow clone, and an
//     interrupt right after a fetch still drops its scratch ref;
//   - a pin passing an input v4's copy lacks isn't told to flip back;
//   - a path that doesn't exist anywhere is reported as missing, not pinned;
//   - `with: # comment` is read, and `with: { ... }` is a parse finding;
//   - an input the ref's copy lacks is an error for a pinned action and for
//     any reusable workflow, and holds back the flip-back warning;
//   - a commit something else reaches keeps its .git/shallow entry;
//   - the pin rule covers only files this repo's own runs take from the
//     pushed commit (push workflows and what they reach through ./);
//     tag-only files are checked against the working tree;
//   - composites reached through ./, workflows with workflow_dispatch as
//     well as workflow_call, and list-form triggers count as run-from-commit;
//   - a pinned copy's own @v4 references (paths and inputs) and its own
//     pins (paths and inputs) are checked, and an unreadable inner pin is
//     fetch-failed; in a tag-only file the @v4 ones are checked against the
//     working tree;
//   - another tag's inputs are checked against that tag's copies;
//   - ./ calls inside a pinned copy are followed, and a workflow without
//     workflow_call counts as absent (at a ref, in the tree, or via ./);
//   - inputs to ./ reusable workflows, and inputs the working tree dropped
//     from a reusable v4 still declares, are errors;
//   - an input only the working-tree copy of an action declares warns;
//   - without an origin remote, the fallback URL is used;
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

const gitEnv = {
	...process.env,
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.com",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.com",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1"
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv }).trim();

const write = (root, rel, text) => {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
};

const action = (name) =>
	`name: ${name}\ndescription: fixture\nruns:\n  using: composite\n  steps:\n    - run: echo hi\n      shell: bash\n`;
const reusable = "on:\n  workflow_call:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
// Every fixture dir goes on this list and is removed at exit, even when a
// git call throws partway through.
const fixtureDirs = [];
process.on("exit", () => {
	for (const dir of fixtureDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const tmp = (name) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `validate-action-refs-${name}-`));
	fixtureDirs.push(dir);
	return dir;
};
/** Run the validator against `repo` as it stands (caller.yml written by the row). */
const runAsIs = (repo, env = {}) => {
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...gitEnv, VALIDATE_ACTION_REFS_ROOT: repo, VALIDATE_ACTION_REFS_SELF_URL: upstreamUrl, GITHUB_STEP_SUMMARY: "", ...env }
	});
	return { code: res.status, out: `${res.stdout}\n${res.stderr}` };
};

// Upstream: commit A has actions/old + workflows/old-reusable.yml and is
// tagged v4 (annotated, like the release pipeline's). Commit B adds
// actions/new + workflows/new-reusable.yml and is the tip of main, also
// tagged v4.1.0-pre (a tag that isn't the release tag).
const upstream = tmp("upstream");
git(upstream, "init", "-q", "-b", "main");
write(upstream, "package.json", JSON.stringify({ name: "fixture", version: "4.2.0" }) + "\n");
write(upstream, ".github/actions/old/action.yml", action("old"));
write(upstream, ".github/workflows/old-reusable.yml", reusable);
write(upstream, ".github/workflows/caller.yml", "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
git(upstream, "add", "-A");
git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "A");
const shaA = git(upstream, "rev-parse", "HEAD");
git(upstream, "tag", "--no-sign", "-a", "-m", "v4", "v4");
write(upstream, ".github/actions/new/action.yml", action("new"));
write(upstream, ".github/workflows/new-reusable.yml", reusable);
git(upstream, "add", "-A");
git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "B");
const shaB = git(upstream, "rev-parse", "HEAD");
git(upstream, "tag", "--no-sign", "-a", "-m", "pre", "v4.1.0-pre");
// A file:// URL so `git clone --depth` makes a real shallow clone.
const upstreamUrl = `file://${upstream}`;

/** Write caller.yml in `repo` with the given step and job `uses:` lines, run the validator, return { code, out }. */
const run = (repo, stepUses = [], jobUses = [], env = {}, wrap = []) => {
	let text = "on: push\njobs:\n";
	jobUses.forEach((u, i) => {
		text += `  call${i}:\n    uses: ${u}\n`;
	});
	text += "  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
	for (const u of stepUses) text += `      - uses: ${u}\n`;
	write(repo, ".github/workflows/caller.yml", text);
	const argv = [...wrap, process.execPath, script];
	const res = spawnSync(argv[0], argv.slice(1), {
		encoding: "utf8",
		env: { ...gitEnv, VALIDATE_ACTION_REFS_ROOT: repo, VALIDATE_ACTION_REFS_SELF_URL: upstreamUrl, GITHUB_STEP_SUMMARY: "", ...env }
	});
	return { code: res.status, out: `${res.stdout}\n${res.stderr}` };
};

// Full clone: origin = upstream (standing in for CLDMV/.github through
// VALIDATE_ACTION_REFS_SELF_URL), like a developer's checkout.
const full = tmp("full");
git(full, "clone", "-q", upstreamUrl, ".");

console.log("@v4 references:");
{
	const r = run(full, ["CLDMV/.github/.github/actions/old@v4"]);
	ok("a path the v4 tag has passes", r.code === 0 && !/warning/i.test(r.out), r.out);
}
{
	const r = run(full, ["CLDMV/.github/.github/actions/new@v4"]);
	ok("a path added after v4 fails", r.code === 1, r.out);
	ok("names the finding", /not-on-release-tag/.test(r.out), r.out);
	ok("points at the pin-then-flip note", /docs\/conventions\/new-internal-actions\.md/.test(r.out), r.out);
	ok("says to pin a SHA", /SHA/.test(r.out), r.out);
}
{
	const r = run(full, [], ["CLDMV/.github/.github/workflows/new-reusable.yml@v4"]);
	ok("a reusable workflow added after v4 fails", r.code === 1 && /not-on-release-tag/.test(r.out), r.out);
}
{
	const r = run(full, [], ["CLDMV/.github/.github/workflows/old-reusable.yml@v4"]);
	ok("a reusable workflow the v4 tag has passes", r.code === 0, r.out);
}

console.log("SHA pins:");
{
	const r = run(full, [`CLDMV/.github/.github/actions/new@${shaB}`]);
	ok("a pin to a commit that has the path passes", r.code === 0, r.out);
	ok("and doesn't warn while v4 lacks the path", !/pin-on-release-tag/.test(r.out), r.out);
}
{
	const r = run(full, [`CLDMV/.github/.github/actions/old@${shaA}`]);
	ok("a pin whose path is on v4 still passes", r.code === 0, r.out);
	ok("but warns to flip it back", /pin-on-release-tag/.test(r.out) && /::warning /.test(r.out), r.out);
	ok("the warning says @v4", /@v4/.test(r.out), r.out);
}
{
	const r = run(full, [`CLDMV/.github/.github/actions/new@${shaA}`]);
	ok("a pin to a commit without the path fails", r.code === 1 && /not-at-pinned-ref/.test(r.out), r.out);
}

console.log("other refs:");
{
	const r = run(full, ["CLDMV/.github/.github/actions/new@v4.1.0-pre", "CLDMV/.github/.github/actions/new@main"]);
	ok("other tags and branches that have the path pass", r.code === 0, r.out);
}
{
	git(upstream, "tag", "--no-sign", "-a", "-m", "old", "v4.0.9", shaA);
	const r = run(full, ["CLDMV/.github/.github/actions/new@v4.0.9"]);
	ok(
		"another tag without the path fails as not-at-ref",
		r.code === 1 && /not-at-ref/.test(r.out) && !/not-on-release-tag/.test(r.out),
		r.out
	);
	git(upstream, "tag", "-d", "v4.0.9");
}
{
	const r = run(full, ["CLDMV/.github/.github/actions/old@v9", `CLDMV/.github/.github/actions/old@${"0".repeat(40)}`]);
	ok("refs that don't exist fail", r.code === 1 && (r.out.match(/::error .*\[unknown-ref\]/g) || []).length === 2, r.out);
}

console.log("checkout state:");
{
	ok("a full clone stays full", git(full, "rev-parse", "--is-shallow-repository") === "false");
	ok("its v4 tag is untouched", git(full, "rev-parse", "v4^{commit}") === shaA);
	ok("no scratch refs are left", git(full, "for-each-ref", "refs/validate-action-refs") === "");
}
{
	// A commit the full clone doesn't have yet, so a real fetch happens.
	write(upstream, ".github/actions/later/action.yml", action("later"));
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "C");
	const shaC = git(upstream, "rev-parse", "HEAD");
	write(full, ".github/actions/later/action.yml", action("later"));
	const r = run(full, [`CLDMV/.github/.github/actions/later@${shaC}`]);
	ok("a pin to a commit the clone lacks is fetched and passes", r.code === 0, r.out);
	ok("the full clone is still full after that fetch", git(full, "rev-parse", "--is-shallow-repository") === "false");
	ok("no scratch refs are left after it", git(full, "for-each-ref", "refs/validate-action-refs") === "");
	ok("v4 hasn't moved", git(full, "rev-parse", "v4^{commit}") === shaA);
	fs.rmSync(path.join(full, ".github/actions/later"), { recursive: true, force: true });
	git(upstream, "reset", "-q", "--hard", shaB);
}
{
	// Origin's v4 moves to B; the clone's own v4 tag is still A.
	git(upstream, "tag", "--no-sign", "-f", "-a", "-m", "v4", "v4", shaB);
	const r = run(full, ["CLDMV/.github/.github/actions/new@v4"]);
	ok("a stale local v4 is read fresh from origin", r.code === 0, r.out);
	ok("and the local v4 tag isn't moved", git(full, "rev-parse", "v4^{commit}") === shaA);
	git(upstream, "tag", "--no-sign", "-f", "-a", "-m", "v4", "v4", shaA);
}

console.log("CI checkout (depth 1, no tags):");
{
	const ci = tmp("ci");
	git(ci, "clone", "-q", "--depth=1", "--no-tags", upstreamUrl, ".");
	ok("fixture is shallow with no tags", git(ci, "rev-parse", "--is-shallow-repository") === "true" && git(ci, "tag") === "");
	const shallowFile = path.join(ci, ".git", "shallow");
	const shallowBefore = fs.readFileSync(shallowFile, "utf8");
	let r = run(ci, ["CLDMV/.github/.github/actions/new@v4"]);
	ok("a path added after v4 fails", r.code === 1 && /not-on-release-tag/.test(r.out), r.out);
	r = run(ci, ["CLDMV/.github/.github/actions/old@v4"]);
	ok("a path the v4 tag has passes", r.code === 0, r.out);
	r = run(ci, [`CLDMV/.github/.github/actions/old@${shaA}`]);
	ok("a pin to an older commit resolves and warns", r.code === 0 && /pin-on-release-tag/.test(r.out), r.out);
	ok("no scratch refs are left", git(ci, "for-each-ref", "refs/validate-action-refs") === "");
	ok("still shallow", git(ci, "rev-parse", "--is-shallow-repository") === "true");
	ok(".git/shallow is as it was", fs.readFileSync(shallowFile, "utf8") === shallowBefore);
	fs.rmSync(ci, { recursive: true, force: true });
}

console.log("unreachable origin:");
{
	const cut = tmp("cut");
	git(cut, "clone", "-q", "--depth=1", "--no-tags", upstreamUrl, ".");
	const gone = path.join(cut, "does-not-exist");
	git(cut, "remote", "set-url", "origin", gone);
	const r = run(
		cut,
		["CLDMV/.github/.github/actions/old@v4", "CLDMV/.github/.github/actions/new@v4", `CLDMV/.github/.github/actions/old@${shaA}`],
		[],
		{ VALIDATE_ACTION_REFS_SELF_URL: gone }
	);
	const errors = r.out.match(/::error .*/g) || [];
	ok("fails", r.code === 1, r.out);
	ok("with one fetch-failed finding per ref, not per line", errors.length === 2 && errors.every((e) => /\[fetch-failed\]/.test(e)), r.out);
	ok("a SHA pin it couldn't fetch isn't called unknown", !/unknown-ref/.test(r.out), r.out);
	fs.rmSync(cut, { recursive: true, force: true });
}

console.log("origin isn't CLDMV/.github:");
{
	// A fork whose own v4 already points at B. Its v4 doesn't count: refs come
	// from the real repo (upstream here), where v4 is still A.
	const fork = tmp("fork");
	git(fork, "clone", "-q", upstreamUrl, ".");
	git(fork, "tag", "--no-sign", "-f", "-a", "-m", "v4", "v4", shaB);
	const mine = tmp("mine");
	git(mine, "clone", "-q", "--depth=1", "--no-tags", `file://${fork}`, ".");
	const r = run(mine, ["CLDMV/.github/.github/actions/new@v4"]);
	ok("reads v4 from CLDMV/.github, not the fork", r.code === 1 && /not-on-release-tag/.test(r.out), r.out);
	fs.rmSync(mine, { recursive: true, force: true });
	fs.rmSync(fork, { recursive: true, force: true });
}

console.log("inputs:");
{
	// The working tree adds an input to an action v4 already has.
	const withInput = action("old").replace("runs:", "inputs:\n  extra:\n    description: new\nruns:");
	write(full, ".github/actions/old/action.yml", withInput);
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/old@v4\n        with:\n          extra: yes\n"
	);
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...gitEnv, VALIDATE_ACTION_REFS_ROOT: full, VALIDATE_ACTION_REFS_SELF_URL: upstreamUrl, GITHUB_STEP_SUMMARY: "" }
	});
	const out = `${res.stdout}\n${res.stderr}`;
	ok("an input v4's copy doesn't declare passes", res.status === 0, out);
	ok("with an input-not-on-ref warning", /::warning .*\[input-not-on-ref\].*extra/.test(out), out);
	write(full, ".github/actions/old/action.yml", action("old"));
}
{
	// This repo's workflows indent with 4 spaces, so `with:` children sit 4 deeper.
	const withInput = action("old").replace("runs:", "inputs:\n  extra:\n    description: new\nruns:");
	write(full, ".github/actions/old/action.yml", withInput);
	const four =
		"on: push\njobs:\n    a:\n        runs-on: ubuntu-latest\n        steps:\n            - name: x\n              uses: CLDMV/.github/.github/actions/old@v4 # see - notes\n              with:\n                  extra: yes\n                  bogus: no\n";
	write(full, ".github/workflows/caller.yml", four);
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...gitEnv, VALIDATE_ACTION_REFS_ROOT: full, VALIDATE_ACTION_REFS_SELF_URL: upstreamUrl, GITHUB_STEP_SUMMARY: "" }
	});
	const out = `${res.stdout}\n${res.stderr}`;
	ok("4-space with: an unknown input fails", res.status === 1 && /\[invalid-input\].*bogus/.test(out), out);
	ok("4-space with: an input v4's copy lacks warns", /\[input-not-on-ref\].*extra/.test(out), out);
	write(full, ".github/actions/old/action.yml", action("old"));
}

console.log("Ctrl-C (sent to the whole process group):");
{
	// Two commits the clone lacks. The first fetch goes through and leaves a
	// scratch ref; the second is interrupted with `kill -INT 0`, which hits
	// node too, like Ctrl-C in a terminal (setsid gives the run its own group).
	write(upstream, ".github/actions/late/action.yml", action("late"));
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "D");
	const shaD = git(upstream, "rev-parse", "HEAD");
	write(upstream, ".github/actions/later/action.yml", action("later"));
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "E");
	const shaE = git(upstream, "rev-parse", "HEAD");
	const bin = tmp("bin");
	const count = path.join(bin, "fetches");
	const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(
		bin,
		"git",
		`#!/bin/bash\nfor a in "$@"; do\n  if [ "$a" = fetch ]; then\n    echo x >> ${count}\n    [ "$(wc -l < ${count})" -ge 2 ] && kill -INT 0 && sleep 5\n  fi\ndone\nexec ${realGit} "$@"\n`
	);
	fs.chmodSync(path.join(bin, "git"), 0o755);
	write(full, ".github/actions/late/action.yml", action("late"));
	write(full, ".github/actions/later/action.yml", action("later"));
	const r = run(
		full,
		[`CLDMV/.github/.github/actions/late@${shaD}`, `CLDMV/.github/.github/actions/later@${shaE}`],
		[],
		{ PATH: `${bin}:${process.env.PATH}` },
		["setsid", "-w"]
	);
	ok("the first fetch ran and the second was interrupted", fs.readFileSync(count, "utf8").trim().split("\n").length === 2);
	ok("stops with exit 130", r.code === 130, r.out);
	ok("without a finding", !/::error /.test(r.out), r.out);
	ok("and drops the first fetch's scratch ref", git(full, "for-each-ref", "refs/validate-action-refs") === "");
	fs.rmSync(path.join(full, ".github/actions/late"), { recursive: true, force: true });
	fs.rmSync(path.join(full, ".github/actions/later"), { recursive: true, force: true });
	fs.rmSync(bin, { recursive: true, force: true });
	git(upstream, "reset", "-q", "--hard", shaB);
}
{
	// The same during a third-party version check (curl).
	const bin = tmp("bin");
	write(bin, "curl", "#!/bin/bash\nkill -INT 0\nsleep 5\n");
	fs.chmodSync(path.join(bin, "curl"), 0o755);
	const r = run(full, ["example-owner/example-action@v99.0.0"], [], { PATH: `${bin}:${process.env.PATH}` }, ["setsid", "-w"]);
	ok("a Ctrl-C during a version check stops with 130", r.code === 130, r.out);
	ok("without a bad-remote-version finding", !/bad-remote-version/.test(r.out), r.out);
	fs.rmSync(bin, { recursive: true, force: true });
}

{
	// A signal that reaches only the git child (node itself isn't hit), so
	// it's the child's exit status that has to end the run.
	write(upstream, ".github/actions/solo/action.yml", action("solo"));
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "F");
	const shaF = git(upstream, "rev-parse", "HEAD");
	const bin = tmp("bin");
	const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(bin, "git", `#!/bin/bash\nfor a in "$@"; do [ "$a" = fetch ] && kill -INT $$; done\nexec ${realGit} "$@"\n`);
	fs.chmodSync(path.join(bin, "git"), 0o755);
	write(full, ".github/actions/solo/action.yml", action("solo"));
	const r = run(full, [`CLDMV/.github/.github/actions/solo@${shaF}`], [], { PATH: `${bin}:${process.env.PATH}` });
	ok("a git killed by SIGINT on its own also stops the run with 130", r.code === 130 && !/::error /.test(r.out), r.out);
	fs.rmSync(path.join(full, ".github/actions/solo"), { recursive: true, force: true });
	fs.rmSync(bin, { recursive: true, force: true });
	git(upstream, "reset", "-q", "--hard", shaB);
}

{
	// The real fetch runs (and writes its scratch ref), then Ctrl-C hits the
	// group. The ref must still go, or a shallow clone's gc breaks once
	// .git/shallow is put back.
	const ci = tmp("ci-int");
	git(ci, "clone", "-q", "--depth=1", "--no-tags", upstreamUrl, ".");
	const bin = tmp("bin");
	const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(
		bin,
		"git",
		`#!/bin/bash\nis_fetch=0\nfor a in "$@"; do [ "$a" = fetch ] && is_fetch=1; done\n${realGit} "$@"\nrc=$?\n[ $is_fetch = 1 ] && kill -INT 0 && sleep 5\nexit $rc\n`
	);
	fs.chmodSync(path.join(bin, "git"), 0o755);
	const r = run(ci, [`CLDMV/.github/.github/actions/old@${shaA}`], [], { PATH: `${bin}:${process.env.PATH}` }, ["setsid", "-w"]);
	ok("an interrupt right after a fetch stops with 130", r.code === 130, r.out);
	ok("and drops the ref that fetch wrote", git(ci, "for-each-ref", "refs/validate-action-refs") === "");
	ok("so the clone's history still walks", spawnSync("git", ["-C", ci, "log", "--all", "--oneline"], { env: gitEnv }).status === 0);
	fs.rmSync(bin, { recursive: true, force: true });
	fs.rmSync(ci, { recursive: true, force: true });
}

console.log("origin URLs:");
{
	const isSelf = (url) => execFileSync(process.execPath, [script, "--is-self-url", url], { encoding: "utf8" }).trim() === "true";
	for (const url of [
		"https://github.com/CLDMV/.github.git",
		"https://github.com/CLDMV/.github",
		"https://github.com/cldmv/.github/",
		"https://x-access-token:abc@github.com/CLDMV/.github.git",
		"git@github.com:CLDMV/.github.git",
		"ssh://git@github.com/CLDMV/.github.git",
		"ssh://git@ssh.github.com:443/CLDMV/.github.git"
	]) {
		ok(`${url} is CLDMV/.github`, isSelf(url));
	}
	for (const url of [
		"git@gitlab.example.com:cldmv/.github.git",
		"/home/me/mirrors/cldmv/.github",
		"https://github.com/someone/.github.git",
		"https://github.com/CLDMV/.github-fork.git",
		"https://notgithub.com/CLDMV/.github.git"
	]) {
		ok(`${url} isn't`, !isSelf(url));
	}
}

console.log("pins that still need their commit:");
{
	// Commit G gives `old` an input v4's copy doesn't have. A pin to G that
	// passes it must not be told to flip back to @v4 yet.
	const withInput = action("old").replace("runs:", "inputs:\n  extra:\n    description: new\nruns:");
	write(upstream, ".github/actions/old/action.yml", withInput);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "G");
	const shaG = git(upstream, "rev-parse", "HEAD");
	write(full, ".github/actions/old/action.yml", withInput);
	write(
		full,
		".github/workflows/caller.yml",
		`on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/old@${shaG}\n        with:\n          extra: yes\n`
	);
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...gitEnv, VALIDATE_ACTION_REFS_ROOT: full, VALIDATE_ACTION_REFS_SELF_URL: upstreamUrl, GITHUB_STEP_SUMMARY: "" }
	});
	const out = `${res.stdout}\n${res.stderr}`;
	ok("a pin passing an input v4's copy lacks passes", res.status === 0, out);
	ok("without a flip-back warning", !/pin-on-release-tag/.test(out), out);
	write(full, ".github/actions/old/action.yml", action("old"));
	git(upstream, "reset", "-q", "--hard", shaB);
}

console.log("inputs at the ref:");
{
	// An action pinned to a commit whose copy doesn't declare the input: no
	// release fixes that, so it's an error.
	const withInput = action("old").replace("runs:", "inputs:\n  extra:\n    description: new\nruns:");
	write(full, ".github/actions/old/action.yml", withInput);
	write(
		full,
		".github/workflows/caller.yml",
		`on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/old@${shaB}\n        with:\n          extra: yes\n`
	);
	const r = runAsIs(full);
	ok("an input a pinned action's copy lacks is an error", r.code === 1 && /\[input-not-at-ref\].*extra/.test(r.out), r.out);
	write(full, ".github/actions/old/action.yml", action("old"));
}
{
	// A reusable workflow called @v4 with an input only the working tree
	// declares: GitHub rejects the call, so it's an error.
	const withInput =
		"on:\n  workflow_call:\n    inputs:\n      x:\n        type: string\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
	write(full, ".github/workflows/old-reusable.yml", withInput);
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@v4\n    with:\n      x: hi\n"
	);
	let r = runAsIs(full);
	ok("an input v4's reusable workflow lacks is an error", r.code === 1 && /\[input-not-at-ref\].*x:.*Invalid input/.test(r.out), r.out);
	// Commit H gives the reusable that input; a pin to H passing it isn't
	// told to flip back, and a pin to H passing nothing is.
	write(upstream, ".github/workflows/old-reusable.yml", withInput);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "H");
	const shaH = git(upstream, "rev-parse", "HEAD");
	write(
		full,
		".github/workflows/caller.yml",
		`on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@${shaH}\n    with:\n      x: hi\n`
	);
	r = runAsIs(full);
	ok("a reusable pinned to a commit that takes the input passes", r.code === 0, r.out);
	ok("without a flip-back warning while v4 lacks the input", !/pin-on-release-tag/.test(r.out), r.out);
	write(
		full,
		".github/workflows/caller.yml",
		`on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@${shaH}\n`
	);
	r = runAsIs(full);
	ok("the same pin with no inputs is told to flip back", r.code === 0 && /pin-on-release-tag/.test(r.out), r.out);
	write(full, ".github/workflows/old-reusable.yml", reusable);
	git(upstream, "reset", "-q", "--hard", shaB);
}

console.log(".git/shallow when something else reaches the fetched commit:");
{
	// Another git process tags the commit this run fetched while it runs. That
	// commit's shallow entry must stay, or the tag points at a commit with no
	// parents and no entry, and log/gc break.
	const ci = tmp("ci-race");
	git(ci, "clone", "-q", "--depth=1", "--no-tags", upstreamUrl, ".");
	const bin = tmp("bin");
	const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(
		bin,
		"git",
		`#!/bin/bash\n${realGit} "$@"\nrc=$?\nfor a in "$@"; do\n  case "$a" in\n    +*:refs/validate-action-refs/*) sha="\${a#+}"; sha="\${sha%%:*}"; ${realGit} -C "${ci}" update-ref refs/tags/other "$sha" ;;\n  esac\ndone\nexit $rc\n`
	);
	fs.chmodSync(path.join(bin, "git"), 0o755);
	const r = run(ci, [`CLDMV/.github/.github/actions/old@${shaA}`], [], { PATH: `${bin}:${process.env.PATH}` });
	ok("the run passes", r.code === 0, r.out);
	ok("the other process's tag is there", git(ci, "rev-parse", "refs/tags/other") === shaA);
	ok("its commit keeps its shallow entry", fs.readFileSync(path.join(ci, ".git", "shallow"), "utf8").includes(shaA));
	ok("and the clone's history still walks", spawnSync("git", ["-C", ci, "log", "--all", "--oneline"], { env: gitEnv }).status === 0);
}

console.log("round 7:");
{
	// A typo'd input to a reusable workflow: declared nowhere, so GitHub
	// rejects the call.
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@v4\n    with:\n      typo: hi\n"
	);
	const r = runAsIs(full);
	ok("a reusable workflow input declared nowhere is invalid-input", r.code === 1 && /\[invalid-input\].*typo/.test(r.out), r.out);
}
{
	// A pinned action is checked against the pinned copy only: an input that
	// copy declares passes even if the working tree renamed it.
	const pinnedCopy = action("old").replace("runs:", "inputs:\n  foo:\n    description: old name\nruns:");
	write(upstream, ".github/actions/old/action.yml", pinnedCopy);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "I");
	const shaI = git(upstream, "rev-parse", "HEAD");
	write(full, ".github/actions/old/action.yml", action("old").replace("runs:", "inputs:\n  bar:\n    description: new name\nruns:"));
	write(
		full,
		".github/workflows/caller.yml",
		`on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/old@${shaI}\n        with:\n          foo: yes\n`
	);
	let r = runAsIs(full);
	ok("a pinned action's input its pinned copy declares passes", r.code === 0, r.out);
	write(
		full,
		".github/workflows/caller.yml",
		`on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/old@${shaI}\n        with:\n          nope: yes\n`
	);
	r = runAsIs(full);
	ok(
		"and one declared nowhere is invalid-input against the pinned copy",
		r.code === 1 && /\[invalid-input\].*nope.*foo/.test(r.out),
		r.out
	);
	write(full, ".github/actions/old/action.yml", action("old"));
	git(upstream, "reset", "-q", "--hard", shaB);
}
{
	// Flip-back wording: same copy at the pin and on v4, or a different one.
	let r = run(full, [`CLDMV/.github/.github/actions/old@${shaB}`]);
	ok("a pin whose copy matches v4's says it's the same", /pin-on-release-tag.*is the same as at the pin/.test(r.out), r.out);
	write(upstream, ".github/actions/old/action.yml", action("old-changed"));
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "J");
	const shaJ = git(upstream, "rev-parse", "HEAD");
	r = run(full, [`CLDMV/.github/.github/actions/old@${shaJ}`]);
	ok("a pin whose copy differs from v4's says so", /pin-on-release-tag.*differs from the pinned copy/.test(r.out), r.out);
	git(upstream, "reset", "-q", "--hard", shaB);
}
{
	// A Ctrl-C that lands on cleanup's first listing of the scratch refs must
	// not end cleanup there: the second pass still drops the ref, and the
	// fetched commit still comes back out of .git/shallow.
	const ci = tmp("ci-int2");
	git(ci, "clone", "-q", "--depth=1", "--no-tags", upstreamUrl, ".");
	const shallowBefore = fs.readFileSync(path.join(ci, ".git", "shallow"), "utf8");
	const bin = tmp("bin");
	const flag = path.join(bin, "sent");
	const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(
		bin,
		"git",
		`#!/bin/bash\nfor a in "$@"; do\n  if [ "$a" = "--format=%(refname)" ] && [ ! -e ${flag} ]; then touch ${flag}; kill -INT 0; sleep 5; fi\ndone\nexec ${realGit} "$@"\n`
	);
	fs.chmodSync(path.join(bin, "git"), 0o755);
	run(ci, [`CLDMV/.github/.github/actions/old@${shaA}`], [], { PATH: `${bin}:${process.env.PATH}` }, ["setsid", "-w"]);
	ok("the interrupt hit cleanup", fs.existsSync(flag));
	ok(".git/shallow is as it was", fs.readFileSync(path.join(ci, ".git", "shallow"), "utf8") === shallowBefore);
	ok("no .git/shallow.lock is left", !fs.existsSync(path.join(ci, ".git", "shallow.lock")));
	ok("no scratch refs are left", git(ci, "for-each-ref", "refs/validate-action-refs") === "");
	ok(
		"a later fetch in the clone works",
		spawnSync("git", ["-C", ci, "fetch", "-q", "--depth=1", "origin", "main"], { env: gitEnv }).status === 0
	);
}

{
	// The same when the Ctrl-C lands on a scratch-ref delete.
	const ci = tmp("ci-int3");
	git(ci, "clone", "-q", "--depth=1", "--no-tags", upstreamUrl, ".");
	const bin = tmp("bin");
	const flag = path.join(bin, "sent");
	const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(
		bin,
		"git",
		`#!/bin/bash\nfor a in "$@"; do\n  if [ "$a" = update-ref ] && [ ! -e ${flag} ]; then touch ${flag}; kill -INT 0; sleep 5; fi\ndone\nexec ${realGit} "$@"\n`
	);
	fs.chmodSync(path.join(bin, "git"), 0o755);
	run(ci, [`CLDMV/.github/.github/actions/old@${shaA}`], [], { PATH: `${bin}:${process.env.PATH}` }, ["setsid", "-w"]);
	ok("an interrupt during the scratch-ref delete hit cleanup", fs.existsSync(flag));
	ok("no .git/shallow.lock is left", !fs.existsSync(path.join(ci, ".git", "shallow.lock")));
	ok("no scratch refs are left", git(ci, "for-each-ref", "refs/validate-action-refs") === "");
	ok(
		"a later fetch in the clone works",
		spawnSync("git", ["-C", ci, "fetch", "-q", "--depth=1", "origin", "main"], { env: gitEnv }).status === 0
	);
}

console.log("which files the pin rule covers:");
{
	// A reusable workflow with only `on: workflow_call` is loaded from a tag
	// together with what it calls, so a @v4 reference in it is checked
	// against the working tree.
	write(
		full,
		".github/workflows/tagonly.yml",
		"on:\n  workflow_call:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/new@v4\n"
	);
	write(full, ".github/workflows/caller.yml", "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
	let r = runAsIs(full);
	ok("a new action @v4 in a tag-only workflow passes", r.code === 0, r.out);
	// The same file reached through ./ from a workflow that runs on push
	// takes the pushed commit, so the pin rule applies.
	write(full, ".github/workflows/caller.yml", "on: push\njobs:\n  call:\n    uses: ./.github/workflows/tagonly.yml\n");
	r = runAsIs(full);
	ok(
		"the same reference reached through ./ from a push workflow fails",
		r.code === 1 && /tagonly\.yml.*not-on-release-tag/.test(r.out),
		r.out
	);
	fs.rmSync(path.join(full, ".github/workflows/tagonly.yml"));
}
{
	// A tag-only file passing a new input to a @v4 reusable workflow: the
	// working tree declares it, which is what that call gets after the release.
	const withInput =
		"on:\n  workflow_call:\n    inputs:\n      x:\n        type: string\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
	write(full, ".github/workflows/old-reusable.yml", withInput);
	write(
		full,
		".github/workflows/tagonly.yml",
		"on:\n  workflow_call:\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@v4\n    with:\n      x: hi\n"
	);
	write(full, ".github/workflows/caller.yml", "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
	let r = runAsIs(full);
	ok("a tag-only file passing a new reusable-workflow input passes", r.code === 0, r.out);
	write(
		full,
		".github/workflows/tagonly.yml",
		"on:\n  workflow_call:\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@v4\n    with:\n      typo: hi\n"
	);
	r = runAsIs(full);
	ok("and one the working tree doesn't declare fails", r.code === 1 && /\[invalid-input\].*typo/.test(r.out), r.out);
	write(full, ".github/workflows/old-reusable.yml", reusable);
	fs.rmSync(path.join(full, ".github/workflows/tagonly.yml"));
}
{
	// Inputs passed to a ./ reusable workflow are checked against it.
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  call:\n    uses: ./.github/workflows/old-reusable.yml\n    with:\n      bogus: x\n"
	);
	const r = runAsIs(full);
	ok("an input a ./ reusable workflow doesn't declare fails", r.code === 1 && /\[invalid-input\].*bogus/.test(r.out), r.out);
}
{
	// v4's copy of a reusable declares an input the working tree dropped:
	// a call from a file that runs from the pushed commit fails once a
	// release moves v4.
	const withInput =
		"on:\n  workflow_call:\n    inputs:\n      x:\n        type: string\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
	write(upstream, ".github/workflows/old-reusable.yml", withInput);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "K");
	const shaK = git(upstream, "rev-parse", "HEAD");
	git(upstream, "tag", "--no-sign", "-f", "-a", "-m", "v4", "v4", shaK);
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@v4\n    with:\n      x: hi\n"
	);
	const r = runAsIs(full);
	ok(
		"an input v4 declares but the working tree dropped fails",
		r.code === 1 && /\[invalid-input\].*x:.*no longer an input/.test(r.out),
		r.out
	);
	git(upstream, "tag", "--no-sign", "-f", "-a", "-m", "v4", "v4", shaA);
	git(upstream, "reset", "-q", "--hard", shaB);
}

console.log("more run-from-commit paths:");
{
	// A composite reached through ./ from a push workflow runs from the
	// pushed commit, so its @v4 references are checked against v4.
	write(
		full,
		".github/actions/mid/action.yml",
		"name: mid\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: CLDMV/.github/.github/actions/new@v4\n"
	);
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/mid\n"
	);
	const r = runAsIs(full);
	ok("a composite reached through ./ is held to v4", r.code === 1 && /actions\/mid\/action\.yml.*not-on-release-tag/.test(r.out), r.out);
	fs.rmSync(path.join(full, ".github/actions/mid"), { recursive: true, force: true });
}
for (const [name, on] of [
	["workflow_call plus workflow_dispatch", "on:\n  workflow_call:\n  workflow_dispatch:\n"],
	["list-form on:", "on:\n  - push\n"],
	["inline list on:", "on: [workflow_call, push]\n"]
]) {
	write(
		full,
		".github/workflows/caller.yml",
		`${on}jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/new@v4\n`
	);
	const r = runAsIs(full);
	ok(`a workflow with ${name} is held to v4`, r.code === 1 && /not-on-release-tag/.test(r.out), r.out);
}
{
	// A pinned action whose pinned copy uses another new action @v4: the
	// pinned copy runs from its commit, but its @v4 line comes from the tag.
	write(upstream, ".github/actions/inner/action.yml", action("inner"));
	write(
		upstream,
		".github/actions/outer/action.yml",
		"name: outer\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: CLDMV/.github/.github/actions/inner@v4\n"
	);
	write(
		upstream,
		".github/actions/outer-ok/action.yml",
		"name: outer-ok\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: CLDMV/.github/.github/actions/old@v4\n"
	);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "L");
	const shaL = git(upstream, "rev-parse", "HEAD");
	for (const dir of ["inner", "outer", "outer-ok"])
		write(full, `.github/actions/${dir}/action.yml`, fs.readFileSync(path.join(upstream, `.github/actions/${dir}/action.yml`), "utf8"));
	let r = run(full, [`CLDMV/.github/.github/actions/outer@${shaL}`]);
	ok(
		"a pin whose pinned copy uses a new action @v4 fails",
		r.code === 1 && /nested-not-on-release-tag.*actions\/inner@v4/.test(r.out),
		r.out
	);
	r = run(full, [`CLDMV/.github/.github/actions/outer-ok@${shaL}`]);
	ok("a pin whose pinned copy only uses what v4 has passes", r.code === 0, r.out);
	for (const dir of ["inner", "outer", "outer-ok"]) fs.rmSync(path.join(full, `.github/actions/${dir}`), { recursive: true, force: true });
	git(upstream, "reset", "-q", "--hard", shaB);
}

console.log("round 10:");
{
	// v4's old-reusable takes no inputs. Commit M adds input z to it and a new
	// reusable `outerwf` that calls old-reusable@v4 with z. A push workflow
	// pins outerwf@M: the pinned copy's @v4 call gets v4's copy and is rejected.
	const withZ =
		"on:\n  workflow_call:\n    inputs:\n      z:\n        type: string\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
	const outer =
		"on:\n  workflow_call:\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@v4\n    with:\n      z: hi\n";
	const badPin = `on:\n  workflow_call:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/new@${shaA}\n`;
	write(upstream, ".github/workflows/old-reusable.yml", withZ);
	write(upstream, ".github/workflows/outerwf.yml", outer);
	write(upstream, ".github/workflows/badpin.yml", badPin);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "M");
	const shaM = git(upstream, "rev-parse", "HEAD");
	write(full, ".github/workflows/old-reusable.yml", withZ);
	write(full, ".github/workflows/outerwf.yml", outer);
	write(full, ".github/workflows/badpin.yml", badPin.replace(shaA, shaB));
	write(full, ".github/workflows/caller.yml", `on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/outerwf.yml@${shaM}\n`);
	let r = runAsIs(full);
	ok("a pinned copy passing an input v4's reusable lacks fails", r.code === 1 && /nested-input-not-on-release-tag.*z:/.test(r.out), r.out);
	write(full, ".github/workflows/caller.yml", `on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/badpin.yml@${shaM}\n`);
	r = runAsIs(full);
	ok("a pinned copy pinning a commit without the path fails", r.code === 1 && /nested-bad-pin.*actions\/new/.test(r.out), r.out);
	write(full, ".github/workflows/old-reusable.yml", reusable);
	fs.rmSync(path.join(full, ".github/workflows/outerwf.yml"));
	fs.rmSync(path.join(full, ".github/workflows/badpin.yml"));
	git(upstream, "reset", "-q", "--hard", shaB);
}
{
	// Another tag (v4.0.0) is checked against its own copy, like a pin.
	const keepAction = action("old").replace("runs:", "inputs:\n  keep:\n    description: old\nruns:");
	const keepWf =
		"on:\n  workflow_call:\n    inputs:\n      a:\n        type: string\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
	write(upstream, ".github/actions/old/action.yml", keepAction);
	write(upstream, ".github/workflows/old-reusable.yml", keepWf);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "N");
	git(upstream, "tag", "--no-sign", "-a", "-m", "v4.0.0", "v4.0.0");
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@v4.0.0\n    with:\n      a: hi\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/old@v4.0.0\n        with:\n          keep: yes\n"
	);
	const r = runAsIs(full);
	ok("inputs another tag's copies declare pass even if the working tree dropped them", r.code === 0 && !/invalid-input/.test(r.out), r.out);
	git(upstream, "tag", "-d", "v4.0.0");
	git(upstream, "reset", "-q", "--hard", shaB);
}

{
	// The pinned copy of `outer` pins new@B, and B can't be fetched. That must
	// fail as fetch-failed, not pass with nothing checked.
	write(
		upstream,
		".github/actions/outer/action.yml",
		`name: outer\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: CLDMV/.github/.github/actions/new@${shaB}\n`
	);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "O");
	const shaO = git(upstream, "rev-parse", "HEAD");
	const ci = tmp("ci-nested-fetch");
	git(ci, "clone", "-q", "--depth=1", "--no-tags", upstreamUrl, ".");
	// The working-tree copy uses new@v4, so only the pinned copy names B.
	write(
		ci,
		".github/actions/outer/action.yml",
		"name: outer\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: CLDMV/.github/.github/actions/new@v4\n"
	);
	const bin = tmp("bin");
	const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(
		bin,
		"git",
		`#!/bin/bash\nfor a in "$@"; do\n  case "$a" in +${shaB}:*) echo "fatal: unable to access: Could not resolve host" >&2; exit 128 ;; esac\ndone\nexec ${realGit} "$@"\n`
	);
	fs.chmodSync(path.join(bin, "git"), 0o755);
	const r = run(ci, [`CLDMV/.github/.github/actions/outer@${shaO}`], [], { PATH: `${bin}:${process.env.PATH}` });
	ok("an unreadable pin inside a pinned copy is fetch-failed", r.code === 1 && /\[fetch-failed\].*outer/.test(r.out), r.out);
	git(upstream, "reset", "-q", "--hard", shaB);
}

console.log("round 12:");
{
	// Commit P adds `outerp`, which calls old-reusable@A with z: but A's copy
	// takes no inputs. The working-tree outerp is fine; a push workflow pins
	// outerp@P, whose pinned copy GitHub rejects.
	write(
		upstream,
		".github/workflows/outerp.yml",
		`on:\n  workflow_call:\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@${shaA}\n    with:\n      z: hi\n`
	);
	// And `outerg`, an action using gone@v4, which exists nowhere.
	write(
		upstream,
		".github/actions/outerg/action.yml",
		"name: outerg\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: CLDMV/.github/.github/actions/gone@v4\n"
	);
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "P");
	const shaP = git(upstream, "rev-parse", "HEAD");
	write(
		full,
		".github/workflows/outerp.yml",
		`on:\n  workflow_call:\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/old-reusable.yml@${shaA}\n`
	);
	write(
		full,
		".github/actions/outerg/action.yml",
		"name: outerg\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: CLDMV/.github/.github/actions/old@v4\n"
	);
	write(full, ".github/workflows/caller.yml", `on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/outerp.yml@${shaP}\n`);
	let r = runAsIs(full);
	ok(
		"a pinned copy passing its own pin an undeclared input fails",
		r.code === 1 && /nested-input-not-at-pinned-ref.*z:/.test(r.out),
		r.out
	);
	// A tag-only file pinning outerg@P: consumers run P's copy, whose gone@v4
	// isn't in the working tree that becomes v4.
	write(full, ".github/workflows/caller.yml", "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
	write(
		full,
		".github/workflows/tagonly.yml",
		`on:\n  workflow_call:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/outerg@${shaP}\n`
	);
	r = runAsIs(full);
	ok(
		"a pin in a tag-only file has its copy's @v4 references checked against the working tree",
		r.code === 1 && /tagonly\.yml.*nested-not-on-release-tag.*gone@v4/.test(r.out),
		r.out
	);
	fs.rmSync(path.join(full, ".github/workflows/tagonly.yml"));
	fs.rmSync(path.join(full, ".github/workflows/outerp.yml"));
	fs.rmSync(path.join(full, ".github/actions/outerg"), { recursive: true, force: true });
	git(upstream, "reset", "-q", "--hard", shaB);
}

console.log("round 13:");
{
	// Commit Q adds `subq` (uses new@v4) and `outerq` (calls ./subq). A push
	// workflow pins outerq@Q: subq loads from Q, its new@v4 from the tag.
	write(
		upstream,
		".github/workflows/subq.yml",
		"on:\n  workflow_call:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/new@v4\n"
	);
	write(upstream, ".github/workflows/outerq.yml", "on:\n  workflow_call:\njobs:\n  call:\n    uses: ./.github/workflows/subq.yml\n");
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "Q");
	const shaQ = git(upstream, "rev-parse", "HEAD");
	for (const f of ["subq.yml", "outerq.yml"])
		write(full, `.github/workflows/${f}`, fs.readFileSync(path.join(upstream, ".github/workflows", f), "utf8"));
	write(full, ".github/workflows/caller.yml", `on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/outerq.yml@${shaQ}\n`);
	let r = runAsIs(full);
	ok("a ./ call inside a pinned copy is followed", r.code === 1 && /nested-not-on-release-tag.*actions\/new@v4/.test(r.out), r.out);
	for (const f of ["subq.yml", "outerq.yml"]) fs.rmSync(path.join(full, ".github/workflows", f));
	git(upstream, "reset", "-q", "--hard", shaB);
}
{
	// conv.yml exists on v4 but only as `on: push`, so a call to it fails.
	write(upstream, ".github/workflows/conv.yml", "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
	git(upstream, "add", "-A");
	git(upstream, "commit", "-q", "--no-gpg-sign", "-m", "R");
	const shaR = git(upstream, "rev-parse", "HEAD");
	git(upstream, "tag", "--no-sign", "-f", "-a", "-m", "v4", "v4", shaR);
	const reusableConv = "on:\n  workflow_call:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
	write(full, ".github/workflows/conv.yml", reusableConv);
	write(full, ".github/workflows/caller.yml", "on: push\njobs:\n  call:\n    uses: CLDMV/.github/.github/workflows/conv.yml@v4\n");
	let r = runAsIs(full);
	ok("a workflow v4 has without workflow_call counts as not on v4", r.code === 1 && /not-on-release-tag.*conv\.yml/.test(r.out), r.out);
	git(upstream, "tag", "--no-sign", "-f", "-a", "-m", "v4", "v4", shaA);
	git(upstream, "reset", "-q", "--hard", shaB);
	// And a ./ call to a working-tree workflow without workflow_call fails.
	write(full, ".github/workflows/conv.yml", "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
	write(full, ".github/workflows/caller.yml", "on: push\njobs:\n  call:\n    uses: ./.github/workflows/conv.yml\n");
	r = runAsIs(full);
	ok(
		"a ./ call to a workflow without workflow_call fails",
		r.code === 1 && /missing-workflow.*no workflow_call trigger/.test(r.out),
		r.out
	);
	fs.rmSync(path.join(full, ".github/workflows/conv.yml"));
}

console.log("typos and unreadable with:");
{
	const r = run(full, [], ["CLDMV/.github/.github/workflows/no-such-reusable.yml@v4"]);
	ok("a reusable workflow that doesn't exist anywhere is missing-workflow", r.code === 1 && /missing-workflow/.test(r.out), r.out);
	ok("not pin advice", !/not-on-release-tag/.test(r.out), r.out);
}
{
	const r = run(full, ["CLDMV/.github/.github/actions/no-such-action@v4"]);
	ok(
		"an action that doesn't exist anywhere is missing-action only",
		r.code === 1 && /missing-action/.test(r.out) && !/not-on-release-tag/.test(r.out),
		r.out
	);
}
{
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/old@v4\n        with: # a note\n          bogus: no\n"
	);
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...gitEnv, VALIDATE_ACTION_REFS_ROOT: full, VALIDATE_ACTION_REFS_SELF_URL: upstreamUrl, GITHUB_STEP_SUMMARY: "" }
	});
	ok(
		"with: followed by a comment is still read",
		res.status === 1 && /\[invalid-input\].*bogus/.test(res.stdout + res.stderr),
		res.stdout + res.stderr
	);
}
{
	write(
		full,
		".github/workflows/caller.yml",
		"on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: CLDMV/.github/.github/actions/old@v4\n        with: { bogus: no }\n"
	);
	const res = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...gitEnv, VALIDATE_ACTION_REFS_ROOT: full, VALIDATE_ACTION_REFS_SELF_URL: upstreamUrl, GITHUB_STEP_SUMMARY: "" }
	});
	ok(
		"a flow-mapping with: is a parse finding",
		res.status === 1 && /\[parse\].*flow mapping/.test(res.stdout + res.stderr),
		res.stdout + res.stderr
	);
}

console.log("no origin remote:");
{
	const lone = tmp("lone");
	git(lone, "clone", "-q", "--depth=1", "--no-tags", upstreamUrl, ".");
	git(lone, "remote", "remove", "origin");
	const r = run(lone, ["CLDMV/.github/.github/actions/new@v4"], [], { VALIDATE_ACTION_REFS_SELF_URL: upstreamUrl });
	ok("reads the ref from the fallback URL", r.code === 1 && /not-on-release-tag/.test(r.out), r.out);
	fs.rmSync(lone, { recursive: true, force: true });
}

console.log("outside a git checkout:");
{
	const plain = tmp("plain");
	write(plain, "package.json", JSON.stringify({ name: "fixture", version: "4.2.0" }) + "\n");
	write(plain, ".github/actions/new/action.yml", action("new"));
	const r = run(plain, ["CLDMV/.github/.github/actions/new@v4"], [], { GIT_CEILING_DIRECTORIES: path.dirname(plain) });
	ok("skips the self-reference check", r.code === 0, r.out);
	ok("and says so", /not a git checkout/.test(r.out), r.out);
	fs.rmSync(plain, { recursive: true, force: true });
}

fs.rmSync(full, { recursive: true, force: true });
fs.rmSync(upstream, { recursive: true, force: true });

if (failures) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nall checks passed");
