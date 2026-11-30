Review the implementation of OpenSpec change `{{change}}` (risk: {{risk}}), review round {{round}}.

This stage is read-only: do not edit files, commit, or run commands that write. A separate agent
fixes what you report.

The code under review:

- diff: `git diff {{base}}...HEAD -- . ':(exclude)openspec/changes/{{change}}'`
- commits: `git log {{base}}..HEAD`
- the approved contract: `openspec/changes/{{change}}/` (`proposal.md`, `specs/`, `tests.md`,
  `design.md`)

Check each axis:

- **spec**: every requirement and scenario in the change's `specs/` is implemented and covered by
  the test `tests.md` maps it to; nothing contradicts a scenario; no behavior beyond the change.
- **standards**: the code follows `AGENTS.md`, `CLAUDE.md`, `.claude/rules/*.md` and the
  conventions of the surrounding code; behavior is tested first; fixtures are synthetic; no
  secrets, PII or PHI in code, tests, logs or messages; errors are handled.
{{security}}

Run the project's tests if that helps you judge: {{commands}}.

Severity: `blocking` is anything a human reviewer must not have to find: wrong or missing behavior,
an untested scenario, a broken security rule, failing tests. Everything else is `minor`. Each
finding names the axis, the file and line when there is one, and what is wrong.

Return status `done` with every finding (an empty list when the change is clean). Return `blocked`
only when the review cannot be done, for example because the spec contradicts itself, with the
question.
