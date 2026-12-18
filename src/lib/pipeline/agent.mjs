// Runs one pipeline stage as a headless `claude -p` process: the user's own Claude Code CLI, so a
// subscription login stays a normal Claude Code session (specjig never embeds the Agent SDK).
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { section, stripComments } from './change.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GUARD_HOOK = path.join(HERE, 'guard-hook.mjs');
export const claudeBin = () => process.env.SPECJIG_CLAUDE_BIN || 'claude';

/** Test, lint and type commands from the AGENTS.md "Commands" table (filled rows only). */
export function parseCommandsTable(agentsMd) {
  const table = stripComments(section(agentsMd, 'Commands') ?? '');
  const out = [];
  for (const line of table.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const [purpose = '', command = ''] = line.split('|').slice(1, -1).map((c) => c.trim());
    const cmd = command.replace(/^`|`$/g, '').trim();
    if (!cmd || /^:?-+:?$/.test(cmd) || /^command$/i.test(cmd) || /\bTODO\b/.test(cmd)) continue;
    if (/install/i.test(purpose) || /[;&|<>$`\n]/.test(cmd)) continue;
    if (!out.includes(cmd)) out.push(cmd);
  }
  return out;
}

// The built-in tool set (`--tools`): everything else this Claude Code version ships (worktree,
// cron, remote triggers, messaging, web, subagents…) is not even offered to pipeline agents.
const TASKS = ['TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate'];
export const BUILTIN = {
  work: ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Skill', ...TASKS],
  review: ['Bash', 'Read', 'Glob', 'Grep', 'Skill', ...TASKS],
};

const READ_TOOLS = ['Read', 'Glob', 'Grep', 'Skill', 'TodoWrite', ...TASKS];
// Read-only shell commands agents reach for; writes through redirection are checked by the guard.
const SHELL_READ = ['cd', 'pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'sort', 'uniq', 'diff', 'echo', 'which', 'test', 'true'].map((c) => `Bash(${c} *)`);
const OPENSPEC_READ = ['validate', 'show', 'list', 'instructions', 'status'].flatMap((c) => [`Bash(npx openspec ${c} *)`, `Bash(openspec ${c} *)`]);
const GIT_READ = ['status', 'diff', 'log', 'show', 'blame'].map((c) => `Bash(git ${c} *)`);
const WRITE_TOOLS = ['Edit', 'MultiEdit', 'Write', 'Bash(git add *)', 'Bash(git commit *)', 'Bash(git restore *)', 'Bash(git rm *)', 'Bash(git mv *)'];

/** Deny rules win over allow rules from any settings source, including the project's own. */
export const DENY = [
  'Bash(git push *)',
  'Bash(gh *)',
  'Bash(glab *)',
  'Bash(npx openspec archive *)',
  'Bash(openspec archive *)',
  'Bash(git worktree *)',
  'Bash(git rebase *)',
  'Bash(git merge *)',
  'Bash(git switch *)',
  'Bash(git config *)',
  'Bash(git remote *)',
  'Bash(claude *)',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
  'EnterWorktree',
  'ExitWorktree',
  'CronCreate',
  'CronDelete',
  'RemoteTrigger',
  'ScheduleWakeup',
  'SendMessage',
  'PushNotification',
  'Monitor',
];

/** allow/deny lists for a stage. Review is read-only. `Bash(cmd *)` also matches the bare cmd. */
export function tools(kind, cfg, commands) {
  const allow = [...READ_TOOLS, ...SHELL_READ, ...GIT_READ, ...OPENSPEC_READ];
  if (kind !== 'review') allow.push(...WRITE_TOOLS);
  allow.push(...commands.map((c) => `Bash(${c} *)`), ...cfg.allowedTools);
  return { allow: [...new Set(allow)], deny: DENY };
}

const API_AUTH = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
const CREDENTIALS = ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'];
// Applied like `git -c`: they override repository and global config, so the agent's git cannot
// reach credential helpers or ssh keys, and no background gc races the parallel worktrees.
// Without the ssh agent, ssh/gpg commit signing would fail every agent commit, so it is off;
// GitHub signs squash merges made in its UI.
const GIT_OVERRIDES = [
  ['credential.helper', ''],
  ['core.sshCommand', 'false'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['commit.gpgsign', 'false'],
];

/** Environment of the subscription preflight: no variable that would switch Claude Code to API billing. */
export function authEnv(env, auth) {
  const out = { ...env };
  if (auth === 'subscription') for (const k of API_AUTH) delete out[k];
  return out;
}

export function agentEnv(env, { auth, id, stage, slot, worktree, repoRoot, worktreeRoot, ghConfigDir }) {
  const out = authEnv(env, auth);
  for (const k of CREDENTIALS) delete out[k];
  for (const k of Object.keys(out)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(k)) delete out[k];
  out.GIT_CONFIG_COUNT = String(GIT_OVERRIDES.length);
  GIT_OVERRIDES.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = k;
    out[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  Object.assign(out, {
    GIT_TERMINAL_PROMPT: '0',
    GH_CONFIG_DIR: ghConfigDir,
    GLAB_CONFIG_DIR: ghConfigDir,
    SDD_MODE: 'pipeline',
    SDD_CHANGE_ID: id,
    SDD_STAGE: stage,
    SDD_SLOT: String(slot),
    SDD_WORKTREE: worktree,
    SDD_REPO_ROOT: repoRoot,
    SDD_WORKTREE_ROOT: worktreeRoot,
  });
  return out;
}

export const SYSTEM_PROMPT = `You are running non-interactively inside the specjig pipeline (SDD_MODE=pipeline). Nobody can answer questions or approve permissions during this run. Never ask the user anything: when you need a human decision, stop and return status "blocked" with the question in the "question" field. Your working directory is this change's git worktree: run commands in it as they are, without "cd". Prefer the Read, Grep and Glob tools over shell commands for reading files. A denied tool call or a hook block is final: do not retry it in another form or work around it; if it stops the work, return "blocked" and quote the block message. Your final answer is the JSON object the output schema requires.`;

/** The guard hook is registered through --settings: it applies on installs that predate it and
 * lives outside the worktree, where the agent cannot edit it. */
export function guardSettings() {
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(GUARD_HOOK)}`;
  return {
    hooks: {
      PreToolUse: [
        { matcher: 'Read|Edit|MultiEdit|Write|NotebookEdit|Bash', hooks: [{ type: 'command', command, timeout: 10, onFailure: 'block' }] },
      ],
    },
  };
}

export function claudeArgs({ id, step, maxTurns, model, schema, allow, deny }) {
  const builtin = step.startsWith('review') ? BUILTIN.review : BUILTIN.work;
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--json-schema', JSON.stringify(schema),
    '--permission-mode', 'dontAsk',
    '--setting-sources', 'project',
    '--settings', JSON.stringify(guardSettings()),
    '--tools', builtin.join(','),
    '--strict-mcp-config',
    '--max-turns', String(maxTurns),
    '--name', `sdd:${id}:${step}`,
    '--append-system-prompt', SYSTEM_PROMPT,
  ];
  if (model) args.push('--model', model);
  // Variadic flags last, so they cannot swallow other arguments.
  args.push('--disallowedTools', ...deny, '--allowedTools', ...allow);
  return args;
}

/** A stage prompt: the project's `.sdd/pipeline-prompts/<kind>.md` wins over the packaged one. */
export function renderPrompt(kind, vars, root) {
  const own = path.join(root, '.sdd', 'pipeline-prompts', `${kind}.md`);
  const file = existsSync(own) ? own : path.join(HERE, 'prompts', `${kind}.md`);
  return readFileSync(file, 'utf8').replace(/\{\{([a-z_]+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

/**
 * Spawns claude, streams its JSON events into `logFile`, and resolves with what the classifier
 * needs. `expectNoApiKey` kills the run on the first event when the session bills an API key.
 */
export function runStage({ bin = claudeBin(), args, prompt, cwd, env, timeoutMs, logFile, signal, auth }) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const raw = { init: null, result: null, rateLimit: null, stderr: '', timedOut: false, aborted: false, authMismatch: null, spawnError: null, code: null };
    let killTimer = null;
    const kill = () => {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    };
    const timer = setTimeout(() => {
      raw.timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => {
      raw.aborted = true;
      kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    createInterface({ input: child.stdout }).on('line', (line) => {
      appendFileSync(logFile, line + '\n');
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.type === 'system' && ev.subtype === 'init') {
        raw.init = ev;
        const mismatch = authMismatch(ev.apiKeySource, auth);
        if (mismatch) {
          raw.authMismatch = mismatch;
          kill();
        }
      } else if (ev.type === 'rate_limit_event') raw.rateLimit = ev.rate_limit_info ?? null;
      else if (ev.type === 'result') raw.result = ev;
    });
    child.stderr.on('data', (d) => {
      raw.stderr = (raw.stderr + d).slice(-4000);
    });
    child.on('error', (e) => {
      if (e.code === 'ENOENT') raw.spawnError = existsSync(cwd) ? `"${bin}" not found: install Claude Code or set SPECJIG_CLAUDE_BIN` : `worktree ${cwd} is missing`;
      else raw.spawnError = e.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      raw.code = code;
      resolve(raw);
    });
    child.stdin.on('error', () => {}); // claude may exit before reading the prompt
    child.stdin.end(prompt);
  });
}

/** Subscription sessions report apiKeySource "none"; anything else means API billing. */
export function authMismatch(apiKeySource, auth) {
  if (auth !== 'subscription') return null;
  if (apiKeySource === 'none') return null;
  return `the session authenticated with ${apiKeySource ? `"${apiKeySource}"` : 'an unknown source'} instead of your Claude subscription`;
}

const LIMIT_TEXT = /usage limit|limit reached|hit your (session|weekly|usage) limit|resets? (at|in)/i;
export const rateLimited = (info) => Boolean(info?.status) && !String(info.status).startsWith('allowed');

/** Highest utilization across the subscription windows a rate_limit_event reported. */
export function utilization(info) {
  const windows = Object.values(info?.unifiedWindows ?? {});
  return windows.length ? Math.max(...windows.map((w) => Number(w.utilization) || 0)) : null;
}

/**
 * Pure: raw process outcome → {kind, output?, message, sessionId, denials, resetsAt}.
 * kind: done | blocked | failed | usage-limit | transient | auth-mismatch | aborted
 */
export function classify(raw) {
  const r = raw.result;
  const base = { sessionId: r?.session_id ?? raw.init?.session_id ?? null, denials: r?.permission_denials ?? [], resetsAt: raw.rateLimit?.resetsAt ?? null };
  if (raw.authMismatch) return { ...base, kind: 'auth-mismatch', message: raw.authMismatch };
  if (raw.spawnError) return { ...base, kind: 'failed', message: raw.spawnError, fatal: !/is missing$/.test(raw.spawnError) };
  if (raw.aborted) return { ...base, kind: 'aborted', message: 'interrupted' };
  const out = r && !r.is_error ? r.structured_output : null;
  if (out && ['done', 'blocked', 'failed'].includes(out.status)) {
    return { ...base, kind: out.status, output: out, message: out.status === 'blocked' ? out.question || out.summary : out.summary };
  }
  const text = `${r?.result ?? ''} ${raw.stderr}`;
  if (rateLimited(raw.rateLimit) || r?.api_error_status === 429 || LIMIT_TEXT.test(text)) {
    return { ...base, kind: 'usage-limit', message: 'Claude subscription usage limit reached' };
  }
  if ([500, 502, 503, 504, 529].includes(r?.api_error_status) || /overloaded/i.test(text)) {
    return { ...base, kind: 'transient', message: `API error ${r?.api_error_status ?? 'overloaded'}` };
  }
  if (raw.timedOut) return { ...base, kind: 'failed', message: 'stage timed out' };
  if (r?.subtype === 'error_max_turns') return { ...base, kind: 'failed', message: 'hit --max-turns before finishing' };
  if (!r) return { ...base, kind: 'failed', message: `claude exited with code ${raw.code} without a result${raw.stderr ? `: ${raw.stderr.trim().split('\n').pop()}` : ''}` };
  return { ...base, kind: 'failed', message: r.is_error ? String(r.result ?? r.subtype) : 'no structured result' };
}
