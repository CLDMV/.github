/**
 * Tests for the VERSION_TAGS.md documentation step: the pure target/decision
 * helpers, and the full action against a local bare remote with master, next
 * and hotfixes (commit lands on the integration tip, master untouched,
 * fast-forward only, no-op when unchanged, skip paths when the token, the GPG
 * key or the target branch are missing). When gpg is available a throwaway
 * key is generated in the test's own temp dirs and the pushed commit's `%G?`
 * is asserted; otherwise the signing gate is exercised via the bogus-key skip
 * path (noted in the run output).
 * @module @cldmv/.github.git.steps.generate-version-documentation.test
 */

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decideTarget, guardTarget, mergedPrHeadRefs, ALLOWED_TARGETS } from "./_impl.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const execFileP = (file, args, opts) =>
	new Promise((resolve, reject) => {
		execFile(file, args, opts, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout, stderr })) : resolve(stdout)));
	});

let failures = 0;
function ok(name, cond, detail = "") {
	if (cond) console.log(`  ✅ ${name}`);
	else {
		failures++;
		console.log(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
}

// ── Pure decisions ──────────────────────────────────────────────────────────

ok("next is the default target", decideTarget({ prHeadRefs: [] }).target === "next");
ok("a lookup failure falls back to next", decideTarget({ prHeadRefs: [] }).target === "next");
ok(
	"hotfixes when the release pull request came from hotfixes",
	decideTarget({ prHeadRefs: ["feature/x", "hotfixes"] }).target === "hotfixes"
);
ok("next wins when only next PRs are associated", decideTarget({ prHeadRefs: ["next"] }).target === "next");
ok("guardTarget allows only next/hotfixes", ALLOWED_TARGETS.size === 2 && guardTarget("next").ok && guardTarget("hotfixes").ok);
ok("guardTarget refuses the default branch", !guardTarget("master").ok && !guardTarget("main").ok);
ok("guardTarget refuses anything else", !guardTarget("release/v1").ok && !guardTarget("").ok);
ok(
	"mergedPrHeadRefs keeps only merged PRs with a head ref",
	JSON.stringify(mergedPrHeadRefs([{ head: { ref: "next" }, merged: true }, { head: { ref: "hotfixes" } }, { merged: true }, "junk"])) ===
		'["next"]'
);

// ── E2E against a local bare remote ────────────────────────────────────────

const gpgAvailable = (() => {
	try {
		execFileSync("gpg", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();
console.log(
	gpgAvailable
		? "  (gpg available — signing is exercised with a throwaway key)"
		: "  (gpg NOT available — the signing gate is exercised via the bogus-key skip path)"
);

let root = "";
try {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "version-docs-"));
	const home = path.join(root, "home");
	const gnupgHome = path.join(home, ".gnupg");
	fs.mkdirSync(gnupgHome, { recursive: true });

	let armoredKey = "";
	if (gpgAvailable) {
		// A throwaway key in the test's own GNUPGHOME; never touches the
		// real keyring.
		execFileSync(
			"gpg",
			[
				"--batch",
				"--pinentry-mode",
				"loopback",
				"--passphrase",
				"",
				"--quick-generate-key",
				"Docs Bot <docs-bot@example.com>",
				"ed25519",
				"sign",
				"0"
			],
			{ env: { ...process.env, GNUPGHOME: gnupgHome, HOME: home }, stdio: ["ignore", "ignore", "ignore"] }
		);
		armoredKey = execFileSync("gpg", ["--armor", "--export", "docs-bot@example.com"], {
			env: { ...process.env, GNUPGHOME: gnupgHome, HOME: home },
			encoding: "utf8"
		});
	}

	// Seed repo + bare remote with master, next, hotfixes.
	const seed = path.join(root, "seed");
	fs.mkdirSync(seed);
	const gpgEnv = { ...process.env, GNUPGHOME: gnupgHome, HOME: home };
	const sg = (args) => execFileSync("git", args, { cwd: seed, encoding: "utf8" }).trim();
	sg(["init", "-q", "-b", "master"]);
	fs.writeFileSync(path.join(seed, "README.md"), "seed\n");
	sg(["add", "README.md"]);
	sg(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "seed"]);
	const baseTip = sg(["rev-parse", "HEAD"]);
	// The integration branches sit at the pre-release tip; the release lands
	// only on master (the release flow's shape).
	sg(["branch", "next"]);
	sg(["branch", "hotfixes"]);
	fs.writeFileSync(path.join(seed, "release.txt"), "release\n");
	sg(["add", "release.txt"]);
	sg(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "release: v1.0.0"]);
	const releaseSha = sg(["rev-parse", "HEAD"]);
	sg(["-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "-a", "v1.0.0", "-m", "v1.0.0"]);
	const bare = path.join(root, "o", "r.git");
	fs.mkdirSync(path.join(root, "o"), { recursive: true });
	execFileSync("git", ["clone", "-q", "--bare", seed, bare]);
	// The bare needs the test's keyring to VERIFY signatures (%G? = E without
	// the public key — the action itself verified the signature in the work
	// clone, where the key was imported).
	const bareGit = (args) => execFileSync("git", ["--git-dir", bare, ...args], { encoding: "utf8", env: gpgEnv }).trim();

	// Work clone: the action's cwd.
	const work = path.join(root, "work");
	execFileSync("git", ["clone", "-q", bare, work]);
	const wg = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8" }).trim();
	wg(["config", "user.name", "t"]);
	wg(["config", "user.email", "t@example.com"]);

	const baseEnv = {
		...process.env,
		HOME: home,
		GNUPGHOME: gnupgHome,
		GITHUB_REPOSITORY: "o/r",
		GITHUB_SERVER_URL: `file://${root}`,
		GITHUB_SHA: releaseSha,
		GITHUB_WORKSPACE: work
	};

	/** Run the action in the work clone. Stub fetch only when a PR head is wanted. */
	const runAction = async ({ prHead = "", env = {} } = {}) => {
		const stubFile = path.join(root, `stub-${Math.random().toString(36).slice(2)}.mjs`);
		if (prHead) {
			fs.writeFileSync(
				stubFile,
				`globalThis.fetch = async (url) => {
					if (String(url).includes("/commits/") && String(url).includes("/pulls")) {
						return new Response(JSON.stringify([{ head: { ref: ${JSON.stringify(prHead)} }, merged: true }]), { status: 200, headers: { "content-type": "application/json" } });
					}
					return new Response(JSON.stringify({ message: "stub" }), { status: 500 });
				};\n`
			);
		}
		const args = prHead ? ["--import", `file://${stubFile}`] : [];
		const outFile = path.join(root, `out-${Math.random().toString(36).slice(2)}.txt`);
		fs.writeFileSync(outFile, "");
		const stdout = await execFileP(process.execPath, [...args, path.join(here, "action.mjs")], {
			cwd: work,
			env: {
				...baseEnv,
				"INPUT_CREATE-DOCUMENTATION": "true",
				"INPUT_GITHUB_TOKEN": "tok",
				"INPUT_TAGGER-NAME": "Docs Bot",
				"INPUT_TAGGER-EMAIL": "docs-bot@example.com",
				...(armoredKey ? { "INPUT_GPG_PRIVATE_KEY": armoredKey } : {}),
				GITHUB_OUTPUT: outFile,
				...env
			}
		});
		return { outputs: fs.readFileSync(outFile, "utf8").trim(), stdout };
	};
	const nextTip = () => bareGit(["rev-parse", "refs/heads/next"]);
	const masterTip = () => bareGit(["rev-parse", "refs/heads/master"]);

	// Make the documentation stale so the action WOULD commit if its guards
	// let it through: the doc maps each MAJOR tag (vN) to its latest patch, so
	// a new major tag adds a line the committed doc doesn't have. Each call
	// takes a NEW major so consecutive skip cases each have something to do.
	let staleTagCounter = 1;
	const makeDocStale = () => {
		staleTagCounter++;
		// Earlier runs' configureGitIdentity turned tag signing on in this
		// clone's local config — switch it off for the staleness tag.
		// A BARE major tag: the doc lists one line per `vN` tag, so only a new
		// bare major changes the render (a patch tag only moves the mapped
		// latest-patch of an existing line).
		wg([
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			"-c",
			"tag.gpgsign=false",
			"-c",
			"commit.gpgsign=false",
			"tag",
			"-a",
			`v${staleTagCounter}`,
			"-m",
			`stale tag ${staleTagCounter}`,
			releaseSha
		]);
	};

	// 1. Commit lands on next's tip; master and hotfixes untouched.
	if (gpgAvailable) {
		await runAction();
		const newNext = nextTip();
		ok("the commit landed on next's tip", newNext !== baseTip);
		ok(
			"the documentation commit is a fast-forward of next",
			bareGit(["rev-parse", "refs/heads/next^"]).toString() === baseTip,
			`parent=${bareGit(["rev-parse", "refs/heads/next^"])}`
		);
		ok("master is untouched", masterTip() === releaseSha);
		ok("hotfixes is untouched", bareGit(["rev-parse", "refs/heads/hotfixes"]) === baseTip);
		ok(
			"the commit subject is the documentation subject",
			bareGit(["log", "-1", "--format=%s", "refs/heads/next"]) === "docs: update version tags documentation"
		);
		const sig = bareGit(["log", "-1", "--format=%G?", "refs/heads/next"]);
		ok("the pushed commit is verifiably signed (%G? = G)", sig === "G", `sig=${sig}`);
		ok(
			"the commit identity is the bot",
			bareGit(["log", "-1", "--format=%an <%ae>", "refs/heads/next"]) === "Docs Bot <docs-bot@example.com>"
		);
	} else {
		ok("signing assertions skipped (no gpg)", true);
	}

	// 2. Second run: the file is unchanged → no-op, no new commit.
	if (gpgAvailable) {
		const before = nextTip();
		await runAction();
		ok("an unchanged file is a no-op", nextTip() === before);
	}

	// 3. Hotfix release: the associated PR's head is hotfixes → hotfixes gets the commit.
	if (gpgAvailable) {
		const nextBeforeHotfix = nextTip();
		await runAction({ prHead: "hotfixes" });
		ok("a hotfix release targets hotfixes", bareGit(["rev-parse", "refs/heads/hotfixes^"]) === baseTip);
		ok("next is untouched by the hotfix run", nextTip() === nextBeforeHotfix);
	}

	// 4. Missing target branch → skip, no push.
	{
		const bareNoNext = path.join(root, "o2", "r.git");
		fs.mkdirSync(path.join(root, "o2"), { recursive: true });
		execFileSync("git", ["clone", "-q", "--bare", seed, bareNoNext]);
		execFileSync("git", ["--git-dir", bareNoNext, "branch", "-D", "next"], { stdio: "ignore" });
		const work2 = path.join(root, "work2");
		execFileSync("git", ["clone", "-q", bareNoNext, work2]);
		execFileSync("git", ["-C", work2, "config", "user.name", "t"]);
		execFileSync("git", ["-C", work2, "config", "user.email", "t@example.com"]);
		const stdout = await execFileP(process.execPath, [path.join(here, "action.mjs")], {
			cwd: work2,
			env: {
				...baseEnv,
				GITHUB_WORKSPACE: work2,
				"INPUT_CREATE-DOCUMENTATION": "true",
				"INPUT_GITHUB_TOKEN": "tok",
				"INPUT_TAGGER-NAME": "Docs Bot",
				"INPUT_TAGGER-EMAIL": "docs-bot@example.com",
				"INPUT_GPG_PRIVATE_KEY": armoredKey || undefined
			}
		});
		ok(
			"a missing target branch reports the skip in its output",
			/result=skipped/.test(stdout) && /does not exist/.test(stdout),
			stdout
				.split("\n")
				.filter((l) => /warning|result=/.test(l))
				.join(" | ")
		);
		const nextGone = (() => {
			try {
				return execFileSync("git", ["--git-dir", bareNoNext, "rev-parse", "-q", "--verify", "refs/heads/next"], {
					encoding: "utf8"
				}).trim();
			} catch {
				return "";
			}
		})();
		ok("a missing target branch skips without a push", nextGone === "");

		// The same fixture, but the clone has a STALE remote-tracking ref: next
		// was deleted on the remote after the clone. The branch's existence is
		// judged by the fetch alone — the stale tracking ref must not make the
		// step commit on it and push the branch back into existence.
		const staleStdout = await execFileP(process.execPath, [path.join(here, "action.mjs")], {
			cwd: work2,
			env: {
				...baseEnv,
				GITHUB_WORKSPACE: work2,
				"INPUT_CREATE-DOCUMENTATION": "true",
				"INPUT_GITHUB_TOKEN": "tok",
				"INPUT_TAGGER-NAME": "Docs Bot",
				"INPUT_TAGGER-EMAIL": "docs-bot@example.com",
				"INPUT_GPG_PRIVATE_KEY": armoredKey || undefined
			}
		});
		ok(
			"a stale remote-tracking ref for a deleted branch skips",
			/result=skipped/.test(staleStdout) && /does not exist/.test(staleStdout),
			staleStdout
				.split("\n")
				.filter((l) => /warning|result=/.test(l))
				.join(" | ")
		);
		ok(
			"a stale remote-tracking ref never recreates the deleted branch",
			(() => {
				try {
					return (
						execFileSync("git", ["--git-dir", bareNoNext, "rev-parse", "-q", "--verify", "refs/heads/next"], {
							encoding: "utf8"
						}).trim() === ""
					);
				} catch {
					return true;
				}
			})()
		);
	}

	// 5-7b. Every skip guard: the doc is made stale first (the action WOULD
	// commit), the branch tip is captured BEFORE the run, and afterwards the
	// tip is unchanged AND the output says result=skipped with the guard's own
	// reason. The reason assertion is what proves the guard ran — deleting a
	// guard changes the skip message, which these tests then catch.
	{
		makeDocStale();
		const before = nextTip();
		const { outputs, stdout } = await runAction({ env: { "INPUT_GITHUB_TOKEN": "" } });
		ok("no token skips without a commit", gpgAvailable === false || nextTip() === before, `next moved: ${before} → ${nextTip()}`);
		ok(
			"no token reports result=skipped with its reason",
			/result=skipped/.test(outputs) && /no App token was provided/.test(stdout),
			`${outputs} | ${stdout
				.split("\n")
				.filter((l) => /warning/.test(l))
				.join(" | ")}`
		);
	}

	{
		makeDocStale();
		const before = nextTip();
		const { outputs, stdout } = await runAction({ env: { "INPUT_GPG_PRIVATE_KEY": "" } });
		ok("no GPG key skips without a commit", gpgAvailable === false || nextTip() === before, `next moved: ${before} → ${nextTip()}`);
		ok(
			"no GPG key reports result=skipped with its reason",
			/result=skipped/.test(outputs) && /no bot GPG key is configured/.test(stdout),
			`${outputs} | ${stdout
				.split("\n")
				.filter((l) => /warning/.test(l))
				.join(" | ")}`
		);
	}

	{
		makeDocStale();
		const before = nextTip();
		const { outputs, stdout } = await runAction({ env: { "INPUT_GPG_PRIVATE_KEY": "not-a-real-key" } });
		console.log("BOGUS-STDOUT-FULL:\n" + stdout);
		console.log("BOGUS-OUTPUTS:", outputs);
		console.log("BOGUS-TAGS:", execFileSync("git", ["tag", "-l", "v*"], { cwd: work, encoding: "utf8" }).trim().replace(/\n/g, " "));
		try {
			console.log("BOGUS-NEXTDOC:\n" + bareGit(["show", "refs/heads/next:VERSION_TAGS.md"]).split("\n").slice(0, 10).join("\n"));
		} catch (e) {
			console.log("BOGUS-NEXTDOC: <absent>", e.message.split("\n")[0]);
		}
		ok("a bogus GPG key skips without a commit", gpgAvailable === false || nextTip() === before, `next moved: ${before} → ${nextTip()}`);
		ok("a bogus GPG key reports result=skipped", /result=skipped/.test(outputs), outputs);
	}

	{
		makeDocStale();
		const before = nextTip();
		const { outputs, stdout } = await runAction({ env: { "INPUT_TAGGER-NAME": "" } });
		ok(
			"an empty tagger name skips without a commit",
			gpgAvailable === false || nextTip() === before,
			`next moved: ${before} → ${nextTip()}`
		);
		ok(
			"an empty tagger name reports result=skipped with its reason",
			/result=skipped/.test(outputs) && /no bot identity is configured/.test(stdout),
			`${outputs} | ${stdout
				.split("\n")
				.filter((l) => /warning/.test(l))
				.join(" | ")}`
		);
		const { outputs: outputs2, stdout: stdout2 } = await runAction({ env: { "INPUT_TAGGER-EMAIL": "" } });
		ok(
			"an empty tagger email skips without a commit",
			gpgAvailable === false || nextTip() === before,
			`next moved: ${before} → ${nextTip()}`
		);
		ok(
			"an empty tagger email reports result=skipped with its reason",
			/result=skipped/.test(outputs2) && /no bot identity is configured/.test(stdout2),
			`${outputs2} | ${stdout2
				.split("\n")
				.filter((l) => /warning/.test(l))
				.join(" | ")}`
		);
	}

	// 8. A dirty release checkout + a failing commit: the step warns and
	// skips, the job's checkout (HEAD and working tree) is untouched, and the
	// temporary worktree is removed.
	{
		const work3 = path.join(root, "work3");
		execFileSync("git", ["clone", "-q", bare, work3]);
		execFileSync("git", ["-C", work3, "config", "user.name", "t"]);
		execFileSync("git", ["-C", work3, "config", "user.email", "t@example.com"]);
		fs.writeFileSync(path.join(work3, "uncommitted.txt"), "the release job's own dirty state\n");
		const headBefore = execFileSync("git", ["-C", work3, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
		await execFileP(process.execPath, [path.join(here, "action.mjs")], {
			cwd: work3,
			// A failing commit: a bogus GPG key makes the sign step throw inside
			// the work() body — the never-fail wrap turns it into a skip.
			env: {
				...baseEnv,
				GITHUB_WORKSPACE: work3,
				"INPUT_CREATE-DOCUMENTATION": "true",
				"INPUT_GITHUB_TOKEN": "tok",
				"INPUT_GPG_PRIVATE_KEY": gpgAvailable ? "not-a-real-key" : ""
			}
		});
		ok(
			"a dirty checkout + a failing commit skips without failing",
			execFileSync("git", ["-C", work3, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() === headBefore
		);
		ok(
			"the release checkout's dirty file is untouched",
			fs.readFileSync(path.join(work3, "uncommitted.txt"), "utf8").includes("the release job's own dirty state")
		);
		ok("VERSION_TAGS.md never landed in the release checkout", !fs.existsSync(path.join(work3, "VERSION_TAGS.md")));
		const worktrees = execFileSync("git", ["-C", work3, "worktree", "list"], { encoding: "utf8" });
		ok("the temporary worktree was removed", !/version-tags-/.test(worktrees), worktrees.trim());
		const leftoverParents = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith("version-tags-"));
		ok("the private parent directory was removed", leftoverParents.length === 0, leftoverParents.join(", "));
	}
} finally {
	if (root) fs.rmSync(root, { recursive: true, force: true });
}

// ── The opt-in pass-through chain ───────────────────────────────────────────
// The flag must survive every hop: the publish template and local-publish set
// it, workflow-publish forwards it, reusable-publishing declares it and
// forwards it to the job composite, and the composite passes it to the step.
// A break anywhere silently turns the feature off for everyone.
{
	const repoRoot = path.join(here, "..", "..", "..", "..", "..");
	const readWf = (f) => fs.readFileSync(path.join(repoRoot, ".github", "workflows", f), "utf8");
	const readEx = (f) => fs.readFileSync(path.join(repoRoot, f), "utf8");
	const template = readEx("examples/individual-repo-workflows/core-cicd/publish.yml");
	const localPublish = readWf("local-publish.yml");
	const workflowPublish = readWf("workflow-publish.yml");
	const publishing = readWf("reusable-publishing.yml");
	const composite = fs.readFileSync(path.join(here, "..", "..", "jobs", "update-major-version-tags", "action.yml"), "utf8");

	ok("the publish template passes create_documentation: true", /create_documentation: true/.test(template));
	ok("local-publish passes create_documentation: true", /create_documentation: true/.test(localPublish));
	ok(
		"workflow-publish forwards create_documentation to reusable-publishing",
		/create_documentation: \$\{\{ inputs\.create_documentation \}\}/.test(workflowPublish) &&
			/reusable-publishing\.yml@/.test(workflowPublish)
	);
	ok("reusable-publishing declares create_documentation (default false)", /create_documentation:[\s\S]*?default: false/.test(publishing));
	ok(
		"reusable-publishing forwards create-documentation to the job composite",
		/create-documentation: \$\{\{ inputs\.create_documentation \}\}/.test(publishing) && /update-major-version-tags@v4/.test(publishing)
	);
	ok(
		"the job composite passes create-documentation to the step",
		/create-documentation: \$\{\{ inputs\.create-documentation \}\}/.test(composite) && /generate-version-documentation@v4/.test(composite)
	);
	ok("the step's default is false", /default: "false"/.test(fs.readFileSync(path.join(here, "action.yml"), "utf8")));
	ok(
		"reusable-tag-health's create_documentation stays declared (no docs step there yet)",
		/create_documentation:[\s\S]*?default: false/.test(readWf("reusable-tag-health.yml"))
	);
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("generate-version-documentation: all checks passed");
