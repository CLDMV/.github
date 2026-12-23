// @Project: @cldmv/.github
// @Filename: /reusable-attest.test.mjs
// @Date: 2026-12-22
// @Author: Shinrai
// @Last modified: 2026-12-22
// @Copyright: CLDMV

// @fileoverview reusable-attest.yml (#750) signs the tarballs the publish jobs
// uploaded. This checks the workflow's shape (job permissions, no checkout, no
// repo code, pinned actions, guards) and runs the real `run:` scripts from the
// YAML in bash with a stubbed `gh`: choosing the tarballs (one, several, npm
// over GitHub Packages, none), naming the provenance file, the report, and the
// release upload, including that a problem is a warning and exit 0, never a
// failed run. Run: node reusable-attest.test.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const text = fs.readFileSync(path.join(here, "reusable-attest.yml"), "utf8");
const root = parseYaml(text);
// The header comments quote the caller's snippet; the checks below look at the workflow itself.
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
const job = (name) => entry(jobs, name);
const steps = (name) => entry(job(name), "steps").items;
const stepById = (jobName, id) => steps(jobName).find((s) => scalar(entry(s, "id")) === id);
const runOf = (jobName, id) => scalar(entry(stepById(jobName, id), "run"));
const permissionsOf = (jobName) =>
	Object.fromEntries((entry(job(jobName), "permissions")?.entries ?? []).map((e) => [e.key, scalar(e.val)]));

console.log("shape:");
ok("two jobs: sign and upload", JSON.stringify(jobs.entries.map((e) => e.key)) === JSON.stringify(["sign", "upload"]));
ok(
	"sign holds id-token and attestations only",
	JSON.stringify(permissionsOf("sign")) === JSON.stringify({ "id-token": "write", attestations: "write" }),
	JSON.stringify(permissionsOf("sign"))
);
ok("upload holds contents: write only", JSON.stringify(permissionsOf("upload")) === JSON.stringify({ contents: "write" }));
ok("neither job checks out", !/actions\/checkout|checkout-code/.test(code));
ok(
	"neither job uses a local or own action, or runs repo code",
	!/uses:\s*(\.\/|CLDMV\/)/.test(code) && !/\b(npm|pnpm|yarn|npx)\b\s+(install|ci|run|test|exec)/.test(code)
);
ok(
	"no ${{ }} expression sits inside a run script",
	![...steps("sign"), ...steps("upload")].some((s) => /\$\{\{/.test(scalar(entry(s, "run")) ?? ""))
);
ok("actions/attest is pinned to the v4.2.2 commit", /uses: actions\/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4\.2\.2/.test(code));
ok(
	"every third-party action is pinned to a commit",
	[...code.matchAll(/uses:\s*(\S+)@(\S+)/g)].every((m) => /^[0-9a-f]{40}$/.test(m[2]))
);
ok(
	"both jobs have a timeout (10 and 5 minutes)",
	scalar(entry(job("sign"), "timeout-minutes")) === "10" && scalar(entry(job("upload"), "timeout-minutes")) === "5"
);
ok("the text doesn't claim the run can never fail", !/never fails? the run|never fail the run/i.test(text));
ok("the signing step cannot fail the run", scalar(entry(stepById("sign", "attest"), "continue-on-error")) === "true");
ok(
	"every step that can fail carries continue-on-error",
	["download", "select", "attest", "bundle", "handoff"].every(
		(id) => scalar(entry(stepById("sign", id), "continue-on-error")) === "true"
	) && ["download", "attach"].every((id) => scalar(entry(stepById("upload", id), "continue-on-error")) === "true")
);
ok(
	"the sign job repeats the public / dry-run / prerelease guard",
	/dry_run != true/.test(scalar(entry(job("sign"), "if"))) &&
		/is_prerelease != true/.test(scalar(entry(job("sign"), "if"))) &&
		/github\.event\.repository\.visibility == 'public'/.test(scalar(entry(job("sign"), "if")))
);
ok("the upload job runs only after a signed result", /needs\.sign\.outputs\.signed == 'true'/.test(scalar(entry(job("upload"), "if"))));
ok("the artifacts are read from this run (no actions: read, no token passed)", !/actions: read/.test(code) && !/github-token/.test(code));
ok(
	"it follows the runs-on pattern of the neighbouring reusable workflows",
	/runs-on: \$\{\{ inputs\.runs_on != '' && inputs\.runs_on \|\| \(vars\.RUNS_ON_DEFAULT != '' && vars\.RUNS_ON_DEFAULT \|\| \(\(github\.repository_owner == 'CLDMV' && github\.event\.repository\.private\) && 'cldmv-runners' \|\| 'ubuntu-latest'\)\) \}\}/.test(
		code
	)
);

// ── Running the real scripts ────────────────────────────────────────────────

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "reusable-attest-test-"));
const stubDir = path.join(scratch, "bin");
fs.mkdirSync(stubDir);
// A stand-in for gh: records its arguments and fails when told to.
fs.writeFileSync(
	path.join(stubDir, "gh"),
	`#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_GH_LOG"
[ -n "$STUB_GH_FAIL" ] && { echo "HTTP 404: release not found" >&2; exit 1; }
exit 0
`,
	{ mode: 0o755 }
);

