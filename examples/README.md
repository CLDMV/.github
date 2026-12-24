# Examples 📋

Example workflow configurations for consuming the CLDMV org-level workflows. Copy the templates you need from [`individual-repo-workflows/`](individual-repo-workflows/) into your repo's `.github/workflows/` directory.

## 📖 Guides

- **🤖 [guides/AGENT-SCAFFOLDING.md](guides/AGENT-SCAFFOLDING.md)** — drop this in a new consumer repo and point an AI agent at it to scaffold the whole workflow set end-to-end. Self-contained: discovery questions, decision tree, copy/customize steps, validation, and the manual-steps checklist you can't do from the CLI.
- **[guides/WORKFLOW-SETUP-GUIDE.md](guides/WORKFLOW-SETUP-GUIDE.md)** — what each workflow does, which `package.json` scripts it requires, which secrets it needs, prerequisites. Start here when adding a workflow to a new repo by hand.
- **[guides/DRY-RUN-GUIDE.md](guides/DRY-RUN-GUIDE.md)** — how to use dry-run mode on release and publish pipelines without making real changes.
- **[guides/UPDATE-MAJOR-VERSION-TAGS-GUIDE.md](guides/UPDATE-MAJOR-VERSION-TAGS-GUIDE.md)** — how the floating `vX` / `vX.Y` rolling tags are maintained.
- **[readme/README.template.md](readme/README.template.md)** — skeleton for a package README (badges, What's New, install, docs); format rules in [../docs/conventions/readme-format.md](../docs/conventions/readme-format.md).
- **[../docs/conventions/embedded-tests-ci.md](../docs/conventions/embedded-tests-ci.md)** — opt-in feature on `ci.yml` to fetch a private test repo via anonymous gitlinks and run its suite alongside the public parent. For repos that ship public code but keep their full test suite (or vendored / license-restricted assets) in a separate private repo.
- **[../docs/migration/v2-to-v3.md](../docs/migration/v2-to-v3.md)** — migration guide for consumers updating from v2 to v3.

## Template Catalog

Templates live in [`individual-repo-workflows/`](individual-repo-workflows/), grouped by purpose into six subfolders. Each one references the matching org workflow via `@v4`. Copy what you need; you don't need to adopt all of them — except `release-flow-v4/`, which is adopted as a set, and the standard `core-cicd/` and `release-companions/` files every v4 repo carries.

### 🧪 [`core-cicd/`](individual-repo-workflows/core-cicd/) — Core CI/CD

Every v4 repo carries `ci.yml`, `publish.yml`, `update-major-version-tags.yml`, and `bundle-size.yml`.

| Template                        | Triggers               | Calls                                    | What it does                                                                                                                                       |
| ------------------------------- | ---------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`                        | push, fork-PR          | `workflow-ci.yml`                        | Build + test matrix; PR gate via status check on SHA                                                                                               |
| `publish.yml`                   | push to default branch | `workflow-publish.yml`                   | Publishes to NPM + GitHub Packages, creates GitHub release                                                                                         |
| `update-major-version-tags.yml` | `release: published`   | `workflow-update-major-version-tags.yml` | Maintains rolling `vX` / `vX.Y` tags                                                                                                               |
| `bundle-size.yml`               | PR to master/main      | `reusable-bundle-size.yml`               | Comments raw / gzip / brotli size delta of the published files. Set `build_command` + `dist_paths` (from `npm pack --dry-run` or `files`) per repo |

### 🔀 [`release-flow-v4/`](individual-repo-workflows/release-flow-v4/) — v4 staging-branch release flow (recommended)

The v4 release model: contributors merge into `next` (features) or `hotfixes` (urgent); a persistent `next → master` PR (and `hotfixes → master`) batches everything into a single release; `master` stays a clean, release-only history. Adopt the **whole set together** — these workflows depend on each other.

| Template                  | Triggers                                    | What it does                                                                                                                                                                                                                                                                                                                                |
| ------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `next-release.yml`        | push to `next`                              | Refreshes the persistent `next → master` release PR (version + changelog) from the `master..next` range.                                                                                                                                                                                                                                    |
| `hotfixes-release.yml`    | push to `hotfixes`                          | Same, for the `hotfixes → master` lane (independent patch versioning).                                                                                                                                                                                                                                                                      |
| `next-reset.yml`          | push to `master` (release commit)           | After a release, moves `next` / `hotfixes` onto the release commit, carrying forward anything merged after the release PR was cut (compare-and-swap ref updates, never a blind force); merges master into `next` after a hotfix release.                                                                                                    |
| `feature-pr.yml`          | push to `feat/*`, `fix/*`, `hotfix/*`, etc. | Auto-opens (and refreshes on every push) a PR from a code-side branch to `next` (or `hotfixes` for `hotfix/*`). Body is the standard categorized changelog. Branch patterns are `# CUSTOMIZE:` markers in the file — trim to your repo's conventions. See [branch-naming.md](../../docs/conventions/branch-naming.md) for the full mapping. |
| `hotfix-redirector.yml`   | PR opened                                   | Auto-retargets `hotfix/*` / `security/*` PRs **and Dependabot security-advisory PRs** onto the `hotfixes` lane.                                                                                                                                                                                                                             |
| `pr-title-normalizer.yml` | PR opened / synchronize                     | Normalizes PR titles to the conventional-commit shape the release flow expects.                                                                                                                                                                                                                                                             |
| `v4-bootstrap.yml`        | manual dispatch (one-time)                  | Creates `next` + `hotfixes` + the orphan `badges` branch, enables auto-merge, disables auto-delete-head-branches. Run once per repo with `dry_run: true` first.                                                                                                                                                                             |

After installing these, complete the cutover via the [v3→v4 migration guide](../docs/migration/v3-to-v4.md) — rulesets, bot bypass, retire any existing v3 per-PR release flow.

### 📋 [`release-companions/`](individual-repo-workflows/release-companions/) — Release-flow companions

Every v4 repo carries `tag-health.yml`, `master-commit-audit.yml`, `sync-release-notes.yml`, and `mark-implemented-dev.yml` (standard set, not optional). `release-notify.yml` and `pr-notify.yml` are opt-in.

| Template                   | Triggers                                                                        | What it does                                                                                                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tag-health.yml`           | weekly Sunday cron + dispatch                                                   | Validates tags, fixes bot-signature drift, recreates orphaned tags.                                                                                                                                                                                             |
| `release-notify.yml`       | `release: published`                                                            | Posts to configured Discord/Slack/generic webhook channels.                                                                                                                                                                                                     |
| `master-commit-audit.yml`  | push to default                                                                 | Files a GitHub Issue if a master commit doesn't match the expected release-flow subject pattern.                                                                                                                                                                |
| `sync-release-notes.yml`   | `release: published`, push to default touching `docs/changelog[s]/**`, dispatch | **Standard.** Rewrites release bodies from `docs/changelog[s]/v<major>/v<version>.md` creates missing version tags at their release commits (bot-signed, ≤20 per run) and re-publishes CI-drafted releases; missing releases are created via a dispatch switch. |
| `mark-implemented-dev.yml` | push to `dev`, dispatch                                                         | **Standard.** Moves each open issue whose fix is in dev's unreleased commits to `status: implemented - dev`; never auto-triggers on a repo with no `dev` branch, and a dispatch runs only from `dev`.                                                           |

### 🔒 [`security/`](individual-repo-workflows/security/) — Security baseline (recommended for OSS repos)

| Template                | Triggers                        | What it does                                                                                                                                                                                                                                                                                           |
| ----------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `codeql.yml`            | push, PR, weekly cron           | CodeQL SAST.                                                                                                                                                                                                                                                                                           |
| `dependency-review.yml` | PR                              | Flags new deps with known CVEs at PR-time.                                                                                                                                                                                                                                                             |
| `scorecard.yml`         | weekly + branch_protection_rule | OpenSSF Scorecard, publishes to public scoreboard.                                                                                                                                                                                                                                                     |
| `cla.yml`               | PR + issue_comment              | Per-CLA-version signing via central ledger (`CLDMV/.cla-signatures`), with per-repo override support. Default scope (no consumer `CLA.md`) covers every CLDMV repo using the default until the next bump; override scope (consumer has root `CLA.md`) is scoped to that repo only. Org members exempt. |

### 🤖 [`automation/`](individual-repo-workflows/automation/) — Automation

| Template                    | Triggers                                        | What it does                                                                                                                                                                                                                     |
| --------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dependabot.yml`            | (config file at `.github/dependabot.yml`)       | Routes Dependabot PRs to `next` (with `hotfix-redirector.yml` auto-promoting security updates to `hotfixes`).                                                                                                                    |
| `dependabot-auto-merge.yml` | PR by dependabot[bot]                           | Auto-approves + queues auto-merge for patch/minor bumps after CI, into the PR's target (`next` or `hotfixes`).                                                                                                                   |
| `member-auto-merge.yml`     | PR by org member                                | Auto-enables GitHub's auto-merge flag on member PRs to `next` / `hotfixes` (does NOT approve — keeps the human-review gate).                                                                                                     |
| `labeler.yml`               | pull_request_target                             | Path-based PR labels (uses [labeler.default.yml](../.github/labeler.default.yml) unless overridden by `.github/labeler.yml`).                                                                                                    |
| `welcome.yml`               | first issue / PR                                | Friendly welcome with conditional links to CONTRIBUTING / CLA / COC.                                                                                                                                                             |
| `stale.yml`                 | daily cron                                      | Marks/closes inactive issues + PRs. Defaults: 60+14 days issues, 30+7 days PRs.                                                                                                                                                  |
| `bot-commands.yml`          | PR comment `@cldmv-bot <command>`               | Runs bot commands on a PR for write-access users; first command `rebase` (re-signed `--force-with-lease` rebase onto the base tip). See [bot-commands](../docs/conventions/bot-commands.md).                                     |
| `header-conflicts.yml`      | push to `next` / `hotfixes`, PR push + dispatch | Resolves PR conflicts that are only fix-headers `@Last modified` lines by merging the base in and keeping the newer stamp; any other conflict gets one comment. See [header-conflicts](../docs/conventions/header-conflicts.md). |
| `branch-retention.yml`      | PR merged                                       | Prunes most head branches; keeps last N of `release/*` and `hotfix/*`.                                                                                                                                                           |

### 📦 [`packaging-docs/`](individual-repo-workflows/packaging-docs/) — Packaging / docs (opt-in)

| Template              | Triggers                         | What it does                                                                                                                                                                                                                                                         |
| --------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker-publish.yml`  | push to default + dispatch       | Build + push image to GHCR. A second job signs its provenance in public repos (private repos skip it); check it with `gh attestation verify oci://<image>@<digest> --repo <owner/repo> --signer-workflow CLDMV/.github/.github/workflows/reusable-attest-image.yml`. |
| `docs.yml`            | push to default (paths-filtered) | Builds docs and publishes to `gh-pages`.                                                                                                                                                                                                                             |
| `sync-org-labels.yml` | manual / cron                    | Syncs `data/github-labels.json` across all repos in the org. (Org-admin repo only — most repos don't need this.)                                                                                                                                                     |
| `org-onboarding.yml`  | manual                           | Applies the v4 baseline (`org-bootstrap-repo`) to many repos in parallel. (Private org-admin repo only — its job names list every target repo.)                                                                                                                      |

## How to use

1. Copy the template(s) you want into your repo's `.github/workflows/` directory. The category subfolders are organizational only — copy the `.yml` file itself, not the subfolder.
2. Update `package_name` (where present) to match your NPM package name — templates ship with the placeholder `@your-org/your-package`.
3. Configure required repo settings — see [guides/WORKFLOW-SETUP-GUIDE.md](guides/WORKFLOW-SETUP-GUIDE.md):
   - **Settings → Actions → "Require approval for outside collaborators"**
   - **Settings → Pull Requests → "Allow auto-merge"** (if adopting `dependabot-auto-merge.yml`)
   - **Branch protection** on master/main with required CI status check
4. Add the necessary secrets (most workflows need `CLDMV_BOT_APP_CLIENT_ID` + `CLDMV_BOT_APP_PRIVATE_KEY`; publish/release also need `NPM_TOKEN` if not using trusted publishers, GPG secrets if signing).
5. Commit and push — workflows run automatically when triggered.

## Customization

Most templates accept inputs to customize:

- **Node.js version**: default `lts/*`; override with `node_version`. CI/release default to a full matrix; publish defaults to a single max-version check (see [#2](https://github.com/CLDMV/.github/issues/2)).
- **Package manager**: default `npm`; can use `yarn`.
- **Commands**: customize test, lint, build, etc.
- **Skip options**: skip linting, performance tests, matrix testing, etc.
- **Publishing options**: control NPM vs GitHub Packages, GPG signing, SBOM generation.

See each org workflow's `workflow_call.inputs` for full input documentation.

## Version-bump auto-detection (release.yml)

The release workflow detects version-bump type from your commit messages:

- **`release!: message`** → **Major** (breaking)
- **`release: message`** → analyzes commit history since last tag:
  - `!` suffix or `BREAKING CHANGE` → **Major**
  - `feat:` commits → **Minor**
  - Only fixes / other → **Patch**

Override with `version_bump: "major" | "minor" | "patch"` in your workflow inputs.
