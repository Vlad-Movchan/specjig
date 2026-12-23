# Skills and subagents

## Skills

| Skill | Source | Why this one |
|-------|--------|--------------|
| `grilling` | mattpocock/skills, pinned | Turns a plan into a design tree of decisions; the engine of `spec-challenge` |
| `test-driven-development` | obra/superpowers, pinned | Chosen over mattpocock `tdd`, see below |
| `systematic-debugging` | obra/superpowers, pinned | Hypothesis → verification → fix + regression test |
| `verification-before-completion` | obra/superpowers, pinned | No "done" without a fresh run of the command that proves it. `systematic-debugging` refers to it |
| `codebase-design` | mattpocock/skills, pinned | Vocabulary and tests for module interfaces; used for `design.md` and by `refactorer`. Its "design it twice" compares several interfaces from parallel subagents |
| `receiving-code-review` | obra/superpowers, pinned | Handling comments: verify, accept or push back with a reason |
| `project-setup` | ours | Fills in the facts `init` cannot know and runs `check-setup.mjs`, which fails on paths that match nothing. `/init` writes `CLAUDE.md` and does not know the harness files |
| `project-tour` | ours | Shows a newcomer the project as a local page, then asks questions about it. The agent writes the content, `project-tour.mjs` builds the page and fails on quotes that are not in the code. Checked `visual-explainer` (general purpose, can upload pages) and `walkthrough` (no license) first |
| `spec-challenge` | ours | Step 4: the `spec-challenger` agent questions proposal + delta specs, the main session runs the rounds with you in `grilling` format; resolution table; writes `challenge.md` |
| `change-review` | ours | Step 10: one read-only reviewer per axis (spec, standards, correctness, security), findings verified before anyone fixes them |
| `change-pr` | ours | Thin `gh pr create` (GitLab: `glab mr create`) wrapper for three kinds of PR (spec only, code, fix without a change): Change-Id check, links to change/specs/tests |
| `trace-why` | ours | git blame → commit → Change-Id → change folder |
| `spec-compaction` | ours | Prune `specs/` via a REMOVED/MODIFIED change with test evidence. Checked `sdd-spec-gc` and `spec-compact` first; neither uses test coverage |

**TDD: superpowers over mattpocock.** Matt's `tdd` requires confirming test seams with the user
before every test, which blocks autonomous `apply`; in this harness the seams are already decided
in `tests.md`. Superpowers' skill is built for an agent working alone: an iron law (no production
code without a failing test), a mandatory "watch it fail" step, a rationalization table and a
verification checklist. Matt's anti-pattern notes (implementation-coupled, tautological tests) are
covered by the `tests` artifact rules and `.claude/rules/test-data.md`.

**Code review: ours performs, superpowers answers.** `change-review` replaced the vendored mattpocock
`code-review` (`two-axis-review`). That one looks for specs in an issue tracker, asks for a setup skill
the harness does not ship, and has no axis for plain bugs. We kept its best idea: axes are reviewed
separately and not ranked against each other. `receiving-code-review` is the other side: what to do
with comments you get.

**Not included.** `brainstorming`, `writing-plans`, `executing-plans`, `subagent-driven-development`
(superpowers), `to-spec`, `to-tickets`, `implement-spec` (mattpocock) are a second planning process next
to OpenSpec. mattpocock `diagnosing-bugs` and superpowers `requesting-code-review` overlap with skills
listed above. `domain-modeling` keeps ADRs in `docs/adr/`, which would compete with archived `design.md`.

## Subagents

Installed to `.claude/agents/`. A subagent starts with a fresh context, so the author's assumptions do
not leak into a review, and only its result comes back, so the main session stays short.

| Agent | Tools | Model | Why a separate agent |
|-------|-------|-------|----------------------|
| `spec-challenger` | read-only | opus | Must not share the author's assumptions |
| `plan-verifier` | read-only | opus | Reads the plan as someone who cannot ask the author. `openspec validate` checks format only |
| `layer-implementer` | read, write, shell | sonnet | Test runs and dead ends of one layer stay out of the main session |
| `change-reviewer` | read-only | sonnet | One run per axis, so one axis does not mask another |
| `finding-verifier` | read-only | sonnet | Filters false findings before they cost a fix round. One run per report |
| `refactorer` | read, write, shell | sonnet | Refactors have no spec, so it pins behavior with tests first. Plan and refactor are separate runs |

**Read-only by construction.** The reviewing agents have only Read, Grep and Glob. A prompt injection in
a diff can mislead such an agent, but cannot make it change files, run commands or send anything out.
They get the diff as a file from `.sdd/scripts/review-package.mjs`, which leaves out secret-bearing
files and masks strings that look like secrets.

**No nesting.** No agent may start others; the skills do that from the main session.

**Costs.** A `change-review` is three or four reviewer runs plus one verifier, each with its own context.
For a trivial change, one `change-reviewer` on the `correctness` axis is enough.

**Models.** To change one, edit `model:` in the agent file (`update` then keeps your version), or delete
an agent you do not want.

`specjig pipeline` does not use these agents: its stages are separate sessions already, with their own
prompts and no subagents.
