# GitLab CI

`specjig init --ci gitlab` installs these jobs instead of the GitHub workflows. The choice is
remembered; `specjig update --ci gitlab|github` switches and leaves files you edited in place.
What each check means is in [ci.md](ci.md); this page covers what differs on GitLab.

| Job | Runs | Blocking | Needs |
|-----|------|----------|-------|
| `sdd:spec-gate` | every MR pipeline | yes | – |
| `sdd:fix-mr-guard` | MRs labelled `ai-fix` | yes | – |
| `sdd:drift-check` | every MR pipeline; the agent only after the path filter | no | Claude, review token |
| `sdd:spec-review` | started by hand, or on every push with the label `ai-review` | no | Claude, review token |
| `sdd:security-review` | started by hand, or on every push with the label `security-review` | no | Claude, review token |
| `sdd:ci-triage` | a pipeline failed and the MR has the label `ai-triage` | no | Claude, fix token |
| `sdd:fix-mr-merge` | schedule on the default branch | – | merge token |
| `sdd:release-notes` | a tag; or a pipeline started by hand with `SDD_SINCE` | – | – |
| `sdd:confluence-sync` | push to the default branch that touches `openspec/specs/` | – | `CONFLUENCE_*` |

The jobs are in `.gitlab/ci/sdd-*.yml`. `init` writes a `.gitlab-ci.yml` that includes them, or adds
the include to yours when it has none. Your `.gitlab-ci.yml` must create merge request pipelines
(`merge_request_event` in `workflow: rules`) and, if it defines `stages:`, have a stage `test`.

**Adding a label does not start a pipeline** on GitLab, and neither does changing the MR title. Run the
pipeline again, or start the job by hand.

## Variables

Settings → CI/CD → Variables. Mask all of them and turn off "Expand variable reference".

| Variable | Value | Protected |
|----------|-------|-----------|
| `CLAUDE_CODE_OAUTH_TOKEN` | from `claude setup-token`; runs count against that subscription. Or `ANTHROPIC_API_KEY`. With both set, Claude Code uses the key | no |
| `GITLAB_REVIEW_TOKEN` | project access token, role Reporter, scope `api` | no |
| `GITLAB_FIX_TOKEN` | project access token, role Developer, scope `api`; only for CI triage | no |
| `GITLAB_MERGE_TOKEN` | project access token, role Developer, scope `api`; only for the fix MR merge | **yes** |
| `CONFLUENCE_BASE_URL`, `CONFLUENCE_TOKEN`, `CONFLUENCE_USER` | as in [ci.md](ci.md) | yes |

A protected variable does not reach MR pipelines, so the first three must stay unprotected. The
built-in `CI_JOB_TOKEN` cannot comment on merge requests. Then run `npx specjig gitlab-setup`: it
creates the labels and checks the variables and `.gitlab-ci.yml` (needs `glab`).

Optional: `SDD_MODEL`, `SDD_MAX_TURNS`.

## Who can reach the tokens

- **A merge request can change its own CI files.** Anyone who may push a branch to the project can
  therefore read the unprotected variables. Use the agent jobs only where that is acceptable, and
  give each token the role in the table, not more.
- **A merge request from a fork** runs in the fork, with the fork's variables. It gets none of this
  project's tokens. The exception: when a member of this project presses "Run pipeline" on such a
  merge request, the fork's code runs with this project's variables. Read its diff first, above all
  `.gitlab-ci.yml`, `.gitlab/` and `.sdd/`.
- **The agent** gets only the Claude login: no GitLab token, no shell, no network tools. It reads the
  checkout but not `.git`. A script posts its answer, removes known tokens from it and disables
  lines that GitLab would run as quick actions (`/merge`).

## Fix MRs

`sdd:ci-triage` reads the logs of the failed jobs. For lint, format and type errors the agent edits
files, and a script commits the edit to `ai-fix/mr-<iid>-<pipeline>` and opens an MR into the branch of
the failed one, with the labels `ai-fix` and `low-risk`. The agent cannot run your linter: the fix
MR's own pipeline shows whether the fix works. Edits to tests, specs, agent or CI files are thrown
away. A fix that changes dependencies gets no `low-risk` label, and its guard job is red on
purpose: a person reviews and merges it.

`sdd:fix-mr-merge` merges the low-risk ones. It must not run in an MR pipeline, where a merge request
could rewrite it, so it needs a schedule: Build → Pipeline schedules, target the default branch,
variable `SDD_SCHEDULE` = `fix-mr-merge`, for example every 30 minutes. It merges when the MR has
both labels, comes from this project, targets an unprotected branch, its whole pipeline is green with
at least one job of your own in it, and the guard passes again with the default branch's copy.

Keep your own jobs out of that schedule, or they run every time too:

```yaml
my-tests:
  rules:
    - if: $CI_PIPELINE_SOURCE != "schedule"
```

## Release notes

Your `workflow: rules` must allow tag pipelines (`- if: $CI_COMMIT_TAG`). For a tag the notes start on
the day of the previous tag. They are a job artifact, and replace the description of the GitLab
release when the tag has one. For a period, run a pipeline on the default branch with the variable
`SDD_SINCE` (and `SDD_UNTIL`), `YYYY-MM-DD`. Your project settings may restrict who can set variables.
