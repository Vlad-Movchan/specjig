#!/usr/bin/env node
// Managed by specjig. Turns the tour content an agent wrote (JSON) into one HTML page.
// The agent names a file and quotes code from it; this script finds the quote, adds the line number
// and copies the excerpt. A quote that is not in the file fails the run, so the page cannot point at
// code that does not exist. Whether an explanation is right is still for the reader to check.
// The page is self-contained: no network requests, nothing to install.
//
// Usage: node .sdd/scripts/project-tour.mjs [content.json]   (default .sdd/tour/project.json)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findSecrets, protectedPath } from '../../.claude/hooks/sdd-lib/patterns.mjs';
import { git } from './lib.mjs';

const input = process.argv[2] ?? '.sdd/tour/project.json';
const output = input.replace(/\.json$/, '') + '.html';
const LIMITS = { parts: [3, 14], steps: [3, 10], risks: [2, 8], terms: [0, 14] };

const errors = [];
const fail = (where, msg) => errors.push(`${where}: ${msg}`);
const list = (v) => (Array.isArray(v) ? v : []);

let tour = {};
try {
  tour = JSON.parse(readFileSync(input, 'utf8')) ?? {};
} catch (e) {
  console.error(`✗ ${input}: ${e.message}`);
  process.exit(1);
}

const tracked = new Set(git('-c', 'core.quotePath=false', 'ls-files').split('\n'));
const isDir = (p) => [...tracked].some((f) => f.startsWith(`${p}/`));

function text(where, value, max) {
  if (typeof value !== 'string' || !value.trim()) return fail(where, 'missing');
  if (value.length > max) fail(where, `${value.length} characters, at most ${max}`);
}

function count(name, n) {
  const [min, max] = LIMITS[name];
  if (n < min || n > max) fail(name, `${n} found, expected ${min} to ${max}`);
}

function readable(where, file) {
  if (typeof file !== 'string' || !tracked.has(file)) return fail(where, `"${file}" is not a file tracked by git`), false;
  const reason = protectedPath(file);
  if (reason) return fail(where, reason), false;
  return true;
}

/** {file, find, lines} → {file, line, code} */
function locate(where, at) {
  if (!at || typeof at !== 'object') return fail(where, 'missing "at": {"file", "find"}');
  if (!readable(`${where}.file`, at.file)) return;
  const { find, lines = 8 } = at;
  if (typeof find !== 'string' || !find.trim()) return fail(`${where}.find`, 'missing: quote code from the file');
  if (!Number.isInteger(lines) || lines < 1 || lines > 25) return fail(`${where}.lines`, 'expected 1 to 25');
  const src = readFileSync(at.file, 'utf8').replace(/\r\n/g, '\n');
  const i = src.indexOf(find);
  if (i < 0) return fail(`${where}.find`, `not found in ${at.file}: ${JSON.stringify(find)}`);
  if (src.indexOf(find, i + 1) >= 0) return fail(`${where}.find`, `found more than once in ${at.file}; quote more of it: ${JSON.stringify(find)}`);
  const line = src.slice(0, i).split('\n').length;
  const code = src.split('\n').slice(line - 1, line - 1 + lines);
  while (code.length > 1 && !code.at(-1).trim()) code.pop();
  if (findSecrets(code.join('\n')).length) return fail(where, `the excerpt from ${at.file} looks like it contains a secret`);
  return { file: at.file, line, code };
}

// --- checks --------------------------------------------------------------------------------
text('name', tour.name, 60);
text('summary', tour.summary, 400);

const parts = new Map();
list(tour.layers).forEach((layer, i) => {
  text(`layers[${i}].name`, layer.name, 40);
  list(layer.parts).forEach((p, j) => {
    const where = `layers[${i}].parts[${j}]`;
    text(`${where}.id`, p.id, 40);
    text(`${where}.name`, p.name, 40);
    text(`${where}.what`, p.what, 120);
    if (parts.has(p.id)) fail(`${where}.id`, `"${p.id}" is used twice`);
    if (typeof p.path !== 'string' || !(tracked.has(p.path) || isDir(p.path.replace(/\/$/, '')))) fail(`${where}.path`, `"${p.path}" is not a file or folder tracked by git`);
    parts.set(p.id, p);
  });
});
count('parts', parts.size);

