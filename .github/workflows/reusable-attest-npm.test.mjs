// @Project: @cldmv/.github
// @Filename: /reusable-attest-npm.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: CLDMV

// @fileoverview reusable-attest.yml signs only what npm has no provenance for.
// This runs the real "Leave out what npm has provenance for" step against a
// stub registry: npm has the proof (left out, quickly), the version is listed
// without provenance (kept), the version is missing with npm publishing on, off
// or unknown, the registry cannot be reached or answers nonsense (left out, a
// warning, never signed on doubt), a foreign file under the same name (kept when
// npm publishing is off), both artifact layouts, and a step that is killed
// half way (nothing is left to sign). The report step is run for the "npm has
// them all" and "npm could not be asked" outcomes.
// Run: node reusable-attest-npm.test.mjs

import fs from "node:fs";
import path from "node:path";
import {
	stepScript,
	swap,
	makeTarball,
	startNpm,
	startGithub,
	bundleOf,
	sha256Of,
	sha512Of,
	runBash,
	warnings,
	notices,
	scratchDir
} from "./provenance-test-kit.mjs";
import { parseYaml } from "./yaml-subset.mjs";

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const here = path.dirname(new URL(import.meta.url).pathname);
const text = fs.readFileSync(path.join(here, "reusable-attest.yml"), "utf8");
const root = parseYaml(text);
const entry = (map, key) => map?.entries.find((e) => e.key === key)?.val;
const scalar = (node) => (node && node.t === "scalar" ? node.value : undefined);
const sign = entry(entry(root, "jobs"), "sign");
const steps = entry(sign, "steps").items;
const ids = steps.map((s) => scalar(entry(s, "id")));
const stepOf = (id) => steps[ids.indexOf(id)];

