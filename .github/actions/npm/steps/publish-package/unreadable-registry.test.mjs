// @Project: @cldmv/.github
// @Filename: /.github/actions/npm/steps/publish-package/unreadable-registry.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview When a version exists but reading it back fails, the error says
// so and names the registry. Only a "not found" answer is reported as
// published and then unpublished. Runs publish.mjs against a stubbed `npm`.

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "unreadable-"));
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
			'if [ "$1" = view ]; then [ "$KILLED" ] && kill -KILL $$; printf "%b" "$VIEW_ERROR" >&2; exit 1; fi',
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
				AUTH_TOKEN: "placeholder",
				...env
			}
		});
		return { status: result.status, output: fs.readFileSync(output, "utf8"), log: result.stdout + result.stderr };
	};

	const LOG = "npm error A complete log of this run can be found in: /x/_logs/2026-12-24T04_04_04_404Z-debug-0.log\\n";
	for (const [name, error] of [
		["a network failure", "npm warn Unknown env config\\nnpm error code ENOTFOUND\\nnpm error network request failed\\n"],
		["a refused token", "npm verbose cli /usr/bin/node /usr/bin/npm\\nnpm error code E401\\nnpm error 401 Unauthorized\\n"],
		["a server error", "npm error code E503\\nnpm error 503 Service Unavailable\\n"]
	]) {
		const r = run({ VIEW_ERROR: error + LOG });
		const code = error.match(/npm error code \w+/)[0];
		ok(
			`${name} is reported as an unreadable registry`,
			r.status === 1 &&
				r.output.includes(`Version 1.2.3 already exists, but GitHub Packages could not be read to confirm it: ${code}`) &&
				r.output.includes("published=false") &&
				!r.output.includes("unpublished"),
			r.output + r.log
		);
	}
	const killed = run({ KILLED: "1" });
	ok(
		"so is an npm that was killed before it answered",
		killed.status === 1 && killed.output.includes("could not be read to confirm it: npm view was stopped by SIGKILL"),
		killed.output + killed.log
	);
	const gone = run({ VIEW_ERROR: "npm error code E404\\nnpm error 404 No match found for version 1.2.3\\n" + LOG });
	ok(
		"a version that isn't there is reported as unpublished, with the registry's own name",
		gone.status === 1 &&
			gone.output.includes("version-conflict") &&
			gone.output.includes("Version 1.2.3 is reserved by GitHub Packages (previously published then unpublished)"),
		gone.output + gone.log
	);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("unreadable-registry: all checks passed");
