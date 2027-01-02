/**
 * @fileoverview Approval-triggered API squash-merge for the persistent release
 * PR (`next → master`, `hotfixes → master`). Unlike native auto-merge, this
 * merges via `PUT /pulls/{n}/merge` with an EXPLICIT commit message = the PR
 * body, so:
 *   - the squash commit is exactly the curated body (no mobile Default-path
 *     title-only drop, and no GitHub UI co-author auto-append — the clean
 *     `<!-- co-authors -->` block in the body is the whole credit); and
 *   - it succeeds precisely when the PR is mergeable, instead of failing on
 *     GitHub's native auto-merge "clean status" refusal.
 *
 * It does NOT approve as the bot — the maintainer's approval is the gate. It
 * merges only when EVERY check on the head (required AND non-required — e.g.
 * the coverage badge and the release-PR body refresh) has finished and passed,
 * so the body it reads for the commit message is never stale. Fires on the
 * approval and re-evaluates on each check-suite completion, so an approval given
 * before CI is green still merges once the last check goes green. See #303.
 * A head that is behind its branch is never merged (#692).
 *
 * @module @cldmv/.github.github.jobs.release-merge
 */

import { getInput, appendSummary, setOutputs } from "../../../common/common/core.mjs";
import { isOwnReleasePr } from "../../../common/utilities/release-pr.mjs";
import { api } from "../../api/_api/core.mjs";
import { BEHIND_ADVICE, describeBehind, headAgainstBranch, headCheckWait, listOwnPulls } from "../../utilities/own-pulls.mjs";
import { releaseTitleVersion, repinBranchLinks } from "../../utilities/release-notes.mjs";
import { buildReleaseTitle, splitReleaseTitle } from "../../utilities/release-title.mjs";

