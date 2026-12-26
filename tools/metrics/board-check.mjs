// Compares the tasks the ledger of an item records as closed with their State on the item board. Read only.
// Usage: node metrics.mjs board-check <item-dir>   (exit 0 every closed task is done or dropped, 1 mismatch or unreadable)
import fs from 'node:fs';
import path from 'node:path';
import { findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { readLedger } from './ledger.mjs';

const SETTLED = ['done', 'dropped'];

// A row is the task named by its first word that holds a letter or digit: a marker in front is skipped and an id named
// later in the cell is never taken. The word keeps the characters the ledger accepts in a task id, less one closing dot,
// which punctuates the cell (a closing colon or comma is not an id character).
export const rowId = (cell) => plain(cell).split(/\s+/).find((w) => /[A-Za-z0-9]/.test(w))?.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9._-]+$/g, '').replace(/\.$/, '');

// Board text with its control characters escaped, so that a cell cannot rewrite a printed line on a terminal.
const shown = (text) => text.replace(/\p{Cc}/gu, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

export function boardCheck(dir) {
  let cols;
  let ledger;
  try {
    // The same table as the compliance tool.
    cols = findColumns(fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'), true);
    if (!cols) throw new Error('STATUS.md has no table with Task, State and Updated columns');
    ledger = readLedger(dir, { strict: true });
  } catch (e) {
    console.error(`board-check: ${e.message}`);
    return 1;
  }
  if (ledger.errors.length) console.error(`board-check: ${ledger.errors.length} unreadable ledger line(s), first at line ${ledger.errors[0].line}`);
  const states = new Map();
  for (const c of cols.rows) {
    const id = rowId(c[cols.task] ?? '');
    if (id) states.set(id, [...(states.get(id) ?? []), plain(c[cols.state] ?? '')]);
  }
  const closed = [...new Set(ledger.rows.filter((r) => r.kind === 'close').map((r) => r.task))];
  const settled = (id) => states.get(id)?.some((s) => SETTLED.includes(s));
  // A settled task that another row still shows in another state passes, but is told.
  for (const id of closed.filter(settled)) {
    const open = states.get(id).find((s) => !SETTLED.includes(s));
    if (open !== undefined) console.log(`NOTE ${id}: also has a row in state ${shown(open)}`);
  }
  const mismatches = closed.filter((id) => !settled(id));
  for (const id of mismatches) console.log(`MISMATCH ${id}: closed in the ledger, ${states.has(id) ? `${shown(states.get(id)[0])} on the board` : 'no row on the board'}`);
  // A line that could not be read may be a close, so nothing is called OK then.
  if (mismatches.length || ledger.errors.length) return 1;
  console.log(`BOARD-CHECK OK ${closed.length}`);
  return 0;
}
