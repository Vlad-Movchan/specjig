#!/usr/bin/env node
// Managed by specjig. Checks the project facts filled in after `specjig init`.
// Wrong paths in .sdd/harness.json raise no error anywhere else: the drift check just never fires.
//
// Usage: node .sdd/scripts/check-setup.mjs
import { existsSync, readFileSync } from 'node:fs';
import { config, git, matcher } from './lib.mjs';

const errors = [];
const forPerson = [];
const files = git('-c', 'core.quotePath=false', 'ls-files').split('\n');

let cfg = {};
try {
  cfg = config();
} catch (e) {
  errors.push(`.sdd/harness.json is not valid JSON: ${e.message}`);
}

const layers = Object.entries(cfg.layers ?? {});
if (!layers.length && !errors.length) errors.push('.sdd/harness.json: no layers');
const check = (name, globs) => {
  for (const g of globs) if (!files.some(matcher([g]))) errors.push(`.sdd/harness.json: ${name}: "${g}" matches no file in the repository`);
  return files.filter(matcher(globs));
};
const all = { ...cfg.layers, domainPaths: cfg.domainPaths, ignoreForDrift: cfg.ignoreForDrift, 'fixMode.frozenPaths': cfg.fixMode?.frozenPaths };
for (const [name, globs] of Object.entries(all)) {
  for (const g of [globs ?? []].flat()) if (/[!(){}[\]]/.test(g) && !files.some(matcher([g]))) errors.push(`.sdd/harness.json: ${name}: "${g}" is not supported, use only *, ** and ?`);
}
const owner = new Map();
for (const [name, globs] of layers) {
  const own = check(`layers.${name}`, [globs].flat());
  console.log(`layer ${name}: ${own.length} file(s)`);
  const shared = own.find((f) => owner.has(f));
  if (shared) errors.push(`.sdd/harness.json: "${shared}" is in two layers, ${owner.get(shared)} and ${name}`);
  for (const f of own) if (!owner.has(f)) owner.set(f, name);
}
const domain = new Set(check('domainPaths', cfg.domainPaths ?? []));
console.log(`domain paths: ${domain.size} file(s)`);
for (const name of new Set(owner.values())) {
  if (![...domain].some((f) => owner.get(f) === name)) errors.push(`.sdd/harness.json: domainPaths covers nothing in the layer ${name}, so the drift check ignores it`);
}

// Only the template's own TODOs: a value that starts with TODO. Projects may use the word elsewhere.
for (const file of ['AGENTS.md', 'openspec/config.yaml']) {
  if (!existsSync(file)) continue;
  const body = readFileSync(file, 'utf8').replace(/<!-- specjig:begin[\s\S]*?specjig:end -->/, (m) => m.replace(/[^\n]/g, ''));
  let heading = '';
  body.split('\n').forEach((line, i) => {
    if (/^#+ /.test(line)) heading = line;
    if (!/(^|:|\*\*|\|)\s*TODO\b/.test(line)) return;
    (/client restrictions/i.test(heading + line) ? forPerson : errors).push(`${file}:${i + 1}: ${line.trim()}`);
  });
}

if (forPerson.length) console.log(`\nFor a person to decide:\n${forPerson.map((l) => `  - ${l}`).join('\n')}`);
if (errors.length) {
  console.error(`\n✗ ${errors.length} problem(s)\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  process.exit(1);
}
console.log('\n✓ setup is complete');
