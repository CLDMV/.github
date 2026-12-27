/**
 * @fileoverview Pure decision logic for the pull_request_target Actions event
 * policy check. GitHub's default Actions event policy blocks the
 * `pull_request_target` event in public repositories; an org Actions event
 * policy (a ruleset-shaped policy with `restrict_action_events` rules and a
 * `workflow_path` condition) must explicitly allow it for the shared caller
 * templates to run. This module decides, from a policy list, whether one is
 * covered. It performs no I/O itself: readPolicies() gets the request function
 * from its caller.
 *
 * Policy shape (docs.github.com/en/rest/actions/policies):
 *   { id, name, target: "actions", source: "Enterprise"|"Organization"|…,
 *     enforcement: "active"|"evaluate"|"disabled",
 *     conditions: { repository_name?: {include[], exclude[]},
 *                   workflow_path?: {include[], exclude[]} },
 *     rules: [{ type: "restrict_action_events",
 *               parameters: { allowed_events: [...] } }] }
 *
 * @module @cldmv/.github.github.jobs.org-bootstrap-repo.prt-policy
 */

/** Whether a policy carries what the check needs to judge it. */
const isComplete = (policy) => Boolean(policy?.conditions) && Array.isArray(policy.rules);

/**
 * Read every Actions policy that applies to the repository, complete with its
 * conditions and rules. GitHub wraps the list in `{ total_count, policies }`,
 * and its entries can come without `conditions` and `rules`; those are read
 * one by one.
 *
 * @param {(path: string) => Promise<any>} get - Reads a path below /repos/{owner}/{repo}.
 * @returns {Promise<object[]>} The complete policies.
 * @throws {Error} When a read fails or an answer has an unknown shape.
 */
export async function readPolicies(get) {
	const answer = await get("/actions/policies?per_page=100");
	const list = Array.isArray(answer) ? answer : answer?.policies;
	if (!Array.isArray(list)) throw new Error("the answer has no list of policies");
	const policies = [];
	for (const entry of list) {
		const policy = isComplete(entry) ? entry : await get(`/actions/policies/${entry.id}`);
		if (!isComplete(policy)) throw new Error(`policy \`${entry.name}\` came without its conditions or rules`);
		policies.push(policy);
	}
	return policies;
}

