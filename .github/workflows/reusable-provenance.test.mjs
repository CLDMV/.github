// @Project: @cldmv/.github
// @Filename: /reusable-provenance.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: CLDMV

// @fileoverview reusable-provenance.yml (#765) attaches the provenance npm made
// during the publish. This checks the workflow's shape (one job, contents: write
// only, nothing packed or signed, no third-party action) and runs the real
// `run:` script from the YAML in bash against a local stub registry and a stub
// `gh`: the core release, satellites given as JSON or globs, a version that
// shows up late or never, a wrong checksum, a missing provenance entry, a
// refused verification, an asset that is already there, a failed upload, a
// satellite's own tag, a bad package name and a tarball URL on another host.
// Every negative case attaches nothing for that package and still attaches the
// others. Run: node reusable-provenance.test.mjs

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const text = fs.readFileSync(path.join(here, "reusable-provenance.yml"), "utf8");
const root = parseYaml(text);
const code = text
	.split("\n")
	.filter((line) => !/^\s*#/.test(line))
	.join("\n");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const entry = (map, key) => map?.entries.find((e) => e.key === key)?.val;
const scalar = (node) => (node && node.t === "scalar" ? node.value : undefined);
const jobs = entry(root, "jobs");
const job = entry(jobs, "attach");
const step = entry(job, "steps").items[0];
const script = scalar(entry(step, "run"));

console.log("shape:");
ok("one job, one step", jobs.entries.length === 1 && entry(job, "steps").items.length === 1);
ok(
	"the job holds contents: write and nothing else",
	JSON.stringify(Object.fromEntries(entry(job, "permissions").entries.map((e) => [e.key, scalar(e.val)]))) ===
		JSON.stringify({ contents: "write" })
);
ok("the workflow default is contents: read", scalar(entry(entry(root, "permissions"), "contents")) === "read");
ok("the job times out after 30 minutes", scalar(entry(job, "timeout-minutes")) === "30");
ok(
	"the step cannot fail the run, and has its own limit of 27 minutes",
	scalar(entry(step, "continue-on-error")) === "true" && scalar(entry(step, "timeout-minutes")) === "27"
);
ok(
	"the limits nest: hard stop 22 min, grace 1 min, gh calls 60 s, below the step limit",
	/hard_total=1320\n/.test(script) && /final_grace=60\n/.test(script) && /gh_limit=60\n/.test(script)
);
ok(
	"every gh call is wrapped in timeout",
	(() => {
		const calls = script
			.split("\n")
			.filter(
				(l) => /\bgh (api|attestation verify|release (view|upload|download))\b/.test(l) && !/^\s*#|verify_lines|reason=|echo /.test(l)
			);
		return calls.length === 7 && calls.every((l) => l.includes('timeout "$gh_limit" gh '));
	})()
);
ok(
	"no action is used (no checkout, no third-party action, no generator)",
	!/^\s*-?\s*uses:/m.test(code) && !/slsa-framework|actions\//.test(code)
);
ok("no id-token, no attestations permission", !/id-token|attestations:|actions: read/.test(code));
ok(
	"nothing is packed, published or signed",
	!/^\s*(npm|pnpm|yarn)\s+(pack|publish|ci|install)/m.test(script) &&
		!/gh attestation (sign|create)|cosign|actions\/attest/.test(script) &&
		/gh attestation verify/.test(script)
);
ok("no ${{ }} expression sits inside the script", !/\$\{\{/.test(script));
ok(
	"the caller's inputs are kept",
	["tag", "package_name", "node_version", "extra_packages", "runs_on"].every((k) =>
		entry(entry(entry(root, "on"), "workflow_call").entries[0].val, k)
	)
);
ok(
	"node_version says it is unused",
	/unused/i.test(scalar(entry(entry(entry(entry(root, "on"), "workflow_call").entries[0].val, "node_version"), "description")) ?? "")
);
ok("upload never clobbers", !/--clobber/.test(script));

// ── Running the real script ─────────────────────────────────────────────────

const scratchRoot = process.env.PROVENANCE_TEST_TMP || path.join(here, "..", "..", "tmp");
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, "reusable-provenance-test-"));
const stubDir = path.join(scratch, "bin");
fs.mkdirSync(stubDir);
fs.writeFileSync(
	path.join(stubDir, "gh"),
	`#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_GH_LOG"
S="$STUB_UPLOADED/.."
# Prints how many times this counter was bumped before now.
bumped() { c=$(cat "$S/$1" 2>/dev/null || echo 0); echo $((c + 1)) > "$S/$1"; echo "$c"; }
case "$1 $2" in
	"api repos/"*)
		if [ -n "$STUB_API_HANG" ]; then exec sleep 30; fi
		case "$2" in
			*/git/ref/tags/*) c=$(bumped ref-count); [ "$c" -lt "\${STUB_REF_FAILS:-0}" ] && exit 1; if [ -n "$STUB_ANNOTATED" ]; then echo "tag $STUB_TAGSHA"; else echo "commit $STUB_SHA"; fi ;;
			*/git/tags/*) echo "commit $STUB_SHA" ;;
			*) exit 1 ;;
		esac ;;
	"release view")
		printf '%s\\n' "$STUB_ASSETS"
		[ -n "$STUB_RACE" ] && [ -f "$S/raced" ] && printf '%s\\n' "$STUB_RACE" ;;
	"release upload")
		if [ -n "$STUB_UPLOAD_HANG" ]; then exec sleep 30; fi
		if [ -n "$STUB_UPLOAD_FAIL" ]; then case "$4" in *$STUB_UPLOAD_FAIL*) echo "HTTP 500" >&2; exit 1 ;; esac; fi
		c=$(bumped upload-count); [ "$c" -lt "\${STUB_UPLOAD_FAILS:-0}" ] && { echo "HTTP 502" >&2; exit 1; }
		if [ -n "$STUB_RACE" ] && [ ! -f "$S/raced" ]; then touch "$S/raced"; echo "HTTP 422 already exists" >&2; exit 1; fi
		cp "$4" "$STUB_UPLOADED/$(basename "$4")" ;;
	"release download")
		pattern=; dir=.
		while [ $# -gt 0 ]; do case "$1" in --pattern) pattern="$2"; shift ;; --dir) dir="$2"; shift ;; esac; shift; done
		[ -n "$STUB_EXISTING" ] && [ -f "$STUB_EXISTING/$pattern" ] || exit 1
		mkdir -p "$dir"
		cp "$STUB_EXISTING/$pattern" "$dir/$pattern" ;;
	"attestation verify")
		[ -f "$3" ] && [ -f "$5" ] || exit 2
		if [ -n "$STUB_VERIFY_HANG" ]; then case "$*" in *$STUB_VERIFY_HANG*) exec sleep 30 ;; esac; fi
		if [ -n "$STUB_TRUST_FAILS" ]; then c=$(bumped trust-count); [ "$c" -lt "$STUB_TRUST_FAILS" ] && { echo "Error: no valid Sigstore verifiers could be initialized" >&2; exit 1; }; fi
		if [ -n "$STUB_VERIFY_FAIL" ]; then case "$*" in *$STUB_VERIFY_FAIL*) echo "verification failed" >&2; exit 1 ;; esac; fi ;;
	*) exit 1 ;;
esac
exit 0
`,
	{ mode: 0o755 }
);

const SHA = "cd60a746235f2800274f42c2511e658e5fc0e455";
const TAGSHA = "ce5e32bd4bd38f87aab8896d6b5532fa4536be7e";
const bundleOf = (name) => ({ mediaType: "application/vnd.dev.sigstore.bundle+json;version=0.2", package: name, nested: { a: [1, 2] } });
const bundleFor = (subjects) => ({
	dsseEnvelope: {
		payloadType: "application/vnd.in-toto+json",
		payload: Buffer.from(JSON.stringify({ subject: subjects.map((x) => ({ name: x.name, digest: { sha512: x.sha512 } })) })).toString(
			"base64"
		)
	}
});
const integrityOf = (buf) => `sha512-${crypto.createHash("sha512").update(buf).digest("base64")}`;
const tgzName = (name, version) => `${name.replace(/^@/, "").replaceAll("/", "-")}-${version}.tgz`;

/**
 * Starts a registry holding the given packages. Options per package:
 * lateBy (version requests answered 404 first), never, integrity,
 * noAttestations (the endpoint answers 404), noDistAttestations (the version
 * document lists none), attStatus (n requests answered 503), attBadJson,
 * attNoSlsa (n requests answered without the SLSA entry), tarStatus (n
 * tarball requests answered 500), tarCut (n tarball requests cut off),
 * onlyOldPredicate, tarballUrl.
 */
async function startRegistry(packages, version) {
	const log = [];
	const state = new Map();
	const bump = (kind, name) => {
		const key = `${kind}:${name}`;
		state.set(key, (state.get(key) ?? 0) + 1);
		return state.get(key);
	};
	const server = http.createServer((req, res) => {
		log.push(req.url);
		const sendLater = (p, fn) => (p.delayMs ? setTimeout(fn, p.delayMs) : fn());
		const send = (status, body, type = "application/json") => {
			res.writeHead(status, { "content-type": type });
			res.end(body);
		};
		const base = `http://127.0.0.1:${server.address().port}`;
		let m = req.url.match(/^\/tarball\/(.+)$/);
		if (m) {
			const p = packages.find((q) => tgzName(q.name, version) === decodeURIComponent(m[1]));
			if (!p) return send(404, "{}");
			const n = bump("tar", p.name);
			if (n <= (p.tarStatus ?? 0)) return send(500, "{}");
			if (n <= (p.tarStatus ?? 0) + (p.tarCut ?? 0)) return send(200, p.bytes.subarray(0, 5), "application/octet-stream");
			return send(200, p.bytes, "application/octet-stream");
		}
		m = req.url.match(/^\/-\/npm\/v1\/attestations\/(.+)@([^@]+)$/);
		if (m) {
			const p = packages.find((q) => q.name.replaceAll("/", "%2f") === m[1]);
			if (!p || p.noAttestations) return send(404, "{}");
			const n = bump("att", p.name);
			if (n <= (p.attStatus ?? 0)) return send(503, "{}");
			if (n <= (p.attStatus ?? 0) + (p.attBadJson ?? 0)) return send(200, "not json{");
			const list = [{ predicateType: "https://slsa.dev/provenance/v0.2", bundle: { old: true } }];
			if (!p.onlyOldPredicate && n > (p.attStatus ?? 0) + (p.attBadJson ?? 0) + (p.attNoSlsa ?? 0))
				list.push({ predicateType: "https://slsa.dev/provenance/v1", bundle: bundleOf(p.name) });
			return send(200, JSON.stringify({ attestations: list }));
		}
		m = req.url.match(/^\/([^/]+)$/);
		if (m) {
			const p = packages.find((q) => q.name.replaceAll("/", "%2f") === m[1]);
			return p && !p.unknown ? send(200, JSON.stringify({ name: p.name })) : send(404, "{}");
		}
		m = req.url.match(/^\/(.+)\/([^/]+)$/);
		if (m) {
			const p = packages.find((q) => q.name.replaceAll("/", "%2f") === m[1]);
			if (!p || p.never || p.unknown) return send(404, "{}");
			const n = bump("ver", p.name);
			if (n <= (p.lateBy ?? 0)) return send(404, "{}");
			return sendLater(p, () =>
				send(
					200,
					JSON.stringify({
						name: p.name,
						version: p.wrongVersion ?? version,
						dist: {
							tarball: p.tarballUrl ?? `${base}/tarball/${tgzName(p.name, version)}`,
							integrity: p.integrity ?? integrityOf(p.bytes),
							...(p.noDistAttestations
								? {}
								: {
										attestations: {
											url: `${base}/-/npm/v1/attestations/x`,
											provenance: { predicateType: "https://slsa.dev/provenance/v1" }
										}
									})
						}
					})
				)
			);
		}
		send(404, "{}");
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	return { server, log, port: server.address().port };
}

let caseNo = 0;
async function run({
	tag = "v3.0.1",
	packageName = "@cldmv/uuid",
	extra = "",
	packages,
	env = {},
	total = 3,
	interval = 0.2,
	hard = 1320,
	ghLimit = 5
}) {
	const version = tag.includes("@") && !tag.startsWith("v") ? tag.slice(tag.lastIndexOf("@") + 1) : tag.replace(/^v/, "");
	const reg = await startRegistry(
		packages.map((p) => ({ bytes: Buffer.from(`tarball of ${p.name}`), ...p })),
		version
	);
	const dir = path.join(scratch, `case-${++caseNo}`);
	const temp = path.join(dir, "runner-temp");
	const uploaded = path.join(dir, "uploaded");
	fs.mkdirSync(temp, { recursive: true });
	fs.mkdirSync(uploaded);
	const files = { output: path.join(dir, "output"), summary: path.join(dir, "summary"), ghLog: path.join(dir, "gh.log") };
	for (const f of Object.values(files)) fs.writeFileSync(f, "");
	let s = script;
	const replace = (from, to) => {
		if (!s.includes(from)) throw new Error(`script has no ${from}`);
		s = s.replace(from, to);
	};
	replace('registry="https://registry.npmjs.org"', `registry="http://127.0.0.1:${reg.port}"`);
	replace("poll_interval=15", `poll_interval=${interval}`);
	replace("hard_total=1320", `hard_total=${hard}`);
	replace("gh_limit=60", `gh_limit=${ghLimit}`);
	replace("poll_total=1200", `poll_total=${total}`);
	const child = spawn("bash", ["-c", s], {
		env: {
			PATH: `${stubDir}${path.delimiter}${process.env.PATH}`,
			HOME: scratch,
			RUNNER_TEMP: temp,
			GITHUB_STEP_SUMMARY: files.summary,
			STUB_GH_LOG: files.ghLog,
			STUB_UPLOADED: uploaded,
			STUB_SHA: SHA,
			STUB_TAGSHA: TAGSHA,
			GH_TOKEN: "x",
			REPO: "CLDMV/example",
			TAG: tag,
			PACKAGE_NAME: packageName,
			EXTRA_PACKAGES: extra,
			...env
		}
	});
	let log = "";
	child.stdout.on("data", (d) => (log += d));
	child.stderr.on("data", (d) => (log += d));
	const status = await new Promise((r) => child.on("close", r));
	reg.server.closeAllConnections();
	reg.server.close();
	const gh = fs.readFileSync(files.ghLog, "utf8").trim().split("\n").filter(Boolean);
	return {
		status,
		log,
		summary: fs.readFileSync(files.summary, "utf8"),
		gh,
		uploads: gh.filter((l) => l.startsWith("release upload")),
		verifies: gh.filter((l) => l.startsWith("attestation verify")),
		uploaded: fs.readdirSync(uploaded).sort(),
		uploadedDir: uploaded,
		requests: reg.log
	};
}

const file = (name, version = "3.0.1") => `${tgzName(name, version)}.intoto.jsonl`;
const warnings = (r) => r.log.split("\n").filter((l) => l.startsWith("::warning::"));
const sat = JSON.stringify([
	{ name: "@cldmv/uuid-i18n", dir: "dist-packages/i18n" },
	{ name: "@cldmv/uuid-types", dir: "dist-packages/types" }
]);
const three = [{ name: "@cldmv/uuid" }, { name: "@cldmv/uuid-i18n" }, { name: "@cldmv/uuid-types" }];

console.log("core release:");
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }] });
	ok("exit 0", r.status === 0, r.log);
	ok("the file is uploaded under npm pack's name + .intoto.jsonl", r.uploaded.join() === file("@cldmv/uuid"), r.uploaded.join());
	ok(
		"the upload names the tag, the file, the repo and no --clobber",
		/^release upload v3\.0\.1 \S+cldmv-uuid-3\.0\.1\.tgz\.intoto\.jsonl --repo CLDMV\/example$/.test(r.uploads[0] ?? ""),
		r.uploads.join("\n")
	);
	const content = fs.readFileSync(path.join(r.uploadedDir, file("@cldmv/uuid")), "utf8");
	ok("the file is the SLSA v1 bundle as one compact line", content === `${JSON.stringify(bundleOf("@cldmv/uuid"))}\n`, content);
	const v = r.verifies[0] ?? "";
	ok(
		"it was verified first with the repo, signer workflow, sha512 and the tag's commit",
		/^attestation verify \S+cldmv-uuid-3\.0\.1\.tgz --bundle \S+\.intoto\.jsonl --digest-alg sha512 --repo CLDMV\/example --signer-workflow CLDMV\/\.github\/\.github\/workflows\/reusable-publishing\.yml --source-digest cd60a746235f2800274f42c2511e658e5fc0e455$/.test(
			v
		),
		v
	);
	ok(
		"verify ran before upload",
		r.gh.findIndex((l) => l.startsWith("attestation verify")) < r.gh.findIndex((l) => l.startsWith("release upload"))
	);
	ok(
		"the registry was asked for the version and the attestations with %2f",
		r.requests.includes("/@cldmv%2fuuid/3.0.1") && r.requests.includes("/-/npm/v1/attestations/@cldmv%2fuuid@3.0.1"),
		r.requests.join(" ")
	);
	ok(
		"the commit is read through git/ref/tags",
		r.gh.some((l) => l === 'api repos/CLDMV/example/git/ref/tags/v3.0.1 --jq .object.type + " " + .object.sha'),
		r.gh.join("\n")
	);
	ok(
		"the summary shows the file and a command to check a download",
		r.summary.includes(file("@cldmv/uuid")) &&
			r.summary.includes("npm pack @cldmv/uuid@3.0.1") &&
			r.summary.includes(
				"gh attestation verify cldmv-uuid-3.0.1.tgz --bundle cldmv-uuid-3.0.1.tgz.intoto.jsonl --digest-alg sha512 --repo CLDMV/example"
			) &&
			r.summary.includes(`--source-digest ${SHA}`),
		r.summary
	);
	ok("no warnings", warnings(r).length === 0, r.log);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }], env: { STUB_ANNOTATED: "1" } });
	ok(
		"an annotated tag is dereferenced to its commit",
		r.uploaded.length === 1 && r.verifies[0].endsWith(`--source-digest ${SHA}`) && r.gh.some((l) => l.includes(`git/tags/${TAGSHA}`)),
		r.gh.join("\n")
	);
}

