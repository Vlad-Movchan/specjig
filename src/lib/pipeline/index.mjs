// `specjig pipeline <run|status|clean>`: wires the orchestrator to the real CLI tools.
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { activeChanges } from '../../../templates/.claude/hooks/sdd-lib/change-id.mjs';
import { runOpenspec } from '../openspec.mjs';
import { log } from '../util.mjs';
import { claudeBin } from './agent.mjs';
import { ID_RE, readChange } from './change.mjs';
import { loadConfig } from './config.mjs';
import { removeWorktree, repoPaths } from './git.mjs';
import { checkReadiness, worktreePath } from './readiness.mjs';
import { acquireLock, load, save, stateDir } from './state.mjs';
import { activeUtilization, runPipeline } from './run.mjs';

export const PIPELINE_HELP = `Usage: specjig pipeline <command> [options]

  run <id…>         Implement approved OpenSpec changes in parallel, one worktree and branch per change
                    (change/<id>), with headless Claude Code agents: apply per layer → review → fix → verify.
                    Without ids: continue every unfinished change.
    --all-ready     Run every ready change (asks first; --yes to skip the question)
    --parallel <n>  Agents at a time (default: pipeline.parallel or 2)
    --base <ref>    Branch the changes start from (default: HEAD)
    --pr            Push each finished branch and open a draft PR (needs gh, or glab on GitLab)
    --dry-run       Check readiness and conflicts only; start nothing
  status            Show every change in the pipeline and how to inspect its sessions
  clean <id…>       Remove the change's worktree and its pipeline state
    --branch        Also delete the local change/<id> branch
    --force         Remove the worktree even with uncommitted changes

Launching a run is your approval of those changes' specs. Merging stays yours. Docs: docs/pipeline.md`;

function authStatus(env) {
  const r = spawnSync(claudeBin(), ['auth', 'status'], { env, encoding: 'utf8' });
  if (r.status !== 0 && !r.stdout) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

const defaultDeps = { openspec: (cwd, args) => runOpenspec(cwd, args), authStatus };

export async function pipeline(cwd, positional, flags, deps = {}) {
  const [sub, ...ids] = positional;
  if (!sub || flags.help || sub === 'help') return console.log(PIPELINE_HELP);
  const bad = ids.filter((id) => !ID_RE.test(id));
  if (bad.length) throw new Error(`not a change id: ${bad.join(', ')}`);
  const { root, common } = repoPaths(cwd);
  const cfg = loadConfig(root, flags);
  switch (sub) {
    case 'run':
      return run({ root, common, ids, cfg, flags, deps: { ...defaultDeps, ...deps } });
    case 'status':
      return status({ root, common, cfg });
    case 'clean':
      return clean({ root, common, ids, flags });
    default:
      console.log(PIPELINE_HELP);
      process.exitCode = 1;
  }
}

async function run({ root, common, ids, cfg, flags, deps }) {
  if (flags['all-ready']) {
    if (ids.length) throw new Error('pass change ids or --all-ready, not both');
    ids = await allReady({ root, common, cfg, flags, deps });
    if (!ids.length) return;
  }
  const controller = new AbortController();
  const onSigint = () => {
    log.warn('Interrupted: stopping agents, the state keeps what finished. Run "specjig pipeline run" to continue.');
    controller.abort();
  };
  process.once('SIGINT', onSigint);
  try {
    const summary = await runPipeline({ root, common, ids, cfg, opts: { pr: Boolean(flags.pr), dryRun: Boolean(flags['dry-run']), signal: controller.signal }, deps });
    if (summary.fatal || summary.needsHuman.length || summary.notReady.length) process.exitCode = 1;
    return summary;
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

/** Gate 1 widened to every ready change: list them and ask. */
async function allReady({ root, common, cfg, flags, deps }) {
  const state = load(stateDir(common));
  const ready = activeChanges(root)
    .filter((id) => !state.changes[id])
    .filter((id) => !checkReadiness({ root, change: readChange(root, id), openspec: deps.openspec, worktree: worktreePath(cfg, id) }).length);
  if (!ready.length) {
    log.info('No ready changes: "specjig pipeline run <id> --dry-run" explains why a change is not ready.');
    return [];
  }
  log.info(`Ready changes:\n${ready.map((id) => `  - ${id}`).join('\n')}`);
  if (flags.yes || flags['dry-run']) return ready;
  if (!process.stdin.isTTY) throw new Error('--all-ready needs --yes when not run in a terminal');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Approve and run these ${ready.length} change(s)? [y/N] `)).trim().toLowerCase();
  rl.close();
  return answer === 'y' || answer === 'yes' ? ready : [];
}

function status({ common, cfg }) {
  const state = load(stateDir(common));
  const entries = Object.values(state.changes);
  if (!entries.length) return log.info('The pipeline has no changes. Start one with "specjig pipeline run <id>".');
  for (const e of entries) {
    const steps = Object.entries(e.steps)
      .map(([name, s]) => `${name}${s.status === 'done' ? '' : `(${s.status})`}`)
      .join(' → ');
    log.step(`${e.id} · ${e.status}${e.pr ? ` · ${e.pr}` : ''}`);
    log.info(`  branch ${e.branch} · worktree ${e.worktree}`);
    log.info(`  steps  ${steps || '(none yet)'}`);
    if (e.reason) log.info(`  reason ${e.reason}`);
    if (e.question) log.info(`  question ${e.question}`);
    const last = Object.entries(e.steps).filter(([, s]) => s.sessionId).pop();
    if (last) log.info(`  inspect: cd ${JSON.stringify(e.worktree)} && claude --resume ${last[1].sessionId}`);
    if (e.status !== 'done' && last?.[1].log) log.info(`  log    ${last[1].log}`);
    const denials = Object.entries(e.steps).flatMap(([n, s]) => (s.denials ?? []).map((d) => `${n}: ${d}`));
    if (denials.length) log.info(`  denied ${denials.slice(-5).join('; ')} (allow a command with pipeline.allowedTools)`);
  }
  if (state.usage) {
    const windows = Object.entries(state.usage.unifiedWindows ?? {})
      .map(([name, w]) => `${name.replace('_', '-')} ${Math.round((Number(w.utilization) || 0) * 100)}%${w.resetsAt ? ` (resets ${new Date(w.resetsAt * 1000).toLocaleString()})` : ''}`)
      .join(', ');
    log.info(`\nSubscription usage last seen at ${state.usage.seenAt ?? '?'}: ${windows || `${Math.round(activeUtilization(state.usage) * 100)}%`}; new stages pause at ${Math.round(cfg.maxUtilization * 100)}%`);
  }
}

function clean({ root, common, ids, flags }) {
  if (!ids.length) throw new Error('usage: specjig pipeline clean <id…> [--branch] [--force]');
  const dir = stateDir(common);
  const release = acquireLock(dir);
  try {
    const state = load(dir);
    for (const id of ids) {
      const e = state.changes[id];
      const wt = e?.worktree ?? worktreePath(loadConfig(root, {}), id);
      removeWorktree({ root, wt, branch: e?.branch ?? `change/${id}`, deleteBranch: Boolean(flags.branch), force: Boolean(flags.force) });
      delete state.changes[id];
      save(dir, state);
      log.ok(`${id}: worktree removed${flags.branch ? ', branch deleted' : ` (branch change/${id} kept)`}`);
    }
  } finally {
    release();
  }
}
