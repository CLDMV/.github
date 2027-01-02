/**
 * @fileoverview Which lane released the commit on the released (pushed)
 * branch. Run by workflow-next-reset.yml. Reads the pull requests associated
 * with `RELEASE_SHA` (needs `GH_TOKEN`, `GITHUB_REPOSITORY` and
 * `RELEASED_BRANCH`).
 *
 * The squash message is the whole changelog and names many issues and PRs, so
 * the released PR is asked of GitHub, not parsed from the message.
 *
 * Outputs `lane` (`hotfix`: merge into next; `other`: reset next), `head-sha`,
 * `pr-number` and `merged-at`. A wrong `other` loses next's queued work, so
 * whenever the released PR can't be told the lane is `hotfix` (#278). A wrong
 * `hotfix` leaves next un-reset and offers the shipped work again as an empty
 * release. The step never fails.
 * @module @cldmv/.github.github.steps.released-lane
 */

import { setOutputs } from "../../../common/common/core.mjs";
import { branchesOf, isOwnReleasePr } from "../../../common/utilities/release-pr.mjs";
import { api, parseRepo } from "../../api/_api/core.mjs";
import { isOwnPull } from "../../utilities/own-pulls.mjs";

/** GitHub can be late linking a new commit to its pull request. */
const ATTEMPTS = 5;
const RETRY_MS = 10000;

/**
 * The released pull request among those associated with the release commit:
 * merged, ours and into the released branch; a release PR first, then the one
 * merged last.
 */
function releasedPull(pulls, { repository, releasedBranch }) {
	const merged = pulls.filter((pull) => pull?.merged_at && isOwnPull(pull, repository) && pull.base?.ref === releasedBranch);
	const release = merged.filter((pull) => isOwnReleasePr(branchesOf(pull, { repository }), { bases: [releasedBranch] }));
	return (release.length ? release : merged).sort((a, b) => String(b.merged_at).localeCompare(String(a.merged_at)))[0] || null;
}

const warn = (message) => console.log(`::warning::Released lane: ${message.replace(/%/g, "%25").replace(/\r?\n/g, " ")}`);

async function find() {
	const { GH_TOKEN: token, GITHUB_REPOSITORY: repository, RELEASE_SHA: sha, RELEASED_BRANCH: releasedBranch } = process.env;
	const wait = Number(process.env.LANE_RETRY_MS || RETRY_MS);
	const ctx = { token, ...parseRepo(repository) };
	let problem = "";
	for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
		try {
			const pulls = await api("GET", `/commits/${sha}/pulls?per_page=100`, null, ctx);
			if (!Array.isArray(pulls)) throw new Error("the answer is not a list of pull requests");
			const pull = releasedPull(pulls, { repository, releasedBranch });
			if (pull) return pull;
			problem = `no merged pull request of ours into the released branch has ${sha}`;
		} catch (error) {
			problem = `commit to pull request lookup failed: ${error.message}`;
		}
		console.log(`Look ${attempt}/${ATTEMPTS}: ${problem}`);
		if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, wait));
	}
	warn(problem);
	return null;
}

let pull = null;
try {
	pull = await find();
} catch (error) {
	warn(error.message);
}
const head = pull?.head.ref;
const lane = !head || head === "hotfixes" ? "hotfix" : "other";
console.log(`Released PR #${pull?.number ?? "?"}, head ${head || "<unknown>"}, head sha ${pull?.head.sha || "<unknown>"}`);
console.log(lane === "hotfix" ? "✅ lane=hotfix: merge master into next (queued work stays)" : "✅ lane=other: reset next to master");
setOutputs({
	"lane": lane,
	"head-sha": pull?.head.sha || "",
	"pr-number": String(pull?.number ?? ""),
	"merged-at": pull?.merged_at || ""
});
