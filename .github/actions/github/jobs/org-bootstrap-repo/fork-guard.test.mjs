import assert from "node:assert/strict";
import { parseRefuseForks, forkGuard } from "./fork-guard.mjs";

// parseRefuseForks
assert.equal(parseRefuseForks("true"), true);
assert.equal(parseRefuseForks(" TRUE "), true);
assert.equal(parseRefuseForks(true), true);
for (const v of ["", "false", undefined, null, "yes", "1", false]) assert.equal(parseRefuseForks(v), false);

const slug = "example-org/example-repo";

// off: nothing is checked, even for a fork or an unreadable repo
assert.deepEqual(forkGuard({ refuse: false, repo: { fork: true }, slug }), { action: "proceed" });
assert.deepEqual(forkGuard({ refuse: false, repo: null, error: "boom", slug }), { action: "proceed" });

// on: a normal repo proceeds
assert.deepEqual(forkGuard({ refuse: true, repo: { fork: false }, slug }), { action: "proceed" });
assert.deepEqual(forkGuard({ refuse: true, repo: {}, slug }), { action: "proceed" });

// on: a fork fails and names the repo
const fork = forkGuard({ refuse: true, repo: { fork: true }, slug });
assert.equal(fork.action, "fail");
assert.match(fork.message, /example-org\/example-repo is a fork/);

// on: unreadable fails closed
const unread = forkGuard({ refuse: true, repo: null, error: "GET -> 403", slug });
assert.equal(unread.action, "fail");
assert.match(unread.message, /could not be read/);
assert.match(unread.message, /403/);
assert.equal(forkGuard({ refuse: true, repo: undefined, slug }).action, "fail");

console.log("fork-guard tests passed");
