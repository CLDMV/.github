#!/usr/bin/env node
// Static check on the repo's own workflow YAML and composite actions: the bot
// App credentials and other secret material may only reach the two places that
// mint a token with them. Concretely, this fails the run when
//
//   1. a workflow-level or job-level `env:` block in .github/workflows/*.yml
//      references any `secrets.*` (credentials are passed to the steps that
//      use them, not set for every step in the job); and
//   2. any `run:` block — in a workflow or in .github/actions/**/action.yml —
//      interpolates a `${{ ... }}` expression naming key material
//      (private_key / private-key, passphrase) or any `secrets.*`, which
//      would put the value into the generated script text. The sanctioned
//      shape is a step-level `env:` mapping the value to a variable the
//      script reads.
//
// The repo has no YAML dependency (the actions are dependency-free), so this
// test carries a minimal YAML-subset parser. It covers exactly what the repo's
// workflows and action.yml files use: block mappings, block sequences
// (including the compact `- key: value` form), block scalars (|, >, with the
// -/+ chomping suffixes), single-line and multi-line quoted scalars, plain
// scalars including their more-indented continuation lines, flow collections
// spanning lines, and full-line and trailing comments. YAML anchors, aliases,
// explicit tags and multiple documents are outside the subset and make the
// parser throw, so a file using them fails the run loudly instead of being
// scanned partially. Tab-indented files are also outside the subset. Run:
// node credential-scope.test.mjs
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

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

// ── Credential-scope checks over the parsed tree ────────────────────────────

