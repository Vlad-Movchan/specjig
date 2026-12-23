#!/usr/bin/env node
// Managed by specjig. GitLab: merges low-risk fix MRs of the triage agent into the branches they fix.
// Runs from a pipeline schedule on the default branch, never in a merge request pipeline: a merge
// request can change its own CI files, so a job there could misuse the merge token.
//
// It merges only when the whole pipeline on the MR's head commit is green, at least one of the
// project's own jobs ran in it, the guard job passed, and the guard passes again here with the
// default branch's copy of the script and .sdd/harness.json.
//
// Usage: node .sdd/scripts/gitlab/fix-mr-merge.mjs
// Env: GITLAB_MERGE_TOKEN (project access token, role Developer, scope api; a PROTECTED variable).
import { guard } from '../fix-pr-guard.mjs';
import { changedFiles, git, isMain } from '../lib.mjs';
import { gitlab, JobError, redact, requireEnv, runJob } from './lib.mjs';

export const GUARD_JOB = 'sdd:fix-mr-guard';
const LABELS = ['ai-fix', 'low-risk'];
const RUNNING = ['created', 'waiting_for_resource', 'preparing', 'waiting_for_callback', 'pending', 'running', 'scheduled'];

/**
 * Pure merge decision.
 * @returns {{action: 'merge' | 'wait' | 'skip' | 'block', reason: string}}
 *   wait: a later scheduled run decides; skip: not a mergeable fix MR; block: something is red or missing.
 */
export function decide({ mr, defaultBranch, targetProtected, pipeline, pipelineParents = [], jobs = [] }) {
  if (mr.source_project_id !== mr.target_project_id) return { action: 'skip', reason: 'comes from a fork' };
  if (!mr.source_branch.startsWith('ai-fix/')) return { action: 'skip', reason: `branch ${mr.source_branch} is not an ai-fix/ branch` };
  const missing = LABELS.filter((l) => !mr.labels.includes(l));
  if (missing.length) return { action: 'skip', reason: `lacks label(s) ${missing.join(', ')}` };
  if (mr.draft) return { action: 'skip', reason: 'is a draft' };
  if (mr.target_branch === defaultBranch || targetProtected) {
    return { action: 'skip', reason: `targets the ${mr.target_branch === defaultBranch ? 'default' : 'protected'} branch ${mr.target_branch}; fix MRs merge only into MR branches` };
  }
  if (!pipeline) return { action: 'block', reason: 'has no pipeline; merge request pipelines must run for any target branch' };
  // A merged results pipeline runs on a temporary merge commit whose parent is the MR's head.
  if (pipeline.sha !== mr.sha && !pipelineParents.includes(mr.sha)) return { action: 'wait', reason: `no pipeline yet for ${mr.sha.slice(0, 8)}` };
  if (RUNNING.includes(pipeline.status)) return { action: 'wait', reason: `pipeline is ${pipeline.status}` };
  if (pipeline.status !== 'success') return { action: 'block', reason: `pipeline is ${pipeline.status}` };
  if (!jobs.some((j) => j.name === GUARD_JOB && j.status === 'success')) return { action: 'block', reason: `${GUARD_JOB} did not pass` };
  const own = jobs.filter((j) => !j.name.startsWith('sdd:') && j.status === 'success' && !j.allow_failure);
  if (!own.length) return { action: 'block', reason: "none of the project's own jobs ran" };
  return { action: 'merge', reason: `green: ${own.map((j) => j.name).join(', ')} and ${GUARD_JOB}` };
}

async function consider(api, iid, defaultBranch) {
  const mr = await api.get(`/merge_requests/${iid}`);
  const pipeline = mr.head_pipeline;
  const facts = { mr, defaultBranch, pipeline };
  const target = await api.get(`/repository/branches/${encodeURIComponent(mr.target_branch)}`);
  facts.targetProtected = target.protected;
  if (pipeline && mr.source_project_id === mr.target_project_id) {
    facts.jobs = await api.all(`/pipelines/${pipeline.id}/jobs`);
    if (pipeline.sha !== mr.sha) facts.pipelineParents = (await api.get(`/repository/commits/${pipeline.sha}`)).parent_ids;
  }
  const decision = decide(facts);
  if (decision.action !== 'merge') return decision;

  const [base, head] = ['refs/sdd/base', 'refs/sdd/head'];
  git('fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${mr.target_branch}:${base}`, `+refs/merge-requests/${iid}/head:${head}`);
  if (git('rev-parse', head) !== mr.sha) return { action: 'wait', reason: 'the branch moved' };
  const { frozen, dependencies } = guard(changedFiles(base, head));
  if (frozen.length || dependencies.length) return { action: 'block', reason: `the default branch's guard forbids ${[...frozen, ...dependencies].join(', ')}` };

  await api.put(`/merge_requests/${iid}/merge`, {
    sha: mr.sha, squash: true, squash_commit_message: `${mr.title}\n\nChange-Id: none`, should_remove_source_branch: true,
  });
  return decision;
}

async function main() {
  const defaultBranch = requireEnv('CI_DEFAULT_BRANCH');
  if (process.env.CI_COMMIT_BRANCH !== defaultBranch || process.env.CI_MERGE_REQUEST_IID) throw new JobError('This job runs only in a pipeline of the default branch.');
  const api = gitlab(requireEnv('GITLAB_MERGE_TOKEN', 'Create a project access token (role Developer, scope api) and add it as a masked, PROTECTED CI/CD variable.'));
  const mrs = await api.all(`/merge_requests?state=opened&labels=${LABELS.join(',')}`);
  if (!mrs.length) return console.log('No open low-risk fix MRs.');
  for (const { iid } of mrs) {
    try {
      const { action, reason } = await consider(api, iid, defaultBranch);
      console.log(`!${iid}: ${action}: ${reason}`);
    } catch (e) {
      console.error(`ERROR: !${iid}: ${redact(e.message)}`);
      process.exitCode = 1;
    }
  }
}

if (isMain(import.meta)) await runJob(main);
