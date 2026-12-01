# Header-only conflicts

Every PR runs `@cldmv/fix-headers`, so two PRs that touch the same file both rewrite its `@Last modified time` and `@Last modified by` lines. Once one of them merges into `next` (or `hotfixes`), the other conflicts on exactly those lines, even when the real changes don't overlap. `header-conflicts.yml` resolves those conflicts automatically.

## What it does

On every push to `next` or `hotfixes`, and on a manual dispatch, it checks each open PR into that branch:

1. It merges the base into the PR's head locally (`git merge-tree`, no checkout changes).
2. If the merge is clean, nothing happens. GitHub's own "Update branch" covers that case.
3. If every conflict is a content conflict whose hunks hold only `@Last modified` lines on both sides, each hunk keeps the side with the later `@Last modified time`, taking that side's `time` and `by` lines together. A tie, or a hunk where only `@Last modified by` differs, keeps the PR's side.
4. The merge commit (`Merge branch 'next' into <branch>`, parents: the PR head, then `next`) is published through the Git Data API with the bot App's token. GitHub signs it, and the branch update is a fast-forward: if the branch moved in the meantime, the update is refused and a later run tries again.
5. Any other conflict gets one comment listing the files and reasons, then nothing else. A hidden marker keeps it to one comment per head and base pair.

It skips:

- draft PRs;
- PRs from forks, since an installation token can't update a fork's branch;
- `dependabot/*` and `copilot/*` branches, because a foreign push stops those bots from managing their own PRs;
- branches cut from `next` before its last release that carry commits from other, already-merged PRs. Merging `next` into those would ship released work twice, so they get a comment asking for a rebase onto the current `next`. These are the branches a release leaves behind (see [release-flow-v4.md](release-flow-v4.md)).

## Why a merge, not a rebase

A rebase rewrites the contributor's signed commits and needs a force-push onto their branch. A merge commit leaves them untouched, and nothing downstream sees it: `get-commit-range` and `generate-comprehensive-changelog` skip commits with two or more parents. So the feature-pr body, the PR title normalizer and the release changelog are unchanged, and the release squash folds the commit away on `master`.

## Approvals

The rulesets set `dismiss_stale_reviews_on_push`, so the bot's merge dismisses existing approvals. Restoring a human approval automatically needs a second App: GitHub refuses an approval from a PR's author, and `cldmv-bot` opens the PRs. Until that App exists, the PR needs a fresh approval.

## Setup

Copy `examples/individual-repo-workflows/automation/header-conflicts.yml` to `.github/workflows/header-conflicts.yml`. It needs the org's `CLDMV_BOT_APP_CLIENT_ID` and `CLDMV_BOT_APP_PRIVATE_KEY` secrets, and no per-repo changes. The token requests contents, workflows, pull requests and issues, so a merge that brings in `.github/workflows` changes can still update the branch.

The hourly schedule in the template is commented out. Uncomment it to also catch a PR that moved while a push-triggered run was checking it; otherwise that PR is retried on the next merge into the base.

`workflow_dispatch` takes `pr`, to check one PR, and `dry_run`, to report without pushing or commenting.
