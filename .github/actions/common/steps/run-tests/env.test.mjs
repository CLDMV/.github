/**
 * @fileoverview Unit tests for the run-tests environment decision
 * (resolveTestEnv): src mode sets NODE_ENV and the NODE_OPTIONS --conditions
 * flag (or leaves the env to a command that carries its own NODE_* vars), and
 * dist mode sets only CLDMV_TEST_TARGET=dist so the package resolves its
 * published conditions. See docs/conventions/dist-tests.md.
 * Run: node .github/actions/common/steps/run-tests/env.test.mjs
 */

import { resolveTestEnv } from "./env.mjs";

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

// ── src mode (default) ──────────────────────────────────────────────────────

{
	const { env } = resolveTestEnv({ testTarget: "src", environment: "development", command: "npm test" });
	ok("src default sets NODE_ENV", env.NODE_ENV === "development", JSON.stringify(env));
	ok("src default sets the --conditions flag", env.NODE_OPTIONS === "--conditions=development", JSON.stringify(env));
	ok("src default sets no CLDMV_TEST_TARGET", !("CLDMV_TEST_TARGET" in env), JSON.stringify(env));
}

{
	const { env } = resolveTestEnv({ testTarget: "src", environment: "test", command: "npm test" });
	ok("src honours the environment input", env.NODE_ENV === "test" && env.NODE_OPTIONS === "--conditions=test", JSON.stringify(env));
}

{
	const { env } = resolveTestEnv({ testTarget: "src", environment: "development", command: "NODE_ENV=test npm test" });
	ok("src command with NODE_ENV= runs untouched", Object.keys(env).length === 0, JSON.stringify(env));
}

{
	const { env } = resolveTestEnv({ testTarget: "src", environment: "development", command: "NODE_OPTIONS='--conditions=x' npm test" });
	ok("src command with NODE_OPTIONS= runs untouched", Object.keys(env).length === 0, JSON.stringify(env));
}

{
	const { env } = resolveTestEnv({ environment: "development", command: "npm test" });
	ok("defaults are src mode", env.NODE_ENV === "development" && env.NODE_OPTIONS === "--conditions=development", JSON.stringify(env));
}

// ── dist mode (opt-in) ──────────────────────────────────────────────────────

{
	const { env } = resolveTestEnv({ testTarget: "dist", environment: "development", command: "npm test" });
	ok("dist sets CLDMV_TEST_TARGET=dist", env.CLDMV_TEST_TARGET === "dist", JSON.stringify(env));
	ok("dist sets no NODE_ENV", !("NODE_ENV" in env), JSON.stringify(env));
	ok("dist sets no NODE_OPTIONS --conditions flag", !("NODE_OPTIONS" in env), JSON.stringify(env));
}

{
	const { env } = resolveTestEnv({ testTarget: "dist", environment: "test", command: "NODE_ENV=test npm test" });
	ok(
		"dist injects no env on top of a command's own NODE_ENV= (nothing overridden)",
		env.CLDMV_TEST_TARGET === "dist" && Object.keys(env).length === 1,
		JSON.stringify(env)
	);
}

if (failures > 0) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll resolveTestEnv checks passed");
