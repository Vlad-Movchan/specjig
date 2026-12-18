// The orchestrator: deterministic code that moves each change through its steps. Agents only work
// inside a step; every transition, check, push and PR is made here.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectPackageManager, log as defaultLog } from '../util.mjs';
import { agentEnv, authEnv, claudeArgs, classify, parseCommandsTable, renderPrompt, runStage, tools } from './agent.mjs';
import { layerDone, parseTaskGroups, readChange } from './change.mjs';
import { checkCommits, git, guardDiff, prepareWorktree, refsSnapshot, treeOf } from './git.mjs';
import { changeReader, openPr, prContent, projectCi } from './pr.mjs';
import { checkReadiness, worktreePath } from './readiness.mjs';
import { footprint, selectBatch } from './schedule.mjs';
import { schemaFor } from './schemas.mjs';
import { acquireLock, blockingFindings, load, nextStep, save, stageKind, stateDir } from './state.mjs';

const MAX_ATTEMPTS = 2;
const TRANSIENT_RETRIES = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtTime = (sec) => (sec ? new Date(sec * 1000).toLocaleString() : 'unknown');

/** Highest utilization of the subscription windows that have not reset yet, or 0. */
export function activeUtilization(usage, nowSec = Date.now() / 1000) {
  const windows = Object.values(usage?.unifiedWindows ?? {}).filter((w) => !w.resetsAt || w.resetsAt > nowSec);
  return windows.length ? Math.max(...windows.map((w) => Number(w.utilization) || 0)) : 0;
}

function usagePause(usage, cfg) {
  const now = Date.now() / 1000;
  if (!usage) return null;
  if (usage.status && !String(usage.status).startsWith('allowed') && (!usage.resetsAt || usage.resetsAt > now)) {
    return `the Claude subscription limit is reached; it resets at ${fmtTime(usage.resetsAt)}`;
  }
  const u = activeUtilization(usage, now);
  if (u >= cfg.maxUtilization) {
    const resets = Math.min(...Object.values(usage.unifiedWindows ?? {}).filter((w) => (Number(w.utilization) || 0) >= cfg.maxUtilization).map((w) => w.resetsAt ?? Infinity));
    return `subscription usage is at ${Math.round(u * 100)}% (pipeline.maxUtilization ${Math.round(cfg.maxUtilization * 100)}%); it resets at ${fmtTime(Number.isFinite(resets) ? resets : null)}`;
  }
  return null;
}

/** Runs a shell command from config (setup / verify) with the user's own environment. */
function sh(cmd, cwd, { timeoutMs, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const keep = (d) => (tail = (tail + d).slice(-2000));
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : null;
    const onAbort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, tail: tail.trim() });
    });
  });
}

export function autoSetup(wt) {
  if (!existsSync(path.join(wt, 'package.json'))) return [];
  switch (detectPackageManager(wt)) {
    case 'pnpm':
      return ['pnpm install --frozen-lockfile'];
    case 'yarn':
      return ['yarn install --frozen-lockfile'];
    case 'bun':
      return ['bun install'];
    default:
      return [existsSync(path.join(wt, 'package-lock.json')) ? 'npm ci' : 'npm install'];
  }
}

function preflightAuth(cfg, deps) {
  if (cfg.auth !== 'subscription') return;
  const status = deps.authStatus(authEnv(process.env, cfg.auth));
  if (!status) throw new Error('could not read "claude auth status": is Claude Code installed and on PATH?');
  if (status.loggedIn === false) throw new Error('Claude Code is not logged in: run "claude" and /login with your subscription account');
  if (status.authMethod && !/claude\.ai|oauth|subscription/i.test(status.authMethod)) {
    throw new Error(`Claude Code is authenticated with "${status.authMethod}", not a Claude subscription. Log in with your subscription, or set "pipeline.auth": "api" to bill the API on purpose.`);
  }
}

/**
 * @param {object} p
 * @param {string} p.root main checkout; p.common its git common dir
 * @param {string[]} p.ids change ids; empty = continue every unfinished change in the state
 * @param {object} p.opts {pr, dryRun, signal}
 * @param {object} p.deps {openspec(cwd,args), authStatus(env), runStage(opts)}
 */
