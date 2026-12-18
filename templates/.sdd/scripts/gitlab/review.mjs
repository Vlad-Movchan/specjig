#!/usr/bin/env node
// Managed by specjig. GitLab: the agent reviews of a merge request.
//
//   drift     did behavior change without a spec? One comment, updated on later pushes; none when not.
//   spec      code against the scenarios of its OpenSpec change: threads on lines plus a summary.
//   security  the same with .claude/rules/security.md.
//
// Usage: node .sdd/scripts/gitlab/review.mjs <drift|spec|security>   (merge request pipeline)
// Env: CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY; GITLAB_REVIEW_TOKEN (project access token,
//      role Reporter, scope api: CI_JOB_TOKEN cannot comment). Optional: SDD_MODEL, SDD_MAX_TURNS.
import { driftVerdict } from '../drift-check.mjs';
import { git, isMain } from '../lib.mjs';
import { diffPosition, fingerprint, gitlab, headSha, JobError, openThread, parseDiff, postable, prompt, requireEnv, runAgent, runJob, saveInput } from './lib.mjs';

const str = { type: 'string' };
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties) });
const list = (items) => ({ type: 'array', items });
const FINDINGS = list(object({ path: str, line: { type: 'integer', minimum: 1 }, severity: { enum: ['important', 'minor'] }, title: str, body: str }));
const SCHEMA = {
  drift: object({ behavior_changed: { type: 'boolean' }, changes: list(object({ description: str, requirement: str })) }),
  spec: object({ summary: str, scenarios: list(object({ scenario: str, status: { enum: ['covered', 'missing', 'wrong'] }, evidence: str })), findings: FINDINGS }),
  security: object({ summary: str, findings: FINDINGS }),
};
const MAX_TURNS = { drift: 20, spec: 50, security: 50 };
const NAME = { spec: 'Spec review', security: 'Security review' };
const CI_LABELS = () => (process.env.CI_MERGE_REQUEST_LABELS ?? '').split(',').map((l) => l.trim());

/** The MR through the API, checked against this pipeline's commit. Null when a newer push exists. */
async function openMr() {
  const api = gitlab(requireEnv('GITLAB_REVIEW_TOKEN', 'Create a project access token (role Reporter, scope api) and add it as a masked, unprotected CI/CD variable.'));
  const iid = requireEnv('CI_MERGE_REQUEST_IID', 'Run this job in a merge request pipeline.');
  const mr = await api.get(`/merge_requests/${iid}`);
  const { base_sha, start_sha, head_sha } = mr.diff_refs;
  if (head_sha !== headSha()) {
    console.log(`The merge request is at ${head_sha.slice(0, 8)}, this pipeline at ${headSha().slice(0, 8)}: the newer pipeline reviews it.`);
    return null;
  }
  return { api, iid, mr, refs: { base_sha, start_sha, head_sha } };
}

const gitDiff = (refs) => git('-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', refs.base_sha, refs.head_sha);

// --- drift ----------------------------------------------------------------------------------
async function drift() {
  const before = driftVerdict(requireEnv('CI_MERGE_REQUEST_DIFF_BASE_SHA'), headSha(), CI_LABELS());
  console.log(`verdict=${before.verdict}\ndomain files: ${before.domain.length}, delta specs: ${before.deltaSpecs.length}`);
  if (before.verdict !== 'needs-review') return;

  const open = await openMr();
  if (!open) return;
  const { api, iid, mr, refs } = open;
  // Labels in CI variables date from the start of the pipeline; a retried job sees the current ones.
  if (mr.labels.includes('low-risk')) return console.log('verdict=skip:low-risk (label added after the pipeline started)');

  const out = await runAgent({
    name: 'drift', schema: SCHEMA.drift, maxTurns: MAX_TURNS.drift,
    prompt: prompt('drift', { iid, domain_files: before.domain.join('\n'), diff_path: saveInput('mr.diff', parseDiff(gitDiff(refs)).numbered) }),
  });
  const marker = '<!-- sdd:drift -->';
  const earlier = (await api.all(`/merge_requests/${iid}/notes`)).find((n) => n.body.endsWith(marker));
  const drifted = out.behavior_changed && out.changes.length > 0;
  if (!drifted && !earlier) return console.log('No behavior change: nothing to post.');

  const text = drifted
    ? ['⚠️ **Spec drift**: behavior changed and no spec says so.', '',
      ...out.changes.map((c) => `- ${postable(c.description).replace(/\s*\n\s*/g, ' ')} (${postable(c.requirement).replace(/\s*\n\s*/g, ' ')})`), '',
      'Add a change (`/openspec-propose`), or the `low-risk` label if this only restores behavior that is already written down.']
    : ['Spec drift: no behavior change without a spec any more.'];
  const body = [...text, '', `<sub>Checked \`${refs.head_sha.slice(0, 8)}\`. A warning, it does not block the merge.</sub>`, marker].join('\n');
  if (earlier) await api.put(`/merge_requests/${iid}/notes/${earlier.id}`, { body });
  else await api.post(`/merge_requests/${iid}/notes`, { body });
  console.log(`${earlier ? 'Updated' : 'Posted'} the drift comment on !${iid}.`);
}