console.log("shape:");
ok(
	"the step sits between the download and the choice of tarballs",
	ids.indexOf("download") + 1 === ids.indexOf("npmcheck") && ids.indexOf("npmcheck") + 1 === ids.indexOf("select"),
	ids.join()
);
ok(
	"it can't fail the run and has its own limit",
	scalar(entry(stepOf("npmcheck"), "continue-on-error")) === "true" && scalar(entry(stepOf("npmcheck"), "timeout-minutes")) === "6"
);
ok("no ${{ }} expression sits inside its script", !/\$\{\{/.test(scalar(entry(stepOf("npmcheck"), "run"))));
ok(
	"publish_to_npm reaches it through env",
	/\$\{\{ inputs\.publish_to_npm \}\}/.test(scalar(entry(entry(stepOf("npmcheck"), "env"), "PUBLISH_TO_NPM")))
);
ok(
	"the input defaults to empty (unknown)",
	scalar(entry(entry(entry(entry(root, "on"), "workflow_call").entries[0].val, "publish_to_npm"), "default")) === "" &&
		scalar(entry(entry(entry(entry(root, "on"), "workflow_call").entries[0].val, "publish_to_npm"), "type")) === "string"
);
ok(
	"choosing the tarballs needs the check to have succeeded, and the attest step needs a chosen tarball",
	/steps\.npmcheck\.outcome == 'success'/.test(scalar(entry(stepOf("select"), "if"))) &&
		/steps\.select\.outputs\.count != '0'/.test(scalar(entry(stepOf("attest"), "if")))
);
ok(
	"the report gets what the check found",
	["NPM_USED", "NPM_DROPPED", "NPM_COVERED", "NPM_ARTIFACTS"].every((k) => entry(entry(stepOf("report"), "env"), k))
);
ok(
	"the signing job still holds only id-token and attestations",
	JSON.stringify(entry(sign, "permissions").entries.map((e) => e.key)) === JSON.stringify(["id-token", "attestations"])
);

const scratch = scratchDir("attest-npm-test");
const filterScript = stepScript("reusable-attest.yml", "sign", "npmcheck");
const selectScript = stepScript("reusable-attest.yml", "sign", "select");
const reportScript = stepScript("reusable-attest.yml", "sign", "report");
let n = 0;

/**
 * Lay out the tarballs and run the step. pkgs: { name, state, folder, version }.
 * Returns the result plus what is left in the published folder and the selection.
 */
async function run(pkgs, { npm = "", killAfterMs = 0, tries, release = {}, releaseStatus = {} } = {}) {
	const dir = path.join(scratch, "bin-parent", `case-${++n}`);
	const temp = path.join(dir, "temp");
	const tarballs = path.join(dir, "tarballs");
	const relDir = path.join(dir, "release");
	fs.mkdirSync(tarballs, { recursive: true });
	fs.mkdirSync(relDir, { recursive: true });
	const digests = {};
	const list = pkgs.map((p) => {
		const version = p.version ?? "1.0.0";
		const file = makeTarball(tarballs, p.name, version);
		const target = path.join(temp, "published", p.folder ?? "published-npm", path.basename(file));
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(file, target);
		const bytes = fs.readFileSync(file);
		digests[path.basename(file)] = { sha256: sha256Of(bytes), sha512: sha512Of(bytes) };
		return { ...p, version, file };
	});
	const files = typeof release === "function" ? release(digests) : release;
	for (const [name, body] of Object.entries(files))
		fs.writeFileSync(path.join(relDir, name), typeof body === "string" ? body : JSON.stringify(body));
	const reg = await startNpm(list);
	const gh = await startGithub(relDir, { status: releaseStatus });
	let script = swap(filterScript, 'registry="https://registry.npmjs.org"', `registry="http://127.0.0.1:${reg.port}"`);
	script = swap(script, 'github="https://github.com"', `github="http://127.0.0.1:${gh.port}"`);
	script = swap(script, "pause=2", "pause=0.05");
	if (tries) script = swap(script, "tries=3", `tries=${tries}`);
	const t0 = Date.now();
	const r = await runBash(script, {
		dir,
		env: { RUNNER_TEMP: temp, PUBLISH_TO_NPM: npm, VERSION: "1.0.0", REPO: "CLDMV/uuid" },
		killAfterMs
	});
	const took = Date.now() - t0;
	reg.close();
	gh.close();
	const left = [];
	const walk = (d) => {
		for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
			if (e.isDirectory()) walk(path.join(d, e.name));
			else if (e.name.endsWith(".tgz")) left.push(path.relative(path.join(temp, "published"), path.join(d, e.name)));
		}
	};
	walk(path.join(temp, "published"));
	const sel = await runBash(selectScript, { dir: path.join(dir, "select"), env: { RUNNER_TEMP: temp } });
	return {
		...r,
		took,
		left: left.sort(),
		count: sel.out.count,
		names: sel.out.names,
		requests: reg.requests,
		releaseRequests: gh.requests,
		dir,
		temp,
		digests
	};
}

const ours = (r, ...files) =>
	r.left
		.map((f) => path.basename(f))
		.sort()
		.join() === files.sort().join();

console.log("npm has the provenance:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }]);
	ok("the tarball is left out and nothing is left to sign", r.status === 0 && r.left.length === 0 && r.count === "0", r.log);
	ok(
		"a notice and a summary line say npm's own provenance is used",
		notices(r).some((l) => /npm's own provenance is used for @cldmv\/uuid@1\.0\.0/.test(l)) &&
			/npm's own provenance is used for @cldmv\/uuid@1\.0\.0/.test(r.summary),
		r.log
	);
	ok("no warning, and the step is quick", warnings(r).length === 0 && r.took < 5000, `${r.took} ms ${r.log}`);
	ok("outputs say what was used", r.out.used === "@cldmv/uuid@1.0.0" && r.out.dropped === "0", JSON.stringify(r.out));
}
{
	const report = await runBash(reportScript, {
		dir: path.join(scratch, "bin-parent", "report-1"),
		env: {
			VERSION_OK: "true",
			DOWNLOAD: "success",
			SELECT: "success",
			COUNT: "0",
			NPMCHECK: "success",
			NPM_USED: "@cldmv/uuid@1.0.0",
			NPM_DROPPED: "0",
			ATTEST: "skipped",
			BUNDLE: "skipped",
			HANDOFF: "skipped",
			FILE: "",
			REPO: "CLDMV/x",
			RUNNER_TEMP: path.join(scratch, "bin-parent", "report-temp")
		}
	});
	ok(
		"the report ends cleanly: signed=false, no 'No tarball' warning",
		report.status === 0 &&
			report.out.signed === "false" &&
			warnings(report).length === 0 &&
			!/No tarball/.test(report.log + report.summary),
		report.log
	);
}
{
	const report = await runBash(reportScript, {
		dir: path.join(scratch, "bin-parent", "report-2"),
		env: {
			VERSION_OK: "true",
			DOWNLOAD: "success",
			SELECT: "success",
			COUNT: "0",
			NPMCHECK: "failure",
			NPM_USED: "",
			NPM_DROPPED: "",
			ATTEST: "skipped",
			BUNDLE: "skipped",
			HANDOFF: "skipped",
			FILE: "",
			REPO: "CLDMV/x",
			RUNNER_TEMP: path.join(scratch, "bin-parent", "report-temp")
		}
	});
	ok(
		"a step that failed or timed out: unsigned, one warning, signed=false",
		report.out.signed === "false" &&
			warnings(report).length === 1 &&
			/could not be checked against npm and the release/.test(warnings(report)[0]),
		report.log
	);
}
{
	const report = await runBash(reportScript, {
		dir: path.join(scratch, "bin-parent", "report-3"),
		env: {
			VERSION_OK: "true",
			DOWNLOAD: "success",
			SELECT: "success",
			COUNT: "0",
			ATTEST: "skipped",
			BUNDLE: "skipped",
			HANDOFF: "skipped",
			FILE: "",
			REPO: "CLDMV/x",
			RUNNER_TEMP: path.join(scratch, "bin-parent", "report-temp")
		}
	});
	ok(
		"with none of the new variables the old 'No tarball' warning stays",
		warnings(report).length === 1 && /No tarball was handed over/.test(warnings(report)[0]),
		report.log
	);
}

console.log("npm lists the version without provenance:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }]);
	ok(
		"kept, so it is signed",
		ours(r, "cldmv-uuid-1.0.0.tgz") && r.count === "1" && warnings(r).length === 0 && notices(r).length === 0,
		r.log
	);
}

console.log("npm doesn't list the version:");
for (const [npm, label] of [
	["", "unknown"],
	["true", "on"]
]) {
	const r = await run([{ name: "@cldmv/uuid", state: "absent" }], { npm });
	ok(
		`npm publishing ${label}: left out with a warning, nothing is signed`,
		r.left.length === 0 &&
			r.count === "0" &&
			warnings(r).length === 1 &&
			/doesn't list this version/.test(warnings(r)[0]) &&
			r.out.dropped === "1",
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "absent" }], { npm: "false" });
	ok("npm publishing off: kept, so it is signed", ours(r, "cldmv-uuid-1.0.0.tgz") && warnings(r).length === 0, r.log);
}

