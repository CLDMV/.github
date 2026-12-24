// @Project: @cldmv/.github
// @Filename: /reusable-provenance-npm.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: CLDMV

// @fileoverview reusable-provenance.yml next to reusable-attest.yml: when npm
// has no provenance for a package (listed without it, or not listed) nothing is
// attached and the run says so with a notice, not a warning. When npm doesn't
// know the package at all the wait ends after the minimum tries, with a notice
// that says a re-run helps if the package was just created with a token. A
// registry that can't be reached is not "unknown": it keeps waiting and ends as
// a warning. Run: node reusable-provenance-npm.test.mjs

import fs from "node:fs";
import path from "node:path";
import {
	stepScript,
	swap,
	makeTarball,
	startNpm,
	writeGh,
	bundleOf,
	sha256Of,
	sha512Of,
	runBash,
	warnings,
	notices,
	scratchDir
} from "./provenance-test-kit.mjs";

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const scratch = scratchDir("provenance-npm-test");
writeGh(path.join(scratch, "bin"));
const script = stepScript("reusable-provenance.yml", "attach", "attach");
let n = 0;

async function run(pkgs, { total = 1200, extra = "", release = {}, env = {} } = {}) {
	const dir = path.join(scratch, `case-${++n}`);
	const tarballs = path.join(dir, "tarballs");
	fs.mkdirSync(path.join(dir, "stub", "release"), { recursive: true });
	fs.writeFileSync(path.join(dir, "stub", "assets"), "");
	fs.mkdirSync(tarballs, { recursive: true });
	const list = pkgs.map((p) => ({ version: "1.0.0", file: makeTarball(tarballs, p.name, "1.0.0"), ...p }));
	const digests = {};
	for (const p of list) {
		const bytes = fs.readFileSync(p.file);
		digests[path.basename(p.file)] = { sha256: sha256Of(bytes), sha512: sha512Of(bytes) };
	}
	const files = typeof release === "function" ? release(digests) : release;
	for (const [name, body] of Object.entries(files)) {
		fs.writeFileSync(path.join(dir, "stub", "release", name), typeof body === "string" ? body : JSON.stringify(body));
		fs.appendFileSync(path.join(dir, "stub", "assets"), `${name}\n`);
	}
	const reg = await startNpm(list);
	let s = swap(script, 'registry="https://registry.npmjs.org"', `registry="http://127.0.0.1:${reg.port}"`);
	s = swap(swap(s, "poll_interval=15", "poll_interval=0.2"), "poll_total=1200", `poll_total=${total}`);
	const t0 = Date.now();
	const r = await runBash(s, {
		dir: path.join(dir, "run"),
		env: {
			PATH: `${path.join(scratch, "bin")}${path.delimiter}${process.env.PATH}`,
			RUNNER_TEMP: path.join(dir, "temp"),
			STUB_DIR: path.join(dir, "stub"),
			STUB_SHA: "cd60a746235f2800274f42c2511e658e5fc0e455",
			GH_TOKEN: "x",
			REPO: "CLDMV/example",
			TAG: "v1.0.0",
			PACKAGE_NAME: list[0].name,
			EXTRA_PACKAGES: extra,
			...env
		}
	});
	reg.close();
	const uploaded = fs.readdirSync(path.join(dir, "stub", "release")).filter((f) => !(f in files));
	return { ...r, took: Date.now() - t0, requests: reg.requests, uploaded };
}
const count = (r, url) => r.requests.filter((u) => u === url).length;

console.log("npm has no provenance:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "listed" }]);
	ok(
		"listed without provenance: a neutral notice, no warning, no file",
		r.status === 0 &&
			r.uploaded.length === 0 &&
			warnings(r).length === 0 &&
			notices(r).some((l) => /npm has none.*if this repo's publish run signs it, that file is the one/.test(l)),
		r.log
	);
	ok("no tarball is downloaded for it", !r.requests.some((u) => u.startsWith("/tarball/")), r.requests.join(" "));
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }]);
	ok("with npm's proof the file is attached", r.uploaded.join() === "cldmv-uuid-1.0.0.tgz.intoto.jsonl" && warnings(r).length === 0, r.log);
}

