// Reads an OpenSpec change folder into the facts the pipeline schedules and checks against.
// Everything except readChange() is a pure function over file contents.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
export const ARTIFACTS = ['proposal.md', 'impact.md', 'tests.md', 'design.md', 'tasks.md'];

export const stripComments = (md) => md.replace(/<!--[\s\S]*?-->/g, '');

/** Text under `## <heading>` up to the next `## ` heading (case-insensitive), or null. */
export function section(md, heading) {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^##\\s+${heading}\\s*$`, 'i').test(l.trim()));
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  return lines.slice(start + 1, end === -1 ? undefined : end).join('\n');
}

/** `Level: low|high` under `## Risk`. Anything unclear counts as high, like the schema says. */
export function parseRisk(proposal) {
  const text = stripComments(section(proposal, 'Risk') ?? '');
  const m = text.match(/Level:\s*\**\s*(low|high)\b/i);
  return m ? m[1].toLowerCase() : 'high';
}

/** The `## Open questions` text without template comments, trimmed. */
export function parseOpenQuestions(proposal) {
  return stripComments(section(proposal, 'Open questions') ?? '').trim();
}

/** Resolved means the section says "None" and nothing else. An empty section is not filled in. */
export const questionsResolved = (text) => /^([-*]\s*)?none\.?$/i.test(text.trim());

const GROUP_RE = /^##\s+(?:\d+\.\s*)?(?:\[([a-z0-9_-]+)\]\s*)?(.*)$/i;
const TASK_RE = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/;

/** tasks.md → [{layer, title, tasks: [{text, done}]}]; tasks before the first group get layer null. */
export function parseTaskGroups(tasksMd) {
  const groups = [];
  let current = null;
  for (const line of stripComments(tasksMd).split('\n')) {
    const g = line.match(GROUP_RE);
    if (g && !line.startsWith('###')) {
      current = { layer: g[1]?.toLowerCase() ?? null, title: g[2].trim(), tasks: [] };
      groups.push(current);
      continue;
    }
    const t = line.match(TASK_RE);
    if (!t) continue;
    if (!current) {
      current = { layer: null, title: '(no group)', tasks: [] };
      groups.push(current);
    }
    current.tasks.push({ text: t[2].trim(), done: t[1] !== ' ' });
  }
  return groups.filter((g) => g.tasks.length);
}

/** Layers that still have open tasks, in the order tasks.md lists them. */
export function pendingLayers(groups) {
  const out = [];
  for (const g of groups) if (g.layer && g.tasks.some((t) => !t.done) && !out.includes(g.layer)) out.push(g.layer);
  return out;
}

export const layerDone = (groups, layer) => groups.filter((g) => g.layer === layer).every((g) => g.tasks.every((t) => t.done));

/** True when `after` differs from `before` only in task checkboxes. */
export function checkboxOnlyDiff(before, after) {
  const norm = (md) => md.replace(/\r\n/g, '\n').replace(/^(\s*[-*]\s+)\[[ xX]\]/gm, '$1[ ]');
  return norm(before) === norm(after);
}

/**
 * Paths named in the impact.md Layers table (second column): backticked tokens or tokens with a
 * slash, cut at the first glob character. null when the table names none (e.g. "Not needed").
 */
export function parseImpactPaths(impact) {
  const table = stripComments(section(impact, 'Layers') ?? '');
  const paths = new Set();
  for (const line of table.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 2 || /^:?-+:?$/.test(cells[1]) || /^modules/i.test(cells[1])) continue;
    const ticked = [...cells[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const tokens = ticked.length ? ticked : cells[1].split(/[\s,;]+/).filter((t) => t.includes('/'));
    for (const token of tokens) {
      const p = normalizePath(token.split(/[*?[{]/)[0]);
      if (p !== null) paths.add(p);
    }
  }
  return paths.size ? [...paths] : null;
}

/** `./src/a/` → `src/a`; returns '' for the repository root and null for non-paths. */
export function normalizePath(p) {
  const s = p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (/\s/.test(s) || s.startsWith('/') || s.startsWith('..')) return null;
  return s;
}

/** Capability paths with a delta spec under the change's specs/ folder. */
export function capabilities(changeDir) {
  const root = path.join(changeDir, 'specs');
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'spec.md') out.push(path.relative(root, dir).split(path.sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}

/** Everything the pipeline needs to know about openspec/changes/<id> in `root`. */
export function readChange(root, id) {
  const dir = path.join(root, 'openspec', 'changes', id);
  const read = (f) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), 'utf8') : null);
  const meta = read('.openspec.yaml') ?? '';
  const proposal = read('proposal.md') ?? '';
  const tasks = read('tasks.md') ?? '';
  const impact = read('impact.md');
  const groups = parseTaskGroups(tasks);
  return {
    id,
    dir,
    exists: existsSync(dir),
    schema: meta.match(/^schema:\s*([\w-]+)/m)?.[1] ?? null,
    skipSpecs: /^skip_specs:\s*true\s*$/m.test(meta),
    present: Object.fromEntries([...ARTIFACTS, 'challenge.md'].map((f) => [f, read(f) !== null])),
    risk: parseRisk(proposal),
    openQuestions: parseOpenQuestions(proposal),
    groups,
    layers: pendingLayers(groups),
    capabilities: capabilities(dir),
    impactPaths: impact === null ? null : parseImpactPaths(impact),
  };
}
