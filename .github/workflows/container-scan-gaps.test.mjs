// @Project: @cldmv/.github
// @Filename: /.github/workflows/container-scan-gaps.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview The container scan of workflow-docker-publish.yml (#781):
// all four scan, check and upload steps match their image number, a result is
// uploaded only after its check passed, and an index entry is left out of the
// scan only when it is annotated as an attestation and has the platform
// unknown/unknown.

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

// The steps are the 12-space `- name:` items. Comment lines are dropped.
const steps = workflow
	.split(/^(?= {12}- name: )/m)
	.slice(1)
	.map((chunk) =>
		chunk
			.split("\n")
			.filter((line) => !/^\s*#/.test(line))
			.join("\n")
			.trimEnd()
	);
const field = (step, key) => step?.match(new RegExp(`^ +${key}: (.*)$`, "m"))?.[1];
const script = (step) => {
	const body = step?.split(/^ {14}run: \|\n/m)[1] ?? "";
	return body
		.split("\n")
		.map((line) => line.slice(18))
		.join("\n");
};
const indexById = (id) => steps.findIndex((s) => field(s, "id") === id);

const SCAN_ON = "(inputs.enable_container_scan == true || inputs.enable_container_scan == 'true')";
const numbers = [1, 2, 3, 4];
const scans = numbers.map((n) => steps[indexById(`scan-${n}`)]);
const checks = numbers.map((n) => steps[indexById(`verify-${n}`)]);
const uploads = numbers.map((n) => steps.find((s) => s.startsWith(`            - name: Upload Trivy SARIF (image ${n})\n`)));

console.log("every image number:");
const ids = steps.map((s) => field(s, "id")).filter((id) => /^(scan|verify)-/.test(id ?? ""));
ok("four scans and four checks, no more", ids.join() === numbers.flatMap((n) => [`scan-${n}`, `verify-${n}`]).join(), ids.join());
ok("four uploads, no more", steps.filter((s) => s.includes("codeql-action/upload-sarif@")).length === 4 && uploads.every(Boolean));

// The script with its own number taken out, so the four can be compared.
const unnumbered = (step, n) => script(step).replaceAll(`Scan ${n} `, "Scan N ");
for (const n of numbers) {
	const [scan, check, upload] = [scans[n - 1], checks[n - 1], uploads[n - 1]];
	console.log(`\nimage ${n}:`);
	ok(
		"scan, check and upload are there, in that order",
		indexById(`scan-${n}`) >= 0 &&
			indexById(`verify-${n}`) === indexById(`scan-${n}`) + 1 &&
			steps.indexOf(upload) === indexById(`verify-${n}`) + 1
	);
	ok(`the scan reads view ${n}`, field(scan, "input") === `\${{ runner.temp }}/image-oci-scan-${n}`, field(scan, "input"));
	ok(
		`the scan writes trivy-${n}.sarif`,
		field(scan, "output") === `\${{ inputs.scan_sarif_upload && 'trivy-${n}.sarif' || '' }}`,
		field(scan, "output")
	);
	ok(`the scan runs for ${n} or more images`, field(scan, "if")?.includes(`steps.platforms.outputs.count >= ${n}`), field(scan, "if"));
	ok(
		"the check runs the same script as the first",
		script(check).includes(`Scan ${n} read image`) && unnumbered(check, n) === unnumbered(checks[0], 1)
	);
	ok(
		`the check's if: follows scan ${n}`,
		field(check, "if") === `\${{ !cancelled() && ${SCAN_ON} && steps.scan-${n}.conclusion != 'skipped' }}`,
		field(check, "if")
	);
	ok(`the check reads view ${n}`, field(check, "SCAN_DIR") === `\${{ runner.temp }}/image-oci-scan-${n}`, field(check, "SCAN_DIR"));
	ok(`the check expects image ${n}`, field(check, "EXPECTED") === `\${{ steps.platforms.outputs.config_${n} }}`, field(check, "EXPECTED"));
	ok(
		`the check reads trivy-${n}.sarif`,
		field(check, "SARIF") === `\${{ inputs.scan_sarif_upload && 'trivy-${n}.sarif' || '' }}`,
		field(check, "SARIF")
	);
	ok(
		"nothing here may fail without failing the job",
		[scan, check, upload].every((s) => s && !s.includes("continue-on-error"))
	);
	ok(
		`the upload sends trivy-${n}.sarif under image ${n}'s category`,
		field(upload, "sarif_file") === `trivy-${n}.sarif` &&
			field(upload, "category") ===
				`\${{ steps.platforms.outputs.count == 1 && inputs.scan_sarif_category || steps.platforms.outputs.category_${n} }}`
	);
	ok(
		`the upload's if: names scan ${n} and check ${n}`,
		field(upload, "if") ===
			`${SCAN_ON} && inputs.scan_sarif_upload && always() && steps.scan-${n}.conclusion != 'skipped' && steps.verify-${n}.outcome == 'success'`,
		field(upload, "if")
	);

	// Evaluate the upload's `if:` for the ways a scan and its check can end.
	const uploadRuns = ({ scanned, checked, sarif = true }) => {
		const expression = (field(upload, "if") ?? "false")
			.replaceAll("inputs.enable_container_scan", "true")
			.replaceAll("inputs.scan_sarif_upload", String(sarif))
			.replaceAll("always()", "true")
			.replace(/steps\.scan-\d\.conclusion/g, `'${scanned}'`)
			.replace(/steps\.verify-\d\.outcome/g, `'${checked}'`);
		return new Function(`return Boolean(${expression});`)();
	};
	ok("uploaded after a clean scan", uploadRuns({ scanned: "success", checked: "success" }));
	ok("uploaded after a scan that failed on findings", uploadRuns({ scanned: "failure", checked: "success" }));
	ok("not uploaded after a failed check", !uploadRuns({ scanned: "success", checked: "failure" }));
	ok("not uploaded when the scan and the check failed", !uploadRuns({ scanned: "failure", checked: "failure" }));
	ok("not uploaded when the check didn't run", !uploadRuns({ scanned: "success", checked: "skipped" }));
	ok("not uploaded when the scan didn't run", !uploadRuns({ scanned: "skipped", checked: "skipped" }));
	ok("not uploaded with SARIF off", !uploadRuns({ scanned: "success", checked: "success", sarif: false }));
}

// ── which index entries are left out of the scan ──
console.log("\nattestation entries:");
const list = script(steps[indexById("platforms")]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "container-scan-gaps-"));
try {
	const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
	const INDEX = "application/vnd.oci.image.index.v1+json";
	const annotations = { "vnd.docker.reference.type": "attestation-manifest" };
	const unknown = { os: "unknown", architecture: "unknown" };
	const amd = { os: "linux", architecture: "amd64" };
	const arm = { os: "linux", architecture: "arm64" };
	let runs = 0;
	// One real amd64 image plus one more entry with the given fields.
	const listWith = (extra) => {
		const dir = path.join(root, `layout-${++runs}`);
		fs.mkdirSync(path.join(dir, "blobs", "sha256"), { recursive: true });
		const writeBlob = (data) => {
			const buf = Buffer.from(JSON.stringify(data));
			const hex = createHash("sha256").update(buf).digest("hex");
			fs.writeFileSync(path.join(dir, "blobs", "sha256", hex), buf);
			return { digest: `sha256:${hex}`, size: buf.length };
		};
		const image = (name) => ({ ...writeBlob({ config: writeBlob({ name }), layers: [] }), mediaType: MANIFEST });
		const manifests = [
			{ ...image("first"), platform: amd },
			{ ...image("second"), ...extra }
		];
		const top = { ...writeBlob({ schemaVersion: 2, mediaType: INDEX, manifests }), mediaType: INDEX };
		fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [top] }));
		const out = path.join(dir, "github-output");
		fs.writeFileSync(out, "");
		const result = spawnSync("bash", ["-c", list], {
			encoding: "utf8",
			env: { PATH: process.env.PATH, OCI_DIR: dir, SCAN_DIR: path.join(dir, "scan"), SARIF_CATEGORY: "trivy", GITHUB_OUTPUT: out }
		});
		return {
			status: result.status,
			output: result.stdout + result.stderr,
			written: fs.readFileSync(out, "utf8"),
			second: manifests[1].digest
		};
	};
	const skipped = (r) => r.status === 0 && /^count=1$/m.test(r.written) && !r.written.includes(r.second);
	const refused = (r) => r.status !== 0 && r.output.includes("has no usable platform") && !/^count=/m.test(r.written);

	const real = listWith({ annotations, platform: unknown });
	ok("annotated and unknown/unknown: left out", skipped(real), real.output);
	const platformed = listWith({ annotations, platform: arm });
	ok(
		"annotated with a real platform: scanned",
		platformed.status === 0 && /^count=2$/m.test(platformed.written) && platformed.written.includes(`digest_2=${platformed.second}`),
		platformed.output
	);
	for (const [label, extra] of [
		["unknown/unknown with no annotation", { platform: unknown }],
		["annotated with no platform", { annotations }],
		["annotated with only the os unknown", { annotations, platform: { os: "unknown", architecture: "arm64" } }],
		["annotated with only the architecture unknown", { annotations, platform: { os: "linux", architecture: "unknown" } }]
	]) {
		const r = listWith(extra);
		ok(`${label}: the job fails`, refused(r), r.output);
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("container-scan-gaps: all checks passed");
