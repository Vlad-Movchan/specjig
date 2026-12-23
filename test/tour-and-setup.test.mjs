import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyFiles } from '../src/lib/install.mjs';

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
const run = (dir, name, ...args) => spawnSync(process.execPath, [`.sdd/scripts/${name}.mjs`, ...args], { cwd: dir, encoding: 'utf8' });
function put(dir, files) {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), typeof text === 'string' ? text : JSON.stringify(text));
  }
}

async function project() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdd-tour-'));
  await applyFiles(dir);
  put(dir, {
    'app/api.py': 'import x\n\n\ndef save(order):\n    if order < 1 and "<b>":\n        return None\n    return store(order)\n',
    'app/db.py': 'def store(order):\n    pass\n\ndef load(order):\n    pass\n',
    'web/page.ts': 'export const save = () => post("/orders");\n',
    'app/settings.py': `key = "AKIA${'A'.repeat(16)}"\n`,
  });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  return dir;
}

const at = (file, find, lines) => ({ file, find, lines });
const tour = () => ({
  name: 'Shop <script>',
  summary: 'Takes `orders`.',
  layers: [
    { name: 'Web', parts: [{ id: 'web', name: 'Page', what: 'Sends orders', path: 'web' }] },
    { name: 'App', parts: [
      { id: 'api', name: 'API', what: 'Checks orders', path: 'app/api.py' },
      { id: 'db', name: 'Storage', what: 'Stores orders', path: 'app/db.py' },
    ] },
  ],
  links: [{ from: 'web', to: 'api' }, { from: 'api', to: 'db' }],
  flow: { title: 'Saving an order', steps: [
    { part: 'web', title: 'Send', what: 'Posts it.', at: at('web/page.ts', 'post("/orders")') },
    { part: 'api', title: 'Check', what: 'Checks it.', at: at('app/api.py', 'def save(order):', 3) },
    { part: 'db', title: 'Store', what: 'Stores it.', at: at('app/db.py', 'def store(order):') },
  ] },
  risks: [
    { name: 'Check', what: 'Bad orders get in.', at: at('app/api.py', 'if order < 1') },
    { name: 'Storage', what: 'Orders get lost.', at: at('app/db.py', 'def store(order):') },
  ],
  terms: [{ term: 'Order', what: 'A number.', at: at('app/api.py', 'return store(order)') }],
});

test('project tour: builds a self-contained page with escaped, real excerpts and keeps it out of git', async () => {
  const dir = await project();
  put(dir, { '.sdd/tour/project.json': tour() });
  const r = run(dir, 'project-tour');
  assert.equal(r.status, 0, r.stderr);
  const html = readFileSync(path.join(dir, '.sdd/tour/project.html'), 'utf8');
  assert.match(html, /app\/api\.py:4</, 'line number is computed');
  assert.match(html, /if order &#60; 1 and &#34;&#60;b&#62;&#34;/);
  assert.match(html, /Takes <code>orders<\/code>/);
  assert.doesNotMatch(html, /Shop <script>/);
  assert.doesNotMatch(html.replace('http://www.w3.org/2000/svg', ''), /https?:\/\//, 'loads nothing');
  assert.doesNotMatch(git(dir, 'status', '--short', '--untracked-files=all'), /\.sdd\/tour\//);
});

test('project tour: refuses claims the repository does not support', async () => {
  const dir = await project();
  put(dir, { 'app/untracked.py': 'def later():\n' });
  const problem = (change) => {
    const t = tour();
    change(t);
    put(dir, { '.sdd/tour/area.json': t });
    const r = run(dir, 'project-tour', '.sdd/tour/area.json');
    assert.equal(r.status, 1);
    return r.stderr;
  };
  const step = (a) => (t) => (t.flow.steps[0].at = a);
  assert.match(problem(step(at('app/api.py', 'def delete('))), /steps\[0\]\.at\.find: not found in app\/api\.py/);
  assert.match(problem(step(at('app/db.py', '(order):'))), /more than once/);
  assert.match(problem(step(at('app/gone.py', 'x'))), /not a file tracked by git/);
  assert.match(problem(step(at('app/untracked.py', 'def later'))), /not a file tracked by git/);
  assert.match(problem(step(at('../outside.py', 'x'))), /not a file tracked by git/);
  assert.match(problem(step(at('app/settings.py', 'key ='))), /contain a secret|contains a secret/);
  assert.match(problem((t) => (t.links[0].to = 'nope')), /no part has the id "nope"/);
  assert.match(problem((t) => (t.layers[0].parts[0].path = 'src')), /"src" is not a file or folder/);
  assert.match(problem((t) => (t.flow.steps.length = 1)), /steps: 1 found/);
  assert.match(problem((t) => delete t.flow), /flow\.title: missing/);
  assert.ok(!existsSync(path.join(dir, '.sdd/tour/area.html')));
});

test('setup check: example paths and TODOs fail, client restrictions are left to a person', async () => {
  const dir = await project();
  const before = run(dir, 'check-setup');
  assert.equal(before.status, 1);
  assert.match(before.stderr, /"src\/server\/\*\*" matches no file/);
  assert.match(before.stderr, /config\.yaml:\d+: Stack: TODO/);
  assert.match(before.stderr, /AGENTS\.md:\d+: \| Unit/);
  assert.doesNotMatch(before.stderr, /[Cc]lient/);

  const cfg = JSON.parse(readFileSync(path.join(dir, '.sdd/harness.json'), 'utf8'));
  const check = (change) => {
    const c = structuredClone(cfg);
    c.layers = { backend: ['app/**'], frontend: ['web/**'] };
    c.domainPaths = ['app/**', 'web/**'];
    change?.(c);
    put(dir, { '.sdd/harness.json': c });
    return run(dir, 'check-setup');
  };
  put(dir, {
    'AGENTS.md': '# Shop\n\nMark open work with TODO comments.\n\n## Client restrictions\n\nTODO what the client allows\n',
    'openspec/config.yaml': 'schema: sdd\ncontext: |\n  Stack: Python\n  Client restrictions: TODO (or "none")\n',
  });
  const ok = check();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /For a person to decide:\n  - AGENTS\.md:7.*\n  - openspec\/config\.yaml:4/);
  assert.match(check((c) => (c.domainPaths = ['app/**'])).stderr, /covers nothing in the layer frontend/);
  assert.match(check((c) => c.layers.frontend.push('app/db.py')).stderr, /"app\/db\.py" is in two layers/);
  assert.match(check((c) => c.ignoreForDrift.push('lang/!(en).json')).stderr, /is not supported, use only/);
  put(dir, { '.sdd/harness.json': '{' });
  assert.match(run(dir, 'check-setup').stderr, /not valid JSON/);
});
