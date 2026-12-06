// @Project: @cldmv/.github
// @Filename: /github/steps/verify-rebase-authors/test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-06
// @Copyright: CLDMV

// @fileoverview Fixtures for the rebase author guard: the commenter's own
// commits proceed; a commit by anyone else refuses; an author that cannot be
// resolved to an account refuses; a read failure refuses; and the step
// outputs carry only the decision and a count — never text read from the API
// response.

import { authorsRefuse } from "./_impl.mjs";
import { run } from "./action.mjs";

let failures = 0;
const eq = (name, actual, expected) => {
	if (JSON.stringify(actual) === JSON.stringify(expected)) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}\n     got: ${JSON.stringify(actual)}\n     want: ${JSON.stringify(expected)}`);
	}
};

const own = (sha) => ({ sha, author: { login: "contributor" }, commit: { author: { name: "Contributor" } } });

console.log("fixtures:");

eq("commits authored only by the commenter proceed", authorsRefuse([own("a1b2c3d4e5"), own("f6a7b8c9d0")], "contributor"), {
	refuse: false,
	offenders: [],
	count: 0
});
eq(
	"a commit by another author refuses and names it",
	authorsRefuse(
		[own("a1b2c3d4e5"), { sha: "0f9e8d7c6b", author: { login: "someone-else" }, commit: { author: { name: "Someone Else" } } }],
		"contributor"
	),
	{ refuse: true, offenders: ["0f9e8d7 Someone Else"], count: 1 }
);
eq(
	"an unresolved author refuses",
	authorsRefuse([own("a1b2c3d4e5"), { sha: "1122334455", author: null, commit: { author: { name: "N N" } } }], "contributor"),
	{ refuse: true, offenders: ["1122334 N N"], count: 1 }
);
eq("a commit with no author object at all refuses", authorsRefuse([{ sha: "ffeeddccbbaa" }], "contributor"), {
	refuse: true,
	offenders: ["ffeeddc unknown author"],
	count: 1
});
eq(
	"the bot's own merge commit alongside the commenter's commits does not refuse",
	authorsRefuse(
		[
			own("a1b2c3d4e5"),
			{
				sha: "2233445566",
				author: { login: "cldmv-bot" },
				commit: { author: { name: "cldmv-bot" } },
				parents: [{ sha: "0" }, { sha: "1" }]
			}
		],
		"contributor"
	),
	{ refuse: false, offenders: [], count: 0 }
);

// Capture the step outputs run() publishes. With no GITHUB_OUTPUT set,
// setOutput logs `(no GITHUB_OUTPUT) name=value`, which parses back to pairs.
const captureOutputs = async (fetchImpl) => {
	const outputs = [];
	const orig = console.log;
	console.log = (...a) => {
		outputs.push(a.join(" "));
	};
	try {
		await run({
			prNumber: 7,
			commenter: "contributor",
			token: "tok",
			repository: "example-org/electron",
			fetchImpl
		});
	} finally {
		console.log = orig;
	}
	return outputs.filter((l) => l.startsWith("(no GITHUB_OUTPUT)")).map((l) => l.replace("(no GITHUB_OUTPUT) ", ""));
};

// The action refuses (rather than proceeding) when the commits can't be read.
{
	const outputs = await captureOutputs(async () => ({ ok: false, status: 403, json: async () => ({}) }));
	eq(
		"a read failure refuses the rebase",
		outputs.some((l) => l === "refuse=true"),
		true
	);
	eq(
		"a read failure publishes the count 0",
		outputs.some((l) => l === "count=0"),
		true
	);
}

// A successful read runs the same decision.
{
	const outputs = await captureOutputs(async () => ({ ok: true, status: 200, json: async () => [own("a1b2c3d4e5")] }));
	eq("an all-own-commits branch does not refuse", outputs.some((l) => l === "refuse=") && !outputs.some((l) => l === "refuse=true"), true);
}

// The outputs carry only the decision and a count — never text read from the
// API response, whatever it contains.
{
	const outputs = await captureOutputs(async () => ({
		ok: true,
		status: 200,
		json: async () => [
			own("a1b2c3d4e5"),
			{ sha: "0f9e8d7c6b", author: { login: "someone-else" }, commit: { author: { name: "Someone Else" } } }
		]
	}));
	const pairs = outputs.map((l) => {
		const i = l.indexOf("=");
		return [l.slice(0, i), l.slice(i + 1)];
	});
	eq("the outputs are exactly the decision and the count", pairs.map(([k]) => k).sort(), ["count", "refuse"]);
	eq(
		"the count is a plain integer",
		pairs.filter(([k]) => k === "count").every(([, v]) => /^\d+$/.test(v)),
		true
	);
	eq(
		"one offending commit publishes the count 1",
		pairs.some(([k, v]) => k === "count" && v === "1"),
		true
	);
	eq(
		"the offending commit's text stays out of the outputs",
		outputs.some((l) => l.includes("Someone Else")),
		false
	);
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("verify-rebase-authors: all checks passed");