let caseNo = 0;
/** A fresh runner-temp with the helper files each script reads. */
function newCase() {
	const dir = path.join(scratch, `case-${++caseNo}`);
	const temp = path.join(dir, "runner-temp");
	fs.mkdirSync(temp, { recursive: true });
	const files = {
		temp,
		output: path.join(dir, "output"),
		summary: path.join(dir, "summary"),
		ghLog: path.join(dir, "gh.log")
	};
	for (const f of [files.output, files.summary, files.ghLog]) fs.writeFileSync(f, "");
	return files;
}

function bash(script, c, env = {}) {
	const result = spawnSync("bash", ["-c", script], {
		encoding: "utf8",
		env: {
			PATH: `${stubDir}${path.delimiter}${process.env.PATH}`,
			HOME: scratch,
			RUNNER_TEMP: c.temp,
			GITHUB_OUTPUT: c.output,
			GITHUB_STEP_SUMMARY: c.summary,
			STUB_GH_LOG: c.ghLog,
			...env
		}
	});
	const out = {};
	for (const line of fs.readFileSync(c.output, "utf8").split("\n")) {
		const at = line.indexOf("=");
		if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
	}
	return {
		status: result.status,
		log: `${result.stdout}${result.stderr}`,
		out,
		summary: fs.readFileSync(c.summary, "utf8"),
		gh: fs.readFileSync(c.ghLog, "utf8").trim().split("\n").filter(Boolean)
	};
}