export async function runPipeline({ root, common, ids, cfg, opts = {}, deps, out = defaultLog }) {
  const dir = stateDir(common);
  const release = opts.dryRun ? () => {} : acquireLock(dir);
  try {
    return await orchestrate({ root, dir, ids, cfg, opts, deps: { runStage, ...deps }, out });
  } finally {
    release();
  }
}

async function orchestrate({ root, dir, ids, cfg, opts, deps, out }) {
  const state = load(dir);
  const persist = () => save(dir, state);
  const summary = { done: [], needsHuman: [], paused: [], deferred: [], notReady: [], already: [], fatal: null };
  const targets = ids.length ? [...new Set(ids)] : Object.values(state.changes).filter((e) => e.status !== 'done').map((e) => e.id);
  if (!targets.length) {
    out.info('Nothing to run: pass change ids, or --all-ready.');
    return summary;
  }
  if (!opts.dryRun) preflightAuth(cfg, deps);

  const baseSha = git(root, ['rev-parse', '--verify', `${cfg.base}^{commit}`]);
  const baseRef = cfg.base === 'HEAD' ? git(root, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true }) : cfg.base.replace(/^refs\/heads\//, '');
  if (opts.pr && !baseRef) throw new Error('--pr needs a base branch, but HEAD is detached: pass --base <branch>');
  const specCommit = git(root, ['rev-parse', 'HEAD']);

  // Readiness (gate 1) and footprints. Unfinished changes outside this run still hold their paths.
  const items = [];
  for (const e of Object.values(state.changes)) {
    if (e.status !== 'done' && !targets.includes(e.id)) items.push({ id: e.id, held: true, footprint: hydrate(e.footprint) });
  }
  const fresh = {};
  for (const id of targets) {
    const entry = state.changes[id];
    if (entry?.status === 'done') {
      summary.already.push(id);
      continue;
    }
    if (entry) {
      const now = treeOf(root, 'HEAD', `openspec/changes/${id}`);
      if (now !== entry.specTree) {
        summary.notReady.push({ id, reasons: [`the spec changed since the pipeline started it; revert the edit, or run "specjig pipeline clean ${id} --branch" and start over`] });
        continue;
      }
      items.push({ id, footprint: hydrate(entry.footprint), owned: true });
      continue;
    }
    const change = readChange(root, id);
    const reasons = checkReadiness({ root, change, openspec: deps.openspec, worktree: worktreePath(cfg, id) });
    if (reasons.length) {
      summary.notReady.push({ id, reasons });
      continue;
    }
    fresh[id] = change;
    items.push({ id, footprint: footprint(change, cfg.layers) });
  }
  items.sort((a, b) => Number(Boolean(b.held || b.owned)) - Number(Boolean(a.held || a.owned)));
  const batch = selectBatch(items);
  const held = new Set(items.filter((i) => i.held).map((i) => i.id));
  const runIds = batch.run.filter((id) => !held.has(id));
  summary.deferred = batch.deferred.filter((d) => !held.has(d.id));

  out.step(`specjig pipeline · base ${baseSha.slice(0, 7)}${baseRef ? ` (${baseRef})` : ''} · parallel ${cfg.parallel} · auth ${cfg.auth}`);
  for (const n of summary.notReady) out.warn(`${n.id}: not ready\n      ${n.reasons.join('\n      ')}`);
  for (const d of summary.deferred) out.warn(`${d.id}: deferred, ${d.reason}`);
  for (const id of summary.already) out.ok(`${id}: already done`);
  if (opts.dryRun) {
    for (const id of runIds) {
      const e = state.changes[id];
      const fp = fresh[id] ? footprint(fresh[id], cfg.layers) : hydrate(e.footprint);
      out.ok(`${id}: would ${e ? 'continue' : 'start'} · layers ${(fresh[id]?.layers ?? e.layers).join(', ')} · paths ${fp.paths ? fp.paths.join(', ') || '.' : 'unknown'}`);
    }
    summary.wouldRun = runIds;
    return summary;
  }

  for (const id of runIds) {
    const change = fresh[id];
    if (change) {
      const fp = footprint(change, cfg.layers);
      state.changes[id] = {
        id,
        status: 'queued',
        base: baseSha,
        baseRef,
        specCommit,
        specTree: treeOf(root, 'HEAD', `openspec/changes/${id}`),
        branch: `change/${id}`,
        worktree: worktreePath(cfg, id),
        risk: change.risk,
        layers: change.layers,
        footprint: { caps: [...fp.caps], paths: fp.paths },
        steps: {},
        startedAt: new Date().toISOString(),
      };
    } else {
      const e = state.changes[id];
      e.status = 'queued';
      delete e.reason;
      delete e.question;
      for (const [name, s] of Object.entries(e.steps)) if (s.status !== 'done') delete e.steps[name];
      if (!existsSync(e.worktree)) delete e.steps.setup; // recreate it from change/<id>

    }
  }
  persist();

  const ctx = { root, dir, cfg, opts, deps, out, state, persist, ctl: { paused: null, fatal: null } };
  ctx.commands = parseCommandsTable(existsSync(path.join(root, 'AGENTS.md')) ? readFileSync(path.join(root, 'AGENTS.md'), 'utf8') : '');
  ctx.ghConfigDir = mkdtempSync(path.join(os.tmpdir(), 'specjig-gh-'));
  const queue = [...runIds];
  const slots = Math.min(cfg.parallel, queue.length);
  await Promise.all(
    Array.from({ length: slots }, async (_, slot) => {
      while (queue.length && !ctx.ctl.paused && !ctx.ctl.fatal && !opts.signal?.aborted) await processChange(ctx, state.changes[queue.shift()], slot);
    }),
  );
  rmSync(ctx.ghConfigDir, { recursive: true, force: true });
  persist();

  for (const id of runIds) {
    const e = state.changes[id];
    if (e.status === 'done') summary.done.push({ id, pr: e.pr ?? null });
    else if (e.status === 'needs-human') summary.needsHuman.push({ id, reason: e.reason, question: e.question ?? null });
    else summary.paused.push({ id, reason: e.reason ?? 'not started' });
  }
  summary.fatal = ctx.ctl.fatal;
  printSummary(out, summary, ctx.ctl);
  return summary;
}

