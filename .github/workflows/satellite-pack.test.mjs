// @Project: @cldmv/.github
// @Filename: /.github/workflows/satellite-pack.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview A satellite's release asset is packed the way npm gets it:
// without its lifecycle scripts. Runs reusable-publishing.yml's own pack step
// on a package whose prepack would change what's packed.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const lines = fs.readFileSync(path.join(here, "reusable-publishing.yml"), "utf8").split("\n");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const start = lines.findIndex((line) => line.trim() === "- name: Pack satellite tarball");
const step = lines.slice(start, start + 1 + lines.slice(start + 1).findIndex((line) => /^ {12}- /.test(line)));
const runAt = step.findIndex((line) => line.trim() === "run: |");
const script = step
	.slice(runAt + 1)
	.map((line) => line.slice(18))
	.join("\n");
const settings = Object.fromEntries(
	step.slice(0, runAt).flatMap((line) => [...line.matchAll(/^ {18}(\w+): "(.*)"$/g)].map((m) => [m[1], m[2]]))
);

ok("the step was found", start > 0 && script.includes("npm pack"));
ok("scripts are off for pnpm too", settings.pnpm_config_ignore_scripts === "true");
ok("no YARN_ variable is set, which Yarn Berry would refuse", !Object.keys(settings).some((name) => /^yarn_/i.test(name)));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "satellite-pack-"));
try {
	const satellite = path.join(root, "artifact", "dist-packages", "types");
	fs.mkdirSync(satellite, { recursive: true });
	fs.writeFileSync(
		path.join(satellite, "package.json"),
		JSON.stringify({
			name: "satellite",
			version: "1.2.3",
			scripts: { prepack: "node -e \"fs.writeFileSync('added-by-prepack.txt','x')\"" }
		})
	);
	fs.writeFileSync(path.join(satellite, "index.js"), "");
	const output = path.join(root, "output");
	fs.writeFileSync(output, "");
	const pack = (env) =>
		spawnSync("bash", ["-c", script], {
			cwd: root,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				HOME: root,
				RUNNER_TEMP: root,
				GITHUB_OUTPUT: output,
				SAT_DIR: "dist-packages/types",
				PM: "npm",
				...settings,
				...env
			}
		});
	const result = pack({});
	const tarball = fs.readFileSync(output, "utf8").match(/^tarball=(.+)$/m)?.[1] ?? "";
	ok("the satellite is packed", result.status === 0 && path.basename(tarball) === "satellite-1.2.3.tgz", result.stdout + result.stderr);
	const files = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" }).stdout.trim().split("\n").sort();
	ok("without running its prepack", files.join() === "package/index.js,package/package.json", files.join());

	// Yarn, stubbed: it records how it was called and writes a tarball.
	const bin = path.join(root, "bin");
	const calls = path.join(root, "calls");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "corepack"), "#!/bin/bash\n", { mode: 0o755 });
	fs.writeFileSync(
		path.join(bin, "yarn"),
		'#!/bin/bash\nif [ "$1" = --version ]; then [ -n "$YARN_IS" ] || exit 1; echo "$YARN_IS"; exit 0; fi\necho "$*" >> "$CALLS"\n[ "$FAIL" = 1 ] && exit 1\ntouch packed.tgz\n',
		{ mode: 0o755 }
	);
	const yarn = (version, fail = "") => {
		fs.writeFileSync(calls, "");
		const run = pack({ PM: "yarn", PATH: `${bin}:${process.env.PATH}`, YARN_IS: version, CALLS: calls, FAIL: fail });
		return { status: run.status, call: fs.readFileSync(calls, "utf8").trim(), log: run.stdout + run.stderr };
	};
	const classic = yarn("1.22.22");
	ok("Yarn classic packs without scripts", classic.status === 0 && classic.call === "pack --ignore-scripts", classic.call + classic.log);
	const berry = yarn("4.9.2");
	ok("Yarn Berry gets no flag, which it would refuse", berry.status === 0 && berry.call === "pack", berry.call + berry.log);
	const unknown = yarn("");
	ok("nothing is packed when the Yarn version can't be read", unknown.status !== 0 && unknown.call === "", unknown.call + unknown.log);
	ok("a failed yarn pack fails the step", yarn("1.22.22", "1").status !== 0 && yarn("4.9.2", "1").status !== 0);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("satellite-pack: all checks passed");
