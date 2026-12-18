// End-to-end tests of the orchestrator against real git, with stand-ins for `claude` and `gh`.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from '../src/lib/pipeline/config.mjs';
import { repoPaths } from '../src/lib/pipeline/git.mjs';
import { pipeline } from '../src/lib/pipeline/index.mjs';
import { runPipeline } from '../src/lib/pipeline/run.mjs';
import { acquireLock, load, stateDir } from '../src/lib/pipeline/state.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const silent = { info() {}, ok() {}, warn() {}, step() {} };

function wrapper(dir, name, script) {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(FIXTURES, script))} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

function change(repo, id, { cap = id, paths = [`src/${id}`], layers = ['backend'], risk = 'low', questions = 'None' } = {}) {
  const dir = path.join(repo, 'openspec', 'changes', id);
  const w = (f, s) => {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), s);
  };
  w('.openspec.yaml', 'schema: sdd\n');
  w('proposal.md', `# Proposal\n\n## Why\n\nUsers need ${id}.\n\n## Risk\n\nLevel: ${risk}\n\n## Open questions\n\n${questions}\n`);
  w(`specs/${cap}/spec.md`, `## ADDED Requirements\n\n### Requirement: ${id} works\nThe system SHALL do ${id}.\n\n#### Scenario: happy path\n- **WHEN** asked\n- **THEN** it works\n`);
  w('impact.md', `# Impact\n\n## Layers\n\n| Layer | Modules / paths | Requirements served |\n|---|---|---|\n${layers.map((l) => `| ${l} | ${paths.map((p) => `\`${p}/\``).join(', ')} | ${id} works |`).join('\n')}\n\n## Data\n\nNone\n`);
  w('tests.md', '# Test plan\n\nUnit tests.\n');
  w('design.md', '# Design\n\nNot needed: small change.\n');
  if (risk === 'high') w('challenge.md', '# Challenge\n\nDone.\n');
  w('tasks.md', `# Tasks\n\n${layers.map((l, i) => `## ${i + 1}. [${l}] ${l} part\n\n- [ ] ${i + 1}.1 implement ${id} in ${l}\n`).join('\n')}`);
}

