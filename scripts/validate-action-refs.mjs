#!/usr/bin/env node
/**
 * @fileoverview Validator for GitHub Actions workflow / action references.
 *
 * Catches four classes of bug that `actionlint` and pure YAML parsing miss:
 *
 * 1. **Invalid local action inputs** — when a workflow or composite action
 *    uses another local action (under .github/actions/) and passes an input
 *    name that the called action's `inputs:` section doesn't declare.
 *    Example: passing `ref:` to a wrapper that only accepts `fetch-depth`.
 *
 * 2. **Nonexistent remote action versions** — when a workflow references
 *    `owner/repo@<version>` and that ref doesn't resolve on GitHub. Handles
 *    both tags and 40-char SHA pins (verified via `git ls-remote`).
 *    Example: `aquasecurity/trivy-action@0.28.0` (no such tag).
 *
 * 3. **Self-references the ref doesn't have** — `uses: CLDMV/.github/<path>@v4`
 *    where `<path>` isn't on the v4 tag yet. This repo's own local-* runs
 *    take the reusable workflows from the pushed commit, but every `@v4`
 *    action inside them comes from the v4 tag, so a new action referenced
 *    `@v4` fails at job setup until a release moves v4 (#705). That is a
 *    warning: it clears once v4 is on the release commit and the failed jobs
 *    are re-run. The same gap on the release-PR opener path (the two
 *    workflow-*-release.yml entry points, their local-* callers and what they
 *    reach) is an error, since the opener can't wait for a release. Inputs
 *    are checked the same way against v4's copy. Refs are read from
 *    CLDMV/.github (origin when that's what origin is, else GitHub) into a
 *    scratch ref namespace that's deleted at the end of the run, Ctrl-C
 *    included; local tags and branches are never moved, and fetches are
 *    depth 1 only in a clone that's shallow already.
 *
 * 4. **Pinned self-references** — CLDMV/.github references are always `@v4`
 *    (or `./` from a local-* workflow). A commit SHA, a branch or another tag
 *    is the `sha-pin` error, for any `uses:` of CLDMV/.github at any path
 *    (the repo root included). See docs/conventions/new-internal-actions.md.
 *
 * Designed to run as a step in local-ci.yml. Exits 1 on any finding; writes
 * a per-finding section to $GITHUB_STEP_SUMMARY when running under Actions.
 *
 * Self-contained. Uses Node built-ins only — no `npm install` required.
 *
 * Local run for ad-hoc validation: `node scripts/validate-action-refs.mjs`.
 * `VALIDATE_ACTION_REFS_ROOT` points it at another checkout (the tests use it).
 *
 * @module @cldmv/.github.scripts.validate-action-refs
 */

import { readFileSync, existsSync, appendFileSync, openSync, writeSync, closeSync, renameSync, rmSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";

/** Is `url` a GitHub URL for CLDMV/.github (https, ssh, ssh.github.com:443; .git and a trailing slash optional)? */
export function isSelfUrl(url) {
	return /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?|[^@/\s]+@)(?:ssh\.)?github\.com(?::\d+)?[/:]cldmv\/\.github(?:\.git)?\/?$/i.test(url);
}

// `node validate-action-refs.mjs --is-self-url <url>` prints the match (the tests use it).
if (process.argv[2] === "--is-self-url") {
	console.log(isSelfUrl(process.argv[3] ?? ""));
	process.exit(0);
}

const REPO_ROOT = process.env.VALIDATE_ACTION_REFS_ROOT
	? resolve(process.env.VALIDATE_ACTION_REFS_ROOT)
	: resolve(import.meta.dirname, "..");
const SELF_REPO = "CLDMV/.github"; // self-references resolve to local paths
const NOTE_PATH = "docs/conventions/new-internal-actions.md";
// The rolling major tag consumers use, e.g. v4 for 4.x.
const RELEASE_TAG = `v${String(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version).split(".")[0]}`;

// ---- helpers ---------------------------------------------------------------

// Set once the exit handler is cleaning up. From then on a signalled child is
// just a failed call: exiting from inside the handler would skip the rest of
// the cleanup (and could leave .git/shallow.lock behind).
let exiting = false;

/**
 * Run a child process: { ok, out, err }. Ctrl-C and SIGTERM reach the whole
 * process group, so a child killed by one ends the run right away with the
 * signal's exit code (the exit handler still drops the scratch refs), rather
 * than its failure being read as a finding.
 */
function runChild(cmd, args, opts = {}) {
	const res = spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...opts });
	if (exiting) return { ok: res.status === 0 && !res.signal, out: (res.stdout ?? "").trim(), err: res.stderr ?? "" };
	if (res.signal === "SIGINT") process.exit(130);
	if (res.signal === "SIGTERM") process.exit(143);
	if (res.signal === "SIGHUP") process.exit(129);
	return { ok: res.status === 0, out: (res.stdout ?? "").trim(), err: res.stderr ?? "" };
}

/** List every workflow + action.yml file in the repo. */
function listYamlFiles() {
	const res = runChild("find", [
		`${REPO_ROOT}/.github/workflows`,
		`${REPO_ROOT}/.github/actions`,
		"(",
		"-name",
		"*.yml",
		"-o",
		"-name",
		"*.yaml",
		")",
		"-type",
		"f"
	]);
	if (!res.ok) throw new Error(`find failed: ${res.err}`);
	return res.out.split("\n").filter(Boolean);
}

