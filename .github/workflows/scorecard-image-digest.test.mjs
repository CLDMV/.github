// @Project: @cldmv/.github
// @Filename: /.github/workflows/scorecard-image-digest.test.mjs
// @Date: 2026-12-22
// @Author: Shinrai
// @Last modified: 2026-12-22
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview reusable-scorecard.yml checks the digest of the image that
// ossf/scorecard-action runs by tag before the Scorecard jobs start. This
// keeps the check's SHA and digest in step with the `uses:` pins, and runs the
// step's own script against a stubbed `curl`.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => fs.readFileSync(path.join(here, name), "utf8");
const publish = read("reusable-scorecard.yml");
const sarif = read("reusable-scorecard-sarif.yml");

// The digest each pinned action commit's image is expected to have. A bump
// changes this row, the check's two values and both `uses:` pins together.
const REVIEWED = {
	action: "4eaacf0543bb3f2c246792bd56e8cdeffafb205a",
	digest: "sha256:2dd6a6d60100f78ef24e14a47941d0087a524b4d3642041558239b1c6097c941"
};

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const job = (text, id) => {
	const lines = text.split("\n");
	const start = lines.indexOf(`    ${id}:`);
	if (start < 0) return [];
	const length = lines.slice(start + 1).findIndex((line) => /^ {4}\S/.test(line));
	return lines.slice(start, length < 0 ? undefined : start + 1 + length);
};
const image = job(publish, "image");
const envValue = (key) =>
	image
		.find((line) => line.trim().startsWith(`${key}: `))
		?.trim()
		.slice(key.length + 2)
		.split(" ")[0];
const pins = (text) => [...text.matchAll(/^\s*(?:- )?uses:\s*ossf\/scorecard-action@(\S+)/gm)].map((match) => match[1]);

console.log("pins:");
const hint = "update ACTION_SHA, EXPECTED_DIGEST, both uses: pins and REVIEWED together";
ok("the publish workflow pins the reviewed action", pins(publish).join() === REVIEWED.action, `${pins(publish)} — ${hint}`);
ok("the SARIF workflow pins the reviewed action", pins(sarif).join() === REVIEWED.action, `${pins(sarif)} — ${hint}`);
ok("the check reads the reviewed action", envValue("ACTION_SHA") === REVIEWED.action, `${envValue("ACTION_SHA")} — ${hint}`);
ok("the check expects the reviewed digest", envValue("EXPECTED_DIGEST") === REVIEWED.digest, `${envValue("EXPECTED_DIGEST")} — ${hint}`);

console.log("\nthe jobs:");
for (const id of ["analyze", "analyze-sarif"]) {
	const needs = job(publish, id).find((line) => line.trim().startsWith("needs:")) ?? "";
	ok(`${id} waits for the check`, /\bimage\b/.test(needs), needs);
	const condition = job(publish, id).find((line) => line.trim().startsWith("if:")) ?? "";
	ok(`${id} can't run after a failed check`, !/always\(\)|failure\(\)|cancelled\(\)/.test(condition), condition);
}
ok("a failed check can't be ignored", !image.some((line) => /^\s*(?:- )?continue-on-error:/.test(line)));
const stepLines = image.slice(image.indexOf("        steps:") + 1);
ok("the comparison always runs", stepLines.length > 0 && !stepLines.some((line) => /^ {12}(?:- | {2})if:/.test(line)));
ok("the check can't hang", image.includes("        timeout-minutes: 10") && image.some((line) => line.includes("--max-time ")));
const permsAt = image.indexOf("        permissions:");
ok(
	"the check gets contents: read only",
	permsAt > 0 && image[permsAt + 1] === "            contents: read" && image[permsAt + 2] === "        steps:",
	image.slice(permsAt, permsAt + 4).join("\n")
);

