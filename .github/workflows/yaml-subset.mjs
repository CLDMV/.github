// @ts-nocheck not needed — plain JS.
/**
 * Minimal YAML-subset parser shared by the repo's static workflow tests.
 * Covers exactly what the repo's workflows and action.yml files use: block
 * mappings, block sequences (including the compact `- key: value` form),
 * block scalars (|, >, with the -/+ chomping suffixes), single-line and
 * multi-line quoted scalars, plain scalars including their more-indented
 * continuation lines, flow collections spanning lines, and full-line and
 * trailing comments. YAML anchors, aliases, explicit tags and multiple
 * documents are outside the subset and make the parser throw, so a file using
 * them fails loudly instead of being scanned partially. Tab-indented files
 * are also outside the subset.
 * @module @cldmv/.github.workflows.yaml-subset
 */

// ── Minimal YAML-subset parser ──────────────────────────────────────────────

const BLOCK_SCALAR = /^\s*(?:[|>])([+-])?(\d)?\s*(?:#.*)?$/;

/**
 * Comment start in a plain scalar: a `#` preceded by whitespace, outside
 * single/double quotes and outside `${{ }}` expressions.
 */
function plainScalarCommentStart(text) {
	let quote = "";
	let expr = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (expr) {
			if (ch === "}") expr = 0;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === "$" && text[i + 1] === "{" && text[i + 2] === "{") {
			expr = 1;
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) return i;
	}
	return -1;
}

function indentOf(line) {
	const match = line.match(/^ */);
	return match ? match[0].length : 0;
}

function isSkippable(line) {
	const trimmed = line.trim();
	return trimmed === "" || trimmed.startsWith("#");
}

/**
 * Parse the subset described in the header. Returns
 * `{ t: "map", entries: [{ key, val, line }] }`,
 * `{ t: "seq", items: [node], line }` or `{ t: "scalar", value, line }`.
 */
