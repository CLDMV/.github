# Package manager: auto-detect, first-class pnpm, and frozen installs

The v4 pipeline resolves which package manager a repository uses and routes every install/run/exec/publish through it. npm, yarn, and pnpm are all first-class. The default is **auto-detect**, so most repos need no configuration; an npm-only repo is unaffected.

## Auto-detection

`package_manager` defaults to **`auto`** across every reusable workflow and composite action. An explicit `npm` / `yarn` / `pnpm` is honored verbatim — detection is skipped. Under `auto`, the manager is resolved from signals in the repository, in this order:

1. the **`packageManager`** field in `package.json` (the corepack standard, e.g. `"packageManager": "pnpm@9.0.0"`) — the primary signal, because workspace repos frequently commit no lockfile in-repo;
2. lockfile / workspace signals — `pnpm-lock.yaml` or `pnpm-workspace.yaml` → **pnpm**; `yarn.lock` → **yarn**; `package-lock.json` or nothing → **npm**.

A repo presenting no pnpm/yarn signal resolves to npm, so existing npm-only repos are unchanged by the `auto` default. Detection reads only the repository's own files — a repo whose pnpm setup lives in an outer/umbrella workspace must expose a local signal (a `packageManager` field is the simplest) for `auto` to pick pnpm. A repo that can't install on its own at all, because its `workspace:*` dependencies only exist inside the umbrella, uses [umbrella workspace installs](#umbrella-workspace-installs) instead.

The single source of truth is `.github/actions/npm/utilities/detect-package-manager` (`resolve.mjs` + a node action that outputs the resolved `package-manager` and a `cache` value for `actions/setup-node`).

## First-class pnpm (and yarn parity)

- **install** — `pnpm install` (`--frozen-lockfile` per the frozen rule below); pnpm/yarn are provisioned via **corepack** (bundled with Node — no third-party action, keeping the Scorecard Pinned-Dependencies check green).
- **run / exec** — script and tool invocations route through the resolved manager (`pnpm run …`, `pnpm exec` / `pnpm dlx`), a no-op for npm.
- **pack / publish** — the package is packed with the resolved manager (`pnpm pack` rewrites `workspace:*` dependencies to real versions in the tarball), then published from that packed artifact with `npm publish` for every manager, with `--provenance` on public npm packages. Every generated publish command also passes `--ignore-scripts` — see [Publishing from the build artifact](#publishing-from-the-build-artifact).
- **setup-node cache** — the cache key is manager-aware for npm/yarn (with a lockfile); pnpm store caching is intentionally left off for now to avoid `actions/setup-node`'s pre-install pnpm ordering failure. This is a caching optimization, not a correctness gap.

## Frozen installs are the CI default

CI installs are **frozen/reproducible** by default — they install exactly the committed lockfile and never mutate it:

| Manager | Frozen (default)                 |
| ------- | -------------------------------- |
| npm     | `npm ci`                         |
| pnpm    | `pnpm install --frozen-lockfile` |
| yarn    | `yarn install --frozen-lockfile` |

A repository on CI is therefore expected to commit its lockfile. If a lockfile is absent, the frozen install fails loudly — that is the intended signal (commit the lockfile), not something to paper over. Metadata-only packages (no dependencies and no lockfile, e.g. this `.github` repo) are detected and skipped, so they never reach a frozen install.

### Opting out: `CLDMV_SKIP_FROZEN_LOCKFILE`

The only way to switch a repository to a plain, lockfile-mutating install (`npm install` / `pnpm install` / `yarn install`) is the repository (or organization) **Actions variable** `CLDMV_SKIP_FROZEN_LOCKFILE`:

```text
# repo Settings → Secrets and variables → Actions → Variables
CLDMV_SKIP_FROZEN_LOCKFILE = 1
```

Set it to a truthy value (`1` / `true` / `yes`) to opt out; unset (the default) means frozen. It is read at every install site — including the release/publish path — via the `vars` context, so no consumer workflow files need editing to use it.

This is a deliberate escape hatch for the rare repository that genuinely cannot commit a lockfile. It is **strongly discouraged**: a non-frozen install is not reproducible and undermines the point of a CI/release pipeline. Prefer committing a lockfile. Do not set this variable unless there is a specific, documented reason to.

## Umbrella workspace installs

Some repos can't be installed on their own. The CLDMV/electron apps (claude-launcher, jellytagger and the other members) have no lockfile of their own and depend on `workspace:*` packages (`@cldmv/rummage`, `@cldmv/rummage-ext-*`, their own `*-ext-*`) that only resolve inside the CLDMV/electron umbrella pnpm workspace. A frozen install of the repo alone can't work for them, and `CLDMV_SKIP_FROZEN_LOCKFILE` is not a fix: the install has to come from the umbrella's lockfile.

Workspace mode does that. Set `workspace_repo` on the caller and every install in the run (the CI matrix, the extra-OS, prebuild, extra-OS test (`extra_test_os`, not on Windows) and browser jobs, type check, docs check, lint & format, both coverage jobs, and both bundle-size builds) switches from the normal install to this:

1. A `contents: read` bot App token is minted (fine-grained, nothing else).
2. The umbrella repo is fetched into `$RUNNER_TEMP/cldmv-workspace`, and each `workspace_members` repo into its folder inside it.
3. This checkout (the commit under test, e.g. the PR head) is moved to `workspace_path` inside the umbrella, and `$GITHUB_WORKSPACE` becomes a symlink to that folder. Every later step still runs from `$GITHUB_WORKSPACE`, so build, test, coverage and lint run from the member's own folder, and repo-relative paths (`coverage/coverage-summary.json`, the badge, `dist/`) resolve as before.
4. `pnpm install --frozen-lockfile` runs at the umbrella root, against the umbrella's `pnpm-lock.yaml`. pnpm comes from corepack and the umbrella's `packageManager` field.

A post step moves the checkout back to `$GITHUB_WORKSPACE` and removes the umbrella at the end of the job.

| Input                   | What it does                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace_repo`        | The umbrella, `owner/repo[@ref]` (e.g. `CLDMV/electron`). No ref = its default branch. It must have `pnpm-workspace.yaml` and `pnpm-lock.yaml` at its root. Empty (the default) = the normal install.                                                                                                                                                                                                |
| `workspace_path`        | The folder this repo occupies inside the umbrella, e.g. `claude-launcher` or `stratax/stratax-ext-tasks`. Empty = the repo name.                                                                                                                                                                                                                                                                     |
| `workspace_members`     | The other repos this one needs, one per line: `owner/repo[@ref] [path]`. The ref defaults to `dev` (the members' dev trunk, the same branch jellytagger's `web-boot.yml` builds against) and the path to the repo name. Blank lines and `#` comments are ignored.                                                                                                                                    |
| `workspace_install_env` | Extra environment for the pnpm install only, one `KEY=VALUE` per line, e.g. `ELECTRON_SKIP_BINARY_DOWNLOAD=1` when no step needs the Electron binary. The install environment drops the step inputs and credential variables (anything ending in `_TOKEN`, `PRIVATE_KEY` or `PASSPHRASE`), so private-registry auth (`NODE_AUTH_TOKEN`, `NPM_TOKEN`) has to come in through `workspace_install_env`. |

`workflow-ci.yml` and `reusable-bundle-size.yml` take these inputs; `workflow-ci.yml` passes them on to the reusables it calls.

Example for claude-launcher's `ci.yml` (it needs `@cldmv/rummage` and the `rummage-ext-*` packages, which all live in CLDMV/rummage; its own `packages/*` come with its checkout):

```yaml
jobs:
  ci:
    uses: CLDMV/.github/.github/workflows/workflow-ci.yml@v4
    with:
      package_name: "@cldmv/claude-launcher"
      build_command: "npm run build:web"
      coverage_build_command: "npm run build:web"
      workspace_repo: "CLDMV/electron"
      workspace_path: "claude-launcher"
      workspace_members: |
        CLDMV/rummage
      workspace_install_env: |
        ELECTRON_SKIP_BINARY_DOWNLOAD=1
    secrets:
      BOT_APP_CLIENT_ID: ${{ secrets.CLDMV_BOT_APP_CLIENT_ID }}
      BOT_APP_PRIVATE_KEY: ${{ secrets.CLDMV_BOT_APP_PRIVATE_KEY }}
      # …the rest of the template's secrets
```

Rules and limits:

- **The install is always frozen.** There is no fallback to a mutating install, and `CLDMV_SKIP_FROZEN_LOCKFILE` is not read on this path. A missing umbrella lockfile fails the step before anything moves; an out-of-date one fails the install with pnpm's `ERR_PNPM_OUTDATED_LOCKFILE`. A change to a member's dependencies therefore needs the umbrella's `pnpm-lock.yaml` updated (on its default branch, or on a branch named with `workspace_repo: CLDMV/electron@<branch>`) before the member's CI goes green.
- **Only the listed repos are checked out.** pnpm installs the workspace packages that are present and skips the rest of the lockfile's importers, so list every repo whose packages this one imports (directly or through another member). A missing one shows up as an unresolved `workspace:*` package in the install.
- **Same owner, private repos via the bot App.** The umbrella and every member must be in the calling repo's owner, because the App token is minted for that owner. The caller must pass `BOT_APP_CLIENT_ID` / `BOT_APP_PRIVATE_KEY` (the standard template already does). Fork PRs get no secrets, so their runs can't fetch private members and fail at the install.
- **Linux and macOS runners only.** The checkout is relinked with a symlink, which Windows runners don't support.
- **The bundle-size base build** treats a failed umbrella install as "no baseline" (the umbrella lockfile follows the current members, not the PR base), the same as a failed base build.

Not covered:

- **Publish.** The npm / GitHub Packages publish isn't wired for workspace mode, on purpose. A package packed from inside the umbrella has its `workspace:*` dependencies rewritten to versions of packages that aren't published (`@cldmv/rummage`), so the tarball can't be installed by anyone. An umbrella member that only needs the tag and GitHub Release should call `workflow-publish.yml` with `node_project: false`, `publish_to_npm: false`, `publish_to_github_packages: false` and `release_source_only: true`, which installs nothing.
- **Release-PR opening/updating** (`next-release.yml` / `hotfixes-release.yml`) still installs the repo on its own; workspace mode doesn't reach those actions yet.

## Publishing from the build artifact

The publish jobs never run in the repo checkout. `build-and-test` runs `build_command`, then packs with the resolved manager (`npm pack` / `pnpm pack` / `yarn pack`), expands the tarball into `package-contents/`, and uploads it; the publish jobs download that artifact and publish from it. That directory has no `node_modules` and no lockfile, and nothing left to build.

So the default publish command — for both npm and GitHub Packages, with any package manager — is `npm publish` and passes `--ignore-scripts`:

| Target          | Public repo                                                 | Private repo                                       |
| --------------- | ----------------------------------------------------------- | -------------------------------------------------- |
| npm             | `npm publish --access public --ignore-scripts --provenance` | `npm publish --access restricted --ignore-scripts` |
| GitHub Packages | `npm publish --access public --ignore-scripts`              | `npm publish --access restricted --ignore-scripts` |

`--provenance` makes npm sign provenance for the exact file the registry serves. The release gets that proof as `<tarball>.intoto.jsonl` (`reusable-provenance.yml`). `reusable-attest.yml`, the `provenance` job in the publish template, signs only the tarballs npm has no proof for (for example a repo that publishes only to GitHub Packages), so a package never gets two proofs. Both workflows look at what the release already carries, and neither writes over a file for the same package. A repo on npm needs `reusable-provenance.yml` (`security/provenance.yml`) to get npm's file on the release.

The npm CLI is used even for pnpm and yarn repos: the manager-specific work (resolving `workspace:*`) already happened at pack time, `pnpm publish` refuses to run from the artifact directory because its git checks see the untracked files, and the publish jobs don't provision pnpm or yarn. Without `--ignore-scripts`, lifecycle scripts such as `prepack` or `prepublishOnly` would fire a second time inside the artifact, and any that need devDependencies — a bundler build behind `"prepack": "npm run build"`, for example — fail with `command not found` and abort the publish. A repo does not need to guard its own `prepack` against this.

The publish step runs the command as given against the package folder, as it always did. The command is run without a shell: the text is split on whitespace and started as a program with arguments, so quoting, escapes, `$` variables, globs, `~`, redirects, `&`, `|`, `;`, `#`, a newline and a leading `VAR=value` are refused with an error before anything is published, for the generated command and for a custom one alike. npm has no way to pass an argument that contains a space through such a command; set options like that in the package's `publishConfig` instead.

For signing, the publish-package action has two more steps around the publish. Both have `continue-on-error: true`; composite steps take no `timeout-minutes`, so each script enforces its own limits.

- **Pack step**, just before the publish: removes any `.npmrc`, runs `npm pack --ignore-scripts` on the same folder with no registry token in that process and a 3 minute limit, and outputs the packed file's path. Skipped on a dry run.
- **Publish step**: as described above; it writes its outputs and exit code on its own.
- **Match step**, after the publish, only when it succeeded (or found the version already published) and it is not a dry run:
  - it asks the registry for the version's `dist.integrity` with a direct request (`fetch`, not `npm view`), first at `<registry>/<name, with / as %2f>/<version>` and then in the package document's `versions[<version>].dist.integrity`; both are tried every round, so a 405 or 404 on the first still reaches the second (GitHub Packages answers 405 for the per-version URL);
  - only the per-version URL is served uncached; the package document can be up to 5 minutes old, so the lookup keeps going for 6 minutes in all, with a 15 second limit per request and a round every 10 seconds for network errors, 404s and 5xx;
  - it stops at once on a digest that differs or on a 401/403, and says which;
  - the token is sent only if the publish had one, only to the registry's own origin, and a redirect to another origin is followed without it;
  - its `tarball` output, which is the action's `tarball` output, is set only when the digests are equal.
- **Problems** in the pack or match step (a lookup that finds nothing, a version served without an integrity, an answer that can't be read) produce one warning naming the HTTP status and URL path, or npm's `npm error code` line, and leave `tarball` empty. The publish result is not affected.

The publish jobs keep the tarball as the run artifact `published-npm` / `published-ghp` (core) or `published-npm-<asset>` / `published-ghp-<asset>` (a satellite), and `reusable-attest.yml` signs those files.

The builder lives in `.github/actions/npm/utilities/publish-command/build.mjs`. A caller-supplied `publish_command` / `github_packages_publish_command` is used verbatim, with no flags added — include `--ignore-scripts` in a custom command too unless a lifecycle script genuinely has to run against the packed tree. Because the registry's digest decides whether a tarball is kept, a custom command takes part in signing like the generated one.
