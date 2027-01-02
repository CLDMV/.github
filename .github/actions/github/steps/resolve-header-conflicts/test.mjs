#!/usr/bin/env node
/**
 * @fileoverview Tests for resolve-header-conflicts: the stamp-line parser, the
 * hunk and file resolvers, the PR skip rules and comment text, and, against
 * real throwaway git repositories, the local merge plan and the
 * branch-predates-the-last-release check. No network.
 * Run via `npm test` from the repo root.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	APPROVER_NOT_CONFIGURED,
	approvalToRestore,
	buildApprovalBody,
	buildComment,
	buildCommitMessage,
	commentMarker,
	hasMarkerForBase,
	parseStampLine,
	parseStampTime,
	planHeaderMerge,
	predatesLastRelease,
	resolveStampFile,
	resolveStampHunk,
	skipReason,
	splitConflicts,
	tableCell
} from "./action.mjs";

let failures = 0;

function eq(actual, expected, label) {
	if (JSON.stringify(actual) === JSON.stringify(expected)) console.log(`  ✅ ${label}`);
	else {
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

const T1 = " *\t@Last modified time: 2026-11-28T04:30:36-08:00 (1795869036)";
const B1 = " *\t@Last modified by: Alice <CLDMV> (alice@example.invalid)";
const T2 = " *\t@Last modified time: 2026-11-30T10:00:00-08:00 (1796061600)";
const B2 = " *\t@Last modified by: Bob <CLDMV> (bob@example.invalid)";

console.log("parseStampLine:");
eq(parseStampLine(T1), { kind: "time", value: "2026-11-28T04:30:36-08:00 (1795869036)" }, "JSDoc time line");
eq(parseStampLine(B1)?.kind, "by", "JSDoc by line");
eq(parseStampLine("# @Last modified time: 2026-05-19 00:00:00 -07:00 (1779519600)")?.kind, "time", "hash comment");
eq(parseStampLine("// @Last modified by: X")?.kind, "by", "slash comment");
eq(parseStampLine("<!-- @Last modified time: 2026-01-01T00:00:00Z -->")?.value, "2026-01-01T00:00:00Z", "HTML comment, closer stripped");
eq(parseStampLine(`${T1}\r`)?.kind, "time", "CRLF line");
eq(parseStampLine(" *\t@Date: 2026-01-01"), null, "@Date is not a stamp");
eq(parseStampLine("const x = 1;"), null, "code is not a stamp");
eq(parseStampLine('console.log("@Last modified time: x")'), null, "stamp text inside code is not a stamp");

console.log("parseStampTime:");
eq(parseStampTime("2026-11-28T04:30:36-08:00 (1795869036)"), 1795869036000, "epoch in parentheses wins");
eq(parseStampTime("2026-05-19 00:00:00 -07:00"), Date.parse("2026-05-19T00:00:00-07:00"), "space-separated date and offset");
eq(parseStampTime("2026-01-01T00:00:00Z"), Date.parse("2026-01-01T00:00:00Z"), "ISO");
eq(parseStampTime("not a date"), null, "unparsable");
eq(parseStampTime(""), null, "empty");

console.log("splitConflicts:");
eq(
	splitConflicts("a\n<<<<<<< x\no\n=======\nt\n>>>>>>> y\nb"),
	{ ok: true, parts: [{ clean: ["a"] }, { ours: ["o"], theirs: ["t"] }, { clean: ["b"] }] },
	"one hunk"
);
eq(splitConflicts("<<<<<<< x\no\n||||||| b\nz\n=======\nt\n>>>>>>> y").ok, false, "diff3 base refused");
eq(splitConflicts("<<<<<<< x\no\n=======\nt").ok, false, "unterminated refused");

console.log("resolveStampHunk:");
eq(
	resolveStampHunk({ ours: [T1, B1], theirs: [T2, B2] }),
	{ ok: true, lines: [T2, B2], side: "theirs" },
	"base newer → base's time and by"
);
eq(resolveStampHunk({ ours: [T2, B2], theirs: [T1, B1] }), { ok: true, lines: [T2, B2], side: "ours" }, "PR newer → PR's lines");
eq(resolveStampHunk({ ours: [T1, B1], theirs: [T1, B2] }), { ok: true, lines: [T1, B1], side: "ours" }, "tie keeps the PR side");
eq(resolveStampHunk({ ours: [B1], theirs: [B2] }), { ok: true, lines: [B1], side: "ours" }, "by-only hunk keeps the PR side");
eq(resolveStampHunk({ ours: [T1], theirs: [B2] }).ok, false, "time on one side only refused");
eq(resolveStampHunk({ ours: [T1, "const a = 1;"], theirs: [T2] }).ok, false, "code in the hunk refused");
eq(resolveStampHunk({ ours: [], theirs: [T2] }).ok, false, "empty side refused");
eq(resolveStampHunk({ ours: [" * @Last modified time: soon"], theirs: [T2] }).ok, false, "unparsable time refused");

console.log("resolveStampFile:");
{
	const text = ["/**", "<<<<<<< HEAD", T1, B1, "=======", T2, B2, ">>>>>>> next", " */", "code();", ""].join("\n");
	eq(
		resolveStampFile("a.mjs", text),
		{ ok: true, resolvedText: ["/**", T2, B2, " */", "code();", ""].join("\n"), hunks: 1 },
		"single stamp hunk"
	);
	const mixed = text + ["<<<<<<< HEAD", "a();", "=======", "b();", ">>>>>>> next", ""].join("\n");
	eq(resolveStampFile("a.mjs", mixed).ok, false, "a code hunk anywhere fails the file");
	eq(resolveStampFile("a.mjs", "no markers\n").ok, false, "no hunks fails");
}

