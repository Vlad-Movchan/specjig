// Git plumbing for the orchestrator. All calls are synchronous and made from one process, so the
// orchestrator's own git operations never race each other; agents work in separate worktrees.
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { checkMessage, parseChangeId } from '../../../templates/.claude/hooks/sdd-lib/change-id.mjs';
import { checkboxOnlyDiff } from './change.mjs';
import { forbiddenPath } from './paths.mjs';

const LOCK_ERR = /cannot lock ref|\.lock': File exists|Unable to create '.*\.lock'/;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Runs git; throws on failure unless `allowFail` (then returns null). Retries once on ref locks. */
export function git(cwd, args, { allowFail = false, input, env } = {}) {
  for (let attempt = 0; ; attempt++) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', input, env: env ?? process.env, maxBuffer: 64 * 1024 * 1024 });
    if (r.status === 0) return r.stdout.replace(/\n$/, '');
    const err = `${r.stderr || r.stdout || r.error?.message || ''}`.trim();
    if (attempt === 0 && LOCK_ERR.test(err)) {
      sleep(300);
      continue;
    }
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} failed: ${err}`);
  }
}

/** The main checkout and the shared .git directory, also when called from inside a worktree. */
export function repoPaths(cwd) {
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const root = path.basename(common) === '.git' ? path.dirname(common) : git(cwd, ['rev-parse', '--show-toplevel']);
  return { root, common };
}

export const treeOf = (cwd, rev, p) => git(cwd, ['rev-parse', `${rev}:${p}`], { allowFail: true });
export const branchExists = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '--quiet', ref], { allowFail: true }) !== null;

/** Worktree paths registered for the repository. */
export function worktrees(cwd) {
  const out = git(cwd, ['worktree', 'list', '--porcelain'], { allowFail: true }) ?? '';
  return out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
}

/** Branch checked out in some worktree, as {path → branch}. */
export function checkedOut(cwd) {
  const out = git(cwd, ['worktree', 'list', '--porcelain'], { allowFail: true }) ?? '';
  const map = {};
  let wt = null;
  for (const l of out.split('\n')) {
    if (l.startsWith('worktree ')) wt = l.slice(9);
    else if (l.startsWith('branch ')) map[wt] = l.slice(7).replace(/^refs\/heads\//, '');
  }
  return map;
}

export function refsSnapshot(cwd) {
  return new Set((git(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags']) || '').split('\n').filter(Boolean));
}

/**
 * Creates (or reuses) the change's worktree on `change/<id>` from `base`, and makes sure it holds
 * exactly the approved spec snapshot (`specCommit`): when the base lacks the folder or has another
 * version, the orchestrator commits the snapshot as the branch's first commit.
 */
export function prepareWorktree({ root, entry }) {
  const { worktree: wt, branch, base, id, specCommit, specTree } = entry;
  if (!existsSync(wt)) {
    if (branchExists(root, `refs/heads/${branch}`)) git(root, ['worktree', 'add', wt, branch]);
    else git(root, ['worktree', 'add', '-b', branch, wt, base]);
  } else if (git(wt, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true }) !== branch) {
    throw new Error(`${wt} exists but is not on ${branch}; run "specjig pipeline clean ${id}" first`);
  }
  const rel = `openspec/changes/${id}`;
  if (treeOf(wt, 'HEAD', rel) !== specTree) {
    git(wt, ['rm', '-r', '-q', '--ignore-unmatch', '--', rel]);
    rmSync(path.join(wt, rel), { recursive: true, force: true });
    git(wt, ['checkout', specCommit, '--', rel]);
    git(wt, ['commit', '-q', '--no-verify', '-m', `docs(spec): approved OpenSpec change ${id}`, '--trailer', `Change-Id: ${id}`]);
  }
  return wt;
}

/**
 * The post-stage check: what the hook may have missed. Returns {violations, dirty}.
 * - HEAD is still change/<id> and descends from base; no new refs except pipeline branches;
 * - nothing outside the allowed paths changed since base (committed or not);
 * - inside openspec/changes/<id>/ only tasks.md changed, and only its checkboxes;
 * - a read-only stage left HEAD and the tree as they were.
 */
export function guardDiff({ wt, entry, refsBefore, headBefore, readOnly, root, pipelineIds = [] }) {
  const { id, base, branch, specCommit } = entry;
  const v = [];
  const head = git(wt, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true });
  if (head !== branch) v.push(`HEAD is on "${head ?? 'a detached commit'}" instead of ${branch}`);
  if (git(wt, ['merge-base', '--is-ancestor', base, 'HEAD'], { allowFail: true }) === null) v.push(`${branch} no longer descends from the base commit`);

  const allowedNew = new Set(pipelineIds.map((i) => `refs/heads/change/${i}`));
  for (const ref of refsSnapshot(root)) if (!refsBefore.has(ref) && !allowedNew.has(ref)) v.push(`new ref ${ref}`);

  const status = (git(wt, ['status', '--porcelain', '-uall', '-z']) || '').split('\0').filter(Boolean);
  const dirty = status.map((l) => l.slice(3));
  const committed = (git(wt, ['diff', '--name-only', '-z', base, 'HEAD']) || '').split('\0').filter(Boolean);
  const rel = `openspec/changes/${id}/`;
  for (const f of new Set([...committed, ...dirty])) {
    if (f.startsWith(rel)) {
      if (f === `${rel}tasks.md`) continue; // checkbox check below
      const changedSinceApproval = git(wt, ['diff', '--quiet', specCommit, 'HEAD', '--', f], { allowFail: true }) === null;
      if (changedSinceApproval || dirty.includes(f)) v.push(`${f}: the approved spec changed`);
      continue;
    }
    const why = forbiddenPath(f, id);
    if (why) v.push(`${f}: ${why}`);
  }
  const tasksAtSpec = git(wt, ['show', `${specCommit}:${rel}tasks.md`], { allowFail: true });
  const tasksNow = git(wt, ['show', `HEAD:${rel}tasks.md`], { allowFail: true });
  if (tasksAtSpec !== null && tasksNow !== null && !checkboxOnlyDiff(tasksAtSpec, tasksNow)) v.push(`${rel}tasks.md: changed beyond task checkboxes`);

  if (readOnly) {
    if (git(wt, ['rev-parse', 'HEAD']) !== headBefore) v.push('the read-only review stage created commits');
    if (dirty.length) v.push('the read-only review stage changed files');
  }
  return { violations: v, dirty };
}

/** Commits base..HEAD whose Change-Id is not `id` (or is missing). */
export function checkCommits({ wt, base, id }) {
  const out = git(wt, ['log', '--format=%H%x00%B%x1e', `${base}..HEAD`]) || '';
  const bad = [];
  for (const rec of out.split('\x1e').map((s) => s.trim()).filter(Boolean)) {
    const [sha, msg = ''] = rec.split('\0');
    const found = parseChangeId(msg);
    const err = found === id ? checkMessage(msg, wt) : `Change-Id is ${found ? `"${found}"` : 'missing'}, expected "${id}"`;
    if (err) bad.push(`${sha.slice(0, 7)} ${msg.split('\n')[0]}: ${err}`);
  }
  return bad;
}

export function removeWorktree({ root, wt, branch, deleteBranch = false, force = false }) {
  if (existsSync(wt)) git(root, ['worktree', 'remove', ...(force ? ['--force'] : []), wt]);
  git(root, ['worktree', 'prune']);
  if (deleteBranch && branchExists(root, `refs/heads/${branch}`)) git(root, ['branch', '-D', branch]);
}
