@AGENTS.md

<!-- Project-owned: add Claude-specific notes above or below the specjig block. -->

<!-- specjig:begin -->
## Claude Code specifics

Skills installed by the harness (in `.claude/skills/`):

| Need | Skill |
|------|-------|
| Fill in the project facts after `specjig init` | `project-setup` |
| Get to know the project, or one area of it | `project-tour` (`/project-tour [area]`): a local page, then questions |
| Stress-test a plan or a change proposal | `grilling`, `spec-challenge` (proposal + delta specs, high risk) |
| Write code | `test-driven-development` (always) |
| Fix a bug or failing test | `systematic-debugging` |
| Claim that something is done, fixed or passing | `verification-before-completion` |
| Design a module or interface (`design.md`) | `codebase-design` |
| Review a change before the PR | `change-review` |
| Security pass (PII/PHI, auth, tenant isolation) | built-in `/security-review`; rules in `.claude/rules/security.md` |
| Open a PR: spec only, code, or a fix without a change | `change-pr` |
| Answer review comments | `receiving-code-review` |
| Explain why a line exists | `trace-why` |
| Prune `openspec/specs/` | `spec-compaction` |
| OpenSpec workflow | `/openspec-propose`, `/openspec-explore`, `/openspec-apply-change`, `/openspec-archive-change` |

Subagents installed by the harness (in `.claude/agents/`). They start with a fresh context and cannot
ask the human anything: they return questions or `BLOCKED`, and you relay them.

| Agent | Does | Started by |
|-------|------|------------|
| `spec-challenger` | Finds what proposal and delta specs leave undecided | `spec-challenge` skill |
| `plan-verifier` | Checks that all artifacts agree and nothing is left to guess | you, after `tasks.md`: high risk, or before `specjig pipeline run` |
| `layer-implementer` | Implements one layer test-first and commits it | you, for the apply step; one at a time per checkout |
| `change-reviewer` | Reviews a prepared diff along one axis | `change-review` skill |
| `finding-verifier` | Confirms or rejects findings; rechecks after fixes | `change-review` skill |
| `refactorer` | Plans, then performs a behavior-preserving refactor | you; show the human the plan before the second run |

A subagent's "done" is a claim: check the commits and test output before you pass it on.

Hooks in `.claude/settings.json` block secret access, enforce the `Change-Id` trailer on
`git commit`, and freeze tests and `openspec/` when `SDD_MODE=fix`. A hook block is a policy
decision: adjust the action, do not retry it in another form.

Run the spec challenge and code reviews in a **subagent with a fresh context** so the author's
assumptions do not leak into the review.
<!-- specjig:end -->
