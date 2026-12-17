---
name: spec-challenge
description: Challenge an OpenSpec change's proposal and delta specs in a clean context until ambiguities are closed (hidden assumptions, contradictions, edge cases, error behavior). Use for high-risk changes after the delta specs are written and before impact/design/tasks, or when the user says "challenge the spec" or "grill the change".
---

# Spec challenge

Step 4 of the change lifecycle. Skip for **low-risk** changes (proposal says `Risk: low`) unless
the user asks for it.

The challenger must not share the author's context: assumptions the author made silently are
exactly what this step exists to surface.

## 1. Run the challenge in a fresh context

Start the `spec-challenger` subagent (never a fork) with the change id and nothing else: no summary,
no reasoning, no "we already considered". It is read-only and returns numbered questions, each with
the requirement it concerns and a recommended answer.

## 2. Put the questions to the human

A subagent cannot talk to the human, so you run the conversation, in the format of the `grilling`
skill: one round of numbered questions, each with the recommended answer, then wait. Do not answer
for the human and do not soften or drop a question because you know what you meant.

When answers open new questions (the challenger's "Later" list, or an answer that changes the design),
resolve what was decided (step 3), then start a new `spec-challenger` with the change id and the list
of decisions so far. Stop when it returns "Nothing open" or only questions the human defers.

## 3. Resolve every finding

Each finding gets exactly one resolution:

| Resolution | When | Action |
|------------|------|--------|
| **Spec fix** | Requirement wrong, vague or contradictory | Edit the delta requirement |
| **New scenario** | Edge case or error behavior was missing | Add `#### Scenario:` (WHEN/THEN) |
| **Proposal fix** | Scope, motivation or risk level was wrong | Edit `proposal.md` (re-evaluate risk) |
| **Open question** | Answer is genuinely deferrable and changes neither specs, approach nor tasks | Add to `## Open questions` in `proposal.md` with an owner |
| **Out of scope** | Valid but belongs to another change | Note under Non-goals; create a follow-up change if needed |
| **Accepted risk** | Known gap the human accepts | Record in `challenge.md` with who accepted and why |

## 4. Record

Write `openspec/changes/<id>/challenge.md`:

```markdown
# Spec challenge: <id>

Date: YYYY-MM-DD · Rounds: N

| # | Finding | Concerns | Resolution | Outcome |
|---|---------|----------|------------|---------|
| 1 | Behavior on duplicate submit undefined | Req "Create order" | New scenario | "Duplicate submit returns existing order" |
```

Then run `npx openspec validate <id> --strict` and continue with impact, tests, design and tasks.
The complete change folder goes to another person as a spec PR (`change-pr`) before any code.
