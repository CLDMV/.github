/**
 * @fileoverview Validate a docs-site directory before publishing it. The site
 * arrives as a build artifact and is treated as untrusted data: every entry
 * must be a regular file or directory (no symlinks, no other file types), no
 * `.git` may appear anywhere in the tree, no hardlinks (an artifact extract
 * never creates one), and the file count and total size must stay within the
 * configured caps. Any violation fails the job before anything is committed
 * or pushed.
 * @module @cldmv/.github.common.steps.validate-docs-site
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getInput } from "../../../common/common/core.mjs";

/** Maximum path length accepted for a site entry (defensive; tree walks can't exceed it). */
const MAX_PATH_LENGTH = 4096;

/**
 * Walk `root` and validate every entry.
 * @param {string} root - Absolute site root.
 * @param {{ maxFiles: number, maxTotalBytes: number }} limits
 * @returns {string[]} Violation descriptions (empty when the site is valid).
 */
export function validateSite(root, { maxFiles, maxTotalBytes }) {
	const violations = [];
	let fileCount = 0;
	let totalBytes = 0;
	let countCapped = false;
	let sizeCapped = false;

	const walk = (dir, rel) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (e) {
			violations.push(`cannot read directory ${rel || "."}: ${e.message}`);
			return;
		}
		for (const entry of entries) {
			const abs = path.join(dir, entry.name);
			const relPath = rel ? `${rel}/${entry.name}` : entry.name;
			if (relPath.length > MAX_PATH_LENGTH) {
				violations.push(`path exceeds ${MAX_PATH_LENGTH} characters: ${relPath.slice(0, 120)}…`);
				continue;
			}
			// A `.git` of any case at any depth (and a backup artifact like
			// `git~1`) means the artifact carries a repository — reject it.
			if (/^\.git$/i.test(entry.name) || /^git~\d+$/i.test(entry.name)) {
				violations.push(`.git entry at ${relPath}`);
				continue;
			}
			// Defensive: a directory walk can never produce these names, but a
			// future refactor of the walk (or a hand-fed path) still must not
			// let an entry escape the site root.
			if (entry.name === ".." || entry.name.includes("/") || entry.name.includes("\0")) {
				violations.push(`unexpected entry name: ${JSON.stringify(relPath)}`);
				continue;
			}
			if (entry.isSymbolicLink()) {
				violations.push(`symlink at ${relPath}`);
				continue;
			}
			if (!entry.isDirectory() && !entry.isFile()) {
				violations.push(`entry is neither a regular file nor a directory: ${relPath}`);
				continue;
			}
			if (entry.isDirectory()) {
				walk(abs, relPath);
				continue;
			}
			let st;
			try {
				st = fs.lstatSync(abs);
			} catch (e) {
				violations.push(`cannot stat ${relPath}: ${e.message}`);
				continue;
			}
			if (st.nlink > 1) {
				violations.push(`hardlink at ${relPath} (nlink=${st.nlink})`);
				continue;
			}
			fileCount++;
			totalBytes += st.size;
			if (!countCapped && fileCount > maxFiles) {
				violations.push(`file count exceeds the cap of ${maxFiles}`);
				countCapped = true;
			}
			if (!sizeCapped && totalBytes > maxTotalBytes) {
				violations.push(`total size exceeds the cap of ${maxTotalBytes} bytes`);
				sizeCapped = true;
			}
		}
	};

	if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
		return [`site root "${root}" does not exist or is not a directory`];
	}
	walk(root, "");
	if (fileCount === 0 && violations.length === 0) {
		violations.push("site is empty");
	}
	return violations;
}

// Run the action only when this file is the entrypoint; importing it (tests)
// must not touch inputs.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
	try {
		const siteDir = getInput("path", { required: true });
		const maxFiles = Number.parseInt(getInput("max_files") || "20000", 10);
		const maxTotalMb = Number.parseInt(getInput("max_total_mb") || "512", 10);
		// A non-numeric cap falls back to the default instead of NaN (NaN makes
		// every comparison false and silently disables the cap).
		const maxFilesCap = Number.isFinite(maxFiles) && maxFiles > 0 ? maxFiles : 20000;
		const maxTotalMbCap = Number.isFinite(maxTotalMb) && maxTotalMb > 0 ? maxTotalMb : 512;
		const abs = path.resolve(siteDir);
		const violations = validateSite(abs, { maxFiles: maxFilesCap, maxTotalBytes: maxTotalMbCap * 1024 * 1024 });
		if (violations.length > 0) {
			for (const v of violations.slice(0, 50)) console.error(`::error::${v}`);
			if (violations.length > 50) console.error(`::error::…and ${violations.length - 50} more violation(s)`);
			process.exit(1);
		}
		console.log(`✅ Site at ${siteDir} is valid (regular files/directories only, within caps)`);
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exit(1);
	}
}
