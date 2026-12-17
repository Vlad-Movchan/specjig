// Enables the commit-msg hook without switching off hooks the project already has:
// core.hooksPath makes Git ignore .git/hooks, where pre-commit and lefthook install theirs.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { log, tryRun } from './util.mjs';

const CHECK = 'node .sdd/scripts/check-commit-msg.mjs';
const PRE_COMMIT_CONFIG = '.pre-commit-config.yaml';
const HOOK_MANAGERS = [PRE_COMMIT_CONFIG, 'lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml'];

const PRE_COMMIT_HELP = `  Add the Change-Id check to ${PRE_COMMIT_CONFIG}:

    - repo: local
      hooks:
        - id: change-id
          name: Change-Id trailer
          entry: ${CHECK}
          language: system
          stages: [commit-msg]

  then run: pre-commit install --hook-type pre-commit --hook-type commit-msg`;

const gitHooksDir = (cwd) => {
  const gitDir = tryRun('git', ['rev-parse', '--git-common-dir'], { cwd });
  return gitDir && path.resolve(cwd, gitDir, 'hooks');
};

/** Hook manager configs and hooks in .git/hooks that core.hooksPath=.githooks would switch off. */
export function existingHooks(cwd) {
  const found = HOOK_MANAGERS.filter((f) => existsSync(path.join(cwd, f)));
  const hooksDir = gitHooksDir(cwd);
  if (hooksDir && existsSync(hooksDir)) {
    for (const e of readdirSync(hooksDir, { withFileTypes: true })) {
      if (!e.isDirectory() && !e.name.endsWith('.sample')) found.push(`.git/hooks/${e.name}`);
    }
  }
  return found;
}

/** The project's own hooks already call the check, and Git runs a commit-msg hook. */
function checkWired(cwd, existing) {
  const hooksDir = gitHooksDir(cwd);
  if (!existsSync(path.join(hooksDir, 'commit-msg'))) return false;
  const fileOf = (f) => (f.startsWith('.git/hooks/') ? path.join(hooksDir, path.basename(f)) : path.join(cwd, f));
  return existing.some((f) => readFileSync(fileOf(f), 'utf8').includes('check-commit-msg.mjs'));
}

export function setupGitHooks(cwd, flags = {}) {
  if (flags['no-git-hooks']) return;
  if (!tryRun('git', ['rev-parse', '--is-inside-work-tree'], { cwd })) {
    return log.warn('not a git repository: run "git init" and then "git config core.hooksPath .githooks"');
  }
  const current = tryRun('git', ['config', '--get', 'core.hooksPath'], { cwd });
  if (current && current !== '.githooks') {
    return log.warn(`core.hooksPath is "${current}" (husky?). Call .sdd/scripts/check-commit-msg.mjs from your commit-msg hook.`);
  }
  const existing = existingHooks(cwd);
  if (!existing.length) {
    tryRun('git', ['config', 'core.hooksPath', '.githooks'], { cwd });
    return log.ok('git commit-msg hook enabled (core.hooksPath=.githooks)');
  }
  if (!current && checkWired(cwd, existing)) return log.ok("Change-Id check runs from the project's own git hooks");
  if (current) {
    log.warn(`core.hooksPath=.githooks switches off this project's other git hooks (${existing.join(', ')}).
  To run them again: git config --unset core.hooksPath, then add the Change-Id check to them.`);
  } else {
    log.warn(`the project has its own git hooks (${existing.join(', ')}): core.hooksPath left unchanged, so the Change-Id check does not run on commit yet.`);
  }
  log.info(existing.includes(PRE_COMMIT_CONFIG) ? PRE_COMMIT_HELP : `  Call it from your commit-msg hook: ${CHECK} "$1"`);
}
