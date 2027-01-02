/**
 * @fileoverview Warns when the release PR's head stays behind its branch for
 * about a minute. The release openers run it from their own checkout of this
 * repo. There is no action.yml: docs/conventions/new-internal-actions.md.
 *
 * Reads GH_TOKEN, GITHUB_REPOSITORY and PR_NUMBER. It only warns: nothing here
 * fails the job.
 * @module @cldmv/.github.github.steps.check-release-head
 */

import { appendSummary } from "../../../common/common/core.mjs";
import { api, parseRepo } from "../../api/_api/core.mjs";
import { BEHIND_ADVICE, describeBehind, headAgainstBranch, headCheckWait } from "../../utilities/own-pulls.mjs";

try {
	const { GH_TOKEN: token, PR_NUMBER: number } = process.env;
	if (!token || !number) throw new Error("GH_TOKEN and PR_NUMBER are required");
	const ctx = { token, ...parseRepo(process.env.GITHUB_REPOSITORY) };

	const pull = await api("GET", `/pulls/${number}`, null, ctx);
	const found = await headAgainstBranch(ctx, pull, { wait: headCheckWait() });
	if (found.behind) {
		const line = `${describeBehind(pull, found)} ${BEHIND_ADVICE}`;
		console.log(`::warning::${line}`);
		appendSummary(`⚠️ ${line}`);
	} else {
		console.log(`✅ PR #${number} is up to date with ${pull.head.ref}.`);
	}
} catch (error) {
	console.log(`::warning::Could not check the release PR head: ${error.message}`);
}
