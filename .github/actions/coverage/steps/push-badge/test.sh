#!/usr/bin/env bash
# End-to-end test for push-badge: publishes to a local bare repo (via url.insteadOf) with a stub signer. Covers the coverage index (#540). Run via npm test.
set -euo pipefail
ACTION="$PWD/.github/actions/coverage/steps/push-badge/action.mjs"
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
git init -q --bare "$W/remote.git"
cat > "$W/fakegpg" <<'G'
#!/usr/bin/env bash
cat >/dev/null; echo "[GNUPG:] SIG_CREATED D 1 8 00 0 0" >&2; printf -- "-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----\n"
G
chmod +x "$W/fakegpg"
# The action authenticates through git's environment-based configuration
# (GIT_CONFIG_* extraheader for https://github.com), reads no global or
# system git config, and never writes a token into a remote URL or config
# file. The URL rewrite and the stub signer therefore travel as per-command
# config entries (GIT_CONFIG_COUNT), which the action's env-nulling of the
# global config does not touch.
export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0="url.$W/remote.git.insteadOf"
export GIT_CONFIG_VALUE_0="https://github.com/o/r.git"
export GIT_CONFIG_KEY_1="gpg.program"
export GIT_CONFIG_VALUE_1="$W/fakegpg"
run() { # $1 workdir, then NAME=VALUE inputs
  local d="$1"; shift
  # The signing key travels as an explicit input: a clean CI pod has no key
  # in the runner user's keyring, and the fake signer's key id is not in it.
  ( cd "$d" && env BOT_TOKEN=tok RUNNER_TEMP="$W/tmp" INPUT_REPOSITORY=o/r 'INPUT_BOT-NAME=bot' 'INPUT_BOT-EMAIL=b@x' 'INPUT_SIGNING-KEY=FAKEKEY0000000000' "$@" node "$ACTION" )
}
mkdir -p "$W/tmp"
mk() { local d="$W/$1"; git init -q "$d"; (cd "$d"; git config user.name t; git config user.email t@x; git commit -q --allow-empty -m init; git remote add origin https://github.com/o/r.git; echo '{"x":1}' > badge.json); echo "$d"; }

# 1. with an index (the versioned function-level shape vitest-runner writes)
d=$(mk a); mkdir -p "$d/coverage"; echo '{"version":1,"commit":null,"files":{"src/a.mjs":{"t":["t.test.mjs"]}}}' > "$d/coverage/coverage-index.json"
run "$d" 'INPUT_BADGE-FILENAME=coverage-next.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-FILENAME=coverage-index-next.json'
files=$(git --git-dir="$W/remote.git" ls-tree --name-only badges | tr '\n' ' ')
[ "$files" = "coverage-index-next.json coverage-next.json " ] || { echo "FAIL 1: $files"; exit 1; }
msg=$(git --git-dir="$W/remote.git" log -1 --format=%s badges)
[ "$msg" = "ci: update coverage badge and index" ] || { echo "FAIL 1 msg: $msg"; exit 1; }
echo "ok 1 - index published per branch with the badge"

# 2. no index produced → badge only, silently
d=$(mk b)
run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-FILENAME=coverage-index.json' > "$W/out2"
files=$(git --git-dir="$W/remote.git" ls-tree --name-only badges | tr '\n' ' ')
[ "$files" = "coverage-index-next.json coverage-next.json coverage.json " ] || { echo "FAIL 2: $files"; exit 1; }
grep -q "No coverage index" "$W/out2" || { echo "FAIL 2: no skip message"; exit 1; }
! grep -q "::warning\|::error" "$W/out2" || { echo "FAIL 2: warned"; exit 1; }
echo "ok 2 - missing index skipped silently"

# 3. rerun unchanged → no new commit
before=$(git --git-dir="$W/remote.git" rev-parse badges)
d=$(mk c); mkdir -p "$d/coverage"; echo '{"version":1,"commit":null,"files":{"src/a.mjs":{"t":["t.test.mjs"]}}}' > "$d/coverage/coverage-index.json"
run "$d" 'INPUT_BADGE-FILENAME=coverage-next.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-FILENAME=coverage-index-next.json' > "$W/out3"
[ "$(git --git-dir="$W/remote.git" rev-parse badges)" = "$before" ] || { echo "FAIL 3: committed"; exit 1; }
echo "ok 3 - unchanged badge+index skips the commit"

# 4. bad index filename rejected
d=$(mk e)
if run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=x' 'INPUT_INDEX-FILENAME=../outside.json' >"$W/out4" 2>&1; then echo "FAIL 4"; exit 1; fi
echo "ok 4 - path-like index filename rejected"

# 4b. the index path is a directory → skipped, badge only (no race-shaped
# exists/stat error; read through one descriptor)
d=$(mk e2); mkdir -p "$d/coverage/coverage-index.json"
tip_before=$(git --git-dir="$W/remote.git" rev-parse badges)
run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' > "$W/out4b"
grep -q "not a regular file" "$W/out4b" || { echo "FAIL 4b msg"; cat "$W/out4b"; exit 1; }
[ "$(git --git-dir="$W/remote.git" rev-parse badges)" = "$tip_before" ] || { echo "FAIL 4b: the badges branch moved"; exit 1; }
echo "ok 4b - directory at the index path skipped"

# 4c. an oversized index → the cap error, before anything is read. The
#     custom small limit pins the index-max-bytes input path (the file is
#     over the old 1 MB default too, but the default is now 10 MB).
d=$(mk e3); mkdir -p "$d/coverage"; head -c 1000001 /dev/zero | tr '\0' 'x' > "$d/coverage/coverage-index.json"
tip_before=$(git --git-dir="$W/remote.git" rev-parse badges)
if run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-MAX-BYTES=1000' >"$W/out4c" 2>&1; then echo "FAIL 4c"; exit 1; fi
grep -q "exceeds the index-max-bytes cap of 1000 bytes" "$W/out4c" || { echo "FAIL 4c msg"; cat "$W/out4c"; exit 1; }
[ "$(git --git-dir="$W/remote.git" rev-parse badges)" = "$tip_before" ] || { echo "FAIL 4c: the badges branch moved"; exit 1; }
echo "ok 4c - oversized index refused"

# 5. tests failed → "tests failing" badge (no number) + index
d=$(mk f); mkdir -p "$d/coverage"; echo '{"version":1,"commit":null,"files":{"src/b.mjs":{"u":["u.test.mjs"]}}}' > "$d/coverage/coverage-index.json"; rm "$d/badge.json"
run "$d" 'INPUT_BADGE-FILENAME=coverage-next.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-FILENAME=coverage-index-next.json' 'INPUT_TESTS-FAILED=true'
badge=$(git --git-dir="$W/remote.git" show badges:coverage-next.json)
[ "$badge" = '{"schemaVersion":1,"label":"coverage","message":"tests failing","color":"red"}' ] || { echo "FAIL 5: badge $badge"; exit 1; }
[ "$(git --git-dir="$W/remote.git" show badges:coverage-index-next.json)" = '{"version":1,"commit":null,"files":{"src/b.mjs":{"u":["u.test.mjs"]}}}' ] || { echo "FAIL 5: index not updated"; exit 1; }
msg=$(git --git-dir="$W/remote.git" log -1 --format=%s badges)
[ "$msg" = "ci: mark coverage badge as tests failing and update index" ] || { echo "FAIL 5 msg: $msg"; exit 1; }
echo "ok 5 - failed run publishes a tests-failing badge and the index"

# 6. next passing run puts a number back
d=$(mk g); echo '{"x":2}' > "$d/badge.json"
run "$d" 'INPUT_BADGE-FILENAME=coverage-next.json'
[ "$(git --git-dir="$W/remote.git" show badges:coverage-next.json)" = '{"x":2}' ] || { echo "FAIL 6: number not restored"; exit 1; }
echo "ok 6 - passing run replaces the tests-failing badge"

# 7. publish-badge false + no index → nothing to do
before=$(git --git-dir="$W/remote.git" rev-parse badges)
d=$(mk h); rm "$d/badge.json"
run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_PUBLISH-BADGE=false' > "$W/out7"
[ "$(git --git-dir="$W/remote.git" rev-parse badges)" = "$before" ] || { echo "FAIL 7: committed"; exit 1; }
grep -q "nothing to do" "$W/out7" || { echo "FAIL 7: no message"; exit 1; }
echo "ok 7 - publish-badge false with no index is a no-op"
# 8. badges exists upstream: the fetch goes through the env-authenticated
#    remote and lands on the existing tip, not orphan and collide. The temp
#    work repo must also carry no hooks path from any checkout.
seed="$W/seed"; git init -q "$seed"; (
  cd "$seed"; git config user.name t; git config user.email t@x
  git checkout -q --orphan badges; (git rm -q -rf . 2>/dev/null || true); echo marker > marker.json
  git add marker.json; git commit -q -m "seed badges"
  git push -qf "$W/remote.git" badges
)
d=$(mk i)
run "$d" 'INPUT_BADGE-FILENAME=coverage-next.json' > "$W/out8"
files=$(git --git-dir="$W/remote.git" ls-tree --name-only badges | tr '
' ' ')
[ "$files" = "coverage-next.json marker.json " ] || { echo "FAIL 8: $files"; exit 1; }
echo "ok 8 - existing badges branch fetched through the token remote"

# 9. a versioned function-level index (the shape vitest-runner writes) is
#    accepted and published byte-for-byte equal after re-serialization
d=$(mk j); mkdir -p "$d/coverage"
printf '{"version":1,"commit":"abc123","files":{"src/lib/x.mjs":{"fnOne":["tests/a.test.vitest.mjs","tests/b.test.vitest.mjs"],"fnTwo":[]},".hidden/c.mjs":{"h":["tests/h.test.vitest.mjs"]}}}' > "$d/coverage/coverage-index.json"
run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-FILENAME=coverage-index.json'
[ "$(git --git-dir="$W/remote.git" show badges:coverage-index.json)" = "$(cat "$d/coverage/coverage-index.json")" ] || { echo "FAIL 9: not byte-for-byte"; git --git-dir="$W/remote.git" show badges:coverage-index.json; exit 1; }
echo "ok 9 - v1 index published byte-for-byte equal after re-serialization"

# 10. unknown version → rejected, naming the expected format, no key text echoed
#     (version 2 is accepted since #683; see 15-22)
d=$(mk k); mkdir -p "$d/coverage"; echo '{"version":3,"commit":null,"files":{"src/a.mjs":{"t":["t.test.mjs"]}}}' > "$d/coverage/coverage-index.json"
if run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' >"$W/out10" 2>&1; then echo "FAIL 10"; exit 1; fi
grep -q 'must be a versioned function-level index' "$W/out10" || { echo "FAIL 10 msg"; cat "$W/out10"; exit 1; }
! grep -q "src/a.mjs" "$W/out10" || { echo "FAIL 10: key text echoed"; exit 1; }
echo "ok 10 - wrong version rejected without echoing key text"

# 11. a files entry that is not an object (a flat list) → rejected
d=$(mk l); mkdir -p "$d/coverage"; echo '{"version":1,"commit":null,"files":{"src/a.mjs":["t.test.mjs"]}}' > "$d/coverage/coverage-index.json"
if run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' >"$W/out11" 2>&1; then echo "FAIL 11"; exit 1; fi
grep -q 'is not an object of function names to test file lists' "$W/out11" || { echo "FAIL 11 msg"; cat "$W/out11"; exit 1; }
! grep -q "src/a.mjs" "$W/out11" || { echo "FAIL 11: key text echoed"; exit 1; }
echo "ok 11 - non-object files entry rejected"

# 12. the old flat shape (no version) → rejected
d=$(mk m); mkdir -p "$d/coverage"; echo '{"src/a.mjs":["t.test.mjs"]}' > "$d/coverage/coverage-index.json"
if run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' >"$W/out12" 2>&1; then echo "FAIL 12"; exit 1; fi
grep -q 'must be a versioned function-level index' "$W/out12" || { echo "FAIL 12 msg"; cat "$W/out12"; exit 1; }
echo "ok 12 - flat legacy shape rejected"

# 13. a function-level index over the old 1 MB cap but under a raised
#     index-max-bytes → accepted and published
d=$(mk n); mkdir -p "$d/coverage"
printf '{"version":1,"commit":null,"files":{"src/big.mjs":{"f":["%s"]}}}' "$(head -c 1050000 /dev/zero | tr '\0' 'a')" > "$d/coverage/coverage-index.json"
run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-MAX-BYTES=1100000'
[ "$(git --git-dir="$W/remote.git" show badges:coverage-index.json)" = "$(cat "$d/coverage/coverage-index.json")" ] || { echo "FAIL 13: not published"; exit 1; }
echo "ok 13 - a 1.05 MB index accepted under a raised index-max-bytes"

# 14. a non-integer or non-positive index-max-bytes → rejected
d=$(mk o); mkdir -p "$d/coverage"; echo '{"version":1,"commit":null,"files":{"src/a.mjs":{"t":["t.test.mjs"]}}}' > "$d/coverage/coverage-index.json"
if run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-MAX-BYTES=abc' >"$W/out14a" 2>&1; then echo "FAIL 14a"; exit 1; fi
grep -q 'index-max-bytes must be a positive integer (got "abc")' "$W/out14a" || { echo "FAIL 14a msg"; cat "$W/out14a"; exit 1; }
if run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' 'INPUT_INDEX-MAX-BYTES=0' >"$W/out14b" 2>&1; then echo "FAIL 14b"; exit 1; fi
grep -q 'index-max-bytes must be a positive integer (got "0")' "$W/out14b" || { echo "FAIL 14b msg"; cat "$W/out14b"; exit 1; }
echo "ok 14 - non-integer and non-positive limits rejected"

# 15-17. version 2 in each of its three combinations → accepted and
#     published byte-for-byte equal after re-serialization (#683)
pass_v2() { # $1 case id, $2 index json
  local d; d=$(mk "v2-$1"); mkdir -p "$d/coverage"; printf '%s' "$2" > "$d/coverage/coverage-index.json"
  run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' >"$W/out$1" 2>&1 || { echo "FAIL $1"; cat "$W/out$1"; exit 1; }
  [ "$(git --git-dir="$W/remote.git" show badges:coverage-index.json)" = "$2" ] || { echo "FAIL $1: not byte-for-byte"; git --git-dir="$W/remote.git" show badges:coverage-index.json; exit 1; }
}
pass_v2 15 '{"version":2,"commit":"abc123","granularity":"function","paths":"table","tests":["tests/a.test.vitest.mjs","tests/b.test.vitest.mjs"],"files":{"src/lib/x.mjs":{"fnOne":[0,1],"fnTwo":[]},".hidden/c.mjs":{"h":[1]}}}'
echo "ok 15 - v2 function/table index published"
pass_v2 16 '{"version":2,"commit":null,"granularity":"file","paths":"full","files":{"src/lib/x.mjs":["tests/a.test.vitest.mjs"],"src/y.mjs":[]}}'
echo "ok 16 - v2 file/full index published"
pass_v2 17 '{"version":2,"commit":"def456","granularity":"file","paths":"table","tests":["tests/a.test.vitest.mjs"],"files":{"src/lib/x.mjs":[0],"src/y.mjs":[]}}'
echo "ok 17 - v2 file/table index published"

# 18. a v1 index that names its (only) combination → accepted
pass_v2 18 '{"version":1,"commit":null,"granularity":"function","paths":"full","files":{"src/a.mjs":{"t":["t.test.mjs"]}}}'
echo "ok 18 - v1 index with granularity/paths fields published"

# 19-24. malformed v2 indexes → rejected, without echoing key text
reject_v2() { # $1 case id, $2 index json, $3 expected message fragment
  local d; d=$(mk "bad-$1"); mkdir -p "$d/coverage"; printf '%s' "$2" > "$d/coverage/coverage-index.json"
  if run "$d" 'INPUT_BADGE-FILENAME=coverage.json' 'INPUT_INDEX-PATH=coverage/coverage-index.json' >"$W/out$1" 2>&1; then echo "FAIL $1: accepted"; exit 1; fi
  grep -qF "$3" "$W/out$1" || { echo "FAIL $1 msg"; cat "$W/out$1"; exit 1; }
  ! grep -q "src/secret" "$W/out$1" || { echo "FAIL $1: key text echoed"; exit 1; }
}
reject_v2 19 '{"version":2,"commit":null,"granularity":"function","paths":"table","tests":["t.test.mjs"],"files":{"src/secret.mjs":{"f":[1]}}}' "has a function whose value is not a list of indexes into tests"
echo "ok 19 - table index out of range rejected"
reject_v2 20 '{"version":2,"commit":null,"granularity":"file","paths":"table","files":{"src/secret.mjs":[0]}}' "tests must be a list of test file names when paths is table"
echo "ok 20 - table index without tests rejected"
reject_v2 21 '{"version":2,"commit":null,"granularity":"line","paths":"full","files":{"src/secret.mjs":["t.test.mjs"]}}' 'granularity must be "function" or "file"'
echo "ok 21 - unknown granularity rejected"
reject_v2 22 '{"version":2,"commit":null,"granularity":"file","paths":"full","files":{"src/secret.mjs":{"f":["t.test.mjs"]}}}' "is not a list of test file names"
echo "ok 22 - file granularity with an object entry rejected"
reject_v2 23 '{"version":2,"commit":null,"granularity":"function","paths":"full","files":{"src/secret.mjs":{"f":["t.test.mjs"]}}}' "function granularity with full paths is a version 1 index"
echo "ok 23 - v2 function/full rejected"
reject_v2 24 '{"version":1,"commit":null,"paths":"table","tests":["t.test.mjs"],"files":{"src/secret.mjs":{"f":[0]}}}' "a version 1 coverage index has full test paths"
echo "ok 24 - v1 index claiming a path table rejected"

echo "all push-badge e2e checks passed"
