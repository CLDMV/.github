// @Project: @cldmv/.github
// @Filename: /provenance-test-kit.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: CLDMV

// @fileoverview Shared helpers for the tests of reusable-attest.yml and
// reusable-provenance.yml: reading a step's script out of the YAML, building
// small npm tarballs, a stub npm registry whose answer per package is chosen by
// state, a stub `gh` with one shared release, and running a script in bash.
// Not a test itself.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

/** The `run:` script of a step (by id) in a job of a workflow file next to this one. */
export function stepScript(file, jobName, stepId) {
	const root = parseYaml(fs.readFileSync(path.join(here, file), "utf8"));
	const entry = (map, key) => map?.entries.find((e) => e.key === key)?.val;
	const steps = entry(entry(entry(root, "jobs"), jobName), "steps").items;
	const step = steps.find((s) => entry(s, "id")?.value === stepId);
	return entry(step, "run").value;
}

/** Replace a constant in a script; the constant must be there. */
export function swap(script, from, to) {
	if (!script.includes(from)) throw new Error(`script has no ${from}`);
	return script.replace(from, to);
}

/** Make a tarball the way npm packs one: package/package.json inside. */
export function makeTarball(dir, name, version, extra = "") {
	const work = path.join(dir, `pack-${name.replace(/[@/]/g, "_")}-${version}`);
	fs.mkdirSync(path.join(work, "package"), { recursive: true });
	fs.writeFileSync(path.join(work, "package", "package.json"), JSON.stringify({ name, version }));
	fs.writeFileSync(path.join(work, "package", "index.js"), `// ${name} ${extra}\n`);
	const file = path.join(dir, `${name.replace(/^@/, "").replaceAll("/", "-")}-${version}.tgz`);
	const r = spawnSync("tar", ["-czf", file, "-C", work, "package"]);
	if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
	return file;
}

/** A signed bundle as `gh attestation` writes it, with the in-toto subjects in the envelope. Subjects: { name, sha256?, sha512? }. */
export function bundleOf(subjects, extra = {}) {
	const statement = {
		_type: "https://in-toto.io/Statement/v1",
		subject: subjects.map((s) => ({
			name: s.name,
			digest: { ...(s.sha256 ? { sha256: s.sha256 } : {}), ...(s.sha512 ? { sha512: s.sha512 } : {}) }
		}))
	};
	return {
		...extra,
		dsseEnvelope: { payloadType: "application/vnd.in-toto+json", payload: Buffer.from(JSON.stringify(statement)).toString("base64") }
	};
}

export const sha256Of = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
export const sha512Of = (buf) => crypto.createHash("sha512").update(buf).digest("hex");

export const integrityOf = (buf) => `sha512-${crypto.createHash("sha512").update(buf).digest("base64")}`;

/**
 * A stub registry. Each package: { name, version, file, state } with state one of
 *  proof | proof-foreign | listed | absent | unknown | down | badjson.
 * Option delayMs delays the version document.
 */
export async function startNpm(packages) {
	const requests = [];
	const server = http.createServer((req, res) => {
		requests.push(req.url);
		const send = (status, body, type = "application/json") => {
			res.writeHead(status, { "content-type": type });
			res.end(body);
		};
		const base = `http://127.0.0.1:${server.address().port}`;
		const find = (enc) => packages.find((p) => p.name.replaceAll("/", "%2f") === enc);
		let m = req.url.match(/^\/tarball\/(.+)$/);
		if (m) {
			const p = packages.find((q) => path.basename(q.file) === decodeURIComponent(m[1]));
			return p
				? send(200, p.state === "proof-foreign" ? Buffer.from("someone else's file") : fs.readFileSync(p.file), "application/octet-stream")
				: send(404, "{}");
		}
		m = req.url.match(/^\/-\/npm\/v1\/attestations\/(.+)@([^@]+)$/);
		if (m) {
			const p = find(m[1]);
			if (!p || p.state === "down") return send(p ? 503 : 404, "{}");
			if (!/^proof/.test(p.state)) return send(404, "{}");
			const served = p.state === "proof-foreign" ? Buffer.from("someone else's file") : fs.readFileSync(p.file);
			const subject = { name: `pkg:npm/${p.name.replace(/^@/, "%40")}@${p.version}`, sha512: sha512Of(served) };
			return send(
				200,
				JSON.stringify({
					attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: bundleOf([subject], { by: "npm", package: p.name }) }]
				})
			);
		}
		m = req.url.match(/^\/([^/]+)$/);
		if (m) {
			const p = find(m[1]);
			if (!p || p.state === "unknown") return send(404, "{}");
			return send(p.state === "down" ? 503 : 200, JSON.stringify({ name: p.name }));
		}
		m = req.url.match(/^\/(.+)\/([^/]+)$/);
		if (m) {
			const p = find(m[1]);
			if (!p || p.state === "absent" || p.state === "unknown") return send(404, "{}");
			if (p.state === "down") return send(503, "{}");
			if (p.state === "badjson") return send(200, "not json{");
			const bytes = p.state === "proof-foreign" ? Buffer.from("someone else's file") : fs.readFileSync(p.file);
			const doc = {
				name: p.name,
				version: p.version,
				...(p.repo === undefined ? {} : { repository: p.repo }),
				dist: {
					tarball: `${base}/tarball/${path.basename(p.file)}`,
					integrity: integrityOf(bytes),
					...(/^proof/.test(p.state)
						? { attestations: { url: `${base}/-/npm/v1/attestations/x`, provenance: { predicateType: "https://slsa.dev/provenance/v1" } } }
						: {})
				}
			};
			const answer = () => send(200, JSON.stringify(doc));
			return p.delayMs ? setTimeout(answer, p.delayMs) : answer();
		}
		send(404, "{}");
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	return {
		port: server.address().port,
		requests,
		close: () => {
			server.closeAllConnections();
			server.close();
		}
	};
}

