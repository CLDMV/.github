// @Project: @cldmv/.github
// @Filename: /.github/workflows/container-scan-layout.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview With `enable_container_scan: true`, workflow-docker-publish.yml
// builds an OCI layout directory, scans that directory with Trivy (once per
// platform) and pushes it with crane. The build export, every scan input and
// the push source must name the same directory, nothing may push when a scan
// fails, and every tag must reach the registry. This reads the real workflow
// and runs the platform-listing and push scripts against stubs and layouts.
// The scan-off path is checked field by field so it stays as it was.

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

// ── a small reader for this file's step layout (12-space `- name:` items) ──
const stepsAt = workflow.split("\n").findIndex((line) => line === "        steps:");
const allSteps = [];
for (const line of workflow.split("\n").slice(stepsAt + 1)) {
	if (/^ {12}- name: /.test(line)) allSteps.push({ lines: [line] });
	else if (allSteps.length > 0) allSteps.at(-1).lines.push(line);
}
const parse = ({ lines }) => {
	const step = { name: lines[0].replace(/^ {12}- name: /, ""), env: {}, with: {}, text: lines.join("\n") };
	let map = null;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		if (/^\s*#/.test(line) || line.trim() === "") continue;
		let m = line.match(/^ {14}(\w[\w-]*):\s*(.*)$/);
		if (m) {
			map = m[1] === "env" || m[1] === "with" ? step[m[1]] : null;
			if (m[2] === "|") {
				const body = [];
				for (i++; i < lines.length && (lines[i] === "" || lines[i].startsWith(" ".repeat(18))); i++) body.push(lines[i].slice(18));
				i--;
				step[m[1]] = body.join("\n");
			} else if (!map) {
				step[m[1]] = m[2];
			}
			continue;
		}
		m = line.match(/^ {18}([\w-]+):\s*(.*)$/);
		if (m && map) map[m[1]] = m[2];
	}
	return step;
};
const steps = allSteps.map(parse);
const byName = (name) => steps.find((s) => s.name === name);
const byId = (id) => steps.find((s) => s.id === id);
const indexOf = (step) => steps.indexOf(step);

const SCAN_ON = "(inputs.enable_container_scan == true || inputs.enable_container_scan == 'true')";
const DIR = "${{ runner.temp }}/image-oci";

const buildx = byName("Set up Docker Buildx");
const build = byName("Build Docker image to an OCI layout directory");
const list = byId("platforms");
const scans = steps.filter((s) => /^scan-\d+$/.test(s.id ?? ""));
const uploads = steps.filter((s) => s.name.startsWith("Upload Trivy SARIF"));
const install = byName("Install crane");
const push = byId("push-prescan");
const verifies = steps.filter((s) => /^verify-\d+$/.test(s.id ?? ""));
const SCAN_DIR = "${{ runner.temp }}/image-oci-scan";

