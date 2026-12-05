/**
 * @fileoverview Real-git tests for the version-bump patch validator: a temp
 * repo with an explicit cwd, patches produced by git itself, and the
 * validator run against them.
 * @module @cldmv/.github.git.steps.validate-bump-patch.test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseNumstatZ, validateBumpPaths, validateVersionFields, VERSION_RE } from "./_impl.mjs";

let passed = 0;
let seq = 0;
const ok = (name, cond, detail = "") => {
	if (!cond) {
		console.error(`❌ ${name}${detail ? ` — ${detail}` : ""}`);
		process.exitCode = 1;
	} else {
		passed++;
		console.log(`✅ ${name}`);
	}
};

const W = fs.mkdtempSync(path.join(os.tmpdir(), "bump-validate-"));
const repo = path.join(W, "repo");
const git = (args, opts = {}) =>
	execFileSync("git", args, {
		cwd: repo,
		...opts,
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
	}).toString();
const gitOut = (args) => git(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).toString();

fs.mkdirSync(repo);
execFileSync("git", ["init", "-q"], { cwd: repo });
git(["config", "user.email", "t@example.com"]);
git(["config", "user.name", "t"]);
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "@cldmv/x", version: "1.0.0" }, null, "\t") + "\n");
fs.writeFileSync(
	path.join(repo, "package-lock.json"),
	JSON.stringify(
		{ name: "@cldmv/x", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "@cldmv/x", version: "1.0.0" } } },
		null,
		"\t"
	) + "\n"
);
fs.mkdirSync(path.join(repo, "sub"));
fs.writeFileSync(path.join(repo, "sub", "package.json"), '{"name":"@cldmv/x-sub","version":"1.0.0"}\n');
fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "on: push\n");
fs.mkdirSync(path.join(repo, "dist"));
fs.writeFileSync(path.join(repo, "dist", "index.mjs"), "export {};\n");
fs.mkdirSync(path.join(repo, "docs", "changelog", "v1"), { recursive: true });
fs.writeFileSync(path.join(repo, "docs", "changelog", "v1", "v1.0.0.md"), "# 1.0.0\n");
git(["add", "-A"]);
git(["commit", "-q", "-m", "base"]);
const baseSha = gitOut(["rev-parse", "HEAD"]).trim();

/** Stage changes, produce a patch the way job A does, reset. */
const patchOf = (mutate) => {
	mutate();
	git(["add", "-A"]);
	const patch = path.join(W, `p-${seq++}.patch`);
	fs.writeFileSync(patch, gitOut(["diff", "--binary", "--cached", "HEAD"]));
	git(["reset", "-q", "--hard", "HEAD"]);
	return patch;
};

const clone = (src, dst) => {
	execFileSync("git", ["clone", "-q", "--no-hardlinks", src, dst], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
};
const refused = (r) =>
	(!r.paths?.ok && r.paths.reason) ||
	(r.notRegular && `${r.notRegular} is not a regular file after the patch applies`) ||
	(!r.versions?.ok && r.versions.reason) ||
	"";

const validate = (patch, expectedVersion) => {
	const repo2 = path.join(W, `apply-${seq++}`);
	clone(repo, repo2);
	const report = parseNumstatZ(execFileSync("git", ["apply", "--numstat", "-z", "--summary", patch], { cwd: repo2, encoding: "utf8" }));
	const paths = validateBumpPaths({ ...report, repo: repo2 });
	if (!paths.ok) return { report, paths, applied: false };
	execFileSync("git", ["apply", "--whitespace=nowarn", patch], { cwd: repo2 });
	// The action's post-apply regular-file check: what git's summary may fold
	// away (a same-path delete+create pair), the applied tree shows directly.
	for (const p of report.paths) {
		let st;
		try {
			st = fs.lstatSync(path.join(repo2, p));
		} catch {
			continue;
		}
		if (!st.isFile()) return { report, paths, applied: true, notRegular: p };
	}
	const versions = validateVersionFields({ repo: repo2, baseSha, expectedVersion });
	return { report, paths, versions, applied: true };
};

const bumpTo = (v) => {
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	pkg.version = v;
	fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, "\t") + "\n");
	const lock = JSON.parse(fs.readFileSync(path.join(repo, "package-lock.json"), "utf8"));
	lock.version = v;
	lock.packages[""].version = v;
	fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify(lock, null, "\t") + "\n");
};

