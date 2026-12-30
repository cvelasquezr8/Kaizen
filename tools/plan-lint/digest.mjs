// The digest of a plan: a sha256 that stays the same while an approved plan is carried out and changes with any other edit,
// so a judge report or an approval can name the plan it read. See README.md.
import { createHash } from 'node:crypto';
import { cells } from '../../hooks/lib/board-rows.mjs';
import { uncommented } from './gate.mjs';
import { scan, tablesIn } from './plan-lint.mjs';

// Lines above the first section that say where the plan stands.
const STANDING = /^(?:State:|Plan v\d+)/;
// The estimate is part of the plan; what stands after it in a Detail cell is written when the task closes.
const ESTIMATE = /\best \d+ min\b/;
const PROGRESS = new Set(['state', 'status', 'updated']); // columns that only say how far a task is
// Only a heading that says Log and nothing else starts the log: "## Log rotation" is part of the plan.
const LOG = /^ {0,3}##[ \t]+Log(?:[ \t]+#+)?[ \t]*$/i;
const CODE_SPAN = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;

// The cells of a row in the columns of its header, or null when they cannot be told apart. A pipe inside a code span divides
// nothing. A row that stops short has empty cells at its end, unless such a pipe leaves open where it stops.
function rowCells(line, width) {
  const found = cells(line.replace(CODE_SPAN, (span) => span.replace(/(?<!\\)\|/g, '\0'))).map((c) => c.replaceAll('\0', '|'));
  if (found.length === width) return found;
  return found.length < width && found.length === cells(line).length ? [...found, ...Array(width - found.length).fill('')] : null;
}

const detailOf = (cell) => {
  const found = ESTIMATE.exec(cell);
  return found ? cell.slice(0, found.index + found[0].length) : cell;
};

export function planDigest(text) {
  const s = scan(text.replace(/\r\n?/g, '\n'));
  const lines = s.lines.map((l) => l.replace(/[ \t]+$/, ''));
  const found = uncommented(s.lines, s.fenced).findIndex((l, i) => !s.fenced[i] && LOG.test(l));
  const log = found < 0 ? lines.length : found;
  // A table row is hashed by its cells, so padding does not count.
  const row = (values) => `|${values.join('|')}|`;
  for (const t of tablesIn(s, 0, log)) {
    lines[t.at] = row(cells(s.lines[t.at]));
    lines[t.at + 1] = row(cells(s.lines[t.at + 1]).map((c) => c.replace(/-+/, '---')));
    for (const r of t.rows) {
      const own = rowCells(s.lines[r.line - 1], t.names.length);
      // A row that cannot be read by its columns counts as it is written: any edit of it then shows.
      if (own) lines[r.line - 1] = row(own.map((c, i) => (PROGRESS.has(t.names[i]) ? '' : t.names[i] === 'detail' ? detailOf(c) : c)));
    }
  }
  const section = s.lines.findIndex((l, i) => !s.fenced[i] && /^##\s/.test(l));
  const kept = lines.slice(0, log).filter((l, i) => !(i < section && !s.fenced[i] && STANDING.test(l)));
  // The blank lines that set the log apart are not there before the log is.
  while (kept.length && !kept.at(-1)) kept.pop();
  return createHash('sha256').update(kept.join('\n')).digest('hex');
}
