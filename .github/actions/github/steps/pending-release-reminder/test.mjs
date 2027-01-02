#!/usr/bin/env node
/**
 * @fileoverview Unit tests for pending-release-reminder pure logic.
 * Run: `node test.mjs`. No network.
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fake, pull } from "../../utilities/fixtures/fake-pulls.mjs";
import { ageInDays, isoWeek, bucketLabel, dedupKey, shouldRemind, buildIssueTitle, buildIssueBody } from "./action.mjs";

let failures = 0;
function eq(actual, expected, label) {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (ok) console.log(`  ✅ ${label}`);
	else {
		console.error(`  ❌ ${label}\n     expected: ${JSON.stringify(expected)}\n     actual:   ${JSON.stringify(actual)}`);
		failures++;
	}
}

console.log("ageInDays:");
eq(ageInDays("2026-05-01T00:00:00Z", "2026-05-15T00:00:00Z"), 14, "14 days");
eq(ageInDays("2026-05-15T00:00:00Z", "2026-05-15T12:00:00Z"), 0, "same day → 0");
eq(ageInDays("2026-05-20T00:00:00Z", "2026-05-15T00:00:00Z"), 0, "negative clamped to 0");
eq(ageInDays("not-a-date", "2026-05-15T00:00:00Z"), 0, "invalid → 0");

console.log("\nisoWeek:");
eq(isoWeek(new Date("2026-01-01T00:00:00Z")), { year: 2026, week: 1 }, "2026-01-01 → 2026-W01");
eq(isoWeek(new Date("2026-05-22T00:00:00Z")).week >= 20 && isoWeek(new Date("2026-05-22T00:00:00Z")).week <= 22, true, "late May → ~W21");

console.log("\nbucketLabel:");
const d = new Date("2026-05-22T00:00:00Z");
eq(bucketLabel(d, "day"), "2026-05-22", "day bucket");
eq(bucketLabel(d, "month"), "2026-05", "month bucket");
eq(/^2026-W\d{2}$/.test(bucketLabel(d, "week")), true, "week bucket format YYYY-Www");
eq(bucketLabel(d, "weird"), bucketLabel(d, "week"), "unknown window defaults to week");

console.log("\ndedupKey:");
eq(dedupKey("next", d, "day"), "release-reminder-next-2026-05-22", "next/day key");
eq(/^release-reminder-hotfixes-2026-W\d{2}$/.test(dedupKey("hotfixes", d, "week")), true, "hotfixes/week key");

console.log("\nshouldRemind:");
eq(shouldRemind(15, 14), true, "15 > 14");
eq(shouldRemind(14, 14), false, "14 not > 14");
eq(shouldRemind(3, 3), false, "3 not > 3");
eq(shouldRemind(4, 3), true, "4 > 3");

console.log("\nbuildIssueTitle / buildIssueBody:");
const key = dedupKey("next", d, "week");
eq(buildIssueTitle("next", key).includes(key), true, "title carries dedup key");
const body = buildIssueBody({ branch: "next", prNumber: 42, ageDays: 15, thresholdDays: 14, key });
eq(body.includes("#42"), true, "body references PR number");
eq(body.includes("15 day"), true, "body references age");
eq(body.includes(key), true, "body carries dedup key");

console.log("\na release PR behind its branch:");
{
	const ACTION = fileURLToPath(new URL("./action.mjs", import.meta.url));
	const FAKE_HEAD = new URL("../../utilities/fixtures/fake-head.mjs", import.meta.url).href;
	const HEAD = "1".repeat(40);
	const TIP = "2".repeat(40);
	const release = pull(5, { head: "next", base: "master", sha: HEAD });
	/** Run the action over a checkout whose last release commit is `released` (null: none). */
	const remind = (state, released = new Date().toISOString()) => {
		const sim = fake({ pulls: [release], ...state });
		const git = (...args) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
				cwd: sim.dir,
				env: { PATH: process.env.PATH, HOME: sim.dir, ...(released ? { GIT_COMMITTER_DATE: released } : {}) },
				stdio: "ignore"
			});
		git("init", "-q");
		git("commit", "-q", "--allow-empty", "-m", released ? "release: v1.0.0" : "chore: start");
		const res = sim.node(ACTION, {
			"INPUT_GITHUB-TOKEN": "tok",
			"INPUT_DEFAULT-BRANCH": "master",
			"HEAD_CHECK_WAIT": "0",
			"NODE_OPTIONS": `--import ${FAKE_HEAD}`
		});
		const calls = sim.calls();
		sim.end();
		return {
			code: res.code,
			log: res.log,
			count: res.outputs["reminders-filed"],
			issues: calls.filter((c) => c.method === "POST" && c.path === "/issues").map((c) => c.body),
			lookups: calls.filter((c) => c.method === "GET" && c.path === "/pulls" && c.query.head?.endsWith(":next")).length
		};
	};
	const key = `release-behind-next-${TIP.slice(0, 9)}`;

	const recent = remind({ tips: [TIP] });
	eq([recent.code, recent.count, recent.issues.length], [0, "1", 1], "filed even under the age threshold");
	eq(recent.issues[0]?.title.includes(key), true, "the title carries the branch tip");
	const text = recent.issues[0]?.body || "";
	eq([text.includes(HEAD.slice(0, 9)), text.includes(TIP.slice(0, 9))], [true, true], "the text names both commits");
	eq(/close and reopen/.test(text), true, "and says what to do");
	eq(remind({ tips: [TIP] }, null).count, "1", "filed with no release commit at all");
	eq(remind({ tips: [TIP], issues: [{ title: `x [${key}]` }] }).count, "0", "filed once per tip");
	eq(remind({ tips: ["3".repeat(40)], issues: [{ title: `x [${key}]` }] }).count, "1", "a new tip is filed again");
	eq(remind({ tips: [HEAD] }).count, "0", "same head: nothing filed");
	const old = remind({ tips: [TIP] }, "2020-01-01T00:00:00Z");
	eq([old.count, old.lookups], ["2", 1], "an old release gets both issues from one PR lookup");
	const late = remind({ tips: [TIP], heads: [HEAD, HEAD, HEAD, HEAD, HEAD, TIP] });
	eq([late.code, late.count], [0, "0"], "a head that catches up within a minute: nothing filed");
	const hotfix = pull(6, { head: "hotfixes", base: "master", sha: HEAD });
	const broken = remind({ pulls: [release, hotfix], tips: { next: [500], hotfixes: [HEAD] } }, "2020-01-01T00:00:00Z");
	eq([broken.code, broken.count], [0, "2"], "a failed head check leaves both age reminders filed");
	eq(/::warning::.*next/.test(broken.log), true, "and warns for that lane");
}

if (failures > 0) {
	console.error(`\n❌ ${failures} test(s) failed`);
	process.exit(1);
}
console.log("\n✅ all tests passed");
