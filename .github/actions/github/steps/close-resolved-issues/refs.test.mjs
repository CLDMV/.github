#!/usr/bin/env node
// @Project: @cldmv/.github
// @Filename: /.github/actions/github/steps/close-resolved-issues/refs.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview Tests for the `Refs` keyword parser. Run: `node refs.test.mjs`.

import { extractCloseKeywords, extractRefsKeywords, extractResolvedIssues, releaseCloseComment, isReleaseCloseComment } from "./action.mjs";

let failures = 0;
function eq(actual, expected, label) {
	const a = JSON.stringify([...actual].sort((x, y) => x - y));
	const e = JSON.stringify(expected);
	if (a === e) {
		console.log(`  ✅ ${label}`);
	} else {
		console.error(`  ❌ ${label}\n     expected: ${e}\n     actual:   ${a}`);
		failures++;
	}
}

const self = { owner: "CLDMV", repo: "slothlet" };
const refs = (text, repo = self) => extractRefsKeywords(text, repo);

console.log("extractRefsKeywords:");
eq(refs("Refs #12"), [12], "Refs #N");
eq(refs("ref #12, and REFS #13"), [12, 13], "singular and any case");
eq(refs("Refs [#12](https://github.com/CLDMV/slothlet/issues/12)"), [12], "markdown link");
eq(refs("Refs cldmv/SlothLet#12"), [12], "qualified, same repo");
eq(refs("Refs https://github.com/CLDMV/slothlet/issues/12"), [12], "same-repo URL");
eq(refs("Refs other/repo#12 and Refs https://github.com/other/repo/issues/13"), [], "another repo");
eq(refs("Refs CLDMV/slothlet#12", {}), [], "qualified ref without a repo");
eq(refs("Refs: #12"), [], "no colon, as with the closing keywords");
eq(refs("Refs #12, #13 and #14"), [12], "one reference per keyword, as with the closing keywords");
eq(refs("Refs\n#12"), [12], "whitespace includes a newline, as with the closing keywords");
eq(refs("prefs #12, refs/heads/next, Part of #13, Refs#14"), [], "not the keyword");
eq(refs("Resolves #12"), [], "closing keywords are not Refs");
eq(extractCloseKeywords("Refs #12", self), [], "Refs never closes");
eq(refs(""), [], "empty string");
eq(refs(null), [], "null input");

console.log("\nextractResolvedIssues:");
const pr = {
	body: "Resolves #1",
	comments: [{ body: "<!-- gh-broker:resolves:2 -->" }],
	commits: [{ commit: { message: "fix: x (#9)\n\nFixes #3\nRefs #4" } }]
};
eq(extractResolvedIssues(pr, self), [1, 2, 3], "keywords and markers from body, comments and commits, not Refs");
eq(extractResolvedIssues({ commits: [{ commit: { message: "Closes other/repo#5" } }] }, self), [], "another repo");
eq(extractResolvedIssues({ title: "Resolves #6" }, self), [], "titles are not read");
eq(extractResolvedIssues(undefined, self), [], "nothing");

console.log("\nrelease close comment:");
eq([isReleaseCloseComment(releaseCloseComment("v4.16.0", 12)) ? 1 : 0], [1], "what a release posts is recognised");
eq([isReleaseCloseComment("Closed in v1.2.3, I think") ? 1 : 0], [0], "other text is not");

if (failures) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nAll refs tests passed.");
