#!/usr/bin/env node
// The key id read from `gpg --list-secret-keys --keyid-format LONG`.
// Run: node .github/actions/github/api/_api/gpg-keyid.test.mjs
import assert from "node:assert/strict";
import { parseSecretKeyId } from "./gpg.mjs";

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
console.log("gpg key id: all checks passed");
