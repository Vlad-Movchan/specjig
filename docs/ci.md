# CI workflows

This page describes the GitHub workflows. For GitLab, see [gitlab-ci.md](gitlab-ci.md).

| Workflow | Trigger | Blocking | Notes |
|----------|---------|----------|-------|
| `sdd-spec-gate` | every PR | yes | `openspec validate --all --strict` + Change-Id trailer on every commit |
| `sdd-drift-check` | every PR | no (comment) | Path filter first (domain code changed, no delta spec in the PR or in the change its commits name, no `low-risk`); only then an agent judges meaning, ignoring refactors/renames |
| `sdd-spec-review` | label `ai-review` | no | Reads changes from trailers, checks code against scenarios, inline comments link requirements |
| `sdd-security-review` | label `security-review` | no | `claude-code-security-review` with `.claude/rules/security.md` as custom instructions |
| `sdd-ci-triage` | CI failure on a PR labelled `ai-triage` | no | Classifies; lint/format/types → fix PR (`ai-fix`, `low-risk`), dependencies → fix PR (`ai-fix`) that a person merges; `SDD_MODE=fix`; `--max-turns 25` |
| `sdd-fix-pr-guard` | PRs labelled `ai-fix` | yes | Fails if tests, specs, harness, CI config or dependency files are touched |
| `sdd-fix-pr-merge` | a workflow finishes on an `ai-fix/*` branch | – | Merges a `low-risk` fix PR once every check on it is green; see [Fix PR merge](#fix-pr-merge) |
| `sdd-release-notes` | manual / release published | – | Built from `openspec/changes/archive/YYYY-MM-DD-*` for the period |
| `sdd-confluence-sync` | push to main touching `openspec/specs/` | – | Read-only page per capability; edits only via a new change |

Setup: Claude API access (below); for Confluence `vars.CONFLUENCE_BASE_URL`, optional
`vars.CONFLUENCE_USER` (Cloud), `secrets.CONFLUENCE_TOKEN`, and `confluence.*` in `.sdd/harness.json`.
Set the CI workflow names in `sdd-ci-triage.yml` and `sdd-fix-pr-merge.yml`, and protect the
default branch. `npx specjig github-setup` creates the labels and reports what is missing.

## Claude API access

The drift check, spec-aware review and CI triage use workload identity federation: the job
exchanges its GitHub OIDC token for a short-lived Claude API token, so no API key is stored.
One-time setup by an admin of the Anthropic organization, in the Claude Console under
**Settings → Workload identity**:

1. Register an issuer for GitHub Actions: `https://token.actions.githubusercontent.com`
   (JWKS source: discovery).
2. Create a service account and add it to the workspace that should pay for CI (`svac_…`).
3. Create a federation rule for that service account that matches your repository, e.g. subject
   prefix `repo:<owner>/<repo>:`, audience `https://api.anthropic.com` (`fdrl_…`).
4. Set the repository variables (identifiers, not secrets):

   ```bash
   gh variable set ANTHROPIC_FEDERATION_RULE_ID --body fdrl_...
   gh variable set ANTHROPIC_ORGANIZATION_ID --body <organization-uuid>
   gh variable set ANTHROPIC_SERVICE_ACCOUNT_ID --body svac_...
   gh variable set ANTHROPIC_WORKSPACE_ID --body wrkspc_...   # only if the rule covers several workspaces
   ```

Details: [Workload Identity Federation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation).

The `ANTHROPIC_API_KEY` secret still works as a fallback: these workflows pass it only while
`ANTHROPIC_FEDERATION_RULE_ID` is unset. `sdd-security-review` is the exception:
`claude-code-security-review` accepts only an API key, so it needs the secret and skips with a
notice without it.

## Fix PR merge

The triage agent opens a fix PR into the branch of the PR whose CI failed, not into the default
branch. That branch usually has no required checks, so `gh pr merge --auto` would merge the fix
at once, before its CI finishes. `sdd-fix-pr-merge` merges it itself instead. It runs from the
default branch each time a workflow from its `workflows:` list finishes on an `ai-fix/*` branch
and merges only when all of these hold:

- the PR is open, comes from this repository, has the labels `ai-fix` and `low-risk`, and does not
  target the default branch;
- its head is still the commit those checks ran on (`--match-head-commit`);
- every workflow run, check run and commit status on that commit has finished as success, neutral
  or skipped (a run superseded by a newer run of the same workflow does not count);
- at least one of your own CI workflows (name not starting with `sdd / `) ran and passed;
- `sdd / fix PR guard` passed, and the guard passes again with the default branch's copy of the
  script and `.sdd/harness.json`.

**Dependency fixes wait for a person.** The guard fails on manifests and lockfiles
(`package.json`, `pyproject.toml`, `uv.lock`, …), so these fix PRs never merge on their own. Review
the version change and merge by hand; the red guard check is expected there.

**Approvals.** A fix can land in a PR after someone approved it. Turn on "Dismiss stale pull request
approvals when new commits are pushed" for the default branch, so the fix is seen by a person.

Anything still running means "decide on the next finished workflow"; anything red leaves the PR
open with a warning in the run log. So that the decision runs after the last check finishes:

- list every workflow that runs on fix PRs in `workflows:` (your CI plus the `sdd / ` ones);
- let your CI run on pull requests into any branch (no `branches: [main]` filter on
  `pull_request`), or the fix PR never merges.

**Merge app (recommended).** A merge made with `GITHUB_TOKEN` does not restart CI on the PR the
fix lands in: GitHub skips such runs or holds them for approval. Merging with a GitHub App token
restarts it. Create a GitHub App owned by your organization with repository permissions
**Contents: read and write** and **Pull requests: read and write**, install it on the
repository, and set:

```bash
gh variable set SDD_MERGE_APP_CLIENT_ID --body Iv23...
gh secret set SDD_MERGE_APP_PRIVATE_KEY < app-private-key.pem
```

The workflow then mints a short-lived token for each merge
([`actions/create-github-app-token`](https://github.com/actions/create-github-app-token), pinned
in `harness.lock.json`). Without the app it merges with `GITHUB_TOKEN` and leaves a notice.

## Notes

- **Fork PRs** get no repository secrets and no OIDC token, so the agent-backed workflows cannot
  reach the Claude API on them. The spec gate and the fix-PR guard need no secrets and always run.
  The fix-PR merge ignores fork PRs.
- **Fix PRs must trigger CI.** Events created with the default `GITHUB_TOKEN` don't start other
  workflows. `claude-code-action` pushes with the Claude GitHub App token, which does; if you swap
  in your own token, use a GitHub App or a fine-grained PAT, not `GITHUB_TOKEN`.
- **Pin actions.** The templates pin `claude-code-security-review` and `create-github-app-token`
  by SHA and `claude-code-action` by major tag (`harness.lock.json`). Pin to SHAs if your policy
  requires it.
- **Prompt injection.** The agents read PR content that anyone with push access wrote, and they can
  comment. Their prompts mark that content as untrusted data and their tools are allow-listed. This
  lowers the risk but does not remove it: apply the agent labels only to PRs you would run CI on.
- **Cost.** Agents run only on labels or after a cheap path filter, each with `--max-turns`.
- **Disable a workflow** by deleting its file or listing it in `exclude` in `.sdd/harness.json`;
  `specjig update` will not bring it back. See [customizing.md](customizing.md).