console.log("doubt:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "down" }], { npm: "false" });
	ok(
		"a registry that answers 503: left out after 3 tries, a warning, nothing signed (even with npm off)",
		r.left.length === 0 &&
			r.count === "0" &&
			r.requests.length === 3 &&
			warnings(r).length === 1 &&
			/npm could not be asked \(HTTP 503\)/.test(warnings(r)[0]),
		r.log + r.requests.join(" ")
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "badjson" }]);
	ok("an unreadable answer is doubt too", r.left.length === 0 && warnings(r).length === 1 && r.requests.length === 3, r.log);
}
{
	const dir = path.join(scratch, "bin-parent", "unreachable");
	const temp = path.join(dir, "temp");
	const file = makeTarball(path.join(dir, "t"), "@cldmv/uuid", "1.0.0");
	fs.mkdirSync(path.join(temp, "published", "published-npm"), { recursive: true });
	fs.copyFileSync(file, path.join(temp, "published", "published-npm", path.basename(file)));
	const script = swap(
		swap(filterScript, 'registry="https://registry.npmjs.org"', 'registry="http://127.0.0.1:9"'),
		"pause=2",
		"pause=0.05"
	);
	const r = await runBash(script, { dir, env: { RUNNER_TEMP: temp, VERSION: "1.0.0", REPO: "CLDMV/uuid" } });
	ok(
		"a registry that can't be reached is not 'npm has none'",
		r.status === 0 &&
			!fs.existsSync(path.join(temp, "published", "published-npm", path.basename(file))) &&
			warnings(r).length === 1 &&
			/could not be asked/.test(warnings(r)[0]),
		r.log
	);
}
{
	const dir = path.join(scratch, "bin-parent", "badmeta");
	const temp = path.join(dir, "temp");
	fs.mkdirSync(path.join(temp, "published"), { recursive: true });
	fs.writeFileSync(path.join(temp, "published", "junk-1.0.0.tgz"), "not a tarball");
	const script = swap(filterScript, 'registry="https://registry.npmjs.org"', 'registry="http://127.0.0.1:9"');
	const q = await runBash(script, { dir, env: { RUNNER_TEMP: temp, VERSION: "1.0.0", REPO: "CLDMV/uuid" } });
	ok(
		"a tarball whose name and version can't be read is not signed",
		!fs.existsSync(path.join(temp, "published", "junk-1.0.0.tgz")) &&
			warnings(q).length === 1 &&
			/could not be read from the tarball/.test(warnings(q)[0]),
		q.log
	);
}

