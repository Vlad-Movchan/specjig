// Managed by specjig. Helpers shared by the CI scripts.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { globToRegExp } from '../../.claude/hooks/sdd-lib/patterns.mjs';

export const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

/** True when the module was started directly, not imported by another script. */
export const isMain = (meta) => Boolean(process.argv[1]) && fileURLToPath(meta.url) === realpathSync(process.argv[1]);

/** A log line GitHub turns into an annotation. GitLab has none, so there it is plain text. */
export const annotation = (level, text) => (process.env.GITLAB_CI ? `${level.toUpperCase()}: ${text}` : `::${level}::${text}`);

export function config(cwd = process.cwd()) {
  const f = path.join(cwd, '.sdd', 'harness.json');
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
}

export const matcher = (globs = []) => {
  const res = globs.map(globToRegExp);
  return (p) => res.some((r) => r.test(p));
};

export function changedFiles(base, head = 'HEAD') {
  const out = git('diff', '--name-only', '--diff-filter=ACMRD', `${base}...${head}`);
  return out ? out.split('\n') : [];
}

export function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) {
    const v = String(value);
    const delim = `EOF_${Math.random().toString(36).slice(2)}`;
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${delim}\n${v}\n${delim}\n`);
  }
  console.log(`${name}=${value}`);
}
