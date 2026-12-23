// @Project: @cldmv/.github
// @Filename: /.github/actions/npm/steps/publish-package/error-type.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview A failed publish is blamed on login or on the network only
// when npm's error says so, not when a file name or npm's log path happens to
// contain the same text.

import { isAuthError, isNetworkError } from "./_impl.mjs";

let failures = 0;
const eq = (actual, expected, name) => {
	if (actual === expected) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name} (got ${actual})`);
	}
};

const log = "npm error A complete log of this run can be found in: /home/runner/.npm/_logs/2026-12-23T14_03_40_403Z-debug-0.log";
const other = `npm error code E422\nnpm error 422 Unprocessable Entity - PUT https://registry.npmjs.org/@x%2fy\n${log}`;

eq(isAuthError(other), false, "login: 403 only in the log file's name");
eq(isAuthError(`npm notice 1.4kB dist/authentication.mjs\nnpm notice total files: 403\n${other}`), false, "login: only in npm's file list");
eq(
	isAuthError(`\u001b[94mnpm\u001b[39m \u001b[36mnotice\u001b[39m 1.4kB dist/403.mjs\n${other}`),
	false,
	"login: only in a coloured file list"
);
eq(isAuthError("npm error shasum 1f403b\nnpm error code E500"), false, "login: 403 inside a longer word");
eq(isAuthError(`npm error code E403\n${log}`), true, "login: npm's E403");
eq(isAuthError("npm error 401 Unauthorized - PUT https://npm.pkg.github.com/@x%2fy"), true, "login: npm's 401 Unauthorized");
eq(isAuthError("npm error code ENEEDAUTH\nnpm error need auth You need to authorize this machine"), true, "login: npm's ENEEDAUTH");
eq(isAuthError("× Failed to publish package @x/y@1.2.3 (status 403 Forbidden)"), true, "login: pnpm's 403");
eq(isAuthError(undefined), false, "login: no output");

eq(isNetworkError(`npm notice 2.1kB dist/timeout.mjs\n${other}`), false, "network: only a file called timeout");
eq(isNetworkError("npm error code ENOTFOUND\nnpm error network request failed"), true, "network: npm's ENOTFOUND");
eq(isNetworkError(undefined), false, "network: no output");

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("error-type: all checks passed");
