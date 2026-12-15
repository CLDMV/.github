/**
 * @fileoverview Delete this run's artifacts whose names match the given
 * patterns. Used after the shard merge and check have read the shard
 * artifacts, so they don't sit in the org's artifact storage until they
 * expire. It never fails the run: a token without Actions write, or any API
 * error, ends in a notice or warning and the artifacts' retention removes
 * them instead.
 * @module @cldmv/.github.github.steps.delete-run-artifacts
 */

import { getInput, setOutput } from "../../../common/common/core.mjs";
import { api, parseRepo } from "../../api/_api/core.mjs";
import { classifyDeleteError, parsePatterns, selectArtifacts } from "./_impl.mjs";

try {
	const patterns = parsePatterns(getInput("patterns"));
	const token = getInput("token", { required: true });
	const runId = getInput("run-id") || process.env.GITHUB_RUN_ID;
	const { owner, repo } = parseRepo(process.env.GITHUB_REPOSITORY);

	const artifacts = [];
	for (let page = 1; page <= 50; page++) {
		const res = await api("GET", `/actions/runs/${runId}/artifacts?per_page=100&page=${page}`, null, { token, owner, repo });
		const batch = res?.artifacts ?? [];
		artifacts.push(...batch);
		if (batch.length < 100) break;
	}

	const targets = selectArtifacts(artifacts, patterns);
	let deleted = 0;
	for (const { id, name } of targets) {
		try {
			await api("DELETE", `/actions/artifacts/${id}`, null, { token, owner, repo });
			deleted++;
			console.log(`🧹 deleted ${name}`);
		} catch (error) {
			const message = String(error.message);
			const kind = classifyDeleteError(message);
			if (kind === "gone") {
				console.log(`${name} was already gone`);
			} else if (kind === "forbidden") {
				console.log(
					`::notice::Can't delete this run's artifacts (the token has no Actions write); they expire with their retention instead.`
				);
				break;
			} else if (kind === "ratelimited") {
				console.log(`::warning::Rate-limited while deleting this run's artifacts; the rest expire with their retention instead.`);
				break;
			} else {
				console.log(`::warning::Couldn't delete ${name}: ${message}`);
			}
		}
	}
	setOutput("deleted", String(deleted));
	console.log(`Deleted ${deleted} of ${targets.length} matching artifact(s).`);
} catch (error) {
	console.log(`::warning::Artifact cleanup skipped: ${error.message}`);
	setOutput("deleted", "0");
}
