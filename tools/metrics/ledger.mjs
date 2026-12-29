// Item ledger: <itemDir>/metrics/ledger.jsonl, one JSON row per line, append-only.
// Usage: node ledger.mjs <itemDir> <kind> key=value ...   (exit 0 recorded, 2 refused or bad usage)
// Hidden judge scores have no kind here on purpose: they never enter the ledger.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { instructionHash } from './instructions.mjs';

const refuse = (m) => Object.assign(new Error(String(m).replace(/\s+/g, ' ')), { code: 'REFUSED' });
const text = (k, v) => {
  const s = typeof v === 'number' ? String(v) : v;
  if (s === undefined || s === '') throw refuse(`missing field: ${k}`);
  if (typeof s !== 'string') throw refuse(`bad value: ${k} must be text`);
  return s;
};
const nullableText = (k, v) => (v === null ? null : text(k, v));
const int = (min) => (k, v) => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < min) throw refuse(`bad number: ${k} must be an integer >= ${min}`);
  return n;
};
const matching = (re, what) => (k, v) => {
  if (typeof v !== 'string' || !re.test(v)) throw refuse(`bad ${what}: ${k} does not match ${re}`);
  return v;
};
const yesNo = (k, v) => {
  if (v !== 'yes' && v !== 'no') throw refuse(`bad value: ${k} must be yes or no`);
  return v;
};
export const TYPES = ['guard/hook', 'tool', 'doc/method', 'migration', 'product feature', 'bugfix', 'other'];
const taskType = (k, v) => {
  if (!TYPES.includes(v)) throw refuse(`bad type: ${k} must be one of ${TYPES.join(', ')}`);
  return v;
};
// The recorded metrics baseline of an item: the last baseline row of its ledger (see baseline.mjs). Its done counts have an
// entry for every id a Stop saw finished.
export const lastBaseline = (rows) => rows.findLast((x) => x.kind === 'baseline');

// The rows that say a finished task was worked on again.
export const REWORK = ['audit', 'correction', 'owner-correction'];
const backfilled = (k, v) => {
  if (v !== 'yes') throw refuse(`bad value: ${k} must be yes`);
  return v;
};
// A JSON object string (CLI) or an object; a measure may be null when the estimate has none (a plan gives minutes only).
const ESTIMATE = { activeMs: true, wallMs: true, tokens: true, costUsd: true };
const estimate = (k, v) => {
  let o = v;
  if (typeof v === 'string') { try { o = JSON.parse(v); } catch { throw refuse(`bad value: ${k} must be JSON`); } }
  if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).sort().join() !== Object.keys(ESTIMATE).sort().join()) {
    throw refuse(`bad value: ${k} must be an object with exactly ${Object.keys(ESTIMATE).join(', ')}`);
  }
  for (const [f, nullable] of Object.entries(ESTIMATE)) {
    const n = o[f];
    if (!(nullable && n === null) && !(typeof n === 'number' && Number.isFinite(n) && n >= 0)) throw refuse(`bad number: ${k}.${f} must be a finite number >= 0`);
  }
  if (o.tokens !== null && !Number.isSafeInteger(o.tokens)) throw refuse(`bad number: ${k}.tokens must be an integer >= 0`);
  return o;
};
const hasMinutes = (row) => typeof row.estimate?.wallMs === 'number';
// `minutes=<n>` is a task estimate typed by hand: a plain number of wall minutes, so that no JSON has to pass through a shell
// that drops its quotes. Input only: the row stores it as `estimate`.
function fromMinutes({ minutes, ...fields }) {
  if (fields.estimate !== undefined) throw refuse('give minutes= or estimate=, not both');
  const n = typeof minutes === 'string' && /^\d+(\.\d+)?$/.test(minutes) ? Number(minutes) : minutes;
  if (!Number.isFinite(n) || n < 0) throw refuse('bad number: minutes must be a number >= 0');
  return { ...fields, estimate: { activeMs: null, wallMs: Math.round(n * 60000), tokens: null, costUsd: null } };
}
// Review depth facts: the baseline commit and risk flag recorded at plan approval, and the tier a task closed under.
const baseSha = matching(/^[0-9a-f]{40}$/, 'base');
const risk = (k, v) => {
  if (v !== 'normal' && v !== 'high') throw refuse(`bad value: ${k} must be normal or high`);
  return v;
};
const tier = (k, v) => {
  if (v !== 'low' && v !== 'medium' && v !== 'high') throw refuse(`bad value: ${k} must be low, medium or high`);
  return v;
};
const task = matching(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'task');
const agent = matching(/^[A-Za-z0-9_-]+$/, 'agent');
const count = int(0);
const round = int(1);

