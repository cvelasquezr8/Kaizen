// The items worked on last, with their task counts and the memory of the machine, for a home screen. A reader of this output
// never opens the item files itself. It writes nothing.
import fs from 'node:fs';
import nodeOs from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { snapshot } from './snapshot.mjs';

const RESOLVED_DIR = 'items-resolved';
// The files whose change time says when an item was last worked on. Others, the ledger among them, change without any work.
const BOARD_FILES = ['STATUS.md', 'TODO.md'];
const ITEM_FOLDER = /^(\d{3}) - (\S.*)$/;
const COUNTS = ['done', 'inProgress', 'question', 'blocked', 'pending', 'dropped', 'total'];
// Error code of the collector to the reason word of a warning. The text of an error is never shown: it can hold a path.
const REASONS = { NO_STATUS: 'no_status', NO_TABLE: 'no_table' };

// Thrown with a fixed text, so that the command can print it without leaking a path.
class RootError extends Error {}

const gb = (bytes) => Math.round((bytes / 1024 ** 3) * 10) / 10;

// The item folders that are children of `dir`, each with the time it was last worked on; one with no board file is left out.
function itemFolders(dir, resolved, stat) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    const missing = e.code === 'ENOENT' || e.code === 'ENOTDIR';
    if (resolved && missing) return [];
    throw new RootError(missing ? 'root not found' : 'root not readable');
  }
  const found = [];
  for (const entry of entries) {
    const match = entry.isDirectory() && ITEM_FOLDER.exec(entry.name);
    if (!match) continue;
    const itemDir = path.join(dir, entry.name);
    const times = [];
    for (const name of BOARD_FILES) {
      // A file that is not there, or whose time cannot be read, gives no time; the other one still counts.
      try { times.push(stat(path.join(itemDir, name)).mtimeMs); } catch { /* no time from this file */ }
    }
    if (times.length) found.push({ folder: entry.name, number: match[1], name: match[2], resolved, itemDir, time: Math.max(...times) });
  }
  return found;
}

const newestFirst = (a, b) => b.time - a.time || (a.folder < b.folder) - (a.folder > b.folder);

// The counts of one item and what is wrong with its board. A board that cannot be used counts as empty.
function readBoard({ itemDir, folder }, { now, os }) {
  const counts = Object.fromEntries(COUNTS.map((key) => [key, 0]));
  let result;
  try {
    result = snapshot({ itemDir, now, os });
  } catch (e) {
    return { counts, warning: { folder, reason: REASONS[e.code] ?? 'unreadable' } };
  }
  const board = result.board.counts;
  for (const key of COUNTS) counts[key] = board[key];
  // A row in a state the collector does not know is part of the total and of none of the counts.
  const warning = board.other > 0 ? { folder, reason: 'unknown_state', count: board.other } : null;
  return { counts, warning, machine: result.machine };
}

/**
 * The `limit` items of `itemsRoot` worked on last, newest first, and the totals of the items outside `items-resolved`.
 * `stat(file)` gives the change time of a board file. Throws when the root cannot be listed.
 */
export function home({ itemsRoot, limit = 3, now = Date.now(), os = nodeOs, stat = fs.statSync }) {
  const active = itemFolders(itemsRoot, false, stat);
  const all = [...active, ...itemFolders(path.join(itemsRoot, RESOLVED_DIR), true, stat)].sort(newestFirst);
  const listed = all.slice(0, limit);

  // Each board is read once: the ones that are listed, and every one outside `items-resolved` for the totals.
  const boards = new Map();
  for (const item of all) {
    if (!item.resolved || listed.includes(item)) boards.set(item, readBoard(item, { now, os }));
  }

  const totals = { activeItems: active.length, tasksOpen: 0, tasksTotal: 0, blocked: null };
  for (const [item, { counts }] of boards) {
    if (item.resolved) continue;
    totals.tasksOpen += counts.total - counts.done;
    totals.tasksTotal += counts.total;
    // The map is in listing order, so of equal blocked counts the item listed first stays.
    if (counts.blocked > (totals.blocked?.count ?? 0)) totals.blocked = { folder: item.folder, count: counts.blocked };
  }

  const machine = [...boards.values()].find((board) => board.machine)?.machine
    ?? { freeGb: gb(os.freemem()), totalGb: gb(os.totalmem()) };

  return {
    schema: 1,
    readAt: new Date(now).toISOString(),
    items: listed.map((item) => {
      const { counts } = boards.get(item);
      return {
        folder: item.folder,
        number: item.number,
        name: item.name,
        resolved: item.resolved,
        lastWorked: new Date(item.time).toISOString(),
        counts,
        state: counts.total > 0 && counts.done === counts.total ? 'complete' : 'in_progress',
      };
    }),
    totals,
    machine: { freeGb: machine.freeGb, totalGb: machine.totalGb },
    warnings: [...boards.values()].flatMap((board) => board.warning ?? []),
  };
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { root: { type: 'string' }, limit: { type: 'string' } }, strict: false });
  const fail = (reason) => {
    process.stderr.write(`home: ${reason}\n`);
    process.exitCode = 1;
  };
  // Without a value an option is `true`, not a text.
  if (typeof values.root !== 'string' || !values.root) return fail('no root given');
  const limit = values.limit ?? '3';
  if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 50) return fail('bad limit');
  try {
    process.stdout.write(`${JSON.stringify(home({ itemsRoot: values.root, limit: Number(limit) }))}\n`);
  } catch (e) {
    if (!(e instanceof RootError)) throw e;
    fail(e.message);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