const KEY_MATERIAL = /private[-_]?key|passphrase|secrets[.[]/i;

/**
 * Steps may hand credentials to an action by env fallback where the action
 * reads those variables from its environment by contract. Everything else
 * must take them as inputs.
 */
const ENV_FALLBACK_ALLOWLIST = [
	{
		match: /create-app-token/,
		reason: "create-app-token resolves its fallback credentials in the check-app step's env"
	},
	{
		match: /community\/jobs\/release-notifier/,
		reason:
			"release-notifier reads its <TYPE>_<KIND>_<VIS>_WEBHOOK variables from the environment by contract (its action.yml documents the secret names); there is no input path for them"
	},
	{
		match: /common\/jobs\/publish-gh-pages/,
		reason:
			"publish-gh-pages reads TAGGER_NAME / TAGGER_EMAIL from the environment with defaults (its own identity for signing the gh-pages commit); there is no input path for them"
	}
];

/**
 * Whether an env value interpolates key material: it references `secrets.` /
 * `secrets[`, or it is an expression naming a private key or passphrase. A
 * literal value that merely contains those words is inert.
 */
function interpolatesKeyMaterial(value) {
	if (/secrets[.[]/.test(value)) return true;
	return /\$\{\{/.test(value) && /private[-_]?key|passphrase/i.test(value);
}

/**
 * `${{ ... }}` expressions in a script, scanned quote-aware so a `}}` inside
 * a string literal doesn't end the expression early (a `[^}]*` regex would
 * truncate there and hide whatever follows it).
 */
function extractExpressions(text) {
	const out = [];
	for (let j = 0; j < text.length; j++) {
		if (text[j] !== "$" || text[j + 1] !== "{" || text[j + 2] !== "{") continue;
		let k = j + 3;
		let quote = "";
		let content = "";
		while (k < text.length) {
			const ch = text[k];
			if (quote) {
				content += ch;
				if (quote === '"' && ch === "\\") {
					content += text[k + 1] ?? "";
					k += 2;
					continue;
				}
				if (ch === quote) quote = "";
				k++;
				continue;
			}
			if (ch === "'" || ch === '"') {
				quote = ch;
				content += ch;
				k++;
				continue;
			}
			if (ch === "}" && text[k + 1] === "}") {
				k += 2;
				break;
			}
			content += ch;
			k++;
		}
		out.push(content);
		j = k - 1;
	}
	return out;
}

function walk(node, path, visit) {
	if (!node) return;
	if (node.t === "map") {
		for (const entry of node.entries) {
			visit(entry, [...path, entry.key]);
			walk(entry.val, [...path, entry.key], visit);
		}
	} else if (node.t === "seq") {
		node.items.forEach((item, index) => walk(item, [...path, index], visit));
	}
}

function isEnvNode(entry, filePath) {
	if (entry.key !== "env" || !entry.val) return false;
	// Only in workflow files. Step-level `env:` blocks are the sanctioned way
	// to hand a value to one step's script; every other env under a job —
	// workflow level, job level, container, services — is flagged.
	if (!filePath.includes(`${path.sep}workflows${path.sep}`)) return false;
	const p = entry.path;
	if (p.length === 1) return true;
	if (p[0] !== "jobs") return false;
	const isStepEnv = p.length >= 5 && p[p.length - 3] === "steps" && Number.isInteger(p[p.length - 2]);
	return !isStepEnv;
}

function scanFile(filePath, text, violations) {
	let root;
	try {
		root = parseYaml(text);
	} catch (error) {
		violations.push(`${filePath}: parse error: ${error.message}`);
		return;
	}
	walk(root, [], (entry, entryPath) => {
		entry.path = entryPath;
		if (isEnvNode(entry, filePath)) {
			if (entry.val.t === "map") {
				for (const { key, val, line } of entry.val.entries) {
					const value = val && val.t === "scalar" ? val.value : "";
					if (/secrets[.[]/.test(value)) {
						violations.push(`${filePath}:${line}: secrets. or secrets[ in a job-level or workflow-level env: entry '${key}'`);
					}
				}
			} else if (entry.val.t === "scalar" && /secrets[.[]/.test(entry.val.value)) {
				violations.push(`${filePath}:${entry.val.line}: secrets. or secrets[ in a job-level or workflow-level env value`);
			}
		}
		// A `uses:` step's env reaches every nested step of the composite it
		// calls, so it may not carry credentials unless the target is a
		// token-minting action that resolves them in its own steps.
		if (entry.key === "steps" && entry.val && entry.val.t === "seq") {
			for (const step of entry.val.items) {
				if (!step || step.t !== "map") continue;
				const usesEntry = step.entries.find((e) => e.key === "uses" && e.val && e.val.t === "scalar");
				if (!usesEntry || ENV_FALLBACK_ALLOWLIST.some((a) => a.match.test(usesEntry.val.value))) continue;
				const envEntry = step.entries.find((e) => e.key === "env" && e.val && e.val.t === "map");
				if (!envEntry) continue;
				for (const { key, val, line } of envEntry.val.entries) {
					const value = val && val.t === "scalar" ? val.value : "";
					if (interpolatesKeyMaterial(value)) {
						violations.push(`${filePath}:${line}: key material in the env of the '${usesEntry.val.value}' step's entry '${key}'`);
					}
				}
			}
		}
		// `run:` and github-script's `with: script:` are scripts whose `${{ }}`
		// expressions are interpolated before the interpreter runs.
		if ((entry.key === "run" || entry.key === "script") && entry.val && entry.val.t === "scalar") {
			for (const expression of extractExpressions(entry.val.value)) {
				if (KEY_MATERIAL.test(expression)) {
					violations.push(`${filePath}:${entry.val.line}: key material in a ${entry.key}: expression '${expression.trim()}'`);
				}
			}
		}
	});
}

// ── Parser self-tests (synthetic fixtures) ──────────────────────────────────

let failures = 0;
function ok(name, condition, detail) {
	if (condition) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

function violationsFor(filePath, text) {
	const violations = [];
	scanFile(filePath, text, violations);
	return violations;
}

const workflowFixture = `
on:
    workflow_call:
jobs:
    build:
        runs-on: ubuntu-latest
        env:
            BOT_APP_CLIENT_ID: \${{ secrets.BOT_APP_CLIENT_ID }}
        steps:
            - name: Step
              run: echo hi
`;
ok(
	"fixture: job-level env with a secret is flagged",
	violationsFor("x/.github/workflows/w.yml", workflowFixture).length === 1,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", workflowFixture))
);

const rootEnvFixture = `
env:
    GPG_PRIVATE_KEY: \${{ secrets.GPG_PRIVATE_KEY }}
jobs:
    build:
        steps:
            - name: Step
              run: echo hi
`;
ok("fixture: workflow-level env with a secret is flagged", violationsFor("x/.github/workflows/w.yml", rootEnvFixture).length === 1);

const stepEnvFixture = `
jobs:
    build:
        steps:
            - name: Step
              env:
                BOT_APP_CLIENT_ID: \${{ secrets.BOT_APP_CLIENT_ID }}
                PRIVATE_KEY: \${{ env.BOT_APP_PRIVATE_KEY }}
              run: echo "$BOT_APP_CLIENT_ID"
`;
ok("fixture: step-level env is allowed", violationsFor("x/.github/workflows/w.yml", stepEnvFixture).length === 0);

const runSecretFixture = `
runs:
  using: composite
  steps:
    - name: Check
      shell: bash
      run: |
        KEY="\${{ secrets.BOT_APP_PRIVATE_KEY }}"
        echo "length check"
`;
ok("fixture: secrets. interpolated into run: is flagged", violationsFor("x/.github/actions/a/action.yml", runSecretFixture).length === 1);

const runEnvKeyFixture = `
runs:
  using: composite
  steps:
    - name: Check
      shell: bash
      run: |
        KEY="\${{ env.BOT_APP_PRIVATE_KEY }}"
        echo ok
`;
ok("fixture: key material via env. in run: is flagged", violationsFor("x/.github/actions/a/action.yml", runEnvKeyFixture).length === 1);

const stepEnvRunFixture = `
runs:
  using: composite
  steps:
    - name: Check
      shell: bash
      env:
        PRIVATE_KEY: \${{ inputs.private_key || env.BOT_APP_PRIVATE_KEY }}
      run: |
        if [ -n "$PRIVATE_KEY" ]; then echo ok; fi
`;
ok("fixture: key material via step env: is allowed", violationsFor("x/.github/actions/a/action.yml", stepEnvRunFixture).length === 0);

const multiLineRunFixture = `
jobs:
    build:
        steps:
            - name: Step
              run: |
                  set -euo pipefail
                  first line
                  key="\${{ inputs.private_key }}"
                  last line
`;
ok(
	"fixture: an expression deep inside a multi-line run: is flagged",
	violationsFor("x/.github/workflows/w.yml", multiLineRunFixture).length === 1
);

const commentInRunFixture = `
jobs:
    build:
        steps:
            - name: Step
              run: |
                  # \${{ secrets.BOT_APP_PRIVATE_KEY }} in a comment — expressions are
                  # interpolated before the shell runs, comments included
                  echo hi
`;
ok("fixture: an expression inside a run: comment is flagged", violationsFor("x/.github/workflows/w.yml", commentInRunFixture).length === 1);

const quotedHashFixture = `
jobs:
    build:
        steps:
            - name: Step
              run: echo 'passphrase check # not a comment'
`;
ok("fixture: a quoted # inside run: is not a comment", violationsFor("x/.github/workflows/w.yml", quotedHashFixture).length === 0);

const trailingCommentFixture = `
env:
    PLAIN: value # trailing comment mentioning secrets.
jobs:
    build:
        steps:
            - name: Step
              run: echo hi
`;
ok(
	"fixture: a trailing comment in an env value is stripped",
	violationsFor("x/.github/workflows/w.yml", trailingCommentFixture).length === 0
);

const multilineQuotedFixture = `
jobs:
    build:
        steps:
            - name: Step
              with:
                description: "spans two
                    lines here"
              run: echo hi
`;
ok("fixture: a multi-line double-quoted scalar parses", violationsFor("x/.github/workflows/w.yml", multilineQuotedFixture).length === 0);

const anchorFixture = `
jobs:
    build:
        env: &bot
            BOT_APP_CLIENT_ID: \${{ secrets.BOT_APP_CLIENT_ID }}
        steps:
            - name: Step
              run: echo hi
`;
ok(
	"fixture: an anchored env mapping throws instead of scanning partially",
	violationsFor("x/.github/workflows/w.yml", anchorFixture).length === 1 &&
		/parse error/.test(violationsFor("x/.github/workflows/w.yml", anchorFixture)[0]),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", anchorFixture))
);

const aliasFixture = `
env: &bot
    GPG_PRIVATE_KEY: \${{ secrets.GPG_PRIVATE_KEY }}
jobs:
    build:
        env: *bot
        steps:
            - name: Step
              run: echo hi
`;
ok(
	"fixture: an aliased env mapping throws instead of dropping it from the tree",
	violationsFor("x/.github/workflows/w.yml", aliasFixture).length === 1 &&
		/parse error/.test(violationsFor("x/.github/workflows/w.yml", aliasFixture)[0]),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", aliasFixture))
);

const plainContinuationFixture = `
jobs:
    build:
        steps:
            - name: Step
              run: echo hi &&
                  echo \${{ secrets.BOT_APP_PRIVATE_KEY }}
`;
ok(
	"fixture: a plain run: scalar's continuation lines are scanned",
	violationsFor("x/.github/workflows/w.yml", plainContinuationFixture).length === 1,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", plainContinuationFixture))
);

const bracketSecretFixture = `
jobs:
    build:
        env:
            BOT_APP_CLIENT_ID: \${{ secrets['BOT_APP_CLIENT_ID'] }}
        steps:
            - name: Step
              run: echo hi
`;
ok(
	"fixture: secrets[ bracket syntax in a job-level env is flagged",
	violationsFor("x/.github/workflows/w.yml", bracketSecretFixture).length === 1
);

const bracesInExpressionFixture = `
jobs:
    build:
        steps:
            - name: Step
              run: |
                  KEY="\${{ join('}}', secrets.BOT_APP_PRIVATE_KEY) }}"
`;
ok(
	"fixture: an expression containing }} in a string literal is not truncated",
	violationsFor("x/.github/workflows/w.yml", bracesInExpressionFixture).length === 1,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", bracesInExpressionFixture))
);

const usesStepEnvFixture = `
jobs:
    build:
        steps:
            - name: Build and Test
              uses: CLDMV/.github/.github/actions/npm/jobs/build-and-test@v4
              env:
                BOT_APP_PRIVATE_KEY: \${{ secrets.BOT_APP_PRIVATE_KEY }}
`;
ok(
	"fixture: credentials in a uses: step's env are flagged (they reach every nested step)",
	violationsFor("x/.github/workflows/w.yml", usesStepEnvFixture).length === 1,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", usesStepEnvFixture))
);

const usesStepEnvAllowlistedFixture = `
jobs:
    build:
        steps:
            - name: Create App token
              uses: CLDMV/.github/.github/actions/github/steps/create-app-token@v4
              env:
                BOT_APP_PRIVATE_KEY: \${{ secrets.BOT_APP_PRIVATE_KEY }}
`;
ok(
	"fixture: credentials in a token-minting step's env are allowed",
	violationsFor("x/.github/workflows/w.yml", usesStepEnvAllowlistedFixture).length === 0
);

const usesStepEnvKeyMaterialFixture = `
jobs:
    build:
        steps:
            - name: Build and Test
              uses: CLDMV/.github/.github/actions/npm/jobs/build-and-test@v4
              env:
                PRIVATE_KEY: \${{ env.BOT_APP_PRIVATE_KEY }}
`;
ok(
	"fixture: key material via an expression in a uses: step's env is flagged",
	violationsFor("x/.github/workflows/w.yml", usesStepEnvKeyMaterialFixture).length === 1
);

const flowEnvFixture = `
jobs:
    build:
        env: { BOT_APP_CLIENT_ID: "\${{ secrets.BOT_APP_CLIENT_ID }}" }
        steps:
            - name: Step
              run: echo hi
`;
ok(
	"fixture: a flow-mapping job-level env with a secret is flagged",
	violationsFor("x/.github/workflows/w.yml", flowEnvFixture).length === 1
);

const wholeEnvExpressionFixture = `
jobs:
    build:
        env: \${{ fromJSON(secrets.ALL_ENV) }}
        steps:
            - name: Step
              run: echo hi
`;
ok(
	"fixture: a whole-env expression referencing secrets is flagged",
	violationsFor("x/.github/workflows/w.yml", wholeEnvExpressionFixture).length === 1
);

const containerEnvFixture = `
jobs:
    build:
        container:
            image: node:22
            env:
                BOT_APP_CLIENT_ID: \${{ secrets.BOT_APP_CLIENT_ID }}
        steps:
            - name: Step
              run: echo hi
`;
ok("fixture: a container env with a secret is flagged", violationsFor("x/.github/workflows/w.yml", containerEnvFixture).length === 1);

const servicesEnvFixture = `
jobs:
    build:
        services:
            db:
                image: postgres:16
                env:
                    POSTGRES_PASSWORD: \${{ secrets.DB_PASSWORD }}
        steps:
            - name: Step
              run: echo hi
`;
ok("fixture: a services env with a secret is flagged", violationsFor("x/.github/workflows/w.yml", servicesEnvFixture).length === 1);

const scriptFixture = `
jobs:
    build:
        steps:
            - uses: actions/github-script@v8
              with:
                  script: |
                      const k = "\${{ secrets.BOT_APP_PRIVATE_KEY }}";
`;
ok("fixture: key material in a github-script script: is flagged", violationsFor("x/.github/workflows/w.yml", scriptFixture).length === 1);

// ── Scan the repo ───────────────────────────────────────────────────────────

const workflowsDir = here;
const actionsDir = path.join(here, "..", "actions");

const files = [];
for (const name of readdirSync(workflowsDir).sort()) {
	if (name.endsWith(".yml") || name.endsWith(".yaml")) files.push(path.join(workflowsDir, name));
}
const collectActions = (dir) => {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) collectActions(p);
		else if (entry.name === "action.yml" || entry.name === "action.yaml") files.push(p);
	}
};
collectActions(actionsDir);

const violations = [];
for (const file of files) scanFile(file, readFileSync(file, "utf8"), violations);

if (violations.length) {
	console.log(`\n${violations.length} credential-scope violation(s):`);
	for (const violation of violations) console.log(`  ${violation}`);
}
assert.equal(violations.length, 0, "no credential outside the token-minting steps");
console.log(`\nScanned ${files.length} YAML files: no secret outside a job-level env or a run: expression`);

if (failures) {
	console.log(`\n${failures} fixture failure(s)`);
	process.exit(1);
}
console.log("All credential-scope tests passed");