console.log("npm doesn't know the package:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "unknown" }]);
	ok(
		"the wait ends after the minimum tries, with a notice that a re-run can help",
		r.status === 0 &&
			count(r, "/@cldmv%2fuuid/1.0.0") === 4 &&
			r.took < 5000 &&
			warnings(r).length === 0 &&
			notices(r).some((l) => /no package @cldmv\/uuid.*re-running this job helps/.test(l)),
		`${r.took} ms\n${r.log}`
	);
	ok(
		"the summary has it too, nothing is attached",
		/npm has no provenance for these/.test(r.summary) && r.uploaded.length === 0,
		r.summary
	);
}
{
	const r = await run(
		[
			{ name: "@cldmv/uuid", state: "listed" },
			{ name: "@cldmv/uuid-i18n", state: "unknown" }
		],
		{ extra: JSON.stringify([{ name: "@cldmv/uuid-i18n", dir: "x" }]) }
	);
	ok(
		"one unknown satellite doesn't hold the rest back",
		r.uploaded.length === 0 && warnings(r).length === 0 && notices(r).length === 2 && r.took < 5000,
		r.log
	);
}

console.log("the package is there, the version isn't (yet):");
{
	const r = await run([{ name: "@cldmv/uuid", state: "absent" }], { total: 5 });
	ok(
		"it keeps waiting for the version and ends as a warning",
		warnings(r).length === 1 &&
			/not on npm in time/.test(warnings(r)[0]) &&
			count(r, "/@cldmv%2fuuid/1.0.0") > 4 &&
			r.uploaded.length === 0,
		r.log
	);
}

console.log("npm can't be reached:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "down" }], { total: 5 });
	ok(
		"503 is not 'unknown': it keeps waiting and ends as a warning, not a notice",
		warnings(r).length === 1 &&
			/not on npm in time/.test(warnings(r)[0]) &&
			count(r, "/@cldmv%2fuuid/1.0.0") > 4 &&
			!notices(r).some((l) => /no package/.test(l)),
		r.log
	);
}

console.log("the release already carries a file (the release is the memory):");
const TGZ = "cldmv-uuid-1.0.0.tgz";
const NPMNAME = "pkg:npm/%40cldmv/uuid@1.0.0";
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: (d) => ({
			"multiple.intoto.jsonl": bundleOf([
				{ name: TGZ, sha256: d[TGZ].sha256 },
				{ name: "other.tgz", sha256: "a".repeat(64) }
			])
		})
	});
	ok(
		"a multiple file whose subject has this tarball's sha256: left alone, a notice, no upload, no warning",
		r.uploaded.length === 0 &&
			warnings(r).length === 0 &&
			notices(r).some((l) => /already has provenance for it \(multiple\.intoto\.jsonl\); left alone/.test(l)),
		r.log
	);
	ok("the summary lists it as left alone", /Already on the release, left alone/.test(r.summary), r.summary);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: (d) => ({ "multiple.intoto.jsonl": bundleOf([{ name: NPMNAME, sha512: d[TGZ].sha512 }]) })
	});
	ok("a subject with npm's sha512 covers it too", r.uploaded.length === 0 && warnings(r).length === 0, r.log);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: (d) => ({ [`${TGZ}.intoto.jsonl`]: bundleOf([{ name: TGZ, sha256: d[TGZ].sha256 }]) })
	});
	ok(
		"our own file under the name npm's would get (signed earlier, same bytes): left alone, never replaced",
		r.uploaded.length === 0 && warnings(r).length === 0 && r.requests.some((u) => u.startsWith("/tarball/")),
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: () => ({ [`${TGZ}.intoto.jsonl`]: bundleOf([{ name: TGZ, sha256: "b".repeat(64) }]) })
	});
	ok(
		"a file of that name for other bytes is wrong: nothing is attached over it, a warning says to replace it by hand",
		r.uploaded.length === 0 && warnings(r).length === 1 && /doesn't match npm's tarball.*replaced by hand/.test(warnings(r)[0]),
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: () => ({ "multiple.intoto.jsonl": bundleOf([{ name: TGZ, sha256: "c".repeat(64) }]) })
	});
	ok(
		"a multiple file that names the tarball with another digest is wrong too",
		r.uploaded.length === 0 && warnings(r).length === 1 && /multiple\.intoto\.jsonl on the release doesn't match/.test(warnings(r)[0]),
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: () => ({ "multiple.intoto.jsonl": bundleOf([{ name: "other-1.0.0.tgz", sha256: "d".repeat(64) }]) })
	});
	ok(
		"a multiple file that doesn't name this package: npm's file is attached",
		r.uploaded.join() === `${TGZ}.intoto.jsonl` && warnings(r).length === 0,
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], { release: { "multiple.intoto.jsonl": "nonsense" } });
	ok(
		"a multiple file that can't be read: nothing is attached for now, a warning",
		r.uploaded.length === 0 && warnings(r).length === 1 && /could not be read, so nothing is attached for now/.test(warnings(r)[0]),
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], { env: { STUB_VIEW_FAIL: "1" }, total: 1 });
	ok(
		"a release that can't be listed: nothing is attached for now, a warning",
		r.uploaded.length === 0 && warnings(r).length === 1 && /could not be listed, so nothing is attached for now/.test(warnings(r)[0]),
		r.log
	);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }]);
	ok("an empty release: npm's file is attached", r.uploaded.join() === `${TGZ}.intoto.jsonl` && warnings(r).length === 0, r.log);
}