console.log("skipReason:");
const same = { head: { ref: "feat/x", repo: { full_name: "CLDMV/r" } } };
eq(skipReason(same, "CLDMV/r"), null, "same-repo feature branch");
eq(skipReason({ ...same, draft: true }, "CLDMV/r"), "draft", "draft");
eq(skipReason({ head: { ref: "feat/x", repo: { full_name: "someone/r" } } }, "CLDMV/r"), "head is in a fork", "fork");
eq(
	skipReason({ head: { ref: "dependabot/npm/x", repo: { full_name: "CLDMV/r" } } }, "CLDMV/r")?.startsWith("dependabot/"),
	true,
	"dependabot"
);
eq(skipReason({ head: { ref: "copilot/fix", repo: { full_name: "CLDMV/r" } } }, "CLDMV/r")?.startsWith("copilot/"), true, "copilot");
eq(skipReason({ head: { ref: "feat/x", repo: null } }, "CLDMV/r"), "head is in a fork", "deleted fork repo");
eq(skipReason({ head: { ref: "feat/x", repo: { full_name: "cldmv/R" } } }, "CLDMV/r"), null, "our repo name in another case");

console.log("tableCell:");
eq(tableCell("a|b"), "a\\|b", "pipe escaped");
eq(tableCell("a\\|b"), "a\\\\\\|b", "backslash escaped before the pipe");
eq(tableCell("a\nb"), "a b", "newline flattened");
eq(tableCell(undefined), "", "empty");

console.log("comments and messages:");
eq(commentMarker("aaa", "bbb"), "<!-- cldmv:header-conflicts head=aaa base=bbb -->", "marker");
{
	const c = buildComment({
		baseBranch: "next",
		headSha: "aaa",
		baseSha: "bbb",
		reasons: ["src/a.mjs: conflict hunk changes more than the @Last modified lines"]
	});
	eq(c.startsWith(commentMarker("aaa", "bbb")), true, "comment starts with its marker");
	eq(c.includes("- src/a.mjs: conflict hunk"), true, "comment lists the reason");
	eq(
		buildComment({ baseBranch: "next", headSha: "a", baseSha: "b", reasons: [], kind: "stale" }).includes(
			"Rebase it onto the current `next`"
		),
		true,
		"stale comment"
	);
}
eq(buildCommitMessage("next", "feat/x", [{ path: "a.mjs" }]).split("\n")[0], "Merge branch 'next' into feat/x", "merge commit subject");

// ── Real repositories ─────────────────────────────────────────────────────────
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "header-conflicts-test-"));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));

function git(cwd, args) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