console.log("core + JSON satellites:");
{
	const r = await run({ extra: sat, packages: three });
	ok(
		"one file per package",
		r.status === 0 &&
			r.uploaded.join() ===
				["@cldmv/uuid", "@cldmv/uuid-i18n", "@cldmv/uuid-types"]
					.map((n) => file(n))
					.sort()
					.join(),
		r.uploaded.join() + r.log
	);
	ok("three uploads, three verifications", r.uploads.length === 3 && r.verifies.length === 3);
}

console.log("satellites as globs:");
{
	const r = await run({ extra: "dist-packages/*", packages: [{ name: "@cldmv/uuid" }] });
	ok("core is attached", r.status === 0 && r.uploaded.join() === file("@cldmv/uuid"), r.log);
	ok(
		"one warning says the satellites have no file",
		warnings(r).length === 1 && /globs/.test(warnings(r)[0]) && /globs/.test(r.summary),
		r.log
	);
}
{
	const r = await run({ extra: "[not json", packages: [{ name: "@cldmv/uuid" }] });
	ok("invalid JSON: core attached, one warning", r.uploaded.length === 1 && warnings(r).length === 1 && /JSON/.test(warnings(r)[0]), r.log);
}

console.log("waiting for the registry:");
{
	const r = await run({ packages: [{ name: "@cldmv/uuid", lateBy: 3 }], total: 10 });
	ok("a version that appears after a few polls is attached", r.uploaded.length === 1 && warnings(r).length === 0, r.log);
	ok("it asked more than once", r.requests.filter((u) => u === "/@cldmv%2fuuid/3.0.1").length === 4, r.requests.join(" "));
}
{
	const t0 = Date.now();
	const r = await run({
		extra: sat,
		packages: [{ name: "@cldmv/uuid", never: true }, { name: "@cldmv/uuid-i18n" }, { name: "@cldmv/uuid-types" }],
		total: 1
	});
	ok(
		"a version that never appears: nothing for that package, the others attached",
		r.status === 0 && r.uploaded.join() === [file("@cldmv/uuid-i18n"), file("@cldmv/uuid-types")].join(),
		r.uploaded.join() + r.log
	);
	ok(
		"one warning naming the package and the reason",
		warnings(r).length === 1 && /@cldmv\/uuid@3\.0\.1: not on npm in time/.test(warnings(r)[0]) && /not on npm in time/.test(r.summary),
		r.log
	);
	ok("the wait ends with the total", Date.now() - t0 < 8000);
}

