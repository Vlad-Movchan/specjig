---
name: change-review
description: Review a change against its OpenSpec specs, the project's standards and for bugs (plus security when risk is high), with one read-only reviewer per axis and every finding verified before it reaches you. Use before opening a PR, after apply, or when the user asks to review a branch, a change or work in progress.
---

# Change review

Step 10 of the change lifecycle. Separate reviewers, because code can pass one axis and fail another:
perfectly clean code that builds the wrong thing, or the right thing with a bug in it.

You coordinate. Do not review the diff yourself: you probably wrote it, or watched it being written.

## 1. Scope

- **Base:** what the user named, else the default branch (`origin/HEAD`, `main`).
- **Change:** the id from the user, the `Change-Id` trailers since the base, or the only active
  change. With `Change-Id: none` there is no spec to check: skip the spec axis and say so.
- **Risk:** `Level:` in `proposal.md`. Without a proposal, judge by the risk rule in `AGENTS.md`.

## 2. Package the diff

```bash
node .sdd/scripts/review-package.mjs <base>
```

It writes commits and diff, uncommitted work included, to `.sdd/review/review.md`. Reviewers have no
shell, so this file is what they see. If it reports left-out or masked secrets, tell the human first.
Note the commit you are on: the recheck starts from it.

## 3. Review, in parallel

Start one `change-reviewer` subagent per axis, all in one message:

| Axis | When |
|------|------|
| `spec` | the change has an id |
| `standards` | always |
| `correctness` | always |
| `security` | risk is high |

Give each the axis, the package path and the change id. Nothing else: no summary of what you built,
no hints about what is fine.

## 4. Verify

If there are findings, start one `finding-verifier` in mode `verify` with all of them, numbered, the
package path and the change id. One run for the whole report, not one per finding.

## 5. Report

Group by axis and do not rank across axes. Show a defect that several axes found once, under the axis
it breaks most directly, and name the others in brackets. Show confirmed findings, blocking first, with file, line
and fix. Then unclear ones with what is missing to decide. Then rejected ones, one line each with the
reason, so the human can overrule you. End with the count of confirmed blocking findings.

For high risk also run `/security-review`; it knows general vulnerabilities, the security axis knows
this project's rules.

## 6. Fix and recheck

Fix confirmed findings with the `receiving-code-review` skill, test first when behavior changes.
Then package only the fix and have it checked; do not run the full review again:

```bash
node .sdd/scripts/review-package.mjs <commit noted in step 2> --name fix
```

If step 2 covered uncommitted work, that commit does not separate the fix from the rest: package from
`<base>` instead. Start `finding-verifier` in mode `recheck` with the confirmed findings and
`.sdd/review/fix.md`. After two rounds with something still open, stop and put it to the human.