console.log("a foreign file under the same name (npm publishing off):");
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof-foreign", repo: "git+https://github.com/someone/else.git" }], { npm: "false" });
	ok(
		"npm's proof is for another file of another repository: ours is kept",
		ours(r, "cldmv-uuid-1.0.0.tgz") && warnings(r).length === 0 && notices(r).length === 0,
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], { npm: "false" });
	ok("npm's proof is for this very file: left out even with npm off", r.left.length === 0 && r.out.used === "@cldmv/uuid@1.0.0", r.log);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof-foreign" }], { npm: "true" });
	ok("with npm on, npm's file is the served one: left out", r.left.length === 0 && r.out.used === "@cldmv/uuid@1.0.0", r.log);
}

console.log("several packages and both layouts:");
{
	const r = await run(
		[
			{ name: "@cldmv/uuid", state: "proof", folder: "published-npm" },
			{ name: "@cldmv/uuid-i18n", state: "listed", folder: "published-npm-dist-packages-i18n" },
			{ name: "@cldmv/uuid-types", state: "down", folder: "published-npm-dist-packages-types" },
			{ name: "@cldmv/uuid-extra", state: "absent", folder: "published-npm-dist-packages-extra" }
		],
		{ npm: "true" }
	);
	ok(
		"each package is decided on its own, folders kept",
		ours(r, "cldmv-uuid-i18n-1.0.0.tgz") && r.left[0].startsWith("published-npm-dist-packages-i18n/") && r.count === "1",
		r.left.join() + r.log
	);
	ok(
		"one warning each for the unreachable and the missing, a notice for npm's",
		warnings(r).length === 2 && notices(r).length === 1 && r.out.dropped === "2",
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed", folder: "" }]);
	ok("a single flat artifact is handled", ours(r, "cldmv-uuid-1.0.0.tgz") && r.left[0] === "cldmv-uuid-1.0.0.tgz", r.log);
}
{
	const r = await run([
		{ name: "@cldmv/uuid", state: "listed", folder: "published-npm" },
		{ name: "@cldmv/uuid", state: "listed", folder: "published-ghp" }
	]);
	ok("the same package from npm and GitHub Packages: both are decided alike and kept", r.left.length === 2, r.left.join());
}
{
	const r = await run([{ name: "@cldmv/uuid", version: "1.2.3+b5", state: "proof" }]);
	ok(
		"a version with build metadata is asked for with %2B",
		r.requests.includes("/@cldmv%2fuuid/1.2.3%2Bb5") && r.left.length === 0,
		r.requests.join(" ")
	);
}

console.log("fail closed:");
{
	const r = await run(
		[
			{ name: "@cldmv/uuid", state: "listed", delayMs: 6000 },
			{ name: "@cldmv/uuid-i18n", state: "listed", folder: "published-npm-dist-packages-i18n" }
		],
		{ killAfterMs: 1500 }
	);
	ok("a step that is killed half way leaves nothing at all to sign", r.left.length === 0 && r.count === "0", r.left.join() + r.log);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed", delayMs: 6000 }], { killAfterMs: 1500 });
	ok("killed while asking about the only package: nothing is left to sign", r.left.length === 0 && r.count === "0", r.left.join() + r.log);
}

console.log("npm publishing off, npm lists the version with a proof but other bytes:");
{
	const same = [
		"git+https://github.com/CLDMV/uuid.git",
		"https://github.com/cldmv/UUID",
		"git@github.com:CLDMV/uuid.git",
		"github:CLDMV/uuid",
		"CLDMV/uuid",
		"ssh://git@github.com/CLDMV/uuid.git",
		"git://github.com/CLDMV/uuid.git/"
	];
	for (const repo of [...same.map((x) => x), { type: "git", url: "git+ssh://git@github.com/CLDMV/uuid.git" }]) {
		const r = await run([{ name: "@cldmv/uuid", state: "proof-foreign", repo }], { npm: "false" });
		ok(
			`this repository (${typeof repo === "string" ? repo : repo.url}): npm's proof counts, ours is left out`,
			r.left.length === 0 && r.out.used === "@cldmv/uuid@1.0.0" && warnings(r).length === 0,
			r.log
		);
	}
	const other = await run([{ name: "@cldmv/uuid", state: "proof-foreign", repo: { url: "git+https://github.com/CLDMV/uuid-fork.git" } }], {
		npm: "false"
	});
	ok("another repository: ours is kept and signed", ours(other, "cldmv-uuid-1.0.0.tgz") && warnings(other).length === 0, other.log);
	const none = await run([{ name: "@cldmv/uuid", state: "proof-foreign" }], { npm: "false" });
	ok(
		"no repository field: doubt, nothing is signed, one warning",
		none.left.length === 0 &&
			none.count === "0" &&
			warnings(none).length === 1 &&
			/names no repository/.test(warnings(none)[0]) &&
			none.out.dropped === "1",
		none.log
	);
	const empty = await run([{ name: "@cldmv/uuid", state: "proof-foreign", repo: {} }], { npm: "false" });
	ok("a repository object without a url is the same doubt", empty.left.length === 0 && warnings(empty).length === 1, empty.log);
	const on = await run([{ name: "@cldmv/uuid", state: "proof-foreign", repo: "git+https://github.com/someone/else.git" }], { npm: "true" });
	ok(
		"with npm publishing on, the repository is not asked: npm's file is the served one",
		on.left.length === 0 && on.out.used === "@cldmv/uuid@1.0.0",
		on.log
	);
}

console.log("one lookup per name@version:");
{
	const r = await run([
		{ name: "@cldmv/uuid", state: "listed", folder: "published-npm" },
		{ name: "@cldmv/uuid", state: "listed", folder: "published-ghp" },
		{ name: "@cldmv/uuid-i18n", state: "listed", folder: "published-npm-dist-packages-i18n" }
	]);
	const asked = (url) => r.requests.filter((u) => u === url).length;
	ok(
		"the npm and the GitHub Packages tarball share one request",
		asked("/@cldmv%2fuuid/1.0.0") === 1 && asked("/@cldmv%2fuuid-i18n/1.0.0") === 1 && r.left.length === 3,
		r.requests.join(" ")
	);
	const down = await run([
		{ name: "@cldmv/uuid", state: "down", folder: "published-npm" },
		{ name: "@cldmv/uuid", state: "down", folder: "published-ghp" }
	]);
	ok(
		"an unreachable registry is asked 3 times for the package, not 3 times per tarball; both are left out",
		down.requests.length === 3 && down.left.length === 0 && warnings(down).length === 2,
		down.requests.join(" ")
	);
}

console.log("the release is the memory:");
const one = (d, name = "cldmv-uuid-1.0.0.tgz") => ({ [`${name}.intoto.jsonl`]: bundleOf([{ name, sha256: d[name].sha256 }]) });
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }], { release: (d) => one(d) });
	ok(
		"its own file is on the release for these very bytes: left out, a notice, no warning",
		r.left.length === 0 &&
			r.count === "0" &&
			warnings(r).length === 0 &&
			notices(r).some((l) => /already has cldmv-uuid-1\.0\.0\.tgz\.intoto\.jsonl; not signed again/.test(l)) &&
			r.out.covered === "@cldmv/uuid@1.0.0" &&
			/already has provenance for @cldmv\/uuid@1\.0\.0/.test(r.summary),
		r.log
	);
	ok(
		"the request follows GitHub's redirect",
		r.releaseRequests.some((u) => u.startsWith("/cdn/")),
		r.releaseRequests.join(" ")
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }], {
		release: () => ({ "cldmv-uuid-1.0.0.tgz.intoto.jsonl": bundleOf([{ name: "cldmv-uuid-1.0.0.tgz", sha256: "0".repeat(64) }]) })
	});
	ok(
		"a file that names the package with another digest is wrong: nothing is signed over it, one warning",
		r.left.length === 0 &&
			warnings(r).length === 1 &&
			/doesn't match this tarball.*replaced by hand/.test(warnings(r)[0]) &&
			r.out.dropped === "1",
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }], { release: { "cldmv-uuid-1.0.0.tgz.intoto.jsonl": "not a bundle" } });
	ok(
		"a file that can't be read: nothing is signed, a warning",
		r.left.length === 0 && warnings(r).length === 1 && /can't be read/.test(warnings(r)[0]),
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }], { releaseStatus: { "cldmv-uuid-1.0.0.tgz.intoto.jsonl": 503 } });
	ok(
		"a release that answers 503: doubt, tried 3 times, nothing is signed",
		r.left.length === 0 &&
			warnings(r).length === 1 &&
			/HTTP 503/.test(warnings(r)[0]) &&
			r.releaseRequests.filter((u) => /cldmv-uuid-1\.0\.0\.tgz\.intoto\.jsonl$/.test(u)).length === 3,
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }]);
	ok(
		"an empty release: signed, and the request got a plain 404",
		ours(r, "cldmv-uuid-1.0.0.tgz") && r.count === "1" && warnings(r).length === 0,
		r.log
	);
}
{
	// A file named for the tarball but made over npm's bytes (npm's proof file, sha512): also covers it.
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }], {
		release: (d) => ({
			"cldmv-uuid-1.0.0.tgz.intoto.jsonl": bundleOf([{ name: "pkg:npm/%40cldmv/uuid@1.0.0", sha512: d["cldmv-uuid-1.0.0.tgz"].sha512 }])
		})
	});
	ok(
		"npm's own file (sha512) for these bytes covers it too",
		r.left.length === 0 && warnings(r).length === 0 && r.out.covered === "@cldmv/uuid@1.0.0",
		r.log
	);
}

