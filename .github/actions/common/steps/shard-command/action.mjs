/**
 * @fileoverview Entry point for the Shard Command step (#697). `plan` writes
 * the shard list for a matrix; `run` writes the command one shard runs;
 * `check` and `merge` write the command that collects every shard.
 * @module @cldmv/.github.actions.common.steps.shard-command
 */

import { existsSync } from "node:fs";
import { getInput, setOutputs } from "../../common/core.mjs";
import { resolvePackageManager } from "../../../npm/utilities/detect-package-manager/resolve.mjs";
import { checkMatrixSize, collectCommand, parallelNotice, runCommand, shardCount, shardList } from "./shard.mjs";

try {
	const mode = getInput("mode", { required: true });
	const dir = getInput("blobs-dir", { default: "shard-blobs" });
	if (mode === "plan") {
		const total = shardCount(getInput("total"));
		const matrix = getInput("matrix");
		let legs = 1;
		if (matrix) {
			const list = JSON.parse(matrix);
			if (!Array.isArray(list)) throw new TypeError(`matrix must be a JSON list, got '${matrix}'`);
			legs = list.length;
			checkMatrixSize(total, legs);
		}
		const notice = parallelNotice(total * legs, getInput("max-parallel"));
		if (notice) console.log(`::notice title=Shards queue::${notice}`);
		setOutputs({ total: String(total), list: JSON.stringify(shardList(total)), command: "" });
	} else {
		const pm = resolvePackageManager(getInput("package-manager", { default: "auto" }), ".");
		let command;
		if (mode === "run") {
			const total = shardCount(getInput("total"));
			const index = Number(getInput("shard", { required: true }));
			command = runCommand({ command: getInput("command"), pm, index, total, dir });
		} else {
			command = collectCommand({
				mode,
				command: getInput("command"),
				pm,
				dir,
				browsers: getInput("browsers", { default: "[]" }),
				exists: (folder) => {
					if (existsSync(folder)) return true;
					console.log(
						`::warning title=Browser coverage missing::${folder}/ didn't arrive, so the merge leaves it out; the coverage job fails on the missing leg after the merge.`
					);
					return false;
				}
			});
		}
		console.log(`Shard command (${mode}): ${command}`);
		setOutputs({ command });
	}
} catch (error) {
	console.log(`::error title=Shard command::${error.message}`);
	process.exit(1);
}
