/**
 * @fileoverview Render the Continuous Integration workflow job summary. Node
 * entrypoint for the ci-summary action.
 * @module @cldmv/.github.workflows.ci-summary
 */

import { getInput, getBooleanInput, appendSummary } from "../../common/common/core.mjs";
import { resolvePackageManager } from "../../npm/utilities/detect-package-manager/resolve.mjs";

const packageName = getInput("package-name", { required: true });
const nodeVersion = getInput("node-version", { default: "lts/*" });
const packageManager = resolvePackageManager(getInput("package-manager", { default: "auto" }), ".");
const ciResult = getInput("ci-result");
const runFailed = getInput("run-failed");
const testSkip = getInput("test-skip");
const browserTestResult = getInput("browser-test-result");
const enableCoverageBadge = getBooleanInput("enable-coverage-badge");
const badgesBranch = getInput("badges-branch", { default: "badges" });
const coverageBadgeResult = getInput("coverage-badge-result");
const enablePrComment = getBooleanInput("enable-coverage-pr-comment");
const prCommentResult = getInput("coverage-pr-comment-result");

appendSummary("## 🏗️ Continuous Integration Summary");
appendSummary("");
appendSummary(`**Package**: \`${packageName}\``);
appendSummary(`**Node Version**: \`${nodeVersion}\``);
appendSummary(`**Package Manager**: \`${packageManager}\``);
appendSummary("");

if (runFailed === "true" || ciResult === "failure" || ciResult === "cancelled") {
	// A failing cheap leg on a test-skipped change fails the run too, but the
	// ci job is skipped then and its result alone can't carry it — the caller
	// folds the jobs' results into `run-failed`. This branch comes first, or
	// a red run whose `ci` job passed (a failed gate fails the heavy legs
	// open) would report "✅ All CI checks passed" (#723).
	appendSummary("❌ **Overall Status**: CI workflow failed");
	appendSummary("");
	appendSummary("Check the detailed progress above and workflow logs for specific failure details.");
} else if (ciResult === "success") {
	appendSummary("✅ **Overall Status**: All CI checks passed successfully");
} else if (testSkip === "true") {
	appendSummary("⏭️ **Overall Status**: CI test legs skipped — every changed file matched the declared test-skip paths (#723)");
	appendSummary("");
	appendSummary(
		'The Build & Test matrix, coverage and browser legs did not run; the type check ran unless it was skipped or the repo has no Node project, and lint/format runs on integration-branch pushes. See the 🧭 Paths Gate job for the matched files. If this change should have been tested, add it to `test_skip_exclude_paths` / `CLDMV_TEST_SKIP_EXCLUDE_PATHS` (or set `test_skip_default_paths: ""` to drop the built-in defaults).'
	);
} else {
	appendSummary("❌ **Overall Status**: CI workflow failed");
	appendSummary("");
	appendSummary("Check the detailed progress above and workflow logs for specific failure details.");
}

if (browserTestResult) {
	appendSummary("");
	appendSummary("### 🌐 Browser Tests");
	if (browserTestResult === "success") {
		appendSummary("✅ Browser tests passed");
	} else if (browserTestResult === "skipped") {
		appendSummary("⏭️ Browser tests skipped");
	} else {
		appendSummary(`❌ Browser tests did not pass (\`${browserTestResult}\`)`);
	}
}

if (enableCoverageBadge) {
	appendSummary("");
	appendSummary("### 📊 Coverage Badge");
	if (coverageBadgeResult === "success") {
		appendSummary(`✅ Coverage badge updated on \`${badgesBranch}\` branch`);
	} else if (coverageBadgeResult === "skipped") {
		appendSummary("⏭️ Coverage badge skipped (tests skipped or not a push to an integration branch)");
	} else {
		appendSummary("❌ Coverage badge push failed");
	}
}

if (enablePrComment) {
	appendSummary("");
	appendSummary("### PR Coverage Badge");
	if (prCommentResult === "success") {
		appendSummary("✅ Coverage badge injected into PR description");
	} else if (prCommentResult === "skipped") {
		appendSummary("⏭️ PR coverage badge skipped (tests skipped or not a next/hotfixes release PR)");
	} else {
		appendSummary("❌ PR coverage badge update failed");
	}
}
