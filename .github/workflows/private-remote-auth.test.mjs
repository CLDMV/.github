#!/usr/bin/env node
// The tag/reset workflows run with checkouts that persist no credential, so
// every bare git READ (fetch, ls-remote) against a PRIVATE repository needs an
// environment credential. This test serves the remote over a real HTTP git
// backend that requires the exact expected Authorization credential (anonymous
// and wrong-credential requests are refused with 401) and runs the REAL code:
//
//   1. the Guard step of workflow-next-reset.yml, its run: script extracted
//      from the workflow YAML at HEAD;
//   2. reset-branch-after-release's action.mjs end-to-end against the server
//      (the target fetch, the readRemote ls-remote, the lease push and the
//      audit fetch all authenticate through gitAuthEnv), with the GitHub API
//      stubbed at the fetch boundary.
//
// Mutating the code — removing the env from either fetch, or the Guard's
// GIT_CONFIG_* lines — makes this suite FAIL; the mutations are exercised
// below by running the mutated copies and asserting the failure.
//
// Run: node private-remote-auth.test.mjs
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";
import { gitAuthEnv } from "../actions/common/common/core.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");
const execFileP = (file, args, opts) =>
	new Promise((resolve, reject) => {
		execFile(file, args, opts, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout, stderr })) : resolve(stdout)));
	});

// A 401 makes git fall back to prompting for credentials; there is no
// terminal here, so disable the prompt (the calls fail fast instead).
const noPrompt = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/true", SSH_ASKPASS: "/bin/true" };

