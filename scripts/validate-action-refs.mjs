#!/usr/bin/env node
/**
 * @fileoverview Validator for GitHub Actions workflow / action references.
 *
 * Catches three classes of bug that `actionlint` and pure YAML parsing miss:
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
 *    `@v4` fails at job setup until a release moves v4 (#705). A commit-SHA
 *    pin is checked the same way, and gets a warning once the v4 tag has
 *    the path too, so it's switched back to `@v4`. Refs are read from
 *    CLDMV/.github (origin when that's what origin is, else GitHub) into a
 *    scratch ref namespace that's deleted at the end of the run, Ctrl-C
 *    included; local tags and branches are never moved, and fetches
 *    are depth 1 only in a clone that's shallow already. See
 *    docs/conventions/new-internal-actions.md.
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

import { readFileSync, existsSync, appendFileSync, writeFileSync } from "node:fs";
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
const PIN_NOTE = "docs/conventions/new-internal-actions.md";
// The rolling major tag consumers use, e.g. v4 for 4.x.
const RELEASE_TAG = `v${String(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version).split(".")[0]}`;

// ---- helpers ---------------------------------------------------------------

/**
 * Run a child process: { ok, out, err }. Ctrl-C and SIGTERM reach the whole
 * process group, so a child killed by one ends the run right away with the
 * signal's exit code (the exit handler still drops the scratch refs), rather
 * than its failure being read as a finding.
 */
function runChild(cmd, args, opts = {}) {
	const res = spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...opts });
	if (res.signal === "SIGINT") process.exit(130);
	if (res.signal === "SIGTERM") process.exit(143);
	return { ok: res.status === 0, out: (res.stdout ?? "").trim(), err: res.stderr ?? "" };
}

