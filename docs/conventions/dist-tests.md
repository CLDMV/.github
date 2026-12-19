# Testing against dist

By default the CI test suite runs against `src/`, before the build, with `NODE_ENV` and `NODE_OPTIONS --conditions=<test_environment>` set. That is the safe default: it is what every repo ships today, and the coverage jobs keep working that way. It does not test what consumers get, though — the published package is `dist/`, resolved through the package's export conditions, and a suite that imports `src/` directly never exercises those conditions.

`test_target: dist` opts a repo's CI into running the suite against the built output instead. It stays opt-in for now; a later release will consider flipping the default (see the note at the end).

## What dist mode does

In the build-and-test job, `test_target: dist` changes the step order:

| Step                         | src mode (default) | dist mode                                                       |
| ---------------------------- | ------------------ | --------------------------------------------------------------- |
| install, restore build cache | same               | same                                                            |
| tests                        | before the build   | —                                                               |
| build, save build cache      | after the tests    | before the tests                                                |
| snapshot the build output    | —                  | `dist/` `lib/` `build/` `dist-packages/` copy to `$RUNNER_TEMP` |
| hide `src/`                  | —                  | `src/` moves to `$RUNNER_TEMP`                                  |
| tests                        | —                  | `test_command` (or `dist_test_command`)                         |
| restore `src/`               | —                  | `src/` moves back, `if: always()` — even on a failed run        |
| restore the build output     | —                  | the snapshot replaces the test-touched dirs, success only       |
| satellites, pack, upload     | same               | same                                                            |

The build cache is saved before `src/` is hidden. The save reuses the key the restore step already computed, so the ordering is not about the key — it matters when `build_cache_paths` themselves live under `src/`: the save must run while those paths still exist. The `src/` restore step runs `always()`, so a failed test run still hands the checkout back intact for the later steps. The build-output restore does not: it runs only when the tests succeeded, since a failed or cancelled run has nothing left to protect.

The hide step assumes the fleet `src/` convention: it hides `src/` in a single-package checkout. A repo whose source lives somewhere else gets a `::warning::` instead, and its dist run effectively tests the full tree.

A dist-mode test run sits between the build and `npm pack` / the artifact upload, so a test that writes a fixture, snapshot or temp file under `dist/` (or `lib/`, `build/`, `dist-packages/`) would otherwise ship to npm: publishing uploads the pack-time tree as built. Instead of wiping and rebuilding, the composite snapshots the build output to `$RUNNER_TEMP` right after the build — before `src/` is hidden, as a copy, so the dirs stay in place while the tests run against them — and restores it after the tests. What gets packed and uploaded is byte-identical to the first build: no second build, so an incremental build (one whose `.tsbuildinfo` sits outside the output) cannot end up shipping nothing, and no wipe, so committed files under `lib/` or `build/` — a hand-written CJS `lib/`, an electron-builder `build/` — survive dist mode, because they are part of the snapshot. Tests still cannot corrupt what ships: the restore discards whatever they wrote into the output. An output directory the build did not produce but a test created (a new `lib/`, `build/leak.txt` under an otherwise-absent `build/`) does not survive the restore either: the snapshot records which of the four dirs were absent, and the restore removes any of them that appeared, since they hold no tracked files. The restore fails the job if a snapshotted directory is missing afterwards, so a partial restore can never reach pack.

## The test environment

The dist run gets `CLDMV_TEST_TARGET=dist` in its environment, so a suite (or runner config) can tell which mode it is in. The action injects no `NODE_ENV` and adds no `--conditions` flag to `NODE_OPTIONS`, so the package resolves through its published conditions, exactly as a consumer's `require`/`import` would — that is about what the action injects, though: a test command that sets its own `NODE_ENV=test` (or its own `NODE_OPTIONS`) still applies as written. `test_environment` has no effect in dist mode.