console.log("negative cases (each attaches nothing for that package, still attaches the others):");
const negative = async (name, bad, expected, extraOpts = {}) => {
	const packages = three.map((p) => (p.name === "@cldmv/uuid-i18n" ? { ...p, ...bad } : p));
	const r = await run({ extra: sat, packages, ...extraOpts });
	const want = ["@cldmv/uuid", "@cldmv/uuid-types"]
		.map((n) => file(n))
		.sort()
		.join();
	ok(`${name}: the others are attached, status 0`, r.status === 0 && r.uploaded.join() === want, r.uploaded.join() + "\n" + r.log);
	ok(
		`${name}: one warning and a summary line naming the package and the reason`,
		warnings(r).length === 1 &&
			warnings(r)[0].includes("@cldmv/uuid-i18n@3.0.1") &&
			warnings(r)[0].includes(expected) &&
			r.summary.includes("@cldmv/uuid-i18n@3.0.1") &&
			r.summary.includes(expected),
		warnings(r).join("\n") + r.summary
	);
	return r;
};
await negative("wrong checksum", { integrity: integrityOf(Buffer.from("something else")) }, "checksum differs");
await negative("no provenance entry", { onlyOldPredicate: true }, "could not be read");
await negative("no attestations at all", { noAttestations: true }, "could not be read");
{
	// The foreign host is a real listener of its own, so a download from it would be counted.
	let foreignHits = 0;
	const foreign = http.createServer((req, res) => {
		foreignHits++;
		res.writeHead(200, { "content-type": "application/octet-stream" });
		res.end("tarball of @cldmv/uuid-i18n");
	});
	await new Promise((r) => foreign.listen(0, "127.0.0.1", r));
	await negative("tarball URL on another host", { tarballUrl: `http://127.0.0.1:${foreign.address().port}/x/-/x-3.0.1.tgz` }, "is not on");
	foreign.closeAllConnections();
	foreign.close();
	ok("nothing was requested from that host", foreignHits === 0, `${foreignHits} request(s)`);
}
{
	const r = await negative("gh refuses", {}, "verification refused", { env: { STUB_VERIFY_FAIL: "uuid-i18n" } });
	ok("the refused file never reaches upload", !r.uploads.some((l) => l.includes("uuid-i18n")));
}
await negative("upload fails", {}, "upload failed", { env: { STUB_UPLOAD_FAIL: "uuid-i18n" } });