const hydrate = (fp) => ({ caps: new Set(fp?.caps ?? []), paths: fp?.paths ?? null });

async function processChange(ctx, entry, slot) {
  const { cfg, opts, out, persist, ctl, state } = ctx;
  entry.status = 'running';
  persist();
  out.info(`  → ${entry.id} (slot ${slot})`);
  for (;;) {
    if (ctl.paused || ctl.fatal || opts.signal?.aborted) return pause(ctx, entry, ctl.fatal ?? ctl.paused ?? 'interrupted');
    const next = nextStep(entry, { reviewRounds: cfg.reviewRounds, pr: opts.pr });
    if (next.done) {
      entry.status = 'done';
      entry.finishedAt = new Date().toISOString();
      persist();
      out.ok(`${entry.id}: done${entry.pr ? ` · ${entry.pr}` : ''}`);
      return;
    }
    if (next.needsHuman) return needsHuman(ctx, entry, next.needsHuman);
    const step = next.step;
    if (['apply', 'review', 'fix'].includes(stageKind(step))) {
      const why = usagePause(state.usage, cfg);
      if (why) {
        ctl.paused = why;
        return pause(ctx, entry, why);
      }
    }
    const rec = (entry.steps[step] ??= { attempts: 0 });
    out.info(`    ${entry.id}: ${step}${rec.attempts ? ` (attempt ${rec.attempts + 1})` : ''}`);
    let r;
    for (let t = 0; ; t++) {
      r = await executeStep(ctx, entry, step, slot, rec);
      if (r.kind !== 'transient' || t >= TRANSIENT_RETRIES) break;
      await sleep(5000 * 2 ** t);
    }
    switch (r.kind) {
      case 'done':
        rec.status = 'done';
        delete rec.error;
        persist();
        break;
      case 'needs-human':
        rec.status = 'needs-human';
        rec.error = r.message;
        return needsHuman(ctx, entry, `${step}: ${r.message}`, r.question);
      case 'paused':
        ctl.paused ??= r.message;
        rec.status = 'interrupted';
        return pause(ctx, entry, r.message);
      case 'aborted':
        rec.status = 'interrupted';
        return pause(ctx, entry, 'interrupted');
      case 'fatal':
        ctl.fatal ??= r.message;
        rec.status = 'interrupted';
        return pause(ctx, entry, r.message);
      default:
        rec.attempts++;
        rec.status = 'failed';
        rec.error = r.message;
        persist();
        out.warn(`${entry.id}: ${step} failed: ${r.message}`);
        if (rec.attempts >= MAX_ATTEMPTS) return needsHuman(ctx, entry, `${step} failed ${rec.attempts} times: ${r.message}`);
    }
  }
}

