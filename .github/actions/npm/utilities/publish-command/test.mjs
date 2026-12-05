/**
 * @fileoverview Unit tests for the default publish-command builder.
 * Run: `node test.mjs`. Exits non-zero on failure.
 * @module @cldmv/.github.npm.utilities.publish-command.test
 */

import { buildPublishCommand, customPublishCommandProblem } from "./build.mjs";

let failures = 0;
function eq(name, got, want) {
	if (got === want) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.log(`  ❌ ${name}\n     got:  ${JSON.stringify(got)}\n     want: ${JSON.stringify(want)}`);
	}
}

console.log("buildPublishCommand — npm registry:");
eq(
	"npm, public → public access, ignore-scripts, provenance",
	buildPublishCommand({ packageManager: "npm", isPrivate: false, registry: "npm" }),
	"npm publish --access public --ignore-scripts --provenance"
);
eq(
	"npm, private → restricted, ignore-scripts, no provenance",
	buildPublishCommand({ packageManager: "npm", isPrivate: true, registry: "npm" }),
	"npm publish --access restricted --ignore-scripts"
);
eq(
	"pnpm, public → npm CLI with provenance (#544)",
	buildPublishCommand({ packageManager: "pnpm", isPrivate: false, registry: "npm" }),
	"npm publish --access public --ignore-scripts --provenance"
);
eq(
	"yarn, public → npm CLI with provenance (#544)",
	buildPublishCommand({ packageManager: "yarn", isPrivate: false, registry: "npm" }),
	"npm publish --access public --ignore-scripts --provenance"
);

console.log("buildPublishCommand — GitHub Packages:");
eq(
	"npm, public → no provenance on GitHub Packages",
	buildPublishCommand({ packageManager: "npm", isPrivate: false, registry: "github-packages" }),
	"npm publish --access public --ignore-scripts"
);
eq(
	"npm, private → restricted",
	buildPublishCommand({ packageManager: "npm", isPrivate: true, registry: "github-packages" }),
	"npm publish --access restricted --ignore-scripts"
);
eq(
	"pnpm, private → npm CLI, restricted (#544)",
	buildPublishCommand({ packageManager: "pnpm", isPrivate: true, registry: "github-packages" }),
	"npm publish --access restricted --ignore-scripts"
);

console.log("customPublishCommandProblem:");
eq("a plain npm publish with the flag is safe", customPublishCommandProblem("npm publish --access public --ignore-scripts"), null);
eq("pnpm with the flag is safe", customPublishCommandProblem("pnpm publish --ignore-scripts"), null);
eq("yarn with the flag is safe", customPublishCommandProblem("yarn publish --ignore-scripts"), null);
eq("no flag → refused", customPublishCommandProblem("npm publish"), "it does not carry --ignore-scripts as its own token");
eq(
	"the =false form is not the flag",
	customPublishCommandProblem("npm publish --ignore-scripts=false"),
	"it does not carry --ignore-scripts as its own token"
);
eq(
	"a second command after && is refused",
	customPublishCommandProblem("npm publish && echo done"),
	"it contains shell operators or a -- separator"
);
eq(
	"a second command after ; is refused",
	customPublishCommandProblem("npm publish; echo done"),
	"it contains shell operators or a -- separator"
);
eq("a pipe is refused", customPublishCommandProblem("npm publish | tee log"), "it contains shell operators or a -- separator");
eq("a redirect is refused", customPublishCommandProblem("npm publish > /tmp/out"), "it contains shell operators or a -- separator");
eq("an input redirect is refused", customPublishCommandProblem("npm publish < input"), "it contains shell operators or a -- separator");
eq(
	"command substitution is refused",
	customPublishCommandProblem("npm publish $(echo x)"),
	"it contains shell operators or a -- separator"
);
eq(
	"backtick substitution is refused",
	customPublishCommandProblem("npm publish `echo x`"),
	"it contains shell operators or a -- separator"
);
eq(
	"a -- separator is refused",
	customPublishCommandProblem("npm publish -- --ignore-scripts"),
	"it contains shell operators or a -- separator"
);
eq("a newline is refused", customPublishCommandProblem("npm\npublish --ignore-scripts"), "it contains shell operators or a -- separator");
eq(
	"a command that does not start with the manager is refused",
	customPublishCommandProblem("echo npm publish --ignore-scripts"),
	"it is not a package-manager command"
);
eq("an arbitrary script is refused", customPublishCommandProblem("./publish.sh --ignore-scripts"), "it is not a package-manager command");

if (failures) {
	console.log(`\n❌ ${failures} failure(s)`);
	process.exit(1);
}
console.log("\n✅ all passed");
