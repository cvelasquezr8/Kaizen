#!/usr/bin/env node
// Which tasks of a plan can run at the same time, from its task table: numbered waves, the critical path and the total
// estimate. Read only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cells, plain } from '../../hooks/lib/board-rows.mjs';
import { scan, tablesIn } from '../plan-lint/plan-lint.mjs';

const USAGE = 'usage: node tools/waves/waves.mjs <plan.md> [--json]';
const DEFAULT_MINUTES = 60;
const MAX_CELL = 10000;
const DEPENDS_COLUMNS = ['depends', 'depends on', 'dependencies'];
// A heading spelled another way would be ignored without a word, and with it a dependency or a state.
const COLUMNS = ['task', 'state', 'validator', 'expected', 'files', 'detail', 'updated', 'risk', ...DEPENDS_COLUMNS];
// Marks around a word hide it: "_after T1_" has no word boundary before "after". An "_" inside a name is kept.
const EMPHASIS = /[`*]|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu;
// A delimiter row of any length, also one too short for the reader to see a table.
const DELIMITER = /^\|?\s*:?-+:?\s*\|[\s|:-]*$/;
// The shape of a task id (T2, AB12, R3b-1), so that an id missing from the table is reported instead of read as prose.
const ID_SHAPE = /^[A-Z][A-Za-z]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/;
// TBD standing on its own, not as part of a path such as docs/tbd.md.
const TBD = /(?<![\w./-])tbd(?![\w/-]|\.\w)/i;
// The only Files entries that are not a path.
const MARKER = /^(?:none|item folder only)$/i;
// A Files entry: one path, in code ticks or not, then at most one note in parentheses.
const ENTRY = /^(?:`([^`]*)`|([^`\s()]+))(?:(\s*)(\(.*\)))?$/;
const LINE_SUFFIX = /:\d+(?:[-–]\d+)?$/;
const PATH_CHARS = /^[\p{L}\p{M}\p{N}._/-]+$/u;
const EXTENSION = /\.[\p{L}\p{N}]*\p{L}[\p{L}\p{N}]*$/u;
const STATES = ['done', 'dropped', 'in progress', 'pending', 'question', 'blocked'];
// A code span: a run of backticks up to the next run of the same length.
const CODE_SPAN = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;
// Where the list after "after" ends.
const CLAUSE_END = /;|\.(?=\s|$)/;
// Where the text behind the ";" of a list ends.
const AFTER_SEMICOLON = /[;)]|\.(?=[\s;)]|$)/;
// The word behind a dot when only marks stand between them, as in "`T1`.`T2`".
const BEHIND_DOT = /^[`*_(]*([\p{L}\p{N}][^\s,;/+&()`*]*)/u;
// A list that ends in a joiner has lost an id. Closing parentheses after the joiner do not complete it.
const DANGLING = /([,/+&]|(?<![^\s,/+&()])and)[\s)]*$/i;
// The one form of an estimate that is read, as it stands behind the word "est".
const ESTIMATE = /^(?::\s*|\s+)(\d+)\s*(min|minutes|h)(?![\p{L}\p{N}])/iu;
// A number or a range, with a unit of time.
const DURATION = String.raw`\d+(?:(?:[.,]|\s*[-–]\s*)\d+)*\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|weeks?|months?)(?![\p{L}\p{N}])`;
// Behind a read estimate, what would make it only a part: a second duration, or a bare number that ends the clause.
const MORE = new RegExp(String.raw`^(?:[^\p{L}\p{N};.]|\b(?:and|to|or|plus)\b)*(?:${DURATION}|\d+(?:[.,]\d+)*\s*(?=$|[;()]|,(?!\d)|\.(?!\d)))`, 'iu');
// An estimate that is not read: any other number right behind "est" unless it starts a date, or a duration further on
// with only punctuation between.
const UNREAD = new RegExp(String.raw`^(?:(?::\s*|\s+)(?!\d{4}-\d{2}-\d{2})\d|[^\p{L}\p{N}]*${DURATION})`, 'iu');
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;

class PlanError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

// True when the text is one "( ... )" group from its first character to its last.
function isOneNote(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && !--depth) return i === text.length - 1;
  }
  return false;
}

// Splits at commas and semicolons outside parentheses and braces. Null when a parenthesis has no partner.
function entriesOf(text) {
  const out = [];
  let depth = 0;
  let braces = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (!depth) return null;
      depth--;
    } else if (ch === '{') braces++;
    else if (ch === '}' && braces) braces--;
    else if ((ch === ',' || ch === ';') && !depth && !braces) {
      out.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  if (depth) return null;
  out.push(text.slice(from).trim());
  return out;
}

// The path of one Files entry, spelled one way so that equal paths compare equal. "." is the whole repository.
function pathOf(entry, unread) {
  if (!entry) unread('an entry is empty');
  if (/[*?{}]/.test(entry.replace(/\(.*\)/, ''))) unread(`"${entry}" holds a glob or braces`);
  const [whole, ticked, bare, space, note] = entry.match(ENTRY) ?? [];
  const written = (ticked ?? bare ?? '').replace(LINE_SUFFIX, '');
  const segments = written.split('/');
  // A parenthesis glued to the slash of a folder is more likely part of the path than a note.
  const plainPath = whole !== undefined && (!note || (isOneNote(note) && (space || !bare?.endsWith('/'))))
    && PATH_CHARS.test(written) && !written.startsWith('/') && (written.includes('/') || EXTENSION.test(written))
    // A part that ends in a dot is a sentence dot or an ellipsis.
    && !segments.some((s) => s !== '.' && s !== '..' && s.endsWith('.'))
    // A file name before a slash is two names joined, as in "a.md/b.md".
    && !segments.slice(0, -1).some((s) => s.lastIndexOf('.') > 0 && EXTENSION.test(s))
    // "n/a" says there is nothing, and a path wrapped in "_" is emphasis.
    && !/^(?:n\/a|_.*_)$/i.test(written);
  if (!plainPath) unread(`"${entry}" is not one plain relative path`);
  const clean = path.posix.normalize(written).replace(/\/$/, '');
  if (clean === '..' || clean.startsWith('../')) unread(`"${written}" leaves the repository`);
  return clean;
}

// The paths of a Files cell. Reading free text is never complete, so one strict format is accepted and the rest refused.
export function filesOf(cell, refuse) {
  const unread = (why) => refuse(`cannot read the files in "${cell}": ${why}`);
  if (TBD.test(cell)) unread('TBD names no path');
  const entries = entriesOf(cell) ?? unread('a parenthesis has no partner');
  return entries.filter((entry) => !MARKER.test(entry)).map((entry) => pathOf(entry, unread));
}

const overlap = (a, b) => a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const conflicts = (x, y) => x.files.some((a) => y.files.some((b) => overlap(a, b)));

// True when a "(" is never closed, as in the "(T1" left of "(T1; T2)". A ")" with no "(" is left alone: in
// "Build it (after T1)" the list is "T1)".
function isUnclosed(text) {
  let depth = 0;
  for (const ch of text) {
    if (ch === '(') depth++;
    else if (ch === ')' && depth) depth--;
  }
  return depth > 0;
}

// The words of a list, without the joiners and the marks around each word.
const wordsOf = (text) => text.split(/[\s,/+&]+/)
  .map((word) => word.replace(/^[(_]+|[)_]+$/g, ''))
  .filter((word) => word && word.toLowerCase() !== 'and');

// The ids of a list such as "T1, (T2) and **T3**". A word that is not in the table is refused, unless it is shaped like an
// id: the caller reports those together as unknown.
function idList(text, known, unread) {
  if (/^(?:-|none)?$/i.test(text.trim())) return [];
  const words = wordsOf(text);
  if (!words.length) unread(`"${text}" names no id`);
  for (const word of words) if (!known.has(word) && !ID_SHAPE.test(word)) unread(`"${word}" is not an id of the table`);
  return words;
}

// The ids of one Depends cell.
function idsInDepends(cell, known, refuse) {
  const unread = (why) => refuse(`cannot read the dependencies in "${cell}": ${why}`);
  const text = plain(cell);
  if (entriesOf(text) === null) unread('a parenthesis has no partner');
  return idList(text, known, unread);
}

// An id written behind the ";" that ended a list, with nothing but ids around it, would be dropped without a word.
function refuseLeftIds(tail, known, unread) {
  const stop = tail.search(AFTER_SEMICOLON);
  const left = (stop < 0 ? tail : tail.slice(0, stop)).trim();
  const words = wordsOf(left);
  if (words.length && words.every((word) => known.has(word))) {
    unread(`"${left}" after the ";" that ends the list is not read: join the ids with commas`);
  }
}

// A dot between two ids reads as the end of the list once the marks around it are spaces.
function refuseGluedId(behind, known, unread) {
  // Underscores and sentence marks at the end are no part of an id; any other mark may be, as in "C#".
  const written = behind.match(BEHIND_DOT)?.[1].replace(/[_~:.]+$/, '') ?? '';
  const word = known.has(written) ? written : written.replace(/[^\p{L}\p{N}]+$/u, '');
  if (known.has(word) || ID_SHAPE.test(word)) unread(`a dot glues "${word}" to the list: separate the ids with commas`);
}

// The ids listed after each "after" or "depends on", up to the next full stop, semicolon or the end of the cell.
function idsInDetail(detail, known, refuse) {
  const unread = (why) => refuse(`cannot read the dependencies in "${detail}": ${why}`);
  // As many spaces as marks, so that a place in this text is the same place in the cell.
  const text = detail.replace(EMPHASIS, (marks) => ' '.repeat(marks.length));
  return [...text.matchAll(/\b(?:after|depends\s+on)\b/gi)].flatMap((m) => {
    const rest = text.slice(m.index + m[0].length);
    const end = rest.search(CLAUSE_END);
    const clause = (end < 0 ? rest : rest.slice(0, end)).trim();
    if (!clause) unread(`nothing is listed after "${m[0]}"`);
    // Either one means the list was cut short, and what was cut would be dropped without a word.
    if (isUnclosed(clause)) unread('a parenthesis has no partner');
    const joiner = clause.match(DANGLING)?.[1];
    if (joiner) unread(`the list ends with "${joiner}" and no id after it`);
    const ids = idList(clause, known, unread);
    if (rest[end] === '.') refuseGluedId(detail.slice(m.index + m[0].length + end + 1), known, unread);
    if (rest[end] === ';') refuseLeftIds(rest.slice(end + 1), known, unread);
    return ids;
  });
}

// The first word of a Task cell, without the marks around it or one trailing colon, dot or comma.
const idOf = (cell) => plain(cell).replace(/^[^\p{L}\p{N}]+/u, '').split(/\s+/)[0]
  .replace(/[_~]+$/, '').replace(/[:.,]$/, '').replace(/[_~]+$/, '');

// The State cell: one of the six words, with emphasis marks and one note in parentheses aside.
function stateOf(cell, refuse) {
  let text = plain(cell).replace(/_/g, '').trim();
  const at = text.indexOf('(');
  if (at >= 0 && isOneNote(text.slice(at))) text = text.slice(0, at);
  const state = text.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!STATES.includes(state)) refuse(`cannot read the State "${cell}": write one of ${STATES.join(', ')}`);
  return state;
}

// Lines the table reader did not take as rows would be left out without a word.
function refuseBrokenTable(s, table, tables) {
  const end = table.at + 2 + table.rows.length;
  const line = (i) => s.lines[i].trim();
  // Right under the last row only a blank line or a heading may come.
  if (end < s.lines.length && line(end) && !HEADING.test(s.lines[end])) {
    throw new PlanError(`line ${end + 1} is inside the table and is not a row (leave a blank line after the table): "${line(end)}"`, 1);
  }
  let next = end;
  let blank = false;
  for (; next < s.lines.length && (!line(next) || HEADING.test(s.lines[next])); next++) blank ||= !line(next);
  if (next === end || next === s.lines.length || s.fenced[next] || tables.some((t) => t.at === next)) return;
  const row = line(next);
  const piped = line(table.at).startsWith('|');
  if (!row.startsWith('|') && (piped || !row.includes('|') || cells(row).length !== table.names.length)) return;
  const id = idOf(cells(row)[table.names.indexOf('task')] ?? '');
  throw new PlanError(`${id}: the table continues after a ${blank ? 'blank line' : 'heading'} (line ${next + 1}): "${row}"`, 1);
}

// The indexes of the lines that the table reader took as part of a table.
const linesOf = (tables) => new Set(tables.flatMap((t) => Array.from({ length: t.rows.length + 2 }, (_, i) => t.at + i)));

const strayLine = (i, line) => new PlanError(`line ${i + 1} is a table line outside any table: "${line}"`, 1);

// A table the reader does not see (cut off from its header, or with a delimiter row it cannot read) would drop its tasks
// without a word, so every table line has to belong to some table.
function refuseStrayLines(s, table, tables) {
  const owned = linesOf(tables);
  const piped = s.lines[table.at].trim().startsWith('|');
  s.lines.forEach((raw, i) => {
    if (s.fenced[i] || owned.has(i)) return;
    const line = raw.trim();
    const bare = line.replace(CODE_SPAN, '');
    // Rows without outer pipes look like prose, so only a line as wide as the task table counts.
    const row = !piped && bare.includes('|') && cells(bare).length === table.names.length;
    if (line.startsWith('|') || DELIMITER.test(line) || row) throw strayLine(i, line);
  });
}

// A valid table of one column: the table reader leaves it out, and it cannot hold the tasks.
function isOneColumnRule(s, i) {
  if (!i || !s.lines[i - 1].includes('|')) return false;
  const rule = cells(s.lines[i]);
  return cells(s.lines[i - 1]).length === 1 && rule.length === 1 && /^:?-{3,}:?$/.test(rule[0]);
}

// With a delimiter row too short to read, the task table is not seen, and "no table" would hide that it is there.
// Returns the header lines of the one-column tables passed on the way.
function refuseUnreadDelimiter(s, tables) {
  const owned = linesOf(tables);
  const narrow = [];
  for (let i = 0; i < s.lines.length; i++) {
    if (s.fenced[i] || owned.has(i) || !DELIMITER.test(s.lines[i].trim())) continue;
    if (!isOneColumnRule(s, i)) throw strayLine(i, s.lines[i].trim());
    narrow.push(i - 1);
    // Its rows, a "-" among them, belong to it as the rows of a wider table do.
    while (s.lines[i + 1]?.trim() && s.lines[i + 1].includes('|')) i++;
  }
  return narrow;
}

// One entry for each "est" of a Detail cell that stands for an estimate: its minutes, or null when it cannot be read.
function estimatesIn(detail) {
  const text = detail.replace(EMPHASIS, ' ');
  return [...text.matchAll(/\best\b/gi)].flatMap((m) => {
    const behind = text.slice(m.index + m[0].length);
    const read = behind.match(ESTIMATE);
    if (!read) return UNREAD.test(behind) ? [null] : [];
    if (MORE.test(behind.slice(read[0].length))) return [null];
    return [Number(read[1]) * (read[2].toLowerCase() === 'h' ? 60 : 1)];
  });
}

// The open tasks of the only table with Task and Files columns, in table order; `deps` holds indexes into the list.
function tasksOf(text) {
  // Checked before scanning: the inline code pattern of the scan takes seconds on a very long run of backticks.
  const long = text.split(/\r?\n/).findIndex((l) => l.includes('|') && cells(l).some((c) => c.length > MAX_CELL));
  if (long >= 0) throw new PlanError(`line ${long + 1} has a cell longer than ${MAX_CELL} characters`, 2);
  const s = scan(text);
  const tables = tablesIn(s, 0, s.lines.length);
  const [table, second] = tables.filter((t) => t.names.includes('task') && t.names.includes('files'));
  if (!table) {
    const narrow = refuseUnreadDelimiter(s, tables);
    const headers = [
      ...tables.filter((t) => t.names.includes('task')).map((t) => t.at),
      ...narrow.filter((at) => plain(cells(s.lines[at])[0]).toLowerCase() === 'task'),
    ];
    const where = headers.length ? `line ${Math.min(...headers) + 1}: the first table with a Task column has no Files column: ` : '';
    throw new PlanError(`${where}no table with Task and Files columns`, 2);
  }
  // Which one is the plan cannot be told: the other may be an example, an old copy or the rest of the tasks.
  if (second) {
    throw new PlanError(`line ${second.at + 1} starts a second table with Task and Files columns `
      + `(the first is on line ${table.at + 1}): keep one task table in the file`, 1);
  }
  const other = table.names.findIndex((n) => !COLUMNS.includes(n));
  if (other >= 0) {
    throw new PlanError(`line ${table.at + 1}: "${cells(s.lines[table.at])[other]}" is not a column name the tool reads; `
      + `use: ${COLUMNS.join(', ')}`, 1);
  }
  const doubled = ['task', 'state', 'detail', 'files'].find((n) => table.names.indexOf(n) !== table.names.lastIndexOf(n));
  if (doubled) throw new PlanError(`the table has two "${doubled}" columns`, 1);
  const refuseFor = (id) => (why) => { throw new PlanError(`${id}: ${why}`, 1); };
  const seenOn = new Map();
  const rows = table.rows.map((r) => {
    const cell = (name) => r.cells[table.names.indexOf(name)] ?? '';
    const id = idOf(cell('task'));
    const line = s.lines[r.line - 1].trim();
    if (cells(line.replace(CODE_SPAN, (span) => span.replace(/\|/g, '_'))).length !== r.cells.length) {
      refuseFor(id)(`a pipe inside a code span splits the row on line ${r.line} (write it as \\|): "${line}"`);
    }
    if (r.cells.length !== table.names.length) {
      refuseFor(id)(`line ${r.line} has ${r.cells.length} cells where the header has ${table.names.length}: "${line}"`);
    }
    if (!id) throw new PlanError(`line ${r.line} has an empty Task cell: "${line}"`, 1);
    // A dependency on an id that two rows carry cannot tell which task it means.
    if (seenOn.has(id)) {
      refuseFor(id)(`this id is in two rows, on line ${seenOn.get(id)} and on line ${r.line}: give each task its own id`);
    }
    seenOn.set(id, r.line);
    const state = table.names.includes('state') ? stateOf(cell('state'), refuseFor(id)) : 'pending';
    const open = state !== 'done' && state !== 'dropped';
    return {
      id,
      open,
      state,
      running: state === 'in progress',
      files: open ? filesOf(cell('files'), refuseFor(id)) : [],
      depends: table.names.flatMap((name, i) => (DEPENDS_COLUMNS.includes(name) ? [r.cells[i]] : [])),
      detail: cell('detail'),
    };
  });
  refuseBrokenTable(s, table, tables);
  refuseStrayLines(s, table, tables);
  const known = new Set(rows.map((r) => r.id));
  const tasks = rows.filter((r) => r.open);
  const unknown = [];
  for (const t of tasks) {
    const refuse = refuseFor(t.id);
    const listed = t.depends.flatMap((cell) => idsInDepends(cell, known, refuse));
    const ids = [...new Set([...listed, ...idsInDetail(t.detail, known, refuse)])];
    unknown.push(...ids.filter((id) => !known.has(id)).map((id) => `${id} (named by ${t.id})`));
    // A dependency on a done or dropped task has no open row, so it is already met.
    t.deps = tasks.flatMap((other, i) => (ids.includes(other.id) ? [i] : []));
    const estimates = estimatesIn(t.detail);
    if (estimates.length > 1) refuse(`the Detail cell has more than one estimate, keep one "est N min": "${t.detail}"`);
    if (estimates[0] === null) {
      refuse(`cannot read the estimate in "${t.detail}": write "est N min", "est N minutes" or "est N h"`);
    }
    t.minutes = estimates[0] ?? DEFAULT_MINUTES;
  }
  if (unknown.length) throw new PlanError(`unknown dependency id: ${unknown.join(', ')}`, 1);
  return tasks;
}

// Called when no task left can start: following unmet dependencies from any of them must come back around.
function cycleIn(tasks, wave) {
  const chain = [wave.indexOf(null)];
  for (;;) {
    const next = tasks[chain.at(-1)].deps.find((d) => wave[d] === null);
    const seen = chain.indexOf(next);
    chain.push(next);
    if (seen >= 0) return chain.slice(seen).map((i) => tasks[i].id).join(' -> ');
  }
}

// The running tasks a task has to wait for: the ones it depends on or shares a file with.
const waitsFor = (tasks, t) => (t.running || t.held ? [] : tasks
  .filter((other, j) => other.running && (t.deps.includes(j) || conflicts(t, other)))
  .map((other) => other.id));

// A task in question or blocked cannot start, and neither can a pending one that waits for such a task.
function holdBack(tasks) {
  for (const t of tasks) t.held = t.state === 'question' || t.state === 'blocked';
  for (let more = true; more;) {
    more = false;
    for (const t of tasks) if (!t.held && !t.running && t.deps.some((d) => tasks[d].held)) t.held = more = true;
  }
}

// The wave number of every task: 0 for a running one, which has started, and -1 for one that cannot start. Each wave takes,
// in table order, the tasks whose dependencies are in earlier waves and that share no file with a task already in it. Wave
// 1 can start now, so it also leaves out what waits for a running task.
function waveNumbers(tasks) {
  const wave = tasks.map((t) => (t.running ? 0 : t.held ? -1 : null));
  const waits = tasks.map((t) => waitsFor(tasks, t).length > 0);
  for (let n = 1, left = wave.filter((w) => w === null).length; left; n++) {
    const members = [];
    tasks.forEach((t, i) => {
      const ready = !(n === 1 && waits[i]) && t.deps.every((d) => wave[d] !== null && wave[d] < n);
      if (wave[i] !== null || !ready || members.some((m) => conflicts(t, tasks[m]))) return;
      wave[i] = n;
      members.push(i);
    });
    // Only wave 1 can be empty without a cycle: when every task left waits for a running one.
    if (!members.length && n > 1) throw new PlanError(`dependency cycle (each waits for the next): ${cycleIn(tasks, wave)}`, 1);
    left -= members.length;
  }
  return wave;
}

// Sums that tie at 0 are settled by the number of tasks, so a plan estimated at 0 still has a chain.
const longer = (a, b) => a.minutes > b.minutes || (!a.minutes && !b.minutes && a.ids.length > b.ids.length);

// The chain with the largest sum of estimates. A link is a dependency, or a shared file with a task of an earlier wave.
function criticalPath(tasks, wave) {
  const best = [];
  for (const i of tasks.map((_, k) => k).filter((k) => wave[k] >= 0).sort((a, b) => wave[a] - wave[b])) {
    let from = null;
    tasks.forEach((other, j) => {
      const linked = wave[j] >= 0 && wave[j] < wave[i] && (tasks[i].deps.includes(j) || conflicts(tasks[i], other));
      if (linked && (from === null || longer(best[j], best[from]))) from = j;
    });
    best[i] = {
      ids: [...(from === null ? [] : best[from].ids), tasks[i].id],
      minutes: tasks[i].minutes + (from === null ? 0 : best[from].minutes),
    };
  }
  const top = best.reduce((a, b) => (longer(b, a) ? b : a), { ids: [], minutes: 0 });
  return { tasks: top.ids, minutes: top.minutes };
}

export function planWaves(text) {
  const tasks = tasksOf(text);
  // A cycle is looked for over every open task: a running or a held one would otherwise hide it.
  waveNumbers(tasks.map((t) => ({ ...t, running: false, held: false })));
  holdBack(tasks);
  const wave = waveNumbers(tasks);
  const row = (t) => ({ id: t.id, minutes: t.minutes });
  const waves = Array.from({ length: wave.reduce((a, b) => Math.max(a, b), 0) }, () => []);
  tasks.forEach((t, i) => { if (wave[i] > 0) waves[wave[i] - 1].push(row(t)); });
  const running = tasks.filter((t) => t.running);
  return {
    running: running.map(row),
    sharing: running.flatMap((a, i) => running.slice(i + 1).filter((b) => conflicts(a, b)).map((b) => [a.id, b.id])),
    waves,
    waiting: tasks.map((t) => ({ id: t.id, for: waitsFor(tasks, t) })).filter((w) => w.for.length),
    notStartable: tasks.filter((t) => t.held).map((t) => ({
      id: t.id,
      state: t.state,
      for: t.state === 'pending' ? t.deps.filter((d) => tasks[d].held).map((d) => tasks[d].id) : [],
    })),
    criticalPath: criticalPath(tasks, wave),
    totalMinutes: tasks.reduce((sum, t) => sum + t.minutes, 0),
  };
}

const lineOf = (tasks) => tasks.map((t) => `${t.id} (${t.minutes} min)`).join(', ');
const heldOf = (t) => `${t.id} (${t.state}${t.for.length ? `, waits for ${t.for.join(', ')}` : ''})`;
const textOf = ({ running, sharing, waves, waiting, notStartable, criticalPath: critical, totalMinutes }) => [
  ...(running.length ? [`Running now: ${lineOf(running)}`] : []),
  ...(sharing.length ? [`Running tasks that share a file: ${sharing.map((pair) => pair.join(' and ')).join('; ')}`] : []),
  ...waves.map((w, i) => `Wave ${i + 1}: ${lineOf(w) || 'none'}`),
  ...(waiting.length ? [`Waiting for running tasks: ${waiting.map((w) => `${w.id} waits for ${w.for.join(', ')}`).join('; ')}`] : []),
  ...(notStartable.length ? [`Not startable: ${notStartable.map(heldOf).join(', ')}`] : []),
  `Critical path: ${critical.tasks.join(' -> ') || 'none'} (${critical.minutes} min)`,
  `Total: ${totalMinutes} min`,
].join('\n');

export function main(argv) {
  const files = argv.filter((a) => !a.startsWith('--'));
  if (files.length !== 1 || argv.some((a) => a.startsWith('--') && a !== '--json')) {
    console.error(USAGE);
    return 2;
  }
  let text;
  try {
    text = fs.readFileSync(files[0], 'utf8');
  } catch (e) {
    console.error(`waves: cannot read ${files[0]} (${e.code ?? e.message})`);
    return 2;
  }
  try {
    const plan = planWaves(text);
    console.log(argv.includes('--json') ? JSON.stringify(plan) : textOf(plan));
    return 0;
  } catch (e) {
    if (!(e instanceof PlanError)) throw e;
    console.error(`waves: ${e.message}`);
    return e.exitCode;
  }
}

// Real paths are compared, so that a start through a folder junction or a link still runs.
function startedDirectly() {
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedDirectly()) process.exitCode = main(process.argv.slice(2));
