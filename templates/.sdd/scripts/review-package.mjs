#!/usr/bin/env node
// Managed by specjig. Writes everything a read-only reviewer needs into one file: commits, changed
// files and the diff since the merge base with <base>, including uncommitted and untracked work.
// Reviewer agents have no shell, so this file is their only view of the change.
// Secret-bearing files are left out and secret-looking strings are masked: the file is read by
// agents, and the secrets hook cannot see what a diff contains.
//
// Usage: node .sdd/scripts/review-package.mjs <base> [--name review]   → .sdd/review/<name>.md
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findSecrets, mask, protectedPath } from '../../.claude/hooks/sdd-lib/patterns.mjs';
import { git } from './lib.mjs';

const fail = (msg) => {
  console.error(`review-package: ${msg}`);
  process.exit(1);
};

const args = process.argv.slice(2);
const at = args.indexOf('--name');
const name = at === -1 ? 'review' : args.splice(at, 2)[1];
const base = args[0];
if (!base || base.startsWith('-')) fail('usage: review-package.mjs <base> [--name review]');
if (!/^[\w-]+$/.test(name ?? '')) fail('--name takes letters, digits, "-" and "_"');

process.chdir(git('rev-parse', '--show-toplevel'));
let from;
try {
  from = git('merge-base', base, 'HEAD');
} catch {
  fail(`"${base}" is not a commit that shares history with HEAD`);
}

const list = (...a) => git(...a).split('\0').filter(Boolean);
const OUT = '.sdd/review/';
// --no-renames: a renamed secret file must be recognised by both of its paths.
const tracked = list('diff', '--name-only', '--no-renames', '-z', from);
const untracked = list('ls-files', '--others', '--exclude-standard', '-z').filter((f) => !f.startsWith(OUT));
const isSecret = (f) => Boolean(protectedPath(f));
const omitted = [...tracked, ...untracked].filter(isSecret);
const shown = tracked.filter((f) => !isSecret(f));
const added = untracked.filter((f) => !isSecret(f));
if (!shown.length && !added.length) fail(`no reviewable changes since ${from.slice(0, 12)}`);

const FLAGS = ['--no-color', '--no-ext-diff', '--no-renames'];
const parts = [];
if (shown.length) parts.push(git('--literal-pathspecs', 'diff', ...FLAGS, '-U10', from, '--', ...shown));
for (const f of added) {
  // --no-index exits 1 when the files differ, which they always do here.
  const r = spawnSync('git', ['diff', ...FLAGS, '--no-index', '--', '/dev/null', f], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status > 1) fail(r.stderr);
  parts.push(r.stdout.trim());
}

const body = [
  `# Review package: ${name}`,
  '',
  `Base: ${from}`,
  `Head: ${git('rev-parse', 'HEAD')}${git('status', '--porcelain') ? ' plus uncommitted work' : ''}`,
  '',
  '## Commits',
  '',
  git('log', '--format=%h %s [Change-Id: %(trailers:key=Change-Id,valueonly,separator=%x2C)]', `${from}..HEAD`) || '(none)',
  '',
  '## Files',
  '',
  ...shown.map((f) => `- ${f}`),
  ...added.map((f) => `- ${f} (untracked)`),
  ...(omitted.length ? ['', '## Left out: secret-bearing files', '', ...omitted.map((f) => `- ${f}`)] : []),
  '',
  '## Diff',
  '',
  ...parts,
  '',
].join('\n');

let text = body;
const secrets = new Set(findSecrets(body).map((s) => s.match));
for (const s of secrets) text = text.replaceAll(s, () => `[masked: ${mask(s)}]`);

mkdirSync(OUT, { recursive: true });
const file = path.join(OUT, `${name}.md`);
writeFileSync(file, text);
console.log(`${file}: ${shown.length + added.length} file(s), ${text.split('\n').length} lines`);
if (omitted.length) console.log(`left out (secret-bearing): ${omitted.join(', ')}`);
if (secrets.size) console.log(`masked ${secrets.size} secret-looking value(s): check whether a secret was committed`);
