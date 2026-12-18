import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { agentEnv, authMismatch, claudeArgs, classify, parseCommandsTable, tools, utilization } from '../src/lib/pipeline/agent.mjs';
import { checkboxOnlyDiff, layerDone, parseImpactPaths, parseOpenQuestions, parseRisk, parseTaskGroups, pendingLayers, questionsResolved } from '../src/lib/pipeline/change.mjs';
import { DEFAULTS, loadConfig } from '../src/lib/pipeline/config.mjs';
import { forbiddenPath, writeTargets } from '../src/lib/pipeline/paths.mjs';
import { prContent, specSummary } from '../src/lib/pipeline/pr.mjs';
import { activeUtilization } from '../src/lib/pipeline/run.mjs';
import { conflict, footprint, overlaps, selectBatch } from '../src/lib/pipeline/schedule.mjs';
import { nextStep } from '../src/lib/pipeline/state.mjs';
import { parseArgs } from '../src/lib/util.mjs';

const TEMPLATE_IMPACT = `# Impact

## Layers

| Layer | Modules / paths | Requirements served |
|-------|-----------------|---------------------|
| <!-- backend --> | <!-- src/server/exports/ --> | <!-- User can export data --> |

## Data
`;

test('risk and open questions: unclear means high, only "None" is resolved', () => {
  assert.equal(parseRisk('## Risk\n\nLevel: low\nbecause\n'), 'low');
  assert.equal(parseRisk('## Risk\n\nLevel: **high**\n'), 'high');
  assert.equal(parseRisk('## Risk\n\nLevel: <!-- low | high -->\n'), 'high');
  assert.equal(parseRisk('no risk section'), 'high');
  const q = (body) => questionsResolved(parseOpenQuestions(`## Open questions\n\n${body}\n`));
  assert.equal(q('None'), true);
  assert.equal(q('- None.'), true);
  assert.equal(q('<!-- Every unresolved question with an owner, or "None". -->'), false);
  assert.equal(q('- Which format? (owner: PM)'), false);
});

test('tasks: groups by layer tag, pending layers in order, checkbox-only diffs', () => {
  const md = `# Tasks\n\n## 1. [shared] Types\n\n- [x] 1.1 a\n\n## 2. [backend] API\n\n- [ ] 2.1 b\n- [X] 2.2 c\n\n## 3. [frontend] UI\n\n- [ ] 3.1 d\n\n## 4. Untagged\n\n- [ ] 4.1 e\n`;
  const groups = parseTaskGroups(md);
  assert.deepEqual(groups.map((g) => g.layer), ['shared', 'backend', 'frontend', null]);
  assert.deepEqual(pendingLayers(groups), ['backend', 'frontend']);
  assert.equal(layerDone(groups, 'shared'), true);
  assert.equal(layerDone(groups, 'backend'), false);
  assert.equal(checkboxOnlyDiff(md, md.replace('- [ ] 2.1 b', '- [x] 2.1 b')), true);
  assert.equal(checkboxOnlyDiff(md, md.replace('- [ ] 2.1 b\n', '')), false, 'deleting a task is not a checkbox flip');
  assert.equal(checkboxOnlyDiff(md, md.replace('2.1 b', '2.1 b (skipped)')), false);
});

test('impact paths: template comments, backticks, globs and "Not needed"', () => {
  assert.equal(parseImpactPaths(TEMPLATE_IMPACT), null);
  assert.equal(parseImpactPaths('## Layers\n\nNot needed: docs only.\n'), null);
  const filled = TEMPLATE_IMPACT.replace('| <!-- backend --> | <!-- src/server/exports/ --> |', '| backend | `src/server/exports/`, `src/shared/**/*.ts` |') + '| frontend | web/pages/export.tsx | x |\n';
  assert.deepEqual(parseImpactPaths(filled.replace('## Data\n', '') + '\n## Data\n'), ['src/server/exports', 'src/shared', 'web/pages/export.tsx']);
});

