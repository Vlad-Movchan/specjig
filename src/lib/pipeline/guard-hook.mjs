#!/usr/bin/env node
// PreToolUse guard for pipeline agents (SDD_MODE=pipeline). Registered by the orchestrator through
// `claude --settings`, so it runs from the specjig package, outside the worktree the agent edits.
// It is early feedback only: shell commands are matched heuristically, and the orchestrator
// re-checks the branch and its diff after every stage (git.mjs guardDiff), which is what counts.
// Fails closed: any error blocks the tool call.
import path from 'node:path';
import os from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { block, readHookInput } from '../../../templates/.claude/hooks/sdd-lib/io.mjs';
import { parseChangeId } from '../../../templates/.claude/hooks/sdd-lib/change-id.mjs';
import { forbiddenPath, writeTargets } from './paths.mjs';

if (process.env.SDD_MODE !== 'pipeline') process.exit(0);

try {
  await guard();
} catch (e) {
  block(`pipeline guard error (${e.message}); failing closed.`);
}
process.exit(0);

async function guard() {
  const id = process.env.SDD_CHANGE_ID;
  const root = process.env.SDD_WORKTREE;
  const stage = process.env.SDD_STAGE ?? '';
  if (!id || !root) block('pipeline mode without SDD_CHANGE_ID / SDD_WORKTREE: refusing every tool call.');

  const input = await readHookInput();
  const t = input.tool_input ?? {};
  const cwd = input.cwd || root;
  const readOnly = stage.startsWith('review');
  const inside = (abs) => {
    const rel = path.relative(root, abs);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) ? rel.split(path.sep).join('/') : null;
  };
  const tmp = (abs) => [os.tmpdir(), '/tmp', '/private/tmp'].some((d) => abs === d || abs.startsWith(d + path.sep));
  // The main checkout and the other changes' worktrees, wherever they live.
  const otherCheckout = (abs) => [process.env.SDD_REPO_ROOT, process.env.SDD_WORKTREE_ROOT].some((d) => d && within(abs, d));

  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(input.tool_name ?? '')) {
    if (readOnly) block('the review stage is read-only: report findings instead of editing.');
    for (const p of [t.file_path, t.notebook_path].filter(Boolean)) {
      const abs = path.resolve(cwd, p);
      const rel = inside(abs);
      if (rel === null) {
        if (otherCheckout(abs) || !tmp(abs)) block(`"${p}" is outside this change's worktree (${root}).`);
        continue;
      }
      const why = forbiddenPath(rel, id);
      if (why) block(`"${rel}": ${why}`);
    }
    return;
  }

  if (input.tool_name !== 'Bash') return;
  const cmd = String(t.command ?? '');
  const rules = [
    [git('push'), 'pushing is done by the orchestrator after its checks.'],
    [/(^|[;&|(`])\s*(gh|glab)\s/, 'the gh and glab CLIs are not available to pipeline agents.'],
    [/(^|[;&|(`])\s*(npx\s+)?claude(\s|$)/, 'pipeline agents may not start other Claude sessions.'],
    [git('switch'), 'stay on this change\'s branch.'],
    [new RegExp(`${git('checkout').source}(?![^;&|\\n]*\\s--(\\s|$))`), 'stay on this change\'s branch; use "git checkout -- <file>" or "git restore" for files.'],
    [new RegExp(`${git('reset').source}[^;&|\\n]*--hard`), 'git reset --hard can drop committed work; fix forward with a new commit.'],
    [git('(rebase|merge|worktree|update-ref|filter-branch|filter-repo|config|remote|tag|stash)'), 'this git command is not allowed in the pipeline.'],
    [new RegExp(`${git('branch').source}\\s+(-\\S*[dDmMcCf]|--(delete|move|copy|force))`), 'branches are managed by the orchestrator.'],
    [/\bopenspec\s+archive\b/, 'archive happens after the PR is merged, by a human.'],
  ];
  for (const [re, why] of rules) if (re.test(cmd)) block(why);
  if (readOnly && git('(add|commit|restore|rm|mv|clean)').test(cmd)) block('the review stage is read-only.');

  if (git('commit').test(cmd)) checkCommit(cmd, id, cwd);

  // Shell writes into frozen paths, other worktrees or the main checkout. Reads are fine.
  for (const abs of writeTargets(cmd, cwd)) {
    const rel = inside(abs);
    if (rel !== null) {
      const why = forbiddenPath(rel, id);
      if (why) block(`"${rel}": ${why}`);
    } else if (otherCheckout(abs)) {
      block(`"${abs}" is outside this change's worktree.`);
    }
  }
}

/** `git [global options] <sub>`, e.g. `git -C dir -c k=v push`. */
function git(sub) {
  return new RegExp(`\\bgit(\\s+-[cC]\\s+\\S+|\\s+--[\\w-]+(=\\S+)?)*\\s+${sub}\\b`);
}

function within(abs, dir) {
  const rel = path.relative(dir, abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function checkCommit(cmd, id, cwd) {
  if (/(^|\s)(--no-verify|-n)(\s|$)/.test(cmd) || /\s-[a-zA-Z]*n[a-zA-Z]*\s/.test(cmd.replace(/-m\s+("[^"]*"|'[^']*')/g, ''))) {
    block('commit hooks may not be skipped (--no-verify).');
  }
  let found = null;
  const inline = cmd.match(/Change-Id[:=]\s*([a-z0-9][a-z0-9-]*)/i);
  if (inline) found = inline[1].toLowerCase();
  const fileArg = cmd.match(/(?:-F|--file)[=\s]+("[^"]+"|'[^']+'|\S+)/);
  if (!found && fileArg) {
    const f = path.resolve(cwd, fileArg[1].replace(/^["']|["']$/g, ''));
    if (existsSync(f)) found = parseChangeId(readFileSync(f, 'utf8'));
  }
  const amendNoEdit = /--amend\b/.test(cmd) && /--no-edit\b/.test(cmd);
  if (amendNoEdit) return; // the orchestrator checks every commit's trailer before pushing
  if (found !== id) {
    block(`every commit in this pipeline needs the trailer "Change-Id: ${id}"${found ? ` (found "${found}")` : ''}: git commit -m "<subject>" --trailer "Change-Id: ${id}".`);
  }
}