const known = (where, id) => parts.has(id) || fail(where, `no part has the id "${id}"`);
list(tour.links).forEach((l, i) => {
  known(`links[${i}].from`, l.from);
  known(`links[${i}].to`, l.to);
});

text('flow.title', tour.flow?.title, 80);
const steps = list(tour.flow?.steps).map((s, i) => {
  const where = `flow.steps[${i}]`;
  known(`${where}.part`, s.part);
  text(`${where}.title`, s.title, 80);
  text(`${where}.what`, s.what, 320);
  return { ...s, at: locate(`${where}.at`, s.at) };
});
count('steps', steps.length);

const risks = list(tour.risks).map((r, i) => {
  text(`risks[${i}].name`, r.name, 80);
  text(`risks[${i}].what`, r.what, 320);
  return { ...r, at: locate(`risks[${i}].at`, r.at) };
});
count('risks', risks.length);

const terms = list(tour.terms).map((t, i) => {
  text(`terms[${i}].term`, t.term, 40);
  text(`terms[${i}].what`, t.what, 240);
  return { ...t, at: locate(`terms[${i}].at`, t.at) };
});
count('terms', terms.length);

if (errors.length) {
  console.error(`✗ ${input}: ${errors.length} problem(s)\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  process.exit(1);
}

// --- page ----------------------------------------------------------------------------------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// `code` in backticks is the only markup allowed in the content.
const prose = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

function excerpt({ file, line, code }) {
  const indent = Math.min(...code.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length));
  const rows = code.map((l, i) => `<span class="ln">${line + i}</span>${esc(l.slice(indent))}`).join('\n');
  return `<figure><figcaption>${esc(file)}:${line}</figcaption><pre tabindex="0">${rows}</pre></figure>`;
}

const stepNumbers = (id) => steps.flatMap((s, i) => (s.part === id ? [i + 1] : []));
const map = list(tour.layers).map((layer) => `
  <section class="layer">
    <h3>${esc(layer.name)}</h3>
    <div class="parts">${list(layer.parts).map((p) => `
      <button class="part" type="button" data-id="${esc(p.id)}" aria-pressed="false">
        <span class="top"><b>${esc(p.name)}</b><span class="nums">${stepNumbers(p.id).map((n) => `<i data-step="${n}">${n}</i>`).join('')}</span></span>
        <span>${prose(p.what)}</span>
        <small>${esc(p.path)}</small>
      </button>`).join('')}
    </div>
  </section>`).join('');

const commit = (() => {
  try {
    return git('rev-parse', '--short', 'HEAD');
  } catch {
    return 'no commit yet';
  }
})();

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${esc(tour.name)}: project tour</title>
<style>
:root { color-scheme: light dark; --bg:#f7f8f7; --card:#fff; --ink:#1d2523; --soft:#5a6663; --line:#d5dbd8; --accent:#0b6e5f; --tint:#e2f1ed; --warn:#a3480f; }
@media (prefers-color-scheme: dark) { :root { --bg:#141917; --card:#1d2422; --ink:#e6ebe9; --soft:#9daaa6; --line:#34403c; --accent:#5fc9b4; --tint:#1c3832; --warn:#eb9a62; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.55 system-ui, sans-serif; }
main, header, footer { max-width: 1240px; margin: 0 auto; padding: 0 24px; }
header { padding-top: 40px; }
h1 { margin: 0 0 8px; font-size: 34px; line-height: 1.15; text-wrap: balance; }
h2 { margin: 56px 0 6px; font-size: 23px; line-height: 1.25; text-wrap: balance; }
h3 { margin: 0 0 8px; font-size: 14px; color: var(--soft); font-weight: 600; }
p { margin: 0 0 12px; max-width: 68ch; }
.lead { font-size: 18px; }
.note, footer { color: var(--soft); font-size: 14px; }
code, pre, small, figcaption { font-family: ui-monospace, Menlo, Consolas, monospace; }
code { font-size: .88em; overflow-wrap: anywhere; }
.tour { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: 32px; margin-top: 20px; align-items: start; }
.map { position: sticky; top: 16px; max-height: calc(100vh - 32px); overflow: auto; display: grid; gap: 22px; padding: 2px; }
.map > svg { position: absolute; inset: 0; pointer-events: none; overflow: visible; }
.layer { position: relative; }
.parts { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 12px; }
.part { position: relative; display: flex; flex-direction: column; gap: 2px; text-align: left; font: inherit; font-size: 14px; line-height: 1.4; color: inherit; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; cursor: pointer; }
.part .top { display: flex; align-items: start; justify-content: space-between; gap: 8px; }
.part b { font-size: 15px; }
.part small { color: var(--soft); font-size: 12px; overflow-wrap: anywhere; }
.part:hover { border-color: var(--soft); }
.part.near { border-color: var(--accent); }
.part.on { border-color: var(--accent); background: var(--tint); box-shadow: 0 0 0 1px var(--accent); }
.nums { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 3px; flex: 0 1 auto; padding-top: 1px; }
.nums i, .step > .n { font-style: normal; font-variant-numeric: tabular-nums; font-weight: 600; display: grid; place-items: center; border-radius: 50%; border: 1px solid var(--accent); color: var(--accent); }
.nums i { width: 19px; height: 19px; font-size: 11px; background: var(--card); }
.nums i.on, .step.on > .n { background: var(--accent); color: var(--card); }
.steps { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
.step { position: relative; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px 16px 56px; }
.step.on { border-color: var(--accent); }
.step > .n { position: absolute; left: 16px; top: 15px; width: 26px; height: 26px; font-size: 14px; }
.step h3, .risk h3 { color: inherit; font-size: 16px; margin: 0 0 2px; }
.step .where { color: var(--soft); font-size: 14px; margin-bottom: 6px; }
figure { margin: 10px 0 0; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; background: var(--bg); }
figcaption { font-size: 12px; color: var(--soft); padding: 6px 10px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
pre { margin: 0; padding: 8px 10px; font-size: 12.5px; line-height: 1.55; overflow-x: auto; tab-size: 2; }
.ln { display: inline-block; min-width: 4ch; margin-right: 12px; color: var(--soft); text-align: right; user-select: none; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); gap: 14px; margin-top: 16px; align-items: start; }
.risk { background: var(--card); border: 1px solid var(--line); border-top: 3px solid var(--warn); border-radius: 8px; padding: 14px 16px; min-width: 0; }
.risk p, .step p { margin: 0; }
summary { cursor: pointer; color: var(--accent); font-size: 14px; margin-top: 8px; }
dl { margin: 16px 0 0; display: grid; gap: 14px 32px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); }
dt { font-weight: 600; }
dd { margin: 0; }
dd small { color: var(--soft); font-size: 12px; overflow-wrap: anywhere; display: block; }
footer { margin-top: 56px; padding-bottom: 56px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 900px) { .tour { grid-template-columns: minmax(0, 1fr); } .map { position: relative; top: 0; max-height: none; } }
</style>
</head>
<body>
<header>
  <h1>${esc(tour.name)}</h1>
  <p class="lead">${prose(tour.summary)}</p>
  <p class="note">Made on ${new Date().toISOString().slice(0, 10)} from commit ${esc(commit)}. The code excerpts are copied from the repository. The explanations are written by an agent and can be wrong, so compare them with the code.</p>
</header>
<main>
  <h2>${esc(tour.flow.title)}</h2>
  <p class="note">The map shows the main parts. The numbers are the steps of this action. Click a part to see what it is connected to.</p>
  <div class="tour">
    <div class="map" id="map"><svg aria-hidden="true"></svg>${map}</div>
    <ol class="steps">${steps.map((s, i) => `
      <li class="step" data-part="${esc(s.part)}" data-step="${i + 1}">
        <span class="n" aria-hidden="true">${i + 1}</span>
        <h3>${esc(s.title)}</h3>
        <div class="where">${esc(parts.get(s.part).name)}</div>
        <p>${prose(s.what)}</p>
        ${excerpt(s.at)}
      </li>`).join('')}
    </ol>
  </div>
  <h2>Risky to change</h2>
  <div class="grid">${risks.map((r) => `
    <section class="risk"><h3>${esc(r.name)}</h3><p>${prose(r.what)}</p><details><summary>Show the code</summary>${excerpt(r.at)}</details></section>`).join('')}
  </div>
  ${terms.length ? `<h2>Words this project uses</h2>
  <dl>${terms.map((t) => `<div><dt>${esc(t.term)}</dt><dd>${prose(t.what)}<small>${esc(t.at.file)}:${t.at.line}</small></dd></div>`).join('')}</dl>` : ''}
</main>
<footer>Go back to Claude Code when you have read this: it has a few questions for you.</footer>
<script>
const links = ${JSON.stringify(list(tour.links).map(({ from, to }) => [from, to])).replace(/</g, '\\u003c')};
const map = document.getElementById('map'), svg = map.querySelector('svg');
const cards = new Map([...map.querySelectorAll('.part')].map((el) => [el.dataset.id, el]));
const steps = [...document.querySelectorAll('.step')];
const wide = matchMedia('(min-width: 901px)');
let current = null;

function draw(id) {
  svg.replaceChildren();
  svg.style.height = map.scrollHeight + 'px';
  const box = map.getBoundingClientRect();
  const pos = (el) => { const r = el.getBoundingClientRect(); return { x: r.left - box.left + r.width / 2, top: r.top - box.top + map.scrollTop, bottom: r.bottom - box.top + map.scrollTop }; };
  for (const [from, to] of links) {
    if (from !== id && to !== id) continue;
    const a = pos(cards.get(from)), b = pos(cards.get(to));
    const down = b.top >= a.bottom, up = a.top >= b.bottom;
    if (!down && !up) continue; // same row: the border colour shows the connection
    const y1 = down ? a.bottom : a.top, y2 = down ? b.top : b.bottom, mid = (y1 + y2) / 2;
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M' + a.x + ' ' + y1 + ' C' + a.x + ' ' + mid + ' ' + b.x + ' ' + mid + ' ' + b.x + ' ' + y2);
    p.setAttribute('style', 'fill:none;stroke:var(--accent);stroke-width:1.5');
    svg.append(p);
  }
}
function show(id, step) {
  current = [id, step];
  const near = new Set(links.flatMap(([a, b]) => (a === id ? [b] : b === id ? [a] : [])));
  for (const [key, el] of cards) {
    el.classList.toggle('on', key === id);
    el.classList.toggle('near', near.has(key));
    el.setAttribute('aria-pressed', key === id);
  }
  for (const n of map.querySelectorAll('.nums i')) n.classList.toggle('on', n.dataset.step === step);
  for (const s of steps) s.classList.toggle('on', s.dataset.step === step);
  draw(id);
  if (wide.matches) map.scrollTo({ top: cards.get(id).getBoundingClientRect().top - map.getBoundingClientRect().top + map.scrollTop - map.clientHeight / 2 + 60 });
}
for (const [id, el] of cards) el.addEventListener('click', () => show(id));
for (const s of steps) s.addEventListener('click', () => show(s.dataset.part, s.dataset.step));
addEventListener('scroll', () => {
  if (!wide.matches) return;
  const line = innerHeight * 0.35;
  const s = steps.findLast((el) => el.getBoundingClientRect().top <= line) ?? steps[0];
  if (s.dataset.step !== show.last) { show.last = s.dataset.step; show(s.dataset.part, s.dataset.step); }
}, { passive: true });
addEventListener('resize', () => current && draw(current[0]));
show.last = '1';
show(steps[0].dataset.part, '1');
</script>
</body>
</html>
`;

writeFileSync(output, html);
const ignore = path.join(path.dirname(output), '.gitignore');
if (path.resolve(path.dirname(output)) === path.resolve('.sdd/tour') && !existsSync(ignore)) writeFileSync(ignore, '*\n');
console.log(`✓ ${path.resolve(output)}\n  ${parts.size} parts, ${steps.length} steps, ${risks.length} risks, ${terms.length} terms; every quote found in the code`);
