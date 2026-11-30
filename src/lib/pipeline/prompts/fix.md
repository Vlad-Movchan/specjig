Fix the blocking review findings for OpenSpec change `{{change}}` (round {{round}}).

You are in a dedicated git worktree on branch `change/{{change}}`; the spec in
`openspec/changes/{{change}}/` is approved and frozen. The reviewer reported:

```json
{{findings}}
```

For each finding, follow the `receiving-code-review` skill: check it against the code and the spec
before changing anything. Fix the real ones; when a finding is wrong, leave the code and say why in
your summary. When a fix changes behavior, write the failing test first
(`test-driven-development`). Run the project's tests: {{commands}}.

Change nothing under `openspec/`. Commit with the trailer
`git commit -m "<conventional subject>" --trailer "Change-Id: {{change}}"` and end with a clean
working tree.

Return `blocked`, with one precise question, when a fix needs a spec change or a decision the
artifacts do not make. Return `failed` after two failed attempts at the same problem. Return `done`
when every real finding is fixed, the tests pass, and everything is committed.