// Findings: sources are a comma list of <auditor>:<ref>, stored as given.
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const sources = (k, v) => {
  if (v === undefined || v === '') throw refuse(`missing field: ${k}`);
  if (typeof v !== 'string' || !v.split(',').every((e) => /^[A-Za-z0-9_-]+:/.test(e) && REF.test(e.slice(e.indexOf(':') + 1)))) {
    throw refuse(`bad sources: ${k} must be a comma list of <auditor>:<ref> with no spaces`);
  }
  return v;
};
const oneOf = (values) => (k, v) => {
  if (!values.includes(v)) throw refuse(`bad value: ${k} must be one of ${values.join(', ')}`);
  return v;
};
// What was learned from a task: nothing, the file that holds the lesson, or why it was not kept. Never free text, so that
// the rows can be counted.
const LESSON_NOTE = /^(?:none|(?:kaizen|project|dropped):\s*\S[\s\S]*)$/;
const lessonNote = (k, v) => {
  const note = text(k, v);
  if (!LESSON_NOTE.test(note)) throw refuse(`bad ${k}: ${k} must be none, kaizen:<file>, project:<file> or dropped:<reason>`);
  return note;
};
// Cross-field rule, checked on input and on read: a finding is only RESOLVED or OPEN when it was confirmed.
const findingRules = (o) => {
  if ((o.outcome === 'RESOLVED' || o.outcome === 'OPEN') && o.verdict !== 'CONFIRMED') throw refuse(`bad value: outcome ${o.outcome} needs verdict CONFIRMED`);
};

// Run accounting. `unknown` is a legal literal for a reading that could not be taken; nothing is ever filled in.
const present = (fn) => (k, v) => {
  if (v === undefined || v === '') throw refuse(`missing field: ${k}`);
  return fn(k, v);
};
const usedPct = present((k, v) => {
  if (v === 'unknown') return v;
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || n < 0 || n > 100) throw refuse(`bad number: ${k} must be an integer 0-100 or unknown`);
  return n;
});
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
// Date.parse rolls impossible dates over (Feb 30 becomes Mar 2), so the day and clock fields are checked on their own.
const realTime = ([, y, mo, d, h, mi, s]) => {
  const monthEnd = new Date(0);
  monthEnd.setUTCFullYear(Number(y), Number(mo), 0);
  return Number(d) <= monthEnd.getUTCDate() && Number(h) <= 23 && Number(mi) <= 59 && Number(s ?? 0) <= 59;
};
const isoTime = (k, v) => {
  const m = typeof v === 'string' && ISO_TIME.exec(v);
  if (!m || Number.isNaN(Date.parse(v)) || !realTime(m)) throw refuse(`bad time: ${k} must be an ISO time with Z or an offset`);
  return v;
};
const readAt = present((k, v) => (v === 'unknown' ? v : isoTime(k, v)));
// Cross-field rule, checked on input and on read: after a quota death a new attempt exists only on the owner's request.
const launchRules = (o) => {
  if (o.event === 'quota-death' && o.owner !== 'yes') throw refuse('bad value: event quota-death needs owner=yes (after a quota death, one new attempt only on the owner\'s request)');
};
const CLOCK_SKEW_MS = 60000;
// The field that gives a close row its time in place of the moment of writing, for a caller that knows when the work ended.
// A symbol, so that nothing typed on a command line can name it.
export const ENDED_AT = Symbol('ended at');

// A map from task id to a value, every value passing test.
const byId = (test, what) => (k, v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.values(v).every(test)) throw refuse(`bad value: ${k} must map task ids to ${what}`);
  return v;
};
const counts = byId((n) => Number.isSafeInteger(n) && n >= 0, 'integers >= 0');
const times = byId((t) => { try { return Boolean(isoTime('time', t)); } catch { return false; } }, 'ISO times');

