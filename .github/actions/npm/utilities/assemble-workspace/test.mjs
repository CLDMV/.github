/**
 * @fileoverview Tests for assemble-workspace: the spec parsing / layout rules in
 * workspace.mjs, and an end-to-end run of action.mjs + post.mjs against local
 * file:// git remotes with stub `pnpm` / `corepack` binaries on PATH (no network).
 * Run: `node test.mjs`.
 * @module @cldmv/.github.npm.utilities.assemble-workspace.test
 */

import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	renameSync,
	rmSync,
	existsSync,
	lstatSync,
	realpathSync,
	chmodSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseRepoSpec, parseMembers, parseEnv, normalizeWorkspacePath, buildPlan, installArgs, DEFAULT_MEMBER_REF } from "./workspace.mjs";
import { repoUrl, gitAuthEnv } from "../../../common/common/core.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let failures = 0;
function check(name, condition, detail) {
	if (condition) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}
function eq(name, got, want) {
	const g = JSON.stringify(got);
	const w = JSON.stringify(want);
	if (g === w) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.log(`  ❌ ${name}\n     got:  ${g}\n     want: ${w}`);
	}
}
function throws(name, fn, pattern) {
	try {
		fn();
	} catch (error) {
		if (pattern.test(error.message)) {
			console.log(`  ✅ ${name}`);
			return;
		}
		failures++;
		console.log(`  ❌ ${name}\n     threw: ${error.message}\n     want:  ${pattern}`);
		return;
	}
	failures++;
	console.log(`  ❌ ${name}\n     did not throw`);
}

console.log("parseRepoSpec:");
eq("owner/repo, no ref", parseRepoSpec("CLDMV/electron"), { owner: "CLDMV", repo: "electron", ref: "" });
eq("owner/repo@ref", parseRepoSpec("CLDMV/rummage@feat/x"), { owner: "CLDMV", repo: "rummage", ref: "feat/x" });
eq("default ref applies when none given", parseRepoSpec("CLDMV/rummage", "dev").ref, "dev");
throws("rejects a bare name", () => parseRepoSpec("electron"), /owner\/repo/);
throws("rejects an empty ref", () => parseRepoSpec("CLDMV/x@"), /empty ref/);
throws("rejects a ref that reads as an option", () => parseRepoSpec("CLDMV/x@--upload-pack=x"), /invalid ref/);
throws("rejects a ref with ..", () => parseRepoSpec("CLDMV/x@a..b"), /invalid ref/);

console.log("normalizeWorkspacePath:");
eq("plain folder", normalizeWorkspacePath("claude-launcher", "p"), "claude-launcher");
eq("nested + trailing slash + ./", normalizeWorkspacePath("./stratax/stratax-ext-tasks/", "p"), "stratax/stratax-ext-tasks");
throws("rejects absolute", () => normalizeWorkspacePath("/etc", "p"), /relative/);
throws("rejects escaping ..", () => normalizeWorkspacePath("a/../../b", "p"), /inside/);
throws("rejects the umbrella root", () => normalizeWorkspacePath(".", "p"), /inside/);
throws("rejects .git", () => normalizeWorkspacePath("a/.git/hooks", "p"), /\.git/);
throws("rejects backslashes", () => normalizeWorkspacePath("a\\b", "p"), /forward slashes/);

console.log("parseMembers:");
eq(
	"defaults: ref dev, path = repo name; comments and blanks ignored",
	parseMembers("# rummage framework\nCLDMV/rummage\n\nCLDMV/stratax-ext-tasks@main stratax/stratax-ext-tasks  # pinned\n"),
	[
		{ owner: "CLDMV", repo: "rummage", ref: DEFAULT_MEMBER_REF, path: "rummage" },
		{ owner: "CLDMV", repo: "stratax-ext-tasks", ref: "main", path: "stratax/stratax-ext-tasks" }
	]
);
eq("empty input → no members", parseMembers(""), []);
throws("rejects three fields", () => parseMembers("CLDMV/a b c"), /more than two fields/);

console.log("parseEnv:");
eq("KEY=VALUE lines", parseEnv("ELECTRON_SKIP_BINARY_DOWNLOAD=1\n# c\nA=b=c"), { ELECTRON_SKIP_BINARY_DOWNLOAD: "1", A: "b=c" });
throws("rejects a line without =", () => parseEnv("NOPE"), /KEY=VALUE/);
throws("rejects a bad key", () => parseEnv("1X=y"), /KEY=VALUE/);

