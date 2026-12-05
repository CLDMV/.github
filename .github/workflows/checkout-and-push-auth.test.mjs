#!/usr/bin/env node
// Static check on the repo's own workflows and actions, enforcing two
// invariants:
//
//   1. No job checks out the repository twice. A second actions/checkout
//      inside a job — directly, or through a composite action the job calls —
//      silently replaces the workspace, and (with persist-credentials left at
//      its default) downgrades or upgrades the credential every later step
//      inherits. A job needs one checkout.
//
//   2. Every git network command (push, fetch, ls-remote, pull) authenticates
//      through the command environment. A token embedded in a remote URL lands
//      in .git/config (visible to every later command in the job) and rides the
//      process argv; a checkout's persisted extraheader overrides a URL
//      credential anyway. So:
//        - in an action .mjs file, EVERY network-git call site — direct
//          execFileSync/execSync/spawnSync("git", …) or through a wrapper
//          (git(…), run("git", …), sh(…)) — must carry an environment built
//          from gitAuthEnv in the SAME call (directly, via an identifier
//          assigned from gitAuthEnv, or via the wrapper's explicit network
//          opt-in); a bare call fails even when another call in the same file
//          is correct, and a gitAuthEnv mention inside a comment counts for
//          nothing; and
//        - in a workflow, a `git (push|fetch|ls-remote|pull) (origin|https://…)`
//          inside a run: block of a persist:false job must be authenticated —
//          the step env or the script itself must carry GIT_CONFIG_COUNT.
//
// Both checks carry an explicit allowlist for the remaining sites (each with
// the reason it cannot convert yet); an allowlist entry that no longer
// matches anything fails the run, so the list can't rot.
//
// Run: node checkout-and-push-auth.test.mjs
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml-subset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const workflowsDir = here;
const actionsDir = path.join(here, "..", "actions");
const repoRoot = path.join(here, "..", "..");

// ── Shared: resolve composite `uses:` to local files ────────────────────────

const COMPOSITE_USES = /^(?:\.\/|CLDMV\/\.github\/\.github\/)actions\/(.+?)(?:@[\w.\-/]+)?$/;

function localActionPath(uses) {
	const m = COMPOSITE_USES.exec(uses || "");
	if (!m) return null;
	const p = path.join(actionsDir, m[1]);
	if (statSyncSafe(path.join(p, "action.yml")) || statSyncSafe(path.join(p, "action.yaml"))) return p;
	return null;
}

function statSyncSafe(p) {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
}

const compositeCache = new Map();

/** Steps of a composite action (steps: items), parsed from its action.yml. */
function compositeSteps(dir) {
	if (compositeCache.has(dir)) return compositeCache.get(dir);
	let steps = [];
	try {
		const text = readFileSync(path.join(dir, "action.yml"), "utf8");
		const root = parseYaml(text);
		const runs = root.entries.find((e) => e.key === "runs" && e.val && e.val.t === "map");
		const stepsNode = runs?.val.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
		steps = stepsNode?.val.items || [];
	} catch {
		// Non-composite or unparsable: treat as opaque (no steps to expand).
	}
	compositeCache.set(dir, steps);
	return steps;
}

function stepUses(step) {
	const usesEntry = step?.entries?.find((e) => e.key === "uses" && e.val && e.val.t === "scalar");
	return usesEntry ? usesEntry.val.value : "";
}

function stepPersist(step) {
	const withNode = step?.entries?.find((e) => e.key === "with" && e.val && e.val.t === "map");
	const v = withNode?.val.entries.find((e) => e.key === "persist-credentials")?.val?.value;
	return v == null ? "true" : String(v);
}

// ── Check 1: a job checks out the repository exactly once ───────────────────

// Jobs that legitimately check out more than once, with the reason each is
// acceptable. An entry that stops matching fails the run.
const REPEATED_CHECKOUT_ALLOWLIST = [
	{
		match: /^reusable-publishing\.yml:publish-npm$/,
		reason:
			"the npm publish composite (npm/jobs/publish-npm) checks out the workspace itself; collapsing it with the job-level checkout that feeds version and config detection means reworking that composite"
	},
	{
		match: /^reusable-publishing\.yml:publish-github-packages$/,
		reason:
			"the publish composite (npm/jobs/publish-github-packages) checks out the workspace itself; collapsing it with the job-level checkout means reworking that composite"
	},
	{
		match: /^reusable-publishing\.yml:publish-extras$/,
		reason:
			"the satellite publish composites (publish-npm / publish-github-packages) check out the workspace themselves; collapsing the checkouts means reworking those composites"
	}
];

