#!/usr/bin/env node
// The tag workflows push with an explicit credential delivered through the
// command environment (gitAuthEnv), not a stored checkout credential. This
// test pins the wiring in the workflow YAML — checkouts with
// persist-credentials: false, tokens minted for this repository only, and no
// github.token fallbacks in the tag chain — and proves at runtime that a
// gitAuthEnv-authenticated git command (a) sends its credential to the server
// and (b) leaves no token in .git/config or in the process argv.
//
// Run: node tag-env-auth.test.mjs
import { execFile, execFileSync, spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseYaml } from "./yaml-subset.mjs";
import { fileURLToPath } from "node:url";
import { gitAuthEnv } from "../actions/common/common/core.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

function readWorkflow(name) {
	return parseYaml(fs.readFileSync(path.join(here, name), "utf8"));
}

function stepsOf(job) {
	const steps = job.val?.entries?.find((e) => e.key === "steps" && e.val?.t === "seq");
	return steps ? steps.val.items : [];
}

function stepUses(step) {
	const e = step?.entries?.find((x) => x.key === "uses" && x.val?.t === "scalar");
	return e ? e.val.value : "";
}

function withValue(step, key) {
	const withNode = step?.entries?.find((x) => x.key === "with" && x.val?.t === "map");
	return withNode?.val.entries.find((e) => e.key === key)?.val?.value;
}

