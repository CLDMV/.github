import fs from "node:fs";
import { getInputFromFile } from "../../../../common/common/core.mjs";
import { run } from "./_impl.mjs";

try {
	const token = process.env.GITHUB_TOKEN;
	const repo = process.env.INPUT_REPO || process.env.GITHUB_REPOSITORY;
	const debug = String(process.env.INPUT_DEBUG || "false").toLowerCase() === "true";

	// Release inputs. The release body is the changelog — read it from a
	// file when the caller passes one (`body-file`), else the inline input;
	// a body-sized value through a step input tops the OS single-string
	// limit and fails the action's start with E2BIG on long histories (#840).
	const tag_name = process.env.INPUT_TAG_NAME;
	const name = process.env.INPUT_NAME;
	const body = getInputFromFile("body-file", "body");
	const is_prerelease = String(process.env.INPUT_IS_PRERELEASE || "false").toLowerCase() === "true";
	const is_draft = String(process.env.INPUT_IS_DRAFT || "false").toLowerCase() === "true";
	// Tri-state passthrough (not boolean-coerced): "" means "omit the field, let
	// GitHub apply its own default"; a satellite caller passes the literal
	// string "false" to suppress make_latest.
	const make_latest = (process.env.INPUT_MAKE_LATEST || "").trim().toLowerCase();
	const assets = process.env.INPUT_ASSETS || "";

	if (!token) throw new Error("GITHUB_TOKEN is required");
	if (!tag_name) throw new Error("tag_name is required");
	if (!name) throw new Error("name is required");

	const res = await run({
		token,
		repo,
		tag_name,
		name,
		body,
		is_prerelease,
		is_draft,
		make_latest,
		assets,
		debug
	});

	fs.appendFileSync(
		process.env.GITHUB_OUTPUT,
		Object.entries(res)
			.map(([k, v]) => `${k}=${v}`)
			.join("\n") + "\n"
	);
} catch (e) {
	console.error(`::error::${e.message}`);
	process.exit(1);
}
