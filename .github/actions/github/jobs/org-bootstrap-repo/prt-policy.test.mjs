// @Project: @cldmv/.github
// @Filename: /github/actions/github/jobs/org-bootstrap-repo/prt-policy.test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview Fixtures for the pull_request_target Actions event policy
// check: a covered policy, one missing an event, one missing a workflow
// pattern, one excluding the repo, one disabled or in evaluate mode, and the
// empty list. Every case the bootstrap check warns about.

import { evaluatePolicies, evaluatePolicy, coversPattern, matchesRepo, eventsAllowed } from "./prt-policy.mjs";

const PATTERNS = [".github/workflows/*cla.yml", ".github/workflows/*dependabot-recreate.yml", ".github/workflows/*welcome.yml"];
const EVENTS = ["pull_request_target", "issue_comment", "issues", "pull_request"];

let failures = 0;
const eq = (name, actual, expected) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}\n     got: ${JSON.stringify(actual)}\n     want: ${JSON.stringify(expected)}`);
	}
};

/** A policy factory so each fixture varies one field. */
const policy = (over = {}) => ({
	id: 1,
	name: "Allow shared caller events",
	target: "actions",
	source: "Organization",
	enforcement: "active",
	conditions: {
		repository_name: { include: ["~ALL"], exclude: [] },
		workflow_path: { include: [".github/workflows/*"], exclude: [] }
	},
	rules: [{ type: "restrict_action_events", parameters: { allowed_events: [...EVENTS] } }],
	...over
});

// ── covered ────────────────────────────────────────────────────────────────
eq(
	"a matching active policy with all patterns and events is covered",
	evaluatePolicies([policy()], { repoName: "electron", patterns: PATTERNS, events: EVENTS }),
	{ covered: true, missing: [], wouldCover: [] }
);

// ── missing event ──────────────────────────────────────────────────────────
eq(
	"a policy without pull_request_target in allowed_events is not covered",
	evaluatePolicies(
		[policy({ rules: [{ type: "restrict_action_events", parameters: { allowed_events: ["issue_comment", "issues", "pull_request"] } }] })],
		{
			repoName: "electron",
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	{
		covered: false,
		missing: ["policy `Allow shared caller events` does not allow the events: pull_request_target"],
		wouldCover: []
	}
);

// ── missing pattern ────────────────────────────────────────────────────────
eq(
	"a policy whose workflow_path misses a pattern is not covered",
	evaluatePolicies(
		[
			policy({
				conditions: {
					repository_name: { include: ["~ALL"], exclude: [] },
					workflow_path: { include: [".github/workflows/*cla.yml"], exclude: [] }
				}
			})
		],
		{
			repoName: "electron",
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	{
		covered: false,
		missing: [
			"policy `Allow shared caller events` does not cover the workflow patterns: .github/workflows/*dependabot-recreate.yml, .github/workflows/*welcome.yml"
		],
		wouldCover: []
	}
);

// ── excluded repo ──────────────────────────────────────────────────────────
eq(
	"a policy that excludes the repository does not apply (the check then reports no applicable policy)",
	evaluatePolicies(
		[
			policy({
				conditions: {
					repository_name: { include: ["~ALL"], exclude: ["electron"] },
					workflow_path: { include: [".github/workflows/*"], exclude: [] }
				}
			})
		],
		{
			repoName: "electron",
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	{ covered: false, missing: ["no Actions event policy applies to this repository"], wouldCover: [] }
);

// ── disabled / evaluate ────────────────────────────────────────────────────
eq(
	"a disabled policy is not covered",
	evaluatePolicies([policy({ enforcement: "disabled" })], { repoName: "electron", patterns: PATTERNS, events: EVENTS }).covered,
	false
);
eq(
	"a policy in evaluate mode is not covered (runs continue, enforcement is coming)",
	evaluatePolicies([policy({ enforcement: "evaluate" })], { repoName: "electron", patterns: PATTERNS, events: EVENTS }).covered,
	false
);
eq(
	"a non-actions policy is not covered and says so",
	evaluatePolicies([policy({ target: "repository", enforcement: "active" })], { repoName: "electron", patterns: PATTERNS, events: EVENTS }),
	{ covered: false, missing: ["policy `Allow shared caller events` targets `repository`, not actions"], wouldCover: [] }
);

// ── empty list ─────────────────────────────────────────────────────────────
eq("an empty policy list is not covered", evaluatePolicies([], { repoName: "electron", patterns: PATTERNS, events: EVENTS }), {
	covered: false,
	missing: ["no Actions event policy applies to this repository"],
	wouldCover: []
});

// ── one covered policy wins over a non-covering one ────────────────────────
eq(
	"a second policy that covers everything makes the repo covered",
	evaluatePolicies([policy({ enforcement: "evaluate" }), policy()], { repoName: "electron", patterns: PATTERNS, events: EVENTS }),
	{ covered: true, missing: [], wouldCover: [] }
);

// ── matching primitives ────────────────────────────────────────────────────
eq("glob: *cla.yml matches reusable-cla.yml", coversPattern(policy(), ".github/workflows/reusable-cla.yml"), true);
eq("workflow_path include matches the data pattern bidirectionally", coversPattern(policy(), ".github/workflows/welcome.yml"), true);
eq(
	"an explicit include that does not glob the pattern does not cover it",
	coversPattern(
		{ conditions: { workflow_path: { include: [".github/workflows/other.yml"], exclude: [] } } },
		".github/workflows/welcome.yml"
	),
	false
);
eq(
	"an exclude pattern blocks coverage",
	coversPattern(
		{ conditions: { workflow_path: { include: ["~ALL"], exclude: [".github/workflows/welcome.yml"] } } },
		".github/workflows/welcome.yml"
	),
	false
);
eq(
	"matchesRepo honours a name pattern",
	matchesRepo({ conditions: { repository_name: { include: ["electron-*"], exclude: [] } } }, "electron"),
	false
);
eq(
	"matchesRepo honours a name pattern the other way",
	matchesRepo({ conditions: { repository_name: { include: ["electron"], exclude: [] } } }, "electron"),
	true
);
eq(
	"eventsAllowed needs every event",
	eventsAllowed(policy({ rules: [{ type: "restrict_action_events", parameters: { allowed_events: ["pull_request_target"] } }] }), EVENTS),
	false
);
eq(
	"evaluatePolicy returns null for a foreign repo",
	evaluatePolicy(
		policy({
			conditions: {
				repository_name: { include: ["electron"], exclude: [] },
				workflow_path: { include: [".github/workflows/*"], exclude: [] }
			}
		}),
		{
			repoName: "other-repo",
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	null
);

eq(
	"a repository_id condition matching the repo's id is covered",
	evaluatePolicies(
		[
			policy({
				conditions: { repository_id: { include: [42], exclude: [] }, workflow_path: { include: [".github/workflows/*"], exclude: [] } }
			})
		],
		{
			repoName: "electron",
			repoId: 42,
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	{ covered: true, missing: [], wouldCover: [] }
);
eq(
	"a repository_id condition for another repo does not apply",
	evaluatePolicies(
		[
			policy({
				conditions: { repository_id: { include: [42], exclude: [] }, workflow_path: { include: [".github/workflows/*"], exclude: [] } }
			})
		],
		{
			repoName: "electron",
			repoId: 43,
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	{ covered: false, missing: ["no Actions event policy applies to this repository"], wouldCover: [] }
);
eq(
	"a complete property policy would cover the repo (reported separately, not as missing)",
	evaluatePolicies(
		[
			policy({
				conditions: {
					repository_property: { include: [{ name: "branch_model", values: ["v4"] }] },
					workflow_path: { include: [".github/workflows/*"], exclude: [] }
				}
			})
		],
		{
			repoName: "electron",
			repoId: 42,
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	{ covered: false, missing: [], wouldCover: ["Allow shared caller events"] }
);
eq(
	"an incomplete property policy lists what is missing like any other policy",
	evaluatePolicies(
		[
			policy({
				conditions: {
					repository_property: { include: [{ name: "branch_model", values: ["v4"] }] },
					workflow_path: { include: [".github/workflows/*"], exclude: [] }
				},
				rules: [{ type: "restrict_action_events", parameters: { allowed_events: ["issue_comment", "issues", "pull_request"] } }]
			})
		],
		{
			repoName: "electron",
			repoId: 42,
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	{ covered: false, missing: ["policy `Allow shared caller events` does not allow the events: pull_request_target"], wouldCover: [] }
);
eq(
	"a covered named policy wins over a would-cover property policy",
	evaluatePolicies(
		[
			policy({
				conditions: { repository_property: { include: [{ name: "branch_model", values: ["v4"] }] }, workflow_path: undefined },
				workflow_path: undefined
			}),
			policy()
		],
		{
			repoName: "electron",
			repoId: 42,
			patterns: PATTERNS,
			events: EVENTS
		}
	),
	{ covered: true, missing: [], wouldCover: [] }
);

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("prt-policy: all checks passed");
