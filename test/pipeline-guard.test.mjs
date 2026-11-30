import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const GUARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', 'pipeline', 'guard-hook.mjs');
const base = mkdtempSync(path.join(os.tmpdir(), 'sdd-pguard-'));
const repo = path.join(base, 'repo');
const wtRoot = path.join(base, 'repo.worktrees');
const wt = path.join(wtRoot, 'add-export');
mkdirSync(path.join(wt, 'openspec', 'changes', 'add-export'), { recursive: true });
mkdirSync(repo, { recursive: true });
writeFileSync(path.join(wt, 'msg.txt'), 'feat: x\n\nChange-Id: add-export\n');
writeFileSync(path.join(wt, 'other.txt'), 'feat: x\n\nChange-Id: other\n');

const ENV = { SDD_MODE: 'pipeline', SDD_CHANGE_ID: 'add-export', SDD_STAGE: 'apply:backend', SDD_WORKTREE: wt, SDD_REPO_ROOT: repo, SDD_WORKTREE_ROOT: wtRoot };
function guard(input, env = {}) {
  const res = spawnSync('node', [GUARD], { input: JSON.stringify({ cwd: wt, ...input }), encoding: 'utf8', env: { ...process.env, ...ENV, ...env } });
  return { code: res.status, stderr: res.stderr };
}
const tool = (tool_name, tool_input) => ({ tool_name, tool_input });
const bash = (command) => tool('Bash', { command });

test('pipeline guard is inactive outside pipeline mode', () => {
  assert.equal(guard(bash('git push origin main'), { SDD_MODE: '' }).code, 0);
});

test('pipeline guard refuses everything without its change id or worktree', () => {
  assert.equal(guard(tool('Read', { file_path: 'src/a.js' }), { SDD_CHANGE_ID: '' }).code, 2);
  assert.equal(guard(tool('Read', { file_path: 'src/a.js' }), { SDD_WORKTREE: '' }).code, 2);
});

test('pipeline guard blocks spec, harness and out-of-worktree writes', () => {
  const blocked = [
    tool('Write', { file_path: 'openspec/changes/add-export/proposal.md' }),
    tool('Edit', { file_path: `${wt}/openspec/specs/export/spec.md` }),
    tool('Edit', { file_path: 'openspec/changes/other/tasks.md' }),
    tool('Write', { file_path: '.claude/settings.json' }),
    tool('Edit', { file_path: '.sdd/harness.json' }),
    tool('Write', { file_path: '.github/workflows/ci.yml' }),
    tool('Edit', { file_path: 'AGENTS.md' }),
    tool('Write', { file_path: `${repo}/src/a.js` }),
    tool('Write', { file_path: path.join(wtRoot, 'other-change', 'src', 'a.js') }),
    bash('sed -i s/a/b/ openspec/changes/add-export/proposal.md'),
    bash(`echo x > ${repo}/src/a.js`),
    bash('rm -rf .claude/hooks'),
    bash('echo "Level: low" >> openspec/changes/add-export/proposal.md'),
    bash('cat src/a.js > .claude/settings.json'),
    bash('cp src/a.md openspec/specs/x/spec.md'),
    bash('tee .sdd/harness.json < x.json'),
    bash('cd openspec && rm -rf specs'),
    bash('git restore openspec/changes/add-export/proposal.md'),
  ];
  for (const input of blocked) assert.equal(guard(input).code, 2, JSON.stringify(input));
});

test('pipeline guard blocks pushes, branch switches, gh, nested claude and history rewrites', () => {
  const blocked = [
    'git push origin change/add-export',
    'git -C . push',
    'gh pr create --fill',
    'npm test && gh api repos',
    'claude -p "do it"',
    'git switch main',
    'git checkout main',
    'git reset --hard HEAD~2',
    'git rebase -i HEAD~3',
    'git branch -D change/other',
    'git config credential.helper store',
    'npx openspec archive add-export --yes',
    'git commit -m "feat: x" --no-verify --trailer "Change-Id: add-export"',
    'git commit -m "feat: x"',
    'git commit -m "feat: x" --trailer "Change-Id: other"',
    'git commit -F other.txt',
  ];
  for (const cmd of blocked) assert.equal(guard(bash(cmd)).code, 2, cmd);
});

test('pipeline guard allows normal implementation work', () => {
  const allowed = [
    tool('Edit', { file_path: 'src/server/export.ts' }),
    tool('Write', { file_path: `${wt}/test/export.test.ts` }),
    tool('Edit', { file_path: 'openspec/changes/add-export/tasks.md' }),
    tool('Write', { file_path: path.join(os.tmpdir(), 'scratch.txt') }),
    tool('Read', { file_path: 'openspec/changes/add-export/proposal.md' }),
    bash('npm test'),
    bash('git checkout -- src/a.js'),
    bash('git diff main...HEAD'),
    bash('git commit -m "feat(export): add csv" --trailer "Change-Id: add-export"'),
    bash('git commit -m "fix: push notifications for gh users" --trailer "Change-Id: add-export"'),
    bash('git commit -F msg.txt'),
    bash('git log --oneline | grep commit'),
    bash('npm test 2>/dev/null > /tmp/out.txt'),
    // Reading the spec is fine, also next to a redirection (a real agent command).
    bash('pwd && git status --short && ls -R openspec/changes/add-export && cat AGENTS.md 2>/dev/null; echo ---; cat openspec/changes/add-export/tasks.md'),
    bash('cat openspec/changes/add-export/proposal.md 2>&1 | head -50'),
    bash('cp openspec/changes/add-export/tests.md /tmp/plan.md'),
    bash('sed -i "s/\\[ \\] 1.1/[x] 1.1/" openspec/changes/add-export/tasks.md'),
  ];
  for (const input of allowed) assert.equal(guard(input).code, 0, JSON.stringify(input));
});

test('pipeline guard keeps the review stage read-only', () => {
  const env = { SDD_STAGE: 'review:1' };
  assert.equal(guard(tool('Edit', { file_path: 'src/a.js' }), env).code, 2);
  assert.equal(guard(bash('git commit -m "x" --trailer "Change-Id: add-export"'), env).code, 2);
  assert.equal(guard(bash('git diff main...HEAD'), env).code, 0);
  assert.equal(guard(bash('npm test'), env).code, 0);
});
