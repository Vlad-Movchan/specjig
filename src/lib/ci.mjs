// CI provider of a project: GitHub Actions (default) or GitLab CI. The templates hold the files of
// both; a project gets one set, remembered in .sdd/manifest.json.
import { existsSync, readFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { lock, log, tryRun } from './util.mjs';

export const PROVIDERS = ['github', 'gitlab'];

const ONLY = {
  github: [/^\.github\//, /^\.sdd\/scripts\/fix-pr-merge\.mjs$/],
  gitlab: [/^\.gitlab\//, /^\.gitlab-ci\.yml$/, /^\.sdd\/scripts\/gitlab\//],
};

/** Does `rel` belong to a project that uses `ci`? */
export const belongsTo = (rel, ci) => PROVIDERS.every((p) => p === ci || !ONLY[p].some((r) => r.test(rel)));

/** Words the change-pr skill needs per provider, as {{PLACEHOLDERS}}. */
export function ciVars(ci) {
  const l = lock();
  return {
    CLAUDE_CODE_VERSION: l.claudeCode.version,
    ...(ci === 'gitlab'
      ? {
          FORGE: 'GitLab',
          PULL_REQUEST: 'merge request',
          PR_CREATE: 'glab mr create',
          PR_HOWTO: `\nOn GitLab a PR is a merge request (MR). Write the body to a file outside the repository and pass it
with \`--description-file\`; use \`--title\`, \`--label\`, \`--draft\` and \`--target-branch\` for the rest. In
a fork, name the project explicitly (\`-R <group>/<project>\`, and \`--head\` with the same value) and
check the target project in the output: the default can be the project the fork was made from.\n`,
        }
      : { FORGE: 'GitHub', PULL_REQUEST: 'pull request', PR_CREATE: 'gh pr create', PR_HOWTO: '' }),
  };
}

export function chooseCi(cwd, { flag, previous }) {
  if (flag !== undefined && !PROVIDERS.includes(flag)) throw new Error(`--ci must be one of: ${PROVIDERS.join(', ')}`);
  const ci = flag ?? previous ?? 'github';
  if (!flag && !previous && /gitlab/i.test(tryRun('git', ['remote', 'get-url', 'origin'], { cwd }) ?? '')) {
    log.warn('origin looks like GitLab, but the GitHub workflows are installed by default. For GitLab: specjig update --ci gitlab');
  }
  return ci;
}

// --- .gitlab-ci.yml --------------------------------------------------------------------------
const INCLUDE = "include:\n  - local: '.gitlab/ci/sdd-*.yml'\n";
const topLevel = (yml, key) => new RegExp(`^${key}:`, 'm').test(yml);

/** Problems in the project's own .gitlab-ci.yml that keep the sdd jobs from running. */
export function gitlabCiProblems(yml) {
  const out = [];
  const code = yml.replace(/^\s*#.*$/gm, '');
  if (!code.includes('.gitlab/ci/sdd-')) out.push("it does not include the sdd jobs; add to include:\n      - local: '.gitlab/ci/sdd-*.yml'");
  if (topLevel(code, 'workflow') && !code.includes('merge_request_event')) out.push('workflow: has no rule for merge_request_event, so no merge request pipeline starts');
  const stages = code.match(/^stages:[ \t]*(\[[^\]]*\]|(?:\n+[ \t]*-[^\n]*)+)/m)?.[1];
  if (stages && !stages.split(/[[\],\n]/).some((s) => s.replace(/^\s*-\s/, '').replace(/#.*/, '').replace(/["']/g, '').trim() === 'test')) {
    out.push('stages: has no "test" stage, which the sdd jobs use');
  }
  return out;
}

/** Adds the include to an existing .gitlab-ci.yml when it has none; reports what a person must fix. */
export async function wireGitlabCi(cwd) {
  const file = path.join(cwd, '.gitlab-ci.yml');
  if (!existsSync(file)) return;
  const yml = readFileSync(file, 'utf8');
  if (!yml.includes('.gitlab/ci/sdd-') && !topLevel(yml, 'include')) {
    await appendFile(file, `${yml.endsWith('\n') ? '' : '\n'}\n# specjig jobs\n${INCLUDE}`);
    log.ok('.gitlab-ci.yml: added the include for the sdd jobs at the end');
  }
  for (const p of gitlabCiProblems(readFileSync(file, 'utf8'))) log.warn(`.gitlab-ci.yml: ${p}`);
}
