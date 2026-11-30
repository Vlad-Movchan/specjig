// Gate 1: a change enters the pipeline only when its spec is complete, committed and approved by
// the person who launches the run. Everything a human would otherwise answer mid-run must already
// be answered here.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ARTIFACTS, ID_RE, questionsResolved } from './change.mjs';
import { branchExists, checkedOut, git, treeOf } from './git.mjs';

/** Reasons the change cannot start (empty when ready). `owned` = the state already tracks it. */
export function checkReadiness({ root, change, openspec, owned = false, worktree }) {
  const { id } = change;
  const reasons = [];
  if (!ID_RE.test(id)) return [`"${id}" is not a valid change id`];
  if (!change.exists) return [`openspec/changes/${id} does not exist (archived changes cannot run)`];
  const rel = `openspec/changes/${id}`;

  if (!treeOf(root, 'HEAD', rel)) reasons.push(`${rel} is not committed: the pipeline runs the committed spec`);
  else if (git(root, ['status', '--porcelain', '--', rel])) reasons.push(`${rel} has uncommitted edits: commit them first`);
  if (change.schema !== 'sdd') reasons.push(`schema is "${change.schema ?? 'unset'}", the pipeline needs "sdd" (.openspec.yaml)`);

  const missing = ARTIFACTS.filter((f) => !change.present[f]);
  if (!change.skipSpecs && !change.capabilities.length) missing.push('specs/<capability>/spec.md');
  if (change.risk === 'high' && !change.present['challenge.md']) missing.push('challenge.md (high risk: run the spec challenge)');
  if (missing.length) reasons.push(`missing artifacts: ${missing.join(', ')}`);

  if (!questionsResolved(change.openQuestions)) reasons.push('proposal.md "Open questions" is not "None": answer them before the pipeline runs');
  const untagged = change.groups.filter((g) => !g.layer);
  if (untagged.length) reasons.push(`tasks.md groups without a [layer] tag: ${untagged.map((g) => g.title).join(', ')}`);
  if (change.present['tasks.md'] && !change.layers.length) reasons.push('tasks.md has no open tasks');

  if (!owned) {
    const branch = `change/${id}`;
    if (branchExists(root, `refs/heads/${branch}`)) reasons.push(`branch ${branch} already exists: delete it or run "specjig pipeline clean ${id} --branch"`);
    if (branchExists(root, `refs/remotes/origin/${branch}`)) reasons.push(`origin/${branch} already exists`);
    if (worktree && existsSync(worktree)) reasons.push(`${worktree} already exists`);
    const busy = Object.entries(checkedOut(root)).find(([, b]) => b === branch);
    if (busy) reasons.push(`${branch} is checked out in ${busy[0]}`);
  }

  if (!reasons.length) {
    try {
      openspec(root, ['validate', id, '--strict', '--no-interactive']);
    } catch (e) {
      reasons.push(`openspec validate ${id} --strict failed: ${e.message.split('\n').filter(Boolean).slice(-3).join(' ')}`);
    }
  }
  return reasons;
}

export const worktreePath = (cfg, id) => path.join(cfg.worktreeRoot, id);
