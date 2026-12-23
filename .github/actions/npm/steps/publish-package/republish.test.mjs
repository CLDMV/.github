// @Project: @cldmv/.github
// @Filename: /.github/actions/npm/steps/publish-package/republish.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview Publishing a version that is already there counts as success
// when the registry shows it. That check has to use the publish's token,
// because GitHub Packages refuses reads without one. Runs publish.mjs against
// a stubbed `npm`.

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "republish-"));
try {
	const bin = path.join(root, "bin");
	const folder = path.join(root, "package-contents");
	fs.mkdirSync(bin);
	fs.mkdirSync(folder);
	fs.writeFileSync(path.join(folder, "package.json"), '{"name":"@x/y","version":"1.2.3"}');
	fs.writeFileSync(
		path.join(bin, "npm"),
		[
			"#!/bin/bash",
			'if [ "$1" = publish ]; then echo "npm error 403 You cannot publish over the previously published versions: 1.2.3."; exit 1; fi',
			'if [ "$1" = view ]; then [ "$READS" = open ] || [ "$NODE_AUTH_TOKEN" = "$EXPECTED_TOKEN" ] || exit 1; [ "$READS" = gone ] && exit 1; echo 1.2.3; exit 0; fi',
			"exit 9",
			""
		].join("\n"),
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
				NODE_AUTH_TOKEN: "placeholder",
				EXPECTED_TOKEN: "real",
				READS: "token",
				...env
			}
		});
		return { status: result.status, output: fs.readFileSync(output, "utf8"), log: result.stdout + result.stderr };
	};

	const token = run({ AUTH_TOKEN: "real" });
	ok(
		"an existing version is a success when reads need the token",
		token.status === 0 && token.output.includes("version-already-published"),
		token.log
	);
	const open = run({ READS: "open" });
	ok("and without a token where reads are open", open.status === 0 && open.output.includes("version-already-published"), open.log);
	const gone = run({ AUTH_TOKEN: "real", READS: "gone" });
	ok("a version the registry no longer shows still fails", gone.status === 1 && gone.output.includes("version-conflict"), gone.log);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("republish: all checks passed");
