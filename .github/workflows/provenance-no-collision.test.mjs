// @Project: @cldmv/.github
// @Filename: /provenance-no-collision.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: CLDMV

// @fileoverview A repo can carry both reusable-attest.yml (the `provenance` job
// of the publish.yml template) and reusable-provenance.yml (security/
// provenance.yml). npm's own proof is used when npm has one; our signing covers
// only the packages npm has none for; a package never gets two proofs, in
// whichever order the two run. This runs the real scripts of both workflows
// (the attest filter, its tarball choice, file naming and upload, and the
// provenance attach) against ONE stub registry and ONE stub release, for each
// npm state (proof, listed without proof, missing with npm publishing on or off,
// unreachable) for one package and for pairs of packages, in both orders, and
// checks the release: at most one file claims a package, it is the right one,
// and a package npm could not be asked about gets nothing. It also covers a
// re-run. The signing action itself is replaced by a file that lists the
// tarballs it would have covered.
// Run: node provenance-no-collision.test.mjs

import fs from "node:fs";
import path from "node:path";
import {
	stepScript,
	swap,
	makeTarball,
	startNpm,
	startGithub,
	writeGh,
	bundleOf,
	sha256Of,
	runBash,
	scratchDir
} from "./provenance-test-kit.mjs";

let failures = 0;
const ok = (name, cond, detail = "") => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}${detail ? `\n     ${detail}` : ""}`);
	}
};

const scratch = scratchDir("no-collision-test");
writeGh(path.join(scratch, "bin"));
const SHA = "cd60a746235f2800274f42c2511e658e5fc0e455";
const REPO = "CLDMV/example";
const filter = stepScript("reusable-attest.yml", "sign", "npmcheck");
const select = stepScript("reusable-attest.yml", "sign", "select");
const nameFile = stepScript("reusable-attest.yml", "sign", "bundle");
const upload = stepScript("reusable-attest.yml", "upload", "attach");
const provenance = stepScript("reusable-provenance.yml", "attach", "attach");

const tgzOf = (name) => `${name.replace(/^@/, "").replaceAll("/", "-")}-1.0.0.tgz`;
const NAMES = ["@cldmv/uuid", "@cldmv/uuid-i18n", "@cldmv/uuid-types", "@cldmv/uuid-extra"];
let caseNo = 0;

/** A release with its own folder; `world` holds the registry and the tarballs of the run. */
function newWorld() {
	const dir = path.join(scratch, "worlds", `world-${++caseNo}`);
	fs.mkdirSync(path.join(dir, "stub", "release"), { recursive: true });
	fs.writeFileSync(path.join(dir, "stub", "assets"), "");
	return { dir, stub: path.join(dir, "stub"), runs: 0 };
}

/** Everything one publish run does: lay out the artifacts, then the two workflows in the given order. */
async function publishRun(world, states, { order, npm, repos = {}, refuse = false, dup = [] }) {
	const run = ++world.runs;
	const base = path.join(world.dir, `run-${run}`);
	const temp = path.join(base, "temp");
	// One set of tarballs per world: a re-run packs the same bytes.
	const tarballs = path.join(world.dir, "tarballs");
	fs.mkdirSync(tarballs, { recursive: true });
	const pkgs = Object.entries(states).map(([name, state], i) => {
		const made = path.join(tarballs, tgzOf(name));
		const file = fs.existsSync(made) ? made : makeTarball(tarballs, name, "1.0.0");
		const target = path.join(temp, "published", i === 0 ? "published-npm" : `published-npm-dist-packages-${i}`, path.basename(file));
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(file, target);
		if (dup.includes(name)) {
			const copy = path.join(temp, "published", `published-ghp-dist-packages-${i}`, path.basename(file));
			fs.mkdirSync(path.dirname(copy), { recursive: true });
			fs.copyFileSync(file, copy);
		}
		return { name, version: "1.0.0", file, state, repo: repos[name] };
	});
	const reg = await startNpm(pkgs);
	const github = await startGithub(path.join(world.stub, "release"));
	const registry = `http://127.0.0.1:${reg.port}`;
	const env = {
		PATH: `${path.join(scratch, "bin")}${path.delimiter}${process.env.PATH}`,
		RUNNER_TEMP: temp,
		STUB_DIR: world.stub,
		STUB_SHA: SHA,
		GH_TOKEN: "x",
		REPO,
		...(refuse ? { STUB_VERIFY_REFUSE: "1" } : {})
	};
	const go = (script, tag, extra = {}) => runBash(script, { dir: path.join(base, tag), env: { ...env, ...extra } });

	const attest = async () => {
		await go(
			swap(
				swap(
					swap(
						swap(filter, 'registry="https://registry.npmjs.org"', `registry="${registry}"`),
						'github="https://github.com"',
						`github="http://127.0.0.1:${github.port}"`
					),
					"pause=2",
					"pause=0.05"
				),
				"tries=3",
				"tries=2"
			),
			"filter",
			{ PUBLISH_TO_NPM: npm, VERSION: "1.0.0" }
		);
		const sel = await go(select, "select");
		if (sel.out.count === "0" || !sel.out.count) return;
		const subjects = fs.readdirSync(path.join(temp, "attest-subjects")).sort();
		const fake = path.join(temp, "fake-bundle.json");
		fs.writeFileSync(
			fake,
			JSON.stringify(
				bundleOf(
					subjects.map((n) => ({ name: n, sha256: sha256Of(fs.readFileSync(path.join(temp, "attest-subjects", n))) })),
					{ signed: "ours" }
				)
			)
		);
		const named = await go(nameFile, "name", { BUNDLE_PATH: fake, NAMES: sel.out.names, COUNT: sel.out.count });
		fs.mkdirSync(path.join(temp, "attest-bundle"), { recursive: true });
		fs.copyFileSync(named.out.file, path.join(temp, "attest-bundle", path.basename(named.out.file)));
		await go(upload, "upload", { VERSION: "1.0.0", VERSION_OK: "true", DOWNLOAD: "success" });
	};
	const attach = async () => {
		let script = swap(provenance, 'registry="https://registry.npmjs.org"', `registry="${registry}"`);
		script = swap(
			swap(swap(script, "poll_interval=15", "poll_interval=0.1"), "poll_total=1200", "poll_total=1"),
			"gh_limit=60",
			"gh_limit=10"
		);
		const [core, ...satellites] = Object.keys(states);
		await go(script, "provenance", {
			TAG: "v1.0.0",
			PACKAGE_NAME: core,
			EXTRA_PACKAGES: JSON.stringify(satellites.map((name, i) => ({ name, dir: `dist-packages/${i}` })))
		});
	};
	for (const which of order) await (which === "attest" ? attest() : attach());
	reg.close();
	github.close();
}

