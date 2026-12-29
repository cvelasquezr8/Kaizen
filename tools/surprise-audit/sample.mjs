// Spot check: a seeded sample of closed tasks, each checked against the promises a finished task must keep, from the
// item's records only. No model is called: every verdict is a lookup in the board, the ledger, the metrics report,
// the audits folder and the Log. See README.md, "The spot check".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { boardId, doneCounts, inScope, readBaseline } from '../metrics/baseline.mjs';
import { readLedger } from '../metrics/ledger.mjs';

// Ledger row kinds, named once. `lesson`, `measure` and `ownerCorrection` are newer than most closed tasks: every
// check below also reads the older records, so a task without them is judged on what it has.
export const KINDS = { task: 'task', close: 'close', audit: 'audit', finding: 'finding', correction: 'correction', launch: 'launch', lesson: 'lesson', measure: 'measure', ownerCorrection: 'owner-correction', baseline: 'baseline' };

export const BLOCK = 10; // closed tasks per block, in board order
export const PER_BLOCK = 3; // tasks drawn from each block
export const MIN_DRAWABLE = 10; // fewer tasks to draw from than this: the run is skipped
export const ROW_THRESHOLD = 90; // a promise under this percent in a run gets a ready board row
export const REPEAT_MIN = 3; // Log lines with the same phrase that make a repeated-work lead
export const LEAD_DAYS = 14; // Log window of the first run; later runs start at the previous run
export const INDEX_FILE = 'sample-index.jsonl';

// Phrases that mark work done by hand or done again. A lead, not a conclusion: the report says so.
export const REPEAT_PHRASES = [
  ['by hand', /\bby hand\b/i], ['manual', /\bmanual(ly)?\b/i], ['rerun', /\bre-?r[ua]n\b|\bran again\b/i], ['reinstall', /\breinstall/i],
  ['stale', /\bstale\b/i], ['not pushed', /\bnot pushed\b/i], ['not recorded', /\bnot recorded\b/i], ['out of quota', /out of (quota|credits)/i],
  ['fallback', /\bfallback\b/i], ['flaky', /\bflak/i], ['timed out', /\btimed out\b|\btimeout\b/i], ['push guard', /\bpush guard\b/i],
  ['owner correction', /\bowner correction\b/i], ['not done', /\bnot done\b/i], ['forgot or missed', /\bforgot\b|\bmissed\b/i],
];

const VERIFIED = 'VERIFIED';
const MISSING = 'MISSING';
const UNKNOWN = 'UNKNOWN';
// The promise was not asked of the task: it counts neither for nor against it.
const EXEMPT = 'EXEMPT';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A file the check needs is there but cannot be read or understood. The run stops on it before anything is written:
// an empty answer would look like an item with nothing to audit, or like promises at 0 percent.
export class Unreadable extends Error {}
// The text of a file, or null when the file does not exist. Any other failure is an error, never "absent".
const readText = (file) => {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Unreadable(`cannot read ${file}: ${e.code ?? e.message}`);
  }
};

const BOARD_STATES = ['done', 'dropped', 'in progress', 'pending', 'question', 'blocked'];

// Refuses a board the sampler would read only in part: no board table, or a table row left outside any table, which
// is what a blank line in the middle of the board does to the rows under it.
export function assertBoard(text, file) {
  const lines = text.split(/\r?\n/);
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
  const isRow = (l) => /^\s*\|/.test(l ?? '');
  const isSeparator = (l) => /^\s*\|?\s*:?-{3,}/.test(l ?? '');
  // A later table may use any delimiter row Markdown takes (`|-|-|`, `|:-:|:-:|`), not only three dashes or more.
  const isDelimiter = (l) => /^\s*\|?(\s*:?-+:?\s*\|)+(\s*:?-+:?)?\s*$/.test(l ?? '');
  // A header and a delimiter of one width. A "header" with a board state in its second cell is a board row cut off
  // from its table, with a row of dashes under it: read as a table, its task would disappear.
  const startsTable = (header, under) => isDelimiter(under) && cells(header).length === cells(under).length && !BOARD_STATES.includes(cells(header)[1]);
  const head = lines.findIndex((l, i) => isRow(l) && isSeparator(lines[i + 1]) && cells(l)[0] === 'Task' && cells(l)[1] === 'State');
  if (head < 0) throw new Unreadable(`${file}: no board table (a header row that starts with Task | State, then a separator row)`);
  let i = head + 2;
  while (isRow(lines[i])) i++;
  const boardEnd = i;
  // A fence closes only on its own character, at least as long as it opened, so a longer fence can quote a shorter one.
  let fence = '';
  for (; i < lines.length; i++) {
    const [, mark, after] = /^\s*(`{3,}|~{3,})(.*)$/.exec(lines[i]) ?? [];
    if (mark) { if (!fence) fence = mark; else if (mark.startsWith(fence) && !after.trim()) fence = ''; continue; }
    if (fence || !isRow(lines[i])) continue;
    // A later table of its own (header and separator) is fine; its rows are skipped.
    if (startsTable(lines[i], lines[i + 1])) { i += 2; while (isRow(lines[i])) i++; i--; continue; }
    throw new Unreadable(`${file}:${i + 1}: a table row outside any table; the board table ends at line ${boardEnd}, so the rows after it would not be read`);
  }
}
const cellsOf = (line) => line.trim().replace(/^\|/, '').split(/(?<!\\)\|/).map((c) => c.trim());
const firstDate = (s) => (/\d{4}-\d\d-\d\d/.exec(s ?? '') ?? [null])[0];

function gitCommitExists(repos, hash) {
  // A partial clone would ask its remote for a hash it does not hold, and a remote can hang: no fetch, and a limit.
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1' };
  return repos.some((repo) => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${hash}^{commit}`], { stdio: 'ignore', env, timeout: 30000 }).status === 0);
}

