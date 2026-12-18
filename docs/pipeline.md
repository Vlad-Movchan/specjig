# Pipeline: approved changes in parallel

`specjig pipeline` implements several approved OpenSpec changes at once, on your machine, with
headless Claude Code agents and no human in the middle. Each change gets its own git worktree and
branch, and moves through apply (one run per layer), review, fix rounds and checks on its own.

```bash
npx specjig pipeline run add-export fix-login --parallel 2
npx specjig pipeline status
```

## Where the human stays

The pipeline moves your attention to the two ends of the change lifecycle
([workflow](workflow.md)):

| Gate | What you do | Why it stays human |
|------|-------------|--------------------|
| 1. Approve the spec | Write and review the change up to `tasks.md` (steps 1–7) as usual, then start the run on its id | The agents implement the spec and never edit it. Starting the run is your approval of it |
| 2. Merge | Review the branch or draft PR and merge it | The pipeline never merges |

Everything between the two gates runs unattended. When an agent needs a decision, it stops that
change with a question; the other changes keep running.

## What a run does

```
preflight   claude auth status: logged in with your subscription (pipeline.auth "subscription")
readiness   per change: committed, sdd schema, all artifacts, Open questions "None", open tasks,
            openspec validate --strict, branch change/<id> free
schedule    changes that share a capability or touch overlapping paths do not run together
per change, up to --parallel at a time:
  setup     worktree <worktreeRoot>/<id> on branch change/<id> from the base commit, then
            pipeline.setup (default: your package manager's install)
  apply     one fresh agent per layer, in tasks.md order (TDD, commits with Change-Id)
  review    a fresh, read-only agent: spec, standards, and security when Risk is high
  fix       blocking findings only, then review again (at most pipeline.reviewRounds rounds)
  verify    every commit has "Change-Id: <id>", then the pipeline.verify commands
  pr        with --pr: push change/<id> and open a draft PR in the change-pr format
```

After every agent stage the orchestrator checks the result itself: HEAD is still `change/<id>`,
nothing under `openspec/` changed except task checkboxes, no harness, hook, CI or agent instruction
file changed, no new branches or tags, and an apply stage checked every task of its layer. A
violation stops the change for a human and nothing is pushed.

### Outcomes

| Status | Meaning | What to do |
|--------|---------|------------|
| `done` | Branch ready (and a draft PR with `--pr`) | Review and merge, then archive the change |
| `needs-human` | An agent asked a question, a check failed, a stage failed twice, or blocking findings remained after the last fix round | Read `pipeline status`; fix the cause and rerun, or take over in the worktree |
| `paused` | Subscription limit, Ctrl-C, or a stop for safety | `specjig pipeline run` again continues where it stopped |
| `deferred` | Conflicts with a change in this run or still in the pipeline | Run it after the other one merges |
| not ready | Gate 1 is not met (reasons listed) | Finish the spec, commit it, rerun |

`specjig pipeline run` with no ids continues every unfinished change. Finished steps are never
redone. If you change a change's spec after the pipeline started it, the pipeline refuses to
continue it (the agents would build on the old spec): revert the edit, or start over with
`specjig pipeline clean <id> --branch`.

To look at an agent's work, `status` prints `cd <worktree> && claude --resume <session>`. Every
stage's full event stream (tool calls, denials, result) is kept in
`.git/specjig/pipeline/logs/<id>/`, next to the pipeline state; git never tracks it.

## Billing: your subscription, not the API

The pipeline starts your own `claude` CLI, so a Claude Pro or Max login is used like any other
Claude Code session. specjig does not embed the Agent SDK, which may not use claude.ai logins in
third-party tools.

With `"auth": "subscription"` (the default), the pipeline makes sure no stage bills the API:

- it removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and the
  Bedrock/Vertex/Foundry switches from the agents' environment. In `claude -p` an API key in the
  environment always wins over the subscription login;
- it loads project settings only (`--setting-sources project`), so a personal `apiKeyHelper`
  does not apply;
- it checks every session's `apiKeySource` and stops the run if a session is billed any other way.

Set `"auth": "api"` to bill the API on purpose.