// The numbers of a measured task. One that could not be measured is null and carries the reason why.
const orNull = (fn) => (k, v) => (v === null ? null : fn(k, v));
const amount = (k, v) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw refuse(`bad number: ${k} must be a finite number >= 0`);
  return v;
};
const whole = orNull(count);
const cost = orNull(amount);
const MEASURED = {
  wallMs: whole, activeMs: whole, tokens: whole, costUsd: cost, validatorTokens: whole, validatorCostUsd: cost,
  codexTokens: whole, rounds: whole, reported: whole, confirmed: whole, sessions: whole, missingSessions: whole, doneRows: whole,
};
export const MEASURE_FIELDS = Object.keys(MEASURED);
const reasonTexts = (k, v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.values(v).every((t) => typeof t === 'string' && t.trim())) throw refuse(`bad value: ${k} must map fields to texts`);
  return v;
};
// Cross-field rule, checked on write and on read: a null says why, field by field.
const measureRules = (o) => {
  const bare = MEASURE_FIELDS.find((f) => o[f] === null && !Object.hasOwn(o.reasons, f));
  if (bare) throw refuse(`bad value: null ${bare} needs a reason`);
};

// kind -> [required fields, optional fields], each field -> normalizer
const SCHEMA = {
  session: [{ id: text }, { note: text, backfilled }],
  tag: [{ agent, task, round }, { backfilled }],
  task: [{ task, type: taskType }, { estimate, backfilled, base: baseSha, risk }],
  close: [{ task }, { backfilled, tier }],
  audit: [{ task, round, auditor: text, reported: count, unique: count, confirmed: count, refuted: count, unproven: count }, { found_confirmed: count, backfilled }],
  codex: [{ task, round, log: text }, {}],
  tdd: [{ task, red: yesNo, green: yesNo, tests_added: count }, {}],
  correction: [{ task, round: int(2) }, { backfilled }],
  escaped: [{ task, note: text }, {}],
  lesson: [{ task, note: lessonNote }, { backfilled }],
  // What the owner had to correct in a task, recorded by the orchestrator.
  'owner-correction': [{ task, note: text }, { backfilled }],
  finding: [{ task, round, id: matching(REF, 'id'), sources, verdict: oneOf(['CONFIRMED', 'REFUTED', 'UNPROVEN', 'UNVERIFIED']) },
    { outcome: oneOf(['RESOLVED', 'OPEN', 'PARKED', 'INTENTIONAL', 'IRRELEVANT']), where: text }, findingRules],
  launch: [{ task, round, role: present(agent) }, { event: present(matching(REF, 'event')), owner: yesNo, note: text }, launchRules],
  quota: [{ source: present(agent), window: oneOf(['5h', 'weekly']), used: usedPct, read_at: readAt }, { resets_at: isoTime, account: text, note: text }],
  escalation: [{ task, event: present(matching(REF, 'event')), to: oneOf(['hub', 'owner']) }, { note: text }],
  // One row per write of an item's metrics baseline, holding all of it: the last one is what the baseline file must hold.
  baseline: [{ since: isoTime, done: counts, open: counts, reopened: times }, {}],
  // Everything but the task is measured: see DERIVED and recordMeasure.
  measure: [{ task }, {}, measureRules],
};
// Fields the code derives and stores; accepted on read, refused on input.
const instructionsHash = matching(/^[0-9a-f]{64}$/, 'instructions');
// Marks a finding or audit row the close hook wrote: its time is that of the close, not of any work.
const writer = oneOf(['close']);
const DERIVED = {
  codex: [{ tokens: count }, { model: nullableText, account: nullableText }], task: [{}, { instructions: instructionsHash }], close: [{}, { instructions: instructionsHash }],
  finding: [{}, { by: writer }], audit: [{}, { by: writer }],
  measure: [{ ...MEASURED, reasons: reasonTexts }, {}],
};

// One row per key for these kinds; the key is the field that names the row.
const UNIQUE = { session: 'id', task: 'task', close: 'task' };

function validate(fields, [required, optional, rules], derived) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw refuse('fields must be an object');
  const [dReq, dOpt] = derived ?? [{}, {}];
  const all = { ...required, ...optional, ...dReq, ...dOpt };
  for (const k of Object.keys(fields)) if (!Object.hasOwn(all, k)) throw refuse(`unknown field: ${k}`);
  const out = {};
  for (const [k, fn] of Object.entries({ ...required, ...dReq })) out[k] = fn(k, fields[k]);
  for (const [k, fn] of Object.entries({ ...optional, ...dOpt })) if (fields[k] !== undefined) out[k] = fn(k, fields[k]);
  rules?.(out);
  return out;
}

