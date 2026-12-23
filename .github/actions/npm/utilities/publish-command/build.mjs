/**
 * @fileoverview Build the default publish command for NPM or GitHub Packages.
 * Single source of truth shared by repo-detection (the authoritative builder)
 * and the publish-npm / publish-github-packages fallbacks.
 * @module @cldmv/.github.npm.utilities.publish-command.build
 */

/**
 * Build the default (non-custom) publish command.
 *
 * Always passes `--ignore-scripts`: the command runs inside the downloaded
 * `package-contents/` artifact — `npm pack` output with no `node_modules` and
 * no lockfile. The build job already ran `build_command` before packing, so no
 * lifecycle script (`prepack`, `prepublishOnly`, `postpack`, …) has legitimate
 * work left, and one that needs devDependencies (e.g. a bundler in `prepack`)
 * would crash the publish (#320).
 *
 * Always the npm CLI, whatever the repo's package manager (#544). The
 * artifact was already packed with the repo's own manager (`pnpm pack`
 * rewrites `workspace:*` ranges, the reason `pnpm publish` was used before),
 * so publishing it needs no manager-specific behaviour. `pnpm publish` in that
 * directory would also refuse on its git checks (the untracked artifact makes
 * the tree dirty), and the publish jobs never provision pnpm or yarn.
 *
 * Public packages published to the npm registry also carry SLSA build
 * provenance + a publish attestation (sigstore). Private packages can't
 * (provenance is public-only) and GitHub Packages doesn't take it, so it's
 * gated on both.
 *
 * @param {object} options
 * @param {"npm"|"yarn"|"pnpm"} [options.packageManager] - Resolved package manager. Accepted for compatibility; the command is npm for every manager.
 * @param {boolean} options.isPrivate - Whether the repository is private.
 * @param {"npm"|"github-packages"} options.registry - Target registry.
 * @returns {string} The publish command.
 */
/**
 * Whether a publish command needs a shell to mean what it says. The publish
 * step runs the command without one: it splits the text on whitespace and
 * starts the program with the pieces as its arguments. Quotes, escapes,
 * variables, globs, redirects, chaining, a leading `VAR=value` and the like
 * would reach npm as literal text, so they are refused up front instead.
 *
 * npm has no way to pass an argument that contains a space through such a
 * command, and none is invented here: put the option in the package's
 * `publishConfig` (registry, tag, access, provenance) instead.
 *
 * @public
 * @param {string} command - The publish command.
 * @returns {string|null} null when it needs no shell, else a short reason.
 */
export function publishCommandShellProblem(command) {
	const text = String(command || "").trim();
	const advice =
		"the command runs without a shell, split on whitespace, so an argument that contains a space cannot be passed; set such options in the package's publishConfig instead";
	if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
		return `it starts with a VAR=value assignment, which needs a shell (${advice})`;
	}
	const found = text.match(/[\r\n]|["'\\$`*?[\]{}~()&|;<>#]/);
	if (found) {
		const shown = found[0] === "\n" ? "a newline" : found[0] === "\r" ? "a carriage return" : `"${found[0]}"`;
		return `it contains ${shown}, which needs a shell (${advice})`;
	}
	return null;
}

/**
 * Whether a custom publish command is safe to run inside the job that holds
 * the registry token: a package-manager command (npm, pnpm or yarn) whose
 * `--ignore-scripts` is present as its own token — `--ignore-scripts=false`
 * is not the flag and does not count — with no shell operator (a single
 * `&` included: it backgrounds a command) or `--` operand separator that
 * could run a second command.
 * @public
 * @param {string} command - The caller's custom publish command.
 * @returns {string|null} null when safe, else a short reason.
 */
export function customPublishCommandProblem(command) {
	const text = String(command || "").trim();
	if (!/^\s*(?:npm|pnpm|yarn)\b/.test(text)) return "it is not a package-manager command";
	if (/[&|<>;\n`]/.test(text) || /\$\(/.test(text) || /(^|\s)--\s/.test(text)) return "it contains shell operators or a -- separator";
	const shellProblem = publishCommandShellProblem(text);
	if (shellProblem) return shellProblem;
	if (/(?:^|\s)--ignore-scripts(?:\s|$)/.test(text)) return null;
	return "it does not carry --ignore-scripts as its own token";
}

export function buildPublishCommand({ isPrivate, registry }) {
	const accessLevel = isPrivate ? "restricted" : "public";
	let command = `npm publish --access ${accessLevel} --ignore-scripts`;
	if (registry === "npm" && !isPrivate) {
		command += " --provenance";
	}
	return command;
}
