#!/usr/bin/env node
/**
 * @fileoverview Installs the committed pre-commit hook into `.git/hooks/pre-commit`.
 *
 * Wire it into package.json so it runs on `npm install`. Use the guarded form
 * below — NOT a bare `node .githooks/install.mjs`: `prepare` also runs on
 * `npm pack` / `npm publish` against the packed tree, where `.githooks/` is
 * excluded from `files`, so a bare invocation fails module resolution and
 * aborts the publish before the guards below can run.
 *   "scripts": { "prepare": "node -e \"import('./.githooks/install.mjs').catch(()=>{})\"" }
 * Copy this file + `pre-commit` (from CLDMV/.github examples/git-hooks/) into
 * the repo's `.githooks/` directory.
 *
 * Why copy into `.git/hooks` rather than set `core.hooksPath`: a per-repo
 * `core.hooksPath` SHADOWS a global `core.hooksPath` dispatcher, silently
 * disabling any global commit policy (no-coauthor / no-unsigned-push) for that
 * repo. A global dispatcher instead CHAINS to `.git/hooks/<name>`, so installing
 * here composes with global policy instead of replacing it.
 *
 * Guards (each exits 0 — install is best-effort, never fails a build):
 *   - CI:                nothing commits on CI, skip.
 *   - inside node_modules: this package installed as a dependency, skip.
 *   - not a git checkout: tarball / export, or git isn't available, skip.
 *   - checkout of another repo: this folder sits inside a different repo's
 *     tree (an extracted tarball, say), skip rather than touch that repo.
 *
 * The hook goes into the common git dir (`git rev-parse --git-common-dir`),
 * so it also works when `.git` is a worktree pointer file: every worktree of
 * the repo shares that one hooks folder.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, copyFileSync, chmodSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

if (process.env.CI) process.exit(0);
if (repoRoot.split(sep).includes("node_modules")) process.exit(0);

/**
 * Runs a git command in the repo root and returns its trimmed stdout, or null
 * when git isn't installed or the folder isn't a git checkout.
 * @param {string[]} args
 * @returns {string | null}
 */
function git(args) {
	try {
		return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return null;
	}
}

const topLevel = git(["rev-parse", "--show-toplevel"]);
if (!topLevel || realpathSync(topLevel) !== realpathSync(repoRoot)) process.exit(0);

const commonDir = git(["rev-parse", "--git-common-dir"]);
if (!commonDir) process.exit(0);

const hooksDir = join(resolve(repoRoot, commonDir), "hooks");
mkdirSync(hooksDir, { recursive: true });

const dest = join(hooksDir, "pre-commit");
copyFileSync(join(here, "pre-commit"), dest);
try {
	chmodSync(dest, 0o755);
} catch {
	/* Windows has no executable bit — ignore. */
}
console.log(`✓ installed ${dest} (CLDMV lint/format gate)`);
