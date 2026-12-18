#!/usr/bin/env node
// class: advisory - fails open by design: it only nudges, so a failure of the hook must never block a Stop.
// Stop hook: stay silent unless a task was closed without its two audit reports or without a memory save.
// It looks at the STATUS.md files this session edited (found in the transcript) and only at the rows those edits
// set to `done`: an old done row that was not touched this session is never reported. A task counts only if its
// current row in the real table (the first table with Task and State columns; fenced examples and other tables
// are ignored) still says done: a task reopened to pending after the edit does not count. An id that appears
// in several rows counts if any of them is done and gets one stderr line (that line alone never causes exit 2).
// Each counted task needs audits/<id>-validator.md and audits/<id>-codex.md next to the STATUS.md: no marker in
// the row exempts it. The one exception is a task whose audits/<id>-tier.txt proves the low review tier (see tierOf in
// tools/compliance): it needs the validator report alone, and the close row the hook records carries the effective tier.
// An mcp__engram__mem_save call (or a Bash call running tools/memory-fallback `save`) after
// the last STATUS.md edit is required only when at least one task counts. A
// STATUS.md that cannot be read (for example deleted) is skipped with one stderr line and never causes exit 2 by itself.
// Task rows outside the main table (above the title, after a blank line inside it, in a second task table) are one more gap per
// edited STATUS.md, because no reader counts them.
// Exit 2 with one gap per stderr line makes the agent keep working; it nudges once (stop_hook_active ends the loop).
// Any failure of the hook itself exits 0 with a message on stderr: it never blocks on its own error.
// Before those checks, on every Stop event, it writes the missing `close` ledger row of each `done` row updated today in the
// items of this session (see recordCloses); that step never changes the exit code or the messages above.
// Then the compliance step (see complianceStep) syncs the README status of those items and checks each close it recorded:
// by default a gap is one stderr line and one log line; with KAIZEN_COMPLIANCE=enforce the gaps also join the gaps above,
// with KAIZEN_COMPLIANCE=off the whole step (README sync and checks) is skipped. The same step checks the closing record of
// a Change: when the latest lane line of the transcript says Change and a commit follows it, the last `kaizen-close` block
// written after the last commit must be valid (see changeRecordGap).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

