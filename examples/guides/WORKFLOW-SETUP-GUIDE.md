# 🛠️ Workflow Setup Guide

Per-template setup reference for every example workflow under [`../individual-repo-workflows/`](../individual-repo-workflows/): what it does, what `package.json` scripts it calls, what secrets it needs, and any other prerequisites. The same five-category grouping as [`../README.md`](../README.md).

---

## Workflows at a Glance

| Category           | Workflow                                                          | File                                          | Trigger                                       | Purpose                                                                                                                       |
| ------------------ | ----------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Core CI/CD         | [CI Tests & Build](#-ci-tests--build)                             | `core-cicd/ci.yml`                            | push / fork-PR                                | Test matrix + build; PR gate. Supports [embedded private tests](#-ci-tests--build) via anonymous gitlinks (opt-in)            |
| Core CI/CD         | [Release and Publish](#-release-and-publish)                      | `core-cicd/publish.yml`                       | push to master/main                           | Publishes to NPM / GitHub Packages                                                                                            |
| Core CI/CD         | [Update Major Version Tags](#%EF%B8%8F-update-major-version-tags) | `core-cicd/update-major-version-tags.yml`     | release published                             | Maintains `vX` / `vX.Y` floating tags                                                                                         |
| Core CI/CD         | [Bundle Size](#-bundle-size)                                      | `core-cicd/bundle-size.yml`                   | PR to master/main                             | Comments size delta of the published files (standard in every v4 repo)                                                        |
| Release flow v4    | [Next Release](#-next-release-v4)                                 | `release-flow-v4/next-release.yml`            | push to `next`                                | Refreshes persistent `next → master` release PR                                                                               |
| Release flow v4    | [Hotfixes Release](#-hotfixes-release-v4)                         | `release-flow-v4/hotfixes-release.yml`        | push to `hotfixes`                            | Refreshes persistent `hotfixes → master` release PR                                                                           |
| Release flow v4    | [Next/Hotfixes Reset](#%EF%B8%8F-nexthotfixes-reset-v4)           | `release-flow-v4/next-reset.yml`              | push to `master` (release commit)             | Re-syncs integration branches after a release                                                                                 |
| Release flow v4    | [Hotfix PR Redirector](#-hotfix-pr-redirector-v4)                 | `release-flow-v4/hotfix-redirector.yml`       | PR opened                                     | Retargets `hotfix/*` / `security/*` PRs **and Dependabot security updates** onto `hotfixes`                                   |
| Release flow v4    | [PR Title Normalizer](#%EF%B8%8F-pr-title-normalizer)             | `release-flow-v4/pr-title-normalizer.yml`     | PR opened / synchronize                       | Normalizes PR titles to conventional-commit shape                                                                             |
| Release flow v4    | [v4 Bootstrap](#-v4-bootstrap)                                    | `release-flow-v4/v4-bootstrap.yml`            | manual dispatch                               | Creates `next` + `hotfixes`; configures repo for v4                                                                           |
| Release companions | [Tag Health](#-tag-health)                                        | `release-companions/tag-health.yml`           | weekly cron + dispatch                        | Validates / repairs tags                                                                                                      |
| Release companions | [Release Notifier](#-release-notifier)                            | `release-companions/release-notify.yml`       | release published                             | Notifies Discord / Slack / webhooks                                                                                           |
| Release companions | [Master Commit Audit](#%EF%B8%8F-master-commit-audit)             | `release-companions/master-commit-audit.yml`  | push to default                               | Files Issues on subject-line drift                                                                                            |
| Release companions | [Sync Release Notes](#-sync-release-notes)                        | `release-companions/sync-release-notes.yml`   | release published / changelog push / dispatch | **Standard v4 set.** Syncs release bodies from changelog files; re-publishes CI drafts                                        |
| Release companions | [Mark Implemented on Dev](#%EF%B8%8F-mark-implemented-on-dev)     | `release-companions/mark-implemented-dev.yml` | push to dev / dispatch                        | **Every v4 repo.** Labels issues resolved on `dev` as `status: implemented - dev`; never auto-triggers without a `dev` branch |
| Security           | [CodeQL](#-codeql)                                                | `security/codeql.yml`                         | push / PR / weekly cron                       | SAST via CodeQL                                                                                                               |
| Security           | [Dependency Review](#%EF%B8%8F-dependency-review)                 | `security/dependency-review.yml`              | PR                                            | Blocks PRs with high-severity new deps                                                                                        |
| Security           | [OpenSSF Scorecard](#-openssf-scorecard)                          | `security/scorecard.yml`                      | weekly + dispatch                             | Publishes OSSF Scorecard score                                                                                                |
| Security           | [CLA Bot](#%EF%B8%8F-cla-bot)                                     | `security/cla.yml`                            | PR + issue_comment                            | Per-CLA-version, org-wide signing via central ledger; org members exempt                                                      |
| Automation         | [Dependabot config](#-dependabot-config)                          | `automation/dependabot.yml`                   | (config file)                                 | Routes Dependabot PRs to `next`; security updates auto-promoted to `hotfixes`                                                 |
| Automation         | [Dependabot Auto-Merge](#-dependabot-auto-merge)                  | `automation/dependabot-auto-merge.yml`        | PR by dependabot[bot]                         | Auto-merges patch/minor bumps into the PR's target branch (`next` or `hotfixes`)                                              |
| Automation         | [Member Auto-Enable Auto-Merge](#-member-auto-enable-auto-merge)  | `automation/member-auto-merge.yml`            | PR by org member                              | Auto-enables GitHub's auto-merge flag on member PRs to `next` / `hotfixes`; does NOT approve                                  |
| Automation         | [Labeler](#%EF%B8%8F-labeler)                                     | `automation/labeler.yml`                      | pull_request_target                           | Path-based PR labels                                                                                                          |
| Automation         | [Welcome](#-welcome)                                              | `automation/welcome.yml`                      | first issue / PR                              | Welcome comments                                                                                                              |
| Automation         | [Stale](#-stale)                                                  | `automation/stale.yml`                        | daily cron                                    | Marks/closes stale PRs, and issues that wait for somebody else                                                                |
| Automation         | [Bot Commands](#-bot-commands)                                    | `automation/bot-commands.yml`                 | PR comment `@cldmv-bot <command>`             | `@cldmv-bot rebase` re-signed rebase of a PR branch onto its base tip; write-access users only                                |
| Automation         | [Header Conflicts](#-header-conflicts)                            | `automation/header-conflicts.yml`             | push to next / hotfixes, PR push + dispatch   | Merges the base into PRs whose only conflicts are `@Last modified` lines, keeping the newer stamp                             |
| Automation         | [Branch Retention](#-branch-retention)                            | `automation/branch-retention.yml`             | PR merged                                     | Prunes head branches with retention                                                                                           |
| Packaging/docs     | [Docker Publish](#-docker-publish)                                | `packaging-docs/docker-publish.yml`           | push to default + dispatch                    | Builds + pushes image to GHCR                                                                                                 |
| Packaging/docs     | [Docs Publish](#-docs-publish)                                    | `packaging-docs/docs.yml`                     | push to default (filtered)                    | Publishes docs to `gh-pages`                                                                                                  |
| Packaging/docs     | [Sync Org Labels](#%EF%B8%8F-sync-org-labels)                     | `packaging-docs/sync-org-labels.yml`          | manual / weekly cron                          | Syncs labels across org repos                                                                                                 |

---

## 🧪 Core CI/CD

### 🧪 CI Tests & Build

**File:** `core-cicd/ci.yml` &nbsp;·&nbsp; **Calls:** `workflow-ci.yml@v4`

Runs your test suite and build across a Node.js version matrix. On a push that lands on the default branch → runs coverage and pushes a Shields.io-compatible badge JSON to the `badges` branch (signed bot commit). On a pull request → injects a live coverage badge + breakdown table directly into the PR description body (no files committed).

**Required `package.json` scripts**

| Script        | When required                                                                               | Default command       |
| ------------- | ------------------------------------------------------------------------------------------- | --------------------- |
| `test`        | Always                                                                                      | `npm test`            |
| `build:ci`    | Always                                                                                      | `npm run build:ci`    |
| `ci:coverage` | When `enable_coverage_badge` / `enable_coverage_pr_comment` is `true` (both default `true`) | `npm run ci:coverage` |
| `types:check` | When `skip_type_check` is `false` (default)                                                 | `npm run types:check` |

`ci:coverage` must produce a `coverage/coverage-summary.json` (Istanbul / c8 / Vitest reporter format). Path is configurable via `coverage_summary_path`.

**Required secrets** — see [Secrets Summary](#secrets-summary). `NPM_TOKEN` for private deps; bot credentials optional but enable proper attribution; coverage-badge secrets required only when `enable_coverage_badge: true`.

**Prereqs** — A `badges` branch must exist for coverage publishing (created by `v4-bootstrap.yml`'s `branches` step; to create it by hand: `git checkout --orphan badges && git commit --allow-empty -m "init" && git push origin badges`).

**Optional: browser tests.** A browser suite (vitest browser mode, playwright) gives the same result on every Node version, so don't put it in `test_command`, where every matrix leg downloads the browser and runs it again. Set `browser_test_command` (for example `npm run test:browser`) instead: the `🌐 Browser Tests` job runs it once, on the latest LTS Node, after the dependency install and the build (`coverage_build_command`, so `src/` is still there; `skip_build: true` skips it). `browser_install_command` is optional and runs before the build, for example `npx playwright install --with-deps chromium-headless-shell`. The job is skipped on the same docs-only, master-sync and bump-commit runs as the matrix. A failure fails the reusable run, so `✅ Required PR Check` blocks the PR with no change to `ci.yml`. Leave `browser_test_command` unset (the default) and the job is skipped.

To test several browsers, list them in `browser_test_browsers` (for example `'["chromium", "firefox", "webkit"]'`). Each gets its own `🌐 Browser Tests (<browser>)` job, all in parallel, with `TEST_BROWSER` set to its name, so `browser_install_command` can be `npx playwright install --with-deps $TEST_BROWSER` and the suite can read `TEST_BROWSER` to pick its engine. The legs run on PRs and pushes alike, whether or not coverage runs. On a run with browser coverage legs (below), a browser also listed in `browser_coverage_browsers` gets no test leg, because its coverage leg runs the suite, so `browser_coverage_command` should run the same tests as `browser_test_command`.

**Optional: browser coverage.** When browser coverage should count toward the badge, don't run every browser inside `coverage_command`. List them in `browser_coverage_browsers` (for example `'["chromium", "firefox", "webkit"]'`) and set `browser_coverage_command`: each browser gets its own `🌐 Browser Coverage (<browser>)` job, with `COVERAGE_BROWSER` set to its name, which runs `browser_coverage_install_command` (optional, for example `npx playwright install --with-deps $COVERAGE_BROWSER`), the build and then the command, and uploads `browser_coverage_path` (default `coverage-browser`). The legs run only where a coverage job runs (pushes to the default branch, `next` and `hotfixes` for the badge, release PRs for the PR block), so ordinary PRs don't pay for them; use `browser_test_command` for a browser check on every PR. The coverage job waits for the legs, runs `coverage_command`, downloads each leg's folder to `./coverage-browser-<browser>/`, then runs `coverage_merge_command`, which must leave the merged result at `coverage_summary_path`. A failed leg or a failed merge marks the badge `tests failing` and fails the run. `coverage_merge_command` also works on its own, without browser legs.

Browser coverage skips itself instead of failing when there's nothing to run. The legs are skipped, and the coverage job runs exactly as it does without them (no download, no merge), when `browser_coverage_command` is empty, when `skip_browser_coverage: true` is set, or when the repo has the Actions variable `CLDMV_SKIP_BROWSER_COVERAGE` set to `1` or `true`; those are known from the inputs, so nothing extra starts and coverage doesn't wait. They are also skipped when either command names an npm script the root `package.json` doesn't have, or `coverage_merge_command` is empty (nothing would read the legs); a small `🌐 Browser Coverage Plan` job checks that first, so coverage waits only for that job. The script check only looks at a single plain command that fails outright when its script is missing: `npm run [flags] <script>`, `npm test`, `pnpm run [flags] <script>` or `pnpm test`, after a leading `env` / `NAME=value`. Anything else runs as written, so a broken command fails its leg loudly instead of turning coverage off. That covers chains, newlines, subshells and groups, `pnpm <x>`, `yarn <x>` and `yarn run <x>` (they fall back to a package binary), a command aimed at another workspace package (`-w`, `-ws`, `--filter`, `--prefix`, or an `npm_config_*` assignment), an unknown flag before the name, a name with shell expansion such as `coverage:$COVERAGE_BROWSER`, a pnpm `/regex/` selector, the names npm runs without a script (`start`, `restart`, `stop`, `env`), any `npm …` command in a yarn repo (CI runs it through yarn, which falls back to a package binary) or under a root `.npmrc` that sets `workspace`, `workspaces` or `prefix`, and a repo with no `package.json`. `browser_coverage_path` is emptied before each leg runs, so a leg that writes nothing fails. Only exactly `[]` (or empty) turns browser coverage off. Each leg times out after `browser_coverage_timeout_minutes` (default 60), since coverage waits for the legs. A skipped leg counts as passing; nothing waits on it. A `browser_coverage_browsers` value that isn't a JSON list of names fails the run, so a typo can't turn coverage off quietly.

**Optional: shard long suites.** For a suite that runs for hours, `test_shards` and `coverage_shards` (default 1, up to 64; shards × Node versions must stay within GitHub's 256-job matrix limit, and `max_parallel`, default 2, caps the test shard jobs and the coverage shard jobs each on its own, so a run can hold up to twice that many; raise it with the shard counts or the shards mostly queue, and the plan prints a notice when they will) split the work across jobs. It's off by default, and nothing changes for a repo that doesn't set them. It's built for `@cldmv/vitest-runner` 2.2.0 or later, whose `--shard=k/n` gives every shard the same sorted file list and splits it round-robin, so no file is missed or run twice. Each shard runs `test_command` (or `coverage_command`) with `--shard=k/n --blobs-dir=shard-blobs` appended, after `--` for an npm script; a command that contains `{shard}` and `{blobs_dir}` (both or neither) gets those filled in instead, which is how another runner can wire its own split. The appended flags only reach the last command of a chain, so the command (or the npm script it calls) has to end in the runner; use the placeholders otherwise. The `--` goes in when the last command of a `&&` / `||` / `;` / newline chain is a plain `npm` (past any `NAME=value` prefixes) with no `--` yet. `npx vitest-runner` gets the flags as written, but `npx --no vitest-runner` (and `--no-yes` and similar) can hand them to npm instead. For a sharded `test_command` or `coverage_command`, write `npx --no -- vitest-runner` on every package manager (the merge example below is fine without the `--`, since `merge` follows the runner's name): on a pnpm repo, a command that starts with exactly `npx --no ` or `npx --no-install ` runs the installed runner through `pnpm exec`, while other npx forms become `pnpm dlx`, which downloads the package. For a pipe, a wrapper such as `env` or `nice`, a subshell or a trailing comment, use the placeholders; a shard whose flags miss the runner writes no manifest, and its job fails saying so. Jobs that run `test_command` unsharded, such as `extra_build_os` and publish, run it as written, so placeholders only fit a repo that always shards. With `test_shards`, every Node version gets that many `🏗️ Build & Test (<node>, shard k/n)` jobs, only shard 1 builds and uploads the build artifacts, and a `🧩 Test Shards (<node>)` job collects every shard's manifest and runs `shard_check_command` (default: the repo's own `vitest-runner check shard-blobs`). That job runs whatever the shards did, and fails on a failed, cancelled or missing shard, so the Required PR Check fails with it. With `coverage_shards`, `📊 Coverage Shard (k/n)` jobs run the coverage, and the coverage job downloads their blobs into `shard-blobs/` and runs `shard_merge_command` (default: `vitest-runner merge shard-blobs`) in place of `coverage_command`. The merge refuses a missing or mismatched shard, fails on a failed one, and the thresholds, summary, coverage index, badge and PR block all come from the merged coverage. A shard never checks thresholds itself. With browser coverage legs, their output is downloaded before the merge, and `{browser_extra}` in `shard_merge_command` becomes `--extra coverage-browser-<browser>/coverage-final.json` for each leg that ran (nothing when the legs were skipped), for example `npx --no vitest-runner merge {blobs_dir} {browser_extra}` (`--no` keeps npx on the repo's installed runner; on a pnpm repo the merge runs it as `pnpm exec vitest-runner …`). That expects each leg's istanbul map at `coverage-final.json` in `browser_coverage_path`. A `shard_merge_command` with `{browser_extra}` counts as the reader of the browser legs, so they run without a `coverage_merge_command`; leave `coverage_merge_command` empty then, or the browser maps are added twice. Without `{browser_extra}`, `coverage_merge_command` runs after the merge as before. If `coverage_command` sets `--coverage.*` options on the command line, pass the same ones to `shard_merge_command`, since the shards' manifests don't record them. Every shard is a hosted job, and the org shares one runner pool, so keep the counts modest. The shard artifacts (`test-shard-*` and `coverage-shard-*`) are kept for 1 day. Once every job that reads them has passed, a `🧹 Shard Artifacts` job deletes them with the bot App token, so the App must have Actions: write (without the App secrets the job skips with a notice; with an App that lacks Actions write its token step logs an error annotation; either way the run stays green and the artifacts expire). A failed check or merge keeps them for debugging, and "Re-run failed jobs" finds them within that day; after a passed run, only "Re-run all jobs" can redo a coverage or `🧩 Test Shards` job, since a single passed job re-run finds no shards.

**Optional: build and test on other OSes.** When the build depends on the host platform (per-platform toolchains, the host `make` and `cc`), list the runner labels in `extra_build_os`, for example `'["macos-latest", "macos-15-intel"]'`. Each gets one `🍎 Build & Test (<os>)` job on the latest LTS Node that installs, runs `build_command` and then `test_command`, with no coverage, lint or Node matrix. It skips on the same runs as the matrix, and a failure blocks `✅ Required PR Check`. macOS runners are scarce (five concurrent jobs org-wide on the Free plan), so list only the OSes the build needs. The default `[]` turns it off.

**Optional: test on another OS with files built on Linux.** When the build only runs on Linux or macOS but its result has to work elsewhere too (a WebAssembly module built with `make`, say), build once and test on the other OS:

```yaml
prebuild_command: "npm run build:wasm"
prebuild_paths: |
  .cache/build
extra_test_os: '["windows-latest"]'
```

`🧱 Prebuild` (only when `extra_test_os` lists a runner too) runs `prebuild_command` once on the normal runner, with the [build cache](../../docs/conventions/build-cache.md), and hands `prebuild_paths` over. Each label in `extra_test_os` gets one `🧪 Test (<os>)` job on the latest LTS Node that installs, puts those files back and runs `extra_test_command` (empty: `test_command`), with no build, pack or upload. Without `prebuild_command` the test jobs run on their own, and `prebuild_paths` is ignored. `extra_test_timeout_minutes` (default 60) limits each prebuild and test job. They skip on the same runs as the matrix, and a failure in either job blocks `✅ Required PR Check`. The paths are literal, relative to the repo root, and may not contain symlinks. Use `extra_build_os` when the build itself has to work on the other OS, and `extra_test_os` when only the result does. A repo tested on Windows needs a `.gitattributes` with `* text=auto eol=lf`: without it Git there checks files out with CRLF, which also changes cache keys. On Windows the test command runs in `cmd.exe`: a command with more than one line fails the job (join with `&&` or set `extra_test_command`), `VAR=1 cmd` doesn't work, and single quotes aren't quotes, so an npm script is the safe way. Umbrella workspace installs don't work on Windows. The files are kept for one day: after that "Re-run failed jobs" can't get them, so re-run all jobs.

**Optional: skip the test matrix for paths with no covering tests.** Changes that touch only docs (`**.md`, `*.md`, `docs/**`), `LICENSE`, `.gitignore`, `tools/**` or `.github/` content skip the Build & Test matrix, coverage and browser legs by default and run only the cheap legs — type check (unless skipped or the repo has no Node project) and lint/format, which runs on integration-branch pushes. The `🧭 Paths Gate` decides from the changed-file list and the skip is written to the run summary. `test_skip_default_paths` holds the built-in list: set it to your own globs to replace it, or to an explicit empty string to turn the defaults off (when your docs or tools content ARE tested). Add repo-specific globs with `test_skip_include_paths`, or set the `CLDMV_TEST_SKIP_INCLUDE_PATHS` Actions variable; `test_skip_exclude_paths` (and `CLDMV_TEST_SKIP_EXCLUDE_PATHS`) names files that ALWAYS run the tests, an exclusion winning over both lists. `.github/workflows/**` always runs the tests — a fixed rule no input overrides. A change runs the full matrix unless EVERY changed file matches; patterns are paths-ignore-style globs. See [`docs/conventions/test-skip-paths.md`](../../docs/conventions/test-skip-paths.md).

**Optional: test against the built dist/.** By default the suite runs against `src/` before the build, with `NODE_ENV` and `--conditions=<test_environment>` set. `test_target: dist` opts in to the other order: the build runs first, `src/` moves to `$RUNNER_TEMP` for the test step and is restored afterwards, and the run gets `CLDMV_TEST_TARGET=dist` with no `NODE_*` env injected, so the package resolves its published conditions the way a consumer's import would. `dist_test_command` replaces `test_command` for the dist run when the suite needs a different invocation. The build cache saves before `src/` is hidden (the save reuses the restore step's key; the ordering only matters when `build_cache_paths` themselves live under `src/`), the restore runs even when the tests fail, the build output is snapshotted right after the build and restored from that snapshot after the tests, so pack stages exactly what the build produced, sharded runs and skip-build runs fall back to src mode with a warning, coverage and browser tests stay on `src/`, and satellite packages are not tested separately. Details: [`docs/conventions/dist-tests.md`](../../docs/conventions/dist-tests.md).

**Optional: embedded private tests.** `ci.yml` supports running a private test suite from a separate repo, linked via an anonymous gitlink in the parent's tree at `tests/` (or any path). Set `enable_embedded_tests: true` on the workflow call and the CI fetches the matching private repo (per the URL-mapping convention) and runs its suite alongside the parent's. Fork PRs silently skip the fetch since they have no secret access. See [`docs/conventions/embedded-tests-ci.md`](../../docs/conventions/embedded-tests-ci.md) for the URL-mapping rules, the threat model, and how it interacts with `@cldmv/git-embedded` on the developer side.

---

### 📦 Release and Publish

**File:** `core-cicd/publish.yml` &nbsp;·&nbsp; **Calls:** `workflow-publish.yml@v4`

Fires when a release PR is merged into master. Re-runs tests and build, then: creates a GitHub Release with the generated changelog, publishes to the NPM registry, publishes to GitHub Packages. Both registries are toggleable independently via `publish_to_npm` / `publish_to_github_packages`. Supports `dry_run` to validate the full pipeline without publishing. See [DRY-RUN-GUIDE.md](DRY-RUN-GUIDE.md).

**Required `package.json` scripts** — `test`, `build:ci`. Set `min_node_version: ""` (empty) for a single max-version check; provide a value (e.g. `"20"`) to opt into the test matrix.

**Required secrets** — `NPM_TOKEN` (when `publish_to_npm: true`), bot App credentials, GPG signing secrets when `use_gpg: true`.

**Prereqs** — `package.json` must have `name`, `version`, and a valid `publishConfig`. For GitHub Packages the `name` must be scoped (e.g. `@your-org/your-package`).

**Provenance (the `provenance` job)** — the template carries a second job that calls `reusable-attest.yml@v4` in the same run, after `publish-package`. The package is still published from its folder exactly as before. The publish action does it in three steps: a pack step just before (`npm pack --ignore-scripts`, 3 minute limit), the publish itself, and a match step after it. The match step asks the registry with a direct request for the version's `dist.integrity` (the per-version document first, then the package document), keeps asking for up to 6 minutes because the registry can take a while to list a new version, and compares it with the packed file. Only the per-version URL is served uncached; the package document can be up to 5 minutes old, which is why the step keeps asking. Only when they are equal is the file kept as a run artifact (`published-npm` / `published-ghp` for the core package, `published-npm-<asset>` / `published-ghp-<asset>` for a satellite; 7 days). The pack and match steps can't fail the job and the publish outputs are written before the match step starts, so a problem there only prints a warning, nothing is signed for that package and the publish is unaffected. The attest workflow signs the kept files with one attestation and attaches the result to the release `v<version>` as `<tarball>.intoto.jsonl` (`multiple.intoto.jsonl` when several tarballs are signed), so the digest in the provenance is the digest the registry serves. It runs for public repos and real publishes only, and also after a publish that partly failed, so what did publish still gets signed. A failing step doesn't fail the run: the run shows a warning and a job summary saying what is missing and why (a lost runner or a job timeout can still fail it). When signing worked but the file could not be attached to the release, the summary says the provenance is signed and stored on GitHub but its file is not on the release. The caller needs `id-token: write`, `attestations: write` and `contents: write` on the job. Check a download with `gh attestation verify <tgz> --repo <owner/repo> --signer-workflow CLDMV/.github/.github/workflows/reusable-attest.yml`. `reusable-attest.yml` has to exist at `@v4` before a caller names it. **Which proof a package gets.** npm's own proof is used when npm has one. In a repo that publishes to npm, `npm publish --provenance` makes signed provenance for the exact file npm serves; the `provenance` job finds it (each tarball is looked up on the registry by the name and version in its `package.json`) and signs nothing. A package npm lists without provenance is signed here. A version npm doesn't list is signed here when the publish run was told not to publish to npm (the template passes `publish_to_npm: ${{ needs.publish-package.outputs.npm-enabled }}`); with npm publishing on or unknown it is left out with a warning, because the publish to npm failed or is late and a re-run settles it. With npm publishing off for the run, a version npm lists with a proof but other bytes is this repo's own package, rebuilt, when its `repository` field names this repository (any of the usual spellings); then npm's proof counts and the tarball is left out. If it names another repository the tarball is signed here. With no `repository` field it can't be told, so nothing is signed and there is a warning. The release is also checked: a package whose `<tarball>.intoto.jsonl` is already on it, or whose tarball is named in an existing `multiple.intoto.jsonl`, is not signed again. A file only counts when its subject's sha256 is the tarball's (sha512 for npm's file). A file that names the package with another digest is wrong: nothing is written over it, and the warning says to replace it by hand. When two or more tarballs are not covered by an existing `multiple.intoto.jsonl`, those and the covered ones are signed together, so the new file that replaces it still names every package; with at most one uncovered, only that one is signed, into a file of its own. If npm or the release can't be asked (5xx, timeout, unreadable answer, after a few short tries) the package is left out with a warning: nothing is signed on doubt, and if that step fails or doesn't finish nothing is signed at all. A run that published no package gets a notice, not a warning. A draft release serves none of its files publicly, so the job can't see what a draft already carries and may sign a package again; publish the release before re-running. A multiple file is replaced only when the new one still names every subject of the old one (name and digest); if a package would lose its proof, nothing is signed and the warning names what would be lost. Subject names in files from the older workflow start with `./`, which is ignored when comparing. Each package is looked up once, whether npm and GitHub Packages both published it. In a repo that publishes only to GitHub Packages the job signs the tarballs. A private repo skips the job. The job is part of the template for every repo.

**`security/provenance.yml`** (`reusable-provenance.yml`, on `release: published`) attaches npm's own proof to the release: it waits until the registry lists the version, downloads the tarball and checks it against `dist.integrity`, reads the SLSA provenance, runs `gh attestation verify` on it and uploads it as `<tarball>.intoto.jsonl` without `--clobber`. A file that is already on the release is left alone, and so is a package that an existing `multiple.intoto.jsonl` already covers (its subject's digest is the tarball's); a package on npm whose `repository` is another repository is not this repo's, so it is skipped with a notice (after renaming a repo, update `repository` in `package.json`, or its next releases get no file); a file that names the package with another digest is wrong, so nothing is attached over it and the warning says to replace it by hand; a file that can't be read, or a release that can't be listed, attaches nothing for now, with a warning. It is for repos on npm, and an npm repo without this caller gets no file on the release at all: the `provenance` job leaves npm's packages to it. It works together with the `provenance` job: for a package npm has no proof for it attaches nothing (a notice, not a warning), and the job's own file is the one. When npm doesn't know the package at all the wait ends after a few tries instead of 20 minutes (a first version needs an existing package for trusted publishing; re-running the job helps if the package was created with a token just now). It suits every repo: when npm doesn't know the package at all it ends green after about a minute. When npm has the package but not this version, it waits the full 20 minutes and ends green with a warning. The caller needs only `contents: write`. A satellite's own release (`@scope/name@1.2.3`) gets that satellite's file when the satellite is listed in `extra_packages` as JSON; satellites given as globs get no file. Nothing fails the run: a missing file is a warning and a line in the job summary. Each request is retried (at least 4 tries), verifying and uploading are tried up to 4 times, every `gh` call is limited to 60 seconds, and the step stops itself by 27 minutes. `extra_packages` takes a JSON array of `{name, dir}` objects or one such object; an entry without a name gets a warning and no file.

**A release that was published but not signed.** Re-run the job that published it from the run page, within a day of the run while its build artifact still exists: "Publish to NPM" (or "Publish to GitHub Packages") for the core package, or that satellite's own "Publish <name>" job for an unsigned satellite. Re-running "Publish to NPM" also re-runs every satellite job, because they depend on it, so re-run the satellite's job alone when only it is unsigned. GitHub re-runs the jobs that depend on the one you pick, so the `provenance` job runs again too. The version is already published, so the publish step reports that and goes on; the pack and match steps then compare the folder with what the registry serves, and the kept artifact and the provenance are written again. If the folder is the one that was published, the digests are equal and the release gets its file. If a first run signed only part of the set, the re-run looks at the release first: what already has a file is left alone, and only the rest is signed (see the rule of two in the paragraph above), so a package is never named by two files.

---

### 🏷️ Update Major Version Tags

**File:** `core-cicd/update-major-version-tags.yml` &nbsp;·&nbsp; **Calls:** `workflow-update-major-version-tags.yml@v4`

After a release, creates or force-updates the floating `vX.Y` and `vX` tags pointing at the new patch tag. Optionally maintains a `VERSION_TAGS.md` file documenting all managed tags. Full details in [UPDATE-MAJOR-VERSION-TAGS-GUIDE.md](UPDATE-MAJOR-VERSION-TAGS-GUIDE.md).

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials, plus GPG signing secrets (default `use_gpg: true`).

**Prereqs** — at least one `vX.Y.Z` tag must exist — this workflow updates floating tags, it doesn't create the initial patch tag.

---

### 📊 Bundle Size

**File:** `core-cicd/bundle-size.yml` &nbsp;·&nbsp; **Calls:** `reusable-bundle-size.yml@v4`

**Standard in every v4 repo** — adopt it alongside `ci.yml` whatever the package ships (runtime library, CLI, tool, or source-only). On every PR against the default branch (in the v4 flow, the persistent release PRs), builds the package at the PR head and at the base and posts a comment with raw / gzip / brotli size deltas of the published files. Its `📊 Bundle Size` name is part of `release-merge.yml`'s `workflows:` list — keep that entry.

**Required `package.json` scripts** — whatever `build_command` runs (default `npm run build`).

**Required secrets** — none required. **Optional**: pass `BOT_APP_CLIENT_ID` / `BOT_APP_PRIVATE_KEY` to post the size-diff comment as your bot App instead of `github-actions[bot]`. Falls back to `GITHUB_TOKEN` if unset. (Fork PRs can't access org secrets, so attribution only applies to same-repo PRs there.)

**Per-repo inputs** — set both:

- `build_command` — the repo's real build.
- `dist_paths` — comma-separated globs (relative to the repo root) of the files the package publishes. Take them from `npm pack --dry-run` or `package.json` `files`. Examples: `dist/**` (build output in `dist/`), `index.mjs,src/**` or `bin/**,lib/**` (source-shipped packages). Only `*` (one path segment) and `**` (any depth) are supported; a plain path such as `index.mjs` matches that one file. If the globs match no files, the measure step emits a `::warning::` and the size table is empty — the job still passes, so check the log after the first run.

**Other inputs** — `warning_pct`, `warning_bytes`, `comment_mode`.

---

## 🔀 Release flow v4

The v4 staging-branch model. **Adopt as a set** — these workflows depend on each other. After installing, complete the cutover via [docs/migration/v3-to-v4.md](../../docs/migration/v3-to-v4.md): import the rulesets, add the bot App to bypass on `next`/`hotfixes`, retire any existing v3 per-PR release flow.

### 🚀 Next Release (v4)

**File:** `release-flow-v4/next-release.yml` &nbsp;·&nbsp; **Calls:** `create-release-pr@v4` / `update-release-pr@v4`

Fires on every push to `next` (contributor PR squash-merges land here). Resolves or creates the persistent `next → master` release PR and refreshes its version + changelog from the `master..next` range. The version bump rides as a `chore: bump version` commit on `next` and is carried through the squash on merge.

**Required `package.json` scripts** — `test`, `build:ci` (substitute stub commands like `echo '✓ no build step'` for a meta package with no build).

**Required secrets** — bot App credentials.

**Prereqs** — `next` branch exists (run `v4-bootstrap.yml` first); ruleset on `next` with bot in bypass; **edit the `package-name` + `build-command` placeholders** in this file.

---

### 🚑 Hotfixes Release (v4)

**File:** `release-flow-v4/hotfixes-release.yml` &nbsp;·&nbsp; **Calls:** `create-release-pr@v4` / `update-release-pr@v4`

Mirror of `next-release.yml` but for the `hotfixes` integration branch. Patches the current release independently of whatever is pending on `next`.

**Required `package.json` scripts** — same as `next-release.yml`.

**Required secrets** — bot App credentials.

**Prereqs** — `hotfixes` branch exists; ruleset on `hotfixes` with bot in bypass; **edit the `package-name` + `build-command` placeholders** in this file.

---

### ♻️ Next/Hotfixes Reset (v4)

**File:** `release-flow-v4/next-reset.yml` &nbsp;·&nbsp; **Calls:** `reset-branch-after-release@v4` / `merge-master-into-branch@v4`

After a release lands on master, re-syncs the integration branches. `hotfixes` is always moved onto the release commit; `next` is moved onto it on a normal release, or master-merged-into-`next` on a hotfix release (preserves in-flight feature work). Moving never drops commits: anything merged into the branch after the release PR was cut is replayed onto the release commit, and every ref update is a compare-and-swap against the tip the plan was built from. Self-healing — recreates a branch that went missing.

In CLDMV/.github itself, a `wait-for-tags` job gates the reset on the released major tag (`@vN`) rolling forward, so the sync job can't run the previous release's action code. Consumer repos skip the gate and sync immediately.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials (App must have repo `administration: write` for branch creation).

**Prereqs** — none beyond the bot bypass on `next`/`hotfixes`.

---

### 🔀 Hotfix PR Redirector (v4)

**File:** `release-flow-v4/hotfix-redirector.yml` &nbsp;·&nbsp; **Calls:** `redirect-hotfix-pr@v4`

Retargets a PR onto the `hotfixes` integration branch on `opened`, under either trigger:

- **Head branch matches `hotfix/*` or `security/*`** — the original human-driven hotfix flow.
- **Dependabot security update** — author is `dependabot[bot]` AND the PR body references a GHSA security advisory (either a `GHSA-XXXX-XXXX-XXXX` id or a `github.com/advisories/GHSA-…` URL). Dependabot's routine bumps don't reference GHSAs, so this cleanly separates security updates (→ `hotfixes`) from regular bumps (stay on `next`).

API-only (`pull_request_target` without checkout — safe). Skips pull requests from forks. Idempotent (skips PRs already on `hotfixes`). Posts a one-time explanatory comment with the relevant reason.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials.

**Prereqs** — `hotfixes` branch exists.

---

### 🏷️ PR Title Normalizer

**File:** `release-flow-v4/pr-title-normalizer.yml` &nbsp;·&nbsp; **Calls:** `normalize-pr-title@v4`

Normalizes contributor PR titles to Conventional Commits format (the release flow expects this shape). API-only via `pull_request_target` — no checkout. Skips pull requests from forks. Useful even outside v4 (backportable to v3 repos).

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials (falls back to `GITHUB_TOKEN`).

**Prereqs** — none.

---

### 🚀 v4 Bootstrap

**File:** `release-flow-v4/v4-bootstrap.yml` &nbsp;·&nbsp; **Calls:** `org-bootstrap-repo@v4`

One-shot setup, run once per repo via the Actions tab. Thin wrapper around the shared `org-bootstrap-repo` composite that applies the full v4 org baseline:

- Creates `next` + `hotfixes` from master HEAD if missing.
- Flips repo settings: `allow_auto_merge=true`, `delete_branch_on_merge=false`, `allow_squash_merge=true`, `allow_merge_commit=true`, `allow_rebase_merge=false`, `allow_update_branch=true`, `web_commit_signoff_required=false`. PR-merge dialog defaults: `merge_commit_title=PR_TITLE`, `merge_commit_message=PR_BODY`, `squash_merge_commit_title=PR_TITLE`, `squash_merge_commit_message=PR_BODY` — so whichever method the per-branch [ruleset](https://cldmv.github.io/.github/tools/ruleset-generator/) allows, the resulting commit carries the PR title + body verbatim. For release PRs (squashed to master), that puts the categorized changelog directly into the master commit message.
- Enables security toggles: Dependabot alerts + security updates, secret scanning + push protection, private vulnerability reporting.
- Replaces the four rulesets (`Protect Master/Next/Hotfixes` and `Branch Naming`) with the org canonical defaults from `data/rulesets/*.json` (or, equivalently, what the [browser ruleset generator](https://cldmv.github.io/.github/tools/ruleset-generator/) emits with default options).
- Records the repo's `branch-model` org custom property from the `branch_model` input (default `v4`; pass `dev-trunk` for a dev-trunk onboarding). See [branch-model.md](../../docs/conventions/branch-model.md).

Repos whose `branch-model` is `legacy`, `custom` or `fork` are skipped entirely, because their own flow (a fork tracks its upstream's) would break under the v4 rulesets and settings. Set the `force` input to bootstrap one anyway. `fork` itself is never a `branch_model` input choice — set it through the org property or the backfill, and only after a one-time org-admin step adds `fork` to the property's allowed values, otherwise the property write fails and the run only warns.

**Not managed — one manual UI toggle required:** Settings → General → Pull Requests → **"Auto-close issues with merged linked pull requests"** (recommended ON). GitHub doesn't expose this setting via REST, GraphQL, or `gh repo edit` ([community/community#188598](https://github.com/community/community/discussions/188598)), so the bootstrap prints it as a reminder line in the run summary's "Manual one-time toggles" section every run.

Idempotent — re-running is safe. Overwrite-with-warn policy: existing diverged values are overwritten and surfaced in the run summary so the audit trail captures what changed. Defaults `dry_run: true`.

**For onboarding many repos at once**, prefer an `org-onboarding.yml` fanout in the org's **private** org-admin repo (template: `examples/individual-repo-workflows/packaging-docs/org-onboarding.yml`) — it fans out across a list of target repos in parallel, applying the same baseline. Keep it out of public repos: the run lists every target repo by name. Repos the baseline would break (anything that isn't a code repo, starting with the CLA ledger) go in `data/onboarding-exclude.txt` in that private repo; the fanout skips them in every mode.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials (App needs `administration: write` for security toggles + ruleset import, and the organization "Custom properties" read and write permission for the `branch-model` property; without the latter the run warns and carries on).

**Key inputs** — `dry_run` (default `true`), `steps`, `code_security`, `secret_protection`, `code_scanning_config`, `branch_model` (default `v4`), `force` (default `false`), `refuse_forks` (default `false`): when `true` the action fails on a fork, or on a repo it can't read, before any phase runs; `force` and `dry_run` don't override it. The org-onboarding template sets it, so the org's tooling only runs on the org's own repos, never on forks.

**Prereqs** — master branch with at least one commit. Doesn't apply branch protection — import the rulesets by hand after running; the run summary links them.

---

## 📋 Release-flow companions

### 🏥 Tag Health

**File:** `release-companions/tag-health.yml` &nbsp;·&nbsp; **Calls:** `reusable-tag-health.yml@v4`

Weekly Sunday 04:04 UTC sweep that runs the unified tag-health pipeline: validation, bot-signature fixes, unsigned-tag fixes, orphaned-release recovery, orphaned-tag relocation, and rolling-tag maintenance. Manual dispatch supported.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials, plus GPG signing secrets (default `use_gpg: true`).

**Key inputs** — `create_documentation` (opt-in, default `false`: commit a bot-signed `VERSION_TAGS.md` to `next` — or `hotfixes` for a hotfix release — when rolling tags moved; it reaches the default branch with the following release, and the step skips with a warning when the target branch doesn't exist), `use_gpg` (default `true`).

---

### 📣 Release Notifier

**File:** `release-companions/release-notify.yml` &nbsp;·&nbsp; **Calls:** `reusable-release-notifier.yml@v4`

Fires on `release: published`. Each channel is a single secret — set the secret to enable, leave it unset to skip. Visibility is auto-detected from the repo (`private`/`internal` → PRIVATE; `public` → PUBLIC).

**Required `package.json` scripts** — none.

**Required secrets** — any of `<TYPE>_RELEASES_<VIS>_WEBHOOK` you want active:

| Secret                             | Effect                                    |
| ---------------------------------- | ----------------------------------------- |
| `DISCORD_RELEASES_PUBLIC_WEBHOOK`  | Public-repo release → Discord             |
| `DISCORD_RELEASES_PRIVATE_WEBHOOK` | Private/internal-repo release → Discord   |
| `SLACK_RELEASES_PUBLIC_WEBHOOK`    | Public-repo release → Slack               |
| `SLACK_RELEASES_PRIVATE_WEBHOOK`   | Private/internal-repo release → Slack     |
| `GENERIC_RELEASES_PUBLIC_WEBHOOK`  | Public-repo release → JSON POST           |
| `GENERIC_RELEASES_PRIVATE_WEBHOOK` | Private/internal-repo release → JSON POST |

Repo secret overrides org secret of the same name (built-in GitHub precedence). Set a repo secret to an empty string to mute that channel for this repo.

**Prereqs** — none. No config file required.

---

### 📝 Sync Release Notes

**File:** `release-companions/sync-release-notes.yml` &nbsp;·&nbsp; **Calls:** `workflow-sync-release-notes.yml@v4`

**Part of the standard v4 set — every v4 repo carries it.** It keeps the GitHub Release pages in step with the committed changelog files. For every released version (version tags, GitHub Releases and `release: vX.Y.Z` commits on the default branch) that has `docs/changelog[s]/v<major>/v<version>.md` — read at the default-branch tip (which carries later corrections and backfills), else at the release tag — it rewrites the release body from that file. The Contributors and coverage blocks are kept, the duplicated `release: vX.Y.Z - …` subject line is dropped, and accidental `@word` mentions in prose are wrapped in code spans so GitHub doesn't add those accounts to the release's Contributors.

**Triggers.** It runs on `release: published` (the publish workflow creates releases with the bot App token, so the event fires), on a push to the default branch that touches `docs/changelog/**` or `docs/changelogs/**`, and by manual dispatch. It is a companion, not a required check, so the `paths:` filter is fine here, unlike in `ci.yml`.

**What the automatic runs do.** They apply changes. They sync bodies. They create every missing version tag at its `release: vX.Y.Z` commit, bot-signed, with the changelog file as the message (kept verbatim, headings included), at most `max_new_tags` (20) per run; the rest are reported and created by the next run. They re-publish draft releases whose tag exists (drafts that CI left behind, CLDMV/.github#362). A refused tag push fails the job, naming the tag and git's error, and an unsigned tag is never created. Creating missing releases (`create_missing_releases`) stays manual: a new release fires `release: published`, so backfilling old versions would re-run notifications and provenance for each one. Dispatch defaults to `dry_run`; `normalize_all` also tidies bodies that have no changelog file. Every run is an idempotent full sweep: with nothing to change, it changes nothing and says so in the job summary. Drift that needs a decision is reported as a warning. The job fails only when a repair it attempted fails. Overlapping runs for one repo queue rather than run at the same time.

**Permissions.** The workflow `GITHUB_TOKEN` is read-only. Every write goes through the bot App token, which requests `contents: write` and `workflows: write`. The `workflows` scope is what lets it push a tag whose commit's `.github/workflows` differ from the tip; the persisted `GITHUB_TOKEN` can never hold that scope.

**Required secrets** — `CLDMV_BOT_APP_CLIENT_ID` / `CLDMV_BOT_APP_PRIVATE_KEY`; the `CLDMV_BOT_NAME` / `CLDMV_BOT_EMAIL` / `CLDMV_BOT_GPG_*` secrets so created tags are signed (without the key, tag creation is refused).

**Prereqs** — none.

---

### 📥 PR Notifier

**File:** `release-companions/pr-notify.yml` &nbsp;·&nbsp; **Calls:** `reusable-pr-notifier.yml@v4`

Fires once per `pull_request: opened` (for every PR, including release PRs opened by the release-flow workflows). Release-PR _updates_ are notified separately by the inline notifier step in `update-release-pr` — so a release PR open hits this notifier exactly once and version-bump shifts are handled by the release-PR notifier.

**Required `package.json` scripts** — none.

**Required secrets** — any of `<TYPE>_PR_<VIS>_WEBHOOK`:

| Secret                       | Effect                                    |
| ---------------------------- | ----------------------------------------- |
| `DISCORD_PR_PUBLIC_WEBHOOK`  | Public-repo PR open → Discord             |
| `DISCORD_PR_PRIVATE_WEBHOOK` | Private/internal-repo PR open → Discord   |
| `SLACK_PR_PUBLIC_WEBHOOK`    | Public-repo PR open → Slack               |
| `SLACK_PR_PRIVATE_WEBHOOK`   | Private/internal-repo PR open → Slack     |
| `GENERIC_PR_PUBLIC_WEBHOOK`  | Public-repo PR open → JSON POST           |
| `GENERIC_PR_PRIVATE_WEBHOOK` | Private/internal-repo PR open → JSON POST |

Same precedence + mute mechanics as the release notifier.

**Prereqs** — none.

---

### 🏷️ Release-PR Notifier (inline, no separate workflow)

The release-flow workflows (`next-release.yml`, `hotfixes-release.yml`) fire a release-PR notification at the end of `update-release-pr` — but **only when the target version actually changed** (initial PR open, or a version-bump shift, never the changelog-only refreshes that run on every push).

**Required secrets** — any of `<TYPE>_RELEASE_PR_<VIS>_WEBHOOK`:

| Secret                               | Effect                                                  |
| ------------------------------------ | ------------------------------------------------------- |
| `DISCORD_RELEASE_PR_PUBLIC_WEBHOOK`  | Public-repo release-PR version bump → Discord           |
| `DISCORD_RELEASE_PR_PRIVATE_WEBHOOK` | Private/internal-repo release-PR version bump → Discord |
| `SLACK_RELEASE_PR_PUBLIC_WEBHOOK`    | … → Slack                                               |
| `SLACK_RELEASE_PR_PRIVATE_WEBHOOK`   | … → Slack                                               |
| `GENERIC_RELEASE_PR_PUBLIC_WEBHOOK`  | … → JSON POST                                           |
| `GENERIC_RELEASE_PR_PRIVATE_WEBHOOK` | … → JSON POST                                           |

To opt out entirely: delete the `Notify on release-PR version bump` step in your `next-release.yml` / `hotfixes-release.yml`. Otherwise just leave the secrets unset.

---

### 🕵️ Master Commit Audit

**File:** `release-companions/master-commit-audit.yml` &nbsp;·&nbsp; **Calls:** `reusable-master-commit-audit.yml@v4`

After every push to default, validates the commit subject against the expected release-flow pattern and files a GitHub Issue if it doesn't match. Catches manual master commits and release-flow regressions. Thin caller — steps, action ref, and the canonical pattern set all live in the reusable, so nothing drifts in your copy.

**Required `package.json` scripts** — none.

**Required secrets** — none required; optionally pass `BOT_APP_CLIENT_ID` / `BOT_APP_PRIVATE_KEY` (mapped from your `CLDMV_BOT_APP_*` secrets) to file the issue as your bot App instead of `github-actions[bot]`.

**Key inputs** — `allowed_patterns` (optional override; omit to inherit the canonical default — release commits with an optional ` - <subject>` suffix and `(#N)`, `chore:` commits, and merge commits — which lives once in the `audit-commit-subject` action, so pattern fixes ship via the pinned `@v4` ref), `issue_labels` (default `type: ci,priority: high`), `issue_assignee` (optional).

---

### 🏷️ Mark Implemented on Dev

**File:** `release-companions/mark-implemented-dev.yml` &nbsp;·&nbsp; **Calls:** `reusable-mark-implemented-dev.yml@v4`

Part of the standard v4 set: every v4 repo carries it, staging repos included; it never auto-triggers on a repo with no `dev` branch, and a dispatch runs only from `dev`. After every push to `dev`, moves each open issue whose fix is in dev's unreleased commits (`Fixes`/`Closes`/`Resolves #N` keywords and `gh-broker:resolves:` markers, in the merged PR or its commits) to `status: implemented - dev` — "built, not yet on the integration branch". The commit range excludes everything already on the default branch or on `next`, so promoting `dev` → `next` never re-marks, and an issue already at `status: implemented` (or verified) is never downgraded. The issue stays open; it moves to `status: implemented` when the work is promoted and closes when the release ships. Thin caller — the job, the token mint, and the exclusion range all live in the reusable. The staging-flow equivalent on `next`/`hotfixes` ships inside `next-release.yml` / `hotfixes-release.yml`.

**Required `package.json` scripts** — none.

**Required secrets** — `CLDMV_BOT_APP_CLIENT_ID` / `CLDMV_BOT_APP_PRIVATE_KEY` (the same bot App the rest of the flow uses).

---

## 🔒 Security baseline

### 🔍 CodeQL

**File:** `security/codeql.yml` &nbsp;·&nbsp; **Calls:** `reusable-codeql.yml@v4`

CodeQL SAST. Runs on push to master/main, on PRs against master/main, and weekly Monday 14:37 UTC. SARIF results upload to the repo's Security tab.

**Required `package.json` scripts** — none.

**Required secrets** — none.

**Key inputs** — `languages` (default `javascript-typescript` — supply a CSV like `python,go`), `queries` (override to `security-extended,security-and-quality` for deeper analysis), `paths_ignore`, `config_file`, `skip_code_scanning` (skip analysis and upload an empty 0-alert SARIF that still satisfies a `code_scanning` ruleset rule — for repos with nothing to analyze or private repos without Code Security; the `CLDMV_SKIP_CODE_SCANNING` repo variable triggers the same path, and in CLDMV the bootstrap's `variables` phase sets it automatically on every private repo not opted into the `scan` list in `data/code-scanning-skips.json`).

---

### 🛡️ Dependency Review

**File:** `security/dependency-review.yml` &nbsp;·&nbsp; **Calls:** `reusable-dependency-review.yml@v4`

On every PR against master/main, diffs the dependency manifest and blocks the PR if new deps exceed the configured severity floor. Backed by the GitHub Advisory Database.

**Required `package.json` scripts** — none.

**Required secrets** — none.

**Key inputs** — `fail_on_severity` (default `moderate`; pick `low`/`moderate`/`high`/`critical`), `deny_licenses` (optional CSV blocking license types like `GPL-3.0`), `skip_dependency_review` (skip entirely with a green job — the dependency-review API needs GitHub Advanced Security on private repos; the `CLDMV_SKIP_DEPENDENCY_REVIEW` repo variable triggers the same skip, and in CLDMV the bootstrap sets it automatically on private repos not opted into `data/code-scanning-skips.json`'s `scan` list).

---

### 🏅 OpenSSF Scorecard

**File:** `security/scorecard.yml` &nbsp;·&nbsp; **Calls:** `reusable-scorecard.yml@v4`

Runs the OpenSSF Scorecard on `branch_protection_rule` events, weekly Monday 07:32 UTC, on push to default, and manually. Results publish to the public scoreboard at `securityscorecards.dev`. Thin caller — the SHA-pinned `scorecard-action` version lives in the reusable (`@v2.4.3`; there is no v3.x), so it can't drift in your copy.

**Private repos auto-skip.** Every scorecard job neutral-skips on a private repo (green run, nothing executes): scorecard-action force-disables publishing for private repos in its own code — there is no paid tier — so running would only burn paid runner minutes producing neither badge nor SARIF. Safe to carry this workflow on any repo; it costs nothing where it can't work.

**The image is checked first.** scorecard-action runs its container image by tag, so a small job compares that tag's current digest with the expected one and stops the Scorecard job if they differ or the lookup fails.

**Publish path runs on a literal `ubuntu-latest`.** OpenSSF's server verifies the static YAML of the submitting workflow and requires the scorecard job's `runs-on` to be one literal GitHub-hosted Ubuntu label, so the `runs_on` input only affects the SARIF path (`publish_results: false`), never the publish path.

**Required `package.json` scripts** — none.

**Required secrets** — none.

**Key inputs** — `publish_results` (default `true`; set `false` to skip the public OpenSSF transparency-log publish — SARIF then uploads to the Security tab instead), `sarif_category` (default `scorecard`).

**Prereqs** — caller must grant `id-token: write` for publishing (the example does).

---

### ✍️ CLA Bot

**File:** `security/cla.yml` &nbsp;·&nbsp; **Calls:** `reusable-cla.yml@v4`

On every PR, checks whether each commit author has signed the active CLA at the active version. The bot supports two scopes and resolves which applies on every run:

- **Default scope** — the consumer repo has no `CLA.md` at the root. The bot reads the org-wide CLA from the ledger at `cla-versions/v<X.Y>.md`. One signature covers every consumer repo using the default, until the major.minor version is bumped.
- **Override scope** — the consumer repo includes its own `CLA.md` with custom terms. The bot reads that text directly and parses the version from the file's header (`# … CLA — v1.0` → `v1.0`). On the **first signature** the bot bootstraps an immutable snapshot at `cla-versions/overrides/<owner>/<repo>/v<X.Y>.md`; on subsequent signatures it verifies the consumer's text still matches that snapshot. Editing the override's text without bumping the header version is detected as **drift** and rejected with a clear remediation message.

Signatures are scoped per-CLA-text-hash. Signing the default v1.0 does _not_ cover override-repo v1.0 and vice versa — the override's text is a different agreement. Override signatures live at `signatures/<platform>/overrides/<owner>/<repo>/v<X.Y>/<shard>/<id>.json`; default signatures live at `signatures/<platform>/v<X.Y>/<shard>/<id>.json`.

A contributor replies on the PR with the exact text `I have read and I agree to the CLA v<X.Y>`; the bot writes an immutable JSON signature record to the central ledger (private — `CLDMV/.cla-signatures`). Org members and configured bots are exempt.

**Pull requests from forks** don't run the `cla` job, which holds the bot secrets. The template's second job, `cla-fork`, runs on `pull_request` for them, passes no `secrets:` block, and only reads. It passes when every commit author is exempt (a login in `exempt_users`, bots included, or the PR opener with an `OWNER` or `MEMBER` association; `exempt_users` is matched against the commit author login, which GitHub resolves from the commit's author email, so a match counts only when the commits by that login are verified for that account) or has posted the required sentence in a comment on the PR, and otherwise fails with an error and a job summary that quotes the sentence and names who still has to post it. A commit whose author isn't a GitHub account counts as unsigned. It writes no comment, status or ledger entry, and it can't read the private ledger, so a returning fork contributor posts the sentence again on each PR; the `cla` job's `issue_comment` run still records it in the ledger every time. The CLA isn't a required status in the rulesets, so a red fork check is visible but doesn't block merging. Because the workflow now also triggers on `pull_request`, keep `pull_request` allowed for `cla.yml` in the org event policy (it already is in the policy described in the prerequisites).

The bot's acknowledgment comment on the PR is the contributor's receipt — it contains the `signature_id`, the scope, the CLA version, and the CLA SHA-256. Because the ledger is private, the comment is the only contributor-facing copy of the receipt.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials (`CLDMV_BOT_APP_CLIENT_ID` / `CLDMV_BOT_APP_PRIVATE_KEY`). Ledger writes are committed under the App's own identity so GitHub signs them; the reusable still accepts `TAGGER_NAME` / `TAGGER_EMAIL` from older callers but ignores them. Optional `CLDMV_CLA_BOT_APP_CLIENT_ID` / `CLDMV_CLA_BOT_APP_PRIVATE_KEY` override the general bot identity for the CLA workflow only.

**Prereqs** — the bot App must have Organization → Members: read (to detect org members for exemption; not needed with `exempt_org_members: false`), Pull requests: write, Issues: write and Statuses: write, and Contents: write on the `CLDMV/.cla-signatures` ledger repo (for signature files + override snapshots). The check asks for exactly the permissions it needs, and GitHub refuses the token when the App lacks one, so a missing permission fails the check on every PR from a branch in the same repo (fork PRs use a separate read-only check without the App). The ledger repo itself must exist and be seeded from [`examples/repo-seeds/.cla-signatures/`](../repo-seeds/.cla-signatures/). It must **not** carry the v4 code-repo rulesets (PR required, `✅ Required PR Check`, required signatures): the bot writes each signature straight to the ledger's default branch through the Contents API, and those rules reject every write. Keep the ledger out of `v4-bootstrap` and list it in the onboarding fanout's `data/onboarding-exclude.txt`. A public sample of the default CLA — what consumer repos copy from when they want to start with a local `CLA.md` override — is published at [`examples/repo-seeds/.cla-signatures/cla-versions/v1.0.md`](../repo-seeds/.cla-signatures/cla-versions/v1.0.md). This `.github` repo deliberately has no root-level `CLA.md` — if it did, the bot would pick it up as a fallback CLA source.

**Key inputs** — `cla_version` (e.g. `"1.0"` or `"1.0.0"` — used as the default-scope version; for override scope, the header in the consumer's CLA.md takes precedence). `ledger_repo` (default `CLDMV/.cla-signatures`) for orgs with a different ledger location. `public_cla_url_template` (URL pointing contributors at the public default-CLA copy in the request comment). See [`VERSIONING.md`](../repo-seeds/.cla-signatures/VERSIONING.md) in the seed for the patch/minor/major versioning policy.

---

## 🤖 Automation

### 🔧 Dependabot config

**File:** `automation/dependabot.yml` &nbsp;·&nbsp; **Lives at:** `.github/dependabot.yml` in the consumer repo

The Dependabot config tuned for v4: routine bumps target `next`, so they pool with other contributor changes and ship in the next release. Security updates land on `next` initially and are auto-promoted to `hotfixes` by the hotfix-redirector (see below). No special routing config needed in `dependabot.yml` itself.

Ships with two ecosystems enabled: `github-actions` and `npm`. Add / remove ecosystem blocks for your stack (gomod, pip, bundler, gradle, maven, cargo, docker, etc.). Adjust `directory` if manifests don't live at the repo root.

---

### 🔀 Dependabot Auto-Merge

**File:** `automation/dependabot-auto-merge.yml` &nbsp;·&nbsp; **Calls:** `reusable-dependabot-auto-merge.yml@v4`

Auto-approves and queues auto-merge for patch/minor Dependabot bumps once CI passes — into whatever branch the PR targets (`next` for routine bumps; `hotfixes` for security updates that the hotfix-redirector promoted). Major bumps are left for a human.

**Default in v4: ON (opt-out).** Delete the workflow if you'd rather review each Dependabot PR by hand. Routine bumps still pool into `next` via `dependabot.yml`; you'd just need to click the merge button on each one.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials.

**Prereqs** — **Settings → Pull Requests → "Allow auto-merge"** must be ON (enabled automatically by `release-flow-v4/v4-bootstrap.yml`). The `next` and `hotfixes` rulesets (imported from the [ruleset generator](https://cldmv.github.io/.github/tools/ruleset-generator/)) already require `✅ Required PR Check`, which GitHub treats as branch protection for the auto-merge prerequisite — no separate classic branch-protection rule needed.

**Key inputs** — `bump_types` (default `patch,minor`), `merge_method` (default `squash`), `also_for_actors` (extend to Renovate or other bots).

**Interaction with hotfix-redirector:** the redirector fires on `opened` _before_ this workflow's auto-merge takes effect. For a Dependabot security PR, the sequence is:

1. Dependabot opens PR against `next` (per the config in `dependabot.yml`).
2. `hotfix-redirector.yml` detects the GHSA reference in the body and retargets the PR `next` → `hotfixes`.
3. CI runs against `hotfixes`.
4. This auto-merge workflow approves + auto-merges into `hotfixes`.

The net effect: security updates ship via the hotfix lane without anyone clicking anything; routine bumps batch into `next` for the next release.

---

### 👥 Member Auto-Enable Auto-Merge

**File:** `automation/member-auto-merge.yml` &nbsp;·&nbsp; **Calls:** `reusable-member-auto-merge.yml@v4`

Auto-enables GitHub's "auto-merge" flag on PRs opened by org members (`author_association` ∈ MEMBER, OWNER, COLLABORATOR) against `next` or `hotfixes`, scoped to the standard branch-prefix conventions (`feat/`, `fix/`, `hotfix/`, `chore/`, `refactor/`, `docs/`, `ci/`, `perf/`, `test/`, `style/`). Removes the per-PR friction of clicking "Enable auto-merge" so the PR transitions to the merge queue as soon as the standard ruleset prerequisites (required approving review + `✅ Required PR Check`) are satisfied.

Pull requests from forks are skipped.

**Does NOT approve the PR.** The human-review gate stays intact — contrast with `dependabot-auto-merge` which bot-approves Dependabot bumps because they're mechanical. Member PRs still need a teammate's approval before the merge fires; this workflow only handles the "click the auto-merge button" step.

**Default in v4: ON (opt-out).** Delete the workflow file if your team prefers each member to flip auto-merge on per-PR by hand.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials.

**Prereqs**

- **Settings → Pull Requests → "Allow auto-merge"** must be ON (enabled by `release-flow-v4/v4-bootstrap.yml`).
- A ruleset on `next` / `hotfixes` with required status checks AND a required-approving-review count ≥ 1 (the default v4 rulesets do both). The action refuses to enable auto-merge on a branch without required checks; the ruleset's approval requirement is what keeps a human in the loop after auto-merge is enabled.

**Key inputs** — `merge_method` (default `MERGE`, matches the v4 next/hotfixes ruleset's `allowed_merge_methods: ["merge"]`), `allowed_associations` (default `MEMBER,OWNER,COLLABORATOR` — add `CONTRIBUTOR` to also cover first-time non-member contributors), `branch_prefixes` (matches `local-feature-pr.yml`'s prefix list), `target_branches` (default `next,hotfixes`).

**Why merge and not squash:** an empirical squash-test on a 1-commit PR confirmed GitHub's squash creates a brand-new commit signed by the merging actor (the bot, when fired via the App token), replacing the contributor's GPG signature and demoting the contributor to a `Co-authored-by:` trailer. The v4 design preserves contributor signatures on the integration branches via merge-commit-only — `merge_method: "MERGE"` is the consequence.

---

### 🏷️ Labeler

**File:** `automation/labeler.yml` &nbsp;·&nbsp; **Calls:** `reusable-pr-labeler.yml@v4`

Path-based PR labels. Uses the org-wide [`labeler.default.yml`](../../.github/labeler.default.yml) unless the consumer repo provides a `.github/labeler.yml` to override.

**Required `package.json` scripts** — none.

**Required secrets** — none required. **Optional**: pass `BOT_APP_CLIENT_ID` / `BOT_APP_PRIVATE_KEY` to attribute the label changes to your bot App instead of `github-actions[bot]`. Falls back to `GITHUB_TOKEN` if unset.

**Prereqs** — none. Optional `.github/labeler.yml` in the repo for per-repo path patterns.

> ⚠️ The `pull_request_target` trigger runs in the context of the base branch. The reusable does NOT check out PR code — labeling is API-only. Pull requests from forks are skipped: the job runs only when the PR's head repository is this repository.

---

### 👋 Welcome

**File:** `automation/welcome.yml` &nbsp;·&nbsp; **Calls:** `reusable-welcome.yml@v4`

Posts a friendly welcome comment to first-time contributors on their first issue and first PR. Comment content conditionally links to CONTRIBUTING / CLA / COC based on which files exist in the repo.

**Required `package.json` scripts** — none.

**Required secrets** — none required. **Optional**: pass `BOT_APP_CLIENT_ID` / `BOT_APP_PRIVATE_KEY` to post the welcome comment as your bot App instead of `github-actions[bot]`. Falls back to `GITHUB_TOKEN` if unset.

**Prereqs** — none.

The PR welcome is skipped for pull requests from forks (the job runs only when the PR's head repository is this repository); the issue welcome is unchanged.

---

### 💤 Stale

**File:** `automation/stale.yml` &nbsp;·&nbsp; **Calls:** `reusable-stale.yml@v4`

Daily 05:13 UTC sweep that marks inactive PRs, and inactive issues waiting for somebody else, as stale and closes them after additional inactivity. A quiet PR gets `stale` at 30 days and `stale: closing` as well 30 days later, and is closed once the closing mark has been on for 7 days; one already quiet for 60 days gets both at once. A `stale` label set by somebody else gets the closing mark 60 days after it was set; on an issue, a `stale` set by hand closes it `days_before_issue_close` days later, without a notice. Activity takes the marks off and starts the count again. An issue has the one mark, `stale`. Reasonable defaults; first-run on a backlog should use `dry_run: true` to preview.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials.

**Key inputs** — `dry_run` (preview mode for first run on a backlog), `only_issue_labels` (default `status: needs information,status: can't reproduce`; empty sweeps every issue), `days_before_issue_stale` (default `60`), `days_before_issue_close` (default `14`), `days_before_pr_stale` (default `30`), `days_before_pr_closing` (default `60`), `days_before_pr_close` (default `7`, counted from the closing mark), `closing_pr_label` (default `stale: closing`, must differ from `stale_pr_label`).

**Kept open** — every issue without one of the `only_issue_labels`, however old it is. Also, waiting or not, any issue or PR with an assignee, a milestone, or one of the labels `pinned` and `status: blocked`; for issues also `status: confirmed`, `status: in progress`, `release: deferred`, `security`, `help wanted` and `good first issue`; for PRs also `work-in-progress`, `dependencies` and `type: dependencies`. Any one of these is enough. Setting `exempt_issue_labels` or `exempt_pr_labels` replaces that default list. A release PR (this repo's `next` or `hotfixes` into its default branch) is never marked or closed, whatever its labels, and loses any mark it has.

---

### 🤖 Bot Commands

**File:** `automation/bot-commands.yml` &nbsp;·&nbsp; **Calls:** `workflow-bot-commands.yml@v4`

Runs `@cldmv-bot <command>` PR comments as the bot. The first command, `@cldmv-bot rebase`, rebases the PR's branch onto the current tip of its base (`next` / `hotfixes`), keeping only the branch's own commits, re-signs them with the bot key and pushes with `--force-with-lease`; the bot replies on the PR and reacts to the comment. Only users with write access act; fork PRs, `next` / `hotfixes` / `master` / `main` heads and PRs into `master` / `main` are skipped. `issue_comment` workflows run from the default branch's copy of the file, so the command works once the caller reaches `master` through the release PR. Commands, arguments and guard rails: [docs/conventions/bot-commands.md](../../docs/conventions/bot-commands.md).

**Required `package.json` scripts** — none.

**Required secrets** — `CLDMV_BOT_APP_CLIENT_ID` / `CLDMV_BOT_APP_PRIVATE_KEY`, and the `CLDMV_BOT_NAME` / `CLDMV_BOT_EMAIL` / `CLDMV_BOT_GPG_*` secrets (a rebase is refused without the signing key).

---

### 🧷 Header Conflicts

**File:** `automation/header-conflicts.yml` &nbsp;·&nbsp; **Calls:** `workflow-header-conflicts.yml@v4`

After a merge into `next` or `hotfixes`, checks every open PR into that branch. When the only conflicts are fix-headers `@Last modified time` / `@Last modified by` lines, it merges the base into the PR's branch, keeps the newer stamp, and publishes the merge commit through the Git Data API (signed by GitHub for the bot App, fast-forward only). Any other conflict gets one comment. Drafts, fork PRs, `dependabot/*` and `copilot/*` branches, and branches cut before the base's last release are skipped. A push to a PR checks just that PR. The bot's merge dismisses existing approvals; with the optional `CLDMV_APPROVER_CLIENT_ID` / `CLDMV_APPROVER_PRIVATE_KEY` secrets, a human approval on exactly the pre-merge head is restored, and without them that step alone is skipped. Details: [docs/conventions/header-conflicts.md](../../docs/conventions/header-conflicts.md).

**Required `package.json` scripts** — none.

**Required secrets** — `CLDMV_BOT_APP_CLIENT_ID` / `CLDMV_BOT_APP_PRIVATE_KEY`.

---

### 🌿 Branch Retention

**File:** `automation/branch-retention.yml` &nbsp;·&nbsp; **Calls:** `reusable-branch-retention.yml@v4`

On every PR merge to default, deletes most head branches immediately and keeps the last N of `release/*` (default 5) and `hotfix/*` (default 3). `master`, `main`, `badges`, `gh-pages` are always exempt. Backs the branch naming convention in [`docs/conventions/branch-naming.md`](../../docs/conventions/branch-naming.md).

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials.

**Prereqs** — none.

---

## 📦 Packaging / docs

### 🐳 Docker Publish

**File:** `packaging-docs/docker-publish.yml` &nbsp;·&nbsp; **Calls:** `workflow-docker-publish.yml@v4`

Builds and pushes a Docker image to GHCR on every push to default (and manual dispatch). Runs an optional pre-publish command (default `npm test`), tags with the version from `package.json`, and also pushes a `latest` tag.

**Required `package.json` scripts** — `test` when `pre_publish_command` is `npm test` (default); `pre_publish_command` is freeform — set to `""` to skip.

**Required secrets** — bot App credentials.

**Prereqs** — `Dockerfile` at repo root (path configurable via `dockerfile`). `package.json` must have a `name` field — image name is derived from it. The bot App needs `packages: write` permission.

**Key inputs** — `image_namespace` (default `cldmv`), `pre_publish_command`, `dockerfile` path.

**Signed provenance.** The template has a second job, `provenance`, that runs after the publish job and calls `reusable-attest-image.yml@v4` with the publish job's `image` and `digest` outputs. It signs the pushed image with `actions/attest`. It needs `id-token: write` and `attestations: write` on that job (the publish job needs neither) and no registry login. The signature is stored on GitHub, so the image, its tags and the registry are not touched. The job runs only in public repos, since the signature goes into the public transparency log. Private repos skip it. It is best effort: if signing fails, the run stays green and shows a warning and a job summary saying the image is unsigned. Check an image with `gh attestation verify oci://<image>@<digest> --repo <owner/repo> --signer-workflow CLDMV/.github/.github/workflows/reusable-attest-image.yml`. The job summary has the exact command. For a private package, log in to the registry first (for example `docker login ghcr.io`), since the check reads the image from it.

**Optional pre-push vulnerability gate.** Set `enable_container_scan: true` to run Trivy against the image _before_ it's pushed. The workflow builds the image once into an OCI layout directory (`outputs: type=oci,tar=false`, with a buildx builder set up for it), scans that directory with Trivy, optionally uploads SARIF to the GitHub Security tab, and only pushes when the scan exits 0. The same directory is then shipped to the registry by [`crane push`](https://github.com/google/go-containerregistry/tree/main/cmd/crane) (a fixed crane release, checked against its sha256), so what is pushed is what was scanned. A multi-platform index is pushed whole, with every platform. The first tag is pushed and the other tags are added to the same digest with `crane tag`. Trivy reads only the first image of a layout and ignores a platform setting for one, so each image in the index gets its own one-entry layout (sharing the real layout's blobs) and is scanned from that, one scan per image with its own SARIF upload (with the platform added to the category, e.g. `trivy-linux-arm64`; one image keeps `scan_sarif_category` as is). After each scan the job checks an image ID (the config digest) against the image that scan was meant for, and fails if it differs. With `scan_sarif_upload` on, the ID comes from that scan's SARIF file. With it off, the scan prints a table, so the job runs Trivy a second time on the same directory, reading metadata only (no scanners), and takes the ID from that run. The table itself isn't checked. A SARIF file is uploaded only when its check passed, including when the scan failed on findings. The job fails before any scan or push if the index has more than 4 images, an image with no platform or an unknown media type, or two images for one platform. Attestation manifests (annotated as `attestation-manifest`, with platform `unknown/unknown`) are not scanned; they are pushed with the index. An annotated entry with a real platform is scanned. An `unknown/unknown` entry without the annotation fails the job. The `digest` output is the digest of the pushed image or index, same as with the scan off. Labels are kept. Provenance and SBOM settings aren't set on either path, so each uses the build action's default for its export, and whatever the build writes into the layout is pushed with it. Knobs: `scan_severity` (default `CRITICAL,HIGH`), `scan_fail_on_severity` (default `true` — set `false` for report-only), `scan_ignore_unfixed` (default `true`), `scan_sarif_upload` (default `true`), `scan_sarif_category` (default `trivy`).

---

### 📚 Docs Publish

**File:** `packaging-docs/docs.yml` &nbsp;·&nbsp; **Calls:** `reusable-docs-publish.yml@v4`

On pushes to default touching `docs/`, source, or markdown files, builds docs and publishes them to GitHub Pages. `deploy_mode` picks how:

- `branch` (default) pushes the output to the `gh-pages` branch as a signed bot commit. Pages source: "Deploy from a branch".
- `pages` uploads the output with `actions/upload-pages-artifact` and deploys it with `actions/deploy-pages`. Pages source: "GitHub Actions". No bot secrets or `gh-pages` branch; the calling job grants `contents: read`, `pages: write` and `id-token: write`, and the build command gets the site's base path in `PAGES_BASE_PATH`. `cname`, `target_branch`, `include_nojekyll` and `commit_message` don't apply; set a custom domain in Settings → Pages.

**Required `package.json` scripts** — `docs:build` (default `npm run docs:build`; configurable via `build_command`).

**Required secrets** — `branch` mode: bot App credentials, plus `CLDMV_BOT_NAME` / `CLDMV_BOT_EMAIL` for signed commits. `pages` mode: none.

**Prereqs** — `branch` mode: the `gh-pages` branch must exist (orphan: `git checkout --orphan gh-pages && git commit --allow-empty -m "init" && git push origin gh-pages`). Build output must land at `output_dir` (default `docs/dist`).

**Key inputs** — `deploy_mode`, `build_command`, `output_dir`, `cname` (`branch` mode custom domain — sets the `CNAME` file).

---

### 🏷️ Sync Org Labels

**File:** `packaging-docs/sync-org-labels.yml` &nbsp;·&nbsp; **Calls:** `workflow-sync-org-labels.yml@v4`

Reads `data/github-labels.json` from the public org repo and applies the catalog to every CLDMV repo. Weekly Monday 06:00 UTC + manual dispatch with `dry_run` support.

**Key inputs** — `repos`, `dry_run`, `debug`, `skip_forks` (default `false`): when `true` a full-org sweep skips forks and lists them under "Forks skipped" in the run summary, and an explicit `repos` list that names a fork fails before any repo is changed. The template sets it.

> Place this template in a **PRIVATE** repo (e.g. `CLDMV/org-config`). The reusable workflow lives in this public repo, but execution should happen in a private repo so the run logs — including repo names — stay out of the public Actions stream.

**Required `package.json` scripts** — none.

**Required secrets** — bot App credentials (must have org-wide repo:write).

**Prereqs** — Org admin only — most repos don't need this. Run `dry_run: true` first to verify the planned changes.

**Key inputs** — `dry_run` (preview without applying), `debug`.

---

## 🗂️ Config-only and infra repos (no Node project)

Some v4 repos have no Node code at all: k3s manifests, shell scripts, org config. They still take the full workflow set (the rulesets need `✅ Required PR Check`, and the release flow still cuts tags and GitHub Releases), but there is nothing to install, build or test. Set `node_project: false` on each caller that would otherwise run the Node chain:

- **`ci.yml`** — `node_project: false` in the `with:` block. The test matrix, type check, lint/format, coverage and CI summary jobs don't run, and the reusable's `no_node` output tells `required-check` to post a passing `✅ Required PR Check` with its own "No Node project" message. The release PR (`next` → `master`) still gets its required check this way. Drop any `paths_ignore: "**"` or empty lint/format commands you used to fake this. A `ci.yml` copied before v4.38.0 works with just the input added: the reusable still reports success, so the older `required-check` passes as "Reusable CI passed". Refreshing it from the template only swaps in the "No Node project" message.
- **`bundle-size.yml`** — `node_project: false`. The head/base builds and the compare are skipped and the run passes with a one-line summary, so `📊 Bundle Size` stays in `release-merge.yml`'s `workflows:` list unchanged.
- **`next-release.yml`** and **`hotfixes-release.yml`** — `node_project: false`. The release PR is still opened and refreshed with the version bump and changelog; only the build step is skipped (`build_command` is ignored).
- **`publish.yml`** — `node_project: false`, `publish_to_npm: false` and `release_source_only: true`. Build-and-test is skipped, nothing goes to a registry, and publish still creates the tag and the source-only GitHub Release. Turn off `publish_to_github_packages` too.

The repo still needs a `package.json` carrying `name` and `version`, because the release flow reads and bumps the version there. A metadata-only one (no scripts, no dependencies, no lockfile) is enough. The install step recognizes it and skips the install. Every input defaults to `true`, so existing callers don't change.

**Python repos.** A repo whose code is Python sets `node_project: false` the same way and adds `python_test_command` to `ci.yml`, e.g. `python_test_command: "python3 -m unittest discover -s tests"`. A `🐍 Python Tests` job then runs it once on Linux, and `✅ Required PR Check` reports its result instead of passing with the "No Node project" message. Pin the interpreter with `python_version` (default `3.x`, the newest stable release) and set `python_install_command` if the tests need packages. Docs-only changes and master syncs skip the job. An existing `ci.yml` only needs the inputs added.

---

## Secrets Summary

The table below maps each template to the org/repo secrets it actually references. The bot App credentials (`CLDMV_BOT_APP_CLIENT_ID` / `CLDMV_BOT_APP_PRIVATE_KEY`) are mapped to `BOT_APP_CLIENT_ID` / `BOT_APP_PRIVATE_KEY` inside the reusable via `secrets:` inheritance — the consumer always references the `CLDMV_*` name in their workflow's `secrets:` block.

| Org secret name                 | ci  | release | publish | sync-rel-prs | tag-health | docker | cla | docs | dependabot | stale | branch-ret. | sync-labels |
| ------------------------------- | :-: | :-----: | :-----: | :----------: | :--------: | :----: | :-: | :--: | :--------: | :---: | :---------: | :---------: |
| `CLDMV_BOT_APP_CLIENT_ID`       |  ✓  |    ✓    |    ✓    |      ✓       |     ✓      |   ✓    |  ✓  |  ✓   |     ✓      |   ✓   |      ✓      |      ✓      |
| `CLDMV_BOT_APP_PRIVATE_KEY`     |  ✓  |    ✓    |    ✓    |      ✓       |     ✓      |   ✓    |  ✓  |  ✓   |     ✓      |   ✓   |      ✓      |      ✓      |
| `CLDMV_CLA_BOT_APP_CLIENT_ID`   |  —  |    —    |    —    |      —       |     —      |   —    | ✓⁴  |  —   |     —      |   —   |      —      |      —      |
| `CLDMV_CLA_BOT_APP_PRIVATE_KEY` |  —  |    —    |    —    |      —       |     —      |   —    | ✓⁴  |  —   |     —      |   —   |      —      |      —      |
| `CLDMV_BOT_NAME`                | ✓¹  |   ✓²    |   ✓²    |      —       |     ✓      |   —    |  ✓  |  ✓   |     —      |   —   |      —      |      —      |
| `CLDMV_BOT_EMAIL`               | ✓¹  |   ✓²    |   ✓²    |      —       |     ✓      |   —    |  ✓  |  ✓   |     —      |   —   |      —      |      —      |
| `CLDMV_BOT_GPG_PRIVATE_KEY`     | ✓¹  |   ✓²    |   ✓²    |      —       |     ✓      |   —    |  —  |  —   |     —      |   —   |      —      |      —      |
| `CLDMV_BOT_GPG_PASSPHRASE`      | ✓¹  |   ✓²    |   ✓²    |      —       |     ✓      |   —    |  —  |  —   |     —      |   —   |      —      |      —      |
| `NPM_TOKEN`                     | ✓³  |   ✓³    |    ✓    |      —       |     —      |   —    |  —  |  —   |     —      |   —   |      —      |      —      |

¹ Required when `enable_coverage_badge: true` (the default — uncheck to skip)
² Required when `use_gpg: true`
³ Required when installing private deps from npm
⁴ Optional CLA-only override; falls back to `CLDMV_BOT_APP_*` when unset. Set both halves together or both unset.

Templates not in this table (`codeql.yml`, `dependency-review.yml`, `scorecard.yml`, `labeler.yml`, `welcome.yml`, `bundle-size.yml`, `master-commit-audit.yml`, `release-notify.yml`) need no secrets beyond the automatic `GITHUB_TOKEN`.

**Optional bot-attribution secrets:** `labeler.yml`, `welcome.yml`, `bundle-size.yml`, and the coverage-PR-comment leg of `ci.yml` accept `CLDMV_BOT_APP_CLIENT_ID` / `CLDMV_BOT_APP_PRIVATE_KEY` to attribute their PR mutations (labels, comments, PR-body edits) to your bot App instead of `github-actions[bot]`. Falls back to `GITHUB_TOKEN` if unset, so they work without these secrets — just with different attribution.

`release-notify.yml` additionally references per-channel webhook secrets you define yourself (e.g. `DISCORD_<REPO>_WEBHOOK`).

---

## Common prerequisites

These come up across multiple workflows — set them once per repo:

- **Rulesets** — import `master` / `next` / `hotfixes` from the [ruleset generator](https://cldmv.github.io/.github/tools/ruleset-generator/) (or copy from this repo's [`data/rulesets/`](https://github.com/CLDMV/.github/tree/master/data/rulesets)). All three already require `✅ Required PR Check` from `ci.yml`; no separate classic branch-protection rule is needed.
- **Actions event policy for `pull_request_target`** — for **public repositories** running the shared callers (`cla.yml`, `dependabot-recreate.yml`, `hotfix-redirector.yml`, `labeler.yml`, `member-auto-merge.yml`, `pr-title-normalizer.yml`, `welcome.yml`). GitHub's default event policy blocks the `pull_request_target` event in public repositories (see [Securely using `pull_request_target`](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target)). Configure an **org Actions event policy** that covers these workflow files and allows `pull_request_target`, `issue_comment`, `issues` and `pull_request`; `v4-bootstrap.yml` warns when no active policy covers the repo. Details and the REST shape: [docs/migration/actions-event-policies.md](../migration/actions-event-policies.md).
- **Settings → Actions → "Require approval for outside collaborators"** to control fork-PR runs.
- **Settings → Pull Requests → "Allow auto-merge"** if adopting `dependabot-auto-merge.yml` (auto-enabled by `v4-bootstrap.yml`).
- **`.github/dependabot.yml`** at repo root — required by Dependabot itself. Copy from [`examples/individual-repo-workflows/automation/dependabot.yml`](../individual-repo-workflows/automation/dependabot.yml); customize ecosystems for your stack.
- **`badges` branch** (orphan) — required by `ci.yml` coverage publishing. `v4-bootstrap.yml` creates it in its `branches` step (opt out with `create_badges_branch: false`).
- **`gh-pages` branch** (orphan, empty initial commit) — required by `docs.yml`.
- **`CLA.md`** at repo root — **optional**, and **only** if you want the override scope (a CLA different from the org-wide default; see [CLA Bot](#%EF%B8%8F-cla-bot)). Most consumers should leave this out; the bot uses the default CLA from the ledger. If you do override, copy from the public sample at [`examples/repo-seeds/.cla-signatures/cla-versions/v1.0.md`](../repo-seeds/.cla-signatures/cla-versions/v1.0.md) and edit. The `cla_path:` input changes where the bot looks for the override.
- **`CLDMV/.cla-signatures`** repository (private) seeded from [`examples/repo-seeds/.cla-signatures/`](../repo-seeds/.cla-signatures/) — required by `cla.yml`. Each consumer repo doesn't need its own ledger; one ledger covers the whole org.
- **`Dockerfile`** at repo root — required by `docker-publish.yml`.
- **Bot App permissions** — Contents: write, Pull-requests: write, Issues: write, Statuses: write (for the CLA check), Packages: write (for Docker), Actions: write (to delete shard artifacts, and to read a private repo's workflow runs before a release merge), Org → Members: read (for CLA), plus Contents: write on `CLDMV/.cla-signatures` specifically (for CLA signature recording).
