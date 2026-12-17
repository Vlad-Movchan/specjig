import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyFiles } from '../src/lib/install.mjs';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GITHUB_OUTPUT: '' };
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();

async function repo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-ci-'));
  await applyFiles(dir);
  git(dir, 'init', '-q');
  commit(dir, 'none');
  return dir;
}

/** Writes the files, commits them under a Change-Id and returns the previous commit. */
function commit(dir, id, files = {}) {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'x', '--trailer', `Change-Id: ${id}`);
  return 'HEAD~1';
}

const script = (dir, name, args, extra = {}) =>
  spawnSync(process.execPath, [`.sdd/scripts/${name}.mjs`, ...args], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' });

test('fix-PR guard: source passes; tests, specs, CI config and dependencies do not', async () => {
  const dir = await repo();
  const guard = (files) => script(dir, 'fix-pr-guard', [commit(dir, 'none', files)]);

  assert.equal(guard({ 'src/a.js': '1' }).status, 0);
  assert.equal(guard({ 'src/my-package.json.js': '1', 'docs/uv.lock.md': '1' }).status, 0);
  for (const f of ['tests/a.js', 'src/a.test.js', 'openspec/specs/a/spec.md', '.gitlab-ci.yml', '.gitlab/ci/x.yml', '.github/workflows/x.yml', '.sdd/x.json']) {
    const r = guard({ [f]: '1' });
    assert.equal(r.status, 1, f);
    assert.match(r.stderr, /frozen paths/, f);
  }
  for (const f of ['package.json', 'frontend/package.json', 'yarn.lock', 'pyproject.toml', 'uv.lock', 'requirements-dev.txt']) {
    const r = guard({ [f]: '1' });
    assert.equal(r.status, 1, f);
    assert.match(r.stderr, /A person reviews and merges it/, f);
  }
});

test('drift check: domain code needs a delta spec, a change on the base branch or low-risk', async () => {
  const dir = await repo();
  const verdict = (base, extra) => script(dir, 'drift-check', [base], extra).stdout.match(/^verdict=(.*)$/m)?.[1];
  const spec = 'openspec/changes/add-export/specs/data-export/spec.md';

  assert.equal(verdict(commit(dir, 'none', { 'src/a.js': '1' })), 'needs-review');
  assert.equal(verdict('HEAD~1', { PR_LABELS: 'low-risk' }), 'skip:low-risk');
  assert.equal(verdict(commit(dir, 'add-export', { 'src/a.js': '2' })), 'needs-review', 'the id names no change');
  assert.equal(verdict(commit(dir, 'add-export', { [spec]: 'x' })), 'skip:no-domain-changes', 'spec PR');
  assert.equal(verdict(commit(dir, 'add-export', { 'src/a.js': '3' })), 'ok:change-specs-on-base', 'code PR after the spec PR');
  assert.equal(verdict(commit(dir, 'none', { 'src/a.js': '4' })), 'needs-review');
  assert.equal(verdict(commit(dir, 'add-export', { 'src/a.js': '5', [spec]: 'y' })), 'ok:delta-specs-present');
});