/** What the release holds: file name -> the packages it claims. */
function release(world) {
	const dir = path.join(world.stub, "release");
	const files = {};
	for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
		const json = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
		const subjects = JSON.parse(Buffer.from(json.dsseEnvelope.payload, "base64").toString()).subject;
		const claims = json.by === "npm" ? [json.package] : subjects.map((x) => NAMES.find((n) => tgzOf(n) === x.name.replace(/^\.\//, "")));
		files[name] = { by: json.by === "npm" ? "npm" : "ours", claims };
	}
	return files;
}

/** The files the rules say the release must hold. */
function expected(states, npm) {
	const want = {};
	const mine = [];
	for (const [name, state] of Object.entries(states)) {
		if (state === "proof") want[`${tgzOf(name)}.intoto.jsonl`] = { by: "npm", claims: [name] };
		else if (state === "listed" || (state === "absent" && npm === "false")) mine.push(name);
	}
	if (mine.length === 1) want[`${tgzOf(mine[0])}.intoto.jsonl`] = { by: "ours", claims: mine };
	if (mine.length > 1) want["multiple.intoto.jsonl"] = { by: "ours", claims: mine };
	return want;
}

const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const describe = (files) => JSON.stringify(files);

async function table(label, cases, batch = 4) {
	console.log(label);
	for (let i = 0; i < cases.length; i += batch) {
		await Promise.all(
			cases.slice(i, i + batch).map(async ({ states, npm, order }) => {
				const world = newWorld();
				await publishRun(world, states, { order, npm });
				const got = release(world);
				const want = expected(states, npm);
				const claimed = Object.values(got).flatMap((f) => f.claims);
				const title = `${Object.values(states).join("+")}, npm publishing ${npm || "unknown"}, ${order.join(" then ")}`;
				ok(`${title}: the release holds exactly the right files`, same(got, want), `got ${describe(got)}\n     want ${describe(want)}`);
				ok(`${title}: no package is claimed twice`, new Set(claimed).size === claimed.length, describe(got));
			})
		);
	}
}

const orders = [
	["attest", "provenance"],
	["provenance", "attest"]
];
const single = [
	["proof", "on"],
	["listed", "on"],
	["absent", "on"],
	["absent", "false"],
	["down", "on"],
	["down", "false"]
];
await table(
	"one package, each npm state, both orders:",
	single.flatMap(([state, npm]) => orders.map((order) => ({ states: { "@cldmv/uuid": state }, npm: npm === "on" ? "true" : npm, order })))
);

const kinds = ["proof", "listed", "absent", "down"];
const pairs = kinds.flatMap((a) => kinds.map((b) => [a, b]));
await table(
	"two packages (core + satellite), every pair of npm states, npm publishing on and unknown, both orders:",
	pairs.flatMap(([a, b]) =>
		orders.map((order, i) => ({ states: { "@cldmv/uuid": a, "@cldmv/uuid-i18n": b }, npm: i ? "" : "true", order }))
	)
);
await table(
	"two packages, npm publishing off, both orders:",
	pairs
		.filter(([a, b]) => a === "absent" || b === "absent" || (a === "proof" && b === "listed"))
		.flatMap(([a, b]) => orders.map((order) => ({ states: { "@cldmv/uuid": a, "@cldmv/uuid-i18n": b }, npm: "false", order })))
);
await table(
	"three packages, mixed, both orders:",
	orders.map((order) => ({
		states: { "@cldmv/uuid": "proof", "@cldmv/uuid-i18n": "listed", "@cldmv/uuid-types": "listed" },
		npm: "true",
		order
	}))
);

/** Put files on the release before a run, the way an earlier run (or the old workflow) left them. */
function seed(world, files) {
	for (const [name, body] of Object.entries(files)) {
		fs.writeFileSync(path.join(world.stub, "release", name), JSON.stringify(body));
		fs.appendFileSync(path.join(world.stub, "assets"), `${name}\n`);
	}
}
const claimsOf = (files, name) =>
	Object.entries(files)
		.filter(([, f]) => f.claims.includes(name))
		.map(([n]) => n);
const everyOnce = (files, names) => names.every((n) => claimsOf(files, n).length === 1);

console.log("a re-run (the release is the memory):");
{
	// The publish of the satellite failed the first time: only the core is signed. After the re-run both are signed.
	const world = newWorld();
	await publishRun(world, { "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "absent" }, { order: orders[0], npm: "true" });
	const first = release(world);
	ok(
		"first run: only the core has a file",
		same(first, { [`${tgzOf("@cldmv/uuid")}.intoto.jsonl`]: { by: "ours", claims: ["@cldmv/uuid"] } }),
		describe(first)
	);
	await publishRun(world, { "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "listed" }, { order: orders[0], npm: "true" });
	const second = release(world);
	ok(
		"after the re-run the satellite is signed on its own and the core's file is left as it was",
		same(second, {
			[`${tgzOf("@cldmv/uuid")}.intoto.jsonl`]: { by: "ours", claims: ["@cldmv/uuid"] },
			[`${tgzOf("@cldmv/uuid-i18n")}.intoto.jsonl`]: { by: "ours", claims: ["@cldmv/uuid-i18n"] }
		}),
		describe(second)
	);
}
{
	// Two uncovered packages and one covered by the old multiple file: all three go into the new one.
	const world = newWorld();
	const all = { "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "listed", "@cldmv/uuid-types": "absent", "@cldmv/uuid-extra": "absent" };
	await publishRun(world, all, { order: orders[0], npm: "true" });
	const first = release(world);
	ok(
		"first run: a multiple file names the two that were published",
		same(first, { "multiple.intoto.jsonl": { by: "ours", claims: ["@cldmv/uuid", "@cldmv/uuid-i18n"] } }),
		describe(first)
	);
	await publishRun(world, { ...all, "@cldmv/uuid-types": "listed", "@cldmv/uuid-extra": "listed" }, { order: orders[0], npm: "true" });
	const second = release(world);
	ok(
		"two more are signed: the new multiple file replaces the old and still names all four",
		Object.keys(second).join() === "multiple.intoto.jsonl" && everyOnce(second, Object.keys(all)),
		describe(second)
	);
}
{
	// One uncovered package: signed alone, the multiple file stays.
	const world = newWorld();
	const all = { "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "listed", "@cldmv/uuid-types": "absent" };
	await publishRun(world, all, { order: orders[0], npm: "true" });
	await publishRun(world, { ...all, "@cldmv/uuid-types": "listed" }, { order: orders[0], npm: "true" });
	const second = release(world);
	ok(
		"one more is signed on its own, the multiple file is not touched, nobody is named twice",
		Object.keys(second).sort().join() === `${tgzOf("@cldmv/uuid-types")}.intoto.jsonl,multiple.intoto.jsonl` &&
			everyOnce(second, Object.keys(all)),
		describe(second)
	);
}

/** Pack the tarballs of a world up front, so files can be seeded with their real digests. */
function prepare(world, names) {
	const tarballs = path.join(world.dir, "tarballs");
	fs.mkdirSync(tarballs, { recursive: true });
	const digests = {};
	for (const name of names) {
		const file = fs.existsSync(path.join(tarballs, tgzOf(name))) ? path.join(tarballs, tgzOf(name)) : makeTarball(tarballs, name, "1.0.0");
		digests[name] = sha256Of(fs.readFileSync(file));
	}
	return digests;
}
const releaseFiles = (world) => fs.readdirSync(path.join(world.stub, "release")).sort();
const body = (world, name) => fs.readFileSync(path.join(world.stub, "release", name), "utf8");

console.log("a dispatch that publishes only some packages never loses a proof:");
for (const order of orders) {
	const world = newWorld();
	await publishRun(world, { "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "listed" }, { order, npm: "true" });
	const before = body(world, "multiple.intoto.jsonl");
	await publishRun(world, { "@cldmv/uuid-types": "listed", "@cldmv/uuid-extra": "listed" }, { order, npm: "true" });
	const files = release(world);
	ok(
		`the old multiple file stays and the new packages get nothing (${order.join(" then ")})`,
		releaseFiles(world).join() === "multiple.intoto.jsonl" &&
			body(world, "multiple.intoto.jsonl") === before &&
			everyOnce(files, ["@cldmv/uuid", "@cldmv/uuid-i18n"]),
		describe(files)
	);
}
for (const order of orders) {
	const world = newWorld();
	const d = prepare(world, ["@cldmv/uuid", "@cldmv/uuid-i18n", "@cldmv/uuid-types", "@cldmv/uuid-extra"]);
	const wrong = bundleOf([
		{ name: tgzOf("@cldmv/uuid"), sha256: "0".repeat(64) },
		{ name: tgzOf("@cldmv/uuid-i18n"), sha256: d["@cldmv/uuid-i18n"] }
	]);
	seed(world, { "multiple.intoto.jsonl": wrong });
	await publishRun(
		world,
		{ "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "listed", "@cldmv/uuid-types": "listed", "@cldmv/uuid-extra": "listed" },
		{ order, npm: "true" }
	);
	ok(
		`an entry that is wrong and left for a person: the file is not replaced (${order.join(" then ")})`,
		releaseFiles(world).join() === "multiple.intoto.jsonl" && body(world, "multiple.intoto.jsonl") === JSON.stringify(wrong),
		releaseFiles(world).join()
	);
}

console.log("files of the old workflow (subject names start with ./):");
for (const order of orders) {
	for (const state of ["proof", "listed"]) {
		const world = newWorld();
		const d = prepare(world, ["@cldmv/uuid"]);
		seed(world, { [`${tgzOf("@cldmv/uuid")}.intoto.jsonl`]: bundleOf([{ name: `./${tgzOf("@cldmv/uuid")}`, sha256: d["@cldmv/uuid"] }]) });
		await publishRun(world, { "@cldmv/uuid": state }, { order, npm: "true" });
		ok(
			`a single file, ${state}, ${order.join(" then ")}: nothing is added or replaced`,
			releaseFiles(world).join() === `${tgzOf("@cldmv/uuid")}.intoto.jsonl`,
			releaseFiles(world).join()
		);
	}
	const world = newWorld();
	const d = prepare(world, ["@cldmv/uuid", "@cldmv/uuid-i18n"]);
	seed(world, {
		"multiple.intoto.jsonl": bundleOf(["@cldmv/uuid", "@cldmv/uuid-i18n"].map((n) => ({ name: `./${tgzOf(n)}`, sha256: d[n] })))
	});
	await publishRun(world, { "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "proof" }, { order, npm: "true" });
	ok(
		`a multiple file, ${order.join(" then ")}: nothing is added or replaced`,
		releaseFiles(world).join() === "multiple.intoto.jsonl",
		releaseFiles(world).join()
	);
}

console.log("packages are counted, not tarballs:");
for (const order of orders) {
	const world = newWorld();
	await publishRun(world, { "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "listed", "@cldmv/uuid-types": "absent" }, { order, npm: "true" });
	await publishRun(
		world,
		{ "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "listed", "@cldmv/uuid-types": "listed" },
		{ order, npm: "true", dup: ["@cldmv/uuid-types"] }
	);
	const files = release(world);
	ok(
		`one uncovered package with an npm and a GitHub Packages tarball gets its own file, the multiple file stays (${order.join(" then ")})`,
		Object.keys(files).sort().join() === `${tgzOf("@cldmv/uuid-types")}.intoto.jsonl,multiple.intoto.jsonl` &&
			everyOnce(files, ["@cldmv/uuid", "@cldmv/uuid-i18n", "@cldmv/uuid-types"]),
		describe(files)
	);
}

console.log("npm publishing off first, on later (and the other way round), both orders:");
for (const order of orders) {
	for (const [label, first, second] of [
		["one package", { "@cldmv/uuid": "absent" }, { "@cldmv/uuid": "proof" }],
		["several", { "@cldmv/uuid": "absent", "@cldmv/uuid-i18n": "absent" }, { "@cldmv/uuid": "proof", "@cldmv/uuid-i18n": "proof" }],
		["a mix", { "@cldmv/uuid": "absent", "@cldmv/uuid-i18n": "absent" }, { "@cldmv/uuid": "proof", "@cldmv/uuid-i18n": "listed" }]
	]) {
		const world = newWorld();
		await publishRun(world, first, { order, npm: "false" });
		await publishRun(world, second, { order, npm: "true" });
		const files = release(world);
		ok(
			`${label}, ${order.join(" then ")}: every package is named by exactly one file`,
			everyOnce(files, Object.keys(first)),
			describe(files)
		);
	}
	for (const [label, first, second] of [
		["one package", { "@cldmv/uuid": "proof" }, { "@cldmv/uuid": "absent" }],
		["several", { "@cldmv/uuid": "proof", "@cldmv/uuid-i18n": "proof" }, { "@cldmv/uuid": "listed", "@cldmv/uuid-i18n": "listed" }]
	]) {
		const world = newWorld();
		await publishRun(world, first, { order, npm: "true" });
		await publishRun(world, second, { order, npm: "false" });
		const files = release(world);
		ok(
			`${label}: npm first, off later (${order.join(" then ")}): every package is named by exactly one file`,
			everyOnce(files, Object.keys(first)),
			describe(files)
		);
	}
}

console.log("npm publishing off, npm's proof for other bytes (gh attestation verify accepts only a proof made for this repository):");
for (const order of orders) {
	for (const [label, repo, refuse, want] of [
		["this repository", "git+https://github.com/CLDMV/example.git", false, "npm"],
		["another repository", "git+https://github.com/other/thing.git", true, "ours"],
		["no repository field, a proof that is this repo's", undefined, false, "npm"],
		["no repository field, a proof that isn't", undefined, true, "none"]
	]) {
		const world = newWorld();
		await publishRun(world, { "@cldmv/uuid": "proof-foreign" }, { order, npm: "false", repos: { "@cldmv/uuid": repo }, refuse });
		const files = release(world);
		const got = Object.values(files).map((f) => f.by);
		ok(
			`${label} (${order.join(" then ")}): ${want === "none" ? "nothing is attached or signed" : `the only file on the release is ${want === "ours" ? "ours" : "npm's"}`}`,
			want === "none" ? got.length === 0 : got.length === 1 && got[0] === want,
			describe(files)
		);
	}
}

console.log("a wrong file already on the release:");
for (const order of orders) {
	const wrong = bundleOf([{ name: tgzOf("@cldmv/uuid"), sha256: "0".repeat(64) }]);
	for (const state of ["proof", "listed"]) {
		const world = newWorld();
		seed(world, { [`${tgzOf("@cldmv/uuid")}.intoto.jsonl`]: wrong });
		await publishRun(world, { "@cldmv/uuid": state }, { order, npm: "true" });
		const files = release(world);
		ok(
			`${state} (${order.join(" then ")}): nothing is written over it`,
			Object.keys(files).length === 1 &&
				JSON.stringify(files[`${tgzOf("@cldmv/uuid")}.intoto.jsonl`]) !== undefined &&
				fs.readFileSync(path.join(world.stub, "release", `${tgzOf("@cldmv/uuid")}.intoto.jsonl`), "utf8") === JSON.stringify(wrong),
			describe(files)
		);
	}
}

{
	// npm has the proof: a second run (or a manual re-run of the provenance job) changes nothing.
	const world = newWorld();
	await publishRun(world, { "@cldmv/uuid": "proof" }, { order: orders[1], npm: "true" });
	const first = release(world);
	await publishRun(world, { "@cldmv/uuid": "proof" }, { order: orders[0], npm: "true" });
	await publishRun(world, { "@cldmv/uuid": "proof" }, { order: orders[1], npm: "true" });
	ok(
		"npm's proof stays the only file through re-runs in either order",
		same(first, release(world)) && Object.keys(first).length === 1 && Object.values(first)[0].by === "npm",
		describe(release(world))
	);
}
{
	// A package is signed by us while npm has no proof; later npm does (a re-run after a token publish was fixed).
	const world = newWorld();
	await publishRun(world, { "@cldmv/uuid": "listed" }, { order: orders[0], npm: "true" });
	await publishRun(world, { "@cldmv/uuid": "proof" }, { order: orders[0], npm: "true" });
	const files = release(world);
	ok(
		"when npm's proof turns up after our signing, our file is the only file written for it (nothing is overwritten)",
		Object.keys(files).length === 1 && Object.values(files)[0].by === "ours",
		describe(files)
	);
}

fs.rmSync(scratch, { recursive: true, force: true });
if (failures) {
	console.error(`\n${failures} test(s) failed.`);
	process.exit(1);
}
console.log("\nAll tests passed.");