// A failure to load the shared board reader is the hook's own failure: fail open like every other one.
let boardRows, cells, findColumns, plain;
try {
  ({ boardRows, cells, findColumns, plain } = await import('../lib/board-rows.mjs'));
} catch (e) {
  console.error(`task-close-check: cannot load the board reader: ${e.message.replace(/\s+/g, ' ')}`);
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
// Lane, commit and text events of the transcript, for the closing record of a Change: the latest lane named, whether a commit
// followed it, and the assistant texts written after that last commit.
const LANE_LINE = /\bKaizen: (Answer|Change|Item)\b/g;
const GIT_COMMIT = /(^|[\s;&|(])git\s+(-C\s+("[^"]*"|'[^']*'|\S+)\s+)?commit(\s|$)/;
let lane = null;
let committed = false;
let textsAfterCommit = [];
try {
  let pos = 0;
  fs.readFileSync(input.transcript_path, 'utf8').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let entry;
    try { entry = JSON.parse(line); } catch { malformed.push(i + 1); return; }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) return;
    for (const item of content) {
      if (item?.type === 'text' && entry.type === 'assistant' && typeof item.text === 'string') {
        // The last lane line of a text sets the lane; a new lane forgets the commits made before it.
        if (item.text.includes('Kaizen: ')) for (const m of item.text.matchAll(LANE_LINE)) { lane = m[1]; committed = false; textsAfterCommit = []; }
        if (committed) textsAfterCommit.push(item.text);
        continue;
      }
      if (item?.type !== 'tool_use') continue;
      pos++;
      if (item.name === 'Bash' && GIT_COMMIT.test(String(item.input?.command))) { committed = true; textsAfterCommit = []; }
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

// Items of this session with a readable board: the compliance step syncs their README and checks the closes recorded here.
const closeWork = [];

// The estimate against the wall time, from the rows already read. Only a courtesy: a missing function, an exception or
// nothing to compare leaves the plain line.
function comparison(estimateVsActual, rows, close) {
  try { const text = estimateVsActual(rows, close); return text ? `; ${text}` : ''; } catch { return ''; }
}

async function recordCloses() {
  const root = process.env.KAIZEN_ITEMS_ROOT;
  if (!root) return;
  try {
    const { readLedger, estimateVsActual } = await import('../../tools/metrics/ledger.mjs');
    const { recordInItem } = await import('../lib/item-ledger.mjs');
    // A failure to load the tier reader leaves the close row without a tier field.
    const tierOf = await import('../../tools/compliance/compliance.mjs').then((m) => m.tierOf, () => null);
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
          const work = { dir, name: e.name, sync: true, ids: [] };
          closeWork.push(work);
          const closed = new Set(rows.filter((x) => x.kind === 'close').map((x) => x.task));
          const ids = new Set(cols.rows
            .filter((c) => plain(c[cols.state] ?? '') === 'done' && plain(c[cols.updated] ?? '') === today)
            .map((c) => taskId(c[cols.task] ?? '')).filter((id) => id && !closed.has(id)));
          for (const id of ids) {
            const fields = { task: id };
            try {
              const review = tierOf?.(dir, id, cols.rows.find((c) => taskId(c[cols.task] ?? '') === id && plain(c[cols.state] ?? '') === 'done')?.join(' ') ?? '', rows);
              if (review?.hasFile) fields.tier = review.tier;
            } catch (err) {
              console.error(`task-close-check: tier of ${id} in ${e.name}: ${err.message.replace(/\s+/g, ' ')}`);
            }
            const close = await recordInItem(dir, 'close', fields, 'task');
            if (close) {
              console.error(`task-close-check: recorded close ${id} in ${e.name}${comparison(estimateVsActual, rows, close)}`);
              work.ids.push(id);
            }
          }
        } catch (err) {
          console.error(`task-close-check: close rows of ${e.name}: ${err.message.replace(/\s+/g, ' ')}`);
        }
      }
    }
  } catch (err) {
    console.error(`task-close-check: close rows: ${err.message.replace(/\s+/g, ' ')}`);
  }
}
const oneLine = (m) => String(m).replace(/\s+/g, ' ').trim();
const compliance = process.env.KAIZEN_COMPLIANCE;
const enforce = compliance === 'enforce';
if (compliance && !['log', 'off'].includes(compliance) && !enforce) console.error(`task-close-check: unknown KAIZEN_COMPLIANCE value "${compliance}", using log mode`);
const hookRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Same rule as guardHome in hooks/lib/guard-core.mjs.
const logFile = path.join(process.env.KAIZEN_GUARD_HOME || (fs.existsSync(path.join(hookRoot, 'manifest.json')) ? hookRoot : path.join(os.homedir(), '.claude', 'kaizen')), 'logs', 'compliance.jsonl');
const enforceGaps = [];
const reported = new Set();
let tools;
let logFailed = false;
let recordChecked = false;

const CLOSE_FIELDS = {
  validator: /./,
  expected: /./,
  result: /^(PASS|FAIL)\b/,
  auditors: /./,
  findings: /^\d+ reported, \d+ unique, \d+ confirmed/,
  commit: /^(none|[0-9a-f]{7,40})$/,
  tier: /^TIER (low|medium|high) candidate [0-9a-f]{7,64}$/,
  memory: /./,
};
const CLOSE_OPTIONAL = ['tier'];

// The gap of a Change that committed and did not close with a valid `kaizen-close` record after its last commit, or undefined.
// Residual: the commit must be a Bash call of this transcript; a commit made by a subagent is not seen (its calls have their own file).
function changeRecordGap() {
  if (lane !== 'Change' || !committed) return undefined;
  for (let i = textsAfterCommit.length - 1; i >= 0; i--) {
    const b = tools.readBlock(textsAfterCommit[i], 'kaizen-close', CLOSE_FIELDS, CLOSE_OPTIONAL);
    if (b.found === false) continue;
    return b.error ? `malformed kaizen-close block: ${b.error}` : undefined;
  }
  return 'no kaizen-close block after the last commit';
}

// Prints (or, in enforce mode, collects) one gap line once and appends its log line. A log that cannot be written never hides a gap.
function emitGap(text, item, task, check, detail, blocking = true) {
  if (reported.has(text)) return;
  reported.add(text);
  if (enforce && blocking) enforceGaps.push(text); else console.error(text);
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${JSON.stringify({ time: new Date().toISOString(), mode: enforce ? 'enforce' : 'log', item, task, check, detail })}\n`);
  } catch (err) {
    if (!logFailed) console.error(`task-close-check: compliance log write failed: ${oneLine(err.message)}`);
    logFailed = true;
  }
}

// work: [{ dir, name, sync, ids }]. Syncs the README of each item that asks for it, then checks the done rows named by ids
// (no memory check here: the save is proven from the transcript). Each new gap is one stderr line and one log line; in
// enforce mode it goes to enforceGaps instead of stderr. A failure of the step is one stderr line and never changes the exit code.
async function complianceStep(work) {
  if (compliance === 'off') return;
  try {
    tools ??= { ...(await import('../../tools/compliance/compliance.mjs')), ...(await import('../../tools/compliance/readme-status.mjs')) };
    if (!recordChecked) {
      recordChecked = true;
      const detail = changeRecordGap();
      if (detail) emitGap(`task-close-check: compliance change close-record: ${detail}`, '-', 'change', 'close-record', detail);
    }
    for (const { dir, name, sync, ids } of work) {
      if (sync) {
        try { if (tools.syncReadme(dir).wrote) console.error(`task-close-check: README status synced in ${name}`); } catch (err) { console.error(`task-close-check: README sync of ${name}: ${oneLine(err.message)}`); }
      }
      if (!ids.length) continue;
      const r = tools.checkItem(dir, { ids, onMissingScript: 'skip' });
      for (const g of [...r.tasks.flatMap((t) => t.gaps.map((x) => ({ task: t.id, ...x }))), ...r.item.map((x) => ({ task: 'item', ...x }))]) {
        const text = g.check === 'skipped' ? `task-close-check: compliance ${name} item checks skipped: ${g.detail} (set KAIZEN_ROOT)` : `task-close-check: compliance ${name} ${g.task} ${g.check}: ${g.detail}`;
        emitGap(text, name, g.task, g.check, g.detail, g.check !== 'skipped');
      }
    }
  } catch (err) {
    console.error(`task-close-check: compliance step failed: ${oneLine(err.message)}`);
  }
}

await recordCloses();
await complianceStep(closeWork);

if (input.stop_hook_active === true) {
  // Enforce cannot block this Stop, but its gaps are still shown: this is the only Stop that sees these closes.
  if (enforceGaps.length) console.error(enforceGaps.join('\n'));
  process.exit(0);
}
if (transcriptError) {
  console.error(`task-close-check: cannot read the transcript: ${transcriptError.message}`);
  process.exit(0);
}
// A damaged line is reported but never blocks.
if (malformed.length) console.error(`task-close-check: skipped ${malformed.length} malformed transcript line(s), first at line ${malformed.slice(0, 5).join(', ')}`);
if (!statusEdits.size && !enforceGaps.length) process.exit(0);

const gaps = [];
const counted = [];
const editedDone = new Map();
for (const [file, pieces] of statusEdits) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // The raw error text is left out: it adds nothing the hook can act on.
    console.error(`task-close-check: cannot read ${file}, skipped`);
    continue;
  }
  const { stray, first } = boardRows(text);
  if (stray) gaps.push(`${file}: ${stray} task row(s) outside the main table (first at line ${first}); move them into the table`);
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
    editedDone.set(path.dirname(file), [...(editedDone.get(path.dirname(file)) ?? []), id]);
    const dir = path.dirname(file);
    // Fails closed: any problem reading the tier leaves the codex report required.
    let codexNeeded = true;
    try {
      const { tierOf } = await import('../../tools/compliance/compliance.mjs');
      const { readLedger } = await import('../../tools/metrics/ledger.mjs');
      codexNeeded = tierOf(dir, id, doneRows[0].join(' '), readLedger(dir).rows).tier !== 'low';
    } catch { /* keep both reports required */ }
    for (const kind of codexNeeded ? ['validator', 'codex'] : ['validator']) {
      const report = `audits/${id}-${kind}.md`;
      if (!fs.existsSync(path.join(path.dirname(file), report))) gaps.push(`${file}: task ${id} is done but ${report} is missing`);
    }
  }
}
if (enforce) await complianceStep([...editedDone].map(([dir, ids]) => ({ dir, name: path.basename(dir), sync: false, ids })));
gaps.push(...enforceGaps);
// Use the file with the latest edit among those that have a counted task.
const saveFile = counted.reduce((best, f) => (best === undefined || lastEditAt.get(f) > lastEditAt.get(best) ? f : best), undefined);
if (saveFile !== undefined && lastSave < lastEditAt.get(saveFile)) gaps.push(`${saveFile}: no ${MEM_SAVE} call after the last STATUS.md edit`);

if (gaps.length) {
  console.error([...gaps, 'Before stopping: write each missing audit report (the validator report always, the codex report unless the task\'s tier file proves the low tier), add the closing record of a Change, save the task close with mem_save, or with the memory fallback when Engram is missing, then stop.'].join('\n'));
  process.exit(2);
}
