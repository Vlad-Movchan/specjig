#!/usr/bin/env node
// Managed by specjig. CI: decides whether a low-risk fix PR from the triage agent may merge.
// Runs from sdd-fix-pr-merge.yml after a workflow finishes on an ai-fix/* branch. It merges only
// when every workflow run, check run and commit status on the PR head has finished green, the
// project's own CI ran (a workflow whose name does not start with "sdd / "), and the fix-PR guard
// passed. `gh pr merge --auto` cannot promise that: on a base branch without required checks it
// merges at once, before CI finishes.
//
// Usage: node .sdd/scripts/fix-pr-merge.mjs
//   env GITHUB_REPOSITORY, HEAD_BRANCH, HEAD_SHA, DEFAULT_BRANCH, GH_TOKEN (read access is enough)
// Outputs: merge=true|false, pr=<number>, base=<base branch>, reason=<text>
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setOutput } from './lib.mjs';

export const GUARD_WORKFLOW = 'sdd / fix PR guard';
const SDD_PREFIX = 'sdd / ';
const REQUIRED_LABELS = ['ai-fix', 'low-risk'];
const GREEN = new Set(['success', 'neutral', 'skipped']);

// Superseded attempts (a run cancelled by a newer push or label event) must not block the merge:
// keep the newest entry per key.
function latestBy(items, key) {
  const out = new Map();
  for (const it of items) {
    const k = key(it);
    if (!out.has(k) || it.id > out.get(k).id) out.set(k, it);
  }
  return [...out.values()];
}

/**
 * Pure merge decision.
 * @returns {{action: 'merge' | 'wait' | 'skip' | 'block', reason: string}}
 *   merge: everything green; wait: something still running (a later workflow_run decides);
 *   skip: not a mergeable fix PR; block: something failed or is missing.
 */
export function decide({ pr, headSha, defaultBranch, runs = [], checkRuns = [], status = null }) {
  if (!pr) return { action: 'skip', reason: 'no open pull request for this branch' };
  if (pr.isCrossRepository) return { action: 'skip', reason: `PR #${pr.number} comes from a fork` };
  const labels = (pr.labels ?? []).map((l) => l.name);
  const missing = REQUIRED_LABELS.filter((l) => !labels.includes(l));
  if (missing.length) return { action: 'skip', reason: `PR #${pr.number} lacks label(s) ${missing.join(', ')}` };
  if (pr.baseRefName === defaultBranch) {
    return { action: 'skip', reason: `PR #${pr.number} targets the default branch ${defaultBranch}; fix PRs merge only into PR branches` };
  }
  if (pr.headRefOid !== headSha) return { action: 'skip', reason: `PR #${pr.number} head moved to ${pr.headRefOid.slice(0, 7)}; a later run decides` };

  const latestRuns = latestBy(runs, (r) => `${r.workflow_id ?? r.name}:${r.event}`);
  // Actions jobs are covered by their workflow runs; other apps (external CI) by their check runs.
  const external = latestBy(
    checkRuns.filter((c) => c.app?.slug !== 'github-actions'),
    (c) => `${c.app?.slug}:${c.name}`,
  );
  const items = [
    ...latestRuns.map((r) => ({ label: `workflow "${r.name}" (${r.event})`, status: r.status, conclusion: r.conclusion })),
    ...external.map((c) => ({ label: `check "${c.name}"`, status: c.status, conclusion: c.conclusion })),
  ];

  const failed = items.filter((i) => i.status === 'completed' && !GREEN.has(i.conclusion));
  if (failed.length) return { action: 'block', reason: `not green: ${failed.map((i) => `${i.label} → ${i.conclusion}`).join('; ')}` };
  if (status?.total_count > 0 && ['failure', 'error'].includes(status.state)) {
    return { action: 'block', reason: `commit status is ${status.state}` };
  }
  const running = items.filter((i) => i.status !== 'completed');
  if (running.length) return { action: 'wait', reason: `still running: ${running.map((i) => i.label).join('; ')}` };
  if (status?.total_count > 0 && status.state !== 'success') return { action: 'wait', reason: `commit status is ${status.state}` };

  const guard = latestRuns.find((r) => r.name === GUARD_WORKFLOW && r.event === 'pull_request');
  if (guard?.conclusion !== 'success') {
    return { action: 'block', reason: `"${GUARD_WORKFLOW}" did not pass on ${headSha.slice(0, 7)}` };
  }
  const ci = latestRuns.filter((r) => !r.name.startsWith(SDD_PREFIX) && r.conclusion === 'success');
  if (!ci.length) {
    return {
      action: 'block',
      reason: `no project CI workflow ran on ${headSha.slice(0, 7)}; CI must run on pull requests into any branch, not only the default one`,
    };
  }
  return { action: 'merge', reason: `all green: ${ci.map((r) => r.name).join(', ')} and ${GUARD_WORKFLOW}` };
}

const gh = (...args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));

function main() {
  const { GITHUB_REPOSITORY: repo, HEAD_BRANCH: branch, HEAD_SHA: headSha, DEFAULT_BRANCH: defaultBranch } = process.env;
  if (!repo || !branch || !headSha || !defaultBranch) throw new Error('GITHUB_REPOSITORY, HEAD_BRANCH, HEAD_SHA and DEFAULT_BRANCH are required');

  const prs = gh('pr', 'list', '--repo', repo, '--head', branch, '--state', 'open',
    '--json', 'number,labels,headRefName,headRefOid,baseRefName,isCrossRepository');
  const pr = prs.find((p) => p.headRefName === branch) ?? null;
  const facts = { pr, headSha, defaultBranch };
  if (pr && !pr.isCrossRepository && pr.headRefOid === headSha) {
    facts.runs = gh('api', `repos/${repo}/actions/runs?head_sha=${headSha}&per_page=100`).workflow_runs;
    facts.checkRuns = gh('api', `repos/${repo}/commits/${headSha}/check-runs?per_page=100`).check_runs;
    facts.status = gh('api', `repos/${repo}/commits/${headSha}/status`);
  }

  const { action, reason } = decide(facts);
  const level = action === 'block' ? 'warning' : 'notice';
  console.log(`::${level}::fix PR merge: ${action}: ${reason}`);
  setOutput('merge', action === 'merge');
  setOutput('pr', pr?.number ?? '');
  setOutput('base', pr?.baseRefName ?? '');
  setOutput('reason', reason);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main();
