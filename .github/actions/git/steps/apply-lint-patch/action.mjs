/**
 * @fileoverview Validate an autofix patch as data and apply it to the
 * current checkout. What the patch touches is taken from GIT ITSELF
 * (`apply --numstat -z --summary` plus `apply --check` and `ls-files -s`
 * for the modes), never from the patch text; validation runs before
 * anything touches the tree, and a rejected patch fails the run with the
 * reason and applies nothing. Node entrypoint for the apply-lint-patch
 * action.
 * @module @cldmv/.github.git.steps.apply-lint-patch
 */

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { getInput, setOutput } from "../../../common/common/core.mjs";
import { validatePatchSize, parseNumstatZ, validateReport } from "./_impl.mjs";

try {
	const patchPath = getInput("patch-path", { required: true });
	const patch = fs.readFileSync(patchPath, "utf8");

	const sizeVerdict = validatePatchSize(patch);
	if (!sizeVerdict.ok) {
		console.error(`::error::The autofix patch was rejected: ${sizeVerdict.reason}. Nothing was applied.`);
		process.exit(1);
	}

	// Nothing from the runner's or repository's git config is read: no hooks,
	// no aliases, no settings — only this checkout and the patch file.
	const git = (args, opts = {}) =>
		execFileSync("git", args, {
			...opts,
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...(opts.env || {}) }
		});
	const gitOut = (args, opts = {}) => git(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).toString();

	// Refuse to apply onto a tree that is not the patch's base.
	try {
		git(["apply", "--check", "--whitespace=nowarn", patchPath], { stdio: ["ignore", "inherit", "inherit"] });
	} catch (error) {
		console.error(
			`::error::The autofix patch does not apply cleanly onto this tree (git apply --check failed). Nothing was applied. ${error.message}`
		);
		process.exit(1);
	}

	// Ask git what the patch touches — not the patch text.
	const report = parseNumstatZ(gitOut(["apply", "--numstat", "-z", "--summary", patchPath]));
	const modes = new Map();
	// A literal pathspec: a `*` or `[` in a reported path must never act as a
	// wildcard over the index.
	const literal = { env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" } };
	for (const p of report.paths) {
		const lsLine = gitOut(["ls-files", "-s", "--", p], literal).split("\n")[0] || "";
		const mode = lsLine.split(/\s+/)[0] || "";
		modes.set(p, mode);
	}
	const verdict = validateReport({ paths: report.paths, summaries: report.summaries, binaries: report.binaries, modes });
	if (!verdict.ok) {
		console.error(`::error::The autofix patch was rejected: ${verdict.reason}. Nothing was applied.`);
		process.exit(1);
	}

	git(["apply", "--whitespace=nowarn", patchPath], { stdio: ["ignore", "inherit", "inherit"] });
	setOutput("applied", "true");
	console.log("Autofix patch validated and applied.");
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
