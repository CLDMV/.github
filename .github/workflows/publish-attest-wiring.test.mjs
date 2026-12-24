// @Project: @cldmv/.github
// @Filename: /publish-attest-wiring.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: CLDMV

// @fileoverview The tarball a publish run hands to reusable-attest.yml (#750)
// crosses a lot of YAML: publish.mjs sets the `tarball` output, publish-package
// and publish-npm / publish-github-packages pass it up, reusable-publishing.yml
// uploads it as a run artifact, reusable-attest.yml downloads, picks, signs,
// names and attaches it, and the caller template wires the job. A typo at any
// hop leaves the release unsigned without failing anything. This reads the
// real files and checks every hop, then proves the check by breaking the
// files one change at a time: each break must produce a problem.
// Run: node publish-attest-wiring.test.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const FILES = {
	publishMjs: ".github/actions/npm/steps/publish-package/publish.mjs",
	packMjs: ".github/actions/npm/steps/publish-package/pack.mjs",
	matchMjs: ".github/actions/npm/steps/publish-package/match.mjs",
	publishPackage: ".github/actions/npm/steps/publish-package/action.yml",
	publishNpm: ".github/actions/npm/jobs/publish-npm/action.yml",
	publishGhp: ".github/actions/npm/jobs/publish-github-packages/action.yml",
	publishing: ".github/workflows/reusable-publishing.yml",
	attest: ".github/workflows/reusable-attest.yml",
	template: "examples/individual-repo-workflows/core-cicd/publish.yml"
};
const real = Object.fromEntries(Object.entries(FILES).map(([key, file]) => [key, fs.readFileSync(path.join(repo, file), "utf8")]));

const E = (map, key) => map?.entries?.find((e) => e.key === key)?.val;
const S = (node) => (node && node.t === "scalar" ? node.value : undefined);
const stepsOf = (job) => E(job, "steps")?.items ?? [];
const stepById = (job, id) => stepsOf(job).find((s) => S(E(s, "id")) === id);
const withOf = (step, key) => S(E(E(step, "with"), key));
const envOf = (step, key) => S(E(E(step, "env"), key));
const globToRegExp = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);

/**
 * Every wiring problem in the given file texts.
 * @param {Record<string, string>} texts - File contents by key (see FILES).
 * @returns {string[]}
 */
