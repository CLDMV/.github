// @Project: @cldmv/.github
// @Filename: /self-release-same-ref.test.mjs
// @Date: 2026-12-06
// @Author: Shinrai
// @Last modified: 2026-12-06
// @Copyright: CLDMV

// @fileoverview The local-* self-release workflows must call the shared
// reusable workflows directly (`./.github/workflows/reusable-*.yml`), with
// jobs that mirror their `workflow-*` entry point. A reusable workflow
// cannot call another one with `./`, so the workflow-* files' own calls
// resolve at `@v4` — the previous release. If a release adds an input to a
// reusable and forwards it from the workflow-* file, a local copy that still
// reaches the reusable through the entry point fails at startup on the
// stale reusable. This test walks both pairs (local-publish ↔
// workflow-publish, local-update-major-version-tags ↔
// workflow-update-major-version-tags) and fails when a local copy's jobs
// drift from the workflow-* file: a missing, renamed or extra job, a
// different `needs`, a job condition that no longer contains the workflow-*
// condition, different permissions, or a `with:` / `secrets:` key set that
// no longer matches. It also proves the comparator bites on embedded
// fixtures first.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

// ── The parser ──────────────────────────────────────────────────────────────

/**
 * Parse one workflow's YAML text into its jobs. The repo's workflow files
 * are uniformly indented (4-space steps), so a line-based parse is exact
 * here: job keys sit at 4 spaces, job attributes at 8, `with:` / `secrets:`
 * entries at 12. Steps and their nested keys are ignored — only the job
 * attributes this test compares are collected.
 *
 * @param {string} text - The raw workflow file.
 * @returns {Map<string, {name: string, needs: string, if: string, permissions: string[], uses: string, withKeys: string[], secretsKeys: string[]}>}
 */
export function parseJobs(text) {
	const lines = text.split("\n");
	const jobs = new Map();
	let current = null;
	let block = null; // "with" | "secrets" | "permissions" while inside one
	let insideJobs = false; // only `jobs:` children are jobs — `on:` has 4-space keys too
	for (const line of lines) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const indent = (line.match(/^\s*/) || [""])[0].length;
		if (indent === 0) {
			// A workflow-level key ends any open job; only `jobs:` opens the
			// job map (`on:`'s children share the 4-space job-key indent).
			current = null;
			block = null;
			insideJobs = /^jobs:\s*$/.test(line);
			continue;
		}
		if (!insideJobs) continue;
		if (indent === 4) {
			// A job key — whether a previous job is open or not. Missing this
			// when a job is already open would silently drop every job after
			// the first (and the mirror check would then pass vacuously).
			const m = line.match(/^ {4}([A-Za-z0-9_-]+):\s*$/);
			if (m) {
				current = m[1];
				jobs.set(current, {
					name: "",
					needs: "",
					hasNeeds: false,
					if: "",
					hasIf: false,
					permissions: [],
					uses: "",
					withKeys: [],
					secretsKeys: []
				});
			} else {
				current = null;
			}
			block = null;
			continue;
		}
		if (!current) continue;
		if (indent < 8) {
			// Back at job-key level: the previous job ended.
			current = null;
			block = null;
			continue;
		}
		const job = jobs.get(current);
		if (indent === 8) {
			block = null;
			const m = line.match(/^ {8}([A-Za-z0-9_-]+):\s*(.*)$/);
			if (!m) continue;
			const [, key, value] = m;
			if (key === "with" || key === "secrets") {
				block = key;
			} else if (key === "permissions") {
				block = "permissions";
			} else {
				block = null;
				if (key === "name") job.name = value.trim();
				else if (key === "needs") {
					// Same treatment as `if`: record presence separately, so a
					// list-form (block-scalar) needs parses as empty on both
					// sides and still fails loudly instead of comparing
					// "" === "" and skipping the DAG check.
					job.hasNeeds = true;
					job.needs = value.trim();
				} else if (key === "if") {
					// Record presence separately from content: a multi-line
					// (block-scalar) condition leaves `if` empty or holding
					// only the block indicator, and the comparator must fail
					// loudly on both instead of silently skipping the check.
					job.hasIf = true;
					job.if = value.trim();
				} else if (key === "uses") job.uses = value.trim();
			}
			continue;
		}
		if (block === "with" || block === "secrets") {
			const m = line.match(/^ {12}([A-Za-z0-9_-]+):\s*(.*)$/);
			if (m && m[2].trim() !== "") {
				(block === "with" ? job.withKeys : job.secretsKeys).push(m[1]);
			}
		} else if (block === "permissions") {
			const m = line.match(/^ {12}([A-Za-z0-9_-]+):\s*(.*)$/);
			if (m && m[2].trim() !== "") job.permissions.push(`${m[1]}: ${m[2].trim()}`);
		}
	}
	return jobs;
}