function header(time, by) {
	return ["/**", " *\t@Project: x", time, by, " */", ""].join("\n");
}

function makeRepo(name) {
	const dir = path.join(scratch, name);
	fs.mkdirSync(dir);
	git(dir, ["init", "-q", "-b", "master"]);
	for (const [k, v] of [
		["user.name", "test"],
		["user.email", "test@example.invalid"],
		["commit.gpgsign", "false"],
		["tag.gpgsign", "false"],
		["core.hooksPath", "/dev/null"]
	])
		git(dir, ["config", k, v]);
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), text);
	};
	const commit = (msg) => {
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "-q", "-m", msg]);
		return git(dir, ["rev-parse", "HEAD"]);
	};
	return { dir, write, commit };
}

const noPulls = async () => [];

console.log("planHeaderMerge (real repos):");
{
	const { dir, write, commit } = makeRepo("stamp-only");
	write("src/a.mjs", header(T1, B1) + "export const a = 1;\n\nexport const z = 26;\n");
	write("bin/run.sh", "#!/bin/sh\n# @Last modified time: 2026-01-01T00:00:00Z\necho hi\n");
	fs.chmodSync(path.join(dir, "bin/run.sh"), 0o755);
	commit("release: v1.0.0");
	git(dir, ["checkout", "-q", "-b", "next"]);
	git(dir, ["checkout", "-q", "-b", "feat/pr"]);
	write("src/a.mjs", header(T1.replace("1795869036", "1795900000"), B1) + "export const a = 2;\n\nexport const z = 26;\n");
	write("bin/run.sh", "#!/bin/sh\n# @Last modified time: 2026-03-01T00:00:00Z\necho hi\n");
	const head = commit("feat: change a");
	git(dir, ["checkout", "-q", "next"]);
	write("src/a.mjs", header(T2, B2) + "export const a = 1;\n\nexport const z = 27;\n");
	write("bin/run.sh", "#!/bin/sh\n# @Last modified time: 2026-02-01T00:00:00Z\necho hi\n");
	const base = commit("fix: change z");

	const plan = planHeaderMerge({ cwd: dir, headSha: head, baseSha: base });
	eq(plan.status, "resolved", "stamp-only conflicts resolve");
	eq(plan.resolutions?.map((r) => r.path).sort(), ["bin/run.sh", "src/a.mjs"], "both files resolved");
	const a = git(dir, ["cat-file", "blob", `${plan.tree}:src/a.mjs`]);
	eq(a.includes(T2) && a.includes(B2), true, "a.mjs keeps next's newer time and its by line");
	eq(a.includes("export const a = 2;") && a.includes("export const z = 27;"), true, "both real changes survive");
	const sh = git(dir, ["cat-file", "blob", `${plan.tree}:bin/run.sh`]);
	eq(sh.includes("2026-03-01"), true, "run.sh keeps the PR's newer time");
	eq(git(dir, ["ls-tree", plan.tree, "bin/run.sh"]).split(" ")[0], "100755", "executable mode kept");
	eq(
		await predatesLastRelease({ cwd: dir, prNumber: 7, headSha: head, baseSha: base, pullsForCommit: noPulls }),
		false,
		"branch cut after the release is not stale"
	);
}
{
	const { dir, write, commit } = makeRepo("code-conflict");
	write("src/a.mjs", header(T1, B1) + "export const a = 1;\n");
	commit("release: v1.0.0");
	git(dir, ["checkout", "-q", "-b", "next"]);
	git(dir, ["checkout", "-q", "-b", "feat/pr"]);
	write("src/a.mjs", header(T1.replace("1795869036", "1795900000"), B1) + "export const a = 2;\n");
	const head = commit("feat: a=2");
	git(dir, ["checkout", "-q", "next"]);
	write("src/a.mjs", header(T2, B2) + "export const a = 3;\n");
	const base = commit("feat: a=3");
	const plan = planHeaderMerge({ cwd: dir, headSha: head, baseSha: base });
	eq(plan.status, "conflict", "a code conflict is not resolved");
	eq(plan.reasons?.length, 1, "one reason for the file");
}
{
	const { dir, write, commit } = makeRepo("modify-delete");
	write("src/a.mjs", header(T1, B1) + "export const a = 1;\n");
	commit("release: v1.0.0");
	git(dir, ["checkout", "-q", "-b", "next"]);
	git(dir, ["checkout", "-q", "-b", "feat/pr"]);
	write("src/a.mjs", header(T2, B1) + "export const a = 1;\n");
	const head = commit("chore: restamp");
	git(dir, ["checkout", "-q", "next"]);
	git(dir, ["rm", "-q", "src/a.mjs"]);
	const base = commit("refactor: drop a");
	const plan = planHeaderMerge({ cwd: dir, headSha: head, baseSha: base });
	eq(plan.status, "conflict", "modify/delete is not resolved");
}
{
	const { dir, write, commit } = makeRepo("clean");
	write("a.txt", "a\n");
	write("b.txt", "b\n");
	commit("release: v1.0.0");
	git(dir, ["checkout", "-q", "-b", "next"]);
	git(dir, ["checkout", "-q", "-b", "feat/pr"]);
	write("a.txt", "A\n");
	const head = commit("feat: a");
	git(dir, ["checkout", "-q", "next"]);
	write("b.txt", "B\n");
	const base = commit("feat: b");
	eq(planHeaderMerge({ cwd: dir, headSha: head, baseSha: base }).status, "clean", "no conflict → clean");
}

