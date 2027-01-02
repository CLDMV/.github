/**
 * @fileoverview Tests for the create-release action's release-asset path:
 * the assets built from the downloaded artifact's package-contents directory
 * must be byte-for-byte the same layout as the ones the old install+build+
 * pack chain produced, the artifact validation must reject a version or name
 * mismatch and any symlink leaving the package tree, and the action.yml must
 * not wire install/build/pack steps into this job anymore.
 * @module @cldmv/.github.github.jobs.create-release.test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readOutputs } from "../../utilities/fixtures/fake-pulls.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const W = fs.mkdtempSync(path.join(os.tmpdir(), "create-release-test-"));
let failures = 0;
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) console.log(`  ✅ ${label}`);
	else {
		failures++;
		console.log(`  ❌ ${label}\n     expected: ${e}\n     actual:   ${a}`);
	}
}
/** Run a node script in its own temp working directory. */
function runNode(script, cwd, env = {}) {
	return execFileSync(process.execPath, [script], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
}

try {
	if (!process.cwd().startsWith(W) && process.cwd() !== path.dirname(W)) {
		// Only the test's own temp dirs are used as working directories below;
		// the process cwd itself is never relied on.
		console.log("  ℹ️ process cwd (never relied on):", process.cwd());
	}

	// ── A fixture package: name + version + an executable bin script. ────────
	const fixture = path.join(W, "fixture");
	fs.mkdirSync(path.join(fixture, "bin"), { recursive: true });
	fs.writeFileSync(
		path.join(fixture, "package.json"),
		JSON.stringify(
			{ name: "@cldmv/fixture-pkg", version: "9.9.9", files: ["index.js", "bin"], bin: { fixture: "bin/run.sh" }, scripts: {} },
			null,
			"\t"
		)
	);
	fs.writeFileSync(path.join(fixture, "index.js"), "export const fixture = true;\n");
	fs.writeFileSync(path.join(fixture, "bin", "run.sh"), "#!/bin/sh\necho fixture\n");
	fs.chmodSync(path.join(fixture, "bin", "run.sh"), 0o755);

	// ── Path A (the old chain): npm pack → create-package-files ──────────────
	const oldFlow = path.join(W, "old-flow");
	fs.cpSync(fixture, oldFlow, { recursive: true });
	execFileSync("npm", ["pack", "--silent"], { cwd: oldFlow, encoding: "utf8" });
	const oldTgz = path.join(oldFlow, "cldmv-fixture-pkg-9.9.9.tgz");
	eq(fs.existsSync(oldTgz), true, "the old chain packed the expected tarball");
	runNode(path.join(here, "../../../npm/steps/create-package-files/action.mjs"), oldFlow, { "INPUT_PACKAGE-PATH": oldTgz });
	const oldTar = path.join(oldFlow, "cldmv-fixture-pkg-production.tar.gz");
	eq(fs.existsSync(oldTar), true, "the old chain produced the expected tar.gz name");
	eq(fs.existsSync(path.join(oldFlow, "cldmv-fixture-pkg-production.zip")), true, "the old chain produced the expected zip name");

	// ── Path B (the new chain): the artifact's .tgz, validated as data ───────
	// The artifact carries BOTH the .tgz (modes intact) and the extracted
	// package-contents/ tree — which the artifact upload stores mode-less.
	const newFlow = path.join(W, "new-flow");
	fs.cpSync(fixture, newFlow, { recursive: true });
	execFileSync("npm", ["pack", "--silent"], { cwd: newFlow, encoding: "utf8" });
	fs.mkdirSync(path.join(newFlow, "package-contents"));
	execFileSync(
		"tar",
		["-xzf", path.join(newFlow, "cldmv-fixture-pkg-9.9.9.tgz"), "-C", path.join(newFlow, "package-contents"), "--strip-components=1"],
		{
			cwd: newFlow
		}
	);
	execFileSync("find", [path.join(newFlow, "package-contents"), "-type", "f", "-exec", "chmod", "644", "{}", ";"], { cwd: newFlow });
	const githubOutput = path.join(newFlow, "github-output.txt");
	fs.writeFileSync(githubOutput, "");
	const vOut = runNode(path.join(here, "validate-artifact.mjs"), newFlow, {
		PACKAGE_NAME: "@cldmv/fixture-pkg",
		EXPECTED_VERSION: "9.9.9",
		GITHUB_OUTPUT: githubOutput
	});
	eq(vOut.includes("matches this release"), true, "the artifact's tarball validated");
	const validatedTgz = fs
		.readFileSync(githubOutput, "utf8")
		.split("\n")
		.find((l) => l.startsWith("tgz="));
	eq(Boolean(validatedTgz), true, "the validation reported the tarball path");
	eq(validatedTgz.endsWith("cldmv-fixture-pkg-9.9.9.tgz"), true, "the reported path is the artifact's tarball");
	runNode(path.join(here, "../../../npm/steps/create-package-files/action.mjs"), newFlow, { "INPUT_PACKAGE-PATH": validatedTgz.slice(4) });
	const newTar = path.join(newFlow, "cldmv-fixture-pkg-production.tar.gz");
	eq(fs.existsSync(newTar), true, "the artifact path produced the same tar.gz name");

	// Full -tzvf lines (mode, owner, size, path), sorted — a mode difference
	// between the pack path and the artifact path must not pass silently.
	// The time is left out: the two archives can be built in different minutes.
	const withoutTime = (line) => line.replace(/ \d{4}-\d{2}-\d{2} \d{2}:\d{2} /, " ");
	const lines = (tar) => execFileSync("tar", ["-tzvf", tar], { encoding: "utf8" }).split("\n").filter(Boolean);
	const listing = (tar) => lines(tar).map(withoutTime).sort().join("\n");
	eq(listing(newTar), listing(oldTar), "the artifact path produced the same tar.gz listing as the pack path, modes included");
	const runShLine = (tar) =>
		execFileSync("tar", ["-tzvf", tar], { encoding: "utf8" })
			.split("\n")
			.find((l) => l.includes("bin/run.sh")) || "";
	eq(
		/^\S*rwx/.test(runShLine(newTar)),
		true,
		"the assets built from the artifact's tarball keep the exec bit the mode-less package-contents tree lost"
	);

	// ── validate-artifact.mjs ────────────────────────────────────────────────
	const vScript = path.join(here, "validate-artifact.mjs");
	const runValidate = (dir, env) => {
		const out = path.join(dir, "github-output.txt");
		fs.writeFileSync(out, "");
		const text = runNode(vScript, dir, { GITHUB_OUTPUT: out, ...env });
		return {
			text,
			tgz: fs
				.readFileSync(out, "utf8")
				.split("\n")
				.find((l) => l.startsWith("tgz="))
		};
	};

	const good = path.join(W, "validate-good");
	fs.cpSync(newFlow, good, { recursive: true });
	const goodRun = runValidate(good, { PACKAGE_NAME: "@cldmv/fixture-pkg", EXPECTED_VERSION: "9.9.9" });
	eq(goodRun.text.includes("matches this release"), true, "a matching artifact validates cleanly");

	let emptyNameFailed = false;
	try {
		runValidate(good, { PACKAGE_NAME: "", EXPECTED_VERSION: "9.9.9" });
	} catch {
		emptyNameFailed = true;
	}
	eq(emptyNameFailed, true, "an empty PACKAGE_NAME fails the validation instead of skipping the check");

	const wrongVersion = path.join(W, "validate-version");
	fs.cpSync(newFlow, wrongVersion, { recursive: true });
	let failed = false;
	try {
		runValidate(wrongVersion, { PACKAGE_NAME: "@cldmv/fixture-pkg", EXPECTED_VERSION: "1.0.0" });
	} catch {
		failed = true;
	}
	eq(failed, true, "a version mismatch fails the validation");

	const wrongName = path.join(W, "validate-name");
	fs.cpSync(newFlow, wrongName, { recursive: true });
	failed = false;
	try {
		runValidate(wrongName, { PACKAGE_NAME: "@cldmv/other-pkg", EXPECTED_VERSION: "9.9.9" });
	} catch {
		failed = true;
	}
	eq(failed, true, "a name mismatch fails the validation");

	// A tarball whose entries include a symlink chain (s -> ., t -> s/..,
	// config-link -> t/.git/config) and one with a plain absolute link — npm
	// pack never produces these, and the validation must reject every one.
	const withLinks = path.join(W, "validate-links");
	fs.mkdirSync(path.join(withLinks, "payload", ".git"), { recursive: true });
	fs.writeFileSync(path.join(withLinks, "payload", ".git", "config"), "outside\n");
	fs.symlinkSync(".", path.join(withLinks, "payload", "s"));
	fs.symlinkSync("s/..", path.join(withLinks, "payload", "t"));
	fs.symlinkSync("t/.git/config", path.join(withLinks, "payload", "config-link"));
	fs.writeFileSync(path.join(withLinks, "payload", "package.json"), JSON.stringify({ name: "@cldmv/fixture-pkg", version: "9.9.9" }));
	execFileSync("tar", ["-czf", "cldmv-fixture-pkg-9.9.9.tgz", "-C", path.join(withLinks, "payload"), "."], { cwd: withLinks });
	failed = false;
	try {
		runValidate(withLinks, { PACKAGE_NAME: "@cldmv/fixture-pkg", EXPECTED_VERSION: "9.9.9" });
	} catch {
		failed = true;
	}
	eq(failed, true, "a symlink chain inside the tarball fails the validation");

	const absLink = path.join(W, "validate-abs-link");
	fs.mkdirSync(path.join(absLink, "payload"), { recursive: true });
	fs.writeFileSync(path.join(absLink, "payload", "package.json"), JSON.stringify({ name: "@cldmv/fixture-pkg", version: "9.9.9" }));
	fs.symlinkSync("/etc/passwd", path.join(absLink, "payload", "abs"));
	execFileSync("tar", ["-czf", "cldmv-fixture-pkg-9.9.9.tgz", "-C", path.join(absLink, "payload"), "."], { cwd: absLink });
	failed = false;
	try {
		runValidate(absLink, { PACKAGE_NAME: "@cldmv/fixture-pkg", EXPECTED_VERSION: "9.9.9" });
	} catch {
		failed = true;
	}
	eq(failed, true, "a plain absolute symlink inside the tarball fails the validation");

	// ── The action.yml must not run install/build/pack in this job ───────────
	const actionYml = fs.readFileSync(path.join(here, "action.yml"), "utf8");
	for (const banned of ["install-dependencies", "build-project", "create-package@", "Setup Node.js", "build-cache"]) {
		eq(actionYml.includes(banned), false, `the action no longer references ${banned}`);
	}
	eq(actionYml.includes("download-artifact"), true, "the action downloads the build artifact");
	eq(actionYml.includes('persist-credentials: "false"'), true, "the checkout persists no credential");

	// ── The reusable no longer wires build inputs into create-release ────────
	const reusable = fs.readFileSync(path.join(here, "../../../../workflows/reusable-publishing.yml"), "utf8");
	const jobBlock = reusable.slice(reusable.indexOf("    create-release:"), reusable.indexOf("    pack-extras:"));
	eq(/build-command:/.test(jobBlock), false, "the create-release job passes no build-command");
	eq(/skip-frozen-lockfile:/.test(jobBlock), false, "the create-release job passes no skip-frozen-lockfile");
	eq(/contents: read/.test(jobBlock), true, "the create-release job declares contents: read");

	// ── The notes file is only handed on when it has text ────────────────────
	const notesDir = path.join(W, "notes");
	fs.mkdirSync(notesDir);
	const resolveNotes = (generated) => {
		const generatedFile = path.join(notesDir, "generated.md");
		const outputFile = path.join(notesDir, "output");
		fs.writeFileSync(generatedFile, generated);
		fs.writeFileSync(outputFile, "");
		runNode(path.join(here, "resolve-notes.mjs"), notesDir, {
			VERSION: "1.2.3",
			COMMIT_SHA: "HEAD",
			TAG_NAME: "v1.2.3",
			GENERATED_BODY_FILE: generatedFile,
			GITHUB_WORKSPACE: notesDir,
			GITHUB_OUTPUT: outputFile,
			GITHUB_TOKEN: "",
			RUNNER_TEMP: notesDir
		});
		return readOutputs(outputFile)["body-file"];
	};
	eq(resolveNotes("release: v1.2.3 - something\n"), "", "a body that is only the release subject gives no notes file");
	eq(resolveNotes("release: v1.2.3 - something\n\n  \n\t\n"), "", "a body of whitespace gives no notes file");
	const notesFile = resolveNotes("release: v1.2.3 - something\n\n- fixed a thing\n");
	eq(notesFile && fs.readFileSync(notesFile, "utf8").trim(), "- fixed a thing", "a body with text is handed on as a file");
} finally {
	fs.rmSync(W, { recursive: true, force: true });
}

if (failures) {
	console.log(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll create-release tests passed.");
