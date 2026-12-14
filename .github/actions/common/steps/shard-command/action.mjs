/**
 * @fileoverview Entry point for the Shard Command step (#697). `plan` writes
 * the shard list for a matrix; `run` writes the command one shard runs;
 * `check` and `merge` write the command that collects every shard.
 * @module @cldmv/.github.actions.common.steps.shard-command
 */

import { getInput, setOutputs } from "../../common/core.mjs";
import { resolvePackageManager } from "../../../npm/utilities/detect-package-manager/resolve.mjs";
import { collectCommand, runCommand, shardCount, shardList } from "./shard.mjs";

try {
	const mode = getInput("mode", { required: true });
	const dir = getInput("blobs-dir", { default: "shard-blobs" });
	if (mode === "plan") {
		const total = shardCount(getInput("total"));
		setOutputs({ total: String(total), list: JSON.stringify(shardList(total)), command: "" });
	} else {
		const pm = resolvePackageManager(getInput("package-manager", { default: "auto" }), ".");
		let command;
		if (mode === "run") {
			const total = shardCount(getInput("total"));
			const index = Number(getInput("shard", { required: true }));
			command = runCommand({ command: getInput("command"), pm, index, total, dir });
		} else {
			command = collectCommand({ mode, command: getInput("command"), pm, dir, browsers: getInput("browsers", { default: "[]" }) });
		}
		console.log(`Shard command (${mode}): ${command}`);
		setOutputs({ command });
	}
} catch (error) {
	console.log(`::error title=Shard command::${error.message}`);
	process.exit(1);
}