let root = "";
let backend = null;
const reads = { authed: 0, refused: 0 };
const expectedAuth = `basic ${Buffer.from("x-access-token:tok-private-read").toString("base64")}`;
const failures = [];
function ok(name, cond, detail = "") {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		failures.push(name);
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

try {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "private-read-auth-"));

	// Bare repo behind an HTTP git backend that refuses anything but the
	// expected credential.
	const bareRoot = path.join(root, "http-root");
	fs.mkdirSync(path.join(bareRoot, "o", "r.git"), { recursive: true });
	const bare = path.join(bareRoot, "o", "r.git");
	execFileSync("git", ["init", "-q", "--bare", bare]);
	execFileSync("git", ["-C", bare, "config", "http.receivepack", "true"]);

	// Seed work: master, then a release commit; `next` stays behind so the
	// reset action takes the reset path (target fetch, lease push, audit fetch).
	const seed = path.join(root, "seed");
	fs.mkdirSync(seed);
	const sg = (args) => execFileSync("git", args, { cwd: seed, encoding: "utf8" }).trim();
	sg(["init", "-q", "-b", "master"]);
	fs.writeFileSync(path.join(seed, "f.txt"), "seed\n");
	sg(["add", "f.txt"]);
	sg(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "seed"]);
	const baseTip = sg(["rev-parse", "HEAD"]);
	fs.writeFileSync(path.join(seed, "release.txt"), "release\n");
	sg(["add", "release.txt"]);
	sg(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "release: v1.0.0"]);
	const releaseSha = sg(["rev-parse", "HEAD"]);

	backend = http.createServer(async (req, res) => {
		fs.appendFileSync(
			"/tmp/priv-all.log",
			`${req.method} auth=${req.rawHeaders.some((h, i) => i % 2 === 0 && h.toLowerCase() === "authorization")} ${req.url.split("?")[1] || ""}\n`
		);
		// The private repo: a missing or wrong Authorization header → refused
		// (like a real private repo, which also rejects WRONG credentials).
		let authOk = false;
		for (let i = 0; i < req.rawHeaders.length; i += 2) {
			if (req.rawHeaders[i].toLowerCase() === "authorization" && req.rawHeaders[i + 1] === expectedAuth) authOk = true;
		}
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", async () => {
			if (req.method === "GET" && req.url.includes("service=git-upload-pack")) {
				if (authOk) reads.authed++;
				else reads.refused++;
			}
			if (!authOk) {
				fs.appendFileSync(
					path.join(os.tmpdir(), "priv-refused.log"),
					`${req.method} ${req.url} auth=${JSON.stringify(req.rawHeaders.filter((h, i) => i % 2 === 0))}\n`
				);
				res.writeHead(401, { "Content-Type": "text/plain", "WWW-Authenticate": "Basic realm=private" });
				res.end("credentials required");
				return;
			}
			const body = Buffer.concat(chunks);
			const [pathInfo, queryString = ""] = req.url.split("?");
			const env = {
				...process.env,
				REQUEST_METHOD: req.method,
				PATH_INFO: pathInfo,
				QUERY_STRING: queryString,
				GIT_PROJECT_ROOT: bareRoot,
				GIT_HTTP_EXPORT_ALL: "1",
				CONTENT_TYPE: req.headers["content-type"] || "",
				CONTENT_LENGTH: String(body.length)
			};
			if (req.headers["git-protocol"]) env.GIT_PROTOCOL = req.headers["git-protocol"];
			let out;
			try {
				out = await new Promise((resolve, reject) => {
					const child = spawn("git", ["http-backend"], { env });
					const parts = [Buffer.alloc(0)];
					child.stdout.on("data", (c) => parts.push(c));
					child.stderr.on("data", () => {});
					child.on("error", reject);
					child.on("close", () => resolve(Buffer.concat(parts)));
					child.stdin.end(body);
				});
			} catch {
				res.writeHead(500, { "Content-Type": "text/plain" });
				res.end("backend failed");
				return;
			}
			const sep = out.indexOf("\r\n\r\n");
			const text = out.subarray(0, sep).toString();
			const status = Number((text.match(/Status:\s+(\d+)/) || [])[1] || 200);
			const headers = text
				.split("\r\n")
				.filter((l) => l.includes(":"))
				.map((l) => {
					const [k, ...rest] = l.split(":");
					return [k.trim(), rest.join(":").trim()];
				});
			res.writeHead(status, headers);
			res.end(out.subarray(sep + 4));
		});
	});
	const httpPort = await new Promise((resolve) => {
		backend.listen(0, "127.0.0.1", () => resolve(backend.address().port));
	});
	const serverUrl = `http://127.0.0.1:${httpPort}`;
	const remote = `${serverUrl}/o/r.git`;
	const authEnv = { ...process.env, ...gitAuthEnv(process.env, serverUrl, "tok-private-read") };

	// The workspace: a local clone of the bare (the reset action fetches from
	// the SERVER via its own remote, so the workspace clone is only the
	// starting state).
	const work = path.join(root, "work");
	execFileSync("git", ["clone", "-q", bare, work]);
	const wg = (args, env = process.env) => execFileSync("git", args, { cwd: work, encoding: "utf8", env }).trim();
	wg(["remote", "set-url", "origin", remote]);
	wg(["config", "user.name", "t"]);
	wg(["config", "user.email", "t@example.com"]);

	fs.appendFileSync("/tmp/priv-all.log", "=== anon\n");
	// Anonymous reads must fail — the harness itself is the negative control.
	let anonFailed = false;
	try {
		await execFileP("git", ["ls-remote", remote, "refs/heads/master"], { cwd: work, env: { ...process.env, ...noPrompt } });
	} catch {
		anonFailed = true;
	}
	ok("the harness refuses anonymous reads (401)", anonFailed);

	fs.appendFileSync("/tmp/priv-all.log", "=== seed\n");
	// Seed the branches on the server (through the auth'd credential), from
	// the seed repo itself.
	sg(["remote", "add", "origin", remote]);
	// `next` starts BEHIND the release (the reset action's reset path).
	await execFileP("git", ["push", "-q", "origin", "master", `${baseTip}:refs/heads/next`], { cwd: seed, env: authEnv });

	// ── 1. The Guard step, extracted from the workflow YAML at HEAD ──────────
	const wf = parseYaml(fs.readFileSync(path.join(here, "workflow-next-reset.yml"), "utf8"));
	const jobs = wf.entries.find((e) => e.key === "jobs" && e.val?.t === "map").val.entries;
	let guardScript = "";
	for (const job of jobs) {
		const steps = job.val?.entries?.find((e) => e.key === "steps" && e.val?.t === "seq")?.val.items || [];
		for (const step of steps) {
			const id = step?.entries?.find((e) => e.key === "id")?.val?.value;
			if (id !== "guard") continue;
			guardScript = step.entries.find((e) => e.key === "run" && e.val?.t === "scalar").val.value;
		}
	}
	ok("the Guard run: script was extracted from the workflow", guardScript.includes("ls-remote --exit-code --heads origin next"));
	// Workflow-level ${{ }} expressions (e.g. steps.lane.outputs.lane) don't
	// exist outside the runner — substitute them before running the script.
	guardScript = guardScript.replace(/\$\{\{[^}]*\}\}/g, "stub");

	const runGuard = async (script) => {
		const outFile = path.join(root, `guard-out-${Math.random().toString(36).slice(2)}.txt`);
		fs.writeFileSync(outFile, "");
		// Async: the server answers from the same event loop. The script runs
		// in the work repo so `origin` IS the private server.
		await execFileP("bash", ["-c", script], {
			cwd: work,
			env: {
				...process.env,
				...noPrompt,
				GH_TOKEN: "tok-private-read",
				GITHUB_SERVER_URL: serverUrl,
				GITHUB_REPOSITORY: "o/r",
				GITHUB_OUTPUT: outFile
			}
		});
		return fs.readFileSync(outFile, "utf8");
	};
	fs.appendFileSync("/tmp/priv-all.log", "=== guard-auth\n");
	const guardOut = await runGuard(guardScript);
	ok("the real Guard script sees next on a private remote", /next-exists=true/.test(guardOut), guardOut);
	// Mutation: strip the Guard's GIT_CONFIG_* authentication — the private
	// remote refuses the anonymous ls-remote and every branch reads as missing.
	const strippedGuard = guardScript
		.split("\n")
		.filter((l) => !/GIT_CONFIG_(COUNT|KEY_0|VALUE_0|KEY_1|VALUE_1)=/.test(l))
		.join("\n");
	fs.appendFileSync("/tmp/priv-all.log", "=== guard-stripped\n");
	const strippedOut = await runGuard(strippedGuard);
	ok("removing the Guard's env auth makes the private read fail (next-exists=false)", /next-exists=false/.test(strippedOut), strippedOut);

	// ── 2. reset-branch-after-release end-to-end against the server ─────────
	const actionPath = path.join(here, "..", "actions", "git", "steps", "reset-branch-after-release", "action.mjs");
	// A killed run (timeout) can leave a mutation behind; the committed state
	// is the baseline and every mutation restores it in its own finally.
	// Best-effort: in a pod copy there is no .git to restore from — and none
	// is needed there, since the copy is ephemeral.
	try {
		execFileSync("git", ["-C", repoRoot, "checkout", "--", ".github/actions/git/steps/reset-branch-after-release/action.mjs"]);
	} catch (e) {
		console.log(`  ⚠️ could not restore the action baseline (${e.message.split("\n")[0]}) — continuing from the current file`);
	}
	const runReset = async () => {
		reads.authed = 0;
		reads.refused = 0;
		const outFile = path.join(root, "reset-out.txt");
		const summaryFile = path.join(root, "reset-summary.md");
		fs.writeFileSync(outFile, "");
		fs.writeFileSync(summaryFile, "");
		// The GitHub API is stubbed at the fetch boundary: the GraphQL CAS
		// refuses (so the reset falls through to the real lease push), and the
		// audit's PR listing answers with an empty list. The stub is preloaded
		// with --import so the action file itself stays the entrypoint (its
		// entry guard runs main()).
		const stubFile = path.join(root, "stub-fetch.mjs");
		fs.writeFileSync(
			stubFile,
			`globalThis.fetch = async (url) => {
				const u = String(url);
				if (u.includes("graphql")) {
					return new Response(JSON.stringify({ errors: [{ message: "stub: graphql refused" }] }), { status: 200 });
				}
				if (u.includes("/pulls?")) {
					return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
				}
				return new Response(JSON.stringify({ message: "stub" }), { status: 500 });
			};\n`
		);
		let error = "";
		try {
			await execFileP(process.execPath, ["--import", `file://${stubFile}`, actionPath], {
				env: {
					...process.env,
					...noPrompt,
					"INPUT_TARGET-BRANCH": "next",
					"INPUT_RELEASE-SHA": releaseSha,
					"INPUT_GITHUB-TOKEN": "tok-private-read",
					"INPUT_REPOSITORY": "o/r",
					GITHUB_REPOSITORY: "o/r",
					GITHUB_SERVER_URL: serverUrl,
					GITHUB_WORKSPACE: work,
					GITHUB_OUTPUT: outFile,
					GITHUB_STEP_SUMMARY: summaryFile
				}
			});
		} catch (e) {
			error = `${e.stdout || ""}${e.stderr || ""}`.slice(0, 400);
		}
		return { outputs: fs.readFileSync(outFile, "utf8"), authed: reads.authed, refused: reads.refused, error };
	};
	fs.appendFileSync("/tmp/priv-all.log", "=== reset-main\n");
	const { outputs, error } = await runReset();
	ok("the real reset action completed on the private remote", /result=reset/.test(outputs), outputs || error);
	ok(
		"the reset pushed the release commit to next on the server",
		execFileSync("git", ["--git-dir", bare, "rev-parse", "refs/heads/next"]).toString().trim() === releaseSha
	);
	{
		const { refused } = await runReset();
		ok("every read of a clean reset run authenticates (no refused reads)", refused === 0, `refused ${refused}`);
	}

	// Mutation A: drop the env from the target fetch (~733) — the fetch is
	// refused, the action throws "could not fetch next", exit != 0.
	const original = fs.readFileSync(actionPath, "utf8");
	const mutatedA = original.replace(
		/const fetched = git\(cwd, \[\.\.\.fetchArgs, remote, `\+refs\/heads\/\$\{targetBranch\}:refs\/cldmv-reset\/target`\], \{ env: authEnv \}\);/,
		"const fetched = git(cwd, [...fetchArgs, remote, `+refs/heads/${targetBranch}:refs/cldmv-reset/target`]);"
	);
	ok("mutation A changed the target fetch", mutatedA !== original);
	fs.writeFileSync(actionPath, mutatedA);
	fs.appendFileSync("/tmp/priv-all.log", "=== mutA\n");
	try {
		await execFileP("git", ["push", "-q", "origin", `+${baseTip}:refs/heads/next`], { cwd: work, env: authEnv });
		const { error: errA, refused: refusedA } = await runReset();
		ok(
			"removing the target-fetch env makes the reset FAIL on a private remote",
			/could not fetch next/.test(errA) && refusedA > 0,
			(errA || "").slice(0, 160) || `refused ${refusedA}`
		);
	} finally {
		fs.writeFileSync(actionPath, original);
	}

	// Mutation B: drop the env from the audit fetch (~904) — the run still
	// exits 0, but the audit read never reaches the server (2 upload-pack
	// reads instead of 3).
	const mutatedB = original.replace(
		/const now = git\(cwd, \["fetch", "--no-tags", "--quiet", remote, `\+refs\/heads\/\$\{targetBranch\}:refs\/cldmv-reset\/audit`\], \{ env: authEnv \}\);/,
		'const now = git(cwd, ["fetch", "--no-tags", "--quiet", remote, `+refs/heads/${targetBranch}:refs/cldmv-reset/audit`]);'
	);
	ok("mutation B changed the audit fetch", mutatedB !== original);
	fs.writeFileSync(actionPath, mutatedB);
	fs.appendFileSync("/tmp/priv-all.log", "=== mutB\n");
	try {
		// next behind again, so the run takes the reset path and reaches the
		// audit fetch.
		await execFileP("git", ["push", "-q", "origin", `+${baseTip}:refs/heads/next`], { cwd: work, env: authEnv });
		const { refused: refusedB } = await runReset();
		ok("removing the audit-fetch env leaves an unauthenticated read", refusedB > 0, `refused ${refusedB}`);
	} finally {
		fs.writeFileSync(actionPath, original);
	}
} finally {
	if (backend) backend.close();
	if (root) fs.rmSync(root, { recursive: true, force: true });
}

if (failures.length > 0) {
	console.error(`❌ ${failures.length} check(s) failed`);
	process.exit(1);
}
console.log("private-remote-auth: all checks passed");
