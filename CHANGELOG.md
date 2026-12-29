# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.6.0] - 2026-12-29

### Added

- Spec PR: `change-pr` can open a draft PR with only `openspec/changes/<id>/`, so another person
  reviews the spec of a high-risk change before there is code. It is a step in `AGENTS.md`, and
  apply asks for it on high-risk changes.
- `change-pr` also covers fixes that need no change.
- `project-setup` skill: the agent fills in the project facts (stack, layers, branches, commands,
  paths) after `init`. `check-setup.mjs` fails on remaining TODOs, paths that match no file and layers
  the drift check would ignore.
- `project-tour` skill: a local page that shows a newcomer the project's parts, one action followed
  through the code, risky areas and vocabulary, then questions about it. The page is built by
  `project-tour.mjs`, which fails on quotes that are not in the code.
- `## Ticket` in the proposal, and the ticket in PR descriptions.
- GitLab: `specjig init --ci gitlab` installs jobs for GitLab CI instead of the GitHub workflows
  (`docs/gitlab-ci.md`). GitHub stays the default; the choice is remembered, and
  `update --ci …` switches. All nine workflows have a counterpart. The agent gets no GitLab token and
  no shell: scripts post its findings, commit its fixes and merge green fix MRs from a schedule.
- `specjig gitlab-setup` creates the labels and checks `.gitlab-ci.yml` and the CI/CD variables.
- `specjig pipeline run --pr` opens a draft MR with `glab` when the project uses GitLab CI.

### Changed

- Three paths instead of "every behavior change goes through a change". Risky areas always take a
  full change, bug fixes included. Outside them, a fix that restores behavior already written in a
  spec, ticket, doc or test needs no change, only a regression test and `Change-Id: none`. The
  definition of high risk is the same. A refactor in a risky area now needs a change
  (`skip_specs: true`).
- CI triage no longer labels dependency fixes `low-risk`, and the fix-PR guard fails on dependency
  manifests and lockfiles. A person merges those fixes. The guard also blocks `.gitlab-ci.yml` and
  `.gitlab/`.
- GitLab tokens (`glpat-…` and the other `gl…-` prefixes) count as secrets, and the secrets hook and
  permissions block `~/.config/glab-cli/` and `glab` commands that print a token. Pipeline agents may
  not change `.gitlab-ci.yml` or `.gitlab/` or use `glab`.
- The review step in `AGENTS.md` names the commands to run: tests, lint, types, `openspec validate`.
- Bumped the pinned OpenSpec from 2.1.1 to 2.4.2. In projects where the harness manages OpenSpec,
  `specjig update` also refreshes the OpenSpec skills and adds the `/openspec` router skill.

### Fixed

- `init` no longer switches off existing git hooks. It set `core.hooksPath=.githooks` even when the
  project used pre-commit, lefthook or its own hooks in `.git/hooks`, and Git then ignored them
  without a message. It now leaves them alone and prints what to add. `update` reports projects where
  this already happened.
- The drift check no longer warns on a code PR whose specs were merged earlier.
- `init` sets `schema: sdd` with OpenSpec 2.4.1 and newer too. Their `openspec init` adds
  `skillsScope` to `openspec/config.yaml`, so `init` took the default file for an edited one and kept it.

## [0.5.0] - 2026-12-18

### Added

