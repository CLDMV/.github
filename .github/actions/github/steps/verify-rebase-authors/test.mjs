// @Project: @cldmv/.github
// @Filename: /github/steps/verify-rebase-authors/test.mjs
// @Date: 2026-12-05
// @Author: Shinrai
// @Last modified: 2026-12-05
// @Copyright: CLDMV

// @fileoverview Fixtures for the rebase author guard: the commenter's own
// commits proceed; a commit by anyone else refuses; an author that cannot be
// resolved to an account refuses; a read failure refuses.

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
	commits: []
});
eq(
	"a commit by another author refuses and names it",
	authorsRefuse(
		[own("a1b2c3d4e5"), { sha: "0f9e8d7c6b", author: { login: "someone-else" }, commit: { author: { name: "Someone Else" } } }],
		"contributor"
	),
	{ refuse: true, commits: ["0f9e8d7 Someone Else"] }
);
eq(
	"an unresolved author refuses",
	authorsRefuse([own("a1b2c3d4e5"), { sha: "1122334455", author: null, commit: { author: { name: "N N" } } }], "contributor"),
	{ refuse: true, commits: ["1122334 N N"] }
);
eq("a commit with no author object at all refuses", authorsRefuse([{ sha: "ffeeddccbbaa" }], "contributor"), {
	refuse: true,
	commits: ["ffeeddc unknown author"]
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
	{ refuse: false, commits: [] }
);

// The action refuses (rather than proceeding) when the commits can't be read.
{
	const outputs = [];
	const orig = console.log;
	console.log = (...a) => {
		outputs.push(a.join(" "));
	};
	await run({
		prNumber: 7,
		commenter: "contributor",
		token: "tok",
		repository: "example-org/electron",
		fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) })
	});
	console.log = orig;
	eq(
		"a read failure refuses the rebase",
		outputs.some((l) => l.includes("refuse=true")),
		true
	);
}

// A successful read runs the same decision.
{
	const outputs = [];
	const orig = console.log;
	console.log = (...a) => {
		outputs.push(a.join(" "));
	};
	await run({
		prNumber: 7,
		commenter: "contributor",
		token: "tok",
		repository: "example-org/electron",
		fetchImpl: async () => ({ ok: true, status: 200, json: async () => [own("a1b2c3d4e5")] })
	});
	console.log = orig;
	eq(
		"an all-own-commits branch does not refuse",
		outputs.some((l) => l.includes("refuse=")) && !outputs.some((l) => l.includes("refuse=true")),
		true
	);
}

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("verify-rebase-authors: all checks passed");