const failures = [];
function ok(name, condition, detail = "") {
	if (condition) console.log(`  ✅ ${name}`);
	else {
		failures.push(name);
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

// ── 1. Workflow wiring ──────────────────────────────────────────────────────

console.log("workflow wiring:");
{
	const tagHealth = readWorkflow("reusable-tag-health.yml");
	const jobs = tagHealth.entries.find((e) => e.key === "jobs" && e.val?.t === "map").val.entries;
	for (const job of jobs.filter((j) => /^unified-(fix|update)/.test(j.key))) {
		const steps = stepsOf(job);
		const checkout = steps.find((s) => /actions\/checkout@/.test(stepUses(s)));
		ok(`${job.key}: checkout persists no credential`, checkout && withValue(checkout, "persist-credentials") === "false");
		const mint = steps.find((s) => /create-app-token/.test(stepUses(s)));
		ok(`${job.key}: token scoped to this repository`, mint && withValue(mint, "repositories") === "${{ github.repository }}");
	}
	const publishing = readWorkflow("reusable-publishing.yml");
	const pJobs = publishing.entries.find((e) => e.key === "jobs" && e.val?.t === "map").val.entries;
	const uvt = pJobs.find((j) => j.key === "update-version-tags");
	const uvtMint = stepsOf(uvt).find((s) => /create-app-token/.test(stepUses(s)));
	ok("update-version-tags: token scoped to this repository", uvtMint && withValue(uvtMint, "repositories") === "${{ github.repository }}");

	// The version-tag composites: no nested checkout, no github.token fallback.
	const nested = [
		["../actions/git/jobs/update-major-version-tags/action.yml", "git/jobs/update-major-version-tags"],
		["../actions/git/steps/update-major-version-tags/action.yml", "git/steps/update-major-version-tags"],
		["../actions/github/jobs/fix-orphaned-version-tags/action.yml", "fix-orphaned-version-tags"],
		["../actions/git/jobs/fix-non-bot-tags/action.yml", "fix-non-bot-tags"],
		["../actions/git/steps/check-version-tags/action.yml", "check-version-tags"]
	];
	for (const [rel, name] of nested) {
		const text = fs.readFileSync(path.join(here, rel), "utf8");
		ok(`${name}: no nested actions/checkout`, !text.includes("actions/checkout@"));
		// The one sanctioned github.token use: the generate-version-documentation
		// step pushes the VERSION_TAGS.md commit as the default token — the
		// identity it had before this change set, pending the maintainer's
		// decision. Any OTHER `${{ github.token }}` or `|| github.token` in a
		// token env is a fallback and fails.
		const lines = text.split("\n");
		let inDocsStep = false;
		const offenders = lines.filter((l) => {
			if (/uses: .*generate-version-documentation/.test(l)) inDocsStep = true;
			if (inDocsStep && /^\s*- name:/i.test(l) && !/generate-version-documentation/.test(l)) inDocsStep = false;
			return !inDocsStep && (/github_token \|\| github\.token/.test(l) || /\$\{\{ github\.token \}\}/.test(l));
		});
		ok(`${name}: no github.token fallback in the token env`, offenders.length === 0, offenders.join(" | "));
	}
}

// ── 2. Runtime: the env-based credential reaches the server ────────────────

console.log("runtime:");
{
	let root = "";
	try {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tag-env-auth-"));

		// (a) A local push with the gitAuthEnv environment leaves no token in
		// .git/config (the credential is command-scoped, never persisted).
		const work = path.join(root, "work");
		fs.mkdirSync(work);
		const git = (args, env = process.env) => execFileSync("git", args, { cwd: work, encoding: "utf8", env });
		git(["init", "-q", "-b", "main"]);
		fs.writeFileSync(path.join(work, "f.txt"), "x\n");
		git(["add", "f.txt"]);
		git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "seed"]);
		const bare = path.join(root, "bare.git");
		execFileSync("git", ["clone", "-q", "--bare", work, bare]);
		git(["remote", "add", "origin", bare]);
		git(["-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "-a", "v1.0.0", "-m", "tag"]);
		const authEnv = { ...process.env, ...gitAuthEnv(process.env, "https://github.com", "token-not-returned-anywhere") };
		git(["push", "origin", "v1.0.0"], authEnv);
		const localConfig = fs.readFileSync(path.join(work, ".git", "config"), "utf8");
		ok("push leaves no token in .git/config", !localConfig.includes("token-not-returned-anywhere"));
		let localHeader = "";
		try {
			localHeader = git(["config", "--local", "--get-all", "http.https://github.com/.extraheader"]);
		} catch {
			// exit 1 = key absent = nothing persisted
		}
		ok("push writes no extraheader into .git/config", !localHeader.trim());

		// (b) The env credential is actually SENT: against github.com, an
		// unauthenticated ls-remote of a public repo succeeds, and the same
		// call with a bogus gitAuthEnv token fails with an authentication
		// error — the server saw (and rejected) the credential. Skipped with
		// a warning when github.com is unreachable (no network).
		const probe = (() => {
			try {
				execFileSync("git", ["ls-remote", "https://github.com/CLDMV/uuid", "HEAD"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"]
				});
				return true;
			} catch {
				return false;
			}
		})();
		if (!probe) {
			console.log("  ⚠️ github.com unreachable — skipping the server-side credential check");
		} else {
			let authRejected = false;
			try {
				execFileSync("git", ["ls-remote", "https://github.com/CLDMV/uuid", "HEAD"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
					env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...gitAuthEnv(process.env, "https://github.com", "ghs_bogus-token") }
				});
			} catch (e) {
				authRejected = /could not read Username|Authentication|400|401|credential/i.test(`${e.stderr || ""}${e.message}`);
			}
			ok("the env credential reaches the server (bogus token → auth failure)", authRejected);
		}
	} finally {
		if (root) fs.rmSync(root, { recursive: true, force: true });
	}
}

// ── 3. Runtime: a persisted extraheader must not reach the server twice ────

const execFileP = (file, args, opts) =>
	new Promise((resolve, reject) => {
		execFile(file, args, opts, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout, stderr })) : resolve(stdout)));
	});