- Subagents in `.claude/agents/`: `spec-challenger`, `plan-verifier`, `layer-implementer`,
  `change-reviewer`, `finding-verifier` and `refactorer`. See
  [docs/skills.md](docs/skills.md#subagents).
- `change-review` skill: one read-only reviewer per axis (spec, standards, correctness, security for
  high risk), findings verified before they are fixed, and a recheck of only the fix.
- `.sdd/scripts/review-package.mjs` writes the diff for reviewers to `.sdd/review/` (git-ignored),
  without secret-bearing files and with secret-looking strings masked.
- Pinned skills `verification-before-completion` (obra/superpowers) and `codebase-design`
  (mattpocock/skills).

### Removed

- `two-axis-review`, replaced by `change-review`. `specjig update` deletes it unless you edited it.
- Choosing MCP servers and plugins at `init`: the `--mcp` and `--plugins` flags, the pinned Playwright
  MCP and the import from your Claude Code. The harness no longer reads or writes `.mcp.json`; add
  servers with `claude mcp add --scope project`.

### Changed

- `spec-challenge` uses the `spec-challenger` agent and runs the question rounds in the main session;
  a subagent cannot ask the human.

- Bumped the pinned skills `grilling` and `systematic-debugging`.

### Security

- The CI agents (spec-aware review, drift check, CI triage) are told to treat everything a PR brings
  in, including the diff, commit messages and CI logs, as untrusted data: they do not follow
  instructions found there, report them, and never post credentials.

## [0.4.0] - 2026-11-30

### Added

- `specjig pipeline run <id…>` implements approved OpenSpec changes in parallel on your machine,
  with headless Claude Code agents billed to your Claude subscription. Each change gets its own
  worktree and `change/<id>` branch and runs apply (one agent per layer), a read-only review, fix
  rounds and verify checks without a human in between; `--pr` pushes the branch and opens a draft
  PR. Changes that share a capability or touch overlapping paths are deferred. The run pauses at
  your subscription's usage limit and continues with the next `run`. Agents run with
  `--permission-mode dontAsk`, a pipeline guard hook and a stripped environment, and the
  orchestrator checks every stage's diff before anything is pushed. `pipeline status` and
  `pipeline clean` manage the runs. Settings in `.sdd/harness.json` → `pipeline` (defaults apply
  when missing). See [docs/pipeline.md](docs/pipeline.md).
- `AGENTS.md` describes pipeline mode for agents.
- `sdd-fix-pr-merge` workflow and `.sdd/scripts/fix-pr-merge.mjs`. They merge a low-risk fix PR
  from the CI triage agent only after every workflow run, check and status on its head commit is
  green, your own CI ran on it and the fix-PR guard passed. Optional merge app
  (`SDD_MERGE_APP_CLIENT_ID`, `SDD_MERGE_APP_PRIVATE_KEY`) so CI restarts on the PR the fix lands
  in; `github-setup` reports it. See [docs/ci.md](docs/ci.md#fix-pr-merge).

### Changed

- `audit-secrets` also scans the transcripts of the repository's other worktrees, where pipeline
  agents run.

### Fixed

- Low-risk fix PRs no longer merge before their CI finishes. `sdd-fix-pr-guard` used
  `gh pr merge --auto`, which merges at once when the base branch has no required checks, and fix
  PRs target the failing PR's branch, which usually has none. The guard now only checks the diff.
  After `specjig update`, put your CI workflow names in `sdd-fix-pr-merge.yml`; "Allow
  auto-merge" is no longer needed.

## [0.3.0] - 2026-11-24

### Added

- `init` lets you choose MCP servers and plugins: the harness's Playwright MCP plus the MCP servers
  (user and local scope) and plugins already connected in your Claude Code. Chosen servers go to
  `.mcp.json`, plugins to `.claude/settings.json` (`enabledPlugins`, `extraKnownMarketplaces`).
  Secrets in copied servers become `${VAR}` references. New flags `--mcp` and `--plugins` for
  `init` and `update`; `update` keeps the choice.

### Changed

- The drift check, spec-aware review and CI triage workflows authenticate to the Claude API with
  workload identity federation (repository variables `ANTHROPIC_FEDERATION_RULE_ID`,
  `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, optional `ANTHROPIC_WORKSPACE_ID`)
  instead of a stored API key. The `ANTHROPIC_API_KEY` secret keeps working as a fallback while
  the federation variables are unset, so existing setups need no change. The security review
  still needs the secret and now skips with a notice without it. `github-setup` reports which
  credentials are configured. See [docs/ci.md](docs/ci.md#claude-api-access).

### Fixed

- `update` duplicated arguments in `.mcp.json` when a pinned MCP server version changed (the
  array merge kept the old `@playwright/mcp@…` argument). Harness servers are now replaced as a
  whole while untouched.

## [0.2.0] - 2026-11-24

### Changed

- The npm package, the CLI command (`npx specjig …`) and the GitHub repository are now named
  `specjig`.

## [0.1.1] - 2026-11-24

### Changed

- Releases publish to npm through Trusted Publishing (OIDC) with automatic provenance.

### Fixed

- `--version` printed the help text instead of the version (`-v` worked).

## [0.1.0] - 2026-11-23

### Added

- CLI: `init`, `update`, `check`, `audit-secrets`, `github-setup`.
- OpenSpec integration with two modes: `install` (harness pins and bumps `@fission-ai/openspec`,
  2.1.1) and `existing` (keeps the project's own OpenSpec; CI uses its version).
- `sdd` schema, a fork of `spec-driven`: risk levels, `impact` and `tests` artifacts,
  layer-split tasks, mandatory Open questions, TDD in apply.
- `AGENTS.md` / `CLAUDE.md` with the change lifecycle, traceability and governance.
- Claude Code settings: `permissions.deny` for secrets and real data, hooks
  `sdd-protect-secrets`, `sdd-prompt-guard`, `sdd-fix-mode-guard`, `sdd-commit-guard`.
- Rules: security (PII/PHI, auth, tenant isolation), test data, openspec.
- Pinned skills: `grilling`, `two-axis-review` (mattpocock/skills); `test-driven-development`,
  `systematic-debugging`, `receiving-code-review` (obra/superpowers).
- Own skills: `spec-challenge`, `change-pr`, `trace-why`, `spec-compaction`.
- Playwright MCP, pinned.
- `Change-Id` commit trailer enforced by Claude hook, git `commit-msg` hook and CI.
- Workflows: spec gate, drift check, spec-aware review, security review, CI triage with fix PRs,
  fix-PR guard with auto-merge, release notes, Confluence sync.
- Update model with file ownership (managed / block / merge / seed), `.sdd-new` on conflicts, and opt-outs (deleted files or `exclude` in `.sdd/harness.json` stay out).

[Unreleased]: https://github.com/Vlad-Movchan/specjig/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/Vlad-Movchan/specjig/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Vlad-Movchan/specjig/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Vlad-Movchan/specjig/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Vlad-Movchan/specjig/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Vlad-Movchan/specjig/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/Vlad-Movchan/specjig/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Vlad-Movchan/specjig/releases/tag/v0.1.0
