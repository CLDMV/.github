/**
 * @fileoverview Pack the package directory into a tarball, to be compared
 * with what the registry serves once the publish is done (match.mjs). Runs
 * before the publish, in the package directory, as its own step. Never fails
 * the job: a pack that does not work warns and leaves `file` empty.
 * @module @cldmv/.github.npm.steps.publish-package.pack
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setOutputs } from "../../../common/common/core.mjs";
import { npmErrorLine } from "./_impl.mjs";

const packageName = process.env.PACKAGE_NAME || "";
const packageVersion = process.env.PACKAGE_VERSION || "";
const timeoutMs = Number(process.env.PACK_TIMEOUT_SECONDS ?? 180) * 1000;

function giveUp(reason) {
	console.log(`::warning::No tarball will be handed over for signing: ${reason}. The package itself is not affected.`);
	setOutputs({ file: "" });
	process.exit(0);
}

try {
	// Same as the publish step: an .npmrc shipped in the artifact is data, not config.
	if (fs.existsSync(".npmrc")) {
		console.log("🗑️ Removing .npmrc from the package directory before packing");
		fs.rmSync(".npmrc", { force: true });
	}
	const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "publish-tarball-"));
	console.log(`📦 Packing ${packageName}@${packageVersion} into ${dir} for signing`);
	// The pack child gets no registry token: it only builds the file.
	const env = { ...process.env };
	delete env.AUTH_TOKEN;
	delete env.NODE_AUTH_TOKEN;
	const result = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", dir], {
		encoding: "utf8",
		env,
		timeout: timeoutMs,
		maxBuffer: 64 * 1024 * 1024
	});
	if (result.error?.code === "ETIMEDOUT") giveUp(`npm pack did not finish within ${Math.round(timeoutMs / 1000)} s`);
	if (result.error) giveUp(`npm pack could not run (${result.error.message})`);
	if (result.status !== 0) giveUp(`npm pack failed (${npmErrorLine(result.stderr)})`);
	const found = fs.readdirSync(dir).filter((name) => name.endsWith(".tgz"));
	if (found.length !== 1) giveUp(`npm pack wrote ${found.length} tarballs, expected one`);
	const file = path.join(dir, found[0]);
	console.log(`📦 Packed ${file}`);
	setOutputs({ file });
} catch (error) {
	giveUp(`packing threw (${error.message})`);
}
