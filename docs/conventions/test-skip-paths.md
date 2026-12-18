# CI test-skip paths

A repo-declared list of paths whose changes run only the cheap legs — type check, lint/format — and skip the Build & Test matrix, coverage and browser legs. The mechanism is the existing paths-gate: the same changed-file set that decides `docs_only` also decides `test_skip`, and the CI chain gates its heavy jobs on it. A change is skipped only when **every** changed file matches; one file with tests anywhere in the diff runs the full matrix.

## Where the globs come from

Three sources, unioned:

1. **Built-in defaults** (on unless the repo opts out): `**.md`, `*.md`, `docs/**`, `LICENSE`, `.gitignore`, `tools/dev/**`, and `.github/**` except `.github/workflows/**`. These are the categories that have no covering tests in a typical repo, so docs and dev-tool changes stop running the test matrix fleet-wide without any repo configuring anything. CI workflow files are deliberately excluded — a change to what CI even runs should still run the matrix.
2. **`test_skip_paths` input** on `workflow-ci.yml` — the config-as-code form, set in the repo's `.github/workflows/ci.yml`.
3. **`CLDMV_TEST_SKIP_PATHS` Actions variable** — the self-serve form, same pattern as the `CLDMV_SKIP_*` variables. Multiline list of globs, no workflow edit needed.

Set `default_test_skip_paths: false` to drop source 1 and skip tests only for the paths the repo declares itself. Do that when the repo's `tools/dev/` or docs content IS covered by tests.

Patterns are GitHub paths-ignore-style globs anchored at the repo root, plus one local extension: a pattern starting with `!` is an exclusion — a file matching an exclusion never matches the list, whatever else matches it. That is how the built-in default keeps `.github/workflows/**` out of its `.github/**` skip, and repos can use it to carve tested files out of a broad skip glob (e.g. `tools/dev/**` with `!tools/dev/vitest-runner/**`). All three sources are merged into one exclusion set, so the built-in default's `!.github/workflows/**` applies even when the repo declares `.github/workflows/**` itself — while the built-in defaults are on, CI workflow changes always run the matrix (a repo that opts out of the defaults and declares `.github/workflows/**` itself would skip them).

The matcher follows GitHub's `paths-ignore` segment semantics, and that applies to `paths_ignore` too, not just the test-skip lists: `**` glued to text now needs its own segment boundary, so `src**` matches `src/a` but not `srcfile`, and `**/docs` matches `a/docs` but not `mydocs`. The tightening can only turn `docs_only` from true to false — a file that no longer matches an ignore glob counts as tracked and runs the full CI — so stricter matching is safe for existing `paths_ignore` lists.

## What runs and what doesn't

| Leg                                                                           | On a test-skip                                                          |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Build & Test matrix (`ci`), extra-OS legs, test shards                        | skipped                                                                 |
| Coverage badge / PR comment, browser tests, browser coverage, coverage shards | skipped                                                                 |
| Python tests                                                                  | skipped                                                                 |
| Type check (with its build)                                                   | runs, unless skipped or the repo has no Node project                    |
| Lint & format (post-merge autofix)                                            | runs on integration-branch pushes (unless the repo has no Node project) |
| CI summary                                                                    | runs, and reports the skip (unless the repo has no Node project)        |

The reusable's `no_node` output folds `test_skip` in, so an existing caller's `✅ Required PR Check` mirror green-lights a test-skipped change without any change to the mirror. The `test_skip` output is also exported for callers that want to name the reason explicitly (the template's mirror does).

## Visibility

A skip decided by the changed-file set is never silent:

- The paths-gate job writes a **⏭️ CI test legs skipped** section — with the matched file list — to the run summary, whenever it skips for this reason (docs-only changes skip everything anyway and get no second section).
- The 📊 CI Summary job reports the skip as the overall status instead of a failure, and points at the paths-gate section.
- The mirror's log line names the reason when it green-lights. That is only true of the current template's mirror, which reads `test_skip` directly: mirrors from before #723 (every consumer, until it re-syncs the template) read only `no_node`, which folds `test_skip` in — so a test-skipped change on a Node repo green-lights under their `No Node project (node_project: false)` line. The green-light itself is correct; only the named reason is wrong.

## Opting out for one change

If a change that should have been tested was skipped (say, a dev script that a test does cover), the quickest fix is to move the change out of the skipped set — touch a source file in the same commit, or temporarily set `default_test_skip_paths: false` / adjust the globs. The skip decision is purely the changed-file list; there is no per-run override switch.