/**
 * Parse a workflow's top-level `permissions:` block.
 *
 * @param {string} text - The raw workflow file.
 * @returns {string[]} Sorted `key: value` entries; empty when absent.
 */
export function parseWorkflowPermissions(text) {
	const lines = text.split("\n");
	let inside = false;
	const entries = [];
	for (const line of lines) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const indent = (line.match(/^\s*/) || [""])[0].length;
		if (indent === 0) {
			inside = /^permissions:\s*$/.test(line);
			continue;
		}
		if (inside && indent === 4) {
			const m = line.match(/^ {4}([A-Za-z0-9_-]+):\s*(.*)$/);
			if (m && m[2].trim() !== "") entries.push(`${m[1]}: ${m[2].trim()}`);
		}
	}
	return entries.sort();
}

// ── The comparator ──────────────────────────────────────────────────────────

const REUSABLE_USE = /^CLDMV\/\.github\/\.github\/workflows\/(reusable-[A-Za-z0-9-]+\.yml)@/;

/**
 * Compare one local copy against its workflow-* entry point. Returns the
 * violations; an empty list means the copies match.
 *
 * Comparison rules (structural, not expression text — the local copies add
 * the release-commit gate and compute values the entry point receives as
 * caller inputs):
 * - Every job of the workflow-* file must exist locally under the same key,
 *   and the local copy may add no reusable-call job of its own.
 * - `name` must be equal (cosmetic, compared loosely). `needs` must be
 *   present on both sides, on one line, and equal — a list-form (block
 *   scalar) `needs` fails loudly rather than comparing empty to empty.
 * - The workflow-* job's `if` condition must appear verbatim inside the
 *   local job's `if` (the local copy prepends the release gate).
 * - Job-level `permissions` entries must be equal.
 * - For each call the workflow-* file makes to a `reusable-*.yml@…`: the
 *   local call must be `./.github/workflows/<same reusable>` (same-ref, no
 *   tag), and the `with:` and `secrets:` KEY SETS must be equal — a release
 *   that adds a forwarded input or secret to the reusable must be mirrored
 *   here or CI fails.
 * - The two files' top-level `permissions:` blocks must be equal.
 *
 * @param {string} workflowText - The workflow-* entry point.
 * @param {string} localText - The local-* copy.
 * @returns {string[]} Violations, one per drift.
 */