**Limits.** Subscription limits are per account, so parallel agents spend the same five-hour and
weekly allowance faster. The pipeline reads the usage Claude Code reports with each session. It
does not start a new stage once a window passes `pipeline.maxUtilization` (90% by default), and it
pauses when a session hits the limit. Rerun after the reset time it prints. On a Pro plan, keep
`parallel` at 1–2 and consider `"model": "sonnet"`.

## Setup

1. Fill the **Commands** table in `AGENTS.md`. The agents may run the filled rows (except Install),
   and nothing else beyond git and read-only OpenSpec commands. Add more with
   `pipeline.allowedTools`, for example `"Bash(make test *)"`.
2. If tests use fixed ports or a shared database, read `SDD_SLOT` (0 … parallel−1) to offset them,
   for example `PORT=$((3000 + SDD_SLOT))`, `DB_NAME=app_test_$SDD_SLOT`.
3. Set `pipeline.setup` if a fresh worktree needs more than an install, and `pipeline.verify` for
   the checks that must pass before a branch is done (for example `["npm test", "npm run lint"]`).
   Worktrees get no `.env` files: tests must run without real secrets.
4. With `--pr`: `gh` logged in, the base branch pushed, and the `low-risk` label created
   (`npx specjig github-setup`). On GitLab: a current `glab` (1.140 is known to have the flags used)
   and `npx specjig gitlab-setup`.

### Settings (`.sdd/harness.json` → `pipeline`)

| Key | Default | Meaning |
|-----|---------|---------|
| `parallel` | `2` | Changes worked on at once (`--parallel`) |
| `setup` | `null` | Commands run in each new worktree; `null` = install with the detected package manager |
| `verify` | `[]` | Commands that must pass before a change is done |
| `allowedTools` | `[]` | Extra permission rules for the agents |
| `model` | `null` | Model for the agents (`--model`); `null` = your Claude Code default |
| `maxTurns` | `{apply: 80, review: 40, fix: 60}` | `--max-turns` per stage |
| `stageTimeoutMin` | `60` | Wall-clock limit per stage |
| `reviewRounds` | `2` | Fix rounds before blocking findings go to a human |
| `auth` | `"subscription"` | `"api"` to bill the API on purpose |
| `maxUtilization` | `0.9` | Subscription usage at which no new stage starts |
| `worktreeRoot` | `""` | Where worktrees go; default `../<repo>.worktrees`, outside the repository so test runners do not scan them |

Projects installed before the pipeline existed have no `pipeline` key; the defaults apply.
Stage prompts can be overridden by `.sdd/pipeline-prompts/apply.md`, `review.md` and `fix.md`
(copy them from `src/lib/pipeline/prompts/` in the package).

## Safety model

Agents run with `--permission-mode dontAsk`: anything not allowed is denied, and the project's
`ask` rules (push, merge, publish) become hard denials. On top of that:

| Layer | What it does |
|-------|--------------|
| Allow and deny lists | Allow: read tools, edits, git add/commit/diff/log, read-only OpenSpec commands, your Commands table. Deny: push, `gh`, `glab`, archive, worktree/rebase/merge/switch/config, nested `claude`, web tools, subagents |
| Pipeline guard hook | Registered by the orchestrator from the specjig package, so agents cannot edit it. Blocks writes outside the worktree and to `openspec/`, harness, CI and instruction files; branch switches, history rewrites, `--no-verify`, and commits without the change's `Change-Id`. Review stages are read-only |
| Agent environment | No `SSH_AUTH_SOCK`, GitHub or GitLab tokens; empty `gh` config; git credential helpers and `core.sshCommand` disabled; no background git gc. Agent commits are not signed (signing keys are out of reach); if your branch rules require signed commits, squash-merge in GitHub, which signs the merge |
| Post-stage check | The orchestrator verifies the branch and its diff after every stage; this is the check that counts |
| Push and PR | Only the orchestrator pushes, with your credentials, after every commit's trailer is verified |

This is not a sandbox. An agent that writes and runs tests runs code as you, and can reach what
your user account can reach outside git and `gh` (for example the macOS keychain or cloud
credential files). The project's secret-protection hooks still apply. For OS-level isolation,
enable Claude Code's sandbox in `.claude/settings.json`.

Transcripts of pipeline sessions are stored per worktree; `specjig audit-secrets` scans them too.

## Limits

- Conflicting changes are deferred, not stacked on each other.
- The pipeline starts from approved specs. It does not write proposals from issues.
- macOS and Linux only.
