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
// A correction of the owner (a typed message that starts with the fixed word, see tools/compliance/corrections.mjs) asks for
// its owner-correction row the same way, under the mode of the metrics rule (see correctionStep); its words are never printed.
// Exit 2 with one gap per stderr line makes the agent keep working; it nudges once (stop_hook_active ends the loop).
// Any failure of the hook itself exits 0 with a message on stderr: it never blocks on its own error.
// Before those checks, on every Stop event, it writes the missing `close` ledger row of each `done` row dated today in the
// items of this session (see recordCloses), with the end its Updated cell gives or none (see endOf); that step never
// changes the exit code or the messages above, except for an item
// with `metrics/close-gate.json`: there a done row whose audit record is incomplete is reported (mode `log`) or gets no close
// row and exits 2 (mode `enforce`), and a task that closes gets the finding and audit rows of the `kaizen-findings` block of
// each of its `audits/<id>-verdicts-r<n>.md` files.
// Then the compliance step (see complianceStep) syncs the README status of those items and checks each close it recorded:
// by default a gap is one stderr line and one log line; with KAIZEN_COMPLIANCE=enforce the gaps also join the gaps above,
// with KAIZEN_COMPLIANCE=off the whole step (README sync and checks) is skipped. The same step checks the closing record of
// a Change: when the latest lane line of the transcript says Change and a commit follows it, the last `kaizen-close` block
// written after the last commit must be valid (see changeRecordGap).
// Last, the metrics rule (see metricsStep): every done row of the items of this session needs its estimate, audit, lesson
// and measure rows in the ledger, and a codex row when Codex audited, whatever tool wrote the board, unless the baseline of
// its item says it was done before the rule started (see tools/metrics/baseline.mjs). It ships in enforce mode: a session that
// worked on the row exits 2 with the command that writes each missing row, and in closer mode only the session that closed the
// task does; in log mode each gap is one log line and nothing is printed.
// When all that such a session's row lacks is its measure, or that measure is older than the last rework or than the done rows,
// and the row has the close row the measure needs, the hook measures by itself, in every mode but off: a measure can outlast
// the Stop, so it takes one marker for the row and starts self-measure.mjs, which it does not wait for. The row is not refused
// while that measure may still be running.
// After every rule come the close steps (see closeStepLines): for each task this session closed, the validator run and the
// skills that left no trace, one line each. A plan whose estimate the session recorded with no trace of its approval gets one
// more line (see approvalStepLines). Alone they are Stop context on stdout with exit 0; with a refusal they follow it on stderr.
// A failure of either step is one stderr line and never changes the exit code.
// Before the close steps come the close rules (close-rules.mjs): each proof a task lacks is one decision line, and in enforce
// mode also one line of the refusal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MEM_SAVE = 'mcp__engram__mem_save';
const MEM_SUMMARY = 'mcp__engram__mem_session_summary';
const EDIT_TOOLS = ['Edit', 'MultiEdit', 'Write'];
// For the close rules: the calls that start a session, as a launch of a worker does, and those that read the memory.
const START_SESSION = /(^|__)start_session$/;
// The agent types that only read: a launch of one starts no task.
const READING_AGENTS = new Set(['Explore', 'Plan', 'local-docs-explorer', 'web-researcher', 'web-fetch']);
const MEM_READS = ['mcp__engram__mem_search', 'mcp__engram__mem_context'];
const TASK_ID = /^[A-Za-z]+\d+[A-Za-z0-9-]*$/;

