#!/usr/bin/env node
/**
 * @fileoverview Tests for match.mjs and lookup.mjs against a real HTTP server
 * on localhost standing in for a registry. The match step hands a packed file
 * on only when the registry's dist.integrity equals its sha512, never fails
 * the job, and always ends within its limits.
 * Run directly: `node match.test.mjs`. Exits non-zero on failure.
 * @module @cldmv/.github.npm.steps.publish-package.match.test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { integrityOf } from "./_impl.mjs";
import { LOOKUP_LIMIT_MS, LOOKUP_INTERVAL_MS, REQUEST_TIMEOUT_MS, packageUrl, versionUrl } from "./lookup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const matchScript = path.join(here, "match.mjs");

let failures = 0;
function ok(name, cond, detail = "") {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "match-test-"));
const tarball = path.join(scratch, "pkg-1.2.3.tgz");
fs.writeFileSync(tarball, "the packed bytes");
const GOOD = integrityOf(fs.readFileSync(tarball));
const OTHER = integrityOf(Buffer.from("something else"));

// The stand-in registry. `plan` decides what each path answers; `seen` records
// every request (path and authorization header).
let plan = () => ({ status: 404 });
const seen = [];
const server = http.createServer((req, res) => {
	seen.push({ url: req.url, auth: req.headers.authorization ?? "" });
	const answer = plan(req.url);
	if (answer.hang) return;
	if (answer.cut) {
		// Promise a longer body than is sent, then drop the connection.
		res.writeHead(200, { "content-type": "application/json", "content-length": "500" });
		res.write('{"dist": {"integ');
		setTimeout(() => res.destroy(), 20);
		return;
	}
	res.statusCode = answer.status ?? 200;
	for (const [k, v] of Object.entries(answer.headers ?? {})) res.setHeader(k, v);
	res.end(answer.body === undefined ? "" : typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const registry = `http://127.0.0.1:${server.address().port}`;
// A second server on another port is another origin: where a redirect leads.
const other = [];
const otherServer = http.createServer((req, res) => {
	other.push({ url: req.url, auth: req.headers.authorization ?? "" });
	res.setHeader("content-type", "application/json");
	res.end(JSON.stringify({ dist: { integrity: GOOD } }));
});
await new Promise((resolve) => otherServer.listen(0, "127.0.0.1", resolve));
const otherOrigin = `http://127.0.0.1:${otherServer.address().port}`;

const VERSION_PATH = "/@cldmv%2fpkg/1.2.3";
const DOC_PATH = "/@cldmv%2fpkg";
const versionDoc = (integrity) => ({ status: 200, body: integrity === undefined ? { name: "@cldmv/pkg" } : { dist: { integrity } } });
const packageDoc = (integrity) => ({
	status: 200,
	body: { versions: { "1.2.3": integrity === undefined ? {} : { dist: { integrity } } } }
});

function run(extra = {}) {
	seen.length = 0;
	other.length = 0;
	const dir = fs.mkdtempSync(path.join(scratch, "case-"));
	const outFile = path.join(dir, "github-output");
	fs.writeFileSync(outFile, "");
	const env = {
		PATH: process.env.PATH,
		HOME: dir,
		GITHUB_OUTPUT: outFile,
		PACKED_FILE: tarball,
		PACK_OUTCOME: "success",
		PACKAGE_NAME: "@cldmv/pkg",
		PACKAGE_VERSION: "1.2.3",
		REGISTRY_URL: registry,
		AUTH_TOKEN: "",
		MATCH_LIMIT_SECONDS: "3",
		MATCH_INTERVAL_SECONDS: "0.1",
		MATCH_REQUEST_TIMEOUT_SECONDS: "1",
		...extra
	};
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [matchScript], { env });
		let text = "";
		child.stdout.on("data", (d) => (text += d));
		child.stderr.on("data", (d) => (text += d));
		child.on("close", (status) => {
			const out = {};
			for (const line of fs.readFileSync(outFile, "utf8").split("\n")) {
				const at = line.indexOf("=");
				if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
			}
			resolve({
				status,
				out,
				text,
				ms: Date.now() - started,
				requests: [...seen],
				other: [...other],
				warnings: text.split("\n").filter((l) => l.startsWith("::warning::"))
			});
		});
	});
}

console.log("the limits:");
{
	ok(
		"the whole lookup may take 6 minutes, above npm's 5 minute document cache",
		LOOKUP_LIMIT_MS === 6 * 60 * 1000 && LOOKUP_LIMIT_MS > 5 * 60 * 1000
	);
	ok("a round every 10 s, a request limit of 15 s", LOOKUP_INTERVAL_MS === 10000 && REQUEST_TIMEOUT_MS === 15000);
	ok(
		"per-version URL: scoped name with %2f",
		versionUrl("https://registry.npmjs.org/", "@cldmv/pkg", "1.2.3") === "https://registry.npmjs.org/@cldmv%2fpkg/1.2.3"
	);
	ok("package document URL", packageUrl("https://registry.npmjs.org", "@cldmv/pkg") === "https://registry.npmjs.org/@cldmv%2fpkg");
	ok("an unscoped name is left alone", versionUrl("https://r.example", "pkg", "1.0.0") === "https://r.example/pkg/1.0.0");
}

console.log("served at once, digest equal:");
{
	plan = (url) => (url === VERSION_PATH ? versionDoc(GOOD) : { status: 500 });
	const r = await run();
	ok("exits 0 and hands the file on", r.status === 0 && r.out.tarball === tarball, JSON.stringify(r.out) + r.text);
	ok("one request, on the per-version URL", r.requests.length === 1 && r.requests[0].url === VERSION_PATH, JSON.stringify(r.requests));
	ok("no warning", r.warnings.length === 0, r.text);
	ok(
		"no token sent when the publish had none",
		r.requests.every((q) => q.auth === "")
	);
}

console.log("the token:");
{
	plan = (url) => (url === VERSION_PATH ? versionDoc(GOOD) : { status: 500 });
	const r = await run({ AUTH_TOKEN: "secret" });
	ok(
		"sent to the registry's own origin when the publish had one",
		r.requests[0]?.auth === "Bearer secret" && r.out.tarball === tarball,
		JSON.stringify(r.requests)
	);
	plan = (url) => (url === VERSION_PATH ? { status: 302, headers: { location: `${otherOrigin}${VERSION_PATH}` } } : { status: 500 });
	const redirected = await run({ AUTH_TOKEN: "secret" });
	ok(
		"a redirect to another origin is followed without the token",
		redirected.other.length >= 1 && redirected.other.every((q) => q.auth === "") && redirected.out.tarball === tarball,
		JSON.stringify({ other: redirected.other, out: redirected.out })
	);
	plan = (url) =>
		url === VERSION_PATH
			? { status: 302, headers: { location: "/redirected" } }
			: url === "/redirected"
				? versionDoc(GOOD)
				: { status: 500 };
	const same = await run({ AUTH_TOKEN: "secret" });
	ok(
		"a redirect inside the registry's origin keeps the token",
		same.requests.find((q) => q.url === "/redirected")?.auth === "Bearer secret" && same.out.tarball === tarball,
		JSON.stringify(same.requests)
	);
}

console.log("not there yet:");
{
	let n = 0;
	plan = (url) => (url === VERSION_PATH ? (++n < 4 ? { status: 404 } : versionDoc(GOOD)) : { status: 404 });
	const slow = await run();
	ok("404 for a while, then found: handed on", slow.out.tarball === tarball && slow.warnings.length === 0, slow.text);
	n = 0;
	plan = (url) => (url === VERSION_PATH ? (++n < 3 ? { status: 503 } : versionDoc(GOOD)) : { status: 502 });
	const five = await run();
	ok("5xx for a while, then found: handed on", five.out.tarball === tarball && five.warnings.length === 0, five.text);
	let late = 0;
	plan = () => ({ hang: ++late < 3 });
	const stalled = await run({ MATCH_REQUEST_TIMEOUT_SECONDS: "0.3" });
	ok(
		"requests that stall are cut at their own limit and retried",
		stalled.status === 0 && stalled.ms < 10000,
		`${stalled.ms} ms ${stalled.text}`
	);
}

console.log("the package document fallback:");
{
	plan = (url) => (url === VERSION_PATH ? versionDoc(undefined) : url === DOC_PATH ? packageDoc(GOOD) : { status: 404 });
	const r = await run();
	ok(
		"no integrity on the version document: read from the package document",
		r.out.tarball === tarball && r.requests.map((q) => q.url).join() === `${VERSION_PATH},${DOC_PATH}`,
		JSON.stringify(r.requests) + r.text
	);
	plan = (url) => (url === VERSION_PATH ? { status: 404 } : url === DOC_PATH ? packageDoc(GOOD) : { status: 404 });
	const notFound = await run();
	ok("a 404 on the version document falls back to the package document too", notFound.out.tarball === tarball);
}

console.log("answers that stop the lookup or give up:");
{
	plan = (url) => (url === VERSION_PATH ? versionDoc(OTHER) : { status: 404 });
	const wrong = await run();
	ok(
		"a different digest: stops at once, nothing handed on",
		wrong.out.tarball === "" && wrong.requests.length === 1 && wrong.ms < 2000,
		`${wrong.ms} ms ${JSON.stringify(wrong.requests)}`
	);
	ok(
		"  one warning showing both digests",
		wrong.warnings.length === 1 &&
			wrong.warnings[0].includes(GOOD) &&
			wrong.warnings[0].includes(OTHER) &&
			/differ/.test(wrong.warnings[0]),
		wrong.text
	);
	ok("  it says the package itself was published", /published/.test(wrong.warnings[0] ?? ""));

	for (const status of [401, 403]) {
		plan = () => ({ status });
		const refused = await run();
		ok(
			`HTTP ${status}: stops at once and says so`,
			refused.out.tarball === "" &&
				refused.requests.length === 1 &&
				refused.ms < 2000 &&
				refused.warnings.length === 1 &&
				refused.warnings[0].includes(`HTTP ${status}`) &&
				refused.warnings[0].includes(VERSION_PATH) &&
				/refused/.test(refused.warnings[0]),
			`${refused.ms} ms ${refused.text}`
		);
	}

	plan = () => ({ status: 404 });
	const never = await run({ MATCH_LIMIT_SECONDS: "1" });
	ok(
		"never found: ends at the limit, one warning naming status and path",
		never.out.tarball === "" &&
			never.ms < 8000 &&
			never.warnings.length === 1 &&
			never.warnings[0].includes("HTTP 404") &&
			never.warnings[0].includes(DOC_PATH),
		`${never.ms} ms ${never.text}`
	);

	plan = (url) => (url === VERSION_PATH ? versionDoc(undefined) : url === DOC_PATH ? packageDoc(undefined) : { status: 404 });
	const without = await run({ MATCH_LIMIT_SECONDS: "1" });
	ok(
		"served without any integrity: says so after the normal limit",
		without.out.tarball === "" &&
			without.warnings.length === 1 &&
			/without any sha512 integrity/.test(without.warnings[0]) &&
			without.ms >= 900,
		`${without.ms} ms ${without.text}`
	);

	plan = () => ({ hang: true });
	const hung = await run({ MATCH_LIMIT_SECONDS: "1", MATCH_REQUEST_TIMEOUT_SECONDS: "0.4" });
	ok(
		"a registry that never answers: the step still ends, outputs written, one warning",
		hung.status === 0 && hung.ms < 10000 && "tarball" in hung.out && hung.out.tarball === "" && hung.warnings.length === 1,
		`${hung.ms} ms ${hung.text}`
	);
}

console.log("what the message says:");
{
	plan = (url) =>
		url === VERSION_PATH
			? { status: 404 }
			: url === DOC_PATH
				? { status: 200, body: { versions: { "9.9.9": { dist: { integrity: OTHER } } } } }
				: { status: 404 };
	const unlisted = await run({ MATCH_LIMIT_SECONDS: "1" });
	ok(
		"a package document that does not list the version: not found, never 'serves the version'",
		unlisted.out.tarball === "" &&
			unlisted.warnings.length === 1 &&
			!/serves the version/.test(unlisted.warnings[0]) &&
			/does not list version 1\.2\.3 yet/.test(unlisted.warnings[0]),
		unlisted.text
	);
	plan = (url) =>
		url === VERSION_PATH ? { status: 404 } : url === DOC_PATH ? { status: 200, body: { versions: { "1.2.3": {} } } } : { status: 404 };
	const listed = await run({ MATCH_LIMIT_SECONDS: "1" });
	ok(
		"a package document that lists the version without an integrity: says it serves it without",
		listed.warnings.length === 1 &&
			/serves the version but without any sha512 integrity/.test(listed.warnings[0]) &&
			listed.warnings[0].includes(DOC_PATH),
		listed.text
	);
	plan = (url) => (url === VERSION_PATH ? { status: 200, body: '{"dist": {"integ' } : { status: 404 });
	const garbled = await run({ MATCH_LIMIT_SECONDS: "1" });
	ok(
		"a body that is not JSON has its own wording",
		garbled.out.tarball === "" &&
			garbled.warnings.length === 1 &&
			/could not be read \(cut off or not JSON\)/.test(garbled.warnings[0]) &&
			garbled.warnings[0].includes(VERSION_PATH) &&
			!/serves the version/.test(garbled.warnings[0]),
		garbled.text
	);
	plan = (url) => (url === VERSION_PATH ? { cut: true } : { status: 404 });
	const cut = await run({ MATCH_LIMIT_SECONDS: "1" });
	ok(
		"a reply that is cut off has the same wording",
		cut.out.tarball === "" && cut.warnings.length === 1 && /could not be read \(cut off or not JSON\)/.test(cut.warnings[0]),
		cut.text
	);
}

console.log("GitHub Packages answers 405 for the per-version URL:");
{
	plan = (url) => (url === VERSION_PATH ? { status: 405 } : url === DOC_PATH ? packageDoc(GOOD) : { status: 404 });
	const r = await run({ MATCH_INTERVAL_SECONDS: "30", MATCH_LIMIT_SECONDS: "60" });
	ok(
		"the package document is asked in the same round, without waiting for the next",
		r.out.tarball === tarball && r.requests.map((q) => q.url).join() === `${VERSION_PATH},${DOC_PATH}` && r.ms < 5000,
		`${r.ms} ms ${JSON.stringify(r.requests)} ${r.text}`
	);
	plan = (url) => (url === VERSION_PATH ? { status: 405 } : url === DOC_PATH ? { status: 404 } : { status: 404 });
	const never = await run({ MATCH_LIMIT_SECONDS: "1" });
	ok(
		"a 405 is not final and not an error of its own: the lookup keeps going to the limit",
		never.out.tarball === "" && never.requests.length > 2 && never.warnings.length === 1,
		never.text + JSON.stringify(never.requests)
	);
}

console.log("the pack step's part:");
{
	plan = () => ({ status: 500 });
	const none = await run({ PACKED_FILE: "", PACK_OUTCOME: "success" });
	ok(
		"no packed file after a handled pack failure: silent (pack already warned), nothing asked of the registry",
		none.out.tarball === "" && none.warnings.length === 0 && none.requests.length === 0,
		none.text
	);
	const crashed = await run({ PACKED_FILE: "", PACK_OUTCOME: "failure" });
	ok(
		"a pack step that did not complete: one warning",
		crashed.out.tarball === "" && crashed.warnings.length === 1 && /pack step did not complete/.test(crashed.warnings[0]),
		crashed.text
	);
	const gone = await run({ PACKED_FILE: path.join(scratch, "gone.tgz") });
	ok(
		"a packed file that is gone: one warning",
		gone.out.tarball === "" && gone.warnings.length === 1 && /is gone/.test(gone.warnings[0]),
		gone.text
	);
}

console.log("source:");
{
	const source = fs.readFileSync(path.join(here, "lookup.mjs"), "utf8");
	ok("the lookup uses fetch, not `npm view`", /fetch\(/.test(source) && !/npm view|spawn|exec/.test(source));
	ok("redirects are handled by hand", /redirect: "manual"/.test(source));
	ok("each request has its own abort timeout", /AbortSignal\.timeout/.test(source));
}

server.close();
otherServer.close();
fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
process.exit(0);