console.log("the scan path's steps:");
ok(
	"buildx, build, platform list, scans, crane install and push all exist",
	[buildx, build, list, install, push].every(Boolean) && scans.length > 0
);
ok(
	"they come in order: buildx, build, list, scans, install, push",
	[buildx, build, list, ...scans, install, push].every((s, i, a) => i === 0 || indexOf(s) > indexOf(a[i - 1]))
);
ok(
	"every one of them runs only with the scan on",
	[buildx, build, list, ...scans, ...uploads, install, push].every((s) => s.if?.includes(SCAN_ON))
);
ok("buildx is pinned to a full commit sha", /^docker\/setup-buildx-action@[0-9a-f]{40} # v\d+$/.test(buildx?.uses ?? ""), buildx?.uses);

console.log("\none directory for build, scan and push:");
ok("the build exports an OCI layout directory (tar=false)", build?.with.outputs === `type=oci,tar=false,dest=${DIR}`, build?.with.outputs);
ok("the build sets no tags, so the layout has one entry", !("tags" in (build?.with ?? {})) && build?.with.push === "false");
ok("the build keeps the metadata labels", build?.with.labels === "${{ steps.meta.outputs.labels }}");
ok("the layout step reads that directory and makes its views next to it", list?.env.OCI_DIR === DIR && list?.env.SCAN_DIR === SCAN_DIR);
ok(
	"scan N reads view N, never the layout itself",
	scans.length > 0 && scans.every((s, i) => s.with.input === `${SCAN_DIR}-${i + 1}`),
	scans.map((s) => s.with.input).join(" ")
);
ok(
	"the check after scan N reads view N and the expected config of image N",
	verifies.length === scans.length &&
		verifies.every(
			(v, i) =>
				v.env.SCAN_DIR === `${SCAN_DIR}-${i + 1}` &&
				v.env.EXPECTED === `\${{ steps.platforms.outputs.config_${i + 1} }}` &&
				v.if.includes(`steps.scan-${i + 1}.conclusion != 'skipped'`)
		)
);
ok("the push reads that directory", push?.env.OCI_DIR === DIR && /crane push "\$OCI_DIR" /.test(push?.run ?? ""));
ok("no tar file is left anywhere", !workflow.includes("/tmp/image.tar") && !/type=oci,dest=/.test(workflow));

ok(
	"no `if:` starts with a bare `!` (YAML reads it as a tag)",
	steps.every((s) => !s.if?.startsWith("!")),
	steps
		.filter((s) => s.if?.startsWith("!"))
		.map((s) => s.name)
		.join(", ")
);

console.log("\nthe gate:");
ok(
	"a scan failure stops the push (no status function on the push)",
	push && !/always\(\)|failure\(\)|cancelled\(\)|success\(\)/.test(push.if ?? ""),
	push?.if
);
ok(
	"no scan or upload can fail without failing the job",
	[...scans, ...uploads].every((s) => !("continue-on-error" in s) && !s.text.includes("continue-on-error"))
);
const resolveMax = Number(list?.run.match(/^max=(\d+)$/m)?.[1]);
ok("there is a scan step for every platform the list allows", scans.length === resolveMax, `${scans.length} scans, max ${resolveMax}`);
ok(
	"scan N runs only when the image has N platforms",
	scans.every((s, i) => s.if.includes(`steps.platforms.outputs.count >= ${i + 1}`))
);
ok(
	"no scan relies on TRIVY_PLATFORM, which Trivy ignores for a layout",
	!workflow.split("\n").some((l) => !l.trim().startsWith("#") && l.includes("TRIVY_PLATFORM"))
);
const gate = (name, key, want) =>
	ok(`${name} on every scan`, scans.length > 0 && scans.every((s) => s.with[key] === want), scans.map((s) => s.with[key]).join(" | "));
gate("the exit code follows scan_fail_on_severity", "exit-code", "${{ inputs.scan_fail_on_severity && '1' || '0' }}");
gate("the severity is the caller's", "severity", "${{ inputs.scan_severity }}");
gate("ignore-unfixed is the caller's", "ignore-unfixed", "${{ inputs.scan_ignore_unfixed }}");
gate("the format follows scan_sarif_upload", "format", "${{ inputs.scan_sarif_upload && 'sarif' || 'table' }}");
ok(
	"every upload has its own category (image N's, or the caller's for one image)",
	uploads.length === scans.length &&
		new Set(uploads.map((u) => u.with.category)).size === uploads.length &&
		uploads.every((u, i) => u.with.category.includes(`steps.platforms.outputs.category_${i + 1}`))
);
ok(
	"the job can write to the Security tab and the registry",
	/^ {8}permissions:\n {12}contents: read\n {12}packages: write\n(?: {12}#.*\n)+ {12}security-events: write$/m.test(workflow)
);
ok("buildx uses the docker-container driver, which the OCI exporter needs", buildx?.with.driver === "docker-container");
ok(
	"every script in the scan path stops on the first error",
	[list, ...verifies, push, install].every((st) => /^set -euo pipefail$/m.test(st?.run ?? "")),
	[list, ...verifies, push, install]
		.filter((st) => !/^set -euo pipefail$/m.test(st?.run ?? ""))
		.map((st) => st?.name)
		.join(", ")
);
ok(
	"later scans still run after an earlier finding, but not after a failed build",
	scans.slice(1).every((s) => s.if.includes("!cancelled()") && s.if.includes("steps.platforms.outcome == 'success'")) &&
		!scans[0].if.includes("cancelled")
);
ok(
	"each scan has an upload, per platform file",
	uploads.length === scans.length &&
		uploads.every((u, i) => u.with.sarif_file === `trivy-${i + 1}.sarif` && scans[i].with.output.includes(`trivy-${i + 1}.sarif`))
);
ok(
	"an upload follows a scan that ran, and still runs after its failure",
	uploads.every((u, i) => u.if.includes("always()") && u.if.includes(`steps.scan-${i + 1}.conclusion != 'skipped'`))
);
ok(
	"one platform keeps the caller's SARIF category",
	uploads[0]?.with.category.includes("steps.platforms.outputs.count == 1 && inputs.scan_sarif_category")
);

// ── the scan-off path, as it was ──
console.log("\nthe scan-off path:");
const off = byId("build");
ok(
	"one build-and-push step, same fields as before",
	off?.name === "Build and push Docker image" &&
		off.if === "inputs.enable_container_scan == false" &&
		off.uses === "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7"
);
ok(
	"with the same inputs",
	JSON.stringify(off?.with) ===
		JSON.stringify({
			context: "${{ inputs.docker_context }}",
			file: "${{ inputs.dockerfile }}",
			push: "true",
			platforms: "${{ inputs.platforms }}",
			tags: "${{ steps.meta.outputs.tags }}",
			labels: "${{ steps.meta.outputs.labels }}"
		}),
	JSON.stringify(off?.with)
);
ok("no buildx step runs for it", buildx?.if === SCAN_ON);
ok(
	"the job's digest output is still the build's, else the crane push's",
	/^ {12}digest: \$\{\{ steps\.build\.outputs\.digest \|\| steps\.push-prescan\.outputs\.digest \}\}$/m.test(workflow)
);
const summary = byName("Summary");
ok("the summary reads the same digest", summary?.with.digest === "${{ steps.build.outputs.digest || steps.push-prescan.outputs.digest }}");

// ── running the scripts ──
const root = fs.mkdtempSync(path.join(os.tmpdir(), "container-scan-layout-"));
try {
	const sha = (buf) => createHash("sha256").update(buf).digest("hex");
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);

	// Layouts shaped like buildx's: one entry in index.json.
	const writeBlob = (dir, data) => {
		const buf = Buffer.from(typeof data === "string" ? data : JSON.stringify(data));
		const hex = sha(buf);
		fs.mkdirSync(path.join(dir, "blobs", "sha256"), { recursive: true });
		fs.writeFileSync(path.join(dir, "blobs", "sha256", hex), buf);
		return { digest: `sha256:${hex}`, size: buf.length };
	};
	const image = (dir, platform) => {
		const config = writeBlob(dir, { ...platform });
		return writeBlob(dir, {
			schemaVersion: 2,
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			config: { ...config, mediaType: "application/vnd.oci.image.config.v1+json" },
			layers: []
		});
	};
	const layout = (name, kind, platforms = []) => {
		const dir = path.join(root, name);
		fs.mkdirSync(dir, { recursive: true });
		let top;
		if (kind === "image") {
			top = { ...image(dir, platforms[0]), mediaType: "application/vnd.oci.image.manifest.v1+json" };
		} else {
			const manifests = platforms.map((p) => ({
				...image(dir, p),
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				platform: { os: p.os, architecture: p.architecture, ...(p.variant ? { variant: p.variant } : {}) }
			}));
			// buildx adds attestation manifests, which are not images.
			if (kind === "index+attestations") {
				for (const m of [...manifests]) {
					manifests.push({
						...m,
						platform: { os: "unknown", architecture: "unknown" },
						annotations: { "vnd.docker.reference.type": "attestation-manifest", "vnd.docker.reference.digest": m.digest }
					});
				}
			}
			top = {
				...writeBlob(dir, { schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests }),
				mediaType: "application/vnd.oci.image.index.v1+json"
			};
		}
		fs.writeFileSync(
			path.join(dir, "index.json"),
			JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [top] })
		);
		return dir;
	};
	const amd = { os: "linux", architecture: "amd64" };
	const arm = { os: "linux", architecture: "arm64" };
	const armv7 = { os: "linux", architecture: "arm", variant: "v7" };

	const readOutputs = (file) =>
		Object.fromEntries(
			fs
				.readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => l.split(/=(.*)/s).slice(0, 2))
		);
	let runs = 0;
	const listPlatforms = (dir) => {
		const out = path.join(root, `github-output-${runs}`);
		const scanDir = path.join(root, `views-${runs++}`, "scan");
		fs.writeFileSync(out, "");
		const result = spawnSync("bash", ["-c", list.run], {
			encoding: "utf8",
			env: { PATH: process.env.PATH, OCI_DIR: dir, SCAN_DIR: scanDir, SARIF_CATEGORY: "trivy", GITHUB_OUTPUT: out }
		});
		const outputs = readOutputs(out);
		// What each scan would be pointed at: its view's one entry, and where its blobs come from.
		const views = [];
		for (let i = 1; i <= Number(outputs.count ?? 0); i++) {
			const view = `${scanDir}-${i}`;
			const index = JSON.parse(fs.readFileSync(path.join(view, "index.json"), "utf8"));
			views.push({
				entries: index.manifests.map((m) => m.digest),
				blobs: fs.realpathSync(path.join(view, "blobs")),
				layoutFile: fs.readFileSync(path.join(view, "oci-layout"), "utf8").trim()
			});
		}
		return { status: result.status, output: result.stdout + result.stderr, outputs, views };
	};
	// A copy of a layout with its nested index edited.
	const edit = (src, name, change) => {
		const dir = path.join(root, name);
		fs.cpSync(src, dir, { recursive: true });
		const top = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
		const nested = JSON.parse(fs.readFileSync(path.join(dir, "blobs/sha256", top.manifests[0].digest.slice(7)), "utf8"));
		change(nested);
		top.manifests[0] = { ...top.manifests[0], ...writeBlob(dir, nested) };
		fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify(top));
		return dir;
	};
	const nestedOf = (dir) => {
		const top = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
		return JSON.parse(fs.readFileSync(path.join(dir, "blobs/sha256", top.manifests[0].digest.slice(7)), "utf8"));
	};

	console.log("\nthe layout views:");
	const oneDir = layout("one", "image", [amd]);
	const one = listPlatforms(oneDir);
	ok("a single image: one view", one.status === 0 && one.outputs.count === "1" && one.outputs.platform_1 === "linux/amd64", one.output);
	ok(
		"naming the image's manifest",
		one.views[0].entries.join() === JSON.parse(fs.readFileSync(path.join(oneDir, "index.json"), "utf8")).manifests[0].digest
	);
	const twoDir = layout("two", "index", [arm, amd]);
	const two = listPlatforms(twoDir);
	ok(
		"two platforms: one view each, in index order",
		two.status === 0 && two.outputs.count === "2" && two.outputs.platform_1 === "linux/arm64" && two.outputs.platform_2 === "linux/amd64",
		two.output
	);
	const pushedImages = nestedOf(twoDir).manifests.map((m) => m.digest);
	ok(
		"each view holds exactly one entry, and they are different manifests",
		two.views.every((v) => v.entries.length === 1) && new Set(two.views.map((v) => v.entries[0])).size === 2
	);
	ok(
		"together the views cover every image in the index that gets pushed",
		[...two.views.map((v) => v.entries[0])].sort().join() === [...pushedImages].sort().join()
	);
	ok(
		"each view's blobs are the real layout's, and its config is the one expected",
		two.views.every((v) => v.blobs === fs.realpathSync(path.join(twoDir, "blobs")) && v.layoutFile.includes("imageLayoutVersion")) &&
			[1, 2].every((i) => {
				const manifest = JSON.parse(fs.readFileSync(path.join(twoDir, "blobs/sha256", two.outputs[`digest_${i}`].slice(7)), "utf8"));
				return manifest.config.digest === two.outputs[`config_${i}`] && two.views[i - 1].entries[0] === two.outputs[`digest_${i}`];
			})
	);
	ok(
		"each gets its own SARIF category",
		two.outputs.category_1 === "trivy-linux-arm64" && two.outputs.category_2 === "trivy-linux-amd64",
		JSON.stringify(two.outputs)
	);
	const attDir = layout("att", "index+attestations", [amd, arm]);
	const att = listPlatforms(attDir);
	const imagesOnly = nestedOf(attDir)
		.manifests.filter((m) => !m.annotations)
		.map((m) => m.digest);
	ok(
		"attestation manifests get no view, and every real image does",
		att.status === 0 &&
			att.outputs.count === "2" &&
			!JSON.stringify(att.outputs).includes("unknown") &&
			att.views
				.map((v) => v.entries[0])
				.sort()
				.join() === imagesOnly.sort().join(),
		att.output
	);
	const variant = listPlatforms(layout("variant", "index", [armv7]));
	ok("a variant is part of the platform", variant.outputs.platform_1 === "linux/arm/v7", variant.output);
	const five = listPlatforms(
		layout("five", "index", [amd, arm, armv7, { os: "linux", architecture: "386" }, { os: "linux", architecture: "s390x" }])
	);
	ok(
		"more images than scan steps fails, saying so",
		five.status !== 0 && five.output.includes("::error::The image has more than 4 platforms"),
		five.output
	);
	const four = listPlatforms(layout("four", "index", [amd, arm, armv7, { os: "linux", architecture: "386" }]));
	ok("exactly as many as scan steps is fine", four.status === 0 && four.outputs.count === "4", four.output);

	console.log("\nthe layout step fails closed:");
	const failsWith = (r, text) => r.status !== 0 && r.output.includes(text) && !r.outputs.count;
	const empty = path.join(root, "empty");
	fs.mkdirSync(empty);
	fs.writeFileSync(path.join(empty, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [] }));
	ok("a layout with no entry fails", failsWith(listPlatforms(empty), "Expected one image or index"));
	const twoEntries = edit(twoDir, "two-entries", () => {});
	const topIndex = JSON.parse(fs.readFileSync(path.join(twoEntries, "index.json"), "utf8"));
	fs.writeFileSync(
		path.join(twoEntries, "index.json"),
		JSON.stringify({ ...topIndex, manifests: [topIndex.manifests[0], topIndex.manifests[0]] })
	);
	ok(
		"a layout with two entries fails (crane push would need --index)",
		failsWith(listPlatforms(twoEntries), "Expected one image or index")
	);
	ok(
		"an image with no platform fails",
		failsWith(
			listPlatforms(
				edit(twoDir, "noplatform", (n) => {
					delete n.manifests[1].platform;
				})
			),
			"has no usable platform"
		)
	);
	ok(
		"so does one with an unknown platform",
		failsWith(
			listPlatforms(
				edit(twoDir, "unknown", (n) => {
					n.manifests[1].platform = { os: "unknown", architecture: "unknown" };
				})
			),
			"has no usable platform"
		)
	);
	ok(
		"an unknown media type fails",
		failsWith(
			listPlatforms(
				edit(twoDir, "mediatype", (n) => {
					n.manifests[1].mediaType = "application/vnd.oci.image.index.v1+json";
				})
			),
			"which the scan can't read"
		)
	);
	ok(
		"two images for one platform fail, never merged",
		failsWith(
			listPlatforms(
				edit(twoDir, "dup", (n) => {
					n.manifests[1].platform = n.manifests[0].platform;
				})
			),
			"more than one entry for linux/arm64"
		)
	);
	ok(
		"a digest that isn't in the layout fails",
		failsWith(
			listPlatforms(
				edit(twoDir, "missing", (n) => {
					n.manifests[1].digest = `sha256:${"0".repeat(64)}`;
				})
			),
			"is not an image in the layout"
		)
	);
	const odd = layout("odd", "image", [amd]);
	const oddIndex = JSON.parse(fs.readFileSync(path.join(odd, "index.json"), "utf8"));
	oddIndex.manifests[0].mediaType = "application/x-something-else";
	fs.writeFileSync(path.join(odd, "index.json"), JSON.stringify(oddIndex));
	ok("an unknown top-level media type fails", failsWith(listPlatforms(odd), "media type 'application/x-something-else'"));

	// ── the check after each scan, against a trivy that reports what it's told ──
	console.log("\nthe check after a scan:");
	const verify = verifies[0];
	fs.writeFileSync(
		path.join(bin, "trivy"),
		`#!/bin/bash\necho "$*" >> "${path.join(root, "trivy.log")}"\n[ -n "$TRIVY_FAIL" ] && exit 1\necho '{"Metadata":{"ImageID":"'"$TRIVY_IMAGE_ID"'"}}'\n`,
		{ mode: 0o755 }
	);
	const sarif = path.join(root, "result.sarif");
	const runVerify = (env, sarifBody) => {
		fs.rmSync(path.join(root, "trivy.log"), { force: true });
		if (sarifBody !== undefined) fs.writeFileSync(sarif, JSON.stringify(sarifBody));
		const result = spawnSync("bash", ["-c", verify.run], {
			encoding: "utf8",
			env: { PATH: `${bin}:${process.env.PATH}`, SCAN_DIR: "/view", EXPECTED: "sha256:want", SARIF: "", ...env }
		});
		return {
			status: result.status,
			output: result.stdout + result.stderr,
			trivy: fs.existsSync(path.join(root, "trivy.log")) ? fs.readFileSync(path.join(root, "trivy.log"), "utf8") : ""
		};
	};
	const withId = (id) => ({ runs: [{ properties: { imageID: id } }] });
	const goodSarif = runVerify({ SARIF: sarif }, withId("sha256:want"));
	ok(
		"SARIF naming the expected image passes, without another Trivy run",
		goodSarif.status === 0 && goodSarif.trivy === "",
		goodSarif.output
	);
	const wrongSarif = runVerify({ SARIF: sarif }, withId("sha256:other"));
	ok(
		"SARIF naming another image fails, saying which",
		wrongSarif.status !== 0 && wrongSarif.output.includes("read image 'sha256:other', not the expected 'sha256:want'"),
		wrongSarif.output
	);
	ok("SARIF with no image id fails", runVerify({ SARIF: sarif }, { runs: [{}] }).status !== 0);
	ok("a missing SARIF file fails", runVerify({ SARIF: path.join(root, "nope.sarif") }).status !== 0);
	const goodMeta = runVerify({ TRIVY_IMAGE_ID: "sha256:want" });
	ok(
		"without SARIF, a metadata-only run on the view names the image",
		goodMeta.status === 0 && goodMeta.trivy.includes("image --input /view") && goodMeta.trivy.includes("--scanners"),
		goodMeta.output + goodMeta.trivy
	);
	ok("without SARIF, another image fails", runVerify({ TRIVY_IMAGE_ID: "sha256:other" }).status !== 0);
	ok("without SARIF, a failed Trivy run fails", runVerify({ TRIVY_FAIL: "1" }).status !== 0);
	ok("an empty image id fails", runVerify({ TRIVY_IMAGE_ID: "" }).status !== 0);

	// ── the push script, against a crane that records what it's asked ──
	const log = path.join(root, "crane.log");
	fs.writeFileSync(
		path.join(bin, "crane"),
		`#!/bin/bash
echo "$*" >> "${log}"
case "$1" in
  push) echo "pushed" ;;
  tag) ;;
  digest) if [ -n "$DIGEST_FOR" ] && [ "$2" = "$DIGEST_FOR" ]; then echo sha256:other; else echo sha256:${"a".repeat(64)}; fi ;;
esac
[ "$1" = "$CRANE_FAIL" ] && exit 1
exit 0
`,
		{ mode: 0o755 }
	);
	// The push script reads the digest from the layout's index.json before it pushes.
	const layoutDir = path.join(root, "layout");
	fs.mkdirSync(layoutDir);
	fs.writeFileSync(path.join(layoutDir, "index.json"), JSON.stringify({ manifests: [{ digest: `sha256:${"a".repeat(64)}` }] }));
	const runPush = (tags, env = {}) => {
		fs.rmSync(log, { force: true });
		const out = path.join(root, "push-output");
		fs.writeFileSync(out, "");
		const result = spawnSync("bash", ["-c", push.run], {
			encoding: "utf8",
			env: { PATH: `${bin}:${process.env.PATH}`, OCI_DIR: layoutDir, TAGS: tags, GITHUB_OUTPUT: out, ...env }
		});
		return {
			status: result.status,
			output: result.stdout + result.stderr,
			calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [],
			written: fs.readFileSync(out, "utf8")
		};
	};

	console.log("\npushing:");
	const tags = "ghcr.io/o/app:latest\nghcr.io/o/app:sha-abc1234\nghcr.io/o/app:1.2.3\n";
	const all = runPush(tags);
	ok("the first tag is pushed from the layout", all.status === 0 && all.calls[0] === `push ${layoutDir} ghcr.io/o/app:latest`, all.output);
	ok(
		"each other tag is added from the image@digest",
		all.calls.includes(`tag ghcr.io/o/app@sha256:${"a".repeat(64)} sha-abc1234`) &&
			all.calls.includes(`tag ghcr.io/o/app@sha256:${"a".repeat(64)} 1.2.3`),
		all.calls.join(" | ")
	);
	ok("only one push", all.calls.filter((c) => c.startsWith("push ")).length === 1);
	ok("the digest comes from the layout and is written as the output", all.written === `digest=sha256:${"a".repeat(64)}\n`, all.written);
	ok(
		"every tag's digest is read back",
		["latest", "sha-abc1234", "1.2.3"].every((t) => all.calls.includes(`digest ghcr.io/o/app:${t}`)),
		all.calls.join(" | ")
	);
	const single = runPush("ghcr.io/o/app:sha-abc1234\n");
	ok(
		"one tag: pushed, no tag command",
		single.status === 0 && single.calls[0].startsWith("push ") && !single.calls.some((c) => c.startsWith("tag "))
	);
	const none = runPush("\n");
	ok(
		"no tags fails before pushing",
		none.status !== 0 && none.calls.length === 0 && none.output.includes("::error::metadata-action produced no tags")
	);
	const mixed = runPush("ghcr.io/o/app:latest\nghcr.io/o/other:latest\n");
	ok("tags for two images fail before pushing", mixed.status !== 0 && mixed.calls.length === 0, mixed.output);
	const failed = runPush(tags, { CRANE_FAIL: "push" });
	ok(
		"a failed push stops the job and writes no digest",
		failed.status !== 0 && failed.written === "" && !failed.calls.some((c) => c.startsWith("tag "))
	);
	const failedTag = runPush(tags, { CRANE_FAIL: "tag" });
	ok(
		"a failed tag stops the job, after the pushed digest was written",
		failedTag.status !== 0 && failedTag.written === `digest=sha256:${"a".repeat(64)}\n`
	);
	const drift = runPush(tags, { DIGEST_FOR: "ghcr.io/o/app:1.2.3" });
	ok(
		"a tag that doesn't point at the pushed digest fails the job",
		drift.status !== 0 && drift.written === `digest=sha256:${"a".repeat(64)}\n` && drift.output.includes("does not point at"),
		drift.output
	);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("container-scan-layout: all checks passed");
