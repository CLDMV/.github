# Adding a new internal action, reusable workflow or input

This repo uses its own workflows. Consumers call the `workflow-*` entry points at `@v4`, and every `uses: CLDMV/.github/...@v4` inside them resolves to the `v4` tag, the last release. This repo's own CI, release and publish run through the `local-*` workflows instead. Those call the reusables with `./`, so they run the commit being pushed or released, and `self-release-same-ref.test.mjs` keeps each local copy in step with its entry point.

The one gap is a reference _inside_ a reusable or composite to something that isn't on `v4` yet: a new action, a new reusable, or a new input passed to one. That reference still resolves at `@v4`, so this repo's own run fails at job setup until a release moves `v4`:

```text
Can't find 'action.yml', 'action.yaml' or 'Dockerfile' for action 'CLDMV/.github/.github/actions/<path>@v4'.
```

Consumers aren't affected, since they get the reusable and the action from the same tag. This is a known effect of the repo using its own workflows, and it clears itself.

## What to do

- **Never pin a CLDMV/.github reference to a commit SHA**, and never to a branch or another tag. Internal references are always `@v4` (or `./` from a `local-*` workflow).
- **Ship it and re-run.** Merge the change with its `@v4` references. When the release that carries it publishes, the pipeline tags it and moves `v4` even if a later job of that run failed at setup. Check that `git ls-remote origin 'refs/tags/v4^{}'` is on the release commit, then re-run the failed jobs. They pass against the new `v4`.
- **The release-PR opener is the exception.** `workflow-next-release.yml` and `workflow-hotfixes-release.yml` must run for anything to ship, so they can't wait for a release to heal them. Don't reference a new action or input from the opener in the same change that adds it. Ship it in an earlier release first, then reference it. When the opener needs new code of ours in the same release, check this repo out at the commit the workflow runs from (`actions/checkout` with `repository: ${{ job.workflow_repository }}`, `ref: ${{ job.workflow_sha }}`, its own `path`, a sparse checkout of `.github/actions`, `persist-credentials: false`) and run the script with `node`, as `find-own-pull` does. Self-hosted runners need version 2.334.0 or later for the two `job` properties. The caller's checkout cleans the workspace, so run it before that or check ours out after it, and keep the folder out of any `git add -A`.

## What the validator checks

`🧪 Validate workflows + actions` (`scripts/validate-action-refs.mjs`) reads every `uses: CLDMV/.github/...` reference in the workflows and actions:

- `sha-pin` (error): a reference to CLDMV/.github at anything but `@v4`, such as a commit SHA (full or short), a branch or another tag. It is reported whether or not the ref resolves, and needs no network. It also runs over the templates under `examples/`, since consumers copy them; no other check does.
- `not-on-release-tag` (warning): an `@v4` reference to a path the `v4` tag doesn't have yet, from a file this repo's own runs take from the pushed commit (every workflow with a trigger other than `workflow_call`, and the reusables and actions they reach through `./`). The run fails at job setup until a release moves `v4`; once `v4` is on the release commit, re-run the failed jobs.
- `input-not-at-ref` (warning): an input passed to a reusable workflow `@v4` that the working-tree copy declares but `v4`'s copy doesn't. GitHub rejects the call ("Invalid input") until a release moves `v4`.
- `input-not-on-ref` (warning): the same for an action, where the input is ignored until then.
- `invalid-input` (error): an input `v4`'s copy of a reusable workflow still declares but the working tree dropped. This one doesn't heal: the call starts failing once a release moves `v4`, so drop the input from the call or restore it in the reusable.
- On the release-PR opener path, `not-on-release-tag`, `input-not-at-ref` and `input-not-on-ref` are errors. The path is `workflow-next-release.yml`, `workflow-hotfixes-release.yml`, the `local-*` workflows that call them, and everything those reach through `./`. Files the opener loads at `@v4` come from the tag, so a gap there is reported in the file that holds the `@v4` reference, which is already on the path. The message says: the release-PR opener can't wait for a release to heal it, so ship the new action or input in an earlier release first, then reference it.
- `invalid-input` (error): an input the copy that runs doesn't declare, for a `./` call and for any other input declared nowhere (a typo).
- `missing-workflow` (error): a called workflow that doesn't exist in the working tree (a typo, or one deleted here), or exists without a `workflow_call` trigger. This covers `./` calls too. A missing action is `missing-action`. On `v4`, a workflow without `workflow_call` counts as missing.
- `unknown-ref` (error): `v4` isn't a tag, branch or commit in this repo.
- `fetch-failed` (error, once per ref): the validator couldn't read `v4` from `origin` (or from GitHub when `origin` isn't CLDMV/.github, such as a fork), so it couldn't check anything at that ref. Re-run it.

Files that are only ever loaded from a tag together with what they call, such as `workflow-ci.yml` or a composite only referenced `@v4`, have their `@v4` references checked against the working tree, which becomes `v4`.

The validator fetches what it needs into a scratch ref namespace and deletes it at the end of the run (Ctrl-C, SIGTERM and a closed terminal included), so it never moves your local tags or branches. It only fetches at depth 1 in a clone that's already shallow, and afterwards takes the commits it fetched back out of `.git/shallow`, unless something else in the clone now reaches them.
