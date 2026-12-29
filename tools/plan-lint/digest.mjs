// The digest of a plan: a sha256 that stays the same while an approved plan is carried out and changes with any other edit,
// so a judge report or an approval can name the plan it read. See README.md.
import { createHash } from 'node:crypto';
import { cells } from '../../hooks/lib/board-rows.mjs';
import { scan, tablesIn } from './plan-lint.mjs';

// Lines above the first section that say where the plan stands.
const STANDING = /^(?:State:|Plan v\d+)/;
// The estimate is part of the plan; what stands after it in a Detail cell is written when the task closes.
const ESTIMATE = /\best \d+ min\b/;
const PROGRESS = new Set(['state', 'updated']); // columns that only say how far a task is

const detailOf = (cell) => {
  const found = ESTIMATE.exec(cell);
  return found ? cell.slice(0, found.index + found[0].length) : cell;
};

export function planDigest(text) {
  const s = scan(text.replace(/\r\n?/g, '\n'));
  const lines = s.lines.map((l) => l.replace(/[ \t]+$/, ''));
  // A table row is hashed by its cells, so padding does not count.
  const row = (values) => `|${values.join('|')}|`;
  for (const t of tablesIn(s, 0, s.log)) {
    lines[t.at] = row(cells(s.lines[t.at]));
    lines[t.at + 1] = row(cells(s.lines[t.at + 1]).map((c) => c.replace(/-+/, '---')));
    for (const r of t.rows) {
      lines[r.line - 1] = row(r.cells.map((c, i) => (PROGRESS.has(t.names[i]) ? '' : t.names[i] === 'detail' ? detailOf(c) : c)));
    }
  }
  const section = s.lines.findIndex((l, i) => !s.fenced[i] && /^##\s/.test(l));
  const kept = lines.slice(0, s.log).filter((l, i) => !(i < section && !s.fenced[i] && STANDING.test(l)));
  // The blank lines that set the log apart are not there before the log is.
  while (kept.length && !kept.at(-1)) kept.pop();
  return createHash('sha256').update(kept.join('\n')).digest('hex');
}