A script that hard-codes its own `--conditions=<pkg>-dev` defeats the point: the dev condition re-enables the `src/` entry points, so the suite never resolves what consumers get. CI prints a `::warning::` when the test command carries `--conditions=`, a space form (`--conditions <value>` or `-C <value>`), or an attached form (`-C=<value>` or `-C<value>`). The check reads the command string only — conditions set inside an npm script, or in a vitest config through `devCondition()`, are invisible to it — and a command that legitimately carries `-C` for another tool (`tar -C`, `git -C`) triggers a spurious warning; it is warning-only, and the run continues. The attached-form check also only catches values starting with an alphanumeric character, so an attached value that begins with a non-alphanumeric (`-C@pkg-dev`, `-C.dev`) escapes the warning. Drop the condition from the command and let the dist run resolve the published conditions — for vitest repos, that is the `--mode=dist` wiring described in [package-layout.md](package-layout.md) (`test:dist`), minus any dev condition.

## Inputs

| Input               | Default | Meaning                                                                                                                            |
| ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `test_target`       | `src`   | `src` (default) or `dist`; a non-empty value other than these fails the run, an empty value uses the default.                      |
| `dist_test_command` | `""`    | Command to run instead of `test_command` in dist mode, for a suite that needs a different invocation. Empty reuses `test_command`. |

The inputs flow `ci.yml` → `workflow-ci.yml` → `reusable-build-and-test.yml` → the build-and-test composite, and `publish.yml` → `workflow-publish.yml` → the same reusable; the `extra_build_os` legs call the composite directly and get them too.

Until `@v4` moves to a release carrying these inputs, a consumer repo cannot exercise dist mode: passing `test_target` to a `@v4` reusable workflow is an undeclared input, and GitHub rejects that at startup (`Invalid input`) — a hard failure, not a warning (only composite actions warn on undeclared inputs). Pin a consumer to a `next` SHA to try dist mode before that.

## Fallbacks to src mode

dist mode needs a build in the leg that tests. When there is none, the leg falls back to src mode with a `::warning::` saying why, and the summary reports `src (no build to test)` (empty `build_command`) or `src (sharded run)` (a sharded run):

- `build_command` is empty (the skip-build path).
- The run is sharded (`test_shards > 1`): only shard 1 builds, and a mix of dist and src legs would test different things per Node version, so every leg runs src mode.

Sharding is a src-mode feature; dist mode runs the whole suite in the build leg.

## What is not covered

- **Satellite packages are not tested separately.** A `build_subpackages_command` carves them into `dist-packages/` after the tests; they ride the same artifact. A repo that wants its satellites tested wires that into `test_command` / `dist_test_command` itself.
- **Colocated tests under `src/` are not found.** Tests colocated next to their source (`src/**/*.test.*`) live in the tree dist mode hides, so the dist run sees only what the build emits; a repo with colocated tests needs `dist_test_command` (or its own runner wiring) to run them against the build.
- **The browser-test job is unchanged.** `browser_test_command` still runs once per browser (#720), against `src/` with the `coverage_build_command` build (falling back to `build_command`), whatever `test_target` says.
- **Coverage stays on src.** The coverage-badge and coverage-PR-comment jobs run `coverage_command` against `src/` with the dev condition, whatever `test_target` says, so coverage attribution and thresholds don't change.

## The summary

The build-and-test summary prints the target and why it was chosen: `dist (src hidden)`; `src (default)`, reported for both an unset `test_target` and an explicit `src` because the reusable workflows always pass the default through explicitly; `src (no build to test)` and `src (sharded run)` for the two fallbacks; `src (resolver did not run)` when the job failed before the resolver ran; or `invalid (failed validation)` when the `test_target` value failed validation.

## Future default

A later release may flip the default to dist. When that happens, repos that resolve their test entry points through `@cldmv/configs`' `devCondition()` must be honoured by that release — the flip has to keep the src-mode path working for suites that are not dist-ready, exactly as `test_target: src` does today, and the rollout has to land the `devCondition()`-aware wiring in the same release so a default dist run doesn't strand repos whose vitest config still points at `src/`.
