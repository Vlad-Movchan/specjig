import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { existingHooks, setupGitHooks } from '../src/lib/git-hooks.mjs';

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const hooksPath = (dir) => spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], { cwd: dir, encoding: 'utf8' }).stdout.trim();

function repo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-githooks-'));
  git(dir, 'init', '-q');
  return dir;
}

function hook(dir, name, body = 'exit 0') {
  mkdirSync(path.join(dir, '.git/hooks'), { recursive: true });
  const file = path.join(dir, '.git/hooks', name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** Runs setupGitHooks and returns what it printed. */
function setup(dir, flags) {
  const out = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(original)) console[k] = (...a) => out.push(a.join(' '));
  try {
    setupGitHooks(dir, flags);
  } finally {
    Object.assign(console, original);
  }
  return out.join('\n');
}

test('a repository without hooks gets core.hooksPath=.githooks', () => {
  const dir = repo();
  hook(dir, 'pre-commit.sample');
  assert.deepEqual(existingHooks(dir), []);
  setup(dir);
  assert.equal(hooksPath(dir), '.githooks');
});

test('--no-git-hooks changes nothing', () => {
  const dir = repo();
  setup(dir, { 'no-git-hooks': true });
  assert.equal(hooksPath(dir), '');
});

test('a pre-commit project keeps its hooks and gets the config to add', () => {
  const dir = repo();
  writeFileSync(path.join(dir, '.pre-commit-config.yaml'), 'repos: []\n');
  const out = setup(dir);
  assert.equal(hooksPath(dir), '');
  assert.match(out, /stages: \[commit-msg\]/);
  assert.match(out, /pre-commit install/);
});

test('an existing hook is still run by git after setup', () => {
  const dir = repo();
  hook(dir, 'pre-commit', 'touch hook-ran');
  const out = setup(dir);
  assert.match(out, /\.git\/hooks\/pre-commit/);
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x');
  assert.ok(git(dir, 'status', '--short').includes('hook-ran'));
});

test('a check already called from the project hooks is recognised', () => {
  const dir = repo();
  writeFileSync(path.join(dir, '.pre-commit-config.yaml'), 'entry: node .sdd/scripts/check-commit-msg.mjs\n');
  assert.match(setup(dir), /pre-commit install/, 'configured but commit-msg not installed');
  hook(dir, 'commit-msg');
  const out = setup(dir);
  assert.match(out, /own git hooks/);
  assert.doesNotMatch(out, /pre-commit install/);
});

test('an earlier install that switched hooks off is reported, not changed', () => {
  const dir = repo();
  git(dir, 'config', 'core.hooksPath', '.githooks');
  hook(dir, 'pre-commit');
  assert.match(setup(dir), /switches off[\s\S]*--unset core\.hooksPath/);
  assert.equal(hooksPath(dir), '.githooks');
});
