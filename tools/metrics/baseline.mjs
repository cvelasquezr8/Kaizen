// The start of the metrics rule for one item, `metrics/gate-baseline.json`. The rule does not ask what was done before it for
// rows nobody recorded then, so the file keeps: since, the start time; done, how many done rows each exempt id had; open,
// the last seen count of its rows that are neither done nor dropped; reopened, when a finished id was last seen reopened.
// The counts, not the Updated cell, tell an old row from a new delivery, so a board needs no migration.
import fs from 'node:fs';
import path from 'node:path';
import { boardRows, findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { rowId } from './board-check.mjs';
import { readLedger } from './ledger.mjs';

const NAME = 'gate-baseline.json';
const baselinePath = (dir) => path.join(dir, 'metrics', NAME);
// The rows that say a finished task was worked on again.
const REWORK = ['audit', 'correction', 'owner-correction'];
const ITEM_FOLDER = /^\d{3} - /;

const TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
// Date.parse moves a day that does not exist into the next month, so the day is checked on its own.
export function isStartTime(value) {
  const m = typeof value === 'string' && TIME.exec(value);
  return Boolean(m) && !Number.isNaN(Date.parse(value)) && !Number.isNaN(Date.parse(m[1])) && new Date(m[1]).toISOString().startsWith(m[1]);
}

// The task id of a Task cell, as the close hook reads it: the first word that is letters then digits, else the first word
// as the board check reads it.
const TASK_ID = /^[A-Za-z]+\d+[A-Za-z0-9-]*$/;
export const boardId = (cell) => cell.split(/\s+/).map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')).find((t) => TASK_ID.test(t)) ?? rowId(cell);

// An id can be any word of a cell, `constructor` included, so only own keys count.
const at = (counts, id) => (Object.hasOwn(counts, id) ? counts[id] : 0);

// How many rows of each id of the main table are done, dropped or open (any other state).
function boardCounts(boardText) {
  const counts = { done: new Map(), dropped: new Map(), open: new Map() };
  const cols = findColumns(boardText);
  for (const row of cols?.rows ?? []) {
    const id = boardId(row[cols.task] ?? '');
    if (!id) continue;
    const state = plain(row[cols.state] ?? '').replace(/[^A-Za-z]/g, '').toLowerCase();
    const list = counts[state === 'done' || state === 'dropped' ? state : 'open'];
    list.set(id, (list.get(id) ?? 0) + 1);
  }
  return Object.fromEntries(Object.entries(counts).map(([state, list]) => [state, Object.fromEntries(list)]));
}

export const doneCounts = (boardText) => boardCounts(boardText).done;

const outside = (base, target) => {
  const to = path.relative(fs.realpathSync(base), fs.realpathSync(target));
  return to.startsWith('..') || path.isAbsolute(to);
};
// A baseline that is a link, or that stands outside the item folder, is neither read nor written.
const linked = (dir, file) => fs.lstatSync(file).isSymbolicLink() || outside(dir, file);

const isMap = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const mapOf = (v, test) => isMap(v) && Object.values(v).every(test);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const unreadable = (why) => new Error(`baseline unreadable: ${why}`);

// The baseline of the item, or null when it has none. One that is there and cannot be used throws: the reason names no
// content of the file.
export function readBaseline(dir) {
  const file = baselinePath(dir);
  let text;
  try {
    if (linked(dir, file)) throw unreadable('is a link');
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err.code ? unreadable(err.code) : err;
  }
  let found;
  // A byte order mark is what Windows PowerShell writes.
  try { found = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw unreadable('not JSON'); }
  const { since, done, open, reopened } = found ?? {};
  if (!isStartTime(since) || !mapOf(done, isCount) || !mapOf(open, isCount) || !mapOf(reopened, isStartTime)) throw unreadable('wrong shape');
  return { since, done, open, reopened };
}

// Written whole, through a temporary file, and never through a link that leaves the item folder.
export function writeBaseline(dir, { since, done, open, reopened }) {
  const folder = path.join(dir, 'metrics');
  const file = baselinePath(dir);
  fs.mkdirSync(folder, { recursive: true });
  if (outside(dir, folder) || (fs.existsSync(file) && linked(dir, file))) throw new Error(`metrics/${NAME} is a link`);
  const temp = `${file}.${process.pid}.tmp`;
  // `wx` fails on a file or link already there instead of writing through it.
  fs.writeFileSync(temp, `${JSON.stringify({ since, done, open, reopened })}\n`, { flag: 'wx' });
  try {
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

// Whether the rule covers the id: it has more done rows than its baseline, or an audit, correction or owner-correction row
// written after the start, and no row of it is still open.
export function inScope(id, { count, baseline, ledger }) {
  if (at(baseline.open, id)) return false;
  if (count > at(baseline.done, id)) return true;
  const start = Date.parse(baseline.since);
  return ledger.some((x) => x.task === id && REWORK.includes(x.kind) && Date.parse(x.time) > start);
}

const closed = (ledger, id) => ledger.some((x) => x.kind === 'close' && x.task === id);

// The first baseline of an item. exempt(id) says whether the done rows of an id were done before the start. An id that is
// open now and was finished once counts as reopened at the start.
function firstBaseline(counts, { since, ledger, exempt }) {
  const done = Object.fromEntries(Object.entries(counts.done).filter(([id]) => exempt(id)));
  const finished = Object.keys(counts.open).filter((id) => Object.hasOwn(counts.done, id) || closed(ledger, id));
  return { since, done, open: counts.open, reopened: Object.fromEntries(finished.map((id) => [id, since])) };
}

// The baseline brought up to the board. A count comes down only while a row of the id is still there and not done: a row
// that left the board whole says nothing. A new open row of a finished id sets the time it was seen.
function advance({ since, done, open, reopened }, counts, ledger) {
  const lowered = Object.fromEntries(Object.entries(done).map(([id, n]) => [id, at(counts.open, id) || at(counts.dropped, id) ? Math.min(n, at(counts.done, id)) : n]));
  const now = new Date().toISOString();
  const seen = Object.entries(counts.open).filter(([id, n]) => n > at(open, id) && (Object.hasOwn(done, id) || closed(ledger, id))).map(([id]) => [id, now]);
  return { since, done: lowered, open: counts.open, reopened: { ...reopened, ...Object.fromEntries(seen) } };
}

// Equal values, in whatever order the keys stand.
const stable = (baseline) => JSON.stringify(baseline, (key, v) => (isMap(v) ? Object.fromEntries(Object.entries(v).sort()) : v));

// The baseline of an item at a Stop: read, or made when the item has none, brought up to the board and written when a value
// changes. before: the ledger rows as they were before this Stop wrote any, so that a row it just wrote does not make an old
// task look new. ledger: the rows now. A table split by a stray row is not to be trusted: nothing is written or lowered.
export function stopBaseline(dir, { board, before, ledger, since }) {
  const counts = boardCounts(board);
  const stray = boardRows(board).stray > 0;
  const stored = readBaseline(dir);
  const start = Date.parse(since);
  // Done before the start: the id has rows, and every one is older than it.
  const exempt = (id) => {
    const mine = before.filter((x) => x.task === id);
    return mine.length > 0 && mine.every((x) => Date.parse(x.time) < start);
  };
  let next = stored;
  if (!stored) next = firstBaseline(counts, { since, ledger: before, exempt });
  else if (!stray) next = advance(stored, counts, ledger);
  if (!stray && (!stored || stable(stored) !== stable(next))) writeBaseline(dir, next);
  return { ...next, open: counts.open };
}

// Writes the baseline of every item with a board under the items root and its items-resolved folder, every done row counted
// as done before the start. An existing one is kept. Returns how many boards there are, how many have a usable baseline
// now and, for each that has none, why.
export function writeBaselines(root, since) {
  const rootReal = fs.realpathSync(root);
  const out = { boards: 0, written: 0, failed: [] };
  for (const parent of [root, path.join(root, 'items-resolved')]) {
    let entries;
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT' && parent !== root) continue;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !ITEM_FOLDER.test(entry.name)) continue;
      const dir = path.join(parent, entry.name);
      try {
        if (outside(rootReal, dir)) throw new Error('outside the items root');
        let board;
        try { board = fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
        if (!findColumns(board)) continue;
        out.boards++;
        if (!readBaseline(dir)) {
          // A table split by a stray row would count too few done rows, and the rest would look new after its repair.
          if (boardRows(board).stray) throw new Error('task rows outside the main table, fix the board first');
          const ledger = readLedger(dir, { strict: true }).rows;
          writeBaseline(dir, firstBaseline(boardCounts(board), { since, ledger, exempt: () => true }));
        }
        out.written++;
      } catch (err) {
        out.failed.push({ name: entry.name, error: err });
      }
    }
  }
  return out;
}
