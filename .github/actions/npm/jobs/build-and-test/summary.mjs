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
// Opt-in sharding (#697): only shard 1 builds, so the other shards are judged on their tests alone.
const shard = process.env.SHARD || "";
const shardTotal = process.env.SHARD_TOTAL || "";
const buildsHere = shard === "" || shard === "1";

appendSummary("## 🏗️ Build & Test Progress");
appendSummary(`- ✅ Node.js ${nodeVersion} setup complete`);
appendSummary("");
appendSummary(`- ✅ Dependencies installed with ${packageManager}`);
if (shard) appendSummary(`- 🧩 Shard ${shard} of ${shardTotal}`);
appendSummary(preTestsOutcome === "success" ? "- ✅ Pre-build tests passed" : "- ❌ Pre-build tests failed");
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
