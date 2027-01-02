#!/usr/bin/env node
// The npm steps hand names, versions and file names to npm and tar as they are.
// Run: node .github/actions/npm/steps/command-args.test.mjs
import fs from "node:fs";
import path from "node:path";
import { checks, runAction, scratch } from "../../git/utilities/test-repo.mjs";

const root = scratch("npm-steps-");
const { eq, done } = checks();
const work = path.join(root, "work");
fs.mkdirSync(work);
const manifest = () => JSON.parse(fs.readFileSync(path.join(work, "package.json"), "utf8"));

try {
	fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "@example/pkg", version: "1.0.0" }));

	console.log("update-package-version:");
	let result = runAction("npm/steps/update-package-version/action.mjs", {
		root,
		cwd: work,
		env: { "INPUT_NEW-VERSION": "1.2.3-rc.1", "INPUT_PACKAGE-MANAGER": "npm" }
	});
	eq([result.status, manifest().version], [0, "1.2.3-rc.1"], "the version is written", result.log);

	console.log("create-package and extract-contents:");
	result = runAction("npm/steps/create-package/action.mjs", { root, cwd: work, env: { "INPUT_PACKAGE-MANAGER": "npm" } });
	eq(result.outputs["package-filename"], "example-pkg-1.2.3-rc.1.tgz", "packed", result.log);
	eq(result.log.includes("package/package.json"), true, "the contents are listed");
	result = runAction("npm/jobs/build-and-test/extract-contents.mjs", { root, cwd: work });
	eq([result.status, fs.existsSync(path.join(work, "package-contents", "package.json"))], [0, true], "extracted", result.log);

	console.log("extract-version:");
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	const log = path.join(root, "npm-args.json");
	fs.writeFileSync(
		path.join(bin, "npm"),
		`#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\nconsole.log("2.0.4");\n`,
		{ mode: 0o755 }
	);
	const name = '@example/a "$b"';
	result = runAction("npm/steps/extract-version/action.mjs", {
		root,
		cwd: work,
		env: { "INPUT_PACKAGE-NAME": name, PATH: `${bin}:${process.env.PATH}` }
	});
	eq(fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, "utf8")) : [], ["view", name, "version"], "the name is one argument", result.log);
	eq([result.outputs["npm-latest-version"], result.outputs["suggested-version"]], ["2.0.4", "2.0.5"], "the answer is used");
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
done("npm command args");
