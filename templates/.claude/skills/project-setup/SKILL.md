---
name: project-setup
description: Fill in the project facts the harness needs after `specjig init` (stack, layers, commands, paths in AGENTS.md, openspec/config.yaml and .sdd/harness.json) by reading the repository, then check them. Use right after init, when those files still contain TODO, or when the project's folders or commands changed.
---

# Project setup

Later sessions, hooks and CI rely on these facts. Read them from the repository; do not ask the
human for anything the code can answer.

## 1. Find out what is left

Run `node .sdd/scripts/check-setup.mjs`. It lists the remaining TODOs and the paths that match
nothing. The example paths in `.sdd/harness.json` are always wrong until somebody replaces them.

## 2. Fill in the files

| File | What goes in |
|------|--------------|
| `AGENTS.md` | What the project is, stack, layers, branches, commands. If the project had its own `AGENTS.md`, keep its text; add only facts that are missing |
| `openspec/config.yaml` | `context:` one or two lines per entry: stack, layers, conventions such as error format, API style, i18n |
| `.sdd/harness.json` | `layers` and `domainPaths` with paths that exist here; generated code in `ignoreForDrift`. Patterns know only `*`, `**` and `?` |

- Take commands from the build files and CI config, not from habit.
- Branches: which one work starts from and merges into. Compare the docs with `git branch -r` and the
  default branch; a fork often keeps docs that name a branch it does not have. Write down the real
  one, and say which docs are wrong.
- Open a file that proves each convention before you write it down.
- Never put migrations, permissions or API code in `ignoreForDrift`: those are the changes the drift
  check exists for.
- Do not edit between the `specjig` markers.
- Do not remove entries from `fixMode.frozenPaths`; add the project's test folders if they are missing.

## 3. Ask only what the code cannot answer

Client restrictions: what the client allows and forbids. Never guess them and never write "none"
yourself. If the human has no answer yet, leave the TODO.

## 4. Check

1. Run `node .sdd/scripts/check-setup.mjs` until it passes, then `npx openspec schema validate sdd`.
2. Run the test, lint and type-check commands you wrote down. Ask before you install dependencies or
   start services. Never run a command that deletes data.
3. Show the human the diff and report: which commands passed, which failed, which you did not run and
   why, and what is still open.

Do not commit. If the project is new to the human, suggest `/project-tour` next.
