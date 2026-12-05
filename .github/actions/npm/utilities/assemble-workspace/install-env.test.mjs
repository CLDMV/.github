/**
 * @fileoverview Tests for the umbrella-install environment builder
 * (`installEnv` in workspace.mjs): which variables survive from the step's
 * environment and how the install-env lines apply. Run: `node install-env.test.mjs`.
 * @module @cldmv/.github.npm.utilities.assemble-workspace.install-env-test
 */

import { installEnv } from "./workspace.mjs";

let failures = 0;
function eq(name, got, want) {
	const g = JSON.stringify(got);
	const w = JSON.stringify(want);
	if (g === w) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.log(`  ❌ ${name}\n     got:  ${g}\n     want: ${w}`);
	}
}

eq("drops INPUT_*", installEnv({ INPUT_PACKAGE_MANAGER: "pnpm", INPUT_INSTALL_ENV: "A=1", PATH: "/bin" }, {}), { PATH: "/bin" });

eq(
	"drops the runner token variables",
	installEnv(
		{
			GITHUB_TOKEN: "t1",
			GH_TOKEN: "t2",
			ACTIONS_RUNTIME_TOKEN: "t3",
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t4",
			ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.com",
			PATH: "/bin"
		},
		{}
	),
	{ PATH: "/bin" }
);

eq(
	"drops everything ending in PRIVATE_KEY, PASSPHRASE or _TOKEN (case-insensitive)",
	installEnv({ BOT_APP_PRIVATE_KEY: "k", my_PASSPHRASE: "p", DEPLOY_TOKEN: "t", deploy_token: "t2", PATH: "/bin" }, {}),
	{ PATH: "/bin" }
);

eq(
	"keeps ordinary runner variables",
	installEnv(
		{
			PATH: "/bin",
			HOME: "/home/runner",
			RUNNER_TEMP: "/tmp",
			GITHUB_WORKSPACE: "/w",
			GITHUB_STATE: "/s",
			NODE_OPTIONS: "--max-old-space-size=4096"
		},
		{}
	),
	{
		PATH: "/bin",
		HOME: "/home/runner",
		RUNNER_TEMP: "/tmp",
		GITHUB_WORKSPACE: "/w",
		GITHUB_STATE: "/s",
		NODE_OPTIONS: "--max-old-space-size=4096"
	}
);

eq(
	"applies install-env last, overriding the base",
	installEnv({ PATH: "/bin", ELECTRON_SKIP_BINARY_DOWNLOAD: "0" }, { ELECTRON_SKIP_BINARY_DOWNLOAD: "1" }),
	{ PATH: "/bin", ELECTRON_SKIP_BINARY_DOWNLOAD: "1" }
);

eq("install-env can re-add a name the filter dropped", installEnv({ GITHUB_TOKEN: "t" }, { GITHUB_TOKEN: "explicit" }), {
	GITHUB_TOKEN: "explicit"
});

eq("tolerates an empty base", installEnv(null, { A: "1" }), { A: "1" });
eq("tolerates empty extra", installEnv({ PATH: "/bin" }, null), { PATH: "/bin" });

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll install-env tests passed");
