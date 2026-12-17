import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyFiles } from '../src/lib/install.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-agents-'));
await applyFiles(dir);
const read = (f) => readFileSync(path.join(dir, f), 'utf8');

/** Frontmatter as {key: string | string[]}; enough for the flat YAML agents use. */
function frontmatter(text) {
  const out = {};
  let key = null;
  for (const line of text.match(/^---\n([\s\S]*?)\n---\n/)[1].split('\n')) {
    const item = line.match(/^\s+- (.+)$/);
    if (item) (out[key] ||= []).push(item[1]);
    else {
      const [, k, v] = line.match(/^(\w+):\s*(.*)$/);
      key = k;
      out[k] = v;
    }
  }
  return out;
}

const agents = Object.fromEntries(readdirSync(path.join(dir, '.claude/agents')).map((f) => [f.replace(/\.md$/, ''), frontmatter(read(`.claude/agents/${f}`))]));
const WRITERS = ['layer-implementer', 'refactorer'];

test('every agent has explicit tools and model, and only the writers can change anything', () => {
  assert.equal(Object.keys(agents).length, 6);
  for (const [name, a] of Object.entries(agents)) {
    assert.equal(a.name, name);
    assert.ok(a.description && a.model, name);
    const tools = a.tools.split(', ');
    assert.ok(!tools.some((t) => t.startsWith('Agent')), `${name} must not start agents`);
    if (!WRITERS.includes(name)) assert.deepEqual(tools, ['Read', 'Grep', 'Glob'], `${name} must be read-only`);
    for (const s of a.skills || []) assert.ok(existsSync(path.join(dir, '.claude/skills', s, 'SKILL.md')), `${name} preloads missing skill ${s}`);
  }
});

test('CLAUDE.md lists every agent and every harness or vendored skill', () => {
  const text = read('CLAUDE.md');
  for (const a of Object.keys(agents)) assert.ok(text.includes(`\`${a}\``), a);
  for (const s of readdirSync(path.join(dir, '.claude/skills'))) assert.ok(text.includes(`\`${s}\``), s);
});

// --- review-package ------------------------------------------------------------------------
function repo() {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'sdd-review-'));
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const put = (f, text) => {
    mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
    writeFileSync(path.join(cwd, f), text);
  };
  const run = (...args) => spawnSync(process.execPath, [path.join(cwd, '.sdd/scripts/review-package.mjs'), ...args], { cwd, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  return { cwd, git, put, run };
}

test('review-package holds committed, uncommitted and untracked work, without secrets', async () => {
  const { cwd, git, put, run } = repo();
  await applyFiles(cwd);
  put('src/a.js', 'export const a = 1;\n');
  put('config.pem', 'PEM-BODY-OLD\n');
  git('add', '-A', '-f');
  git('commit', '-qm', 'init');
  git('switch', '-qc', 'feature');
  put('src/a.js', 'export const a = 2;\n');
  git('commit', '-qam', 'feat: two', '--trailer', 'Change-Id: add-two');
  appendFileSync(path.join(cwd, 'src/a.js'), 'export const dirty = true;\n');
  put('src/new file.js', `const token = "ghp_${'x'.repeat(36)}";\n`);
  put('secrets/prod.txt', 'TOP-SECRET-VALUE\n');
  renameSync(path.join(cwd, 'config.pem'), path.join(cwd, 'config.txt.pem'));

  const r = run('main');
  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(path.join(cwd, '.sdd/review/review.md'), 'utf8');
  assert.match(text, /feat: two \[Change-Id: add-two\]/);
  assert.match(text, /\+export const a = 2;/);
  assert.match(text, /\+export const dirty = true;/);
  assert.match(text, /- src\/new file\.js \(untracked\)/);
  assert.match(text, /## Left out: secret-bearing files[\s\S]*secrets\/prod\.txt/);
  assert.doesNotMatch(text, /TOP-SECRET-VALUE|PEM-BODY-OLD|ghp_x{36}/);
  assert.match(text, /\[masked: /);
  assert.equal(git('status', '--porcelain', '.sdd/review'), '', 'the package is git-ignored');

  // A second package must not contain the first one.
  assert.equal(run('HEAD', '--name', 'fix').status, 0);
  const fix = readFileSync(path.join(cwd, '.sdd/review/fix.md'), 'utf8');
  assert.match(fix, /\+export const dirty = true;/);
  assert.doesNotMatch(fix, /feat: two|Review package: review/);
});

test('review-package refuses an unknown base, an empty diff and an unsafe name', async () => {
  const { cwd, git, run } = repo();
  await applyFiles(cwd);
  git('add', '-A');
  git('commit', '-qm', 'init');
  assert.equal(run('nope').status, 1);
  assert.match(run('HEAD').stderr, /no reviewable changes/);
  assert.equal(run('HEAD', '--name', '../x').status, 1);
  assert.equal(run().status, 1);
});
