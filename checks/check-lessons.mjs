// Read-only check that every `Lesson:` line of an item's TODO.md has a routing row in the item's LESSONS.md. No dependencies.
// Usage: node checks/check-lessons.mjs <item-dir> [--kaizen-root <dir>]   (root default: KAIZEN_ROOT, else the parent of this folder)
// Prints one PASS or FAIL line per lesson and per bad or orphan row, the FAIL lines first, then `LESSONS OK n/n routed` or
// `LESSONS FAIL k/n routed`.
// Exit: 0 all routed, 1 any FAIL, 2 usage error. Rules: lessons/README.md.
//
// The library of the Kaizen root, the dated files of its lessons/:
//   node checks/check-lessons.mjs --library [--kaizen-root <dir>]
//     one FAIL line for each file with a problem of its cue key or next step, then `LIBRARY OK <n> lessons, <k> keys` or
//     `LIBRARY FAIL <bad>/<n>`. Exit: 0 or 1.
//   node checks/check-lessons.mjs [<item-dir>] --keys [--kaizen-root <dir>]
//     one line for each key in use, `<key> <count>: <name>, <name>`. It judges nothing and reads no item. Exit: 0.
// In both, a lessons/ that is not there or a file that cannot be read is a FAIL line, with exit 1.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText, shellWord } from '../tools/compliance/compliance.mjs';
import { ladder, LESSON_FILE, lessonProblems } from '../tools/compliance/lesson-file.mjs';

const usage = () => { console.error('usage: node checks/check-lessons.mjs <item-dir> [--kaizen-root <dir>] | --library [--kaizen-root <dir>] | [<item-dir>] --keys [--kaizen-root <dir>]'); process.exit(2); };

const args = process.argv.slice(2);
let itemArg;
let rootArg;
let mode;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--kaizen-root') {
    rootArg = args[++i];
    if (rootArg === undefined || rootArg.startsWith('--')) usage();
  } else if (args[i] === '--library' || args[i] === '--keys') {
    if (mode !== undefined && mode !== args[i]) usage();
    mode = args[i];
  } else if (args[i].startsWith('-') || itemArg !== undefined) usage();
  else itemArg = args[i];
}
if (mode === '--library' ? itemArg !== undefined : mode === undefined && itemArg === undefined) usage();

const ROOT = path.resolve(rootArg ?? (process.env.KAIZEN_ROOT || fileURLToPath(new URL('..', import.meta.url))));

// --library and --keys: prints what the mode says of the library and answers the exit code.
function library() {
  const folder = path.join(ROOT, 'lessons');
  const unread = [];
  const files = [];
  const failure = (name, why) => `FAIL ${shellWord(`lessons/${name}`)} | ${why}`;
  let names = [];
  try {
    names = fs.readdirSync(folder).filter((name) => LESSON_FILE.test(name)).sort();
  } catch (err) {
    unread.push(failure('', `cannot be read: ${errorText(err)}`));
  }
  for (const name of names) {
    try {
      files.push({ name, text: fs.readFileSync(path.join(folder, name), 'utf8') });
    } catch (err) {
      unread.push(failure(name, `cannot be read: ${errorText(err)}`));
    }
  }
  const { keys, problems } = ladder(files);
  if (mode === '--keys') {
    const used = [...keys].sort(([a], [b]) => (a < b ? -1 : 1));
    for (const line of [...unread, ...used.map(([key, of]) => `${shellWord(key.slice(0, 80))} ${of.length}: ${of.map(shellWord).join(', ')}`)]) console.log(line);
    return unread.length ? 1 : 0;
  }
  // The lines of the files in the order of their names, whatever is wrong with them.
  const wrong = [...unread, ...[...problems].map(([name, problem]) => failure(name, problem))];
  const bad = problems.size + names.length - files.length;
  for (const line of wrong.sort()) console.log(line);
  console.log(wrong.length ? `LIBRARY FAIL ${bad}/${names.length}` : `LIBRARY OK ${names.length} lessons, ${keys.size} keys`);
  return wrong.length ? 1 : 0;
}

if (mode !== undefined) process.exit(library());

const ITEM = path.resolve(itemArg);
const LESSON = /\bLesson( for [^:]+)?:/;
const DATE = /\d{4}-\d{2}-\d{2}/;
const HEADER = ['date', 'lesson', 'route', 'where', 'reason'];
const MIN_ROW_LESSON = 10;
const isFile = (f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile() === true;
const read = (f) => fs.readFileSync(f, 'utf8').replace(/^﻿/, '');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const head = (s) => s.slice(0, 40).trimEnd();

const lines = [];
let failed = false;
const out = (ok, text) => { lines.push(`${ok ? 'PASS' : 'FAIL'} ${text}`); if (!ok) failed = true; };
const finish = (routed, total) => {
  // The problems first, as the compliance step keeps only the start of what is printed.
  if (lines.length) console.log([...lines].sort((a, b) => a.startsWith('PASS') - b.startsWith('PASS')).join('\n'));
  console.log(`LESSONS ${failed ? 'FAIL' : 'OK'} ${routed}/${total} routed`);
  process.exit(failed ? 1 : 0);
};

// Cells of one table line: split on unescaped `|`, `\|` is a literal pipe, empty cells stay.
function cells(line) {
  const s = line.trim();
  const out = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; }
    else if (s[i] === '|') { out.push(cur); cur = ''; }
    else cur += s[i];
  }
  out.push(cur);
  if (s.startsWith('|')) out.shift();
  if (s.endsWith('|') && !s.endsWith('\\|')) out.pop();
  return out.map((c) => c.trim());
}

