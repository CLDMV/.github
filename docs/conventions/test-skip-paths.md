# CI test-skip paths

A repo-declared list of paths whose changes run only the cheap legs — type check, lint/format — and skip the Build & Test matrix, coverage and browser legs. The mechanism is the existing paths-gate: the same changed-file set that decides `docs_only` also decides `test_skip`, and the CI chain gates its heavy jobs on it. A change is skipped only when **every** changed file matches; one file with tests anywhere in the diff runs the full matrix.

## Where the globs come from

Three lists on `workflow-ci.yml`, with two Actions variables alongside:

1. **`test_skip_default_paths`** — the built-in defaults, on by default: `**.md`, `*.md`, `docs/**`, `LICENSE`, `.gitignore`, `tools/**` (all of it — note that this skips your dev tooling), and `.github/**`. These are the categories that have no covering tests in a typical repo, so docs and tooling changes stop running the test matrix fleet-wide without any repo configuring anything. Setting the input **replaces the whole list**; an explicit empty string turns the defaults off, so tests then run only for the paths the repo declares itself. Do that when the repo's docs or tools content IS covered by tests.
2. **`test_skip_include_paths`** — extra globs, unioned with the defaults. The config-as-code form, set in the repo's `.github/workflows/ci.yml`. The repo's **`CLDMV_TEST_SKIP_INCLUDE_PATHS`** Actions variable is unioned in too — the self-serve form, same pattern as the `CLDMV_SKIP_*` variables, multiline list of globs, no workflow edit needed.
3. **`test_skip_exclude_paths`** — globs whose matching files ALWAYS run the tests. The repo's **`CLDMV_TEST_SKIP_EXCLUDE_PATHS`** Actions variable is unioned in as well. Use it to carve tested files out of a broad skip glob: slothlet, for example, excludes `tools/dev/inspect-api-structure.mjs`, a script under the `tools/**` default that its own tests drive.

The precedence, in order:

- An exclusion wins over everything — a file matching `test_skip_exclude_paths` (or the exclude variable) runs the tests even when a default or include glob matches it.
- Otherwise a file is skippable when it matches the defaults ∪ the include list.
- Tests are skipped only when **every** changed file is skippable; one file with tests anywhere in the diff runs the full matrix.
- A renamed file is judged by BOTH of its paths — the old and the new. A rename counts as skippable (or docs-only) only when both paths are, so `git mv src/lib/util.mjs tools/` runs the tests, and a rename out of `.github/workflows/**` trips the fixed rule on its old path.
- `.github/workflows/**` ALWAYS runs the tests. That rule is fixed in the paths gate, not a list entry — no input or variable can override it, so a change to what CI even runs is never skipped, and there is no `!` negation syntax anywhere in the lists.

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

If a change that should have been tested was skipped (say, a dev script that a test does cover), the quickest fix is to move the change out of the skipped set — touch a source file in the same commit, add the file to `test_skip_exclude_paths` / `CLDMV_TEST_SKIP_EXCLUDE_PATHS`, or temporarily set `test_skip_default_paths: ""` / adjust the globs. The skip decision is purely the changed-file list; there is no per-run override switch.