console.log("predatesLastRelease (real repos):");
{
	const { dir, write, commit } = makeRepo("stale");
	write("a.txt", "0\n");
	commit("release: v1.0.0");
	git(dir, ["checkout", "-q", "-b", "next"]);
	write("q.txt", "queued\n");
	commit("feat: queued on next");
	git(dir, ["checkout", "-q", "-b", "feat/old"]);
	write("o.txt", "old\n");
	const staleHead = commit("feat: old branch");
	// Release: squash next onto master, then reset next to it.
	git(dir, ["checkout", "-q", "master"]);
	git(dir, ["merge", "-q", "--squash", "next"]);
	commit("release: v1.1.0");
	git(dir, ["checkout", "-q", "-B", "next", "master"]);
	write("n.txt", "new\n");
	const base = commit("feat: after release");
	const queued = git(dir, ["rev-parse", "feat/old~1"]);
	const lookup = async (sha) => (sha === queued ? [{ number: 3, merged_at: "2026-11-01T00:00:00Z" }] : [{ number: 7, merged_at: null }]);
	eq(
		await predatesLastRelease({ cwd: dir, prNumber: 7, headSha: staleHead, baseSha: base, pullsForCommit: lookup }),
		true,
		"a commit from another merged PR marks the branch stale"
	);
	eq(
		await predatesLastRelease({ cwd: dir, prNumber: 7, headSha: staleHead, baseSha: base, pullsForCommit: noPulls }),
		false,
		"commits that belong to no other merged PR are the PR's own"
	);
	eq(
		await predatesLastRelease({ cwd: dir, prNumber: 7, headSha: staleHead, baseSha: base, pullsForCommit: noPulls, maxCommits: 1 }),
		true,
		"too many commits to look up counts as stale"
	);

	// A branch cut while next equalled the previous release is fine.
	const { dir: d2, write: w2, commit: c2 } = makeRepo("idle");
	w2("a.txt", "0\n");
	c2("release: v1.0.0");
	git(d2, ["checkout", "-q", "-b", "next"]);
	git(d2, ["checkout", "-q", "-b", "feat/early"]);
	w2("e.txt", "early\n");
	const earlyHead = c2("feat: early");
	git(d2, ["checkout", "-q", "master"]);
	w2("h.txt", "hotfix\n");
	c2("release: v1.0.1");
	git(d2, ["checkout", "-q", "-B", "next", "master"]);
	const base2 = git(d2, ["rev-parse", "HEAD"]);
	eq(
		await predatesLastRelease({ cwd: d2, prNumber: 7, headSha: earlyHead, baseSha: base2, pullsForCommit: lookup }),
		false,
		"branch cut while next was idle is not stale"
	);
}