// --- spec and security ------------------------------------------------------------------------
const markerRe = (kind) => new RegExp(`<!-- sdd:${kind}:([0-9a-f]{16}) -->`);

/** Threads of earlier runs, with the replies, so the agent does not repeat an answered finding. */
function previousThreads(discussions, kind) {
  return discussions.flatMap(({ notes = [] }) => {
    const id = notes[0]?.body.match(markerRe(kind))?.[1];
    if (!id) return [];
    return [{ id, resolved: Boolean(notes[0].resolved), text: notes[0].body.replace(/<sub>[\s\S]*$/, '').trim(), replies: notes.slice(1).filter((n) => !n.system).map((n) => n.body) }];
  });
}

const previousText = (threads) =>
  threads.length
    ? ['Earlier reviews of this merge request raised the threads below. Do not report them again, even reworded. A finding the author rejected stays rejected unless the new code makes it worse.',
      ...threads.map((t) => `\n--- ${t.resolved ? 'resolved' : 'open'} ---\n${t.text.slice(0, 1500)}${t.replies.map((r) => `\nReply: ${r.slice(0, 800)}`).join('')}`)].join('\n')
    : 'This is the first review of this merge request.';

const changeIds = (refs) =>
  [...new Set(git('log', '--format=%(trailers:key=Change-Id,valueonly)', `${refs.base_sha}..${refs.head_sha}`).split('\n').map((s) => s.trim()))].filter((id) => id && id !== 'none');

const cell = (s) => postable(s).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');

async function review(kind) {
  const open = await openMr();
  if (!open) return;
  const { api, iid, mr, refs } = open;
  const diff = gitDiff(refs);
  if (!diff) return console.log('Empty diff: nothing to review.');
  const { files, numbered } = parseDiff(diff);
  const threads = previousThreads(await api.all(`/merge_requests/${iid}/discussions`), kind);

  const out = await runAgent({
    name: kind, schema: SCHEMA[kind], maxTurns: MAX_TURNS[kind],
    prompt: prompt(kind, { iid, title: mr.title, change_ids: changeIds(refs).join(' ') || 'none found', diff_path: saveInput('mr.diff', numbered), previous: previousText(threads) }),
  });

  const known = new Set(threads.map((t) => t.id));
  let [posted, onDiff] = [0, 0];
  for (const raw of out.findings) {
    const f = { ...raw, path: raw.path.replace(/^\.\//, '') };
    const id = fingerprint(f);
    if (known.has(id)) continue;
    known.add(id);
    const position = diffPosition(files, refs, f);
    const where = position ? '' : `\`${cell(f.path)}:${f.line}\`\n\n`;
    const body = `**${f.severity === 'important' ? 'Important' : 'Minor'}: ${cell(f.title)}**\n\n${where}${postable(f.body)}\n\n<sub>${NAME[kind]} of \`${refs.head_sha.slice(0, 8)}\`. Reply with accept or reject and why, then resolve the thread.</sub>\n<!-- sdd:${kind}:${id} -->`;
    if (await openThread(api, iid, body, position)) onDiff++;
    posted++;
  }

  const summary = [`**${NAME[kind]}** of \`${refs.head_sha.slice(0, 8)}\`: ${posted} new finding(s), ${out.findings.length - posted} raised earlier.`, '', postable(out.summary)];
  if (out.scenarios?.length) summary.push('', '| Scenario | Status | Evidence |', '|---|---|---|', ...out.scenarios.map((s) => `| ${cell(s.scenario)} | ${s.status} | ${cell(s.evidence)} |`));
  await api.post(`/merge_requests/${iid}/notes`, { body: summary.join('\n') });
  console.log(`Posted ${posted} thread(s), ${onDiff} on the diff, and a summary to !${iid}.`);
}

if (isMain(import.meta)) {
  const kind = process.argv[2];
  await runJob(() => {
    if (!SCHEMA[kind]) throw new JobError('usage: review.mjs <drift|spec|security>');
    return kind === 'drift' ? drift() : review(kind);
  });
}
