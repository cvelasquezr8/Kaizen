// One read-only picture of an item for the hub viewer: its board, its audit board, the workers in CLI panes, the pane events and
// the machine. It reads the item folder and the pane records, writes nothing and takes no lock.
import fs from 'node:fs';
import nodeOs from 'node:os';
import path from 'node:path';
import { boardRows, cells, findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { taskId } from '../compliance/readme-status.mjs';
import { canonPath, defaultHubDir, readRecords } from '../hub/records.mjs';

// State word of a State cell to the key that counts it.
const COUNT_KEYS = { done: 'done', 'in progress': 'inProgress', question: 'question', blocked: 'blocked', pending: 'pending', dropped: 'dropped', other: 'other' };
const CLOSED_FOR_MS = 12 * 3600 * 1000;
// How far after `now` a close may be dated: the log is read after `now` is taken, and clocks drift a little.
const AHEAD_MS = 60 * 1000;
const EVENT_TAIL = 50;

// Signal 0 sends nothing: it only asks whether the process exists. EPERM means it does, under another user.
const processExists = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

const counted = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const gb = (bytes) => Math.round((bytes / 1024 ** 3) * 10) / 10;

// `fallback` only for a file or folder that is not there; any other error is the caller's to see.
const orMissing = (read, fallback) => { try { return read(); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } };
const readText = (file) => orMissing(() => fs.readFileSync(file, 'utf8'), null);
const codeError = (code, message) => Object.assign(new Error(message), { code });

// The text inside the first parentheses, whatever they nest; '' when there are none or they are never closed.
function noteOf(cell) {
  const open = cell.indexOf('(');
  let depth = 0;
  for (let i = open; i >= 0 && i < cell.length; i += 1) {
    if (cell[i] === '(') depth += 1;
    else if (cell[i] === ')') {
      depth -= 1;
      if (depth === 0) return cell.slice(open + 1, i).trim();
    }
  }
  return '';
}

// The task table of a board text as `{ rows, counts, stray }`, or null when it has none. What was skipped or looks wrong is
// added to `warnings` after `prefix`: a row cut short is a half-saved board, a long one holds an unescaped pipe.
function parseBoard(text, warnings, prefix = '') {
  const columns = findColumns(text);
  if (!columns) return null;
  const header = cells(text.split(/\r?\n/)[columns.at]).map((c) => plain(c).toLowerCase());
  const expected = header.indexOf('expected');
  const detail = header.indexOf('detail');
  const counts = { done: 0, inProgress: 0, question: 0, blocked: 0, pending: 0, dropped: 0, other: 0, total: 0 };
  const rows = [];
  let short = 0;
  let long = 0;
  for (const row of columns.rows) {
    if (row.length < header.length) { short += 1; continue; }
    if (row.length > header.length) long += 1;
    const word = plain(row[columns.state]).split('(')[0].trim().toLowerCase();
    const state = Object.hasOwn(COUNT_KEYS, word) ? word : 'other';
    counts[COUNT_KEYS[state]] += 1;
    if (state !== 'dropped') counts.total += 1;
    rows.push({
      id: taskId(row[columns.task]) ?? '',
      task: row[columns.task],
      state,
      note: noteOf(row[columns.state]),
      validator: row[columns.validator] ?? '',
      expected: row[expected] ?? '',
      detail: row[detail] ?? '',
      updated: row[columns.updated] ?? '',
    });
  }
  const { stray } = boardRows(text);
  if (short) warnings.push(`${prefix}${counted(short, 'short row', 'short rows')} skipped`);
  if (long) warnings.push(`${prefix}${counted(long, 'long row', 'long rows')}`);
  if (stray) warnings.push(`${prefix}${counted(stray, 'row', 'rows')} outside the table`);
  return { rows, counts, stray };
}

// Every readable line of the event log, oldest first.
function readEvents(itemDir, warnings) {
  const events = [];
  let bad = 0;
  const lines = (readText(path.join(itemDir, 'hub', 'events.jsonl')) ?? '').split(/\r?\n/);
  // Blank lines at the very end are not lines; a blank one before the end is a bad one. Every other line stays as written:
  // trimming it would let through what is not JSON.
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  for (const line of lines) {
    try {
      const { time, event, task } = JSON.parse(line);
      if ([time, event, task].every((v) => typeof v === 'string')) events.push({ time, event, task });
      else bad += 1;
    } catch { bad += 1; }
  }
  if (bad) warnings.push(counted(bad, 'bad event line', 'bad event lines'));
  return events;
}

// One worker per pane record of this item.
function recordWorkers({ itemDir, hubDir, now, isAlive, warnings }) {
  const item = canonPath(itemDir);
  const workers = [];
  for (const { file, record } of readRecords(hubDir)) {
    if (!record) { warnings.push(`broken record ${path.basename(file)}`); continue; }
    // A folder that cannot be compared matches nothing, so the pane of another item is never listed.
    if (item === null || canonPath(record.item) !== item) continue;
    const { task, state, col, row, opened, shellPid, claudePid } = record;
    let pane = state === 'ready' ? 'live' : state;
    // Nothing clears the record of a process that died, so a pane with none of its processes left is dead.
    if ((state === 'ready' || state === 'orphan') && !(claudePid !== undefined && isAlive(claudePid)) && !isAlive(shellPid)) pane = 'dead';
    workers.push({ task, pane, col, row, opened, closed: null, elapsedMs: now - Date.parse(opened) });
  }
  return workers.sort((a, b) => Date.parse(b.opened) - Date.parse(a.opened));
}

// The last event and the last open time of every task in the log, by lower-case task.
function eventsByTask(events) {
  const tasks = new Map();
  for (const event of events) {
    const key = event.task.toLowerCase();
    const seen = tasks.get(key) ?? { opened: null };
    seen.last = event;
    if (event.event === 'open') seen.opened = event.time;
    tasks.set(key, seen);
  }
  return tasks;
}

// One worker per pane of this item closed in the last 12 hours: a close removes its record, so only the log still knows it.
function closedWorkers(tasks, recorded, now) {
  const workers = [];
  for (const [key, { last, opened }] of tasks) {
    const age = now - Date.parse(last.time);
    // A time that does not parse gives no age and fails both bounds.
    if (recorded.has(key) || last.event !== 'close' || !(age >= -AHEAD_MS && age < CLOSED_FOR_MS)) continue;
    const elapsedMs = opened === null ? null : Date.parse(last.time) - Date.parse(opened);
    workers.push({ task: last.task, pane: 'closed', col: null, row: null, opened, closed: last.time, elapsedMs });
  }
  return workers.sort((a, b) => Date.parse(b.closed) - Date.parse(a.closed));
}

// A pane task as the board and the report files name it: without the item prefix, and with a `-r<n>` correction round apart.
function workerId(task, itemId) {
  const prefix = `${itemId}-`;
  // With the `s` flag the pattern matches any string, one with a line break included.
  const [, base, round = null] = /^(.*?)(?:-r(\d+))?$/s.exec(itemId && task.startsWith(prefix) ? task.slice(prefix.length) : task);
  return { base, round };
}

// The last row with the id; a lettered pane (`KV10b`) without a row of its own belongs to the row without the letter.
function joinRow(rows, base) {
  const byId = (id) => rows.findLast((r) => r.id.toLowerCase() === id.toLowerCase());
  return byId(base) ?? (/\d[a-z]$/.test(base) ? byId(base.slice(0, -1)) : undefined);
}

// The report of a round, or of the newest round of a pane reopened under the same name; null when there is none.
function reportName(names, { base, round }) {
  const stem = `${base}-worker-report`.toLowerCase();
  const named = (wanted) => names.find((n) => n.toLowerCase() === wanted) ?? null;
  if (round !== null) return named(`${stem}-r${round}.md`);
  const rounds = names
    .filter((n) => n.toLowerCase().startsWith(stem))
    .map((name) => ({ name, k: /^-r(\d+)\.md$/i.exec(name.slice(stem.length))?.[1] }))
    .filter((r) => r.k !== undefined)
    // As BigInt: a number cannot tell every long round apart.
    .map(({ name, k }) => ({ name, k: BigInt(k) }))
    .sort((a, b) => (a.k < b.k) - (a.k > b.k));
  return rounds[0]?.name ?? named(`${stem}.md`);
}

/**
 * The current state of the item in `itemDir` (absolute). Workers are the pane records of the item in `hubDir`, then the panes
 * it closed in the last 12 hours, each group newest first. `cpu` is the CPU load in percent, measured by the caller;
 * `isAlive(pid)` says whether a process still exists.
 * Throws an error with code `NO_STATUS` when the item has no STATUS.md and `NO_TABLE` when that file has no task table.
 */
export function snapshot({ itemDir, hubDir = defaultHubDir(), now = Date.now(), os = nodeOs, cpu = null, isAlive = processExists }) {
  const warnings = [];
  const status = readText(path.join(itemDir, 'STATUS.md'));
  if (status === null) throw codeError('NO_STATUS', `no STATUS.md in ${itemDir}`);
  const board = parseBoard(status, warnings);
  if (!board) throw codeError('NO_TABLE', `no task table in ${itemDir}`);
  const auditText = readText(path.join(itemDir, 'AUDIT.md'));
  const audit = auditText === null ? null : parseBoard(auditText, warnings, 'audit: ');

  // The folder of an item is named `<id> - <name>`.
  const folder = path.basename(itemDir);
  const [, id = '', name = folder] = /^(\S+) - (.+)$/.exec(folder) ?? [];

  const events = readEvents(itemDir, warnings);
  const tasks = eventsByTask(events);
  const recorded = recordWorkers({ itemDir, hubDir, now, isAlive, warnings });
  const closed = closedWorkers(tasks, new Set(recorded.map((w) => w.task.toLowerCase())), now);
  const reports = orMissing(() => fs.readdirSync(path.join(itemDir, 'audits')), []);
  const workers = [...recorded, ...closed].map((worker) => {
    const last = tasks.get(worker.task.toLowerCase())?.last;
    const ids = workerId(worker.task, id);
    const row = joinRow(board.rows, ids.base);
    const reportFile = reportName(reports, ids);
    return {
      ...worker,
      lastEvent: last ? { event: last.event, time: last.time } : null,
      boardState: row?.state ?? null,
      boardNote: row?.note ?? null,
      boardTask: row?.task ?? null,
      hasReport: reportFile !== null,
      reportFile,
    };
  });

  return {
    generatedAt: new Date(now).toISOString(),
    item: { id, name, dir: itemDir },
    board,
    audit,
    workers,
    events: events.slice(-EVENT_TAIL),
    machine: { freeGb: gb(os.freemem()), totalGb: gb(os.totalmem()), cpuPercent: cpu },
    warnings,
  };
}
