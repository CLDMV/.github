# Release Flow v4 — Design Doc

**Status:** Active (v4.0.0) — the staging-branch flow is the official release model. Implementation history in §11.

**Author:** Nate Corcoran <Shinrai@users.noreply.github.com>

**Date:** 2026-05-21

**Scope:** Refactor the org-level release flow from per-PR version bumps to a staging-branch + persistent-release-PR model. Affects every repo that consumes `CLDMV/.github` workflows. Ships as a major version bump (`@v4`).

---

## 1. Background

Today (v3) every release-eligible PR carries its own version bump. Each feat/fix gets a release PR titled `release: vX.Y.Z` with its own auto-pushed `chore: bump version to X.Y.Z` commit. When multiple PRs are approved in flight, sync-fan-out cascades version recalculation across them.

Real-world friction observed across the v3 cut:

- **Cascade churn.** Three approved patch PRs that should ship as one v3.2.4 ended up as v3.2.4 / v3.2.5 / v3.2.6 — three separate releases for what was conceptually one batch.
- **Race conditions.** `update-major-version-tags` and `sync-fan-out` fire in parallel; if sync resolves `@v3` first, it runs against the previous release's action code (see commit `608f621`).
- **State drift.** The persistent release PR's title/body update path silently bypassed the version-bump path when target was "already bumped on branch" — observable bug 1.
- **Discovery brittleness.** Any change to release-PR title format (e.g., adding `- <subject>` suffix) silently broke the regex sync uses to find them.

The common thread: **per-PR release PRs encode too much state on each contributor's branch**, and that state diverges in messy ways when more than one PR is open.

## 2. Goals

- **Master remains a clean release-only history** — every commit on master is `release: vX.Y.Z - <subject>`.
- **Multiple approved PRs can land in flight without cascading version bumps.** They batch into one release.
- **Hotfix path stays independent** of feature development — security work doesn't queue behind unreleased features.
- **Forgotten releases get noticed** — a pending release sitting unmerged for too long files a tracking issue.
- **Contributor friction stays low** — no changeset files, no special commit message rituals beyond conventional commits.
- **Internal migration is captured** so future-you can reconstruct the design intent. CLDMV is the only consumer; there's no external user base to support — the v3 tag stays available indefinitely (tags are immutable), but no active maintenance promise.

## 3. Non-goals

- Replacing GitHub's UI for merging. Maintainers still click "Squash and merge" — or, opt-in, approve the release PR and let an approval-triggered API merge land it (§5.3, `release-merge.yml`).
- Mandatory contributor sign-up to changeset tooling.
- Per-commit releases (semantic-release style).
- **Unattended** auto-merge of release PRs — merging with no human decision. A release always requires the maintainer's explicit action; the opt-in approval-triggered API merge (§5.3) replaces the manual squash-click with an approval-gated merge, it does not remove the human gate.

## 4. Branch model

```text
master         release: v3.2.0 ─── release: v3.2.4 ─── release: v3.2.5 ─── release: v3.3.0 ─── ...
                       ▲                  ▲                  ▲                  ▲
                       │ squash from next │ squash from hotfix│ squash from hotfix│ squash from next
                       │                  │                  │                  │
next     ─────────────●──────────────────●──────────────────●──────────────────● (auto-reset to master after each release)
              feat: A ▲ fix: B ▲ feat: C ▲                                feat: D ▲ fix: E ▲
                      │        │         │                                        │        │
                      ▲        ▲         ▲                                        ▲        ▲
                  (contributor PRs squash-merge to next)         (more contributor PRs after hotfix lands)

hotfixes ─────────────────────────────────●──●─────────────────────────────────────────────● (auto-reset to master after each hotfix)
                                          ▲  ▲                                              ▲
                                          │  │                                              │
                                  (hotfix PRs squash-merge to hotfix)              (more hotfixes)
```

| Branch                   | Purpose                                          | History                                  | Reset behaviour                                                   | Auto-merge allowed?                                                                                                                                                                                                            |
| ------------------------ | ------------------------------------------------ | ---------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `master`                 | Production. Tagged releases live here.           | Release commits only                     | Never. Protected.                                                 | **No** — manual review + green checks                                                                                                                                                                                          |
| `next`                   | Integration for unreleased features/fixes.       | Free-form (squashed contributor commits) | Force-reset to master HEAD after each `next → master` release     | **Yes** — contributor PRs with required reviews + green checks                                                                                                                                                                 |
| `hotfixes`               | Integration for urgent fixes to current release. | Free-form (squashed hotfix commits)      | Force-reset to master HEAD after each `hotfixes → master` release | **No, by convention** — maintainer doesn't enable auto-merge on hotfix PRs; rulesets enforce required checks + approvals as prerequisites but don't hard-block auto-merge unless Code Owner review is enabled in the generator |
| `feature/*`, `fix/*`     | Contributor work.                                | Whatever they want.                      | Deleted on merge to `next`.                                       | N/A                                                                                                                                                                                                                            |
| `hotfix/*`, `security/*` | Hotfix work.                                     | Whatever they want.                      | Deleted on merge to `hotfixes`.                                   | N/A                                                                                                                                                                                                                            |

## 5. PR flows

### 5.1 Contributor PR (normal path)

1. Contributor branches off **`next`** (not master).
2. Pushes commits in conventional format (`feat: ...`, `fix(scope): ...`, etc.). CI's `📝 Commit Subjects` job checks every non-merge commit in the branch's range against the types the release bump understands (`feat`, `feature`, `fix`, `perf`, `refactor`, `test`, `docs`, `chore`, `ci`, `build`, `style`, `revert`, `deps`, `release`, with an optional `(scope)` and `!`) and fails `✅ Required PR Check` on any other subject, listing the SHAs. The bump guesses a type from the words in a non-conventional subject (`agent add: …` counts as a feature), so a bad subject changes the version. Commits already on `dev`, `next`, `hotfixes` or the default branch aren't judged again (on a push to one of these, that branch itself doesn't count). Every other branch except the default branch (`dev` is checked even when it is the default), `badges`, `gh-pages` and `dependabot/*` is checked push by push, over the commits each push added: `dev` on dev-trunk repos, `copilot/*` (whose `Initial plan` commits fail until reworded), and direct commits to `next` or `hotfixes`, such as a fix for a review on the release PR. A PR merge into `next` passes, because merge commits are exempt.
3. **First push of a branch matching a known prefix** (`feat/`, `feature/`, `fix/`, `release/`, `chore/`, `refactor/`, `docs/`, `ci/`, `perf/`, `test/`, `style/`) triggers the **auto-feature-PR workflow** (§6.8) — it opens a PR targeting `next` (or `hotfixes` for `hotfix/*`) with a populated categorized-commits body. The contributor doesn't open the PR manually.
4. **Every subsequent push to the branch** triggers the same workflow's refresh path — the PR body is regenerated from `master..HEAD` (or `<integration>..HEAD`) and edited via `gh pr edit --body-file`. The body always reflects the current commit range.
5. **PR title normalizer** workflow (§6.4) fires on PR open / sync:
   - Reads the PR's commits
   - Determines highest conventional type (breaking > feat > fix > perf > refactor > ...)
   - If PR title doesn't already conform to `<type>(<scope>)?(!): <summary>`, or its summary matches none of the commit subjects, rewrites it
   - Posts a one-line comment explaining the rewrite (idempotent — only comments once)
