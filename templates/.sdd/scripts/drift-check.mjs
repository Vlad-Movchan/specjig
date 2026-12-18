#!/usr/bin/env node
// Managed by specjig. CI pre-filter for the drift check (cheap, no LLM):
// did domain code change in this PR without any delta spec (in the diff, or in the change its
// commits name) and without the low-risk label?
// If yes, the workflow asks an agent whether behavior actually changed (refactors and renames
// are not drift) and posts a warning. The check never blocks the PR.
//
// Usage: node .sdd/scripts/drift-check.mjs <base-sha> [head-sha]   (env PR_LABELS="a,b")
import { changedFiles, config, git, isMain, matcher, setOutput } from './lib.mjs';

/** @returns {{verdict: string, domain: string[], deltaSpecs: string[], skipSpecs: boolean}} */
export function driftVerdict(base, head = 'HEAD', labels = []) {
  const cfg = config();
  const files = changedFiles(base, head);
  const isDomain = matcher(cfg.domainPaths ?? ['src/**']);
  const isIgnored = matcher(cfg.ignoreForDrift ?? []);
  const domain = files.filter((f) => isDomain(f) && !isIgnored(f));
  const deltaSpecs = files.filter((f) => /^openspec\/changes\/(?!archive\/)[^/]+\/specs\/.+\.md$/.test(f));
  const skipSpecs = files.some((f) => /^openspec\/changes\/[^/]+\/\.openspec\.yaml$/.test(f));

  // The spec PR may be merged already: then the specs are not in this diff, but the commits name the change.
  const ids = git('log', '--format=%(trailers:key=Change-Id,valueonly)', `${base}..${head}`).split('\n').map((s) => s.trim());
  const approved = [...new Set(ids)].filter((id) => /^[a-z0-9][a-z0-9-]*$/.test(id) && git('ls-tree', '-r', '--name-only', head, '--', `openspec/changes/${id}/specs/`));

  let verdict = 'needs-review';
  if (labels.includes('low-risk')) verdict = 'skip:low-risk';
  else if (!domain.length) verdict = 'skip:no-domain-changes';
  else if (deltaSpecs.length) verdict = 'ok:delta-specs-present';
  else if (approved.length) verdict = 'ok:change-specs-on-base';
  return { verdict, domain, deltaSpecs, skipSpecs };
}

if (isMain(import.meta)) {
  const [base, head] = process.argv.slice(2);
  const labels = (process.env.PR_LABELS ?? '').split(',').map((s) => s.trim());
  const { verdict, domain, deltaSpecs, skipSpecs } = driftVerdict(base, head, labels);
  setOutput('verdict', verdict);
  setOutput('needs_review', verdict === 'needs-review');
  setOutput('domain_files', domain.join('\n'));
  console.log(`domain files: ${domain.length}, delta specs: ${deltaSpecs.length}, change metadata touched: ${skipSpecs}`);
}
