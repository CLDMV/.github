/**
 * @fileoverview Per-repo bootstrap. Applies the v4 org baseline to ONE repo:
 *   - create next/hotfixes if missing, plus the orphan badges branch the
 *     coverage badge job pushes to (never reset if it exists; opt out with
 *     create_badges_branch=false)
 *   - flip repo settings (auto-merge, delete-branch-on-merge, merge methods,
 *     and PR-merge dialog defaults: title=PR title, body=PR description for
 *     both merge and squash — the per-branch ruleset picks which method runs)
 *   - enable always-free security toggles (Dependabot alerts + security
 *     updates, private vulnerability reporting, Dependabot security update
 *     PRs)
 *   - replace the four rulesets (master, next, hotfixes, branch naming) from the shared builders module
 *   - apply the central GHAS-workflow config (data/code-scanning-skips.json)
 *     to the repo's CLDMV_SKIP_CODE_SCANNING / CLDMV_SKIP_DEPENDENCY_REVIEW
 *     Actions variables: private repos default to SKIPPED unless opted into
 *     the `scan` list; public repos never default-skip; explicit `skip`
 *     entries override (`variables` phase; needs the App's "Variables:
 *     Read and write" repository permission)
 *   - record the repo's `branch-model` org custom property (`settings` phase,
 *     only when `branch_model` is passed). Repos whose property is `legacy`,
 *     `custom` or `fork` are skipped entirely unless `force` is set.
 *
 * Opt-in paid-on-private security products (3-way: off | public-only | all,
 * default off; both are free on public, paid on private):
 *   - GitHub Code Security (CodeQL alerts surface): `code_security`
 *   - Secret Protection (scanning + push protection): `secret_protection`
 *
 * Overwrites diverged values and emits a warning per divergence so the
 * audit trail captures what changed. Idempotent — re-running is safe.
 *
 * Manual one-time toggles (NOT managed by this action because GitHub does
 * not expose them via REST, GraphQL, or gh CLI — confirmed against the
 * docs and community/community#188598):
 *   - Settings → General → Pull Requests → "Auto-close issues with merged
 *     linked pull requests" (recommended ON). Surfaced as a reminder line
 *     in the bootstrap summary so it's not silently missed.
 *
 * Called by:
 *   - org-onboarding.yml in the org's private org-admin repo (matrix fanout
 *     across many repos; template in examples/.../packaging-docs/)
 *   - examples/.../v4-bootstrap.yml (per-repo dispatch)
 *
 * @module @cldmv/.github.github.jobs.org-bootstrap-repo
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getInput, setOutput, appendSummary } from "../../../common/common/core.mjs";
import { api } from "../../api/_api/core.mjs";
import { createOrphanBadgesBranch } from "./badges-branch.mjs";
import {
	BRANCH_MODEL_PROPERTY,
	parseBranchModel,
	readBranchModel,
	branchModelSkipReason,
	branchModelForceWarning,
	branchModelPatchBody
} from "./branch-model.mjs";
import { parseRefuseForks, forkGuard } from "./fork-guard.mjs";
import { evaluatePolicies, readPolicies } from "./prt-policy.mjs";
import { buildAll, DEFAULT_OPTS } from "../../../../../docs/tools/ruleset-generator/builders.mjs";

const warnings = [];
const applied = [];
const manualSteps = [];

function warn(msg) {
	warnings.push(msg);
	console.log(`⚠️  ${msg}`);
}

function note(msg) {
	console.log(`ℹ️  ${msg}`);
}

function ok(msg, stepId) {
	console.log(`✅ ${msg}`);
	if (stepId) applied.push(stepId);
}

// Surface a manual one-time toggle that this action cannot manage (GitHub
// doesn't expose the setting via any API surface). Distinct from warn() so
// it doesn't read as "we overwrote your value" — there's nothing to overwrite.
function manual(msg) {
	manualSteps.push(msg);
	console.log(`📝 MANUAL: ${msg}`);
}

function finish(status, reason = "") {
	setOutput("status", status);
	setOutput("skip_reason", reason);
	setOutput("applied", applied.join(","));
	setOutput("warnings", warnings.join("\n"));
	if (status === "skipped") {
		appendSummary(`### ⏭️ Bootstrap skipped — ${reason}`);
	} else {
		appendSummary(`### ${status === "succeeded" ? "✅" : "❌"} Bootstrap ${status}`);
		if (applied.length) {
			appendSummary("");
			appendSummary(`**Applied:** ${applied.length} step(s)`);
			for (const a of applied) appendSummary(`- \`${a}\``);
		}
		if (warnings.length) {
			appendSummary("");
			appendSummary(`**Warnings (divergence from baseline — overwritten):**`);
			for (const w of warnings) appendSummary(`- ${w}`);
		}
		if (manualSteps.length) {
			appendSummary("");
			appendSummary(`**Manual one-time toggles (GitHub doesn't expose these via API — check the repo UI once):**`);
			for (const m of manualSteps) appendSummary(`- ${m}`);
		}
	}
	process.exit(status === "failed" ? 1 : 0);
}

async function main() {
	const token = getInput("github_token", { required: true });
	const dryRun = getInput("dry_run") !== "false";
	const stepsCsv = getInput("steps") || "branches,settings,security,rulesets,variables";
	const steps = new Set(
		stepsCsv
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean)
	);
	const nextBranch = getInput("next_branch") || "next";
	const hotfixesBranch = getInput("hotfixes_branch") || "hotfixes";
	const badgesBranch = getInput("badges_branch") || "badges";
	const createBadgesBranch = getInput("create_badges_branch") !== "false";
	const botAppId = parseInt(getInput("bot_app_id") || "1910694", 10);
	// Security feature policies are 3-way: "off" | "public-only" | "all".
	// public-only resolves per-repo against the visibility check below.
	//
	// `code_security` is the operator-facing name (matches the unbundled
	// product name); internally it drives the `security_and_analysis.advanced_security`
	// API field — GitHub kept the legacy field name after unbundling.
	const codeSecurityPolicy = (getInput("code_security") || "off").toLowerCase();
	const secretProtectionPolicy = (getInput("secret_protection") || "off").toLowerCase();
	// Override source for the `variables` phase config. Empty = the
	// data/code-scanning-skips.json bundled at this action's ref; inline JSON
	// (starts with `{`) or a workspace-relative path lets a third-party org
	// supply its own list without forking this repo.
	const codeScanningConfigInput = (getInput("code_scanning_config") || "").trim();
	// Empty = leave the branch-model property alone (the org fanout default).
	const branchModel = parseBranchModel(getInput("branch_model"));
	const force = getInput("force") === "true";
	// Opt-in: fail on a fork (or an unreadable repo) before any phase runs. `force` and `dry_run` don't override it.
	const refuseForks = parseRefuseForks(getInput("refuse_forks"));
	for (const [name, val] of [
		["code_security", codeSecurityPolicy],
		["secret_protection", secretProtectionPolicy]
	]) {
		if (!["off", "public-only", "all"].includes(val)) {
			throw new Error(`Invalid ${name}: "${val}" (expected one of: off, public-only, all)`);
		}
	}

	const targetRepo = getInput("target_repo") || process.env.GITHUB_REPOSITORY || "";
	const [owner, repo] = targetRepo.split("/");
	if (!owner || !repo) throw new Error(`Invalid target_repo: "${targetRepo}" (expected owner/name)`);

	const ctx = { token, owner, repo };
	console.log(`🚀 Bootstrap ${owner}/${repo}  (dry_run=${dryRun}, steps=${[...steps].join("+")})`);

	/** Wrap a mutating call so dry_run suppresses the fire-the-API part. */
	async function mutate(method, path, body, _) {
		if (dryRun) {
			console.log(`🔸 [dry-run] would ${method} ${path}`);
			return null;
		}
		return api(method, path, body, ctx);
	}

	// ── PRECHECK ───────────────────────────────────────────────────────────
	let repoInfo;
	let readError = "";
	try {
		repoInfo = await api("GET", "", null, ctx);
	} catch (err) {
		readError = err.message;
		if (!refuseForks) throw new Error(`Could not GET repo ${owner}/${repo}: ${err.message}`, { cause: err });
	}
	const forkVerdict = forkGuard({ refuse: refuseForks, repo: repoInfo, error: readError, slug: `${owner}/${repo}` });
	if (forkVerdict.action === "fail") throw new Error(forkVerdict.message);
	if (repoInfo.archived) return finish("skipped", "archived");
	const defaultBranch = repoInfo.default_branch || "master";
	if (defaultBranch !== "master") {
		warn(`default branch is "${defaultBranch}", not master — proceeding with that as the master analog`);
	}

	let defaultBranchSha;
	try {
		const ref = await api("GET", `/git/ref/heads/${defaultBranch}`, null, ctx);
		defaultBranchSha = ref.object?.sha || "";
	} catch (_) {
		return finish("skipped", `no commits on default branch ${defaultBranch}`);
	}
	if (!defaultBranchSha) return finish("skipped", `default branch ${defaultBranch} has no HEAD`);

	// ── BRANCH MODEL GUARD ────────────────────────────────────────────────
	// Runs before any phase: `legacy` / `custom` repos keep their own flow,
	// and a `fork` would get the upstream's — none of which the v4 rulesets
	// and settings are right for.
	const orgCall = (method, path, body) => api(method, path, body, { token });
	const branchModelRead = await readBranchModel(orgCall, owner, repo);
	if (branchModelRead.error) {
		warn(
			`could not read the \`${BRANCH_MODEL_PROPERTY}\` custom property (${branchModelRead.error}) — the legacy/custom/fork guard can't run; proceeding`
		);
	} else {
		note(`${BRANCH_MODEL_PROPERTY} property: ${branchModelRead.value ?? "(unset)"}`);
	}
	const skipReason = branchModelSkipReason({ current: branchModelRead.value, requested: branchModel, force });
	if (skipReason) return finish("skipped", skipReason);
	if (force) {
		const forceWarning = branchModelForceWarning({ current: branchModelRead.value, requested: branchModel });
		if (forceWarning) warn(forceWarning);
	}

	// ── PULL_REQUEST_TARGET EVENT POLICY ─────────────────────────────────
	// GitHub's default Actions event policy blocks pull_request_target in
	// public repositories; the shared caller templates (CLA, dependabot
	// recreate, hotfix redirector, labeler, member auto-merge, PR title
	// normalizer, welcome) need an org Actions event policy that allows the
	// event for their workflow files. Warn-only: this never fails the
	// bootstrap.
	if (repoInfo.private === false) {
		const dataPath = new URL("../../../../../data/pull-request-target-workflows.json", import.meta.url);
		const { workflow_patterns: workflowPatterns, allowed_events: allowedEvents } = JSON.parse(readFileSync(dataPath, "utf8"));
		let verdict = null;
		try {
			const policies = await readPolicies((path) => api("GET", path, null, ctx));
			verdict = evaluatePolicies(policies, {
				repoName: repo,
				repoId: repoInfo.id,
				patterns: workflowPatterns,
				events: allowedEvents
			});
		} catch (err) {
			// The read needs the App's Administration permission; a 403/404 or
			// an answer of an unknown shape is a warning, never a bootstrap
			// failure.
			warn(
				`could not read the Actions event policies for \`${owner}/${repo}\` (${err.message.split("\n")[0]}) — the pull_request_target policy check was skipped; make sure the bot App can read repository Actions policies`
			);
		}
		if (verdict) {
			if (verdict.covered) {
				ok("an Actions event policy allows pull_request_target for the shared caller workflows", "actions-event-policy.covered");
			} else if (verdict.wouldCover?.length) {
				for (const name of verdict.wouldCover) {
					warn(
						`policy \`${name}\` would allow the shared callers, but it selects repositories by custom property, so the bootstrap can't confirm it applies to \`${owner}/${repo}\`; check the property value`
					);
				}
			} else {
				warn(
					`no active Actions event policy allows the pull_request_target workflows for \`${owner}/${repo}\` (public repos block the event by default). Missing: ${verdict.missing.join("; ")}. ` +
						`Add or update an org Actions event policy that allows ${allowedEvents.join(", ")} for the shared caller workflows — see docs/migration/actions-event-policies.md.`
				);
			}
		}
	}

	// ── BRANCHES ──────────────────────────────────────────────────────────
	if (steps.has("branches")) {
		for (const branch of [nextBranch, hotfixesBranch]) {
			let exists = false;
			let existingSha = "";
			try {
				const ref = await api("GET", `/git/ref/heads/${branch}`, null, ctx);
				exists = true;
				existingSha = ref.object?.sha || "";
			} catch (err) {
				if (!err.message.includes("404")) throw err;
			}
			if (exists) {
				if (existingSha !== defaultBranchSha) {
					note(
						`${branch} exists at ${existingSha.slice(0, 7)} (diverged from ${defaultBranch}@${defaultBranchSha.slice(0, 7)}) — leaving alone`
					);
				} else {
					note(`${branch} already at ${defaultBranch} HEAD — no-op`);
				}
				applied.push(`branch.${branch}.existed`);
				continue;
			}
			await mutate("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: defaultBranchSha }, `create ${branch}`);
			ok(`created ${branch} at ${defaultBranchSha.slice(0, 7)}`, `branch.${branch}.created`);
		}
	}

	if (steps.has("branches") && createBadgesBranch) {
		let exists = false;
		try {
			await api("GET", `/git/ref/heads/${badgesBranch}`, null, ctx);
			exists = true;
		} catch (err) {
			if (!err.message.includes("404")) throw err;
		}
		if (exists) {
			// Holds badge history — never reset.
			note(`${badgesBranch} already exists — leaving alone`);
			applied.push(`branch.${badgesBranch}.existed`);
		} else if (dryRun) {
			console.log(`🔸 [dry-run] would create orphan ${badgesBranch} branch (tree + commit + ref)`);
			applied.push(`branch.${badgesBranch}.created`);
		} else {
			await createOrphanBadgesBranch((method, path, body) => api(method, path, body, ctx), badgesBranch);
			ok(`created orphan ${badgesBranch} branch`, `branch.${badgesBranch}.created`);
		}
	}

	// ── REPO SETTINGS ─────────────────────────────────────────────────────
	if (steps.has("settings")) {
		const expected = {
			allow_auto_merge: true,
			delete_branch_on_merge: false,
			allow_squash_merge: true,
			allow_merge_commit: true,
			allow_rebase_merge: false,
			allow_update_branch: true,
			web_commit_signoff_required: false,
			// Default the PR-merge dialog to "title = PR title, body = PR
			// description" for both methods. Per-branch ruleset
			// `allowed_merge_methods` picks which method runs on which
			// branch; these defaults shape the commit message that
			// method produces. The release-PR body is the categorized
			// changelog, so squash-merging next→master into a single
			// commit with PR_BODY puts that changelog into the master
			// commit message — readable directly in `git log master`.
			merge_commit_title: "PR_TITLE",
			merge_commit_message: "PR_BODY",
			squash_merge_commit_title: "PR_TITLE",
			squash_merge_commit_message: "PR_BODY"
		};
		const diff = {};
		for (const [k, v] of Object.entries(expected)) {
			const actual = repoInfo[k];
			if (actual !== v) {
				warn(`setting \`${k}\` was \`${actual}\`, overwriting to \`${v}\``);
				diff[k] = v;
			}
		}
		if (Object.keys(diff).length > 0) {
			await mutate("PATCH", "", diff, "patch repo settings");
			ok(`patched repo settings: ${Object.keys(diff).join(", ")}`, "settings.patched");
		} else {
			note("repo settings already match baseline");
			applied.push("settings.already-correct");
		}

		// Record the branch model as an org custom property. A missing
		// property definition or App permission is a warning, never a failure.
		if (branchModel) {
			if (!branchModelRead.error && branchModelRead.value === branchModel) {
				note(`${BRANCH_MODEL_PROPERTY} already \`${branchModel}\``);
				applied.push("settings.branch-model.already-correct");
			} else {
				if (branchModelRead.value) {
					warn(`${BRANCH_MODEL_PROPERTY} was \`${branchModelRead.value}\`, overwriting to \`${branchModel}\``);
				}
				if (dryRun) {
					console.log(`🔸 [dry-run] would PATCH /orgs/${owner}/properties/values (${BRANCH_MODEL_PROPERTY}=${branchModel})`);
					applied.push("settings.branch-model.set");
				} else {
					try {
						await orgCall("PATCH", `/orgs/${owner}/properties/values`, branchModelPatchBody(repo, branchModel));
						ok(`set ${BRANCH_MODEL_PROPERTY}=${branchModel}`, "settings.branch-model.set");
					} catch (err) {
						warn(
							`could not set the \`${BRANCH_MODEL_PROPERTY}\` custom property (${err.message}). Check that the property is ` +
								`defined at https://github.com/organizations/${owner}/settings/custom-properties and that the App has the ` +
								`organization "Custom properties" read and write permission.`
						);
					}
				}
			}
		}

		// Surface the one PR-settings toggle GitHub doesn't expose via API.
		// Repeats every run because we can't read its current state to
		// suppress the reminder once it's been flipped — that's the price
		// of GitHub's API gap. Worded as a check, not an alarm.
		manual(
			'Settings → General → Pull Requests → "Auto-close issues with merged linked pull requests" — confirm ON (UI-only; not in REST/GraphQL/gh CLI).'
		);
	}

	// ── SECURITY ──────────────────────────────────────────────────────────
	if (steps.has("security")) {
		// Dependabot vulnerability alerts. GET returns 204 if enabled, 404 if not.
		try {
			await api("GET", "/vulnerability-alerts", null, ctx);
			note("vulnerability-alerts already enabled");
			applied.push("security.vuln-alerts.already-on");
		} catch (err) {
			if (!err.message.includes("404")) throw err;
			warn("vulnerability-alerts was OFF, turning ON");
			await mutate("PUT", "/vulnerability-alerts", null, "enable vulnerability-alerts");
			ok("enabled vulnerability-alerts", "security.vuln-alerts.enabled");
		}

		// Automated security fixes (the auto-PR creation for vuln fixes).
		// Same GET-204-vs-404 protocol.
		try {
			await api("GET", "/automated-security-fixes", null, ctx);
			note("automated-security-fixes already enabled");
			applied.push("security.auto-fixes.already-on");
		} catch (err) {
			if (!err.message.includes("404")) throw err;
			warn("automated-security-fixes was OFF, turning ON");
			await mutate("PUT", "/automated-security-fixes", null, "enable automated-security-fixes");
			ok("enabled automated-security-fixes", "security.auto-fixes.enabled");
		}

		// Private vulnerability reporting only exists on public repos. On a
		// private repo the endpoint 404s and there's no toggle to point at,
		// so skip the check. On a public repo a 404/403 usually means the
		// org-level policy hasn't allowed it yet; surface where to enable it.
		if (repoInfo.private) {
			note("private-vulnerability-reporting is public-only — skipped on this private repo");
			applied.push("security.pvr.private-skip");
		} else {
			try {
				const prv = await api("GET", "/private-vulnerability-reporting", null, ctx);
				if (prv?.enabled) {
					note("private-vulnerability-reporting already enabled");
					applied.push("security.pvr.already-on");
				} else {
					warn("private-vulnerability-reporting was OFF, turning ON");
					await mutate("PUT", "/private-vulnerability-reporting", null, "enable PVR");
					ok("enabled private-vulnerability-reporting", "security.pvr.enabled");
				}
			} catch (err) {
				if (err.message.includes("404") || err.message.includes("403")) {
					const code = err.message.match(/\b40[34]\b/)?.[0] || "feature-unavailable";
					note(
						`private-vulnerability-reporting unavailable on \`${owner}/${repo}\` (HTTP ${code}). To enable: ` +
							`https://github.com/${owner}/${repo}/settings/security_analysis → "Private vulnerability reporting" → Enable. ` +
							`If toggle is greyed out, org admin must allow PVR at ` +
							`https://github.com/organizations/${owner}/settings/security_analysis first.`
					);
					applied.push("security.pvr.unavailable");
				} else {
					warn(`could not check private-vulnerability-reporting: ${err.message} — skipping`);
				}
			}
		}

		// security_and_analysis baseline.
		//
		// Every field below is driven by operator input (overwrite-with-warn,
		// same as the rest of the bootstrap). The two paid-on-private products
		// (Code Security + Secret Protection — both gated by GitHub billing
		// on private repos, free on public) use a 3-way policy resolved
		// per-repo against the repo's visibility:
		//
		//   code_security: off          → disable everywhere
		//   code_security: public-only  → enable on public (free), disable on private (paid)
		//   code_security: all          → enable everywhere (paid for private)
		//   (secret_protection has the same shape; secret_scanning +
		//    secret_scanning_push_protection move together as one feature.)
		//
		// `dependabot_security_updates` is always on — free everywhere, and
		// there's no reason to disable security update PRs.
		//
		// Both policy inputs default to `off`, so a vanilla bootstrap run
		// keeps both paid products off on every repo — safe stance for an
		// org-wide fanout. `public-only` is the zero-cost middle ground:
		// enables wherever the feature is free (public repos) and leaves it
		// off where it'd cost money (private/internal).
		//
		// API field names: GitHub didn't rename `advanced_security` when it
		// unbundled GHAS into Code Security + Secret Protection — that field
		// is now what gates Code Security per-repo. So the operator input
		// `code_security` drives the `advanced_security` field below; the
		// `secret_*` fields drive Secret Protection.
		const isPrivate = !!repoInfo.private; // covers private + internal
		const codeSecOnHere = codeSecurityPolicy === "all" || (codeSecurityPolicy === "public-only" && !isPrivate);
		const secProtOnHere = secretProtectionPolicy === "all" || (secretProtectionPolicy === "public-only" && !isPrivate);
		const saExpected = {
			dependabot_security_updates: { status: "enabled" },
			secret_scanning: { status: secProtOnHere ? "enabled" : "disabled" },
			secret_scanning_push_protection: { status: secProtOnHere ? "enabled" : "disabled" }
		};

		// `advanced_security` is org-managed on modern setups. Heuristic:
		// only attempt to PATCH it per-repo when the API response actually
		// INCLUDES the field. Two scenarios where it's absent:
		//   - Public repos: field doesn't exist (features are free, not
		//     gated). PATCH 422s with "not available, not a pre-requisite".
		//   - Private repos covered by an org-level Code Security
		//     Configuration: field is hidden from the response because the
		//     org config controls it. PATCH 422s with the same message.
		// In both cases the field's effective state is "not user-settable
		// via this endpoint" — only org-level config can change it.
		const repoAdvSec = repoInfo.security_and_analysis?.advanced_security?.status;
		if (repoAdvSec) {
			// Field present in the response → settable per-repo.
			saExpected.advanced_security = { status: codeSecOnHere ? "enabled" : "disabled" };
		} else if (codeSecurityPolicy !== "off") {
			// Operator wants GHAS managed but this repo is org-config-driven.
			// The per-repo `security_and_analysis.advanced_security` field
			// is hidden from the API response because an org-level Code
			// Security Configuration owns it. To change Advanced Security
			// on this repo, an org admin manages it via the org's Code
			// Security settings (location varies by GitHub UI version —
			// look under org Settings for Code security / Code Security
			// configurations).
			note(
				`code_security policy is \`${codeSecurityPolicy}\` but Advanced Security on \`${owner}/${repo}\` ` +
					`is managed by an org-level Code Security Configuration (the per-repo \`security_and_analysis.advanced_security\` ` +
					`field is absent from the API response). Change via your org's Code security settings.`
			);
			applied.push("security.advanced-security.org-managed");
		}
		const saCurrent = repoInfo.security_and_analysis || {};
		const saDiff = {};
		for (const [k, v] of Object.entries(saExpected)) {
			const actual = saCurrent[k]?.status;
			const expected = v.status;
			if (actual !== expected) {
				warn(`security_and_analysis.${k} was \`${actual || "unset"}\`, overwriting to \`${expected}\``);
				saDiff[k] = v;
			}
		}
		if (Object.keys(saDiff).length > 0) {
			try {
				await mutate("PATCH", "", { security_and_analysis: saDiff }, "patch security_and_analysis");
				ok(`patched security_and_analysis: ${Object.keys(saDiff).join(", ")}`, "security.sa.patched");
			} catch (err) {
				warn(
					`security_and_analysis PATCH failed on \`${owner}/${repo}\`: ${err.message}. ` +
						`Private repos need GitHub Advanced Security for secret scanning + push protection. ` +
						`Enable at https://github.com/${owner}/${repo}/settings/security_analysis ` +
						`(or org-wide at https://github.com/organizations/${owner}/settings/security_analysis) and re-run the bootstrap.`
				);
			}
		} else {
			note("security_and_analysis already matches baseline");
			applied.push("security.sa.already-correct");
		}

		// CodeQL default setup vs. custom codeql.yml workflow conflict.
		//
		// GitHub blocks SARIF uploads from the advanced (custom workflow)
		// configuration when the repo's default setup is `configured`:
		//
		//   "Code Scanning could not process the submitted SARIF file: CodeQL
		//    analyses from advanced configurations cannot be processed when
		//    the default setup is enabled"
		//
		// Our scaffolding ships an advanced `codeql.yml` workflow (consumers
		// adopt it from examples/individual-repo-workflows/security/), so
		// default setup being on means CodeQL will start failing the moment
		// the consumer runs their first CI. The baseline is therefore
		// `not-configured` — overwrite-with-warn like the rest of the
		// security phase. Operators who actually prefer default setup
		// should delete their custom codeql.yml; the next bootstrap
		// re-runs and leaves default setup alone if the conflict is gone.
		// Default setup only CONFLICTS with the advanced workflow when the repo
		// actually ships `codeql.yml`. If it doesn't, default setup is the repo's
		// only code scanning — disabling it would leave the repo unscannable (and,
		// with the code_scanning ruleset rule active, un-mergeable). So only disable
		// default setup when the custom workflow is present.
		let hasCodeqlWorkflow = false;
		try {
			await api("GET", "/contents/.github/workflows/codeql.yml", null, ctx);
			hasCodeqlWorkflow = true;
		} catch {
			// 404 → no custom codeql.yml in the repo; leave existing scanning alone.
		}
		try {
			const ds = await api("GET", "/code-scanning/default-setup", null, ctx);
			if (ds?.state === "configured" && hasCodeqlWorkflow) {
				warn(`CodeQL default setup was \`configured\`, overwriting to \`not-configured\` (conflicts with the custom codeql.yml workflow)`);
				try {
					await mutate("PATCH", "/code-scanning/default-setup", { state: "not-configured" }, "disable CodeQL default setup");
					ok("disabled CodeQL default setup", "security.codeql-default-setup.disabled");
				} catch (err) {
					warn(`disable CodeQL default setup failed: ${err.message}`);
				}
			} else {
				note(`CodeQL default setup state: \`${ds?.state || "unset"}\` (no conflict)`);
				applied.push("security.codeql-default-setup.ok");
			}
		} catch (err) {
			// 404 → endpoint never touched on this repo (no conflict).
			// 403 → "Code Security must be enabled" — i.e. private repo
			//       without GHAS, where code scanning isn't available at
			//       all. Default setup can't be configured here either,
			//       so the conflict can't exist. Same effective answer
			//       as 404: nothing to do, but tell the operator where
			//       to enable code scanning if they want it.
			if (err.message.includes("404")) {
				note("CodeQL default setup not configured (404) — no conflict");
				applied.push("security.codeql-default-setup.ok");
			} else if (err.message.includes("403") && err.message.includes("Code Security")) {
				note(
					`Code scanning unavailable on \`${owner}/${repo}\` (private repo without GitHub Advanced Security). ` +
						`No CodeQL conflict to resolve. To enable code scanning here: enable GHAS at ` +
						`https://github.com/${owner}/${repo}/settings/security_analysis (Code security and analysis → Enable). ` +
						`Org-wide GHAS toggle: https://github.com/organizations/${owner}/settings/security_analysis. ` +
						`Alternative: make the repo public (GHAS is free on public repos), or delete the custom codeql.yml ` +
						`if this repo shouldn't run code scanning.`
				);
				applied.push("security.codeql-default-setup.unavailable");
			} else {
				warn(`could not check CodeQL default setup on \`${owner}/${repo}\`: ${err.message}`);
			}
		}
	}

	// ── RULESETS ──────────────────────────────────────────────────────────
	if (steps.has("rulesets")) {
		// The CodeQL code_scanning ruleset rule is a merge gate: a PR can't merge
		// until code scanning has produced results. Only require it where scanning
		// can actually run — otherwise it's unsatisfiable and deadlocks every PR
		// ("code scanning needs to be enabled"). Scanning is available on public
		// repos (free) and on private repos with GitHub Advanced Security enabled
		// (either already on, or turned on by this run's `code_security` policy).
		const rsIsPrivate = !!repoInfo.private; // covers private + internal
		const rsGhasOn = repoInfo.security_and_analysis?.advanced_security?.status === "enabled";
		const rsCodeSecPolicyOnHere = codeSecurityPolicy === "all" || (codeSecurityPolicy === "public-only" && !rsIsPrivate);
		const codeScanningAvailable = !rsIsPrivate || rsGhasOn || rsCodeSecPolicyOnHere;
		if (!codeScanningAvailable) {
			note(
				`code scanning unavailable on \`${owner}/${repo}\` (private repo without GHAS) — omitting the CodeQL ` +
					`code_scanning rule from the rulesets so it isn't an unsatisfiable merge gate. Enable GHAS ` +
					`(or set code_security: all) and re-run to enforce it.`
			);
		}

		// Even where scanning is available, the code_scanning rule is only satisfiable
		// if the repo actually has code CodeQL can analyze. A declarative / config-only
		// repo — e.g. a VS Code grammar extension (package.json + a tmLanguage JSON +
		// icons, no JS/TS) — makes CodeQL fail with a fatal "no source code seen"
		// configuration error, so requiring the rule deadlocks every PR just like the
		// visibility case. Coarse "has analyzable code at all" gate via GitHub's
		// linguist language set (GET /languages).
		const CODEQL_LANGUAGES = new Set(["C", "C++", "C#", "Go", "Java", "Kotlin", "JavaScript", "TypeScript", "Python", "Ruby", "Swift"]);
		let hasCodeqlLanguage = true; // fail-safe: on API error keep the rule rather than silently drop scanning
		try {
			const langs = await api("GET", "/languages", null, ctx);
			const present = Object.keys(langs || {});
			hasCodeqlLanguage = present.some((l) => CODEQL_LANGUAGES.has(l));
			if (!hasCodeqlLanguage) {
				note(
					`no CodeQL-supported language detected on \`${owner}/${repo}\` (linguist: ${present.join(", ") || "none"}) — ` +
						`omitting the CodeQL code_scanning rule so it isn't an unsatisfiable merge gate on a code-less repo. ` +
						`Delete the repo's codeql.yml too (nothing to scan); re-run bootstrap if real code is added later.`
				);
			}
		} catch (err) {
			warn(`could not read languages on \`${owner}/${repo}\`: ${err.message} — keeping the code_scanning rule (fail-safe)`);
		}

		const codeScanning = codeScanningAvailable && hasCodeqlLanguage;
		const desired = buildAll({ ...DEFAULT_OPTS, botAppId, codeScanning });
		const existing = await api("GET", "/rulesets", null, ctx);
		const byName = new Map((existing || []).map((r) => [r.name, r]));

		for (const [branchKey, ruleset] of Object.entries(desired)) {
			const match = byName.get(ruleset.name);
			if (match) {
				warn(`ruleset "${ruleset.name}" already exists (id=${match.id}) — replacing per overwrite-with-warn policy`);
				await mutate("DELETE", `/rulesets/${match.id}`, null, `delete existing ruleset ${match.id}`);
				await mutate("POST", "/rulesets", ruleset, `create ruleset ${ruleset.name}`);
				ok(`replaced ruleset "${ruleset.name}"`, `rulesets.${branchKey}.replaced`);
			} else {
				await mutate("POST", "/rulesets", ruleset, `create ruleset ${ruleset.name}`);
				ok(`created ruleset "${ruleset.name}"`, `rulesets.${branchKey}.created`);
			}
		}
	}

	// ── VARIABLES (central GHAS-workflow config) ──────────────────────────
	if (steps.has("variables")) {
		// data/code-scanning-skips.json is the single source of truth for the
		// GHAS-gated workflows (codeql / dependency review). This phase makes
		// the target repo's Actions variables match it. Semantics are
		// default-skip-private with an opt-IN scan list, NOT a per-repo skip
		// list (Code Security bills per active committer on private repos, so
		// scanning a private repo is the exception that gets listed — not the
		// rule every private repo must be enumerated for):
		//   1. explicit `skip` entry → set exactly the listed skip variables
		//      (any visibility; e.g. a public repo with nothing to analyze)
		//   2. else private repo NOT in the `scan` opt-in list → set BOTH
		//      skip variables (the default for private repos)
		//   3. else (public, or private opted in via `scan`) → clear both
		//      (warn-on-clear, same overwrite-with-warn posture as the rest
		//      of the bootstrap, so hand-set variables get recorded centrally
		//      or removed)
		// Config source, in order: the `code_scanning_config` input as inline
		// JSON (starts with `{`), else as a workspace-relative file path
		// (caller must have checked the file out), else the
		// data/code-scanning-skips.json bundled at this action's ref (mirrors
		// the builders.mjs import above) — so third-party orgs can supply
		// their own list without forking this repo. If the config can't be
		// read, the phase really is skipped — clearing variables on a parse
		// failure would silently re-enable scanning fleet-wide.
		let skipConfig = null;
		try {
			if (codeScanningConfigInput.startsWith("{")) {
				skipConfig = JSON.parse(codeScanningConfigInput);
				note("variables phase config: inline JSON from the code_scanning_config input");
			} else if (codeScanningConfigInput) {
				skipConfig = JSON.parse(readFileSync(resolve(codeScanningConfigInput), "utf8"));
				note(`variables phase config: ${codeScanningConfigInput} (code_scanning_config input)`);
			} else {
				skipConfig = JSON.parse(readFileSync(new URL("../../../../../data/code-scanning-skips.json", import.meta.url), "utf8"));
			}
		} catch (err) {
			warn(
				`could not read the variables-phase config (${codeScanningConfigInput || "bundled data/code-scanning-skips.json"}): ` +
					`${err.message} — skipping the variables phase (no variables touched)`
			);
		}
		const fullName = `${owner}/${repo}`.toLowerCase();
		const scanOptIn = (skipConfig?.scan || []).some((s) => String(s).toLowerCase() === fullName);
		const skipEntry = skipConfig ? Object.entries(skipConfig.skip || {}).find(([key]) => key.toLowerCase() === fullName)?.[1] : null;
		let desiredVars = null;
		if (!skipConfig) {
			// unreadable config — handled above; touch nothing
		} else if (skipEntry) {
			note(`explicit skip entry in data/code-scanning-skips.json: ${skipEntry.reason || "(no reason recorded)"}`);
			desiredVars = {
				CLDMV_SKIP_CODE_SCANNING: skipEntry.skip_code_scanning ? "1" : null,
				CLDMV_SKIP_DEPENDENCY_REVIEW: skipEntry.skip_dependency_review ? "1" : null
			};
		} else if (repoInfo.private && !scanOptIn) {
			note(
				`private repo not in the \`scan\` opt-in list — defaulting both GHAS-gated workflows to skip ` +
					`(add \`${owner}/${repo}\` to \`scan\` in data/code-scanning-skips.json once it pays for Code Security)`
			);
			desiredVars = { CLDMV_SKIP_CODE_SCANNING: "1", CLDMV_SKIP_DEPENDENCY_REVIEW: "1" };
		} else {
			desiredVars = { CLDMV_SKIP_CODE_SCANNING: null, CLDMV_SKIP_DEPENDENCY_REVIEW: null };
		}
		for (const [name, want] of Object.entries(desiredVars || {})) {
			let current = null;
			try {
				const v = await api("GET", `/actions/variables/${name}`, null, ctx);
				current = v?.value ?? null;
			} catch (err) {
				if (err.message.includes("404")) {
					// not set — nothing to read
				} else if (err.message.includes("403")) {
					// The App token can't reach the Variables API. Reading and
					// writing repo Actions variables needs the App's
					// "Variables" repository permission (Read and write) —
					// administration:write alone doesn't cover it.
					warn(
						`cannot read Actions variable ${name} on \`${owner}/${repo}\` (403). Grant the bot App the ` +
							`"Variables: Read and write" repository permission and re-run — skipping the variables phase.`
					);
					break;
				} else {
					throw err;
				}
			}
			if (want === current) {
				note(`variable ${name} already ${want === null ? "absent" : `= "${want}"`}`);
				applied.push(`variables.${name}.already-correct`);
			} else if (want !== null && current === null) {
				await mutate("POST", "/actions/variables", { name, value: want }, `create variable ${name}`);
				ok(`set ${name}="${want}" (listed in data/code-scanning-skips.json)`, `variables.${name}.created`);
			} else if (want !== null) {
				warn(`variable ${name} was "${current}", overwriting to "${want}" per data/code-scanning-skips.json`);
				await mutate("PATCH", `/actions/variables/${name}`, { name, value: want }, `update variable ${name}`);
				ok(`updated ${name}="${want}"`, `variables.${name}.updated`);
			} else {
				warn(
					`variable ${name} was hand-set to "${current}" but \`${owner}/${repo}\` doesn't warrant it under ` +
						`data/code-scanning-skips.json (public, or private and opted into \`scan\`) — clearing it. ` +
						`If the skip is intended, record it in the \`skip\` section and re-run.`
				);
				await mutate("DELETE", `/actions/variables/${name}`, null, `delete variable ${name}`);
				ok(`cleared ${name}`, `variables.${name}.cleared`);
			}
		}
	}

	finish("succeeded");
}

main().catch((error) => {
	console.error(`::error::${error.message}`);
	if (error.stack) console.error(error.stack);
	warnings.push(`FATAL: ${error.message}`);
	finish("failed");
});
