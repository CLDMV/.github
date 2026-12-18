/**
 * @fileoverview Run the project test suite with a configurable command and
 * environment. If the command already carries NODE_ENV / NODE_OPTIONS it runs
 * as-is; otherwise sensible defaults are applied. Node entrypoint for the
 * run-tests action.
 * @module @cldmv/.github.common.steps.run-tests
 */

import { getInput, exec } from "../../../common/common/core.mjs";
import { resolvePackageManager, pmCommand } from "../../../npm/utilities/detect-package-manager/resolve.mjs";
import { enableCorepack } from "../../../npm/utilities/corepack/enable.mjs";
import { resolveTestEnv } from "./env.mjs";

try {
	const pm = resolvePackageManager(getInput("package-manager", { default: "auto" }), ".");
	const rawTestCommand = getInput("test-command", { required: true });
	const testCommand = pmCommand(pm, rawTestCommand);
	const environment = getInput("environment", { default: "development" });
	const testTarget = getInput("test-target", { default: "src" });

	// Provision pnpm/yarn via corepack (installed from npm on Node 25+, where it isn't bundled).
	if (pm !== "npm") enableCorepack();

	// Log the raw input AND the package-manager-resolved command separately — the
	// two differ once pmCommand() rewrites a leading npm/npx token (e.g.
	// `npm run test` → `pnpm run test`), so labelling the resolved value as the
	// "input" is misleading when diagnosing why a command ran under pnpm/yarn.
	console.log(`🔍 DEBUG: test-command input = '${rawTestCommand}' (resolved for ${pm}: '${testCommand}')`);
	console.log(`🔍 DEBUG: environment input = '${environment}'`);
	console.log(`🔍 DEBUG: test-target input = '${testTarget}'`);

	const { env } = resolveTestEnv({ testTarget, environment, command: testCommand });

	if (Object.keys(env).length === 0) {
		// The command provides its own env vars — run it untouched.
		console.log("🔍 DEBUG: Using command as-is (user provided env vars)");
		exec(testCommand);
	} else {
		// Apply the resolved environment (src defaults, or the dist run).
		const envText = Object.entries(env)
			.map(([key, value]) => `${key}='${value}'`)
			.join(" ");
		console.log(`🔍 DEBUG: Setting environment variables - ${envText}`);
		console.log(`🔍 DEBUG: About to run: ${testCommand}`);
		exec(testCommand, env);
	}
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