/**
 * A stub of GitHub's release downloads: /<repo>/releases/download/<tag>/<file> is
 * served (through a redirect, as GitHub does) from the files in `dir`. Option
 * status maps a file name to a status to answer with instead (for example 503).
 */
export async function startGithub(dir, { status = {} } = {}) {
	const requests = [];
	const server = http.createServer((req, res) => {
		requests.push(req.url);
		let m = req.url.match(/^\/cdn\/(.+)$/);
		if (m) {
			const file = path.join(dir, decodeURIComponent(m[1]));
			if (!fs.existsSync(file)) {
				res.writeHead(404);
				return res.end("{}");
			}
			res.writeHead(200, { "content-type": "application/octet-stream" });
			return res.end(fs.readFileSync(file));
		}
		m = req.url.match(/^\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/([^/]+)$/);
		if (!m) {
			res.writeHead(404);
			return res.end("{}");
		}
		const name = decodeURIComponent(m[1]);
		if (status[name]) {
			res.writeHead(status[name]);
			return res.end("{}");
		}
		if (!fs.existsSync(path.join(dir, name))) {
			res.writeHead(404);
			return res.end("Not Found");
		}
		res.writeHead(302, { location: `/cdn/${encodeURIComponent(name)}` });
		res.end();
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	return {
		port: server.address().port,
		requests,
		close: () => {
			server.closeAllConnections();
			server.close();
		}
	};
}

/** A stub gh with one shared release in <dir>/release (assets listed in <dir>/assets). */
export function writeGh(binDir) {
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(
		path.join(binDir, "gh"),
		`#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_DIR/gh.log"
case "$1 $2" in
	"api repos/"*) echo "commit $STUB_SHA" ;;
	"release view") [ -n "$STUB_VIEW_FAIL" ] && exit 1; cat "$STUB_DIR/assets" 2>/dev/null ;;
	"release upload")
		name=$(basename "$4")
		case " $* " in *" --clobber "*) clobber=1 ;; *) clobber= ;; esac
		if [ -z "$clobber" ] && grep -qxF "$name" "$STUB_DIR/assets" 2>/dev/null; then echo "HTTP 422: already exists" >&2; exit 1; fi
		mkdir -p "$STUB_DIR/release"
		cp "$4" "$STUB_DIR/release/$name"
		grep -qxF "$name" "$STUB_DIR/assets" 2>/dev/null || echo "$name" >> "$STUB_DIR/assets" ;;
	"release download")
		pattern=; dir=.
		while [ $# -gt 0 ]; do
			case "$1" in --pattern) pattern="$2"; shift ;; --dir) dir="$2"; shift ;; esac
			shift
		done
		[ -f "$STUB_DIR/release/$pattern" ] || { echo "no assets match" >&2; exit 1; }
		mkdir -p "$dir"
		cp "$STUB_DIR/release/$pattern" "$dir/$pattern" ;;
	"attestation verify") [ -n "$STUB_VERIFY_REFUSE" ] && { echo "verification failed" >&2; exit 1; }; exit 0 ;;
	*) exit 1 ;;
esac
exit 0
`,
		{ mode: 0o755 }
	);
}

/** Run a bash script; resolves with status, combined log, parsed GITHUB_OUTPUT and the summary text. */
export async function runBash(script, { dir, env = {}, killAfterMs = 0 }) {
	const output = path.join(dir, "github-output");
	const summary = path.join(dir, "github-summary");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(output, "");
	fs.writeFileSync(summary, "");
	const child = spawn("bash", ["-c", script], {
		env: {
			PATH: `${path.join(dir, "..", "bin")}${path.delimiter}${process.env.PATH}`,
			HOME: dir,
			GITHUB_OUTPUT: output,
			GITHUB_STEP_SUMMARY: summary,
			...env
		}
	});
	let log = "";
	child.stdout.on("data", (d) => (log += d));
	child.stderr.on("data", (d) => (log += d));
	const timer = killAfterMs ? setTimeout(() => child.kill("SIGKILL"), killAfterMs) : null;
	const status = await new Promise((r) => child.on("close", r));
	if (timer) clearTimeout(timer);
	const out = {};
	for (const line of fs.readFileSync(output, "utf8").split("\n")) {
		const at = line.indexOf("=");
		if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
	}
	return { status, log, out, summary: fs.readFileSync(summary, "utf8") };
}

export const warnings = (r) => r.log.split("\n").filter((l) => l.startsWith("::warning::"));
export const notices = (r) => r.log.split("\n").filter((l) => l.startsWith("::notice::"));

/** A scratch folder under PROVENANCE_TEST_TMP (or the repo's tmp/). */
export function scratchDir(prefix) {
	const root = process.env.PROVENANCE_TEST_TMP || path.join(here, "..", "..", "tmp");
	fs.mkdirSync(root, { recursive: true });
	return fs.mkdtempSync(path.join(root, `${prefix}-`));
}
