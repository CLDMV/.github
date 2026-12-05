/**
 * @fileoverview Validate the downloaded build artifact as data before the
 * release attaches anything from it. The release assets are built from the
 * artifact's npm-pack .tgz — the only artifact entry that still carries the
 * original file modes (the uploaded directory tree is stored mode-less) — so
 * this validates the tarball itself: it parses as gzip+tar, every entry is a
 * regular file or directory (npm pack produces nothing else — no symlinks,
 * no devices), its package/package.json matches the name and version this
 * release is for, and its path is reported for the asset build.
 * Node entrypoint for the create-release action.
 * @module @cldmv/.github.github.jobs.create-release.validate-artifact
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const expectedName = process.env.PACKAGE_NAME || "";
const expectedVersion = process.env.EXPECTED_VERSION || "";

try {
	console.log("🔎 Validating the downloaded artifact's package tarball...");

	// Both checks are wired from the calling workflow every time; an empty
	// value means the wiring regressed, not that the check is optional.
	if (!expectedName) {
		console.error("::error::PACKAGE_NAME is empty — the validation wiring is broken");
		process.exit(1);
	}
	if (!expectedVersion) {
		console.error("::error::EXPECTED_VERSION is empty — the validation wiring is broken");
		process.exit(1);
	}

	const tarballs = fs
		.readdirSync(".")
		.filter((name) => name.endsWith(".tgz"))
		.sort();
	if (tarballs.length === 0) {
		console.error("::error::No .tgz package file in the downloaded artifact.");
		console.error(
			"The release assets are built from the build job's artifact (1-day retention); a fresh artifact needs a full run of the build-and-test job, not a re-run of this release job alone."
		);
		console.log("Available files:");
		for (const name of fs.readdirSync(".")) console.log(`  ${name}`);
		process.exit(1);
	}
	if (tarballs.length > 1) {
		console.error(`::error::Expected exactly one package tarball in the artifact, found ${tarballs.length}: ${tarballs.join(", ")}`);
		process.exit(1);
	}
	const tarball = path.resolve(tarballs[0]);
	console.log(`📦 Package tarball: ${tarball}`);

	// Must parse as gzip+tar at all.
	try {
		execFileSync("tar", ["-tzf", tarball], { stdio: ["ignore", "ignore", "pipe"] });
	} catch (error) {
		console.error(
			`::error::The artifact's ${tarballs[0]} is not a readable gzip+tar archive: ${String(error.stderr || error.message).trim()}`
		);
		process.exit(1);
	}

	// Every entry must be a regular file or a directory. The listing's mode
	// field starts with the entry type: "-" (regular) or "d" (directory) is
	// accepted; a link, device, fifo or hardlink is not something npm pack
	// produces, and `zip` and `tar` extraction of an unexpected one is exactly
	// the kind of surprise a data-only job refuses.
	const listing = execFileSync("tar", ["-tvzf", tarball], { encoding: "utf8" });
	const bad = [];
	for (const line of listing.split("\n")) {
		if (!line.trim()) continue;
		const type = line.trim()[0];
		if (type === "-" || type === "d") continue;
		bad.push(line.trim());
	}
	if (bad.length > 0) {
		console.error(
			`::error::The package tarball contains ${bad.length} non-regular entry(ies) — npm pack produces only files and directories:`
		);
		for (const line of bad) console.error(`  ${line}`);
		process.exit(1);
	}
	console.log("✅ Every tarball entry is a regular file or directory.");

	// The payload must be this release's package, at this release's version.
	let pkg;
	try {
		pkg = JSON.parse(execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" }));
	} catch (error) {
		console.error(`::error::Could not read package/package.json from the tarball: ${String(error.message).trim()}`);
		process.exit(1);
	}
	if (pkg.name !== expectedName) {
		console.error(`::error::The tarball's package name is "${pkg.name}" but this release is for "${expectedName}"`);
		process.exit(1);
	}
	if (pkg.version !== expectedVersion) {
		console.error(`::error::The tarball's package version is "${pkg.version}" but this release is for v${expectedVersion}`);
		process.exit(1);
	}
	console.log(`✅ ${pkg.name}@${pkg.version} matches this release.`);

	fs.appendFileSync(process.env.GITHUB_OUTPUT || "/dev/null", `tgz=${tarball}\n`);
	console.log(`📎 Validated tarball path reported for the asset build.`);
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exit(1);
}
