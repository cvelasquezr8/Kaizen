// The start of the metrics rule for one item, `metrics/gate-baseline.json`. The rule does not ask what was done before it for
// rows nobody recorded then, so the file keeps: since, the start time; done, for each id seen finished, how many of its done
// rows are exempt; open, the last seen count of its rows that are neither done nor dropped; reopened, when a finished id was
// last seen reopened. The counts, not the Updated cell, tell an old row from a new delivery, so a board needs no migration.
// Whoever the rule checks can edit the file, so each write is also a `baseline` ledger row holding all of it: the last such
// row is the truth, the file is a copy, and a file that differs is not used.
import fs from 'node:fs';
import path from 'node:path';
import { boardRows, findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { rowId } from './board-check.mjs';
import { lastBaseline as lastRecord, readLedger, recordMany, REWORK } from './ledger.mjs';

const NAME = 'gate-baseline.json';
const baselinePath = (dir) => path.join(dir, 'metrics', NAME);
const LINKED = `metrics/${NAME} is a link`;
// An error about the baseline itself: the hook also logs it, so that an item left unjudged leaves a lasting record.
const broken = (message) => Object.assign(new Error(message), { baseline: true });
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

// Whether a task row stands outside the main table. The shared reader looks for one only on lines that start with a pipe,
// and a table without outer pipes splits the same way, so every line that holds a pipe is given one first; fence lines stay.
const isSplit = (boardText) => boardRows(boardText.replace(/^(?![ \t]*(?:\||`{3}|~{3}))(?=.*\|)/gm, '| ')).stray > 0;

export const doneCounts = (boardText) => boardCounts(boardText).done;
// Every id the main table has a row for, whatever its state.
export const boardIds = (boardText) => new Set(Object.values(boardCounts(boardText)).flatMap(Object.keys));

const outside = (base, target) => {
  const to = path.relative(fs.realpathSync(base), fs.realpathSync(target));
  return to.startsWith('..') || path.isAbsolute(to);
};
// A baseline that is a link, or that stands outside the item folder, is neither read nor written.
const linked = (dir, file) => fs.lstatSync(file).isSymbolicLink() || outside(dir, file);

// The lock, the ledger row and the file are all written under metrics/: none of them may leave the item folder.
function refuseLinks(dir, { file = true } = {}) {
  const targets = [[path.join(dir, 'metrics'), outside], [path.join(dir, 'metrics', 'ledger.jsonl'), outside], ...(file ? [[baselinePath(dir), linked]] : [])];
  for (const [target, leaves] of targets) {
    try { if (leaves(dir, target)) throw broken(LINKED); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

const isMap = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const mapOf = (v, test) => isMap(v) && Object.values(v).every(test);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const unreadable = (why) => broken(`baseline unreadable: ${why}`);

// The baseline file of the item, or null when it has none. One that is there and cannot be used throws: the reason names no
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

// Equal values give equal text, in whatever order the keys stand. Keys are compared alone: an id can be any word, `toString`
// included, and sorting whole entries would turn their objects into text.
const stable = (value) => JSON.stringify(value, (key, v) => (isMap(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
// What a baseline file and a baseline ledger row both hold.
const valuesOf = ({ since, done, open, reopened }) => ({ since, done, open, reopened });
const same = (a, b) => stable(valuesOf(a)) === stable(valuesOf(b));

// Why the file is not used, or null: the last baseline row of the ledger holds what the file must hold.
function whyIgnored(stored, record) {
  if (!record) return stored ? 'no ledger row records the file' : null;
  if (!stored) return 'the file is missing';
  return same(record, stored) ? null : 'the file differs from its ledger row';
}

// The file, written whole through a temporary one.
function saveFile(dir, { since, done, open, reopened }) {
  const file = baselinePath(dir);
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

// Every write of a baseline: under the ledger lock, the file and then the ledger row that holds the same. make(ledger) gets
// what the ledger holds under the lock and gives nothing, or { next, fileStays }: a file that is not used is left as it is
// and only the row moves on.
function underLock(dir, make) {
  recordMany(dir, 'baseline', (ledger) => {
    const made = make(ledger);
    if (!made) return [];
    if (!made.fileStays) saveFile(dir, made.next);
    return [valuesOf(made.next)];
  });
}

export function writeBaseline(dir, baseline) {
  refuseLinks(dir);
  underLock(dir, () => ({ next: baseline }));
}

// The row that records what the owner corrected. Writing it down is no rework, so such a row alone never denies an exemption:
// for a task in scope it counts like the other rework rows.
const RECORD_ONLY = 'owner-correction';

// Whether the rule covers the id: it has more done rows than its baseline, or an audit or correction row written after the
// start, and no row of it is still open.
export function inScope(id, { count, baseline, ledger }) {
  if (at(baseline.open, id)) return false;
  if (count > at(baseline.done, id)) return true;
  const start = Date.parse(baseline.since);
  return ledger.some((x) => x.task === id && REWORK.includes(x.kind) && x.kind !== RECORD_ONLY && Date.parse(x.time) > start);
}

const closed = (ledger, id) => ledger.some((x) => x.kind === 'close' && x.task === id);

// The first baseline of an item. exempt(id) says whether the done rows of an id were done before the start; every done id
// gets a count, 0 when it is not exempt, so that it is known as finished if it opens again. An id that is open now and was
// finished once counts as reopened at the start.
function firstBaseline(counts, { since, ledger, exempt }) {
  const done = Object.fromEntries(Object.entries(counts.done).map(([id, n]) => [id, exempt(id) ? n : 0]));
  const finished = Object.keys(counts.open).filter((id) => Object.hasOwn(done, id) || closed(ledger, id));
  return { since, done, open: counts.open, reopened: Object.fromEntries(finished.map((id) => [id, since])) };
}

// The baseline brought up to the board. An id first seen done gets a count of 0. A count comes down only while a row of the
// id is still there and not done: a row that left the board whole says nothing. A new open row of a finished id sets the time
// it was seen. That time goes when the open row ends dropped and a done row of the id is still there, as nothing was delivered
// again; with no done row left, a later delivery still needs its own rows. No count of the rows at the reopening is kept, so an
// id that already had an older dropped row loses the time even when the open row ends done.
function advance({ since, done, open, reopened }, counts, ledger) {
  const known = { ...Object.fromEntries(Object.keys(counts.done).map((id) => [id, 0])), ...done };
  const lowered = Object.fromEntries(Object.entries(known).map(([id, n]) => [id, at(counts.open, id) || at(counts.dropped, id) ? Math.min(n, at(counts.done, id)) : n]));
  const now = new Date().toISOString();
  const seen = Object.entries(counts.open).filter(([id, n]) => n > at(open, id) && (Object.hasOwn(known, id) || closed(ledger, id))).map(([id]) => [id, now]);
  const kept = Object.entries(reopened).filter(([id]) => !(at(open, id) && !at(counts.open, id) && at(counts.dropped, id) && at(counts.done, id)));
  return { since, done: lowered, open: counts.open, reopened: Object.fromEntries([...kept, ...seen]) };
}

// Proof that an id was done before the start, for an item with no usable baseline: a close row written before it, and no row
// of the id since, an owner-correction row apart. Any other row only shows that the task was planned or worked on.
const doneBefore = (ledger, start) => (id) => {
  const mine = ledger.filter((x) => x.task === id && x.kind !== RECORD_ONLY);
  return mine.some((x) => x.kind === 'close') && mine.every((x) => Date.parse(x.time) < start);
};

// The baseline of an item at a Stop: read, or made when the item has none, brought up to the board and written when a value
// changes. The last ledger row is what is judged by. A file that differs from it, is missing or cannot be read is left as it
// is, `ignored` says why, and the values move on in the ledger alone, so that a task reopened meanwhile is still known. With no
// row at all, a file that is unrecorded or cannot be read is not used and nothing is written: close rows before the start are
// then the only proof, so a bad file never switches the check off. `damaged` is the line of a baseline row that does not read back, `damagedMeasure` of a measure row. A table split by a stray row is not to be trusted:
// nothing is written or lowered. A write reads the board, the ledger and the file again under the ledger lock, so that two
// Stops cannot undo each other. A write that fails never throws: `unsaved` holds why, and what was computed still judges.
// Returns the board and ledger rows it judged by.
export function stopBaseline(dir, { readBoard, since }) {
  const look = ({ rows, errors }) => {
    const board = readBoard();
    const counts = boardCounts(board);
    const split = isSplit(board);
    const record = lastRecord(rows);
    let stored = null;
    let unread;
    try {
      stored = readBaseline(dir);
    } catch (err) {
      unread = err.message;
    }
    const ignored = unread ?? whyIgnored(stored, record);
    let next;
    if (record) next = split ? valuesOf(record) : advance(valuesOf(record), counts, rows);
    else next = firstBaseline(counts, { since, ledger: rows, exempt: doneBefore(rows, Date.parse(since)) });
    const changed = !split && (record ? !same(record, next) : !ignored);
    const damagedAt = (kind) => errors.find((e) => e.kind === kind)?.line ?? null;
    return { board, ledger: rows, baseline: { ...next, open: counts.open }, ignored, damaged: damagedAt('baseline'), damagedMeasure: damagedAt('measure'), write: changed ? { next, fileStays: Boolean(ignored) } : null };
  };
  let seen = look(readLedger(dir, { strict: true }));
  if (seen.write) {
    try {
      refuseLinks(dir, { file: !seen.write.fileStays });
      underLock(dir, (ledger) => (seen = look(ledger)).write);
    } catch (err) {
      // Whatever stops the write, a read-only file or a lock that cannot be taken, must not stop the check with it.
      seen.unsaved = err;
    }
  }
  return seen;
}

// Writes the baseline of every item with a board under the items root and its items-resolved folder, every done row counted
// as done before the start unless the ledger has a row of its id after it, an owner-correction row apart. A recorded baseline
// is never written again.
// Returns how many boards there are, how many have a usable baseline now and, for each that has none, why.
export function writeBaselines(root, since) {
  const rootReal = fs.realpathSync(root);
  const start = Date.parse(since);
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
        const readBoard = () => fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8');
        let board;
        try { board = readBoard(); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
        if (!findColumns(board)) continue;
        out.boards++;
        refuseLinks(dir);
        underLock(dir, ({ rows, errors }) => {
          const stored = readBaseline(dir);
          const record = lastRecord(rows);
          if (record) {
            if (whyIgnored(stored, record)) throw new Error('its baseline is already recorded and the file does not match it');
            return null;
          }
          if (errors.some((e) => e.kind === 'baseline')) throw new Error('its baseline row in the ledger is damaged');
          if (stored) throw new Error('its baseline file has no ledger row, remove the file first');
          const now = readBoard();
          // A table split by a stray row would count too few done rows, and the rest would look new after its repair.
          if (isSplit(now)) throw new Error('task rows outside the main table, fix the board first');
          const exempt = (id) => !rows.some((x) => x.task === id && x.kind !== RECORD_ONLY && Date.parse(x.time) > start);
          return { next: firstBaseline(boardCounts(now), { since, ledger: rows, exempt }) };
        });
        out.written++;
      } catch (err) {
        out.failed.push({ name: entry.name, error: err });
      }
    }
  }
  return out;
}
