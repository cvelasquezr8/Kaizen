// Task rows of a STATUS.md board. The main table is the first table with Task and State columns: a header row plus a
// delimiter row of the same width (cells of ---, optional colons), outer pipes optional, fenced code blocks skipped.
// A task row anywhere else (above the title, after a blank line that split the table, in a second task table) is a
// stray: no reader counts it, so it has to be reported instead of lost.
const STATE_WORD = /^(done|pending|in progress|question|blocked|dropped)$/;

export const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
export const plain = (c) => c.replace(/[`*]/g, '').trim();

// True for every line inside a fenced block, fence lines included. CommonMark fences: 3 or more backticks or tildes, up to 3
// leading spaces; a backtick fence has no backtick in its info string; it closes only on the same character, at least as
// long, with nothing after it; an unclosed fence runs to the end.
function fenceMask(lines) {
  let open = null;
  return lines.map((l) => {
    const m = l.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      if (m && m[1][0] === open.ch && m[1].length >= open.len && !m[2].trim()) open = null;
      return true;
    }
    if (!m || (m[1][0] === '`' && m[2].includes('`'))) return false;
    open = { ch: m[1][0], len: m[1].length };
    return true;
  });
}

// Lowercase column names when the two lines are a header row plus a delimiter row of the same width, else null.
function headNames(a, b) {
  if (!a.includes('|')) return null;
  const head = cells(a);
  const delim = cells(b);
  if (head.length < 2 || delim.length !== head.length || !delim.every((c) => /^:?-{3,}:?$/.test(c))) return null;
  return head.map((c) => plain(c).toLowerCase());
}

// Column positions and data rows (cells) of the first table that has Task and State columns (and Updated, when asked),
// plus `at` (header line index) and `end` (line index after the last data row). The data rows run until the first
// line that is not a table row (blank or without a pipe).
export function findColumns(text, needUpdated = false) {
  const lines = text.split(/\r?\n/);
  const fenced = fenceMask(lines);
  for (let i = 0; i + 1 < lines.length; i++) {
    if (fenced[i]) continue;
    const names = headNames(lines[i], lines[i + 1]);
    if (!names) continue;
    const [task, state, validator, updated] = ['task', 'state', 'validator', 'updated'].map((n) => names.indexOf(n));
    if (task >= 0 && state >= 0 && (!needUpdated || updated >= 0)) {
      const rows = [];
      let j = i + 2;
      for (; j < lines.length && lines[j].trim() && lines[j].includes('|'); j++) rows.push(cells(lines[j]));
      return { task, state, validator, updated, rows, at: i, end: j };
    }
  }
  return null;
}

// { main, stray, first }: main = data rows (cells) of the main table, dropped included; stray = how many task rows sit
// outside it; first = 1-based line of the first stray, 0 when there is none.
// A block is a run of lines that start with a pipe. In a headed block a task table (Task and State columns) makes every
// data row a stray and any other table is ignored whole; headerless rows are strays when their State cell starts with a
// state word, read at the main table's State column (the 2nd cell when there is no main table).
export function boardRows(text) {
  const lines = text.split(/\r?\n/);
  const fenced = fenceMask(lines);
  const main = findColumns(text);
  const stateAt = main ? main.state : 1;
  const free = (i) => i < lines.length && !fenced[i] && !(main && i >= main.at && i < main.end) && lines[i].trim().startsWith('|');
  let stray = 0;
  let first = 0;
  const flag = (i) => { stray++; first ||= i + 1; };
  for (let i = 0; i < lines.length; i++) {
    if (!free(i)) continue;
    let end = i;
    while (free(end + 1)) end++;
    let table = ''; // '' before a header, then 'task' or 'other'
    for (let p = i; p <= end; p++) {
      const names = p < end ? headNames(lines[p], lines[p + 1]) : null;
      if (names) {
        table = names.includes('task') && names.includes('state') ? 'task' : 'other';
        p++;
      } else if (table === 'task' || (!table && STATE_WORD.test(plain(cells(lines[p])[stateAt] ?? '').split('(')[0].trim().toLowerCase()))) flag(p);
    }
    i = end;
  }
  return { main: main ? main.rows : [], stray, first };
}
