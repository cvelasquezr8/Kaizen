// Keeps the status lines of an item README in step with its STATUS.md board.
// Usage: node readme-status.mjs <item-dir>   (exit 0 done or nothing to do, 2 unreadable STATUS.md)
// Sets `Updated:` to the latest Updated date of the done rows and writes one `Board:` line right after it. Every other
// byte of the README stays as it was (line endings included), and nothing is written when nothing would change.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findColumns, plain } from '../../hooks/lib/board-rows.mjs';

const TASK_ID = /^[A-Za-z]+\d+[A-Za-z0-9-]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// First token of the Task cell that looks like an id (letters then digits), without surrounding punctuation or emoji.
// Same rule as the task-close-check hook; the compliance tool imports it from here.
export const taskId = (cell) => cell.split(/\s+/).map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')).find((t) => TASK_ID.test(t));

// Throws when STATUS.md cannot be read. Returns { wrote, message }.
export function syncReadme(itemDir) {
  const board = fs.readFileSync(path.join(itemDir, 'STATUS.md'), 'utf8');
  const cols = findColumns(board, true);
  const done = (cols?.rows ?? []).filter((c) => plain(c[cols.state] ?? '') === 'done' && DATE.test(plain(c[cols.updated] ?? '')));
  if (!done.length) return { wrote: false, message: 'no done row with an Updated date in STATUS.md: README not changed' };
  const date = done.map((c) => plain(c[cols.updated])).reduce((a, b) => (b > a ? b : a));
  // The last board row among those with the latest date.
  const last = done.filter((c) => plain(c[cols.updated]) === date).at(-1);
  const count = { done: 0, 'in progress': 0, pending: 0, other: 0 };
  for (const c of cols.rows) { const s = plain(c[cols.state] ?? ''); count[Object.hasOwn(count, s) ? s : 'other']++; }
  const line = `Board: ${count.done} done, ${count['in progress']} in progress, ${count.pending} pending, ${count.other} other; last close ${taskId(last[cols.task] ?? '') ?? plain(last[cols.task] ?? '')} ${date}`;

  const file = path.join(itemDir, '00-README.md');
  // Read as latin1 so every byte survives the rewrite, valid UTF-8 or not; the lines written are ASCII.
  let text;
  try { text = fs.readFileSync(file, 'latin1'); } catch (e) {
    if (e.code === 'ENOENT') return { wrote: false, message: 'no 00-README.md: nothing to sync' };
    throw e;
  }
  // Only the header (before the first `## ` heading) is read and rewritten; the sections below stay as they are.
  const cut = /^## /m.exec(text)?.index ?? text.length;
  const header = text.slice(0, cut);
  const at = /^Updated:[^\r\n]*/m.exec(header);
  if (!at) return { wrote: false, message: 'no Updated: line in the header of 00-README.md: README not changed' };
  const before = header.slice(0, at.index).replace(/^Board:[^\r\n]*\r?\n/gm, '');
  const tail = header.slice(at.index + at[0].length);
  const eol = /^\r?\n/.exec(tail)?.[0] ?? /\r?\n/.exec(text)?.[0] ?? '\n';
  // Every Board line of the header goes, with its line break; the new one follows Updated.
  const next = `${before}Updated: ${date}${eol}${line}${tail.replace(/\r?\nBoard:[^\r\n]*/g, '')}${text.slice(cut)}`;
  if (next === text) return { wrote: false, message: 'README status already up to date' };
  fs.writeFileSync(file, Buffer.from(next, 'latin1'));
  return { wrote: true, message: `README status synced to ${date}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir || process.argv.length > 3) { console.error('usage: node readme-status.mjs <item-dir>'); process.exit(2); }
  try {
    console.log(syncReadme(dir).message);
  } catch (e) {
    console.error(`readme-status: ${e.message}`);
    process.exit(2);
  }
}