6. Required-reviews + green-checks pass → **GitHub auto-merges to `next`** (squash).
7. Squash commit on `next` carries the conventional subject from the PR title.
8. Push to `next` triggers the **release-PR refresh workflow** (§ 6.1) — the persistent `next → master` release PR updates its title, body, and labels.

### 5.2 Hotfix PR

1. Contributor branches off **`master`** (not next — hotfixes are patches against current release, not against pending features).
2. Branch named `hotfix/*` or `security/*`.
3. Pushes commits in conventional format.
4. Opens PR. **Target auto-redirector** workflow fires on PR open:
   - Detects `hotfix/*` or `security/*` branch name
   - Calls GitHub API to change PR base from `next` (default) to `hotfixes`
   - Posts a comment: "Redirected to hotfix lane — this will publish as a patch release independent of `next`."
5. **PR title normalizer** runs as in §5.1.
6. Manual maintainer review required (no auto-merge). Squash to `hotfixes`.
7. Push to `hotfixes` triggers the **hotfix-PR refresh workflow** (§6.2).

### 5.3 Release PR (`next → master`)

- **One persistent PR**, opened by the `local-next-release.yml` workflow the first time `next` diverges from master.
- Title format: `release: vX.Y.Z - <subject>` where X.Y.Z is the highest projected version from accumulated commits, and `<subject>` is the oldest matching commit's summary (existing v3 logic).
- Body: full changelog from `master..next`, bot commits filtered, contributors deduped.
- Labels: reflect the projected bump (`semver: major/minor/patch`, plus `release`, plus type/area labels aggregated from contained commits).
- **Updates on every push to `next`** — workflow recalculates version, regenerates body, syncs labels via delta (v3.2.4's label fix carries forward).
- **CI on the release PR.** The push run on `next` / `hotfixes` tests each new head SHA and reports `✅ Required PR Check` to it, which the release PR picks up. The PR's own `pull_request` run only runs the matrix when the head is the bot's `chore: bump version` commit, because `commit-gate` skips that commit on the push path. For any other head (a feature merge, the post-hotfix sync merge) the `ci.yml` caller's `🧭 CI Status Owner` job reads the head commit and skips the run, so the matrix doesn't run twice on the same SHA (CLDMV/.github#531). That job first looks for the `ci.yml` push run on the head SHA, pushed to the PR's head branch, for up to about 45 seconds. When there is none, it lets the `pull_request` run own the check. That happens when GitHub never created the push event, which has been seen after a merge API call timed out. A check from a `workflow_dispatch` run doesn't satisfy the ruleset, so to recover a release PR whose head has no push run, close and reopen it, and its `pull_request` run reports the check. Reopen it right away: GitHub won't reopen a PR whose head branch was force-pushed while it was closed. On a private repo the lookup needs `actions: read` on the `🧭 CI Status Owner` job (the template grants it); without it the lookup fails and the release PR's run tests every head, which is safe but runs CI twice. The PR coverage badge in the release PR body refreshes with the matrix, so on bump-commit heads only.
- **A maintainer decision is required to merge — never unattended.** By default that's the manual "Squash and merge" click. Optionally (per repo, via the `release-merge.yml` caller → `workflow-release-merge.yml`), the maintainer's **approval** instead triggers an API squash-merge once every check on the head is green — required AND non-required (e.g. the coverage badge and this release-PR body refresh), so the body is never captured stale. The commit message is set explicitly to the PR body, so the release commit is exactly the curated body: no mobile Default-path title-only drop, and no GitHub squash-UI `Co-authored-by:` auto-append (which is neither deduped by account nor bot-stripped) — the clean `<!-- co-authors -->` block already in the body is the whole credit. It merges via `PUT …/merge` (which succeeds precisely when the PR is mergeable, unlike native auto-merge's "clean status" refusal) and never approves as the bot. Re-evaluation when an approval precedes green CI uses `workflow_run`, not `check_suite` — GitHub does not send `check_suite: completed` for a suite created by GitHub Actions itself (every check the repo's own CI produces), only for one created by a third-party App (#318: an approval given before CI finished left a release PR stuck fully green with nothing re-firing the merge check, because check_suite never fired for that case at all). Because the gate waits on every check on the head, the caller's `workflow_run` trigger must name **every** workflow that puts a check on that commit — CI, CodeQL, dependency review, the release-PR refresh, the `pull_request_target` automations — by literal workflow `name:`, filtered to `branches: [next, hotfixes]`. Only the last one to finish can see a fully green head, and CodeQL routinely outlasts CI: naming only `ci.yml` left PR #322 approved and green with nothing re-firing once CodeQL finished. The template lists the whole standard v4 set; `workflow_dispatch` remains available as a manual fallback. Dependabot's own update job (the `Dependabot` check run its version updates attach to the head of `next`) is left out of the gate: it tests nothing in the release and can fail for reasons outside the repo, such as a missing updater image. When an approved release PR has a failing check, the release-merge run fails with the check names instead of finishing green, so the declined merge is visible (CLDMV/.github#620). It also fails, without merging, when the PR head stays behind its branch (GitHub sometimes drops a push event); push to the branch again, or close and reopen the PR. The Next / Hotfixes Release workflows warn about the same thing (CLDMV/.github#692).
- On merge: master gets one `release: vX.Y.Z - <subject>` commit. Tag + publish flow runs. `next` is **moved onto the release commit** (§7): reset to it, with anything merged into `next` after the release PR was cut carried forward on top.
- **GitHub Release notes.** The publish run creates the `vX.Y.Z` tag **signed** (GPG signing is on whenever the bot key secret is mapped) and the GitHub Release. When the release commit carries `docs/changelog[s]/v<major>/v<version>.md`, that file is the release body; otherwise the body is the release commit message. Either way the duplicated `release: vX.Y.Z - …` subject line and the squash trailers are dropped, the Contributors and coverage blocks are kept, and `@word` text outside code that isn't a listed contributor (for example a fix-headers `@Author` tag in prose) is wrapped in a code span, so GitHub doesn't mention that account or add it to the release's Contributors. Relative links and images in a changelog file are rewritten to absolute URLs resolved from the file's own folder (`blob/…`, `raw/…` for images), because GitHub resolves a release body against the repo root and a PR body against the PR URL. The open release PR body points them at its head branch (`next` or `hotfixes`) so they work during review. release-merge moves them to `vX.Y.Z` in the squash commit, the tag message and the GitHub Release use the tag, and `sync-release-notes` points the merged release PR's links at the tag once it exists. The files themselves stay relative (CLDMV/.github#457). The job then checks that the release is published and its tag exists, and fails if not. Every v4 repo also carries the standard `sync-release-notes.yml` companion. It runs on `release: published` and whenever a changelog file lands on the default branch: it re-syncs release bodies from changelog files written or backfilled later, creates missing version tags at their `release: vX.Y.Z` commits (bot-signed, at most 20 per run), and re-publishes drafts that CI left behind. Missing releases are created by dispatching it with `create_missing_releases` (CLDMV/.github#362). Every tag-writing job (the publish run, tag-health, sync) pushes with the bot App token scoped to `contents` + `workflows`, never with the persisted `GITHUB_TOKEN`, and a refused tag push fails the job; there is no unsigned fallback.

#### Setting the version with a `release:` commit

The version normally comes from the commits: a breaking commit makes a major, `feat` or `feature` a minor, and every other type (`fix`, `perf`, `revert`, `deps`, `build`, `refactor`, `test`, `docs`, `chore`, `ci`, `style`) a patch. To set it by hand, make the **last** commit on `next` (or `hotfixes`) a plain release commit:

```text
release: v1.1.2
release: v1.1.2 - restore the CJS export names
```

When that commit is the newest one in the range, its version wins over everything else in the range, breaking commits included. It's deliberate and isolated: a `release:` commit anywhere else in the range is ignored for the bump (unless it is the only commit), so an old release commit from `master` never pins a later release.

- **What counts as last.** The newest commit in first-parent order on the branch, skipping the bot's `chore: bump version to X.Y.Z` and `style: apply automated lint/format fixes` commits. Push the commit straight to the branch, or merge it through a PR (`release/X.Y.Z`): for a PR merge commit the PR's own newest commit is the one that counts, so the release commit has to be the last commit on that PR branch.
- **Only the plain form.** `release: vX.Y.Z`, optionally followed by ` - <description>` and/or ` (#N)`. A scope or a `!` (`release(api):`, `release!:`) doesn't count.
- **Land everything else first.** Any later commit or merge on the branch (a changelog docs PR included) puts the normal bump back. Merge the version's changelog before pushing the release commit; the 📝 Release Changelog check then finds `vX.Y.Z.md` as soon as the title moves to that version.
- **The version must be above `master`.** A version equal to or below the version on `master` fails the release-PR refresh with an error instead of opening a downgrade or a same-version release.

### 5.4 Hotfix release PR (`hotfixes → master`)

- Mirrors §5.3 but for the `hotfixes` branch.
- Independent versioning — patches the current released version, not whatever's pending on `next`.
- Always patch bump (or explicit `release: vX.Y.Z` commit for emergency major/minor — escape hatch).
- On merge: master gets `release: vX.Y.Z - <hotfix subject>`. Tag + publish. `hotfixes` is moved onto the release commit and master is merged into `next` (§7) so both pick up the patched master.

### 5.5 Release changelog check (`📝 Release Changelog`)

Both persistent release-PR workflows (`workflow-next-release.yml`, `workflow-hotfixes-release.yml`) carry a `changelog-check` job, reported as the check **📝 Release Changelog**. It fails until the per-version changelog for the version the release PR ships exists on the PR's source branch (`next` or `hotfixes`), so a release can't squash to the release branch with commit-dump notes in place of the curated changelog.

- **Version.** Read from the release PR title (`release: vX.Y.Z …`) written by create/update-release-pr, not recomputed; `package.json` on the source branch is the fallback when the title carries no version.
- **File lookup.** Identical to the release-PR body generator: the `changelog_file` input / `CLDMV_CHANGELOG_FILE` template, then `<dir>/v<major>/v<version>.md`, `<dir>/v<version>.md`, `<dir>/<version>.md` under `changelog_dir` / `CLDMV_CHANGELOG_DIR`, or `docs/changelog` and `docs/changelogs` when unset. A missing file fails the check with the expected path and the branch to commit it to.
- **Re-runs.** Runs on every push to the source branch, including the `chore: bump version` push that becomes the PR head, so landing the changelog (via a docs PR into `next` / `hotfixes`) turns it green.
- **README advisory.** When the README has a "What's New" section that doesn't name the version, the job emits a warning annotation; this never fails the check. The expected README shape (Latest plus exactly four Recent Releases) is in [readme-format.md](readme-format.md).
- **Gate.** The check runs inside the Next / Hotfixes Release workflows, which `release-merge.yml` already lists in its `workflow_run` `workflows:`, so no extra entry is needed there.

#### Opting out: `CLDMV_SKIP_CHANGELOG_CHECK`

Set the repository (or organization) **Actions variable** `CLDMV_SKIP_CHANGELOG_CHECK` to `1` (or `true`) to keep the check running but report success with a notice instead of failing on a missing changelog:

```text
# repo Settings → Secrets and variables → Actions → Variables
CLDMV_SKIP_CHANGELOG_CHECK = 1
```

Unset (the default) enforces the check. Like the other `CLDMV_SKIP_*` variables it is read through the `vars` context, so no consumer workflow edits are needed.

## 6. Workflows

### 6.1 `local-next-release.yml` (new)

Trigger: `push` to `next`.

Job graph:

1. **wait-for-tags** — gate from v3.2.4; ensures the released major tag (`@vN`, parsed from the `release:` commit) matches master HEAD before downstream resolves
2. **detect-changes** — `git log master..next`; if empty, exit (next has been reset, nothing to do)
3. **resolve-or-create-pr** — looks up the persistent `next → master` PR; creates if missing
4. **refresh-pr** — calls a refactored `update-release-pr@v4`:
   - Range = `master..next` (not branch divergence point)
   - Bump = highest across all contained commits
   - Bot commits, release commits, merge commits filtered (v3.2.4 logic)
   - Title-suffix = oldest matching commit (v3.2.4 logic)
   - Label sync = delta-only (v3.2.4 logic)
5. **mark-implemented** — runs alongside create/refresh on every non-bump push that leaves `next` ahead of master. Walks the pushed range (minus anything already on master) for `Fixes/Closes/Resolves #N` keywords and `gh-broker:resolves:` markers — in the merged PR's description, comments, and commits, and in direct-pushed commit messages — and moves each referenced open issue to `status: implemented` (replacing its other `status:` labels, never downgrading `status: implemented` or `status: verified`), with a comment naming the resolving PR. The issue stays open; `close-resolved-issues` closes it when the release lands on master. Best-effort: it never fails the lane. Every v4 repo's `dev` branch gets the equivalent from `reusable-mark-implemented-dev.yml` (template `release-companions/mark-implemented-dev.yml`, part of the standard set; dormant until the repo has a `dev` branch (the push trigger never fires without one, and a manual dispatch runs only from `dev`)): the same action with `label: "status: implemented - dev"` and a range excluding everything already on the default branch or on `next`, so promoting `dev` → `next` never re-marks and an issue already at `status: implemented` is never downgraded.

### 6.2 `local-hotfixes-release.yml` (new)

Mirror of §6.1 but for the `hotfixes` branch.

### 6.3 `local-next-reset.yml` (new)

Trigger: `push` to `master` (only when the head commit is a `release:` commit).

Job graph:

1. **wait-for-tags** (CLDMV/.github only) — polls the released **major** tag (`@vN`, parsed from the `release: vX.Y.Z` commit — not a hardcoded `@v3`, which never rolls on a major bump) until it matches the release commit. A release of CLDMV/.github also fires `update-major-version-tags` (which rolls `@vN`); since jobs resolve `uses: …@vN` at job start, this gate prevents the sync job from running the _previous_ release's action code. (This race is exactly what made the first v3.5.0 reset fail against the old `force-reset-branch`.) In consumer repos the gate is skipped: their own tags are unrelated to the `@v4` actions they run (some have no `vN` tag at all, so the gate used to time out at the full 2 minutes on every release), and that delay was the window in which the #360 merges landed and were lost.
2. **sync-branches** (needs wait-for-tags; runs immediately when it was skipped) — re-syncs the integration branches by lane:
   - **`hotfixes` is always moved onto the release commit** after any release.
   - **`next` depends on the released lane** (detected from the merged PR associated with the release commit; only our own pull requests into the released branch count, a release PR before any other, and when none can be told the hotfix lane is taken):
     - normal release (`next → master`, or a v3-style `feat → master`): **move `next` onto the release commit** (§7.1).
     - hotfix release (`hotfixes → master`): **merge master into `next`** instead (§7.2 option B), preserving next's accumulated feature work; a no-op (204) when next has nothing extra.
3. The persistent `next → master` / `hotfixes → master` PRs auto-close once their head == base.

**Moving a branch onto the release never drops commits (#360).** It uses `reset-branch-after-release`, with R = the release commit, H = the release PR's head SHA (what the squash was built from) and N = the branch tip:

| Branch state                                                                                         | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| missing                                                                                              | create it at R                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| R already an ancestor of N (re-run)                                                                  | nothing to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| N == H (no first-parent commit outside H and R)                                                      | move the branch to R                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| commits merged after the release PR was cut (e.g. a Dependabot auto-merge seconds after the release) | replay each late first-parent commit onto R, oldest first. A merge commit is replayed against its first parent, i.e. flattened to one commit with the PR's `(#N)` subject, so the pre-squash history never becomes reachable again (it would put the shipped release back into the next release PR's range). Replays already in R are skipped as empty. Each new commit is created through the Git Data API, so GitHub signs it for the bot App. Every carried commit is listed in the run summary and commented on its PR |
| a replay conflicts                                                                                   | the branch is left untouched (nothing dropped), the job fails, an issue is opened, and every affected PR gets a comment                                                                                                                                                                                                                                                                                                                                                                                                    |

Every ref update is a **compare-and-swap** against N: GraphQL `updateRefs` with `beforeOid: N` first, then `git push --force-with-lease=refs/heads/<branch>:N`. When either is refused, the branch is re-read: if it moved (a merge landed during the step), the whole plan is rebuilt from the new tip instead of overwriting it. Only when both are refused with the branch unmoved (a bot-App `git push` is rejected by the branch ruleset with GH013 even with bypass) does a REST force update (`PATCH …/git/refs/heads/<branch>`) run, guarded by a re-read right before it and followed by an audit of PRs merged into the branch since the release; a merge missing from both the release and the branch fails the job loudly. Branches that don't exist are skipped pre-cutover.

Bot auto-merge into `next` is not paused during a release: Dependabot and member auto-merge use GitHub's native auto-merge, which merges server-side as soon as checks pass, so no workflow concurrency group can hold it. The carry-forward above is what makes a merge in that window safe.

### 6.4 `local-pr-title-normalizer.yml` (new)

Trigger: `pull_request` (`opened`, `synchronize`). **Not** `edited` — contributors editing their own title should not trigger a re-normalize loop.

**Skip conditions** (early-exit before any rewrite logic):

- `pull_request.user.type == "Bot"` — any bot-created PR (cldmv-bot, github-actions, dependabot, renovate, etc.) is exempt. This catches every automated PR-creation path without needing markers, since GitHub stamps the property itself.
- PR base ref is `master` AND head ref is `next` or `hotfixes` — the long-running release PRs own their own title format via the release flow.
- PR title starts with `release:` — escape-hatch override (matches v3's emergency-release commit semantics, see §10.2); contributor or maintainer is asserting explicit control of the title, pass through unchanged.

**No markers in PR body.** Markers in the body would leak into the squash-merge commit message when the PR lands. Idempotency is achieved by:

1. **Title rewrite is idempotent by construction.** If the current title already matches `^<type>(\(<scope>\))?(!)?:\s+.+`, the type is the highest from contained commits (or higher), AND its summary is the summary of one of the commits, no rewrite happens. So a re-fire on `synchronize` against an already-conforming title is a no-op.
2. **Comment dedup via comment query.** Before commenting, query `GET /issues/{n}/comments` and check if a comment from the bot starting with a known sentinel phrase (e.g., `"_Auto-normalized PR title:_"`) already exists. If yes, skip.

Job:

1. Skip if `user.type == "Bot"` or base/head ref matches the release-PR pattern.
2. Fetch the PR's commits.
3. Determine highest conventional type from those commits.
4. If PR title already conforms (matches a valid conventional format with the current-or-higher type) and its summary matches one of the commit subjects, exit. A title picked from one of several commits is respected. A conforming title whose summary matches no commit is stale (its commit was folded away or reworded, [#601](https://github.com/CLDMV/.github/issues/601)) and is rewritten like a non-conforming one.
5. Otherwise, rewrite via `PATCH /pulls/{n}` with a new title built from the highest-type commit subject.
6. Query existing comments for the sentinel. If absent, post a one-line explanatory comment. If present, skip — the contributor was already informed.

This means: rewrite happens on first non-conforming evaluation. After that it only re-fires if the commits change so the title's type no longer ranks high enough or its summary no longer matches any commit. No infinite churn. No marker pollution.

### 6.5 `local-pr-target-redirector.yml` (new)

Trigger: `pull_request opened`.

This single workflow handles both the "default PRs to `next`" and "redirect `hotfix/*` to `hotfixes`" cases, so the repo default branch can stay `master` (no need to change it from the universal convention).

Job:

1. Determine intended base from head branch name:
   - `^(hotfix|security)/` → intended base = `hotfixes`
   - anything else → intended base = `next`
2. If PR's current base ref differs from intended AND wasn't explicitly set by the contributor, call `PATCH /pulls/{n}` to change base.
3. Post an explanatory comment, deduped by querying existing comments for a sentinel phrase (e.g., `"_Auto-redirected PR base:_"`) — same comment-query approach as §6.4 (no body markers, no commit leak).
4. **Respect manual override.** If the contributor explicitly set the target via the GitHub UI (we can't perfectly detect this), they can change it back — the workflow won't re-fire on `edited` events.
5. **Skip bot-created PRs** via `user.type == "Bot"` (consistent with §6.4), **except** a Dependabot PR that lands on a base other than `dependabot.yml`'s routine `target-branch` (security update) — see the note below.

**Dependabot security exception — not a plain base PATCH.** Dependabot forks its update branch from whatever `dependabot.yml` sets as `target-branch` (`next`, so routine bumps pool with everyone else's work) — there's no per-update "security only" target, so this redirect-after-the-fact is the only way to route security bumps to the hotfix lane at all. **Detection is base-branch mismatch, not body text:** GitHub always overrides `target-branch` for Dependabot security updates regardless of what the PR body says, so a Dependabot PR whose base isn't the configured routine target-branch (the `dependabot-base` input, default `next`) is _by construction_ a security override — that's the primary signal `redirect-hotfix-pr` checks. A literal `GHSA-…` id in the body is only a secondary/fallback signal: verified against real Dependabot security-update PRs (CLDMV/slothlet #225, #230, #233) that the current PR body template does **not** reliably embed the GHSA id, so body-text sniffing alone silently never fires and these PRs fall through to the bot-skip path and auto-merge straight onto the default branch — this happened in production before the base-mismatch check was added. But by the time a security PR gets redirected, `next` may have already diverged from `hotfixes` (picked up other pooled work), and Dependabot's branch carries that as ancestry. A plain `PATCH /pulls/{n}` (base only) doesn't rebase the branch — merging it as-is would drag that unrelated `next` history into `hotfixes`, which is supposed to stay rooted at master, with no human in the loop to notice (these PRs are zero-touch auto-merged, §6.9). So for this case only, `redirect-hotfix-pr` instead:

1. Fetches the PR's own commits (`GET /pulls/{n}/commits`).
2. Cherry-picks them (`git cherry-pick -x`) onto a fresh branch cut from `hotfixes`' current tip.
3. Opens a replacement PR (`head=<cherry-picked branch>`, `base=hotfixes`) referencing the original, copies labels, and runs it through the same approve+auto-merge flow (§6.9).
4. Closes the original PR with an explanatory comment linking the replacement.

On a cherry-pick conflict, it does **not** fall back to a plain base PATCH (that would reintroduce the exact contamination this avoids) — it leaves the PR on its current base and comments asking for manual handling.

Default-branch decision: **keep `master` as the repo's default branch.** This workflow handles redirection invisibly so contributors don't need to know about `next`. Alternative (change default to `next`) is documented in §10 if preferred.

### 6.6 `local-pending-release-reminder.yml` (new)

Trigger: scheduled (daily, e.g., 09:00 UTC). Schedule cron is a workflow input so consumer repos can adjust.

Inputs (with defaults, configurable per consumer repo):

| Input                   | Default                          | Meaning                                                                   |
| ----------------------- | -------------------------------- | ------------------------------------------------------------------------- |
| `next_threshold_days`   | `14`                             | Days since last release before `next → master` PR triggers a reminder     |
| `hotfix_threshold_days` | `3`                              | Days since last release before `hotfixes → master` PR triggers a reminder |
| `issue_labels`          | `"priority: high,type: release"` | Labels applied to the filed reminder issue                                |
| `dedup_window`          | `"week"`                         | Bucket for dedup: `week` (default) / `day` / `month`                      |

Job:

1. Find the persistent `next → master` and `hotfixes → master` PRs.
2. For each: compute `last_release_to_master_age_days` from master's last release commit timestamp.
3. If age > threshold AND the PR has commits to ship:
   - File an issue (dedup by `dedup_window` bucket: `release-reminder-{branch}-{ISO-bucket}`)
   - Post a comment on the release PR linking the issue
4. Use existing audit-style dedup so we don't re-file daily.

Whatever the age, an open release PR that is behind its branch also gets an issue, one per branch tip.

### 6.8 `local-feature-pr.yml` (new in v4.3.x)

Trigger: `push` to any branch matching the conventional-prefix patterns from [`docs/conventions/branch-naming.md`](branch-naming.md) (`feat/**`, `feature/**`, `fix/**`, `release/**`, `chore/**`, `deps/**`, `refactor/**`, `docs/**`, `ci/**`, `perf/**`, `test/**`, `style/**`, `hotfix/**`).

Maps the source branch to its integration target:

- `hotfix/*` → `hotfixes`
- everything else → `next`

Job graph:

1. **determine-target** — case statement on `${GITHUB_REF#refs/heads/}` to pick the target branch; exits silently if the branch doesn't match (so `master`, `badges`, `gh-pages`, `dependabot/*`, etc. are no-ops by default).
2. **create-app-token** — standard org bot App token (read repo, write PRs).
3. **check-existing-pr** — looks up the branch's PR into the target with `own-pulls.mjs`, the shared lookup by head branch. A fork's PR with the same branch name doesn't count. An open PR is refreshed. No PR is opened when a merged PR into the same target has the pushed commit or the branch's current one as its head, or when the branch is gone. The release openers treat such a head as nothing to release, unless a release PR is open.
4. **checkout** with `fetch-depth: 0` and an explicit `git fetch origin <target>` so the next step has `origin/<target>..HEAD` available locally.
5. **get-commit-range** — produces the categorized commit JSON for that range, same machinery `local-next-release.yml` uses.
6. **generate-comprehensive-changelog** — renders the standard Breaking Changes / Features / Bug Fixes / Other Changes / Contributors body. Same format as the persistent release PRs, so feature PRs are visually consistent with release PRs.
7. **create-or-update** — if no existing PR, `gh pr create --body-file`; if one exists, `gh pr edit --body-file`. Title on create is the head commit's first line (preserves conventional-commit prefix for the §6.4 normalizer).

**Loop guard.** Skips when `github.actor` is a bot account (`cldmv-bot[bot]`, `github-actions[bot]`) or the head commit starts with `chore: bump version` — covers the auto-bump pushes from the release-PR machinery.

**Idempotency.** Per-branch concurrency group (`cancel-in-progress: false`) serializes pushes so the existence check doesn't race itself. The refresh path is safe to re-run; `gh pr edit --body-file` is replace-by-content.

**Consumer template:** [`examples/individual-repo-workflows/release-flow-v4/feature-pr.yml`](../../examples/individual-repo-workflows/release-flow-v4/feature-pr.yml). The branch-pattern list and the `case` statement carry `# CUSTOMIZE:` markers — consumer trims to whatever prefixes their repo actually uses.

### 6.9 Branch retention under v4

The existing `local-branch-retention.yml` workflow (called via [`reusable-branch-retention.yml`](../../.github/workflows/reusable-branch-retention.yml)) handles branch cleanup with these rules (full table in [`branch-naming.md`](branch-naming.md#branch-retention-rules)):

- `release/*` keeps last 5
- `hotfix/*` keeps last 3
- `feat/*`, `fix/*`, `chore/*`, `deps/*`, `refactor/*`, `docs/*`, `ci/*`, `perf/*`, `test/*`, `style/*` (and any other matched-non-exempt branches) are deleted on PR merge
- `master`, `main`, `badges`, `gh-pages`, `dev`, `next`, `hotfixes` are exempt

The **v4-relevant addition** is that the workflow's `pull_request:` trigger filter must include `next` and `hotfixes` in its `branches:` list. Under v4, contributor PRs merge into those integration branches (not directly into master), so without that addition the workflow never fires on the bulk of merges and feature branches pile up on origin indefinitely. The local dogfood + consumer template both list `[master, main, next, hotfixes]` as of v4.3.x.

The exempt list ensures `next` / `hotfixes` themselves are never deleted — without that line, a release squash (head = `next`, base = `master`) would tell branch-retention to delete `next`, which would break the next release cycle.

### 6.7 Decommissioned

- **`workflow-sync-open-release-prs.yml`** — only one release PR per lane now; no fan-out needed.
- **`local-sync-release-prs.yml`** — same.
- **`local-release.yml`** (the whole v3 per-PR dogfood) — removed in the v4.1.x cleanup. Release PRs are created on the `next`/`hotfixes` integration branches via §6.1/§6.2, not on contributor branches. (The v3 per-PR flow itself remains available to consumers on the frozen `@v3` tag.)

The existing per-PR release-PR flow stays available on `@v3` for repos that need it during migration.

## 7. Branch reset mechanics

### 7.1 `next` reset

After `next → master` merges:

- master moves to e.g. `c1c1c1c release: v3.3.0 - <subject>`
- `next` still has the pre-squash commits (`feat: A`, `fix: B`, `feat: C`)
- Without intervention: the persistent release PR shows "0 changes" but `next`'s branch still has stale commits

Solution: `local-next-reset.yml` force-pushes `next` → `master`. After reset:

- `next` HEAD == master HEAD
- Persistent release PR auto-closes (GitHub closes PRs whose head and base have converged)
- Next push to `next` (next contributor PR merge) re-fires §6.1, whose `resolve-or-create-pr` step finds no open `next → master` PR and creates a fresh one

### 7.2 `hotfixes` reset

Same mechanic, plus: after a hotfix lands on master, **`next` is also reset**. Rationale:

- master has new patch commit (e.g., 3.2.4 → 3.2.5)
- `next` has accumulated features targeting v3.3.0 from base 3.2.4
- After reset of `next` → master (3.2.5), `next`'s feature work is **lost from the branch but preserved in the contributor PRs that landed there** — those PRs are closed (merged to next), and their commits are gone.

This is a problem. **The reset of `next` after a hotfix would lose accumulated feature work.**

Options:

- **A. Re-apply via cherry-pick after reset.** Workflow cherry-picks the squash commits from old-next onto new-next. Risk: conflicts.
- **B. Merge master into next (no force).** Master moves into next as a merge commit; the accumulated features stay. The release PR diff against new master shows only the feature work.
- **C. Block hotfix releases while next has accumulated work.** Force-close-and-restart-from-scratch model.

**Picking B.** Merge master into next via API (allow-merge-commit on next is fine, since next isn't user-facing). Simple, idempotent, no force-push risk. The release PR's diff against master cleanly shows only feature work.

**Version-only conflicts are resolved automatically.** When `next` has a pending release, `next-release` has already bumped `next`'s `package.json` / `package-lock.json` version (e.g. 0.4.0) while the hotfix release bumped `master`'s (e.g. 0.3.3). Both sides changed the same `"version"` lines, so the Merges API answers 409 on every hotfix released while a `next` release is pending. On a 409, `merge-master-into-branch` re-does the merge locally with `git merge-tree` and checks each conflict: when every conflicted file is the root `package.json` or `package-lock.json`, and resolving it to either side yields JSON documents that differ only at `version` (plus `packages[""].version` in the lockfile), it keeps `next`'s version — `next-release` recomputes the pending version from `master` anyway. The resolved two-parent merge commit is published through the Git Data API (blobs → tree → commit → fast-forward ref update), so it is signed by GitHub for the bot App and the ruleset bypass applies, exactly like the Merges API commit. Any other conflict (another file, another field, a nested dependency's `version`, modify/delete, …) still fails the step for manual resolution.

The API merge counts as a push to `next`, which triggers §6.1's existing `on: push: next` pathway — the persistent release PR refreshes automatically, recalculating bump and changelog against the new master base. No separate trigger needed.

### 7.3 Race protection

All resets use `--force-with-lease` (or equivalent API headers when going through the GitHub API). If a contributor PR merges to `next` between the workflow's detection and its push, the lease fails — workflow logs the conflict, retries with re-fetched state.

## 8. Action changes

### 8.1 Modified

| Action                 | Change                                                                                                                                                                                           | PR 3 outcome                                                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check-release-commit` | Planned: add `range-override` for `master..next`.                                                                                                                                                | **Not needed.** Reused as-is — when `update-release-pr` runs on `next`, the merge-base it already computes against `origin/master` _is_ the `master..next` base.                                                                                                |
| `update-release-pr`    | Planned: add `mode: persistent` input.                                                                                                                                                           | **Not needed.** Reused as-is with `head-ref: next`. It already computes `master..next` semantics (merge-base vs `origin/master`, base-version from master HEAD) and pushes the `chore: bump version` commit to `next` — which is **required** (see note below). |
| `find-divergence`      | Planned: add `head-branch` / `base-branch` overrides.                                                                                                                                            | **Not needed for PR 3.** Defaults (HEAD vs `origin/master`) are correct when the workflow runs on `next`. May still be added for the hotfix lane (PR 4) if useful.                                                                                              |
| `force-reset-branch`   | **Done in PR 3** (the one real action change): added optional `github-token` so the reset can push as the bot via an `x-access-token` URL — required to bypass `next`'s `non_fast_forward` rule. | ✅ shipped on the PR 3 branch                                                                                                                                                                                                                                   |

**Why the `chore: bump version` commit must stay on `next` (correction to an earlier draft).** An earlier version of this doc claimed persistent mode could skip the bump commit and let "master's package.json update via the squash." That is impossible under this design:

- The `master` ruleset (§9) **requires a PR**, **blocks non-fast-forward**, and the **bot is not in master's bypass list** (§9.2). So master's `package.json` can only change through a PR squash-merge — never a direct or amended push.
- A squash-merge can only carry content that already exists on `next`. GitHub can't inject a `package.json` change at squash time.
- The v3 publish flow (`reusable-publishing.yml` → `detect-version` → `extract-version`) reads `package.json` **as-is** from master HEAD and trusts that version. Nothing derives the version from the commit subject.

Therefore the version bump must be present on `next` before the squash, exactly as v3 carries it on per-PR branches. **v4's batching benefit is independent of this** — the win is the single persistent `next → master` PR collapsing many feature commits into one release; where the bump commit lives doesn't change that. `next` is force-reset after every release (§7.1), so accumulated bump commits there are throwaway.

### 8.2 New

| Action                        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `force-reset-branch`          | Wraps the `--force-with-lease` reset with retry-on-lease-failure. Used by `local-next-reset.yml`.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `merge-master-into-branch`    | API-driven merge for §7.2's option B, with a local fallback that auto-resolves version-only `package.json` / `package-lock.json` conflicts.                                                                                                                                                                                                                                                                                                                                                                 |
| `normalize-pr-title`          | Implements §6.4's PR title rewrite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `redirect-hotfix-pr`          | Implements §6.5's PR target change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `compute-highest-commit-type` | Standalone helper for the title normalizer (also reusable in `check-release-commit`).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pending-release-reminder`    | Implements §6.6 — ages master's last release, finds open `next`/`hotfixes` release PRs, files a deduped tracking issue + comment when stale. Also files an issue when a release PR is behind its branch.                                                                                                                                                                                                                                                                                                    |
| `mark-implemented-issues`     | Implements §6.1 step 5 — labels issues resolved by work merged into `next`/`hotfixes` as `status: implemented` until the release closes them; also the engine behind `reusable-mark-implemented-dev.yml`, which labels dev-branch work `status: implemented - dev` (template `release-companions/mark-implemented-dev.yml`, part of the standard set for every v4 repo — dormant until the repo has a `dev` branch (the push trigger never fires without one, and a manual dispatch runs only from `dev`)). |

### 8.3 Unchanged (reused as-is)

- `calculate-version`
- `update-package-version`
- `generate-comprehensive-changelog`
- `update-pr-changelog`
- `sync-pr-labels` (v3.2.4 delta version)
- `compute-label-aliases`, `resolve-labels`
- `create-app-token`, `checkout-code`, `setup-node`

## 9. Branch protection rules

v4 uses **GitHub Rulesets**, not the legacy branch-protection API. Rulesets are imported as JSON via Settings → Rules → Rulesets → New ruleset → "Import a ruleset".

Canonical templates live in [`data/rulesets/`](../../data/rulesets/):

- [`master.json`](../../data/rulesets/master.json) — production branch
- [`next.json`](../../data/rulesets/next.json) — integration branch
- [`hotfixes.json`](../../data/rulesets/hotfixes.json) — hotfix lane
- [`naming.json`](../../data/rulesets/naming.json) — branch naming, applies to every branch (see [branch-naming.md](branch-naming.md))

A static generator at [`docs/tools/ruleset-generator/`](https://cldmv.github.io/.github/tools/ruleset-generator/) (hosted via GitHub Pages from this repo) prompts for repo-specific values and emits ready-to-import JSON for each branch. Consumers download the four files and import each in the repo's Settings → Rules → Rulesets UI.

### 9.1 Generator questions

1. **Required approvals** — number (default 1). Optional "team size" pre-fill that auto-sets the number.
2. **Require Code Owner reviews on hotfixes?** — yes/no (default **no**). Requires a `CODEOWNERS` file in the consumer repo to do anything; without one, the rule is a silent no-op. Affects the hotfixes ruleset only.
3. **Require Copilot Code Review (master + hotfixes)?** — yes/no (default **no**). Each PR triggers a Copilot review against the org's Copilot subscription quota; off by default to avoid surprise cost increases. Enable only with a paid Copilot tier.

Everything else is hardcoded into the templates from v4's intended flow:

| Setting                                            | master       | next                                   | hotfixes                                  |
| -------------------------------------------------- | ------------ | -------------------------------------- | ----------------------------------------- |
| `non_fast_forward` (block force-push)              | yes          | yes (bot bypass added manually)        | yes (bot bypass added manually)           |
| `required_signatures` (GPG)                        | yes          | yes                                    | yes                                       |
| `required_linear_history`                          | yes          | **no** (allows §7.2 API merge commits) | **no** (same merge-commit policy as next) |
| `required_status_checks: ["✅ Required PR Check"]` | yes          | yes                                    | yes                                       |
| `code_scanning` (CodeQL `high_or_higher`)          | yes          | no (CodeQL runs, docs-only PRs skip)   | no (CodeQL runs, docs-only PRs skip)      |
| `copilot_code_review` (asked)                      | optional     | no                                     | optional                                  |
| `allowed_merge_methods`                            | `["squash"]` | `["merge"]`                            | `["merge"]`                               |
| `required_review_thread_resolution`                | yes          | yes                                    | yes                                       |
| `dismiss_stale_reviews_on_push`                    | yes          | yes                                    | yes                                       |
| `require_last_push_approval`                       | no           | no                                     | no                                        |
| `deletion` (block branch deletion)                 | yes          | yes                                    | yes                                       |

Consumers whose actual check names differ from `"✅ Required PR Check"` edit the imported ruleset post-import.

### 9.2 bypass_actors (manual, post-import)

Templates ship with `bypass_actors: [{ actor_type: "OrganizationAdmin", bypass_mode: "always" }]` only. After importing each ruleset, consumers manually add their bot to the ruleset's Bypass list via the GitHub UI.

For `next` and `hotfixes`, the bot **must** be in `bypass_actors` — the v4 reset workflows (§6.3, §7.2) push as the bot and would be blocked otherwise. For `master`, the bot does NOT need bypass; master only changes via merged PRs.

CLDMV consumers using `cldmv-bot`: add the App via the ruleset's Bypass list (the UI lets you pick from installed Apps).

### 9.4 Release tags in this repo (`v*` tag ruleset)

Every consumer runs this repo's workflows through the rolling `v4` tag, so moving `v4` changes what runs across the whole org. CLDMV/.github has a tag ruleset on `refs/tags/v*` that blocks creating, moving and deleting those tags. Only the `cldmv-bot` App is exempt, so the release pipeline is the only thing that writes them:

| Job                                                                                                                                  | What it writes       | Token                             |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------- | --------------------------------- |
| Release (`reusable-publishing.yml` → `create-release`)                                                                               | the new `vX.Y.Z` tag | bot App, `contents` + `workflows` |
| Major-tag move (`reusable-publishing.yml` → `update-major-version-tags`, or the standalone `workflow-update-major-version-tags.yml`) | `vX`, `vX.Y`         | bot App, `contents` + `workflows` |
| `sync-release-notes` (`create_missing_tags`)                                                                                         | a missing `vX.Y.Z`   | bot App, `contents` + `workflows` |
| `tag-health` (re-sign, fix orphaned or misaligned tags)                                                                              | existing `v*` tags   | bot App, `contents` + `workflows` |

None of them push with `GITHUB_TOKEN`; `tag-env-auth.test.mjs` pins that for the publish and tag-health chains. Org admins aren't exempt.

Ruleset, as created at `https://github.com/CLDMV/.github/settings/rules` (or `POST /repos/CLDMV/.github/rulesets`):

```json
{
	"name": "Release tags",
	"target": "tag",
	"enforcement": "active",
	"conditions": { "ref_name": { "include": ["refs/tags/v*"], "exclude": [] } },
	"rules": [{ "type": "creation" }, { "type": "update" }, { "type": "deletion" }],
	"bypass_actors": [{ "actor_id": 1910694, "actor_type": "Integration", "bypass_mode": "always" }]
}
```

`1910694` is the `cldmv-bot` App's ID.

**Fixing a broken tag by hand.** First try the bot: dispatch `tag-health` (it re-signs and realigns `v4` / `v4.Y` with the latest release) or `sync-release-notes` with `create_missing_tags`. When the fix can't come from a release, for example pointing `v4` at a `next` commit to get out of a release that broke the release workflows:

1. In the ruleset settings, set **Release tags** to **Disabled**. Don't delete it.
2. Make the fix, e.g. `git tag -f -s v4 <sha> -m "<reason>"` then `git push --force origin refs/tags/v4`.
3. Set the ruleset back to **Active** straight away.
4. Note the move and its reason on the issue or PR it fixes. The next release moves `v4` again through the bot.

The ruleset's history records both toggles.

### 9.3 Auto-merge

Repo-level "Allow auto-merge" toggle is **ON** (enabled by the bootstrap workflow). Auto-merge is opt-in per PR — each PR's author clicks "Enable auto-merge" to activate it. Effective gating per branch:

- **PRs targeting `next`** (contributor PRs): author enables auto-merge → fires when required approvals + checks pass.
- **PRs targeting `master`** (release PRs from `next`): maintainer leaves auto-merge OFF — releases are always a manual click (see §3 non-goals). Rulesets enforce the prerequisites (required approvals + checks, plus Copilot review if enabled in the generator).
- **PRs targeting `hotfixes`**: maintainer leaves auto-merge OFF — hotfix work is reviewed manually. If the consumer enables Code Owner review (§9.1 question 2) and maintains a `CODEOWNERS` file, that adds a hard gate; otherwise it's convention only.

## 10. Resolved questions + remaining open ones

### 10.1 Resolved

| Question                                             | Decision                                                                                                                                                                                                               | Notes        |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| PR title normalizer scope                            | Runs on all contributor PRs to `next` AND `hotfixes`. Skips bot-authored PRs. Skips PRs already targeting `master` (release PRs own their own title).                                                                  | §6.4         |
| Title normalizer re-fire prevention                  | Fires on `opened` + `synchronize` only. Idempotent via hidden HTML markers. No re-fire if title already conforms. Silent on `synchronize` rewrites (no comment spam).                                                  | §6.4         |
| Default branch                                       | **Stays as `master`.** PR target redirection handled invisibly by `local-pr-target-redirector.yml` (§6.5). Alternative (change default to `next`) is supported but not required.                                       | §6.5         |
| Solo-maintainer opt-out for "review from non-author" | **No workflow change needed** — GitHub's branch protection has a "Require approval from someone other than the last pusher" toggle. Solo maintainers leave it off and set required reviewers to 0. Per-repo setting.   | §9           |
| Pending-release reminder thresholds                  | **Configurable via workflow inputs** in `local-pending-release-reminder.yml`. Defaults: 14 days (next), 3 days (hotfix).                                                                                               | §6.6         |
| Co-author trailer in squash commits                  | **Accept it.** No automatic way to strip co-authors for GitHub-UI-clicked merges. Manual edit of the squash dialog is the only suppression path. Bot co-author is redundant but not wrong. Documented in CONTRIBUTING. | This section |
| Auto-merge enabled?                                  | Repo-level "Allow auto-merge" = ON. Per-branch effective gating via branch protection (§9). PRs to `next` can auto-merge; PRs to `master` / `hotfixes` effectively can't (require manual maintainer review).           | §9           |

### 10.2 Resolved in this revision

| Question                                | Decision                                                                                                                                                                                                                                                                                                                |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bot-detection mechanism (no markers)    | Use `pull_request.user.type == "Bot"` from the event payload. GitHub already stamps every bot account with this property. No PR-body marker needed.                                                                                                                                                                     |
| Title-rewrite idempotency (no markers)  | Check current title against the conventional-commit regex. If it already matches with the correct-or-higher type, exit. Re-fires on `synchronize` become no-ops once the title conforms.                                                                                                                                |
| Comment dedup (no markers)              | Query the PR's comments via `GET /issues/{n}/comments`, scan for a sentinel phrase from a prior bot comment. If present, skip.                                                                                                                                                                                          |
| `release[!]?:` escape hatch             | A plain `release: vX.Y.Z` commit that is the last commit in the range sets the version, overriding every other commit (§5.3, "Setting the version with a `release:` commit"). A release commit elsewhere in the range only sets the version when it is the only commit; otherwise the automatic bump algorithm applies. |
| Conflict with sibling during auto-merge | GitHub's auto-merge holds the PR open when there's a merge conflict — it can't fire. Contributor must resolve (rebase or merge) before auto-merge can complete. No special handling needed in our workflows.                                                                                                            |

### 10.3 Still open

1. **First-time bootstrap workflow (`local-v4-bootstrap.yml`).** Slimmer scope now that branch protection is handled by the static ruleset generator (§9). Concrete sketch:
   - **Trigger:** `workflow_dispatch` (manual, run once per repo migration)
   - **Inputs:** `next_branch_name` (default `next`), `hotfix_branch_name` (default `hotfixes`), `dry_run` (default `true`)
   - **Steps:**
     1. Create `next` branch from master HEAD (no-op if exists)
     2. Create `hotfixes` branch from master HEAD (no-op if exists)
     3. Enable "Allow auto-merge" at the repo level via `PATCH /repos/{owner}/{repo}` (`allow_auto_merge: true`)
     4. Optionally check in v4 workflow stubs to `.github/workflows/` (skip if already present)
     5. Summary report with a link to the ruleset generator (§9) and the post-import bypass-list step
   - **Branch protection is NOT applied by this workflow.** §9's static generator emits the JSONs; consumer imports them manually via the GitHub UI and adds the bot to the bypass list of `next` and `hotfixes`.
   - **Idempotent:** running twice should be a no-op.
   - **Reversible:** does NOT delete existing v3 workflows. Repo can run v3 and v4 in parallel until ready to fully cut over.

<!-- (resolved: docs/migration/v3-to-v4.md is written all-at-once as part of §11 PR 6 — see §11) -->

## 11. Migration plan

Six PRs in sequence, each independently shippable:

| #   | PR                                                     | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                      | Releasable on its own?   | Status                               |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ | ------------------------------------ |
| 1   | **Foundation actions**                                 | Add `compute-highest-commit-type`, `normalize-pr-title`, `redirect-hotfix-pr`, `force-reset-branch`, `merge-master-into-branch`. Wire none of them yet.                                                                                                                                                                                                                                                                                    | Yes — additive           | ✅ shipped v3.3.0                    |
| 2   | **`@v3` parallel: PR title normalizer**                | Add `local-pr-title-normalizer.yml` for v3 repos. Backportable feature.                                                                                                                                                                                                                                                                                                                                                                    | Yes — useful even pre-v4 | ✅ shipped v3.4.0                    |
| 3   | **v4 core workflows**                                  | `local-next-release.yml`, `local-next-reset.yml`, refactored `update-release-pr` with `mode: persistent`. Tag as `@v4` rolling.                                                                                                                                                                                                                                                                                                            | Yes — new major opt-in   | ✅ shipped (v4 preview → v4.0.0 cut) |
| 4   | **v4 hotfix lane**                                     | `local-hotfixes-release.yml`, `local-hotfix-redirector.yml`; extend `local-next-reset.yml` with the wait-for-tags gate + hotfixes reset + §7.2 merge-into-next.                                                                                                                                                                                                                                                                            | Yes — additive           | ✅ shipped (v4 preview → v4.0.0 cut) |
| 5   | **v4 pending-release reminder**                        | `local-pending-release-reminder.yml` + the `pending-release-reminder` action.                                                                                                                                                                                                                                                                                                                                                              | Yes — additive           | ✅ shipped (v4 preview → v4.0.0 cut) |
| 6   | **v4 bootstrap + ruleset generator + migration guide** | `local-v4-bootstrap.yml` (slim — branch creation + repo toggle, no branch protection). `data/rulesets/{master,next,hotfixes}.json` templates. `docs/tools/ruleset-generator/` static site. `docs/migration/v3-to-v4.md`. Top-level `README.md` + root dev/test cleanup. **Done at the deliberate cut:** decommissioned `workflow-sync-open-release-prs.yml` + `local-sync-release-prs.yml`; swapped this repo's `@v3`→`@v4` refs (v4.0.2). | Final v4 cut             | ✅ shipped — v4.0.0 cut              |

Each step ships against `@v4` (rolling major tag). CLDMV repos cut over individually by swapping their workflow files from `@v3` to `@v4` references — older example files remain in git history for reference. `@v3` stays as an immutable tag indefinitely; not actively maintained after v4.0.0.

**`@v4` stability:** PRs 3–5 were an additive preview on `@v4`; the line became **stable when PR 6 landed and v4.0.0 was formally cut**. `@v4` now tracks the latest release (the v4.1.x line) and is the recommended pin.

**How the major was cut (learned the hard way):** v4.0.0 was opened with a **`feat!:` breaking commit**, _not_ an explicit `release: v4.0.0` escape-hatch commit. A content-bearing `release:` commit double-prefixes the PR title (`release: v4.0.0 - v4.0.0 - …`) and yields an empty changelog — release commits are filtered out of the changelog range. A breaking `feat!:` is the correct way to open a new major: it computes the major bump _and_ populates the changelog from the commit itself.

Migration doc (`docs/migration/v3-to-v4.md`) is written **all at once** as the final step of PR 6 — written for internal institutional memory, not external consumer hand-holding.

## 12. Out of scope (deferred)

- **Cross-repo release coordination.** v4 still operates per-repo.
- **Replacing GitHub's auto-merge with a custom workflow.** §4 covers this — global allow-auto-merge + branch protection is sufficient.
- **Strict commit-signature enforcement on contributor commits.** Already covered by GPG enforcement rules per-repo.

## 13. Approval checklist

Before any PR for this work begins:

- [x] Branch names confirmed (`next`, `hotfixes`)
- [x] §7.2 hotfix-while-next-has-work resolution: option B (merge master into next) approved
- [x] §10.1 questions resolved
- [x] Branch protection JSON shape (§9) approved
- [x] Migration sequence (§11) approved
- [x] §10.3 still-open questions resolved