/**
 * Crude YAML parser tailored to our needs: extracts every `uses:` reference
 * plus the `with:` inputs that follow at the deeper indent level, until a
 * sibling/parent key appears.
 *
 * Returns array of: { file, line, uses, inputs: { name: line } }
 */
const flowWith = []; // `with: { ... }` blocks the parser can't read
function extractUsesBlocks(file, record = true, text = readFileSync(file, "utf8")) {
	const lines = text.split("\n");
	const blocks = [];
	// Lines inside a block scalar (`run: |`, `>-`, ...) are text, not keys.
	let blockIndent = -1;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (blockIndent >= 0) {
			if (line.trim() === "" || line.match(/^(\s*)/)[1].length > blockIndent) continue;
			blockIndent = -1;
		}
		const bm = line.match(/^(\s*)(-\s+)?(?:[\w.-]+|"[^"]*"|'[^']*'):\s*[|>][+-]?\d*\s*(?:#.*)?$/);
		if (bm) {
			blockIndent = bm[1].length + (bm[2] ?? "").length;
			continue;
		}
		const m = line.match(/^(\s*)(-\s+)?uses:\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/);
		if (!m) continue;
		// The step's keys sit where `uses:` starts, past any `- `.
		const indent = m[1].length + (m[2] ?? "").length;
		const uses = m[3];
		const inputs = {};
		// Look ahead for a `with:` block at the same indent as the `- uses:`
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j];
			if (next.trim() === "" || next.trim().startsWith("#")) continue;
			const nextIndent = next.match(/^(\s*)/)[1].length;
			if (nextIndent < indent) break;
			if (nextIndent === indent && next.trim().startsWith("- ")) break;
			if (/^\s*with:\s*\{/.test(next) && next.match(/^(\s*)/)[1].length === indent) {
				if (record) flowWith.push({ file, line: j + 1, uses });
				break;
			}
			const wm = next.match(/^(\s*)with:\s*(?:#.*)?$/);
			if (wm && wm[1].length === indent) {
				// Parse inputs under with:. Their indent is the first child's
				// (2 in action.yml files, 4 in this repo's workflows).
				const withIndent = wm[1].length;
				let childIndent = -1;
				for (let k = j + 1; k < lines.length; k++) {
					const inp = lines[k];
					if (inp.trim() === "" || inp.trim().startsWith("#")) continue;
					const inpIndent = inp.match(/^(\s*)/)[1].length;
					if (inpIndent <= withIndent) break;
					if (childIndent === -1) childIndent = inpIndent;
					const im = inp.match(/^(\s*)([a-zA-Z0-9_-]+)\s*:/);
					if (im && im[1].length === childIndent) {
						inputs[im[2]] = k + 1;
					}
				}
				break;
			}
		}
		blocks.push({ file, line: i + 1, uses, inputs });
	}
	return blocks;
}

/** The ref of any `uses:` of CLDMV/.github at any path, the repo root included; null for anything else. */
function otherSelfRef(uses) {
	const m = uses.match(/^cldmv\/\.github(?:\/[\w./-]*)?@(.+)$/i);
	return m ? m[1] : null;
}

/** The ref of a CLDMV/.github self-reference that isn't exactly the release tag, else null. */
function pinnedSelfRef(uses, ref) {
	const at = ref?.self ? ref.self.ref : otherSelfRef(uses);
	return at !== null && at !== undefined && at !== RELEASE_TAG ? at : null;
}

/** Resolve a `uses:` ref to either a local action.yml path (if self-ref or relative) or { remote: { owner, repo, version } }. */
function resolveRef(uses, _) {
	// Self-repo absolute: CLDMV/.github/.github/actions/foo@v3
	const selfMatch = uses.match(/^([\w-]+\/[\w.-]+)\/\.github\/actions\/([\w./-]+)@(.+)$/);
	if (selfMatch && selfMatch[1].toLowerCase() === SELF_REPO.toLowerCase()) {
		return {
			local: join(REPO_ROOT, ".github", "actions", selfMatch[2], "action.yml"),
			self: { kind: "action", path: `.github/actions/${selfMatch[2].replace(/\/+$/, "")}`, ref: selfMatch[3] }
		};
	}
	// Self-repo workflow ref: CLDMV/.github/.github/workflows/foo.yml@v4 (workflow_call)
	const workflowMatch = uses.match(/^([\w-]+\/[\w.-]+)\/\.github\/workflows\/(.+)@(.+)$/);
	if (workflowMatch) {
		if (workflowMatch[1].toLowerCase() === SELF_REPO.toLowerCase()) {
			return { selfWorkflow: true, self: { kind: "workflow", path: `.github/workflows/${workflowMatch[2]}`, ref: workflowMatch[3] } };
		}
		return null;
	}
	// Relative workflow_call: ./.github/workflows/foo.yml — inputs checked
	// against the working-tree copy, which is the one that runs.
	if (uses.match(/^\.\/\.github\/workflows\/.+\.ya?ml$/)) {
		return { localWorkflow: uses.replace(/^\.\//, "") };
	}
	// Relative: ./.github/actions/foo
	if (uses.startsWith("./")) {
		return { local: join(REPO_ROOT, uses.replace(/^\.\//, ""), "action.yml") };
	}
	// Docker action: docker://...
	if (uses.startsWith("docker://")) return null;
	// Any other path in CLDMV/.github: nothing to resolve, the sha-pin check reads it.
	if (otherSelfRef(uses) !== null) return null;
	// Remote action: owner/repo@version (with optional subpath)
	const remoteMatch = uses.match(/^([\w-]+)\/([\w.-]+)(?:\/[\w./-]+)?@(.+)$/);
	if (remoteMatch) {
		return { remote: { owner: remoteMatch[1], repo: remoteMatch[2], version: remoteMatch[3] } };
	}
	return null;
}

/** Parse an action.yml's declared input names. Returns Set<string>. */
function declaredInputs(actionYmlPath) {
	if (!existsSync(actionYmlPath)) return null;
	return declaredInputsIn(readFileSync(actionYmlPath, "utf8"));
}

/** Parse the declared input names out of action.yml text. Returns Set<string>. */
function declaredInputsIn(text) {
	const lines = text.split("\n");
	const inputs = new Set();
	let inInputs = false;
	let inputsIndent = -1;
	for (const line of lines) {
		if (line.match(/^inputs:\s*$/)) {
			inInputs = true;
			inputsIndent = 0;
			continue;
		}
		if (!inInputs) continue;
		if (line.trim() === "") continue;
		const indent = line.match(/^(\s*)/)[1].length;
		if (indent <= inputsIndent && line.trim() !== "") {
			// end of inputs block
			if (line.match(/^[a-z]/)) break;
		}
		// Input name is a top-level key under inputs:
		const m = line.match(/^(\s+)([a-zA-Z0-9_-]+)\s*:/);
		if (m && m[1].length === 2) inputs.add(m[2]);
	}
	return inputs;
}

/**
 * Verify that a remote `uses:` ref's `@<version>` resolves to a real object
 * on GitHub. Handles three formats:
 *   - 40-char hex SHA pin (verify the commit object exists in the remote)
 *   - Tag (vX.Y.Z, X.Y, latest, etc.) via /releases/tag/ + ls-remote fallback
 *   - Branch — not validated here (rare for `uses:`; would need ls-remote heads)
 */
function remoteTagExists(owner, repo, version) {
	const gitUrl = `https://github.com/${owner}/${repo}.git`;
	// SHA pin (40-char hex): verify the commit is reachable via ls-remote.
	// `git ls-remote` by itself returns ALL refs; look for the SHA.
	if (/^[0-9a-f]{40}$/i.test(version)) {
		const res = runChild("git", ["ls-remote", gitUrl]);
		return res.ok && res.out.toLowerCase().includes(version.toLowerCase());
	}
	const url = `https://github.com/${owner}/${repo}/releases/tag/${version}`;
	// Use curl: shorter than fetch + handles redirects; available everywhere
	const curl = runChild("curl", ["-sSL", "-o", "/dev/null", "-w", "%{http_code}", url]);
	if (curl.out === "200") return true;
	// Fall back: check if the tag exists in refs/tags via git ls-remote (more authoritative)
	const ls = runChild("git", ["ls-remote", "--tags", gitUrl, `refs/tags/${version}`]);
	return ls.ok && ls.out.length > 0;
}

/** Run git in REPO_ROOT (see runChild). */
const runGit = (args) => runChild("git", ["-C", REPO_ROOT, ...args]);
const tryGit = (args) => {
	const res = runGit(args);
	return res.ok ? res.out : null;
};

const IN_GIT = tryGit(["rev-parse", "--is-inside-work-tree"]) === "true";
const SHALLOW = IN_GIT && tryGit(["rev-parse", "--is-shallow-repository"]) === "true";
// Where refs are read from: origin when it is CLDMV/.github (https or ssh),
// else GitHub, so a fork's or mirror's stale tags never count.
// VALIDATE_ACTION_REFS_SELF_URL overrides the GitHub URL (the tests use it);
// an origin with exactly that URL counts as CLDMV/.github too.
const SELF_URL = process.env.VALIDATE_ACTION_REFS_SELF_URL || `https://github.com/${SELF_REPO}.git`;
const ORIGIN_URL = IN_GIT ? tryGit(["remote", "get-url", "origin"]) : null;
const ORIGIN_IS_SELF = ORIGIN_URL !== null && (ORIGIN_URL === SELF_URL || isSelfUrl(ORIGIN_URL));
const REMOTE = ORIGIN_IS_SELF ? "origin" : SELF_URL;
// Fetched commits land under this namespace and are deleted after the run,
// so the checkout's own tags and branches are never touched.
// Each run gets its own namespace, so two runs sharing a .git (worktrees)
// never drop each other's refs.
const SCRATCH_NS = `refs/validate-action-refs/${process.pid}-${Date.now()}`;
// A depth-1 fetch in a shallow clone adds the fetched commit to .git/shallow;
// it's put back as it was at the end so later --deepen fetches aren't cut short.
const SHALLOW_FILE = SHALLOW ? resolve(REPO_ROOT, tryGit(["rev-parse", "--git-path", "shallow"]) ?? ".git/shallow") : null;
const shallowLines = () => (existsSync(SHALLOW_FILE) ? readFileSync(SHALLOW_FILE, "utf8").split("\n").filter(Boolean) : []);
const SHALLOW_BEFORE = SHALLOW_FILE ? new Set(shallowLines()) : null;
const fetchedShas = new Set(); // commits this run fetched at depth 1
const listScratchRefs = () => (tryGit(["for-each-ref", "--format=%(refname)", SCRATCH_NS]) ?? "").split("\n").filter(Boolean);
/**
 * Take this run's own entries back out of .git/shallow: commits it fetched
 * that weren't listed before and that no ref or HEAD reaches (another git
 * process may have fetched the same commit meanwhile; its entry stays then).
 * Done under shallow.lock, the way git writes the file; skipped if git holds it.
 */
function restoreShallow() {
	const ours = [...fetchedShas].filter((sha) => !SHALLOW_BEFORE.has(sha));
	// Work out what to drop before taking the lock, so the lock is held only
	// for the write and no git child runs under it.
	const drop = new Set(
		ours.filter(
			(sha) =>
				(tryGit(["for-each-ref", "--contains", sha, "--format=%(refname)"]) ?? "x") === "" &&
				tryGit(["merge-base", "--is-ancestor", sha, "HEAD"]) === null
		)
	);
	if (!drop.size) return;
	const lockPath = `${SHALLOW_FILE}.lock`;
	let lock;
	let renamed = false;
	try {
		lock = openSync(lockPath, "wx");
	} catch {
		return;
	}
	try {
		writeSync(
			lock,
			shallowLines()
				.filter((line) => !drop.has(line))
				.map((line) => `${line}\n`)
				.join("")
		);
		closeSync(lock);
		lock = undefined;
		renameSync(lockPath, SHALLOW_FILE);
		renamed = true;
	} finally {
		if (lock !== undefined) closeSync(lock);
		// Once renamed, the lock path is free again and may be another git's lock.
		if (!renamed && existsSync(lockPath)) rmSync(lockPath, { force: true });
	}
}
// Drop this run's scratch refs however the run ends (the fetched objects stay
// until the next gc), then take its entries back out of .git/shallow. The refs
// are listed from git rather than remembered, so one a fetch wrote just before
// an interrupt goes too. If any can't be deleted, .git/shallow is left alone:
// a ref to a depth-1 commit with no shallow entry would break log and gc.
const dropScratchRefs = () => {
	exiting = true;
	if (!IN_GIT) return;
	// Two passes: a delete interrupted by a second Ctrl-C just fails, and the
	// next pass picks the ref up again.
	for (let pass = 0; pass < 2; pass++) for (const name of listScratchRefs()) tryGit(["update-ref", "-d", name]);
	if (SHALLOW_FILE && !listScratchRefs().length) restoreShallow();
};
process.on("exit", dropScratchRefs);
// Without these, a signal kills node before the exit handler runs. With them
// node exits through the handler: between files (the main loop yields to the
// event loop after each one), or at once when the signal also hit the child
// running at that moment (runChild).
for (const [signal, code] of [
	["SIGINT", 130],
	["SIGTERM", 143],
	["SIGHUP", 129]
]) {
	process.on(signal, () => process.exit(code));
}

/**
 * Make sure `sha` is in this checkout, fetching it from REMOTE (depth 1 only
 * in a clone that's shallow already): { sha } | { missing } | { error }.
 * Missing only when REMOTE says it doesn't have the object; any other fetch
 * failure is an error.
 */
function haveCommit(sha) {
	if (tryGit(["cat-file", "-e", `${sha}^{commit}`]) !== null) return { sha };
	const scratch = `${SCRATCH_NS}/${sha}`;
	const args = ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance"];
	if (SHALLOW) {
		args.push("--depth=1");
		fetchedShas.add(sha);
	}
	const res = runGit([...args, REMOTE, `+${sha}:${scratch}`]);
	if (tryGit(["cat-file", "-e", `${sha}^{commit}`]) !== null) return { sha };
	return /not our ref|couldn't find remote ref|no such remote ref|unadvertised object/i.test(res.err) ? { missing: true } : { error: true };
}

/** Look a tag or branch name up on REMOTE: { sha } | { missing } | { error }. */
function remoteRef(ref) {
	const out = tryGit(["ls-remote", REMOTE, `refs/tags/${ref}`, `refs/tags/${ref}^{}`, `refs/heads/${ref}`]);
	if (out === null) return { error: true };
	const refs = new Map(
		out
			.split("\n")
			.filter(Boolean)
			.map((line) => line.split("\t").reverse())
	);
	const sha = refs.get(`refs/tags/${ref}^{}`) ?? refs.get(`refs/tags/${ref}`) ?? refs.get(`refs/heads/${ref}`);
	return sha ? { sha } : { missing: true };
}

const resolvedRefs = new Map();
/**
 * Resolve a self-reference's `@ref` to a commit in this checkout:
 * { sha } when found, { missing } when the ref doesn't exist, { error } when
 * REMOTE couldn't be read. Tag and branch names are always read from REMOTE,
 * never from local tags (CI checks out one commit with no tags, and a local
 * v4 tag can be stale).
 */
function resolveSelfRef(ref) {
	if (resolvedRefs.has(ref)) return resolvedRefs.get(ref);
	let result;
	const remote = remoteRef(ref);
	if (!remote.sha) result = remote;
	else result = haveCommit(remote.sha).sha ? { sha: remote.sha } : { error: true };
	resolvedRefs.set(ref, result);
	return result;
}

/**
 * The `on.workflow_call.inputs` names in a reusable workflow's text, or null
 * when it has no `workflow_call:` trigger.
 */
function workflowInputsIn(text) {
	const lines = text.split("\n");
	const indentOf = (line) => line.match(/^(\s*)/)[1].length;
	const meaningful = (line) => line.trim() !== "" && !line.trim().startsWith("#");
	const start = lines.findIndex((line) => /^\s*workflow_call:\s*(?:#.*)?$/.test(line));
	if (start === -1) return null;
	const names = new Set();
	const callIndent = indentOf(lines[start]);
	let keyIndent = -1;
	for (let i = start + 1; i < lines.length; i++) {
		if (!meaningful(lines[i])) continue;
		const indent = indentOf(lines[i]);
		if (indent <= callIndent) break;
		if (keyIndent === -1) keyIndent = indent;
		if (indent !== keyIndent || !/^\s*inputs:\s*(?:#.*)?$/.test(lines[i])) continue;
		let nameIndent = -1;
		for (let j = i + 1; j < lines.length; j++) {
			if (!meaningful(lines[j])) continue;
			const inner = indentOf(lines[j]);
			if (inner <= indent) break;
			if (nameIndent === -1) nameIndent = inner;
			const m = lines[j].match(/^\s*([a-zA-Z0-9_-]+)\s*:/);
			if (m && inner === nameIndent) names.add(m[1]);
		}
		break;
	}
	return names;
}

/** The input names the referenced action or reusable workflow declares at `commit` (empty if it can't be read). */
function inputsAt(commit, self) {
	if (self.kind === "action") return declaredInputsIn(actionTextAt(commit, self) ?? "");
	return workflowInputsIn(tryGit(["show", `${commit}:${self.path}`]) ?? "") ?? new Set();
}

/** The referenced action's action.yml text at `commit`, or null. */
function actionTextAt(commit, self) {
	for (const name of ["action.yml", "action.yaml"]) {
		const text = tryGit(["show", `${commit}:${self.path}/${name}`]);
		if (text !== null) return text;
	}
	return null;
}

/** Does `commit` hold the referenced action (action.yml / action.yaml) or workflow file? */
function commitHas(commit, self) {
	if (self.kind === "workflow") {
		// GitHub only calls a workflow that has a workflow_call trigger at that ref.
		const text = tryGit(["show", `${commit}:${self.path}`]);
		return text !== null && isReusable(text);
	}
	return [`${self.path}/action.yml`, `${self.path}/action.yaml`].some((p) => tryGit(["cat-file", "-e", `${commit}:${p}`]) !== null);
}

/** Whether a workflow's text has a workflow_call trigger, in any `on:` form. */
function isReusable(text) {
	return triggersIn(text).has("workflow_call");
}

/** Whether the working tree has `self` (a workflow only counts if it's reusable). */
function treeHas(self) {
	if (self.kind === "action")
		return existsSync(join(REPO_ROOT, self.path, "action.yml")) || existsSync(join(REPO_ROOT, self.path, "action.yaml"));
	const abs = join(REPO_ROOT, self.path);
	return existsSync(abs) && isReusable(readFileSync(abs, "utf8"));
}

// ---- main ------------------------------------------------------------------

const findings = [];
const warnings = [];
const fetchFailed = new Set();
const files = listYamlFiles();
const remoteCache = new Map();

/** The trigger names in a workflow's top-level `on:` (inline, list or block form). */
function triggersIn(text) {
	const lines = text.split("\n");
	const start = lines.findIndex((line) => /^["']?on["']?:/.test(line));
	if (start === -1) return new Set();
	const inline = lines[start]
		.replace(/^["']?on["']?:/, "")
		.replace(/#.*$/, "")
		.trim();
	if (inline)
		return new Set(
			inline
				.replace(/^\[|\]$/g, "")
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean)
		);
	const names = new Set();
	let keyIndent = -1;
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim() === "" || line.trim().startsWith("#")) continue;
		const indent = line.match(/^(\s*)/)[1].length;
		if (indent === 0) break;
		if (keyIndent === -1) keyIndent = indent;
		// `push:` (block form) or `- push` (list form).
		const m = line.match(/^\s*([a-z_]+)\s*:/) ?? line.match(/^\s*-\s*([a-z_]+)\s*(?:#.*)?$/);
		if (m && indent === keyIndent) names.add(m[1]);
	}
	return names;
}

/**
 * Files this repo's own runs take from the pushed commit: every workflow
 * with a trigger other than workflow_call, and whatever they reach through
 * `./` (reusable workflows and actions), transitively. Only `uses: ...@v4`
 * lines in these files mix the pushed commit with the v4 tag. Every other
 * file is only ever loaded from a tag together with what it calls, so its
 * @v4 references are checked against the working tree, which becomes v4.
 */
const RUNS_FROM_COMMIT = new Set();
{
	const queue = files.filter((file) => {
		const rel = file.replace(REPO_ROOT + "/", "");
		return rel.startsWith(".github/workflows/") && [...triggersIn(readFileSync(file, "utf8"))].some((t) => t !== "workflow_call");
	});
	while (queue.length) {
		const file = queue.pop();
		const rel = file.replace(REPO_ROOT + "/", "");
		if (RUNS_FROM_COMMIT.has(rel)) continue;
		RUNS_FROM_COMMIT.add(rel);
		let blocks;
		try {
			blocks = extractUsesBlocks(file, false);
		} catch {
			continue;
		}
		for (const { uses } of blocks) {
			if (!uses.startsWith("./")) continue;
			const target = join(REPO_ROOT, uses.slice(2).replace(/\/+$/, ""));
			if (/\.ya?ml$/.test(target)) {
				if (existsSync(target)) queue.push(target);
			} else {
				for (const name of ["action.yml", "action.yaml"]) if (existsSync(join(target, name))) queue.push(join(target, name));
			}
		}
	}
}

/**
 * The release-PR opener: `workflow-next-release.yml` and
 * `workflow-hotfixes-release.yml` must run for anything to ship, so they can't
 * wait for a release to heal them. The files below, the `local-*` callers of
 * them, and everything those reach through `./`, are held to a stricter rule: a gap that is only a warning
 * elsewhere is an error here.
 */
const OPENER_ENTRY_POINTS = [".github/workflows/workflow-next-release.yml", ".github/workflows/workflow-hotfixes-release.yml"];

/** The files a `uses:` value leads to in the working tree through a `./` path. */
function filesReachedBy(uses) {
	if (!uses.startsWith("./")) return [];
	const target = join(REPO_ROOT, uses.slice(2).replace(/\/+$/, ""));
	if (/\.ya?ml$/.test(target)) return existsSync(target) ? [target] : [];
	return ["action.yml", "action.yaml"].map((name) => join(target, name)).filter((file) => existsSync(file));
}

const OPENER_PATH = new Set();
{
	const queue = [];
	for (const file of files) {
		const rel = file.replace(REPO_ROOT + "/", "");
		if (OPENER_ENTRY_POINTS.includes(rel)) {
			queue.push(file);
			continue;
		}
		if (!rel.startsWith(".github/workflows/local-")) continue;
		try {
			if (
				extractUsesBlocks(file, false).some(({ uses }) =>
					filesReachedBy(uses).some((f) => OPENER_ENTRY_POINTS.includes(f.replace(REPO_ROOT + "/", "")))
				)
			)
				queue.push(file);
		} catch {
			// A file that doesn't parse is reported by the main loop.
		}
	}
	while (queue.length) {
		const file = queue.pop();
		const rel = file.replace(REPO_ROOT + "/", "");
		if (OPENER_PATH.has(rel)) continue;
		OPENER_PATH.add(rel);
		let blocks;
		try {
			blocks = extractUsesBlocks(file, false);
		} catch {
			continue;
		}
		for (const { uses } of blocks) queue.push(...filesReachedBy(uses));
	}
}

const OWN_RUN_NOTE = `this repo's own run fails at job setup until a release moves ${RELEASE_TAG}; once ${RELEASE_TAG} is on the release commit, re-run the failed jobs. See ${NOTE_PATH}`;
const OPENER_NOTE = `the release-PR opener can't wait for a release to heal it: ship the new action/input in an earlier release first, then reference it. See ${NOTE_PATH}`;
/** A reference to something the release tag doesn't have yet: a warning, but an error on the release-PR opener path. */
function releaseGap(rel, kind, line, message) {
	const opener = OPENER_PATH.has(rel);
	(opener ? findings : warnings).push({ kind, file: rel, line, message: `${message}; ${opener ? OPENER_NOTE : OWN_RUN_NOTE}` });
}

// Templates under examples/ are copied into consumers, so they get the
// sha-pin check (and only that one).
function listExampleFiles(dir) {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) return listExampleFiles(full);
		return /\.ya?ml$/.test(entry.name) ? [full] : [];
	});
}
for (const file of listExampleFiles(join(REPO_ROOT, "examples"))) {
	const rel = file.replace(REPO_ROOT + "/", "");
	let blocks;
	try {
		blocks = extractUsesBlocks(file, false);
	} catch {
		continue;
	}
	for (const block of blocks) {
		const ref = resolveRef(block.uses);
		if (pinnedSelfRef(block.uses, ref) !== null) {
			findings.push({
				kind: "sha-pin",
				file: rel,
				line: block.line,
				message: `\`uses: ${block.uses}\` — CLDMV/.github references are always @${RELEASE_TAG}; never pin a SHA, branch or other tag. See ${NOTE_PATH}`
			});
		}
	}
}

for (const file of files) {
	// Let a pending SIGINT/SIGTERM handler run.
	await new Promise((done) => setImmediate(done));
	const rel = file.replace(REPO_ROOT + "/", "");
	let blocks;
	try {
		blocks = extractUsesBlocks(file);
	} catch (e) {
		findings.push({ kind: "parse", file: rel, line: 0, message: `Failed to parse: ${e.message}` });
		continue;
	}
	for (const block of blocks) {
		const ref = resolveRef(block.uses, file);
		// CLDMV/.github references are always @v4 (or ./ from a local-* workflow).
		// Any other ref, a commit SHA, a branch or another tag, is an error.
		if (pinnedSelfRef(block.uses, ref) !== null) {
			findings.push({
				kind: "sha-pin",
				file: rel,
				line: block.line,
				message: `\`uses: ${block.uses}\` — CLDMV/.github references are always @${RELEASE_TAG} (or ./ from a local-* workflow); never pin a SHA, branch or other tag. See ${NOTE_PATH}`
			});
		}
		if (!ref) continue;

		// Self-reference: the path must exist at the ref it names. Needs a
		// git checkout to read other commits; skipped (with a notice) without.
		// A path the working tree doesn't have either is a typo, not a ref
		// question: missing-action covers actions; workflows get missing-workflow.
		const inTree = ref.self && (ref.self.kind === "action" ? existsSync(ref.local) : treeHas(ref.self));
		if (ref.self && !inTree && ref.self.kind === "workflow") {
			findings.push({
				kind: "missing-workflow",
				file: rel,
				line: block.line,
				message: `\`uses: ${block.uses}\` references ${existsSync(join(REPO_ROOT, ref.self.path)) ? "a workflow with no workflow_call trigger" : "a reusable workflow that doesn't exist"} at ${ref.self.path}`
			});
		}
		// Relative reusable workflow: it runs from the working tree, so its
		// inputs are checked there.
		if (ref.localWorkflow) {
			const abs = join(REPO_ROOT, ref.localWorkflow);
			if (!existsSync(abs) || !isReusable(readFileSync(abs, "utf8"))) {
				findings.push({
					kind: "missing-workflow",
					file: rel,
					line: block.line,
					message: `\`uses: ${block.uses}\` references ${existsSync(abs) ? "a workflow with no workflow_call trigger" : "a reusable workflow that doesn't exist"} at ${ref.localWorkflow}`
				});
			} else {
				const declared = workflowInputsIn(readFileSync(abs, "utf8")) ?? new Set();
				for (const [name, inpLine] of Object.entries(block.inputs)) {
					if (!declared.has(name)) {
						findings.push({
							kind: "invalid-input",
							file: rel,
							line: inpLine,
							message: `\`${name}:\` passed to \`uses: ${block.uses}\` but that reusable workflow only declares: ${[...declared].sort().join(", ") || "(no inputs)"}`
						});
					}
				}
			}
			continue;
		}

		// A @v4 reference in a file that only runs from a tag gets v4's copy
		// alongside its own: it's checked against the working tree (which
		// becomes v4), not against v4 itself.
		const fromCommit = RUNS_FROM_COMMIT.has(rel);
		if (ref.self && inTree && ref.self.kind === "workflow" && !fromCommit && ref.self.ref === RELEASE_TAG) {
			const declared = workflowInputsIn(readFileSync(join(REPO_ROOT, ref.self.path), "utf8")) ?? new Set();
			for (const [name, inpLine] of Object.entries(block.inputs)) {
				if (!declared.has(name)) {
					findings.push({
						kind: "invalid-input",
						file: rel,
						line: inpLine,
						message: `\`${name}:\` passed to \`uses: ${block.uses}\` but that reusable workflow only declares: ${[...declared].sort().join(", ") || "(no inputs)"}`
					});
				}
			}
		}
		// A @v4 reference in a file this repo's own runs take from the pushed
		// commit is read against the v4 tag, which is the last release.
		if (ref.self && inTree && IN_GIT && fromCommit && ref.self.ref === RELEASE_TAG) {
			const { ref: at, path: target } = ref.self;
			const resolved = resolveSelfRef(at);
			if (resolved.error) {
				// One finding per ref, not per line: every @v4 line would fail the same way.
				if (!fetchFailed.has(at)) {
					fetchFailed.add(at);
					findings.push({
						kind: "fetch-failed",
						file: rel,
						line: block.line,
						message: `couldn't read ${at} from ${REMOTE}, so self-references at ${at} weren't checked. Re-run once it's reachable`
					});
				}
			} else if (resolved.missing) {
				findings.push({
					kind: "unknown-ref",
					file: rel,
					line: block.line,
					message: `\`uses: ${block.uses}\` names ${at}, which isn't a tag, branch or commit in ${SELF_REPO}`
				});
			} else if (!commitHas(resolved.sha, ref.self)) {
				releaseGap(rel, "not-on-release-tag", block.line, `\`uses: ${block.uses}\` — ${target} isn't on ${at} yet`);
			} else {
				// The v4 copy is what runs get. An input only the working tree
				// declares is ignored by an action (GitHub warns "Unexpected
				// input") and rejected by a reusable workflow ("Invalid input").
				const atRef = inputsAt(resolved.sha, ref.self);
				const workflow = ref.self.kind === "workflow";
				const inTreeInputs = workflow
					? (workflowInputsIn(readFileSync(join(REPO_ROOT, ref.self.path), "utf8")) ?? new Set())
					: declaredInputs(ref.local);
				const what = workflow ? "reusable workflow" : "action";
				for (const [name, inpLine] of Object.entries(block.inputs)) {
					if (atRef.has(name)) {
						// Still on v4 but dropped from the working tree: once a
						// release moves v4, GitHub rejects the call.
						if (workflow && !inTreeInputs.has(name)) {
							findings.push({
								kind: "invalid-input",
								file: rel,
								line: inpLine,
								message: `\`${name}:\` passed to \`uses: ${block.uses}\` is no longer an input of that reusable workflow here, so the call breaks once a release moves ${at}. Drop the input from the call or restore it in the reusable`
							});
						}
						continue;
					}
					if (!inTreeInputs.has(name)) {
						// Declared nowhere: a typo. Actions get invalid-input from the
						// working-tree check below.
						if (workflow) {
							findings.push({
								kind: "invalid-input",
								file: rel,
								line: inpLine,
								message: `\`${name}:\` passed to \`uses: ${block.uses}\` but the ${what} at ${at} only declares: ${[...atRef].sort().join(", ") || "(no inputs)"}`
							});
						}
						continue;
					}
					// The working tree declares it, v4's copy doesn't.
					releaseGap(
						rel,
						workflow ? "input-not-at-ref" : "input-not-on-ref",
						inpLine,
						workflow
							? `\`${name}:\` passed to \`uses: ${block.uses}\` isn't an input of the ${what} at ${at}, so GitHub rejects the call ("Invalid input")`
							: `\`${name}:\` passed to \`uses: ${block.uses}\` isn't declared by ${at}'s copy of the ${what}, so it is ignored`
					);
				}
			}
		}

		// Local action: validate inputs against declared
		if (ref.local) {
			const declared = declaredInputs(ref.local);
			if (declared === null) {
				findings.push({
					kind: "missing-action",
					file: rel,
					line: block.line,
					message: `\`uses: ${block.uses}\` references a local action.yml that doesn't exist at ${ref.local.replace(REPO_ROOT + "/", "")}`
				});
				continue;
			}
			for (const [name, inpLine] of Object.entries(block.inputs)) {
				if (!declared.has(name)) {
					findings.push({
						kind: "invalid-input",
						file: rel,
						line: inpLine,
						message: `\`${name}:\` passed to \`uses: ${block.uses}\` but that action only declares: ${[...declared].sort().join(", ") || "(no inputs)"}`
					});
				}
			}
		}

		// Remote action: verify tag exists (cached per owner/repo@version)
		if (ref.remote) {
			const key = `${ref.remote.owner}/${ref.remote.repo}@${ref.remote.version}`;
			if (!remoteCache.has(key)) {
				remoteCache.set(key, remoteTagExists(ref.remote.owner, ref.remote.repo, ref.remote.version));
			}
			if (!remoteCache.get(key)) {
				findings.push({
					kind: "bad-remote-version",
					file: rel,
					line: block.line,
					message: `\`uses: ${block.uses}\` — version not found on GitHub. Check https://github.com/${ref.remote.owner}/${ref.remote.repo}/tags`
				});
			}
		}
	}
}

// Let a SIGINT/SIGTERM that arrived during the last file run its handler.
await new Promise((done) => setImmediate(done));

for (const f of flowWith) {
	findings.push({
		kind: "parse",
		file: f.file.replace(REPO_ROOT + "/", ""),
		line: f.line,
		message: `\`with:\` for \`uses: ${f.uses}\` is a flow mapping ({ ... }), which this validator can't read. Write it as a block`
	});
}

// ---- report ----------------------------------------------------------------

const summary = process.env.GITHUB_STEP_SUMMARY;
const writeSum = (s) => summary && appendFileSync(summary, s + "\n");

if (!IN_GIT) {
	console.log(`ℹ️ validate-action-refs — not a git checkout, so ${SELF_REPO} self-references weren't checked against their refs`);
	writeSum(`ℹ️ Not a git checkout: ${SELF_REPO} self-references weren't checked against their refs.`);
}

if (warnings.length) {
	console.warn(`⚠️ validate-action-refs — ${warnings.length} warning(s):`);
	writeSum(`### ⚠️ Action-ref validator — ${warnings.length} warning(s)`);
	writeSum("");
	for (const w of warnings) {
		console.warn(`  ${w.file} L${w.line}  [${w.kind}]  ${w.message}`);
		console.warn(`::warning file=${w.file},line=${w.line}::[${w.kind}] ${w.message}`);
		writeSum(`- \`${w.file}\` L${w.line} **[${w.kind}]** ${w.message}`);
	}
	writeSum("");
}

if (findings.length === 0) {
	console.log("✅ validate-action-refs — no findings");
	writeSum("### ✅ Action-ref validator — no findings");
	process.exit(0);
}

console.error(`❌ validate-action-refs — ${findings.length} finding(s):`);
writeSum(`### ❌ Action-ref validator — ${findings.length} finding(s)`);
writeSum("");
const byFile = new Map();
for (const f of findings) {
	if (!byFile.has(f.file)) byFile.set(f.file, []);
	byFile.get(f.file).push(f);
}
for (const [file, fs] of byFile) {
	console.error(`\n${file}:`);
	writeSum(`**\`${file}\`**`);
	writeSum("");
	for (const f of fs) {
		console.error(`  L${f.line}  [${f.kind}]  ${f.message}`);
		console.error(`::error file=${file},line=${f.line}::[${f.kind}] ${f.message}`);
		writeSum(`- L${f.line} **[${f.kind}]** ${f.message}`);
	}
	writeSum("");
}
process.exit(1);
