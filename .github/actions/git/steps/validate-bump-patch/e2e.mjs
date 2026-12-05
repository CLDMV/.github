/**
 * @fileoverview End-to-end round trip for the release bump: prepare a bump
 * patch in a temp repo (explicit cwd), run the validate-bump-patch action on
 * it, then run the api/commit action against the validated file list with
 * GitHub's HTTP boundary stubbed — the tree items the commit publishes must
 * be exactly the paths the patch carried.
 * @module @cldmv/.github.git.steps.validate-bump-patch.e2e
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const W = fs.mkdtempSync(path.join(os.tmpdir(), "bump-e2e-"));
const repo = path.join(W, "repo");
const git = (args, opts = {}) => execFileSync("git", args, { cwd: repo, ...opts }).toString();
const gitOut = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).toString();

fs.mkdirSync(repo);
execFileSync("git", ["init", "-q"], { cwd: repo });
git(["config", "user.email", "t@example.com"]);
git(["config", "user.name", "t"]);
git(["config", "commit.gpgsign", "false"]);
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "@cldmv/x", version: "1.0.0" }, null, "\t") + "\n");
fs.writeFileSync(
	path.join(repo, "package-lock.json"),
	JSON.stringify(
		{ name: "@cldmv/x", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "@cldmv/x", version: "1.0.0" } } },
		null,
		"\t"
	) + "\n"
);
fs.mkdirSync(path.join(repo, "types", "src"), { recursive: true });
fs.writeFileSync(path.join(repo, "types", "src", "index.d.mts"), "export declare const x: string;\n");
git(["add", "-A"]);
git(["commit", "-q", "-m", "base"]);

// ── prepare: bump the version and stage everything, the way job A does ──────
const NEW = "1.1.0";
const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
pkg.version = NEW;
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, "\t") + "\n");
const lock = JSON.parse(fs.readFileSync(path.join(repo, "package-lock.json"), "utf8"));
lock.version = NEW;
lock.packages[""].version = NEW;
fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify(lock, null, "\t") + "\n");
fs.writeFileSync(path.join(repo, "types", "src", "index.d.mts"), "export declare const x: number;\n");
git(["add", "-A"]);
const patchPath = path.join(W, "bump.patch");
fs.writeFileSync(patchPath, gitOut(["diff", "--binary", "--cached", "HEAD"]));
git(["reset", "-q", "--hard", "HEAD"]);

// ── validate (the real action, subprocess, INPUT_* env like the runner) ─────
const ACTION_DIR = path.dirname(new URL(import.meta.url).pathname);
const ghOut = path.join(W, "gh-output");
fs.writeFileSync(ghOut, "");
const validateEnv = {
	...process.env,
	GITHUB_OUTPUT: ghOut,
	"INPUT_PATCH-PATH": patchPath,
	"INPUT_EXPECTED-VERSION": NEW
};
execFileSync("node", [path.join(ACTION_DIR, "action.mjs")], { cwd: repo, env: validateEnv, encoding: "utf8" });
const outputs = Object.fromEntries(
	fs
		.readFileSync(ghOut, "utf8")
		.split("\n")
		.filter((l) => l.includes("="))
		.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
);
const validatedPaths = JSON.parse(outputs.paths);
assert.deepEqual(
	validatedPaths.sort(),
	["package-lock.json", "package.json", "types/src/index.d.mts"].sort(),
	"the validator approves exactly the paths the patch carries"
);
console.log("✅ the validator approves exactly the patch's paths");

// ── publish: api/commit with the HTTP boundary stubbed ──────────────────────
// The applied tree (the patch must be applied first — the publish job does it
// inside validate-bump-patch; here the apply happened in the repo's working
// tree via the validator… the validator applies to ITS cwd, which is `repo`).
// Re-stage through the validator's apply path for the commit's own reads.
const applied = gitOut(["status", "--porcelain"]);
assert.ok(/^ ?M package\.json$/m.test(applied), "the working tree carries the bump");
assert.ok(/^ ?M types\/src\/index\.d\.mts$/m.test(applied), "the working tree carries the types change");

const treeSha = "treesha0000000000000000000000000000000000";
const commitSha = "commitsha000000000000000000000000000000";
const baseSha = gitOut(["rev-parse", "HEAD"]).trim();
const callsFile = path.join(W, "calls.json");
fs.writeFileSync(
	path.join(W, "fetch-stub.mjs"),
	`
import fs from "node:fs";
const calls = [];
const json = (body) => ({ ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify(body), json: async () => body });
globalThis.fetch = async (url, opts = {}) => {
	const u = String(url);
	calls.push({ url: u.replace("https://api.github.com", ""), method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
	if (u.endsWith("/git/blobs")) return json({ sha: "blob" + u.slice(-8) });
	if (u.endsWith("/git/trees")) return json({ sha: ${JSON.stringify(treeSha)} });
	if (u.endsWith("/git/commits")) return json({ sha: ${JSON.stringify(commitSha)}, verification: { verified: true, reason: "valid" } });
	if (u.includes("/git/refs/heads/")) return json({ ref: "refs/heads/next", object: { sha: ${JSON.stringify(commitSha)} } });
	throw new Error("unexpected " + u);
};
process.on("exit", () => fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls)));
`
);
const commitEnv = {
	...process.env,
	GITHUB_REPOSITORY: "o/r",
	GITHUB_REF_NAME: "next",
	GITHUB_OUTPUT: ghOut,
	"INPUT_COMMIT-MESSAGE": `chore: bump version to ${NEW}`,
	"INPUT_GITHUB-TOKEN": "tok",
	"INPUT_PATHS": JSON.stringify(validatedPaths)
};
execFileSync("node", ["--import", path.join(W, "fetch-stub.mjs"), path.join(ACTION_DIR, "../../../github/api/commit/action.mjs")], {
	cwd: repo,
	env: commitEnv,
	encoding: "utf8"
});
const apiCalls = JSON.parse(fs.readFileSync(callsFile, "utf8"));

const treeCall = apiCalls.find((c) => c.url.endsWith("/git/trees"));
assert.ok(treeCall, "the commit created a tree via the API");
const treePaths = treeCall.body.tree.map((t) => t.path).sort();
assert.deepEqual(
	treePaths,
	["package-lock.json", "package.json", "types/src/index.d.mts"].sort(),
	"the API tree carries exactly the validated paths — nothing else from the working tree"
);
const refCall = apiCalls.find((c) => c.method === "PATCH" && c.url.includes("/git/refs/heads/next"));
assert.ok(refCall && refCall.body.sha === commitSha, "the branch ref moved to the new commit");
assert.ok(
	!apiCalls.some((c) => Array.isArray(c.body?.tree) && c.body.tree.some((t) => !validatedPaths.includes(t.path))),
	"no tree item falls outside the validated list"
);
console.log("✅ the API commit publishes exactly the validated file list");

// ── V2: an empty patch is a no-op (the refresh path) ────────────────────────
// Reset the tree to the bumped state (the bump already landed on the branch)
// and hand the validator an empty patch: it must approve with paths=[] and
// not apply anything. A version mismatch (branch NOT carrying the bump)
// must fail clearly.
git(["reset", "-q", "--hard", "HEAD"]);
// put the bumped state back and commit it, so the branch carries the bump
// (the refresh case: the bump is already on the branch)
const pkgBumped = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
pkgBumped.version = NEW;
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkgBumped, null, "\t") + "\n");
const lockBumped = JSON.parse(fs.readFileSync(path.join(repo, "package-lock.json"), "utf8"));
lockBumped.version = NEW;
lockBumped.packages[""].version = NEW;
fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify(lockBumped, null, "\t") + "\n");
fs.writeFileSync(path.join(repo, "types", "src", "index.d.mts"), "export declare const x: number;\n");
git(["add", "-A"]);
git(["commit", "-q", "-m", "chore: bump version to 1.1.0"]);
const emptyPatch = path.join(W, "empty.patch");
fs.writeFileSync(emptyPatch, "");
const ghOut2 = path.join(W, "gh-output2");
fs.writeFileSync(ghOut2, "");
execFileSync("node", [path.join(ACTION_DIR, "action.mjs")], {
	cwd: repo,
	env: { ...process.env, GITHUB_OUTPUT: ghOut2, "INPUT_PATCH-PATH": emptyPatch, "INPUT_EXPECTED-VERSION": NEW },
	encoding: "utf8"
});
const outputs2 = Object.fromEntries(
	fs
		.readFileSync(ghOut2, "utf8")
		.split("\n")
		.filter((l) => l.includes("="))
		.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
);
assert.equal(outputs2.paths, "[]", "the empty patch validates as a no-op with paths=[]");
assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }), "", "nothing was applied");
console.log("✅ an empty patch is a no-op when the branch carries the bump");

const wrong = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
wrong.version = "9.9.9";
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(wrong, null, "\t") + "\n");
let refused = "";
try {
	execFileSync("node", [path.join(ACTION_DIR, "action.mjs")], {
		cwd: repo,
		env: { ...process.env, GITHUB_OUTPUT: path.join(W, "gh3"), "INPUT_PATCH-PATH": emptyPatch, "INPUT_EXPECTED-VERSION": NEW },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"]
	});
} catch (e) {
	refused = String(e.stderr || "");
}
assert.ok(
	/the branch carries no bump and the patch is empty/.test(refused),
	`the empty-patch version mismatch fails clearly: ${refused.trim()}`
);
console.log("✅ an empty patch with a mismatched branch version fails clearly");

console.log(`\nRound trip passed, base ${baseSha.slice(0, 7)}`);
fs.rmSync(W, { recursive: true, force: true });
