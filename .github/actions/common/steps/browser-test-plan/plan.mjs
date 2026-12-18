/**
 * @fileoverview Which browsers get a test leg in workflow-ci.yml (#719).
 * @module @cldmv/.github.common.steps.browser-test-plan.plan
 */

import { parseBrowsers } from "../../../coverage/steps/browser-coverage-plan/plan.mjs";

/**
 * Every browser in the list, minus the ones whose coverage leg runs the suite
 * on this run.
 *
 * @param {object} options
 * @param {string} options.browsers - browser_test_browsers as given
 * @param {string} options.coverageRun - the browser coverage plan's `run` output
 * @param {string} options.coverageBrowsers - the browser coverage plan's `browsers` output
 * @returns {{browsers: string[], covered: string[], error?: string}}
 */
export function plan({ browsers, coverageRun, coverageBrowsers }) {
	const { list, error } = parseBrowsers(browsers, "browser_test_browsers");
	if (error) return { browsers: [], covered: [], error };
	if (list.length === 0)
		return { browsers: [], covered: [], error: "browser_test_browsers lists no browsers. Use [] to turn the list off." };
	if (coverageRun !== "true") return { browsers: list, covered: [] };

	const coverage = parseBrowsers(coverageBrowsers, "the browser coverage plan's list");
	if (coverage.error) return { browsers: [], covered: [], error: coverage.error };
	const names = new Set(coverage.list.map((name) => name.toLowerCase()));
	return {
		browsers: list.filter((name) => !names.has(name.toLowerCase())),
		covered: list.filter((name) => names.has(name.toLowerCase()))
	};
}