console.log("buildPlan:");
const base = { workspaceRepo: "CLDMV/electron", workspacePath: "", members: "CLDMV/rummage", callerRepo: "CLDMV/claude-launcher" };
eq("caller path defaults to the repo name", buildPlan(base).callerPath, "claude-launcher");
eq("umbrella ref defaults to its default branch", buildPlan(base).umbrella.ref, "");
eq("explicit caller path", buildPlan({ ...base, workspacePath: "apps/launcher" }).callerPath, "apps/launcher");
throws("member in another owner", () => buildPlan({ ...base, members: "other/rummage" }), /outside CLDMV/);
throws("umbrella in another owner", () => buildPlan({ ...base, workspaceRepo: "other/electron" }), /outside CLDMV/);
throws("umbrella is the caller", () => buildPlan({ ...base, workspaceRepo: "CLDMV/claude-launcher" }), /calling repo itself/);
throws("member is the caller", () => buildPlan({ ...base, members: "CLDMV/claude-launcher x" }), /the calling repo/);
throws("member listed twice", () => buildPlan({ ...base, members: "CLDMV/rummage\nCLDMV/rummage other" }), /twice/);
throws("member nested in the caller's folder", () => buildPlan({ ...base, members: "CLDMV/rummage claude-launcher/rummage" }), /overlaps/);
throws("caller nested in a member's folder", () => buildPlan({ ...base, workspacePath: "rummage/app" }), /overlaps/);
throws("two members on one folder", () => buildPlan({ ...base, members: "CLDMV/rummage shared\nCLDMV/other shared" }), /overlaps/);

console.log("git / pnpm arguments:");
eq("repo URL", repoUrl("https://github.com/", { owner: "CLDMV", repo: "rummage" }), "https://github.com/CLDMV/rummage.git");
eq("no token → no auth env", gitAuthEnv({}, "https://github.com", ""), {});
eq("file:// server → no auth env", gitAuthEnv({}, "file:///srv", "tok"), {});
eq(
	// An empty extraheader value resets git's header list (dropping any
	// header a checkout persisted), then the auth header is added: exactly
	// one Authorization header reaches the server.
	"token → an empty reset plus one env-config extraheader for the server",
	gitAuthEnv({}, "https://github.com", "tok"),
	{
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_0: "",
		GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok").toString("base64")}`
	}
);
eq(
	"an existing GIT_CONFIG_COUNT appends the pair at the next indexes",
	gitAuthEnv({ GIT_CONFIG_COUNT: "2" }, "https://github.com", "tok"),
	{
		GIT_CONFIG_COUNT: "4",
		GIT_CONFIG_KEY_2: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_2: "",
		GIT_CONFIG_KEY_3: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_3: `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok").toString("base64")}`
	}
);
eq("install is always frozen", installArgs(), ["install", "--frozen-lockfile"]);

// ── End to end ──────────────────────────────────────────────────────────────
const tmp = mkdtempSync(join(tmpdir(), "assemble-ws-"));
const gitEnv = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@x",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@x",
	GIT_CONFIG_NOSYSTEM: "1",
	HOME: tmp
};
const g = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" });
// `git config --get-all` exits 1 when the key has no values — the "gone"
// case — so read it tolerantly.
const getAll = (cwd, key) => {
	const res = spawnSync("git", ["config", "--get-all", key], { cwd, env: gitEnv, encoding: "utf8" });
	return res.status === 0 ? res.stdout.trim() : "";
};
// Same, reading a specific config file (`git config --file --get-all` also
// exits 1 when the key has no values — the "gone" case).
const getFileConfig = (file, key) => {
	const res = spawnSync("git", ["config", "--file", file, "--get-all", key], { env: gitEnv, encoding: "utf8" });
	return res.status === 0 ? res.stdout.trim() : "";
};

/** Create a repo at dir with files, committed on `branch`. */
function makeRepo(dir, files, branch = "master") {
	mkdirSync(dir, { recursive: true });
	g(dir, "init", "-q", "-b", branch);
	g(dir, "config", "commit.gpgsign", "false");
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), content);
	}
	g(dir, "add", "-A");
	g(dir, "commit", "-q", "-m", "init");
}

