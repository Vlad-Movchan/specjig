// Pipeline state lives in <git common dir>/specjig/pipeline/: git never tracks it, every worktree
// of the repository sees the same copy, and the project's checkout stays untouched.
//
// state.json: { version, usage, changes: { <id>: Entry } }
// Entry: { id, status: queued|running|paused|needs-human|done, reason?, question?, base, baseRef,
//          specCommit, specTree, branch, worktree, risk, layers, steps: { <step>: Step }, pr? }
// Step:  { status: done|failed|needs-human|interrupted, attempts, sessionId?, summary?, findings?,
//          denials?, error? }
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function stateDir(gitCommonDir) {
  return path.join(gitCommonDir, 'specjig', 'pipeline');
}

export function load(dir) {
  const file = path.join(dir, 'state.json');
  if (!existsSync(file)) return { version: 1, usage: null, changes: {} };
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Atomic: a crash mid-write leaves the previous state.json intact. */
export function save(dir, state) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, file);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** One `pipeline run` per repository at a time. Returns a release function. */
export function acquireLock(dir) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'lock');
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(file, 'wx');
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(file, 'utf8'));
      if (pid && alive(pid)) throw new Error(`another "specjig pipeline run" is in progress (pid ${pid})`);
      rmSync(file, { force: true }); // stale lock from a crashed run
    }
  }
  throw new Error(`could not take the pipeline lock at ${file}`);
}

export const isDone = (entry, step) => entry.steps?.[step]?.status === 'done';
export const blockingFindings = (step) => (step?.findings ?? []).filter((f) => f.severity === 'blocking');

/**
 * The next step for a change, or {done} / {needsHuman}. Order:
 * setup → apply:<layer>… → review:1 → [fix:1 → review:2 …] → verify → pr (with --pr).
 * reviewRounds caps the fix rounds; blocking findings after the last one need a human.
 */
export function nextStep(entry, { reviewRounds, pr = false }) {
  if (!isDone(entry, 'setup')) return { step: 'setup' };
  for (const layer of entry.layers) if (!isDone(entry, `apply:${layer}`)) return { step: `apply:${layer}` };
  for (let r = 1; ; r++) {
    const review = `review:${r}`;
    if (!isDone(entry, review)) return { step: review };
    const blocking = blockingFindings(entry.steps[review]);
    if (!blocking.length) break;
    if (r > reviewRounds) {
      return { needsHuman: `${blocking.length} blocking review finding(s) remain after ${reviewRounds} fix round(s)` };
    }
    if (!isDone(entry, `fix:${r}`)) return { step: `fix:${r}` };
  }
  if (!isDone(entry, 'verify')) return { step: 'verify' };
  if (pr && !isDone(entry, 'pr')) return { step: 'pr' };
  return { done: true };
}

export const stageKind = (step) => step.split(':')[0];
