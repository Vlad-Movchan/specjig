// The PR is assembled by the orchestrator from the change's files (the change-pr skill's format),
// not by an agent: deterministic, and it costs no subscription usage.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { section, stripComments } from './change.mjs';

export const ghBin = () => process.env.SPECJIG_GH_BIN || 'gh';

const firstSentences = (text, n = 3) =>
  (stripComments(text ?? '').replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+(\s|$)/g) ?? [stripComments(text ?? '').trim()]).slice(0, n).join('').trim();

/** Requirement headers per delta section of a capability's spec.md. */
export function specSummary(specMd) {
  const out = [];
  let op = null;
  for (const line of specMd.split('\n')) {
    const h = line.match(/^##\s+(ADDED|MODIFIED|REMOVED|RENAMED)\s+Requirements/i);
    if (h) op = h[1].toUpperCase();
    const r = line.match(/^###\s+Requirement:\s*(.+)$/);
    if (r && op) out.push(`${op} ${r[1].trim()}`);
  }
  return out;
}

/**
 * {title, body, labels} for a change. `read(rel)` returns a file of the change folder or null;
 * `minor` are the non-blocking findings of the last review.
 */
export function prContent({ change, read, minor = [], steps = [] }) {
  const id = change.id;
  const dir = `openspec/changes/${id}`;
  const proposal = read('proposal.md') ?? '';
  const type = /^fix-/.test(id) ? 'fix' : 'feat';
  const scope = change.capabilities[0]?.split('/').pop() ?? id;
  const title = `${type}(${scope}): ${id.replace(/^(feat|fix)-/, '').replace(/-/g, ' ')}`;
  const why = firstSentences(section(proposal, 'Why'));
  const ticket = stripComments(section(proposal, 'Ticket') ?? '').trim().split('\n')[0];
  const layers = [...new Set(change.groups.map((g) => g.layer).filter(Boolean))].join(', ') || 'all';

  const specs = change.capabilities.map((cap) => {
    const reqs = specSummary(read(`specs/${cap}/spec.md`) ?? '');
    return `- [\`${cap}\`](${dir}/specs/${cap}/spec.md)${reqs.length ? `: ${reqs.join('; ')}` : ''}`;
  });
  const design = [`[design.md](${dir}/design.md)`];
  if (change.present['challenge.md']) design.push(`[challenge.md](${dir}/challenge.md)`);

  const body = [
    '## Change',
    `[\`${id}\`](${dir}/proposal.md) · Risk: ${change.risk} · Layer: ${layers}${ticket && !/^none\.?$/i.test(ticket) ? ` · Ticket: ${ticket}` : ''}`,
    '',
    why || '_See proposal.md._',
    '',
    '## Specs',
    specs.length ? specs.join('\n') : '_No spec deltas (`skip_specs`)._',
    '',
    '## Tests',
    `Scenario → test mapping: [tests.md](${dir}/tests.md)`,
    '',
    '## Design',
    design.join(' · '),
    '',
    '## Pipeline',
    `Implemented by \`specjig pipeline\` without human input: ${steps.join(' → ')}.`,
    minor.length ? `\nNon-blocking review findings left for the human reviewer:\n${minor.map((f) => `- ${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\` ` : ''}(${f.axis}) ${f.message}`).join('\n')}` : 'The last review found nothing to report.',
    '',
    '## Checklist',
    '- [x] `openspec validate --strict` green (checked before the run)',
    `- [x] Every commit has \`Change-Id: ${id}\` (checked before push)`,
    '- [ ] No PII/PHI or secrets in code, tests, logs, fixtures',
    '- [ ] Reviewed by a human',
  ].join('\n');
  return { title, body, labels: change.risk === 'low' ? ['low-risk'] : [] };
}

export const changeReader = (wt, id) => (rel) => {
  try {
    return readFileSync(path.join(wt, 'openspec', 'changes', id, rel), 'utf8');
  } catch {
    return null;
  }
};

function gh(args, { cwd, input }) {
  const r = spawnSync(ghBin(), args, { cwd, input, encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') throw new Error('gh not found: install the GitHub CLI to use --pr');
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** Pushes the branch with the user's own credentials and opens a draft PR, unless one exists. */
export function openPr({ wt, branch, prBase, content, git }) {
  git(wt, ['push', '-u', 'origin', `${branch}:${branch}`]);
  const existing = gh(['pr', 'view', branch, '--json', 'url', '--jq', '.url'], { cwd: wt });
  if (existing.ok && existing.out) return existing.out;
  const args = ['pr', 'create', '--draft', '--head', branch, '--base', prBase, '--title', content.title, '--body-file', '-'];
  for (const l of content.labels) args.push('--label', l);
  const created = gh(args, { cwd: wt, input: content.body });
  if (!created.ok) throw new Error(`gh pr create failed: ${created.err || created.out}`);
  return created.out.split('\n').pop();
}
