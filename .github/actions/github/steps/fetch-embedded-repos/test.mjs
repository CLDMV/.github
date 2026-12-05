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
import { repoUrl, gitAuthEnv } from "../../../common/common/core.mjs";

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

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll fetch-embedded-repos tests passed");