console.log("asset already on the release:");
{
	// npm's own file for uuid-i18n, as an earlier run attached it: its subject carries the tarball's sha512.
	const existing = path.join(scratch, "existing");
	fs.mkdirSync(existing, { recursive: true });
	fs.writeFileSync(
		path.join(existing, file("@cldmv/uuid-i18n")),
		JSON.stringify(
			bundleFor([
				{
					name: "pkg:npm/%40cldmv/uuid-i18n@3.0.1",
					sha512: crypto.createHash("sha512").update("tarball of @cldmv/uuid-i18n").digest("hex")
				}
			])
		)
	);
	const r = await run({
		extra: sat,
		packages: three,
		env: { STUB_ASSETS: `${file("@cldmv/uuid-i18n")}\nother.txt`, STUB_EXISTING: existing }
	});
	ok(
		"it is left alone, the others are attached",
		r.status === 0 &&
			r.uploaded.join() ===
				["@cldmv/uuid", "@cldmv/uuid-types"]
					.map((n) => file(n))
					.sort()
					.join(),
		r.uploaded.join() + r.log
	);
	ok(
		"a notice says so and it is no warning",
		/::notice::.*uuid-i18n.*left alone/.test(r.log) && warnings(r).length === 0 && /left alone/.test(r.summary),
		r.log
	);
	ok("no upload names that file", !r.uploads.some((l) => l.includes("uuid-i18n")));
}

