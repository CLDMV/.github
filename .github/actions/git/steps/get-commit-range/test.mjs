#!/usr/bin/env node
// get-commit-range over ordinary repositories: which base it picks, the
// outputs, the categorized commits, and where the commits file goes.
// Run: node .github/actions/git/steps/get-commit-range/test.mjs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { actions, checks, readOutputs, repoWithOrigin, runAction, scratch } from "../../utilities/test-repo.mjs";
import { categorizeCommits } from "./action.mjs";

const root = scratch("commit-range-");
const { eq, done } = checks();
const temp = path.join(root, "runner-temp");
fs.mkdirSync(temp);

const range = (work, env = {}) => {
	const result = runAction("git/steps/get-commit-range/action.mjs", { root, cwd: work, env: { RUNNER_TEMP: temp, ...env } });
	eq(result.status, 0, "the step succeeds", result.log);
	return result;
};
const picked = ({ outputs }) => [outputs["base-ref"], outputs["commit-range"], outputs["commit-count"], outputs["has-commits"]];
const commitsIn = ({ outputs }) => JSON.parse(fs.readFileSync(outputs["commits-file"], "utf8"));
const subjects = (result) => commitsIn(result).map((c) => `${c.category}:${c.subject}`);

const here = path.join(actions, "git/steps/get-commit-range");

/** The `env:` mapping and `run:` block of action.yml's one step. */
function step() {
	const lines = fs.readFileSync(path.join(here, "action.yml"), "utf8").split("\n");
	const block = (key) => {
		const at = lines.findIndex((line) => line.trim() === key);
		if (at < 0) return [];
		const indent = lines[at].length - lines[at].trimStart().length;
		const body = [];
		for (const line of lines.slice(at + 1)) {
			if (line.trim() && line.length - line.trimStart().length <= indent) break;
			body.push(line.slice(indent + 2));
		}
		return body;
	};
	const env = block("env:")
		.filter((line) => line.trim())
		.map((line) => line.match(/^([\w-]+):\s*(.*)$/).slice(1));
	return { env, run: block("run: |").join("\n") };
}

/** Run the step with bash, its expressions replaced by text as the runner does. */
function runStep(work, inputs, actionPath = here) {
	const values = { "inputs.base-ref": "", "inputs.head-ref": "HEAD", "inputs.exclude-version": "", "inputs.debug": "false" };
	for (const [name, value] of Object.entries(inputs)) values[`inputs.${name}`] = value;
	values["github.action_path"] = actionPath;
	const fill = (text) =>
		text.replace(/\$\{\{\s*([\w.-]+)\s*\}\}/g, (all, name) => {
			if (!(name in values)) throw new Error(`no value for ${all}`);
			return values[name];
		});
	const { env, run } = step();
	const dir = fs.mkdtempSync(path.join(root, "step-"));
	const script = path.join(dir, "step.sh");
	const output = path.join(dir, "output");
	fs.writeFileSync(script, fill(run));
	fs.writeFileSync(output, "");
	const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
		cwd: work,
		encoding: "utf8",
		env: {
			...process.env,
			RUNNER_TEMP: temp,
			GITHUB_OUTPUT: output,
			...Object.fromEntries(env.map(([key, value]) => [key, fill(value)]))
		}
	});
	return { status: result.status, log: `${result.stdout}${result.stderr}`, outputs: readOutputs(output) };
}