function pause(ctx, entry, reason) {
  entry.status = 'paused';
  entry.reason = reason;
  ctx.persist();
}

function needsHuman(ctx, entry, reason, question) {
  entry.status = 'needs-human';
  entry.reason = reason;
  if (question) entry.question = question;
  ctx.persist();
  ctx.out.warn(`${entry.id}: needs a human: ${reason}${question ? `\n      question: ${question}` : ''}`);
}

async function executeStep(ctx, entry, step, slot, rec) {
  const { root, cfg, opts, deps } = ctx;
  const kind = stageKind(step);
  const wt = entry.worktree;
  try {
    if (kind === 'setup') {
      mkdirSync(path.dirname(wt), { recursive: true });
      prepareWorktree({ root, entry });
      for (const cmd of cfg.setup ?? autoSetup(wt)) {
        const res = await sh(cmd, wt, { timeoutMs: cfg.stageTimeoutMin * 60_000, signal: opts.signal });
        if (res.code !== 0) return { kind: 'failed', message: `setup "${cmd}" exited with ${res.code}: ${res.tail.split('\n').slice(-3).join(' ')}` };
      }
      return { kind: 'done' };
    }
    if (kind === 'verify') {
      const bad = checkCommits({ wt, base: entry.base, id: entry.id });
      if (bad.length) return { kind: 'needs-human', message: `commits without "Change-Id: ${entry.id}":\n      ${bad.join('\n      ')}` };
      for (const cmd of cfg.verify) {
        const res = await sh(cmd, wt, { timeoutMs: cfg.stageTimeoutMin * 60_000, signal: opts.signal });
        if (res.code !== 0) return { kind: 'needs-human', message: `verify "${cmd}" exited with ${res.code}: ${res.tail.split('\n').slice(-5).join(' ')}` };
      }
      return { kind: 'done' };
    }
    if (kind === 'pr') {
      const bad = checkCommits({ wt, base: entry.base, id: entry.id });
      if (bad.length) return { kind: 'needs-human', message: `refusing to push: ${bad.join('; ')}` };
      const change = readChange(wt, entry.id);
      const lastReview = Object.keys(entry.steps)
        .filter((s) => s.startsWith('review:'))
        .sort((a, b) => Number(a.split(':')[1]) - Number(b.split(':')[1]))
        .pop();
      const minor = (entry.steps[lastReview]?.findings ?? []).filter((f) => f.severity !== 'blocking');
      const content = prContent({ change, read: changeReader(wt, entry.id), minor, steps: Object.keys(entry.steps) });
      entry.pr = openPr({ wt, branch: entry.branch, prBase: entry.baseRef, content, git, ci: projectCi(root) });
      return { kind: 'done' };
    }
    return await agentStep(ctx, entry, step, slot, rec);
  } catch (e) {
    return { kind: 'failed', message: e.message };
  }
}

