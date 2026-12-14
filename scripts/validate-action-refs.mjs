#!/usr/bin/env node
/**
 * @fileoverview Validator for GitHub Actions workflow / action references.
 *
 * Catches two classes of bug that `actionlint` and pure YAML parsing miss:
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
 *    the path too, so it's switched back to `@v4`. See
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

import { readFileSync, existsSync, appendFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { execSync, execFileSync } from "node:child_process";

const REPO_ROOT = process.env.VALIDATE_ACTION_REFS_ROOT
	? resolve(process.env.VALIDATE_ACTION_REFS_ROOT)
	: resolve(import.meta.dirname, "..");
const SELF_REPO = "CLDMV/.github"; // self-references resolve to local paths
const PIN_NOTE = "docs/conventions/new-internal-actions.md";
// The rolling major tag consumers use, e.g. v4 for 4.x.
const RELEASE_TAG = `v${String(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version).split(".")[0]}`;

// ---- helpers ---------------------------------------------------------------

/** List every workflow + action.yml file in the repo. */
function listYamlFiles() {
	const out = execFileSync("find", [`${REPO_ROOT}/.github/workflows`, `${REPO_ROOT}/.github/actions`, "-name", "*.yml", "-type", "f"], {
		encoding: "utf8"
	});
	return out.trim().split("\n").filter(Boolean);
}

/**
 * Crude YAML parser tailored to our needs: extracts every `uses:` reference
 * plus the `with:` inputs that follow at the deeper indent level, until a
 * sibling/parent key appears.
 *
 * Returns array of: { file, line, uses, inputs: { name: line } }
 */
