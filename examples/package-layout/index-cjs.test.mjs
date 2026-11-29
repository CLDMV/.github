// Checks examples/package-layout/src/index.cjs against small ESM entries: run with `node examples/package-layout/index-cjs.test.mjs`.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const shim = path.join(here, "src", "index.cjs");
const scratch = path.join(here, "..", "..", "tmp");
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(path.join(scratch, "index-cjs-test-"));
const require = createRequire(import.meta.url);

function load(name, source) {
	const dir = path.join(root, name);
	mkdirSync(dir);
	writeFileSync(path.join(dir, "index.mjs"), source);
	copyFileSync(shim, path.join(dir, "index.cjs"));
	return { cjs: require(path.join(dir, "index.cjs")), dir };
}

try {
	// a default plus named aliases of the same function
	{
		const { cjs, dir } = load(
			"fn-aliases",
			"function size() { return 1; }\nexport default size;\nexport { size as sizeofvar, size as measure };\n"
		);
		const esm = await import(path.join(dir, "index.mjs"));
		assert.equal(cjs, esm.default, "require() gives the value itself");
		assert.equal(cjs(), 1, "still callable");
		assert.equal(cjs.default, cjs, ".default is set");
		assert.equal(cjs.sizeofvar, cjs, "every ESM name is set");
		assert.equal(cjs.measure, cjs);
		const { sizeofvar } = require(path.join(dir, "index.cjs"));
		assert.equal(sizeofvar, cjs, "destructuring a name works");
	}
	// a class with a default and one named export
	{
		const { cjs } = load("class-named", "class Client {}\nexport default Client;\nexport { Client };\n");
		assert.equal(typeof cjs, "function");
		assert.equal(cjs.Client, cjs);
		assert.equal(cjs.default, cjs);
		assert.ok(new cjs.Client() instanceof cjs, "instanceof holds through the alias");
	}
	// a single named export, no default
	{
		const { cjs } = load("named-only", "export function only() { return 2; }\n");
		assert.equal(cjs(), 2);
		assert.equal(cjs.only, cjs);
		assert.equal(cjs.default, cjs, ".default is added for a single named export too");
	}
	// a name the value already owns isn't overwritten
	{
		const { cjs } = load("own-prop", "function f() {}\nf.name2 = 'kept';\nexport default f;\nexport { f as name2 };\n");
		assert.equal(cjs.name2, "kept");
		assert.equal(cjs.default, cjs);
	}
	// several distinct values: the module object with every export
	{
		const { cjs, dir } = load("multi", "export default function main() {}\nexport const helper = () => 3;\n");
		const esm = await import(path.join(dir, "index.mjs"));
		assert.equal(typeof cjs, "object");
		assert.equal(cjs.default, esm.default);
		assert.equal(cjs.helper(), 3);
	}
	// a single primitive value can't carry properties: the module object
	{
		const { cjs } = load("primitive", "export default 42;\n");
		assert.equal(cjs.default, 42);
	}
	console.log("index.cjs example: ok");
} finally {
	rmSync(root, { recursive: true, force: true });
}
