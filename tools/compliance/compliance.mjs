// Proves the Done-means artifacts of the closed tasks of an item. Read-only except with --sync-readme.
// Usage: node compliance.mjs <item-dir> [--last N | --task <id> ...] [--memory-project <p> | --no-memory]
//                            [--kaizen-root <dir>] [--sync-readme]
// Prints `PASS <id>` or one `GAP <id> <check>: <detail>` per gap for each task, `GAP item <check>: <detail>` for the item
// checks, then `COMPLIANCE OK|FAIL <item>: <n> tasks[, <g> gaps]`. Exit 0 ok, 1 gaps, 2 usage.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cells, findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { readLedger } from '../metrics/ledger.mjs';
import { syncReadme, taskId } from './readme-status.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CHECK_SCRIPTS = [['audit-table', 'skills/table-audit/check-audit.mjs'], ['lessons', 'checks/check-lessons.mjs']];
const FALLBACK = 'tools/memory-fallback/memory-fallback.mjs';

const usage = (m) => Object.assign(new Error(m), { usage: true });
const oneLine = (s, n = 200) => String(s).replace(/\s+/g, ' ').trim().slice(0, n);
const rootOf = (opt) => opt ?? process.env.KAIZEN_ROOT ?? path.resolve(here, '..', '..');

// Reports whose id list holds the id: `audits-<ids>-<kind>.md` where the dash-separated parts hold the id's own parts in a row.
// A part that follows and starts with a digit or a lowercase letter belongs to a longer id (T1-5, T1-a for T1), not to a list.
const legacyMatch = (mid, id) => {
  const parts = mid.split('-');
  const want = id.split('-');
  return parts.some((_, i) => want.every((w, k) => parts[i + k] === w) && !/^[0-9a-z]/.test(parts[i + want.length] ?? ''));
};

// The id stands alone in the title or inside a dash-joined list; a longer id (T4a, A5b-5 for A5b) does not match.
const wholeWord = (title, id) => new RegExp(`(?<![A-Za-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9]|-[0-9a-z])`).test(title);

// Memory titles of the project that hold the id, from Engram, or from the memory fallback when Engram is not installed.
// Returns { found } or { error }.
function memoryHas(id, project, root) {
  const raw = Number(process.env.KAIZEN_ENGRAM_TIMEOUT_MS);
  const timeout = Number.isSafeInteger(raw) && raw > 0 ? raw : 10000;
  const bin = process.env.KAIZEN_ENGRAM_BIN || 'engram';
  const script = /\.m?js$/.test(bin);
  const call = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout });
  const scan = (r, title) => {
    if (r.error?.code === 'ETIMEDOUT') return { error: `memory search timed out after ${timeout} ms` };
    if (r.error || r.status !== 0) return { error: `memory search failed: ${oneLine(r.error?.message ?? r.stderr)}` };
    return { found: r.stdout.split(/\r?\n/).some((l) => { const t = title(l); return t !== null && wholeWord(t, id); }) };
  };
  if (!script || fs.existsSync(bin)) {
    const r = script ? call(process.execPath, [bin, 'search', id, '--project', project, '--limit', '10']) : call(bin, ['search', id, '--project', project, '--limit', '10']);
    if (r.error?.code !== 'ENOENT') return scan(r, (l) => /^\[\d+\]\s+#\d+\s+\([^)]*\)\s+—\s+(.*)$/.exec(l)?.[1] ?? null);
  }
  const fallback = path.join(root, FALLBACK);
  if (!fs.existsSync(fallback)) return { error: `memory save not provable (no Engram binary, and ${FALLBACK} not found)` };
  return scan(call(process.execPath, [fallback, 'search', '--project', project, id]), (l) => (l.includes('\t') ? l.slice(l.indexOf('\t') + 1) : null));
}

