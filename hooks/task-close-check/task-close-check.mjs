#!/usr/bin/env node
// class: advisory - fails open by design: it only nudges, so a failure of the hook must never block a Stop.
// Stop hook: stay silent unless a task was closed without its two audit reports or without a memory save.
// It looks at the STATUS.md files this session edited (found in the transcript) and only at the rows those edits
// set to `done`: an old done row that was not touched this session is never reported. A task counts only if its
// current row in the real table (the first table with Task and State columns; fenced examples and other tables
// are ignored) still says done: a task reopened to pending after the edit does not count. An id that appears
// in several rows counts if any of them is done, is exempt only if every done row says `audit: n/a`, and gets one
// stderr line (that line alone never causes exit 2). Each counted task needs audits/<id>-validator.md and
// audits/<id>-codex.md next to the STATUS.md, unless the Validator cell of its done row(s) holds `audit: n/a`. An
// mcp__engram__mem_save call (or a Bash call running tools/memory-fallback `save`) after the last STATUS.md edit is
// required only when at least one task counts. A
// STATUS.md that cannot be read (for example deleted) is skipped with one stderr line and never causes exit 2 by itself.
// Exit 2 with one gap per stderr line makes the agent keep working; it nudges once (stop_hook_active ends the loop).
// Any failure of the hook itself exits 0 with a message on stderr: it never blocks on its own error.
// Before those checks, on every Stop event, it writes the missing `close` ledger row of each `done` row updated today in the
// items of this session (see recordCloses); that step never changes the exit code or the messages above.
import fs from 'node:fs';
import path from 'node:path';

const MEM_SAVE = 'mcp__engram__mem_save';
const EDIT_TOOLS = ['Edit', 'MultiEdit', 'Write'];
const TASK_ID = /^[A-Za-z]+\d+[A-Za-z0-9-]*$/;

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  console.error(`task-close-check: cannot read the hook input: ${e.message}`);
  process.exit(0);
}

// A Bash call that runs the memory fallback with the `save` subcommand (search and get are not saves).
const isFallbackSave = (item) => item.name === 'Bash' && /memory-fallback\.mjs[\s\S]*\ssave(\s|$)/.test(String(item.input?.command));

// New text an edit tool call wrote: Edit new_string, every MultiEdit edits[].new_string, Write content.
function writtenText(name, toolInput) {
  const strings = name === 'Edit' ? [toolInput.new_string]
    : name === 'MultiEdit' ? (Array.isArray(toolInput.edits) ? toolInput.edits.map((e) => e?.new_string) : [])
      : name === 'Write' ? [toolInput.content] : [];
  return strings.filter((x) => typeof x === 'string');
}

// Tool calls in transcript order: the text written to each STATUS.md, the position of the last edit of each file and of the last mem_save.
const statusEdits = new Map();
const lastEditAt = new Map();
let lastSave = -1;
const malformed = [];
let transcriptError;
try {
  let pos = 0;
  fs.readFileSync(input.transcript_path, 'utf8').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let entry;
    try { entry = JSON.parse(line); } catch { malformed.push(i + 1); return; }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) return;
    for (const item of content) {
      if (item?.type !== 'tool_use') continue;
      pos++;
      const file = item.input?.file_path;
      // Only the edit tools write a STATUS.md: a Read of it is not an edit.
      const written = typeof file === 'string' && EDIT_TOOLS.includes(item.name) && file.split(/[\\/]/).pop() === 'STATUS.md' ? writtenText(item.name, item.input) : null;
      if (written) {
        const key = path.resolve(input.cwd ?? '.', file);
        statusEdits.set(key, [...(statusEdits.get(key) ?? []), ...written]);
        lastEditAt.set(key, pos);
      } else if (item.name === MEM_SAVE || isFallbackSave(item)) lastSave = pos;
    }
  });
} catch (e) {
  transcriptError = e;
}

