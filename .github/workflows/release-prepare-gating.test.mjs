//
// @Project: workflows
// @Filename: /release-prepare-gating.test.mjs
// @Date: 2026-12-06 00:00:00 -08:00 (1765008000)
// @Author: Nate Corcoran <CLDMV>
// @Email: <Shinrai@users.noreply.github.com>
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
//

// Static wiring test: the release-PR prepare half must stop cleanly when there
// is nothing to release (#656 — a no-op "Merge master into next" used to run
// calculate-version with an empty bump and fail "Input 'version-bump' is
// required"). Pins, per composite and workflow:
//   - create-release-pr: a release-gate step (explicit inputs.version-bump
//     forces a release; otherwise check-release-commit must have found one)
//     gates every later prepare step and every publish step that consumes the
//     version outputs;
//   - update-release-pr: the refresh path already gates calculate-version and
//     the version-writing steps on should-create-pr (regression pin);
//   - workflow-next-release.yml / workflow-hotfixes-release.yml: the publish
//     job is gated on the prepare half's has-changes, so a prepare that
//     stopped before the bump skips publish instead of failing on the
//     missing patch artifact.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const actionPath =
	process.env.GATING_ACTION_PATH || path.join(repoRoot, ".github", "actions", "github", "jobs", "create-release-pr", "action.yml");
const updatePath =
	process.env.GATING_UPDATE_PATH || path.join(repoRoot, ".github", "actions", "github", "jobs", "update-release-pr", "action.yml");
const nextReleasePath = process.env.GATING_NEXT_PATH || path.join(repoRoot, ".github", "workflows", "workflow-next-release.yml");
const hotfixesPath = process.env.GATING_HOTFIXES_PATH || path.join(repoRoot, ".github", "workflows", "workflow-hotfixes-release.yml");

let failures = 0;
function ok(name, got, detail) {
	if (got === true) {
		console.log(`✅ ${name}`);
	} else {
		failures++;
		console.error(`❌ ${name}${detail ? `: ${detail}` : ""}`);
	}
}

// Parse the `steps:` list of a composite action into ordered entries
// { name, id, if, body } from the 4-space-indented list items. `if` is the
// single-line value; `body` is the raw text of the step (for run-block checks).
function parseSteps(text) {
	const lines = text.split("\n");
	const steps = [];
	let current = null;
	for (const line of lines) {
		const start = line.match(/^ {4}- name: (.*)$/);
		if (start) {
			if (current) steps.push(current);
			current = { name: start[1].trim(), id: "", if: "", body: [line] };
			continue;
		}
		if (!current) continue;
		if (/^ {4}- /.test(line)) {
			// another top-level list item that is not a step (defensive)
			steps.push(current);
			current = null;
			continue;
		}
		if (/^ {6}/.test(line) || line === "") {
			current.body.push(line);
			const idMatch = line.match(/^ {6}id: (.*)$/);
			if (idMatch) current.id = idMatch[1].trim();
			const ifMatch = line.match(/^ {6}if: (.*)$/);
			if (ifMatch) current.if = ifMatch[1].trim();
		}
	}
	if (current) steps.push(current);
	return steps;
}

function jobIf(workflowText, jobKey) {
	const lines = workflowText.split("\n");
	const start = lines.findIndex((l) => l === `    ${jobKey}:`);
	if (start === -1) return null;
	for (let i = start + 1; i < lines.length; i++) {
		const m = lines[i].match(/^ {8}if: (.*)$/);
		if (m) return m[1].trim();
		if (/^ {4}[a-z-]+:$/.test(lines[i]) && i > start) return null;
	}
	return null;
}

// ── create-release-pr ────────────────────────────────────────────────────────
const actionText = fs.readFileSync(actionPath, "utf8");
const steps = parseSteps(actionText);

const prepCheckIdx = steps.findIndex((s) => s.id === "commit-check-prep");
const pubCheckIdx = steps.findIndex((s) => s.id === "commit-check");
ok("create-release-pr parses its steps and finds commit-check-prep", prepCheckIdx !== -1);
ok("create-release-pr finds commit-check (publish half)", pubCheckIdx !== -1);

const gatePrep = steps.find((s) => s.id === "release-gate-prep");
ok("the prepare release gate exists", Boolean(gatePrep));
if (gatePrep) {
	ok("the prepare release gate runs after commit-check-prep", steps.indexOf(gatePrep) > prepCheckIdx);
	const body = gatePrep.body.join("\n");
	ok(
		"the prepare release gate forces on an explicit inputs.version-bump",
		body.includes("EXPLICIT_BUMP: ${{ inputs.version-bump }}") && body.includes('[ -n "$EXPLICIT_BUMP" ]')
	);
	ok(
		"the prepare release gate otherwise requires check-release-commit to have found a release",
		body.includes("SHOULD_CREATE_PR: ${{ steps.commit-check-prep.outputs.should-create-pr }}") &&
			body.includes('[ "$SHOULD_CREATE_PR" = "true" ]')
	);
}

const laterPrepare = steps.slice(prepCheckIdx + 1).filter((s) => s.if.includes("inputs.mode == 'prepare'") && s.id !== "release-gate-prep");
ok("there are prepare steps after commit-check-prep to gate", laterPrepare.length >= 8, `found ${laterPrepare.length}`);
ok(
	"every prepare step after commit-check-prep is gated on the release decision",
	laterPrepare.every((s) => s.if.includes("steps.release-gate-prep.outputs.release == 'true'")),
	laterPrepare
		.filter((s) => !s.if.includes("steps.release-gate-prep.outputs.release == 'true'"))
		.map((s) => s.name)
		.join(", ") || "none ungated"
);

