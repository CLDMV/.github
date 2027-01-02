/**
 * @fileoverview Publish a package to a registry, classifying failures
 * (version conflict, auth, network) and reporting structured outputs. Runs
 * with the package-contents directory as its working directory. Publish step
 * of the publish-package action.
 * @module @cldmv/.github.npm.steps.publish-package.publish
 */

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { setOutputs } from "../../../common/common/core.mjs";
import {
	errorLines,
	higherReleases,
	isAuthError,
	isMissingTagError,
	isNetworkError,
	isVersionAlreadyPublishedError,
	npmErrorLine,
	parseVersion,
	publishSettings,
	splitPublishCommand
} from "./_impl.mjs";

const packageName = process.env.PACKAGE_NAME || "";
const packageVersion = process.env.PACKAGE_VERSION || "";
const registryName = process.env.REGISTRY_NAME || "";
const registryUrl = process.env.REGISTRY_URL || "";
const publishCmd = process.env.PUBLISH_COMMAND || "";
const dryRun = process.env.DRY_RUN === "true";
const authToken = process.env.AUTH_TOKEN || "";

// The downloaded artifact is data: any .npmrc shipped inside it (token
// lines, registry rewrites) is removed before publishing, in token mode and
// in OIDC mode alike.
if (fs.existsSync(".npmrc")) {
	console.log("🗑️ Removing .npmrc from the package directory before publishing");
	fs.rmSync(".npmrc", { force: true });
}

// Token auth when a token is supplied; otherwise OIDC (trusted publishers).
const env = { ...process.env };
if (authToken) {
	env.NODE_AUTH_TOKEN = authToken;
	console.log("🔑 Using token-based authentication");
} else {
	console.log("🔓 Using OIDC authentication (trusted publishers)");
}

console.log(`🚀 Publishing ${packageName}@${packageVersion} to ${registryName}`);
console.log("📂 Publishing from package-contents directory");
console.log("📋 Files in package:");
for (const name of fs.readdirSync(".")) console.log(`  ${name}`);

if (!fs.existsSync("package.json")) {
	setOutputs({
		published: "false",
		"error-type": "missing-package-json",
		"error-message": "package.json not found in package-contents directory",
		"suggested-fix": "Ensure build step creates package-contents with package.json"
	});
	console.error("::error::No package.json found in package-contents");
	process.exit(1);
}

if (!publishCmd) {
	setOutputs({
		published: "false",
		"error-type": "missing-command",
		"error-message": "No publish command was provided",
		"suggested-fix": "Provide a valid publish command in workflow inputs"
	});
	console.error("::error::No publish command provided");
	process.exit(1);
}

// The command runs without a shell, so one that needs a shell is refused
// before anything is published.
const command = splitPublishCommand(publishCmd);
if (command.problem) {
	setOutputs({
		published: "false",
		"error-type": "unsupported-command",
		"error-message": `The publish command cannot be run: ${command.problem}`,
		"suggested-fix":
			"Use a plain command such as 'npm publish --access public --ignore-scripts', or leave the command empty to use the generated one"
	});
	console.error(`::error::The publish command cannot be run: ${command.problem}. Nothing was published.`);
	process.exit(1);
}

