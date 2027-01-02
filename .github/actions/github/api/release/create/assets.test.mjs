#!/usr/bin/env node
// A release asset that cannot be read is reported and skipped; the others upload.
// Run: node .github/actions/github/api/release/create/assets.test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "./_impl.mjs";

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
