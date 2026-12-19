/**
 * @fileoverview Pure decision of which environment variables a test run gets,
 * kept out of the action entrypoint so it can be unit tested. Three shapes:
 * the src defaults (NODE_ENV + NODE_OPTIONS --conditions), a command that
 * carries its own NODE_* vars (run untouched), and the dist run
 * (CLDMV_TEST_TARGET=dist, no NODE_* vars injected — a command that sets its
 * own still applies; see docs/conventions/dist-tests.md).
 * @module @cldmv/.github.common.steps.run-tests.env
 */

/**
 * Decide the environment for one test run.
 * @public
 * @param {object} args - The decision inputs.
 * @param {string} [args.testTarget="src"] - What the suite runs against: "src"
 *   (the default, NODE_ENV + --conditions set) or "dist" (CLDMV_TEST_TARGET=dist
 *   and no NODE_* vars injected, so the package resolves its published
 *   conditions).
 * @param {string} [args.environment="development"] - The environment value used
 *   for NODE_ENV and the --conditions flag in src mode. Ignored in dist mode.
 * @param {string} [args.command=""] - The test command. When it already carries
 *   NODE_ENV= or NODE_OPTIONS=, src mode leaves the env to it.
 * @returns {{ env: Record<string, string> }} The extra environment for the run;
 *   empty when the command sets its own NODE_* vars.
 */
export function resolveTestEnv({ testTarget = "src", environment = "development", command = "" } = {}) {
	if (testTarget === "dist") {
		// Dist run: the suite must resolve the package's published conditions,
		// so no NODE_ENV and no NODE_OPTIONS --conditions flag is injected. A
		// command that sets its own NODE_* vars still applies as written.
		return { env: { CLDMV_TEST_TARGET: "dist" } };
	}
	const hasNodeEnv = command.includes("NODE_ENV=");
	const hasNodeOptions = command.includes("NODE_OPTIONS=");
	if (hasNodeEnv || hasNodeOptions) {
		// The command provides its own env vars — run it untouched.
		return { env: {} };
	}
	return { env: { NODE_ENV: environment, NODE_OPTIONS: `--conditions=${environment}` } };
}