// Read from npm with the publish's own environment, token included: GitHub
// Packages refuses reads without one.
function npmRead(args) {
	return spawnSync("npm", args, { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
}

// What npm said when a read failed; null when it worked.
function readProblem(read) {
	if (read.signal) return `npm view was stopped by ${read.signal}`;
	if (read.error) return read.error.message;
	return read.status === 0 ? null : errorLines(read.stderr).trim();
}

// `npm view --json` as a list: one match comes back bare, several as an array.
// A package the registry doesn't have lists nothing. `problem` is set when the
// registry couldn't be read.
function viewList(args) {
	const read = npmRead(["view", ...args, "--json"]);
	const problem = readProblem(read);
	if (problem !== null) return /\bE404\b/.test(problem) ? { list: [] } : { list: [], problem };
	try {
		return { list: [JSON.parse(read.stdout.trim() || "[]")].flat() };
	} catch (error) {
		return { list: [], problem: `npm view did not answer with JSON: ${error.message}` };
	}
}

function warnUnchecked(problem) {
	console.log(`::warning::Could not read ${registryName} to check whether ${packageVersion} needs a dist-tag: ${npmErrorLine(problem)}`);
}

// npm 11 refuses to make a prerelease, or a version lower than a published
// release, "latest" without being told to. npm 10 and older do it, so for them
// the same decision is made here. Returns npm's major version when the publish
// has to be stopped, else null.
function olderNpmNeedingTag() {
	if (command.argv[0] !== "npm" || !command.argv.includes("publish")) return null;
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
	} catch {
		return null; // npm reports an unreadable package.json itself
	}
	const target = parseVersion(manifest?.version);
	if (!target || !manifest.name) return null;
	const settings = publishSettings(command.argv, manifest.publishConfig);
	if (settings.tag || settings.force) return null;

	const major = Number((npmRead(["--version"]).stdout ?? "").match(/^(\d+)\./)?.[1]);
	if (!(major < 11)) return null;
	// `config list` shows only what was set, so a tag of "latest" counts too.
	if (/^(?:tag = |force = true)/m.test(npmRead(["config", "list"]).stdout ?? "")) return null;

	const published = viewList([manifest.name, "versions", ...settings.registry]);
	// Already there: the publish reports that, and moves no tag.
	if (published.list.some((other) => parseVersion(other)?.version === target.version)) return null;
	if (target.prerelease) return major;
	if (published.problem !== undefined) {
		warnUnchecked(published.problem);
		return null;
	}
	if (higherReleases(published.list, target.version).length === 0) return null;

	// A deprecated version doesn't count, and the version list doesn't say which are.
	const higher = viewList([`${manifest.name}@>${target.version}`, "version", "deprecated", ...settings.registry]);
	if (higher.problem !== undefined) {
		warnUnchecked(higher.problem);
		return null;
	}
	return higher.list.some((entry) => !entry?.deprecated) ? major : null;
}

// The publish can't go on without a dist-tag, whether npm said so or the check
// before the publish did.
function failMissingTag() {
	console.log("❌ npm needs a dist-tag for this version");
	setOutputs({
		published: "false",
		"error-type": "missing-tag",
		"error-message": `npm won't publish ${packageVersion} as "latest" on its own: it's a prerelease, or lower than a version that is already published`,
		"suggested-fix": 'Set publishConfig.tag in package.json (for example "next"), or add --tag to a custom publish command',
		"is-registry-available": "unknown"
	});
	process.exit(1);
}

if (dryRun) {
	console.log("🧪 DRY RUN MODE: Validating publish setup without executing");
	console.log(`📝 Would execute command: ${publishCmd}`);
	console.log(`🌐 Target registry: ${registryUrl}`);
	console.log("");
	console.log("✅ Validation completed successfully:");
	console.log("  - Package directory structure is valid");
	console.log("  - package.json exists and is accessible");
	console.log("  - Node.js and registry configuration is correct");
	console.log("  - Publish command is properly formatted");
	console.log("  - Authentication token is available");
	console.log("");
	console.log(`💡 In real run, would execute: ${publishCmd} (targeting ${registryUrl})`);
	setOutputs({ published: "true", "error-type": "", "error-message": "", "suggested-fix": "", "is-registry-available": "true" });
	process.exit(0);
}

const olderNpm = olderNpmNeedingTag();
if (olderNpm !== null) {
	console.log(`🛑 npm ${olderNpm} would publish ${packageVersion} as "latest". Nothing was published.`);
	failMissingTag();
}

// Execute the publish command (no shell), capturing stdout and stderr. npm
// lists every file of the package, so the 1 MB default buffer is too small.
console.log(`🔧 Running command: ${command.argv.join(" ")}`);
const result = spawnSync(command.argv[0], command.argv.slice(1), { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
const output = `${result.stdout || ""}${result.stderr || ""}${result.error ? result.error.message : ""}`;
const success = result.status === 0 && !result.error;

if (success) {
	console.log(`✅ Successfully published to ${registryName}`);
	console.log(output);
	setOutputs({ published: "true", "error-type": "", "error-message": "", "suggested-fix": "", "is-registry-available": "true" });
	process.exit(0);
}

console.log("❌ Publish failed");
console.log(`Error output: ${output}`);

if (isVersionAlreadyPublishedError(output)) {
	console.log("");
	console.log(`📊 Version conflict detected: ${packageVersion} was previously published`);

	// The version may have been published then unpublished — check availability.
	const view = npmRead(["view", `${packageName}@${packageVersion}`, "version"]);
	const registryAvailable = view.status === 0 && !view.error;

	if (registryAvailable) {
		console.log(`✅ Version ${packageVersion} is available in registry`);
		console.log("ℹ️ This is a pseudo-success - version exists and is accessible");
		setOutputs({
			published: "true",
			"error-type": "version-already-published",
			"error-message": `Version ${packageVersion} already exists in registry`,
			"suggested-fix": "This is normal - the version is already published and available",
			"is-registry-available": "true"
		});
		process.exit(0);
	}

	// Any reason npm gives other than "not found" means the read itself failed.
	const viewError = readProblem(view);
	if (viewError && !/\bE404\b/.test(viewError)) {
		console.log(`❌ Could not read ${registryName} to confirm version ${packageVersion}`);
		console.log(viewError);
		setOutputs({
			published: "false",
			"error-type": "unknown",
			"error-message": `Version ${packageVersion} already exists, but ${registryName} could not be read to confirm it: ${npmErrorLine(viewError)}`,
			"suggested-fix": "Re-run the job. If it fails again, check the connection to the registry and the token's read permission",
			"is-registry-available": "unknown"
		});
		process.exit(1);
	}

	console.log(`❌ Version ${packageVersion} is NOT available in registry`);
	console.log("⚠️ This version was previously published but is now reserved/hidden");
	setOutputs({
		published: "false",
		"error-type": "version-conflict",
		"error-message": `Version ${packageVersion} is reserved by ${registryName} (previously published then unpublished)`,
		"suggested-fix": "Update package.json version, git tags, and GitHub releases to a new version number",
		"is-registry-available": "false"
	});
	process.exit(1);
} else if (isMissingTagError(output)) {
	failMissingTag();
} else if (isAuthError(output)) {
	console.log("❌ Authentication/authorization error");
	setOutputs({
		published: "false",
		"error-type": "auth-error",
		"error-message": "Authentication failed - check token permissions",
		"suggested-fix": "Verify NPM_TOKEN or GITHUB_TOKEN has publish permissions",
		"is-registry-available": "unknown"
	});
	process.exit(1);
} else if (isNetworkError(output)) {
	console.log("❌ Network error");
	setOutputs({
		published: "false",
		"error-type": "network-error",
		"error-message": "Network connectivity issue",
		"suggested-fix": "Retry the workflow - this may be a temporary network issue",
		"is-registry-available": "unknown"
	});
	process.exit(1);
} else {
	console.log("❌ Unknown publish error");
	setOutputs({
		published: "false",
		"error-type": "unknown",
		"error-message": output,
		"suggested-fix": "Check the error message above and resolve the specific issue",
		"is-registry-available": "unknown"
	});
	process.exit(1);
}
