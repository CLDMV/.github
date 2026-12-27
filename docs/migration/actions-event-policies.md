# Actions event policies and `pull_request_target`

The shared caller templates — the CLA workflow, dependabot-recreate, the hotfix redirector, the labeler, member auto-merge, the PR title normalizer and the welcome workflow — trigger on `pull_request_target` (plus `issue_comment`, `issues` and `pull_request`). The event runs the workflow file from the repository's own default branch with the repository's token and secrets, which is what lets these automations label, comment and record on pull requests.

GitHub restricts the event by default:

> "To help protect your workflows from untrusted pull requests, GitHub provides a default event policy that blocks the `pull_request_target` event in public repositories."

The default policy applies to public repositories only and does not replace an event policy an organization has already configured. It is enforced: runs that the policy covers are blocked. See [Securely using `pull_request_target`](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target) for the full picture.

## What to configure

For a public repository using the shared callers, add an org Actions event policy that explicitly allows the event:

1. In the organization settings, create an **Actions event policy** (or via the REST API, `POST /orgs/{org}/actions/policies`).
2. Give it:
   - `enforcement: active` — `active` applies the policy; `evaluate` (Enterprise only) only reports what would be blocked;
   - `conditions.repository_name` — which repositories it covers (`~ALL` for every repository in the org, or name patterns, with `exclude` for opt-outs);
   - `conditions.workflow_path` — which workflow files it covers. The shared callers live at `.github/workflows/`; the exact list this repository expects is in [`data/pull-request-target-workflows.json`](../../data/pull-request-target-workflows.json) (`*cla.yml`, `dependabot-recreate.yml`, `hotfix-redirector.yml`, `labeler.yml`, `member-auto-merge.yml`, `pr-title-normalizer.yml`, `welcome.yml`);
   - a `restrict_action_events` rule whose `allowed_events` includes `pull_request_target`, `issue_comment`, `issues` and `pull_request`.

The REST shape is documented at [REST API endpoints for GitHub Actions policies](https://docs.github.com/en/rest/actions/policies). The bootstrap reads the policies with the bot App's token and warns when it cannot read them.

Only allow `pull_request_target` where it is necessary, and keep the workflow file itself out of the pull request's own changes — the event always runs the workflow from the default branch.

## Fork pull requests

The shared callers that trigger on `pull_request_target` skip pull requests from forks: each job (in the caller templates, the `local-*` copies and the reusables behind them) runs only when `github.event.pull_request.head.repo.full_name == github.repository`. A pull request from a fork, or from a fork that has since been deleted, doesn't run them, so it gets no welcome comment, path labels, title normalization, auto-merge or redirect. Pull requests from branches in this repository, including Dependabot's, the bot's and members', run as before. The `issues` and `issue_comment` events are unaffected, except that the Dependabot recreate workflow reads the pull request first and stops unless its head is in this repository.

The CLA workflow's signature recording still runs for comments on fork pull requests, because that is where outside contributors sign. Its check for fork pull requests runs on `pull_request` with a read-only token and no secrets.

## What the bootstrap checks

When `org-bootstrap-repo` runs against a public repository it reads `GET /repos/{owner}/{repo}/actions/policies` (which includes policies inherited from the org by default), then each policy by its id for the conditions and rules, and warns when no active policy covers the shared callers: the warning names the missing events and workflow patterns so the org admin can extend the policy. The check never fails the bootstrap, and a private repository skips it entirely (the default policy does not apply to private repositories).

## Migration note

Repos onboarded before the event policy existed need nothing in-repo: the policy lives at the organization level, and the bootstrap only verifies it. If the bootstrap warns about missing events or patterns, update the org policy — not the templates.
