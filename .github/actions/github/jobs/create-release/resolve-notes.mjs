#!/usr/bin/env node

/**
 * Resolve the GitHub Release body for this release.
 *
 * When the release commit carries a committed per-version changelog file
 * (`docs/changelog[s]/v<major>/v<version>.md`), that file is the release body:
 * the curated notes, not the squash-commit message. The coverage and
 * Contributors blocks from the commit-derived body are appended when the file
 * doesn't carry them. Without a file, the commit-derived body is kept, minus
 * the duplicated `release: vX.Y.Z - …` subject line and the squash trailers.
 *
 * Env:
 *   VERSION             resolved release version
 *   COMMIT_SHA          release commit
 *   TAG_NAME            release tag (used as the release name for subject stripping)
 *   GENERATED_BODY_FILE path of the commit-derived body written by
 *                       generate-comprehensive-changelog (a file, not an env
 *                       transit: a body-sized env var tops the OS
 *                       single-string limit and fails the step's execve with
 *                       E2BIG on long histories, #840)
 *   GITHUB_TOKEN        optional; lets GitHub's Markdown API tell code from prose (without it a line-based scanner runs)
 * Output: `body` (multiline), `body-file` (path of the resolved body; empty
 * when the body has no text, so the caller falls back to the generated one)
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { writeChangelogFile } from "../../../git/steps/generate-comprehensive-changelog/action.mjs";
import { buildReleaseBodyOutsideCode, readChangelogAtRef } from "../../utilities/release-notes.mjs";

const version = process.env.VERSION || "";
const commitSha = process.env.COMMIT_SHA || "HEAD";
const tagName = process.env.TAG_NAME || (version ? `v${version}` : "");
const generatedFile = process.env.GENERATED_BODY_FILE || "";
const generated = generatedFile ? readFileSync(generatedFile, "utf8") : "";
if (!generatedFile)
	console.log("ℹ️ No GENERATED_BODY_FILE — the commit-derived body is unavailable (using the committed changelog file only).");

const file = readChangelogAtRef(version, commitSha, process.env.GITHUB_WORKSPACE || process.cwd());
if (file) {
	console.log(`📄 Using committed changelog ${file.path} as the release body.`);
} else {
	console.log(`ℹ️ No committed changelog file for v${version} at ${commitSha.slice(0, 7)} — using the commit-derived body.`);
}

// Relative links in the file are pinned to the release tag: GitHub resolves a
// release body against the repo root, not the changelog's folder.
const body = await buildReleaseBodyOutsideCode(
	{
		changelog: file?.content || "",
		baseBody: generated,
		name: tagName,
		version,
		repo: process.env.GITHUB_REPOSITORY || "",
		changelogPath: file?.path || "",
		linkRef: tagName
	},
	{ token: process.env.GITHUB_TOKEN || "" }
);

const out = process.env.GITHUB_OUTPUT;
// The resolved body is what the tag-message and release-body steps consume —
// hand it over as a file path (secure random dir, exclusive 0600 open) so it
// never rides a step input either (#840). The `body` output stays set for
// consumers that read it directly. A body with no text gets no file.
const bodyFile = body.trim() ? writeChangelogFile(body) : "";
if (out) {
	const delim = `EOF_${randomUUID()}`;
	appendFileSync(out, `body<<${delim}\n${body}\n${delim}\nbody-file=${bodyFile}\nsource=${file ? file.path : "commit"}\n`);
} else {
	console.log(body);
}
