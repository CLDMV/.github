# Lint & format: post-merge CI autofix + precommit hook

CLDMV CI applies lint and format fixes **post-merge, on the integration branch** — when a feature PR merges into `next` (or `hotfixes`), CI runs the fixers and opens (or updates) one rolling **pull request** per integration branch carrying the fixes. Nothing commits straight to `next` / `hotfixes`. It does **not** run on feature PRs and **not** on the release to `master`. A local **precommit hook** gives developers fast feedback by reporting and failing (never writing). Both are graceful: a repo with no lint/format scripts is unaffected.

## How the CI autofix works

The `lint-format` job (`workflow-ci.yml` → `reusable-lint-format.yml`) runs once (no matrix), gated to **`push` events on `next` / `hotfixes`** only. Four commands, each `npm run <script> --if-present` so a missing script is a no-op:

| Phase        | Default command                     | Input                  | Writes?                |
| ------------ | ----------------------------------- | ---------------------- | ---------------------- |
| Format       | `npm run format --if-present`       | `format_command`       | yes (prettier --write) |
| Lint fix     | `npm run lint:fix --if-present`     | `lint_fix_command`     | yes (eslint --fix)     |
| Format check | `npm run format:check --if-present` | `format_check_command` | no                     |
| Lint check   | `npm run lint --if-present`         | `lint_command`         | no                     |

Flow on a merge into `next`/`hotfixes`: the `fix` job runs the two writers and reports its `state` — `dirty` (fixes were produced) or `clean`. The `publish` job then commits the fixes bot-signed onto a rolling autofix branch (`style/autofix` for `next`, `style/autofix-hotfixes` for `hotfixes`) and force-pushes it, opening the pull request into the integration branch if none exists yet — one rolling PR, regenerated from the current tip on every push. On a `clean` state the publish job closes that pull request (if open) and deletes the autofix branch. The check phase fails the integration-branch build only on lint problems `--fix` couldn't resolve — a signal that unfixable code reached `next`; the pull request is the review surface for everything that WAS fixed.

Because `next` is cleaned at merge time, it's already formatted by the time the `next → master` release ships — so the release needs no lint/format step, and feature PRs aren't gated on style. Skipped on the master-sync push (next just mirrors master) and on `chore: bump version` commits.

Fixer steps are best-effort and never fail the job themselves (`eslint --fix` exits nonzero on an unfixable remainder); the check phase is the authority. Requires the `CLDMV_BOT_*` secrets (already present for the coverage badge) for the signed commit on the autofix branch and the pull-request management; the bot needs contents + pull-requests write on the repository, and pushes only ever target the autofix branch — never `next` / `hotfixes`.

Per repo you can: **opt in** by adding `format` / `lint:fix` / `lint` / `format:check` scripts (see the golden-reference `git-embedded`); **override** any command in the repo's `ci.yml` `with:` block (e.g. a monorepo-aware invocation); or **disable** a phase by setting its input to `""`.

## Precommit hook (reports and fails — does not write)

`examples/git-hooks/pre-commit` runs `lint` + `format:check` (check-only) before a commit (scoped to the staged files when the optional `lint:staged` / `format:check:staged` scripts exist, see below) and **rejects the commit** on any issue — it never modifies your tree. Install it by copying `examples/git-hooks/` into the repo's `.githooks/` and adding a `prepare` script:

```jsonc
{ "scripts": { "prepare": "node -e \"import('./.githooks/install.mjs').catch(()=>{})\"" } }
```

`prepare` fires on `npm install` — and on `npm pack` / `npm publish`. The `node -e "import('./.githooks/install.mjs').catch(()=>{})"` wrapper is required, not cosmetic: a bare `node .githooks/install.mjs` aborts pack/publish because `.githooks/` is excluded from the package `files`, so the packed tree can't resolve the module — the crash happens before `install.mjs`'s own guards run. On a normal `npm install` it still installs the hook, copying `.githooks/pre-commit` into `.git/hooks/pre-commit`.

**Why `.git/hooks` and not `core.hooksPath`:** a per-repo `core.hooksPath` shadows a global `core.hooksPath` dispatcher, silently disabling any global commit policy (no-coauthor / no-unsigned-push) for that repo. A global dispatcher chains to `.git/hooks/<name>`, so installing there composes with global policy. The installer writes to the repo's common git dir (`git rev-parse --git-common-dir`), so running it from a `git worktree` installs the hook every worktree uses. It no-ops on CI, inside `node_modules`, when the folder isn't a git checkout, and when it isn't the top of its git checkout (a folder inside another repo's tree, for example). Repo-location variables such as `GIT_DIR`, which git exports to hooks, are cleared before it asks git, so an install run from inside a hook still answers for the right repo.

**Scoping to staged files — `lint:staged` / `format:check:staged` (optional):** whole-repo `lint` and `format:check` get slow in a workspace. If `package.json` defines `lint:staged` and/or `format:check:staged`, the hook computes the staged paths (`git diff --cached --name-only --diff-filter=ACMR -z`, NUL-delimited so names with spaces are safe) and calls the script with them as arguments, `npm run lint:staged -- <paths>`, instead of the whole-repo script. Each is chosen independently: `lint:staged` replaces `lint`, `format:check:staged` replaces `format:check`, and a missing one falls back to the whole-repo script exactly as before. When nothing is staged the staged scripts are skipped. The paths reach the script through `xargs`, so a very large staged list can be split across more than one call; each call must pass, so the script shouldn't rely on seeing every path at once. The hook stays check-only: it never writes and never re-stages. A single-package repo can point them at its own tools:

```jsonc
{
	"scripts": {
		"lint:staged": "eslint --config .configs/eslint.config.mjs --no-warn-ignored",
		"format:check:staged": "prettier --config .configs/.prettierrc --check --ignore-unknown"
	}
}
```

A workspace repo can make each script a small wrapper that maps the incoming paths to their owning package and runs that package's checks. The post-merge CI autofix still runs the full `format` / `lint:fix` / check sweep on `next` / `hotfixes`, so this only narrows the local commit gate.

**Project-specific checks — `precommit:local`:** the shared hook runs `lint` + `format:check` (or their `:staged` variants), then `npm run precommit:local --if-present`. To add repo-specific pre-commit checks — a type-check, a custom audit, an inventory gate — define a `precommit:local` script and the fleet hook runs it **last, after lint/format**. Don't fork `.githooks/pre-commit` to add checks: that drops the repo off the shared hook and it drifts out of sync. Example (a type-check gate):

```jsonc
{ "scripts": { "precommit:local": "npm run types:check" } }
```

## Debugging a precommit failure

If a commit is rejected by the precommit hook on a CLDMV repo, it is one of these two checks:

- **Format** (`format:check` failed) → run `npm run format` to auto-fix, then re-stage and commit.
- **Lint** (`lint` failed) → run `npm run lint` to see the problems; fix or run `npm run lint:fix`.

Nothing else runs in the hook, so there's no need to hunt further. (CI would open the same fixes as a pull request when the change merges into `next` — the hook just keeps unformatted code out of the commit in the first place.)