// A URL or a share path, whole: nothing written inside one is a local path, and Windows git refuses a repository on a
// share, where looking is slow. A scheme has two letters or more, so a drive letter is none. A share opens only where a
// path could, so a doubled slash inside a path is none.
const REMOTE_SPAN = /(?:[A-Za-z][A-Za-z0-9+.-]+:\/\/|(?<=(?:^|[\s`"'“‘«(\[{<|=,;])[*_~]*)(?:\/\/|\\\\))[^\s`"'“”‘’«»<>|]*/g;
// An absolute path as an item writes it, read up to its first space. It opens at the start of a line or behind a space, a
// quote, a bracket or a table pipe, markdown marks aside, and ends before the target of a Markdown link it labels.
const WRITTEN_PATH = /(?<=(?:^|[\s`"'“‘«(\[{<|])[*_~]*)(?:[A-Za-z]:[\\/]|\/)(?:(?!\]\()[^\s`"'”’»{}<>|*])*/g;
// Only the paths of this host: resolved on the other one, a path reads as relative to the current folder.
const HOST_PATH = process.platform === 'win32' ? /^[A-Za-z]:/ : /^\//;

// The punctuation of the sentence and the brackets around a path are no part of it: a closing bracket at its end belongs to
// it only when it opens inside.
function trimPath(written) {
  let p = written;
  for (;;) {
    const last = p.at(-1);
    const open = { ')': '(', ']': '[' }[last];
    if (!/[.,;:!?]/.test(last) && !(open && p.split(last).length > p.split(open).length)) return p;
    p = p.slice(0, -1);
  }
}

// Each folder once, the first spelling kept: Windows takes any letter case for the same one.
export function uniquePaths(paths) {
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const first = new Map();
  for (const p of paths) if (!first.has(key(p))) first.set(key(p), p);
  return [...first.values()];
}

// The repositories an item's commits are looked up in when none is named. The code of an item can live outside `base`,
// where every real commit of it would read as no commit, so each path written in its STATUS.md or 00-README.md adds the
// repository that holds it: the path or its nearest ancestor with a `.git` entry (a file in a worktree).
export function itemRepos(itemDir, boardText, base) {
  const text = `${boardText}\n${readText(path.join(itemDir, '00-README.md')) ?? ''}`;
  const walked = new Map();
  const repoOf = (dir) => {
    if (!walked.has(dir)) {
      const up = path.dirname(dir);
      walked.set(dir, fs.existsSync(path.join(dir, '.git')) ? dir : up === dir ? null : repoOf(up));
    }
    return walked.get(dir);
  };
  const repos = [base];
  for (const [written] of text.replace(REMOTE_SPAN, ' ').matchAll(WRITTEN_PATH)) {
    if (!HOST_PATH.test(written)) continue;
    const repo = repoOf(path.resolve(trimPath(written)));
    if (repo) repos.push(repo);
  }
  return uniquePaths(repos);
}

// What the metrics rule can go by in this item: its baseline, or why there is none to use. The file counts only when the
// last baseline row of the ledger holds the same values, since whoever the rule checks can edit it. Nothing is written.
function metricsRule(itemDir, records, errors) {
  let stored;
  try { stored = readBaseline(itemDir); } catch (e) { return { why: e.message }; }
  if (!stored) return { why: 'no baseline file' };
  const row = records.findLast((r) => r.kind === KINDS.baseline);
  const damaged = errors.findLast((e) => e.kind === KINDS.baseline)?.line;
  if (!row) return { why: damaged ? `the baseline row at ledger line ${damaged} is damaged` : 'no ledger row records the baseline file' };
  const { since, done, open, reopened } = row;
  return isDeepStrictEqual({ since, done, open, reopened }, stored) ? { baseline: stored } : { why: 'the baseline file differs from its ledger row' };
}

// A state cell as the metrics reader takes it: its letters alone, so that `**Done**` is done.
export const stateWord = (cell) => plain(cell ?? '').replace(/[^A-Za-z]/g, '').toLowerCase();

// How many rows of each id are open, neither done nor dropped, on the board as it is now. The close check judges by
// these, not by the open rows of the last baseline write: a task finished since then is asked.
function openRows(boardText) {
  const cols = findColumns(boardText);
  const open = new Map();
  for (const row of cols?.rows ?? []) {
    const id = boardId(row[cols.task] ?? '');
    const state = stateWord(row[cols.state]);
    if (id && state !== 'done' && state !== 'dropped') open.set(id, (open.get(id) ?? 0) + 1);
  }
  return Object.fromEntries(open);
}

// Everything the checks read from one item, loaded once. `history` is the rows of `metrics history --json` for this
// item, or null when it was not run.
export function loadItem(itemDir, { repos = [], history = null, ids = [], done = [], boardText, commitExists = (h) => gitCommitExists(repos, h) } = {}) {
  const ledger = (readText(path.join(itemDir, 'metrics', 'ledger.jsonl')) ?? '').split(/\r?\n/)
    .map((l, i) => { try { return { ...JSON.parse(l), n: i + 1 }; } catch { return null; } }).filter((r) => r && typeof r === 'object');
  let auditFiles = [];
  const audits = path.join(itemDir, 'audits');
  // Only a folder that is not there reads as empty: one that cannot be listed would pass for a task with no reports.
  try { auditFiles = fs.readdirSync(audits); } catch (e) { if (e.code !== 'ENOENT') throw new Unreadable(`cannot read ${audits}: ${e.code ?? e.message}`); }
  const log = (readText(path.join(itemDir, 'TODO.md')) ?? '').split(/\r?\n/).map((l, i) => ({ n: i + 1, l, date: (/^- (\d{4}-\d\d-\d\d)/.exec(l) ?? [])[1] })).filter((x) => x.date);
  // The metrics report, when the item has one: its two per-task tables.
  const reportFile = path.join(itemDir, 'METRICS-REPORT.md');
  const reportText = readText(reportFile);
  const report = { tokens: new Map(), wall: new Map(), fresh: false };
  if (reportText !== null) {
    const lines = reportText.split(/\r?\n/);
    const section = (heading) => {
      const a = lines.indexOf(heading);
      if (a < 0) return [];
      const b = lines.findIndex((l, i) => i > a && l.startsWith('## '));
      return lines.slice(a + 1, b < 0 ? lines.length : b).map((l, i) => ({ n: a + 2 + i, cells: l.split('|').map((c) => c.trim()) })).filter((x) => x.cells.length > 2 && x.cells[0] === '');
    };
    for (const r of section('## Per task and round')) if (!report.tokens.has(r.cells[1])) report.tokens.set(r.cells[1], r.n);
    for (const r of section('## Estimate vs actual')) report.wall.set(r.cells[1], { n: r.n, actual: r.cells[7] });
    const lastClose = ledger.filter((r) => r.kind === KINDS.close).map((r) => Date.parse(r.time)).filter(Number.isFinite).sort((a, b) => b - a)[0];
    report.fresh = lastClose === undefined || fs.statSync(reportFile).mtimeMs >= lastClose;
  }
  // The rule is given what the close check gives it: the rows the ledger reader takes and the done rows of each id.
  const { rows: records, errors } = readLedger(itemDir);
  const text = boardText ?? readText(path.join(itemDir, 'STATUS.md')) ?? '';
  const finished = doneCounts(text);
  return { itemDir, ledger, records, finished, open: openRows(text), rule: metricsRule(itemDir, records, errors), auditFiles, log, report, ids, done, history: history ? new Map(history.map((h) => [h.task, h])) : null, commitExists };
}

const rowsOf = (ctx, id, kind) => ctx.ledger.filter((r) => r.task === id && r.kind === kind);
const latest = (ctx, id, kind) => rowsOf(ctx, id, kind).at(-1);
// The audit files of a task: `<id>-...`, less the files of a longer id of the same board (`R26b-2-validator.md` belongs
// to R26b-2, not to R26b). A parent row inherits nothing from the rows under it.
const filesOf = (ctx, id) => {
  const longer = ctx.ids.filter((x) => x !== id && x.startsWith(`${id}-`));
  return ctx.auditFiles.filter((f) => f.startsWith(`${id}-`) && !longer.some((x) => f.startsWith(`${x}-`))).map((f) => f.slice(id.length + 1)).sort();
};
// Log lines that name the task as a whole word (N49 does not match N49c or N49-2).
const logOf = (ctx, id) => { const re = new RegExp(`(^|[^A-Za-z0-9-])${esc(id)}(?![A-Za-z0-9]|-[0-9a-z])`); return ctx.log.filter((x) => re.test(x.l)); };
// A source for tokens and time was read and is current, so a task it does not name has no record (MISSING); without
// one the value cannot be derived (UNKNOWN).
const metricsCurrent = (ctx) => ctx.report.fresh || ctx.history !== null;
const isValidatorFile = (f) => /(^|\d-)validator/.test(f);
const isSecondFile = (f) => /codex|critic|second-auditor/.test(f);
const isPanelFile = (f) => /panel/.test(f);
const isTierFile = (f) => /^tier(-r\d+)?\.txt$/.test(f);
// A task has a signal when a finding was confirmed, a correction batch ran, or the owner corrected it.
export function signalsOf(ctx, id) {
  const out = [];
  if (rowsOf(ctx, id, KINDS.finding).some((r) => r.verdict === 'CONFIRMED') || rowsOf(ctx, id, KINDS.audit).some((r) => r.confirmed > 0)) out.push('confirmed finding');
  if (rowsOf(ctx, id, KINDS.correction).length) out.push('correction');
  if (rowsOf(ctx, id, KINDS.ownerCorrection).length) out.push('owner correction');
  return out;
}
const hit = (verdict, where, inputs) => ({ verdict, where, inputs });
// A number read from the latest measure row: a value, or UNKNOWN with the reason the row gives for its null.
function measured(ctx, id, fields, positive = false) {
  const m = latest(ctx, id, KINDS.measure);
  if (!m) return null;
  const f = fields.find((k) => typeof m[k] === 'number' && (!positive || m[k] > 0));
  if (f) return hit(VERIFIED, `ledger:${m.n} ${f}=${m[f]}`, [f, m[f]]);
  const reason = fields.map((k) => m.reasons?.[k]).find(Boolean) ?? 'no reason given';
  return hit(UNKNOWN, `ledger:${m.n} ${fields[0]} not derived (${reason})`, [fields[0], reason]);
}

// One entry per promise: what a finished task must have on record, the question a gap raises, and the check. A check
// returns VERIFIED with where the record is, MISSING when there is none, or UNKNOWN when a record exists but its
// value cannot be derived; UNKNOWN counts against the promise like MISSING. A `ruled` promise is asked only of a task the
// metrics rule covers, and an `inherited` one is not asked of a parent row with no record of its own. `inputs` is what
// the verdict rests on, and only that: its hash is the fingerprint that tells a later run whether the evidence changed,
// so it holds no line number and no file list that can move while the evidence stays the same.
export const PROMISES = [
  { id: 'commit', inherited: true, label: 'commit named and real', question: 'Why does a done row name no commit that exists?',
    check(row, ctx) {
      // A word of 7 to 40 hex characters with a letter and a digit reads as a commit id. One made only of digits or only
      // of letters may be a commit id too, or a date or a word: it is tried, and counts only when git knows it.
      const words = [...new Set((row.text.match(/\b[0-9a-f]{7,40}\b/gi) ?? []).map((h) => h.toLowerCase()))];
      const mixed = words.filter((h) => /[a-f]/.test(h) && /\d/.test(h));
      const real = [...mixed, ...words.filter((h) => !mixed.includes(h))].find((h) => ctx.commitExists(h));
      if (real) return hit(VERIFIED, `board:${row.line} ${real.slice(0, 12)}`, [real]);
      if (mixed.length) return hit(UNKNOWN, `board:${row.line} ${mixed[0].slice(0, 12)} is not a commit of the repositories read`, [mixed]);
      // `commit: n/a <reason>` is a task that changed no code, with or without markup. The reason needs a letter, and a full
      // stop right behind `n/a` ends the matter: what follows is the next sentence.
      const reason = [...row.text.replace(/[*`]/g, '').matchAll(/(?<![\w-])commit:\s*n\/a(?![A-Za-z0-9.])([^;|]*)/gi)].map((m) => m[1].trim()).find((r) => /\p{L}/u.test(r));
      return reason ? hit(EXEMPT, `board:${row.line} commit: n/a ${reason}`, []) : hit(MISSING, 'no commit hash in the board row', []);
    } },
  { id: 'estimate', ruled: true, label: 'estimate recorded', question: 'Why is there no estimate for this finished task?',
    check(row, ctx) {
      // An estimate written after the fact is no estimate: a backfilled row does not count (the ledger stores "yes").
      const t = rowsOf(ctx, row.id, KINDS.task).find((r) => !r.backfilled && (typeof r.estimate === 'number' || typeof r.estimate?.wallMs === 'number'));
      return t ? hit(VERIFIED, `ledger:${t.n} ${typeof t.estimate === 'number' ? t.estimate : Math.round(t.estimate.wallMs / 60000)} min`, [t.n, t.estimate]) : hit(MISSING, 'no task row with an estimate written before the work (a backfilled row does not count)', []);
    } },
  { id: 'real-time', ruled: true, label: 'real time', question: 'Why can the real time of this finished task not be read?',
    check(row, ctx) {
      const m = measured(ctx, row.id, ['wallMs']);
      if (m) return m;
      const r = ctx.report.wall.get(row.id);
      if (r && r.actual && r.actual !== 'n/a') return hit(VERIFIED, `METRICS-REPORT.md:${r.n} ${r.actual}`, [r.actual]);
      const h = ctx.history?.get(row.id);
      if (typeof h?.wallMs === 'number') return hit(VERIFIED, `metrics history ${Math.round(h.wallMs / 60000)} min`, [h.wallMs]);
      // No value: the fingerprint is the same whichever source said so, so a report that turns stale or fresh brings no
      // task back.
      if (r || h) return hit(UNKNOWN, r ? `METRICS-REPORT.md:${r.n} actual wall n/a` : 'metrics history has no wall time', []);
      return metricsCurrent(ctx) ? hit(MISSING, 'no measure row and no time in the metrics report or history', []) : hit(UNKNOWN, 'no current metrics report and no history read', []);
    } },
  { id: 'tokens', ruled: true, label: 'tokens', question: 'Why can the tokens of this finished task not be read?',
    check(row, ctx) {
      const m = measured(ctx, row.id, ['tokens'], true);
      if (m) return m;
      const n = ctx.report.tokens.get(row.id);
      if (n) return hit(VERIFIED, `METRICS-REPORT.md:${n}`, [n]);
      const h = ctx.history?.get(row.id);
      if (h?.tokens > 0) return hit(VERIFIED, `metrics history ${h.tokens} tokens`, [h.tokens]);
      if (h) return hit(UNKNOWN, 'metrics history found no tokens for the task (sessions untagged or transcripts gone)', []);
      return metricsCurrent(ctx) ? hit(MISSING, 'no measure row and no tokens in the metrics report or history', []) : hit(UNKNOWN, 'no current metrics report and no history read', []);
    } },
  { id: 'validator-cost', ruled: true, label: 'validator cost', question: 'Why is the cost of validating this task not on record?',
    check(row, ctx) {
      const m = measured(ctx, row.id, ['validatorTokens', 'validatorCostUsd']);
      if (m) return m;
      const l = rowsOf(ctx, row.id, KINDS.launch).find((r) => /validator/.test(r.role ?? ''));
      return l ? hit(VERIFIED, `ledger:${l.n} validator launch`, [l.n]) : hit(MISSING, 'no measure row and no validator launch row', []);
    } },
  { id: 'findings', inherited: true, label: 'findings counted', question: 'Why are the findings of this task not counted?',
    check(row, ctx) {
      const a = [...rowsOf(ctx, row.id, KINDS.audit), ...rowsOf(ctx, row.id, KINDS.finding)];
      if (a.length) return hit(VERIFIED, `ledger:${a[0].n} (${a.length} rows)`, a.map((r) => r.n));
      const m = latest(ctx, row.id, KINDS.measure);
      if (typeof m?.reported === 'number') return hit(VERIFIED, `ledger:${m.n} reported=${m.reported}`, [m.n, m.reported]);
      const l = logOf(ctx, row.id).find((x) => /\d+ reported/i.test(x.l));
      if (l) return hit(VERIFIED, `TODO.md:${l.n}`, [l.n, l.l]);
      // A count written only in the task's own board row is a count all the same. A row holds free text, so the number
      // stands alone (not the tail of an id or a version) and the word is whole.
      const own = /(?<![\w.#/-]|\d,)(\d+) reported\b/i.exec(row.text);
      return own ? hit(VERIFIED, `board:${row.line}`, [Number(own[1])]) : hit(MISSING, 'no audit or finding row and no count in the Log or the board row', []);
    } },
  { id: 'lesson', ruled: true, label: 'lesson recorded, or none with a reason', question: 'Why did this task leave no lesson, not even "none"?',
    check(row, ctx) {
      const signals = signalsOf(ctx, row.id);
      // "None" is an answer only for a task with no signal, wherever it is written: the ledger note or the Log line.
      const refused = (where) => hit(MISSING, `${where} lesson is none but the task has a signal (${signals.join(', ')})`, ['none', signals]);
      const l = latest(ctx, row.id, KINDS.lesson);
      // A lesson row with no note says nothing: the task is judged as if the row were not there.
      const note = typeof l?.note === 'string' ? l.note.trim() : '';
      if (note) return /^none$/i.test(note) && signals.length ? refused(`ledger:${l.n}`) : hit(VERIFIED, `ledger:${l.n} ${note.slice(0, 40)}`, [note, signals]);
      // The Log line must name the task and hold `Lesson:` itself; `Lesson for <other task>:` or a quoted `lessons:`
      // subject is no lesson of this task. A line with no word after `Lesson:` says nothing, one that opens with "none"
      // is a none, and a none does not speak for the task when another of its lines holds a lesson.
      const said = (x) => (/\blesson:(.*)$/i.exec(x.l)?.[1] ?? '').trim();
      const lessons = logOf(ctx, row.id).filter((x) => /[\p{L}\p{N}]/u.test(said(x)));
      const isNone = (x) => /^none\b/i.test(said(x));
      const line = lessons.find((x) => !isNone(x)) ?? lessons[0];
      if (line) return isNone(line) && signals.length ? refused(`TODO.md:${line.n}`) : hit(VERIFIED, `TODO.md:${line.n}`, [line.l, signals]);
      return hit(MISSING, signals.length ? `no lesson, and the task has a signal (${signals.join(', ')})` : l ? `ledger:${l.n} lesson row has no note, and no Lesson line in the Log` : 'no lesson row and no Lesson line in the Log', [signals]);
    } },
  { id: 'validator-output', inherited: true, label: 'validator output recorded', question: 'Where is the output of the validator of this task?',
    check(row, ctx) {
      const f = filesOf(ctx, row.id).find(isValidatorFile);
      if (f) return hit(VERIFIED, `audits/${row.id}-${f}`, [f]);
      const cell = cellsOf(row.text)[2] ?? '';
      // A result in the cell, case-sensitive and by whole word: a lowercase ok, or a word that only holds the letters
      // (bypass, TOKEN, passing), is not one.
      return cell && /\b(pass|PASS|OK)\b|exit 0\b|->/.test(cell) ? hit(VERIFIED, `board:${row.line} Validator cell`, [cell]) : hit(MISSING, 'no validator report file and no result in the Validator cell', [cell]);
    } },
  { id: 'tier-audits', inherited: true, label: 'audits of the risk tier present', question: 'Which audits of its risk tier did this task get, and where are they?',
    // With any of these the task is judged on its audits, the missing ones included.
    ownRecord: (row, ctx) => filesOf(ctx, row.id).some((f) => isTierFile(f) || isValidatorFile(f) || isSecondFile(f) || isPanelFile(f))
      || rowsOf(ctx, row.id, KINDS.audit).length > 0 || rowsOf(ctx, row.id, KINDS.close).some((r) => r.tier),
    check(row, ctx) {
      const files = filesOf(ctx, row.id);
      const auditors = rowsOf(ctx, row.id, KINDS.audit).map((r) => String(r.auditor ?? ''));
      // The highest round that holds a TIER line decides. The plain file is round 1, and by name alone it would sort
      // after `-r2`. Any other name that starts with `tier`, a backup for one, is not a tier file.
      const round = (f) => Number(/\d+/.exec(f)?.[0] ?? 1);
      const tierIn = (f) => (/TIER (low|medium|high)/.exec(readText(path.join(ctx.itemDir, 'audits', `${row.id}-${f}`)) ?? '') ?? [])[1];
      const fromFile = files.filter(isTierFile).sort((a, b) => round(a) - round(b)).map(tierIn).filter(Boolean).at(-1);
      const fromClose = latest(ctx, row.id, KINDS.close)?.tier;
      // No tier on record: medium, as the method says.
      const tier = fromFile ?? fromClose ?? 'medium';
      const source = fromFile ? 'tier file' : fromClose ? 'close row' : 'default';
      const lacking = [];
      if (!files.some(isValidatorFile) && !auditors.some((a) => /^validator/.test(a))) lacking.push('validator');
      if (tier !== 'low' && !files.some(isSecondFile) && !auditors.some((a) => /codex|critic/.test(a))) lacking.push('second auditor');
      if (tier === 'high' && !files.some(isPanelFile)) lacking.push('panel');
      const inputs = [fromFile ?? null, fromClose ?? null, lacking];
      if (lacking.length) return hit(MISSING, `${tier} (${source}): no ${lacking.join(', ')} on record`, inputs);
      if (fromFile && fromClose && fromFile !== fromClose) return hit(UNKNOWN, `tier file says ${fromFile}, close row says ${fromClose}`, inputs);
      return hit(VERIFIED, `${tier} (${source})`, inputs);
    } },
  { id: 'auditors', inherited: true, label: 'auditors named, not the worker', question: 'Who audited this task?',
    check(row, ctx) {
      const a = rowsOf(ctx, row.id, KINDS.audit).filter((r) => r.auditor);
      if (a.length) return hit(VERIFIED, `ledger:${a[0].n} ${[...new Set(a.map((r) => r.auditor))].join(', ')}`, [...new Set(a.map((r) => r.auditor))]);
      const f = filesOf(ctx, row.id).filter((x) => isValidatorFile(x) || isSecondFile(x) || isPanelFile(x));
      return f.length ? hit(VERIFIED, `audits/${row.id}-${f[0]}`, f) : hit(MISSING, 'no audit row and no auditor report file', []);
    } },
];

// Why the metrics rule does not ask this task for its numbers, or null when it does.
function notRuled(row, ctx) {
  const { baseline, why } = ctx.rule;
  if (why) return `not judged: no usable metrics baseline (${why})`;
  const id = boardId(cellsOf(row.text)[0]);
  // The rule reads a row by one id and the records are looked up by another: nothing to ask under this one.
  if (id !== row.id) return `the metrics rule reads this row as ${id}`;
  const count = Object.hasOwn(ctx.finished, id) ? ctx.finished[id] : 0;
  return inScope(id, { count, baseline: { ...baseline, open: ctx.open }, ledger: ctx.records }) ? null : `outside the metrics rule, by the baseline of ${baseline.since}`;
}

export function evaluate(row, ctx) {
  const unruled = notRuled(row, ctx);
  // The done rows under this one, by the id rule of `filesOf`. The rows this tool proposes are named after a report, so
  // one such name opening another says nothing about parts of a task.
  const under = /^(SPOT|SA)-\d{4}-/.test(row.id) ? [] : [...new Set(ctx.done)].filter((x) => x.startsWith(`${row.id}-`));
  return PROMISES.map((p) => {
    let r = p.ruled && unruled ? hit(EXEMPT, unruled, []) : p.check(row, ctx);
    if (p.inherited && under.length && r.verdict === MISSING && !p.ownRecord?.(row, ctx)) r = hit(EXEMPT, `parent of ${under.join(', ')}`, []);
    return { task: row.id, promise: p.id, verdict: r.verdict, where: r.where, fingerprint: crypto.createHash('sha256').update(JSON.stringify(r.inputs)).digest('hex').slice(0, 16) };
  });
}

export const indexPath = (itemDir) => path.join(itemDir, 'audits', 'surprise', INDEX_FILE);
// The index rows. A line that is not JSON (a write cut short) is an error: read past it, the tasks of that run would
// look never audited and be drawn again.
export function readIndex(itemDir) {
  const file = indexPath(itemDir);
  const rows = [];
  (readText(file) ?? '').split(/\r?\n/).forEach((l, i) => {
    if (!l.trim()) return;
    try { rows.push(JSON.parse(l)); } catch { throw new Unreadable(`${file}:${i + 1}: not a JSON line; repair or remove that line by hand, then run again`); }
  });
  return rows;
}

// The tasks a run draws from: closed tasks no earlier run had in its population (fresh), plus tasks whose last
// verdict on some promise was not VERIFIED and whose evidence for that promise has changed since (returned). A promise
// that is not asked now, or was not asked then, returns nothing.
export function drawable(doneRows, index, ctx) {
  const seen = new Set(index.filter((r) => r.kind === 'run').flatMap((r) => r.population ?? []));
  const last = new Map();
  for (const r of index) if (r.kind === 'verdict') last.set(`${r.task}\n${r.promise}`, r);
  const fresh = [];
  const returned = [];
  for (const row of doneRows) {
    if (!seen.has(row.id)) { fresh.push(row); continue; }
    const now = evaluate(row, ctx);
    if (now.some((v) => { const was = last.get(`${v.task}\n${v.promise}`); return v.verdict !== EXEMPT && was && was.verdict !== VERIFIED && was.verdict !== EXEMPT && was.fingerprint !== v.fingerprint; })) returned.push(row);
  }
  return { fresh, returned };
}

// Blocks of ten in board order, three from each; a short last block gives its rounded share.
export function drawSample(rows, rng) {
  const out = [];
  for (let start = 0; start < rows.length; start += BLOCK) {
    const block = rows.slice(start, start + BLOCK);
    const take = Math.round((block.length * PER_BLOCK) / BLOCK);
    for (let i = block.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [block[i], block[j]] = [block[j], block[i]];
    }
    out.push(...block.slice(0, take).sort((a, b) => a.line - b.line));
  }
  return out;
}

// Each percent is over the tasks the promise was asked of.
export function percentsOf(verdicts) {
  return PROMISES.map((p) => {
    const asked = verdicts.filter((v) => v.promise === p.id && v.verdict !== EXEMPT);
    const ok = asked.filter((v) => v.verdict === VERIFIED).length;
    // Rounded down: 26 of 29 is 89 percent, under the threshold, and must not show as 90.
    // Multiplied first: 29 / 50 * 100 is a hair under 58 in floating point and would floor to 57.
    return { id: p.id, label: p.label, question: p.question, ok, of: asked.length, pct: asked.length ? Math.floor((ok * 100) / asked.length) : 0 };
  });
}
// A promise asked of no task is neither kept nor low.
export const isLow = (p) => p.of > 0 && p.pct < ROW_THRESHOLD;

// Phrases found on REPEAT_MIN or more Log lines dated from `from` to `to`, with their line numbers.
export function repeatedWork(ctx, from, to) {
  const lines = ctx.log.filter((x) => x.date >= from && x.date <= to);
  return REPEAT_PHRASES.map(([phrase, re]) => ({ phrase, lines: lines.filter((x) => re.test(x.l)).map((x) => x.n) })).filter((x) => x.lines.length >= REPEAT_MIN);
}

// `--since auto`: new closes are read from the date of the last real run of the item. A skip never moves the start:
// closes that arrive a few at a time must add up until a run can sample them. Before any real run the start is
// LEAD_DAYS before the first skip line, or before today when the item has no index line at all, so it does not slide.
export function autoSince(index, date) {
  const dates = (kind) => index.filter((r) => r.kind === kind).map((r) => r.date).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d ?? ''));
  const lastRun = dates('run').at(-1);
  if (lastRun) return lastRun;
  const d = new Date(`${dates('skip')[0] ?? date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - LEAD_DAYS);
  return d.toISOString().slice(0, 10);
}

// The one line the session that ran a spot check appends to the item's Log: what ran and where the report is.
export function logLine({ date, seed, item, sampleSize, populationSize, percents, reportName, exit }) {
  const low = percents.filter(isLow).map((p) => `${p.id} ${p.pct}%`);
  return `- ${date} Spot check (surprise-audit sample): seed ${seed}, item ${item}, sample ${sampleSize} of ${populationSize}, under ${ROW_THRESHOLD}%: ${low.length ? low.join(', ') : 'none'}; report audits/surprise/${reportName}; exit ${exit}.`;
}

export function leadWindow(index, date) {
  const prev = index.filter((r) => r.kind === 'run' && r.date < date).map((r) => r.date).sort().at(-1);
  if (prev) return { from: prev, to: date };
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - LEAD_DAYS);
  return { from: d.toISOString().slice(0, 10), to: date };
}

// The method's own item is the one whose folder name holds "Kaizen", or the folder named with --method-item; every
// other item is a project.
export const isMethodItem = (item, named) => (named ? item === named : /kaizen/i.test(item));
// Where the answer to a repeated-work lead goes. Work that repeats inside a project gets a hook, script or skill of
// that project, kept on this installation and never published with the method; only the method's own repeated work
// is answered in Kaizen itself. The tool names the destination and builds nothing.
export const leadAnswer = (methodItem) => (methodItem ? 'the answer to a lead is a hook, script or skill in Kaizen' : 'the answer to a lead is a project hook, script or skill, local to this installation of Kaizen and never published');

// Ready board rows: one per promise under the threshold, and one for the repeated-work leads when there are any.
// Printed for the session that reads the report; no board is ever written by this tool.
export function boardRows(percents, date, reportName, leads = [], methodItem = false) {
  const base = reportName.replace(/\.md$/, '');
  const rows = percents.filter(isLow).map((p, i) => `| 🆕 ${base}-${i + 1} Spot check: ${p.label} at ${p.pct}% (${p.ok} of ${p.of} sampled tasks) | pending | | new; audits/surprise/${reportName}; ${p.question} | ${date} |`);
  if (leads.length) {
    const top = [...leads].sort((a, b) => b.lines.length - a.lines.length).slice(0, 3).map((l) => l.phrase).join(', ');
    rows.push(`| 🆕 ${base}-R Spot check: ${leads.length} repeated-work lead${leads.length === 1 ? '' : 's'} in the Log (${top}) | pending | | new; audits/surprise/${reportName}; ${leadAnswer(methodItem)} | ${date} |`);
  }
  return rows;
}

// Free text in a table cell: a pipe or a line break in it would break the table of the report. `where` can carry such
// text from a ledger, and shows a pipe as a slash; a path must stay as it is, so its pipe is escaped instead.
const cellText = (s, pipe = '/') => s.replace(/\|/g, pipe).replace(/\s+/g, ' ');
const cellOf = (v) => cellText(v.verdict === MISSING ? `${MISSING} ${v.where}` : `${v.verdict} ${v.where}`);

// `--since` reads a row's date from its last cell, so a new done row with none there is never a new close. The run
// says how many it left out.
export const undatedNote = (n) => `${n === 1 ? '1 done row holds no date in its last cell and was' : `${n} done rows hold no date in their last cell and were`} left out of the new closes by \`--since\`.`;

export function buildReport({ date, seed, item, counts, sample, verdicts, percents, leads, window, rows, reportName, skippedIds, repeatedIds = 0, undated = 0, unjudged, methodItem = false, repos = [] }) {
  const low = percents.filter(isLow);
  const ruled = PROMISES.filter((p) => p.ruled).map((p) => p.id);
  const lines = [
    `# Spot check ${date}: ${item}`,
    '',
    'A seeded sample of closed tasks, checked against the promises of a finished task from the records only. No model was called and nothing was fixed.',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Date | ${date} |`,
    `| Seed | ${seed} |`,
    `| Item | ${item} |`,
    `| Repositories | ${cellText(repos.join(', '), '\\|')} |`,
    `| Population | ${counts.fresh + counts.returned} closed tasks (${counts.fresh} new, ${counts.returned} back after a change) |`,
    `| Sample | ${sample.length}: ${PER_BLOCK} of every ${BLOCK} in board order |`,
    `| Replay | \`node tools/surprise-audit/surprise-audit.mjs sample --item <item> --replay ${reportName}\` |`,
    '',
    '## Verdicts',
    '',
    'VERIFIED names where the record is. MISSING: no record. UNKNOWN: a record exists but its value cannot be derived; it counts against the promise. EXEMPT: the promise was not asked of the task, with the reason; it is left out of the count.',
    '',
    `| Task | Board line | ${PROMISES.map((p) => p.id).join(' | ')} |`,
    `| --- | --- | ${PROMISES.map(() => '---').join(' | ')} |`,
    ...sample.map((row) => `| ${row.id} | ${row.line} | ${PROMISES.map((p) => cellOf(verdicts.find((v) => v.task === row.id && v.promise === p.id))).join(' | ')} |`),
    '',
    '## Compliance per promise',
    '',
    '| Promise | VERIFIED | Percent |',
    '| --- | --- | --- |',
    ...percents.map((p) => (p.of ? `| ${p.label} | ${p.ok}/${p.of} | ${p.pct}% |` : `| ${p.label} | not asked | not asked |`)),
    '',
    '## Questions for the hub',
    '',
    ...(low.length
      ? low.map((p, i) => `${i + 1}. ${p.label}, ${p.pct}%: ${p.question} Tasks: ${sample.filter((row) => verdicts.some((v) => v.task === row.id && v.promise === p.id && v.verdict !== VERIFIED && v.verdict !== EXEMPT)).map((row) => row.id).join(', ')}.`)
      : [percents.every((p) => p.of) ? `None: every promise is at ${ROW_THRESHOLD}% or more in this sample.`
        : percents.some((p) => p.of) ? `None: every promise asked is at ${ROW_THRESHOLD}% or more in this sample.` : 'None: no promise was asked of this sample.']),
    '',
    '## Repeated work',
    '',
    `Phrases found on ${REPEAT_MIN} or more Log lines dated ${window.from} to ${window.to}. Each is a lead, not a conclusion: read the lines, then ask why no skill, script or hook does this work. Where it does repeat, ${leadAnswer(methodItem)}.`,
    '',
    ...(leads.length ? ['| Phrase | Lines | Where |', '| --- | --- | --- |', ...leads.map((l) => `| ${l.phrase} | ${l.lines.length} | ${l.lines.slice(0, 12).map((n) => `TODO.md:${n}`).join(', ')}${l.lines.length > 12 ? ', ...' : ''} |`)] : ['None found.']),
    '',
    '## Board rows to add',
    '',
    ...(rows.length ? [`One row per promise under ${ROW_THRESHOLD}%, and one for the repeated-work leads when there are any. The tool printed them and wrote no board; the hub adds the ones it accepts.`, '', ...rows] : ['None.']),
    '',
    '## What this check cannot see',
    '',
    '- Work with no board row, and a task whose records carry another id.',
    '- Whether a record is true: it proves a validator output or an audit report exists, not that the run was honest.',
    '- Who wrote the work: the records name auditor roles, not the worker beside them.',
    ...(skippedIds ? [`- ${skippedIds} done rows whose first cell holds no task id with a digit were not read.`] : []),
    ...(repeatedIds ? [`- ${repeatedIds} done row${repeatedIds === 1 ? ' repeats' : 's repeat'} a task id of an earlier row; the last row of each id was read.`] : []),
    ...(undated ? [`- ${undatedNote(undated)}`] : []),
    ...(unjudged ? [`- ${ruled.slice(0, -1).join(', ')} and ${ruled.at(-1)} were not judged for any task: this item has no usable metrics baseline (${unjudged}).`] : []),
    '',
  ];
  return { name: reportName, text: lines.join('\n') };
}
