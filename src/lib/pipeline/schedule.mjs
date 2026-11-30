// Which ready changes may run side by side. Two changes conflict when they share a capability
// (their deltas would collide at archive) or touch overlapping paths (their PRs would collide at
// merge). A conflicting change is deferred, not queued behind the other one: it would start from
// the same base and its PR would conflict just the same.
import { normalizePath } from './change.mjs';

/** {caps, paths}: paths from impact.md, else the harness.json layer globs, else null (unknown). */
export function footprint(change, layersCfg = {}) {
  let paths = change.impactPaths;
  if (!paths) {
    const tags = [...new Set(change.groups.map((g) => g.layer).filter(Boolean))];
    const globs = tags.flatMap((t) => layersCfg[t] ?? []);
    const cut = globs.map((g) => normalizePath(g.split(/[*?[{]/)[0])).filter((p) => p !== null);
    paths = tags.length && tags.every((t) => layersCfg[t]?.length) && cut.length ? [...new Set(cut)] : null;
  }
  return { caps: new Set(change.capabilities), paths };
}

/** One path contains the other, compared on segment boundaries ('' is the whole repository). */
export function overlaps(a, b) {
  if (a === '' || b === '') return true;
  const [x, y] = [a.split('/'), b.split('/')];
  const n = Math.min(x.length, y.length);
  return x.slice(0, n).join('/') === y.slice(0, n).join('/');
}

/** Why two footprints may not run together, or null. */
export function conflict(a, b) {
  const shared = [...a.caps].find((c) => b.caps.has(c));
  if (shared) return `both change capability "${shared}"`;
  if (!a.paths || !b.paths) return 'impact.md names no paths, so the overlap is unknown';
  for (const p of a.paths) for (const q of b.paths) if (overlaps(p, q)) return `both touch "${p || '.'}" and "${q || '.'}"`;
  return null;
}

/**
 * Picks the changes to run in this invocation. `items` is [{id, footprint}] in priority order
 * (changes already in flight first). Returns {run: [id], deferred: [{id, reason}]}.
 */
export function selectBatch(items) {
  const run = [];
  const deferred = [];
  for (const item of items) {
    const clash = run.map((r) => ({ r, why: conflict(item.footprint, r.footprint) })).find((c) => c.why);
    if (clash) deferred.push({ id: item.id, reason: `conflicts with ${clash.r.id}: ${clash.why}` });
    else run.push(item);
  }
  return { run: run.map((r) => r.id), deferred };
}