// An exit 2 is discarded, as a hook that failed to start, when stderr says a file or a script could not be opened: no line
// written here may carry either phrase, whatever error text it quotes.
const writeError = console.error.bind(console);
console.error = (...args) => writeError(args.join(' ').replace(/no such file/gi, 'missing file').replace(/can't open/gi, 'cannot open'));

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

// For the metrics rule: each edit call of a STATUS.md with what it replaced and, from its result entry, the changed lines;
// and every call that names the board, the ledger or the metrics tool: its input text (command), the folder it ran in, its
// tool and, for a shell call, what it ran (shell).
const boardEdits = [];
const editById = new Map();
const boardCalls = [];
// The names stand alone: `mySTATUS.md.bak` or `other-metrics.mjs` is another file.
const BOARD_FILES = /(?<![\w.-])(?:STATUS\.md|ledger\.jsonl|metrics\.mjs)(?![\w-]|\.\w)/;
// What the close steps read: the shell commands and the folder of each, the skills called, the first time of the transcript
// and the hook texts of a Stop, in the two forms a transcript keeps them.
const shellRuns = [];
// The shell commands and board edits written after the last Stop of the transcript, which keeps one summary entry per Stop.
let newRuns = [];
let newEdits = new Set();
const skillsUsed = new Set();
// Those this session called itself, for the close rules.
const ownSkills = new Set();
const hookTexts = [];
let startedAt;
// The same with no entry copied from another session, for the close rules.
let ownStartedAt;
const stringsOf = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(stringsOf) : []);
// The replaced and written text of an edit tool call: Edit, every MultiEdit edits[] entry, or Write content, which names
// nothing it replaces.
const editPieces = (name, toolInput) => (name === 'Write' ? [{ written: toolInput.content }]
  : (name === 'MultiEdit' ? (Array.isArray(toolInput.edits) ? toolInput.edits : []) : [toolInput]).map((e) => ({ old: e?.old_string, written: e?.new_string })))
  .filter((p) => typeof p.written === 'string');

// What the correction rule reads: the messages the person typed, in both places a transcript keeps them, and the result of
// each shell call, also of one that failed, as the recorder prints its line only after writing the row; at is the line of the
// message, or of the call. An entry that names another session is a copy from it and is not read.
const typed = [];
const shellCalls = new Map();
const shellResults = [];

// Tool calls in transcript order: the text written to each STATUS.md, the position of the last edit of each file and of the last mem_save.
const statusEdits = new Map();
const lastEditAt = new Map();
let lastSave = -1;
// For the close rules: the calls of this session that may have saved a memory, by call: { pos }, or the shell run, whose
// command says whether it did.
const ownSaves = new Map();
// The session rules, asked below of a session with an item; not loaded where they ask nothing.
let sessionRules, sessionRead, sessionLost;
if (process.env.KAIZEN_COMPLIANCE !== 'off' && process.env.KAIZEN_ROLE !== 'worker' && input.stop_hook_active !== true) {
  try { sessionRules = await import('./session-rules.mjs'); sessionRead = sessionRules.sessionFacts(input); }
  catch (e) { sessionLost = `task-close-check: session rules not loaded: ${String(e?.message ?? 'no reason given').replace(/\s+/g, ' ')}`; }
}
// For the close rules: the launches of workers, by call, and the memory calls with those that answered.
const launches = new Map();
const memoryCalls = new Map();
const memoryAnswers = [];
const malformed = [];
let transcriptError;
// Lane, commit and text events of the transcript, for the closing record of a Change: the latest lane named, whether a commit
// followed it, and the assistant texts written after that last commit.
const { lastLane } = await import('../lib/lane.mjs').catch((e) => { console.error(`task-close-check: cannot load the lane reader: ${e.message.replace(/\s+/g, ' ')}`); return { lastLane: () => null }; });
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
    // An `api-request-blob` entry keeps what was sent to the model: earlier calls and results again, on a later line and with
    // no working folder. Read as entries of their own, they would be second calls and second results.
    if (entry?.type === 'api-request-blob') return;
    sessionRead?.entry(entry, i + 1);
    startedAt ??= Date.parse(entry?.timestamp) || undefined;
    if (entry?.type === 'system' && entry.subtype === 'stop_hook_summary') { newRuns = []; newEdits = new Set(); }
    if (entry?.attachment?.type === 'hook_additional_context' && (entry.attachment.hookEvent ?? 'Stop') === 'Stop') hookTexts.push(...[entry.attachment.content].flat().filter((t) => typeof t === 'string'));
    const content = entry?.message?.content;
    if (typeof content === 'string' && entry.type === 'user' && content.startsWith('Stop hook feedback:')) hookTexts.push(content);
    const queued = entry?.type === 'attachment' && entry.attachment?.type === 'queued_command';
    const foreign = typeof entry?.sessionId === 'string' && typeof input.session_id === 'string' && entry.sessionId !== input.session_id;
    if (!foreign && (queued ? entry.attachment.origin : entry?.type === 'user' ? entry.origin : undefined)?.kind === 'human') {
      typed.push({ at: i, queued, content: queued ? entry.attachment.prompt : content, time: Date.parse(entry.timestamp) });
    }
    if (!foreign) ownStartedAt ??= Date.parse(entry?.timestamp) || undefined;
    if (!Array.isArray(content)) return;
    for (const item of content) {
      if (item?.type === 'text' && entry.type === 'assistant' && typeof item.text === 'string') {
        // The last lane line of a text sets the lane; a new lane forgets the commits made before it.
        const named = lastLane(item.text);
        if (named) { lane = named; committed = false; textsAfterCommit = []; }
        if (committed) textsAfterCommit.push(item.text);
        continue;
      }
      if (item?.type === 'tool_result') {
        if (!foreign && shellCalls.has(item.tool_use_id)) shellResults.push({ at: shellCalls.get(item.tool_use_id), content: item.content });
        // A launch that failed launched no worker, and a save that failed saved nothing; of a shell call that failed only the
        // last command is known to have failed.
        const save = ownSaves.get(item.tool_use_id);
        if (item.is_error && save) save.failed = true;
        if (item.is_error) launches.delete(item.tool_use_id);
        else if (memoryCalls.has(item.tool_use_id)) memoryAnswers.push(memoryCalls.get(item.tool_use_id));
        memoryCalls.delete(item.tool_use_id);
        const edit = editById.get(item.tool_use_id);
        const patch = entry.toolUseResult?.structuredPatch;
        // An edit that failed changed no row.
        if (edit && item.is_error) edit.failed = true;
        else if (edit && Array.isArray(patch) && patch.length) edit.patch = patch;
        continue;
      }
      if (item?.type !== 'tool_use') continue;
      pos++;
      if (item.name === 'Skill') {
        const skill = String(item.input?.skill).split(':').pop();
        skillsUsed.add(skill);
        if (!foreign) ownSkills.add(skill);
      }
      const cwd = typeof entry.cwd === 'string' ? entry.cwd : undefined;
      let shell, run;
      if (item.name === 'Bash' || item.name === 'PowerShell') {
        shell = String(item.input?.command);
        run = { command: shell, cwd, tool: item.name, foreign, at: Date.parse(entry.timestamp), pos, line: i + 1 };
        shellRuns.push(run);
        newRuns.push(run);
        if (item.id && !foreign) shellCalls.set(item.id, i);
      }
      if (!foreign) {
        const worker = item.name === 'Agent' || item.name === 'Task' ? !READING_AGENTS.has(item.input?.subagent_type) : START_SESSION.test(item.name);
        if (worker) launches.set(item.id || pos, { texts: [item.input?.description, item.input?.title], at: pos });
        if (item.id && (MEM_READS.includes(item.name) || shell?.includes('memory-fallback'))) memoryCalls.set(item.id, { tool: item.name, at: pos, command: shell });
      }
      // An input nested too deep to walk only leaves this call out: the checks of the transcript go on.
      try {
        const said = stringsOf(item.input).join('\n');
        if (BOARD_FILES.test(said)) boardCalls.push({ command: said, cwd, tool: item.name, shell });
      } catch { /* not a call that names the board */ }
      if (item.name === 'Bash' && GIT_COMMIT.test(String(item.input?.command))) { committed = true; textsAfterCommit = []; }
      const file = item.input?.file_path;
      // Only the edit tools write a STATUS.md: a Read of it is not an edit.
      const pieces = typeof file === 'string' && EDIT_TOOLS.includes(item.name) && file.split(/[\\/]/).pop() === 'STATUS.md' ? editPieces(item.name, item.input) : null;
      if (pieces) {
        const key = path.resolve(input.cwd ?? '.', file);
        statusEdits.set(key, [...(statusEdits.get(key) ?? []), ...pieces.map((p) => p.written)]);
        lastEditAt.set(key, pos);
        const edit = { key, pieces, foreign, at: Date.parse(entry.timestamp) };
        boardEdits.push(edit);
        newEdits.add(edit);
        if (item.id) editById.set(item.id, edit);
      } else {
        if (item.name === MEM_SAVE || isFallbackSave(item)) lastSave = pos;
        // The close rules also take a session summary and the command of Engram for a save; the last block does not.
        if (!foreign && (item.name === MEM_SAVE || item.name === MEM_SUMMARY || /engram|memory-fallback/i.test(shell ?? ''))) ownSaves.set(item.id || pos, { ...run, pos });
      }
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

const saysDone = (c, cols) => plain(c[cols.state] ?? '').replace(/[^A-Za-z]/g, '').toLowerCase() === 'done';

// Close rows: a `done` row dated today in an item of this session gets its `close` ledger row, so a close is
// recorded even when the board was edited through a script. The items are the `NNN - Name` folders of the items root and of
// its items-resolved folder whose ledger has this session's row, plus the folder of every STATUS.md this session edited.
// It never changes the exit code; each failure is one stderr line.
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

// Items of this session with a readable board: the compliance step syncs their README and checks the closes recorded here.
const closeWork = [];
// Every item of this session, for the metrics rule, which reads the board on its own.
const sessionItems = [];
// Every item folder under the items root, and its name: a call that names one, or ran inside one, speaks of that item,
// whether or not the session works on it.
const itemNames = [];
const allItems = [];

// The estimate against the wall time, from the rows already read. Only a courtesy: a missing function, an exception or
// nothing to compare leaves the plain line.
function comparison(estimateVsActual, rows, close) {
  try { const text = estimateVsActual(rows, close); return text ? `; ${text}` : ''; } catch { return ''; }
}

// The close gate switch of an item, `metrics/close-gate.json`: { mode: log|enforce, since: YYYY-MM-DD }. No file, or
// KAIZEN_COMPLIANCE=off, is no gate; a file that reads but cannot be used is one stderr line and no gate either. A file that is
// there and cannot be read is `{ unreadable: true }`: the mode is unknown, so the item gets no close row at this Stop.
const switches = new Map();
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
// The clock time after the date of an Updated cell: ISO `T16:20`, in the zone it names, or ` 16:20`. With am or pm, a zone
// word, or a second number after it (a range, an offset), the words do not give one local time, and none is read.
const ISO_CLOCK = /^T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?(?![\p{L}\p{N}]|\s*[-+–]\s*\d)/u;
const CLOCK = /^ +(\d{1,2}):(\d{2})(?::(\d{2}))?(?![\p{L}\p{N}]|\s*[-+–]\s*\d|\s*(?:[ap]\.?m|UTC|GMT|Z)(?![\p{L}\p{N}]))/iu;
// The moment that the date and the text after it give, local time without a zone; undefined when they give none.
function clockTime(date, rest) {
  const m = ISO_CLOCK.exec(rest) ?? CLOCK.exec(rest);
  if (!m) return undefined;
  const [, hour, minute, second = '00', zone = ''] = m;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const ms = Date.parse(`${date}T${hour.padStart(2, '0')}:${minute}:${second}${zone.replace(/^([+-]\d\d)(\d\d)$/, '$1:$2')}`);
  return Number.isNaN(ms) ? undefined : ms;
}
// The date an Updated cell starts with, alone or followed by text (`2026-12-28 16:20: DONE`) or by an ISO time, else ''. With
// any other letter, a digit or a dash right after it, it is part of a longer word and no date.
function cellDate(cell) {
  const [date, rest] = [cell.slice(0, 10), cell.slice(10)];
  const word = /^[\p{L}\p{N}-]/u.test(rest) && !(rest.startsWith('T') && clockTime(date, rest) !== undefined);
  return isDate(date) && !word ? date : '';
}
// What a cell dated today says of the end of its task: undefined, it ended now (the bare date); an ISO time, the one its
// clock gives; null, nothing that can be written as the end: other text, or a time still to come.
function endOf(cell) {
  if (cell.length === 10) return undefined;
  const ms = clockTime(cell.slice(0, 10), cell.slice(10));
  return ms !== undefined && ms <= Date.now() ? new Date(ms).toISOString() : null;
}
// The switch text, never read through a link or from outside the item folder.
function switchText(dir) {
  const file = path.join(dir, 'metrics', 'close-gate.json');
  const link = fs.lstatSync(file).isSymbolicLink();
  const to = link ? '' : path.relative(fs.realpathSync(dir), fs.realpathSync(file));
  if (link || to.startsWith('..') || path.isAbsolute(to)) throw Object.assign(new Error('is a link'), { code: 'is a link' });
  return fs.readFileSync(file, 'utf8');
}
// One stderr line about the switch of an item, and its log row; a worker pane writes nothing.
function switchProblem(name, line) {
  console.error(line);
  if (process.env.KAIZEN_ROLE !== 'worker') logLine('unknown', name, '-', 'switch', line);
}
function closeGateSwitch(dir, name) {
  if (compliance === 'off') return null;
  const key = realOrNull(dir) ?? dir;
  if (switches.has(key)) return switches.get(key);
  let found = null;
  let text;
  try {
    text = switchText(dir);
  } catch (err) {
    // ENOTDIR: `metrics` is not a folder, so there is no switch file either.
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      found = { unreadable: true };
      switchProblem(name, `task-close-check: close gate of ${name} not read: metrics/close-gate.json (${err.code ?? oneLine(err.message)}); no close row is written at this stop`);
    }
  }
  if (text !== undefined) {
    try {
      // A byte order mark is what Windows PowerShell writes.
      const { mode, since } = JSON.parse(text.replace(/^\uFEFF/, '')) ?? {};
      if (mode !== 'log' && mode !== 'enforce') throw new Error('mode is not log or enforce');
      if (!isDate(since)) throw new Error('since is not a YYYY-MM-DD date');
      found = { mode, since };
    } catch (err) {
      switchProblem(name, `task-close-check: close gate of ${name} ignored: ${oneLine(err.message)}`);
    }
  }
  switches.set(key, found);
  return found;
}

// The refusals already logged today, read from the log at the first one: the same refusal of the same task is one row a day.
let loggedToday;
function logRefusal(mode, item, task, check, detail, extra = {}) {
  if (!loggedToday) {
    loggedToday = new Set();
    let past = [];
    try { past = fs.readFileSync(logFile, 'utf8').split('\n'); } catch { /* no log yet */ }
    for (const line of past) {
      try {
        const x = JSON.parse(line);
        if (localDate(new Date(x.time)) === localDate()) loggedToday.add(logKey(x));
      } catch { /* a damaged line stands for no refusal */ }
    }
  }
  const key = logKey({ check, detail, ...extra });
  if (loggedToday.has(key)) return;
  loggedToday.add(key);
  logLine(mode, item, task, check, detail, extra);
}
const logKey = ({ check, detail, session, refused }) => `${check}\n${detail}\n${session}\n${refused}`;
// Who was judged and whether this Stop refuses for it: with stop_hook_active nothing is refused.
const judgedAs = (refused) => ({ session: typeof input.session_id === 'string' ? input.session_id : '', refused: refused && input.stop_hook_active !== true });

// Appends the finding and audit rows the verdicts files call for and the ledger lacks, finding rows first: an audit row seals
// the findings of its round. Each write reads the ledger again under its lock, so a row written meanwhile is not repeated, and
// stops when a round no longer matches or is now sealed. That check is the seal of these rows: recordMany runs none itself.
// Every row is marked `by: close`.
function writeRows(checker, recordMany, { dir, id, rounds, ledger }) {
  const lacking = checker.missingRows(rounds, id, ledger);
  // A round that differs or is sealed is already named as a gap and takes nothing.
  const left = new Set([...lacking.differing, ...(lacking.sealed ?? []).map((s) => s.round)]);
  const open = rounds.filter((r) => !left.has(r.round));
  for (const kind of ['finding', 'audit']) {
    if (!lacking[kind].length) continue;
    recordMany(dir, kind, ({ rows, errors }) => {
      if (errors.length) throw new Error(`ledger has ${errors.length} error line(s), fix them first`);
      const now = checker.missingRows(open, id, rows);
      if (now.differing.length || now.sealed) throw new Error('the ledger changed while its rows were written');
      return now[kind];
    }, { by: 'close' });
  }
}

// Whether audits/ holds a verdicts file of the task, or cannot be listed: asked when the compliance module does not load.
function mayHoldVerdicts(dir, id) {
  try {
    return fs.readdirSync(path.join(dir, 'audits')).some((n) => n.startsWith(`${id}-verdicts`));
  } catch (err) {
    return err.code !== 'ENOENT';
  }
}

// Runs the close gate of one done row. True when its close row is to be written: in log mode, where each gap is a
// `would refuse` line, and in enforce mode only without a gap. A task that would close also gets the rows of its verdicts
// files, written before the close row. A gate that fails itself writes no close row under enforce, so the next Stop tries
// again. When those rows, or the ledger, cannot be read or written, no mode writes a close row, as it would end the
// retries. Neither changes the exit code.
function passesGate(checker, mode, { dir, name, id, rows, ledger, unreadLedger, recordMany }) {
  const failed = (err, after = '') => {
    const line = `task-close-check: close gate of ${id} in ${name} failed: ${oneLine(err.message)}${after}`;
    console.error(line);
    logLine(mode, name, id, 'gate failed', line);
  };
  const retry = (err) => {
    failed(err, '; the close row is not written, the next stop tries again');
    return false;
  };
  if (unreadLedger) return retry(unreadLedger);
  let gaps = [];
  try {
    if (checker.loadError) throw checker.loadError;
    // Every done row of the id is checked; a gap they share is one line.
    gaps = [...new Set(rows.flatMap(({ row, detail }) => checker.closeGate(dir, id, { row, detail, ledger })))];
    if (rows.length > 1 && checker.deliveredDiffer(rows.map((r) => r.detail))) gaps.push(`the board holds ${rows.length} done rows for ${id} with different delivered values`);
  } catch (err) {
    // Without the module the rows of a verdicts file cannot be derived.
    if (checker.loadError && mayHoldVerdicts(dir, id)) return retry(err);
    failed(err);
    if (mode === 'enforce') return false;
    if (checker.loadError) return true;
  }
  let rounds = [];
  let unread;
  // Only a task that would close has its verdicts read; in log mode every gated task does.
  if (mode === 'log' || !gaps.length) {
    try {
      const found = checker.findingRounds(dir, id);
      rounds = found.rounds;
      const { differing, sealed = [] } = checker.missingRows(rounds, id, ledger);
      gaps.push(...found.gaps, ...differing.map((n) => `the ledger already holds different rows for round ${n}`));
      gaps.push(...sealed.map((s) => `the ledger already holds audit rows for round ${s.round} without finding ${checker.reportValue(s.id)}`));
    } catch (err) {
      unread = err;
    }
  }
  for (const gap of gaps) {
    const message = `task-close-check: close of ${id} in ${name} refused: ${gap}`;
    if (mode === 'enforce') refusals.push(message); else console.error(`would refuse: ${message}`);
    logRefusal(mode, name, id, mode === 'enforce' ? 'refused' : 'would refuse', message);
  }
  if (unread) return retry(unread);
  if (mode === 'enforce' && gaps.length) return false;
  try {
    writeRows(checker, recordMany, { dir, id, rounds, ledger });
  } catch (err) {
    return retry(err);
  }
  return true;
}

async function recordCloses() {
  const root = process.env.KAIZEN_ITEMS_ROOT;
  if (!root) return;
  try {
    const { readLedger, estimateVsActual, recordMany, lastBaseline, ENDED_AT } = await import('../../tools/metrics/ledger.mjs');
    const { recordInItem } = await import('../lib/item-ledger.mjs');
    // A failure to load the tier reader leaves the close row without a tier field, and is the close gate's own failure.
    const checker = await import('../../tools/compliance/compliance.mjs').catch((err) => ({ loadError: err }));
    const { tierOf } = checker;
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
        itemNames.push(e.name);
        const dir = path.join(parent, e.name);
        try {
          const real = realOrNull(dir);
          if (!real) continue;
          allItems.push({ name: e.name, dir, real });
          if (!inside(real)) {
            console.error(`task-close-check: skipped ${e.name}: outside the items root`);
            continue;
          }
          // The ledger is read once: its rows give the session check and the ids that already have a close.
          let rows = [];
          let unreadLedger;
          try { rows = readLedger(dir, { strict: true }).rows; } catch (err) { unreadLedger = err; }
          if (!editedDirs.has(real) && !(sid && rows.some((x) => x.kind === 'session' && x.id === sid))) continue;
          sessionItems.push({ dir, name: e.name, real });
          let text;
          try { text = fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
          const cols = findColumns(text, true);
          if (!cols) continue;
          const work = { dir, name: e.name, sync: true, ids: [] };
          closeWork.push(work);
          const gate = closeGateSwitch(dir, e.name);
          // An unreadable switch writes no close row. A worker pane writes none for a gated item either: a row written there
          // would end the gate for good.
          if (gate && (gate.unreadable || process.env.KAIZEN_ROLE === 'worker')) continue;
          const closed = new Set(rows.filter((x) => x.kind === 'close').map((x) => x.task));
          const doneRows = cols.rows.filter((c) => plain(c[cols.state] ?? '') === 'done');
          // With the switch, every done row updated on or after `since` is gated, all the rows of a repeated id together.
          const gated = new Map();
          for (const c of gate ? doneRows : []) {
            const id = taskId(c[cols.task] ?? '');
            const updated = cellDate(plain(c[cols.updated] ?? ''));
            if (id && updated && updated >= gate.since) gated.set(id, [...(gated.get(id) ?? []), c]);
          }
          const detailAt = cells(text.split(/\r?\n/)[cols.at]).map((c) => plain(c).toLowerCase()).indexOf('detail');
          // The ends that the done rows dated today give, for each id.
          const ends = new Map();
          for (const c of doneRows) {
            const id = taskId(c[cols.task] ?? '');
            const updated = plain(c[cols.updated] ?? '');
            if (id && cellDate(updated) === today) ends.set(id, (ends.get(id) ?? new Set()).add(endOf(updated)));
          }
          const ids = new Set([...gated.keys(), ...ends.keys()].filter((id) => !closed.has(id)));
          // What an earlier Stop saw finished, by the baseline as it stood before this one, which the metrics rule writes
          // later. With no row that reads back, nothing was seen.
          const seen = new Set(Object.keys(lastBaseline(rows)?.done ?? {}));
          for (const id of ids) {
            const taken = gated.get(id)?.map((c) => ({ row: c.join(' '), detail: c[detailAt] ?? '' }));
            if (taken && !passesGate(checker, gate.mode, { dir, name: e.name, id, rows: taken, ledger: rows, unreadLedger, recordMany })) continue;
            const fields = { task: id };
            // A gated id with no row dated today ends now. A task that an earlier Stop saw finished, or whose rows give
            // different ends, ended at a time nobody can tell here: its row claims none.
            const said = ends.get(id);
            if (said) {
              const end = !seen.has(id) && said.size === 1 ? [...said][0] : null;
              if (end === null) fields.backfilled = 'yes';
              else if (end) fields[ENDED_AT] = end;
            }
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
          // Without the module that quotes them, neither the folder name nor the error text is printed.
          console.error(`task-close-check: close rows of ${checker.loadError ? `one item: ${err.code ?? 'error'}` : `${checker.shellWord(e.name)}: ${checker.errorText(err)}`}`);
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
// Absolute, as the measure it starts runs in another folder.
const guardHome = path.resolve(process.env.KAIZEN_GUARD_HOME || (fs.existsSync(path.join(hookRoot, 'manifest.json')) ? hookRoot : path.join(os.homedir(), '.claude', 'kaizen')));
const logFile = path.join(guardHome, 'logs', 'compliance.jsonl');
const enforceGaps = [];
// Refusals of the close gate of items switched to enforce: they exit 2 on their own.
const refusals = [];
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
  logLine(enforce ? 'enforce' : 'log', item, task, check, detail);
}

function logLine(mode, item, task, check, detail, extra) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${JSON.stringify({ time: new Date().toISOString(), mode, item, task, check, detail, ...extra })}\n`);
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
      // On a gated item the close gate owns the reports: this step only prints, without its reports and gate lines.
      const gated = Boolean(closeGateSwitch(dir, name));
      for (const g of [...r.tasks.flatMap((t) => t.gaps.map((x) => ({ task: t.id, ...x }))), ...r.item.map((x) => ({ task: 'item', ...x }))]) {
        if (gated && (g.check === 'reports' || g.check === 'gate')) continue;
        const text = g.check === 'skipped' ? `task-close-check: compliance ${name} item checks skipped: ${g.detail} (set KAIZEN_ROOT)` : `task-close-check: compliance ${name} ${g.task} ${g.check}: ${g.detail}`;
        emitGap(text, name, g.task, g.check, g.detail, !gated && g.check !== 'skipped');
      }
    }
  } catch (err) {
    console.error(`task-close-check: compliance step failed: ${oneLine(err.message)}`);
  }
}

// The shipped settings of the metrics rule. KAIZEN_METRICS_GATE=<off|log|enforce|closer>[:<ISO time with offset>] replaces the
// mode and, after the colon, the start time of the rule (`since`). The start time, shipped or replaced, counts only for an item
// that has no baseline yet: it goes into the baseline of that item, and an item that has one keeps the start written there.
const METRICS_GATE = { mode: 'enforce', since: '2026-12-29T00:00:00-05:00' };
const GATE_VALUE = /^(off|log|enforce|closer)(?::(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})))?$/;
// { mode, since }, or null when the rule is off. A value that cannot be used is one line and the shipped settings.
function metricsGate() {
  if (compliance === 'off') return null;
  const value = process.env.KAIZEN_METRICS_GATE;
  let { mode, since } = METRICS_GATE;
  if (value) {
    const m = GATE_VALUE.exec(value);
    // Date.parse moves a day that does not exist into the next month, so the day is checked on its own.
    if (m && (!m[2] || (isDate(m[2].slice(0, 10)) && !Number.isNaN(Date.parse(m[2]))))) {
      mode = m[1];
      since = m[2] ?? since;
    } else console.error(`task-close-check: unknown KAIZEN_METRICS_GATE value "${value}", using the shipped settings`);
  }
  return mode === 'off' ? null : { mode, since };
}

// The ids whose row an edit call changed to done: more done rows of the id after the call than before it, read in the
// changed lines the transcript kept, else in the written text widened to whole lines of the current board, with the replaced
// text put back for the rows as they were.
function turnedDone(board, cols, idOf, edits) {
  const doneIds = (lines) => lines.filter((l) => l.includes('|')).map(cells).filter((c) => saysDone(c, cols)).map(idOf).filter(Boolean);
  const bare = (s) => s.replace(/[\r\n]+$/, '');
  const ids = new Set();
  for (const { pieces, patch } of edits) {
    const marked = (mark) => patch.flatMap((hunk) => hunk.lines ?? []).filter((l) => l.startsWith(mark)).map((l) => l.slice(1));
    const sides = patch ? [[marked('-'), marked('+')]] : pieces.map(({ old, written }) => {
      const after = wholeLines(board, written);
      const before = typeof old === 'string' ? after.replace(bare(written), () => bare(old)) : '';
      return [before.split(/\r?\n/), after.split(/\r?\n/)];
    });
    for (const [before, after] of sides) {
      const was = doneIds(before);
      const now = doneIds(after);
      const count = (list, id) => list.filter((x) => x === id).length;
      for (const id of now) if (count(now, id) > count(was, id)) ids.add(id);
    }
  }
  return ids;
}

// The id as a whole word: `T1a` and `T1-b` do not name `T1`.
const wordOf = (id) => new RegExp(`(?<![A-Za-z0-9_-]|[A-Za-z0-9]\\.)${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`);
// The tools that only read. Such a call, like a shell command that only reads, is no work on a row.
const READ_TOOLS = ['Read', 'Grep', 'Glob'];
// Whether one of the calls names the id as a whole word.
function namedIn(calls, id) {
  const word = wordOf(id);
  return calls.some((call) => word.test(call));
}

// The items the metrics rule judged, each with the ids it has in scope, for the close steps.
const judged = [];
// Whether the metrics rule is on: with it off no step is named.
let metricsOn = false;

const metricsRefusals = [];
// The mode the metrics rule read, which the correction rule follows; null when it is off or the pane is a worker.
let gateRead = null;
// The measure the hook starts by itself (self-measure.mjs), loaded only when a row needs it.
let selfMeasure;
let unmarked = false;
// Who measures the stale row that key tells: { marker } when this Stop takes it, 'held' while the measure of an earlier one
// keeps the row from being refused, else undefined. readAt: when the ledger was read.
async function claimMeasure(dir, id, key, readAt) {
  try {
    selfMeasure ??= await import('./self-measure.mjs');
    const marker = selfMeasure.markerFile(guardHome, dir, id, key);
    if (selfMeasure.takeMarker(marker)) return { marker };
    return selfMeasure.holds(marker, readAt) ? 'held' : undefined;
  } catch (err) {
    if (!unmarked) console.error(`task-close-check: self measure not started, no marker could be made (${err.code ?? err.name})`);
    unmarked = true;
    return undefined;
  }
}

// The metrics rule. Every done row of an item of this session that its baseline does not exempt is judged by the state of
// the board, after the close rows, which may have added the audit rows of a task. A gap is one log line; in enforce mode it also refuses the Stop of a
// session that worked on the row, in closer mode only of the session that closed the task (see closedBySession). A worker pane is exempt, and any failure of the step is one line and no refusal.
async function metricsStep() {
  if (process.env.KAIZEN_ROLE === 'worker') return;
  const gate = metricsGate();
  gateRead = gate;
  metricsOn = gate !== null;
  if (!gate || !sessionItems.length) return;
  try {
    const { errorText, metricsGaps, shellWord, staleMeasure } = await import('../../tools/compliance/compliance.mjs');
    const { boardId, boardIds, inScope, stopBaseline } = await import('../../tools/metrics/baseline.mjs');
    const tool = path.join(hookRoot, 'tools', 'metrics', 'metrics.mjs');
    const steps = await import('../../tools/compliance/close-steps.mjs');
    const closer = gate.mode === 'closer';
    const work = boardCalls.filter((call) => !READ_TOOLS.includes(call.tool) && !(call.shell !== undefined && steps.readsOnly(call.shell)));
    // The log row of a gap, and its line of the refusal when the row is refused.
    const judge = ({ name, id, message, refused, owned }) => {
      logRefusal(gate.mode, name, id, 'metrics', message, { ...judgedAs(refused), owned });
      if (refused) metricsRefusals.push(message);
    };
    // The rows whose measure this Stop starts, judged once it is known whether the process started.
    const starting = [];
    for (const place of sessionItems) {
      const { dir, name, real } = place;
      try {
        const readBoard = () => fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8');
        let found;
        try { found = readBoard(); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
        if (!findColumns(found)) continue;
        const readAt = Date.now();
        // Even with no done row the board goes into the baseline: a task reopened now is seen only now.
        const { board, ledger, baseline, ignored, damaged, damagedMeasure, unsaved } = stopBaseline(dir, { readBoard, since: gate.since });
        // The code of a system error says enough; a refusal of the ledger is told by its text.
        const why = unsaved && (unsaved.code && unsaved.code !== 'REFUSED' ? unsaved.code : errorText(unsaved));
        for (const problem of [ignored && `baseline ignored: ${ignored}`, damaged && `baseline row damaged at ledger line ${damaged}`, damagedMeasure && `measure row damaged at ledger line ${damagedMeasure}`, unsaved && `baseline not saved: ${why}`].filter(Boolean)) {
          const line = `task-close-check: metrics of ${shellWord(name)}: ${problem}`;
          console.error(line);
          logRefusal(gate.mode, name, '-', 'metrics', line, judgedAs(false));
        }
        const cols = findColumns(board);
        if (!cols) continue;
        const idOf = (c) => boardId(c[cols.task] ?? '');
        const done = new Map();
        for (const c of cols.rows) {
          const id = saysDone(c, cols) ? idOf(c) : undefined;
          if (id) done.set(id, (done.get(id) ?? 0) + 1);
        }
        const onBoard = boardIds(board);
        const edits = boardEdits.filter((e) => !e.failed && realOrNull(path.dirname(e.key)) === real);
        const turned = turnedDone(board, cols, idOf, edits);
        const item = { place, cols, ledger, turned, turnedNew: turnedDone(board, cols, idOf, edits.filter((e) => newEdits.has(e))), ids: [],
          // For the close rules: when each reopened task was seen open again, and the rows this session itself turned done,
          // of all its edits or of those after a time, and those a copied edit turned between two times.
          reopened: baseline.reopened, ownTurned: (after) => turnedDone(board, cols, idOf, edits.filter((e) => !e.foreign && (after === undefined || e.at > after))),
          othersTurned: (from, until) => turnedDone(board, cols, idOf, edits.filter((e) => e.foreign && e.at >= from && e.at <= until)) };
        judged.push(item);
        // The calls of this item alone: every one for the named rule, the shell commands for the closer mode.
        const ofItem = (runs) => steps.commandsOfItem(runs, place, allItems, itemNames);
        const [named, commands] = closer ? [[], ofItem(shellRuns)] : [ofItem(work), []];
        for (const [id, doneRows] of done) {
          if (!inScope(id, { count: doneRows, baseline, ledger })) continue;
          item.ids.push(id);
          const reopened = Object.hasOwn(baseline.reopened, id) ? baseline.reopened[id] : undefined;
          const gaps = metricsGaps(dir, id, { ledger, tool, doneRows, reopened, boardIds: onBoard });
          if (!gaps.length) continue;
          // How the session owns the row: without the transcript nothing says who worked on it.
          let owned = 'unknown';
          if (!transcriptError && closer) owned = steps.closedBySession({ id, word: wordOf(id), ledger, start: startedAt, turned, commands }) ? 'closed' : 'none';
          else if (!transcriptError) owned = turned.has(id) ? 'edit' : namedIn(named, id) ? 'named' : 'none';
          const refused = gate.mode !== 'log' && owned !== 'none' && owned !== 'unknown';
          // A row the session is asked about that lacks its measure alone is measured by the hook. Without its close row it
          // lacks more: the measure cannot be taken.
          const alone = gaps.length === 1 && owned !== 'none' && owned !== 'unknown' && ledger.some((x) => x.kind === 'close' && x.task === id);
          const key = alone ? staleMeasure(id, { ledger, doneRows, reopened }) : undefined;
          const measure = key ? await claimMeasure(dir, id, key, readAt) : undefined;
          for (const gap of gaps) {
            const message = `task-close-check: metrics of ${shellWord(id)} in ${shellWord(name)} missing: ${gap}`;
            const found = { name, id, message, refused: refused && measure !== 'held', owned };
            if (measure?.marker) starting.push({ ...found, dir, marker: measure.marker });
            else judge(found);
          }
        }
      } catch (err) {
        const line = `task-close-check: metrics of ${shellWord(name)} not checked: ${errorText(err)}`;
        console.error(line);
        if (err.baseline) logRefusal(gate.mode, name, '-', 'metrics', line, judgedAs(false));
      }
    }
    // One process measures every task of this Stop, in turn.
    if (starting.length) {
      const tasks = starting.map(({ name, dir, id, marker }) => ({ item: name, dir: path.resolve(dir), id, marker }));
      const failure = await selfMeasure.startMeasures({ log: logFile, mode: gate.mode, tool, tasks }, hookRoot);
      for (const found of starting) {
        if (failure) {
          // With no process the next Stop asks at once, and the log says why none ran.
          try { selfMeasure.endMarker(found.marker, 'failed'); } catch { /* the marker ages out */ }
          logLine(gate.mode, found.name, found.id, 'self-measure', `the process did not start: ${failure}`);
        }
        judge({ ...found, refused: found.refused && Boolean(failure) });
      }
    }
  } catch (err) {
    console.error(`task-close-check: metrics rule failed: ${oneLine(err.message)}`);
  }
}

// The corrections of the owner with no owner-correction row, one gap each. Every gap is one log line a day, told apart by its
// line in the transcript and never by its words; unless the mode is log, a session with an item is refused. A failure is one line and no refusal.
async function correctionStep() {
  if (!gateRead || transcriptError) return;
  try {
    const { GENERAL_LINE, gapLine, openCorrections } = await import('../../tools/compliance/corrections.mjs');
    const open = openCorrections(typed, shellResults);
    if (!open.length) return;
    const slashed = (p) => p.split(path.sep).join('/');
    const tool = slashed(path.join(hookRoot, 'tools', 'metrics', 'metrics.mjs'));
    const [only, ...others] = sessionItems;
    const item = only && !others.length ? only : undefined;
    const refused = Boolean(only) && gateRead.mode !== 'log';
    const gaps = open.map((correction) => {
      const gap = gapLine(correction, { tool, item: item ? slashed(item.dir) : null });
      const when = Number.isNaN(correction.time) ? '' : `typed ${new Date(correction.time).toISOString()}, `;
      logRefusal(gateRead.mode, item?.name ?? '-', '-', 'correction', `${gap} (${when}line ${correction.at + 1})`, judgedAs(refused));
      return gap;
    });
    if (refused) metricsRefusals.push(...gaps, GENERAL_LINE);
  } catch (err) {
    // The code or the kind of the error alone: no text of a message may be printed.
    console.error(`task-close-check: the owner corrections were not checked: ${err.code ?? err.name}`);
  }
}

// The plan a record names in its first line, `run-validator: <plan> <row>`, by its file name.
const recordedPlan = (record) => /^run-validator: (.*) \S+$/.exec(record.split(/\r?\n/, 1)[0])?.[1].split(/[\\/]/).pop();

// The records run-validator left for a plan, none when its records folder is not there. The file name of a record may also
// start like the name of this plan (`T1.old` beside `T1`), so its first line decides.
function runRecords(plan) {
  const runs = path.join(path.dirname(plan), 'validator-runs');
  const mine = `${path.basename(plan).replace(/\.md$/i, '')}.`;
  let names = [];
  try { names = fs.readdirSync(runs); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  return names.filter((n) => n.startsWith(mine) && n.endsWith('.txt')).map((n) => fs.readFileSync(path.join(runs, n), 'utf8'))
    .filter((record) => recordedPlan(record) === path.basename(plan));
}

// The ids of a judged item that this session itself closed, for the close rules. As the close steps tell it, from the writes
// of this session alone (writes: its shell runs as the rules read them). A failed shell call still counts: a compound command
// can write the board and fail after it. For a task seen open again only the writes made after that count.
function closedOf(steps, { place, ledger, ids, reopened, ownTurned }, writes) {
  const commandsOf = (runs) => steps.commandsOfItem(runs, place, allItems, itemNames);
  const every = { commands: commandsOf(writes), turned: ownTurned() };
  return ids.filter((id) => {
    const after = Object.hasOwn(reopened, id) ? Date.parse(reopened[id]) : undefined;
    const written = after === undefined ? every : { commands: commandsOf(writes.filter((run) => run.at > after)), turned: ownTurned(after) };
    return steps.closedBySession({ id, word: wordOf(id), ledger: steps.closesOf(ledger, id, after), start: ownStartedAt, ...written });
  });
}

// The ids whose row, as an edit wrote it, said done: what the last block asks for.
function doneByEdit(text, cols, pieces) {
  const ids = new Set();
  for (const piece of pieces) {
    for (const line of wholeLines(text, piece).split(/\r?\n/)) {
      if (!line.includes('|')) continue;
      const c = cells(line);
      const id = taskId(c[cols.task] ?? '');
      if (id && saysDone(c, cols)) ids.add(id);
    }
  }
  return ids;
}

// Those of an item, from the edits that did not fail: the close rules of a task closed through the shell do not ask for them a
// second time.
function askedAfterEdit(place) {
  const ids = new Set();
  for (const { key, pieces, failed } of boardEdits) {
    if (failed || realOrNull(path.dirname(key)) !== place.real) continue;
    let text;
    try { text = fs.readFileSync(key, 'utf8'); } catch { continue; }
    const cols = findColumns(text);
    if (cols) for (const id of doneByEdit(text, cols, pieces.map((p) => p.written))) ids.add(id);
  }
  return ids;
}

// The close rules (close-rules.mjs) on the items the metrics rule judged: none with the compliance step off, in a worker pane
// or with the metrics rule off. A failure of the step is one line and no refusal.
const ruleRefusals = [];
// Which task each of them refused, and by which rule.
const refusedByRule = [];
async function rulesStep() {
  if (transcriptError || !judged.length) return;
  try {
    const { askRules, placeOfSave, sessionFacts, writingText } = await import('./close-rules.mjs');
    const steps = await import('../../tools/compliance/close-steps.mjs');
    // An escaped blank is read as a blank, so that an item name written that way is its name.
    const writes = shellRuns.filter((run) => !run.foreign).map((run) => ({ ...run, command: writingText(run.command, run.tool).replaceAll('\\ ', ' ') }));
    // The readers of the rules `reports` and `memory-save`, under one budget. The saves first: a budget they spend leaves no
    // close to read, so none is asked for a save that was not looked at. In their own try: the other rules go on when one fails.
    const budget = steps.readingBudget();
    const closedAt = new Map();
    let savedAt = -1;
    try {
      savedAt = [...ownSaves.values()].reduce((last, call) => Math.max(last, placeOfSave({ ...call, budget })), -1);
      for (const item of judged) {
        closedAt.set(item.place, steps.closedPlaces({ ...item, runs: steps.runsOnBoardOf(shellRuns, item.place, itemNames, budget), start: ownStartedAt,
          editedByOthers: (id, from, until) => item.othersTurned(from, until).has(id), budget }));
      }
    } catch (err) {
      closedAt.clear();
      console.error(`task-close-check: close rules reports and memory-save not run: ${err.code ?? err.name}`);
    }
    if (budget.spent) console.error('task-close-check: close rules reports and memory-save: the reading budget of this Stop was spent, so no close is claimed from what was left unread');
    const items = sessionItems.map((place) => {
      const item = judged.find((j) => j.place === place);
      if (!item) return place;
      return { ...place, cols: item.cols, ledger: item.ledger, closed: closedOf(steps, item, writes), closedAt: closedAt.get(place), edited: askedAfterEdit(place) };
    });
    const session = sessionFacts({
      skillsUsed: ownSkills, startedAt: ownStartedAt, launches: [...launches.values()], memoryAnswers, cwd: input.cwd, savedAt,
      shellRuns: shellRuns.filter((run) => !run.foreign).map(({ command, cwd, tool }) => ({ command, cwd, tool })),
    });
    const { refusals: found, refused, lines } = askRules({ items, session, sessionId: judgedAs(false).session, refusing: input.stop_hook_active !== true });
    for (const line of lines) console.error(line);
    ruleRefusals.push(...found);
    refusedByRule.push(...refused);
  } catch (err) {
    console.error(`task-close-check: close rules not run: ${oneLine(err.message)}`);
  }
}

// The close steps (tools/compliance/close-steps.mjs) of the tasks this session closed: a row the metrics rule has in scope,
// with no close row older than the session, that an edit or a shell call of the session set to done. The plan lookup is slow
// on a large item, and a session stops many times: the item folder is walked, once, and a records folder read only for a task
// whose closing write is newer than the last Stop. The other steps have no such limit. A failure is one line and no step.
async function closeStepLines() {
  let why = (err) => err.code ?? oneLine(err.message);
  try {
    why = (await import('../../tools/compliance/compliance.mjs')).errorText;
    const steps = await import('../../tools/compliance/close-steps.mjs');
    const tool = path.join(hookRoot, 'tools', 'run-validator', 'run-validator.mjs');
    const tasks = [];
    for (const { place, cols, ledger, turned, turnedNew, ids } of judged) {
      const { dir } = place;
      const ofItem = (runs) => steps.commandsOfItem(runs, place, allItems, itemNames);
      const commands = ofItem(shellRuns);
      const closed = ids.filter((id) => steps.closedBySession({ id, word: wordOf(id), ledger, start: startedAt, turned, commands }));
      if (!closed.length) continue;
      const added = ofItem(newRuns);
      const fresh = closed.filter((id) => steps.wroteDone({ id, word: wordOf(id), turned: turnedNew, commands: added }));
      const { findPlans, planOfItem } = await import('../../tools/run-validator/run-validator.mjs');
      const states = cols.rows.map((c) => plain(c[cols.state] ?? '').replace(/[^A-Za-z]/g, '').toLowerCase());
      let plans;
      const plansOf = (id) => (plans ??= findPlans(dir, fresh)).get(id);
      for (const id of closed) {
        const file = fresh.includes(id) ? planOfItem(dir, id, plansOf).file : undefined;
        // The rule of the documents refuses with the same command, so the step would say it twice.
        const refusedDocs = refusedByRule.some((r) => r.rule === 'docs-pair' && r.dir === dir && r.id === id);
        tasks.push({ id, dir, validate: file !== undefined && !steps.passed(runRecords(file)), docs: !refusedDocs && steps.docsDue(states, ledger, id) });
      }
    }
    return steps.closeLines({ tasks, tool, used: skillsUsed, said: steps.hookLines(hookTexts) });
  } catch (err) {
    console.error(`task-close-check: the close steps were not checked: ${why(err)}`);
    return [];
  }
}

// The approval each plan of the session lacks: its estimate recorded without the words of the owner, no approve-work add in
// the session and no live entry of the list for it. The list is read only when there is such a plan. A failure is one line.
async function approvalStepLines() {
  if (!metricsOn) return [];
  let why = (err) => err.code ?? oneLine(err.message);
  try {
    why = (await import('../../tools/compliance/compliance.mjs')).errorText;
    const steps = await import('../../tools/compliance/close-steps.mjs');
    if (steps.approvedByShell(shellRuns.map((run) => run.command))) return [];
    const plans = steps.unquotedPlans(shellRuns.map(({ command, cwd }) => ({ command, cwd: cwd ?? input.cwd ?? '.' })));
    if (!plans.length) return [];
    const { liveEntries } = await import('../../tools/approve-work/approve-work.mjs');
    const tool = path.join(hookRoot, 'tools', 'approve-work', 'approve-work.mjs');
    return steps.approvalLines({ plans, entries: liveEntries(), tool, said: steps.hookLines(hookTexts) });
  } catch (err) {
    console.error(`task-close-check: the approval of a plan was not checked: ${why(err)}`);
    return [];
  }
}

await recordCloses();
await complianceStep(closeWork);
await metricsStep();
await correctionStep();
await rulesStep();

const refusal = refusals.length ? [...refusals, 'Fix what is named; the close row is written only when nothing is refused.'] : [];
const unrecorded = metricsRefusals.length ? [...metricsRefusals, 'Record the rows named above with the commands given, then stop.'] : [];
const blocked = [...refusal, ...unrecorded, ...ruleRefusals];
if (input.stop_hook_active === true) {
  // Enforce cannot block this Stop, but its gaps are still shown: this is the only Stop that sees these closes.
  if (enforceGaps.length || blocked.length) console.error([...enforceGaps, ...blocked].join('\n'));
  process.exit(0);
}
if (transcriptError) {
  console.error(`task-close-check: cannot read the transcript: ${transcriptError.message}`);
  // The close gate reads the board and the reports, not the transcript: its refusal stands.
  if (refusal.length) console.error(refusal.join('\n'));
  process.exit(refusal.length ? 2 : 0);
}
// Named after every other rule: context for one more turn when nothing is refused, else lines after the refusal.
const steps = [...await closeStepLines(), ...await approvalStepLines()];
// The session rules: their refusal blocks with the others.
if (sessionItems.length && sessionLost) console.error(sessionLost);
if (sessionItems.length && sessionRead) {
  const asked = sessionRules.askSession({ facts: sessionRead.facts({ items: sessionItems }), session: judgedAs(false).session });
  for (const line of asked.lines) console.error(line);
  blocked.push(...asked.refusals);
}
const tell = () => {
  if (steps.length) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: steps.join('\n') } }));
};
// A damaged line is reported but never blocks.
if (malformed.length) console.error(`task-close-check: skipped ${malformed.length} malformed transcript line(s), first at line ${malformed.slice(0, 5).join(', ')}`);
if (!statusEdits.size && !enforceGaps.length && !blocked.length) {
  tell();
  process.exit(0);
}

const gaps = [];
const counted = [];
const editedDone = new Map();
for (const [file, pieces] of statusEdits) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // The raw error text is left out: it adds nothing the hook can act on. The path is printed by the rule for printed lines.
    const { shellWord } = await import('../../tools/compliance/compliance.mjs').catch(() => ({ shellWord: () => 'a STATUS.md' }));
    console.error(`task-close-check: cannot read ${shellWord(file)}, skipped`);
    continue;
  }
  const { stray, first } = boardRows(text);
  if (stray) gaps.push(`${file}: ${stray} task row(s) outside the main table (first at line ${first}); move them into the table`);
  const cols = findColumns(text);
  if (!cols) continue;
  const isDone = (c) => saysDone(c, cols);
  const candidates = doneByEdit(text, cols, pieces);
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

if (gaps.length) console.error([...gaps, 'Before stopping: write each missing audit report (the validator report always, the codex report unless the task\'s tier file proves the low tier), add the closing record of a Change, save the task close with mem_save, or with the memory fallback when Engram is missing, then stop.'].join('\n'));
if (blocked.length) console.error(blocked.join('\n'));
if (gaps.length || blocked.length) {
  if (steps.length) console.error(steps.join('\n'));
  process.exit(2);
}
tell();
