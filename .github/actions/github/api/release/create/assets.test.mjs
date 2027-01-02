#!/usr/bin/env node
// A release asset that cannot be read is reported and skipped; the others upload.
// The entry file, started as action.yml starts it, creates the release.
// Run: node .github/actions/github/api/release/create/assets.test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "./_impl.mjs";
import { checks, declaredOutputs, runAction, scratch } from "../../../../git/utilities/test-repo.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-assets-"));
const release = { id: 1, tag_name: "v1.0.0", draft: false, html_url: "h", upload_url: "https://upload.test/a{?name,label}" };
const uploads = [];
const errors = [];
const realError = console.error;

globalThis.fetch = async (url) => {
	if (url.startsWith("https://upload.test/")) uploads.push(url);
	const body = url.includes("/releases?") ? [release] : release;
	return new Response(JSON.stringify(body), { status: 200 });
};
console.error = (line) => errors.push(String(line));

let failed = "";
const missing = path.join(dir, "missing.tgz");
try {
	const present = path.join(dir, "present.tgz");
	fs.writeFileSync(present, "x");
	const out = await run({ token: "t", repo: "o/r", tag_name: "v1.0.0", name: "n", body: "", assets: `${missing},${present}` });
	if (out.release_id !== 1) failed = "the release result";
	else if (uploads.join() !== "https://upload.test/a?name=present.tgz") failed = `uploads: ${uploads.join()}`;
	else if (errors.length !== 1 || !errors[0].startsWith(`Error uploading ${missing}: ENOENT`)) failed = `errors: ${errors.join()}`;
} finally {
	console.error = realError;
	fs.rmSync(dir, { recursive: true, force: true });
}

if (failed) {
	console.error(`❌ release assets: ${failed}`);
	process.exit(1);
}
console.log("release assets: all checks passed");

// The entry file, started as action.yml starts it.
{
	const entry = "github/api/release/create/action.mjs";
	const base = scratch("release-create-entry-");
	const sent = path.join(base, "sent.jsonl");
	const { eq, done } = checks();
	const stub = `
		import fs from "node:fs";
		globalThis.fetch = async (url, { method = "GET", body } = {}) => {
			fs.appendFileSync(${JSON.stringify(sent)}, JSON.stringify({ method, url, body }) + "\\n");
			const release = { id: 7, draft: false, html_url: "https://example.test/r/7", upload_url: "https://upload.test/7" };
			return new Response(JSON.stringify(url.includes("/releases?") ? [] : release), { status: 200 });
		};
	`;
	const start = (inputs) => {
		fs.writeFileSync(sent, "");
		const result = runAction(entry, {
			root: base,
			cwd: base,
			stub,
			env: {
				GITHUB_TOKEN: "t",
				GITHUB_REPOSITORY: "example-org/example-repo",
				INPUT_REPO: "",
				INPUT_TAG_NAME: "v1.0.0",
				INPUT_NAME: "v1.0.0",
				INPUT_BODY: "",
				"INPUT_BODY-FILE": "",
				INPUT_IS_PRERELEASE: "false",
				INPUT_IS_DRAFT: "false",
				INPUT_MAKE_LATEST: "",
				INPUT_ASSETS: "",
				...inputs
			}
		});
		const requests = fs.readFileSync(sent, "utf8").split("\n").filter(Boolean).map(JSON.parse);
		const created = requests.find((request) => request.method === "POST");
		return { ...result, requests, created: created && JSON.parse(created.body) };
	};
	const names = Object.keys(declaredOutputs(entry)).sort();

	try {
		console.log("entry file:");
		const inline = start({ INPUT_BODY: "inline notes" });
		eq(inline.status, 0, "an inline body: the run succeeds", inline.log);
		eq(inline.created?.body, "inline notes", "the release carries the inline body");
		eq(Object.keys(inline.outputs).sort(), names, "it writes the outputs action.yml declares");
		eq(inline.outputs.release_id, "7", "release_id is the created release");

		const file = path.join(base, "body.md");
		fs.writeFileSync(file, "## Notes\n\nfrom a file\n");
		const filed = start({ INPUT_BODY: "inline notes", "INPUT_BODY-FILE": file });
		eq(filed.status, 0, "a body file: the run succeeds", filed.log);
		eq(filed.created?.body.trim(), "## Notes\n\nfrom a file", "the release carries the file, not the inline body");
		eq(Object.keys(filed.outputs).sort(), names, "with a file it writes the declared outputs too");

		const missing = start({ INPUT_TAG_NAME: "" });
		eq(missing.status, 1, "no tag_name: the run fails", missing.log);
		eq(/^::error::tag_name is required$/m.test(missing.log), true, "no tag_name: the error says so", missing.log);
		eq(missing.outputs, {}, "no tag_name: no outputs");
		eq(missing.requests, [], "no tag_name: nothing is requested");
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
	done("release/create entry file");
}