// Tokens: the wrapper's `codex-audit: tokens=<n>` line (taken from codex's own stderr) wins. Older logs fall back to the
// last `tokens used` pair; there the number is the leading digits of the next line, because codex's stdout can follow
// it without a newline. The count is not checked here: record() refuses unsafe integers.
export function parseCodexLog(logText) {
  const out = { tokens: null, model: null, account: null };
  const ls = String(logText).split(/\r?\n/).map((l) => l.trim());
  let wrapper = null;
  ls.forEach((l, i) => {
    let m;
    if ((m = /^codex-audit:\s*tokens=(\d+)$/i.exec(l))) wrapper = Number(m[1]);
    else if (l === 'tokens used' && (m = /^\d[\d,]*/.exec(ls[i + 1] ?? ''))) out.tokens = Number(m[0].replaceAll(',', ''));
    else if (out.model === null && (m = /^model:\s*(\S.*)$/.exec(l))) out.model = m[1];
    else if ((m = /^codex-audit:\s*account=(\S+)/i.exec(l))) out.account = m[1];
  });
  if (wrapper !== null) out.tokens = wrapper;
  return out;
}

export const errorPct = (estimate, actual) => (estimate ? Math.round(((actual - estimate) / estimate) * 100) : null);

// Wall time of a task up to its close: the close time minus the task's earliest other non-backfilled row. A row the close
// hook wrote (`by`) was written at the close, and a measure row is written about work already done, so neither starts anything.
// Null for a backfilled close, a task with no such row, or a negative difference.
export function actualWallMs(rows, close) {
  if (close.backfilled) return null;
  const start = Math.min(...rows.filter((r) => r.task === close.task && r.kind !== 'close' && r.kind !== 'measure' && !r.backfilled && !r.by).map((r) => Date.parse(r.time)));
  const actual = Date.parse(close.time) - start;
  return actual >= 0 ? actual : null;
}

// The line shown when a task closes: its task row estimate against actualWallMs. Null (print nothing) when that is null.
export function estimateVsActual(rows, close) {
  const actual = actualWallMs(rows, close);
  if (actual === null) return null;
  const est = rows.find((r) => r.kind === 'task' && r.task === close.task && hasMinutes(r))?.estimate.wallMs;
  const min = (ms) => Math.round(ms / 60000);
  const head = `estimate vs actual ${close.task}:`;
  // A zero estimate is still an estimate (the reports show it), but it has no percentage error.
  const pct = errorPct(est, actual);
  return est != null ? `${head} estimate ${min(est)} min wall, actual ${min(actual)} min wall, error ${pct === null ? 'n/a' : `${pct}%`}` : `${head} no estimate, actual ${min(actual)} min wall`;
}

const ledgerPath = (itemDir) => path.join(itemDir, 'metrics', 'ledger.jsonl');
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 10000;

// Exclusive lock file around read-check-append, so concurrent writers cannot both pass the duplicate check.
// Unlike an advisory log, a writer that cannot take the lock in time refuses: it never appends without it.
// shortcut: two writers that both find a stale lock can remove each other's fresh lock; upgrade if stale locks ever become common.
function takeLock(lock) {
  const giveUp = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      return;
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true }); } catch { /* released meanwhile */ }
      if (Date.now() > giveUp) throw refuse('ledger is busy, try again');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.floor(Math.random() * 15));
    }
  }
}

// True when the file has content and its last byte is not a newline: the next row would be glued to the last one.
function endsMidLine(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return false; }
  try {
    const { size } = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    return size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
  } finally { fs.closeSync(fd); }
}

// The input rules of a kind, for callers that must check a row before writing it.
export const normalize = (kind, fields) => validate(fields, SCHEMA[kind]);