test('footprints conflict on shared capabilities and overlapping paths only', () => {
  const change = (caps, impactPaths, layers = ['backend']) => ({ capabilities: caps, impactPaths, groups: layers.map((layer) => ({ layer, tasks: [] })) });
  const a = footprint(change(['export'], ['src/server/exports']));
  const b = footprint(change(['import'], ['src/server/imports']));
  const c = footprint(change(['export'], ['web']));
  const d = footprint(change(['billing'], ['src/server']));
  assert.equal(overlaps('src/a', 'src/ab'), false);
  assert.equal(overlaps('src/a', 'src/a/b'), true);
  assert.equal(conflict(a, b), null);
  assert.match(conflict(a, c), /capability "export"/);
  assert.match(conflict(a, d), /both touch/);
  // No impact paths: fall back to harness.json layers, else unknown (conflicts with everything).
  const viaLayers = footprint(change(['x'], null, ['frontend']), { frontend: ['src/web/**'] });
  assert.deepEqual(viaLayers.paths, ['src/web']);
  assert.equal(footprint(change(['y'], null, ['frontend']), {}).paths, null);
  assert.match(conflict(a, footprint(change(['y'], null), {})), /unknown/);

  const batch = selectBatch([
    { id: 'a', footprint: a },
    { id: 'b', footprint: b },
    { id: 'c', footprint: c },
  ]);
  assert.deepEqual(batch.run, ['a', 'b']);
  assert.deepEqual(batch.deferred.map((x) => x.id), ['c']);
  assert.match(batch.deferred[0].reason, /conflicts with a/);
});

test('nextStep walks setup → apply per layer → review/fix rounds → verify → pr', () => {
  const entry = { layers: ['backend', 'frontend'], steps: {} };
  const step = (opts = {}) => nextStep(entry, { reviewRounds: 2, ...opts });
  const done = (name, extra = {}) => (entry.steps[name] = { status: 'done', ...extra });
  assert.deepEqual(step(), { step: 'setup' });
  done('setup');
  assert.deepEqual(step(), { step: 'apply:backend' });
  done('apply:backend');
  done('apply:frontend');
  assert.deepEqual(step(), { step: 'review:1' });
  const blocking = [{ axis: 'spec', severity: 'blocking', message: 'missing scenario test' }];
  done('review:1', { findings: blocking });
  assert.deepEqual(step(), { step: 'fix:1' });
  done('fix:1');
  done('review:2', { findings: blocking });
  done('fix:2');
  done('review:3', { findings: blocking });
  assert.match(step().needsHuman, /after 2 fix round/);
  entry.steps['review:3'].findings = [{ axis: 'standards', severity: 'minor', message: 'naming' }];
  assert.deepEqual(step(), { step: 'verify' });
  done('verify');
  assert.deepEqual(step(), { done: true });
  assert.deepEqual(step({ pr: true }), { step: 'pr' });
  assert.match(nextStep({ layers: [], steps: { setup: { status: 'done' }, 'review:1': { status: 'done', findings: blocking } } }, { reviewRounds: 0 }).needsHuman, /after 0 fix/);
});

test('classify: structured answers, usage limits, transient errors, auth and failures', () => {
  const result = (extra) => ({ result: { type: 'result', subtype: 'success', is_error: false, session_id: 's1', permission_denials: [], ...extra }, stderr: '' });
  assert.equal(classify(result({ structured_output: { status: 'done', summary: 'ok' } })).kind, 'done');
  const blocked = classify(result({ structured_output: { status: 'blocked', summary: 's', question: 'Which format?' } }));
  assert.deepEqual([blocked.kind, blocked.message], ['blocked', 'Which format?']);
  assert.equal(classify({ result: null, stderr: '', rateLimit: { status: 'rejected', resetsAt: 1 } }).kind, 'usage-limit');
  assert.equal(classify(result({ is_error: true, result: "You've hit your session limit · resets 5pm" })).kind, 'usage-limit');
  assert.equal(classify(result({ is_error: true, api_error_status: 429, result: 'x' })).kind, 'usage-limit');
  assert.equal(classify(result({ is_error: true, api_error_status: 529, result: 'Overloaded' })).kind, 'transient');
  assert.equal(classify(result({ subtype: 'error_max_turns', is_error: true })).kind, 'failed');
  assert.equal(classify({ result: null, stderr: 'boom', code: 1 }).kind, 'failed');
  assert.equal(classify({ result: null, stderr: '', authMismatch: 'api key' }).kind, 'auth-mismatch');
  assert.equal(classify({ result: null, stderr: '', aborted: true }).kind, 'aborted');
  // A rate-limit warning does not override a finished answer.
  assert.equal(classify({ ...result({ structured_output: { status: 'done', summary: 'ok' } }), rateLimit: { status: 'allowed_warning' } }).kind, 'done');
  assert.equal(authMismatch('none', 'subscription'), null);
  assert.match(authMismatch('ANTHROPIC_API_KEY', 'subscription'), /instead of your Claude subscription/);
  assert.match(authMismatch(undefined, 'subscription'), /unknown source/);
  assert.equal(authMismatch('ANTHROPIC_API_KEY', 'api'), null);
});

