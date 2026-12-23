#!/usr/bin/env node
// Managed by specjig. GitLab: release notes for a tag (from the day of the previous tag), or for the
// period in SDD_SINCE / SDD_UNTIL. When the tag has a GitLab release, its description is replaced.
// Env: CI_JOB_TOKEN (may edit releases, no other token needed).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { git, isMain } from '../lib.mjs';
import { gitlab, JobError, requireEnv, runJob } from './lib.mjs';

const OUT = 'release-notes.md';

/** The day after which changes count: the date of the tag before `tag`, or null for the first tag. */
function previousTagDate(tag) {
  try {
    return git('log', '-1', '--format=%cs', git('describe', '--tags', '--abbrev=0', `${tag}^`));
  } catch {
    return null;
  }
}

async function main() {
  const tag = process.env.CI_COMMIT_TAG;
  const since = process.env.SDD_SINCE || (tag && previousTagDate(tag));
  const until = process.env.SDD_UNTIL || (tag && new Date().toISOString().slice(0, 10));
  const args = [...(since ? ['--since', since] : []), ...(until ? ['--until', until] : []), '--out', OUT];
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../release-notes.mjs', import.meta.url)), ...args], { stdio: 'inherit' });
  if (r.status !== 0) throw new JobError('release-notes.mjs failed');
  const notes = readFileSync(OUT, 'utf8');
  console.log(notes);
  if (!tag) return;
  try {
    await gitlab(requireEnv('CI_JOB_TOKEN'), 'JOB-TOKEN').put(`/releases/${encodeURIComponent(tag)}`, { description: notes });
    console.log(`Updated the release ${tag}.`);
  } catch (e) {
    if (e.status !== 404 && e.status !== 403) throw e;
    console.log(`No release ${tag} to update (${e.status}); the notes are in the job artifact.`);
  }
}

if (isMain(import.meta)) await runJob(main);