console.log("bad package name:");
{
	const r = await run({
		packageName: "@cldmv/uuid;rm -rf x",
		extra: sat,
		packages: [{ name: "@cldmv/uuid-i18n" }, { name: "@cldmv/uuid-types" }]
	});
	ok(
		"no request for the bad name, the satellites are attached",
		r.status === 0 && r.uploaded.length === 2 && !r.requests.some((u) => /rm|;/.test(u)),
		r.uploaded.join() + r.log + r.requests.join(" ")
	);
	ok("one warning", warnings(r).length === 1 && /not a valid npm package name/.test(warnings(r)[0]), r.log);
}
{
	const r = await run({
		extra: JSON.stringify([{ name: "../etc/passwd" }, { name: "@cldmv/uuid-types" }]),
		packages: [{ name: "@cldmv/uuid" }, { name: "@cldmv/uuid-types" }]
	});
	ok(
		"a bad satellite name is skipped with a warning, the rest attached",
		r.uploaded.length === 2 && warnings(r).length === 1 && !r.requests.some((u) => u.includes("etc")),
		r.log
	);
}

console.log("a satellite's own tag:");
{
	const tag = "@cldmv/uuid-i18n@3.0.1";
	const r = await run({ tag, extra: sat, packages: three });
	ok(
		"a listed satellite: only that package, one file",
		r.status === 0 && r.uploaded.join() === file("@cldmv/uuid-i18n"),
		r.uploaded.join() + r.log
	);
	ok(
		"no request for the other packages",
		r.requests.every((u) => !u.includes("uuid-types") && !/\/@cldmv%2fuuid\//.test(u)),
		r.requests.join(" ")
	);
	ok(
		"the tag with its slash and @ reaches gh release upload intact",
		r.uploads[0].startsWith(`release upload ${tag} `) && r.uploads[0].endsWith("--repo CLDMV/example"),
		r.uploads[0]
	);
	ok(
		"the commit is read from that tag, with @ encoded and the slash kept",
		r.gh.some((l) => l.startsWith("api repos/CLDMV/example/git/ref/tags/%40cldmv/uuid-i18n%403.0.1 ")),
		r.gh.join("\n")
	);
	ok("verification uses that tag's commit", r.verifies.length === 1 && r.verifies[0].endsWith(`--source-digest ${SHA}`));
	ok("no warnings", warnings(r).length === 0, r.log);
}
{
	const r = await run({ tag: "@cldmv/uuid-i18n@3.0.1", extra: sat, packages: three, env: { STUB_ANNOTATED: "1" } });
	ok("an annotated satellite tag is dereferenced", r.uploaded.length === 1 && r.gh.some((l) => l.includes(`git/tags/${TAGSHA}`)));
}
{
	const r = await run({ tag: "@cldmv/other@3.0.1", extra: sat, packages: three });
	ok(
		"an unlisted satellite is skipped with a notice",
		r.status === 0 &&
			r.uploaded.length === 0 &&
			r.gh.length === 0 &&
			r.requests.length === 0 &&
			/::notice::/.test(r.log) &&
			warnings(r).length === 0,
		r.log
	);
	ok("the summary says why", /not one of the satellites/.test(r.summary), r.summary);
}
for (const extra of ["", "dist-packages/*"]) {
	const r = await run({ tag: "@cldmv/uuid-i18n@3.0.1", extra, packages: three });
	ok(
		`a satellite tag with extra_packages ${JSON.stringify(extra)} is skipped`,
		r.status === 0 && r.uploaded.length === 0 && r.requests.length === 0 && /::notice::/.test(r.log),
		r.log
	);
}
{
	const r = await run({ tag: "release-12", packages: three });
	ok(
		"any other tag is skipped with a notice",
		r.status === 0 && r.uploaded.length === 0 && r.gh.length === 0 && /::notice::/.test(r.log),
		r.log
	);
}
{
	const r = await run({ tag: "v1.2.3 --clobber", packages: three });
	ok("a tag with extra words is skipped", r.uploaded.length === 0 && r.gh.length === 0, r.log);
}

console.log("retries and waiting for npm's provenance:");
const count = (r, prefix) => r.requests.filter((u) => u.startsWith(prefix)).length;
const others = ["@cldmv/uuid", "@cldmv/uuid-types"]
	.map((n) => file(n))
	.sort()
	.join();
const withBad = (bad) => three.map((p) => (p.name === "@cldmv/uuid-i18n" ? { ...p, ...bad } : p));
{
	const r = await run({ extra: sat, packages: withBad({ noDistAttestations: true }) });
	ok(
		"a version document without provenance: a notice at once (no warning), the others attached",
		r.status === 0 &&
			r.uploaded.join() === others &&
			warnings(r).length === 0 &&
			/::notice::provenance: @cldmv\/uuid-i18n@3\.0\.1: npm has none/.test(r.log) &&
			/npm has no provenance for these/.test(r.summary),
		r.log
	);
	ok(
		"no tarball and no attestations request for it",
		!r.requests.some((u) => u.includes("uuid-i18n") && !u.startsWith("/@cldmv%2fuuid-i18n/")),
		r.requests.join(" ")
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid", attStatus: 1, attBadJson: 1, attNoSlsa: 1 }], total: 0 });
	ok(
		"a 503, unreadable JSON and a missing SLSA entry are retried, even with the wait already over",
		r.uploaded.length === 1 && count(r, "/-/npm/v1/attestations/") === 4 && warnings(r).length === 0,
		r.log + r.requests.join(" ")
	);
}
{
	const r = await run({ extra: sat, packages: withBad({ attStatus: 4 }), total: 0 });
	ok(
		"still failing after the 4 tries: one warning with the status, the others attached",
		r.uploaded.join() === others &&
			warnings(r).length === 1 &&
			/uuid-i18n@3\.0\.1: npm's provenance could not be read \(HTTP 503\)/.test(warnings(r)[0]),
		r.log
	);
	ok(
		"exactly 4 attestation requests for it",
		r.requests.filter((u) => u.includes("attestations/@cldmv%2fuuid-i18n@")).length === 4,
		r.requests.join(" ")
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid", attStatus: 6 }], total: 8 });
	ok(
		"provenance that shows up late, inside the wait, is attached",
		r.uploaded.length === 1 && count(r, "/-/npm/v1/attestations/") === 7,
		r.log + r.requests.join(" ")
	);
}
{
	const r = await run({ extra: sat, packages: withBad({ attNoSlsa: 99 }), total: 0 });
	ok(
		"an entry list that never has the SLSA entry ends as no provenance",
		r.uploaded.join() === others &&
			/uuid-i18n@3\.0\.1: npm's provenance could not be read \(the attestations hold no SLSA/.test(warnings(r)[0] ?? ""),
		r.log
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid", tarStatus: 1, tarCut: 2 }], total: 0 });
	ok(
		"a failed and two cut-off downloads are tried again",
		r.uploaded.length === 1 && count(r, "/tarball/") === 4 && warnings(r).length === 0,
		r.log + r.requests.join(" ")
	);
}
{
	const r = await run({ extra: sat, packages: withBad({ tarCut: 99 }), total: 0 });
	ok(
		"downloads that stay cut off end as checksum differs after 4 tries",
		r.uploaded.join() === others &&
			/uuid-i18n@3\.0\.1: checksum differs/.test(warnings(r)[0] ?? "") &&
			r.requests.filter((u) => u.includes("uuid-i18n-3.0.1.tgz")).length === 4,
		r.log
	);
}
{
	const r = await run({ extra: sat, packages: withBad({ tarStatus: 99 }), total: 0 });
	ok(
		"downloads that keep failing: one warning, 4 tries",
		r.uploaded.join() === others &&
			/could not be downloaded/.test(warnings(r)[0] ?? "") &&
			r.requests.filter((u) => u.includes("uuid-i18n-3.0.1.tgz")).length === 4,
		r.log
	);
}
{
	const r = await run({ extra: sat, packages: withBad({ integrity: integrityOf(Buffer.from("other")) }), total: 0 });
	ok(
		"a complete file with another checksum is still checksum differs after the tries",
		/checksum differs/.test(warnings(r)[0] ?? "") && r.requests.filter((u) => u.includes("uuid-i18n-3.0.1.tgz")).length === 4,
		r.log
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid", never: true }], total: 0 });
	ok("a version that never appears is still asked for 4 times", count(r, "/@cldmv%2fuuid/3.0.1") === 4 && warnings(r).length === 1, r.log);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }], total: 0, env: { STUB_REF_FAILS: "2" } });
	ok(
		"the tag's commit lookup is retried",
		r.uploaded.length === 1 && r.gh.filter((l) => l.includes("git/ref/tags/")).length === 3 && warnings(r).length === 0,
		r.log + r.gh.join("\n")
	);
}
{
	const r = await run({ extra: sat, packages: three, total: 0, env: { STUB_REF_FAILS: "99" } });
	ok(
		"a lookup that keeps failing: 4 tries, nothing attached, one warning per package",
		r.status === 0 &&
			r.uploaded.length === 0 &&
			r.uploads.length === 0 &&
			r.gh.filter((l) => l.includes("git/ref/tags/")).length === 4 &&
			warnings(r).length === 3 &&
			warnings(r).every((w) => /verification refused/.test(w)),
		r.log
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid", attStatus: 99 }], total: 0, interval: 0.6, hard: 1 });
	const n = count(r, "/-/npm/v1/attestations/");
	ok(
		"after the hard limit nothing is retried, even before 4 tries",
		n >= 1 && n < 4 && r.uploaded.length === 0 && warnings(r).length === 1,
		`${n} requests\n${r.log}`
	);
}

console.log("build metadata in the version:");
{
	const r = await run({ tag: "v1.2.3+b5", packages: [{ name: "@cldmv/uuid" }] });
	ok(
		"the + is encoded in the registry URLs",
		r.requests.includes("/@cldmv%2fuuid/1.2.3%2Bb5") && r.requests.includes("/-/npm/v1/attestations/@cldmv%2fuuid@1.2.3%2Bb5"),
		r.requests.join(" ")
	);
	ok(
		"the file keeps the + and the tag reaches gh intact",
		r.uploaded.join() === file("@cldmv/uuid", "1.2.3+b5") && r.uploads[0].startsWith("release upload v1.2.3+b5 "),
		r.log + r.uploads.join()
	);
	ok(
		"the commit lookup encodes it",
		r.gh.some((l) => l.includes("git/ref/tags/v1.2.3%2Bb5 ")),
		r.gh.join("\n")
	);
}

console.log("time limits, retried verify and upload, and extra_packages shapes:");
{
	const t0 = Date.now();
	const r = await run({ packages: [{ name: "@cldmv/uuid", delayMs: 6000 }], total: 0, hard: 2 });
	ok(
		"a request is capped by the time left to the hard stop",
		Date.now() - t0 < 4500 && warnings(r).length === 1 && r.uploaded.length === 0,
		`${Date.now() - t0} ms\n${r.log}`
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid", wrongVersion: "9.9.9" }], total: 0 });
	ok(
		"a version document for another version doesn't count as listed",
		r.uploaded.length === 0 && /not on npm in time/.test(warnings(r)[0] ?? "") && r.verifies.length === 0,
		r.log
	);
}
{
	const r = await run({
		extra: JSON.stringify([
			{ name: "@cldmv/uuid-i18n", dir: "a" },
			{ name: "@cldmv/uuid-i18n", dir: "b" },
			{ name: "@cldmv/uuid", dir: "c" }
		]),
		packages: three
	});
	ok(
		"a package named twice is handled once",
		r.status === 0 &&
			r.uploads.length === 2 &&
			r.verifies.length === 2 &&
			count(r, "/@cldmv%2fuuid-i18n/") === 1 &&
			warnings(r).length === 0,
		r.uploads.join("\n") + r.log
	);
}
{
	const r = await run({ extra: sat, packages: withBad({ attStatus: 0 }), ghLimit: 1, env: { STUB_VERIFY_HANG: "uuid-i18n" } });
	ok(
		"a gh that hangs is stopped and reported as a timeout, the others attached",
		r.status === 0 &&
			r.uploaded.join() === others &&
			/uuid-i18n@3\.0\.1: verification timed out/.test(warnings(r)[0] ?? "") &&
			warnings(r).length === 1,
		r.log
	);
	ok("a hanging verify is tried 4 times", r.verifies.filter((l) => l.includes("uuid-i18n")).length === 4, r.verifies.join("\n"));
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }], ghLimit: 1, env: { STUB_UPLOAD_HANG: "1" } });
	ok(
		"a hanging upload ends as upload failed after 4 tries",
		r.status === 0 && r.uploaded.length === 0 && /upload failed/.test(warnings(r)[0] ?? "") && r.uploads.length === 4,
		r.log + r.uploads.join("\n")
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }], ghLimit: 1, total: 0, env: { STUB_API_HANG: "1" } });
	ok(
		"a hanging commit lookup ends as verification refused after 4 tries",
		r.uploaded.length === 0 &&
			r.gh.filter((l) => l.includes("git/ref/tags/")).length === 4 &&
			/verification refused/.test(warnings(r)[0] ?? ""),
		r.log
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }], env: { STUB_TRUST_FAILS: "2" } });
	ok(
		"an unreachable trust root that recovers: attached, no warning",
		r.uploaded.length === 1 && r.verifies.length === 3 && warnings(r).length === 0,
		r.log + r.verifies.join("\n")
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }], env: { STUB_TRUST_FAILS: "99" } });
	ok(
		"an unreachable trust root that doesn't recover has its own reason after 4 tries",
		r.uploaded.length === 0 &&
			r.verifies.length === 4 &&
			/trust root could not be reached/.test(warnings(r)[0] ?? "") &&
			!/refused/.test(warnings(r)[0]),
		r.log
	);
}
{
	const r = await run({ extra: sat, packages: three, env: { STUB_VERIFY_FAIL: "uuid-i18n" } });
	ok(
		"a real refusal is tried 4 times and ends as verification refused",
		r.verifies.filter((l) => l.includes("uuid-i18n")).length === 4 &&
			/uuid-i18n@3\.0\.1: verification refused/.test(warnings(r)[0] ?? "") &&
			r.uploaded.length === 2,
		r.log
	);
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }], env: { STUB_UPLOAD_FAILS: "1" } });
	ok(
		"an upload that works on the second try is attached",
		r.uploaded.length === 1 && r.uploads.length === 2 && warnings(r).length === 0,
		r.log + r.uploads.join("\n")
	);
	ok("the release is checked before each upload try", r.gh.filter((l) => l.startsWith("release view")).length >= 3, r.gh.join("\n"));
}
{
	const r = await run({ packages: [{ name: "@cldmv/uuid" }], env: { STUB_RACE: file("@cldmv/uuid") } });
	ok(
		"an asset that appears while uploading is left alone, no warning",
		r.status === 0 &&
			r.uploaded.length === 0 &&
			r.uploads.length === 1 &&
			/::notice::.*while this ran; left alone/.test(r.log) &&
			warnings(r).length === 0 &&
			/left alone/.test(r.summary),
		r.log
	);
}
{
	const r = await run({
		extra: JSON.stringify([{ dir: "dist-packages/i18n" }, { name: "@cldmv/uuid-types", dir: "t" }, "text", { name: 5, dir: "x" }]),
		packages: three
	});
	ok(
		"entries without a name each get a warning, the named ones are attached",
		r.uploaded.join() ===
			["@cldmv/uuid", "@cldmv/uuid-types"]
				.map((n) => file(n))
				.sort()
				.join() &&
			warnings(r).length === 3 &&
			/no name \(\{"dir":"dist-packages\/i18n"\}\)/.test(warnings(r)[0]),
		r.log
	);
}
{
	const r = await run({ extra: JSON.stringify({ name: "@cldmv/uuid-types", dir: "t" }), packages: three });
	ok(
		"a single object is accepted",
		r.uploaded.join() === [file("@cldmv/uuid"), file("@cldmv/uuid-types")].sort().join() && warnings(r).length === 0,
		r.log
	);
	const s = await run({ tag: "@cldmv/uuid-types@3.0.1", extra: JSON.stringify({ name: "@cldmv/uuid-types", dir: "t" }), packages: three });
	ok("and its own tag is handled", s.uploaded.join() === file("@cldmv/uuid-types"), s.log);
}

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
