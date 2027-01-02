import { appendFileSync, mkdtempSync, writeFileSync } from "fs";
import os from "node:os";
import path from "node:path";
import { gitCommand, isAncestor } from "../../utilities/git-utils.mjs";
import { debugLog, runFile } from "../../../common/common/core.mjs";
import { CONVENTIONAL_TYPES } from "../../../common/steps/commit-subjects/action.mjs";

// Global DEBUG flag - read from environment
const DEBUG = process.env.DEBUG === "true";

/**
 * The merge base of HEAD with origin/master, else origin/main.
 * @returns {string} The commit, or "" when neither has one.
 */
function mergeBaseWithDefaultBranch() {
	for (const branch of ["origin/master", "origin/main"]) {
		try {
			return runFile("git", ["merge-base", "HEAD", branch], { stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			// no such branch, or no common history
		}
	}
	return "";
}

/**
 * Categorize commits based on conventional commit patterns and content
 * @param {string} commitRange - Git commit range to analyze
 * @param {string|null} allCommits - Optional pre-existing commit data (for testing)
 * @returns {Array} Array of commit objects with categorization, empty when the range has none
 * @throws {Error} When git can't read the range.
 */
export function categorizeCommits(commitRange, allCommits = null) {
	try {
		if (!allCommits) {
			console.log(`🔍 DEBUG: About to execute git log for range: ${commitRange}`);
			// Use a more reliable separator pattern - newline + special marker
			// PARENTS:%P (space-separated parent SHAs) drives structural
			// merge-commit detection below — placed AFTER DATE so it doesn't
			// shift the hash/subject/body/author index parsing.
			allCommits = gitCommand([
				"log",
				"--pretty=format:COMMIT_START%n%H%n%s%n%B%nAUTHOR:%an%nEMAIL:%ae%nDATE:%ad%nPARENTS:%P%nCOMMIT_END",
				"--date=iso",
				"--end-of-options",
				commitRange
			]);

			if (!allCommits) {
				return [];
			}

			console.log(`🔍 DEBUG: Raw git log output for ${commitRange}:`);
			console.log(allCommits);
		} else {
			console.log(`🔍 DEBUG: Using provided commit data for range: ${commitRange}`);
		}

		const commits = allCommits
			.split("COMMIT_START\n") // Split by our custom marker
			.filter((block) => block.trim()) // Remove empty blocks
			.map((commitBlock) => {
				if (!commitBlock.trim()) return null; // Skip empty blocks

				// Debug each commit block being processed
				if (DEBUG) console.log(`🔍 DEBUG: Processing commit block: "${commitBlock.substring(0, 100)}..."`);

				const lines = commitBlock.split("\n");
				if (lines.length < 6) {
					console.log(`🔍 DEBUG: Skipping malformed commit block (${lines.length} lines): "${commitBlock.substring(0, 100)}..."`);
					return null;
				}

				// Parse the structured format
				const hash = lines[0];
				const subject = lines[1];

				// Find the body (everything between subject and AUTHOR: line)
				const authorIndex = lines.findIndex((line) => line.startsWith("AUTHOR:"));
				const body = authorIndex > 2 ? lines.slice(2, authorIndex).join("\n").trim() : "";

				const author = lines[authorIndex]?.replace("AUTHOR:", "") || "";
				const email = lines[authorIndex + 1]?.replace("EMAIL:", "") || "";
				const date = lines[authorIndex + 2]?.replace("DATE:", "") || "";

				// Debug the parsed parts
				if (DEBUG)
					console.log(
						`🔍 DEBUG: Parsed parts - hash: "${hash}", subject: "${subject}", body: "${body ? body.substring(0, 50) + "..." : "empty"}"`
					);

				// Validate required fields
				if (!hash || !subject) {
					console.log(`🔍 DEBUG: Skipping commit with missing hash or subject: "${commitBlock.substring(0, 100)}..."`);
					return null;
				}

				// Extra safety check before toLowerCase
				if (typeof subject !== "string") {
					console.log(`🔍 DEBUG: Subject is not a string: ${typeof subject}, value:`, subject);
					return null;
				}

				const lower = subject.toLowerCase();

				let category;
				let type = null;
				let scope = null;
				let isBreaking = false;

				// Skip merge commits structurally (≥2 parents) — they're not
				// change-bearing and shouldn't be in changelogs. Subject-based
				// detection (the old `Merge pull request …` match) is unreliable:
				// the v4 flow merges feature PRs into next with merge commits
				// AND the repo sets merge_commit_title: PR_TITLE, so those merge
				// commits are titled `feat: … (#N)` — a subject check misses them
				// and the conventional categorizer below would file them as real
				// features/fixes (the duplicate lines seen in release PR bodies).
				// Parent count is unambiguous. Returning early also keeps the
				// later categorization from overwriting this category. "merge" is
				// excluded from every changelog section downstream.
				const parentsLine = lines.find((line) => line.startsWith("PARENTS:"));
				const parentCount = parentsLine ? parentsLine.replace("PARENTS:", "").trim().split(/\s+/).filter(Boolean).length : 0;
				if (parentCount >= 2) {
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → merge (${parentCount} parents, skipped from changelog)`);
					return {
						hash: hash.substring(0, 7),
						subject,
						body: body || "",
						author,
						email,
						date,
						category: "merge",
						type: null,
						scope: null,
						isBreaking: false
					};
				}

				// Parse conventional commit format
				const conventionalMatch = subject.match(/^(\w+)(\([^)]+\))?(!)?:\s*(.+)/);
				if (conventionalMatch) {
					type = conventionalMatch[1];
					scope = conventionalMatch[2] ? conventionalMatch[2].slice(1, -1) : null; // Remove parentheses
					isBreaking = !!conventionalMatch[3];

					if (DEBUG) {
						console.log(`🔍 REGEX DEBUG: "${subject}" → type: "${type}", scope: "${scope}", isBreaking: ${isBreaking}`);
					}
				} else {
					if (DEBUG) {
						console.log(`🔍 REGEX DEBUG: "${subject}" → NO MATCH`);
					}
				}

				// Determine category - order matters!
				// First check for release commits - these should be excluded entirely
				if (type === "release" || lower.startsWith("release:") || lower.startsWith("release!:")) {
					category = "maintenance";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → maintenance (release commit)`);
				}
				// Breaking change per Conventional Commits: the `!` mark (isBreaking)
				// or a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer in the BODY — NOT a
				// loose "break" substring, which mis-flagged e.g. "… to break the
				// deadlock" and forced a spurious MAJOR bump (a .github v5.0.0 fork).
				else if ((isBreaking || /^BREAKING[\s-]CHANGE:/m.test(body || "")) && type !== "release") {
					category = "breaking";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → breaking`);
				}
				// Check conventional commit types FIRST (they take precedence over content-based)
				else if (type === "feat" || type === "feature") {
					category = "feature";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → feature (conventional)`);
				} else if (type === "fix") {
					category = "fix";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → fix (conventional)`);
				} else if (type === "chore" || type === "docs" || type === "style" || type === "refactor" || type === "test" || type === "ci") {
					category = "maintenance";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → maintenance (conventional)`);
				}
				// Any other type of ours (deps, perf, …) is never guessed from its words
				else if (CONVENTIONAL_TYPES.includes(type)) {
					category = "other";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → other (conventional)`);
				}
				// Guess from the words only when the subject has none of our types
				else if (lower.includes("fix") || lower.includes("bug") || lower.includes("patch")) {
					category = "fix";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → fix (content-based)`);
				} else if (lower.includes("add") || lower.includes("new") || lower.includes("feature")) {
					category = "feature";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → feature (content-based)`);
				} else {
					category = "other";
					if (DEBUG) console.log(`🔍 CATEGORY DEBUG: "${subject}" → other (default)`);
				}

				return {
					hash: hash.substring(0, 7), // Short hash
					subject,
					body: body || "", // Body may be empty
					author,
					email,
					date,
					category,
					type,
					scope,
					isBreaking
				};
			})
			.filter((commit) => commit !== null); // Remove null entries from malformed lines

		// Debug logging for each commit's categorization
		if (DEBUG) {
			console.log("🔍 DEBUG: Individual commit categorization:");
			commits.forEach((commit) => {
				console.log(`  ${commit.hash}: "${commit.subject}" → ${commit.category} (type: ${commit.type}, breaking: ${commit.isBreaking})`);
			});
		}

		return commits;
	} catch (error) {
		// An empty list would read as "nothing to release" and pass (#855).
		throw new Error(`Could not read the commits in ${commitRange}: ${error.message}`, { cause: error });
	}
}

// Main logic - only run if this script is executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
	// Get inputs from environment
	const HEAD_REF = process.env.HEAD_REF || "HEAD";
	const BASE_REF_OVERRIDE = process.env.BASE_REF_OVERRIDE;
	const EXCLUDE_VERSION = process.env.EXCLUDE_VERSION;

	debugLog(`Getting commit range for ${HEAD_REF}`);
	debugLog(`head-ref=${HEAD_REF}`);
	debugLog(`base-ref override=${BASE_REF_OVERRIDE || "(none)"}`);

	// Fetch all tags to ensure we have the complete tag history
	console.log("🔍 Fetching all tags from remote...");
	gitCommand(["fetch", "--tags", "--force"], true);
	gitCommand(["fetch", "origin", "master", "--tags"], true);
	// Only try main if master fails (some repos use main as default)
	gitCommand(["fetch", "origin", "main", "--tags"], true);

	if (DEBUG) {
		console.log("🔍 DEBUG: Available tags after fetch:");
		const tags = gitCommand(["tag", "-l", "--sort=v:refname"], true);
		console.log(tags.split("\n").slice(-10).join("\n"));
	}

	// Determine base ref
	let baseRef;
	if (BASE_REF_OVERRIDE) {
		baseRef = BASE_REF_OVERRIDE;
		console.log(`🔍 Using override base ref: ${baseRef}`);
	} else {
		// Use the latest semantic version tag (excluding specified version if provided)
		console.log("🔍 DEBUG: Looking for latest semantic version tag...");

		if (EXCLUDE_VERSION) {
			console.log(`🔍 DEBUG: Excluding version ${EXCLUDE_VERSION} from tag search`);
		}

		// Oldest version first.
		const versionTags = gitCommand(["tag", "-l", "--sort=v:refname"], true)
			.split("\n")
			.filter((tag) => /^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag) && tag !== EXCLUDE_VERSION);
		console.log(
			`🔍 DEBUG: All semantic version tags found${EXCLUDE_VERSION ? ` (excluding ${EXCLUDE_VERSION})` : ""}: ${versionTags.join("\n")}`
		);

		baseRef = versionTags.at(-1) || "";
		console.log(`🔍 Latest semantic version tag found: ${baseRef || "(none)"}`);

		// Debug: Check if the tag points to a commit that exists in current branch history
		if (baseRef) {
			const tagCommit = gitCommand(["rev-list", "-n", "1", `refs/tags/${baseRef}`], true);
			const tagInHistory = isAncestor(tagCommit, "HEAD") ? "yes" : "no";
			console.log(`🔍 DEBUG: Tag ${baseRef} points to commit ${tagCommit}`);
			console.log(`🔍 DEBUG: Is tag commit in HEAD history? ${tagInHistory}`);

			if (tagInHistory === "no") {
				console.log(`⚠️ WARNING: Tag ${baseRef} points to orphaned commit ${tagCommit} (not in current branch history)`);
				console.log(`⚠️ This likely happened due to squash-and-merge after tagging`);
				console.log(`⚠️ Trying to find merge base with master/main branch...`);

				// Try to find a better base by looking at the merge-base with master/main
				const masterBase = mergeBaseWithDefaultBranch();
				if (masterBase) {
					console.log(`🔍 DEBUG: Found merge base with master/main: ${masterBase}`);
					// If the tag is older than the merge base, use the merge base
					const tagCommitTime = gitCommand(["log", "-1", "--format=%at", tagCommit], true);
					const mergeBaseTime = gitCommand(["log", "-1", "--format=%at", masterBase], true);

					if (parseInt(tagCommitTime) < parseInt(mergeBaseTime)) {
						console.log(`🔍 DEBUG: Tag is older than merge base, using merge base instead`);
						baseRef = masterBase;
					}
				}
			}
		}
	}

	let commitRange;
	if (!baseRef) {
		console.log("⚠️ No base ref found, using initial commit");
		// Joined histories have several first commits; the oldest is listed last.
		const initialCommit = gitCommand(["rev-list", "--max-parents=0", "HEAD"], true).split("\n").at(-1);
		baseRef = initialCommit;
		commitRange = `${baseRef}..${HEAD_REF}`;
	} else {
		commitRange = `${baseRef}..${HEAD_REF}`;
	}

	console.log(`📋 Commit range: ${commitRange}`);
	console.log(`🔍 DEBUG: Base ref: ${baseRef}`);
	console.log(`🔍 DEBUG: Head ref: ${HEAD_REF}`);

	// Check if there are commits in the range. One that git can't read fails the
	// step: it must not pass for an empty one and take the fallback below.
	const commitCount = parseInt(gitCommand(["rev-list", "--count", "--end-of-options", commitRange]));
	let hasCommits = commitCount > 0;

	if (hasCommits) {
		console.log(`✅ Found ${commitCount} commits in range`);
		if (DEBUG) {
			console.log("🔍 DEBUG: Commits in range:");
			const commits = gitCommand(["log", "--oneline", "-10", "--end-of-options", commitRange], true);
			console.log(commits);
		}
		// Always show first few commits for debugging
		console.log("🔍 DEBUG: First few commits in range:");
		const commitSummary = gitCommand(["log", "--oneline", "-5", "--end-of-options", commitRange], true);
		console.log(commitSummary);
	} else {
		console.log("ℹ️ No commits found in range");
		console.log(`🔍 DEBUG: This means the range ${commitRange} contains no commits`);
		console.log(`🔍 DEBUG: This could indicate:`);
		console.log(`🔍 DEBUG: - The base tag ${baseRef} is equal to or ahead of HEAD`);
		console.log(`🔍 DEBUG: - The tag was created on the current commit`);
		console.log(`🔍 DEBUG: - There's a branch/tag reference issue`);

		// Fallback: try using merge-base with master/main
		console.log("🔍 DEBUG: Trying fallback strategy with merge-base...");
		const fallbackBase = mergeBaseWithDefaultBranch();

		if (fallbackBase && fallbackBase !== baseRef) {
			console.log(`🔍 DEBUG: Found merge-base fallback: ${fallbackBase}`);
			const fallbackRange = `${fallbackBase}..${HEAD_REF}`;
			const fallbackCount = parseInt(gitCommand(["rev-list", "--count", "--end-of-options", fallbackRange], true) || "0");

			if (fallbackCount > 0) {
				console.log(`🔍 DEBUG: Fallback range ${fallbackRange} has ${fallbackCount} commits`);
				console.log(`🔍 DEBUG: Using fallback range instead`);
				baseRef = fallbackBase;
				commitRange = fallbackRange;

				console.log("🔍 DEBUG: First few commits in fallback range:");
				const fallbackSummary = gitCommand(["log", "--oneline", "-5", "--end-of-options", fallbackRange], true);
				console.log(fallbackSummary);
			}
		}
	}

	// Categorize commits for potential future use
	const categorizedCommits = categorizeCommits(commitRange);

	if (DEBUG) {
		console.log("🔍 DEBUG: Commit categorization:");
		const counts = categorizedCommits.reduce((acc, commit) => {
			acc[commit.category] = (acc[commit.category] || 0) + 1;
			return acc;
		}, {});
		Object.entries(counts).forEach(([category, count]) => {
			console.log(`  ${category}: ${count}`);
		});
	}

	// Recalculate commit count after potential fallback
	const finalCommitCount = parseInt(gitCommand(["rev-list", "--count", "--end-of-options", commitRange]));
	const finalHasCommits = finalCommitCount > 0;

	console.log(`🔍 DEBUG: Final commit count: ${finalCommitCount}`);
	console.log(`🔍 DEBUG: Final has commits: ${finalHasCommits}`);

	// Write commits to a temp file to avoid "Argument list too long" errors
	// when the JSON is passed as an environment variable in subsequent steps.
	// A fresh folder per run, and readers take the path from the output.
	const commitsDir = mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "gh-commits-"));
	const commitsFilePath = path.join(commitsDir, "gh-commits.json");
	writeFileSync(commitsFilePath, JSON.stringify(categorizedCommits), { mode: 0o600 });
	console.log(`✅ Wrote ${categorizedCommits.length} commits to ${commitsFilePath}`);

	// Set outputs for GitHub Actions
	const outputs = [
		`last-tag=${baseRef}`,
		`commit-range=${commitRange}`,
		`has-commits=${finalHasCommits}`,
		`base-ref=${baseRef}`,
		`commit-count=${finalCommitCount}`,
		`commits-file=${commitsFilePath}`
	];

	outputs.forEach((output) => {
		appendFileSync(process.env.GITHUB_OUTPUT, output + "\n");
	});

	console.log("✅ Commit range analysis complete");
} // End main execution block
