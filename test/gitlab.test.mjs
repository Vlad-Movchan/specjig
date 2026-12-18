// GitLab support: what `--ci gitlab` installs, and the job scripts against a local stand-in for the
// GitLab API and for `claude`.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gitlabCiProblems, wireGitlabCi } from '../src/lib/ci.mjs';
import { applyFiles } from '../src/lib/install.mjs';
import { decide } from '../templates/.sdd/scripts/gitlab/fix-mr-merge.mjs';
import { diffPosition, parseDiff, postable } from '../templates/.sdd/scripts/gitlab/lib.mjs';

const tmp = (name) => mkdtempSync(path.join(os.tmpdir(), `sdd-${name}-`));
const read = (dir, f) => readFileSync(path.join(dir, f), 'utf8');
const TOKEN = 'glpat-test-token-000000';

// --- install ---------------------------------------------------------------------------------
test('--ci gitlab installs the GitLab files only, and the choice is remembered', async () => {
  const dir = tmp('gl');
  await applyFiles(dir, { ci: 'gitlab' });
  assert.ok(!existsSync(path.join(dir, '.github')) && !existsSync(path.join(dir, '.sdd/scripts/fix-pr-merge.mjs')));
  const jobs = readdirSync(path.join(dir, '.gitlab/ci'));
  assert.equal(jobs.length, 9);
  for (const f of jobs) {
    assert.doesNotMatch(read(dir, `.gitlab/ci/${f}`), /\{\{[A-Z_]+\}\}/, f);
    const scripts = [...read(dir, `.gitlab/ci/${f}`).matchAll(/node (\.sdd\/\S+\.mjs)/g)].map((m) => m[1]);
    for (const s of scripts) assert.ok(existsSync(path.join(dir, s)), `${f}: ${s}`);
  }
  assert.deepEqual(gitlabCiProblems(read(dir, '.gitlab-ci.yml')), []);
  assert.match(read(dir, '.claude/skills/change-pr/SKILL.md'), /GitLab merge request[\s\S]*glab mr create/);

  await applyFiles(dir, { isUpdate: true });
  assert.ok(!existsSync(path.join(dir, '.github')));
  assert.equal(JSON.parse(read(dir, '.sdd/manifest.json')).ci, 'gitlab');
});

test('GitHub stays the default, and switching replaces untouched files only', async () => {
  const dir = tmp('gl');
  await applyFiles(dir);
  assert.ok(existsSync(path.join(dir, '.github/workflows/sdd-fix-pr-merge.yml')));
  assert.ok(!existsSync(path.join(dir, '.gitlab')) && !existsSync(path.join(dir, '.gitlab-ci.yml')) && !existsSync(path.join(dir, '.sdd/scripts/gitlab')));
  assert.match(read(dir, '.claude/skills/change-pr/SKILL.md'), /GitHub pull request[\s\S]*`gh pr create`/);

  appendFileSync(path.join(dir, '.github/workflows/sdd-ci-triage.yml'), '# ours\n');
  const report = await applyFiles(dir, { isUpdate: true, ci: 'gitlab' });
  assert.deepEqual(readdirSync(path.join(dir, '.github/workflows')), ['sdd-ci-triage.yml']);
  assert.ok(report.conflicts.some((c) => c.startsWith('.github/workflows/sdd-ci-triage.yml')));
  assert.ok(existsSync(path.join(dir, '.gitlab/ci/sdd-spec-gate.yml')));
});

test("an existing .gitlab-ci.yml keeps its jobs; the include is added or asked for", async () => {
  const dir = tmp('gl');
  const file = path.join(dir, '.gitlab-ci.yml');
  writeFileSync(file, 'stages: [build, test]\nunit:\n  script: [make]');
  await applyFiles(dir, { ci: 'gitlab' });
  await wireGitlabCi(dir);
  await wireGitlabCi(dir);
  assert.equal(read(dir, '.gitlab-ci.yml'), "stages: [build, test]\nunit:\n  script: [make]\n\n# specjig jobs\ninclude:\n  - local: '.gitlab/ci/sdd-*.yml'\n");

  const own = 'include:\n  - local: other.yml\nstages:\n  - build\n  - e2e-test\nworkflow:\n  rules:\n    - if: $CI_COMMIT_BRANCH\n';
  writeFileSync(file, own);
  await wireGitlabCi(dir);
  assert.equal(read(dir, '.gitlab-ci.yml'), own);
  assert.equal(gitlabCiProblems(own).length, 3);
  assert.deepEqual(gitlabCiProblems("include: '.gitlab/ci/sdd-*.yml'\nstages:\n  - test\n  - build\n"), []);
});