function collectCheckouts(steps, visited, out, callerInputs = {}) {
	for (const step of steps) {
		if (!step || step.t !== "map") continue;
		if (stepExcludedByInputs(step, callerInputs)) continue;
		const uses = stepUses(step);
		if (/actions\/checkout@|steps\/checkout-code/.test(uses)) {
			out.push({ uses, persist: stepPersist(step) });
			continue;
		}
		const dir = localActionPath(uses);
		if (!dir) continue;
		const inputs = literalWith(step);
		// Keyed on the inputs too: one composite called in two modes runs
		// different steps each time.
		const key = `${dir}\0${JSON.stringify(inputs)}`;
		if (visited.has(key)) continue;
		visited.add(key);
		collectCheckouts(compositeSteps(dir), visited, out, inputs);
	}
}

/**
 * The literal `with:` values a step passes to a composite. Expressions are
 * left out: their value isn't known statically.
 */
function literalWith(step) {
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
 */
function stepExcludedByInputs(step, callerInputs) {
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

function listWorkflows() {
	return readdirSync(workflowsDir)
		.filter((f) => f.endsWith(".yml"))
		.map((f) => path.join(workflowsDir, f));
}

function checkRepeatedCheckouts(violations) {
	for (const file of listWorkflows()) {
		let root;
		try {
			root = parseYaml(readFileSync(file, "utf8"));
		} catch (e) {
			violations.push(`${path.relative(repoRoot, file)}: YAML parse failed: ${e.message}`);
			continue;
		}
		const jobs = root.entries.find((e) => e.key === "jobs" && e.val && e.val.t === "map");
		if (!jobs) continue;
		for (const job of jobs.val.entries) {
			if (!job.val || job.val.t !== "map") continue;
			const stepsNode = job.val.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
			// Reusable-workflow-call jobs have no steps.
			if (!stepsNode) continue;
			const checkouts = [];
			collectCheckouts(stepsNode.val.items, new Set(), checkouts);
			if (checkouts.length > 1) {
				const jobKey = `${path.relative(workflowsDir, file)}:${job.key}`;
				const allowed = REPEATED_CHECKOUT_ALLOWLIST.find((a) => a.match.test(jobKey));
				if (allowed) {
					allowed.used = true;
					continue;
				}
				violations.push(
					`${path.relative(repoRoot, file)}: job '${job.key}' checks out the repository ${checkouts.length} times (${checkouts.map((c) => c.uses).join(", ")})`
				);
			}
		}
	}
}

// ── Check 2: every git network command authenticates through the environment ─

// Sites that still run network git without env-based auth, each with the
// reason it cannot convert yet. An entry that stops matching fails the run.
const PUSH_AUTH_ALLOWLIST = [
	{
		match: /\.github\/actions\/coverage\/steps\/push-badge\/action\.mjs$/,
		reason:
			"the coverage badge job is split into build + publish jobs by #629; until it merges the push uses its own token-bearing remote URL"
	},
	{
		match: /\.github\/workflows\/reusable-lint-format\.yml$/,
		reason:
			"the lint-format autofix push is split into fix + publish jobs by #629; until it merges the push uses its own token-bearing remote URL"
	},
	{
		match: /\.github\/actions\/(git\/steps\/find-divergence|github\/jobs\/create-release-pr)\//,
		reason:
			"runs inside the release-opener composite whose checkout persists the App token (persist-credentials defaults true there), so bare network reads authenticate; the release-PR split converts these"
	},
	{
		match: /\.github\/actions\/github\/steps\/resolve-header-conflicts\//,
		reason:
			"its caller (workflow-header-conflicts.yml) checks out with persist-credentials explicitly true, so the bare fetch authenticates with the persisted credential"
	}
];

/** Strip JS comments (//, /* *\/) and YAML/shell comment-only lines. */
function stripComments(text) {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
		.split("\n")
		.map((l) => {
			const trimmed = l.trim();
			if (/^(\/\/|\*|\/\*|#)/.test(trimmed)) return "";
			// A trailing // JS comment is not stripped: shell comments in run:
			// blocks (#) inside a JS string would be false positives. Only the
			// whole-line forms are safe to drop.
			return l;
		})
		.join("\n");
}

const NETWORK_VERBS = /\b(push|fetch|ls-remote|pull)\b/;
const NETWORK_SUBCOMMANDS = new Set(["push", "fetch", "ls-remote", "pull"]);
// Git global flags with one argument of their own (so the subcommand is the
// element AFTER them).
const GLOBAL_FLAGS_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);

/**
 * Is `subcommand` the git subcommand of this argv? The subcommand is the first
 * argument element that is not a global flag (or a global flag's own
 * argument) — `["stash", "push", …]` is a stash, not a network push.
 */
/**
 * Git wrappers declared in this file: functions (or arrow consts) whose body
 * calls execFileSync/execSync/spawnSync/execFile/spawn with "git". Detected
 * dynamically — a new wrapper name is picked up without touching a name list.
 */
function findGitWrappers(code) {
	const wrappers = new Map(); // name -> { params: Set, body: string, buildsGitAuthEnv: boolean }
	const re = /(?:function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>)/g;
	let m;
	while ((m = re.exec(code))) {
		const name = m[1] || m[3];
		const params = new Set(
			(m[2] || m[4] || "")
				.split(",")
				.map((s) => s.trim().split(/[=\s]/)[0])
				.filter(Boolean)
		);
		// Capture the (balanced) body.
		const bodyStart = code.indexOf("{", m.index + m[0].length - 1);
		if (bodyStart === -1) continue;
		let depth = 0;
		let end = bodyStart;
		let quote = "";
		for (let i = bodyStart; i < code.length; i++) {
			const ch = code[i];
			if (quote) {
				if (ch === quote) quote = "";
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				continue;
			}
			if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		const body = code.slice(bodyStart, end + 1);
		if (/\b(?:execFileSync|execSync|spawnSync|execFile|spawn)\(\s*["']git["']/.test(body)) {
			wrappers.set(name, { params, body, buildsGitAuthEnv: /gitAuthEnv\s*\(/.test(body) });
		}
	}
	return wrappers;
}

/** Is `subcommand` the git subcommand of this argv? */
function subcommandIsNetwork(argvText) {
	const elements = [];
	let depth = 0;
	let quote = "";
	let cur = "";
	for (const ch of argvText) {
		if (quote) {
			cur += ch;
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === "[") depth++;
		if (ch === "]") depth--;
		if (ch === "," && depth === 1) {
			elements.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) elements.push(cur.trim());
	let i = 0;
	while (i < elements.length) {
		const raw = elements[i];
		// Strip surrounding brackets and quotes: the argv's opening `[` sticks
		// to the first element and its closing `]` to the last one.
		const bare = raw.replace(/^[[\s'"`]+|[\]\s'"`]+$/g, "");
		if (GLOBAL_FLAGS_WITH_ARG.has(bare)) {
			i += 2;
			continue;
		}
		if (bare.startsWith("-")) {
			i++;
			continue;
		}
		return NETWORK_SUBCOMMANDS.has(bare);
	}
	return false;
}

/**
 * Does this call run a network git command? The argv is the FIRST array
 * literal or spread argument of the call, wherever it sits — direct
 * exec*("git", argv, …), sh("git …") strings, and wrappers in either the
 * git(argv, …) or git(cwd, argv, …) shape.
 */
function callRunsNetworkGit(callText, callKind) {
	if (callKind === "sh") return /\bgit (push|fetch|ls-remote|pull)\b/.test(callText);
	const inner = /\(([\s\S]*)\)\s*;?\s*$/.exec(callText);
	if (!inner) return false;
	const parts = splitTopLevel(inner[1]);
	if (callKind === "direct") {
		const stringForm = /(?:execSync|exec)\(\s*[`"']git ([a-z-]+)/.exec(callText);
		if (stringForm) return NETWORK_SUBCOMMANDS.has(stringForm[1]);
	}
	for (const part of parts) {
		const t = part.trim();
		if (/^\[/.test(t)) return subcommandIsNetwork(t);
		if (callKind === "direct" && /^["'`]/.test(t)) {
			const str = t.replace(/^['"`]|['"`]$/g, "");
			if (/^git /.test(str)) {
				const cmd = /^git ([a-z-]+)/.exec(str);
				return cmd ? NETWORK_SUBCOMMANDS.has(cmd[1]) : false;
			}
		}
	}
	return false;
}

/** Split a call's argument text on top-level commas (depth-aware). */
function splitTopLevel(text) {
	const parts = [];
	let depth = 0;
	let cur = "";
	let quote = "";
	for (const ch of text) {
		if (quote) {
			cur += ch;
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		if (ch === ")" || ch === "]" || ch === "}") depth--;
		if (ch === "," && depth === 0) {
			parts.push(cur);
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) parts.push(cur);
	return parts;
}

/** Identifiers assigned from an expression that calls gitAuthEnv. */
function gitAuthEnvIdentifiers(code) {
	const ids = new Set();
	const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]*?gitAuthEnv\s*\(/g;
	let m;
	while ((m = re.exec(code))) ids.add(m[1]);
	return ids;
}

/**
 * Does the call authenticate through the environment?
 *  - direct form: the options object carries an env built from gitAuthEnv
 *    (directly or via a traced identifier);
 *  - wrapper form: an argument after the argv is an env built from gitAuthEnv
 *    (directly or via a traced identifier), OR the wrapper itself builds the
 *    credential from gitAuthEnv and the call opts in (`true`), OR the argument
 *    is a pass-through parameter of the ENCLOSING function whose call sites
 *    all pass a gitAuthEnv-derived value.
 */
function callIsAuthenticated(callText, ctx, callKind) {
	const direct = (e) => {
		if (/gitAuthEnv\s*\(/.test(e)) return true;
		for (const id of ctx.authIds) if (new RegExp(`\\b${id}\\b`).test(e)) return true;
		return false;
	};
	if (callKind === "direct") {
		const envMatch = /env\s*:\s*([\s\S]+?)\s*\)\s*$/.exec(callText);
		return envMatch ? direct(envMatch[1]) : false;
	}
	const inner = /\(([\s\S]*)\)\s*;?\s*$/.exec(callText);
	if (!inner) return false;
	const parts = splitTopLevel(inner[1]);
	// The argv is the first array-literal/spread argument; everything after it
	// is an opt-in.
	let argvIdx = -1;
	for (let i = 0; i < parts.length; i++) {
		if (/^\s*\[/.test(parts[i])) {
			argvIdx = i;
			break;
		}
	}
	const optIns = argvIdx === -1 ? [] : parts.slice(argvIdx + 1);
	const wrapper = ctx.wrappers.get(ctx.wrapperName);
	for (const rawOptIn of optIns) {
		const optIn = rawOptIn.trim();
		// The wrapper itself is a gitAuthEnv-thunker and the call opts in.
		if (/^(?:true|false)$/.test(optIn) && wrapper && wrapper.buildsGitAuthEnv) return true;
		if (direct(optIn)) return true;
		const envInObj = /env\s*:\s*([^}]+)/.exec(optIn);
		if (envInObj && direct(envInObj[1])) return true;
		// A pass-through parameter of the enclosing function: authenticated
		// only when every call site of the enclosing function passes a
		// gitAuthEnv-derived value for it.
		if (ctx.enclosing && ctx.enclosing.params.has(optIn) && !wrapper) {
			const paramIdx = [...ctx.enclosing.params].indexOf(optIn);
			const callSites = findCallSites(ctx.code, ctx.enclosing.name);
			if (callSites.length > 0 && callSites.every((c) => direct(c[paramIdx] || ""))) return true;
		}
	}
	return false;
}

/** Top-level call sites of `fn` in code, as their split argument lists. */
function findCallSites(code, fn) {
	// The definition's own parameter list (so it is never counted as a call).
	let defParams = null;
	const defRe = new RegExp(`(?:function\\s+${fn}\\s*\\(|(?:const|let|var)\\s+${fn}\\s*=\\s*(?:async\\s*)?\\()`);
	const defMatch = defRe.exec(code);
	if (defMatch) {
		const openParen = code.indexOf("(", defMatch.index);
		let depth = 0;
		let end = openParen;
		for (let i = openParen; i < code.length; i++) {
			if (code[i] === "(") depth++;
			else if (code[i] === ")") {
				depth--;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		defParams = code.slice(openParen + 1, end);
	}
	const sites = [];
	const re = new RegExp(`(?<![\\w$.])${fn}\\s*\\(`, "g");
	let m;
	while ((m = re.exec(code))) {
		const openParen = m.index + m[0].length - 1;
		let depth = 0;
		let end = openParen;
		let quote = "";
		for (let i = openParen; i < code.length; i++) {
			const ch = code[i];
			if (quote) {
				if (ch === quote) quote = "";
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				continue;
			}
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		const inner = code.slice(openParen + 1, end);
		if (defParams !== null && inner === defParams) continue; // the definition
		const parts = splitTopLevel(inner).map((p) => p.trim());
		sites.push(parts);
	}
	return sites;
}

/** The enclosing function declaration containing byte offset `at`, if any. */
function enclosingFunction(code, at) {
	const re = /(?:function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>)/g;
	let best = null;
	let m;
	while ((m = re.exec(code))) {
		const name = m[1] || m[3];
		const bodyStart = code.indexOf("{", m.index + m[0].length - 1);
		if (bodyStart === -1 || bodyStart > at) continue;
		let depth = 0;
		let end = bodyStart;
		let quote = "";
		for (let i = bodyStart; i < code.length; i++) {
			const ch = code[i];
			if (quote) {
				if (ch === quote) quote = "";
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				continue;
			}
			if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		if (at <= end) {
			best = {
				name,
				params: new Set(
					(m[2] || m[4] || "")
						.split(",")
						.map((s) => s.trim().split(/[=\s]/)[0])
						.filter(Boolean)
				)
			};
			break;
		}
	}
	return best;
}

function checkActionCalls(rel, code, violations) {
	const authIds = gitAuthEnvIdentifiers(code);
	const wrappers = findGitWrappers(code);
	const ctx = { authIds, wrappers, code };
	const callRe =
		/\b(execFileSync|execSync|spawnSync|execFile|spawn)\(\s*["']git["']|\b(execSync)\(\s*[`"']git\s|(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(|\bsh\s*\(\s*[`"']git /g;
	let m;
	while ((m = callRe.exec(code))) {
		const start = m.index;
		const openParen = code.indexOf("(", start);
		if (openParen === -1) continue;
		let depth = 0;
		let end = openParen;
		let quote = "";
		for (let i = openParen; i < code.length; i++) {
			const ch = code[i];
			if (quote) {
				if (ch === quote) quote = "";
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				continue;
			}
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		const callText = code.slice(start, end + 1);
		const wrapperName = m[3];
		// A call whose first argument is the string "git" forwards the command
		// to an exec* wrapper (run("git", argv)) even when the wrapper's own
		// body takes the command as a parameter.
		const firstArg = splitTopLevel(code.slice(openParen + 1, end))[0]?.trim() || "";
		const gitFirst = /^["']git["']$/.test(firstArg);
		let callKind;
		if (m[0].startsWith("sh")) callKind = "sh";
		else if (m[1] || m[2]) callKind = "direct";
		else if ((wrapperName && wrappers.has(wrapperName)) || gitFirst) callKind = "wrapper";
		else continue; // an unrelated call whose name happens to precede "("
		if (!callRunsNetworkGit(callText, callKind)) continue;
		const label = callText.replace(/\s+/g, " ").slice(0, 120);
		if (callKind === "sh") {
			violations.push(`${rel}: network git inside sh() has no way to carry an environment credential — ${label}`);
			continue;
		}
		if (callKind === "wrapper") {
			ctx.wrapperName = wrapperName;
			ctx.enclosing = enclosingFunction(code, start);
		}
		if (!callIsAuthenticated(callText, ctx, callKind)) {
			violations.push(`${rel}: git network call without an environment credential — ${label}`);
		}
	}
}

function checkActionPushAuth(violations) {
	for (const file of walkMjs(actionsDir)) {
		const rel = path.relative(repoRoot, file);
		if (PUSH_AUTH_ALLOWLIST.some((a) => a.match.test(rel))) continue;
		const raw = readFileSync(file, "utf8");
		if (!NETWORK_VERBS.test(raw)) continue;
		const code = stripComments(raw);
		checkActionCalls(rel, code, violations);
	}
}

function* walkMjs(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) yield* walkMjs(p);
		else if (entry.isFile() && entry.name.endsWith(".mjs") && entry.name !== "test.mjs" && !entry.name.endsWith(".test.mjs")) yield p;
	}
}

function checkWorkflowRunBlocks(violations) {
	for (const file of listWorkflows()) {
		const rel = path.relative(repoRoot, file);
		if (PUSH_AUTH_ALLOWLIST.some((a) => a.match.test(rel))) continue;
		let root;
		try {
			root = parseYaml(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		const jobs = root.entries.find((e) => e.key === "jobs" && e.val && e.val.t === "map");
		if (!jobs) continue;
		for (const job of jobs.val.entries) {
			if (!job.val || job.val.t !== "map") continue;
			const stepsNode = job.val.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
			if (!stepsNode) continue;
			const checkouts = [];
			collectCheckouts(stepsNode.val.items, new Set(), checkouts);
			// Only persist:false jobs need the check: with a persisted
			// credential in the workspace, bare network reads authenticate, so
			// there is no auth failure for the check to catch.
			if (checkouts.length === 0 || !checkouts.every((c) => c.persist === "false")) continue;
			for (const step of stepsNode.val.items) {
				if (!step || step.t !== "map") continue;
				const runEntry = step.entries.find((e) => e.key === "run" && e.val && e.val.t === "scalar");
				if (!runEntry) continue;
				const script = stripComments(runEntry.val.value);
				if (!/git\s+(push|fetch|ls-remote|pull)\b/.test(script)) continue;
				if (/GIT_CONFIG_COUNT/.test(script)) continue;
				const envNode = step.entries.find((e) => e.key === "env" && e.val && e.val.t === "map");
				const envHasConfig = envNode && envNode.val.entries.some((e) => e.key.startsWith("GIT_CONFIG_"));
				if (envHasConfig) continue;
				violations.push(
					`${rel}: job '${job.key}' runs a git network command in a run: block of a persist:false job without GIT_CONFIG_* authentication`
				);
			}
		}
	}
}

function checkAllowlistFreshness(violations) {
	for (const a of REPEATED_CHECKOUT_ALLOWLIST) {
		let used = false;
		for (const file of listWorkflows()) {
			let root;
			try {
				root = parseYaml(readFileSync(file, "utf8"));
			} catch {
				continue;
			}
			const jobs = root.entries.find((e) => e.key === "jobs" && e.val && e.val.t === "map");
			if (!jobs) continue;
			for (const job of jobs.val.entries) {
				const stepsNode = job.val && job.val.t === "map" && job.val.entries.find((e) => e.key === "steps" && e.val && e.val.t === "seq");
				if (!stepsNode) continue;
				const checkouts = [];
				collectCheckouts(stepsNode.val.items, new Set(), checkouts);
				if (checkouts.length > 1 && a.match.test(`${path.relative(workflowsDir, file)}:${job.key}`)) used = true;
			}
		}
		if (!used) violations.push(`stale repeated-checkout allowlist entry: ${a.match} (${a.reason})`);
	}
	for (const a of PUSH_AUTH_ALLOWLIST) {
		let used = false;
		for (const file of walkMjs(actionsDir)) {
			const rel = path.relative(repoRoot, file);
			if (a.match.test(rel) && NETWORK_VERBS.test(readFileSync(file, "utf8"))) {
				used = true;
				break;
			}
		}
		if (used) continue;
		for (const file of listWorkflows()) {
			const rel = path.relative(repoRoot, file);
			if (a.match.test(rel) && NETWORK_VERBS.test(readFileSync(file, "utf8"))) {
				used = true;
				break;
			}
		}
		if (!used) violations.push(`stale push-auth allowlist entry: ${a.match} (${a.reason})`);
	}
}

// ── Run ──────────────────────────────────────────────────────────────────────

const violations = [];
checkRepeatedCheckouts(violations);
checkActionPushAuth(violations);
checkWorkflowRunBlocks(violations);
checkAllowlistFreshness(violations);

if (violations.length > 0) {
	for (const v of violations) console.error(`❌ ${v}`);
	process.exit(1);
}
console.log("checkout-and-push-auth: all checks passed");

// ── Fixtures: every miss this check exists for must keep failing ────────────

function violationsForCode(code) {
	const v = [];
	checkActionCalls("fixture.mjs", stripComments(code), v);
	return v;
}

const authId = `import { gitAuthEnv } from "./core.mjs";
const authEnv = { ...process.env, ...gitAuthEnv(process.env, "https://github.com", "tok") };
`;

let fixtureFailures = 0;
function fixtureOk(name, cond, detail = "") {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		fixtureFailures++;
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

// 1. A bare push through a run("git", …) wrapper (the redirect-hotfix-pr miss).
fixtureOk(
	"bare push through a run() wrapper is flagged",
	violationsForCode(`${authId}function run(f, a) { return execFileSync(f, a); }
run("git", ["push", "origin", "HEAD"]);`).length === 1
);

// 2. A second bare push in a file that already authenticates one call
//    (the tag/update per-file miss).
fixtureOk(
	"a second bare push in an otherwise-authenticated file is flagged",
	violationsForCode(`${authId}execFileSync("git", ["push", "origin", "a"], { env: authEnv });
execFileSync("git", ["push", "origin", "b"], { stdio: "inherit" });`).length === 1
);

// 3. gitAuthEnv mentioned only in a comment does not authenticate a call.
fixtureOk(
	"a gitAuthEnv comment does not authenticate a push",
	violationsForCode(`// authenticated via gitAuthEnv below
execFileSync("git", ["push", "origin", "HEAD"]);`).length === 1
);

// 4. A bare fetch is flagged, not just pushes (the B1/B2 class).
fixtureOk("a bare fetch is flagged", violationsForCode(`${authId}execFileSync("git", ["fetch", "origin", "next"]);`).length === 1);
fixtureOk("a bare ls-remote is flagged", violationsForCode(`${authId}execSync("git ls-remote --heads origin next");`).length === 1);

// 5. The authenticated shapes pass.
fixtureOk(
	"an env-authed direct push passes",
	violationsForCode(`${authId}execFileSync("git", ["push", "origin", "HEAD"], { env: authEnv });`).length === 0
);
fixtureOk(
	"an env-authed wrapper fetch passes",
	violationsForCode(`${authId}function git(a, network) { const e = network ? { ...process.env, ...gitAuthEnv(process.env, "https://github.com", "t") } : process.env; return execFileSync("git", a, { env: e }); }
git(["fetch", "origin", "next"], true);`).length === 0
);
fixtureOk(
	"an inline gitAuthEnv env passes",
	violationsForCode(`import { gitAuthEnv } from "./core.mjs";
execFileSync("git", ["push", "origin", "HEAD"], { env: { ...process.env, ...gitAuthEnv(process.env, "https://github.com", "t") } });`)
		.length === 0
);
fixtureOk(
	"a wrapper call with a gitAuthEnv env argument passes",
	violationsForCode(`${authId}function run(f, a, e) { return execFileSync(f, a, { env: e }); }
run("git", ["fetch", "origin", "next"], authEnv);`).length === 0
);
fixtureOk(
	"a local-only git call passes untouched",
	violationsForCode(`${authId}execFileSync("git", ["tag", "-f", "v1", "abc123"]);`).length === 0
);

// A composite's mode-gated steps count only for the mode the caller passes.
const stepOf = (yaml) => parseYaml(yaml).entries[0].val.items[0];
fixtureOk(
	"a step gated on another mode is skipped",
	stepExcludedByInputs(stepOf("s:\n  - if: inputs.mode == 'publish'\n    uses: x\n"), { mode: "prepare" }) === true
);
fixtureOk(
	"a step gated on the caller's mode still runs",
	stepExcludedByInputs(stepOf("s:\n  - if: inputs.mode == 'prepare' && inputs.x != ''\n    uses: x\n"), { mode: "prepare" }) === false
);
fixtureOk(
	"an || condition is never skipped",
	stepExcludedByInputs(stepOf("s:\n  - if: inputs.mode == 'publish' || always()\n    uses: x\n"), { mode: "prepare" }) === false
);
fixtureOk(
	"an expression-valued input is never assumed",
	stepExcludedByInputs(
		stepOf("s:\n  - if: inputs.mode == 'publish'\n    uses: x\n"),
		literalWith(stepOf("s:\n  - uses: x\n    with:\n      mode: ${{ inputs.m }}\n"))
	) === false
);

if (fixtureFailures > 0) {
	console.error(`❌ ${fixtureFailures} fixture(s) failed`);
	process.exit(1);
}
console.log("fixtures: all checks pass");
assert.ok(true);