// 1. a plain version-only bump passes
let p = patchOf(() => bumpTo("1.1.0"));
let r = validate(p, "1.1.0");
ok("a version-only bump passes", r.paths.ok && r.versions?.ok, JSON.stringify(r));

// 2. another top-level key changed → refused
p = patchOf(() => {
	bumpTo("1.1.0");
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	pkg.description = "changed";
	fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, "\t") + "\n");
});
r = validate(p, "1.1.0");
ok("a package.json key beyond version is refused", /not the base text with only its version value replaced/.test(refused(r)), refused(r));

// 3. a script added → refused
p = patchOf(() => {
	bumpTo("1.1.0");
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	pkg.scripts = { test: "echo hi" };
	fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, "\t") + "\n");
});
r = validate(p, "1.1.0");
ok("a script added is refused", /not the base text with only its version value replaced/.test(refused(r)), refused(r));

// 4. a dependency changed → refused
p = patchOf(() => {
	bumpTo("1.1.0");
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	pkg.dependencies = { left_pad: "^1.0.0" };
	fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, "\t") + "\n");
});
r = validate(p, "1.1.0");
ok("a dependency change is refused", /not the base text with only its version value replaced/.test(refused(r)), refused(r));

// 5. a nested package.json → refused
p = patchOf(() => {
	bumpTo("1.1.0");
	fs.writeFileSync(path.join(repo, "sub", "package.json"), '{"name":"@cldmv/x-sub","version":"1.1.0"}\n');
});
r = validate(p, "1.1.0");
ok("a nested package.json is refused", /only the root package\.json/.test(refused(r)), refused(r));

// 6. a bad version string → refused
p = patchOf(() => bumpTo("not-semver"));
r = validate(p, "not-semver");
ok("a non-semver version is refused", /not a plain semver/.test(refused(r)), refused(r));

