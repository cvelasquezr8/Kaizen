#!/usr/bin/env node
// Stop hook: stay silent unless a task was closed without its two audit reports or without a memory save.
// It looks at the STATUS.md files this session edited (found in the transcript) and only at the rows those edits
// set to `done`: an old done row that was not touched this session is never reported. Each such row needs
// audits/<id>-validator.md and audits/<id>-codex.md next to the STATUS.md, unless its Validator cell holds
// `audit: n/a`. It also requires an mcp__engram__mem_save call after the last STATUS.md edit.
// Exit 2 with one gap per stderr line makes the agent keep working; it nudges once (stop_hook_active ends the loop).
// Any failure of the hook itself exits 0 with a message on stderr: it never blocks on its own error.
import fs from 'node:fs';
import path from 'node:path';

const MEM_SAVE = 'mcp__engram__mem_save';
const TASK_ID = /^[A-Za-z]+\d+[A-Za-z0-9-]*$/;

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  console.error(`task-close-check: cannot read the hook input: ${e.message}`);
  process.exit(0);
}
if (input.stop_hook_active === true) process.exit(0);

// New text an edit tool call wrote: Edit new_string, every MultiEdit edits[].new_string, Write content.
function writtenText(name, toolInput) {
  const strings = name === 'Edit' ? [toolInput.new_string]
    : name === 'MultiEdit' ? (Array.isArray(toolInput.edits) ? toolInput.edits.map((e) => e?.new_string) : [])
      : name === 'Write' ? [toolInput.content] : [];
  return strings.filter((x) => typeof x === 'string');
}

// Tool calls in transcript order: the text written to each STATUS.md, and the positions of the last edit and last mem_save.
const statusEdits = new Map();
let lastSave = -1;
let lastEdit = -1;
let lastEditFile = '';
const malformed = [];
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
      const written = typeof file === 'string' && file.split(/[\\/]/).pop() === 'STATUS.md' ? writtenText(item.name, item.input) : null;
      if (written) {
        const key = path.resolve(input.cwd ?? '.', file);
        statusEdits.set(key, [...(statusEdits.get(key) ?? []), ...written]);
        lastEdit = pos;
        lastEditFile = key;
      } else if (item.name === MEM_SAVE) lastSave = pos;
    }
  });
} catch (e) {
  console.error(`task-close-check: cannot read the transcript: ${e.message}`);
  process.exit(0);
}
// A damaged line is reported but never blocks.
if (malformed.length) console.error(`task-close-check: skipped ${malformed.length} malformed transcript line(s), first at line ${malformed.slice(0, 5).join(', ')}`);
if (!statusEdits.size) process.exit(0);

const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
const plain = (c) => c.replace(/[`*]/g, '').trim();

// Column positions of the first table that has Task and State columns. A table is a header row plus a delimiter
// row of the same width (cells of ---, optional colons); outer pipes are optional; fenced code blocks are skipped.
function findColumns(text) {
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
    const [task, state, validator] = ['task', 'state', 'validator'].map((n) => names.indexOf(n));
    if (task >= 0 && state >= 0) return { task, state, validator };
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

const gaps = [];
for (const [file, pieces] of statusEdits) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`task-close-check: cannot read ${file}: ${e.message}`);
    continue;
  }
  const cols = findColumns(text);
  if (!cols) continue;
  // id -> true when its row opts out of the audit reports. A later edit of the same id wins.
  const done = new Map();
  for (const piece of pieces) {
    for (const line of wholeLines(text, piece).split(/\r?\n/)) {
      if (!line.includes('|')) continue;
      const c = cells(line);
      const id = taskId(c[cols.task] ?? '');
      if (id && plain(c[cols.state] ?? '').replace(/[^A-Za-z]/g, '').toLowerCase() === 'done') {
        done.set(id, cols.validator >= 0 && /audit:\s*n\/a/i.test(c[cols.validator] ?? ''));
      }
    }
  }
  for (const [id, exempt] of done) {
    if (exempt) continue;
    for (const kind of ['validator', 'codex']) {
      const report = `audits/${id}-${kind}.md`;
      if (!fs.existsSync(path.join(path.dirname(file), report))) gaps.push(`${file}: task ${id} is done but ${report} is missing`);
    }
  }
}
if (lastSave < lastEdit) gaps.push(`${lastEditFile}: no ${MEM_SAVE} call after the last STATUS.md edit`);

if (gaps.length) {
  console.error([...gaps, 'Before stopping: write each missing audit report (or put `audit: n/a` in the row\'s Validator cell if no audit applies), save the task close with mem_save, then stop.'].join('\n'));
  process.exit(2);
}
