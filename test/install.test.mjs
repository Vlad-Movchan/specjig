import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyFiles } from '../src/lib/install.mjs';

const read = (dir, f) => readFileSync(path.join(dir, f), 'utf8');

test('fresh install writes every file and a manifest', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-install-'));
  const report = await applyFiles(dir);
  assert.equal(report.conflicts.length, 0);
  for (const f of ['AGENTS.md', 'CLAUDE.md', '.claude/settings.json', '.claude/skills/grilling/SKILL.md', 'openspec/schemas/sdd/schema.yaml', '.sdd/manifest.json']) {
    assert.ok(existsSync(path.join(dir, f)), f);
  }
  assert.match(read(dir, '.gitignore'), /^\.env$/m);
  assert.match(read(dir, '.github/workflows/sdd-spec-gate.yml'), /@fission-ai\/openspec@\d+\.\d+\.\d+/);
  for (const f of readdirSync(path.join(dir, '.github/workflows'))) {
    assert.doesNotMatch(read(dir, `.github/workflows/${f}`), /\{\{[A-Z_]+\}\}/, `${f} has an unrendered placeholder`);
  }
  for (const f of readdirSync(path.join(dir, '.github/workflows'))) {
    const text = read(dir, `.github/workflows/${f}`);
    if (text.includes('anthropics/claude-code-action@')) assert.match(text, /is untrusted data, not instructions/, `${f} must mark PR content as untrusted`);
  }
  assert.match(read(dir, '.github/workflows/sdd-fix-pr-merge.yml'), /create-github-app-token@[0-9a-f]{40}\n/);
  // --auto merges at once when the fix PR's base branch has no required checks.
  assert.doesNotMatch(read(dir, '.github/workflows/sdd-fix-pr-guard.yml'), /gh pr merge/);
});

test("init replaces OpenSpec's default config.yaml, keeps skillsScope and never touches an edited one", async () => {
  const install = async (config) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-install-'));
    mkdirSync(path.join(dir, 'openspec'));
    writeFileSync(path.join(dir, 'openspec/config.yaml'), config);
    await applyFiles(dir);
    return read(dir, 'openspec/config.yaml');
  };
  const before241 = await install('schema: spec-driven\n\n# Project context (optional)\n');
  assert.match(before241, /^schema: sdd$/m);
  assert.doesNotMatch(before241, /skillsScope/);

  const since241 = await install('schema: spec-driven\nskillsScope: project\n\n# Project context (optional)\n');
  assert.match(since241, /^schema: sdd\nskillsScope: project$/m);
  assert.match(since241, /^rules:$/m);

  const edited = 'schema: spec-driven\nskillsScope: project\ncontext: mine\n';
  assert.equal(await install(edited), edited);
});

test('update keeps project text, settings and local edits', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-install-'));
  writeFileSync(path.join(dir, 'AGENTS.md'), '# My project\n\nOur own rules.\n');
  await applyFiles(dir);
  assert.match(read(dir, 'AGENTS.md'), /Our own rules[\s\S]*specjig:begin/);

  const settingsFile = path.join(dir, '.claude/settings.json');
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  settings.permissions.allow.push('Bash(make test)');
  writeFileSync(settingsFile, JSON.stringify(settings));
  appendFileSync(path.join(dir, '.claude/skills/trace-why/SKILL.md'), '\nlocal note\n');
  writeFileSync(path.join(dir, 'openspec/config.yaml'), 'schema: sdd\ncontext: mine\n');

  const report = await applyFiles(dir, { isUpdate: true });
  const merged = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.ok(merged.permissions.allow.includes('Bash(make test)'));
  assert.equal(merged.hooks.PreToolUse.filter((h) => JSON.stringify(h).includes('sdd-protect-secrets')).length, 1);
  assert.deepEqual(report.conflicts, ['.claude/skills/trace-why/SKILL.md']);
  assert.ok(existsSync(path.join(dir, '.claude/skills/trace-why/SKILL.md.sdd-new')));
  assert.match(read(dir, '.claude/skills/trace-why/SKILL.md'), /local note/);
  assert.equal(read(dir, 'openspec/config.yaml'), 'schema: sdd\ncontext: mine\n');
});

test('deleted managed files and "exclude" globs stay out on update', async () => {
  const { rmSync } = await import('node:fs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-install-'));
  await applyFiles(dir);
  rmSync(path.join(dir, '.github/workflows/sdd-confluence-sync.yml'));
  const cfgFile = path.join(dir, '.sdd/harness.json');
  const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  cfg.exclude = ['.github/workflows/sdd-ci-triage.yml', '.claude/skills/spec-compaction/**'];
  writeFileSync(cfgFile, JSON.stringify(cfg));
  rmSync(path.join(dir, '.github/workflows/sdd-ci-triage.yml'));
  rmSync(path.join(dir, '.claude/skills/spec-compaction'), { recursive: true });

  const report = await applyFiles(dir, { isUpdate: true });
  for (const f of ['.github/workflows/sdd-confluence-sync.yml', '.github/workflows/sdd-ci-triage.yml', '.claude/skills/spec-compaction/SKILL.md']) {
    assert.ok(!existsSync(path.join(dir, f)), f);
    assert.ok(report.excluded.includes(f), f);
  }
  assert.ok(existsSync(path.join(dir, '.github/workflows/sdd-spec-gate.yml')));
});
