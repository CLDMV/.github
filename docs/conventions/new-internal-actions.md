# Adding a new internal action or reusable workflow

This repo runs its own CI, release and publish through the `local-*` workflows. They call the reusable workflows from the pushed commit, but every `uses: CLDMV/.github/...@v4` inside those reusables comes from the `v4` tag, which is the last release. A new action or reusable workflow isn't on `v4` until the release that adds it ships, so a `@v4` reference to it fails this repo's own runs at job setup:

```text
Can't find 'action.yml', 'action.yaml' or 'Dockerfile' for action 'CLDMV/.github/.github/actions/<path>@v4'.
```

GitHub downloads every action a job names when the job starts, even when the step that uses it is skipped. Consumers aren't affected, since they get the reusable and the action from the same tag. v4.56.0's publish run hit this with `common/steps/shard-command` (#705).

This only affects files this repo's own runs take from the pushed commit: every workflow with a trigger other than `workflow_call` (the `local-*` workflows and the like), and the reusable workflows and actions they reach through `./`. Every other file, such as `workflow-ci.yml` or a composite action only referenced `@v4`, is loaded from a tag together with what it calls, so its `@v4` references are checked against the working tree, which becomes `v4`. Pin-then-flip is only needed for a reference in the first group.

## Pin, then flip

1. **Pin.** In the change that adds the action, reference it by a `next` commit SHA that already has it. If the pinned file itself references another new action `@v4`, pin that one too, inside the pinned commit:

   ```yaml
   uses: CLDMV/.github/.github/actions/common/steps/my-new-action@<40-char next sha> # pinned until the next release, then @v4
   ```

   Push the action first (or use the SHA of an earlier commit on the branch that has it), then point the reference at that commit. Consumers resolve the SHA as well, so nothing else changes for them.

2. **Ship.** The release moves `v4` to a commit that has the action.

3. **Flip.** In the next release, change the pin back to `@v4`.

`🧪 Validate workflows + actions` (`scripts/validate-action-refs.mjs`) enforces both halves:

- `not-on-release-tag` (error): a `@v4` reference to a path the `v4` tag doesn't have yet. Pin it as in step 1.
- `not-at-pinned-ref` (error): a SHA pin to a commit that doesn't have the path.
- `pin-on-release-tag` (warning): a SHA pin whose path is on `v4` now, and whose inputs `v4`'s copy all takes. The message says whether `v4`'s copy is the same as the pinned one; if it is, flip it back to `@v4`, and if not, flip once `v4` has what you pinned for.
- `missing-workflow` (error): a called workflow that doesn't exist in the working tree (a typo, or one deleted here), or exists without a `workflow_call` trigger. This covers `./` calls too. A missing action is `missing-action`. At a ref, a workflow without `workflow_call` counts as missing there.
- `not-at-ref` (error): a reference to another tag or branch (`@next`, `@v4.55.0`) that doesn't have the path.
- `unknown-ref` (error): a ref that isn't a tag, branch or commit in this repo.
- `input-not-on-ref` (warning): an input passed to an action `@v4` that the working-tree copy declares but `v4`'s copy doesn't. This repo's own runs ignore it until the release; pin a commit that has it if they need it.
- `input-not-at-ref` (error): the same for a SHA pin or another ref, where no release will fix it, and for any reusable workflow, since GitHub rejects a call that passes an undeclared input ("Invalid input"). Pin a commit whose copy declares it.
- `invalid-input` (error): an input the copy that runs doesn't declare. That's the copy at the ref for a SHA pin or another ref (`@next`, `@v4.55.0`) and for a reusable workflow called `@v4` from a file in the first group above; the working-tree copy for `./` calls and for `@v4` calls from other files. It also covers an input `v4`'s copy of a reusable workflow still declares but the working tree dropped, since the call fails once a release moves `v4`.
- `nested-not-on-release-tag` (error): a pinned action or reusable workflow whose own pinned copy references something `@v4` that `v4` doesn't have yet. The pinned copy runs from its commit, but its `@v4` references still come from the tag, so pin those in the pinned commit too.
- `nested-input-not-on-release-tag` (error for a reusable workflow, warning for an action): the pinned copy passes an input to something `@v4` that `v4`'s copy doesn't declare.
- `nested-bad-pin` (error): the pinned copy pins something to a commit that doesn't exist or doesn't have the path.
- `nested-input-not-at-pinned-ref` (error): the pinned copy pins something and passes it an input that copy doesn't declare.

`./` workflow calls inside a pinned copy load from the same commit, so they're followed the same way. These nested checks also run for a pin in a file that only runs from a tag. There the pinned copy's `@v4` references are checked against the working tree, since that's what `v4` will be when those files run.

- `fetch-failed` (error, once per ref): the validator couldn't read the ref from `origin` (or from GitHub when `origin` isn't CLDMV/.github, such as a fork), so it couldn't check anything at that ref. Re-run it.

The validator fetches what it needs into a scratch ref namespace and deletes it at the end of the run (Ctrl-C, SIGTERM and a closed terminal included), so it never moves your local tags or branches. It only fetches at depth 1 in a clone that's already shallow, and afterwards takes the commits it fetched back out of `.git/shallow`, unless something else in the clone now reaches them.

A local run reads tags and branches from CLDMV/.github, but a SHA pin to a commit already in your clone (an unpushed commit, or one fetched from a fork) is taken from your clone without asking GitHub. CI's fresh checkout has no such commits, so CI's result is the one that counts.

The same applies to a new reusable workflow called with `uses: CLDMV/.github/.github/workflows/<file>.yml@v4`.
