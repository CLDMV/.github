/**
 * @fileoverview Tests for the embedded-repo clone authentication (gitAuthEnv
 * from the shared core) and the git mechanism it relies on: a clone
 * authenticated through GIT_CONFIG_* env additions leaves the token out of
 * the clone's .git/config (a tokenized remote URL would put it there), and
 * the additions append after any config the base environment already carries.
 * Run: `node test.mjs`.
 * @module @cldmv/.github.actions.github.steps.fetch-embedded-repos.test
 */

import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { repoUrl, gitAuthEnv } from "../../../common/common/core.mjs";
import { createAppJwt, parseGitlinks, embeddedRepoList, probeStatus, probeAbsent } from "./_impl.mjs";
import { detect } from "./action.mjs";

let failures = 0;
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

eq("https server + token → an empty reset plus one env-config extraheader", gitAuthEnv({}, "https://github.com", "tok"), {
	GIT_CONFIG_COUNT: "2",
	GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
	GIT_CONFIG_VALUE_0: "",
	GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
	GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok").toString("base64")}`
});
eq("no token → no env additions", gitAuthEnv({}, "https://github.com", ""), {});
eq("file:// server → no env additions", gitAuthEnv({}, "file:///srv", "tok"), {});
eq("trailing slash on the server is normalized", gitAuthEnv({}, "https://github.com/", "tok"), gitAuthEnv({}, "https://github.com", "tok"));
eq(
	"an existing GIT_CONFIG_COUNT appends the reset+auth pair at the next indexes",
	gitAuthEnv({ GIT_CONFIG_COUNT: "2" }, "https://github.com", "tok"),
	{
		GIT_CONFIG_COUNT: "4",
		GIT_CONFIG_KEY_2: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_2: "",
		GIT_CONFIG_KEY_3: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_3: `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok").toString("base64")}`
	}
);
eq(
	"plain clone URL carries no token",
	repoUrl("https://github.com", { owner: "CLDMV", repo: "rummage-tests" }),
	"https://github.com/CLDMV/rummage-tests.git"
);