// Runs fn under the ledger lock and always releases it.
function locked(itemDir, fn) {
  const lock = path.join(itemDir, 'metrics', 'ledger.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  takeLock(lock);
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

const appendRows = (itemDir, rows) => fs.appendFileSync(ledgerPath(itemDir), (endsMidLine(ledgerPath(itemDir)) ? '\n' : '') + rows.map((r) => JSON.stringify(r) + '\n').join(''));

// A write decision must not rest on a ledger it could not read.
function readStrict(itemDir) {
  try { return readLedger(itemDir, { strict: true }); } catch (e) { throw e.code === 'UNREADABLE' ? refuse(e.message) : e; }
}

// Once a task and round has an audit row its findings are fixed: only outcome and where may change on a known id.
function checkSeal(rows, f) {
  const same = (r) => r.task === f.task && r.round === f.round;
  if (!rows.some((r) => r.kind === 'audit' && same(r))) return;
  const prev = rows.findLast((r) => r.kind === 'finding' && same(r) && r.id === f.id);
  if (!prev || prev.sources !== f.sources || prev.verdict !== f.verdict) throw refuse(`findings sealed: ${f.task} round ${f.round} already has audit rows`);
}

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The lesson file a note names must be there: a `kaizen:` one under lessons/ of the Kaizen root, a `project:` one by its
// absolute path or inside the item folder.
function checkLessonFile(itemDir, note) {
  const [, form, name] = /^(kaizen|project):([\s\S]*)$/.exec(note) ?? [];
  if (!form) return;
  const base = path.resolve(form === 'kaizen' ? path.join(process.env.KAIZEN_ROOT || toolRoot, 'lessons') : itemDir);
  const file = path.resolve(base, name);
  const to = path.relative(base, file);
  // Only a whole `..` segment leaves the folder: a file name may itself begin with two dots.
  const inside = to !== '..' && !to.startsWith('..' + path.sep) && !path.isAbsolute(to);
  let found = false;
  try { found = (inside || (form === 'project' && path.isAbsolute(name))) && fs.statSync(file).isFile(); } catch { /* not there */ }
  if (!found) throw refuse(`no lesson file for note ${note}: name a file under ${form === 'kaizen' ? 'lessons/ of KAIZEN_ROOT' : 'the item folder, or by its absolute path'}`);
}

// Input-only rules: a hand-written row with a far-future read time still reads back, and so does a lesson row whose file
// has moved since it was written.
function normalizeInput(itemDir, kind, fields) {
  if (kind === 'measure') throw refuse('measure rows are written by the measure command only: node metrics.mjs measure <item-dir> --task <id>');
  const norm = normalize(kind, kind === 'task' && fields?.minutes !== undefined ? fromMinutes(fields) : fields);
  if (kind === 'lesson') checkLessonFile(itemDir, norm.note);
  if (kind === 'quota' && norm.read_at !== 'unknown' && Date.parse(norm.read_at) > Date.now() + CLOCK_SKEW_MS) throw refuse('bad time: read_at is in the future');
  return norm;
}

// The one second row a key allows: a backfilled task row with minutes, after a single task row that has none.
const completes = (row, earlier) => row.kind === 'task' && Boolean(row.backfilled) && hasMinutes(row) && earlier.length === 1 && !hasMinutes(earlier[0]);

export function record(itemDir, kind, fields) {
  if (!Object.hasOwn(SCHEMA, kind)) throw refuse(`unknown kind: ${kind}`);
  const norm = normalizeInput(itemDir, kind, fields);
  const endedAt = fields?.[ENDED_AT];
  if (endedAt !== undefined) {
    if (kind !== 'close') throw refuse(`bad time: only a close row takes a given time, not ${kind}`);
    if (Date.parse(isoTime('time', endedAt)) > Date.now()) throw refuse('bad time: time is in the future');
  }
  if (kind === 'codex') {
    let log;
    try { log = fs.readFileSync(norm.log, 'utf8'); } catch { throw refuse(`codex log unreadable: ${norm.log}`); }
    const parsed = parseCodexLog(log);
    if (parsed.tokens === null) throw refuse(`codex log has no "tokens used" count: ${norm.log}`);
    Object.assign(norm, parsed, { tokens: count('tokens', parsed.tokens) });
  }
  if ((kind === 'task' || kind === 'close') && !norm.backfilled) {
    // Unknown (null) leaves the field out; a hash failure never refuses or delays the row.
    let h = null;
    try { h = instructionHash(); } catch { /* unknown */ }
    if (typeof h === 'string') norm.instructions = h;
  }
  const key = UNIQUE[kind];
  return locked(itemDir, () => {
    const row = { kind, time: endedAt ?? new Date().toISOString(), ...norm };
    if (key) {
      const earlier = readStrict(itemDir).rows.filter((x) => x.kind === kind && x[key] === norm[key]);
      if (earlier.length && !completes(row, earlier)) throw refuse(`duplicate ${kind}: ${norm[key]}`);
    }
    if (kind === 'finding') checkSeal(readStrict(itemDir).rows, norm);
    appendRows(itemDir, [row]);
    return row;
  });
}

// Several rows of one kind in one write: build(ledger) sees the ledger read under the lock and returns the field
// objects (or throws a refusal); they get the same input checks as record() and are appended together or not at all.
// by: the mark of the writer, for finding and audit rows the close hook writes.
export function recordMany(itemDir, kind, build, { by } = {}) {
  if (!Object.hasOwn(SCHEMA, kind)) throw refuse(`unknown kind: ${kind}`);
  return locked(itemDir, () => {
    const time = new Date().toISOString();
    const rows = build(readStrict(itemDir)).map((f) => ({ kind, time, ...normalizeInput(itemDir, kind, f), ...(by && { by }) }));
    if (rows.length) appendRows(itemDir, rows);
    return rows;
  });
}

// The one writer of a measure row, for the measure command: its numbers are measured, so none is taken from input. A task
// can have several, and readers take the latest. counted: the ledger rows the numbers were computed from. When the task has
// got another row since, nothing is written: the measure row would look newer than a row it did not count. The same for
// a tag row of any task, which can move one of its agents away, and for a session row, which can hold more of its work.
// speaks: which task ids' rows the numbers were read from, when that is more than the task's own.
export function recordMeasure(itemDir, fields, counted, speaks) {
  const norm = validate(fields, SCHEMA.measure, DERIVED.measure);
  const read = speaks ?? ((id) => id === norm.task);
  const ofTask = (rows) => JSON.stringify(rows.filter((r) => read(r.task) || r.kind === 'tag' || r.kind === 'session'));
  return locked(itemDir, () => {
    if (ofTask(readLedger(itemDir, { strict: true }).rows) !== ofTask(counted)) throw refuse(`the ledger changed while measuring ${norm.task}: run the command again`);
    const row = { kind: 'measure', time: new Date().toISOString(), ...norm };
    appendRows(itemDir, [row]);
    return row;
  });
}

// strict: a read error other than a missing file throws (code UNREADABLE) instead of looking like an empty ledger.
export function readLedger(itemDir, { strict = false } = {}) {
  const out = { rows: [], errors: [] };
  let raw;
  try { raw = fs.readFileSync(ledgerPath(itemDir), 'utf8'); } catch (e) {
    if (strict && e.code !== 'ENOENT') throw Object.assign(new Error(`ledger unreadable: ${e.message}`), { code: 'UNREADABLE' });
    return out;
  }
  raw.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((l, i) => {
    if (!l.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(l);
      const { kind, time, ...rest } = parsed;
      if (!Object.hasOwn(SCHEMA, kind)) throw new Error(`unknown kind: ${kind}`);
      if (typeof time !== 'string' || Number.isNaN(Date.parse(time))) throw new Error('bad time');
      out.rows.push({ kind, time, ...validate(rest, SCHEMA[kind], DERIVED[kind]) });
    } catch (e) {
      // The kind, when the line names one, a line cut short included: a reader can tell which of its rows did not read back.
      const kind = typeof parsed?.kind === 'string' ? parsed.kind : /"kind"\s*:\s*"([a-z-]+)"/.exec(l)?.[1];
      out.errors.push({ line: i + 1, message: e.message, ...(kind && { kind }) });
    }
  });
  return out;
}

export function main(argv) {
  if (argv.length < 2) {
    console.error('usage: ledger.mjs <itemDir> <kind> key=value ...');
    return 2;
  }
  const [itemDir, kind, ...pairs] = argv;
  try {
    const entries = pairs.map((p) => {
      const i = p.indexOf('=');
      if (i < 1) throw refuse(`bad argument: ${p} (expected key=value)`);
      return [p.slice(0, i), p.slice(i + 1)];
    });
    if (new Set(entries.map(([k]) => k)).size !== entries.length) throw refuse('duplicate field');
    const row = record(itemDir, kind, Object.fromEntries(entries));
    console.log(`recorded ${kind}`);
    if (kind === 'close') {
      // The close is already recorded: a comparison that fails must not turn it into an error.
      try { const line = estimateVsActual(readLedger(itemDir).rows, row); if (line) console.log(line); } catch { /* no comparison line */ }
    }
    return 0;
  } catch (e) {
    console.error(`ledger: ${String(e.message).replace(/\s+/g, ' ')}`);
    return e.code === 'REFUSED' ? 2 : 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = main(process.argv.slice(2));
