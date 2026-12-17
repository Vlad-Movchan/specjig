// Stand-in for `claude` in pipeline tests. `auth status` prints a login; `-p` runs the scenario
// step named by --name (FAKE_CLAUDE_SCENARIO, JSON) in the cwd and prints stream-json events.
// Scenario value: an object, or an array of objects indexed by call count for that name.
//   edits {path: content} · checkLayer true · commit "<subject>" · trailer false · sleep ms
//   output {...} · apiKeySource · rateLimit {...} · result {...} (overrides the result event)
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === 'auth' && argv[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: process.env.FAKE_AUTH_METHOD || 'claude.ai' }));
  process.exit(0);
}

let prompt = '';
for await (const c of process.stdin) prompt += c;
const name = argv[argv.indexOf('--name') + 1];
const [, id, stepName] = name.match(/^sdd:([^:]+):(.+)$/);
const [kind, arg] = stepName.split(':');
const scenario = process.env.FAKE_CLAUDE_SCENARIO ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SCENARIO, 'utf8')) : {};

// One counter file per name: parallel stages are separate processes, so a shared file would race.
// The pipeline never runs the same stage twice at once.
const counter = path.join(path.dirname(process.env.FAKE_CLAUDE_LOG), 'calls', encodeURIComponent(name));
mkdirSync(path.dirname(counter), { recursive: true });
const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1;
writeFileSync(counter, String(n));
let s = scenario[name];
if (Array.isArray(s)) s = s[Math.min(n, s.length) - 1];
s ??= kind === 'apply' ? { checkLayer: true, edits: { [`src/${arg}/${id}.js`]: `export const ${id.replace(/-/g, '_')} = 1;\n` }, commit: `feat(${id}): ${arg}` } : kind === 'fix' ? { edits: { [`src/fix-${id}.js`]: 'x\n' }, commit: `fix(${id}): review findings` } : {};

const start = Date.now();
if (s.sleep) await new Promise((r) => setTimeout(r, s.sleep));
const git = (...a) => execFileSync('git', a, { cwd: process.cwd(), encoding: 'utf8', env: process.env });
for (const [p, content] of Object.entries(s.edits ?? {})) {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
}
if (s.checkLayer) {
  const f = `openspec/changes/${id}/tasks.md`;
  let layer = null;
  const out = readFileSync(f, 'utf8')
    .split('\n')
    .map((l) => {
      const g = l.match(/^##\s+\d+\.\s*\[([a-z0-9_-]+)\]/i);
      if (g) layer = g[1];
      return layer === arg ? l.replace(/^(\s*[-*]\s+)\[ \]/, '$1[x]') : l;
    })
    .join('\n');
  writeFileSync(f, out);
}
if (s.commit) {
  git('add', '-A');
  git('commit', '-q', '-m', s.commit, ...(s.trailer === false ? [] : ['--trailer', `Change-Id: ${id}`]));
}

appendFileSync(
  process.env.FAKE_CLAUDE_LOG,
  JSON.stringify({
    name,
    n,
    start,
    end: Date.now(),
    cwd: process.cwd(),
    hasApiKey: 'ANTHROPIC_API_KEY' in process.env,
    sshAgent: 'SSH_AUTH_SOCK' in process.env,
    sdd: { mode: process.env.SDD_MODE, id: process.env.SDD_CHANGE_ID, stage: process.env.SDD_STAGE, slot: process.env.SDD_SLOT },
    permissionMode: argv[argv.indexOf('--permission-mode') + 1],
    settingSources: argv[argv.indexOf('--setting-sources') + 1],
    prompt: prompt.slice(0, 200),
  }) + '\n',
);

const session = `${id}-${stepName}-${n}`;
const emit = (ev) => console.log(JSON.stringify(ev));
emit({ type: 'system', subtype: 'init', apiKeySource: s.apiKeySource ?? 'none', session_id: session, cwd: process.cwd() });
if (s.rateLimit) emit({ type: 'rate_limit_event', rate_limit_info: s.rateLimit, session_id: session });
const output = s.output ?? (kind === 'review' ? { status: 'done', summary: 'clean', findings: [] } : { status: 'done', summary: `${stepName} done` });
emit({ type: 'result', subtype: 'success', is_error: false, session_id: session, permission_denials: [], structured_output: output, result: JSON.stringify(output), ...s.result });