// --- pure parts --------------------------------------------------------------------------------
test('agent text is safe to post: no tokens, no quick actions', () => {
  process.env.GITLAB_FIX_TOKEN = TOKEN;
  assert.equal(postable(`ok\n/merge\n  /label ~x\na/b ${TOKEN}`), 'ok\n\\/merge\n  \\/label ~x\na/b [REDACTED]');
  delete process.env.GITLAB_FIX_TOKEN;
});

test('threads go on added and context lines of the diff, not elsewhere', () => {
  const { files, numbered } = parseDiff(['diff --git a/old.js b/new.js', '--- a/old.js', '+++ b/new.js', '@@ -5,3 +5,4 @@ f', ' five', '-six', '+SIX', '+seven', ' eight', 'diff --git a/gone b/gone', '--- a/gone', '+++ /dev/null', '@@ -1 +0,0 @@', '-x', ''].join('\n'));
  const at = (line, p = 'new.js') => diffPosition(files, { base_sha: 'b' }, { path: p, line });
  assert.match(numbered, /@@ f\nL5\t five\n\t-six\nL6\t\+SIX\nL7\t\+seven\nL8\t eight\ndiff/);
  assert.deepEqual([...files.keys()], ['new.js']);
  assert.deepEqual(at(6), { position_type: 'text', base_sha: 'b', old_path: 'old.js', new_path: 'new.js', new_line: 6 });
  assert.equal(at(8).old_line, 7);
  assert.equal(at(9), null);
  assert.equal(at(1, 'gone'), null);
});

test('fix MR merge: only a green, guarded fix MR into an unprotected MR branch', () => {
  const facts = {
    defaultBranch: 'main',
    targetProtected: false,
    mr: { source_project_id: 1, target_project_id: 1, source_branch: 'ai-fix/mr-3-9', target_branch: 'feat/x', labels: ['ai-fix', 'low-risk'], draft: false, sha: 'abc' },
    pipeline: { id: 9, sha: 'abc', status: 'success' },
    jobs: [{ name: 'sdd:fix-mr-guard', status: 'success' }, { name: 'backend-lint', status: 'success', allow_failure: false }],
  };
  const action = (change) => decide({ ...facts, ...change }).action;
  const mr = (change) => action({ mr: { ...facts.mr, ...change } });
  assert.equal(action({}), 'merge');
  assert.equal(mr({ source_project_id: 2 }), 'skip');
  assert.equal(mr({ source_branch: 'feat/y' }), 'skip');
  assert.equal(mr({ labels: ['ai-fix'] }), 'skip');
  assert.equal(mr({ target_branch: 'main' }), 'skip');
  assert.equal(mr({ draft: true }), 'skip');
  assert.equal(action({ targetProtected: true }), 'skip');
  assert.equal(action({ pipeline: null }), 'block');
  assert.equal(mr({ sha: 'newer' }), 'wait');
  assert.equal(action({ pipeline: { ...facts.pipeline, sha: 'merged' }, pipelineParents: ['base', 'abc'] }), 'merge');
  assert.equal(action({ pipeline: { ...facts.pipeline, status: 'running' } }), 'wait');
  assert.equal(action({ pipeline: { ...facts.pipeline, status: 'failed' } }), 'block');
  assert.equal(action({ jobs: facts.jobs.slice(1) }), 'block', 'no guard');
  assert.equal(action({ jobs: facts.jobs.slice(0, 1) }), 'block', 'no project job');
  assert.equal(action({ jobs: [facts.jobs[0], { ...facts.jobs[1], allow_failure: true }] }), 'block', 'only an optional job');
});

// --- scripts against a stand-in for the API -------------------------------------------------------
/** Answers from `routes` ("GET /path" → value or function); records every call that changes something. */
async function api(routes, token = TOKEN, header = 'private-token') {
  const writes = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const url = new URL(req.url, 'http://x');
    const key = `${req.method} ${decodeURIComponent(url.pathname.replace(/^\/api\/v4\/projects\/7/, ''))}`;
    const send = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(typeof value === 'string' ? value : JSON.stringify(value));
    };
    if (req.headers[header] !== token) return send(401, { message: '401 Unauthorized' });
    const data = body ? JSON.parse(body) : undefined;
    if (req.method !== 'GET') writes.push({ key, body: data });
    const route = routes[key];
    if (route === undefined) return send(404, { message: `404 ${key}` });
    const value = typeof route === 'function' ? route(data, url) : route;
    send(value?.status ?? 200, value?.status ? value.body : value);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { writes, url: `http://127.0.0.1:${server.address().port}/api/v4`, close: () => server.close() };
}

