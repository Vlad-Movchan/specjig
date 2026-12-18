import { existsSync, readFileSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chooseCi, gitlabCiProblems, wireGitlabCi } from './lib/ci.mjs';
import { setupGitHooks } from './lib/git-hooks.mjs';
import { applyFiles, printReport } from './lib/install.mjs';
import { chooseMode, ciVersion, compatibilityWarning, describe, detectOpenspec, runOpenspec } from './lib/openspec.mjs';
import { pipeline } from './lib/pipeline/index.mjs';
import {
  addDevDepArgs,
  detectPackageManager,
  lock,
  log,
  parseArgs,
  pkgName,
  pkgVersion,
  PKG_ROOT,
  readJson,
  run,
  tryRun,
} from './lib/util.mjs';

const HELP = `specjig ${pkgVersion()}: spec-driven agent harness (OpenSpec + Claude Code)

Usage: specjig <command> [options]

Commands:
  init            Install the harness into the current project
  update          Re-apply harness files after upgrading specjig; bumps OpenSpec to the pinned version
  check           Show installed vs pinned vs latest versions (harness, OpenSpec, skills)
  audit-secrets   Scan Claude session transcripts (and --paths) for leaked secrets
  github-setup    Create the PR labels the CI workflows use (needs gh)
  gitlab-setup    The same for GitLab: labels, .gitlab-ci.yml and CI/CD variables (needs glab)
  pipeline        Run approved changes in parallel with headless agents ("specjig pipeline help")

Options:
  --dir <path>       Project directory (default: cwd)
  --openspec <mode>  install: the harness pins and bumps OpenSpec (default for new projects)
                     existing: keep the project's own OpenSpec; only add schema, skills, hooks, CI
                     (asked interactively when OpenSpec is already present; remembered for update)
  --ci <provider>    github (default) or gitlab: which CI files to install; remembered for update
  --skip-install     Do not install @fission-ai/openspec as a devDependency (install mode)
  --no-package-json  Do not create a package.json in non-JS projects
  --no-git-hooks     Do not set core.hooksPath to .githooks
`;