console.log("subject names from the old workflow start with ./:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: (d) => ({ [`${TGZ}.intoto.jsonl`]: bundleOf([{ name: `./${TGZ}`, sha256: d[TGZ].sha256 }]) })
	});
	ok("a single file with a ./name subject covers it: left alone", r.uploaded.length === 0 && warnings(r).length === 0, r.log);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: (d) => ({ "multiple.intoto.jsonl": bundleOf([{ name: `./${TGZ}`, sha256: d[TGZ].sha256 }]) })
	});
	ok("a multiple file with a ./name subject covers it: left alone", r.uploaded.length === 0 && warnings(r).length === 0, r.log);
}
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof" }], {
		release: () => ({ "multiple.intoto.jsonl": bundleOf([{ name: `./${TGZ}`, sha256: "9".repeat(64) }]) })
	});
	ok(
		"a ./name subject with another digest is wrong",
		r.uploaded.length === 0 && warnings(r).length === 1 && /doesn't match/.test(warnings(r)[0]),
		r.log
	);
}

console.log("a package of the same name that belongs to another repository:");
{
	const r = await run([{ name: "@cldmv/uuid", state: "proof", repo: "git+https://github.com/someone/else.git" }]);
	ok(
		"skipped with a notice: nothing attached, no warning, no tarball downloaded, no advice to replace anything",
		r.uploaded.length === 0 &&
			warnings(r).length === 0 &&
			notices(r).some((l) => /belongs to another repository \(github\.com\/someone\/else\)/.test(l)) &&
			!r.requests.some((u) => u.startsWith("/tarball/")) &&
			!/by hand/.test(r.log + r.summary) &&
			/belong to another repository/.test(r.summary),
		r.log
	);
}
for (const repo of [
	"git+https://github.com/CLDMV/example.git",
	{ url: "git@github.com:cldmv/Example.git" },
	"github:CLDMV/example",
	undefined
]) {
	const r = await run([{ name: "@cldmv/uuid", state: "proof", repo }]);
	ok(
		`${repo === undefined ? "no repository field" : "this repository"}: carries on to the verification and attaches`,
		r.uploaded.join() === `${TGZ}.intoto.jsonl` && warnings(r).length === 0,
		r.log
	);
}

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