const runAt = image.findIndex((line) => line.trim() === "run: |");
const body = image.slice(runAt + 1);
const end = body.findIndex((line) => line.trim() !== "" && !line.startsWith(" ".repeat(18)));
const script = (end < 0 ? body : body.slice(0, end)).map((line) => line.slice(18)).join("\n");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "scorecard-image-"));
try {
	const manifest = '{"schemaVersion":2,"config":{}}';
	const digest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
	const sha = "a".repeat(40);
	const actionYaml = (ref) => `name: "x"\nruns:\n  using: "docker"\n  image: "docker://${ref}"\n`;

	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, "curl"),
		[
			"#!/bin/bash",
			'out=""; url=""',
			'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; https://*) url="$1" ;; esac; shift; done',
			`echo "$url" >> "${root}/urls"`,
			'case "$url" in',
			'  *raw.githubusercontent.com*) [ "$FAIL" = action ] && exit 22; body="$ACTION_YAML" ;;',
			'  *ghcr.io/token*) [ "$FAIL" = token ] && exit 22; body="$TOKEN_JSON" ;;',
			'  *ghcr.io/v2/*) [ "$FAIL" = manifest ] && exit 22; body="$MANIFEST" ;;',
			"  *) exit 99 ;;",
			"esac",
			'if [ -n "$out" ]; then printf %s "$body" > "$out"; else printf %s "$body"; fi',
			""
		].join("\n"),
		{ mode: 0o755 }
	);

	const run = (env) => {
		fs.rmSync(path.join(root, "urls"), { force: true });
		const result = spawnSync("bash", ["-c", script], {
			encoding: "utf8",
			env: {
				PATH: `${bin}:${process.env.PATH}`,
				TMPDIR: root,
				ACTION_SHA: sha,
				EXPECTED_DIGEST: digest,
				ACTION_YAML: actionYaml("ghcr.io/ossf/scorecard-action:v9.9.9"),
				TOKEN_JSON: '{"token":"t"}',
				MANIFEST: manifest,
				FAIL: "",
				...env
			}
		});
		const urls = path.join(root, "urls");
		return {
			passed: result.status === 0,
			output: result.stdout + result.stderr,
			urls: fs.existsSync(urls) ? fs.readFileSync(urls, "utf8") : ""
		};
	};

	const onlyAskedGitHub = (urls) => {
		const hosts = urls
			.split("\n")
			.filter(Boolean)
			.map((url) => new URL(url).hostname);
		return hosts.length > 0 && hosts.every((host) => host === "raw.githubusercontent.com");
	};

	console.log("\nrunning it:");
	const match = run({});
	ok("a matching digest passes", match.passed, match.output);
	ok("it reads action.yaml at the pinned commit", match.urls.includes(`/ossf/scorecard-action/${sha}/action.yaml`), match.urls);
	ok("and looks up the tag that file names", match.urls.includes("/v2/ossf/scorecard-action/manifests/v9.9.9"), match.urls);

	const moved = run({ MANIFEST: '{"schemaVersion":2,"config":{"moved":true}}' });
	ok("a different digest stops", !moved.passed && moved.output.includes("::error::"), moved.output);
	ok(
		"naming both digests and what to update",
		moved.output.includes(digest) &&
			/is now sha256:[0-9a-f]{64}/.test(moved.output) &&
			moved.output.includes("ACTION_SHA and EXPECTED_DIGEST"),
		moved.output
	);

	for (const step of ["action", "token", "manifest"]) {
		const failed = run({ FAIL: step });
		ok(`a failed ${step} request stops`, !failed.passed && failed.output.includes("::error::"), failed.output);
	}
	ok("a token reply without a token stops", !run({ TOKEN_JSON: "{}" }).passed);
	ok("an empty manifest stops", !run({ MANIFEST: "" }).passed);
	for (const [name, yaml] of [
		["no image line", "runs:\n  using: node24\n"],
		["an image from another registry", actionYaml("docker.io/ossf/scorecard-action:v9.9.9")],
		["two image lines", actionYaml("ghcr.io/ossf/scorecard-action:v9.9.9") + actionYaml("ghcr.io/ossf/other:v1")]
	]) {
		const odd = run({ ACTION_YAML: yaml });
		ok(`${name} stops before any lookup`, !odd.passed && odd.output.includes("::error::") && onlyAskedGitHub(odd.urls), odd.output);
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("scorecard-image-digest: all checks passed");