// Rows of the first table whose header is exactly Date, Lesson, Route, Where, Reason.
function routingRows(text) {
  const all = text.split(/\r?\n/);
  const start = all.findIndex((l) => l.trim().startsWith('|') && cells(l).map((c) => c.toLowerCase()).join('|') === HEADER.join('|'));
  if (start < 0) return [];
  const rows = [];
  for (let i = start + 1; i < all.length && all[i].trim().startsWith('|'); i++) {
    if (i === start + 1 && /^\|?[\s:|-]+\|?$/.test(all[i].trim())) continue;
    rows.push(cells(all[i]));
  }
  return rows;
}

const todoFile = path.join(ITEM, 'TODO.md');
if (!isFile(todoFile)) { out(false, `${itemArg} | TODO.md missing`); finish(0, 0); }

const lessons = [];
for (const line of read(todoFile).split(/\r?\n/)) {
  const m = LESSON.exec(line);
  if (m) lessons.push({ date: DATE.exec(line)?.[0], text: norm(line.slice(m.index + m[0].length)) });
}
const routingFile = path.join(ITEM, 'LESSONS.md');
const rows = isFile(routingFile) ? routingRows(read(routingFile)).map((c) => ({ c, date: c[0], lesson: norm(c[1] ?? ''), route: (c[2] ?? '').toLowerCase(), where: c[3] ?? '', reason: c[4] ?? '' })) : [];

// A row is judged on its own first; only well-formed rows take part in matching.
const usable = [];
for (const r of rows) {
  const label = `row ${r.date} ${head(r.lesson)}`;
  if (r.c.length !== HEADER.length) out(false, `${label} | expected ${HEADER.length} cells, got ${r.c.length}`);
  else if (r.lesson.length < MIN_ROW_LESSON) out(false, `${label} | Lesson cell is under ${MIN_ROW_LESSON} characters`);
  else usable.push(r);
}

// Route-specific proof; returns the problem as text, or null when the row holds up.
function routeProblem(r) {
  if (r.route === 'kaizen') {
    if (!r.where) return 'Where is empty';
    const dir = path.join(ROOT, 'lessons');
    const file = path.resolve(ROOT, r.where);
    const rel = path.relative(dir, file);
    const outside = (p) => !p || p === '..' || p.startsWith(`..${path.sep}`) || path.isAbsolute(p);
    if (outside(rel)) return `Where ${r.where} is outside lessons/`;
    if (!isFile(file)) return `Where ${r.where} file missing`;
    // A link or junction inside lessons/ must not lead out of it.
    if (outside(path.relative(fs.realpathSync(dir), fs.realpathSync(file)))) return `Where ${r.where} is outside lessons/`;
    const { lacks, adoption } = lessonProblems(read(file));
    const problem = adoption ?? lacks;
    return problem ? `${r.where} ${problem}` : null;
  }
  if (r.route === 'project') {
    if (!r.where) return 'Where is empty';
    const file = path.resolve(ITEM, r.where);
    if (!isFile(file)) return `Where ${r.where} file missing`;
    if (fs.realpathSync(file) === fs.realpathSync(routingFile)) return 'Where is the routing file';
    return norm(read(file)).includes(r.lesson) ? null : `Where ${r.where} does not contain the lesson`;
  }
  if (r.route === 'dropped') return r.reason ? null : 'Reason is empty';
  return `unknown route "${r.route}"`;
}

const hitsOf = (l) => (l.date ? usable.filter((r) => r.date === l.date && l.text.startsWith(r.lesson)) : []);
const uses = new Map();
for (const l of lessons) for (const r of hitsOf(l)) uses.set(r, (uses.get(r) ?? 0) + 1);
const matched = new Set(uses.keys());
let routed = 0;
for (const l of lessons) {
  const label = `${l.date ?? '(no date)'} ${head(l.text)}`;
  if (!l.date) { out(false, `${label} | no date on the Lesson line`); continue; }
  const hits = hitsOf(l);
  if (hits.length === 0) { out(false, `${label} | unrouted: no row in LESSONS.md`); continue; }
  if (hits.length > 1) { out(false, `${label} | ambiguous: matches ${hits.length} rows`); continue; }
  if (uses.get(hits[0]) > 1) { out(false, `${label} | shares its row with ${uses.get(hits[0]) - 1} other lesson(s)`); continue; }
  const problem = routeProblem(hits[0]);
  if (problem) out(false, `${label} | ${problem}`);
  else { out(true, `${label} -> ${hits[0].route}`); routed++; }
}
for (const r of usable) if (!matched.has(r)) out(false, `row ${r.date} ${head(r.lesson)} | orphan row: no lesson in TODO.md matches`);

finish(routed, lessons.length);