export function compareLocalToWorkflow(workflowText, localText) {
	const violations = [];
	const wfJobs = parseJobs(workflowText);
	const localJobs = parseJobs(localText);

	for (const [key, wfJob] of wfJobs) {
		const localJob = localJobs.get(key);
		if (!localJob) {
			violations.push(`local copy is missing job ${key}`);
			continue;
		}
		if (localJob.name !== wfJob.name) {
			violations.push(`job ${key}: name drifted (workflow: ${JSON.stringify(wfJob.name)}, local: ${JSON.stringify(localJob.name)})`);
		}
		const normNeeds = (s) => s.replace(/\s+/g, "");
		const isBlockScalar = (v) => /^[|>][+-]?[0-9]*$/.test(v);
		if (wfJob.hasNeeds) {
			// Guarded workflow→local only by design: a local copy that ADDS a
			// needs the workflow job lacks is uncompared (the mirror's
			// direction is workflow-* → local; extra local structure is a
			// deliberate local choice, like the release gate).
			if (isBlockScalar(wfJob.needs) || (localJob.hasNeeds && isBlockScalar(localJob.needs))) {
				// A list-form (block-scalar) needs can't be compared
				// line-wise — fail loudly instead of comparing "" === ""
				// and silently skipping the DAG check.
				violations.push(`job ${key}: needs is a block scalar, which the drift test cannot compare — keep needs on one line`);
			} else if (!localJob.hasNeeds || !localJob.needs) {
				violations.push(`job ${key}: local copy has no needs to mirror the workflow's`);
			} else if (normNeeds(localJob.needs) !== normNeeds(wfJob.needs)) {
				violations.push(`job ${key}: needs drifted (workflow: ${JSON.stringify(wfJob.needs)}, local: ${JSON.stringify(localJob.needs)})`);
			}
		}
		// Compare the condition's expression, not its `${{ }}` wrapper: the
		// local copy prepends the release gate, so its condition contains the
		// workflow's expression rather than equalling it.
		const inner = (s) =>
			s
				.replace(/^\$\{\{/, "")
				.replace(/\}\}\s*$/, "")
				.trim();
		if (wfJob.hasIf) {
			// Same workflow→local-only direction as needs: a local copy that
			// ADDS an if the workflow job lacks is uncompared by design.
			if (!localJob.hasIf || !localJob.if) {
				violations.push(`job ${key}: local copy has no if condition to mirror the workflow's`);
			} else if (isBlockScalar(wfJob.if) || isBlockScalar(localJob.if)) {
				// A multi-line condition can't be compared line-wise — fail
				// loudly instead of silently skipping the check.
				violations.push(`job ${key}: if is a block scalar, which the drift test cannot compare — keep the condition on one line`);
			} else if (!inner(localJob.if).includes(inner(wfJob.if))) {
				violations.push(`job ${key}: local if does not contain the workflow's condition (workflow: ${JSON.stringify(wfJob.if)})`);
			}
		}
		const normPerms = (a) => [...a].sort().join("; ");
		if (normPerms(localJob.permissions) !== normPerms(wfJob.permissions)) {
			violations.push(
				`job ${key}: permissions drifted (workflow: [${normPerms(wfJob.permissions)}], local: [${normPerms(localJob.permissions)}])`
			);
		}
		const wfReusable = wfJob.uses.match(REUSABLE_USE);
		if (wfReusable) {
			const expectedLocalUse = `./.github/workflows/${wfReusable[1]}`;
			if (localJob.uses !== expectedLocalUse) {
				violations.push(`job ${key}: uses must be ${JSON.stringify(expectedLocalUse)} (same ref), got ${JSON.stringify(localJob.uses)}`);
			}
			const diffKeys = (a, b) => {
				const sa = [...a].sort();
				const sb = [...b].sort();
				const missing = sa.filter((k) => !sb.includes(k));
				const extra = sb.filter((k) => !sa.includes(k));
				return [missing, extra];
			};
			const [withMissing, withExtra] = diffKeys(wfJob.withKeys, localJob.withKeys);
			if (withMissing.length || withExtra.length) {
				violations.push(`job ${key}: with: keys drifted (workflow-only: [${withMissing}], local-only: [${withExtra}])`);
			}
			const [secretMissing, secretExtra] = diffKeys(wfJob.secretsKeys, localJob.secretsKeys);
			if (secretMissing.length || secretExtra.length) {
				violations.push(`job ${key}: secrets: keys drifted (workflow-only: [${secretMissing}], local-only: [${secretExtra}])`);
			}
		}
	}
	for (const key of localJobs.keys()) {
		if (!wfJobs.has(key)) violations.push(`local copy has job ${key} with no workflow counterpart`);
	}
	const normPerms = (a) => [...a].sort().join("; ");
	if (normPerms(parseWorkflowPermissions(localText)) !== normPerms(parseWorkflowPermissions(workflowText))) {
		violations.push(
			`workflow-level permissions drifted (workflow: [${normPerms(parseWorkflowPermissions(workflowText))}], local: [${normPerms(parseWorkflowPermissions(localText))}])`
		);
	}
	return violations;
}

// ── The comparator bites: embedded fixtures, one per drift class ────────────

const wfFixture = `
permissions:
    contents: write
jobs:
    lint:
        name: Lint
        if: \${{ inputs.debug == true }}
    build:
        name: Build
        needs: setup
        if: \${{ inputs.node_project == false }}
        permissions:
            contents: write
        uses: CLDMV/.github/.github/workflows/reusable-build.yml@v4
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}
`;

