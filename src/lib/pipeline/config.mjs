// Pipeline settings: code defaults < `.sdd/harness.json` "pipeline" < command-line flags.
// harness.json is project-owned (seed), so installs from before the pipeline have no "pipeline"
// key: every setting must have a default here.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULTS = Object.freeze({
  parallel: 2,
  base: 'HEAD',
  worktreeRoot: '',
  setup: null,
  verify: [],
  allowedTools: [],
  model: null,
  maxTurns: { apply: 80, review: 40, fix: 60 },
  stageTimeoutMin: 60,
  reviewRounds: 2,
  auth: 'subscription',
  maxUtilization: 0.9,
});

export function readHarness(root) {
  const file = path.join(root, '.sdd', 'harness.json');
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`.sdd/harness.json is not valid JSON: ${e.message}`);
  }
}

const int = (v, name, min) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`pipeline.${name} must be an integer ≥ ${min}, got ${JSON.stringify(v)}`);
  return n;
};

export function loadConfig(root, flags = {}) {
  const harness = readHarness(root);
  const p = harness.pipeline ?? {};
  const cfg = { ...DEFAULTS, ...p, maxTurns: { ...DEFAULTS.maxTurns, ...p.maxTurns } };
  if (flags.parallel !== undefined) cfg.parallel = flags.parallel;
  if (typeof flags.base === 'string') cfg.base = flags.base;
  if (typeof flags.model === 'string') cfg.model = flags.model;

  cfg.parallel = int(cfg.parallel, 'parallel', 1);
  cfg.reviewRounds = int(cfg.reviewRounds, 'reviewRounds', 0);
  cfg.stageTimeoutMin = int(cfg.stageTimeoutMin, 'stageTimeoutMin', 1);
  for (const k of Object.keys(cfg.maxTurns)) cfg.maxTurns[k] = int(cfg.maxTurns[k], `maxTurns.${k}`, 1);
  if (!['subscription', 'api'].includes(cfg.auth)) throw new Error('pipeline.auth must be "subscription" or "api"');
  if (cfg.setup !== null && !Array.isArray(cfg.setup)) throw new Error('pipeline.setup must be a list of commands or null (auto)');
  for (const k of ['verify', 'allowedTools']) if (!Array.isArray(cfg[k])) throw new Error(`pipeline.${k} must be a list`);
  const u = Number(cfg.maxUtilization);
  if (!(u > 0 && u <= 1)) throw new Error('pipeline.maxUtilization must be a number in (0, 1]');
  cfg.maxUtilization = u;

  cfg.worktreeRoot = cfg.worktreeRoot
    ? path.resolve(root, cfg.worktreeRoot)
    : path.join(path.dirname(root), `${path.basename(root)}.worktrees`);
  cfg.layers = harness.layers ?? {};
  return cfg;
}