// Without the developer's own git config: a global ignore file would hide installed files.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', XDG_CONFIG_HOME: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, env: gitEnv, encoding: 'utf8' }).trim();
const write = (dir, f, text) => {
  mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  writeFileSync(path.join(dir, f), text);
};

/** An installed project with one commit on top, and a fake claude that answers `output`. */
async function project(files, { output, edits = {}, id = 'none' } = {}) {
  const dir = tmp('gl-job');
  await applyFiles(dir, { ci: 'gitlab' });
  write(dir, 'src/a.js', 'const a = 1;\n');
  git(dir, 'init', '-q', '-b', 'feat');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  for (const [f, text] of Object.entries(files)) write(dir, f, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'change', '--trailer', `Change-Id: ${id}`);
  const [base, head] = [git(dir, 'rev-parse', 'HEAD~1'), git(dir, 'rev-parse', 'HEAD')];

  const bin = path.join(tmp('gl-bin'), 'claude');
  const seen = `${bin}.json`;
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, input }));
for (const [f, t] of Object.entries(${JSON.stringify(edits)})) fs.writeFileSync(f, t);
console.log(JSON.stringify({ type: 'result', is_error: false, num_turns: 2, total_cost_usd: 0.01, structured_output: ${JSON.stringify(output ?? {})} }));
`);
  chmodSync(bin, 0o755);
  return { dir, base, head, bin, agent: () => (existsSync(seen) ? JSON.parse(readFileSync(seen, 'utf8')) : null) };
}

function job(p, server, script, args = [], env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`.sdd/scripts/gitlab/${script}.mjs`, ...args], {
      cwd: p.dir,
      env: {
        PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', XDG_CONFIG_HOME: '/dev/null', GITLAB_CI: 'true', CI_API_V4_URL: server.url, CI_PROJECT_ID: '7', CI_MERGE_REQUEST_IID: '3', CI_PIPELINE_ID: '9',
        CI_COMMIT_SHA: p.head, CI_MERGE_REQUEST_DIFF_BASE_SHA: p.base, CI_JOB_TOKEN: 'job-token-000000', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-000000',
        GITLAB_REVIEW_TOKEN: TOKEN, GITLAB_FIX_TOKEN: TOKEN, SDD_CLAUDE_BIN: p.bin, ...env,
      },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

const mrOf = (p, more = {}) => ({
  iid: 3, title: 'feat: x', sha: p.head, labels: [], source_branch: 'feat', target_branch: 'main', source_project_id: 7, target_project_id: 7,
  diff_refs: { base_sha: p.base, start_sha: p.base, head_sha: p.head }, ...more,
});

test('drift: posts one comment, updates it on later runs, and stays quiet when nothing changed', async () => {
  const p = await project({ 'src/a.js': 'const a = 2;\n' }, { output: { behavior_changed: true, changes: [{ description: 'a is 2\n/merge', requirement: 'none' }] } });
  const notes = [];
  const s = await api({ 'GET /merge_requests/3': mrOf(p), 'GET /merge_requests/3/notes': () => notes, 'POST /merge_requests/3/notes': (b) => ({ id: notes.push({ id: 5, ...b }) }), 'PUT /merge_requests/3/notes/5': {} });
  try {
    const first = await job(p, s, 'review', ['drift']);
    assert.equal(first.code, 0, first.out);
    assert.match(s.writes[0].body.body, /Spec drift[\s\S]*a is 2 \\\/merge/);
    await job(p, s, 'review', ['drift']);
    assert.deepEqual(s.writes.map((w) => w.key), ['POST /merge_requests/3/notes', 'PUT /merge_requests/3/notes/5']);

    const agent = p.agent();
    assert.ok(!Object.keys(agent.env).some((k) => /^(GITLAB_|CI_)/.test(k)), 'the agent sees no GitLab variable');
    assert.ok(agent.argv.includes('--restricted'));
    assert.equal(agent.argv[agent.argv.indexOf('--tools') + 1], 'Read,Grep,Glob');
    assert.match(agent.input, /src\/a\.js/);
    for (const t of [TOKEN, 'oauth-token-000000']) assert.ok(!first.out.includes(t));
  } finally {
    s.close();
  }
});

test('drift: the path filter needs no token; a missing token is one clear line', async () => {
  const quiet = await project({ 'README.md': 'x' });
  const p = await project({ 'src/a.js': '2' });
  const s = await api({});
  try {
    const ok = await job(quiet, s, 'review', ['drift'], { GITLAB_REVIEW_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '' });
    assert.equal(ok.code, 0, ok.out);
    assert.equal(quiet.agent(), null);
    const missing = await job(p, s, 'review', ['drift'], { GITLAB_REVIEW_TOKEN: '' });
    assert.equal(missing.code, 1);
    assert.match(missing.out, /^ERROR: GITLAB_REVIEW_TOKEN is not set/m);
    assert.doesNotMatch(missing.out, /at .*\.mjs:\d+/);
  } finally {
    s.close();
  }
});

test('spec review: threads on the diff, a general thread elsewhere, no repeats', async () => {
  const finding = (line, title) => ({ path: './src/a.js', line, severity: 'important', title, body: 'why' });
  const p = await project({ 'src/a.js': 'const a = 2;\n' }, {
    id: 'add-x',
    output: { summary: 'fine', scenarios: [{ scenario: 'a|b', status: 'covered', evidence: 't.js' }], findings: [finding(1, 'On the diff'), finding(40, 'Elsewhere'), finding(1, 'Rejected position')] },
  });
  const discussions = [];
  const s = await api({
    'GET /merge_requests/3': mrOf(p),
    'GET /merge_requests/3/discussions': () => discussions,
    'POST /merge_requests/3/discussions': (b) => {
      if (b.position && b.body.includes('Rejected position')) return { status: 400, body: { message: 'line_code invalid' } };
      discussions.push({ notes: [{ body: b.body, resolved: false }, { body: 'reject: intended', system: false }] });
      return { status: 201, body: {} };
    },
    'POST /merge_requests/3/notes': { status: 201, body: {} },
  });
  try {
    const r = await job(p, s, 'review', ['spec']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Posted 3 thread\(s\), 1 on the diff/);
    const [on, off] = s.writes.map((w) => w.body);
    assert.deepEqual(on.position, { position_type: 'text', base_sha: p.base, start_sha: p.base, head_sha: p.head, old_path: 'src/a.js', new_path: 'src/a.js', new_line: 1 });
    assert.equal(off.position, undefined);
    assert.match(off.body, /src\/a\.js:40/);
    assert.match(s.writes.at(-1).body.body, /3 new finding\(s\)[\s\S]*\| a\\\|b \| covered \| t\.js \|/);
    assert.match(p.agent().input, /Changes referenced by commits: add-x/);

    s.writes.length = 0;
    await job(p, s, 'review', ['spec']);
    assert.deepEqual(s.writes.map((w) => w.key), ['POST /merge_requests/3/notes'], 'earlier findings are not posted again');
    assert.match(p.agent().input, /Reply: reject: intended/);
  } finally {
    s.close();
  }
});

test('a pipeline for an older commit posts nothing', async () => {
  const p = await project({ 'src/a.js': '2' });
  const s = await api({ 'GET /merge_requests/3': mrOf(p, { sha: 'f'.repeat(40), diff_refs: { base_sha: p.base, start_sha: p.base, head_sha: 'f'.repeat(40) } }) });
  try {
    for (const [script, args] of [['review', ['security']], ['triage', []]]) {
      const r = await job(p, s, script, args);
      assert.equal(r.code, 0, r.out);
    }
    assert.equal(p.agent(), null);
    assert.equal(s.writes.length, 0);
  } finally {
    s.close();
  }
});

const triageOutput = (classification) => ({ classification, root_cause: 'r', evidence: 'e ``` e', command: 'ruff check', next_step: 'n' });
const triageRoutes = (p, mr = {}) => ({
  'GET /merge_requests/3': mrOf(p, mr),
  'GET /pipelines/9/jobs': [{ id: 1, name: 'lint', allow_failure: false }, { id: 2, name: 'optional', allow_failure: true }],
  'GET /jobs/1/trace': `\x1b[0Ksection_start:1:x\r\x1b[31merror\x1b[0m ${TOKEN}\n`,
  'GET /merge_requests': [],
  'POST /repository/commits': { status: 201, body: {} },
  'POST /merge_requests': { status: 201, body: { iid: 4 } },
  'POST /merge_requests/3/notes': { status: 201, body: {} },
});

