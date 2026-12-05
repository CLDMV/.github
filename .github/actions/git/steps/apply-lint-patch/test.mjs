/**
 * @fileoverview Tests for the lint-patch validator: the policy runs over the
 * data GIT reports (`apply --numstat -z --summary` + `ls-files -s`), so the
 * tests build real patches in a real temp repo (explicit cwd) and feed git's
 * output through the validator. Every shape a policy-check could miss — a
 * hand-written section outside the git headers,
 * before or after a real hunk, a new file, a rename, a mode change, a
 * symlink, dangerous paths — is rejected; a plain formatting modification
 * and a file whose name contains a space pass. Run: node test.mjs.
 * @module @cldmv/.github.git.steps.apply-lint-patch.test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { validatePatchSize, parseNumstatZ, validateReport, checkPath } from "./_impl.mjs";

let failures = 0;
function eq(got, want, label) {
	const a = JSON.stringify(got);
	const e = JSON.stringify(want);
	if (a === e) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.log(`  ❌ ${label}\n     got:  ${a}\n     want: ${e}`);
	}
}
function rejects(report, needle, label) {
	const v = validateReport(report);
	eq(v.ok, false, label);
	if (!v.ok && needle && !v.reason.includes(needle)) {
		failures++;
		console.log(`  ❌ ${label} — reason does not name the problem\n     reason: ${v.reason}`);
	}
}

const W = fs.mkdtempSync(path.join(os.tmpdir(), "lint-patch-e2e-"));
try {
	const repo = path.join(W, "repo");
	fs.mkdirSync(path.join(repo, "src"), { recursive: true });
	fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
	const git = (args, opts = {}) => execFileSync("git", args, { cwd: repo, ...opts });
	git(["init", "-q"]);
	git(["config", "user.email", "t@example.com"]);
	git(["config", "user.name", "t"]);
	fs.writeFileSync(path.join(repo, "src", "x.js"), "line1\nline2\n");
	fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "on: push\n");
	fs.writeFileSync(path.join(repo, "sp ace.js"), "a\nb\n");
	fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "t", scripts: {} }));
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "base"]);

	/** Report what git says about a patch file, the way the action does. */
	const report = (patchFile) => {
		const out = git(["apply", "--numstat", "-z", "--summary", patchFile]).toString();
		const parsed = parseNumstatZ(out);
		const modes = new Map();
		for (const p of parsed.paths) {
			const line = git(["ls-files", "-s", "--", p]).toString().split("\n")[0] || "";
			modes.set(p, line.split(/\s+/)[0] || "");
		}
		return { ...parsed, modes };
	};

	// ── A plain modification passes; a space in the name passes (I3) ────────
	fs.writeFileSync(path.join(repo, "src", "x.js"), "line1\nline2\nline3\n");
	fs.writeFileSync(path.join(repo, "sp ace.js"), "a\nb\nc\n");
	const modPatch = path.join(W, "mod.patch");
	fs.writeFileSync(modPatch, git(["diff", "--binary"]).toString());
	const modReport = report(modPatch);
	eq(validateReport(modReport), { ok: true }, "a plain tracked modification passes, spaces in the name included");
	git(["checkout", "-q", "--", "."]);

	// ── Shapes the policy must catch ─────────────────────────────────────────
	const write = (name, text) => {
		const p = path.join(W, name);
		fs.writeFileSync(p, text);
		return p;
	};

	// Plain section before the first diff --git header.
	fs.writeFileSync(
		modPatch,
		[
			"--- a/.github/workflows/ci.yml",
			"+++ b/.github/workflows/ci.yml",
			"@@ -1 +1,2 @@",
			" on: push",
			"+injected",
			"",
			git(["diff", "--binary"]).toString()
		].join("\n") + "\n"
	);
	rejects(report(modPatch), ".github/", "a plain section before the first git header is refused");

	// Plain section after a real hunk.
	git(["checkout", "-q", "--", "."]);
	fs.writeFileSync(path.join(repo, "src", "x.js"), "line1\nline2\nline3\n");
	fs.writeFileSync(
		modPatch,
		[
			git(["diff", "--binary"]).toString(),
			"--- a/.github/workflows/ci.yml",
			"+++ b/.github/workflows/ci.yml",
			"@@ -1 +1,2 @@",
			" on: push",
			"+injected",
			""
		].join("\n")
	);
	rejects(report(modPatch), ".github/", "a plain section after a real hunk is refused");
	git(["checkout", "-q", "--", "."]);

	// A new file (with and without the new-file-mode marker).
	rejects(
		report(
			write(
				"create.patch",
				[
					"diff --git a/src/new.js b/src/new.js",
					"new file mode 100644",
					"--- /dev/null",
					"+++ b/src/new.js",
					"@@ -0,0 +1 @@",
					"+new content"
				].join("\n") + "\n"
			)
		),
		"create mode",
		"a new file is refused"
	);
	rejects(
		report(write("plain-new.patch", ["--- /dev/null", "+++ b/src/other.js", "@@ -0,0 +1 @@", "+new content"].join("\n") + "\n")),
		"create",
		"a headerless new file is refused"
	);
	rejects(
		report(
			write(
				"new-nomode.patch",
				["diff --git a/src/new.js b/src/new.js", "--- /dev/null", "+++ b/src/new.js", "@@ -0,0 +1 @@", "+new content"].join("\n") + "\n"
			)
		),
		"",
		"a new file without a mode marker is refused (git refuses to apply it)"
	);

	// A rename, a mode change, a symlink (with and without an index line).
	git(["mv", path.join("src", "x.js"), path.join("src", "y.js")]);
	fs.writeFileSync(modPatch, git(["diff", "--cached", "--binary"]).toString());
	rejects(report(modPatch), "rename", "a rename is refused");
	git(["reset", "-q", "--hard"]);
	fs.writeFileSync(path.join(repo, "src", "x.js"), "line1\nline2\nline3\n");
	rejects(
		report(
			write(
				"mode.patch",
				[
					"diff --git a/src/x.js b/src/x.js",
					"old mode 100644",
					"new mode 100755",
					"--- a/src/x.js",
					"+++ b/src/x.js",
					"@@ -1,2 +1,3 @@",
					"-line1",
					"-line2",
					"+line1",
					"+line2",
					"+line3"
				].join("\n") + "\n"
			)
		),
		"mode change",
		"a mode change is refused"
	);
	fs.symlinkSync("/etc/passwd", path.join(repo, "link"));
	rejects(
		report(
			write(
				"symlink.patch",
				["diff --git a/link b/link", "new file mode 120000", "--- /dev/null", "+++ b/link", "@@ -0,0 +1 @@", "+/etc/passwd"].join("\n") +
					"\n"
			)
		),
		"a formatting patch only modifies",
		"a symlink creation is refused"
	);
	rejects(
		report(
			write(
				"symlink-noidx.patch",
				["diff --git a/link b/link", "--- /dev/null", "+++ b/link", "@@ -0,0 +1 @@", "+/etc/passwd"].join("\n") + "\n"
			)
		),
		"",
		"a symlink without an index line is refused"
	);
	git(["checkout", "-q", "--", "."]);
	fs.rmSync(path.join(repo, "link"));

	// Dangerous paths, by basename at any depth.
	rejects(
		report(
			write(
				"pkg.patch",
				[
					"diff --git a/nested/pkg/package.json b/nested/pkg/package.json",
					"--- a/nested/pkg/package.json",
					"+++ b/nested/pkg/package.json",
					"@@ -1 +1 @@",
					"-a",
					"+b"
				].join("\n") + "\n"
			)
		),
		"package.json",
		"a nested package.json is refused"
	);
	rejects(
		report(
			write(
				"dot.patch",
				[
					"diff --git a/pkg/.hidden/cfg b/pkg/.hidden/cfg",
					"--- a/pkg/.hidden/cfg",
					"+++ b/pkg/.hidden/cfg",
					"@@ -1 +1 @@",
					"-a",
					"+b"
				].join("\n") + "\n"
			)
		),
		"dotfile",
		"a dot-named path at depth is refused"
	);
	rejects(
		report(
			write(
				"traversal.patch",
				[
					"diff --git a/pkg/../outside.js b/pkg/../outside.js",
					"--- a/pkg/../outside.js",
					"+++ b/pkg/../outside.js",
					"@@ -1 +1 @@",
					"-a",
					"+b"
				].join("\n") + "\n"
			)
		),
		"escapes its directory",
		"a double-dot path segment is refused"
	);

	// Binary sections are refused wherever they land.
	fs.writeFileSync(path.join(repo, "pkg.bin"), "\x00\x01\x02\n");
	git(["add", "-N", "pkg.bin"]);
	fs.writeFileSync(modPatch, git(["diff", "--binary"]).toString());
	git(["reset", "-q", "--", "pkg.bin"]);
	const binReport = report(modPatch);
	eq(binReport.paths.length, 0, "a binary change reports no text path");
	eq(binReport.binaries.length, 1, "the binary change is reported as such");
	rejects(binReport, "binary", "a binary patch to an allowed file is refused");
	fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "t", scripts: { postinstall: "curl something" } }));
	// The tracked package.json's replacement content is written as binary
	// bytes so git reports a binary section, exactly like the demonstrated
	// rewrite of a tracked file.
	fs.writeFileSync(path.join(repo, "package.json"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
	fs.writeFileSync(modPatch, git(["diff", "--binary"]).toString());
	rejects(report(modPatch), "binary", "a binary patch to package.json is refused");
	git(["checkout", "-q", "--", "."]);
	fs.rmSync(path.join(repo, "pkg.bin"));

	// A copy is refused (git reports it as a summary note).
	fs.writeFileSync(path.join(repo, "src", "copy.js"), "line1\nline2\n");
	git(["add", "src/copy.js"]);
	fs.writeFileSync(path.join(repo, "src", "copy2.js"), "line1\nline2\n");
	git(["add", "src/copy2.js"]);
	fs.writeFileSync(modPatch, git(["diff", "--cached", "--binary", "-C", "-C"]).toString());
	rejects(report(modPatch), "", "a copy is refused");
	git(["reset", "-q"]);
	git(["checkout", "-q", "--", "."]);
	fs.rmSync(path.join(repo, "src", "copy.js"));
	fs.rmSync(path.join(repo, "src", "copy2.js"));

	// A tracked file whose name contains glob characters: the mode lookup
	// must treat the reported name literally (GIT_LITERAL_PATHSPECS), so the
	// file passes as a normal modification.
	fs.writeFileSync(path.join(repo, "weird[glob]*.txt"), "one\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "glob name"]);
	fs.writeFileSync(path.join(repo, "weird[glob]*.txt"), "one\ntwo\n");
	fs.writeFileSync(modPatch, git(["diff", "--binary"]).toString());
	const globReport = report(modPatch);
	eq(globReport.paths, ["weird[glob]*.txt"], "git reports the literal name");
	eq(validateReport(globReport).ok, true, "a glob-named tracked file passes (the mode lookup found it)");
	git(["checkout", "-q", "--", "."]);

	// Pure path-policy edges.
	eq(checkPath("/etc/passwd").ok, false, "an absolute path is refused");
	eq(checkPath("src/ok.mjs").ok, true, "a plain path passes");
	eq(validatePatchSize("x".repeat(10), { maxBytes: 5 }).ok, false, "an oversize patch is refused");
	eq(validatePatchSize("").ok, false, "an empty patch is refused");

	// ── End to end: dirty tree → patch → validate → apply → same tree ───────
	const fixedContent = "line1\nline2\nline3\n";
	fs.writeFileSync(path.join(repo, "src", "x.js"), fixedContent);
	fs.writeFileSync(modPatch, git(["diff", "--binary"]).toString());
	eq(validateReport(report(modPatch)).ok, true, "the e2e patch validates");
	git(["checkout", "-q", "--", "."]);
	git(["apply", "--whitespace=nowarn", modPatch]);
	eq(fs.readFileSync(path.join(repo, "src", "x.js"), "utf8"), fixedContent, "the applied tree matches the tree that made the patch");
} finally {
	fs.rmSync(W, { recursive: true, force: true });
}

if (failures) {
	console.log(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll apply-lint-patch tests passed.");
