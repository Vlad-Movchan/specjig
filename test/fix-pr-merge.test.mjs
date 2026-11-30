import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide, GUARD_WORKFLOW } from '../templates/.sdd/scripts/fix-pr-merge.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', '.sdd', 'scripts', 'fix-pr-merge.mjs');

const SHA = 'a'.repeat(40);
const pr = (over = {}) => ({
  number: 7,
  labels: [{ name: 'ai-fix' }, { name: 'low-risk' }],
  headRefName: 'ai-fix/pr-3-99',
  headRefOid: SHA,
  baseRefName: 'feat/export',
  isCrossRepository: false,
  ...over,
});
let nextId = 1;
const run = (name, conclusion = 'success', over = {}) => ({
  id: nextId++,
  name,
  workflow_id: name,
  event: 'pull_request',
  status: conclusion ? 'completed' : 'in_progress',
  conclusion,
  ...over,
});
const green = () => [run('CI'), run(GUARD_WORKFLOW), run('sdd / spec gate'), run('sdd / drift check')];
const facts = (over = {}) => ({ pr: pr(), headSha: SHA, defaultBranch: 'main', runs: green(), checkRuns: [], status: { state: 'pending', total_count: 0 }, ...over });

test('merges when every run is green, project CI ran and the guard passed', () => {
  assert.equal(decide(facts()).action, 'merge');
});

test('waits while anything on the head commit is still running', () => {
  assert.equal(decide(facts({ runs: [...green(), run('Lint', null)] })).action, 'wait');
  assert.equal(decide(facts({ runs: [run('CI'), run(GUARD_WORKFLOW, null)] })).action, 'wait');
  const external = { id: 1, name: 'buildkite', app: { slug: 'buildkite' }, status: 'queued', conclusion: null };
  assert.equal(decide(facts({ checkRuns: [external] })).action, 'wait');
  assert.equal(decide(facts({ status: { state: 'pending', total_count: 1 } })).action, 'wait');
});

test('blocks on any failure, even while other runs are still going', () => {
  const r = decide(facts({ runs: [...green(), run('Types', 'failure'), run('Lint', null)] }));
  assert.equal(r.action, 'block');
  assert.match(r.reason, /Types/);
  assert.equal(decide(facts({ runs: [...green(), run('Deploy preview', 'action_required')] })).action, 'block');
  assert.equal(decide(facts({ status: { state: 'failure', total_count: 2 } })).action, 'block');
  const external = { id: 1, name: 'buildkite', app: { slug: 'buildkite' }, status: 'completed', conclusion: 'failure' };
  assert.equal(decide(facts({ checkRuns: [external] })).action, 'block');
});

test('a cancelled run superseded by a newer one does not block', () => {
  const cancelled = run('sdd / drift check', 'cancelled');
  const runs = [run('CI'), run(GUARD_WORKFLOW), cancelled, run('sdd / drift check', 'skipped')];
  assert.equal(decide(facts({ runs })).action, 'merge');
  // Actions check runs are judged through their workflow runs, not one by one.
  const stale = { id: 1, name: 'drift', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'cancelled' };
  assert.equal(decide(facts({ runs, checkRuns: [stale] })).action, 'merge');
});

test('the same workflow under another event is judged on its own', () => {
  const runs = [...green(), run('CI', 'failure', { event: 'push', workflow_id: 'CI' })];
  assert.equal(decide(facts({ runs })).action, 'block');
});

test('blocks when the project CI never ran or the guard did not pass', () => {
  const sddOnly = [run(GUARD_WORKFLOW), run('sdd / spec gate')];
  assert.match(decide(facts({ runs: sddOnly })).reason, /no project CI/);
  assert.equal(decide(facts({ runs: sddOnly })).action, 'block');
  assert.equal(decide(facts({ runs: [run('CI'), run('sdd / spec gate')] })).action, 'block');
});

test('skips PRs that are not mergeable fix PRs', () => {
  assert.equal(decide(facts({ pr: null })).action, 'skip');
  assert.equal(decide(facts({ pr: pr({ isCrossRepository: true }) })).action, 'skip');
  assert.equal(decide(facts({ pr: pr({ labels: [{ name: 'ai-fix' }] }) })).action, 'skip');
  assert.equal(decide(facts({ pr: pr({ baseRefName: 'main' }) })).action, 'skip');
  assert.equal(decide(facts({ pr: pr({ headRefOid: 'b'.repeat(40) }) })).action, 'skip');
});

test('the script reads PR, runs and checks through gh and writes step outputs', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-fix-merge-'));
  const answers = {
    'pr list': [pr()],
    'actions/runs': { workflow_runs: green() },
    'check-runs': { check_runs: [] },
    '/status': { state: 'pending', total_count: 0 },
  };
  // Fake gh: answers by the first matching key, logs every call.
  writeFileSync(
    path.join(dir, 'gh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls.log'))}, args + '\\n');
const answers = ${JSON.stringify(answers)};
const key = Object.keys(answers).find((k) => args.includes(k));
if (!key) { console.error('unexpected gh call: ' + args); process.exit(1); }
process.stdout.write(JSON.stringify(answers[key]));
`,
  );
  chmodSync(path.join(dir, 'gh'), 0o755);
  const out = path.join(dir, 'output');
  writeFileSync(out, '');
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      GITHUB_REPOSITORY: 'acme/shop',
      HEAD_BRANCH: 'ai-fix/pr-3-99',
      HEAD_SHA: SHA,
      DEFAULT_BRANCH: 'main',
    },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /::notice::fix PR merge: merge/);
  const outputs = readFileSync(out, 'utf8');
  assert.match(outputs, /^merge<<(\S+)\ntrue\n\1$/m);
  assert.match(outputs, /^pr<<(\S+)\n7\n\1$/m);
  assert.match(outputs, /^base<<(\S+)\nfeat\/export\n\1$/m);
  const calls = readFileSync(path.join(dir, 'calls.log'), 'utf8');
  assert.match(calls, /pr list --repo acme\/shop --head ai-fix\/pr-3-99 --state open/);
  assert.match(calls, new RegExp(`repos/acme/shop/actions/runs\\?head_sha=${SHA}`));
  assert.doesNotMatch(calls, /merge/, 'the script only decides; the workflow merges');
});