test('triage: a lint fix becomes a low-risk fix MR into the MR branch', async () => {
  const p = await project({ 'src/a.js': '2' }, { output: triageOutput('lint'), edits: { 'src/a.js': '3', 'src/new.js': 'n' } });
  const s = await api(triageRoutes(p));
  write(p.dir, 'report.xml', 'left by another job');
  try {
    const r = await job(p, s, 'triage');
    assert.equal(r.code, 0, r.out);
    const [commit, mr, note] = s.writes;
    assert.equal(s.writes.length, 3, JSON.stringify(s.writes[0]));
    assert.equal(commit.body.branch, 'ai-fix/mr-3-9');
    assert.equal(commit.body.start_sha, p.head);
    assert.match(commit.body.commit_message, /\n\nChange-Id: none$/);
    assert.deepEqual(commit.body.actions, [
      { action: 'update', file_path: 'src/a.js', encoding: 'base64', content: Buffer.from('3').toString('base64') },
      { action: 'create', file_path: 'src/new.js', encoding: 'base64', content: Buffer.from('n').toString('base64') },
    ]);
    assert.equal(mr.body.target_branch, 'feat');
    assert.equal(mr.body.labels, 'ai-fix,low-risk');
    assert.match(note.body.body, /Fix: !4/);
    assert.equal(read(p.dir, '.sdd-ci/logs/1.log').trim(), 'error [REDACTED]');
    assert.doesNotMatch(p.agent().input, /optional/);
    assert.ok(!r.out.includes(TOKEN));
  } finally {
    s.close();
  }
});

