/**
 * @fileoverview Pure validation of an autofix patch, over the data GIT
 * ITSELF reports about it. The patch comes from an unprivileged job and is
 * applied by the commit-and-push job, so the validator decides what a
 * formatting-only patch may contain: modifications to existing tracked
 * regular text files only, and never a path that could change how code runs
 * or gets built. Parsing patch TEXT is not used for the policy — git is
 * asked (`apply --numstat -z --summary`) what the patch touches, so a
 * hand-written section outside the git headers cannot hide from the checks.
 * @module @cldmv/.github.git.steps.apply-lint-patch._impl
 */

/** The patch is data; anything bigger than this is rejected outright. */
export const MAX_PATCH_BYTES = 1_000_000;

/** Path prefixes a formatting patch may never touch. */
const FORBIDDEN_PREFIXES = [".github/", ".githooks/", ".husky/"];

/** Exact paths a formatting patch may never touch. */
const FORBIDDEN_EXACT = new Set(["package.json", "pnpm-workspace.yaml"]);

/** Lockfiles and tool configs a formatting patch may never touch, by basename at any depth. */
const FORBIDDEN_NAMES = new Set([
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lockb",
	"bun.lock",
	".gitattributes",
	".gitmodules"
]);

/** Dotfiles that match the dot rule but are explicitly allowed. Empty on purpose: config changes are not formatting. */
const DOTFILE_ALLOWLIST = new Set([]);

/**
 * Validate the patch size.
 * @public
 * @param {string} patch
 * @param {object} [opts]
 * @param {number} [opts.maxBytes=MAX_PATCH_BYTES]
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validatePatchSize(patch, { maxBytes = MAX_PATCH_BYTES } = {}) {
	if (typeof patch !== "string" || patch.trim() === "") return { ok: false, reason: "the patch is empty" };
	if (Buffer.byteLength(patch, "utf8") > maxBytes) {
		return { ok: false, reason: `the patch exceeds the ${maxBytes}-byte size cap (${Buffer.byteLength(patch, "utf8")})` };
	}
	return { ok: true };
}

/**
 * Parse `git apply --numstat -z --summary` output: NUL-separated records, each
 * `added\tdeleted\tpath` followed by zero or more summary fields (a "create",
 * "delete", "rename" or "mode change" note, or a rename's source path).
 * @public
 * @param {string} stdout
 * @returns {{ paths: string[], summaries: string[] }}
 */
export function parseNumstatZ(stdout) {
	const paths = [];
	const summaries = [];
	const binaries = [];
	// With -z the numstat records are NUL-separated with no newline between
	// them; a summary note (create/delete/rename/mode change) trails its
	// record's NUL as " note" and ends with a newline. A binary section's
	// numstat record carries "-\t-\t<path>" — recorded as a binary change,
	// never as a path.
	for (const segment of String(stdout).split("\0")) {
		for (const line of segment.split("\n")) {
			if (!line) continue;
			const stat = line.split("\t");
			const added = stat[0]?.trim() || "";
			const deleted = stat[1]?.trim() || "";
			if (stat.length >= 3 && /^\d+$/.test(added) && /^\d+$/.test(deleted)) {
				paths.push(stat.slice(2).join("\t"));
			} else if (stat.length >= 3 && added === "-" && deleted === "-") {
				binaries.push(stat.slice(2).join("\t"));
			} else {
				const note = line.trim();
				if (note) summaries.push(note);
			}
		}
	}
	return { paths, summaries, binaries };
}

/**
 * Whether a single path may be touched by a formatting patch.
 * @public
 * @param {string} p - Repo-relative path as git reported it.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkPath(p) {
	const path = String(p);
	if (path.startsWith("/")) {
		return { ok: false, reason: `the patch touches the absolute path ${path}, which is not a repo-relative file` };
	}
	if (DOTFILE_ALLOWLIST.has(path)) return { ok: true };
	const segments = path.split("/");
	const base = segments[segments.length - 1] || "";
	if (FORBIDDEN_PREFIXES.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix))) {
		return { ok: false, reason: `the patch touches ${path}, which may not be changed by a formatting patch` };
	}
	if (FORBIDDEN_EXACT.has(base)) {
		return { ok: false, reason: `the patch touches ${path}, which may not be changed by a formatting patch` };
	}
	if (FORBIDDEN_NAMES.has(base)) {
		return { ok: false, reason: `the patch touches ${path}, which may not be changed by a formatting patch` };
	}
	if (/\.npmrc$/.test(base) || /^\.yarnrc/.test(base)) {
		return { ok: false, reason: `the patch touches ${path}, which may not be changed by a formatting patch` };
	}
	if (segments.includes("..")) {
		return { ok: false, reason: `the patch touches ${path}, which escapes its directory` };
	}
	// Any dot-name at ANY depth: dot-directories carry hooks and tool config
	// exactly like dotfiles do.
	if (segments.some((segment) => segment.startsWith("."))) {
		return { ok: false, reason: `the patch touches the dotfile ${path}, which may not be changed by a formatting patch` };
	}
	return { ok: true };
}

/**
 * The changed paths a formatting patch may not carry, with the reason for
 * each. The fix job puts these back before it measures the tree, so the
 * patch it hands over never contains them and one such file can't make the
 * apply step refuse every other fix.
 * @public
 * @param {string[]} paths - Changed tracked paths, repo-relative.
 * @returns {{ path: string, reason: string }[]}
 */
export function rejectedPaths(paths) {
	const out = [];
	for (const p of paths) {
		const verdict = checkPath(p);
		if (!verdict.ok) out.push({ path: p, reason: verdict.reason });
	}
	return out;
}

/** The only modes a formatting patch may leave in place. */
export const ALLOWED_MODES = new Set(["100644", "100755"]);

/**
 * Validate what git reported about the patch: every touched path is an
 * existing tracked regular file, nothing is created, deleted, renamed or
 * mode-changed, and every path passes the policy.
 * @public
 * @param {object} report
 * @param {string[]} report.paths - Paths from `git apply --numstat -z`.
 * @param {string[]} report.summaries - Summary fields (create/delete/rename/mode-change notes).
 * @param {Map<string,string>} report.modes - Path → `git ls-files -s` mode.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateReport({ paths, summaries, modes, binaries = [] }) {
	for (const p of binaries) {
		return { ok: false, reason: `the patch contains a binary change to ${p} — a formatting patch is text only` };
	}
	// A formatting patch never creates, deletes, renames, copies or changes
	// modes — git reports each of those as a summary note, so ANY note is a
	// rejection.
	for (const summary of summaries) {
		return { ok: false, reason: `${summary} — a formatting patch only modifies existing text files` };
	}
	for (const p of paths) {
		const verdict = checkPath(p);
		if (!verdict.ok) return verdict;
		const mode = modes.get(p);
		if (mode === undefined) {
			return { ok: false, reason: `the patch touches ${p}, which is not a tracked file in this checkout` };
		}
		if (!ALLOWED_MODES.has(mode)) {
			return { ok: false, reason: `the patch touches ${p}, whose mode ${mode} is not a regular file` };
		}
	}
	return { ok: true };
}
