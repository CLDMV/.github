// @Project: @cldmv/.github
// @Filename: /reusable-attest-image.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: CLDMV

// @fileoverview reusable-attest-image.yml (#788) signs the Docker image the
// publish job pushed. This checks the workflow's shape (permissions, pinned
// action, no registry write, public-only), that the caller template is wired
// to outputs workflow-docker-publish.yml really declares, and that
// workflow-docker-publish.yml asks for no id-token. It also runs the real
// check and report scripts from the YAML in bash: a valid image, a bad
// digest, a tag in the name, an empty digest, and a failed signing step.
// Run: node reusable-attest-image.test.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const read = (file) => fs.readFileSync(file, "utf8");
const text = read(path.join(here, "reusable-attest-image.yml"));
const attestText = read(path.join(here, "reusable-attest.yml"));
const publishText = read(path.join(here, "workflow-docker-publish.yml"));
const templateText = read(path.join(repo, "examples", "individual-repo-workflows", "packaging-docs", "docker-publish.yml"));
const root = parseYaml(text);
const publish = parseYaml(publishText);
const template = parseYaml(templateText);
const noComments = (t) =>
	t
		.split("\n")
		.filter((line) => !/^\s*#/.test(line))
		.join("\n");
const code = noComments(text);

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
const sign = entry(jobs, "sign");
const steps = entry(sign, "steps").items;
const stepById = (id) => steps.find((s) => scalar(entry(s, "id")) === id);
const runOf = (id) => scalar(entry(stepById(id), "run"));
const permissionsOf = (job) => Object.fromEntries((entry(job, "permissions")?.entries ?? []).map((e) => [e.key, scalar(e.val)]));

console.log("shape:");
ok("one job: sign", JSON.stringify(jobs.entries.map((e) => e.key)) === JSON.stringify(["sign"]));
ok(
	"sign holds id-token and attestations only",
	JSON.stringify(permissionsOf(sign)) === JSON.stringify({ "id-token": "write", attestations: "write" }),
	JSON.stringify(permissionsOf(sign))
);
ok("workflow-level permissions are contents: read only", JSON.stringify(permissionsOf(root)) === JSON.stringify({ contents: "read" }));
ok("timeout is 10 minutes", scalar(entry(sign, "timeout-minutes")) === "10");
ok(
	"it runs only in public repos",
	scalar(entry(sign, "if")) === "${{ github.event.repository.visibility == 'public' }}",
	scalar(entry(sign, "if"))
);
ok("no checkout, no local action, no registry login", !/checkout|uses:\s*(\.\/|CLDMV\/)|docker\/login|crane|cosign/.test(code));
ok("no ${{ }} expression sits inside a run script", !steps.some((s) => /\$\{\{/.test(scalar(entry(s, "run")) ?? "")));
ok(
	"the inputs are image, digest and runs_on",
	JSON.stringify(entry(entry(entry(root, "on"), "workflow_call"), "inputs").entries.map((e) => e.key)) ===
		JSON.stringify(["image", "digest", "runs_on"])
);
const attestPin = attestText.match(/uses: (actions\/attest@[0-9a-f]{40} # v\S+)/)?.[1];
const imagePin = text.match(/uses: (actions\/attest@[0-9a-f]{40} # v\S+)/)?.[1];
ok("actions/attest is pinned to a commit", Boolean(imagePin), imagePin);
ok("the pin and version comment match reusable-attest.yml", Boolean(attestPin) && attestPin === imagePin, `${attestPin} vs ${imagePin}`);
ok(
	"every action is pinned to a commit",
	[...code.matchAll(/uses:\s*(\S+)@(\S+)/g)].every((m) => /^[0-9a-f]{40}$/.test(m[2]))
);
const attest = stepById("attest");
const attestWith = (key) => scalar(entry(entry(attest, "with"), key));
ok("push-to-registry is false", attestWith("push-to-registry") === "false", attestWith("push-to-registry"));
ok("the storage record is switched off", attestWith("create-storage-record") === "false");
ok(
	"the subject is the image name and digest inputs",
	attestWith("subject-name") === "${{ inputs.image }}" && attestWith("subject-digest") === "${{ inputs.digest }}"
);
ok("signing only runs after the check passes", /steps\.check\.outputs\.ok == 'true'/.test(scalar(entry(attest, "if"))));
ok("the signing step cannot fail the run", scalar(entry(attest, "continue-on-error")) === "true");
ok("no packages permission anywhere", !/packages:/.test(code));
ok("the text doesn't claim the run can never fail", !/never fails? the run|never fail the run/i.test(text));
const runsOn = (t) => t.match(/^\s*runs-on: (.*)$/m)?.[1];
ok(
	"it uses the same runs-on expression as reusable-attest.yml",
	Boolean(runsOn(code)) && runsOn(code) === runsOn(noComments(attestText)),
	runsOn(code)
);

console.log("wiring:");
const publishOutputs = (entry(entry(entry(publish, "on"), "workflow_call"), "outputs")?.entries ?? []).map((e) => e.key);
ok(
	"workflow-docker-publish.yml declares image and digest outputs",
	publishOutputs.includes("image") && publishOutputs.includes("digest"),
	publishOutputs.join()
);
ok("workflow-docker-publish.yml no longer asks for id-token", !/id-token/.test(noComments(publishText)));
ok(
	"workflow-docker-publish.yml keeps its other grants",
	JSON.stringify(permissionsOf(publish)) === JSON.stringify({ contents: "read", packages: "write" }) &&
		JSON.stringify(permissionsOf(entry(entry(publish, "jobs"), "build-and-push"))) ===
			JSON.stringify({ contents: "read", packages: "write", "security-events": "write" }),
	JSON.stringify(permissionsOf(publish))
);
const tJobs = entry(template, "jobs");
ok(
	"the template has docker-publish and provenance jobs",
	JSON.stringify(tJobs.entries.map((e) => e.key)) === JSON.stringify(["docker-publish", "provenance"])
);
const first = entry(tJobs, "docker-publish");
const second = entry(tJobs, "provenance");
ok("the publish job no longer holds id-token", !("id-token" in permissionsOf(first)), JSON.stringify(permissionsOf(first)));
ok(
	"the publish job still holds what it did, minus id-token",
	JSON.stringify(permissionsOf(first)) === JSON.stringify({ contents: "read", packages: "write", "security-events": "write" })
);
ok("provenance needs docker-publish", scalar(entry(second, "needs")) === "docker-publish");
const cond = scalar(entry(second, "if"));
ok(
	"provenance runs only in public repos, uncancelled, with a digest",
	/!cancelled\(\)/.test(cond) &&
		/github\.event\.repository\.visibility == 'public'/.test(cond) &&
		/needs\.docker-publish\.outputs\.digest != ''/.test(cond),
	cond
);
ok(
	"provenance grants id-token and attestations only",
	JSON.stringify(permissionsOf(second)) === JSON.stringify({ "id-token": "write", attestations: "write" }),
	JSON.stringify(permissionsOf(second))
);
ok(
	"provenance calls reusable-attest-image.yml@v4",
	scalar(entry(second, "uses")) === "CLDMV/.github/.github/workflows/reusable-attest-image.yml@v4"
);
const withOf = (key) => scalar(entry(entry(second, "with"), key));
ok(
	"it passes the image and digest outputs",
	withOf("image") === "${{ needs.docker-publish.outputs.image }}" && withOf("digest") === "${{ needs.docker-publish.outputs.digest }}"
);
ok("it passes nothing else", entry(second, "with").entries.length === 2);
ok("the template says what the first job's grants are for", !/cosign/.test(templateText) && !/cosign/.test(publishText));

// Exact wiring values, checked against the real files and against copies broken one change at a time.
const EXPECT_IF = "${{ !cancelled() && github.event.repository.visibility == 'public' && needs.docker-publish.outputs.digest != '' }}";
function wiringProblems(reusableText, templateText, publishWorkflowText = publishText) {
	const problems = [];
	const expect = (cond, message) => {
		if (!cond) problems.push(message);
	};
	const r = entry(entry(parseYaml(reusableText), "jobs"), "sign");
	const rSteps = entry(r, "steps").items;
	const byId = (id) => rSteps.find((st) => scalar(entry(st, "id")) === id);
	const env = (id, key) => scalar(entry(entry(byId(id), "env"), key));
	expect(env("check", "IMAGE") === "${{ inputs.image }}", "check IMAGE source");
	expect(env("check", "DIGEST") === "${{ inputs.digest }}", "check DIGEST source");
	expect(env("report", "CHECK") === "${{ steps.check.outputs.ok }}", "report CHECK source");
	expect(env("report", "ATTEST") === "${{ steps.attest.outcome }}", "report ATTEST source");
	expect(env("report", "IMAGE") === "${{ inputs.image }}", "report IMAGE source");
	expect(env("report", "DIGEST") === "${{ inputs.digest }}", "report DIGEST source");
	expect(env("report", "REPO") === "${{ github.repository }}", "report REPO source");
	const t = entry(entry(parseYaml(templateText), "jobs"), "provenance");
	expect(scalar(entry(t, "if")) === EXPECT_IF, `template if: ${scalar(entry(t, "if"))}`);
	expect(scalar(entry(entry(r, "outputs"), "signed")) === "${{ steps.report.outputs.signed }}", "signed output source");
	expect(scalar(entry(byId("report"), "if")) === "always()", "report step condition");
	const pub = parseYaml(publishWorkflowText);
	const callOut = (key) => scalar(entry(entry(entry(entry(entry(pub, "on"), "workflow_call"), "outputs"), key), "value"));
	const jobOut = (key) => scalar(entry(entry(entry(entry(pub, "jobs"), "build-and-push"), "outputs"), key));
	expect(callOut("image") === "${{ jobs.build-and-push.outputs.image }}", "publish workflow image output");
	expect(callOut("digest") === "${{ jobs.build-and-push.outputs.digest }}", "publish workflow digest output");
	expect(jobOut("digest") === "${{ steps.build.outputs.digest || steps.push-prescan.outputs.digest }}", "publish job digest output");
	return problems;
}
ok(
	"the real files have exactly the expected sources and condition",
	wiringProblems(text, templateText).length === 0,
	wiringProblems(text, templateText).join("; ")
);
for (const [label, from, to, which] of [
	["ATTEST read from the check step", "ATTEST: ${{ steps.attest.outcome }}", "ATTEST: ${{ steps.check.outcome }}", "reusable"],
	[
		"DIGEST read from the image input",
		"                  DIGEST: ${{ inputs.digest }}\n                  REPO",
		"                  DIGEST: ${{ inputs.image }}\n                  REPO",
		"reusable"
	],
	[
		"the check's DIGEST read from the image input",
		"DIGEST: ${{ inputs.digest }}\n              run: |\n                  set -uo pipefail\n                  # Docker",
		"DIGEST: ${{ inputs.image }}\n              run: |\n                  set -uo pipefail\n                  # Docker",
		"reusable"
	],
	[
		"the signed output read from the check step",
		"signed: ${{ steps.report.outputs.signed }}",
		"signed: ${{ steps.check.outputs.signed }}",
		"reusable"
	],
	["no always() on the report step", "              if: always()\n", "", "reusable"],
	[
		"the publish workflow's digest output pointing at the image output",
		"value: ${{ jobs.build-and-push.outputs.digest }}",
		"value: ${{ jobs.build-and-push.outputs.image }}",
		"publish"
	],
	[
		"the publish job's digest output reading the wrong step output",
		"digest: ${{ steps.build.outputs.digest || steps.push-prescan.outputs.digest }}\n        steps:",
		"digest: ${{ steps.build.outputs.image || steps.push-prescan.outputs.digest }}\n        steps:",
		"publish"
	],
	["|| in the template's if", "&& needs.docker-publish.outputs.digest != ''", "|| needs.docker-publish.outputs.digest != ''", "template"]
]) {
	const source = { reusable: text, template: templateText, publish: publishText }[which];
	const broken = source.replace(from, to);
	const changed = broken !== source;
	const found = !changed
		? []
		: which === "reusable"
			? wiringProblems(broken, templateText)
			: which === "template"
				? wiringProblems(text, broken)
				: wiringProblems(text, templateText, broken);
	ok(`breaking it (${label}) is caught`, changed && found.length > 0, changed ? "no problem reported" : "the text to break was not found");
}

// ── Running the real scripts ────────────────────────────────────────────────

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "reusable-attest-image-test-"));
let caseNo = 0;
function run(script, env) {
	const dir = path.join(scratch, `case-${++caseNo}`);
	fs.mkdirSync(dir, { recursive: true });
	const output = path.join(dir, "output");
	const summary = path.join(dir, "summary");
	fs.writeFileSync(output, "");
	fs.writeFileSync(summary, "");
	const result = spawnSync("bash", ["-c", script], {
		encoding: "utf8",
		env: { PATH: process.env.PATH, HOME: scratch, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env }
	});
	const out = {};
	for (const line of read(output).split("\n")) {
		const at = line.indexOf("=");
		if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
	}
	return { status: result.status, log: `${result.stdout}${result.stderr}`, out, summary: read(summary) };
}

const DIGEST = `sha256:${"a1".repeat(32)}`;
const IMAGE = "ghcr.io/cldmv/example";
const check = runOf("check");
const report = runOf("report");

console.log("image and digest check:");
for (const [label, image, digest, expected] of [
	["a valid image and digest", IMAGE, DIGEST, "true"],
	["a double underscore", "ghcr.io/cldmv/my__app", DIGEST, "true"],
	["repeated dashes", "ghcr.io/cldmv/my---app", DIGEST, "true"],
	["dots and an underscore in a path part", "ghcr.io/cldmv/my.app_x", DIGEST, "true"],
	["a registry port", "registry.example.com:5000/cldmv/example", DIGEST, "true"],
	["a bare host with a port and one path part", "localhost:5000/example", DIGEST, "true"],
	["a port after the first component", "ghcr.io/cldmv:5000/example", DIGEST, "false"],
	["a trailing dash", "ghcr.io/cldmv/example-", DIGEST, "false"],
	["a leading dash", "ghcr.io/cldmv/-example", DIGEST, "false"],
	["three underscores", "ghcr.io/cldmv/my___app", DIGEST, "false"],
	["a double slash", "ghcr.io//example", DIGEST, "false"],
	["a port and no path", "localhost:5000", DIGEST, "false"],
	["a tag after a port", "registry.example.com:5000/cldmv/example:1.0", DIGEST, "false"],
	["a nested image path", "ghcr.io/cldmv/team/example-app.v2", DIGEST, "true"],
	["a bad digest (too short)", IMAGE, "sha256:abc", "false"],
	["a digest with another algorithm", IMAGE, `sha512:${"a".repeat(64)}`, "false"],
	["an uppercase digest", IMAGE, `sha256:${"A".repeat(64)}`, "false"],
	["an empty digest", IMAGE, "", "false"],
	["a tag in the image name", `${IMAGE}:latest`, DIGEST, "false"],
	["a digest in the image name", `${IMAGE}@${DIGEST}`, DIGEST, "false"],
	["an uppercase image name", "ghcr.io/CLDMV/example", DIGEST, "false"],
	["an empty image name", "", DIGEST, "false"],
	["an image name with no path", "example", DIGEST, "false"],
	["an image name with a space and a command", `${IMAGE} ; echo hi`, DIGEST, "false"],
	["an image name with a newline", `${IMAGE}\n--x`, DIGEST, "false"],
	["an image name with a substitution", "ghcr.io/cldmv/$(id)", DIGEST, "false"]
]) {
	const r = run(check, { IMAGE: image, DIGEST: digest });
	ok(`${label} → ok=${expected}`, r.status === 0 && r.out.ok === expected, JSON.stringify(r.out) + r.log);
}

console.log("report:");
{
	const r = run(report, { CHECK: "true", ATTEST: "success", IMAGE, DIGEST, REPO: "CLDMV/example" });
	ok("signed: exit 0 and signed=true", r.status === 0 && r.out.signed === "true", r.log);
	ok("the summary shows the image and the digest", r.summary.includes(IMAGE) && r.summary.includes(DIGEST), r.summary);
	ok(
		"the summary has the exact verify command",
		r.summary.includes(
			`gh attestation verify oci://${IMAGE}@${DIGEST} --repo CLDMV/example --signer-workflow CLDMV/.github/.github/workflows/reusable-attest-image.yml`
		),
		r.summary
	);
	ok("no warning when it worked", !/::warning::/.test(r.log) && !/unsigned/.test(r.summary));
}
for (const [label, env, reason] of [
	["signing failed", { CHECK: "true", ATTEST: "failure" }, /signing failed/],
	["the digest is empty", { CHECK: "false", ATTEST: "skipped", DIGEST: "" }, /not valid/],
	["the digest is bad", { CHECK: "false", ATTEST: "skipped", DIGEST: "sha256:zz" }, /not valid/],
	["the image name has a tag", { CHECK: "false", ATTEST: "skipped", IMAGE: `${IMAGE}:1.0.0` }, /not valid/]
]) {
	const r = run(report, { IMAGE, DIGEST, REPO: "CLDMV/example", ...env });
	ok(`${label}: exit 0 (the run is not failed)`, r.status === 0, r.log);
	ok(
		`${label}: one ::warning:: says the image is unsigned and why`,
		(r.log.match(/::warning::/g) ?? []).length === 1 && /::warning::This image is unsigned/.test(r.log) && reason.test(r.log),
		r.log
	);
	ok(
		`${label}: the summary says the image is unsigned and why`,
		/This image is unsigned/.test(r.summary) && reason.test(r.summary),
		r.summary
	);
	ok(`${label}: signed=false and no verify command`, r.out.signed === "false" && !/attestation verify/.test(r.summary));
}

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