const sha = (content) => crypto.createHash("sha256").update(content).digest("hex");
/** Put a tarball at published/<folder>/<name> (or flat when folder is ""). */
function publish(c, folder, name, content) {
	const dir = path.join(c.temp, "published", folder);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, name), content);
}
const subjects = (c) => {
	const dir = path.join(c.temp, "attest-subjects");
	return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

const select = runOf("sign", "select");
const nameFile = runOf("sign", "bundle");
const report = runOf("sign", "report");
const check = runOf("sign", "check");
const attach = runOf("upload", "attach");

console.log("version check:");
for (const [version, expected] of [
	["3.0.1", "true"],
	["1.2.3-rc.1", "true"],
	["1.2.3+build.5", "true"],
	["v3.0.1", "false"],
	["3.0", "false"],
	["", "false"],
	["1.2.3; echo hi", "false"],
	["1.2.3\n--clobber", "false"],
	["$(id)", "false"]
]) {
	const r = bash(check, newCase(), { VERSION: version });
	ok(`${JSON.stringify(version)} → ok=${expected}`, r.out.ok === expected, JSON.stringify(r.out));
}
ok("the upload job validates the version the same way", runOf("upload", "check") === check);

console.log("choosing the tarballs:");
{
	const c = newCase();
	publish(c, "", "cldmv-uuid-3.0.1.tgz", "uuid");
	const r = bash(select, c);
	ok(
		"one artifact lands flat: it is the one signed",
		r.status === 0 && r.out.count === "1" && r.out.names === "cldmv-uuid-3.0.1.tgz",
		r.log
	);
	ok("the file is copied to the subjects folder", JSON.stringify(subjects(c)) === JSON.stringify(["cldmv-uuid-3.0.1.tgz"]));
}
{
	const c = newCase();
	publish(c, "published-npm", "cldmv-slothlet-4.0.0.tgz", "core");
	publish(c, "published-npm-dist-packages-i18n", "cldmv-slothlet-i18n-4.0.0.tgz", "i18n");
	publish(c, "published-npm-dist-packages-types", "cldmv-slothlet-types-4.0.0.tgz", "types");
	// A satellite whose asset is called "core" must not collide with the core package's folder.
	publish(c, "published-npm-core", "cldmv-slothlet-core-4.0.0.tgz", "satellite called core");
	const r = bash(select, c);
	ok("several artifacts: all of them are signed, a satellite called core included", r.out.count === "4", JSON.stringify(r.out));
	ok(
		"the names are listed in order",
		r.out.names === "cldmv-slothlet-4.0.0.tgz cldmv-slothlet-core-4.0.0.tgz cldmv-slothlet-i18n-4.0.0.tgz cldmv-slothlet-types-4.0.0.tgz",
		r.out.names
	);
}
{
	const c = newCase();
	publish(c, "published-npm", "cldmv-pkg-1.0.0.tgz", "same bytes");
	publish(c, "published-ghp", "cldmv-pkg-1.0.0.tgz", "same bytes");
	const r = bash(select, c);
	ok("npm and GitHub Packages both exist: one tarball is signed", r.out.count === "1" && subjects(c).length === 1, JSON.stringify(r.out));
	ok("identical digests: no note", fs.readFileSync(path.join(c.temp, "attest-notes.txt"), "utf8") === "");
}
{
	const c = newCase();
	publish(c, "published-npm", "cldmv-pkg-1.0.0.tgz", "npm bytes");
	publish(c, "published-ghp", "cldmv-pkg-1.0.0.tgz", "ghp bytes");
	const r = bash(select, c);
	ok(
		"npm and GitHub Packages differ: the npm one is signed",
		fs.readFileSync(path.join(c.temp, "attest-subjects", "cldmv-pkg-1.0.0.tgz"), "utf8") === "npm bytes",
		r.log
	);
	const notes = fs.readFileSync(path.join(c.temp, "attest-notes.txt"), "utf8");
	ok("the note names both digests", notes.includes(sha("npm bytes")) && notes.includes(sha("ghp bytes")) && /differ/.test(notes), notes);
}
{
	const c = newCase();
	publish(c, "published-ghp", "cldmv-pkg-1.0.0.tgz", "ghp bytes");
	publish(c, "published-npm-dist-packages-x", "cldmv-pkg-x-1.0.0.tgz", "x");
	const r = bash(select, c);
	ok("GitHub Packages is used only when there is no npm tarball for that package", r.out.count === "2", JSON.stringify(r.out));
	ok(
		"the GitHub Packages file is the one signed for the package that has no npm one",
		fs.readFileSync(path.join(c.temp, "attest-subjects", "cldmv-pkg-1.0.0.tgz"), "utf8") === "ghp bytes"
	);
}
{
	const c = newCase();
	fs.mkdirSync(path.join(c.temp, "published"), { recursive: true });
	const r = bash(select, c);
	ok("no artifacts: count 0 and a clean exit", r.status === 0 && r.out.count === "0", JSON.stringify(r.out));
	const c2 = newCase();
	const r2 = bash(select, c2);
	ok("a download folder that does not exist is also count 0", r2.status === 0 && r2.out.count === "0", r2.log);
}

console.log("naming the provenance file:");
{
	const c = newCase();
	const bundle = path.join(c.temp, "bundle.json");
	fs.writeFileSync(bundle, '{"mediaType":"bundle"}\n');
	const one = bash(nameFile, c, { BUNDLE_PATH: bundle, NAMES: "cldmv-uuid-3.0.1.tgz", COUNT: "1" });
	ok(
		"one tarball: <tarball>.intoto.jsonl",
		path.basename(one.out.file ?? "") === "cldmv-uuid-3.0.1.tgz.intoto.jsonl" &&
			fs.readFileSync(one.out.file, "utf8") === '{"mediaType":"bundle"}\n',
		one.log
	);
	const many = bash(nameFile, newCase(), { BUNDLE_PATH: bundle, NAMES: "a.tgz b.tgz", COUNT: "2" });
	ok("several tarballs: multiple.intoto.jsonl", path.basename(many.out.file ?? "") === "multiple.intoto.jsonl", many.log);
	const missing = bash(nameFile, newCase(), { BUNDLE_PATH: path.join(c.temp, "nope.json"), NAMES: "a.tgz", COUNT: "1" });
	ok("a missing bundle file fails the step (continue-on-error keeps the run going)", missing.status !== 0);
}

console.log("report:");
const reportEnv = {
	VERSION_OK: "true",
	DOWNLOAD: "success",
	SELECT: "success",
	COUNT: "1",
	ATTEST: "success",
	BUNDLE: "success",
	HANDOFF: "success",
	FILE: "/x/out/cldmv-uuid-3.0.1.tgz.intoto.jsonl",
	REPO: "CLDMV/uuid"
};
{
	const c = newCase();
	publish(c, "", "cldmv-uuid-3.0.1.tgz", "uuid bytes");
	bash(select, c);
	const r = bash(report, c, reportEnv);
	ok("signed: exit 0 and signed=true", r.status === 0 && r.out.signed === "true", r.log);
	ok("the summary names the file", r.summary.includes("cldmv-uuid-3.0.1.tgz.intoto.jsonl"));
	ok("the summary has the sha256 of the signed tarball", r.summary.includes(sha("uuid bytes")), r.summary);
	ok(
		"the summary has the verify command",
		r.summary.includes(
			"gh attestation verify <tgz> --repo CLDMV/uuid --signer-workflow CLDMV/.github/.github/workflows/reusable-attest.yml"
		)
	);
	ok("no warning when it worked", !/::warning::/.test(r.log));
}
{
	const c = newCase();
	publish(c, "published-npm", "p-1.0.0.tgz", "npm");
	publish(c, "published-ghp", "p-1.0.0.tgz", "ghp");
	bash(select, c);
	const r = bash(report, c, reportEnv);
	ok("the summary says when npm and GitHub Packages differ", /differ/.test(r.summary), r.summary);
}
for (const [label, patch, reason] of [
	["signing fails", { ATTEST: "failure" }, /signing failed/],
	["the download fails", { DOWNLOAD: "failure" }, /could not be downloaded/],
	["the listing fails", { SELECT: "failure" }, /could not be listed/],
	["the version is bad", { VERSION_OK: "false" }, /not a plain version/]
]) {
	const c = newCase();
	const r = bash(report, c, { ...reportEnv, ...patch });
	ok(`${label}: exit 0 (the run is not failed)`, r.status === 0, r.log);
	ok(
		`${label}: a ::warning:: says the release is unsigned and why`,
		/::warning::This release is unsigned/.test(r.log) && reason.test(r.log),
		r.log
	);
	ok(`${label}: the summary says the release is unsigned`, /this release is unsigned/.test(r.summary) && reason.test(r.summary));
	ok(`${label}: signed=false`, r.out.signed === "false");
}
for (const [label, patch, reason] of [
	["the file cannot be named", { BUNDLE: "failure" }, /could not be written/],
	["the hand-over fails", { HANDOFF: "failure" }, /handed to the upload job/]
]) {
	const r = bash(report, newCase(), { ...reportEnv, ...patch });
	ok(`${label}: exit 0 and signed=false (nothing to upload)`, r.status === 0 && r.out.signed === "false", r.log);
	ok(
		`${label}: it says the provenance is signed and stored on GitHub, not that the release is unsigned`,
		/::warning::The provenance is signed and stored on GitHub, but its file/.test(r.log) &&
			reason.test(r.log) &&
			!/unsigned/.test(r.log + r.summary),
		r.log
	);
	ok(`${label}: it says the file is not on the release`, /not on the release/.test(r.summary), r.summary);
}
{
	const r = bash(report, newCase(), { ...reportEnv, COUNT: "0", ATTEST: "skipped", BUNDLE: "skipped", HANDOFF: "skipped" });
	ok("no tarball handed over: exit 0, signed=false", r.status === 0 && r.out.signed === "false", r.log);
	ok(
		"no tarball: a ::warning:: with the exact wording",
		r.log.includes(
			"::warning::No tarball was handed over for signing. If this run published a package, it is unsigned; the publish job's log says why."
		),
		r.log
	);
	ok(
		"no tarball: the summary says the same, and not that nothing was published",
		/No tarball was handed over/.test(r.summary) && !/No tarball was published/.test(r.log + r.summary)
	);
	const badVersionNoTarball = bash(report, newCase(), { ...reportEnv, COUNT: "0", VERSION_OK: "false" });
	ok(
		"no tarball is checked before the version: a run that published nothing doesn't warn about a bad version",
		!/plain version/.test(badVersionNoTarball.log) && /No tarball was handed over/.test(badVersionNoTarball.log),
		badVersionNoTarball.log
	);
}

console.log("attaching to the release:");
{
	const c = newCase();
	const dir = path.join(c.temp, "attest-bundle");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "cldmv-uuid-3.0.1.tgz.intoto.jsonl"), "{}\n");
	const env = { GH_TOKEN: "t", REPO: "CLDMV/uuid", VERSION: "3.0.1", VERSION_OK: "true", DOWNLOAD: "success" };
	const r = bash(attach, c, env);
	ok("uploads to release v<version> with --clobber", r.status === 0 && r.gh.length === 1, r.log);
	ok(
		"the command is exact",
		r.gh[0] === `release upload v3.0.1 ${dir}/cldmv-uuid-3.0.1.tgz.intoto.jsonl --clobber --repo CLDMV/uuid`,
		r.gh[0]
	);
	ok("the summary says it was attached", /Provenance attached/.test(r.summary) && !/::warning::/.test(r.log));

	const failing = bash(attach, newCase(), env);
	ok(
		"no provenance file in the folder: warning and exit 0",
		failing.status === 0 &&
			/::warning::The provenance is signed and stored on GitHub, but its file is not on the release: no provenance file/.test(failing.log),
		failing.log
	);

	const c2 = newCase();
	const dir2 = path.join(c2.temp, "attest-bundle");
	fs.mkdirSync(dir2, { recursive: true });
	fs.writeFileSync(path.join(dir2, "multiple.intoto.jsonl"), "{}\n");
	const bad = bash(attach, c2, { ...env, STUB_GH_FAIL: "1" });
	ok("the upload fails: exit 0, not a failed run", bad.status === 0, bad.log);
	ok(
		"the upload fails: a ::warning:: says the release is unsigned and names the release",
		/::warning::The provenance is signed and stored on GitHub, but its file is not on the release: .*release v3\.0\.1/.test(bad.log),
		bad.log
	);
	ok(
		"the upload fails: the summary says it too, without calling the release unsigned",
		/not on the release/.test(bad.summary) && !/unsigned/.test(bad.summary + bad.log)
	);
	ok("the upload fails: it does not claim success", !/Provenance attached/.test(bad.summary));

	// Fresh runs, each with a provenance file present, so only the guard under test can stop gh.
	const withFile = () => {
		const c3 = newCase();
		const dir3 = path.join(c3.temp, "attest-bundle");
		fs.mkdirSync(dir3, { recursive: true });
		fs.writeFileSync(path.join(dir3, "multiple.intoto.jsonl"), "{}\n");
		return c3;
	};
	const badVersion = bash(attach, withFile(), { ...env, VERSION: "1.0.0 --repo evil/x", VERSION_OK: "false" });
	ok("a bad version never reaches gh", badVersion.status === 0 && badVersion.gh.length === 0 && /::warning::/.test(badVersion.log));
	const noDownload = bash(attach, withFile(), { ...env, DOWNLOAD: "failure" });
	ok(
		"a failed download never reaches gh",
		noDownload.status === 0 && noDownload.gh.length === 0 && /could not be downloaded/.test(noDownload.log)
	);
}

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