function setup(changes = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'sdd-pipe-'));
  const repo = path.join(base, 'repo');
  const origin = path.join(base, 'origin.git');
  const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  sh(base, 'init', '-q', '--bare', origin);
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 'dev@example.test');
  sh(repo, 'config', 'user.name', 'Dev');
  writeFileSync(path.join(repo, 'AGENTS.md'), '# App\n\n## Commands\n\n| Purpose | Command |\n|---|---|\n| Unit | `npm test` |\n| Lint | TODO |\n');
  mkdirSync(path.join(repo, '.sdd'));
  writeFileSync(path.join(repo, '.sdd', 'harness.json'), JSON.stringify({ layers: { backend: ['src/server/**'], frontend: ['src/web/**'] }, pipeline: { setup: [], worktreeRoot: path.join(base, 'wts') } }));
  for (const [id, opts] of Object.entries(changes)) change(repo, id, opts);
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', 'init', '--trailer', 'Change-Id: none');
  sh(repo, 'remote', 'add', 'origin', origin);
  sh(repo, 'push', '-q', 'origin', 'main');

  const log = path.join(base, 'claude.log');
  const ghLog = path.join(base, 'gh.log');
  writeFileSync(log, '');
  writeFileSync(ghLog, '');
  const glabLog = path.join(base, 'glab.log');
  writeFileSync(glabLog, '');
  const scenarioFile = path.join(base, 'scenario.json');
  const env = {
    SPECJIG_CLAUDE_BIN: wrapper(base, 'claude', 'fake-claude.mjs'),
    SPECJIG_GH_BIN: wrapper(base, 'gh', 'fake-gh.mjs'),
    FAKE_CLAUDE_LOG: log,
    FAKE_CLAUDE_SCENARIO: scenarioFile,
    FAKE_GH_LOG: ghLog,
    SPECJIG_GLAB_BIN: wrapper(base, 'glab', 'fake-glab.mjs'),
    FAKE_GLAB_LOG: glabLog,
    ANTHROPIC_API_KEY: 'sk-ant-test-not-a-key',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
  };
  const { root, common } = repoPaths(repo);
  const ctx = {
    base,
    repo,
    origin,
    root,
    common,
    scenario: (s) => writeFileSync(scenarioFile, JSON.stringify(s)),
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    ghCalls: () => readFileSync(ghLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    glabCalls: () => readFileSync(glabLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    git: (...a) => sh(repo, ...a),
    state: () => load(stateDir(common)),
    async run(ids, { flags = {}, opts = {}, deps = {} } = {}) {
      const saved = { ...process.env };
      Object.assign(process.env, env);
      try {
        return await runPipeline({
          root,
          common,
          ids,
          cfg: loadConfig(root, { parallel: '2', ...flags }),
          opts,
          deps: { openspec: () => '', authStatus: () => ({ loggedIn: true, authMethod: 'claude.ai' }), ...deps },
          out: silent,
        });
      } finally {
        for (const k of Object.keys(env)) if (k in saved) process.env[k] = saved[k];
        else delete process.env[k];
      }
    },
  };
  ctx.scenario({});
  return ctx;
}

test('independent changes run in parallel, each on its own branch, to done', async () => {
  const t = setup({ 'add-export': { cap: 'data-export', paths: ['src/server/export'] }, 'add-import': { cap: 'data-import', paths: ['src/web/import'], layers: ['frontend'] } });
  t.scenario({ 'sdd:add-export:apply:backend': { sleep: 400, checkLayer: true, edits: { 'src/server/export/a.js': '1\n' }, commit: 'feat: export' } });
  const mainBefore = t.git('rev-parse', 'main');
  const s = await t.run(['add-export', 'add-import']);

  assert.deepEqual(s.done.map((d) => d.id).sort(), ['add-export', 'add-import']);
  assert.equal(t.git('rev-parse', 'main'), mainBefore, 'main is untouched');
  for (const id of ['add-export', 'add-import']) {
    const msgs = t.git('log', '--format=%B%x1e', `main..change/${id}`).split('\x1e').map((m) => m.trim()).filter(Boolean);
    assert.ok(msgs.length >= 1);
    for (const m of msgs) assert.match(m, new RegExp(`^Change-Id: ${id}$`, 'm'));
    assert.match(t.git('show', `change/${id}:openspec/changes/${id}/tasks.md`), /- \[x\]/);
    assert.match(readFileSync(path.join(t.repo, 'openspec', 'changes', id, 'tasks.md'), 'utf8'), /- \[ \]/, 'the main checkout keeps its spec');
  }
  const calls = t.calls();
  assert.deepEqual(calls.map((c) => c.name).sort(), ['sdd:add-export:apply:backend', 'sdd:add-export:review:1', 'sdd:add-import:apply:frontend', 'sdd:add-import:review:1']);
  for (const c of calls) {
    assert.equal(c.hasApiKey, false, 'no API key reaches the agent');
    assert.equal(c.sshAgent, false);
    assert.equal(c.permissionMode, 'dontAsk');
    assert.equal(c.settingSources, 'project');
    assert.equal(c.sdd.mode, 'pipeline');
    assert.equal(c.cwd, realpathSync(path.join(t.base, 'wts', c.sdd.id)));
  }
  const exp = calls.find((c) => c.name === 'sdd:add-export:apply:backend');
  const imp = calls.find((c) => c.name === 'sdd:add-import:apply:frontend');
  assert.ok(imp.start < exp.end && exp.start < imp.end, 'the two apply stages overlapped');
  assert.equal(t.state().changes['add-export'].status, 'done');
});

test('a conflicting change is deferred, and an unready one is reported', async () => {
  const t = setup({
    a: { cap: 'export', paths: ['src/server/export'] },
    b: { cap: 'export', paths: ['src/web/other'] },
    c: { cap: 'other', paths: ['src/server/export/csv'] },
    d: { questions: '- Which format? (owner: PM)' },
  });
  const s = await t.run(['a', 'b', 'c', 'd']);
  assert.deepEqual(s.done.map((x) => x.id), ['a']);
  assert.deepEqual(s.deferred.map((x) => x.id), ['b', 'c']);
  assert.match(s.deferred[0].reason, /capability "export"/);
  assert.match(s.deferred[1].reason, /both touch/);
  assert.deepEqual(s.notReady.map((x) => x.id), ['d']);
  assert.match(s.notReady[0].reasons.join(), /Open questions/);
  assert.equal(t.calls().filter((c) => c.sdd.id !== 'a').length, 0);
});

test('blocking review findings go to a fix round, then a clean review', async () => {
  const t = setup({ a: {} });
  const finding = { axis: 'spec', severity: 'blocking', file: 'src/a.js', message: 'scenario "happy path" has no test' };
  t.scenario({ 'sdd:a:review:1': { output: { status: 'done', summary: 'one issue', findings: [finding] } } });
  const s = await t.run(['a']);
  assert.deepEqual(s.done.map((x) => x.id), ['a']);
  assert.deepEqual(t.calls().map((c) => c.name), ['sdd:a:apply:backend', 'sdd:a:review:1', 'sdd:a:fix:1', 'sdd:a:review:2']);
  assert.match(t.calls()[2].prompt, /blocking review findings/);
});

test('a blocked agent hands the change to a human with its question', async () => {
  const t = setup({ a: {} });
  t.scenario({ 'sdd:a:apply:backend': { output: { status: 'blocked', summary: 'spec unclear', question: 'Should export include archived rows?' } } });
  const s = await t.run(['a']);
  assert.deepEqual(s.needsHuman.map((x) => [x.id, x.question]), [['a', 'Should export include archived rows?']]);
  assert.equal(t.state().changes.a.status, 'needs-human');
});

test('a usage limit pauses the run; the next run continues without redoing finished steps', async () => {
  const t = setup({ a: {} });
  const past = Math.floor(Date.now() / 1000) - 60;
  t.scenario({
    'sdd:a:review:1': [
      { rateLimit: { status: 'rejected', resetsAt: past }, result: { is_error: true, structured_output: undefined, result: "You've hit your session limit" } },
      {},
    ],
  });
  const first = await t.run(['a']);
  assert.deepEqual(first.paused.map((x) => x.id), ['a']);
  assert.match(first.paused[0].reason, /usage limit/);
  assert.equal(t.state().changes.a.status, 'paused');

  const second = await t.run([]);
  assert.deepEqual(second.done.map((x) => x.id), ['a']);
  assert.equal(t.calls().filter((c) => c.name === 'sdd:a:apply:backend').length, 1, 'apply ran once');
});

test('high subscription usage stops new stages before they start', async () => {
  const t = setup({ a: {} });
  const later = Math.floor(Date.now() / 1000) + 3600;
  t.scenario({ 'sdd:a:apply:backend': { checkLayer: true, edits: { 'src/a.js': '1\n' }, commit: 'feat: a', rateLimit: { status: 'allowed', resetsAt: later, unifiedWindows: { five_hour: { utilization: 0.95, resetsAt: later } } } } });
  const s = await t.run(['a']);
  assert.match(s.paused[0].reason, /usage is at 95%/);
  assert.equal(t.calls().length, 1, 'review did not start');
});

test('the post-stage check catches an agent that edited the approved spec', async () => {
  const t = setup({ a: {} });
  t.scenario({ 'sdd:a:apply:backend': { checkLayer: true, edits: { 'openspec/changes/a/proposal.md': 'rewritten\n', 'src/a.js': '1\n' }, commit: 'feat: a' } });
  const s = await t.run(['a']);
  assert.equal(s.needsHuman[0].id, 'a');
  assert.match(s.needsHuman[0].reason, /proposal\.md: the approved spec changed/);
  assert.equal(t.calls().length, 1, 'no review after a violation');
});

test('apply must check its tasks; a stage that does not is retried once, then needs a human', async () => {
  const t = setup({ a: {} });
  t.scenario({ 'sdd:a:apply:backend': [{ edits: { 'src/a.js': '1\n' }, commit: 'feat: a' }, {}] });
  const s = await t.run(['a']);
  assert.match(s.needsHuman[0].reason, /failed 2 times: not every \[backend\] task/);
  assert.equal(t.calls().length, 2);
});

test('commits without the Change-Id are never pushed', async () => {
  const t = setup({ a: {} });
  t.scenario({ 'sdd:a:apply:backend': { checkLayer: true, edits: { 'src/a.js': '1\n' }, commit: 'feat: a', trailer: false } });
  const s = await t.run(['a'], { opts: { pr: true } });
  assert.match(s.needsHuman[0].reason, /without "Change-Id: a"/);
  assert.equal(t.ghCalls().length, 0);
  assert.equal(execFileSync('git', ['ls-remote', '--heads', t.origin], { encoding: 'utf8' }).includes('change/a'), false);
});

test('--pr pushes the branch and opens a draft PR with the change-pr body', async () => {
  const t = setup({ 'add-export': { cap: 'data-export' } });
  const s = await t.run(['add-export'], { opts: { pr: true } });
  assert.equal(s.done[0].pr, 'https://github.com/acme/app/pull/17');
  assert.match(execFileSync('git', ['ls-remote', '--heads', t.origin], { encoding: 'utf8' }), /refs\/heads\/change\/add-export/);
  const create = t.ghCalls().find((c) => c.argv[1] === 'create');
  assert.ok(create.argv.includes('--draft'));
  assert.deepEqual(create.argv.slice(create.argv.indexOf('--base'), create.argv.indexOf('--base') + 2), ['--base', 'main']);
  assert.ok(create.argv.includes('low-risk'));
  assert.match(create.input, /\[`add-export`\]\(openspec\/changes\/add-export\/proposal\.md\) · Risk: low/);
});

test('--pr opens a draft MR with glab when the project uses GitLab CI', async () => {
  const t = setup({ 'add-export': { cap: 'data-export' } });
  writeFileSync(path.join(t.repo, '.sdd', 'manifest.json'), JSON.stringify({ ci: 'gitlab' }));
  t.git('add', '-A');
  t.git('commit', '-q', '-m', 'harness', '--trailer', 'Change-Id: none');
  t.git('push', '-q', 'origin', 'main');
  const s = await t.run(['add-export'], { opts: { pr: true } });
  assert.equal(s.done[0].pr, 'https://gitlab.example.test/acme/app/-/merge_requests/17');
  assert.equal(t.ghCalls().length, 0);
  const { argv, input } = t.glabCalls().find((c) => c.argv[1] === 'create');
  const at = (flag) => argv[argv.indexOf(flag) + 1];
  assert.ok(argv.includes('--draft') && argv.includes('--yes'));
  assert.deepEqual([at('--repo'), at('--source-branch'), at('--target-branch'), at('--label')], [t.origin, 'change/add-export', 'main', 'low-risk']);
  assert.match(input, /Risk: low/);
});

test('--dry-run starts nothing', async () => {
  const t = setup({ a: {}, b: { cap: 'a' } });
  const s = await t.run(['a', 'b'], { opts: { dryRun: true } });
  assert.deepEqual(s.wouldRun, ['a']);
  assert.deepEqual(s.deferred.map((x) => x.id), ['b']);
  assert.equal(existsSync(path.join(t.base, 'wts')), false);
  assert.equal(t.git('branch', '--list', 'change/*'), '');
  assert.deepEqual(t.state().changes, {});
});

test('an API-billed session stops the pipeline; a second run waits for the lock', async () => {
  const t = setup({ a: {} });
  t.scenario({ 'sdd:a:apply:backend': { apiKeySource: 'ANTHROPIC_API_KEY' } });
  const s = await t.run(['a']);
  assert.match(s.fatal, /instead of your Claude subscription/);
  assert.equal(t.state().changes.a.status, 'paused');
  await assert.rejects(t.run(['a'], { deps: { authStatus: () => ({ loggedIn: true, authMethod: 'api_key' }) } }), /not a Claude subscription/);

  const release = acquireLock(stateDir(t.common));
  try {
    await assert.rejects(t.run(['a']), /in progress/);
  } finally {
    release();
  }
});

test('a rerun recreates a worktree that was removed by hand, from the change branch', async () => {
  const t = setup({ a: {} });
  t.scenario({ 'sdd:a:apply:backend': [{ output: { status: 'blocked', summary: 's', question: 'q?' } }, { checkLayer: true, edits: { 'src/a.js': '1\n' }, commit: 'feat: a' }] });
  await t.run(['a']);
  t.git('worktree', 'remove', '--force', path.join(t.base, 'wts', 'a'));
  const s = await t.run([]);
  assert.deepEqual(s.done.map((x) => x.id), ['a']);
  assert.ok(existsSync(path.join(t.base, 'wts', 'a', 'src', 'a.js')));
});

test('clean removes the worktree and the state; --branch also the branch', async () => {
  const t = setup({ a: {} });
  t.scenario({ 'sdd:a:apply:backend': { output: { status: 'blocked', summary: 's', question: 'q?' } } });
  await t.run(['a']);
  assert.ok(existsSync(path.join(t.base, 'wts', 'a')));
  await pipeline(t.repo, ['clean', 'a'], { branch: true });
  assert.equal(existsSync(path.join(t.base, 'wts', 'a')), false);
  assert.equal(t.git('branch', '--list', 'change/a'), '');
  assert.deepEqual(t.state().changes, {});
});

test('the fake claude counts calls per stage when stages run at the same time', async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'sdd-fake-'));
  const log = path.join(base, 'claude.log');
  const names = Array.from({ length: 8 }, (_, i) => `sdd:${'x'.repeat(i + 1)}:review:1`); // lengths differ, so overlapping writes would leave debris
  const call = (name) => {
    const p = promisify(execFile)(process.execPath, [path.join(FIXTURES, 'fake-claude.mjs'), '-p', '--name', name], { cwd: base, env: { ...process.env, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_SCENARIO: '' } });
    p.child.stdin.end();
    return p;
  };
  for (let round = 1; round <= 3; round++) await Promise.all(names.map(call));
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (const name of names) assert.deepEqual(calls.filter((c) => c.name === name).map((c) => c.n), [1, 2, 3]);
});
