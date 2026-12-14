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
import { ALLOWED_MODES, MAX_PATCH_BYTES, validatePatchSize, parseNumstatZ, validateReport, rejectedPaths } from "./_impl.mjs";

try {
	if (getInput("restore-rejected") === "true") {
		restoreRejected();
		process.exit(0);
	}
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

/**
 * Put back every changed tracked file the apply step would refuse, so the
 * fix job's patch never carries one. Uses the apply step's own path policy.
 */
function restoreRejected() {
	const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_LITERAL_PATHSPECS: "1" };
	const git = (args) => execFileSync("git", args, { env, encoding: "utf8", maxBuffer: 1 << 30 });
	// Workflow-command escaping: a path with `,` `:` `%` or a newline must
	// not break the annotation.
	const escData = (v) => String(v).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
	const escProp = (v) => escData(v).replace(/:/g, "%3A").replace(/,/g, "%2C");
	const putBack = (path, why, added = false) => {
		// A file new to the index isn't in HEAD to check out: unstage it, and
		// the later diff (tracked changes only) leaves it alone.
		git(added ? ["rm", "--cached", "-q", "--", path] : ["checkout", "HEAD", "--", path]);
		console.log(
			`::warning file=${escProp(path)}::${escData(`The formatter changed ${path}, but the autofix can't carry it (${why}). Left out; fix it by hand.`)}`
		);
	};

	let restored = 0;
	// Only a content edit of an existing file is carried: a deletion, a type
	// change or a mode change (say a script rewritten without its exec bit)
	// is put back. `--raw -z` gives ":oldmode newmode oldsha newsha status"
	// then the path, NUL-separated (no renames: untracked files aren't diffed).
	const raw = git(["diff", "--ignore-submodules=all", "--raw", "-z", "--no-renames", "HEAD"]).split("\0");
	for (let i = 0; i + 1 < raw.length; i += 2) {
		const meta = raw[i].match(/^:(\d+) (\d+) \S+ \S+ (\S+)$/);
		if (!meta) break;
		const [, oldMode, newMode, status] = meta;
		// A symlink (120000) stays a symlink on a retarget, so the mode
		// check is on both sides, not only on a change.
		const modeOk = (mode) => mode === "000000" || ALLOWED_MODES.has(mode);
		if (status !== "M" || oldMode !== newMode || !modeOk(oldMode) || !modeOk(newMode)) {
			let why = `a change to a ${newMode} entry, not a regular file`;
			if (status === "A") why = "a file new to the index, not a content edit";
			else if (status !== "M") why = `a change of kind ${status}, not a content edit`;
			else if (oldMode !== newMode) why = `a mode change from ${oldMode} to ${newMode}`;
			putBack(raw[i + 1], why, status === "A");
			restored++;
		}
	}
	const changed = git(["diff", "--ignore-submodules=all", "--name-only", "-z", "HEAD"]).split("\0").filter(Boolean);
	for (const { path, reason } of rejectedPaths(changed)) {
		putBack(path, reason);
		restored++;
	}
	// git reports a binary change as "-\t-\t<path>"; the apply step refuses those too.
	const numstat = git(["diff", "--ignore-submodules=all", "--numstat", "-z", "HEAD"]).split("\0").filter(Boolean);
	for (const entry of numstat) {
		const m = entry.match(/^-\t-\t(.+)$/s);
		if (m) {
			putBack(m[1], "a binary change; a formatting patch is text only");
			restored++;
		}
	}
	// Over the apply step's size cap the whole patch would be refused on every
	// push, so nothing is carried and the format check flags it instead.
	const size = Buffer.byteLength(git(["diff", "--ignore-submodules=all", "--binary", "HEAD"]), "utf8");
	if (size > MAX_PATCH_BYTES) {
		const rest = git(["diff", "--ignore-submodules=all", "--name-only", "-z", "HEAD"]).split("\0").filter(Boolean);
		git(["checkout", "HEAD", "--", "."]);
		restored += rest.length;
		console.log(
			`::warning::${escData(`The formatting changes come to ${size} bytes, over the autofix's ${MAX_PATCH_BYTES}-byte limit, so none were carried. Run the repo's format script by hand and commit the result.`)}`
		);
	}
	setOutput("restored", String(restored));
	console.log(`Put back ${restored} file(s) the autofix can't carry.`);
}
