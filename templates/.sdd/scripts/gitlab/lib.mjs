// Managed by specjig. Helpers shared by the GitLab jobs that run an agent or call the GitLab API.
//
// The agent never gets a GitLab token: it runs without a shell or network tools, can read only the
// checkout (not .git, which holds the job's clone credentials) and returns JSON. These scripts do
// everything that needs a token, on the agent's answer after it has been checked.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Inputs for the agent and its raw answer; the jobs keep it as an artifact. */
export const WORK_DIR = '.sdd-ci';
const SECRETS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'GITLAB_REVIEW_TOKEN', 'GITLAB_FIX_TOKEN', 'GITLAB_MERGE_TOKEN', 'CONFLUENCE_TOKEN', 'CI_JOB_TOKEN', 'CI_REGISTRY_PASSWORD', 'CI_DEPLOY_PASSWORD'];
const AGENT_ENV = ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'NPM_CONFIG_REGISTRY', 'npm_config_registry'];

export class JobError extends Error {}

export function requireEnv(name, hint = '') {
  const value = process.env[name];
  if (!value) throw new JobError(`${name} is not set. ${hint}`.trim());
  return value;
}

export function redact(text, env = process.env) {
  let out = String(text ?? '');
  for (const name of SECRETS) if (env[name]?.length >= 8) out = out.replaceAll(env[name], '[REDACTED]');
  return out;
}