const localFixture = (overrides = {}) => `
permissions:
    contents: write
jobs:
${
	overrides.jobs ??
	`    lint:
        name: Lint
        if: \${{ gate && inputs.debug == true }}
    build:
        name: Build
        needs: setup
        if: \${{ gate && inputs.node_project == false }}
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
}
`;

console.log("The comparator bites on embedded fixtures:");
ok(
	"a local with: key set missing a workflow key is caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    build:
        name: Build
        needs: setup
        if: \${{ gate && inputs.node_project == false }}
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
        secrets:
            token: \${{ secrets.token }}`
		})
	).some((v) => v.includes("with: keys drifted"))
);
ok(
	"a local call still tagged at a release is caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    build:
        name: Build
        needs: setup
        if: \${{ gate && inputs.node_project == false }}
        permissions:
            contents: write
        uses: CLDMV/.github/.github/workflows/reusable-build.yml@v4
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
		})
	).some((v) => v.includes("same ref"))
);
ok(
	"a local copy missing the mirrored job is caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    other:
        name: Other
        uses: ./.github/workflows/reusable-build.yml`
		})
	).some((v) => v.includes("missing job build"))
);
ok(
	"a local copy missing a job after the first is caught (the parser sees every job)",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    lint:
        name: Lint
        if: \${{ gate && inputs.debug == true }}`
		})
	).some((v) => v.includes("missing job build"))
);
ok(
	"a drifted needs is caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    build:
        name: Build
        needs: something-else
        if: \${{ gate && inputs.node_project == false }}
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
		})
	).some((v) => v.includes("needs drifted"))
);
ok(
	"a local if that drops the workflow's condition is caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    build:
        name: Build
        needs: setup
        if: \${{ gate }}
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
		})
	).some((v) => v.includes("if does not contain"))
);
ok(
	"drifted job permissions are caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    build:
        name: Build
        needs: setup
        if: \${{ gate && inputs.node_project == false }}
        permissions:
            packages: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
		})
	).some((v) => v.includes("permissions drifted"))
);
ok(
	"drifted secrets: keys are caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    build:
        name: Build
        needs: setup
        if: \${{ gate && inputs.node_project == false }}
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            other: \${{ secrets.other }}`
		})
	).some((v) => v.includes("secrets: keys drifted"))
);
ok(
	"a local copy that drops the if entirely is caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    build:
        name: Build
        needs: setup
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
		})
	).some((v) => v.includes("has no if condition"))
);
ok(
	"a block-scalar if fails loudly on either side",
	compareLocalToWorkflow(wfFixture.replace("if: ${{ inputs.node_project == false }}", "if: |"), localFixture()).some((v) =>
		v.includes("block scalar")
	) &&
		compareLocalToWorkflow(
			wfFixture,
			localFixture({
				jobs: `    build:
        name: Build
        needs: setup
        if: |
            gate && inputs.node_project == false
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
			})
		).some((v) => v.includes("block scalar"))
);
ok(
	"a local copy that drops needs entirely is caught",
	compareLocalToWorkflow(
		wfFixture,
		localFixture({
			jobs: `    lint:
        name: Lint
        if: \${{ gate && inputs.debug == true }}
    build:
        name: Build
        if: \${{ gate && inputs.node_project == false }}
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
		})
	).some((v) => v.includes("has no needs"))
);
ok(
	"a block-scalar needs fails loudly on either side",
	compareLocalToWorkflow(wfFixture.replace("needs: setup", "needs: |"), localFixture()).some((v) =>
		v.includes("needs is a block scalar")
	) &&
		compareLocalToWorkflow(
			wfFixture,
			localFixture({
				jobs: `    lint:
        name: Lint
        if: \${{ gate && inputs.debug == true }}
    build:
        name: Build
        needs: |
            setup
        if: \${{ gate && inputs.node_project == false }}
        permissions:
            contents: write
        uses: ./.github/workflows/reusable-build.yml
        with:
            alpha: 1
            beta: 2
        secrets:
            token: \${{ secrets.token }}`
			})
		).some((v) => v.includes("needs is a block scalar"))
);
ok(
	"a matching pair produces no violations",
	compareLocalToWorkflow(wfFixture, localFixture()).length === 0,
	compareLocalToWorkflow(wfFixture, localFixture()).join("; ")
);

// ── The real pairs ──────────────────────────────────────────────────────────

// The release gate every mirrored job carries locally: without it, any
// non-release push to the default branch would run the publish flow (tag +
// GitHub Release). The workflow-* files have no such gate — their callers
// apply it — so this property is checked separately from the mirror. The
// check is strict about the gate actually gating:
// - an `if` value carrying a same-line `#` comment is rejected (a comment
//   could contain the gate string and satisfy a substring check while the
//   expression gates nothing);
// - the gate must be a TOP-LEVEL `&&` conjunct of the stripped expression:
//   `||` binds looser than `&&`, so any OR-weakened form — `always() ||`,
//   `github.event_name == 'push' ||`, `success() ||` — has no gate conjunct
//   and is rejected, whatever the weakening disjunct is. One layer of
//   wrapping parens on a conjunct is stripped before comparing (the summary
//   job's `always() && (gate)` form).
// Exported so the mutation driver can prove the rejections bite.
export const RELEASE_GATE = "github.event_name == 'workflow_dispatch' || startsWith(github.event.head_commit.message, 'release:')";
const gateInner = (s) =>
	s
		.replace(/^\$\{\{/, "")
		.replace(/\}\}\s*$/, "")
		.trim();

/**
 * Split an expression on top-level `&&` (paren-aware) and return the
 * conjuncts, each trimmed with one layer of wrapping parens removed.
 */
const topLevelConjuncts = (expr) => {
	const conjuncts = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < expr.length; i++) {
		if (expr[i] === "(") depth++;
		else if (expr[i] === ")") depth--;
		else if (depth === 0 && expr.startsWith("&&", i)) {
			conjuncts.push(expr.slice(start, i));
			i += 1;
			start = i + 1;
		}
	}
	conjuncts.push(expr.slice(start));
	return conjuncts.map((c) => c.trim().replace(/^\(/, "").replace(/\)$/, "").trim());
};

export function checkReleaseGate(ifValue) {
	const violations = [];
	const hasSameLineComment = (() => {
		let inside = false;
		for (let i = 0; i < ifValue.length; i++) {
			if (!inside && ifValue.startsWith("${{", i)) {
				inside = true;
				i += 2;
				continue;
			}
			if (inside && ifValue.startsWith("}}", i)) {
				inside = false;
				i += 1;
				continue;
			}
			if (!inside && ifValue[i] === "#") return true;
		}
		return false;
	})();
	if (hasSameLineComment) {
		violations.push("its if carries a same-line comment — keep the condition on one line, no comment");
	}
	const expr = gateInner(ifValue);
	if (!expr.includes(RELEASE_GATE)) {
		violations.push("its if does not contain the release gate");
	}
	if (!topLevelConjuncts(expr).includes(RELEASE_GATE)) {
		violations.push("its if does not gate on the release gate — it must be a top-level && conjunct, not OR-weakened");
	}
	return violations;
}

console.log("\nThe local self-release copies match their workflow-* entry points:");
for (const [wfFile, localFile] of [
	[".github/workflows/workflow-publish.yml", ".github/workflows/local-publish.yml"],
	[".github/workflows/workflow-update-major-version-tags.yml", ".github/workflows/local-update-major-version-tags.yml"]
]) {
	const wfText = fs.readFileSync(path.join(repoRoot, wfFile), "utf8");
	const localText = fs.readFileSync(path.join(repoRoot, localFile), "utf8");
	const violations = compareLocalToWorkflow(wfText, localText);
	ok(`${localFile} mirrors ${wfFile}`, violations.length === 0, violations.join("\n     "));
	// Every mirrored job that has a condition must keep the release gate in
	// it, actually gating (the comparator itself stays generic — this
	// property is local-only).
	const wfJobs = parseJobs(wfText);
	const localJobs = parseJobs(localText);
	for (const [key, localJob] of localJobs) {
		if (!wfJobs.has(key) || !localJob.hasIf) continue;
		const gateViolations = checkReleaseGate(localJob.if);
		ok(`${localFile}: job ${key} keeps the release gate in its if`, gateViolations.length === 0, gateViolations.join("; "));
	}
}

// Every direct reusable call in the local copies resolves to a file in this
// repository — the same-ref property that makes a release run its own copy.
console.log("\nEvery direct reusable call resolves to a file in this repository:");
for (const localFile of [".github/workflows/local-publish.yml", ".github/workflows/local-update-major-version-tags.yml"]) {
	const localText = fs.readFileSync(path.join(repoRoot, localFile), "utf8");
	const jobs = parseJobs(localText);
	const directUses = [...jobs.values()].map((j) => j.uses).filter((u) => u.startsWith("./"));
	ok(
		`${localFile}: ${directUses.length} direct call(s) resolve`,
		directUses.length > 0 && directUses.every((u) => fs.existsSync(path.join(repoRoot, u.replace(/^\.\//, "")))),
		directUses.join(", ")
	);
}

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nself-release-same-ref: all checks passed");