// Gaps of one done row: [{ check, detail }].
function taskGaps(dir, id, validator, ledger, memory, root) {
  const gaps = [];
  const gap = (check, detail) => gaps.push({ check, detail });
  // A marker starts a word: `table-audit: n/a` is not `audit: n/a`.
  const marker = (name) => new RegExp(`(?<![A-Za-z0-9_-])${name}:\\s*n/a`, 'i').test(validator);
  const noAudit = marker('audit');
  const noCodex = noAudit || marker('codex');
  if (!/`[^`]+`/.test(validator)) gap('validator', 'the Validator cell holds no backtick-quoted command');

  const legacy = fs.readdirSync(dir).map((f) => /^audits-(.+)-(validator|codex)\.md$/.exec(f)).filter(Boolean);
  for (const kind of noAudit ? [] : noCodex ? ['validator'] : ['validator', 'codex']) {
    if (!fs.existsSync(path.join(dir, 'audits', `${id}-${kind}.md`)) && !legacy.some((m) => m[2] === kind && legacyMatch(m[1], id))) gap('reports', `missing audits/${id}-${kind}.md`);
  }

  const mine = ledger.filter((x) => x.task === id);
  const has = (kind) => mine.some((x) => x.kind === kind);
  const task = mine.find((x) => x.kind === 'task');
  if (!task) gap('ledger', 'no task row');
  else if (!task.estimate) gap('ledger', 'task row has no estimate');
  if (!has('tdd') && task?.type !== 'doc/method' && !marker('tdd')) gap('ledger', 'no tdd row');
  if (!has('audit') && !noAudit) gap('ledger', 'no audit row');
  if (!has('codex') && !noCodex) gap('ledger', 'no codex row');
  if (!has('close')) gap('ledger', 'no close row');

  if (memory) {
    if (!memory.project) gap('memory', 'memory save not provable (no memory project)');
    else {
      const m = memoryHas(id, memory.project, root);
      if (m.error) gap('memory', m.error);
      else if (!m.found) gap('memory', `no memory whose title holds ${id} in project ${memory.project}`);
    }
  }
  return gaps;
}

// Item-level gaps. A check script that is not found is a gap, or with onMissingScript 'skip' one `skipped` entry.
function itemGaps(dir, doneDates, root, onMissingScript) {
  const gaps = [];
  let readme = null;
  // Only the header (before the first `## ` heading) counts, the same rule as the README sync.
  try { readme = /^Updated:\s*(\d{4}-\d{2}-\d{2})/m.exec(fs.readFileSync(path.join(dir, '00-README.md'), 'utf8').split(/^## /m)[0])?.[1] ?? ''; } catch { /* no README */ }
  const last = doneDates.reduce((a, b) => (b > a ? b : a), '');
  if (last) {
    if (readme === null) gaps.push({ check: 'readme', detail: 'no 00-README.md' });
    else if (readme !== last) gaps.push({ check: 'readme', detail: `README Updated is ${readme || 'missing'}, the last close is ${last}` });
  }
  let skipped;
  for (const [check, rel] of CHECK_SCRIPTS) {
    const script = path.join(root, rel);
    if (!fs.existsSync(script)) {
      if (onMissingScript === 'skip') skipped ??= { check: 'skipped', detail: `${rel} not found` };
      else gaps.push({ check, detail: `${rel} not found` });
      continue;
    }
    const r = spawnSync(process.execPath, [script, dir], { encoding: 'utf8', timeout: 10000 });
    if (r.status !== 0) gaps.push({ check, detail: `${path.basename(rel)} exit ${r.status ?? r.error?.code}: ${oneLine(r.stdout || r.stderr || r.error?.message)}` });
  }
  return skipped ? [...gaps, skipped] : gaps;
}

// The done rows of the board (first of each id), as { id, date, validator, cells, at }, and the header width.
function readBoard(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'); } catch (e) { throw usage(`cannot read STATUS.md: ${e.message}`); }
  const cols = findColumns(text, true);
  if (!cols) throw usage('STATUS.md has no table with Task, State and Updated columns');
  const done = [];
  for (const c of cols.rows) {
    const id = taskId(c[cols.task] ?? '');
    if (id && plain(c[cols.state] ?? '') === 'done' && !done.some((d) => d.id === id)) done.push({ id, date: plain(c[cols.updated] ?? ''), validator: cols.validator >= 0 ? c[cols.validator] ?? '' : '', width: c.length, at: done.length });
  }
  return { done, width: cells(text.split(/\r?\n/)[cols.at]).length };
}

const unknownIds = (done, ids) => { for (const id of ids) if (!done.some((d) => d.id === id)) throw usage(`unknown task id (not a done row): ${id}`); };

// Checks the done rows of an item. opts: ids (these done rows) or last (the latest N), memory ({ project } or null),
// kaizenRoot, onMissingScript ('gap' or 'skip'). Throws a usage error for a missing board, and with strict for an unknown id.
export function checkItem(dir, { ids, last, memory = null, kaizenRoot, onMissingScript = 'gap', strict = false } = {}) {
  const { done, width } = readBoard(dir);
  if (strict) unknownIds(done, ids ?? []);
  // A row with no date (often a cell shifted by an unescaped pipe) ranks oldest and is reported as an item gap.
  const dated = (d) => (DATE.test(d.date) ? d.date : '');
  let picked = ids ? done.filter((d) => ids.includes(d.id)) : done;
  if (last) picked = [...picked].sort((a, b) => (dated(a) < dated(b) ? -1 : dated(a) > dated(b) ? 1 : a.at - b.at)).slice(-last).sort((a, b) => a.at - b.at);

  const root = rootOf(kaizenRoot);
  const { rows: ledger, errors } = readLedger(dir);
  const board = done.filter((d) => !DATE.test(d.date)).map((d) => ({ check: 'board', detail: `${d.id} Updated cell is not a date${d.width === width ? '' : ` (${d.width} cells, expected ${width})`}` }));
  const bad = errors.length ? [{ check: 'ledger', detail: `${errors.length} malformed ledger line(s), first at line ${errors[0].line}` }] : [];
  return {
    tasks: picked.map((d) => ({ id: d.id, gaps: taskGaps(dir, d.id, d.validator, ledger, memory, root) })),
    item: [...board, ...bad, ...itemGaps(dir, done.map((d) => d.date).filter((d) => DATE.test(d)), root, onMissingScript)],
  };
}

function parse(argv) {
  const o = { ids: [], memory: true };
  const value = (i) => { if (i >= argv.length || argv[i].startsWith('--')) throw usage(`${argv[i - 1]} needs a value`); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--last') { o.last = value(++i); if (!/^[1-9]\d*$/.test(o.last)) throw usage('--last must be a positive integer'); o.last = Number(o.last); }
    else if (a === '--task') o.ids.push(value(++i));
    else if (a === '--memory-project') o.project = value(++i);
    else if (a === '--kaizen-root') o.kaizenRoot = value(++i);
    else if (a === '--no-memory') o.memory = false;
    else if (a === '--sync-readme') o.sync = true;
    else if (a.startsWith('--')) throw usage(`unknown option: ${a}`);
    else if (o.dir === undefined) o.dir = a;
    else throw usage(`unexpected argument: ${a}`);
  }
  if (o.dir === undefined) throw usage('missing <item-dir>');
  if (o.last && o.ids.length) throw usage('use --last or --task, not both');
  return o;
}

export function main(argv) {
  try {
    const o = parse(argv);
    unknownIds(readBoard(o.dir).done, o.ids);
    if (o.sync) console.log(`SYNC ${syncReadme(o.dir).message}`);
    const project = o.project ?? process.env.KAIZEN_MEMORY_PROJECT;
    const r = checkItem(o.dir, { ids: o.ids.length ? o.ids : undefined, last: o.last, strict: true, memory: o.memory ? { project } : null, kaizenRoot: o.kaizenRoot });
    let gaps = 0;
    for (const t of r.tasks) {
      if (!t.gaps.length) console.log(`PASS ${t.id}`);
      for (const g of t.gaps) console.log(`GAP ${t.id} ${g.check}: ${g.detail}`);
      gaps += t.gaps.length;
    }
    for (const g of r.item) console.log(`GAP item ${g.check}: ${g.detail}`);
    gaps += r.item.length;
    const name = path.basename(path.resolve(o.dir));
    console.log(gaps ? `COMPLIANCE FAIL ${name}: ${r.tasks.length} tasks, ${gaps} gaps` : `COMPLIANCE OK ${name}: ${r.tasks.length} tasks`);
    return gaps ? 1 : 0;
  } catch (e) {
    console.error(`compliance: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