export function parseYaml(text) {
	const lines = text.split(/\r?\n/);
	let i = 0;

	// A plain scalar's value continues on more-indented lines; those lines are
	// part of the value and must stay in it, or a `${{ }}` expression on one
	// would be invisible to the checks.
	function appendPlainContinuation(node, indent) {
		while (i < lines.length && !isSkippable(lines[i]) && indentOf(lines[i]) > indent) {
			const text = lines[i].trim();
			const comment = plainScalarCommentStart(text);
			node.value += "\n" + (comment === -1 ? text : text.slice(0, comment));
			i++;
		}
	}

	function parseNode(indent) {
		while (i < lines.length && isSkippable(lines[i])) i++;
		if (i >= lines.length) return null;
		const ind = indentOf(lines[i]);
		if (ind < indent) return null;
		if (/^-(?:\s|$)/.test(lines[i].slice(ind))) return parseSequence(ind);
		const text = lines[i].slice(ind);
		// A quoted scalar or a flow collection (`[`/`{`) can't start a mapping key.
		const isMapping = !/^[["{]/.test(text) && /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^:#]+?):(?:\s+(.*))?$/.test(text);
		if (!isMapping) {
			// parseScalarInline leaves i past the whole scalar (continuation
			// lines included), with the start line already consumed below.
			const startLine = i + 1;
			i++;
			const node = parseScalarInline(text, startLine);
			if (!/^["'[{]/.test(text)) appendPlainContinuation(node, ind);
			return node;
		}
		return parseMapping(ind);
	}

	function parseSequence(indent) {
		const node = { t: "seq", items: [], line: i + 1 };
		while (i < lines.length) {
			while (i < lines.length && isSkippable(lines[i])) i++;
			if (i >= lines.length) break;
			const ind = indentOf(lines[i]);
			if (ind < indent) break;
			if (ind > indent) throw new Error(`line ${i + 1}: unexpected indent inside a sequence`);
			if (!/^-(?:\s|$)/.test(lines[i].slice(ind))) break;
			// Compact item form: rewrite `- key: value` so the item's content
			// sits at its own column (the first non-space after the dash), then
			// re-parse at that indent.
			const afterDash = lines[i].slice(ind + 1);
			const contentCol = ind + 1 + (afterDash.length - afterDash.trimStart().length);
			lines[i] = " ".repeat(contentCol) + afterDash.trimStart();
			const item = parseNode(contentCol);
			if (item) node.items.push(item);
		}
		return node;
	}

	function parseMapping(indent) {
		const node = { t: "map", entries: [], line: i + 1 };
		while (i < lines.length) {
			while (i < lines.length && isSkippable(lines[i])) i++;
			if (i >= lines.length) break;
			const ind = indentOf(lines[i]);
			if (ind < indent) break;
			if (ind > indent) throw new Error(`line ${i + 1}: unexpected indent inside a mapping`);
			const text = lines[i].slice(ind);
			if (/^-(?:\s|$)/.test(text)) break;
			const keyMatch = text.match(/^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^:#]+?)):(?:\s+(.*))?$/);
			if (!keyMatch) throw new Error(`line ${i + 1}: not a mapping entry: ${text}`);
			const key = keyMatch[1] ?? keyMatch[2] ?? keyMatch[3].trim();
			if (keyMatch[3] && /^[&*!]/.test(key))
				throw new Error(`line ${i + 1}: anchor, alias or tag on a mapping key is outside the parser subset`);
			const rest = keyMatch[4] ?? "";
			const line = i + 1;
			i++;
			let val;
			if (rest === "") {
				val = parseNode(indent + 1);
			} else if (BLOCK_SCALAR.test(rest)) {
				val = parseBlockScalar(ind, rest, line);
			} else {
				val = parseScalarInline(rest, line);
				if (!/^["'[{]/.test(rest)) appendPlainContinuation(val, indent);
			}
			node.entries.push({ key, val, line });
		}
		return node;
	}

	function parseBlockScalar(keyIndent, indicator, line) {
		const explicit = indicator.match(/(\d)/);
		let blockIndent = explicit ? keyIndent + Number(explicit[1]) : null;
		const raw = [];
		while (i < lines.length) {
			const text = lines[i];
			if (text.trim() === "") {
				raw.push("");
				i++;
				continue;
			}
			const ind = indentOf(text);
			if (ind <= keyIndent) break;
			if (blockIndent === null) blockIndent = ind;
			else if (ind < blockIndent) break;
			raw.push(text.slice(blockIndent));
			i++;
		}
		while (raw.length && raw[raw.length - 1] === "") raw.pop();
		return { t: "scalar", value: raw.join("\n"), line };
	}

	function parseScalarInline(text, line) {
		const first = text[0];
		if (first === '"' || first === "'") {
			let value = text.slice(1);
			let quote = first;
			while (i < lines.length && !closedQuote(value, quote)) {
				value += "\n" + lines[i];
				i++;
			}
			const end = closingQuoteIndex(value, quote);
			if (end === -1) throw new Error(`line ${line}: unterminated ${quote === '"' ? "double" : "single"}-quoted scalar`);
			value = value.slice(0, end);
			return { t: "scalar", value: value.replace(quote === '"' ? /\\(.)/g : /''/g, "$1"), line };
		}
		if (first === "[" || first === "{") {
			// Flow collection: consume lines until the brackets balance (quote-
			// aware). `${{ ... }}` stays balanced on its own.
			let value = text;
			let depth = bracketDepth(text);
			while (depth > 0 && i < lines.length) {
				value += "\n" + lines[i];
				depth += bracketDepth(lines[i]);
				i++;
			}
			if (depth > 0) throw new Error(`line ${line}: unterminated flow collection`);
			return { t: "scalar", value, line };
		}
		const trimmed = text.trim();
		if (/^[&*!]/.test(trimmed)) {
			throw new Error(`line ${line}: anchor, alias or tag '${trimmed.split(/\s/)[0]}' is outside the parser subset`);
		}
		const comment = plainScalarCommentStart(text);
		const value = comment === -1 ? text : text.slice(0, comment);
		return { t: "scalar", value: value.trim(), line };
	}

	function bracketDepth(text) {
		let depth = 0;
		let quote = "";
		for (let j = 0; j < text.length; j++) {
			const ch = text[j];
			if (quote) {
				if (quote === '"' && ch === "\\") {
					j++;
					continue;
				}
				if (ch === quote) quote = "";
				continue;
			}
			if (ch === '"' || ch === "'") {
				quote = ch;
				continue;
			}
			if (ch === "[" || ch === "{") depth++;
			else if (ch === "]" || ch === "}") depth--;
		}
		return depth;
	}

	function closedQuote(value, quote) {
		return closingQuoteIndex(value, quote) !== -1;
	}

	function closingQuoteIndex(value, quote) {
		for (let j = 0; j < value.length; j++) {
			if (quote === '"' && value[j] === "\\") {
				j++;
				continue;
			}
			if (quote === "'" && value[j] === "'" && value[j + 1] === "'") {
				j++;
				continue;
			}
			if (value[j] === quote) return j;
		}
		return -1;
	}

	const root = parseNode(0);
	if (!root || root.t !== "map") throw new Error("document is not a block mapping");
	return root;
}