export async function main(argv) {
  const { flags, positional } = parseArgs(argv);
  const cmd = positional[0];
  const cwd = path.resolve(flags.dir ?? process.cwd());
  if (!cmd && flags.version) return console.log(pkgVersion());
  if (!cmd && flags.help) return console.log(HELP);
  switch (cmd) {
    case 'init':
      return init(cwd, flags);
    case 'update':
      return update(cwd, flags);
    case 'check':
      return check(cwd);
    case 'audit-secrets':
      return auditSecrets(cwd, positional.slice(1));
    case 'github-setup':
      return githubSetup(cwd);
    case 'gitlab-setup':
      return gitlabSetup(cwd);
    case 'pipeline':
      return pipeline(cwd, positional.slice(1), flags);
    case '--version':
    case '-v':
      return console.log(pkgVersion());
    default:
      console.log(HELP);
      if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------------------
async function ensurePackageJson(cwd, flags) {
  const file = path.join(cwd, 'package.json');
  if (existsSync(file)) return true;
  if (flags['no-package-json']) return false;
  const name = path.basename(cwd).toLowerCase().replace(/[^a-z0-9-]/g, '-');
  await writeFile(file, JSON.stringify({ name: `${name}-tooling`, private: true, description: 'Dev tooling (specjig, OpenSpec)' }, null, 2) + '\n');
  log.ok('created package.json (tooling only: OpenSpec and specjig are pinned here)');
  return true;
}

async function installOpenspec(cwd, flags) {
  const { package: pkg, version } = lock().openspec;
  if (flags['skip-install']) return log.warn(`skipped installing ${pkg}@${version} (--skip-install)`);
  if (!(await ensurePackageJson(cwd, flags))) {
    return log.warn(`no package.json: run OpenSpec as "npx -y ${pkg}@${version}"`);
  }
  const deps = readJson(path.join(cwd, 'package.json')).devDependencies ?? {};
  if (deps[pkg] === version) return log.ok(`${pkg}@${version} already pinned`);
  const pm = detectPackageManager(cwd);
  run(pm, addDevDepArgs(pm, `${pkg}@${version}`), { cwd, quiet: true });
  log.ok(`${pkg}@${version} pinned in devDependencies (${pm})`);
}

const openspec = runOpenspec;

// `openspec init` flags differ between versions (e.g. --scope appeared after 2.0): only pass what this one knows.
function initArgs(cwd) {
  let help = '';
  try {
    help = openspec(cwd, ['init', '--help']);
  } catch {
    /* fall back to the minimal flag set */
  }
  const args = ['init', '--tools', 'claude'];
  if (help.includes('--scope')) args.push('--scope', 'project');
  if (help.includes('--no-animation')) args.push('--no-animation');
  return [...args, '.'];
}

/** Resolve the OpenSpec mode and set OpenSpec up accordingly. Returns the manifest entry. */
async function setupOpenspec(cwd, flags, { previous, isUpdate }) {
  const det = detectOpenspec(cwd);
  const mode = await chooseMode(det, { flag: flags.openspec, previous });

  if (mode === 'install') {
    await installOpenspec(cwd, flags);
    if (!existsSync(path.join(cwd, 'openspec'))) {
      openspec(cwd, initArgs(cwd));
      log.ok('openspec init (Claude Code skills and /openspec-* commands)');
    } else {
      openspec(cwd, ['update', '.']);
      log.ok(`OpenSpec instruction files refreshed (${lock().openspec.version})`);
    }
    return { mode, version: lock().openspec.version };
  }

  // existing: never install, bump or refresh the project's OpenSpec.
  log.ok(`keeping the project's OpenSpec (${describe(det)}); the harness will not install or bump it`);
  if (!det.initialized && !isUpdate) {
    openspec(cwd, initArgs(cwd));
    log.ok('openspec init with the project\'s OpenSpec');
  }
  const warning = compatibilityWarning(det);
  if (warning) log.warn(warning);
  return { mode, version: ciVersion(mode, det) };
}

function checkSchema(cwd, openspecEntry) {
  try {
    openspec(cwd, ['schema', 'validate', 'sdd']);
    log.ok('sdd schema loads with this OpenSpec');
  } catch (e) {
    log.warn(`sdd schema did not validate with this OpenSpec: ${e.message.split('\n').slice(-2).join(' ').trim()}`);
    if (openspecEntry.mode === 'existing') log.warn('Upgrade the project\'s OpenSpec or rerun with --openspec=install.');
  }
  const cfg = path.join(cwd, 'openspec', 'config.yaml');
  if (existsSync(cfg) && !/^schema:\s*sdd\s*$/m.test(readFileSync(cfg, 'utf8'))) {
    log.info(`  - openspec/config.yaml keeps its default schema. Use sdd per change ("openspec new change <id> --schema sdd")
    or set "schema: sdd"; harness rules for config.yaml: ${path.join(PKG_ROOT, 'templates/openspec/config.yaml')}`);
  }
}

const NEXT_CI = {
  github: `GitHub: set up workload identity federation for the Claude API (docs/ci.md; no stored key),
     add CONFLUENCE_* for the export if needed, then: npx specjig github-setup`,
  gitlab: `GitLab: add the CI/CD variables CLAUDE_CODE_OAUTH_TOKEN and GITLAB_REVIEW_TOKEN (docs/gitlab-ci.md),
     CONFLUENCE_* for the export if needed, then: npx specjig gitlab-setup`,
};

async function init(cwd, flags) {
  log.info(`specjig ${pkgVersion()} → ${cwd}`);
  log.step('1. OpenSpec');
  const manifestFile = path.join(cwd, '.sdd', 'manifest.json');
  const manifest = existsSync(manifestFile) ? readJson(manifestFile) : null;
  const ci = chooseCi(cwd, { flag: flags.ci, previous: manifest?.ci ?? (manifest && 'github') });
  const openspecEntry = await setupOpenspec(cwd, flags, { previous: manifest?.openspec?.mode, isUpdate: false });

  log.step('2. Harness files');
  printReport(await applyFiles(cwd, { openspec: openspecEntry, ci }));
  if (ci === 'gitlab') await wireGitlabCi(cwd);
  checkSchema(cwd, openspecEntry);

  log.step('3. Git');
  setupGitHooks(cwd, flags);

  log.step('Next steps');
  log.info(`  1. In Claude Code, run /project-setup: it fills the TODOs in AGENTS.md, openspec/config.yaml and
     .sdd/harness.json and checks them. New to the project? Run /project-tour too.
  2. Validate the schema:      npx openspec schema validate sdd
  3. ${NEXT_CI[ci]}
  4. Commit everything except .env files. Start a change with /openspec-propose in Claude Code.`);
}

async function update(cwd, flags) {
  const manifestFile = path.join(cwd, '.sdd', 'manifest.json');
  const before = existsSync(manifestFile) ? readJson(manifestFile) : null;
  if (!before) throw new Error('No .sdd/manifest.json: run "specjig init" first.');
  log.info(`specjig ${before.harnessVersion} → ${pkgVersion()}`);

  log.step('1. OpenSpec');
  const ci = chooseCi(cwd, { flag: flags.ci, previous: before.ci ?? 'github' });
  // Manifests from 0.1.0 have no openspec.mode: the harness managed OpenSpec then.
  const previous = before.openspec?.mode ?? 'install';
  const openspecEntry = await setupOpenspec(cwd, flags, { previous, isUpdate: true });

  log.step('2. Harness files');
  printReport(await applyFiles(cwd, { isUpdate: true, openspec: openspecEntry, ci }));
  if (ci === 'gitlab') await wireGitlabCi(cwd);
  else if (before.ci === 'gitlab') log.warn("remove the '.gitlab/ci/sdd-*.yml' include from .gitlab-ci.yml: those files are gone");
  checkSchema(cwd, openspecEntry);
  setupGitHooks(cwd, flags);
  log.info('\nReview with "git diff", run "npx openspec validate --all --strict", then commit with "Change-Id: none".');
}

// ---------------------------------------------------------------------------------------
async function check(cwd) {
  const l = lock();
  const manifestFile = path.join(cwd, '.sdd', 'manifest.json');
  const installed = existsSync(manifestFile) ? readJson(manifestFile) : null;
  const latestHarness = tryRun('npm', ['view', pkgName(), 'version']);
  const latestOpenspec = tryRun('npm', ['view', l.openspec.package, 'dist-tags.latest']);
  const projectOpenspec = detectOpenspec(cwd).version;

  const row = (name, inProject, pinned, latest) =>
    console.log(`${name.padEnd(26)} ${String(inProject ?? '-').padEnd(12)} ${String(pinned ?? '-').padEnd(12)} ${latest ?? '?'}${latest && pinned && latest !== pinned ? '  ← newer available' : ''}`);
  console.log(`${'component'.padEnd(26)} ${'project'.padEnd(12)} ${'pinned'.padEnd(12)} latest`);
  row(pkgName(), installed?.harnessVersion, pkgVersion(), latestHarness);
  const mode = installed?.openspec?.mode ?? 'install';
  row(l.openspec.package, projectOpenspec, mode === 'existing' ? '(project)' : l.openspec.version, latestOpenspec);
  for (const s of l.skills) row(`skill:${s.dest}`, null, s.sha.slice(0, 7), null);
  console.log(`\nSkills are pinned per harness release. Harness maintainers bump them with "npm run vendor:update".`);
  console.log(`OpenSpec mode: ${mode}${mode === 'existing' ? ' (project-owned; the harness never installs or bumps it)' : ''}`);
  if (installed && installed.harnessVersion !== pkgVersion()) console.log('Project is behind this harness version: run "npx specjig update".');
}

// ---------------------------------------------------------------------------------------
async function auditSecrets(cwd, extraPaths) {
  const { findSecrets, mask } = await import(path.join(PKG_ROOT, 'templates/.claude/hooks/sdd-lib/patterns.mjs'));
  // Claude Code keeps transcripts per working directory: also scan the repository's other
  // worktrees, where `specjig pipeline` agents run.
  const worktreeDirs = (tryRun('git', ['worktree', 'list', '--porcelain'], { cwd }) ?? '')
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice(9));
  const targets = [];
  for (const dir of [...new Set([cwd, ...worktreeDirs])]) {
    const transcripts = path.join(os.homedir(), '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
    if (existsSync(transcripts)) {
      for (const f of await readdir(transcripts)) if (f.endsWith('.jsonl')) targets.push(path.join(transcripts, f));
    } else if (dir === cwd) log.warn(`no Claude transcripts at ${transcripts}`);
  }
  targets.push(...extraPaths.map((p) => path.resolve(cwd, p)));

  let total = 0;
  for (const file of targets) {
    if (!existsSync(file)) continue;
    const lines = (await readFile(file, 'utf8')).split('\n');
    lines.forEach((line, i) => {
      for (const hit of findSecrets(line)) {
        total++;
        console.log(`${file}:${i + 1}  ${hit.name}  ${mask(hit.match)}`);
      }
    });
  }
  log.info(`\nScanned ${targets.length} file(s): ${total} finding(s).`);
  if (total) {
    log.info('Rotate every real secret found, then delete or redact the affected transcript files.');
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------------------
const LABELS = [
  ['low-risk', '0e8a16', 'Short change or fix without a change: skips the drift warning'],
  ['ai-review', '5319e7', 'Run the spec-aware AI review on this PR'],
  ['security-review', 'b60205', 'Run the AI security review on this PR'],
  ['ai-triage', 'fbca04', 'Let the CI triage agent classify failures and open fix PRs'],
  ['ai-fix', 'c5def5', 'Fix PR opened by the CI triage agent'],
];

// The agent workflows authenticate with workload identity federation (repository variables);
// the ANTHROPIC_API_KEY secret is a fallback, and the only option for the security review.
const FEDERATION_VARS = ['ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID'];

function checkClaudeAuth(cwd) {
  const names = (kind) =>
    new Set((tryRun('gh', [kind, 'list'], { cwd }) ?? '').split('\n').map((l) => l.split(/\s+/)[0]).filter(Boolean));
  const vars = names('variable');
  const hasKey = names('secret').has('ANTHROPIC_API_KEY');
  const missing = FEDERATION_VARS.filter((v) => !vars.has(v));

  if (!missing.length) log.ok('workload identity federation variables');
  else if (missing.length < FEDERATION_VARS.length) log.warn(`workload identity federation is incomplete, missing repository variable(s): ${missing.join(', ')}`);
  else if (hasKey) log.info('Agent workflows use the ANTHROPIC_API_KEY secret. To drop it, set up workload identity federation: docs/ci.md');
  else log.warn(`no Claude API credentials: set repository variables ${FEDERATION_VARS.join(', ')} (docs/ci.md), or the ANTHROPIC_API_KEY secret`);
  if (!hasKey) log.info('The security review needs the ANTHROPIC_API_KEY secret (no federation support yet); without it the workflow skips.');
}

async function githubSetup(cwd) {
  if (!tryRun('gh', ['auth', 'status'])) throw new Error('gh is not authenticated: run "gh auth login".');
  for (const [name, color, description] of LABELS) {
    run('gh', ['label', 'create', name, '--color', color, '--description', description, '--force'], { cwd, quiet: true });
    log.ok(`label ${name}`);
  }
  checkClaudeAuth(cwd);
  checkMergeApp(cwd);
  log.info(`
Low-risk fix PRs merge only after every check on them is green (sdd-fix-pr-merge). Put the names
of your CI workflows in sdd-ci-triage.yml and sdd-fix-pr-merge.yml, and let CI run on pull
requests into any branch: fix PRs target the PR branch they fix, not the default branch.`);
}

// sdd-fix-pr-merge merges with a GitHub App token when one is configured, so CI restarts on the
// PR the fix lands in; with GITHUB_TOKEN it does not (docs/ci.md#fix-pr-merge).
function checkMergeApp(cwd) {
  const has = (kind, name) => (tryRun('gh', [kind, 'list'], { cwd }) ?? '').split('\n').some((l) => l.split(/\s+/)[0] === name);
  const id = has('variable', 'SDD_MERGE_APP_CLIENT_ID');
  const key = has('secret', 'SDD_MERGE_APP_PRIVATE_KEY');
  if (id && key) log.ok('fix-PR merge app');
  else if (id || key) log.warn('fix-PR merge app is incomplete: set both the SDD_MERGE_APP_CLIENT_ID variable and the SDD_MERGE_APP_PRIVATE_KEY secret');
  else log.info('Fix PRs merge with GITHUB_TOKEN, so CI on the PR they land in needs a manual restart. To avoid it, set up a merge app: docs/ci.md#fix-pr-merge');
}

// ---------------------------------------------------------------------------------------
const GITLAB_VARIABLES = [
  { name: 'GITLAB_REVIEW_TOKEN', protected: false, use: 'drift check and reviews: project access token, role Reporter, scope api' },
  { name: 'GITLAB_FIX_TOKEN', protected: false, use: 'CI triage: project access token, role Developer, scope api' },
  { name: 'GITLAB_MERGE_TOKEN', protected: true, use: 'fix MR merge: project access token, role Developer, scope api' },
];

async function gitlabSetup(cwd) {
  const glab = process.env.SPECJIG_GLAB_BIN || 'glab';
  const list = (kind) => {
    const out = tryRun(glab, [kind, 'list', '--per-page', '100', '--output', 'json'], { cwd });
    return out === null ? null : JSON.parse(out || '[]');
  };
  const have = list('label');
  if (!have) throw new Error('glab cannot read this project: run "glab auth login", and check the token\'s permissions and "git remote -v".');
  const labels = new Set(have.map((l) => l.name));
  for (const [name, color, description] of LABELS) {
    if (!labels.has(name)) run(glab, ['label', 'create', '--name', name, '--color', `#${color}`, '--description', description.replace(/\bPR(s?)\b/g, 'MR$1')], { cwd, quiet: true });
    log.ok(`label ${name}`);
  }

  const ciFile = path.join(cwd, '.gitlab-ci.yml');
  const problems = existsSync(ciFile) ? gitlabCiProblems(readFileSync(ciFile, 'utf8')) : ['missing: run "specjig update --ci gitlab"'];
  for (const p of problems) log.warn(`.gitlab-ci.yml: ${p}`);
  if (!problems.length) log.ok('.gitlab-ci.yml includes the sdd jobs');

  // Only names and settings are used; values are never printed.
  const variables = list('variable');
  if (!variables) return log.warn('cannot read the CI/CD variables (needs the Maintainer role); check them in Settings → CI/CD → Variables: docs/gitlab-ci.md');
  const byName = new Map(variables.map((v) => [v.key, v]));
  const login = byName.get('CLAUDE_CODE_OAUTH_TOKEN') ?? byName.get('ANTHROPIC_API_KEY');
  if (!login) log.warn('no Claude login: add CLAUDE_CODE_OAUTH_TOKEN (from "claude setup-token") or ANTHROPIC_API_KEY');
  for (const [v, wanted] of [[login, { protected: false }], ...GITLAB_VARIABLES.map((w) => [byName.get(w.name), w])]) {
    if (!v) {
      if (wanted.name) log.info(`  - ${wanted.name} is not set (${wanted.use})`);
      continue;
    }
    if (!v.masked) log.warn(`${v.key} is not masked: it can appear in job logs`);
    if (wanted.protected && !v.protected) log.warn(`${v.key} must be protected: otherwise a merge request pipeline can read it`);
    else if (!wanted.protected && v.protected) log.warn(`${v.key} is protected, so merge request pipelines do not see it`);
    else if (v.masked) log.ok(v.key);
  }
  log.info('\nFix MRs merge from a pipeline schedule with the variable SDD_SCHEDULE=fix-mr-merge: docs/gitlab-ci.md');
}
