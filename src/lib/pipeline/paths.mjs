// What a pipeline agent may change, shared by the guard hook (before a tool call) and the
// orchestrator's post-stage check (after the stage, on the real diff).
import path from 'node:path';

const HARNESS = ['.claude/', '.sdd/', '.githooks/', '.github/', '.gitlab/'];
const HARNESS_FILES = ['.gitlab-ci.yml'];
const INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md', '.mcp.json'];

/** Reason `rel` (repository-relative, forward slashes) is off limits for change `id`, or null. */
export function forbiddenPath(rel, id) {
  const p = rel.replace(/^\.\//, '');
  if (p === '.git' || p.startsWith('.git/')) return 'git internals are off limits.';
  if (p === 'openspec' || p.startsWith('openspec/')) {
    if (p === `openspec/changes/${id}/tasks.md`) return null;
    return 'the approved spec is frozen in the pipeline; only task checkboxes in tasks.md may change. If the spec is wrong, return status "blocked" with the question.';
  }
  if (HARNESS_FILES.includes(p) || HARNESS.some((h) => p === h.slice(0, -1) || p.startsWith(h))) return 'harness, hooks and CI files are off limits for pipeline agents.';
  if (INSTRUCTIONS.includes(p)) return 'agent instructions and MCP config are off limits for pipeline agents.';
  return null;
}

const WRITERS = new Set(['rm', 'rmdir', 'unlink', 'mv', 'touch', 'mkdir', 'truncate', 'tee', 'ln', 'chmod', 'chown', 'install']);
const unquote = (w) => w.replace(/^(["'])(.*)\1$/, '$2');

/**
 * Absolute paths a shell command may write, best effort: redirection targets (not 2>&1 or
 * /dev/null) and the operands of file-changing commands. Paths only read (cat, grep, ls…) are not
 * returned. `cd` inside the command moves the base for later relative paths.
 */
export function writeTargets(cmd, cwd) {
  const out = [];
  let base = cwd;
  const add = (w) => {
    const p = unquote(w);
    if (!p || p.startsWith('&') || /^\/dev\/(null|stdout|stderr|tty)$/.test(p)) return;
    out.push(path.resolve(base, p));
  };
  for (const seg of cmd.split(/&&|\|\||[;|\n]/)) {
    for (const m of seg.matchAll(/(?:\d|&)?>>?(?!&)\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g)) add(m[1]);
    const words = (seg.replace(/(?:\d|&)?>>?\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g, ' ').match(/"[^"]*"|'[^']*'|\S+/g) ?? []).filter(
      (w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w),
    );
    while (['sudo', 'env', 'command', 'xargs', 'nohup'].includes(words[0])) words.shift();
    const [cmd0, ...rest] = words;
    const operands = rest.filter((w) => !w.startsWith('-'));
    if (cmd0 === 'cd') {
      if (operands[0]) base = path.resolve(base, unquote(operands[0]).replace(/^~(?=\/|$)/, process.env.HOME ?? '~'));
    } else if (WRITERS.has(cmd0)) operands.forEach(add);
    else if (cmd0 === 'cp' && operands.length) add(operands[operands.length - 1]);
    else if ((cmd0 === 'sed' || cmd0 === 'perl') && rest.some((w) => /^-[a-zA-Z]*i/.test(w))) operands.forEach(add);
    else if (cmd0 === 'git' && /^(restore|rm|mv|clean|checkout)$/.test(operands[0] ?? '')) operands.slice(1).forEach(add);
  }
  return out;
}