test('usage: utilization over windows that have not reset yet', () => {
  const now = 1000;
  const usage = { unifiedWindows: { five_hour: { utilization: 0.95, resetsAt: 900 }, seven_day: { utilization: 0.4, resetsAt: 5000 } } };
  assert.equal(utilization(usage), 0.95);
  assert.equal(activeUtilization(usage, now), 0.4, 'the five-hour window already reset');
});

test('agent env: no API billing or credentials, guard variables and git overrides set', () => {
  const env = agentEnv(
    { PATH: '/bin', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_OAUTH_TOKEN: 'o', SSH_AUTH_SOCK: 's', GH_TOKEN: 'g', GITLAB_TOKEN: 'l', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'x', GIT_CONFIG_VALUE_0: 'y' },
    { auth: 'subscription', id: 'add-export', stage: 'apply:backend', slot: 1, worktree: '/w/add-export', repoRoot: '/r', worktreeRoot: '/w', ghConfigDir: '/tmp/gh' },
  );
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'SSH_AUTH_SOCK', 'GH_TOKEN', 'GITLAB_TOKEN']) assert.equal(env[k], undefined, k);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'o', 'a subscription token stays');
  assert.equal(env.SDD_MODE, 'pipeline');
  assert.equal(env.SDD_CHANGE_ID, 'add-export');
  assert.equal(env.SDD_SLOT, '1');
  assert.equal(env.GH_CONFIG_DIR, '/tmp/gh');
  assert.equal(env.GIT_CONFIG_COUNT, '5');
  assert.equal(env.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(env.GIT_CONFIG_VALUE_0, '');
  assert.equal(agentEnv({ ANTHROPIC_API_KEY: 'k' }, { auth: 'api' }).ANTHROPIC_API_KEY, 'k');
});

test('tools and args: review is read-only, deny list and dontAsk always present', () => {
  const cfg = { ...DEFAULTS, allowedTools: ['Bash(make test *)'] };
  const apply = tools('apply', cfg, ['npm test']);
  const review = tools('review', cfg, ['npm test']);
  assert.ok(apply.allow.includes('Edit') && apply.allow.includes('Bash(git commit *)'));
  assert.ok(apply.allow.includes('Bash(npm test *)') && apply.allow.includes('Bash(make test *)'));
  assert.ok(!review.allow.includes('Edit') && !review.allow.includes('Bash(git commit *)'));
  assert.ok(apply.deny.includes('Bash(git push *)') && apply.deny.includes('Task'));
  const args = claudeArgs({ id: 'a', step: 'apply:backend', maxTurns: 80, model: 'sonnet', schema: { type: 'object' }, allow: apply.allow, deny: apply.deny });
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(at('--permission-mode'), 'dontAsk');
  assert.equal(at('--setting-sources'), 'project');
  assert.equal(at('--name'), 'sdd:a:apply:backend');
  assert.equal(at('--model'), 'sonnet');
  assert.ok(!args.includes('--bare'));
  assert.match(at('--settings'), /guard-hook\.mjs/);
  assert.equal(at('--tools'), 'Bash,Read,Edit,Write,Glob,Grep,Skill,TaskCreate,TaskGet,TaskList,TaskUpdate');
  const reviewArgs = claudeArgs({ id: 'a', step: 'review:1', maxTurns: 40, schema: {}, allow: review.allow, deny: review.deny });
  assert.doesNotMatch(reviewArgs[reviewArgs.indexOf('--tools') + 1], /Edit|Write/);
  assert.ok(apply.allow.includes('Bash(cat *)') && apply.deny.includes('EnterWorktree'));
  assert.ok(args.indexOf('--allowedTools') > args.indexOf('--append-system-prompt'), 'variadic flags come last');
});

test('commands table: filled rows only, no install and no shell operators', () => {
  const md = '## Commands\n\n| Purpose | Command |\n| --- | --- |\n| Install | `npm ci` |\n| Unit | `npm test` |\n| Integration | TODO |\n| Lint | npm run lint && tsc |\n| Types | `npx tsc --noEmit` |\n\n## Next\n';
  assert.deepEqual(parseCommandsTable(md), ['npm test', 'npx tsc --noEmit']);
});