const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
const plain = (c) => c.replace(/[`*]/g, '').trim();

// Column positions and data rows (cells) of the first table that has Task and State columns (and Updated, when asked). A table is a header row
// plus a delimiter row of the same width (cells of ---, optional colons); outer pipes are optional; fenced code
// blocks are skipped. The data rows run until the first line that is not a table row (blank or without a pipe).
function findColumns(text, needUpdated = false) {
  const lines = text.split(/\r?\n/);
  let fence = '';
  for (let i = 0; i + 1 < lines.length; i++) {
    const fenceMark = lines[i].trim().match(/^(```|~~~)/)?.[1];
    if (fenceMark) {
      fence = fence ? (fence === fenceMark ? '' : fence) : fenceMark;
      continue;
    }
    if (fence || !lines[i].includes('|')) continue;
    const head = cells(lines[i]);
    const delim = cells(lines[i + 1]);
    if (head.length < 2 || delim.length !== head.length || !delim.every((c) => /^:?-{3,}:?$/.test(c))) continue;
    const names = head.map((c) => plain(c).toLowerCase());
    const [task, state, validator, updated] = ['task', 'state', 'validator', 'updated'].map((n) => names.indexOf(n));
    if (task >= 0 && state >= 0 && (!needUpdated || updated >= 0)) {
      const rows = [];
      for (let j = i + 2; j < lines.length && lines[j].trim() && lines[j].includes('|'); j++) rows.push(cells(lines[j]));
      return { task, state, validator, updated, rows };
    }
  }
  return null;
}

// First token of the Task cell that looks like an id (letters then digits), without surrounding punctuation or emoji.
const taskId = (cell) => cell.split(/\s+/).map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')).find((t) => TASK_ID.test(t));

// The text an edit wrote, widened to whole lines of the current file when it occurs there exactly once: an edit
// that only changed one cell (`pending` to `done`) still identifies its row. A text found in several places
// (a bare `done`) cannot be tied to one row, so it is used as written and never widened.
function wholeLines(text, piece) {
  const needle = piece.replace(/[\r\n]+$/, '');
  const at = needle ? text.indexOf(needle) : -1;
  if (at < 0 || text.indexOf(needle, at + 1) >= 0) return needle;
  const start = text.lastIndexOf('\n', at - 1) + 1;
  const end = text.indexOf('\n', at + needle.length);
  return text.slice(start, end < 0 ? text.length : end);
}

// Close rows: a `done` row updated today in an item of this session gets its `close` ledger row, so a close is
// recorded even when the board was edited through a script. The items are the `NNN - Name` folders of the items root and of
// its items-resolved folder whose ledger has this session's row, plus the folder of every STATUS.md this session edited.
// It never changes the exit code; each failure is one stderr line.
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

