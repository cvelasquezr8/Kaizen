// Reads the `## Final review` table of a plan and says whether the named rows are done. Only the State cell counts, and only when
// it is exactly `done`. Usage: node review-state.mjs <plan> <id>...  (exit 0 `REVIEW DONE <ids>`, exit 1 otherwise). Node built-ins only.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Splits one table row into trimmed cells. A pipe inside a backtick span, or after a backslash, belongs to the cell.
function splitRow(line) {
  const cells = [];
  let cell = '';
  let inCode = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') { cell += '\\|'; i += 1; continue; }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) { cells.push(cell.trim()); cell = ''; continue; }
    cell += ch;
  }
  cells.push(cell.trim());
  if (line.trimStart().startsWith('|')) cells.shift();
  if (line.trimEnd().endsWith('|') && !line.trimEnd().endsWith('\\|')) cells.pop();
  return cells;
}

const error = (reason) => ({ ok: false, line: `REVIEW ERROR ${reason}` });

/**
 * `{ ok, line }` for the plan text and the row ids asked (the first word of a row's Task cell). `ok` only when every id has a
 * row (and only one) in the table right after the `## Final review` heading whose State cell is exactly `done`; `line` is what the command prints.
 */
export function reviewState(text, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return error('no ids given');
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Final review\s*$/i.test(l));
  if (start === -1) return error('no Final review section');
  // Only the table right after the heading counts (blank lines may come first): it ends at the first line that is not a row.
  let first = start + 1;
  while (first < lines.length && lines[first].trim() === '') first += 1;
  let last = first;
  while (last < lines.length && lines[last].trimStart().startsWith('|')) last += 1;
  const table = lines.slice(first, last);
  if (table.length < 2) return error('no Final review table');
  const header = splitRow(table[0]);
  const stateAt = header.indexOf('State');
  if (stateAt === -1) return error('no State column');

  const states = new Map();
  for (const l of table.slice(1)) {
    const cells = splitRow(l);
    if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue; // the separator row
    const id = (cells[0] ?? '').split(/\s+/)[0];
    if (id) states.set(id, states.has(id) ? 'duplicate' : (cells[stateAt] ?? ''));
  }
  const notDone = ids.filter((id) => states.get(id) !== 'done').map((id) => `${id}=${states.has(id) ? states.get(id) : 'missing'}`);
  return notDone.length === 0 ? { ok: true, line: `REVIEW DONE ${ids.join(' ')}` } : { ok: false, line: `REVIEW NOT DONE ${notDone.join(' ')}` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [plan, ...ids] = process.argv.slice(2);
  let result;
  if (!plan) {
    result = error('usage: review-state.mjs <plan> <id>...');
  } else {
    let text = null;
    try { text = fs.readFileSync(plan, 'utf8'); } catch (e) { result = error(`cannot read ${plan} (${e.code ?? e.message})`); }
    if (text !== null) result = reviewState(text, ids);
  }
  console.log(result.line);
  process.exitCode = result.ok ? 0 : 1;
}