// 7. pnpm-lock.yaml changed → refused
p = patchOf(() => {
	bumpTo("1.1.0");
	fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      x: 1.0.0\n");
});
r = validate(p, "1.1.0");
ok("a pnpm-lock.yaml change is refused", /does not carry this package's own version/.test(refused(r)), refused(r));

// 8. a workflow edit → refused
p = patchOf(() => {
	bumpTo("1.1.0");
	fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n");
});
r = validate(p, "1.1.0");
ok("a workflow edit is refused", /not part of a version bump/.test(refused(r)), refused(r));

// 9. dist/ → refused
p = patchOf(() => {
	bumpTo("1.1.0");
	fs.writeFileSync(path.join(repo, "dist", "index.mjs"), "export const y = 1;\n");
});
r = validate(p, "1.1.0");
ok("build output is refused", /build output/.test(refused(r)), refused(r));

// 10. docs/changelog/ → refused
p = patchOf(() => {
	bumpTo("1.1.0");
	fs.writeFileSync(path.join(repo, "docs", "changelog", "v1", "v1.0.0.md"), "# 1.0.0 — edited\n");
});
r = validate(p, "1.1.0");
ok("a changelog file is refused", /through their own docs change/.test(refused(r)), refused(r));

// 11. a mode change → refused (git reports it as a summary note)
fs.writeFileSync(path.join(repo, "run.sh"), "#!/bin/sh\n");
git(["add", "-A"]);
git(["commit", "-q", "-m", "add script"]);
fs.chmodSync(path.join(repo, "run.sh"), 0o755);
{
	git(["add", "-A"]);
	const patch = path.join(W, "mode.patch");
	fs.writeFileSync(patch, gitOut(["diff", "--binary", "--cached", "HEAD"]));
	git(["reset", "-q", "--hard", "HEAD"]);
	const repo2 = path.join(W, "apply-mode");
	clone(repo, repo2);
	const report = parseNumstatZ(execFileSync("git", ["apply", "--numstat", "-z", "--summary", patch], { cwd: repo2, encoding: "utf8" }));
	const res = validateBumpPaths({ ...report, repo: repo2 });
	ok("a mode change is refused", !res.ok && /only modifies existing text files|mode/.test(res.reason), JSON.stringify(res));
}
git(["reset", "-q", "--hard", "HEAD"]);

// 12. types/ declarations pass when the repo tracks types/, and non-declaration files refuse
fs.mkdirSync(path.join(repo, "types", "src"), { recursive: true });
fs.writeFileSync(path.join(repo, "types", "src", "index.d.mts"), "export declare const x: string;\n");
fs.writeFileSync(path.join(repo, "types", "src", "index.js"), "export const x = 1;\n");
git(["add", "-A"]);
git(["commit", "-q", "-m", "track types"]);

p = patchOf(() => {
	bumpTo("1.2.0");
	fs.writeFileSync(path.join(repo, "types", "src", "index.d.mts"), "export declare const x: number;\n");
});
r = validate(p, "1.2.0");
ok("a types/ declaration change passes when tracked", r.paths.ok && r.versions?.ok, JSON.stringify(r.paths || r.versions));

p = patchOf(() => {
	fs.writeFileSync(path.join(repo, "types", "src", "index.js"), "export const x = 2;\n");
});
r = validate(p, "1.2.0");
ok("a non-declaration file under types/ is refused", /only declaration files/.test(refused(r)), refused(r));

// under a tracked types/, deleting a declaration file rides the bump
p = patchOf(() => {
	bumpTo("1.2.0");
	fs.rmSync(path.join(repo, "types", "src", "index.d.mts"));
});
r = validate(p, "1.2.0");
ok("a types/ declaration deletion passes with the bump", r.paths.ok && r.versions?.ok, refused(r) || "ok");

// 13. types/ untracked repo → refused outright
const repoNoTypes = path.join(W, "repo-no-types");
fs.cpSync(path.join(W, "repo"), repoNoTypes, { recursive: true });
execFileSync("git", ["rm", "-rq", "types/"], { cwd: repoNoTypes });
execFileSync("git", ["commit", "-q", "-m", "drop types"], { cwd: repoNoTypes });
{
	fs.mkdirSync(path.join(repoNoTypes, "types", "src"), { recursive: true });
	fs.writeFileSync(path.join(repoNoTypes, "types", "src", "new.d.mts"), "export {};\n");
	execFileSync("git", ["add", "-A"], { cwd: repoNoTypes });
	const patch = path.join(W, "notypes.patch");
	fs.writeFileSync(patch, execFileSync("git", ["diff", "--binary", "--cached", "HEAD"], { cwd: repoNoTypes, encoding: "utf8" }));
	execFileSync("git", ["reset", "-q", "--hard", "HEAD"], { cwd: repoNoTypes });
	const repo2 = path.join(W, "apply-notypes");
	clone(repoNoTypes, repo2);
	const report = parseNumstatZ(execFileSync("git", ["apply", "--numstat", "-z", "--summary", patch], { cwd: repo2, encoding: "utf8" }));
	const res = validateBumpPaths({ ...report, repo: repo2 });
	ok(
		"types/ changes are refused when the repo does not track types/",
		!res.ok && /does not commit its type output|only modifies existing text files/.test(res.reason),
		res.reason
	);
}

// realistic lockfile v3 with several dependencies: a version-only bump passes
{
	const lockRepo = path.join(W, "lock-repo");
	fs.mkdirSync(lockRepo);
	execFileSync("git", ["init", "-q", "-b", "next"], { cwd: lockRepo });
	const gl = (a) => execFileSync("git", a, { cwd: lockRepo, encoding: "utf8" });
	gl(["config", "user.email", "t@example.com"]);
	gl(["config", "user.name", "t"]);
	gl(["config", "commit.gpgsign", "false"]);
	fs.writeFileSync(
		path.join(lockRepo, "package.json"),
		JSON.stringify({ name: "@cldmv/x", version: "1.0.0", dependencies: { tiny: "^1.0.0" } }, null, "\t") + "\n"
	);
	// the shape of this repo's own package-lock.json: root keys, the self
	// entry with devDependencies, then node_modules/* entries
	fs.writeFileSync(
		path.join(lockRepo, "package-lock.json"),
		`{
\t"name": "@cldmv/x",
\t"version": "1.0.0",
\t"lockfileVersion": 3,
\t"requires": true,
\t"packages": {
\t\t"": {
\t\t\t"name": "@cldmv/x",
\t\t\t"version": "1.0.0",
\t\t\t"license": "Apache-2.0",
\t\t\t"dependencies": {
\t\t\t\t"tiny": "^1.0.0"
\t\t\t}
\t\t},
\t\t"node_modules/tiny": {
\t\t\t"version": "1.0.1",
\t\t\t"resolved": "https://registry.npmjs.org/tiny/-/tiny-1.0.1.tgz",
\t\t\t"integrity": "sha512-aaa",
\t\t\t"dev": true
\t\t}
\t}
}
`
	);
	gl(["add", "-A"]);
	gl(["commit", "-q", "-m", "base"]);
	const lockBase = gl(["rev-parse", "HEAD"]).trim();
	let lp = fs.readFileSync(path.join(lockRepo, "package.json"), "utf8").replace('"version": "1.0.0"', '"version": "1.1.0"');
	fs.writeFileSync(path.join(lockRepo, "package.json"), lp);
	let ll = fs.readFileSync(path.join(lockRepo, "package-lock.json"), "utf8");
	ll = ll
		.replace('"version": "1.0.0",\n\t"lockfileVersion"', '"version": "1.1.0",\n\t"lockfileVersion"')
		.replace('"version": "1.0.0",\n\t\t\t"license"', '"version": "1.1.0",\n\t\t\t"license"');
	fs.writeFileSync(path.join(lockRepo, "package-lock.json"), ll);
	gl(["add", "-A"]);
	const lockPatch = path.join(W, "lock.patch");
	fs.writeFileSync(lockPatch, gl(["diff", "--binary", "--cached", "HEAD"]));
	gl(["reset", "-q", "--hard", "HEAD"]);
	const lockApply = path.join(W, "lock-apply");
	execFileSync("git", ["clone", "-q", "--no-hardlinks", lockRepo, lockApply], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
	const lockReport = parseNumstatZ(
		execFileSync("git", ["apply", "--numstat", "-z", "--summary", lockPatch], { cwd: lockApply, encoding: "utf8" })
	);
	const lockPaths = validateBumpPaths({ ...lockReport, repo: lockApply });
	ok("a realistic lockfile v3 bump passes the path rules", lockPaths.ok, lockPaths.reason || "ok");
	execFileSync("git", ["apply", "--whitespace=nowarn", lockPatch], { cwd: lockApply });
	const lockVersions = validateVersionFields({ repo: lockApply, baseSha: lockBase, expectedVersion: "1.1.0" });
	ok("the realistic lockfile's version fields validate", lockVersions.ok, lockVersions.reason || "ok");
}

// packages[""] BEFORE the root "version", and a dependency literally named
// "version": the root field is found by structure, not by first match
{
	const ordRepo = path.join(W, "ord-repo");
	fs.mkdirSync(ordRepo);
	execFileSync("git", ["init", "-q", "-b", "next"], { cwd: ordRepo });
	const go = (a) => execFileSync("git", a, { cwd: ordRepo, encoding: "utf8" });
	go(["config", "user.email", "t@example.com"]);
	go(["config", "user.name", "t"]);
	go(["config", "commit.gpgsign", "false"]);
	fs.writeFileSync(path.join(ordRepo, "package.json"), JSON.stringify({ name: "@cldmv/x", version: "1.0.0" }, null, "\t") + "\n");
	fs.writeFileSync(
		path.join(ordRepo, "package-lock.json"),
		`{
\t"name": "@cldmv/x",
\t"lockfileVersion": 3,
\t"packages": {
\t\t"": {
\t\t\t"name": "@cldmv/x",
\t\t\t"version": "1.0.0"
\t\t},
\t\t"node_modules/version": {
\t\t\t"version": "2.0.0",
\t\t\t"resolved": "https://registry.npmjs.org/version/-/version-2.0.0.tgz"
\t\t}
\t},
\t"version": "1.0.0"
}
`
	);
	go(["add", "-A"]);
	go(["commit", "-q", "-m", "base"]);
	const ordBase = go(["rev-parse", "HEAD"]).trim();
	const op = fs.readFileSync(path.join(ordRepo, "package.json"), "utf8").replace('"version": "1.0.0"', '"version": "1.1.0"');
	fs.writeFileSync(path.join(ordRepo, "package.json"), op);
	const ol = fs
		.readFileSync(path.join(ordRepo, "package-lock.json"), "utf8")
		.replace('"name": "@cldmv/x",\n\t\t\t"version": "1.0.0"', '"name": "@cldmv/x",\n\t\t\t"version": "1.1.0"')
		.replace('\t"version": "1.0.0"\n}', '\t"version": "1.1.0"\n}');
	fs.writeFileSync(path.join(ordRepo, "package-lock.json"), ol);
	go(["add", "-A"]);
	const ordPatch = path.join(W, "ord.patch");
	fs.writeFileSync(ordPatch, go(["diff", "--binary", "--cached", "HEAD"]));
	go(["reset", "-q", "--hard", "HEAD"]);
	const ordApply = path.join(W, "ord-apply");
	execFileSync("git", ["clone", "-q", "--no-hardlinks", ordRepo, ordApply], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
	execFileSync("git", ["apply", "--whitespace=nowarn", ordPatch], { cwd: ordApply });
	const ordVersions = validateVersionFields({ repo: ordApply, baseSha: ordBase, expectedVersion: "1.1.0" });
	ok('packages[""] before the root version (and a dependency named version) still validates', ordVersions.ok, ordVersions.reason || "ok");
}

// exact-text compare refusals
// a duplicate "version" key at the root (built in its own base commit)
{
	const dupRepo = path.join(W, "dup-repo");
	fs.mkdirSync(dupRepo);
	execFileSync("git", ["init", "-q"], { cwd: dupRepo });
	const gd = (a) => execFileSync("git", a, { cwd: dupRepo, encoding: "utf8" });
	gd(["config", "user.email", "t@example.com"]);
	gd(["config", "user.name", "t"]);
	fs.writeFileSync(path.join(dupRepo, "package.json"), '{\n\t"name": "@cldmv/x",\n\t"version": "1.0.0",\n\t"version": "1.0.0"\n}\n');
	gd(["add", "-A"]);
	gd(["commit", "-q", "-m", "dup base"]);
	const dupBase = gd(["rev-parse", "HEAD"]).trim();
	fs.writeFileSync(path.join(dupRepo, "package.json"), '{\n\t"name": "@cldmv/x",\n\t"version": "1.1.0",\n\t"version": "1.1.0"\n}\n');
	gd(["add", "-A"]);
	const dupPatch = path.join(W, "dup.patch");
	fs.writeFileSync(dupPatch, gd(["diff", "--binary", "--cached", "HEAD"]));
	gd(["reset", "-q", "--hard", "HEAD"]);
	const dupApply = path.join(W, "dup-apply");
	execFileSync("git", ["clone", "-q", "--no-hardlinks", dupRepo, dupApply], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
	const report = parseNumstatZ(
		execFileSync("git", ["apply", "--numstat", "-z", "--summary", dupPatch], { cwd: dupApply, encoding: "utf8" })
	);
	const pathsRes = validateBumpPaths({ ...report, repo: dupApply, baseSha: dupBase });
	execFileSync("git", ["apply", "--whitespace=nowarn", dupPatch], { cwd: dupApply });
	const versions = validateVersionFields({ repo: dupApply, baseSha: dupBase, expectedVersion: "1.1.0" });
	ok(
		"a duplicate version key is refused",
		(!pathsRes.ok && /more than one "version" field/.test(pathsRes.reason)) ||
			(!versions.ok && /more than one "version" field/.test(versions.reason)),
		pathsRes.reason || versions.reason
	);
}

// a bignum elsewhere in the file
p = patchOf(() => {
	bumpTo("1.1.0");
	let raw = fs.readFileSync(path.join(repo, "package.json"), "utf8");
	raw = raw.replace(/\n}/, '\n\t"large": 9007199254740993\n}');
	fs.writeFileSync(path.join(repo, "package.json"), raw);
});
r = validate(p, "1.1.0");
ok("a bignum in the patched file is refused", /not the base text with only its version value replaced/.test(refused(r)), refused(r));

// a \u escape in a string value
p = patchOf(() => {
	bumpTo("1.1.0");
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	pkg.description = "caf\u00e9";
	fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, "\t") + "\n");
});
r = validate(p, "1.1.0");
ok("a \\u escape is refused", /not the base text with only its version value replaced/.test(refused(r)), refused(r));

// whitespace change on an untouched line
p = patchOf(() => {
	bumpTo("1.1.0");
	const raw = fs.readFileSync(path.join(repo, "package.json"), "utf8");
	fs.writeFileSync(path.join(repo, "package.json"), raw.replace('"name": "@cldmv/x"', '"name":  "@cldmv/x"'));
});
r = validate(p, "1.1.0");
ok("a whitespace change is refused", /not the base text with only its version value replaced/.test(refused(r)), refused(r));

// lockfileVersion 1 (no packages[""]) — refused with the npm 7+ message
p = patchOf(() => {
	bumpTo("1.1.0");
	fs.writeFileSync(path.join(repo, "package-lock.json"), '{\n\t"name": "@cldmv/x",\n\t"version": "1.1.0",\n\t"lockfileVersion": 1\n}\n');
});
r = validate(p, "1.1.0");
ok("a lockfileVersion 1 lockfile is refused", /npm 7\+ lockfile/.test(refused(r)), refused(r));

// V1: the patch bumps to a DIFFERENT valid version than publish computed
p = patchOf(() => bumpTo("2.0.0"));
r = validate(p, "1.1.0");
ok(
	"a patch bumping to a different valid version is refused",
	/version fields are not both|version value replaced|not a plain semver/.test(refused(r)) ||
		/the patched package\.json's version/.test(refused(r)),
	refused(r)
);

// every note in the trailing summary record is checked: an allowed types
// create followed by a mode change in the SAME record is refused
{
	fs.writeFileSync(path.join(repo, "types", "src", "new.d.mts"), "export {};\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "add a declaration"]);
	fs.chmodSync(path.join(repo, "run.sh"), 0o755);
	git(["add", "-A"]);
	const patch = path.join(W, "mixed-notes.patch");
	fs.writeFileSync(patch, gitOut(["diff", "--binary", "--cached", "HEAD"]));
	git(["reset", "-q", "--hard", "HEAD"]);
	const repo2 = path.join(W, `apply-${seq++}`);
	clone(repo, repo2);
	const report = parseNumstatZ(execFileSync("git", ["apply", "--numstat", "-z", "--summary", patch], { cwd: repo2, encoding: "utf8" }));
	const res = validateBumpPaths({ ...report, repo: repo2 });
	ok(
		"a mixed summary record is refused on its second note",
		!res.ok && /mode change|only modifies existing text files/.test(res.reason),
		res.reason
	);
}
git(["reset", "-q", "--hard", "HEAD"]);

// a symlink retarget under types/ is refused
fs.writeFileSync(path.join(repo, "types", "src", "link.d.ts"), "target.d.mts\n");
git(["add", "-A"]);
git(["commit", "-q", "-m", "track a types symlink"]);
{
	bumpTo("1.3.0");
	fs.rmSync(path.join(repo, "types", "src", "link.d.ts"));
	fs.symlinkSync("other.d.mts", path.join(repo, "types", "src", "link.d.ts"));
	git(["add", "-A"]);
	const patch = path.join(W, "symlink.patch");
	fs.writeFileSync(patch, gitOut(["diff", "--binary", "--cached", "HEAD"]));
	git(["reset", "-q", "--hard", "HEAD"]);
	const repo2 = path.join(W, `apply-${seq++}`);
	clone(repo, repo2);
	const report = parseNumstatZ(execFileSync("git", ["apply", "--numstat", "-z", "--summary", patch], { cwd: repo2, encoding: "utf8" }));
	const pathsRes = validateBumpPaths({ ...report, repo: repo2, baseSha: gitOut(["rev-parse", "HEAD"]).trim() });
	if (!pathsRes.ok) {
		ok("a types symlink retarget is refused", /must be regular files|not a regular file/.test(pathsRes.reason), pathsRes.reason);
	} else {
		// the refusal comes from the applied-tree regular-file check
		execFileSync("git", ["apply", "--whitespace=nowarn", patch], { cwd: repo2 });
		let notRegular = "";
		for (const p of report.paths) {
			try {
				if (!fs.lstatSync(path.join(repo2, p)).isFile()) notRegular = p;
			} catch {
				/* vanished */
			}
		}
		ok(
			"a types symlink retarget is refused",
			notRegular !== "",
			notRegular ? `${notRegular} is not a regular file after the patch applies` : "not refused"
		);
	}
}
git(["reset", "-q", "--hard", "HEAD"]);

// 17. the version-field matchers take the indentation as literal text: the
// same bump validates at tab indentation and at 4-space indentation
for (const indentUnit of ["\t", "    "]) {
	const ivRepo = path.join(W, `indent-${indentUnit === "\t" ? "tab" : "space"}`);
	fs.mkdirSync(ivRepo);
	execFileSync("git", ["init", "-q", "-b", "next"], { cwd: ivRepo });
	const iv = (a) => execFileSync("git", a, { cwd: ivRepo, encoding: "utf8" });
	iv(["config", "user.email", "t@example.com"]);
	iv(["config", "user.name", "t"]);
	iv(["config", "commit.gpgsign", "false"]);
	const pkg = { name: "@cldmv/x", version: "1.0.0", dependencies: { tiny: "^1.0.0" } };
	const lock = {
		name: "@cldmv/x",
		version: "1.0.0",
		lockfileVersion: 3,
		packages: {
			"": { name: "@cldmv/x", version: "1.0.0", dependencies: { tiny: "^1.0.0" } },
			"node_modules/tiny": {
				version: "1.0.1",
				resolved: "https://registry.npmjs.org/tiny/-/tiny-1.0.1.tgz",
				dev: true
			}
		}
	};
	fs.writeFileSync(path.join(ivRepo, "package.json"), JSON.stringify(pkg, null, indentUnit) + "\n");
	fs.writeFileSync(path.join(ivRepo, "package-lock.json"), JSON.stringify(lock, null, indentUnit) + "\n");
	iv(["add", "-A"]);
	iv(["commit", "-q", "-m", "base"]);
	const ivBase = iv(["rev-parse", "HEAD"]).trim();
	pkg.version = "1.1.0";
	lock.version = "1.1.0";
	lock.packages[""].version = "1.1.0";
	fs.writeFileSync(path.join(ivRepo, "package.json"), JSON.stringify(pkg, null, indentUnit) + "\n");
	fs.writeFileSync(path.join(ivRepo, "package-lock.json"), JSON.stringify(lock, null, indentUnit) + "\n");
	const ivRes = validateVersionFields({ repo: ivRepo, baseSha: ivBase, expectedVersion: "1.1.0" });
	ok(`the version fields validate at ${indentUnit === "\t" ? "tab" : "4-space"} indentation`, ivRes.ok, ivRes.reason || "ok");
}

// 16. the version regex shape
ok("the version regex accepts a plain semver", VERSION_RE.test("1.2.3") && VERSION_RE.test("1.2.3-rc.1"));
ok("the version regex refuses a range", !VERSION_RE.test("^1.2.3") && !VERSION_RE.test(""));

console.log(`\n${passed} check(s) passed${process.exitCode ? " (with failures)" : ""}`);
fs.rmSync(W, { recursive: true, force: true });