/** Convert a glob (`*`, `?`) into an anchored RegExp; `*` stops at `/`. */
function globToRegExp(pattern) {
	let out = "";
	for (const ch of pattern) {
		if (ch === "*") out += "[^/]*";
		else if (ch === "?") out += "[^/]";
		else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`, "i");
}

/** Whether a glob pattern matches a path, case-insensitively. */
export function matchGlob(pattern, path) {
	if (!pattern || !path) return false;
	return globToRegExp(pattern).test(path);
}

/** The part of a workflow path after the last slash, lowercased. */
export function basename(p) {
	return String(p || "")
		.split("/")
		.pop()
		.toLowerCase();
}

/**
 * Whether a policy's `workflow_path` include/exclude condition covers one of
 * the data file's patterns. Patterns on both sides are globs, so the match is
 * done at the basename level and in both directions: an include pattern
 * `.github/workflows/*cla.yml` covers the data pattern `…/*cla.yml`, and an
 * include `cla.yml` covers `.github/workflows/*cla.yml` because the glob
 * `*cla.yml` matches the string `cla.yml`.
 */
export function coversPattern(policy, pattern) {
	const cond = policy?.conditions?.workflow_path;
	if (!cond) return false;
	const includes = cond.include || [];
	const excludes = cond.exclude || [];
	if (includes.some((p) => p === "~ALL")) {
		return !excludes.some((e) => matchGlob(e, pattern) || matchGlob(pattern, e));
	}
	const included = includes.some((p) => matchGlob(p, pattern) || matchGlob(pattern, p));
	if (!included) return false;
	return !excludes.some((e) => matchGlob(e, pattern) || matchGlob(pattern, e));
}

/**
 * Whether the policy's repository condition selects this repository. A
 * repository_name condition is matched by glob; a repository_id condition is
 * matched against the repo's numeric id; a repository_property condition
 * cannot be evaluated from the data the bootstrap has, so it is reported as
 * unconfirmable rather than as a miss. A policy without any of the three
 * applies: the policies are read from the repository's own endpoint, which
 * only lists the ones that apply to it and leaves an org policy's repository
 * condition out (CLDMV/.github#831).
 */
export function matchesRepo(policy, repoName, repoId) {
	const cond = policy?.conditions || {};
	if (cond.repository_property) return "unconfirmable";
	if (cond.repository_id) {
		const includes = cond.repository_id.include || [];
		const excludes = cond.repository_id.exclude || [];
		const id = String(repoId);
		const included = includes.map(String).includes(id);
		if (!included) return false;
		return !excludes.map(String).includes(id);
	}
	if (cond.repository_name) {
		const includes = cond.repository_name.include || [];
		const excludes = cond.repository_name.exclude || [];
		const included = includes.includes("~ALL") || includes.some((p) => matchGlob(p, repoName));
		if (!included) return false;
		return !excludes.some((p) => matchGlob(p, repoName));
	}
	return true;
}

/** The events from the list that no restrict_action_events rule allows. */
export function missingEvents(policy, events) {
	const union = new Set(
		(policy?.rules || [])
			.filter((rule) => rule?.type === "restrict_action_events")
			.flatMap((rule) => rule?.parameters?.allowed_events || [])
	);
	return events.filter((e) => !union.has(e));
}

/** Whether some restrict_action_events rule allows every event in the list. */
export function eventsAllowed(policy, events) {
	return missingEvents(policy, events).length === 0;
}

/**
 * Evaluate one policy against the check's inputs.
 *
 * @param {object} policy - A complete policy from readPolicies().
 * @param {object} args
 * @param {string} args.repoName - The bare repository name the bootstrap targets.
 * @param {number} [args.repoId] - The repository's numeric id (for repository_id conditions).
 * @param {string[]} args.patterns - The data file's workflow patterns.
 * @param {string[]} args.events - The data file's allowed events.
 * @returns {{ covered: boolean, missing: string[], unconfirmable?: boolean } | null}
 *   null when the policy does not apply to this repository at all;
 *   unconfirmable when the policy's conditions cannot be evaluated.
 */
export function evaluatePolicy(policy, { repoName, repoId, patterns, events }) {
	const repoMatch = policy ? matchesRepo(policy, repoName, repoId) : false;
	if (!policy || repoMatch === false) return null;
	const unconfirmable = repoMatch === "unconfirmable";
	const missing = [];
	if (policy.enforcement !== "active") {
		missing.push(`policy \`${policy.name}\` is \`${policy.enforcement}\` (evaluate mode does not allow the event)`);
	}
	if (policy.target !== "actions") {
		missing.push(`policy \`${policy.name}\` targets \`${policy.target}\`, not actions`);
	}
	const uncovered = patterns.filter((p) => !coversPattern(policy, p));
	if (uncovered.length) {
		missing.push(`policy \`${policy.name}\` does not cover the workflow patterns: ${uncovered.join(", ")}`);
	}
	const unallowed = missingEvents(policy, events);
	if (unallowed.length) {
		missing.push(`policy \`${policy.name}\` does not allow the events: ${unallowed.join(", ")}`);
	}
	// An unconfirmable policy still reports its own gaps in `missing`; the
	// caller distinguishes a complete one (missing empty — it would cover the
	// repo if the property selects it) from an incomplete one.
	return { covered: !unconfirmable && missing.length === 0, missing, unconfirmable };
}

/**
 * Pick a covering policy from the full list, or collect everything that is
 * missing for the warning. Inherited policies (org/enterprise sources) arrive
 * in the same list when the read includes parents.
 *
 * @param {object[]} policies - The policies from readPolicies().
 * @param {object} args - Same as evaluatePolicy.
 * @returns {{ covered: boolean, missing: string[] }}
 */
export function evaluatePolicies(policies, args) {
	const missing = [];
	const wouldCover = [];
	let applicable = 0;
	for (const policy of policies || []) {
		const verdict = evaluatePolicy(policy, args);
		if (!verdict) continue;
		applicable++;
		if (verdict.unconfirmable) {
			// The policy's own rules were still evaluated: a complete one
			// (enforcement, patterns and events all satisfied) would allow
			// the shared callers if the property selects this repository.
			if (verdict.missing.length === 0) wouldCover.push(policy.name);
			else missing.push(...verdict.missing);
			continue;
		}
		if (verdict.covered) return { covered: true, missing: [], wouldCover: [] };
		missing.push(...verdict.missing);
	}
	if (!applicable) {
		missing.push("no Actions event policy applies to this repository");
	}
	return { covered: false, missing, wouldCover };
}