test('writeTargets: redirections and file-changing commands only, cd-aware', () => {
  const w = (cmd) => writeTargets(cmd, '/w');
  assert.deepEqual(w('cat a.md 2>/dev/null; ls -R openspec'), []);
  assert.deepEqual(w('npm test 2>&1 | tee out.log'), ['/w/out.log']);
  assert.deepEqual(w('echo x >> "docs/a b.md"'), ['/w/docs/a b.md']);
  assert.deepEqual(w('cp src/a.js lib/a.js'), ['/w/lib/a.js']);
  assert.deepEqual(w('mv a b && rm -rf c'), ['/w/a', '/w/b', '/w/c']);
  assert.deepEqual(w('sed -i s/x/y/ f.txt'), ['/w/s/x/y', '/w/f.txt']);
  assert.deepEqual(w('sed s/x/y/ f.txt'), []);
  assert.deepEqual(w('cd openspec && rm -rf specs'), ['/w/openspec/specs']);
  assert.deepEqual(w('git checkout -- src/a.js'), ['/w/src/a.js']);
  assert.deepEqual(w('FOO=1 sudo touch x'), ['/w/x']);
});

test('forbidden paths for pipeline agents', () => {
  assert.equal(forbiddenPath('src/a.js', 'x'), null);
  assert.equal(forbiddenPath('openspec/changes/x/tasks.md', 'x'), null);
  for (const p of ['openspec/changes/x/proposal.md', 'openspec/specs/a/spec.md', 'openspec/changes/y/tasks.md', '.claude/settings.json', '.sdd/harness.json', '.github/workflows/ci.yml', '.gitlab-ci.yml', '.gitlab/ci/sdd-spec-gate.yml', '.git/config', 'AGENTS.md', '.mcp.json']) {
    assert.ok(forbiddenPath(p, 'x'), p);
  }
});

test('PR content follows the change-pr format and labels low risk', () => {
  const files = {
    'proposal.md': '## Ticket\n\n<!-- Link or key -->\nBUS-42\n\n## Why\n\nUsers need their data. Export is missing. Third. Fourth.\n\n## Risk\n\nLevel: low\n',
    'specs/data-export/spec.md': '## ADDED Requirements\n\n### Requirement: User can export data\n\n#### Scenario: x\n',
  };
  const change = { id: 'add-export', risk: 'low', capabilities: ['data-export'], groups: [{ layer: 'backend' }], present: { 'challenge.md': false } };
  const { title, body, labels } = prContent({ change, read: (f) => files[f] ?? null, minor: [{ axis: 'standards', severity: 'minor', file: 'src/a.js', line: 3, message: 'naming' }], steps: ['setup', 'apply:backend', 'review:1'] });
  assert.equal(title, 'feat(data-export): add export');
  assert.deepEqual(labels, ['low-risk']);
  assert.match(body, /Users need their data\. Export is missing\. Third\./);
  assert.doesNotMatch(body, /Fourth/);
  assert.match(body, /Layer: backend · Ticket: BUS-42$/m);
  assert.match(body, /ADDED User can export data/);
  assert.match(body, /`src\/a\.js:3` \(standards\) naming/);
  assert.deepEqual(specSummary('## MODIFIED Requirements\n### Requirement: A\n'), ['MODIFIED A']);
});

test('config: defaults, harness.json and flags', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-pcfg-'));
  writeFileSync(path.join(dir, 'x'), '');
  const cfg = loadConfig(dir, {});
  assert.equal(cfg.parallel, 2);
  assert.equal(cfg.worktreeRoot, path.join(path.dirname(dir), `${path.basename(dir)}.worktrees`));
  mkdirSync(path.join(dir, '.sdd'));
  writeFileSync(path.join(dir, '.sdd', 'harness.json'), JSON.stringify({ layers: { backend: ['api/**'] }, pipeline: { parallel: 3, maxTurns: { apply: 10 }, worktreeRoot: '../wts' } }));
  const own = loadConfig(dir, { parallel: '4' });
  assert.equal(own.parallel, 4);
  assert.equal(own.maxTurns.apply, 10);
  assert.equal(own.maxTurns.review, 40);
  assert.equal(own.worktreeRoot, path.resolve(dir, '../wts'));
  assert.deepEqual(own.layers, { backend: ['api/**'] });
  assert.throws(() => loadConfig(dir, { parallel: '0' }), /parallel/);
});

test('parseArgs takes values for --parallel, --base and --model', () => {
  const { flags, positional } = parseArgs(['pipeline', 'run', 'a', '--parallel', '3', '--base', 'main', '--pr', 'b']);
  assert.deepEqual(positional, ['pipeline', 'run', 'a', 'b']);
  assert.deepEqual(flags, { parallel: '3', base: 'main', pr: true });
});
