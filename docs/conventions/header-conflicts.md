# Header-only conflicts

Every PR runs `@cldmv/fix-headers`, so two PRs that touch the same file both rewrite its `@Last modified time` and `@Last modified by` lines. Once one of them merges into `next` (or `hotfixes`), the other conflicts on exactly those lines, even when the real changes don't overlap. `header-conflicts.yml` resolves those conflicts automatically.

## What it does

On every push to `next` or `hotfixes`, and on a manual dispatch, it checks each open PR into that branch and resolves what it finds. A push to a PR into `next` or `hotfixes` (`pull_request: synchronize`) is **read-only**: it checks just that PR, posts the usual comment when the merge conflicts, and never publishes a merge commit or restores an approval — resolution lands on the next push to the integration branch (or a manual dispatch), not on the PR's own synchronize. The steps below describe the push/dispatch path:

1. It merges the base into the PR's head locally (`git merge-tree`, no checkout changes).
2. If the merge is clean, nothing happens. GitHub's own "Update branch" covers that case.
3. If every conflict is a content conflict whose hunks hold only `@Last modified` lines on both sides, each hunk keeps the side with the later `@Last modified time`, taking that side's `time` and `by` lines together. A tie, or a hunk where only `@Last modified by` differs, keeps the PR's side.
4. The merge commit (`Merge branch 'next' into <branch>`, parents: the PR head, then `next`) is published through the Git Data API with the bot App's token. (Push/dispatch path only.) GitHub signs it, and the branch update is a fast-forward: if the branch moved in the meantime, the update is refused and a later run tries again.
5. If the merge dismissed a human approval, it's restored (see [Approvals](#approvals)).
6. Any other conflict gets one comment listing the files and reasons, then nothing else. A hidden marker keeps it to one comment per PR and `next` commit, so further pushes to a PR that still conflicts don't add more.

It skips:

- draft PRs;
- PRs from forks, since an installation token can't update a fork's branch (on a PR push the run stops before any secret is read, so fork and Dependabot runs, which get no secrets, don't fail);
- `dependabot/*` and `copilot/*` branches, because a foreign push stops those bots from managing their own PRs;
- branches cut from `next` before its last release that carry commits from other, already-merged PRs. Merging `next` into those would ship released work twice, so they get a comment asking for a rebase onto the current `next`. These are the branches a release leaves behind (see [release-flow-v4.md](release-flow-v4.md)).

## Why a merge, not a rebase

A rebase rewrites the contributor's signed commits and needs a force-push onto their branch. A merge commit leaves them untouched, and nothing downstream sees it: `get-commit-range` and `generate-comprehensive-changelog` skip commits with two or more parents. So the feature-pr body, the PR title normalizer and the release changelog are unchanged, and the release squash folds the commit away on `master`.

## Approvals

The rulesets set `dismiss_stale_reviews_on_push`, so the bot's merge dismisses existing approvals. A second App, `cldmv-approver`, puts one back. The bot can't do it itself: `cldmv-bot` opens the PRs, and GitHub refuses an approval from a PR's author.

The approval is restored only when, right before the merge, a person (not a bot) had approved exactly the PR's head at that moment, and no reviewer has changes requested. Each reviewer's latest approve, request-changes or dismissal counts; comments don't. Before approving, the run checks again that the PR's head is still the merge commit and that no change request has arrived. The restored review names who approved and which commit.

An approval the approver App restored doesn't count as a human approval. If `next` moves again and a second header-only merge is needed before anyone re-approves, that one isn't restored.

Without the approver App secrets, only this step is skipped: the conflicts are still resolved and the merge still lands, and the run logs `approver not configured; approval not restored`. If the secrets are set but the App token can't be created, the merges still land and the run fails afterwards, listing each approval it couldn't restore.

## Setup

Copy `examples/individual-repo-workflows/automation/header-conflicts.yml` to `.github/workflows/header-conflicts.yml`. It needs no per-repo changes.

- `CLDMV_BOT_APP_CLIENT_ID` and `CLDMV_BOT_APP_PRIVATE_KEY` (org secrets, required). The token requests contents, workflows, pull requests and issues, so a merge that brings in `.github/workflows` changes can still update the branch.
- `CLDMV_APPROVER_CLIENT_ID` and `CLDMV_APPROVER_PRIVATE_KEY` (org secrets, optional): the `cldmv-approver` App, with only Pull requests (write) and Metadata (read), installed on the repo. Its token requests pull requests only.

There is no schedule. A PR whose branch moved while a run was updating it is retried on its next push or the next merge into the base.

`workflow_dispatch` takes `pr`, to check one PR, and `dry_run`, to report without pushing, commenting or approving.