async function agentStep(ctx, entry, step, slot, rec) {
  const { root, dir, cfg, opts, deps, state } = ctx;
  const kind = stageKind(step);
  const wt = entry.worktree;
  const arg = step.split(':')[1];
  const round = kind === 'apply' ? null : Number(arg);
  const vars = {
    change: entry.id,
    layer: kind === 'apply' ? arg : '',
    base: entry.base,
    risk: entry.risk,
    round: round ?? '',
    commands: ctx.commands.length ? ctx.commands.map((c) => `\`${c}\``).join(', ') : 'the test commands in AGENTS.md',
    findings: kind === 'fix' ? JSON.stringify(blockingFindings(entry.steps[`review:${round}`]), null, 2) : '',
    security:
      entry.risk === 'high'
        ? '- **security**: the diff against `.claude/rules/security.md` (PII/PHI, auth, tenant isolation) and the Security section of design.md.'
        : '',
  };
  const { allow, deny } = tools(kind, cfg, ctx.commands);
  const args = claudeArgs({ id: entry.id, step, maxTurns: cfg.maxTurns[kind], model: cfg.model, schema: schemaFor(kind), allow, deny });
  const env = agentEnv(process.env, {
    auth: cfg.auth,
    id: entry.id,
    stage: step,
    slot,
    worktree: wt,
    repoRoot: root,
    worktreeRoot: cfg.worktreeRoot,
    ghConfigDir: ctx.ghConfigDir,
  });
  const refsBefore = refsSnapshot(root);
  const headBefore = git(wt, ['rev-parse', 'HEAD']);
  rec.log = path.join(dir, 'logs', entry.id, `${step.replace(':', '-')}.${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  const raw = await deps.runStage({
    args,
    prompt: renderPrompt(kind, vars, root),
    cwd: wt,
    env,
    timeoutMs: cfg.stageTimeoutMin * 60_000,
    logFile: rec.log,
    signal: opts.signal,
    auth: cfg.auth,
  });
  if (raw.rateLimit) state.usage = { ...raw.rateLimit, seenAt: new Date().toISOString() };
  const c = classify(raw);
  rec.sessionId = c.sessionId;
  rec.denials = c.denials.map((d) => d.tool_input?.command ?? d.tool_name);

  switch (c.kind) {
    case 'auth-mismatch':
      return { kind: 'fatal', message: `${c.message}. Stopped: the pipeline bills only your subscription unless "pipeline.auth" is "api".` };
    case 'usage-limit':
      return { kind: 'paused', message: `${c.message}; it resets at ${fmtTime(c.resetsAt)}. Run "specjig pipeline run" again after that.` };
    case 'transient':
    case 'aborted':
      return { kind: c.kind, message: c.message };
    case 'blocked':
      return { kind: 'needs-human', message: 'the agent needs a decision', question: c.message };
    case 'failed':
      return { kind: c.fatal ? 'fatal' : 'failed', message: c.message };
  }

  rec.summary = c.output.summary;
  if (kind === 'review') rec.findings = c.output.findings ?? [];
  const { violations, dirty } = guardDiff({ wt, entry, refsBefore, headBefore, readOnly: kind === 'review', root, pipelineIds: Object.keys(state.changes) });
  if (violations.length) return { kind: 'needs-human', message: `post-stage check failed:\n      ${violations.join('\n      ')}` };
  if (kind !== 'review' && dirty.length) return { kind: 'failed', message: `left uncommitted changes: ${dirty.slice(0, 5).join(', ')}` };
  if (kind === 'apply') {
    const tasks = readFileSync(path.join(wt, 'openspec', 'changes', entry.id, 'tasks.md'), 'utf8');
    if (!layerDone(parseTaskGroups(tasks), arg)) return { kind: 'failed', message: `not every [${arg}] task in tasks.md is checked` };
  }
  return { kind: 'done' };
}

function printSummary(out, s, ctl) {
  out.step('Summary');
  for (const d of s.done) out.ok(`${d.id}: done${d.pr ? ` · ${d.pr}` : ' · branch ready, push it or rerun with --pr'}`);
  for (const n of s.needsHuman) out.warn(`${n.id}: needs a human · ${n.reason}${n.question ? `\n      question: ${n.question}` : ''}`);
  for (const p of s.paused) out.warn(`${p.id}: paused · ${p.reason}`);
  for (const d of s.deferred) out.warn(`${d.id}: deferred · ${d.reason}`);
  for (const n of s.notReady) out.warn(`${n.id}: not ready`);
  if (ctl.fatal) out.warn(`Stopped: ${ctl.fatal}`);
  else if (ctl.paused) out.info('\nPaused. Run "specjig pipeline run" again to continue where it stopped.');
  out.info('Details: "specjig pipeline status".');
}