try {
	console.log("action.yml step:");
	const stepRepo = repoWithOrigin(root, "step");
	stepRepo.commit("chore: start");
	stepRepo.git("tag", "v1.0.0-$x");
	stepRepo.commit("fix: one");
	stepRepo.git("tag", 'v1.0.0-"q');
	stepRepo.git("push", "-q", "origin", "master", "--tags");

	// A stand-in action.mjs that records what the step handed it.
	const recorder = path.join(root, "recorder");
	fs.mkdirSync(recorder);
	fs.writeFileSync(
		path.join(recorder, "action.mjs"),
		`import fs from "node:fs";
const names = ["HEAD_REF", "BASE_REF_OVERRIDE", "EXCLUDE_VERSION", "DEBUG"];
fs.appendFileSync(process.env.GITHUB_OUTPUT, "seen=" + JSON.stringify(names.map((name) => process.env[name])) + "\\n");`
	);
	for (const value of ["v1.0.0-$x", 'v1.0.0-"q', "a b 'c' \\d"]) {
		const seen = runStep(stepRepo.work, { "head-ref": value, "base-ref": value, "exclude-version": value, "debug": value }, recorder);
		eq(JSON.parse(seen.outputs.seen || "[]"), [value, value, value, value], `${value} arrives unchanged`, seen.log);
	}
	let real = runStep(stepRepo.work, { "base-ref": "v1.0.0-$x", "head-ref": 'v1.0.0-"q' });
	eq(
		[real.status, real.outputs["commit-range"], real.outputs["commit-count"]],
		[0, 'v1.0.0-$x..v1.0.0-"q', "1"],
		"the action reads the range between the two tags",
		real.log
	);
	real = runStep(stepRepo.work, { "head-ref": "" });
	eq([real.status, real.outputs["commit-range"]?.endsWith("..HEAD")], [0, true], "an empty head-ref means HEAD", real.log);

	console.log("latest version tag:");
	const { work, git, commit } = repoWithOrigin(root, "tags");
	commit("chore: start", "2026-01-01T00:00:00Z");
	git("tag", "v1.9.0");
	commit("fix: nine", "2026-01-02T00:00:00Z");
	git("tag", "-a", "-m", "ten", "v1.10.0");
	commit('feat: something\n\nA body with $dollars, "quotes" and %H.', "2026-01-03T00:00:00Z");
	git("tag", "v1.10.0-rc.1");
	commit("fix: last", "2026-01-04T00:00:00Z");
	git("push", "-q", "origin", "master", "--tags");

	let result = range(work);
	eq(picked(result), ["v1.10.0", "v1.10.0..HEAD", "2", "true"], "v1.10.0 is newer than v1.9.0; the rc tag is no version");
	eq(subjects(result), ["fix:fix: last", "feature:feat: something"], "the commits are categorized");
	const [, feature] = commitsIn(result);
	eq(
		[feature.body, feature.author, feature.email],
		['feat: something\n\nA body with $dollars, "quotes" and %H.', "Test Person", "person@example.com"],
		"body, author and email"
	);
	eq(feature.date.length > 0 && feature.hash.length === 7, true, "date and short hash");

	const file = result.outputs["commits-file"];
	eq(path.basename(file), "gh-commits.json", "the commits file keeps its name");
	eq(path.dirname(path.dirname(file)), temp, "inside a folder of its own under RUNNER_TEMP");
	const opened = fs.openSync(file, "r");
	eq(fs.fstatSync(opened).mode & 0o777, 0o600, "readable by its owner only");
	eq(
		JSON.parse(fs.readFileSync(opened, "utf8")).map((c) => c.subject),
		["fix: last", "feat: something"],
		"the file holds the commits"
	);
	fs.closeSync(opened);
	eq(range(work).outputs["commits-file"] !== file, true, "a second run gets another folder");

	console.log("exclude-version:");
	result = range(work, { EXCLUDE_VERSION: "v1.10.0" });
	eq(picked(result), ["v1.9.0", "v1.9.0..HEAD", "3", "true"], "the excluded tag is skipped");

	console.log("head-ref and an override:");
	result = range(work, { BASE_REF_OVERRIDE: "v1.9.0", HEAD_REF: "v1.10.0" });
	eq(picked(result), ["v1.9.0", "v1.9.0..v1.10.0", "1", "true"], "the range ends at head-ref");
	eq(subjects(result), ["fix:fix: nine"], "only those commits");

	console.log("no tags:");
	const plain = repoWithOrigin(root, "none");
	const first = plain.commit("chore: start");
	plain.commit("fix: one");
	plain.git("push", "-q", "origin", "master");
	result = range(plain.work);
	eq(picked(result), [first, `${first}..HEAD`, "1", "true"], "the initial commit is the base");

	console.log("no tags, two first commits:");
	const joined = repoWithOrigin(root, "joined");
	const oldest = joined.commit("chore: start", "2026-01-01T00:00:00Z");
	joined.git("checkout", "-q", "--orphan", "other");
	joined.commit("chore: other start", "2026-01-02T00:00:00Z");
	joined.git("checkout", "-q", "master");
	joined.git("merge", "-q", "--allow-unrelated-histories", "-m", "join", "other");
	joined.git("push", "-q", "origin", "master");
	result = range(joined.work);
	eq(picked(result), [oldest, `${oldest}..HEAD`, "2", "true"], "the oldest one is the base");

	console.log("orphaned tag:");
	const orphan = repoWithOrigin(root, "orphan");
	orphan.commit("chore: start", "2026-01-01T00:00:00Z");
	orphan.git("checkout", "-q", "-b", "side");
	orphan.commit("release: v2.0.0", "2026-01-02T00:00:00Z");
	orphan.git("tag", "v2.0.0");
	orphan.git("checkout", "-q", "master");
	const squash = orphan.commit("release: v2.0.0 squashed", "2026-01-03T00:00:00Z");
	orphan.git("push", "-q", "origin", "master", "--tags");
	orphan.git("checkout", "-q", "-b", "next");
	orphan.commit("fix: after", "2026-01-04T00:00:00Z");
	result = range(orphan.work);
	eq(picked(result), [squash, `${squash}..HEAD`, "1", "true"], "the merge base with origin/master replaces it");

	console.log("empty range falls back to the merge base:");
	orphan.git("tag", "v3.0.0");
	result = range(orphan.work);
	eq(picked(result), [squash, `${squash}..HEAD`, "1", "true"], "the fallback range is used");

	console.log("a history over 1 MiB:");
	const long = repoWithOrigin(root, "long");
	long.commit("chore: start");
	long.git("tag", "v1.0.0");
	const paragraph = `${"A long line of commit text. ".repeat(40)}\n`.repeat(100);
	for (let i = 1; i <= 12; i++) long.commit(`fix: change ${i}\n\n${paragraph}`);
	long.git("push", "-q", "origin", "master", "--tags");
	// The step prints the whole log too, more than the shared runner captures.
	const output = path.join(root, "long-output");
	fs.writeFileSync(output, "");
	const run = spawnSync(process.execPath, [path.join(here, "action.mjs")], {
		cwd: long.work,
		stdio: "ignore",
		env: { ...process.env, RUNNER_TEMP: temp, GITHUB_OUTPUT: output }
	});
	eq(run.status, 0, "the step succeeds");
	result = { outputs: readOutputs(output) };
	const written = JSON.parse(fs.readFileSync(result.outputs["commits-file"], "utf8"));
	eq(fs.statSync(result.outputs["commits-file"]).size > 1024 * 1024, true, "the list is larger than 1 MiB");
	eq([result.outputs["commit-count"], written.length], ["12", 12], "every commit is read");
	eq(written[11].subject, "fix: change 1", "down to the oldest one");

	console.log("nothing in the range:");
	const same = long.git("rev-parse", "HEAD").trim();
	result = range(long.work, { BASE_REF_OVERRIDE: same, HEAD_REF: same });
	eq(JSON.parse(fs.readFileSync(result.outputs["commits-file"], "utf8")), [], "an empty list, and the step passes");

	console.log("git can't read the range:");
	// Ahead of master, so the fallback would find commits.
	long.commit("fix: not pushed yet");
	for (const env of [{ BASE_REF_OVERRIDE: "v0.0.0-missing" }, { BASE_REF_OVERRIDE: "v1.0.0", HEAD_REF: "no-such-branch" }]) {
		const failed = runAction("git/steps/get-commit-range/action.mjs", { root, cwd: long.work, env: { RUNNER_TEMP: temp, ...env } });
		eq(failed.status === 0, false, `${Object.values(env).join(" / ")} fails the step`, failed.log);
		eq(failed.outputs["has-commits"], undefined, "and reports no result");
	}

	console.log("a commit with one of our types is not guessed by its words:");
	const categoryOf = (subject, body = subject) =>
		categorizeCommits(
			"a..b",
			`COMMIT_START\n${"a".repeat(40)}\n${subject}\n${body}\nAUTHOR:A\nEMAIL:a@example.com\nDATE:d\nPARENTS:p\nCOMMIT_END`
		)[0].category;
	for (const [subject, category] of [
		["deps: require minimatch 11.0.25 or newer", "other"],
		["deps(deps): bump the patch group with 2 updates", "other"],
		["deps(deps-dev): bump the new-tools group", "other"],
		["build(deps-dev): bump address from 1.0.0 to 1.0.1", "other"],
		["perf: address padding", "other"],
		["perf(parser): fix a slow loop", "other"],
		["build: add x", "other"],
		["revert: fix y", "other"],
		["revert(api): add the new flag", "other"],
		["feat: fix y", "feature"],
		["fix: add x", "fix"],
		["docs: fix a new typo", "maintenance"],
		["deps!: require a newer minimatch", "breaking"],
		["perf(api)!: address padding", "breaking"],
		["Add x", "feature"],
		["agent: add x", "feature"],
		["deps-dev: bump the new-tools group", "feature"],
		["Fix y", "fix"],
		["tidy the padding", "feature"],
		["tidy up", "other"]
	]) {
		eq(categoryOf(subject), category, `${subject} → ${category}`);
	}
	eq(categoryOf("revert: fix y", "revert: fix y\n\nBREAKING CHANGE: gone"), "breaking", "a breaking footer still wins");
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
done("get-commit-range");