/** List every workflow + action.yml file in the repo. */
function listYamlFiles() {
	const res = runChild("find", [`${REPO_ROOT}/.github/workflows`, `${REPO_ROOT}/.github/actions`, "-name", "*.yml", "-type", "f"]);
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
function extractUsesBlocks(file) {
	const lines = readFileSync(file, "utf8").split("\n");
	const blocks = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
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
				flowWith.push({ file, line: j + 1, uses });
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
	// Relative workflow_call: ./.github/workflows/foo.yml — skip (workflow, not action)
	if (uses.match(/^\.\/\.github\/workflows\/.+\.ya?ml$/)) {
		return null;
	}
	// Relative: ./.github/actions/foo
	if (uses.startsWith("./")) {
		return { local: join(REPO_ROOT, uses.replace(/^\.\//, ""), "action.yml") };
	}
	// Docker action: docker://...
	if (uses.startsWith("docker://")) return null;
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

const SHA_RE = /^[0-9a-f]{40}$/i;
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
const SHALLOW_BEFORE = SHALLOW_FILE && existsSync(SHALLOW_FILE) ? readFileSync(SHALLOW_FILE, "utf8") : null;
// Drop this run's scratch refs however the run ends (the fetched objects stay
// until the next gc), and restore .git/shallow. The refs are listed from git
// rather than remembered, so one a fetch wrote just before an interrupt goes too.
const dropScratchRefs = () => {
	if (!IN_GIT) return;
	for (const name of (tryGit(["for-each-ref", "--format=%(refname)", SCRATCH_NS]) ?? "").split("\n").filter(Boolean)) {
		tryGit(["update-ref", "-d", name]);
	}
	if (SHALLOW_BEFORE !== null && existsSync(SHALLOW_FILE) && readFileSync(SHALLOW_FILE, "utf8") !== SHALLOW_BEFORE) {
		writeFileSync(SHALLOW_FILE, SHALLOW_BEFORE);
	}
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
	if (SHALLOW) args.push("--depth=1");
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
	if (SHA_RE.test(ref)) {
		result = haveCommit(ref);
	} else {
		const remote = remoteRef(ref);
		if (!remote.sha) result = remote;
		else result = haveCommit(remote.sha).sha ? { sha: remote.sha } : { error: true };
	}
	resolvedRefs.set(ref, result);
	return result;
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
	const candidates = self.kind === "action" ? [`${self.path}/action.yml`, `${self.path}/action.yaml`] : [self.path];
	return candidates.some((p) => tryGit(["cat-file", "-e", `${commit}:${p}`]) !== null);
}

// ---- main ------------------------------------------------------------------

const findings = [];
const warnings = [];
const fetchFailed = new Set();
const files = listYamlFiles();
const remoteCache = new Map();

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
		if (!ref) continue;

		// Self-reference: the path must exist at the ref it names. Needs a
		// git checkout to read other commits; skipped (with a notice) without.
		// A path the working tree doesn't have either is a typo, not a pin
		// question: missing-action covers actions; workflows get missing-workflow.
		const inTree = ref.self && (ref.self.kind === "action" ? existsSync(ref.local) : existsSync(join(REPO_ROOT, ref.self.path)));
		if (ref.self && !inTree && ref.self.kind === "workflow") {
			findings.push({
				kind: "missing-workflow",
				file: rel,
				line: block.line,
				message: `\`uses: ${block.uses}\` references a reusable workflow that doesn't exist at ${ref.self.path}`
			});
		}
		if (ref.self && inTree && IN_GIT) {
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
				let kind = "not-at-ref";
				let message = `\`uses: ${block.uses}\` — ${target} isn't at ${at}`;
				if (SHA_RE.test(at)) {
					kind = "not-at-pinned-ref";
					message = `\`uses: ${block.uses}\` — ${target} isn't in commit ${at.slice(0, 12)}. Pin a commit that has it. See ${PIN_NOTE}`;
				} else if (at === RELEASE_TAG) {
					kind = "not-on-release-tag";
					message = `\`uses: ${block.uses}\` — ${target} isn't on ${at} yet, so this repo's own runs fail at job setup until a release moves ${at}. Pin it to a next commit SHA that has it, and switch back to @${at} after the release. See ${PIN_NOTE}`;
				}
				findings.push({ kind, file: rel, line: block.line, message });
			} else {
				// The ref's copy of an action is what this repo's own runs get,
				// so an input only the working-tree copy declares is ignored
				// there (GitHub warns "Unexpected input") until the release.
				if (ref.self.kind === "action") {
					const atRef = declaredInputsIn(actionTextAt(resolved.sha, ref.self) ?? "");
					for (const [name, inpLine] of Object.entries(block.inputs)) {
						if (!atRef.has(name) && existsSync(ref.local) && declaredInputs(ref.local).has(name)) {
							warnings.push({
								kind: "input-not-on-ref",
								file: rel,
								line: inpLine,
								message:
									at === RELEASE_TAG
										? `\`${name}:\` passed to \`uses: ${block.uses}\` isn't declared by ${at}'s copy of the action, so this repo's own runs ignore it until a release moves ${at}. Pin a commit that has it if those runs need it. See ${PIN_NOTE}`
										: `\`${name}:\` passed to \`uses: ${block.uses}\` isn't declared by the action at ${SHA_RE.test(at) ? at.slice(0, 12) : at}, so runs that use that copy ignore it. See ${PIN_NOTE}`
							});
						}
					}
				}
			}
			if (resolved.sha && SHA_RE.test(at) && commitHas(resolved.sha, ref.self)) {
				const release = resolveSelfRef(RELEASE_TAG);
				// Only once v4's copy also takes every input this step passes;
				// flipping earlier would drop an input from this repo's own runs.
				const releaseInputs =
					ref.self.kind === "action" && release.sha ? declaredInputsIn(actionTextAt(release.sha, ref.self) ?? "") : null;
				const inputsOnRelease = !releaseInputs || Object.keys(block.inputs).every((name) => releaseInputs.has(name));
				if (release.sha && commitHas(release.sha, ref.self) && inputsOnRelease) {
					warnings.push({
						kind: "pin-on-release-tag",
						file: rel,
						line: block.line,
						message: `\`uses: ${block.uses}\` — ${target} is on ${RELEASE_TAG} now, so switch this pin back to @${RELEASE_TAG}. See ${PIN_NOTE}`
					});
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