const server = join(tmp, "srv");
makeRepo(join(server, "CLDMV", "electron.git"), {
	"package.json": '{"name":"umbrella","private":true,"packageManager":"pnpm@10.32.1"}\n',
	"pnpm-workspace.yaml": "packages:\n  - rummage\n  - claude-launcher\n",
	"pnpm-lock.yaml": "lockfileVersion: '9.0'\n"
});
makeRepo(join(server, "CLDMV", "nolock.git"), { "package.json": "{}\n", "pnpm-workspace.yaml": "packages: []\n" });
makeRepo(join(server, "CLDMV", "rummage.git"), { "package.json": '{"name":"@cldmv/rummage","version":"0.0.0"}\n' }, "dev");

const bin = join(tmp, "bin");
mkdirSync(bin);
const pnpmLog = join(tmp, "pnpm.log");
writeFileSync(join(bin, "corepack"), "#!/bin/sh\nexit 0\n");
writeFileSync(
	join(bin, "pnpm"),
	// The 5th field counts the values left in the credentials file while the
	// install runs (must be 0). The file is only emptied when the sweep
	// followed the checkout's includeIf reference, and the stub reads it
	// directly — the file's path reaches the stub through the install env,
	// because a `git -C` read of the moved checkout no longer matches the
	// includeIf's gitdir condition.
	`#!/bin/sh\nn=$(git config --file "$CLDMV_TEST_CRED_FILE" --get-all 'http.https://example.com/.extraheader' 2>/dev/null | wc -l)\nprintf '%s|%s|%s|%s|%s\\n' "$(pwd -P)" "$*" "$ELECTRON_SKIP_BINARY_DOWNLOAD" "$CLDMV_SKIP_FROZEN_LOCKFILE" "$n" >> "${pnpmLog}"\nexit "\${PNPM_EXIT:-0}"\n`
);
chmodSync(join(bin, "corepack"), 0o755);
chmodSync(join(bin, "pnpm"), 0o755);

