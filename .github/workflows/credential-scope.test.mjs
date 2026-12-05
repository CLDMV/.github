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
// The check flags key material — `secrets` references and private-key /
// passphrase expressions. A token already minted and passed through a step
// output (`steps.*.outputs.token`) is not flagged.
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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const actionsDir = path.join(here, "..", "actions");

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
		match: /^(?:\.\/|CLDMV\/\.github\/\.github\/)actions\/github\/steps\/create-app-token(@[\w.-]+)?$/,
		envNames: /^BOT_APP_(CLIENT_ID|PRIVATE_KEY)$/,
		reason: "create-app-token resolves its fallback credentials in the check-app step's env"
	},
	{
		match: /^(?:\.\/|CLDMV\/\.github\/\.github\/)actions\/community\/jobs\/release-notifier(@[\w.-]+)?$/,
		envNames: /_WEBHOOK$/,
		reason:
			"release-notifier reads its <TYPE>_<KIND>_<VIS>_WEBHOOK variables from the environment by contract (its action.yml documents the secret names); there is no input path for them"
	},
	{
		match: /^(?:\.\/|CLDMV\/\.github\/\.github\/)actions\/common\/jobs\/publish-gh-pages(@[\w.-]+)?$/,
		envNames: /^TAGGER_(NAME|EMAIL)$/,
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
	if (filePath.includes(`${path.sep}actions${path.sep}`)) {
		// A composite action's run: step must declare its shell; GitHub
		// rejects the action when it loads without one.
		const runs = root.entries.find((e) => e.key === "runs" && e.val && e.val.t === "map");
		const stepsEntry = runs && runs.val.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
		if (stepsEntry) {
			for (const step of stepsEntry.val.items) {
				if (!step || step.t !== "map") continue;
				const runEntry = step.entries.find((e) => e.key === "run" && e.val && e.val.t === "scalar");
				if (!runEntry) continue;
				const shellEntry = step.entries.find((e) => e.key === "shell");
				if (!shellEntry || !shellEntry.val || shellEntry.val.t !== "scalar" || !shellEntry.val.value.trim()) {
					violations.push(`${filePath}:${runEntry.line}: a composite run: step without shell:`);
				}
			}
		}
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
		// calls, so it may not carry credentials unless the target is an
		// allowlisted action and the env name is one that action reads by
		// contract. A scalar env value (flow mapping or whole-env expression)
		// has no names to scope, so it is flagged on any uses: step.
		if (entry.key === "steps" && entry.val && entry.val.t === "seq") {
			for (const step of entry.val.items) {
				if (!step || step.t !== "map") continue;
				const usesEntry = step.entries.find((e) => e.key === "uses" && e.val && e.val.t === "scalar");
				if (!usesEntry) continue;
				const uses = usesEntry.val.value;
				const allowed = ENV_FALLBACK_ALLOWLIST.find((a) => a.match.test(uses));
				const envEntry = step.entries.find((e) => e.key === "env");
				if (!envEntry || !envEntry.val) continue;
				if (envEntry.val.t === "map") {
					for (const { key, val, line } of envEntry.val.entries) {
						if (!interpolatesKeyMaterial(val && val.t === "scalar" ? val.value : "")) continue;
						if (allowed && allowed.envNames.test(key)) continue;
						violations.push(`${filePath}:${line}: key material in the env of the '${uses}' step's entry '${key}'`);
					}
				} else if (envEntry.val.t === "scalar" && interpolatesKeyMaterial(envEntry.val.value)) {
					violations.push(`${filePath}:${envEntry.val.line}: key material in the env of the '${uses}' step`);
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
	checkPersistedCredentials(filePath, root, violations);
	checkCacheInCredentialJobs(filePath, root, violations);
	checkArtifactExecutionInCredentialJobs(filePath, root, violations);
}

/**
 * The write scopes a job's `permissions:` block grants, falling back to the
 * workflow-level block when the job declares none.
 * @private
 */
function grantedScopes(job, workflowLevel) {
	const permEntry = job && job.entries.find((e) => e.key === "permissions" && e.val && e.val.t === "map");
	const src = permEntry || workflowLevel;
	const granted = new Set();
	if (!src) return granted;
	for (const { key, val } of src.val.entries) {
		const value = val && val.t === "scalar" ? val.value.trim() : "";
		if (value === "write" || value === "read-write") granted.add(String(key));
	}
	return granted;
}

/**
 * A shared notion of "this job holds a credential": a write scope granted to
 * it (or the workflow), secrets referenced anywhere in it, or a token-minting
 * step inside it. Used by rules R3 and R4.
 * @private
 */
function jobHoldsCredential(job, all, granted, root) {
	if (granted.has("id-token") || granted.size > 0) return true;
	// The token-mint check looks at the JOB'S OWN steps only: a mint nested
	// inside the umbrella workspace-install composite is that action's own
	// read-only fetch token, env-scoped to it, not a credential the job's
	// other steps can reach.
	const ownSteps = (job.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq")?.val.items || []).filter(
		(step) => step && step.t === "map"
	);
	if (
		ownSteps.some((step) =>
			step.entries.some((e) => e.key === "uses" && e.val && e.val.t === "scalar" && /create-(github-)?app-token/.test(e.val.value))
		)
	)
		return true;
	// A job-level or workflow-level env: block that references secrets is a
	// credential the whole job can reach.
	const envNodeMentions = (node) => {
		if (!node || typeof node !== "object") return false;
		if (node.t === "scalar") return /secrets[.[]/.test(node.value || "");
		if (node.t === "map") return node.entries.some(({ val }) => envNodeMentions(val));
		if (node.t === "seq") return node.items.some(envNodeMentions);
		return false;
	};
	const jobEnv = job.entries.find((e) => e.key === "env");
	const wfEnv = root.entries.find((e) => e.key === "env");
	if (envNodeMentions(jobEnv?.val) || envNodeMentions(wfEnv?.val)) return true;
	// The umbrella workspace-install step's App credentials are scoped to that
	// action alone (it fetches other repos read-only through env-based git
	// auth, and the workspace install's environment filter drops everything
	// naming a credential — PRIVATE_KEY, PASSPHRASE, _TOKEN — so the pnpm
	// child never sees the key); they do not make the whole job a credential
	// holder for these rules — the caches and artifacts the job uses stay its own.
	const installSteps = new Set(
		all
			.filter(({ step }) =>
				step.entries.some((e) => e.key === "uses" && e.val && e.val.t === "scalar" && /workspace-install@/.test(e.val.value))
			)
			.map(({ step }) => step)
	);
	const mentionsOutside = (node) => {
		if (!node || typeof node !== "object") return false;
		if (node.t === "scalar") return /secrets[.[]/.test(node.value || "");
		if (node.t === "map") return node.entries.some(({ val }) => mentionsOutside(val));
		if (node.t === "seq") return node.items.some(mentionsOutside);
		return false;
	};
	for (const { step } of all) {
		if (installSteps.has(step)) continue;
		if (mentionsOutside(step)) {
			return true;
		}
	}
	return false;
}

/**
 * R3 findings that are accepted, with the reason. Keyed like the
 * persisted-credentials allowlist. An entry that no longer matches a live
 * violation fails the run.
 * @private
 */
const CACHE_CREDENTIAL_ALLOWLIST = [
	// These jobs restore and save their caches inside the same job that runs
	// the build (the release-PR jobs are a separate task), so no unprivileged
	// job in their runs writes what they restore:
	// the build legs (build-and-test, bundle-size, type-check, extra-os)
	// restore and save their caches in the same job that runs the build — no
	// privilege boundary is crossed inside one job.
	{
		match: /^reusable-build-and-test\.yml:build-and-test$/,
		reason: "the build leg restores and saves its cache in the same job that runs the build — no unprivileged job in that run writes it"
	},
	{
		match: /^reusable-bundle-size\.yml:build-base$/,
		reason: "the cache is restored and saved in the same job that runs the build; no unprivileged job in that run writes it"
	},
	{
		match: /^reusable-bundle-size\.yml:build-head$/,
		reason: "the cache is restored and saved in the same job that runs the build; no unprivileged job in that run writes it"
	},
	{
		match: /^workflow-ci\.yml:extra-os$/,
		reason: "the cache is restored and saved in the same job that runs the build; no unprivileged job in that run writes it"
	},
	{
		match: /^reusable-publishing\.yml:create-release$/,
		reason: "the release job restores its build cache in the same job that runs the build; no unprivileged job in that run writes it"
	},

	{
		match: /^reusable-publishing\.yml:publish-extras$/,
		reason: "the satellite pack restores its cache in the same job that runs the pack; no unprivileged job in that run writes it"
	},
	{
		match: /^reusable-release-management\.yml:create-release-pr$/,
		reason: "the cache is restored and saved in the same job that runs the build; no unprivileged job in that run writes it"
	},
	{
		match: /^workflow-next-release\.yml:create$/,
		reason: "the cache is restored and saved in the same job that runs the build; no unprivileged job in that run writes it"
	},
	{
		match: /^workflow-next-release\.yml:refresh$/,
		reason: "the cache is restored and saved in the same job that runs the build; no unprivileged job in that run writes it"
	},
	{
		match: /^workflow-hotfixes-release\.yml:create$/,
		reason: "the cache is restored and saved in the same job that runs the build; no unprivileged job in that run writes it"
	},
	{
		match: /^workflow-hotfixes-release\.yml:refresh$/,
		reason: "the cache is restored and saved in the same job that runs the build; no unprivileged job in that run writes it"
	},
	{
		match: /^workflow-release\.yml:update-existing-pr$/,
		reason: "the release-PR jobs are a separate task; the cache restore happens in the same job that runs the build"
	},
	{
		match: /^workflow-docker-publish\.yml:build-and-push$/,
		reason: "the docker build restores the node cache in the same job that builds the image; no unprivileged job in that run writes it"
	},
	{
		match: /^workflow-sync-org-labels\.yml:sync-labels$/,
		reason: "the label sync restores the node cache in the same job that runs the scripts; no unprivileged job in that run writes it"
	}
];

/** Fails the run when an R3 allowlist entry no longer matches a live violation. */
function checkDeadCacheAllowlistEntries(violations) {
	for (const entry of CACHE_CREDENTIAL_ALLOWLIST) {
		if (!entry.used) violations.push(`stale cache-credential allowlist entry: ${entry.match} (${entry.reason})`);
	}
}

/**
 * Rule R3: a job that holds a credential restores no cache an unprivileged
 * job could have written — no actions/cache, no build-cache step, no
 * setup-node with a `cache:` input.
 * @private
 */
function checkCacheInCredentialJobs(filePath, root, violations) {
	const workflowLevel = root.entries.find((e) => e.key === "permissions" && e.val && e.val.t === "map");
	const jobs = root.entries.find((e) => e.key === "jobs" && e.val && e.val.t === "map");
	if (!jobs) return;
	for (const { key: jobName, val: job } of jobs.val.entries) {
		if (!job || job.t !== "map") continue;
		const stepsEntry = job.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
		if (!stepsEntry) continue;
		const all = [];
		collectSteps(stepsEntry.val.items, new Set(), all, undefined);
		if (!jobHoldsCredential(job, all, grantedScopes(job, workflowLevel), root)) continue;
		for (const { step } of all) {
			const usesEntry = step.entries.find((e) => e.key === "uses" && e.val && e.val.t === "scalar");
			const uses = usesEntry ? usesEntry.val.value : "";
			let violation = "";
			if (/actions\/cache(@|\/restore@)|steps\/build-cache@/.test(uses)) {
				violation = `${filePath}: job '${jobName}' restores a cache (actions/cache or build-cache) while holding a credential`;
			} else if (/setup-node@/.test(uses)) {
				const withEntry = step.entries.find((e) => e.key === "with" && e.val && e.val.t === "map");
				const withNode = withEntry ? withEntry.val : null;
				const cacheEntry = withNode && withNode.entries.find((e) => e.key === "cache" && e.val && e.val.t === "scalar");
				const pmCache = withNode && withNode.entries.find((e) => e.key === "package-manager-cache" && e.val && e.val.t === "scalar");
				// setup-node restores the package-manager cache whenever the
				// input is left on (default true) or set explicitly with
				// `cache:`; a credential job must turn both off.
				// An inner step's `${{ inputs.… }}` inherits the caller's value, which was checked at the outer step.
				const pmCacheOn = !pmCache || (pmCache.val.value.trim() !== "false" && !/^\$\{\{\s*inputs\./.test(pmCache.val.value.trim()));
				if ((cacheEntry && cacheEntry.val.value.trim() && cacheEntry.val.value.trim() !== "''") || pmCacheOn) {
					violation = `${filePath}: job '${jobName}' restores the setup-node package cache while holding a credential (set package-manager-cache: false)`;
				}
			}
			if (!violation) continue;
			const allowed = CACHE_CREDENTIAL_ALLOWLIST.find((a) => a.match.test(`${path.relative(here, filePath)}:${jobName}`));
			if (allowed) {
				allowed.used = true;
				continue;
			}
			violations.push(violation);
		}
	}
}

/**
 * R4 findings that are accepted, with the reason. An entry that no longer
 * matches a live violation fails the run.
 * @private
 */
const ARTIFACT_CREDENTIAL_ALLOWLIST = [
	{
		match: /^reusable-publishing\.yml:publish-extras$/,
		reason:
			"the satellite pack executes from the downloaded artifact in the same job that packs and publishes it; the pack job split lands with the next publish-flow change"
	}
];

/** Fails the run when an R4 allowlist entry no longer matches a live violation. */
function checkDeadArtifactAllowlistEntries(violations) {
	for (const entry of ARTIFACT_CREDENTIAL_ALLOWLIST) {
		if (!entry.used) violations.push(`stale artifact-credential allowlist entry: ${entry.match} (${entry.reason})`);
	}
}

/**
 * Rule R4: in a job that holds a credential, nothing after a
 * `download-artifact` step may execute from the downloaded path — the
 * artifact is data. Flags an interpreter or package-manager invocation whose
 * argument sits inside the download path, or a local `uses: ./<downloaded>`.
 * @private
 */
function checkArtifactExecutionInCredentialJobs(filePath, root, violations) {
	const workflowLevel = root.entries.find((e) => e.key === "permissions" && e.val && e.val.t === "map");
	const jobs = root.entries.find((e) => e.key === "jobs" && e.val && e.val.t === "map");
	if (!jobs) return;
	for (const { key: jobName, val: job } of jobs.val.entries) {
		if (!job || job.t !== "map") continue;
		const stepsEntry = job.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
		if (!stepsEntry) continue;
		const all = [];
		collectSteps(stepsEntry.val.items, new Set(), all, undefined);
		if (!jobHoldsCredential(job, all, grantedScopes(job, workflowLevel), root)) continue;
		let downloadPaths = [];
		let seenDownload = false;
		for (const { step } of all) {
			const usesEntry = step.entries.find((e) => e.key === "uses" && e.val && e.val.t === "scalar");
			const uses = usesEntry ? usesEntry.val.value : "";
			if (/download-artifact@/.test(uses)) {
				seenDownload = true;
				const withEntry = step.entries.find((e) => e.key === "with" && e.val && e.val.t === "map");
				const pathEntry = withEntry && withEntry.val.entries.find((e) => e.key === "path" && e.val && e.val.t === "scalar");
				const downloadPath = pathEntry ? pathEntry.val.value.trim() : "";
				// The workspace root (the download default) is tracked too: an
				// artifact downloaded to the root is exactly as untrusted.
				downloadPaths.push(downloadPath || ".");
				continue;
			}
			if (!seenDownload || downloadPaths.length === 0) continue;
			const inDownloaded = (text) =>
				downloadPaths.some((p) => {
					const base = String(p).replace(/\/+$/, "");
					return text.includes(`${base}/`) || text.includes(`"${base}"`) || text.includes(`'${base}'`);
				});
			const runEntry = step.entries.find((e) => e.key === "run" && e.val && e.val.t === "scalar");
			let violation = "";
			if (runEntry && inDownloaded(runEntry.val.value)) {
				for (const line of runEntry.val.value.split("\n")) {
					if (line.trim().startsWith("#")) continue;
					// An interpreter invocation touching the download path, OR the
					// downloaded file itself as the command word (`./dl/x`,
					// `"$DIR"/x`, "${{ runner.temp }}/…/x`).
					const command = line.trim().split(/\s+/)[0] || "";
					const direct = inDownloaded(command) || inDownloaded(command.replace(/^["']|["']$/g, ""));
					if (
						(/\b(?:node|bash|sh|npm|npx|pnpm|yarn|make|python3?|bun|deno|source|git)\s/.test(line) || direct) &&
						(inDownloaded(line) || direct)
					) {
						violation = `${filePath}: job '${jobName}' executes from the downloaded artifact path (${downloadPaths.join(", ")}) while holding a credential`;
						break;
					}
				}
			}
			if (usesEntry && /^\.\//.test(uses) && inDownloaded(uses)) {
				violation = `${filePath}: job '${jobName}' runs a local action from the downloaded artifact path (${downloadPaths.join(", ")}) while holding a credential`;
			}
			if (violation) {
				const allowed = ARTIFACT_CREDENTIAL_ALLOWLIST.find((a) => a.match.test(`${path.relative(here, filePath)}:${jobName}`));
				if (allowed) {
					allowed.used = true;
					continue;
				}
				violations.push(violation);
			}
		}
	}
}

/** Fails the run when an allowlist entry no longer matches any violating job. */
function checkDeadAllowlistEntries(violations) {
	for (const entry of PERSISTED_CREDENTIALS_ALLOWLIST) {
		if (!entry.used) violations.push(`stale allowlist entry: ${entry.match} (${entry.reason})`);
	}
}

// ── Jobs that run repo code must not keep persisted credentials ─────────────

// Repo code is anything that executes the repo's scripts or installs its
// dependencies: any `run:` step, or a `uses:` of an action that runs package
// manager or test/build commands against the checkout.
const REPO_CODE_USES = /run-tests|build-project|install-dependencies|workspace-install|build-and-test|assemble-workspace|create-package/;
const CHECKOUT_USES = /actions\/checkout@|steps\/checkout-code/;

/**
 * Jobs whose checkout may keep persisted credentials, with the reason. Keyed
 * on `<file relative to .github/workflows>:<job name>`. An entry that no
 * longer matches any violating job fails the run, so dead exemptions get
 * removed.
 */
const PERSISTED_CREDENTIALS_ALLOWLIST = [
	// Each entry describes what the job runs with a persisted checkout and how
	// (or whether) it authenticates anything afterwards.
	{
		match: /^reusable-bundle-size\.yml:build-base$/,
		reason: "installs and builds the package to measure its bundle size with a persisted checkout; the job pushes nothing"
	},
	{
		match: /^reusable-bundle-size\.yml:build-head$/,
		reason: "installs and builds the package to measure its bundle size with a persisted checkout; the job pushes nothing"
	},
	{
		match: /^reusable-docs-publish\.yml:publish$/,
		reason: "installs and builds the docs site with a persisted checkout; the gh-pages push clones with its own token-bearing URL"
	},
	{
		match: /^reusable-publishing\.yml:create-release$/,
		reason: "installs and builds the release artifacts with a persisted checkout; release pushes authenticate with their own App token"
	},
	{
		match: /^reusable-publishing\.yml:publish-extras$/,
		reason: "installs and builds the satellite packages with a persisted checkout; the publishes authenticate with their own tokens"
	},
	{
		match: /^reusable-publishing\.yml:detect-version$/,
		reason: "reads the package version from a persisted checkout and runs a shell script; nothing authenticates against git"
	},
	{
		match: /^reusable-publishing\.yml:publish-npm$/,
		reason: "checks out with a persisted credential and publishes the packages; the publish authenticates with its own token"
	},
	{
		match: /^reusable-publishing\.yml:publish-github-packages$/,
		reason: "checks out with a persisted credential and publishes the packages; the publish authenticates with its own token"
	},
	{
		match: /^reusable-publishing\.yml:update-version-tags$/,
		reason: "checks out with a persisted credential to update the rolling version tags; the push authenticates with its own App token"
	},
	{
		match: /^reusable-release-management\.yml:create-release-pr$/,
		reason:
			"checks out with a persisted credential to prepare the release PR; the PR is opened and merged through the API with its own token"
	},
	{
		match: /^reusable-tag-health\.yml:setup-shared$/,
		reason: "checks out with a persisted credential and prepares the shared tag-health state; pushes authenticate with their own App token"
	},
	{
		match: /^reusable-tag-health\.yml:unified-summarize-results$/,
		reason: "summarizes tag-health results from a persisted checkout; the job pushes nothing"
	},
	{
		match: /^reusable-tag-health\.yml:unified-update-major-minor$/,
		reason: "checks out with a persisted credential to align the major version tags; tag pushes authenticate with their own App token"
	},
	{
		match: /^reusable-tag-health\.yml:unified-fix-orphaned-releases$/,
		reason: "checks out with a persisted credential to fix orphaned releases; release writes go through the API with their own App token"
	},
	{
		match: /^reusable-tag-health\.yml:unified-fix-orphaned-tags$/,
		reason: "checks out with a persisted credential to fix orphaned tags; tag pushes authenticate with their own App token"
	},
	{
		match: /^reusable-tag-health\.yml:unified-fix-bot-signatures$/,
		reason: "checks out with a persisted credential to re-sign bot tags; tag pushes authenticate with their own App token"
	},
	{
		match: /^reusable-tag-health\.yml:unified-fix-unsigned-tags$/,
		reason: "checks out with a persisted credential to sign unsigned tags; tag pushes authenticate with their own App token"
	},
	{
		match: /^reusable-tag-health\.yml:unified-fix-misaligned-major-tags$/,
		reason: "checks out with a persisted credential to realign major version tags; tag pushes authenticate with their own App token"
	},
	{
		match: /^workflow-hotfixes-release\.yml:create$/,
		reason: "checks out with a persisted credential to assemble the release PR; PR writes go through the API with their own token"
	},
	{
		match: /^workflow-hotfixes-release\.yml:refresh$/,
		reason: "checks out with a persisted credential to refresh the release PR; PR writes go through the API with their own token"
	},
	{
		match: /^workflow-hotfixes-release\.yml:plan$/,
		reason: "plans the release from a persisted checkout and runs shell scripts; the job pushes nothing"
	},
	{
		match: /^workflow-next-release\.yml:create$/,
		reason: "checks out with a persisted credential to assemble the release PR; PR writes go through the API with their own token"
	},
	{
		match: /^workflow-next-release\.yml:refresh$/,
		reason: "checks out with a persisted credential to refresh the release PR; PR writes go through the API with their own token"
	},
	{
		match: /^workflow-next-release\.yml:plan$/,
		reason: "plans the release from a persisted checkout and runs shell scripts; the job pushes nothing"
	},
	{
		match: /^workflow-release\.yml:update-existing-pr$/,
		reason: "checks out with a persisted credential to update the release PR; the merge goes through the API with its own token"
	},
	{ match: /^workflow-release\.yml:detect-release$/, reason: "reads the release commit from a persisted checkout; the job pushes nothing" },
	{
		match: /^local-ci\.yml:validate$/,
		reason: "runs this repo's own CI scripts against its own changes with a persisted checkout; the job pushes nothing"
	},
	{
		match: /^local-pages\.yml:build$/,
		reason: "installs the Jekyll bundle and builds the docs site with a persisted checkout; the gh-pages push uses its own token"
	},
	{
		match: /^local-pending-release-reminder\.yml:remind$/,
		reason:
			"checks out with a persisted credential to compose the pending-release reminder; posts go through the API with their own App token"
	},
	{
		match: /^local-v4-bootstrap\.yml:bootstrap$/,
		reason: "checks out with a persisted credential and applies the org bootstrap; repo updates go through the API with their own App token"
	},
	{
		match: /^build-runner-image\.yml:build$/,
		reason: "builds and pushes the runner container image with docker; the checkout credential is not used for the push"
	},
	{
		match: /^reusable-codeql\.yml:analyze$/,
		reason: "checks out with a persisted credential for the CodeQL analysis; the SARIF upload authenticates with its own token"
	},
	{
		match: /^reusable-dependency-review\.yml:review$/,
		reason:
			"checks out with a persisted credential and runs a dependency-review script; the review posts through the API with its own App token"
	},
	{
		match: /^reusable-provenance\.yml:subjects$/,
		reason: "reads build artifacts from a persisted checkout to compute the provenance subjects; the job pushes nothing"
	},
	{
		match: /^workflow-feature-pr\.yml:open-pr$/,
		reason: "checks out with a persisted credential to prepare the PR; the PR opens through the API with its own App token"
	},
	{
		match: /^workflow-next-reset\.yml:sync-branches$/,
		reason: "checks out with a persisted credential to reset the integration branches; the push authenticates with its own App token"
	},
	{
		match: /^workflow-header-conflicts\.yml:resolve$/,
		reason: "checks out with a persisted credential to resolve header conflicts; merges and pushes authenticate with their own App tokens"
	},
	{
		match: /^workflow-sync-org-labels\.yml:sync-labels$/,
		reason: "checks out with a persisted credential to sync the org labels; label writes go through the API with their own App token"
	},
	{
		match: /^workflow-sync-release-notes\.yml:sync$/,
		reason:
			"checks out with a persisted credential to sync the release notes; release and tag writes go through the API with their own App token"
	},
	{
		match: /^workflow-docker-publish\.yml:build-and-push$/,
		reason: "builds and pushes the container image with docker; the checkout credential is not used for the push"
	}
];

/** The steps of the composite action a `uses:` value points at, or null. */
const actionStepsCache = new Map();
function actionSteps(uses) {
	const match = uses.match(/^(?:\.\/|CLDMV\/\.github\/\.github\/)actions\/(.+?)(@[\w.-]+)?$/);
	if (!match) return null;
	const key = match[1];
	if (actionStepsCache.has(key)) return actionStepsCache.get(key);
	actionStepsCache.set(key, null); // cycle guard
	const file = path.join(actionsDir, key, "action.yml");
	let steps = null;
	if (existsSync(file)) {
		try {
			const actionRoot = parseYaml(readFileSync(file, "utf8"));
			const runs = actionRoot.entries.find((e) => e.key === "runs" && e.val && e.val.t === "map");
			const stepsEntry = runs && runs.val.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
			steps = stepsEntry ? stepsEntry.val.items : null;
		} catch {
			steps = null;
		}
	}
	actionStepsCache.set(key, steps);
	return steps;
}

/**
 * A step's effective persist-credentials value. The caller's value flows into
 * a nested checkout only when the inner step passes it through literally
 * (`${{ inputs.persist-credentials }}`); otherwise the inner step's own value
 * applies, and an absent value means the action's default (keep them).
 */
function withPersist(step, inherited) {
	const withEntry = step.entries.find((e) => e.key === "with" && e.val && e.val.t === "map");
	const persistEntry = withEntry && withEntry.val.entries.find((e) => e.key === "persist-credentials" && e.val && e.val.t === "scalar");
	if (!persistEntry) return "true";
	const value = persistEntry.val.value.trim();
	if (/^\$\{\{\s*inputs\.persist-credentials\s*\}\}$/.test(value)) return inherited;
	return value;
}

function collectSteps(steps, visited, out, inheritedPersist) {
	for (const step of steps || []) {
		if (!step || step.t !== "map") continue;
		const persist = withPersist(step, inheritedPersist);
		out.push({ step, persist });
		const usesEntry = step.entries.find((e) => e.key === "uses" && e.val && e.val.t === "scalar");
		const uses = usesEntry ? usesEntry.val.value : "";
		if (/\.github\/workflows\//.test(uses)) continue; // a called workflow's own jobs are scanned directly
		const inner = actionSteps(uses);
		if (inner && !visited.has(uses)) {
			visited.add(uses);
			collectSteps(inner, visited, out, persist);
		}
	}
}

function jobRunsRepoCode(steps) {
	return steps.some(({ step }) => {
		const usesEntry = step.entries.find((e) => e.key === "uses" && e.val && e.val.t === "scalar");
		if (usesEntry && REPO_CODE_USES.test(usesEntry.val.value)) return true;
		return step.entries.some((e) => e.key === "run" && e.val && e.val.t === "scalar");
	});
}

function checkPersistedCredentials(filePath, root, violations) {
	const jobs = root.entries.find((e) => e.key === "jobs" && e.val && e.val.t === "map");
	if (!jobs) return;
	for (const { key: jobName, val: job } of jobs.val.entries) {
		if (!job || job.t !== "map") continue;
		const stepsEntry = job.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
		if (!stepsEntry) continue;
		const all = [];
		collectSteps(stepsEntry.val.items, new Set(), all, undefined);
		if (!jobRunsRepoCode(all)) continue;
		for (const { step, persist } of all) {
			const usesEntry = step.entries.find((e) => e.key === "uses" && e.val && e.val.t === "scalar");
			if (!usesEntry || !CHECKOUT_USES.test(usesEntry.val.value)) continue;
			if (persist === "false") continue;
			const jobKey = `${path.relative(here, filePath)}:${jobName}`;
			const allowed = PERSISTED_CREDENTIALS_ALLOWLIST.find((a) => a.match.test(jobKey));
			if (allowed) {
				allowed.used = true;
				continue;
			}
			violations.push(`${filePath}: job '${jobName}' runs repo code with persisted checkout credentials (${usesEntry.val.value})`);
		}
	}
}

// The build-and-test composite revokes its embedded-tests fetch token only
// when it came from the bot App: create-app-token's token output falls back
// to the workflow's GITHUB_TOKEN, which must not be revoked.
const buildAndTestRoot = parseYaml(readFileSync(path.join(actionsDir, "npm/jobs/build-and-test/action.yml"), "utf8"));
const buildAndTestSteps = buildAndTestRoot.entries
	.find((e) => e.key === "runs" && e.val && e.val.t === "map")
	.val.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq").val.items;
const embeddedRevokeStep = buildAndTestSteps.find(
	(step) => step && step.t === "map" && step.entries.some((e) => e.key === "run" && e.val && e.val.value.includes("revoke-embedded-token"))
);
const embeddedRevokeIf = embeddedRevokeStep && embeddedRevokeStep.entries.find((e) => e.key === "if" && e.val && e.val.t === "scalar");
ok(
	"the embedded-tests token revoke only runs for a real App token",
	Boolean(embeddedRevokeIf) &&
		embeddedRevokeIf.val.value.includes("using_app_token == 'true'") &&
		embeddedRevokeIf.val.value.includes("always()"),
	embeddedRevokeIf ? embeddedRevokeIf.val.value : "no revoke step found"
);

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
	violationsFor("x/.github/workflows/w.yml", usesStepEnvFixture).some((v) => v.includes("key material in the env")),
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

const usesStepEnvScalarFixture = `
jobs:
    build:
        steps:
            - name: Build and Test
              uses: CLDMV/.github/.github/actions/npm/jobs/build-and-test@v4
              env: \${{ fromJSON(secrets.ALL_ENV) }}
`;
ok(
	"fixture: a scalar env value carrying key material on a uses: step is flagged",
	violationsFor("x/.github/workflows/w.yml", usesStepEnvScalarFixture).some((v) => v.includes("key material in the env")),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", usesStepEnvScalarFixture))
);

const cacheCredentialFixture = `
on:
    workflow_call:
permissions:
    contents: read
jobs:
    build:
        runs-on: ubuntu-latest
        permissions:
            contents: write
        steps:
            - name: Cache
              uses: actions/cache@v4
              with:
                  path: ~/.cache
                  key: k
            - name: Node
              uses: actions/setup-node@v6
              with:
                  node-version: lts/*
                  cache: npm
`;
ok(
	"fixture: a job holding a credential restoring actions/cache and the setup-node cache is flagged",
	violationsFor("x/.github/workflows/w.yml", cacheCredentialFixture).filter((v) => v.includes("while holding a credential")).length === 2,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", cacheCredentialFixture))
);

const cacheUnprivilegedFixture = `
on:
    workflow_call:
jobs:
    build:
        runs-on: ubuntu-latest
        steps:
            - name: Cache
              uses: actions/cache@v4
              with:
                  path: ~/.cache
                  key: k
`;
ok(
	"fixture: a job with no credential may restore caches",
	violationsFor("x/.github/workflows/w.yml", cacheUnprivilegedFixture).length === 0,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", cacheUnprivilegedFixture))
);

const cacheNoCacheInputFixture = `
on:
    workflow_call:
jobs:
    build:
        runs-on: ubuntu-latest
        permissions:
            contents: write
        steps:
            - name: Node
              uses: actions/setup-node@v6
              with:
                  node-version: lts/*
`;
ok(
	"fixture: setup-node with no cache input still auto-caches (v5+ default)",
	violationsFor("x/.github/workflows/w.yml", cacheNoCacheInputFixture).some((v) => v.includes("set package-manager-cache: false")),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", cacheNoCacheInputFixture))
);

const cacheDisabledFixture = `
on:
    workflow_call:
jobs:
    build:
        runs-on: ubuntu-latest
        permissions:
            contents: write
        steps:
            - name: Node
              uses: actions/setup-node@v6
              with:
                  node-version: lts/*
                  package-manager-cache: "false"
`;
ok(
	"fixture: package-manager-cache: false disables the auto-cache",
	violationsFor("x/.github/workflows/w.yml", cacheDisabledFixture).length === 0,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", cacheDisabledFixture))
);

const artifactExecutionFixture = `
on:
    workflow_call:
jobs:
    publish:
        runs-on: ubuntu-latest
        permissions:
            contents: write
        steps:
            - name: Download
              uses: actions/download-artifact@v7
              with:
                  name: patch
                  path: artifact
            - name: Run the downloaded thing
              run: node artifact/apply.mjs
`;
ok(
	"fixture: executing from the downloaded artifact path in a credential job is flagged",
	violationsFor("x/.github/workflows/w.yml", artifactExecutionFixture).some((v) =>
		v.includes("executes from the downloaded artifact path")
	),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", artifactExecutionFixture))
);

const artifactDirectExecFixture = `
on:
    workflow_call:
jobs:
    publish:
        runs-on: ubuntu-latest
        permissions:
            contents: write
        steps:
            - name: Download
              uses: actions/download-artifact@v7
              with:
                  name: tool
                  path: dl
            - name: Run the downloaded tool directly
              run: ./dl/tool.sh
`;
ok(
	"fixture: executing a downloaded file as the command word is flagged",
	violationsFor("x/.github/workflows/w.yml", artifactDirectExecFixture).some((v) =>
		v.includes("executes from the downloaded artifact path")
	),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", artifactDirectExecFixture))
);

const cacheRestoreFixture = `
on:
    workflow_call:
jobs:
    build:
        runs-on: ubuntu-latest
        permissions:
            contents: write
        steps:
            - name: Restore
              uses: actions/cache/restore@v4
              with:
                  path: ~/.cache
                  key: k
`;
ok(
	"fixture: actions/cache/restore in a credential job is flagged",
	violationsFor("x/.github/workflows/w.yml", cacheRestoreFixture).some((v) =>
		v.includes("restores a cache (actions/cache or build-cache)")
	),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", cacheRestoreFixture))
);

const jobEnvSecretFixture = `
on:
    workflow_call:
jobs:
    build:
        runs-on: ubuntu-latest
        env:
            BOT_APP_PRIVATE_KEY: \${{ secrets.BOT_APP_PRIVATE_KEY }}
        steps:
            - name: Cache
              uses: actions/cache@v4
              with:
                  path: ~/.cache
                  key: k
`;
ok(
	"fixture: a job-level env block referencing secrets makes the job a credential holder",
	violationsFor("x/.github/workflows/w.yml", jobEnvSecretFixture).some((v) => v.includes("while holding a credential")),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", jobEnvSecretFixture))
);

const wfEnvSecretFixture = `
on:
    workflow_call:
env:
    BOT_APP_PRIVATE_KEY: \${{ secrets.BOT_APP_PRIVATE_KEY }}
jobs:
    build:
        runs-on: ubuntu-latest
        steps:
            - name: Cache
              uses: actions/cache@v4
              with:
                  path: ~/.cache
                  key: k
`;
ok(
	"fixture: a workflow-level env block referencing secrets makes the job a credential holder",
	violationsFor("x/.github/workflows/w.yml", wfEnvSecretFixture).some((v) => v.includes("while holding a credential")),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", wfEnvSecretFixture))
);

const artifactDataOnlyFixture = `
on:
    workflow_call:
jobs:
    publish:
        runs-on: ubuntu-latest
        permissions:
            contents: write
        steps:
            - name: Download
              uses: actions/download-artifact@v7
              with:
                  name: patch
                  path: patch
            - name: Read it as data
              run: wc -c patch/lint-format.patch
`;
ok(
	"fixture: reading the artifact as data (no interpreter on its path) passes",
	violationsFor("x/.github/workflows/w.yml", artifactDataOnlyFixture).length === 0,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", artifactDataOnlyFixture))
);

const allowlistEscapeFixture = `
jobs:
    build:
        steps:
            - name: Impostor
              uses: someone/create-app-token-and-build@v1
              env:
                BOT_APP_CLIENT_ID: \${{ secrets.BOT_APP_CLIENT_ID }}
`;
ok(
	"fixture: an unanchored lookalike action name does not match the allowlist",
	violationsFor("x/.github/workflows/w.yml", allowlistEscapeFixture).length === 1,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", allowlistEscapeFixture))
);

const allowlistNameEscapeFixture = `
jobs:
    build:
        steps:
            - name: Notify
              uses: CLDMV/.github/.github/actions/community/jobs/release-notifier@v4
              env:
                BOT_APP_PRIVATE_KEY: \${{ secrets.BOT_APP_PRIVATE_KEY }}
`;
ok(
	"fixture: an env name outside the allowlisted action's contract is flagged",
	violationsFor("x/.github/workflows/w.yml", allowlistNameEscapeFixture).length === 1,
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", allowlistNameEscapeFixture))
);

const persistedCredentialsFixture = `
jobs:
    build:
        steps:
            - name: Checkout code
              uses: actions/checkout@v6
            - name: Install dependencies
              run: npm ci
            - name: Build
              run: npm run build
`;
ok(
	"fixture: a job that installs and builds may not keep persisted checkout credentials",
	violationsFor("x/.github/workflows/w.yml", persistedCredentialsFixture).some((v) => v.includes("persisted checkout credentials")),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", persistedCredentialsFixture))
);

const tokenFreeCheckoutFixture = `
jobs:
    build:
        steps:
            - name: Checkout code
              uses: actions/checkout@v6
              with:
                  persist-credentials: "false"
            - name: Install dependencies
              run: npm ci
`;
ok(
	"fixture: a token-free checkout satisfies the install/build rule",
	violationsFor("x/.github/workflows/w.yml", tokenFreeCheckoutFixture).length === 0
);

for (const command of ["npm i", "pnpm run build", "yarn build", "npm test", "npx tsc", "make"]) {
	const probeFixture = `
jobs:
    build:
        steps:
            - name: Checkout code
              uses: actions/checkout@v6
            - name: Run
              run: ${command}
`;
	ok(
		`fixture: a run: step '${command}' counts as repo code`,
		violationsFor("x/.github/workflows/w.yml", probeFixture).some((v) => v.includes("runs repo code")),
		JSON.stringify(violationsFor("x/.github/workflows/w.yml", probeFixture))
	);
}

const runTestsNoInstallFixture = `
jobs:
    build:
        steps:
            - name: Checkout code
              uses: actions/checkout@v6
            - name: Run tests
              uses: CLDMV/.github/.github/actions/common/steps/run-tests@v4
`;
ok(
	"fixture: run-tests with no install step still counts as repo code",
	violationsFor("x/.github/workflows/w.yml", runTestsNoInstallFixture).some((v) => v.includes("runs repo code")),
	JSON.stringify(violationsFor("x/.github/workflows/w.yml", runTestsNoInstallFixture))
);

// ── Scan the repo ───────────────────────────────────────────────────────────

const workflowsDir = here;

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
checkDeadAllowlistEntries(violations);
checkDeadCacheAllowlistEntries(violations);
checkDeadArtifactAllowlistEntries(violations);

if (violations.length) {
	console.log(`\n${violations.length} credential-scope violation(s):`);
	for (const violation of violations) console.log(`  ${violation}`);
}
assert.equal(violations.length, 0, "no credential outside the token-minting steps");
console.log(`\nScanned ${files.length} YAML files: no secret outside a job-level env or a run: expression`);

// ── The lint/format publish job ─────────────────────────────────────────────
// The publish job holds the only mint in the lint-format flow; its shape is
// pinned here: no repo code, an exactly-scoped token, and a push that can
// only ever target the autofix branch — never the integration branch.
{
	const lintRoot = parseYaml(readFileSync(path.join(here, "reusable-lint-format.yml"), "utf8"));
	const lintJobs = lintRoot.entries.find((e) => e.key === "jobs" && e.val && e.val.t === "map").val.entries;
	const publish = lintJobs.find((j) => j.key === "publish");
	ok("the lint-format workflow has a publish job (no commit job)", Boolean(publish) && !lintJobs.some((j) => j.key === "commit"));
	const steps = publish.val.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq").val.items;
	ok(
		"publish runs no install, no setup-node cache, no repo script",
		!steps.some((st) => {
			const uses = st.entries?.find((e) => e.key === "uses")?.val?.value || "";
			return /install-dependencies|setup-node|workspace-install|build-project/.test(uses);
		}) &&
			!steps.some((st) => {
				const run = st.entries?.find((e) => e.key === "run")?.val?.value || "";
				return /npm (ci|install|run|test)|eval /.test(run);
			})
	);
	const mint = steps.find((st) => /create-app-token/.test(st.entries?.find((e) => e.key === "uses")?.val?.value || ""));
	const withOf = (k) => mint?.entries.find((e) => e.key === "with" && e.val?.t === "map")?.val.entries.find((e) => e.key === k)?.val?.value;
	const permissionKeys = (mint?.entries.find((e) => e.key === "with" && e.val?.t === "map")?.val.entries || [])
		.filter((e) => e.key.startsWith("permission_"))
		.map((e) => e.key)
		.sort();
	ok(
		"publish's token is exactly contents + pull_requests on this repository",
		JSON.stringify(permissionKeys) === JSON.stringify(["permission_contents", "permission_pull_requests"]) &&
			withOf("permission_contents") === "true" &&
			withOf("permission_pull_requests") === "true" &&
			withOf("repositories") === "${{ github.repository }}",
		JSON.stringify(permissionKeys)
	);
	const pushSteps = steps.filter((st) => {
		const run = st.entries?.find((e) => e.key === "run")?.val?.value || "";
		return /\bgit push\b/.test(run);
	});
	ok("publish has exactly one push step", pushSteps.length === 1, `found ${pushSteps.length}`);
	const pushRun = pushSteps[0] ? pushSteps[0].entries.find((e) => e.key === "run").val.value : "";
	ok(
		"the push refspec targets the autofix branch variable, never the integration branch",
		pushRun.includes("HEAD:refs/heads/${AUTOFIX_BRANCH}") &&
			!pushRun.includes("refs/heads/${BRANCH}") &&
			!pushRun.includes("HEAD:refs/heads/${GITHUB_REF_NAME}"),
		pushRun
			.split("\n")
			.filter((l) => l.includes("git push"))
			.join(" | ")
	);
}

if (failures) {
	console.log(`\n${failures} fixture failure(s)`);
	process.exit(1);
}
console.log("All credential-scope tests passed");