const earlyPrepare = steps.slice(0, prepCheckIdx).filter((s) => s.if.includes("inputs.mode == 'prepare'"));
ok(
	"no prepare step before commit-check-prep carries the gate (checkout/install must always run)",
	earlyPrepare.every((s) => !s.if.includes("steps.release-gate-prep.outputs.release == 'true'"))
);

const gatePub = steps.find((s) => s.id === "release-gate-pub");
ok("the publish release gate exists", Boolean(gatePub));
if (gatePub) {
	ok("the publish release gate runs after commit-check", steps.indexOf(gatePub) > pubCheckIdx);
	const body = gatePub.body.join("\n");
	ok(
		"the publish release gate forces on an explicit inputs.version-bump too",
		body.includes('[ -n "$EXPLICIT_BUMP" ]') && body.includes('[ "$SHOULD_CREATE_PR" = "true" ]')
	);
}

// Every publish-mode step after commit-check must carry BOTH the base-check
// gate and the release-decision gate — collecting on `mode == 'publish'`
// alone (not on the base-check reference) so a step that omits either gate
// is caught, as the summary step was before #656's fix gated it.
const laterPublish = steps.slice(pubCheckIdx + 1).filter((s) => s.if.includes("inputs.mode == 'publish'") && s.id !== "release-gate-pub");
ok("there are publish steps after commit-check to gate", laterPublish.length >= 11, `found ${laterPublish.length}`);
ok(
	"every publish step after commit-check carries the base-check gate",
	laterPublish.every((s) => s.if.includes("steps.base-check.outputs.ok == 'true'")),
	laterPublish
		.filter((s) => !s.if.includes("steps.base-check.outputs.ok == 'true'"))
		.map((s) => s.name)
		.join(", ") || "none ungated"
);
ok(
	"every publish step after commit-check is gated on the release decision",
	laterPublish.every((s) => s.if.includes("steps.release-gate-pub.outputs.release == 'true'")),
	laterPublish
		.filter((s) => !s.if.includes("steps.release-gate-pub.outputs.release == 'true'"))
		.map((s) => s.name)
		.join(", ") || "none ungated"
);

// ── update-release-pr (refresh path) ─────────────────────────────────────────
const updateText = fs.readFileSync(updatePath, "utf8");
const updateSteps = parseSteps(updateText);
const updateVersion = updateSteps.find((s) => s.id === "version-prep");
ok(
	"update-release-pr gates calculate-version on should-create-pr",
	Boolean(updateVersion) && updateVersion.if.includes("steps.release-check-prep.outputs.should-create-pr == 'true'")
);
const updateVersionWriter = updateSteps.find((s) => s.name === "Update package version");
ok(
	"update-release-pr gates the version-writing step on should-create-pr too",
	Boolean(updateVersionWriter) && updateVersionWriter.if.includes("steps.release-check-prep.outputs.should-create-pr == 'true'")
);

// ── create-release-pr exposes the release decision as an output ─────────────
const actionOutputs = actionText.slice(actionText.indexOf("outputs:"), actionText.indexOf("runs:"));
ok(
	"create-release-pr exposes the release decision as its `release` output",
	actionOutputs.includes("  release:") && actionOutputs.includes("value: ${{ steps.release-gate-prep.outputs.release }}")
);

// ── the two release workflows gate publish on the prepare half's release
// decision — NOT on has-changes: an empty patch is a legitimate release (the
// branch already carries the version), and publish must still run then.
function jobBlock(workflowText, jobKey) {
	const lines = workflowText.split("\n");
	const start = lines.findIndex((l) => l === `    ${jobKey}:`);
	if (start === -1) return null;
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		if (/^ {4}[a-z-]+:$/.test(lines[i])) {
			end = i;
			break;
		}
	}
	return lines.slice(start, end).join("\n");
}
for (const [label, file] of [
	["workflow-next-release.yml", nextReleasePath],
	["workflow-hotfixes-release.yml", hotfixesPath]
]) {
	const text = fs.readFileSync(file, "utf8");
	const prepareBlock = jobBlock(text, "create-prepare");
	const jobCondition = jobIf(text, "create-publish");
	ok(`${label}: the create-prepare job exists`, typeof prepareBlock === "string");
	ok(
		`${label}: create-prepare exposes the release decision`,
		typeof prepareBlock === "string" && prepareBlock.includes("release: ${{ steps.prepare.outputs.release }}")
	);
	ok(`${label}: the create-publish job exists`, typeof jobCondition === "string");
	ok(
		`${label}: create-publish is gated on the prepare half's release decision`,
		typeof jobCondition === "string" && jobCondition.includes("needs.create-prepare.outputs.release == 'true'"),
		jobCondition === null ? "job not found" : jobCondition
	);
	ok(
		`${label}: create-publish is NOT gated on has-changes (empty patch is a legitimate release)`,
		typeof jobCondition === "string" && !jobCondition.includes("needs.create-prepare.outputs.has-changes == 'true'"),
		jobCondition === null ? "job not found" : jobCondition
	);
}

if (failures) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nrelease-prepare-gating: all checks passed");