/** Parse a comma-separated input into a lowercased Set (values trimmed, blanks dropped). */
function csvSet(input, fallback) {
	return new Set(
		(input || fallback || "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean)
	);
}

/**
 * Whether a PR is THE release PR: an integration branch (`next`/`hotfixes`)
 * merging into a release base branch (`master`/`main`). With `repository`, the
 * head must also be in that repo.
 * @param {object} pr - PR object (needs head.ref / base.ref).
 * @param {{integrationBranches: Set<string>, releaseBaseBranches: Set<string>, repository?: string}} opts
 * @returns {boolean}
 */
export function isReleasePr(pr, { integrationBranches, releaseBaseBranches, repository }) {
	const headRepo = repository && pr?.head?.repo?.full_name;
	return isOwnReleasePr(
		{ head: pr?.head?.ref, headRepo, base: pr?.base?.ref, baseRepo: repository },
		{ heads: [...integrationBranches], bases: [...releaseBaseBranches] }
	);
}

/**
 * Whether a PR carries the hold label (case-insensitive). An empty label
 * disables the hold.
 * @param {{labels?: Array<{name?: string}|string>}} pr
 * @param {string} holdLabel
 * @returns {boolean}
 */
export function hasHoldLabel(pr, holdLabel) {
	const want = (holdLabel || "").trim().toLowerCase();
	if (!want) return false;
	return (pr?.labels || []).some((l) => (typeof l === "string" ? l : l?.name || "").trim().toLowerCase() === want);
}

/**
 * Reduce a PR's reviews to whether an un-superseded approval is present. The
 * latest non-COMMENTED/PENDING review per reviewer is that reviewer's standing;
 * any CHANGES_REQUESTED still standing blocks. When `requireAssociation` is on,
 * only approvals from `allowedAssociations` count. When `headSha` is set, an
 * approval counts only when its `commit_id` equals that SHA — an approval of
 * an earlier head is ignored (the caller logs it).
 * @param {Array<{user?: {login?: string}, state?: string, author_association?: string, commit_id?: string}>} reviews - Chronological (`GET /pulls/{n}/reviews` order).
 * @param {{allowedAssociations: Set<string>, requireAssociation?: boolean, headSha?: string, ignore?: string[]}} opts
 * @returns {boolean}
 */
export function latestApprovalPresent(reviews, { allowedAssociations, requireAssociation = true, headSha = "", ignore } = {}) {
	const standing = new Map();
	for (const r of reviews || []) {
		const login = r?.user?.login;
		if (!login) continue;
		const state = r.state;
		// COMMENTED / PENDING don't change a reviewer's approval standing.
		if (state === "COMMENTED" || state === "PENDING") continue;
		// An approval of an earlier head doesn't stand for the current one.
		if (headSha && r.commit_id && r.commit_id !== headSha) {
			if (ignore) ignore.push(`${login} approved ${(r.commit_id || "").slice(0, 9)} — not the current head`);
			continue;
		}
		standing.set(login.toLowerCase(), { state, assoc: r.author_association });
	}
	let approved = false;
	for (const { state, assoc } of standing.values()) {
		if (state === "CHANGES_REQUESTED" || state === "DISMISSED") {
			if (state === "CHANGES_REQUESTED") return false; // an outstanding change request blocks
			continue;
		}
		if (state === "APPROVED" && (!requireAssociation || allowedAssociations.has(assoc))) approved = true;
	}
	return approved;
}

/**
 * Evaluate the FULL check set on the head — check-runs and legacy commit
 * statuses, required and non-required alike — excluding this workflow's own
 * run and Dependabot's own update jobs. latestCheckRuns() decides which check
 * runs count. Returns "pending" while anything is unfinished,
 * "failed" if anything concluded badly (outside the allow-list), else "passed".
 * @param {Array<{name?: string, status?: string, conclusion?: string|null, completed_at?: string|null}>} checkRuns
 * @param {Array<{context?: string, state?: string}>} statuses - `.statuses` from `/commits/{sha}/status` (legacy); ignored when empty.
 * @param {{selfPattern?: string, allowFailing?: Set<string>, workflowRuns?: Array<object>}} opts
 * @returns {{state: "pending"|"failed"|"passed", pending: string[], failed: string[]}}
 */
export function evaluateChecks(checkRuns, statuses, { selfPattern = "", allowFailing = new Set(), workflowRuns = [] }) {
	const pending = [];
	const failed = [];
	const isSelf = (name) => !!selfPattern && !!name && name.includes(selfPattern);
	// Dependabot's version-update job runs on the default and target branches
	// and attaches a "Dependabot" check run to their head commit. It tests
	// nothing in the release, and it fails for reasons outside the repo (a
	// missing updater image, CLDMV/.github#620), so it never gates the merge.
	const isDependabotUpdate = (cr) =>
		cr.name === "Dependabot" && (!cr.app?.slug || cr.app.slug === "github-actions" || cr.app.slug === "dependabot");
	const okConclusion = new Set(["success", "neutral", "skipped"]);

	for (const cr of latestCheckRuns(checkRuns, workflowRuns)) {
		if (isSelf(cr.name) || isDependabotUpdate(cr)) continue;
		// GitHub can return a finished check run with a stale status
		// ("in_progress" plus a conclusion and completed_at, CLDMV/.github#514).
		// A conclusion or completed_at means the run is over, whatever status says.
		const finished = cr.status === "completed" || cr.conclusion != null || !!cr.completed_at;
		if (!finished) {
			pending.push(cr.name || "(unnamed check)");
			continue;
		}
		if (!okConclusion.has(cr.conclusion) && !allowFailing.has(cr.name)) {
			failed.push(`${cr.name || "(unnamed check)"} (${cr.conclusion})`);
		}
	}
	for (const s of statuses || []) {
		if (isSelf(s.context)) continue;
		if (s.state === "pending") {
			pending.push(s.context || "(unnamed status)");
			continue;
		}
		if (s.state !== "success" && !allowFailing.has(s.context)) {
			failed.push(`${s.context || "(unnamed status)"} (${s.state})`);
		}
	}

	if (failed.length) return { state: "failed", pending, failed };
	if (pending.length) return { state: "pending", pending, failed };
	return { state: "passed", pending, failed };
}

/**
 * The check runs that count for the gate: the newest one per check name, app
 * and workflow, without the cancelled ones a green rerun replaced.
 *
 * The commit check-runs API dedupes `filter=latest` within a check suite only,
 * so a workflow that ran again in a new suite on the same head SHA comes back
 * twice: the old failing run next to the fresh passing one
 * (CLDMV/.github#574). Branch rulesets judge a check by its latest run, and
 * so does this gate. Newest = latest `started_at`, then the higher `id`. Two
 * workflows whose jobs share a name are two checks; neither replaces the other.
 *
 * A name alone can't find every replaced check: a matrix job cancelled before
 * it started has no matrix value in its name (`Test Shards`, not
 * `Test Shards (24)`), which no rerun reports again (CLDMV/.github#832). So a `cancelled` check
 * run also stops counting once the newest run of its workflow, for the same
 * event, branch and pull requests, ended in success and the check isn't from
 * that run's current attempt. A failed check is never dropped this way. The
 * newest run is the one that started last, not the highest `run_number`: a
 * re-run of an older run keeps its number and gets a new `run_started_at`.
 * While one of those runs is still going, or has no start time to compare,
 * nothing is dropped.
 *
 * Without `workflowRuns` only the name and the app are compared.
 * @param {Array<{id?: number, name?: string, started_at?: string|null, app?: {id?: number}|null}>} checkRuns
 * @param {Array<{check_suite_id?: number, workflow_id?: number, event?: string, head_branch?: string, run_number?: number, conclusion?: string|null, run_started_at?: string, pull_requests?: Array<{number: number}>}>} [workflowRuns]
 * @returns {Array<object>}
 */
export function latestCheckRuns(checkRuns, workflowRuns = []) {
	const bySuite = new Map();
	const newestRun = new Map();
	const unsettled = new Set();
	const runKey = (run) => [run.workflow_id, run.event, run.head_branch, ...(run.pull_requests || []).map((p) => p.number).sort()].join("|");
	const startedAfter = (a, b) => Date.parse(a.run_started_at) - Date.parse(b.run_started_at) || (a.run_number ?? 0) - (b.run_number ?? 0);
	for (const run of workflowRuns || []) {
		bySuite.set(run.check_suite_id, run);
		if (!run.conclusion || Number.isNaN(Date.parse(run.run_started_at))) unsettled.add(runKey(run));
		const seen = newestRun.get(runKey(run));
		if (!seen || startedAfter(run, seen) > 0) newestRun.set(runKey(run), run);
	}
	const isReplaced = (cr, run) => {
		if (cr.conclusion !== "cancelled" || !run || unsettled.has(runKey(run))) return false;
		const last = newestRun.get(runKey(run));
		if (last.conclusion !== "success") return false;
		return last.check_suite_id !== run.check_suite_id || Date.parse(cr.started_at) < Date.parse(last.run_started_at);
	};

	const newest = new Map();
	const time = (cr) => (cr.started_at ? Date.parse(cr.started_at) || 0 : 0);
	for (const cr of checkRuns || []) {
		const run = bySuite.get(cr.check_suite?.id);
		if (isReplaced(cr, run)) continue;
		const key = `${cr.app?.id ?? ""}|${run?.workflow_id ?? ""}|${cr.name ?? ""}`;
		const seen = newest.get(key);
		if (!seen || time(cr) > time(seen) || (time(cr) === time(seen) && (cr.id ?? 0) > (seen.id ?? 0))) {
			newest.set(key, cr);
		}
	}
	return [...newest.values()];
}

/** All check-runs for a ref, following pagination (the response wraps them in `check_runs`). */
async function listCheckRuns(sha, { token, owner, repo }) {
	const out = [];
	for (let page = 1; page <= 20; page++) {
		const res = await api("GET", `/commits/${sha}/check-runs?per_page=100&page=${page}`, null, { token, owner, repo });
		const batch = res?.check_runs || [];
		out.push(...batch);
		if (batch.length < 100) break;
	}
	return out;
}

/**
 * All workflow runs on a commit, following pagination. When they can't be read
 * the gate goes on without them and judges checks by name and app only, so a
 * cancelled check that no rerun reports again keeps blocking.
 */
export async function listWorkflowRuns(sha, { token, owner, repo }) {
	const out = [];
	try {
		for (let page = 1; page <= 10; page++) {
			const res = await api("GET", `/actions/runs?head_sha=${sha}&per_page=100&page=${page}`, null, { token, owner, repo });
			const batch = res?.workflow_runs || [];
			out.push(...batch);
			if (batch.length < 100) break;
		}
	} catch (err) {
		console.log(`⚠️ Could not read the workflow runs of ${sha.slice(0, 9)} (${err.message}); judging checks by name and app only.`);
		return [];
	}
	return out;
}

/**
 * Resolve the release PR number to act on. Event fields arrive as inputs from
 * the workflow's `github` context — we deliberately do NOT read
 * GITHUB_EVENT_PATH, since flowing event-file data into the outbound API calls
 * is what CodeQL flags as js/file-access-to-http. `prNumberInput` is set on a
 * pull_request_review, `headBranchInput` on a workflow_run (the primary
 * re-evaluation trigger, #318) or check_suite (a fallback that rarely fires
 * for GitHub Actions-created checks); otherwise (workflow_dispatch, or
 * neither field) fall back to scanning open PRs for the single release PR.
 * Returns null when none matches.
 * @returns {Promise<number|null>}
 */
async function resolveReleasePr({ prNumberInput, headBranchInput, integrationBranches, releaseBaseBranches, token, owner, repo }) {
	// 1. Direct PR number (pull_request_review).
	if (prNumberInput && /^\d+$/.test(prNumberInput)) return Number(prNumberInput);
	// 2. Head branch (workflow_run / check_suite) → its open PR into a release base.
	if (headBranchInput && integrationBranches.has(headBranchInput)) {
		const prs = await listOwnPulls({ token, owner, repo }, { head: headBranchInput });
		const match = prs.find((p) => releaseBaseBranches.has(p.base?.ref));
		if (match) return match.number;
	}
	// 3. Fallback (workflow_dispatch / neither field): the single open release PR
	//    — an integration branch open against a release base.
	const open = [];
	for (const head of integrationBranches) open.push(...(await listOwnPulls({ token, owner, repo }, { head })));
	open.sort((a, b) => b.number - a.number);
	for (const base of releaseBaseBranches) {
		const match = open.find((p) => p.base?.ref === base);
		if (match) return match.number;
	}
	return null;
}

async function main() {
	const token = getInput("github_token", { required: true });
	const runsToken = getInput("runs_token") || token;
	const releaseBaseBranches = csvSet(getInput("release_base_branches"), "master,main");
	const integrationBranches = csvSet(getInput("integration_branches"), "next,hotfixes");
	const allowedAssociations = csvSet(getInput("allowed_associations"), "MEMBER,OWNER");
	const requireApproval = (getInput("require_approval") || "true").toLowerCase() === "true";
	const mergeMethod = (getInput("merge_method") || "squash").toLowerCase();
	const allowFailing = csvSet(getInput("allow_failing_checks"), "");
	// getInput returns "" for an unset input; only an explicit empty override disables the hold.
	const holdLabel = process.env.INPUT_HOLD_LABEL === undefined ? "release: deps-only" : getInput("hold_label");
	const selfPattern = getInput("self_check_pattern") || process.env.GITHUB_WORKFLOW || "";
	// Event fields, passed by the workflow from its `github` context — never read
	// from GITHUB_EVENT_PATH (that flows file data into the API calls → CodeQL
	// js/file-access-to-http). Empty when the triggering event lacks the field.
	const prNumberInput = getInput("pr_number");
	const headBranchInput = getInput("head_branch");

	const [owner, repo] = (process.env.GITHUB_REPOSITORY || "").split("/");
	if (!owner || !repo) throw new Error("GITHUB_REPOSITORY not set");

	const prNumber = await resolveReleasePr({ prNumberInput, headBranchInput, integrationBranches, releaseBaseBranches, token, owner, repo });
	if (!prNumber) {
		console.log("ℹ️ No release PR associated with this event; skipping.");
		setOutputs({ merged: "false", "pr-number": "" });
		return;
	}

	// Always re-fetch fresh: the event payload can be stale, and we need the
	// current title/body (for the commit message), head SHA, and merge state.
	const pr = await api("GET", `/pulls/${prNumber}`, null, { token, owner, repo });

	if (!isReleasePr(pr, { integrationBranches, releaseBaseBranches, repository: `${owner}/${repo}` })) {
		console.log(`ℹ️ PR #${prNumber} (${pr.head?.ref} → ${pr.base?.ref}) is not a release PR; skipping.`);
		setOutputs({ merged: "false", "pr-number": String(prNumber) });
		return;
	}
	if (pr.merged || pr.state !== "open") {
		console.log(`ℹ️ PR #${prNumber} is already ${pr.merged ? "merged" : pr.state}; nothing to do.`);
		setOutputs({ merged: pr.merged ? "true" : "false", "pr-number": String(prNumber) });
		return;
	}
	if (pr.draft) {
		console.log(`ℹ️ PR #${prNumber} is a draft; skipping.`);
		setOutputs({ merged: "false", "pr-number": String(prNumber) });
		return;
	}

	// Gate 0 — a deps-only range (devDependencies/lockfiles/CI only) is held: it is
	// not a release a consumer could notice, so it is never offered as one. It
	// becomes a normal release the moment a real change joins the range (the
	// opener workflows drop the label on the next refresh).
	if (hasHoldLabel(pr, holdLabel)) {
		console.log(`⏸️ PR #${prNumber} carries "${holdLabel}" — holding (deps-only range, no consumer-visible change).`);
		appendSummary(
			`⏸️ Release PR #${prNumber} held — deps-only range (label "${holdLabel}"). It merges once a real change joins the release.`
		);
		setOutputs({ merged: "false", "pr-number": String(prNumber) });
		return;
	}

	// Gate 1 — an un-superseded human approval must be present.
	if (requireApproval) {
		const reviews = await api("GET", `/pulls/${prNumber}/reviews?per_page=100`, null, { token, owner, repo });
		const ignoredApprovals = [];
		if (!latestApprovalPresent(reviews, { allowedAssociations, headSha: pr.head?.sha || "", ignore: ignoredApprovals })) {
			for (const line of ignoredApprovals) {
				console.log(`ℹ️ PR #${prNumber}: approval ignored — ${line}`);
			}
			console.log(`⏳ PR #${prNumber} has no standing approval from ${[...allowedAssociations].join("/")}; waiting.`);
			setOutputs({ merged: "false", "pr-number": String(prNumber) });
			return;
		}
	}

	// Gate 2 — the FULL check set (required + non-required) must be finished and green.
	const headSha = pr.head.sha;
	const [checkRuns, workflowRuns, statusResp] = await Promise.all([
		listCheckRuns(headSha, { token, owner, repo }),
		listWorkflowRuns(headSha, { token: runsToken, owner, repo }),
		api("GET", `/commits/${headSha}/status`, null, { token, owner, repo })
	]);
	const verdict = evaluateChecks(checkRuns, statusResp?.statuses || [], { selfPattern, allowFailing, workflowRuns });
	if (verdict.state === "pending") {
		console.log(`⏳ PR #${prNumber}: waiting on ${verdict.pending.length} unfinished check(s): ${verdict.pending.join(", ")}`);
		setOutputs({ merged: "false", "pr-number": String(prNumber) });
		return;
	}
	if (verdict.state === "failed") {
		console.log(`🛑 PR #${prNumber}: not merging — failing check(s): ${verdict.failed.join(", ")}`);
		appendSummary(`🛑 Release PR #${prNumber} not merged — failing checks: ${verdict.failed.join(", ")}`);
		setOutputs({ merged: "false", "pr-number": String(prNumber) });
		// An approved release PR that won't merge needs someone to look, so the
		// run fails instead of finishing green (CLDMV/.github#620).
		console.log(`::error::Release PR #${prNumber} is approved but not merged: failing check(s) ${verdict.failed.join(", ")}`);
		process.exitCode = 1;
		return;
	}

	// A dropped push event leaves the PR on an old head: what the gates passed
	// is then not what the branch holds, so the squash would leave commits out.
	const found = await headAgainstBranch({ token, owner, repo }, pr, { tries: 6, wait: headCheckWait() });
	if (found.behind) {
		// An approval counts for one head only, so a new head needs a new one.
		const again = "The pull request has to be approved again after that.";
		const line = `Release PR #${prNumber} not merged. ${describeBehind(pr, found)} ${BEHIND_ADVICE} ${again}`;
		appendSummary(`🛑 ${line}`);
		setOutputs({ merged: "false", "pr-number": String(prNumber) });
		console.log(`::error::${line}`);
		process.exitCode = 1;
		return;
	}
	if (found.head !== headSha) {
		console.log(`ℹ️ PR #${prNumber} head moved since the gates ran; will re-evaluate on the next event.`);
		setOutputs({ merged: "false", "pr-number": String(prNumber) });
		return;
	}

	// All gates passed — squash-merge via the API with the EXPLICIT body so the
	// commit is exactly the curated PR body (no title-only drop, no UI co-author
	// auto-append). `sha` pins the merge to the head we just gated.
	console.log(`🚀 PR #${prNumber}: approved + all checks green — squash-merging with the PR body as the commit message.`);
	// Read the title again right before the squash: the gates above take a few
	// API calls, and a last-minute hand edit should be what lands (#523). The
	// subject must still start with `release: vX.Y.Z` (tagging and publishing
	// key off it), so the version from the gated title is kept and a removed
	// prefix is put back.
	try {
		const fresh = await api("GET", `/pulls/${prNumber}`, null, { token, owner, repo });
		const gatedVersion = releaseTitleVersion(pr.title);
		if (fresh?.title && fresh.title !== pr.title) {
			const title = gatedVersion ? buildReleaseTitle(gatedVersion, splitReleaseTitle(fresh.title).suffix) : fresh.title;
			console.log(`📝 PR #${prNumber} title changed since the gates ran; using: ${title}`);
			pr.title = title;
		}
		if (typeof fresh?.body === "string") pr.body = fresh.body;
	} catch (err) {
		console.log(`⚠️ Could not re-read PR #${prNumber} before merging (${err.message}); using the title read at the start.`);
	}
	// The open PR body pins changelog links to the head branch; the commit on
	// the release branch is permanent, so point them at the tag created from it.
	const version = releaseTitleVersion(pr.title);
	const commitMessage = version
		? repinBranchLinks(pr.body || "", { repo: `${owner}/${repo}`, from: pr.head.ref, to: `v${version}` })
		: pr.body || "";
	try {
		await api(
			"PUT",
			`/pulls/${prNumber}/merge`,
			{ merge_method: mergeMethod, sha: headSha, commit_title: pr.title, commit_message: commitMessage },
			{ token, owner, repo }
		);
	} catch (err) {
		// 409 = head moved since we read it; a later check-suite/review event
		// re-fires and re-gates the new head. Benign — don't fail the run.
		if (/->\s*409:/.test(err.message) || /Head branch was modified/i.test(err.message)) {
			console.log(`ℹ️ PR #${prNumber} head moved during merge; will re-evaluate on the next event.`);
			setOutputs({ merged: "false", "pr-number": String(prNumber) });
			return;
		}
		throw err;
	}

	console.log(`✅ Merged release PR #${prNumber}.`);
	appendSummary(`✅ **Release PR #${prNumber} squash-merged** with the curated PR body as the commit message.`);
	setOutputs({ merged: "true", "pr-number": String(prNumber) });
}

// Only run when executed directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(`::error::${error.message}`);
		process.exit(1);
	});
}