/** Text written by the agent, safe to post: no secrets, and no line GitLab would run as a quick action (/merge, /label). */
export const postable = (text) => redact(text).replace(/^([ \t]*)\//gm, '$1\\/');

/** Runs a job's main function; expected problems end the job with one line instead of a stack trace. */
export async function runJob(main) {
  try {
    await main();
  } catch (e) {
    console.error(`ERROR: ${redact(e instanceof JobError ? e.message : e.stack)}`);
    process.exitCode = 1;
  }
}

// --- GitLab API ----------------------------------------------------------------------------
export class ApiError extends JobError {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Client for this project's API. `header` is PRIVATE-TOKEN, or JOB-TOKEN for CI_JOB_TOKEN. */
export function gitlab(token, header = 'PRIVATE-TOKEN') {
  const root = `${requireEnv('CI_API_V4_URL')}/projects/${encodeURIComponent(requireEnv('CI_PROJECT_ID'))}`;
  async function call(method, p, body) {
    const res = await fetch(root + p, {
      method,
      headers: { [header]: token, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    }).catch((e) => {
      throw new JobError(`GitLab API: ${method} ${p}: ${e.cause?.message ?? e.message}`);
    });
    if (!res.ok) throw new ApiError(res.status, `GitLab API: ${method} ${p}: ${res.status} ${(await res.text()).slice(0, 500)}`);
    return res;
  }
  const json = async (...args) => (await call(...args)).json();
  return {
    get: (p) => json('GET', p),
    post: (p, body) => json('POST', p, body),
    put: (p, body) => json('PUT', p, body),
    text: async (p) => (await call('GET', p)).text(),
    async all(p) {
      const items = [];
      for (let page = '1'; page; ) {
        const res = await call('GET', `${p}${p.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
        items.push(...(await res.json()));
        page = res.headers.get('x-next-page');
      }
      return items;
    },
  };
}

// --- agent ---------------------------------------------------------------------------------
export function saveInput(name, text) {
  const file = path.join(WORK_DIR, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** Fills {{name}} in prompts/<name>.md. Values are inserted as they are, once. */
export function prompt(name, vars) {
  const text = readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), 'utf8');
  return text.replace(/\{\{([a-z_]+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

/**
 * Runs Claude Code headless and returns its structured output.
 * --restricted ignores the repository's settings and hooks and keeps the file tools inside the
 * checkout; without `edit` the agent cannot change files either.
 * Not spawnSync: that blocks the event loop for minutes, and the next API call would then use a
 * connection the server has closed meanwhile.
 */
export async function runAgent({ name, prompt: input, schema, maxTurns, edit = false }) {
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
    throw new JobError('No Claude login: set the masked CI/CD variable CLAUDE_CODE_OAUTH_TOKEN (from "claude setup-token") or ANTHROPIC_API_KEY. If it exists, check that it is not protected.');
  }
  const bin = process.env.SDD_CLAUDE_BIN
    ? [process.env.SDD_CLAUDE_BIN]
    : ['npx', '-y', `@anthropic-ai/claude-code@${process.env.SDD_CLAUDE_VERSION || 'latest'}`];
  const args = [
    '-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema),
    '--restricted', '--strict-mcp-config', '--no-session-persistence',
    '--tools', edit ? 'Read,Grep,Glob,Edit,Write' : 'Read,Grep,Glob',
    '--permission-mode', edit ? 'acceptEdits' : 'default',
    '--settings', JSON.stringify({ permissions: { deny: ['Read(./.git/**)', 'Edit(./.git/**)'] } }),
    '--max-turns', process.env.SDD_MAX_TURNS || String(maxTurns),
  ];
  if (process.env.SDD_MODEL) args.push('--model', process.env.SDD_MODEL);

  const env = { HOME: mkdtempSync(path.join(os.tmpdir(), 'sdd-agent-')) };
  for (const k of AGENT_ENV) if (process.env[k]) env[k] = process.env[k];
  const r = await new Promise((resolve, reject) => {
    const child = spawn(bin[0], [...bin.slice(1), ...args], { env, stdio: 'pipe' });
    const out = { stdout: '', stderr: '' };
    for (const k of ['stdout', 'stderr']) child[k].setEncoding('utf8').on('data', (d) => (out[k] += d));
    child.on('error', (e) => reject(new JobError(`could not start Claude Code: ${e.message}`)));
    child.on('close', (status) => resolve({ ...out, status }));
    child.stdin.on('error', () => {}); // claude may exit before it reads the prompt
    child.stdin.end(input);
  });
  saveInput(`${name}-output.json`, redact(r.stdout));

  let result;
  try {
    const parsed = JSON.parse(r.stdout);
    result = Array.isArray(parsed) ? parsed.at(-1) : parsed;
  } catch {
    throw new JobError(`Claude Code exited with ${r.status} and no JSON: ${(r.stderr || r.stdout).slice(-1500)}`);
  }
  console.log(`Claude: ${result.num_turns} turns, $${Number(result.total_cost_usd ?? 0).toFixed(2)} at API prices`);
  if (result.is_error || !result.structured_output) throw new JobError(`Claude did not finish: ${result.result || result.subtype}`);
  return result.structured_output;
}

// --- merge request diff and comments ---------------------------------------------------------
/** Head commit of the MR. In merged results pipelines CI_COMMIT_SHA is a temporary merge commit. */
export const headSha = () => process.env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA || requireEnv('CI_COMMIT_SHA');

/**
 * Reads a unified diff.
 * files: new-version path → {oldPath, lines: Map(new line → old line, null when added)}.
 * numbered: the diff with "L<new line>" in front of added and context lines. Without it the agent
 * reports the line of the diff file instead of the line of the source file.
 */
export function parseDiff(diff) {
  const files = new Map();
  const numbered = [];
  let file = null;
  let oldPath = '';
  let [oldNo, newNo, oldLeft, newLeft] = [0, 0, 0, 0];
  for (const line of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      numbered.push(`${line[0] === '-' || line[0] === '\\' ? '' : `L${newNo}`}\t${line}`);
      if (line[0] === '+') {
        file?.lines.set(newNo++, null);
        newLeft--;
      } else if (line[0] === '-') {
        oldNo++;
        oldLeft--;
      } else if (line[0] !== '\\') {
        file?.lines.set(newNo++, oldNo++);
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    numbered.push(line);
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) [oldNo, oldLeft, newNo, newLeft] = [hunk[1], hunk[2] ?? 1, hunk[3], hunk[4] ?? 1].map(Number);
    else if (line.startsWith('diff --git ')) [file, oldPath] = [null, ''];
    else if (line.startsWith('--- ')) oldPath = line.slice(4).replace(/^a\//, '').replace(/\t$/, '');
    else if (line.startsWith('+++ ')) {
      const newPath = line.slice(4).replace(/^b\//, '').replace(/\t$/, '');
      file = newPath === '/dev/null' ? null : { oldPath: oldPath === '/dev/null' ? newPath : oldPath, lines: new Map() };
      if (file) files.set(newPath, file);
    }
  }
  return { files, numbered: numbered.join('\n') };
}

/** Position of a thread on `path:line`, or null when the diff does not show that line. */
export function diffPosition(files, refs, { path: p, line }) {
  const file = files.get(p);
  if (!file?.lines.has(line)) return null;
  const oldLine = file.lines.get(line);
  return { position_type: 'text', ...refs, old_path: file.oldPath, new_path: p, new_line: line, ...(oldLine !== null && { old_line: oldLine }) };
}

export const fingerprint = (f) =>
  createHash('sha256').update(`${f.path}\n${f.title.toLowerCase().split(/\s+/).join(' ')}`).digest('hex').slice(0, 16);

/** Opens a resolvable thread, on the diff line when possible. Returns true when it is on the diff. */
export async function openThread(api, iid, body, position) {
  if (position) {
    try {
      await api.post(`/merge_requests/${iid}/discussions`, { body, position });
      return true;
    } catch (e) {
      if (e.status !== 400) throw e;
      console.log(`GitLab rejected the diff position ${position.new_path}:${position.new_line}; posting a general thread.`);
    }
  }
  await api.post(`/merge_requests/${iid}/discussions`, { body });
  return false;
}
