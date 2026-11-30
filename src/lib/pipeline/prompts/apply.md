Implement layer `{{layer}}` of OpenSpec change `{{change}}`.

You are in a dedicated git worktree on branch `change/{{change}}`. A human approved this change's
spec before the run started; nobody will answer questions until it ends.

1. Read `openspec/changes/{{change}}/`: `proposal.md`, `specs/`, `impact.md`, `tests.md`,
   `design.md` and `tasks.md`, plus `AGENTS.md` for the project's commands and rules.
2. Work only on the unchecked tasks in groups tagged `[{{layer}}]`, in order, as the
   `openspec-apply-change` workflow does for "layer: {{layer}}". Leave other layers' tasks alone.
3. For every task use the `test-driven-development` skill: write the test that `tests.md` names,
   run it and watch it fail for the right reason, then write the minimal code that passes. When a
   test fails unexpectedly, use `systematic-debugging`.
4. Run tests with the project's commands: {{commands}}.
5. Mark each finished task `- [x]` in `tasks.md`. Change nothing else under `openspec/`.
6. Commit after each task group (or more often) with the trailer:
   `git commit -m "<conventional subject>" --trailer "Change-Id: {{change}}"`.
   End with a clean working tree.

Return status `blocked`, with one precise question, when the spec is wrong, ambiguous or contradicts
the existing code; a task needs a decision the change's artifacts do not make; or a command you need
is denied. Return `failed` after two failed attempts at the same problem. Return `done` only when
every `[{{layer}}]` task is checked, the tests you touched pass, and everything is committed.