console.log("multiple.intoto.jsonl on the release (the rule of two):");
const three = [
	{ name: "@cldmv/uuid", state: "listed", folder: "published-npm" },
	{ name: "@cldmv/uuid-i18n", state: "listed", folder: "published-npm-dist-packages-i18n" },
	{ name: "@cldmv/uuid-types", state: "listed", folder: "published-npm-dist-packages-types" }
];
const multi = (d, names) => ({
	"multiple.intoto.jsonl": bundleOf(names.map((n) => ({ name: n, sha256: d[n].sha256 })))
});
{
	const r = await run(three, { release: (d) => multi(d, ["cldmv-uuid-1.0.0.tgz", "cldmv-uuid-i18n-1.0.0.tgz"]) });
	ok(
		"one package is not covered: only that one is signed (it gets its own file name)",
		ours(r, "cldmv-uuid-types-1.0.0.tgz") && r.count === "1" && r.names === "cldmv-uuid-types-1.0.0.tgz" && warnings(r).length === 0,
		r.left.join() + r.log
	);
	ok("the covered ones are said to be on the release", r.out.covered === "@cldmv/uuid-i18n@1.0.0 @cldmv/uuid@1.0.0", r.out.covered);
}
{
	const r = await run(three, { release: (d) => multi(d, ["cldmv-uuid-1.0.0.tgz"]) });
	ok(
		"two packages are not covered: those and the covered one are signed together, so the new multiple file names all three",
		ours(r, "cldmv-uuid-1.0.0.tgz", "cldmv-uuid-i18n-1.0.0.tgz", "cldmv-uuid-types-1.0.0.tgz") &&
			r.count === "3" &&
			warnings(r).length === 0,
		r.left.join() + r.log
	);
}
{
	const r = await run(three, {
		release: (d) => multi(d, ["cldmv-uuid-1.0.0.tgz", "cldmv-uuid-i18n-1.0.0.tgz", "cldmv-uuid-types-1.0.0.tgz"])
	});
	ok(
		"all three covered: nothing is signed, no warning",
		r.left.length === 0 && r.count === "0" && warnings(r).length === 0 && r.out.dropped === "0",
		r.log
	);
}
{
	const r = await run(three, { release: () => ({ "multiple.intoto.jsonl": "nonsense" }) });
	ok(
		"a multiple file that can't be read: nothing is signed, one warning per package",
		r.left.length === 0 && warnings(r).length === 3,
		r.log
	);
}
{
	const r = await run(three, {
		release: (d) => ({
			"multiple.intoto.jsonl": bundleOf([
				{ name: "cldmv-uuid-1.0.0.tgz", sha256: "1".repeat(64) },
				{ name: "cldmv-uuid-i18n-1.0.0.tgz", sha256: d["cldmv-uuid-i18n-1.0.0.tgz"].sha256 }
			])
		})
	});
	ok(
		"the multiple file names one package with another digest: that package is left for a person, the other two follow the rule of two",
		warnings(r).length === 1 &&
			/doesn't match this tarball/.test(warnings(r)[0]) &&
			ours(r, "cldmv-uuid-types-1.0.0.tgz") &&
			r.count === "1",
		r.left.join() + r.log
	);
}
{
	const r = await run(three, { releaseStatus: { "multiple.intoto.jsonl": 500 } });
	ok(
		"a release that can't be asked about the multiple file: nothing is signed",
		r.left.length === 0 && warnings(r).length === 3 && /HTTP 500/.test(warnings(r)[0]),
		r.log
	);
}
{
	const r = await run(
		[
			{ name: "@cldmv/uuid", state: "listed" },
			{ name: "@cldmv/uuid-i18n", state: "listed", folder: "published-npm-dist-packages-i18n" }
		],
		{
			release: (d) => multi(d, ["cldmv-uuid-1.0.0.tgz", "cldmv-uuid-i18n-1.0.0.tgz"])
		}
	);
	ok("both covered by it: a re-run signs nothing", r.left.length === 0 && r.count === "0" && warnings(r).length === 0, r.log);
}

