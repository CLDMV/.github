// @Project: @cldmv/.github
// @Filename: /.github/workflows/crane-install.test.mjs
// @Date: 2026-12-22
// @Author: Shinrai
// @Last modified: 2026-12-22
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview workflow-docker-publish.yml installs a fixed crane release and
// checks its sha256 before running it. This runs the step's own script against
// a stubbed `curl`: a matching download installs, anything else stops the job
// before the binary runs or reaches the PATH.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workflow = fs.readFileSync(path.join(here, "workflow-docker-publish.yml"), "utf8");

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const lines = workflow.split("\n");
const start = lines.findIndex((line) => line.trim() === "- name: Install crane");
const length = lines.slice(start + 1).findIndex((line) => /^ {12}- /.test(line));
const step = start < 0 ? [] : lines.slice(start, start + 1 + length);
const runAt = step.findIndex((line) => line.trim() === "run: |");
const body = step.slice(runAt + 1);
const end = body.findIndex((line) => line.trim() !== "" && !line.startsWith(" ".repeat(18)));
const script = (end < 0 ? body : body.slice(0, end)).map((line) => line.slice(18)).join("\n");
const envValue = (key) => step.find((line) => line.trim().startsWith(`${key}: `))?.split(": ")[1];

console.log("the step:");
ok("exists with a script", start >= 0 && runAt > 0 && script.includes("sha256sum -c"));
ok("uses a fixed version", /^v\d+\.\d+\.\d+$/.test(envValue("CRANE_VERSION") ?? ""));
for (const key of ["CRANE_SHA256_X86_64", "CRANE_SHA256_ARM64"]) {
	ok(`${key} is a sha256`, /^[0-9a-f]{64}$/.test(envValue(key) ?? ""));
}
ok("imjasonh/setup-crane is gone", !/uses:\s*imjasonh\/setup-crane/.test(workflow));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "crane-install-"));
try {
	// A tarball holding a `crane` that records the arguments it's run with.
	const marker = path.join(root, "crane-ran");
	fs.writeFileSync(path.join(root, "crane"), `#!/bin/bash\necho "$*" >> "${marker}"\n`, { mode: 0o755 });
	const tarball = path.join(root, "download.tar.gz");
	spawnSync("tar", ["-czf", tarball, "-C", root, "crane"]);
	const goodSum = createHash("sha256").update(fs.readFileSync(tarball)).digest("hex");

	const bin = path.join(root, "stubs");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, "curl"),
		`#!/bin/bash\n[ -n "$CURL_FAIL" ] && exit 22\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out="$2"; shift; done\necho "$1" > "${root}/url"\ncp "${tarball}" "$out"\n`,
		{ mode: 0o755 }
	);
	fs.writeFileSync(path.join(bin, "uname"), `#!/bin/bash\n[ "$1" = -s ] && echo "$FAKE_OS" || echo "$FAKE_ARCH"\n`, { mode: 0o755 });

	const run = (env) => {
		fs.rmSync(marker, { force: true });
		fs.rmSync(path.join(root, "url"), { force: true });
		const githubPath = path.join(root, "github-path");
		fs.writeFileSync(githubPath, "");
		const result = spawnSync("bash", ["-c", script], {
			encoding: "utf8",
			env: {
				PATH: `${bin}:${process.env.PATH}`,
				RUNNER_TEMP: root,
				GITHUB_PATH: githubPath,
				CRANE_VERSION: "v1.2.3",
				CRANE_SHA256_X86_64: "0".repeat(64),
				CRANE_SHA256_ARM64: "0".repeat(64),
				FAKE_OS: "Linux",
				FAKE_ARCH: "x86_64",
				...env
			}
		});
		return {
			status: result.status,
			output: result.stdout + result.stderr,
			ran: fs.existsSync(marker),
			commands: fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "",
			url: fs.existsSync(path.join(root, "url")) ? fs.readFileSync(path.join(root, "url"), "utf8").trim() : "",
			added: fs.readFileSync(githubPath, "utf8").trim()
		};
	};
	const stopped = (r) => r.status !== 0 && !r.ran && r.added === "";

	console.log("\nrunning it:");
	const x64 = run({ CRANE_SHA256_X86_64: goodSum });
	ok("a matching x86_64 download installs", x64.status === 0 && x64.ran && fs.existsSync(path.join(x64.added, "crane")), x64.output);
	ok("it only asks crane for its version, so the job's registry login stays", x64.commands === "version", x64.commands);
	ok("from the fixed version's URL", x64.url.endsWith("/releases/download/v1.2.3/go-containerregistry_Linux_x86_64.tar.gz"), x64.url);

	const arm = run({ FAKE_ARCH: "aarch64", CRANE_SHA256_ARM64: goodSum });
	ok("a matching arm64 download installs", arm.status === 0 && arm.ran && arm.url.endsWith("_Linux_arm64.tar.gz"), arm.output);

	const mismatch = run({});
	ok("a different download stops the job before crane runs", stopped(mismatch), mismatch.output);
	ok("and says why", mismatch.output.includes("::error::crane v1.2.3 (x86_64) doesn't match its expected sha256."), mismatch.output);
	ok("the other architecture's sum doesn't count", stopped(run({ CRANE_SHA256_ARM64: goodSum })));
	ok("a failed download stops the job", stopped(run({ CURL_FAIL: "1", CRANE_SHA256_X86_64: goodSum })));

	const other = run({ FAKE_ARCH: "riscv64", CRANE_SHA256_X86_64: goodSum });
	ok("an architecture without a sum stops before downloading", stopped(other) && other.url === "", other.output);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("crane-install: all checks passed");