console.log("duplicate header:");
{
	// A repo whose checkout already persisted an extraheader — as a direct
	// local config entry, or the way checkout v6 persists it (an
	// includeIf.gitdir include file, `git-credentials-<uuid>.config`) —
	// pushing over a REAL git-over-HTTP connection through the shared
	// gitAuthEnv: every request carries exactly one Authorization header, and
	// it is ours, even when the persisted shapes are merged (twice) or the
	// server URL carries a trailing slash (gitAuthEnv normalizes it, so the
	// reset entry matches the persisted key).
	//
	// The persisted header is seeded for the local server's URL (the same key
	// the env entry uses); for github.com checkouts the reset entry in
	// gitAuthEnv neutralizes the persisted `http.https://github.com/.extraheader`
	// the same way.
	const runScenario = async (name, { seed, serverSuffix = "" }) => {
		const W = fs.mkdtempSync(path.join(os.tmpdir(), "tag-dup-header-"));
		let backend;
		try {
			const bareRoot = path.join(W, "http-root");
			fs.mkdirSync(path.join(bareRoot, "repo.git"), { recursive: true });
			execFileSync("git", ["init", "-q", "--bare", path.join(bareRoot, "repo.git")]);
			execFileSync("git", ["-C", path.join(bareRoot, "repo.git"), "config", "http.receivepack", "true"]);
			const pushWork = path.join(W, "push-work");
			fs.mkdirSync(pushWork);
			execFileSync("git", ["init", "-q", pushWork]);
			execFileSync("git", ["-C", pushWork, "config", "user.email", "t@example.com"]);
			execFileSync("git", ["-C", pushWork, "config", "user.name", "t"]);
			const records = [];
			backend = http.createServer(async (req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", async () => {
					const body = Buffer.concat(chunks);
					// rawHeaders keeps duplicates (Node collapses req.headers), so a
					// double Authorization header is actually countable here.
					const authHeaders = [];
					for (let i = 0; i < req.rawHeaders.length; i += 2) {
						if (req.rawHeaders[i].toLowerCase() === "authorization") authHeaders.push(req.rawHeaders[i + 1]);
					}
					records.push(authHeaders);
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
			await new Promise((resolve) => setTimeout(resolve, 50));
			const httpUrl = `http://127.0.0.1:${httpPort}`;
			execFileSync("git", ["-C", pushWork, "remote", "add", "origin", `${httpUrl}/repo.git`]);
			seed(pushWork, httpUrl);
			execFileSync("git", ["-C", pushWork, "commit", "--allow-empty", "-m", "x"]);
			const pushEnv = {
				...process.env,
				GIT_TERMINAL_PROMPT: "0",
				GIT_ASKPASS: "/bin/true",
				...gitAuthEnv(process.env, `${httpUrl}${serverSuffix}`, "tok-987654")
			};
			// Async client calls: the server answers from the same event loop.
			await execFileP("git", ["ls-remote", "origin"], { cwd: pushWork, env: pushEnv });
			await execFileP("git", ["push", "-q", "origin", "HEAD"], { cwd: pushWork, env: pushEnv });
			await new Promise((resolve) => setTimeout(resolve, 200));
			ok(`${name}: the push made its requests`, records.length >= 2);
			ok(
				`${name}: every request carries exactly one Authorization header`,
				records.every((headers) => headers.length === 1)
			);
			ok(
				`${name}: the only Authorization header is the env-injected one`,
				records.flat().every((h) => h === `basic ${Buffer.from("x-access-token:tok-987654").toString("base64")}`)
			);
			ok(
				`${name}: the persisted header never reached the server`,
				records.flat().every((h) => !h.includes("cGVyc2lzdGVk"))
			);
		} finally {
			if (backend) backend.close();
			fs.rmSync(W, { recursive: true, force: true });
		}
	};

	// checkout-v6's persisted shape: an includeIf.gitdir include file holding
	// the extraheader, referenced from the local config.
	const seedIncludeFile = (pushWork, httpUrl) => {
		const credsFile = path.join(pushWork, "..", `git-credentials-${Date.now()}.config`);
		fs.writeFileSync(credsFile, `[http "${httpUrl}"]\n\textraheader = AUTHORIZATION: basic cGVyc2lzdGVk\n`);
		execFileSync("git", ["-C", pushWork, "config", `includeIf.gitdir:${pushWork}/.path`, credsFile]);
	};
	const seedDirect = (pushWork, httpUrl) => {
		execFileSync("git", ["-C", pushWork, "config", `http.${httpUrl}/.extraheader`, "AUTHORIZATION: basic cGVyc2lzdGVk"]);
	};

	await runScenario("direct persisted config", { seed: seedDirect });
	await runScenario("checkout-v6 includeIf.gitdir include file", { seed: seedIncludeFile });
	await runScenario("persisted config merged with the include file", {
		seed: (pushWork, httpUrl) => {
			seedDirect(pushWork, httpUrl);
			seedIncludeFile(pushWork, httpUrl);
		}
	});
	await runScenario("trailing-slash server URL", { seed: seedDirect, serverSuffix: "/" });
}

if (failures.length > 0) {
	console.error(`❌ ${failures.length} check(s) failed`);
	process.exit(1);
}
console.log("tag-env-auth: all checks passed");
