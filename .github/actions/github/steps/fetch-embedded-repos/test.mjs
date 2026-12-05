/**
 * @fileoverview Tests for the embedded-repo clone authentication helpers
 * (clone-auth.mjs) and the git mechanism they rely on: a clone authenticated
 * with a process-level extraheader leaves the token out of the clone's
 * .git/config (a tokenized remote URL would put it there). Run: `node test.mjs`.
 * @module @cldmv/.github.actions.github.steps.fetch-embedded-repos.test
 */

import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { cloneAuthArgs, plainUrl } from "./clone-auth.mjs";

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

eq("https server + token → one process-level extraheader", cloneAuthArgs("https://github.com", "tok"), [
	"-c",
	`http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from("x-access-token:tok").toString("base64")}`
]);
eq("no token → no auth args", cloneAuthArgs("https://github.com", ""), []);
eq("file:// server → no auth args", cloneAuthArgs("file:///srv", "tok"), []);
eq("trailing slash on the server is normalized", cloneAuthArgs("https://github.com/", "tok"), cloneAuthArgs("https://github.com", "tok"));
eq("plain clone URL carries no token", plainUrl("https://github.com", "CLDMV/rummage-tests"), "https://github.com/CLDMV/rummage-tests.git");

// The mechanism the helpers rely on: git applies a process-level `-c` config
// to the clone command only — it never writes it into the clone's
// .git/config, unlike a tokenized remote URL.
const tmp = mkdtempSync(join(tmpdir(), "clone-auth-"));
try {
	const bare = join(tmp, "srv.git");
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { env: gitEnv(tmp) });
	const src = join(tmp, "src");
	execFileSync("git", ["init", "-q", "-b", "main", src], { env: gitEnv(tmp) });
	writeFileSync(join(src, "file.txt"), "x\n");
	execFileSync("git", ["-C", src, "add", "-A"], { env: gitEnv(tmp) });
	execFileSync("git", ["-C", src, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { env: gitEnv(tmp) });
	execFileSync("git", ["-C", src, "push", "-q", bare, "main"], { env: gitEnv(tmp) });

	const dest = join(tmp, "cloned");
	execFileSync("git", [...cloneAuthArgs("https://github.com", "secret-token"), "clone", "--no-checkout", "--quiet", bare, dest], {
		env: gitEnv(tmp)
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
