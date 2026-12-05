/**
 * @fileoverview Tests for the installation-token revoke helper and the
 * build-and-test revoke wrapper: a 2xx revokes, a failed revoke warns and
 * reports false, an empty token is a no-op, and the wrapper passes the token
 * through its environment. Run: `node test.mjs`.
 * @module @cldmv/.github.actions.github.api.installation-token.test
 */

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { apiBase, revokeInstallationToken } from "./revoke.mjs";

const here = dirname(fileURLToPath(import.meta.url));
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

delete process.env.GITHUB_API_URL;
eq("github.com maps to the public API", apiBase("https://github.com"), "https://api.github.com");
eq("a trailing slash is normalized", apiBase("https://github.com/"), "https://api.github.com");
eq("an Enterprise host keeps its own API path", apiBase("https://ghe.example.com"), "https://ghe.example.com/api/v3");
process.env.GITHUB_API_URL = "http://ghe.example.com/api/v3";
eq("GITHUB_API_URL wins over the server-URL mapping", apiBase("https://github.com"), "http://ghe.example.com/api/v3");
delete process.env.GITHUB_API_URL;

const requests = [];
const server = createServer((req, res) => {
	requests.push({ method: req.method, url: req.url, auth: req.headers.authorization });
	// The 5xx case is keyed on the token so every request has the same shape.
	res.statusCode = req.headers.authorization === "Bearer tok-2" ? 500 : 204;
	res.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

eq("a 2xx revokes", await revokeInstallationToken(fetch, base, "tok-1"), true);
eq("…with a DELETE and the token as a bearer header", requests.at(-1), {
	method: "DELETE",
	url: "/api/v3/installation/token",
	auth: "Bearer tok-1"
});

eq("a 5xx reports failure without throwing", await revokeInstallationToken(fetch, base, "tok-2"), false);
eq("…and still sent the request", requests.at(-1).url, "/api/v3/installation/token");

let threw = 0;
eq(
	"a network error reports failure without throwing",
	await revokeInstallationToken(
		() => {
			threw++;
			throw new Error("boom");
		},
		base,
		"tok-3"
	),
	false
);
eq("…and called fetch", threw, 1);

eq("an empty token is a no-op", await revokeInstallationToken(fetch, base, ""), true);
eq("…with no request sent", requests.length, 2);

// The build-and-test wrapper reads the token from its environment and exits 0
// whatever the revoke returns. Spawned asynchronously: a synchronous spawn
// would block this process's event loop, and the in-process server could
// never answer the child's request.
const wrapper = join(here, "../../../npm/jobs/build-and-test/revoke-embedded-token.mjs");
const runWrapper = (env) =>
	new Promise((resolve) => {
		const child = spawn(process.execPath, [wrapper], { env, stdio: ["ignore", "pipe", "pipe"] });
		child.on("close", (code) => resolve(code));
	});

const run = await runWrapper({ ...process.env, GITHUB_SERVER_URL: base, EMBEDDED_TESTS_TOKEN: "tok-4" });
eq("the wrapper exits 0", run, 0);
eq("…and revoked the env token", requests.at(-1), {
	method: "DELETE",
	url: "/api/v3/installation/token",
	auth: "Bearer tok-4"
});

const runEmpty = await runWrapper({ ...process.env, GITHUB_SERVER_URL: base, EMBEDDED_TESTS_TOKEN: "" });
eq("the wrapper exits 0 with no token", runEmpty, 0);
eq("…and sent nothing", requests.length, 3);

server.close();

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll installation-token tests passed");
