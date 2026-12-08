/**
 * @fileoverview Read-only CLA check for a pull request from a fork. Runs on
 * `pull_request` with the workflow's read-only GITHUB_TOKEN and no secrets,
 * and only reads: the consumer repo's CLA.md (default branch), the pull
 * request's commits and its comments. It posts no comment and no status and
 * never touches the ledger. See fork.mjs for the decisions.
 * @module @cldmv/.github.community.jobs.cla-check-fork
 */

import fs from "node:fs";
import { getInput, appendSummary } from "../../../common/common/core.mjs";
import { api, paginate } from "../../../github/api/_api/core.mjs";
import {
	evaluate,
	failureText,
	isForkPull,
	listingProblem,
	normalizeVersion,
	parseVersionFromCLAHeader,
	pullNumberFromRef,
	requiredTextFor
} from "./fork.mjs";

async function readConsumerCla({ token, owner, repo, path }) {
	try {
		// No ref: the contents API reads the default branch, never the pull request.
		const res = await api("GET", `/contents/${path}`, null, { token, owner, repo });
		if (res?.content && res.encoding === "base64") return Buffer.from(res.content, "base64").toString("utf8");
		return null;
	} catch (err) {
		if (err.message.includes("404")) return null;
		throw err;
	}
}

try {
	const inputVersion = normalizeVersion(getInput("cla_version", { required: true }));
	const claPath = getInput("cla_path") || "CLA.md";
	const exemptList = (getInput("exempt_users") || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const textTpl = getInput("required_text_template") || "I have read and I agree to the CLA ${cla_version}";
	const token = getInput("github_token", { required: true });

	const repository = process.env.GITHUB_REPOSITORY || "";
	const [owner, repo] = repository.split("/");
	const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
	const pr = event.pull_request;
	if (!pr) {
		console.log("ℹ️ No pull_request in event; skipping.");
		process.exit(0);
	}
	if (!isForkPull(pr, repository)) {
		console.log("ℹ️ The pull request head is in this repository; the same-repo CLA check covers it. Skipping.");
		process.exit(0);
	}

	const pullNumber = pullNumberFromRef(process.env.GITHUB_REF);
	if (pullNumber === null || pullNumber !== pr.number) {
		console.log(`::error::GITHUB_REF (${process.env.GITHUB_REF}) isn't the merge ref of pull request #${pr.number}.`);
		process.exit(1);
	}

	const claText = await readConsumerCla({ token, owner, repo, path: claPath });
	const headerVersion = claText ? parseVersionFromCLAHeader(claText) : null;
	const claVersion = headerVersion || inputVersion;
	const requiredText = requiredTextFor(textTpl, claVersion);

	const ctx = { token, owner, repo };
	const maxPages = 10;
	const [commitList, commentList] = await Promise.all([
		paginate(`/pulls/${pullNumber}/commits`, { ...ctx, maxPages }),
		paginate(`/issues/${pullNumber}/comments`, { ...ctx, maxPages })
	]);
	const problem =
		listingProblem("commits", commitList, maxPages * 100, pr.commits) || listingProblem("comments", commentList, maxPages * 100);
	if (problem) {
		console.log(`::error::${problem}`);
		appendSummary(`## ❌ CLA signature check could not run\n\n${problem}`);
		process.exit(1);
	}
	const { items: commits } = commitList;
	const { items: comments } = commentList;

	const result = evaluate({
		commits,
		comments,
		exemptList,
		openerLogin: pr.user?.login,
		openerAssociation: pr.author_association,
		requiredText
	});

	if (result.ok) {
		console.log(`✅ Every commit author is exempt or has posted the CLA ${claVersion} sentence.`);
		appendSummary(`## ✅ CLA signature check passed\n\nEvery commit author is exempt or has posted the sentence for ${claVersion}.`);
		process.exit(0);
	}
	const { annotation, summary } = failureText({ result, requiredText, claVersion });
	console.log(annotation);
	appendSummary(summary);
	process.exit(1);
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