function check(texts) {
	const problems = [];
	const bad = (message) => problems.push(message);
	const expect = (cond, message) => {
		if (!cond) bad(message);
	};
	const parse = (key) => {
		try {
			return parseYaml(texts[key]);
		} catch (error) {
			bad(`${key} does not parse: ${error.message}`);
			return null;
		}
	};
	const publishing = parse("publishing");
	const attest = parse("attest");
	const publishPackage = parse("publishPackage");
	const publishNpm = parse("publishNpm");
	const publishGhp = parse("publishGhp");
	const template = parse("template");
	if (![publishing, attest, publishPackage, publishNpm, publishGhp, template].every(Boolean)) return problems;

	// Hop 1: pack.mjs sets `file`, match.mjs sets `tarball`, publish.mjs sets neither.
	expect(/setOutputs\(\{\s*file\s*\}\)/.test(texts.packMjs), "pack.mjs: it does not set the `file` output");
	expect(/setOutputs\(\{\s*tarball\b/.test(texts.matchMjs), "match.mjs: it does not set the `tarball` output");
	expect(!/\btarball\b/.test(texts.publishMjs.replace(/\/\/.*$/gm, "")), "publish.mjs: it mentions tarball; only match.mjs hands one on");

	// Hop 2: publish-package action: pack step, publish step, match step, in that order.
	const pubSteps = stepsOf(E(publishPackage, "runs"));
	const at = (id) => pubSteps.findIndex((s) => S(E(s, "id")) === id);
	expect(
		at("pack") >= 0 && at("pack") < at("publish") && at("publish") < at("match"),
		"publish-package: the steps are not pack, publish, match in that order"
	);
	expect(
		S(E(E(E(publishPackage, "outputs"), "tarball"), "value")) === "${{ steps.match.outputs.tarball }}",
		"publish-package: output tarball is not steps.match.outputs.tarball"
	);
	const packStep = stepById(E(publishPackage, "runs"), "pack");
	const publishStep = stepById(E(publishPackage, "runs"), "publish");
	const matchStep = stepById(E(publishPackage, "runs"), "match");
	expect(/pack\.mjs/.test(S(E(packStep, "run")) ?? ""), "publish-package: the step with id pack does not run pack.mjs");
	expect(/publish\.mjs/.test(S(E(publishStep, "run")) ?? ""), "publish-package: the step with id publish does not run publish.mjs");
	expect(/match\.mjs/.test(S(E(matchStep, "run")) ?? ""), "publish-package: the step with id match does not run match.mjs");
	expect(S(E(packStep, "continue-on-error")) === "true", "publish-package: the pack step has no continue-on-error");
	expect(S(E(matchStep, "continue-on-error")) === "true", "publish-package: the match step has no continue-on-error");
	expect(S(E(publishStep, "continue-on-error")) === undefined, "publish-package: the publish step must not continue on error");
	expect(S(E(packStep, "if")) === "${{ inputs.dry-run != 'true' }}", "publish-package: the pack step does not skip a dry run");
	const matchIf = S(E(matchStep, "if")) ?? "";
	expect(
		matchIf.includes("steps.publish.outputs.published == 'true'") && matchIf.includes("inputs.dry-run != 'true'"),
		"publish-package: the match step does not run only after a real, successful publish"
	);
	expect(
		envOf(matchStep, "PACKED_FILE") === "${{ steps.pack.outputs.file }}",
		"publish-package: the match step does not read the pack step's file"
	);
	expect(
		envOf(matchStep, "PACK_OUTCOME") === "${{ steps.pack.outcome }}",
		"publish-package: the match step does not read the pack step's outcome"
	);
	expect(
		S(E(packStep, "working-directory")) === "${{ inputs.package-dir }}",
		"publish-package: the pack step does not run in the package directory"
	);
	for (const [step, label, key, value] of [
		[packStep, "pack", "PACKAGE_NAME", "${{ inputs.package-name }}"],
		[packStep, "pack", "PACKAGE_VERSION", "${{ inputs.version }}"],
		[matchStep, "match", "PACKAGE_NAME", "${{ inputs.package-name }}"],
		[matchStep, "match", "PACKAGE_VERSION", "${{ inputs.version }}"],
		[matchStep, "match", "REGISTRY_URL", "${{ inputs.registry-url }}"],
		[matchStep, "match", "AUTH_TOKEN", "${{ inputs.auth-token }}"]
	]) {
		expect(envOf(step, key) === value, `publish-package: the ${label} step's ${key} is not ${value}`);
	}
	expect(
		!E(packStep, "timeout-minutes") && !E(matchStep, "timeout-minutes"),
		"publish-package: timeout-minutes does not work on composite steps"
	);

	// Hop 3: publish-npm / publish-github-packages -> publish-package.
	for (const [label, action] of [
		["publish-npm", publishNpm],
		["publish-github-packages", publishGhp]
	]) {
		const step = stepById(E(action, "runs"), "publish-package");
		expect(/steps\/publish-package@/.test(S(E(step, "uses")) ?? ""), `${label}: no step with id publish-package that uses publish-package`);
		expect(
			S(E(E(E(action, "outputs"), "tarball"), "value")) === "${{ steps.publish-package.outputs.tarball }}",
			`${label}: output tarball is not steps.publish-package.outputs.tarball`
		);
	}

	// Hop 4: reusable-publishing uploads what the publish steps hand over.
	const jobs = E(publishing, "jobs")?.entries ?? [];
	const publishNames = [];
	const keepSteps = [];
	for (const { key: jobName, val: job } of jobs) {
		for (const step of stepsOf(job)) {
			const uses = S(E(step, "uses")) ?? "";
			const id = S(E(step, "id")) ?? "";
			const kind = /jobs\/publish-npm@/.test(uses) ? "npm" : /jobs\/publish-github-packages@/.test(uses) ? "ghp" : "";
			if (!kind) continue;
			const satellite = id !== "publish";
			if (satellite && id !== `publish-${kind}`) continue;
			const keepId = satellite ? `keep-${kind}-tarball` : "keep-tarball";
			const keep = stepById(job, keepId);
			const label = `reusable-publishing ${jobName} (${kind}${satellite ? ", satellite" : ", core"})`;
			expect(Boolean(keep), `${label}: no step with id ${keepId}`);
			if (!keep) continue;
			const output = `steps.${id}.outputs.tarball`;
			expect(S(E(keep, "if")) === `${output} != ''`, `${label}: the keep step does not run on ${output} != ''`);
			expect(S(E(keep, "continue-on-error")) === "true", `${label}: the keep step has no continue-on-error`);
			expect(withOf(keep, "overwrite") === "true", `${label}: the keep step has no overwrite: true`);
			expect(/actions\/upload-artifact@[0-9a-f]{40}/.test(S(E(keep, "uses")) ?? ""), `${label}: the keep step is not upload-artifact`);
			expect(withOf(keep, "path") === `\${{ ${output} }}`, `${label}: the keep step uploads another path than ${output}`);
			const expectedName = satellite ? `published-${kind}-\${{ matrix.asset }}` : `published-${kind}`;
			expect(withOf(keep, "name") === expectedName, `${label}: the artifact name is ${withOf(keep, "name")}, expected ${expectedName}`);
			const warn = stepsOf(job).find((s) => new RegExp(`steps\\.${keepId}\\.outcome == 'failure'`).test(S(E(s, "if")) ?? ""));
			expect(Boolean(warn) && (S(E(warn, "if")) ?? "").includes(output), `${label}: no warning step on a failed keep step`);
			publishNames.push({ name: withOf(keep, "name") ?? "", kind, label });
			keepSteps.push(keep);
		}
	}
	const sat = publishNames.filter((n) => n.name.includes("matrix.asset")).length;
	expect(
		publishNames.length === 4 && sat === 2,
		`reusable-publishing: found ${publishNames.length} keep steps (${sat} satellite), expected 4 (2)`
	);
	expect(
		new Set(publishNames.map((n) => n.name)).size === publishNames.length,
		"reusable-publishing: two keep steps share an artifact name"
	);

	// Hop 5: reusable-attest downloads, chooses, signs, names, hands over.
	const sign = E(E(attest, "jobs"), "sign");
	const upload = E(E(attest, "jobs"), "upload");
	const download = stepById(sign, "download");
	const select = stepById(sign, "select");
	const attestStep = stepById(sign, "attest");
	const bundle = stepById(sign, "bundle");
	const handoff = stepById(sign, "handoff");
	const report = stepById(sign, "report");
	const pattern = withOf(download, "pattern") ?? "";
	const selectRun = S(E(select, "run")) ?? "";
	const downloadPath = withOf(download, "path") ?? "";
	expect(
		/^\$\{\{ runner\.temp \}\}\/[\w-]+$/.test(downloadPath),
		`reusable-attest: download path ${downloadPath} is not under runner.temp`
	);
	expect(
		selectRun.includes(`base="${downloadPath.replace("${{ runner.temp }}", "${RUNNER_TEMP}")}"`),
		"reusable-attest: the select step does not read the folder the download step writes"
	);
	const globsFor = (kind) =>
		[...selectRun.matchAll(new RegExp(`for f in (.*); do ${kind}_files\\[`, "g"))].flatMap((m) =>
			[...m[1].matchAll(/"\$base"\/(\S+)/g)].map((g) => g[1])
		);
	const npmGlobs = globsFor("npm");
	const ghpGlobs = globsFor("ghp");
	const flatGlobs = globsFor("flat");
	expect(flatGlobs.length === 1 && flatGlobs[0] === "*.tgz", "reusable-attest: the flat (single artifact) glob is not *.tgz");
	for (const { name, kind, label } of publishNames) {
		const folder = name.replace("${{ matrix.asset }}", "dist-packages-x");
		expect(globToRegExp(pattern).test(folder), `reusable-attest: pattern ${pattern} does not match ${folder} (${label})`);
		const own = kind === "npm" ? npmGlobs : ghpGlobs;
		const other = kind === "npm" ? ghpGlobs : npmGlobs;
		expect(
			own.some((g) => globToRegExp(g).test(`${folder}/pkg-1.0.0.tgz`)),
			`reusable-attest: no ${kind} glob picks up ${folder} (${label})`
		);
		expect(
			!other.some((g) => globToRegExp(g).test(`${folder}/pkg-1.0.0.tgz`)),
			`reusable-attest: a glob of the other registry picks up ${folder} (${label})`
		);
	}
	expect(
		selectRun.includes('subjects="${RUNNER_TEMP}/attest-subjects"') && /cp -- "\$2" "\$subjects\/\$1"/.test(selectRun),
		"reusable-attest: select does not copy into attest-subjects"
	);
	expect(
		withOf(attestStep, "subject-path") === "${{ runner.temp }}/attest-subjects/*.tgz",
		"reusable-attest: subject-path is not the attest-subjects folder of tarballs"
	);
	expect(
		/^actions\/attest@[0-9a-f]{40}$/.test(S(E(attestStep, "uses")) ?? ""),
		"reusable-attest: the attest step is not actions/attest pinned to a commit"
	);
	expect(
		S(E(attestStep, "if")) === "steps.check.outputs.ok == 'true' && steps.select.outputs.count != '' && steps.select.outputs.count != '0'",
		"reusable-attest: the attest step is not gated on a chosen tarball and a good version"
	);
	expect(
		envOf(bundle, "BUNDLE_PATH") === "${{ steps.attest.outputs.bundle-path }}",
		"reusable-attest: the bundle step does not read the attest bundle-path"
	);
	expect(
		envOf(bundle, "NAMES") === "${{ steps.select.outputs.names }}" && envOf(bundle, "COUNT") === "${{ steps.select.outputs.count }}",
		"reusable-attest: the bundle step does not name the file from select's names and count"
	);
	const bundleRun = S(E(bundle, "run")) ?? "";
	expect(
		/\$\{NAMES\}\.intoto\.jsonl/.test(bundleRun) &&
			bundleRun.includes("multiple.intoto.jsonl") &&
			bundleRun.includes('echo "file=$out/$file" >> "$GITHUB_OUTPUT"'),
		"reusable-attest: the bundle step does not write <tarball>.intoto.jsonl / multiple.intoto.jsonl and its file output"
	);
	expect(withOf(handoff, "name") === "attest-bundle", "reusable-attest: the hand-over artifact is not named attest-bundle");
	expect(
		withOf(handoff, "path") === "${{ steps.bundle.outputs.file }}",
		"reusable-attest: the hand-over uploads another path than the bundle file"
	);
	for (const [variable, expected] of [
		["DOWNLOAD", "${{ steps.download.outcome }}"],
		["SELECT", "${{ steps.select.outcome }}"],
		["COUNT", "${{ steps.select.outputs.count }}"],
		["ATTEST", "${{ steps.attest.outcome }}"],
		["BUNDLE", "${{ steps.bundle.outcome }}"],
		["HANDOFF", "${{ steps.handoff.outcome }}"],
		["VERSION_OK", "${{ steps.check.outputs.ok }}"]
	]) {
		expect(envOf(report, variable) === expected, `reusable-attest: the report step's ${variable} is not ${expected}`);
	}
	expect(
		S(E(E(sign, "outputs"), "signed")) === "${{ steps.report.outputs.signed }}",
		"reusable-attest: sign's signed output is not the report step's"
	);
	expect(
		(S(E(report, "run")) ?? "").includes('echo "signed=true" >> "$GITHUB_OUTPUT"'),
		"reusable-attest: the report step does not write signed=true"
	);

	// Hop 6: the upload job reads what the sign job handed over.
	expect(S(E(upload, "needs")) === "sign", "reusable-attest: upload does not need sign");
	expect(
		/needs\.sign\.outputs\.signed == 'true'/.test(S(E(upload, "if")) ?? ""),
		"reusable-attest: upload does not run on sign's signed output"
	);
	const uploadDownload = stepById(upload, "download");
	expect(withOf(uploadDownload, "name") === "attest-bundle", "reusable-attest: upload downloads another artifact than attest-bundle");
	expect(
		withOf(uploadDownload, "path") === "${{ runner.temp }}/attest-bundle",
		"reusable-attest: upload downloads to another folder than runner.temp/attest-bundle"
	);
	expect(
		(S(E(stepById(upload, "attach"), "run")) ?? "").includes('files=("${RUNNER_TEMP}"/attest-bundle/*.intoto.jsonl)'),
		"reusable-attest: attach reads another folder or name than the download wrote"
	);
	for (const [label, job, minutes] of [
		["sign", sign, "10"],
		["upload", upload, "5"]
	]) {
		expect(S(E(job, "timeout-minutes")) === minutes, `reusable-attest: ${label} has no timeout-minutes of ${minutes}`);
	}
	const permissions = (job) => Object.fromEntries((E(job, "permissions")?.entries ?? []).map((e) => [e.key, S(e.val)]));
	expect(
		JSON.stringify(permissions(sign)) === JSON.stringify({ "id-token": "write", attestations: "write" }),
		"reusable-attest: sign does not hold exactly id-token and attestations write"
	);
	expect(
		JSON.stringify(permissions(upload)) === JSON.stringify({ contents: "write" }),
		"reusable-attest: upload does not hold exactly contents write"
	);

	// Hop 7: the caller template.
	const tplJobs = E(template, "jobs");
	const provenance = E(tplJobs, "provenance");
	expect(Boolean(E(tplJobs, "publish-package")), "template: no publish-package job");
	expect(S(E(provenance, "needs")) === "publish-package", "template: provenance does not need publish-package");
	expect(
		S(E(provenance, "uses")) === "CLDMV/.github/.github/workflows/reusable-attest.yml@v4",
		"template: provenance does not use reusable-attest.yml@v4"
	);
	expect(
		withOf(provenance, "version") === "${{ needs.publish-package.outputs.version }}",
		"template: provenance does not pass publish-package's version"
	);
	expect(
		JSON.stringify(permissions(provenance)) === JSON.stringify({ "id-token": "write", attestations: "write", contents: "write" }),
		"template: provenance permissions are not id-token, attestations and contents write"
	);
	const condition = S(E(provenance, "if")) ?? "";
	for (const part of [
		"!cancelled()",
		"needs.publish-package.result != 'skipped'",
		"github.event.repository.visibility == 'public'",
		"github.event.inputs.dry_run != 'true'"
	]) {
		expect(condition.includes(part), `template: the provenance condition lacks ${part}`);
	}
	expect(
		withOf(provenance, "dry_run") !== undefined && withOf(provenance, "is_prerelease") !== undefined,
		"template: provenance does not pass dry_run and is_prerelease"
	);
	const versionOutput = E(E(E(E(publishing, "on"), "workflow_call"), "outputs"), "version");
	expect(
		S(E(versionOutput, "value")) === "${{ jobs.detect-version.outputs.version }}",
		"reusable-publishing: the workflow output version is not detect-version's"
	);
	// The old per-command flag is gone for good.
	for (const key of ["publishMjs", "publishPackage", "publishNpm", "publishGhp", "publishing"]) {
		expect(!/command-generated|COMMAND_GENERATED/.test(texts[key]), `${key}: still mentions command-generated`);
	}
	return problems;
}

// ── The real files ──────────────────────────────────────────────────────────

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

console.log("the real files:");
{
	const problems = check(real);
	ok("every hop is wired", problems.length === 0, problems.join("\n     "));
}

// ── Break one thing at a time ───────────────────────────────────────────────

/** Replace the nth (0-based) occurrence of `from`; throws when it is not there. */
const sub =
	(from, to, nth = 0) =>
	(text) => {
		let at = -1;
		for (let i = 0; i <= nth; i++) {
			at = text.indexOf(from, at + 1);
			if (at < 0) throw new Error(`break pattern not found (occurrence ${nth}): ${from}`);
		}
		return text.slice(0, at) + to + text.slice(at + from.length);
	};

const KEEP_OF = {
	core: ["name: published-npm\n", "name: published-ghp\n"],
	satellite: ["name: published-npm-${{ matrix.asset }}", "name: published-ghp-${{ matrix.asset }}"]
};
const breaks = [
	// publish side names vs the attest pattern and globs
	["core npm artifact renamed", "publishing", sub(KEEP_OF.core[0], "name: published-npmx\n")],
	["core ghp artifact renamed", "publishing", sub(KEEP_OF.core[1], "name: published-gh\n")],
	["core npm artifact given the satellite folder shape", "publishing", sub(KEEP_OF.core[0], "name: published-npm-core\n")],
	["satellite npm artifact does not use matrix.asset", "publishing", sub(KEEP_OF.satellite[0], "name: published-npm-core")],
	["satellite ghp artifact does not use matrix.asset", "publishing", sub(KEEP_OF.satellite[1], "name: published-ghp-core")],
	["satellite artifacts share a name", "publishing", sub(KEEP_OF.satellite[1], "name: published-npm-${{ matrix.asset }}")],
	["attest download pattern changed", "attest", sub("pattern: published-*", "pattern: publish-*")],
	["attest download pattern narrowed", "attest", sub("pattern: published-*", "pattern: published-npm-*")],
	["select no longer globs the core npm folder", "attest", sub('"$base"/published-npm/*.tgz ', "")],
	["select no longer globs the satellite npm folders", "attest", sub(' "$base"/published-npm-*/*.tgz', "")],
	[
		"select globs the core ghp folder as npm",
		"attest",
		sub('for f in "$base"/published-ghp/*.tgz', 'for f in "$base"/published-npm/*.tgz')
	],
	["select looks for another file type", "attest", sub('"$base"/*.tgz; do flat_files', '"$base"/*.tar; do flat_files')],
	[
		"select reads another folder than the download wrote",
		"attest",
		sub('base="${RUNNER_TEMP}/published"', 'base="${RUNNER_TEMP}/downloaded"')
	],
	[
		"download writes another folder than select reads",
		"attest",
		sub("path: ${{ runner.temp }}/published", "path: ${{ runner.temp }}/downloaded")
	],
	// signing
	["subject-path points at another folder", "attest", sub("attest-subjects/*.tgz", "attest-subject/*.tgz")],
	["subject-path matches another file type", "attest", sub("attest-subjects/*.tgz", "attest-subjects/*.tar")],
	["select copies into another folder", "attest", sub('subjects="${RUNNER_TEMP}/attest-subjects"', 'subjects="${RUNNER_TEMP}/subjects"')],
	["the attest step is no longer pinned", "attest", sub("actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6", "actions/attest@v4")],
	[
		"the attest step runs without a chosen tarball",
		"attest",
		sub(
			"if: steps.check.outputs.ok == 'true' && steps.select.outputs.count != '' && steps.select.outputs.count != '0'",
			"if: steps.check.outputs.ok == 'true'"
		)
	],
	// the attest bundle
	["the bundle step reads the wrong attest output", "attest", sub("steps.attest.outputs.bundle-path", "steps.attest.outputs.bundle")],
	[
		"the hand-over artifact is renamed (sign side)",
		"attest",
		sub(
			"name: attest-bundle\n                  path: ${{ steps.bundle.outputs.file }}",
			"name: attest-bundles\n                  path: ${{ steps.bundle.outputs.file }}"
		)
	],
	[
		"the hand-over artifact is renamed (upload side)",
		"attest",
		sub(
			"name: attest-bundle\n                  path: ${{ runner.temp }}/attest-bundle",
			"name: attest-bundles\n                  path: ${{ runner.temp }}/attest-bundle"
		)
	],
	[
		"the hand-over uploads another path",
		"attest",
		sub("path: ${{ steps.bundle.outputs.file }}", "path: ${{ steps.bundle.outputs.files }}")
	],
	["upload downloads to another folder", "attest", sub("path: ${{ runner.temp }}/attest-bundle", "path: ${{ runner.temp }}/bundle")],
	[
		"attach reads another folder",
		"attest",
		sub('files=("${RUNNER_TEMP}"/attest-bundle/*.intoto.jsonl)', 'files=("${RUNNER_TEMP}"/bundle/*.intoto.jsonl)')
	],
	["the bundle is named another way", "attest", sub('file="${NAMES}.intoto.jsonl"', 'file="${NAMES}.jsonl"')],
	[
		"sign's signed output points at the wrong step",
		"attest",
		sub("signed: ${{ steps.report.outputs.signed }}", "signed: ${{ steps.bundle.outputs.signed }}")
	],
	["upload no longer needs sign", "attest", sub("        needs: sign\n", "")],
	["upload runs on something else", "attest", sub("needs.sign.outputs.signed == 'true'", "needs.sign.outputs.count == 'true'")],
	[
		"the report reads the wrong step for ATTEST",
		"attest",
		sub("ATTEST: ${{ steps.attest.outcome }}", "ATTEST: ${{ steps.bundle.outcome }}")
	],
	[
		"the report reads the wrong step for HANDOFF",
		"attest",
		sub("HANDOFF: ${{ steps.handoff.outcome }}", "HANDOFF: ${{ steps.bundle.outcome }}")
	],
	[
		"the report reads the wrong count",
		"attest",
		sub(
			"COUNT: ${{ steps.select.outputs.count }}\n                  ATTEST",
			"COUNT: ${{ steps.select.outputs.names }}\n                  ATTEST"
		)
	],
	["sign loses its timeout", "attest", sub("        timeout-minutes: 10\n", "")],
	["upload loses its timeout", "attest", sub("        timeout-minutes: 5\n", "")],
	["sign's timeout is changed", "attest", sub("timeout-minutes: 10", "timeout-minutes: 60")],
	[
		"sign gets contents write",
		"attest",
		sub(
			"            attestations: write # store the signed provenance on GitHub\n",
			"            attestations: write # store the signed provenance on GitHub\n            contents: write\n"
		)
	],
	[
		"upload loses contents write",
		"attest",
		sub("contents: write # attach the file to the release", "contents: read # attach the file to the release")
	],
	// the tarball output at every hop
	["match.mjs sets another output name", "matchMjs", sub("setOutputs({ tarball })", "setOutputs({ tarbal: tarball })")],
	["pack.mjs sets another output name", "packMjs", sub("setOutputs({ file })", "setOutputs({ path: file })")],
	[
		"publish.mjs starts handing a tarball on",
		"publishMjs",
		sub('"is-registry-available": "true"', '"is-registry-available": "true", tarball: "x"')
	],
	["publish-package steps in the wrong order", "publishPackage", sub("      id: pack\n", "      id: pack-x\n")],
	[
		"pack step loses continue-on-error",
		"publishPackage",
		sub(
			"      id: pack\n      if: ${{ inputs.dry-run != 'true' }}\n      continue-on-error: true\n",
			"      id: pack\n      if: ${{ inputs.dry-run != 'true' }}\n"
		)
	],
	[
		"match step loses continue-on-error",
		"publishPackage",
		sub(
			"      id: match\n      if: ${{ steps.publish.outputs.published == 'true' && inputs.dry-run != 'true' }}\n      continue-on-error: true\n",
			"      id: match\n      if: ${{ steps.publish.outputs.published == 'true' && inputs.dry-run != 'true' }}\n"
		)
	],
	[
		"publish step gains continue-on-error",
		"publishPackage",
		sub("      id: publish\n", "      id: publish\n      continue-on-error: true\n")
	],
	[
		"pack step runs on a dry run",
		"publishPackage",
		sub("      id: pack\n      if: ${{ inputs.dry-run != 'true' }}", "      id: pack\n      if: ${{ always() }}")
	],
	["match step runs without a published package", "publishPackage", sub("steps.publish.outputs.published == 'true' && ", "")],
	[
		"match step runs on a dry run",
		"publishPackage",
		sub(
			" && inputs.dry-run != 'true' }}\n      continue-on-error: true\n      shell: bash\n      env:\n        PACKED_FILE",
			" }}\n      continue-on-error: true\n      shell: bash\n      env:\n        PACKED_FILE"
		)
	],
	[
		"match step reads another file",
		"publishPackage",
		sub("PACKED_FILE: ${{ steps.pack.outputs.file }}", "PACKED_FILE: ${{ steps.pack.outputs.path }}")
	],
	["match step loses the pack outcome", "publishPackage", sub("PACK_OUTCOME: ${{ steps.pack.outcome }}", "PACK_OUTCOME: ''")],
	[
		"pack step runs outside the package directory",
		"publishPackage",
		sub(
			"      id: pack\n      if: ${{ inputs.dry-run != 'true' }}\n      continue-on-error: true\n      shell: bash\n      working-directory: ${{ inputs.package-dir }}\n",
			"      id: pack\n      if: ${{ inputs.dry-run != 'true' }}\n      continue-on-error: true\n      shell: bash\n"
		)
	],
	[
		"pack step gets another package name",
		"publishPackage",
		sub("PACKAGE_NAME: ${{ inputs.package-name }}", "PACKAGE_NAME: ${{ inputs.registry-name }}", 0)
	],
	[
		"pack step gets another version",
		"publishPackage",
		sub("PACKAGE_VERSION: ${{ inputs.version }}", "PACKAGE_VERSION: ${{ inputs.package-name }}", 0)
	],
	[
		"match step gets another package name",
		"publishPackage",
		sub("PACKAGE_NAME: ${{ inputs.package-name }}", "PACKAGE_NAME: ${{ inputs.registry-name }}", 2)
	],
	[
		"match step gets another version",
		"publishPackage",
		sub("PACKAGE_VERSION: ${{ inputs.version }}", "PACKAGE_VERSION: ${{ inputs.package-name }}", 2)
	],
	[
		"match step gets another registry",
		"publishPackage",
		sub("REGISTRY_URL: ${{ inputs.registry-url }}\n        AUTH_TOKEN", "REGISTRY_URL: ${{ inputs.registry-name }}\n        AUTH_TOKEN")
	],
	[
		"match step gets no token",
		"publishPackage",
		sub(
			'AUTH_TOKEN: ${{ inputs.auth-token }}\n      run: node "${{ github.action_path }}/match.mjs"',
			"AUTH_TOKEN: ''\n      run: node \"${{ github.action_path }}/match.mjs\""
		)
	],
	["match step runs the wrong script", "publishPackage", sub("match.mjs", "publish.mjs")],
	["pack step gets a timeout-minutes", "publishPackage", sub("      id: pack\n", "      id: pack\n      timeout-minutes: 5\n")],
	[
		"publish-package output points at the publish step",
		"publishPackage",
		sub("steps.match.outputs.tarball", "steps.publish.outputs.tarball")
	],
	["publish-package output renamed", "publishPackage", sub("  tarball:\n    description", "  tarbal:\n    description")],
	["publish-package output value misspelled", "publishPackage", sub("steps.match.outputs.tarball", "steps.match.outputs.tarbal")],
	["publish-npm output renamed", "publishNpm", sub("  tarball:\n    description", "  tarbal:\n    description")],
	["publish-npm output misspelled", "publishNpm", sub("steps.publish-package.outputs.tarball", "steps.publish-package.outputs.tarbal")],
	[
		"publish-npm output points at another step",
		"publishNpm",
		sub("steps.publish-package.outputs.tarball", "steps.generate-command.outputs.tarball")
	],
	["publish-github-packages output renamed", "publishGhp", sub("  tarball:\n    description", "  tarbal:\n    description")],
	[
		"publish-github-packages output misspelled",
		"publishGhp",
		sub("steps.publish-package.outputs.tarball", "steps.publish-package.outputs.tarbal")
	],
	[
		"publish-github-packages output points at another step",
		"publishGhp",
		sub("steps.publish-package.outputs.tarball", "steps.generate-command.outputs.tarball")
	],
	[
		"core npm keep step reads another output",
		"publishing",
		sub("path: ${{ steps.publish.outputs.tarball }}", "path: ${{ steps.publish.outputs.tarbal }}", 0)
	],
	[
		"core ghp keep step reads another output",
		"publishing",
		sub("path: ${{ steps.publish.outputs.tarball }}", "path: ${{ steps.publish.outputs.tarbal }}", 1)
	],
	[
		"satellite npm keep step reads the ghp step",
		"publishing",
		sub("path: ${{ steps.publish-npm.outputs.tarball }}", "path: ${{ steps.publish-ghp.outputs.tarball }}")
	],
	[
		"satellite ghp keep step reads the npm step",
		"publishing",
		sub("path: ${{ steps.publish-ghp.outputs.tarball }}", "path: ${{ steps.publish-npm.outputs.tarball }}")
	],
	[
		"core npm keep step runs on another output",
		"publishing",
		sub(
			"if: steps.publish.outputs.tarball != ''\n              continue-on-error",
			"if: steps.publish.outputs.published != ''\n              continue-on-error",
			0
		)
	],
	[
		"satellite ghp keep step runs on another output",
		"publishing",
		sub(
			"if: steps.publish-ghp.outputs.tarball != ''\n              continue-on-error",
			"if: steps.publish-ghp.outputs.published != ''\n              continue-on-error"
		)
	],
	["core npm publish step loses its id", "publishing", sub("              id: publish\n", "              id: publish-core\n", 0)],
	["satellite npm publish step loses its id", "publishing", sub("              id: publish-npm\n", "              id: publish-n\n")],
	["satellite ghp publish step loses its id", "publishing", sub("              id: publish-ghp\n", "              id: publish-g\n")],
	[
		"the warning step watches another step",
		"publishing",
		sub("steps.keep-tarball.outcome == 'failure'", "steps.keep-other.outcome == 'failure'", 0)
	],
	// continue-on-error on each keep step
	...[0, 1, 2, 3].map((n) => [
		`keep step ${n + 1} of 4 loses continue-on-error`,
		"publishing",
		sub(
			"              continue-on-error: true\n              uses: actions/upload-artifact",
			"              uses: actions/upload-artifact",
			n
		)
	]),
	...[0, 1, 2, 3].map((n) => [`keep step ${n + 1} of 4 loses overwrite`, "publishing", sub("              overwrite: true\n", "", n)]),
	// the caller template
	[
		"template: provenance does not need publish-package",
		"template",
		sub("        needs: publish-package\n        # !cancelled()", "        needs: other\n        # !cancelled()")
	],
	[
		"template: provenance needs another job name",
		"template",
		sub("provenance:\n        needs: publish-package", "provenance:\n        needs: publish")
	],
	["template: id-token missing", "template", sub("            id-token: write # signing identity\n", "")],
	["template: attestations missing", "template", sub("            attestations: write # store the signed provenance on GitHub\n", "")],
	["template: contents missing", "template", sub("            contents: write # attach it to the release\n", "")],
	["template: uses the old workflow", "template", sub("reusable-attest.yml@v4", "reusable-provenance.yml@v4")],
	["template: uses another ref", "template", sub("reusable-attest.yml@v4", "reusable-attest.yml@main")],
	["template: version not passed", "template", sub("            version: ${{ needs.publish-package.outputs.version }}\n", "")],
	["template: version from another job", "template", sub("needs.publish-package.outputs.version", "needs.detect.outputs.version")],
	["template: runs only after a fully green publish", "template", sub("!cancelled() && ", "")],
	["template: runs after a skipped publish", "template", sub("needs.publish-package.result != 'skipped' && ", "")],
	["template: public guard removed", "template", sub("github.event.repository.visibility == 'public' && ", "")],
	["template: dry-run guard removed", "template", sub(" && github.event.inputs.dry_run != 'true' }}", " }}")],
	["template: dry_run not passed", "template", sub("            dry_run: ${{ github.event.inputs.dry_run == 'true' }}\n", "", 1)],
	[
		"reusable-publishing no longer outputs the version",
		"publishing",
		sub("value: ${{ jobs.detect-version.outputs.version }}", "value: ${{ jobs.detect-version.outputs.npm-latest-version }}")
	],
	[
		"the old command-generated input returns",
		"publishNpm",
		sub("outputs:\n  published:", "  command-generated:\n    description: x\noutputs:\n  published:")
	]
];

console.log(`breaking the files, one change at a time (${breaks.length}):`);
for (const [label, key, change] of breaks) {
	let mutated;
	try {
		mutated = change(real[key]);
	} catch (error) {
		ok(`${label}`, false, error.message);
		continue;
	}
	const problems = check({ ...real, [key]: mutated });
	ok(
		`${label}: caught`,
		mutated !== real[key] && problems.length > 0,
		mutated === real[key] ? "the change did not alter the file" : "no problem reported"
	);
}

if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