test('triage: frozen files, dependencies, forks and other causes do not become a low-risk MR', async () => {
  const run = async (classification, edits, mr, open) => {
    const p = await project({ 'src/a.js': '2' }, { output: triageOutput(classification), edits });
    const s = await api({ ...triageRoutes(p, mr), ...(open && { 'GET /merge_requests': open }) });
    try {
      const r = await job(p, s, 'triage');
      assert.equal(r.code, 0, r.out);
      return s.writes;
    } finally {
      s.close();
    }
  };
  const keys = (writes) => writes.map((w) => w.key);
  const NOTE = ['POST /merge_requests/3/notes'];
  const frozen = await run('lint', { 'src/a.test.js': 'x' });
  assert.deepEqual(keys(frozen), NOTE);
  assert.match(frozen[0].body.body, /thrown away/);
  assert.deepEqual(keys(await run('format', { '.gitlab-ci.yml': 'x' })), NOTE);
  assert.deepEqual(keys(await run('test-failure', { 'src/a.js': '3' })), NOTE);
  assert.deepEqual(keys(await run('lint', { 'src/a.js': '3' }, { source_project_id: 8 })), NOTE);
  assert.deepEqual(keys(await run('lint', { 'src/a.js': '3' }, {}, [{ iid: 4, source_branch: 'ai-fix/mr-3-8' }])), []);
  for (const [cls, edits] of [['dependencies', { 'src/a.js': '3' }], ['lint', { 'package.json': '{}' }]]) {
    assert.equal((await run(cls, edits)).find((w) => w.key === 'POST /merge_requests').body.labels, 'ai-fix', cls);
  }
});

