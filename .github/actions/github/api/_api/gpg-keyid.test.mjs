#!/usr/bin/env node
// The key id read from `gpg --list-secret-keys --keyid-format LONG`.
// Run: node .github/actions/github/api/_api/gpg-keyid.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scratch } from "../../../git/utilities/test-repo.mjs";
import { importGpgIfNeeded, parseSecretKeyId } from "./gpg.mjs";

const listing = `/home/x/.gnupg/pubring.kbx
----------------------------
sec   ed25519/0123456789ABCDEF 2026-01-01 [SC]
      0000000000000000000000000123456789ABCDEF
uid                 [ultimate] Test <t@example.com>
ssb   cv25519/FEDCBA9876543210 2026-01-01 [E]

sec   rsa3072/AAAAAAAAAAAAAAAA 2026-01-01 [SC]
`;

assert.equal(parseSecretKeyId(listing), "0123456789ABCDEF", "the first secret key");
assert.equal(parseSecretKeyId("sec#  rsa3072/BBBBBBBBBBBBBBBB 2026-01-01 [SC]\n"), "BBBBBBBBBBBBBBBB", "an offline primary key");
assert.equal(parseSecretKeyId("uid  nobody\n"), "", "no secret key");
assert.equal(parseSecretKeyId(""), "", "nothing listed");

// gpg can exit non-zero after printing its listing; the key is still read.
const root = scratch("gpg-keyid-");
const cwd = process.cwd();
try {
	const bin = path.join(root, "bin");
	const work = path.join(root, "work");
	fs.mkdirSync(bin);
	fs.mkdirSync(work);
	fs.writeFileSync(
		path.join(bin, "gpg"),
		`#!/bin/sh
case "$*" in
	*--list-secret-keys*)
		echo "sec   ed25519/0123456789ABCDEF 2026-01-01 [SC]"
		exit 2 ;;
esac
`,
		{ mode: 0o755 }
	);
	fs.writeFileSync(path.join(bin, "gpgconf"), "#!/bin/sh\n", { mode: 0o755 });
	Object.assign(process.env, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: root, RUNNER_TEMP: root });
	delete process.env.GNUPGHOME;
	execFileSync("git", ["init", "-q", work]);
	process.chdir(work);

	assert.equal(importGpgIfNeeded({ gpg_private_key: "key" }), "0123456789ABCDEF", "the listed key");
	const configured = execFileSync("git", ["config", "user.signingkey"], { encoding: "utf8" }).trim();
	assert.equal(configured, "0123456789ABCDEF", "git is set to sign with it");
} finally {
	process.chdir(cwd);
	fs.rmSync(root, { recursive: true, force: true });
}
console.log("gpg key id: all checks passed");
