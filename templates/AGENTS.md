# {{PROJECT_NAME}}

<!-- Project-owned: specjig never edits text outside the specjig markers below. -->

## Project

- **What it is:** TODO one paragraph: product, users, domain.
- **Stack:** TODO (also fill `context:` in `openspec/config.yaml`).
- **Layers:** TODO e.g. `backend` (src/server), `frontend` (src/web). Keep in sync with `.sdd/harness.json`.
- **Branches:** TODO which branch work starts from and merges into.

## Commands

| Purpose   | Command |
| --------- | ------- |
| Install   | TODO    |
| Unit      | TODO    |
| Integration | TODO  |
| E2E       | TODO    |
| Lint      | TODO    |
| Types     | TODO    |

## Client restrictions

TODO what the client allows and forbids (data residency, allowed models/providers, systems the
agent may not touch, approval requirements). Write "none beyond the harness defaults" if none.

<!-- specjig:begin -->
## How we work: spec-driven development (OpenSpec)

`openspec/specs/` is how the system behaves **now**. `openspec/changes/<id>/` is how it
**will** behave after a change (delta specs) plus why and how. Both states live in the repo at
the same time; archive merges a change's deltas into `specs/`.

### Which path: full change, short change or no change

Two questions, in this order:

1. **Does it touch a risky area?** Auth, permissions, tenant isolation, PII/PHI, payments, data
   migrations, public API contracts, or more than one layer at once. Yes or unsure → **full
   change** (`Risk: high`), also for a bug fix or a refactor.
2. **Is the correct behavior already written down** in a spec, ticket, doc or test, and the code
   just does not do it? Yes → **no change**. No, or you are deciding new behavior → **short
   change** (`Risk: low`).

| Path | What it takes |
|------|---------------|
| Full change | every step below; a refactor without behavior change sets `skip_specs: true` |
| Short change | the steps below without spec challenge and spec PR; short documents |
| No change | ticket, failing regression test, fix, PR with the `low-risk` label; commits use `Change-Id: none` |

Refactors outside risky areas, dependency bumps and formatting need no change either. Write the
chosen path and one sentence why in the proposal, or in the PR when there is no change; the
reviewer checks it.

### Steps of a change (schema `sdd`)

| # | Step | How | Output |
|---|------|-----|--------|
| 1 | Explore (optional) | `/openspec-explore` | shared understanding, no files |
| 2 | Propose | `/openspec-propose`; set **Risk: low / high** | `proposal.md` |
| 3 | Delta specs | requirements + `#### Scenario:` WHEN/THEN | `specs/**/spec.md` |
| 4 | Spec challenge (**high risk only**) | `spec-challenge` skill, clean context | `challenge.md`, specs updated |
| 5 | Impact, tests, design | continue the change | `impact.md`, `tests.md`, `design.md` |
| 6 | Tasks | grouped by layer `[backend]` / `[frontend]` | `tasks.md` |
| 7 | Validate | `npx openspec validate <id> --strict`; high risk or before a pipeline run: `plan-verifier` agent | green, no gaps |
| 8 | Spec PR (**high risk only**) | `change-pr` skill, spec PR: only the change folder, no code | another person approved the spec; PR merged |
| 9 | Apply, one layer per run | `/openspec-apply-change <id>` + "layer: backend", or the `layer-implementer` agent; TDD always | code + tests |
| 10 | Review | tests, lint, types and `openspec validate`, run as commands; `change-review` skill (spec, standards, correctness; security when high risk); `/security-review` when high risk | all green, findings verified and fixed, human approved the diff |
| 11 | PR | `change-pr` skill | PR with Change-Id and links |
| 12 | Review comments | `receiving-code-review` skill | every comment accepted or rejected with a reason |
| 13 | Archive (after merge) | `/openspec-archive-change <id>` | deltas merged into `specs/` |

Rules that always apply:

- **Tests first.** No production code without a failing test (`test-driven-development` skill).
  Test levels come from `tests.md`: every scenario maps to unit, integration or e2e.
- **Bugs:** `systematic-debugging` skill: hypothesis, verification, fix, regression test.
- **Evidence before claims.** Say "done", "fixed" or "passes" only after running the command that
  proves it and reading its output (`verification-before-completion` skill).
- **Never edit `openspec/specs/` directly**; change behavior through a change and archive it.
- **Open questions** that would change specs, approach or tasks are resolved with the human
  before tasks are written. Do not bake guesses into tasks.

## Traceability: from a line of code to its meaning

Every commit carries a `Change-Id: <change-name>` trailer (`none` for work without a change);
hooks reject commits without it. To understand an unclear line, follow the chain instead of
guessing (the `trace-why` skill does this):

`git blame -L <n>,<n> <file>` → commit → `Change-Id` → `openspec/changes/<id>/` or
`openspec/changes/archive/*-<id>/` → `proposal.md` (why), `design.md` (how and alternatives),
specs (the contract). Search specs and changes locally before asking or querying a tracker.

## Governance

- **Secrets:** never read, print or request `.env*` (except `.env.example`), keys, credentials,
  tokens or the process environment. Hooks and `permissions.deny` block it; do not try to work
  around a block. Ask the human for variable *names*, not values.
- **Data:** only synthetic data. Fixtures are generated (seeded faker/factories), never copied
  from real records. No PII/PHI in tests, fixtures, logs, URLs, commit messages or specs.
  Folders `data/real`, `data/prod`, dumps and backups are off limits.
- **Fix mode** (`SDD_MODE=fix`, CI triage): only lint, format, types and dependencies; never
  tests or `openspec/`. A person merges dependency fixes. If the real fix needs a test or spec change, stop and report.
- **Pushes, merges and publishing** need explicit human approval.
- **Cost:** CI agents run only on labels, with `--max-turns`; do not loop on a failing step,
  stop and report after two failed attempts at the same fix.
- **Pipeline mode** (`SDD_MODE=pipeline`, `specjig pipeline run`): a human approved the change's
  spec by starting the run, and nobody answers questions until it ends. Work only on the change
  in `SDD_CHANGE_ID`, in its worktree and branch. Never edit `openspec/` except task checkboxes,
  never push, switch branches or open PRs (the orchestrator does that after its checks). When a
  decision is missing or the spec looks wrong, stop and return `blocked` with the question.
<!-- specjig:end -->