console.log("subject names from the old workflow start with ./:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }], {
		release: (d) => ({
			"cldmv-uuid-1.0.0.tgz.intoto.jsonl": bundleOf([{ name: "./cldmv-uuid-1.0.0.tgz", sha256: d["cldmv-uuid-1.0.0.tgz"].sha256 }])
		})
	});
	ok(
		"a single file with ./name covers the tarball",
		r.left.length === 0 && warnings(r).length === 0 && r.out.covered === "@cldmv/uuid@1.0.0",
		r.log
	);
}
{
	const r = await run(three, {
		release: (d) => ({
			"multiple.intoto.jsonl": bundleOf(
				["cldmv-uuid-1.0.0.tgz", "cldmv-uuid-i18n-1.0.0.tgz"].map((n) => ({ name: `./${n}`, sha256: d[n].sha256 }))
			)
		})
	});
	ok(
		"a multiple file with ./name subjects covers them: only the third is signed",
		ours(r, "cldmv-uuid-types-1.0.0.tgz") && warnings(r).length === 0,
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }], {
		release: () => ({ "cldmv-uuid-1.0.0.tgz.intoto.jsonl": bundleOf([{ name: "./cldmv-uuid-1.0.0.tgz", sha256: "0".repeat(64) }]) })
	});
	ok(
		"a ./name subject with another digest is still the wrong file",
		r.left.length === 0 && warnings(r).length === 1 && /doesn't match this tarball/.test(warnings(r)[0]),
		r.log
	);
}

