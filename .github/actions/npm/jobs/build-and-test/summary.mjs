/**
 * @fileoverview Write the build-and-test step summary, reporting each stage
 * and an overall verdict. Node delegation step of the build-and-test action.
 * @module @cldmv/.github.npm.jobs.build-and-test.summary
 */

import { appendSummary } from "../../../common/common/core.mjs";
import { resolvePackageManager } from "../../utilities/detect-package-manager/resolve.mjs";

const nodeVersion = process.env.NODE_VERSION || "";
const packageManager = resolvePackageManager(process.env.PACKAGE_MANAGER || "auto", ".");
const preTestsOutcome = process.env.PRE_TESTS_OUTCOME || "";
const buildOutcome = process.env.BUILD_OUTCOME || "";
// What the tests ran against (docs/conventions/dist-tests.md): the resolver
// step's reason, e.g. "dist (src hidden)", "src (default)", "src
// (test_target=src)" or "src (no build to test)". Empty means the job failed
// before the resolver ran, so no target was decided.
const testTarget = process.env.TEST_TARGET || "src (resolver did not run)";
const ranAgainstDist = testTarget.startsWith("dist");
// Opt-in sharding (#697): only shard 1 builds, so the other shards are judged on their tests alone.
const shard = process.env.SHARD || "";
const shardTotal = process.env.SHARD_TOTAL || "";
const buildsHere = shard === "" || shard === "1";

appendSummary("## 🏗️ Build & Test Progress");
appendSummary(`- ✅ Node.js ${nodeVersion} setup complete`);
appendSummary("");
appendSummary(`- ✅ Dependencies installed with ${packageManager}`);
if (shard) appendSummary(`- 🧩 Shard ${shard} of ${shardTotal}`);
// Reserve ❌ for an actual failure: in dist mode the test step can be skipped
// (an earlier step failed), and an empty outcome used to be reported as
// "Tests failed (against dist/)". Src mode keeps its pre-existing shape.
if (preTestsOutcome === "success") {
	appendSummary(ranAgainstDist ? "- ✅ Tests passed (against dist/)" : "- ✅ Pre-build tests passed");
} else if (ranAgainstDist && preTestsOutcome !== "failure") {
	appendSummary("- ⏭️ Tests did not run (against dist/)");
} else if (testTarget.startsWith("invalid") && preTestsOutcome !== "failure") {
	appendSummary("- ⏭️ Tests did not run");
} else {
	appendSummary(ranAgainstDist ? "- ❌ Tests failed (against dist/)" : "- ❌ Pre-build tests failed");
}
appendSummary(`- 🎯 Test target: ${testTarget}`);
if (buildsHere) {
	appendSummary(buildOutcome === "success" ? "- ✅ Package build completed" : "- ❌ Package build failed");
	appendSummary("- ✅ NPM package created successfully");
	appendSummary("- ✅ Build artifacts uploaded");
} else {
	appendSummary("- ⏭️ Build, package and artifacts run in shard 1");
}
appendSummary("");

if (preTestsOutcome === "success" && (buildOutcome === "success" || !buildsHere)) {
	appendSummary("🎉 **Build & Test Complete** - All steps passed successfully");
} else {
	appendSummary("❌ **Build & Test Failed** - Check the individual step results above");
}
