/**
 * @fileoverview Compare the tarball packed before the publish (pack.mjs) with
 * the integrity the registry serves for the published version, and hand the
 * file on (`tarball`) only when they are equal. Runs after the publish as its
 * own step, so the publish outputs are written whatever happens here. Never
 * fails the job: every problem is one ::warning:: and an empty `tarball`.
 * @module @cldmv/.github.npm.steps.publish-package.match
 */

import fs from "node:fs";
import { setOutputs } from "../../../common/common/core.mjs";
import { integrityOf } from "./_impl.mjs";
import { LOOKUP_INTERVAL_MS, LOOKUP_LIMIT_MS, REQUEST_TIMEOUT_MS, matchRegistryIntegrity } from "./lookup.mjs";

const packedFile = process.env.PACKED_FILE || "";
const packOutcome = process.env.PACK_OUTCOME || "";
const seconds = (name, fallback) => (process.env[name] === undefined ? fallback : Number(process.env[name]) * 1000);
const limitMs = seconds("MATCH_LIMIT_SECONDS", LOOKUP_LIMIT_MS);
const intervalMs = seconds("MATCH_INTERVAL_SECONDS", LOOKUP_INTERVAL_MS);
const timeoutMs = seconds("MATCH_REQUEST_TIMEOUT_SECONDS", REQUEST_TIMEOUT_MS);

function finish(tarball, reason) {
	if (reason) console.log(`::warning::No tarball was handed over for signing: ${reason}. The package itself was published.`);
	setOutputs({ tarball });
	process.exit(0);
}

// Last line of defence: a request that hangs past every limit still ends the step.
setTimeout(
	() => finish("", `the registry check did not finish within ${Math.round((limitMs + timeoutMs) / 1000) + 30} s`),
	limitMs + timeoutMs + 30000
).unref();

try {
	if (!packedFile) {
		// pack.mjs already warned when it ran to the end; a step that crashed or was killed said nothing.
		finish("", packOutcome && packOutcome !== "success" ? "the pack step did not complete" : "");
	}
	if (!fs.existsSync(packedFile)) finish("", `the packed file ${packedFile} is gone`);
	const expected = integrityOf(fs.readFileSync(packedFile));
	const result = await matchRegistryIntegrity({
		registry: process.env.REGISTRY_URL || "",
		name: process.env.PACKAGE_NAME || "",
		version: process.env.PACKAGE_VERSION || "",
		expected,
		token: process.env.AUTH_TOKEN || "",
		limitMs,
		intervalMs,
		timeoutMs
	});
	if (result.outcome !== "match") finish("", result.detail);
	console.log(`🔏 The packed file matches the registry's copy (${expected})`);
	finish(packedFile, "");
} catch (error) {
	finish("", `the registry check failed (${error.message})`);
}