test('fix MR merge: merges the checked commit, and the default branch repeats the guard', async () => {
  const p = await project({ 'src/a.js': '2' });
  const origin = tmp('gl-origin');
  git(origin, 'init', '-q', '--bare');
  git(p.dir, 'remote', 'add', 'origin', origin);
  git(p.dir, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');
  const fix = (files) => {
    git(p.dir, 'checkout', '-q', '--detach', p.head);
    for (const [f, t] of Object.entries(files)) write(p.dir, f, t);
    git(p.dir, 'add', '-A');
    git(p.dir, 'commit', '-qm', 'fix');
    git(p.dir, 'push', '-qf', 'origin', 'HEAD:refs/merge-requests/4/head');
    const sha = git(p.dir, 'rev-parse', 'HEAD');
    git(p.dir, 'checkout', '-q', p.head);
    return mrOf(p, { iid: 4, sha, title: 'fix: lint', labels: ['ai-fix', 'low-risk'], source_branch: 'ai-fix/mr-3-9', target_branch: 'feat', head_pipeline: { id: 9, sha, status: 'success' } });
  };
  const run = async (mr, env = {}) => {
    const s = await api({
      'GET /merge_requests': [{ iid: 4 }],
      'GET /merge_requests/4': mr,
      'GET /repository/branches/feat': { protected: false },
      'GET /pipelines/9/jobs': [{ name: 'sdd:fix-mr-guard', status: 'success' }, { name: 'lint', status: 'success', allow_failure: false }],
      'PUT /merge_requests/4/merge': {},
    });
    try {
      return { ...(await job(p, s, 'fix-mr-merge', [], { GITLAB_MERGE_TOKEN: TOKEN, CI_DEFAULT_BRANCH: 'main', CI_COMMIT_BRANCH: 'main', CI_MERGE_REQUEST_IID: '', ...env })), writes: s.writes };
    } finally {
      s.close();
    }
  };
  const mr = fix({ 'src/a.js': '3' });
  const ok = await run(mr);
  assert.match(ok.out, /!4: merge/);
  assert.deepEqual(ok.writes, [{ key: 'PUT /merge_requests/4/merge', body: { sha: mr.sha, squash: true, squash_commit_message: 'fix: lint\n\nChange-Id: none', should_remove_source_branch: true } }]);

  const bad = await run(fix({ 'package.json': '{}' }));
  assert.match(bad.out, /!4: block: .*package\.json/);
  assert.equal(bad.writes.length, 0);
  assert.equal((await run(mr, { CI_COMMIT_BRANCH: 'feat' })).code, 1);
});

test('release notes for a tag start at the previous tag and update the release', async () => {
  const p = await project({ 'openspec/changes/archive/2000-01-01-old/proposal.md': '## Why\nOld\n', 'openspec/changes/archive/2999-01-01-later/proposal.md': '## Why\nLater\n' });
  git(p.dir, 'tag', 'v1', 'HEAD~1');
  git(p.dir, 'tag', 'v2');
  const s = await api({ 'PUT /releases/v2': {} }, 'job-token-000000', 'job-token');
  try {
    const r = await job(p, s, 'release-notes', [], { CI_COMMIT_TAG: 'v2' });
    assert.equal(r.code, 0, r.out);
    assert.match(s.writes[0].body.description, /^# Release notes \d{4}-\d\d-\d\d → \d{4}/);
    assert.doesNotMatch(s.writes[0].body.description, /old|later/);
    const first = await job(p, s, 'release-notes', [], { CI_COMMIT_TAG: 'v1' });
    assert.match(first.out, /No release v1 to update \(404\)/);
    const period = await job(p, s, 'release-notes', [], { SDD_SINCE: '2999-01-01' });
    assert.match(period.out, /later \(2999-01-01\)/);
  } finally {
    s.close();
  }
});

// --- gitlab-setup ------------------------------------------------------------------------------------
test('gitlab-setup creates missing labels and checks variables without printing values', async () => {
  const dir = tmp('gl');
  await applyFiles(dir, { ci: 'gitlab' });
  const bin = path.join(dir, 'glab');
  const logFile = path.join(dir, 'glab.log');
  const variables = [
    { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'SECRET-VALUE', masked: true, protected: true },
    { key: 'GITLAB_REVIEW_TOKEN', value: 'SECRET-VALUE', masked: true, protected: false },
    { key: 'GITLAB_MERGE_TOKEN', value: 'SECRET-VALUE', masked: false, protected: false },
  ];
  writeFileSync(bin, `#!${process.execPath}
const a = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(logFile)}, a.join(' ') + '\\n');
if (a[0] === 'label' && a[1] === 'list') console.log(JSON.stringify([{ name: 'low-risk' }]));
if (a[0] === 'variable') console.log(${JSON.stringify(JSON.stringify(variables))});
`);
  chmodSync(bin, 0o755);
  const cli = new URL('../bin/specjig.mjs', import.meta.url).pathname;
  const out = execFileSync(process.execPath, [cli, 'gitlab-setup', '--dir', dir], { encoding: 'utf8', env: { ...process.env, SPECJIG_GLAB_BIN: bin } });
  assert.equal(readFileSync(logFile, 'utf8').match(/^label create/gm).length, 4);
  assert.match(out, /CLAUDE_CODE_OAUTH_TOKEN is protected/);
  assert.match(out, /✓.* GITLAB_REVIEW_TOKEN/);
  assert.match(out, /GITLAB_MERGE_TOKEN is not masked[\s\S]*GITLAB_MERGE_TOKEN must be protected/);
  assert.match(out, /GITLAB_FIX_TOKEN is not set/);
  assert.doesNotMatch(out, /SECRET-VALUE/);
});
