/**
 * Unit tests for the docs-site validator: a valid site passes; a symlink, a
 * `.git` entry, a hardlink, an oversized site, and a too-many-files site each
 * fail with the matching violation.
 * @module @cldmv/.github.common.steps.validate-docs-site.test
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateSite } from "./validate.mjs";

let tempRoot = "";

function makeSite(name) {
	const dir = path.join(tempRoot, name);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

try {
	tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "validate-site-"));

	// 1. A valid site passes.
	const valid = makeSite("valid");
	fs.writeFileSync(path.join(valid, "index.html"), "<html></html>");
	fs.mkdirSync(path.join(valid, "assets"));
	fs.writeFileSync(path.join(valid, "assets", "style.css"), "body{}");
	assert.deepEqual(validateSite(valid, { maxFiles: 100, maxTotalBytes: 1024 * 1024 }), [], "valid site passes");

	// 2. A symlink fails.
	const withSymlink = makeSite("symlink");
	fs.writeFileSync(path.join(withSymlink, "index.html"), "x");
	fs.symlinkSync(path.join(withSymlink, "index.html"), path.join(withSymlink, "link"));
	const symlinkViolations = validateSite(withSymlink, { maxFiles: 100, maxTotalBytes: 1024 * 1024 });
	assert.ok(
		symlinkViolations.some((v) => /symlink at link/.test(v)),
		`symlink flagged: ${symlinkViolations}`
	);

	// 3. A .git entry fails, at any depth.
	const withGit = makeSite("git-dir");
	fs.mkdirSync(path.join(withGit, "sub"));
	fs.mkdirSync(path.join(withGit, "sub", ".git"));
	fs.writeFileSync(path.join(withGit, "index.html"), "x");
	const gitViolations = validateSite(withGit, { maxFiles: 100, maxTotalBytes: 1024 * 1024 });
	assert.ok(
		gitViolations.some((v) => /\.git entry at sub\/\.git/.test(v)),
		`.git flagged: ${gitViolations}`
	);

	// 3b. The .git check is case-insensitive and catches backup artifacts.
	const withGitCase = makeSite("git-case");
	fs.writeFileSync(path.join(withGitCase, "index.html"), "x");
	fs.mkdirSync(path.join(withGitCase, ".GIT"));
	fs.writeFileSync(path.join(withGitCase, "git~1"), "backup");
	const gitCaseViolations = validateSite(withGitCase, { maxFiles: 100, maxTotalBytes: 1024 * 1024 });
	assert.ok(
		gitCaseViolations.some((v) => /\.git entry at \.GIT/.test(v)),
		`.GIT flagged: ${gitCaseViolations}`
	);
	assert.ok(
		gitCaseViolations.some((v) => /\.git entry at git~1/.test(v)),
		`git~1 flagged: ${gitCaseViolations}`
	);

	// 3c. Non-numeric caps fall back to the defaults (no NaN disables a cap).
	const capsSite = makeSite("caps");
	for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(capsSite, `f${i}.txt`), "x");
	assert.deepEqual(
		validateSite(capsSite, { maxFiles: Number.parseInt("not-a-number", 10), maxTotalBytes: Number.parseInt("also-bad", 10) }),
		[],
		"NaN caps fall back to permissive defaults"
	);

	// 4. A hardlink fails.
	const withHardlink = makeSite("hardlink");
	fs.writeFileSync(path.join(withHardlink, "index.html"), "x");
	fs.writeFileSync(path.join(tempRoot, "outside.html"), "y");
	fs.linkSync(path.join(tempRoot, "outside.html"), path.join(withHardlink, "linked.html"));
	const hardlinkViolations = validateSite(withHardlink, { maxFiles: 100, maxTotalBytes: 1024 * 1024 });
	assert.ok(
		hardlinkViolations.some((v) => /hardlink at linked\.html/.test(v)),
		`hardlink flagged: ${hardlinkViolations}`
	);

	// 5. An oversized site fails the size cap.
	const oversize = makeSite("oversize");
	fs.writeFileSync(path.join(oversize, "big.bin"), Buffer.alloc(2048));
	const sizeViolations = validateSite(oversize, { maxFiles: 100, maxTotalBytes: 1024 });
	assert.ok(
		sizeViolations.some((v) => /total size exceeds the cap/.test(v)),
		`size flagged: ${sizeViolations}`
	);

	// 6. A too-many-files site fails the count cap.
	const manyFiles = makeSite("many-files");
	for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(manyFiles, `f${i}.txt`), "x");
	const countViolations = validateSite(manyFiles, { maxFiles: 3, maxTotalBytes: 1024 * 1024 });
	assert.ok(
		countViolations.some((v) => /file count exceeds the cap/.test(v)),
		`count flagged: ${countViolations}`
	);

	// 7. An empty site fails.
	const empty = makeSite("empty");
	const emptyViolations = validateSite(empty, { maxFiles: 100, maxTotalBytes: 1024 * 1024 });
	assert.ok(
		emptyViolations.some((v) => /site is empty/.test(v)),
		`empty flagged: ${emptyViolations}`
	);

	// 8. A missing root fails.
	const missing = validateSite(path.join(tempRoot, "does-not-exist"), { maxFiles: 100, maxTotalBytes: 1024 * 1024 });
	assert.ok(
		missing.some((v) => /does not exist or is not a directory/.test(v)),
		`missing flagged: ${missing}`
	);

	console.log("validate-docs-site: all checks passed");
} finally {
	if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
}
