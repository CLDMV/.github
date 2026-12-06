/**
 * @fileoverview Validate a version-bump patch against the bump allowlist.
 * Node entrypoint for the validate-bump-patch action.
 * @module @cldmv/.github.git.steps.validate-bump-patch
 */

import fs from "node:fs";
import pathModule from "node:path";
import { getInput, setOutput } from "../../../common/common/core.mjs";
import { gitOut, gitRun, parseNumstatZ, validateBumpPaths, validateVersionFields } from "./_impl.mjs";

const patchPath = getInput("patch-path");
const expectedVersion = getInput("expected-version");
const repo = process.cwd();
const baseSha = gitOut(repo, ["rev-parse", "HEAD"]).trim();

let patchEmpty = true;
try {
	patchEmpty = fs.readFileSync(patchPath).length === 0;
} catch (e) {
	if (!e || e.code !== "ENOENT") throw e;
}
if (patchEmpty) {
	// An empty patch: the bump is already on the branch (a refresh run). The
	// HEAD tree must already carry the computed version; nothing is applied
	// and the commit publishes nothing — the PR refresh continues.
	const versions = validateVersionFields({ repo, baseSha, expectedVersion });
	if (!versions.ok) {
		console.error(`::error::validate-bump-patch: the branch carries no bump and the patch is empty — ${versions.reason}`);
		process.exit(1);
	}
	setOutput("paths", "[]");
	console.log(`✅ empty bump patch: the branch already carries version ${expectedVersion}; nothing to commit`);
} else {
	// Classify the patch over git's own report (never the patch text), then
	// check the paths against the allowlist, then apply it and validate the
	// version fields in the applied tree.
	const report = parseNumstatZ(gitOut(repo, ["apply", "--numstat", "-z", "--summary", patchPath]));
	const paths = validateBumpPaths({ ...report, repo, baseSha });
	if (!paths.ok) {
		console.error(`::error::validate-bump-patch: ${paths.reason}`);
		process.exit(1);
	}

	gitRun(repo, ["apply", "--whitespace=nowarn", patchPath]);

	// What git's summary may fold away (a same-path delete+create pair), the
	// applied tree shows directly: every validated path must be a regular
	// file after the patch applies — a symlink retarget is refused here.
	for (const p of report.paths) {
		let st;
		try {
			st = fs.lstatSync(pathModule.join(repo, p));
		} catch {
			continue;
		}
		if (!st.isFile()) {
			console.error(
				`::error::validate-bump-patch: ${JSON.stringify(p).replace(/[\r\n]+/g, " ")} is not a regular file after the patch applies — a version bump touches regular text files only`
			);
			process.exit(1);
		}
	}

	const versions = validateVersionFields({ repo, baseSha, expectedVersion });
	if (!versions.ok) {
		console.error(`::error::validate-bump-patch: ${versions.reason}`);
		process.exit(1);
	}

	// The validated set is what the commit may publish.
	setOutput("paths", JSON.stringify(report.paths));
	console.log(`✅ bump patch validated: ${report.paths.length} file(s), version ${expectedVersion}`);
}