function extractUsesBlocks(file) {
	const lines = readFileSync(file, "utf8").split("\n");
	const blocks = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const m = line.match(/^(\s*)(?:-\s+)?uses:\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/);
		if (!m) continue;
		const indent = m[1].length + (line.includes("- ") ? 2 : 0);
		const uses = m[2];
		const inputs = {};
		// Look ahead for a `with:` block at the same indent as the `- uses:`
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j];
			if (next.trim() === "" || next.trim().startsWith("#")) continue;
			const nextIndent = next.match(/^(\s*)/)[1].length;
			if (nextIndent < indent) break;
			if (nextIndent === indent && next.trim().startsWith("- ")) break;
			const wm = next.match(/^(\s*)with:\s*$/);
			if (wm && wm[1].length === indent) {
				// parse inputs under with:
				const withIndent = wm[1].length;
				for (let k = j + 1; k < lines.length; k++) {
					const inp = lines[k];
					if (inp.trim() === "" || inp.trim().startsWith("#")) continue;
					const inpIndent = inp.match(/^(\s*)/)[1].length;
					if (inpIndent <= withIndent) break;
					const im = inp.match(/^(\s*)([a-zA-Z0-9_-]+)\s*:/);
					if (im && im[1].length === withIndent + 2) {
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
	if (selfMatch && selfMatch[1] === SELF_REPO) {
		return {
			local: join(REPO_ROOT, ".github", "actions", selfMatch[2], "action.yml"),
			self: { kind: "action", path: `.github/actions/${selfMatch[2].replace(/\/+$/, "")}`, ref: selfMatch[3] }
		};
	}
	// Self-repo workflow ref: CLDMV/.github/.github/workflows/foo.yml@v4 (workflow_call)
	const workflowMatch = uses.match(/^([\w-]+\/[\w.-]+)\/\.github\/workflows\/(.+)@(.+)$/);
	if (workflowMatch) {
		if (workflowMatch[1] === SELF_REPO) {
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
	const lines = readFileSync(actionYmlPath, "utf8").split("\n");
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
	try {
		// SHA pin (40-char hex): verify the commit is reachable via ls-remote.
		// `git ls-remote` by itself returns ALL refs; grep for the SHA.
		if (/^[0-9a-f]{40}$/i.test(version)) {
			const out = execSync(`git ls-remote 'https://github.com/${owner}/${repo}.git'`, { encoding: "utf8" });
			return out.toLowerCase().includes(version.toLowerCase());
		}
		const url = `https://github.com/${owner}/${repo}/releases/tag/${version}`;
		// Use curl: shorter than fetch + handles redirects; available everywhere
		const code = execSync(`curl -sSL -o /dev/null -w '%{http_code}' '${url}'`, { encoding: "utf8" }).trim();
		if (code === "200") return true;
		// Fall back: check if the tag exists in refs/tags via git ls-remote (more authoritative)
		const ls = execSync(`git ls-remote --tags 'https://github.com/${owner}/${repo}.git' 'refs/tags/${version}'`, {
			encoding: "utf8"
		}).trim();
		return ls.length > 0;
	} catch {
		return false;
	}
}

const SHA_RE = /^[0-9a-f]{40}$/i;
const gitQuiet = (args) =>
	execFileSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const tryGit = (args) => {
	try {
		return gitQuiet(args);
	} catch {
		return null;
	}
};

const IN_GIT = tryGit(["rev-parse", "--is-inside-work-tree"]) === "true";
const HAS_ORIGIN = IN_GIT && tryGit(["remote", "get-url", "origin"]) !== null;
const SELF_URL = `https://github.com/${SELF_REPO}.git`;

const resolvedRefs = new Map();
/** Look `ref` up in this checkout: a commit SHA, a tag, or an origin branch. */
function localCommit(ref) {
	if (SHA_RE.test(ref)) return tryGit(["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
	return (
		tryGit(["rev-parse", "-q", "--verify", `refs/tags/${ref}^{commit}`]) ??
		tryGit(["rev-parse", "-q", "--verify", `refs/remotes/origin/${ref}^{commit}`])
	);
}
/** Fetch `ref` from `remote` (a remote name or URL) at depth 1, into the refs localCommit reads. */
function fetchRef(remote, ref) {
	if (SHA_RE.test(ref)) {
		tryGit(["fetch", "-q", "--no-tags", "--depth=1", remote, ref]);
		return;
	}
	if (tryGit(["fetch", "-q", "--no-tags", "--force", "--depth=1", remote, `+refs/tags/${ref}:refs/tags/${ref}`]) === null) {
		tryGit(["fetch", "-q", "--no-tags", "--force", "--depth=1", remote, `+refs/heads/${ref}:refs/remotes/origin/${ref}`]);
	}
}
/**
 * Resolve a self-reference's `@ref` to a commit in this checkout. With an
 * origin remote it fetches first (CI checks out one commit with no tags, and
 * a local v4 tag can be stale). Without one it uses what's local and only
 * fetches from GitHub when the ref isn't there. Returns the commit SHA, or
 * null when the ref doesn't exist.
 */
function resolveSelfRef(ref) {
	if (resolvedRefs.has(ref)) return resolvedRefs.get(ref);
	let sha;
	if (HAS_ORIGIN) {
		fetchRef("origin", ref);
		sha = localCommit(ref);
	} else {
		sha = localCommit(ref);
		if (!sha) {
			fetchRef(SELF_URL, ref);
			sha = localCommit(ref);
		}
	}
	resolvedRefs.set(ref, sha);
	return sha;
}

/** Does `commit` hold the referenced action (action.yml / action.yaml) or workflow file? */
function commitHas(commit, self) {
	const candidates = self.kind === "action" ? [`${self.path}/action.yml`, `${self.path}/action.yaml`] : [self.path];
	return candidates.some((p) => tryGit(["cat-file", "-e", `${commit}:${p}`]) !== null);
}

// ---- main ------------------------------------------------------------------

const findings = [];
const warnings = [];
const files = listYamlFiles();
const remoteCache = new Map();

for (const file of files) {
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
		if (ref.self && IN_GIT) {
			const { ref: at, path: target } = ref.self;
			const commit = resolveSelfRef(at);
			if (!commit) {
				findings.push({
					kind: "unknown-ref",
					file: rel,
					line: block.line,
					message: `\`uses: ${block.uses}\` names ${at}, which isn't a tag, branch or commit in ${SELF_REPO}`
				});
			} else if (!commitHas(commit, ref.self)) {
				const pinned = SHA_RE.test(at);
				findings.push({
					kind: pinned ? "not-at-pinned-ref" : "not-on-release-tag",
					file: rel,
					line: block.line,
					message: pinned
						? `\`uses: ${block.uses}\` — ${target} isn't in commit ${at.slice(0, 12)}. Pin a commit that has it. See ${PIN_NOTE}`
						: `\`uses: ${block.uses}\` — ${target} isn't on ${at} yet, so this repo's own runs fail at job setup until a release moves ${at}. Pin it to a next commit SHA that has it, and switch back to @${at} after the release. See ${PIN_NOTE}`
				});
			} else if (SHA_RE.test(at)) {
				const release = resolveSelfRef(RELEASE_TAG);
				if (release && commitHas(release, ref.self)) {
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