console.log("packages are counted, not tarballs:");
{
	const r = await run(
		[
			{ name: "@cldmv/uuid", state: "listed", folder: "published-npm" },
			{ name: "@cldmv/uuid-i18n", state: "listed", folder: "published-npm-dist-packages-i18n" },
			{ name: "@cldmv/uuid-i18n", state: "listed", folder: "published-ghp-dist-packages-i18n" }
		],
		{ release: (d) => multi(d, ["cldmv-uuid-1.0.0.tgz"]) }
	);
	ok(
		"one uncovered package with an npm and a GitHub Packages tarball is one: only it is signed, into its own file",
		r.status === 0 &&
			r.left.length === 2 &&
			r.left.every((f) => f.includes("i18n")) &&
			r.count === "1" &&
			r.names === "cldmv-uuid-i18n-1.0.0.tgz" &&
			warnings(r).length === 0,
		r.left.join() + r.log
	);
}
{
	const r = await run(
		[
			{ name: "@cldmv/uuid", state: "listed", folder: "published-npm" },
			{ name: "@cldmv/uuid", state: "listed", folder: "published-ghp" }
		],
		{ release: (d) => one(d) }
	);
	ok("both tarballs of a covered package are left out", r.left.length === 0 && r.out.covered === "@cldmv/uuid@1.0.0", r.log);
}

console.log("a multiple file is not replaced when that would lose a subject:");
{
	const r = await run(three, {
		release: (d) => ({
			"multiple.intoto.jsonl": bundleOf([
				{ name: "./cldmv-uuid-1.0.0.tgz", sha256: d["cldmv-uuid-1.0.0.tgz"].sha256 },
				{ name: "./cldmv-uuid-other-1.0.0.tgz", sha256: "e".repeat(64) }
			])
		})
	});
	ok(
		"an old subject with no tarball in this run: nothing is signed, one warning that names it, the others are counted as dropped",
		r.left.length === 0 &&
			r.count === "0" &&
			warnings(r).length === 1 &&
			/names cldmv-uuid-other-1\.0\.0\.tgz.*lose that proof.*uuid-i18n@1\.0\.0 @cldmv\/uuid-types@1\.0\.0/.test(warnings(r)[0]) &&
			r.out.dropped === "2",
		r.left.join() + r.log
	);
}
{
	const r = await run([...three, { name: "@cldmv/uuid-extra", state: "listed", folder: "published-npm-dist-packages-extra" }], {
		release: (d) => ({
			"multiple.intoto.jsonl": bundleOf([
				{ name: "cldmv-uuid-1.0.0.tgz", sha256: d["cldmv-uuid-1.0.0.tgz"].sha256 },
				{ name: "cldmv-uuid-i18n-1.0.0.tgz", sha256: "f".repeat(64) }
			])
		})
	});
	ok(
		"an entry that is wrong and meant for a person to replace is protected too: the file is not replaced",
		r.left.length === 0 &&
			r.count === "0" &&
			warnings(r).some((l) => /names cldmv-uuid-i18n-1\.0\.0\.tgz.*lose that proof/.test(l)) &&
			warnings(r).some((l) => /uuid-i18n@1\.0\.0: multiple\.intoto\.jsonl.*replaced by hand/.test(l)),
		r.left.join() + r.log
	);
}
{
	const r = await run([...three, { name: "@cldmv/uuid-extra", state: "listed", folder: "published-npm-dist-packages-extra" }], {
		release: (d) => multi(d, ["cldmv-uuid-1.0.0.tgz"])
	});
	ok(
		"when the new set holds every old subject the replacement goes ahead",
		ours(r, "cldmv-uuid-1.0.0.tgz", "cldmv-uuid-i18n-1.0.0.tgz", "cldmv-uuid-types-1.0.0.tgz", "cldmv-uuid-extra-1.0.0.tgz") &&
			warnings(r).length === 0,
		r.left.join() + r.log
	);
}

