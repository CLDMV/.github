// @Project: @cldmv/.github
// @Filename: /.github/workflows/image-push-digest.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview The crane push step of workflow-docker-publish.yml (#791)
// publishes the digest of the scanned layout and names the image by that
// digest from then on. This runs the real script against a crane stand-in that
// keeps a small registry (tags and digests) in files: the digest is read from
// the layout before the push, written right after it, confirmed without a tag,
// the other tags are added from `<image>@<digest>`, and then every tag is
// compared. A second run that moves `latest` between our push and our tagging
// must not change what we publish or fail a good publish, while a moved
// sha/version tag fails.

import { spawnSync } from "node:child_process";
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

// The push step's run script, dedented.
const lines = workflow.split("\n");
const at = lines.findIndex((l) => l.trim() === "id: push-prescan");
const runAt = lines.findIndex((l, i) => i > at && l.trim() === "run: |");
const body = [];
for (let i = runAt + 1; i < lines.length && (lines[i] === "" || lines[i].startsWith(" ".repeat(18))); i++) body.push(lines[i].slice(18));
const script = body.join("\n");
ok("the push step's script was found", at > 0 && runAt > at && script.includes("crane push"));

console.log("script text:");
ok(
	"no tag is added from a tag",
	!/crane tag "\$first"|crane tag "\$\{tags/.test(script) && /crane tag "\$\{image\}@\$\{digest\}"/.test(script)
);
ok("the digest is not read back from the first tag", !/digest="\$\(crane digest "\$first"\)"/.test(script));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "image-push-digest-"));
try {
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	// A registry in files: tags/<name> holds a tag's digest, digests lists what exists.
	// crane push sets the first tag to the layout's digest; PUSH_NOOP leaves the registry empty;
	// MOVE_AFTER_PUSH="name=digest" moves that tag right after this run wrote it (a second run).
	fs.writeFileSync(
		path.join(bin, "crane"),
		`#!/bin/bash
echo "$*" >> "$REG/calls"
[ "$1" = "$CRANE_FAIL" ] && exit 1
tagname() { echo "\${1##*:}"; }
# A second run moves a tag right after this run wrote it: MOVE_AFTER_PUSH="name=digest".
moved() {
  if [ "\${MOVE_AFTER_PUSH%%=*}" = "$1" ]; then
    echo "\${MOVE_AFTER_PUSH#*=}" >> "$REG/digests"
    echo "\${MOVE_AFTER_PUSH#*=}" > "$REG/tags/$1"
  fi
}
case "$1" in
  push)
    d="$(jq -r '.manifests[0].digest' "$2/index.json")"
    if [ -z "$PUSH_NOOP" ]; then
      echo "$d" >> "$REG/digests"
      echo "$d" > "$REG/tags/$(tagname "$3")"
    fi
    moved "$(tagname "$3")" ;;
  tag)
    if [[ "$2" == *@* ]]; then d="\${2#*@}"; grep -qx "$d" "$REG/digests" || exit 1
    else d="$(cat "$REG/tags/$(tagname "$2")")"; fi
    echo "$d" > "$REG/tags/$3"
    moved "$3" ;;
  digest)
    if [[ "$2" == *@* ]]; then d="\${2#*@}"; grep -qx "$d" "$REG/digests" || exit 1; echo "$d"
    else cat "$REG/tags/$(tagname "$2")" || exit 1; fi ;;
esac
exit 0
`,
		{ mode: 0o755 }
	);

	const OURS = `sha256:${"a".repeat(64)}`;
	const THEIRS = `sha256:${"b".repeat(64)}`;
	let n = 0;
	const layoutWith = (manifests) => {
		const dir = path.join(root, `layout-${n}`);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ schemaVersion: 2, manifests }));
		return dir;
	};
	const run = (tags, { manifests = [{ digest: OURS }], env = {} } = {}) => {
		n++;
		const reg = path.join(root, `reg-${n}`);
		fs.mkdirSync(path.join(reg, "tags"), { recursive: true });
		fs.writeFileSync(path.join(reg, "digests"), "");
		fs.writeFileSync(path.join(reg, "calls"), "");
		const out = path.join(root, `out-${n}`);
		fs.writeFileSync(out, "");
		const result = spawnSync("bash", ["-c", script], {
			encoding: "utf8",
			env: { PATH: `${bin}:${process.env.PATH}`, REG: reg, OCI_DIR: layoutWith(manifests), TAGS: tags, GITHUB_OUTPUT: out, ...env }
		});
		const tagDigest = (t) => (fs.existsSync(path.join(reg, "tags", t)) ? fs.readFileSync(path.join(reg, "tags", t), "utf8").trim() : null);
		return {
			status: result.status,
			output: result.stdout + result.stderr,
			calls: fs.readFileSync(path.join(reg, "calls"), "utf8").trim().split("\n").filter(Boolean),
			written: fs.readFileSync(out, "utf8"),
			tagDigest
		};
	};

	const IMG = "ghcr.io/o/app";
	const tags = `${IMG}:latest\n${IMG}:sha-abc1234\n${IMG}:1.2.3\n`;

	console.log("a normal push:");
	const good = run(tags);
	ok("exit 0", good.status === 0, good.output);
	ok(
		"the first tag is pushed from the layout, once",
		good.calls[0] === `push ${path.join(root, "layout-1")} ${IMG}:latest` && good.calls.filter((c) => c.startsWith("push ")).length === 1,
		good.calls.join(" | ")
	);
	ok("the output digest is the layout's", good.written === `digest=${OURS}\n`, good.written);
	ok("the digest is confirmed by digest, not by tag", good.calls[1] === `digest ${IMG}@${OURS}`, good.calls.join(" | "));
	ok(
		"every other tag is copied from the image@digest",
		good.calls.includes(`tag ${IMG}@${OURS} sha-abc1234`) &&
			good.calls.includes(`tag ${IMG}@${OURS} 1.2.3`) &&
			!good.calls.some((c) => c.startsWith(`tag ${IMG}:`)),
		good.calls.join(" | ")
	);
	ok(
		"every tag ends at the digest",
		["latest", "sha-abc1234", "1.2.3"].every((t) => good.tagDigest(t) === OURS)
	);
	ok(
		"every tag's digest is compared",
		["latest", "sha-abc1234", "1.2.3"].every((t) => good.calls.includes(`digest ${IMG}:${t}`))
	);
	ok("no warning", !/::warning::/.test(good.output));
	const single = run(`${IMG}:sha-abc1234\n`);
	ok(
		"one tag: pushed, no tag command",
		single.status === 0 && !single.calls.some((c) => c.startsWith("tag ")) && single.written === `digest=${OURS}\n`
	);

	console.log("\nbefore the push:");
	for (const [label, manifests, text] of [
		["no entry", [], "found 0 entries"],
		["two entries", [{ digest: OURS }, { digest: THEIRS }], "found 2 entries"],
		["a digest that is not sha256:<64 hex>", [{ digest: "sha256:abc" }], "'sha256:abc'"],
		["an entry with no digest", [{}], "found 1 entries"]
	]) {
		const r = run(tags, { manifests });
		ok(
			`${label}: fails, nothing is pushed, no digest written`,
			r.status !== 0 && r.calls.length === 0 && r.written === "" && r.output.includes(text),
			r.output + r.calls.join()
		);
	}
	const none = run("\n");
	ok(
		"no tags: fails before pushing",
		none.status !== 0 && none.calls.length === 0 && none.output.includes("metadata-action produced no tags")
	);
	const two = run(`${IMG}:latest\nghcr.io/o/other:latest\n`);
	ok("tags for two images: fails before pushing", two.status !== 0 && two.calls.length === 0);

	console.log("\nafter the push:");
	const failedPush = run(tags, { env: { CRANE_FAIL: "push" } });
	ok(
		"a failed push fails and writes no digest",
		failedPush.status !== 0 && failedPush.written === "" && !failedPush.calls.some((c) => c.startsWith("tag "))
	);
	const failedTag = run(tags, { env: { CRANE_FAIL: "tag" } });
	ok(
		"a failed tag fails the job, but the pushed digest is already written",
		failedTag.status !== 0 && failedTag.written === `digest=${OURS}\n`,
		failedTag.written
	);
	const absent = run(tags, { env: { PUSH_NOOP: "1" } });
	ok(
		"a digest that is not in the registry after the push fails before any tag is added",
		absent.status !== 0 && absent.output.includes("is not in the registry") && !absent.calls.some((c) => c.startsWith("tag ")),
		absent.output
	);

	console.log("\nanother run moves a tag after our push:");
	const latestFirst = run(tags, { env: { MOVE_AFTER_PUSH: `latest=${THEIRS}` } });
	ok("latest moved: the publish still succeeds", latestFirst.status === 0, latestFirst.output);
	ok(
		"latest moved: one warning names the tag and both digests",
		(latestFirst.output.match(/::warning::/g) ?? []).length === 1 &&
			latestFirst.output.includes(`${IMG}:latest now points at ${THEIRS}, not at ${OURS}`),
		latestFirst.output
	);
	ok("latest moved: the output is still our digest", latestFirst.written === `digest=${OURS}\n`);
	ok(
		"latest moved: our sha and version tags still point at our digest, not at the other run's",
		latestFirst.tagDigest("sha-abc1234") === OURS && latestFirst.tagDigest("1.2.3") === OURS && latestFirst.tagDigest("latest") === THEIRS
	);
	const latestLast = run(`${IMG}:sha-abc1234\n${IMG}:latest\n`, { env: { MOVE_AFTER_PUSH: `latest=${THEIRS}` } });
	ok(
		"latest moved while it is not the first tag: also a warning, not a failure",
		latestLast.status === 0 && /::warning::/.test(latestLast.output),
		latestLast.output
	);
	const shaMoved = run(tags, { env: { MOVE_AFTER_PUSH: `sha-abc1234=${THEIRS}` } });
	ok(
		"the sha tag moved: the job fails and says which tag",
		shaMoved.status !== 0 && shaMoved.output.includes(`::error::${IMG}:sha-abc1234 does not point at ${OURS} (it points at ${THEIRS})`),
		shaMoved.output
	);
	ok("the sha tag moved: the digest output was still written", shaMoved.written === `digest=${OURS}\n`);
	const versionAndLatest = run(tags, { env: { MOVE_AFTER_PUSH: `latest=${THEIRS}`, CRANE_FAIL: "" } });
	ok("a warning about latest is not an error", !/::error::/.test(versionAndLatest.output));
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("image-push-digest: all checks passed");
