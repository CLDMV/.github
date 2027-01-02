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

	// Before the publish: npm 10 and older would make the version "latest" where
	// npm 11 refuses. This stub also answers --version, config and view.
	const older = path.join(root, "older");
	const callLog = path.join(root, "calls");
	fs.mkdirSync(older);
	fs.writeFileSync(
		path.join(older, "npm"),
		`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const env = process.env;
fs.appendFileSync(env.CALL_LOG, JSON.stringify(args) + "\\n");
const fail = (text) => { console.error(text); process.exit(1); };
if (args[0] === "--version") console.log(env.NPM_IS || "10.9.4");
else if (args[0] === "config") console.log(env.NPM_CONFIG_LINES || "; no settings");
else if (args[0] === "publish") {
	if (env.ALREADY) fail("npm error 403 You cannot publish over the previously published versions.");
	console.log("+ published");
} else if (args[0] === "view") {
	if (env.VIEW_ERROR) fail(env.VIEW_ERROR);
	if (args[2] === "versions") console.log(env.VERSIONS || "[]");
	else if (args[3] === "deprecated") console.log(env.HIGHER || "[]");
	else console.log("1.2.3");
}
`,
		{ mode: 0o755 }
	);
	const check = ({ version = "1.2.3", publishConfig, env = {} } = {}) => {
		fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "@x/y", version, publishConfig }));
		fs.writeFileSync(callLog, "");
		const r = run({ PATH: `${older}:${process.env.PATH}`, CALL_LOG: callLog, PACKAGE_VERSION: version, ...env });
		const calls = fs.readFileSync(callLog, "utf8").split("\n").filter(Boolean).map(JSON.parse);
		return {
			...r,
			calls,
			published: calls.some((args) => args[0] === "publish"),
			viewed: calls.some((args) => args[0] === "view")
		};
	};
	const refused = (name, r) =>
		ok(name, r.status === 1 && r.output.includes("error-type=missing-tag") && !r.published, r.log + JSON.stringify(r.calls));
	const goes = (name, r, more = true) =>
		ok(name, r.status === 0 && r.output.includes("published=true") && r.published && more, r.log + JSON.stringify(r.calls));
	const list = (...versions) => JSON.stringify(versions);
	const entry = (version, deprecated) => ({ version, deprecated });

	const pre = "1.3.0-rc.1";
	refused("npm 10 and a prerelease without a tag: stopped before npm publish", check({ version: pre, env: { VERSIONS: list("1.2.0") } }));
	goes("with publishConfig.tag it is published", check({ version: pre, publishConfig: { tag: "next" } }));
	goes("with --tag it is published", check({ version: pre, env: { PUBLISH_COMMAND: "npm publish --tag next" } }));
	goes("with --tag=next it is published", check({ version: pre, env: { PUBLISH_COMMAND: "npm publish --tag=next" } }));
	goes("with a tag in npm's config it is published", check({ version: pre, env: { NPM_CONFIG_LINES: 'tag = "latest"' } }));
	goes("with --force it is published", check({ version: pre, env: { PUBLISH_COMMAND: "npm publish --force" } }));
	goes("with force in npm's config it is published", check({ version: pre, env: { NPM_CONFIG_LINES: "force = true" } }));

	const dry = check({ version: pre, env: { DRY_RUN: "true" } });
	ok("a dry run asks npm nothing", dry.status === 0 && dry.calls.length === 0, dry.log);

	refused(
		"a version lower than the newest one is stopped",
		check({
			env: { VERSIONS: list("1.0.0", "2.0.0"), HIGHER: JSON.stringify(entry("2.0.0")) }
		})
	);
	refused(
		"one higher release that isn't deprecated is enough",
		check({
			env: { VERSIONS: list("2.0.0", "3.0.0"), HIGHER: JSON.stringify([entry("2.0.0"), entry("3.0.0", "broken")]) }
		})
	);
	goes(
		"deprecated higher releases don't count",
		check({
			env: { VERSIONS: list("1.0.0", "2.0.0"), HIGHER: JSON.stringify(entry("2.0.0", "broken")) }
		})
	);
	goes("higher prereleases don't count", check({ env: { VERSIONS: list("1.0.0", "2.0.0-rc.1") } }));
	goes("a version higher than every published one is published", check({ env: { VERSIONS: list("1.0.0", "1.2.0") } }));
	goes("a package with one published version", check({ env: { VERSIONS: JSON.stringify("1.0.0") } }));

	for (const version of ["1.2.3", pre]) {
		const again = check({ version, env: { VERSIONS: list(version, "2.0.0"), ALREADY: "1" } });
		ok(
			`${version}, published before, is still a success`,
			again.status === 0 && again.output.includes("error-type=version-already-published") && again.published,
			again.log
		);
	}

	const unreadable = { VIEW_ERROR: "npm error code E503\nnpm error 503 Service Unavailable" };
	const blind = check({ env: unreadable });
	goes("an unreadable registry: published, with a warning", blind, /^::warning::Could not read .*E503/m.test(blind.log));
	refused("an unreadable registry still stops a prerelease", check({ version: pre, env: unreadable }));

	const absent = { VIEW_ERROR: "npm error code E404\nnpm error 404 Not Found" };
	const fresh = check({ env: absent });
	goes("a package that isn't on the registry yet is published", fresh, !fresh.log.includes("::warning::"));
	refused("a new package's prerelease still needs a tag", check({ version: pre, env: absent }));

	const newer = check({ version: pre, env: { NPM_IS: "11.6.0" } });
	goes("npm 11 decides by itself: nothing is looked up", newer, !newer.viewed);
	const unknown = check({ version: pre, env: { NPM_IS: "not a version" } });
	goes("an unreadable npm version means no check", unknown, !unknown.viewed);
	// The stub stands in for pnpm too.
	fs.copyFileSync(path.join(older, "npm"), path.join(older, "pnpm"));
	const pnpm = check({ version: pre, env: { PUBLISH_COMMAND: "pnpm publish" } });
	goes("a pnpm command isn't checked", pnpm, pnpm.calls.length === 1);

	const elsewhere = check({
		publishConfig: { registry: "https://one.example", "@x:registry": "https://two.example" },
		env: { PUBLISH_COMMAND: "npm publish --registry https://three.example", VERSIONS: list("1.0.0") }
	});
	const viewArgs = elsewhere.calls.find((args) => args[0] === "view") ?? [];
	ok(
		"the versions are read from the registry the publish uses",
		viewArgs.includes("--registry=https://three.example") && viewArgs.includes("--@x:registry=https://two.example"),
		JSON.stringify(elsewhere.calls)
	);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("missing-tag: all checks passed");
