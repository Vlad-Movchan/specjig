#!/usr/bin/env node
// Managed by specjig. CI: a fix PR from the triage agent may not touch tests or specs. Dependency
// files also fail the guard: the agent may prepare such a fix, but a person reviews and merges it.
// Second line of defence after the SDD_MODE=fix hook (the hook can be bypassed; the diff can't).
// Usage: node .sdd/scripts/fix-pr-guard.mjs <base-sha> [head-sha]
import { changedFiles, config, matcher } from './lib.mjs';

const [base, head = 'HEAD'] = process.argv.slice(2);
const cfg = config();
const frozen = matcher([
  ...(cfg.fixMode?.frozenPaths ?? []),
  'openspec/**', '.claude/**', '.sdd/**', '.github/**', '.gitlab/**', '.gitlab-ci.yml',
]);
// Not part of fixMode.frozenPaths: the fix-mode hook reads that list too and would stop the agent
// from preparing the fix at all.
const dependencies = matcher([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'pyproject.toml', 'requirements*.txt', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock',
  'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'libs.versions.toml', 'gradle.lockfile',
  '*.csproj', 'Directory.Packages.props', 'packages.lock.json',
]);

const files = changedFiles(base, head);
const report = (title, list) => {
  if (!list.length) return;
  console.error(`::error::${title}`);
  for (const f of list) console.error(`  ${f}`);
  process.exitCode = 1;
};
report('Fix PR touches frozen paths (tests, specs, harness or workflows):', files.filter(frozen));
report('Fix PR changes dependencies, so it does not merge automatically. A person reviews and merges it:', files.filter((f) => dependencies(f) && !frozen(f)));
if (!process.exitCode) console.log('Fix PR touches no tests, specs, harness or dependency files.');
