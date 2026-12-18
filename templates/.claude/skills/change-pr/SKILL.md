---
name: change-pr
description: Open a {{FORGE}} {{PULL_REQUEST}} in one of three forms - a spec PR (only the OpenSpec change folder, for review before code), the code PR of a change, or the PR of a fix that needs no change - with Change-Id trailers on every commit and links to the change, its specs and tests. Use when the user asks to open, create or prepare a PR, or to send a spec for review.
---

# PR for a change

Thin wrapper over `{{PR_CREATE}}` that makes the PR traceable to its OpenSpec change.
{{PR_HOWTO}}
| Form | When | Sections |
|------|------|----------|
| Spec PR | the change folder is complete and no code is written yet; required for `Risk: high` | 1, 2, 3 |
| Code PR | the change, or one layer of it, is implemented | 1, 2, 4 |
| No change | a fix or refactor that needs no change (AGENTS.md, "Which path") | 2, 5 |

Push and `{{PR_CREATE}}` need the human's approval in every form.

## 1. Identify the change

The change id is the folder name under `openspec/changes/`. Take it from the user, from the
`Change-Id` trailers on the branch, or from the only active change. If several are possible, ask.

## 2. Check the commits

```bash
git log --format='%h %s%n%(trailers:key=Change-Id,valueonly)' origin/HEAD..HEAD
```

Every commit needs `Change-Id: <id>` (or `none` for work without a change). If one is
missing, tell the human and propose `git rebase -x` / an amend; do not rewrite pushed history
without approval.

## 3. Spec PR

Another person reviews the spec while it is still cheap to change. Check first, and report anything
missing instead of opening the PR:

- `git diff --name-only origin/HEAD...HEAD` lists only files under `openspec/changes/<id>/`.
- `npx openspec validate <id> --strict` passes.
- proposal, specs, impact, tests, design and tasks exist; no task is checked.
- High risk: `challenge.md` exists and every finding has a resolution.
- `## Open questions` in the proposal is "None", or each question is deferrable and has an owner.

Open it as a **draft** on branch `spec/<id>`, without the `low-risk` label.
Title: `spec(<capability>): <summary>`. Body:

```markdown
## Spec for review
[`<id>`](openspec/changes/<id>/proposal.md) · Risk: <low|high>, <the reason from the proposal> · Ticket: <link or key>

<Why, 1–3 sentences from proposal.md>

- [`<capability>`](openspec/changes/<id>/specs/<capability>/spec.md): ADDED/MODIFIED requirements …
- [design.md](openspec/changes/<id>/design.md) · [tests.md](openspec/changes/<id>/tests.md) · [challenge.md](openspec/changes/<id>/challenge.md)

## For the reviewer
- [ ] I understand what the change should do, and why
- [ ] Every requirement can be tested; edge cases and errors have scenarios
- [ ] The technical approach is agreed, and contracts (API, data, events) are explicit
- [ ] No open question could make us build the wrong thing
- [ ] It is clear how each scenario will be verified
```

The reviewer is someone other than the author. The author does not tick the list. After approval the
human merges the PR, and implementation starts on a new branch from the default branch. If the spec
turns out wrong during implementation, change it in the change folder and say so in the code PR.

## 4. Code PR

Check first, and report anything missing instead of opening the PR:

- `npx openspec validate <id> --strict` passes.
- All tasks in the layer(s) this PR covers are checked in `tasks.md`.
- Tests listed in `tests.md` for those tasks exist and pass; lint and types pass.
- High risk: the spec PR was approved and merged, `challenge.md` exists and `/security-review` was run.

Title: `<type>(<capability>): <summary>`. Labels: `low-risk` when the proposal says
`Risk: low`; otherwise none (high risk is the default). Body:

```markdown
## Change
[`<id>`](openspec/changes/<id>/proposal.md) · Risk: <low|high> · Layer: <backend|frontend|all> · Ticket: <link or key>

<Why, 1–3 sentences from proposal.md>

## Specs
- [`<capability>`](openspec/changes/<id>/specs/<capability>/spec.md): ADDED/MODIFIED requirements …
- Spec PR: <link, when there was one; what changed in the spec since>

## Tests
<Scenario → test file mapping from tests.md for what this PR implements>

## Design
[design.md](openspec/changes/<id>/design.md) · [challenge.md](openspec/changes/<id>/challenge.md) (if present)

## Checklist
- [ ] `openspec validate --strict` green
- [ ] Every commit has `Change-Id: <id>`
- [ ] No PII/PHI or secrets in code, tests, logs, fixtures
```

Use relative links: {{FORGE}} resolves them against the PR branch.

## 5. PR without a change

Confirm the path first. The diff touches no risky area from AGENTS.md, and for a fix you can name
the place where the correct behavior is already written. If you cannot, stop: it needs a change.

Commits use `Change-Id: none`. Title: `fix(<area>): <summary>` (or `refactor`, `chore`).
Label: `low-risk`. Body:

```markdown
## Fix without a change
Ticket: <link or key>
Correct behavior is written in: <spec requirement, ticket, doc or test>
No risky area: <one sentence>

## Cause and fix
<1–3 sentences>

## Tests
<Regression test that failed before the fix>
```

For a refactor, replace the second line with "Behavior unchanged, covered by: <tests>".