// The mechanism the helpers rely on: git applies GIT_CONFIG_* env settings to
// the clone command only — it never writes them into the clone's .git/config,
// unlike a tokenized remote URL.
const tmp = mkdtempSync(join(tmpdir(), "clone-auth-"));
try {
	const bare = join(tmp, "srv.git");
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { env: gitEnv(tmp), cwd: tmp });
	const src = join(tmp, "src");
	execFileSync("git", ["init", "-q", "-b", "main", src], { env: gitEnv(tmp), cwd: tmp });
	writeFileSync(join(src, "file.txt"), "x\n");
	execFileSync("git", ["-C", src, "add", "-A"], { env: gitEnv(tmp), cwd: tmp });
	execFileSync("git", ["-C", src, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { env: gitEnv(tmp), cwd: tmp });
	execFileSync("git", ["-C", src, "push", "-q", bare, "main"], { env: gitEnv(tmp), cwd: tmp });

	const dest = join(tmp, "cloned");
	execFileSync("git", ["clone", "--no-checkout", "--quiet", bare, dest], {
		env: { ...gitEnv(tmp), ...gitAuthEnv(gitEnv(tmp), "https://github.com", "secret-token") }
	});

	const config = readFileSync(join(dest, ".git", "config"), "utf8");
	eq("the clone's config carries no extraheader", config.includes("extraheader"), false);
	eq("the clone's config carries no token", config.includes("secret-token") || config.includes("x-access-token"), false);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

function gitEnv(home) {
	return {
		...process.env,
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@x",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@x",
		GIT_CONFIG_NOSYSTEM: "1",
		HOME: home
	};
}

// ── The detect mode's pure helpers ──────────────────────────────────────────
// The fetch token is scoped to the exact repository list the detect mode
// resolves before any token exists, so the list derivation and the probe JWT
// are pinned here.

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const jwt = createAppJwt(privatePem, "Iv1probe0123456789");
const [jwtHead, jwtPayload, jwtSig] = jwt.split(".");
eq("the App JWT has three parts", [jwtHead, jwtPayload, jwtSig].filter(Boolean).length, 3);
eq("the App JWT header is RS256", JSON.parse(Buffer.from(jwtHead, "base64url")), { alg: "RS256", typ: "JWT" });
eq("the App JWT names the App as its issuer", JSON.parse(Buffer.from(jwtPayload, "base64url")).iss, "Iv1probe0123456789");
eq(
	"the App JWT lives under GitHub's ten-minute cap",
	JSON.parse(Buffer.from(jwtPayload, "base64url")).exp - JSON.parse(Buffer.from(jwtPayload, "base64url")).iat <= 600,
	true
);
let threwWithoutIssuer = false;
try {
	createAppJwt(privatePem, "");
} catch {
	threwWithoutIssuer = true;
}
eq("the App JWT refuses to sign without the issuer claim", threwWithoutIssuer, true);
eq(
	"the App JWT signature verifies against the key's public half",
	createVerify("RSA-SHA256").update(`${jwtHead}.${jwtPayload}`).verify(publicPem, Buffer.from(jwtSig, "base64url")),
	true
);

const tree = [
	"160000 commit abcdef1234567890abcdef1234567890abcdef12\ttests",
	"100644 blob e69de29bb2d1d6434b8b29ae775ad8c2e48c5391\tREADME.md",
	"040000 tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\tlib",
	"160000 commit 1234567890abcdef1234567890abcdef12345678\tsome/folder/deep/"
].join("\n");
eq("parseGitlinks keeps only the commit entries, in tree order", parseGitlinks(tree), [
	{ sha: "abcdef1234567890abcdef1234567890abcdef12", path: "tests" },
	{ sha: "1234567890abcdef1234567890abcdef12345678", path: "some/folder/deep/" }
]);
eq("parseGitlinks of an empty listing is empty", parseGitlinks(""), []);

const links = [{ path: "tests/" }, { path: "some/folder/deep/" }, { path: "tests" }];
eq(
	"per-path maps each gitlink to owner/parent-<dashed-path> and deduplicates paths that map to the same repo",
	embeddedRepoList(links, "wisp", "CLDMV", "per-path"),
	["CLDMV/wisp-tests", "CLDMV/wisp-some-folder-deep"]
);
eq("consolidated is the single <parent>-embedded repo", embeddedRepoList(links, "wisp", "CLDMV", "consolidated"), ["CLDMV/wisp-embedded"]);
eq("an empty gitlink list yields the empty list the mint guard refuses", embeddedRepoList([], "wisp", "CLDMV", "per-path"), []);

// Probe failures classify as the HTTP status the API reported, and as 0 when
// no response was produced — only 404/403 mean "absent".
eq("probeStatus reads the status out of an api() error", probeStatus(new Error('GET  -> 404: {"message":"Not Found"}')), 404);
eq("probeStatus reads a 403 out of an api() error", probeStatus(new Error("GET  -> 403: forbidden")), 403);
eq("probeStatus reads a 5xx out of an api() error", probeStatus(new Error("GET  -> 502: bad gateway")), 502);
eq("probeStatus reports 0 for a failure with no response", probeStatus(new Error("fetch failed")), 0);
eq("probeStatus reports 0 for a non-error", probeStatus(undefined), 0);

// A 403 whose body is a rate-limit denial is transient, not an absence; only
// a plain 403 or a 404 reads as absent.
eq("probeAbsent reads a plain 403 as absent", probeAbsent(new Error("GET  -> 403: forbidden")), true);
eq(
	"probeAbsent reads a rate-limited 403 as transient",
	probeAbsent(new Error('GET  -> 403: {"message":"API rate limit exceeded for installation ID 12345"}')),
	false
);
eq("probeAbsent reads a 404 as absent", probeAbsent(new Error('GET  -> 404: {"message":"Not Found"}')), true);
eq("probeAbsent reads a 5xx as transient", probeAbsent(new Error("GET  -> 502: bad gateway")), false);
eq("probeAbsent reads a no-response failure as transient", probeAbsent(new Error("fetch failed")), false);

// ── The detect flow: every probe targets /installation with the JWT ────────
// An App JWT authenticates only the /app/* endpoints and
// GET /repos/{owner}/{repo}/installation, so the probes must hit
// /installation: 200 = installed with access, 404 = absent. api() is
// injected so each call's method, path, repo and token are recorded and the
// four outcomes can be stubbed.

const expectedJwt = createAppJwt(privatePem, "Iv1probe0123456789");
function probeStub(statusByRepo) {
	const calls = [];
	const impl = async (method, path, body, ctxArg) => {
		calls.push({ method, path, repo: ctxArg.repo, token: ctxArg.token });
		const status = statusByRepo[ctxArg.repo];
		if (status === 404) throw new Error(`GET ${path} -> 404: not found`);
		if (status === 401) throw new Error(`GET ${path} -> 401: bad credentials`);
		if (status === 403) throw new Error(`GET ${path} -> 403: {"message":"API rate limit exceeded"}`);
		return {};
	};
	return { calls, impl };
}

const detectCtx = { clientId: "Iv1probe0123456789", privateKey: privatePem, gitlinks: links, owner: "CLDMV", parentName: "wisp" };

{
	const { calls, impl } = probeStub({ "wisp-embedded": 200, "wisp-tests": 404, "wisp-some-folder-deep": 404 });
	const r = await detect({ ...detectCtx, api: impl });
	eq("a 200 on the consolidated probe resolves the consolidated convention", r, {
		convention: "consolidated",
		repositories: ["CLDMV/wisp-embedded"]
	});
	eq(
		"the consolidated probe hits /installation with the JWT",
		[calls[0].method, calls[0].path, calls[0].repo, calls[0].token],
		["GET", "/installation", "wisp-embedded", expectedJwt]
	);
	eq(
		"every probe call targets /installation with the JWT",
		calls.every((c) => c.method === "GET" && c.path === "/installation" && c.token === expectedJwt),
		true
	);
}
{
	const { calls, impl } = probeStub({ "wisp-embedded": 404 });
	const r = await detect({ ...detectCtx, api: impl });
	eq("a 404 on the consolidated probe falls back to per-path with all candidates verified", r, {
		convention: "per-path",
		repositories: ["CLDMV/wisp-tests", "CLDMV/wisp-some-folder-deep"]
	});
	eq(
		"the per-path fallback also probes /installation with the JWT",
		calls.every((c) => c.path === "/installation" && c.token === expectedJwt),
		true
	);
}
{
	const { impl } = probeStub({ "wisp-embedded": 404, "wisp-tests": 404 });
	let named = "";
	try {
		await detect({ ...detectCtx, api: impl });
	} catch (e) {
		named = e.message;
	}
	eq("a per-path candidate without access exits naming the repo", named.includes("App does not have access to CLDMV/wisp-tests"), true);
}
{
	const { impl } = probeStub({ "wisp-embedded": 401 });
	let rejected = "";
	try {
		await detect({ ...detectCtx, api: impl });
	} catch (e) {
		rejected = e.message;
	}
	eq(
		"a rejected JWT exits naming the credential, never as absence",
		rejected.includes("rejected the JWT") && rejected.includes("401"),
		true
	);
}
{
	const { impl } = probeStub({ "wisp-embedded": 403 });
	let transient = "";
	try {
		await detect({ ...detectCtx, api: impl });
	} catch (e) {
		transient = e.message;
	}
	eq("a rate-limited consolidated probe exits as transient, not absence", transient.startsWith("Could not probe"), true);
}

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll fetch-embedded-repos tests passed");
