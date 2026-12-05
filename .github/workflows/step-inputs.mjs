/**
 * Static helpers for deciding which composite steps can run for a given
 * caller. Shared by the workflow tests that walk into composites.
 */

/**
 * The literal `with:` values a step passes to a composite. Expressions are
 * left out: their value isn't known statically.
 * @param {object} step - Parsed YAML step node.
 * @returns {Record<string, string>} Input name to literal value.
 */
export function literalWith(step) {
	const withNode = step?.entries?.find((e) => e.key === "with" && e.val && e.val.t === "map");
	const inputs = {};
	for (const e of withNode?.val.entries || []) {
		if (e.val?.t === "scalar" && !String(e.val.value).includes("${{")) inputs[e.key] = String(e.val.value);
	}
	return inputs;
}

/**
 * True when a composite step can't run for the inputs its caller passed: a
 * top-level `&&` clause of its `if:` reads `inputs.<name> == '<value>'` and
 * the caller passed a different literal value for <name>. Anything else
 * (an `||`, an expression input, no `if:`) counts as reachable.
 * @param {object} step - Parsed YAML step node.
 * @param {Record<string, string>} callerInputs - The caller's literal inputs.
 * @returns {boolean} Whether the step is unreachable for this caller.
 */
export function stepExcludedByInputs(step, callerInputs) {
	const ifNode = step?.entries?.find((e) => e.key === "if" && e.val && e.val.t === "scalar");
	if (!ifNode) return false;
	const cond = String(ifNode.val.value)
		.trim()
		.replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
	if (cond.includes("||")) return false;
	for (const clause of cond.split("&&")) {
		const m = /^\s*inputs\.([\w-]+)\s*==\s*'([^']*)'\s*$/.exec(clause);
		if (m && Object.hasOwn(callerInputs, m[1]) && callerInputs[m[1]] !== m[2]) return true;
	}
	return false;
}
