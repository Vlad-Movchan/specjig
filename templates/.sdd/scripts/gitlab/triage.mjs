#!/usr/bin/env node
// Managed by specjig. GitLab: classifies why a merge request pipeline failed. For lint, format and
// type errors the agent edits the checkout, and this script commits the edit to a new branch and
// opens a fix MR into the MR's branch. A dependency fix MR has no `low-risk` label, so a person
// merges it. Anything else gets a comment.
//
// The agent has no shell and no token; it cannot run the failing command. The fix MR's own pipeline
// shows whether the fix works.
//
// Usage: node .sdd/scripts/gitlab/triage.mjs   (last stage of a failed merge request pipeline)
// Env: CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY; GITLAB_FIX_TOKEN (project access token, role
//      Developer, scope api).
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { guard } from '../fix-pr-guard.mjs';
import { git, isMain } from '../lib.mjs';
import { gitlab, headSha, JobError, postable, prompt, redact, requireEnv, runAgent, runJob, saveInput, WORK_DIR } from './lib.mjs';

const str = { type: 'string' };
const CLASSES = ['lint', 'format', 'types', 'dependencies', 'test-failure', 'flaky', 'infrastructure', 'spec-mismatch', 'other'];
const FIXABLE = ['lint', 'format', 'types', 'dependencies'];
const SCHEMA = {
  type: 'object',
  properties: { classification: { enum: CLASSES }, root_cause: str, evidence: str, command: str, next_step: str },
  required: ['classification', 'root_cause', 'evidence', 'command', 'next_step'],
};
const LOG_TAIL = 30_000;

/** Files that differ from the commit: path → {state, content in base64, or null when deleted}. */
function dirtyFiles() {
  const status = execFileSync('git', ['status', '--porcelain=v1', '--no-renames', '--untracked-files=all', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = new Map();
  for (const entry of status.split('\0').filter(Boolean)) {
    const [state, file] = [entry.slice(0, 2), entry.slice(3)];
    if (file.startsWith(`${WORK_DIR}/`)) continue;
    if (existsSync(file) && !lstatSync(file).isFile()) throw new JobError(`${file} is not a regular file`);
    out.set(file, { state, content: existsSync(file) ? readFileSync(file).toString('base64') : null });
  }
  return out;
}

/** What the agent changed, as actions for the Commits API. Files that were dirty before it ran do not count. */
function editActions(before) {
  return [...dirtyFiles()]
    .filter(([file, { content }]) => !before.has(file) || before.get(file).content !== content)
    .map(([file, { state, content }]) =>
      content === null
        ? { action: 'delete', file_path: file }
        : { action: state === '??' ? 'create' : 'update', file_path: file, encoding: 'base64', content });
}

const fence = (text) => {
  const clean = redact(text).trim();
  const ticks = '`'.repeat(Math.max(3, ...[...clean.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${ticks}\n${clean}\n${ticks}`;
};

async function main() {
  const api = gitlab(requireEnv('GITLAB_FIX_TOKEN', 'Create a project access token (role Developer, scope api) and add it as a masked, unprotected CI/CD variable.'));
  const iid = requireEnv('CI_MERGE_REQUEST_IID', 'Run this job in a merge request pipeline.');
  const pipeline = requireEnv('CI_PIPELINE_ID');
  const head = headSha();
  const mr = await api.get(`/merge_requests/${iid}`);
  if (mr.sha !== head) return console.log(`The merge request has a newer commit (${mr.sha.slice(0, 8)}); its pipeline decides.`);
  // A merged results pipeline checks out a temporary merge commit; fix the branch itself.
  if (git('rev-parse', 'HEAD') !== head) git('checkout', '--quiet', '--detach', head);

  const failed = (await api.all(`/pipelines/${pipeline}/jobs?scope[]=failed`)).filter((j) => !j.allow_failure);
  if (!failed.length) return console.log('No failed job that blocks the pipeline.');
  const logs = [];
  for (const j of failed) {
    const log = (await api.text(`/jobs/${j.id}/trace`)).replace(/\x1b\[[0-9;]*[A-Za-z]|section_(start|end):\d+:\S+\r?/g, '').replace(/^.*\r(?!\n)/gm, '');
    logs.push(`- \`${saveInput(`logs/${j.id}.log`, redact(log.slice(-LOG_TAIL)))}\`: job "${j.name}"`);
  }

  const before = dirtyFiles();
  const out = await runAgent({ name: 'triage', edit: true, schema: SCHEMA, maxTurns: 40, prompt: prompt('triage', { iid, logs: logs.join('\n') }) });
  const report = [
    `**CI triage** of \`${head.slice(0, 8)}\`: ${out.classification}`, '', postable(out.root_cause), '', fence(out.evidence), '',
    `Failing command: \`${redact(out.command).replace(/[`\r\n]/g, ' ')}\``,
  ];
  const comment = (...more) => api.post(`/merge_requests/${iid}/notes`, { body: [...report, '', ...more].join('\n') });

  const actions = editActions(before);
  const files = actions.map((a) => a.file_path);
  const { frozen, dependencies } = guard(files);
  if (!FIXABLE.includes(out.classification) || !actions.length) {
    await comment(`Next step: ${postable(out.next_step)}`);
    return console.log(`${out.classification}: commented, no fix.`);
  }
  if (frozen.length) {
    await comment(`The agent's fix was thrown away: it changed ${frozen.map((f) => `\`${f}\``).join(', ')}. Tests, specs, agent and CI files are for a person to change.`);
    return console.log(`Fix thrown away, it touches: ${frozen.join(', ')}`);
  }
  if (mr.source_project_id !== mr.target_project_id) {
    await comment('The agent has a fix, but this merge request comes from a fork and the job cannot push there.', '', fence(git('diff').slice(0, 5000)));
    return console.log('Fork merge request: commented the fix.');
  }
  const open = (await api.all('/merge_requests?state=opened&labels=ai-fix')).find((m) => m.source_branch.startsWith(`ai-fix/mr-${iid}-`));
  if (open) return console.log(`Fix MR !${open.iid} is still open; not opening a second one.`);

  const branch = `ai-fix/mr-${iid}-${pipeline}`;
  const type = out.classification === 'dependencies' ? 'chore(deps)' : 'fix';
  const title = `${type}: ${out.classification} errors in !${iid}`;
  await api.post('/repository/commits', { branch, start_sha: head, commit_message: `${title}\n\nChange-Id: none`, actions });
  const lowRisk = !dependencies.length && out.classification !== 'dependencies';
  const fix = await api.post('/merge_requests', {
    source_branch: branch, target_branch: mr.source_branch, target_project_id: mr.target_project_id, title,
    labels: lowRisk ? 'ai-fix,low-risk' : 'ai-fix', remove_source_branch: true, squash: true,
    description: [...report, '', `Change: ${postable(out.next_step)}`, '',
      lowRisk ? 'Merges by itself when its pipeline is green (sdd:fix-mr-merge).' : 'Changes dependencies: a person reviews and merges it. The fix MR guard is expected to be red.'].join('\n'),
  });
  await comment(`Fix: !${fix.iid}`);
  console.log(`Opened fix MR !${fix.iid} (${files.join(', ')}).`);
}

if (isMain(import.meta)) await runJob(main);