console.log("a run that published no package:");
{
	const r = await run([]);
	ok(
		"a notice says so, no warning, artifacts=0",
		r.status === 0 &&
			warnings(r).length === 0 &&
			notices(r).some((l) => /this run published no package/.test(l)) &&
			r.out.artifacts === "0",
		r.log
	);
	const report = await runBash(reportScript, {
		dir: path.join(scratch, "bin-parent", "report-none"),
		env: {
			VERSION_OK: "true",
			DOWNLOAD: "success",
			SELECT: "success",
			COUNT: "0",
			NPMCHECK: "success",
			NPM_USED: "",
			NPM_DROPPED: "0",
			NPM_COVERED: "",
			NPM_ARTIFACTS: "0",
			ATTEST: "skipped",
			BUNDLE: "skipped",
			HANDOFF: "skipped",
			FILE: "",
			REPO: "CLDMV/x",
			RUNNER_TEMP: path.join(scratch, "bin-parent", "report-temp")
		}
	});
	ok(
		"the report adds no warning and signs nothing",
		report.out.signed === "false" && warnings(report).length === 0 && !/No tarball/.test(report.log + report.summary),
		report.log
	);
	const lost = await runBash(reportScript, {
		dir: path.join(scratch, "bin-parent", "report-lost"),
		env: {
			VERSION_OK: "true",
			DOWNLOAD: "success",
			SELECT: "success",
			COUNT: "0",
			NPMCHECK: "success",
			NPM_USED: "",
			NPM_DROPPED: "0",
			NPM_COVERED: "",
			NPM_ARTIFACTS: "2",
			ATTEST: "skipped",
			BUNDLE: "skipped",
			HANDOFF: "skipped",
			FILE: "",
			REPO: "CLDMV/x",
			RUNNER_TEMP: path.join(scratch, "bin-parent", "report-temp")
		}
	});
	ok(
		"artifacts that held no tarball still warn",
		warnings(lost).length === 1 && /No tarball was handed over/.test(warnings(lost)[0]),
		lost.log
	);
}
{
	const report = await runBash(reportScript, {
		dir: path.join(scratch, "bin-parent", "report-covered"),
		env: {
			VERSION_OK: "true",
			DOWNLOAD: "success",
			SELECT: "success",
			COUNT: "0",
			NPMCHECK: "success",
			NPM_USED: "",
			NPM_DROPPED: "0",
			NPM_COVERED: "@cldmv/uuid@1.0.0",
			NPM_ARTIFACTS: "1",
			ATTEST: "skipped",
			BUNDLE: "skipped",
			HANDOFF: "skipped",
			FILE: "",
			REPO: "CLDMV/x",
			RUNNER_TEMP: path.join(scratch, "bin-parent", "report-temp")
		}
	});
	ok("everything covered by the release: the report is quiet", report.out.signed === "false" && warnings(report).length === 0, report.log);
}

console.log("a move that fails leaves the step failed:");
{
	const dir = path.join(scratch, "bin-parent", "stuck");
	const temp = path.join(dir, "temp");
	const folder = path.join(temp, "published", "published-npm");
	fs.mkdirSync(folder, { recursive: true });
	const file = makeTarball(path.join(dir, "t"), "@cldmv/uuid", "1.0.0");
	fs.copyFileSync(file, path.join(folder, path.basename(file)));
	fs.chmodSync(folder, 0o555);
	const script = swap(filterScript, 'registry="https://registry.npmjs.org"', 'registry="http://127.0.0.1:9"');
	const r = await runBash(script, { dir, env: { RUNNER_TEMP: temp, VERSION: "1.0.0", REPO: "CLDMV/uuid" } });
	fs.chmodSync(folder, 0o755);
	ok(
		"the step ends non-zero, so the choice of tarballs and the signing don't run",
		(process.getuid?.() === 0 || r.status !== 0) && !r.out.used,
		`${r.status} ${r.log}`
	);
}

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
