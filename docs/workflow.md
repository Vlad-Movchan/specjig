# Workflow

`openspec/specs/` describes how the system behaves **now**; `openspec/changes/<id>/` describes how
it **will** behave after a change, plus why and how.

## Which path: full change, short change or no change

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

## Change lifecycle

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

**Spec PR.** A high-risk change is reviewed as a spec before there is code: a PR with only
`openspec/changes/<id>/`, approved by someone other than the author and then merged. Implementation
starts from the default branch. The drift check accepts the code PR because its commits name a
change whose specs are already on the base branch.

The same paths and table are installed into each project's `AGENTS.md`, so agents follow it without extra prompting.

## The `sdd` schema

`proposal → specs → impact → tests → design → tasks`, apply tracks `tasks.md`.

- **proposal** adds `## Ticket`, `## Risk` (`Level: low|high`) and a mandatory `## Open questions`.
- **impact** maps layers/modules/data/interfaces/security touchpoints; high risk requires `challenge.md` first.
- **tests** maps every scenario to unit / integration / e2e (test pyramid), negative tests for security requirements.
- **design** is always present; full with a mandatory Security section for high risk, a few lines for low.
- **tasks** groups carry one layer tag (`## 2. [backend] …`), so apply runs per layer
  (`/openspec-apply-change <id>` + "layer: backend"). Apply instruction makes TDD mandatory.

OpenSpec has no optional artifacts, so "low risk" means short artifacts and no spec challenge,
not missing files.

## Traceability

Every commit carries `Change-Id: <change-name>` (`none` for work without a change). The archive
keeps proposal and design next to the code, so `git blame` → commit → trailer →
`openspec/changes/archive/*-<id>/` answers "why is this line here". The `trace-why` skill
follows that chain; the spec gate makes sure the chain is never broken.
