#!/usr/bin/env node
/**
 * @fileoverview Tests for the browser test plan.
 * Run: node .github/actions/common/steps/browser-test-plan/test.mjs
 */

import assert from "node:assert/strict";
import { plan } from "./plan.mjs";

const ALL = '["chromium", "firefox", "webkit"]';
const check = (name, options, expected) => {
	const { error, ...rest } = plan({ coverageRun: "", coverageBrowsers: "[]", ...options });
	assert.equal(error, undefined, name);
	assert.deepEqual(rest, expected, name);
	console.log(`  ✅ ${name}`);
};
const fails = (name, options, pattern) => {
	const result = plan({ coverageRun: "", coverageBrowsers: "[]", ...options });
	assert.match(result.error ?? "", pattern, name);
	assert.deepEqual(result.browsers, [], name);
	console.log(`  ✅ ${name}`);
};

check("no coverage on this run: every browser tests", { browsers: ALL }, { browsers: ["chromium", "firefox", "webkit"], covered: [] });
check(
	"coverage legs run: their browsers get no test leg",
	{ browsers: ALL, coverageRun: "true", coverageBrowsers: '["chromium"]' },
	{ browsers: ["firefox", "webkit"], covered: ["chromium"] }
);
check(
	"coverage plan skipped its legs: every browser tests",
	{ browsers: ALL, coverageRun: "false", coverageBrowsers: '["chromium"]' },
	{ browsers: ["chromium", "firefox", "webkit"], covered: [] }
);
check(
	"names match without regard to case",
	{ browsers: '["Chromium", "firefox"]', coverageRun: "true", coverageBrowsers: '["chromium"]' },
	{ browsers: ["firefox"], covered: ["Chromium"] }
);
check(
	"coverage runs them all: no test legs",
	{ browsers: '["chromium"]', coverageRun: "true", coverageBrowsers: '["chromium"]' },
	{ browsers: [], covered: ["chromium"] }
);
check(
	"a coverage browser outside the test list changes nothing",
	{ browsers: '["firefox"]', coverageRun: "true", coverageBrowsers: '["chromium"]' },
	{ browsers: ["firefox"], covered: [] }
);
check("trimmed and deduplicated", { browsers: '[" firefox ", "Firefox", ""]' }, { browsers: ["firefox"], covered: [] });
fails("not JSON", { browsers: "chromium" }, /browser_test_browsers is not valid JSON/);
fails("not a list of names", { browsers: '{"a":1}' }, /browser_test_browsers must be a JSON list/);
fails("unsafe name", { browsers: '["a b"]' }, /browser_test_browsers entry "a b"/);
fails("no browsers in the list", { browsers: "[ ]" }, /lists no browsers/);

console.log("\nAll browser-test-plan tests passed");
