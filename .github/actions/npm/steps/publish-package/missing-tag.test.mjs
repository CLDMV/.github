// @Project: @cldmv/.github
// @Filename: /.github/actions/npm/steps/publish-package/missing-tag.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview npm refuses to publish a prerelease, or a version lower than
// a published one, without a dist-tag. The error says so and how to set one.
// Runs publish.mjs against a stubbed `npm` that prints npm's own messages.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "missing-tag-"));
try {
	const bin = path.join(root, "bin");
	const folder = path.join(root, "package-contents");
	fs.mkdirSync(bin);
	fs.mkdirSync(folder);
	fs.writeFileSync(path.join(folder, "package.json"), '{"name":"@x/y","version":"1.2.3"}');
	fs.writeFileSync(
		path.join(bin, "npm"),
		["#!/bin/bash", 'if [ "$1" = publish ]; then printf "%s\\n" "$PUBLISH_ERROR" >&2; exit 1; fi', "exit 9", ""].join("\n"),
		{ mode: 0o755 }
	);
	const run = (env) => {
		const output = path.join(root, "output");
		fs.writeFileSync(output, "");
		const result = spawnSync(process.execPath, [path.join(here, "publish.mjs")], {
			cwd: folder,
			encoding: "utf8",
			env: {
				PATH: `${bin}:${process.env.PATH}`,
				GITHUB_OUTPUT: output,
				PACKAGE_NAME: "@x/y",
				PACKAGE_VERSION: "1.2.3",
				REGISTRY_NAME: "GitHub Packages",
				REGISTRY_URL: "https://npm.pkg.github.com",
				PUBLISH_COMMAND: "npm publish --ignore-scripts",
				AUTH_TOKEN: "placeholder",
				...env
			}
		});
		return { status: result.status, output: fs.readFileSync(output, "utf8"), log: result.stdout + result.stderr };
	};

	for (const [name, error] of [
		["a prerelease without a tag", "npm error You must specify a tag using --tag when publishing a prerelease version."],
		[
			"a version below the newest one",
			'npm error Cannot implicitly apply the "latest" tag because previously published version 2.0.0 is higher than the new version 1.2.3. You must specify a tag using --tag.'
		]
	]) {
		const r = run({ PUBLISH_ERROR: error });
		ok(
			`${name} is named, with what to do`,
			r.status === 1 &&
				r.output.includes("published=false") &&
				r.output.includes("error-type=missing-tag") &&
				r.output.includes("publishConfig.tag"),
			r.output + r.log
		);
	}
	const other = run({ PUBLISH_ERROR: "npm notice 1kB You must specify a tag using --tag.md\nnpm error code E500" });
	ok("a file with that name in the package doesn't count", other.status === 1 && other.output.includes("error-type=unknown"), other.output);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("missing-tag: all checks passed");