let run = 0;
/** Fresh caller checkout + runner dirs; runs action.mjs with the given inputs. */
function runAction(inputs, extraEnv = {}, opts = {}) {
	const dir = join(tmp, `run${++run}`);
	const workspace = join(dir, "work", "claude-launcher");
	const runnerTemp = join(dir, "_temp");
	mkdirSync(runnerTemp, { recursive: true });
	let gitDirHost = workspace; // where the caller's git config lives
	if (opts.worktree) {
		// A real git worktree: the checkout at the workspace path is a worktree
		// of a main repo under the runner temp dir, so its config lives in the
		// main repo's .git (the worktree gitdir's commondir). The main repo
		// stays on its own branch; the worktree takes feat/x.
		const mainRepo = join(runnerTemp, "main-repo");
		makeRepo(mainRepo, { "package.json": '{"name":"@cldmv/claude-launcher"}\n', "src/app.mjs": "export {};\n" }, "main");
		g(mainRepo, "branch", "feat/x", "main");
		g(mainRepo, "worktree", "add", workspace, "feat/x");
		gitDirHost = mainRepo;
	} else {
		makeRepo(workspace, { "package.json": '{"name":"@cldmv/claude-launcher"}\n', "src/app.mjs": "export {};\n" }, "feat/x");
	}
	if (opts.pointerFile) {
		// Submodule-style checkout: .git is a file pointing at a git dir with
		// its own config, under the runner temp dir.
		mkdirSync(join(runnerTemp, "modules"), { recursive: true });
		renameSync(join(workspace, ".git"), join(runnerTemp, "modules", "la"));
		writeFileSync(join(workspace, ".git"), `gitdir: ${join(runnerTemp, "modules", "la")}\n`);
	}
	if (opts.outsideConfig) {
		// A submodule-style checkout whose git dir sits OUTSIDE the runner temp
		// dir: the action must skip it with a warning, not edit it.
		mkdirSync(join(dir, "outside-git"), { recursive: true });
		renameSync(join(workspace, ".git"), join(dir, "outside-git", "la"));
		writeFileSync(join(workspace, ".git"), `gitdir: ${join(dir, "outside-git", "la")}\n`);
	}
	// Simulate what actions/checkout (persist-credentials, the default) leaves
	// in a checkout: an inline extraheader credential (older checkouts), plus
	// the v6 layout where the credential lives in a separate config file the
	// checkout's .git/config references with an includeIf line. Each key is
	// really multi-valued (two values via --add), for the multi-value clear.
	const credFile = join(runnerTemp, `git-credentials-${run}.config`);
	writeFileSync(credFile, "");
	const gitdir = g(workspace, "rev-parse", "--absolute-git-dir").toString().trim();
	g(workspace, "config", "http.https://example.com/.extraheader", "AUTHORIZATION: basic dGVzdA==");
	g(workspace, "config", "--add", "http.https://example.com/.extraheader", "AUTHORIZATION: basic dGVzdDQ=");
	g(workspace, "config", `includeIf.gitdir:${gitdir}.path`, credFile);
	g(workspace, "config", "--file", credFile, "http.https://example.com/.extraheader", "AUTHORIZATION: basic dGVzdDI=");
	g(workspace, "config", "--file", credFile, "--add", "http.https://example.com/.extraheader", "AUTHORIZATION: basic dGVzdDM=");
	const files = { GITHUB_STATE: join(dir, "state"), GITHUB_OUTPUT: join(dir, "output"), GITHUB_STEP_SUMMARY: join(dir, "summary") };
	for (const f of Object.values(files)) writeFileSync(f, "");
	const fullInputs = {
		...inputs,
		// The stub pnpm counts the credentials file's values during the
		// install (must be 0); it learns the path through the install env.
		"install-env": [inputs["install-env"], `CLDMV_TEST_CRED_FILE=${credFile}`].filter(Boolean).join("\n")
	};
	const env = {
		...gitEnv,
		...files,
		PATH: `${bin}:${process.env.PATH}`,
		GITHUB_WORKSPACE: workspace,
		RUNNER_TEMP: runnerTemp,
		GITHUB_REPOSITORY: "CLDMV/claude-launcher",
		GITHUB_SERVER_URL: `file://${server}`,
		CLDMV_SKIP_FROZEN_LOCKFILE: "1",
		...Object.fromEntries(Object.entries(fullInputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
		...extraEnv
	};
	const res = spawnSync(process.execPath, [join(here, "action.mjs")], { cwd: workspace, env, encoding: "utf8" });
	const state = Object.fromEntries(
		readFileSync(files.GITHUB_STATE, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
	);
	return { res, workspace, runnerTemp, state, dir, credFile, gitDirHost };
}
function runPost(state) {
	const env = { ...process.env, ...Object.fromEntries(Object.entries(state).map(([k, v]) => [`STATE_${k}`, v])) };
	return spawnSync(process.execPath, [join(here, "post.mjs")], { env, encoding: "utf8" });
}

try {
	console.log("end to end — assemble, frozen install, restore:");
	writeFileSync(pnpmLog, "");
	const ok = runAction({
		"workspace-repo": "CLDMV/electron",
		"workspace-members": "CLDMV/rummage",
		"install-env": "ELECTRON_SKIP_BINARY_DOWNLOAD=1"
	});
	if (ok.res.status !== 0) console.log(ok.res.stdout, ok.res.stderr);
	const root = join(ok.runnerTemp, "cldmv-workspace");
	eq("action exits 0", ok.res.status, 0);
	eq("GITHUB_WORKSPACE is now a symlink", lstatSync(ok.workspace).isSymbolicLink(), true);
	eq("…to the member's folder in the umbrella", realpathSync(ok.workspace), realpathSync(join(root, "claude-launcher")));
	eq("the caller's own files moved with it", existsSync(join(root, "claude-launcher", "src", "app.mjs")), true);
	eq(
		"the caller's checkout stays on its branch",
		g(join(root, "claude-launcher"), "rev-parse", "--abbrev-ref", "HEAD").toString().trim(),
		"feat/x"
	);
	eq("umbrella lockfile is at the root", existsSync(join(root, "pnpm-lock.yaml")), true);
	eq("member cloned from its dev branch", JSON.parse(readFileSync(join(root, "rummage", "package.json"), "utf8")).name, "@cldmv/rummage");
	eq(
		"pnpm ran once, frozen, at the umbrella root, with install-env, CLDMV_SKIP_FROZEN_LOCKFILE ignored, no extraheader in the caller's config",
		readFileSync(pnpmLog, "utf8").trim().split("\n"),
		[`${realpathSync(root)}|install --frozen-lockfile|1|1|0`]
	);
	eq(
		"the caller checkout's inline extraheader values are gone after the install",
		getAll(join(root, "claude-launcher"), "http.https://example.com/.extraheader"),
		""
	);
	eq(
		"the checkout's config no longer references the credentials file",
		/includeif/i.test(readFileSync(join(root, "claude-launcher", ".git", "config"), "utf8")),
		false
	);
	eq("the credentials file itself is gone", existsSync(ok.credFile), false);
	eq(
		"outputs name the root and member dir",
		readFileSync(join(ok.dir, "output"), "utf8").includes(`member-dir=${join(root, "claude-launcher")}`),
		true
	);
	eq("no token in any clone's git config", readFileSync(join(root, "rummage", ".git", "config"), "utf8").includes("extraheader"), false);

	const post = runPost(ok.state);
	eq("post exits 0", post.status, 0);
	eq(
		"post puts the checkout back as a real directory",
		lstatSync(ok.workspace).isDirectory() && !lstatSync(ok.workspace).isSymbolicLink(),
		true
	);
	eq("…with its files", existsSync(join(ok.workspace, "src", "app.mjs")), true);
	eq("post removes the umbrella", existsSync(root), false);

	console.log("end to end — failures leave the checkout alone:");
	const noLock = runAction({ "workspace-repo": "CLDMV/nolock", "workspace-members": "" });
	eq("missing umbrella lockfile fails", noLock.res.status, 1);
	eq("…loudly, naming the lockfile", /no pnpm-lock\.yaml/.test(noLock.res.stderr), true);
	eq("…before the checkout is moved", lstatSync(noLock.workspace).isSymbolicLink(), false);
	runPost(noLock.state);
	eq("post still removes the half-built umbrella", existsSync(join(noLock.runnerTemp, "cldmv-workspace")), false);

	const badRef = runAction({ "workspace-repo": "CLDMV/electron", "workspace-members": "CLDMV/rummage@nope" });
	eq("a member ref that doesn't exist fails", badRef.res.status, 1);
	eq("…naming the repo and ref", /Could not fetch CLDMV\/rummage@nope/.test(badRef.res.stderr), true);
	eq("…before the checkout is moved", lstatSync(badRef.workspace).isSymbolicLink(), false);

	writeFileSync(pnpmLog, "");
	const stale = runAction({ "workspace-repo": "CLDMV/electron", "workspace-members": "CLDMV/rummage" }, { PNPM_EXIT: "1" });
	eq("a failing frozen install (stale lockfile) fails the step", stale.res.status, 1);
	eq("…and pnpm was not retried unfrozen", readFileSync(pnpmLog, "utf8").trim().split("\n").length, 1);
	eq(
		"the inline extraheader values stay gone even when the install fails",
		getAll(join(join(stale.runnerTemp, "cldmv-workspace"), "claude-launcher"), "http.https://example.com/.extraheader"),
		""
	);
	eq("the credentials file stays gone even when the install fails", existsSync(stale.credFile), false);
	runPost(stale.state);
	eq("post restores the checkout after a failed install", lstatSync(stale.workspace).isSymbolicLink(), false);
	eq("…with its files", existsSync(join(stale.workspace, "package.json")), true);

	const noInstall = runAction({ "workspace-repo": "CLDMV/electron", "workspace-members": "CLDMV/rummage", install: "false" });
	eq("install: false assembles without installing", noInstall.res.status, 0);
	eq(
		"install: false leaves the inline extraheader alone",
		getAll(join(join(noInstall.runnerTemp, "cldmv-workspace"), "claude-launcher"), "http.https://example.com/.extraheader"),
		"AUTHORIZATION: basic dGVzdA==\nAUTHORIZATION: basic dGVzdDQ="
	);
	eq(
		"install: false leaves the credentials file alone",
		g(tmp, "config", "--file", noInstall.credFile, "--get-all", "http.https://example.com/.extraheader").toString().trim(),
		"AUTHORIZATION: basic dGVzdDI=\nAUTHORIZATION: basic dGVzdDM="
	);
	runPost(noInstall.state);

	console.log("end to end — a real git worktree checkout (commondir config):");
	writeFileSync(pnpmLog, "");
	const worktree = runAction({ "workspace-repo": "CLDMV/electron", "workspace-members": "CLDMV/rummage" }, {}, { worktree: true });
	eq("worktree checkout exits 0", worktree.res.status, 0);
	const worktreeLogLine = readFileSync(pnpmLog, "utf8").trim().split("\n").pop();
	check("the worktree checkout's credentials file is cleared during the install", worktreeLogLine.endsWith("|0"), worktreeLogLine);
	eq(
		"the worktree's main-repo config holds no inline extraheader values after the install",
		getAll(worktree.gitDirHost, "http.https://example.com/.extraheader"),
		""
	);
	eq("the worktree's credentials file is gone too", existsSync(worktree.credFile), false);
	runPost(worktree.state);
	eq("post restores the worktree checkout too", lstatSync(worktree.workspace).isDirectory(), true);

	console.log("end to end — a submodule-style .git pointer-file checkout:");
	writeFileSync(pnpmLog, "");
	const pointer = runAction({ "workspace-repo": "CLDMV/electron", "workspace-members": "CLDMV/rummage" }, {}, { pointerFile: true });
	eq("pointer-file checkout exits 0", pointer.res.status, 0);
	const pointerLogLine = readFileSync(pnpmLog, "utf8").trim().split("\n").pop();
	check("the pointer-file checkout's credentials file is cleared during the install", pointerLogLine.endsWith("|0"), pointerLogLine);
	eq(
		"the pointer-file checkout's own config holds no extraheader values after the install",
		getFileConfig(join(pointer.runnerTemp, "modules", "la", "config"), "http.https://example.com/.extraheader"),
		""
	);
	eq("the pointer-file checkout's credentials file is gone too", existsSync(pointer.credFile), false);
	runPost(pointer.state);
	eq("post restores the pointer-file checkout too", lstatSync(pointer.workspace).isDirectory(), true);

	console.log("end to end — a git dir outside the runner temp dir is left alone:");
	writeFileSync(pnpmLog, "");
	const outside = runAction({ "workspace-repo": "CLDMV/electron", "workspace-members": "CLDMV/rummage" }, {}, { outsideConfig: true });
	eq("outside-config checkout still exits 0", outside.res.status, 0);
	eq(
		"…with a warning naming the skipped config",
		outside.res.stdout.includes("::warning::") && outside.res.stdout.includes("outside-git"),
		true
	);
	eq(
		"the outside config is untouched",
		getFileConfig(join(outside.dir, "outside-git", "la", "config"), "http.https://example.com/.extraheader"),
		"AUTHORIZATION: basic dGVzdA==\nAUTHORIZATION: basic dGVzdDQ="
	);
	eq("the outside include target's credentials file is untouched", existsSync(outside.credFile), true);
	eq(
		"…with both values",
		getFileConfig(outside.credFile, "http.https://example.com/.extraheader"),
		"AUTHORIZATION: basic dGVzdDI=\nAUTHORIZATION: basic dGVzdDM="
	);
	runPost(outside.state);

	console.log("end to end — only a real App token is revoked:");
	writeFileSync(pnpmLog, "");
	const revoke = runAction({
		"workspace-repo": "CLDMV/electron",
		"workspace-members": "CLDMV/rummage",
		token: "tok",
		"revoke-token": "true"
	});
	eq("the App-token run exits 0", revoke.res.status, 0);
	eq(
		"…and revokes the token after the fetches (the file:// server has no API, so the revoke warns)",
		revoke.res.stdout.includes("::warning::installation token revoke failed"),
		true
	);
	const noRevoke = runAction({
		"workspace-repo": "CLDMV/electron",
		"workspace-members": "CLDMV/rummage",
		token: "tok",
		"revoke-token": "false"
	});
	eq("the GitHub-token-fallback run exits 0", noRevoke.res.status, 0);
	eq("…and does not revoke", noRevoke.res.stdout.includes("installation token revoke"), false);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll assemble-workspace tests passed");
