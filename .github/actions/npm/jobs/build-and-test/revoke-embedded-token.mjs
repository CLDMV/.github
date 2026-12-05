/**
 * Revoke the embedded-tests App token as soon as the embedded-repo fetch is
 * done (or failed) — before any install or repo code runs. A failed revoke
 * warns and exits 0.
 * @module @cldmv/.github.npm.jobs.build-and-test.revoke-embedded-token
 */
import { revokeInstallationToken } from "../../../github/api/installation-token/revoke.mjs";

await revokeInstallationToken(fetch, process.env.GITHUB_SERVER_URL || "https://github.com", process.env.EMBEDDED_TESTS_TOKEN || "");