async function recordCloses() {
  const root = process.env.KAIZEN_ITEMS_ROOT;
  if (!root) return;
  try {
    const { readLedger } = await import('../../tools/metrics/ledger.mjs');
    const { recordInItem } = await import('../lib/item-ledger.mjs');
    const rootReal = realOrNull(root);
    if (!rootReal) return;
    const inside = (real) => { const r = path.relative(rootReal, real); return !r.startsWith('..') && !path.isAbsolute(r); };
    const today = localDate();
    const sid = typeof input.session_id === 'string' ? input.session_id : '';
    const editedDirs = new Set([...statusEdits.keys()].map((file) => realOrNull(path.dirname(file))).filter(Boolean));
    for (const parent of [root, path.join(root, 'items-resolved')]) {
      // A link at items-resolved must not carry the write out of the items root.
      const parentReal = realOrNull(parent);
      if (!parentReal) continue;
      if (!inside(parentReal)) {
        console.error(`task-close-check: skipped ${path.basename(parent)}: outside the items root`);
        continue;
      }
      let entries = [];
      try { entries = fs.readdirSync(parent, { withFileTypes: true }); } catch { /* unreadable: nothing to do */ }
      for (const e of entries) {
        if (!e.isDirectory() || !/^\d{3} - /.test(e.name)) continue;
        const dir = path.join(parent, e.name);
        try {
          const real = realOrNull(dir);
          if (!real) continue;
          if (!inside(real)) {
            console.error(`task-close-check: skipped ${e.name}: outside the items root`);
            continue;
          }
          // The ledger is read once: its rows give the session check and the ids that already have a close.
          const rows = readLedger(dir).rows;
          if (!editedDirs.has(real) && !(sid && rows.some((x) => x.kind === 'session' && x.id === sid))) continue;
          let text;
          try { text = fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
          const cols = findColumns(text, true);
          if (!cols) continue;
          const closed = new Set(rows.filter((x) => x.kind === 'close').map((x) => x.task));
          const ids = new Set(cols.rows
            .filter((c) => plain(c[cols.state] ?? '') === 'done' && plain(c[cols.updated] ?? '') === today)
            .map((c) => taskId(c[cols.task] ?? '')).filter((id) => id && !closed.has(id)));
          for (const id of ids) if (await recordInItem(dir, 'close', { task: id }, 'task')) console.error(`task-close-check: recorded close ${id} in ${e.name}`);
        } catch (err) {
          console.error(`task-close-check: close rows of ${e.name}: ${err.message.replace(/\s+/g, ' ')}`);
        }
      }
    }
  } catch (err) {
    console.error(`task-close-check: close rows: ${err.message.replace(/\s+/g, ' ')}`);
  }
}
await recordCloses();

if (input.stop_hook_active === true) process.exit(0);
if (transcriptError) {
  console.error(`task-close-check: cannot read the transcript: ${transcriptError.message}`);
  process.exit(0);
}
// A damaged line is reported but never blocks.
if (malformed.length) console.error(`task-close-check: skipped ${malformed.length} malformed transcript line(s), first at line ${malformed.slice(0, 5).join(', ')}`);
if (!statusEdits.size) process.exit(0);

const gaps = [];
const counted = [];
for (const [file, pieces] of statusEdits) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // The raw error text is left out: it adds nothing the hook can act on.
    console.error(`task-close-check: cannot read ${file}, skipped`);
    continue;
  }
  const cols = findColumns(text);
  if (!cols) continue;
  const isDone = (c) => plain(c[cols.state] ?? '').replace(/[^A-Za-z]/g, '').toLowerCase() === 'done';
  // Ids whose row, as an edit wrote it, said done.
  const candidates = new Set();
  for (const piece of pieces) {
    for (const line of wholeLines(text, piece).split(/\r?\n/)) {
      if (!line.includes('|')) continue;
      const c = cells(line);
      const id = taskId(c[cols.task] ?? '');
      if (id && isDone(c)) candidates.add(id);
    }
  }
  // id -> cells of all its current rows in the real table.
  const current = new Map();
  for (const c of cols.rows) {
    const id = taskId(c[cols.task] ?? '');
    if (id) current.set(id, [...(current.get(id) ?? []), c]);
  }
  for (const id of candidates) {
    const rows = current.get(id) ?? [];
    const doneRows = rows.filter(isDone);
    if (!doneRows.length) continue;
    if (rows.length > 1) console.error(`task-close-check: ${file}: task ${id} appears in ${rows.length} rows`);
    counted.push(file);
    if (cols.validator >= 0 && doneRows.every((c) => /audit:\s*n\/a/i.test(c[cols.validator] ?? ''))) continue;
    for (const kind of ['validator', 'codex']) {
      const report = `audits/${id}-${kind}.md`;
      if (!fs.existsSync(path.join(path.dirname(file), report))) gaps.push(`${file}: task ${id} is done but ${report} is missing`);
    }
  }
}
// Use the file with the latest edit among those that have a counted task.
const saveFile = counted.reduce((best, f) => (best === undefined || lastEditAt.get(f) > lastEditAt.get(best) ? f : best), undefined);
if (saveFile !== undefined && lastSave < lastEditAt.get(saveFile)) gaps.push(`${saveFile}: no ${MEM_SAVE} call after the last STATUS.md edit`);

if (gaps.length) {
  console.error([...gaps, 'Before stopping: write each missing audit report (or put `audit: n/a` in the row\'s Validator cell if no audit applies), save the task close with mem_save, or with the memory fallback when Engram is missing, then stop.'].join('\n'));
  process.exit(2);
}