console.log("approvalToRestore:");
{
	const H = "a".repeat(40);
	const OLD = "b".repeat(40);
	const human = (login) => ({ login, type: "User" });
	const rev = (id, login, state, commit_id = H, user = human(login)) => ({
		id,
		user,
		state,
		commit_id,
		submitted_at: `2026-12-01T00:00:${String(id).padStart(2, "0")}Z`
	});
	eq(approvalToRestore([rev(1, "alice", "APPROVED")], H), { restore: true, approvers: ["alice"] }, "human approval on the pre-merge head");
	eq(
		approvalToRestore([rev(1, "alice", "APPROVED", OLD)], H),
		{ restore: false, reason: "no human approval on the pre-merge head" },
		"approval on an older head"
	);
	eq(approvalToRestore([], H).restore, false, "no reviews");
	eq(
		approvalToRestore([rev(1, "cldmv-approver[bot]", "APPROVED", H, { login: "cldmv-approver[bot]", type: "Bot" })], H).restore,
		false,
		"a bot approval never counts"
	);
	eq(
		approvalToRestore([rev(1, "renamed", "APPROVED", H, { login: "renamed", type: "Bot" })], H).restore,
		false,
		"Bot type without [bot] suffix"
	);
	eq(approvalToRestore([rev(1, "x[bot]", "APPROVED", H, { login: "x[bot]", type: "User" })], H).restore, false, "[bot] login");
	eq(approvalToRestore([rev(1, "ghost", "APPROVED", H, null)], H).restore, false, "deleted user");
	eq(
		approvalToRestore([rev(1, "alice", "APPROVED"), rev(2, "bob", "CHANGES_REQUESTED", OLD)], H),
		{ restore: false, reason: "changes requested by bob" },
		"any outstanding change request blocks, even on an older head"
	);
	eq(
		approvalToRestore([rev(1, "alice", "CHANGES_REQUESTED", OLD), rev(2, "alice", "APPROVED")], H),
		{ restore: true, approvers: ["alice"] },
		"a later approval supersedes the reviewer's change request"
	);
	eq(
		approvalToRestore([rev(1, "alice", "APPROVED"), rev(2, "alice", "COMMENTED")], H).restore,
		true,
		"a later comment doesn't change the state"
	);
	eq(approvalToRestore([rev(1, "alice", "APPROVED"), rev(2, "alice", "DISMISSED")], H).restore, false, "a later dismissal clears it");
	eq(
		approvalToRestore([rev(2, "alice", "APPROVED"), rev(1, "alice", "CHANGES_REQUESTED", OLD)], H).restore,
		true,
		"order comes from submitted_at, not list order"
	);
	eq(
		approvalToRestore([rev(1, "alice", "APPROVED"), rev(2, "carol", "APPROVED", OLD), rev(3, "bob", "APPROVED")], H),
		{ restore: true, approvers: ["alice", "bob"] },
		"only approvals on the pre-merge head are named"
	);
	eq(
		approvalToRestore(
			[rev(1, "cldmv-bot[bot]", "CHANGES_REQUESTED", H, { login: "cldmv-bot[bot]", type: "Bot" }), rev(2, "alice", "APPROVED")],
			H
		).restore,
		true,
		"a bot change request doesn't block"
	);
}

console.log("buildApprovalBody:");
{
	const body = buildApprovalBody({ approvers: ["alice", "bob"], headSha: "0123456789abcdef", baseBranch: "next" });
	eq(body.includes("`alice`, `bob`"), true, "logins in code spans");
	eq(/(^|[^`\w])@\w/.test(body), false, "no bare mention");
	eq(body.includes("0123456"), true, "short pre-merge head");
	eq(body.includes("`next`"), true, "names the base");
}

console.log("hasMarkerForBase:");
{
	const base = "c".repeat(40);
	eq(hasMarkerForBase(`hi\n${commentMarker("d".repeat(40), base)}`, base), true, "same base, any head");
	eq(hasMarkerForBase(commentMarker("d".repeat(40), "e".repeat(40)), base), false, "other base");
	eq(hasMarkerForBase("no marker", base), false, "no marker");
	eq(hasMarkerForBase(null, base), false, "empty body");
	eq(APPROVER_NOT_CONFIGURED, "approver not configured; approval not restored", "log line wording");
}

if (failures > 0) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll resolve-header-conflicts tests passed.");
