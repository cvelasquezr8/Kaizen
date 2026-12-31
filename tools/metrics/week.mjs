// Weekly factory report: one window of Claude Code transcripts, Codex rollouts and item ledgers rolled up per item,
// session, role and model. Every file is streamed line by line (the real data is gigabytes); counting is [from, to).
// Usage: node metrics.mjs week --out <dir> [options]   (see WEEK_ARGS)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig, tokensOf, costOf } from './session.mjs';
import { itemDirs } from './history.mjs';
import { readLedger, actualWallMs } from './ledger.mjs';
import { errorPct, percentile } from './estimate.mjs';
import { stripBlocks, markerIds } from '../../hooks/item-context/marker.mjs';
import { checkItem } from '../compliance/compliance.mjs';
import { liveness as realLiveness } from '../../checks/liveness.mjs';
import { findingStats } from './findings.mjs';
import { firstPassCounts, taskScores } from './score.mjs';

const DAY_MS = 86400000;
const DEFAULT_WEEKLY = { utcOffset: '-05:00', weekStartDay: 1, weekStartHour: 15, cwdItems: {}, accounts: {} };
const FIELDS = Object.keys(tokensOf({}));

export const WEEK_ARGS = 'node metrics.mjs week --out <dir> [--from <iso>] [--to <iso>] [--split <iso>] [--root <items-root>] [--claude-home <dir>]... [--codex-home <dir>]... [--config <file>] [--notes <file>] [--again]';
const WEEK_USAGE = `usage: ${WEEK_ARGS}`;

const noBom = (s) => s.replace(/^\uFEFF/, '');
const weeklyOf = (config) => ({ ...DEFAULT_WEEKLY, ...config?.weekly });

// The spans whose usage data (transcripts, Codex rollouts) is known to be missing. A span that cannot be read throws:
// ignoring it would compare a partial week as if it were complete.
function usageGapsOf(config) {
  const gaps = weeklyOf(config).usageGaps;
  if (gaps === undefined) return [];
  const bad = (what) => { throw new Error(`bad weekly.usageGaps${what}`); };
  if (!Array.isArray(gaps)) bad(': not a list');
  return gaps.map((g, i) => {
    const [fromMs, toMs] = [g?.from, g?.to].map((s) => (typeof s === 'string' ? isoMs(s) : NaN));
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) bad(`[${i}]: from and to must be ISO 8601 dates with an offset`);
    if (!(fromMs < toMs)) bad(`[${i}]: from must be before to`);
    if (typeof g.reason !== 'string' || !g.reason.trim()) bad(`[${i}]: reason is missing or empty`);
    return { from: g.from, to: g.to, reason: g.reason, fromMs, toMs };
  });
}

function offsetMs(s) {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`bad utcOffset: ${s}`);
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000;
}

// The latest weekly boundary at or before `now`, and the seven days before it. The boundary is read as wall-clock time
// in the configured fixed offset (no daylight saving).
export function weekWindow(now, config) {
  const w = weeklyOf(config);
  const off = offsetMs(w.utcOffset);
  const local = new Date(now).getTime() + off;
  const d = new Date(local);
  let boundary = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), w.weekStartHour);
  boundary -= ((new Date(boundary).getUTCDay() - w.weekStartDay + 7) % 7) * DAY_MS;
  if (boundary > local) boundary -= 7 * DAY_MS;
  const to = boundary - off;
  return { from: new Date(to - 7 * DAY_MS).toISOString(), to: new Date(to).toISOString() };
}

// The date in the name of a report: the end of its window on the configured wall clock.
export const reportDate = (to, config) => new Date(new Date(to).getTime() + offsetMs(weeklyOf(config).utcOffset)).toISOString().slice(0, 10);

const CODEX_FIELDS = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
// The report names the last counter `total`, like the Claude token groups.
const CODEX_KEYS = CODEX_FIELDS.map((f) => (f === 'total_tokens' ? 'total' : f));
const zeroCodex = () => Object.fromEntries(CODEX_KEYS.map((k) => [k, 0]));
const addCodex = (g, delta) => CODEX_KEYS.forEach((k, i) => { g[k] += delta[i]; });
function codexRollup(recs, keyOf) {
  const g = new Map();
  for (const r of recs) {
    const k = keyOf(r);
    if (!g.has(k)) g.set(k, zeroCodex());
    addCodex(g.get(k), r.delta);
  }
  return Object.fromEntries(g);
}
// The roles whose responses are audit work, shown per account.
const AUDIT_ROLES = ['validator', 'finding-verifier', 'review-validator'];
const zeroOwner = () => ({ ownerMessages: 0, interrupts: 0, questionsAsked: 0 });
const zeroTokens = () => ({ ...Object.fromEntries(FIELDS.map((f) => [f, 0])), total: 0 });
const group = () => ({ responses: 0, tokens: zeroTokens(), cost: 0 });
// Cost stays null once any part is unpriced: a partial sum would read as a measured cost.
const addCost = (a, b) => (a === null || b === null ? null : a + b);
function bump(g, r) {
  g.responses++;
  for (const f of FIELDS) { g.tokens[f] += r.tokens[f]; g.tokens.total += r.tokens[f]; }
  g.cost = addCost(g.cost, r.cost);
}
// Keys come from log files, so groups are Maps until the end.
function rollup(items, keyOf) {
  const g = new Map();
  for (const r of items) {
    const k = keyOf(r);
    if (!g.has(k)) g.set(k, group());
    bump(g.get(k), r);
  }
  return Object.fromEntries(g);
}

// A message id or uuid counts once; a line without one cannot be matched, so it always counts.
const firstTime = (set, id) => id === undefined || id === null || (!set.has(id) && !!set.add(id));
// Only a folder that does not exist is empty; any other failure (a file in its place, no permission) must stop the run.
const readdir = (dir, options) => { try { return fs.readdirSync(dir, options); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
const entries = (dir) => readdir(dir, { withFileTypes: true });

async function* jsonLines(file, sources) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let first = true;
  for await (let line of rl) {
    if (first) { line = noBom(line); first = false; }
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { sources.unreadable++; continue; }
    yield o;
  }
}

// Main transcripts and subagent transcripts, in sorted path order so the file that keeps a shared message id is fixed.
function claudeFiles(home) {
  const files = [];
  const projects = path.join(home, 'projects');
  for (const p of entries(projects).filter((e) => e.isDirectory())) {
    for (const e of entries(path.join(projects, p.name))) {
      const file = path.join(projects, p.name, e.name);
      if (e.isFile() && e.name.endsWith('.jsonl')) files.push({ file, session: e.name.slice(0, -6), main: true });
      else if (e.isDirectory()) {
        for (const s of entries(path.join(file, 'subagents'))) {
          if (s.isFile() && /^agent-.+\.jsonl$/.test(s.name)) files.push({ file: path.join(file, 'subagents', s.name), session: e.name, main: false });
        }
      }
    }
  }
  const key = (f) => f.file.replaceAll('\\', '/');
  return files.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

function roleOf(f) {
  if (f.main) return 'main';
  try {
    const type = JSON.parse(noBom(fs.readFileSync(f.file.replace(/\.jsonl$/, '.meta.json'), 'utf8'))).agentType;
    return typeof type === 'string' && type ? type : 'unknown';
  } catch { return 'unknown'; }
}

const orgOf = (v) => (typeof v === 'string' && v ? v : null);
// The label of a session's organization: the first session-owner line (CLI), else the first bridge-session line (desktop).
function accountOf(m, accounts) {
  const org = m?.owner ?? m?.bridgeOwner ?? null;
  if (org === null) return 'unknown';
  return Object.hasOwn(accounts, org) ? accounts[org] : org.slice(0, 8);
}

const isToolResult = (c) => Array.isArray(c) && c.some((b) => b?.type === 'tool_result');
const textOf = (c, sep = ' ') => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => typeof b?.text === 'string').map((b) => b.text).join(sep) : '');

async function readClaude({ homes, from, to, prices, sources }) {
  const responses = [];
  const seen = new Set();
  const owner = [];
  const [messageIds, interruptIds, questionIds, activityIds] = [new Set(), new Set(), new Set(), new Set()];
  // Per session, from its main transcript: where it ran, its titles, and its activity timestamps in the window.
  const meta = new Map();
  // Homes in the given order share the sets above, so a transcript copied into a later home adds nothing.
  const files = homes.flatMap((home) => claudeFiles(home)).map((f) => ({ ...f, old: fs.statSync(f.file).mtimeMs < from }));
  // A main transcript carries the session's account, cwd and titles: it is read when any file of its session is fresh.
  const live = new Set(files.filter((f) => !f.old).map((f) => f.session));
  for (const f of files) {
    if (f.old && !(f.main && live.has(f.session))) { sources.claude.skipped++; continue; }
    sources.claude.read++;
    const role = roleOf(f);
    if (!meta.has(f.session)) meta.set(f.session, { cwd: null, custom: null, ai: null, firstMessage: null, markers: null, owner: null, bridgeOwner: null, events: [] });
    const session = meta.get(f.session);
    const main = f.main ? session : null;
    for await (const o of jsonLines(f.file, sources)) {
      if (main) {
        if (main.cwd === null && typeof o?.cwd === 'string') main.cwd = o.cwd;
        if (o?.type === 'custom-title' && typeof o.customTitle === 'string') main.custom = o.customTitle;
        if (o?.type === 'ai-title' && typeof o.aiTitle === 'string') main.ai = o.aiTitle;
        // Only these two line types name the account: an organizationUuid inside an attachment or a tool result is content.
        if (o?.type === 'session-owner') main.owner ??= orgOf(o.organizationUuid);
        if (o?.type === 'bridge-session') main.bridgeOwner ??= orgOf(o.ownerOrganizationUuid);
      }
      // The brief is the first user line that is not a tool result, a meta line or a slash command, whatever its origin or
      // time: its marker line names the item the session works for. Text blocks go on separate lines so a marker block
      // after an intro block still starts a line.
      if (main && main.markers === null && o?.type === 'user' && !o.isMeta && !isToolResult(o.message?.content)) {
        const text = textOf(o.message?.content, '\n');
        if (!/^\s*<command-(name|message)>/.test(text)) main.markers = markerIds(stripBlocks(text));
      }
      const ts = Date.parse(o?.timestamp);
      if (!(ts >= from && ts < to)) continue;
      // A fork copies its parent's lines (same uuid, original time): the first file keeps them, so active time is not doubled.
      if (main && (o.type === 'user' || o.type === 'assistant') && firstTime(activityIds, o.uuid)) main.events.push(ts);
      const c = o.message?.content;
      // A tool result is not the owner speaking; neither is a meta line.
      if (o.type === 'user' && !isToolResult(c)) {
        const text = textOf(c);
        if (o.origin?.kind === 'human' && !o.isMeta && firstTime(messageIds, o.uuid)) {
          owner.push({ ts, session: f.session, kind: 'ownerMessages' });
          session.firstMessage ??= text;
        }
        if (text.startsWith('[Request interrupted by user') && firstTime(interruptIds, o.uuid)) owner.push({ ts, session: f.session, kind: 'interrupts' });
      }
      const m = o.type === 'assistant' ? o.message : null;
      // One API response is written as several lines sharing a message id, each holding other content blocks: questions
      // are matched by their own tool_use id on every line, only tokens and cost are counted once per message id.
      for (const b of Array.isArray(m?.content) ? m.content : []) {
        if (b?.type === 'tool_use' && b.name === 'AskUserQuestion' && firstTime(questionIds, b.id)) owner.push({ ts, session: f.session, kind: 'questionsAsked' });
      }
      if (!m?.usage || m.model === '<synthetic>' || !firstTime(seen, m.id)) continue;
      const tokens = tokensOf(m.usage);
      responses.push({ ts, session: f.session, role, model: m.model, tokens, cost: costOf(m.model, tokens, m.usage.speed, prices) });
    }
  }
  return { responses, owner, meta };
}

// Codex counters are cumulative per rollout: a response is the positive change of each counter since the previous
// token event (the first against 0), so a repeated event adds nothing and a counter that goes down adds 0 for that field.
async function readCodex({ homes, from, to, sources, itemOf }) {
  const records = [];
  for (const home of homes) {
    if (!fs.existsSync(home)) { sources.missing.push(home); continue; }
    const name = path.basename(path.resolve(home));
    for (const rel of readdir(path.join(home, 'sessions'), { recursive: true }).filter((n) => n.endsWith('.jsonl')).sort()) {
      const file = path.join(home, 'sessions', rel);
      if (fs.statSync(file).mtimeMs < from) { sources.codex.skipped++; continue; }
      sources.codex.read++;
      const events = [];
      let [cwd, model, prev] = [null, null, CODEX_FIELDS.map(() => 0)];
      for await (const o of jsonLines(file, sources)) {
        const p = o?.payload;
        if (o?.type === 'session_meta' && cwd === null && typeof p?.cwd === 'string') cwd = p.cwd;
        else if (o?.type === 'turn_context' && typeof p?.model === 'string') model = p.model;
        else if (o?.type === 'event_msg' && p?.type === 'token_count' && p.info?.total_token_usage) {
          const cur = CODEX_FIELDS.map((f) => Number(p.info.total_token_usage[f]) || 0);
          const delta = cur.map((v, i) => Math.max(0, v - prev[i]));
          prev = cur;
          const ts = Date.parse(o.timestamp);
          if (ts >= from && ts < to && delta.some((v) => v > 0)) events.push({ ts, delta });
        }
      }
      const item = itemOf(cwd);
      for (const e of events) records.push({ ...e, home: name, item, model: model ?? 'unknown' });
    }
  }
  return records;
}

const ITEM_NUMBER = /^(\d{3}) - /;
const slashes = (p) => p.replaceAll('\\', '/');

// The item for a working folder: the longest cwdItems key that is the folder or a parent of it (a match ends on a path
// boundary, so `/demo` does not claim `/demo2`), else a path segment `NNN - ...` whose number
// has an item folder. null when neither applies.
function itemOfCwd(cwd, cwdItems, numbers) {
  if (typeof cwd !== 'string') return null;
  const lower = slashes(cwd).toLowerCase();
  let best = null;
  for (const [key, item] of Object.entries(cwdItems ?? {})) {
    const k = slashes(key).toLowerCase().replace(/\/+$/, '');
    if ((lower === k || lower.startsWith(`${k}/`)) && (!best || k.length > best.length)) best = { length: k.length, item };
  }
  if (best) return best.item;
  for (const segment of slashes(cwd).split('/')) {
    const m = ITEM_NUMBER.exec(segment);
    if (m && numbers.has(m[1])) return numbers.get(m[1]);
  }
  return null;
}

// A title written as `NNN · ...` or `NNN - ...`, with or without a `🧠 ` or `🤖 ` role marker in front, states its item.
const TITLE_ITEM = /^(?:(?:🧠|🤖) )?(\d{3}) [·-]/u;

// The source as a whole word or phrase: a letter or digit on either side, accented ones included, makes it part of a
// longer word.
const wholeWords = (source, flags = 'iu') => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${source})(?![\\p{L}\\p{M}\\p{N}])`, flags);
const literal = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// An item's name as titles are compared with it: one Unicode form, so that an accent stored as two code points matches
// the single one.
const nameOf = (item) => item.replace(ITEM_NUMBER, '').normalize('NFC');

// The item a title without the `NNN ·` shape names, when it names exactly one and there is more to go on than the word
// itself: the session also has a ledger row in that item (`tagged`), or the title holds its number directly before its
// name. A number that several folders carry is a mention of its own, so it never names an item. A folder name found
// inside a longer matched one is part of that name, not a mention of its own.
function mentionedItem(title, tagged, { items, numbers, shared }) {
  const text = title.normalize('NFC');
  const found = new Set();
  for (const [number] of text.matchAll(wholeWords('\\d{3}', 'gu'))) if (numbers.has(number)) found.add(shared.has(number) ? number : numbers.get(number));
  const spans = items.filter((item) => ITEM_NUMBER.test(item)).flatMap((item) => [...text.matchAll(wholeWords(literal(nameOf(item)), 'giu'))]
    .map((m) => ({ item, start: m.index, end: m.index + m[0].length })));
  const within = (a, b) => b.start <= a.start && a.end <= b.end && b.end - b.start > a.end - a.start;
  for (const span of spans) if (!spans.some((other) => within(span, other))) found.add(span.item);
  const [only] = found;
  const number = ITEM_NUMBER.exec(only ?? '')?.[1];
  if (found.size !== 1 || !number) return undefined;
  return tagged.has(only) || wholeWords(`${number} (?:- )?${literal(nameOf(only))}`).test(text) ? only : undefined;
}

// First rule that matches: the brief marker line, the ledger, the working folder, a single item number in the titles,
// else unassigned. One exception: a session gets a ledger row in every item its prompt names, so a title that states or
// names another item than the ledger's wins, and the conflict keeps the ledger's item as `ledgerItem`. A title cannot tell
// apart folders that share its number, so then the ledger stays and, for a title that states it, the conflict keeps the
// number as `ambiguous`.
function attribute(id, m, ctx) {
  const { ledgerOf, numbers, shared, cwdItems } = ctx;
  const marked = (m?.markers ?? []).find((n) => numbers.has(n));
  if (marked) return { item: numbers.get(marked), attribution: 'marker' };
  if (ledgerOf.has(id)) {
    const { item: ledgerItem, items: tagged } = ledgerOf.get(id);
    const title = m?.custom ?? m?.ai ?? '';
    const number = TITLE_ITEM.exec(title)?.[1];
    if (shared.has(number)) return { item: ledgerItem, attribution: 'ledger', ledgerItem, ambiguous: number };
    const titled = number ? numbers.get(number) : mentionedItem(title, tagged, ctx);
    return titled && titled !== ledgerItem ? { item: titled, attribution: 'title', ledgerItem } : { item: ledgerItem, attribution: 'ledger' };
  }
  const byCwd = itemOfCwd(m?.cwd, cwdItems, numbers);
  if (byCwd) return { item: byCwd, attribution: 'cwd' };
  const text = [m?.custom, m?.ai, m?.firstMessage].filter((x) => typeof x === 'string').join('\n');
  const named = [...new Set(text.match(/\b\d{3}\b/g) ?? [])].filter((n) => numbers.has(n));
  return named.length === 1 ? { item: numbers.get(named[0]), attribution: 'title' } : { item: 'unassigned', attribution: 'unassigned' };
}

// Time between consecutive events, counting only gaps strictly below the idle cutoff.
function activeOf(events, cutoffMs) {
  const ts = [...events].sort((x, y) => x - y);
  return ts.slice(1).reduce((n, t, i) => (t - ts[i] < cutoffMs ? n + t - ts[i] : n), 0);
}

const AUDIT_SUMS = ['reported', 'unique', 'confirmed', 'refuted', 'unproven'];

// Ledger counts for rows with `time` in [from, to). First-pass yield is score.mjs's rule over the tasks closed in the
// window, on their round 1 audit rows whenever those were written: a closed task without one was never judged, so it
// counts neither way. A backfilled row was written after the work it describes, so its time says nothing about the week:
// backfilled closes are only counted apart, other backfilled rows are left out.
function quality(ledgers, from, to) {
  const q = { closedTasks: 0, backfilledCloses: 0, ...Object.fromEntries(AUDIT_SUMS.map((k) => [k, 0])), corrections: 0, escaped: 0, tddRed: 0, firstPassYield: null, firstPassed: 0, firstPassAudited: 0, firstPassClosed: 0, ledgerProblems: 0 };
  for (const l of ledgers) {
    q.ledgerProblems += l.problems;
    const closed = new Set();
    for (const r of l.rows) {
      const time = Date.parse(r.time);
      if (!(time >= from && time < to)) continue;
      if (r.backfilled === 'yes') { if (r.kind === 'close') q.backfilledCloses++; }
      else if (r.kind === 'close') { q.closedTasks++; closed.add(r.task); }
      else if (r.kind === 'audit') for (const k of AUDIT_SUMS) q[k] += r[k];
      else if (r.kind === 'correction') q.corrections++;
      else if (r.kind === 'escaped') q.escaped++;
      else if (r.kind === 'tdd' && r.red === 'yes') q.tddRed++;
    }
    const { passed, audited } = firstPassCounts(l.rows.filter((r) => closed.has(r.task)));
    q.firstPassed += passed;
    q.firstPassAudited += audited;
    q.firstPassClosed += closed.size;
  }
  q.firstPassYield = q.firstPassAudited ? q.firstPassed / q.firstPassAudited : null;
  return q;
}

// Tasks closed in [from, to): the task row's wall estimate against the actual wall time (actualWallMs). A backfilled close
// says nothing about the week and is left out; a backfilled task row is shown, flagged, and never calibrates a type.
function estimates(ledgers, from, to) {
  const tasks = ledgers.flatMap((l) => l.rows.filter((c) => c.kind === 'close' && !c.backfilled && Date.parse(c.time) >= from && Date.parse(c.time) < to).map((c) => {
    const row = l.rows.find((r) => r.kind === 'task' && r.task === c.task);
    const estimateWallMs = row?.estimate?.wallMs ?? null;
    const actual = actualWallMs(l.rows, c);
    return { item: l.item, task: c.task, type: row?.type ?? null, backfilled: !!row?.backfilled, estimateWallMs, actualWallMs: actual, errorPct: estimateWallMs === null || actual === null ? null : errorPct(estimateWallMs, actual) };
  }));
  const errors = new Map();
  for (const t of tasks.filter((x) => x.errorPct !== null && !x.backfilled)) errors.set(t.type, [...(errors.get(t.type) ?? []), Math.abs(t.errorPct)]);
  const byType = [...errors].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })).map(([type, errs]) => ({ type, medianAbsErrorPct: percentile(errs, 0.5), tasks: errs.length }));
  return { tasks, byType };
}

const SCORE_WEIGHTS = ['start', 'per_confirmed', 'per_extra_round', 'per_escaped', 'floor'];

// The tasks a ledger closed in [from, to), backfilled closes aside.
const closedIn = (rows, from, to) => new Set(rows.filter((r) => r.kind === 'close' && r.backfilled !== 'yes' && Date.parse(r.time) >= from && Date.parse(r.time) < to).map((r) => r.task));

// One line per item and task closed in [from, to), backfilled closes aside, scored by score.mjs on every row of its own
// ledger. A task nobody audited, or a config without weights, gives no score: it would read as the full one.
function scores(ledgers, from, to, weights) {
  const usable = SCORE_WEIGHTS.every((k) => Number.isFinite(weights?.[k]));
  return ledgers.flatMap((l) => {
    const closed = closedIn(l.rows, from, to);
    // The counts need no weights; the score computed without them is dropped below.
    const scored = new Map(taskScores(l.rows, usable ? weights : {}).map((s) => [s.task, s]));
    return [...closed].map((task) => {
      const audited = l.rows.some((r) => r.kind === 'audit' && r.task === task && r.round === 1);
      const reason = !audited ? 'no round 1 audit row' : usable ? null : 'no score weights in the config';
      const s = scored.get(task);
      return { item: l.item, task, score: reason ? null : s.score, confirmed: s?.confirmed ?? null, rounds: s?.rounds ?? null, escaped: s?.escaped ?? null, reason };
    });
  }).sort((a, b) => a.item.localeCompare(b.item, 'en', { numeric: true }) || a.task.localeCompare(b.task, 'en', { numeric: true }));
}

// The rows the reader could not read, for each item of the table: a dropped row can change a score and leave no trace in it.
function scoreProblems(ledgers, lines) {
  return [...new Set(lines.map((s) => s.item))]
    .map((item) => ({ item, rows: ledgers.reduce((n, l) => n + (l.item === item ? l.problems : 0), 0) }))
    .filter((p) => p.rows);
}

const TIERS = ['low', 'medium', 'high', 'unknown'];

// Closes in [from, to) by the tier they closed under (a close without one is `unknown`): how many, the audit rows of those
// tasks, and the median wall time (actualWallMs, so a close without a computable wall time adds no value). A backfilled close
// says nothing about the week and is left out.
function byTier(ledgers, from, to) {
  const out = Object.fromEntries(TIERS.map((k) => [k, { closes: 0, auditRows: 0, walls: [] }]));
  for (const l of ledgers) {
    for (const c of l.rows.filter((r) => r.kind === 'close' && !r.backfilled && Date.parse(r.time) >= from && Date.parse(r.time) < to)) {
      const g = out[c.tier ?? 'unknown'];
      g.closes++;
      g.auditRows += l.rows.filter((r) => r.kind === 'audit' && r.task === c.task).length;
      const wall = actualWallMs(l.rows, c);
      if (wall !== null) g.walls.push(wall);
    }
  }
  return Object.fromEntries(TIERS.map((k) => [k, { closes: out[k].closes, auditRows: out[k].auditRows, medianWallMs: percentile(out[k].walls, 0.5) }]));
}

const divide = (n, d) => (n === null || !d ? null : n / d);
// Of one scope: its token group (with cost), owner counts, Codex tokens and quality.
function normalize(g, owner, codex, q) {
  return {
    costPerClosedTask: divide(g.cost, q.closedTasks),
    tokensPerClosedTask: divide(g.tokens.total, q.closedTasks),
    costPerConfirmedFinding: divide(g.cost, q.confirmed),
    confirmedPerClosedTask: divide(q.confirmed, q.closedTasks),
    ownerMessagesPerClosedTask: divide(owner.ownerMessages, q.closedTasks),
    codexTokensPerClosedTask: divide(codex.total, q.closedTasks),
  };
}

// Everything the report says about [from, to), from the data read once.
function summarize(d, from, to) {
  const rs = d.responses.filter((r) => r.ts >= from && r.ts < to);
  const totals = { ...group(), activeMs: 0 };
  for (const r of rs) bump(totals, r);
  const owner = zeroOwner();
  const ownerOf = new Map();
  for (const e of d.owner.filter((x) => x.ts >= from && x.ts < to)) {
    if (!ownerOf.has(e.session)) ownerOf.set(e.session, zeroOwner());
    ownerOf.get(e.session)[e.kind]++;
    owner[e.kind]++;
  }
  const eventsOf = new Map();
  for (const [id, m] of d.meta) {
    const events = m.events.filter((t) => t >= from && t < to);
    if (events.length) eventsOf.set(id, events);
  }
  // A session with owner lines or activity but no response in the window still shows up.
  const bySession = rollup(rs, (r) => r.session);
  for (const id of [...ownerOf.keys(), ...eventsOf.keys()]) if (!Object.hasOwn(bySession, id)) bySession[id] = group();
  const sessions = Object.entries(bySession).map(([id, g]) => {
    const m = d.meta.get(id);
    return { id, title: m?.custom ?? m?.ai ?? '', ...d.attribute(id, m), account: d.account(m), ...g, activeMs: activeOf(eventsOf.get(id) ?? [], d.cutoffMs), owner: ownerOf.get(id) ?? zeroOwner() };
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const accountOfSession = new Map(sessions.map((s) => [s.id, s.account]));
  const byAccount = Object.fromEntries([...new Set(accountOfSession.values())].map((a) => {
    const mine = rs.filter((r) => accountOfSession.get(r.session) === a);
    const g = group();
    for (const r of mine) bump(g, r);
    const audits = {};
    for (const role of AUDIT_ROLES) {
      const rows = rollup(mine.filter((r) => r.role === role), (r) => r.model);
      if (Object.keys(rows).length) audits[role] = Object.fromEntries(Object.entries(rows).map(([model, x]) => [model, { responses: x.responses, cost: x.cost }]));
    }
    return [a, { sessions: sessions.filter((s) => s.account === a).length, ...g, byModel: rollup(mine, (r) => r.model), audits }];
  }));
  const codexRecs = d.codex.filter((r) => r.ts >= from && r.ts < to);
  const codex = { totals: zeroCodex(), byHome: codexRollup(codexRecs, (r) => r.home), byItem: codexRollup(codexRecs, (r) => r.item), byModel: codexRollup(codexRecs, (r) => r.model) };
  for (const r of codexRecs) addCodex(codex.totals, r.delta);
  const items = new Map();
  const itemOf = (k) => {
    if (!items.has(k)) items.set(k, { ...group(), sessions: 0, owner: zeroOwner(), codex: codex.byItem[k] ?? zeroCodex() });
    return items.get(k);
  };
  for (const k of Object.keys(codex.byItem)) itemOf(k);
  const qualityOf = (ledgers) => quality(ledgers, from, to);
  // An item with ledger activity in the window shows up even without sessions.
  for (const l of d.ledgers) {
    if (Object.entries(qualityOf([l])).some(([k, v]) => k !== 'ledgerProblems' && v > 0)) itemOf(l.item);
  }
  for (const s of sessions) {
    totals.activeMs += s.activeMs;
    const i = itemOf(s.item);
    i.responses += s.responses;
    for (const f of [...FIELDS, 'total']) i.tokens[f] += s.tokens[f];
    i.cost = addCost(i.cost, s.cost);
    i.sessions++;
    for (const k of Object.keys(i.owner)) i.owner[k] += s.owner[k];
  }
  for (const [k, i] of items) {
    i.quality = qualityOf(d.ledgers.filter((l) => l.item === k));
    i.normalized = normalize(i, i.owner, i.codex, i.quality);
  }
  const q = qualityOf(d.ledgers);
  const scoreLines = scores(d.ledgers, from, to, d.weights);
  return {
    totals,
    byItem: Object.fromEntries(items),
    sessions,
    titleConflicts: sessions.filter((s) => s.ledgerItem).map((s) => ({ session: s.id, ledgerItem: s.ledgerItem, ...(s.ambiguous ? { ambiguous: s.ambiguous } : { titleItem: s.item }) })),
    owner,
    codex,
    quality: q,
    estimates: estimates(d.ledgers, from, to),
    scores: scoreLines,
    // Only a ledger with a close in the window has a line in the table: a folder of the same name must not mark it.
    scoreProblems: scoreProblems(d.ledgers.filter((l) => closedIn(l.rows, from, to).size), scoreLines),
    byTier: byTier(d.ledgers, from, to),
    normalized: normalize(totals, owner, codex.totals, q),
    byRole: rollup(rs, (r) => r.role),
    byModel: rollup(rs, (r) => r.model),
    byAccount,
  };
}

const RULES = [
  ['validator', 'every done task names its validator command'],
  ['reports', 'validator report per task, plus a Codex report for medium and high'],
  ['gate', 'each audit report ends with a passing kaizen-gate on the delivered candidate'],
  ['ledger', 'ledger rows per task: task with estimate, tdd, audit, close, plus codex for medium and high'],
];
const ITEM_CHECKS = ['board', 'ledger', 'readme', 'audit-table', 'lessons'];
const MARKERS = [
  ['notYetPracticed', (l) => /not yet practiced/i.test(l)], ['inPart', (l) => l.includes('(in part)')], ['guidance', (l) => l.includes('(guidance)')],
  ['logMode', (l) => l.includes('Log mode')], ['knownDefect', (l) => l.includes('Known defect')],
];
const oneLine = (m) => String(m).replace(/\s+/g, ' ').trim();

// Lines that carry each marker in the method docs, per file; a line counts once per marker kind.
function markerCounts(kaizenRoot) {
  const total = Object.fromEntries(MARKERS.map(([k]) => [k, null]));
  try {
    if (!fs.statSync(kaizenRoot, { throwIfNoEntry: false })?.isDirectory()) return { files: [], total, error: 'no Kaizen root' };
    const names = ['CORE.md', 'README.md', ...['method', 'catalog'].flatMap((d) => readdir(path.join(kaizenRoot, d)).filter((n) => n.endsWith('.md')).map((n) => `${d}/${n}`))].sort();
    const files = [];
    const sums = Object.fromEntries(MARKERS.map(([k]) => [k, 0]));
    for (const file of names) {
      let text;
      try { text = fs.readFileSync(path.join(kaizenRoot, file), 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      const n = Object.fromEntries(MARKERS.map(([k]) => [k, 0]));
      // The CORE line that defines the markers names every one of them.
      for (const line of text.split(/\r?\n/).filter((l) => !(file === 'CORE.md' && l.startsWith('Practice:')))) for (const [k, has] of MARKERS) if (has(line)) n[k]++;
      if (Object.values(n).some((v) => v > 0)) files.push({ file, ...n });
      for (const k of Object.keys(sums)) sums[k] += n[k];
    }
    return { files, total: sums, error: null };
  } catch (e) { return { files: [], total, error: oneLine(e.message) }; }
}

// What the records say about the written rules in [from, to), from the closes of the item ledgers. Each part that can fail
// (an item check, the liveness scan, the doc scan) fails alone and is reported as unknown: a report is always written.
async function practice({ ledgers, fromMs, toMs, estimates: est, root, claudeHome, kaizenRoot, live }) {
  const inWindow = (r) => { const t = Date.parse(r.time); return t >= fromMs && t < toMs; };
  const label = (item, id) => `${ITEM_NUMBER.exec(item)?.[1] ?? item} ${id}`;
  const rules = RULES.map(([check, rule]) => ({ check, rule, practiced: 0, skipped: 0, tasks: [] }));
  const itemRules = ITEM_CHECKS.map((check) => ({ check, passing: 0, withGap: 0, items: [] }));
  const notOnBoard = { count: 0, tasks: [] };
  const details = new Map();
  const unknownItems = [];
  const audits = { closes: 0, withAudit: 0, withCodex: 0, withVerifier: 0, withFinding: 0, withCorrection: 0, verdicts: { confirmed: 0, refuted: 0, unproven: 0, unverified: 0 } };
  const gap = ({ check, detail }) => { const k = `${check}\n${detail}`; details.set(k, { check, detail, count: (details.get(k)?.count ?? 0) + 1 }); };
  for (const l of ledgers) {
    for (const g of findingStats(l.rows.filter((r) => r.kind === 'finding' && inWindow(r)), []).groups) for (const v of Object.keys(audits.verdicts)) audits.verdicts[v] += g[v];
    const closes = l.rows.filter((r) => r.kind === 'close' && !r.backfilled && inWindow(r));
    audits.closes += closes.length;
    for (const c of closes) {
      const mine = l.rows.filter((r) => r.task === c.task);
      const has = (kind, ok = () => true) => mine.some((r) => r.kind === kind && ok(r));
      for (const [key, found] of [['withAudit', has('audit')], ['withCodex', has('codex')], ['withVerifier', has('audit', (r) => /verifier/i.test(r.auditor))], ['withFinding', has('finding')], ['withCorrection', has('correction')]]) if (found) audits[key]++;
    }
    if (!closes.length) continue;
    const ids = [...new Set(closes.map((c) => c.task))];
    let r;
    try { r = checkItem(l.dir, { ids, memory: null, kaizenRoot }); } catch (e) { unknownItems.push({ item: l.item, message: oneLine(e.message) }); continue; }
    const onBoard = new Set(r.tasks.map((t) => t.id));
    for (const id of ids.filter((x) => !onBoard.has(x))) { notOnBoard.count++; notOnBoard.tasks.push(label(l.item, id)); }
    for (const t of r.tasks) {
      for (const rule of rules) {
        if (t.gaps.some((g) => g.check === rule.check)) { rule.skipped++; rule.tasks.push(label(l.item, t.id)); } else rule.practiced++;
      }
      t.gaps.forEach(gap);
    }
    r.item.forEach(gap);
    for (const rule of itemRules) {
      if (r.item.some((g) => g.check === rule.check)) { rule.withGap++; rule.items.push(l.item); } else rule.passing++;
    }
  }
  let tools;
  try {
    // The scan takes the parent of the home, which for a trailing `/.` would be the home itself unless resolved first.
    // Links are not followed: a linked home keeps its own parent.
    const r = await live({ home: path.dirname(path.resolve(claudeHome)), kaizen: kaizenRoot, items: root, since: fromMs, now: toMs });
    tools = { counts: r.counts, idle: r.idle ?? [], lines: r.lines.filter((x) => !/^OK /.test(x)), error: null };
  } catch (e) { tools = { counts: null, lines: [], error: oneLine(e.message) }; }
  const withEstimate = est.tasks.filter((t) => t.estimateWallMs !== null).length;
  const markers = markerCounts(kaizenRoot);
  return {
    weeklyRun: { previous: null, previousTo: null, missedWeeks: null },
    closes: audits.closes,
    rules,
    notOnBoard,
    itemRules,
    gapDetails: [...details.values()],
    unknownItems,
    memory: 'not checked (the close hook proves the save)',
    tools,
    audits,
    estimates: { withEstimate, closes: est.tasks.length },
    markers,
    practiceGaps: rules.reduce((n, x) => n + x.skipped, 0),
    closesNotOnBoard: notOnBoard.count,
    toolsNotLive: tools.counts ? tools.counts.dormant + tools.counts.broken + tools.counts.unknown : null,
    notYetPracticed: markers.total.notYetPracticed,
    estimateMissing: est.tasks.length - withEstimate,
  };
}

// The share of the window's Claude cost spent on the factory item (the one that works on the method itself), counted by
// item number, so a `weekly.cwdItems` label that is only the number counts too. The share is null when it cannot be
// computed (not exactly one folder carries the number, told as `cause`; unknown or zero total), so it never reads as
// under the cap.
function factoryShare({ totals, byItem }, ledgers, config) {
  const item = String(config.factoryItem ?? '000');
  const numbered = (name) => ITEM_NUMBER.exec(name)?.[1] === item;
  const folders = ledgers.map((l) => l.item).filter(numbered);
  const cause = folders.length === 1 ? null : folders.length ? `${folders.length} item folders carry number ${item}: ${folders.join(', ')}` : `no item folder carries number ${item}`;
  const spent = Object.entries(byItem).filter(([name]) => name === item || numbered(name)).reduce((n, [, g]) => n + g.cost, 0);
  const sharePct = cause || !totals.cost ? null : (spent / totals.cost) * 100;
  return { item, sharePct, cap: config.factoryShareCap ?? null, ...(cause ? { cause } : {}) };
}

// CLI worker panes run under their own profile folder, so its transcripts belong to the week too. Not every machine has
// that folder, so it is a default only where it exists.
function defaultClaudeHomes() {
  const [main, worker] = ['.claude', '.claude-worker'].map((n) => path.join(os.homedir(), n));
  // Only an absent folder is left out: statSync throws on any other failure, where existsSync would hide it.
  return fs.statSync(worker, { throwIfNoEntry: false }) ? [main, worker] : [main];
}

// The folder a home really is, so that another spelling of it (letter case on Windows, a junction, a symlink) matches.
function realHome(home) {
  try { return fs.realpathSync.native(home); } catch (e) { if (e.code === 'ENOENT') return path.resolve(home); throw e; }
}

export async function buildWeek({ from, to, split, root, claudeHome = defaultClaudeHomes(), codexHomes, configPath, out, now = new Date(), liveness = realLiveness, kaizenRoot = process.env.KAIZEN_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..') }) {
  const config = loadConfig(configPath);
  const gaps = usageGapsOf(config);
  const numbers = new Map();
  const shared = new Set();
  const ledgerOf = new Map();
  const ledgers = [];
  for (const dir of itemDirs(root, config)) {
    const item = path.basename(dir);
    const number = ITEM_NUMBER.exec(item)?.[1];
    if (number && !numbers.has(number)) numbers.set(number, item);
    else if (number) shared.add(number);
    let read;
    // An unreadable ledger taken as empty would report a week without its tasks; the reader's message does not say which one.
    try { read = readLedger(dir, { strict: true }); } catch (e) { throw new Error(`${e.message} (${path.join(dir, 'metrics', 'ledger.jsonl')})`, { cause: e }); }
    const { rows, errors } = read;
    if (errors.length) console.error(`week: ${item}: first unread row at line ${errors[0].line}: ${errors[0].message}`);
    ledgers.push({ item, dir, rows, problems: errors.length });
    // A session in several ledgers belongs to the item with the earliest row; every item that holds one is kept too.
    for (const r of rows.filter((x) => x.kind === 'session')) {
      const time = Date.parse(r.time);
      const held = ledgerOf.get(r.id) ?? { item, time, items: new Set() };
      held.items.add(item);
      if (time < held.time) Object.assign(held, { item, time });
      ledgerOf.set(r.id, held);
    }
  }
  const { cwdItems, accounts: configured } = weeklyOf(config);
  const accounts = typeof configured === 'object' && configured !== null ? configured : {};
  const ctx = { ledgerOf, numbers, shared, cwdItems, items: ledgers.map((l) => l.item) };
  const [fromMs, toMs] = [new Date(from).getTime(), new Date(to).getTime()];
  const sources = { claude: { read: 0, skipped: 0 }, codex: { read: 0, skipped: 0 }, unreadable: 0, missing: [], command: null };
  // A folder given twice is one home, read under its first spelling: lines without an id would count once per read.
  const given = [claudeHome].flat();
  const real = given.map(realHome);
  const claudeHomes = given.filter((_, i) => real.indexOf(real[i]) === i);
  for (const home of claudeHomes) if (!fs.existsSync(path.join(home, 'projects'))) sources.missing.push(home);
  const codexRecords = await readCodex({
    homes: codexHomes ?? ['.codex', '.codex-personal'].map((n) => path.join(os.homedir(), n)).filter((h) => fs.existsSync(h)),
    from: fromMs, to: toMs, sources, itemOf: (cwd) => itemOfCwd(cwd, ctx.cwdItems, ctx.numbers) ?? 'unassigned',
  });
  const { responses, owner, meta } = await readClaude({ homes: claudeHomes, from: fromMs, to: toMs, prices: config.prices, sources });
  const data = { responses, owner, meta, ledgers, codex: codexRecords, weights: config.score, cutoffMs: config.idleCutoffMs ?? loadConfig().idleCutoffMs, attribute: (id, m) => attribute(id, m, ctx), account: (m) => accountOf(m, accounts) };
  const splitMs = split ? new Date(split).getTime() : null;
  if (splitMs !== null && !(splitMs > fromMs && splitMs < toMs)) throw new Error('split must be inside the window');
  // The two sides use the same counting as the week, so each count adds up to the whole; an event at the split is in after.
  const period = (a, b) => { const s = summarize(data, a, b); return { totals: s.totals, byItem: s.byItem, quality: s.quality, normalized: s.normalized, owner: s.owner, codex: s.codex }; };
  const json = {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    split: splitMs === null ? null : new Date(splitMs).toISOString(),
    generatedAt: new Date(now).toISOString(),
    ...summarize(data, fromMs, toMs),
    ...(splitMs === null ? {} : { periods: { before: period(fromMs, splitMs), after: period(splitMs, toMs) } }),
    sources,
  };
  json.factory = factoryShare(json, ledgers, config);
  // Once, for the whole window: before the delta, which compares its numbers.
  json.practice = await practice({ ledgers, fromMs, toMs, estimates: json.estimates, root, claudeHome: claudeHomes[0], kaizenRoot, live: liveness });
  json.delta = deltaVs(json, out, gaps);
  const prev = json.delta.previous;
  if (prev) json.practice.weeklyRun = { previous: prev.file, previousTo: prev.to, missedWeeks: Math.floor((fromMs - Date.parse(prev.to)) / (7 * DAY_MS)) };
  return json;
}

const orNa = (f) => (n) => (n === null || n === undefined ? 'n/a' : f(n));
const money = orNa((n) => `$${n.toFixed(4)}`);
const whole = orNa((n) => String(Math.round(n)));
const decimals = orNa((n) => n.toFixed(2));
const percent = orNa((n) => `${(n * 100).toFixed(1)}%`);
const NORMALIZED = { costPerClosedTask: money, tokensPerClosedTask: whole, costPerConfirmedFinding: money, confirmedPerClosedTask: decimals, ownerMessagesPerClosedTask: decimals, codexTokensPerClosedTask: whole };
const words = (key) => key.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`);
const minutes = (ms) => `${Math.round(ms / 60000)} min`;
const duration = orNa((ms) => `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`);
const tokenText = (t) => `total ${t.total} (input ${t.input}, output ${t.output}, cache read ${t.cache_read}, cache write 5m ${t.cache_write_5m}, cache write 1h ${t.cache_write_1h})`;
const cell = (v) => String(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
const bullets = (pairs) => pairs.map(([k, v]) => `- ${k}: ${v}`).join('\n');
// Cost descending (an unknown cost last), ties by name.
const byCost = (rows) => [...rows].sort((a, b) => (b.cost ?? -Infinity) - (a.cost ?? -Infinity) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
const share = (cost, total) => (cost === null || total === null || total === 0 ? 'n/a' : `${((cost / total) * 100).toFixed(1)}%`);

// What the delta compares: one reader per metric, over a report of this shape (an older report may lack parts).
const DELTA_METRICS = {
  tokens: (j) => j.totals?.tokens?.total, cost: (j) => j.totals?.cost, responses: (j) => j.totals?.responses,
  closedTasks: (j) => j.quality?.closedTasks, confirmed: (j) => j.quality?.confirmed, ownerMessages: (j) => j.owner?.ownerMessages,
  codexTokens: (j) => j.codex?.totals?.total, ...Object.fromEntries(Object.keys(NORMALIZED).map((k) => [k, (j) => j.normalized?.[k]])),
  practiceGaps: (j) => j.practice?.practiceGaps, closesNotOnBoard: (j) => j.practice?.closesNotOnBoard, toolsNotLive: (j) => j.practice?.toolsNotLive,
  notYetPracticed: (j) => j.practice?.notYetPracticed, estimateMissing: (j) => j.practice?.estimateMissing,
};
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Counted from the usage data alone: a partial week is skipped for them, back to the newest complete one.
const USAGE_METRICS = ['tokens', 'cost', 'responses', 'ownerMessages', 'codexTokens'];
// Usage mixed with the ledger, or read from this machine's transcripts: an older week is no substitute, because the rest
// of the measure belongs to its own week.
const MIXED_METRICS = ['costPerClosedTask', 'tokensPerClosedTask', 'costPerConfirmedFinding', 'ownerMessagesPerClosedTask', 'codexTokensPerClosedTask', 'toolsNotLive'];

// The gaps that overlap a report's window [from, to); touching an edge is not overlapping. A saved report without its
// start covers the default week before its end.
function gapsIn({ from, to }, gaps) {
  const end = Date.parse(to);
  const start = Date.parse(from);
  const begin = Number.isNaN(start) ? end - 7 * DAY_MS : start;
  return gaps.filter((g) => g.fromMs < end && g.toMs > begin);
}

// The change against the newest earlier report in `out` (its end is at or before this week's start); an unreadable
// report file is not a candidate. A week with a usage gap is never compared as if it were complete.
function deltaVs(current, out, gaps) {
  const earlier = [];
  for (const e of out ? entries(out) : []) {
    if (!e.isFile() || !/^WEEKLY-REPORT-.+\.json$/.test(e.name)) continue;
    try {
      const json = JSON.parse(noBom(fs.readFileSync(path.join(out, e.name), 'utf8')));
      const to = Date.parse(json.to);
      if (to <= Date.parse(current.from)) earlier.push({ file: e.name, to, json });
    } catch { /* not a report */ }
  }
  earlier.sort((a, b) => b.to - a.to);
  const prev = earlier[0];
  const complete = earlier.find((r) => !gapsIn(r.json, gaps).length);
  const ref = (r) => (r ? { file: r.file, from: r.json.from ?? null, to: r.json.to } : null);
  const listOf = (report, file) => gapsIn(report, gaps).map(({ from, to, reason }) => ({ file, from, to, reason }));
  const before = prev ? listOf(prev.json, prev.file) : [];
  const now = listOf(current, null);
  const found = { previous: ref(prev), usagePrevious: ref(complete), usageGaps: [...before, ...now] };
  // With nothing earlier and no gap there is nothing to say per measure. A partial window still lists each one, so that
  // its current value stands beside the empty comparison.
  if (!prev && !now.length) return found;
  const baseOf = (k) => {
    if (USAGE_METRICS.includes(k)) return now.length ? null : complete?.json;
    if (MIXED_METRICS.includes(k)) return now.length || before.length ? null : prev.json;
    return prev?.json;
  };
  const change = (k, read) => {
    const base = baseOf(k);
    const [value, previous] = [finite(read(current)), base ? finite(read(base)) : null];
    const abs = value === null || previous === null ? null : value - previous;
    return { previous, current: value, abs, pct: abs === null || previous === 0 ? null : Math.round((abs / previous) * 1000) / 10 };
  };
  return { ...found, ...Object.fromEntries(Object.entries(DELTA_METRICS).map(([k, read]) => [k, change(k, read)])) };
}

// What a gap takes out of the comparison, in plain lines. No line without a gap.
function gapLines({ usagePrevious, usageGaps }) {
  // A saved report from before usage gaps has no usageGaps key.
  if (!usageGaps?.length) return [];
  const lines = usageGaps.map((g) => `- partial report: ${g.file ?? 'this one'} lacks usage data from ${g.from} to ${g.to} (${oneLine(g.reason)})`);
  const current = usageGaps.some((g) => g.file === null);
  const usage = current ? 'none, this report is partial' : usagePrevious ? `${usagePrevious.file} (to ${usagePrevious.to})` : 'none, there is no complete earlier report';
  const skipped = [
    ...(current || !usagePrevious ? USAGE_METRICS : []),
    ...(current || usageGaps.some((g) => g.file !== null) ? MIXED_METRICS : []),
  ];
  return [...lines, `- usage measures compared with: ${usage}`, `- not compared: ${skipped.map(words).join(', ')}`];
}

function deltaTable(d) {
  const show = (k) => (k === 'cost' ? money : NORMALIZED[k] ?? whole);
  const pct = orNa((n) => `${n.toFixed(1)}%`);
  // A report saved before a metric existed has no key for it.
  const rows = Object.keys(DELTA_METRICS).map((k) => { const v = d[k] ?? {}; return [words(k), show(k)(v.previous), show(k)(v.current), show(k)(v.abs), pct(v.pct)]; });
  const gaps = gapLines(d);
  return [`previous report: ${d.previous.file} (to ${d.previous.to})`, ...(gaps.length ? [gaps.join('\n')] : []), table(['Measure', 'Previous', 'Current', 'Change', 'Change %'], rows)].join('\n\n');
}

// The same measures, side by side for the two periods of a split.
function splitTable({ before, after }) {
  const rows = [
    ['responses', (p) => p.totals.responses], ['tokens', (p) => p.totals.tokens.total], ['cost', (p) => money(p.totals.cost)], ['active time', (p) => duration(p.totals.activeMs)],
    ['closed tasks', (p) => p.quality.closedTasks], ['confirmed findings', (p) => p.quality.confirmed], ['owner messages', (p) => p.owner.ownerMessages],
    ['codex tokens', (p) => p.codex.totals.total], ...Object.entries(NORMALIZED).map(([k, f]) => [words(k), (p) => f(p.normalized[k])]),
  ];
  return table(['Measure', 'Before', 'After'], rows.map(([label, f]) => [label, f(before), f(after)]));
}

const MAX_LISTED = 10;
const listed = (items) => (items.length === 0 ? 'none' : (items.length > MAX_LISTED ? [...items.slice(0, MAX_LISTED), `+${items.length - MAX_LISTED} more`] : items).join(', '));

function practiceSection(p) {
  // A saved report from before this section has no practice object.
  if (!p) return 'not computed (report made before the Practice section)';
  const { weeklyRun: run, tools, audits: a, estimates: e, markers: m } = p;
  const counts = tools.counts;
  const markerRows = [...m.files.map((f) => [f.file, f.notYetPracticed, f.inPart ?? 'n/a', f.guidance, f.logMode, f.knownDefect]), ['Total', m.total.notYetPracticed, m.total.inPart ?? 'n/a', m.total.guidance, m.total.logMode, m.total.knownDefect]];
  return [
    run.previous === null ? 'weekly run: no previous report' : `weekly run: previous report ${run.previous} ends ${run.previousTo}; missed weeks ${run.missedWeeks}`,
    '### Task rules',
    table(['Rule', 'Check', 'Practiced', 'Skipped', 'Skipped tasks'], p.rules.map((r) => [r.rule, r.check, r.practiced, r.skipped, listed(r.tasks)])),
    bullets([['closed in ledger, not done on board', `${p.notOnBoard.count} (${listed(p.notOnBoard.tasks)})`]]),
    '### Item rules',
    table(['Check', 'Items passing', 'Items with a gap', 'Items'], p.itemRules.map((r) => [r.check, r.passing, r.withGap, listed(r.items)])),
    '### Gap details',
    p.gapDetails.length ? table(['Check', 'Detail', 'Count'], p.gapDetails.map((g) => [g.check, g.detail, g.count])) : 'none',
    '### Items not checked',
    p.unknownItems.length ? bullets(p.unknownItems.map((u) => [u.item, `unknown (${u.message})`])) : 'none',
    '### Tools alive (read at run time)',
    counts === null ? bullets([['liveness', `unknown (${tools.error})`]]) : [
      bullets([['live', `${counts.live} of ${counts.total}`], ['dormant', counts.dormant], ['broken', counts.broken], ['unknown', counts.unknown], ['excepted', counts.excepted], ['idle', counts.idle > 0 ? `${counts.idle} (${(tools.idle ?? []).join(', ')})` : 0]]),
      tools.lines.length ? tools.lines.map((l) => `- ${l}`).join('\n') : '- not live: none',
    ].join('\n'),
    '### Audits and findings',
    bullets([['window closes', a.closes], ['with an audit row', a.withAudit], ['with a codex row', a.withCodex], ['with a verifier audit row', a.withVerifier], ['with a finding row', a.withFinding], ['with a correction row', a.withCorrection],
      ['finding verdicts', Object.entries(a.verdicts).map(([k, n]) => `${k} ${n}`).join(', ')]]),
    '### Estimates and memory',
    bullets([['estimates', `${e.withEstimate} of ${e.closes} window closes have a wall estimate (see ## Estimate vs actual)`], ['memory', p.memory]]),
    '### Not-yet-practiced markers',
    m.error ? bullets([['markers', `unknown (${m.error})`]]) : table(['File', 'Not yet practiced', 'In part', 'Guidance', 'Log mode', 'Known defect'], markerRows),
  ].join('\n\n');
}

// The yield with the counts behind it: a percent over a few audited tasks must not read as one over every closed task.
function firstPassText(q) {
  // A saved report from before the counts has the percent only.
  if (q.firstPassClosed === undefined) return percent(q.firstPassYield);
  return `${percent(q.firstPassYield)} (${q.firstPassed} of ${q.firstPassAudited} closed tasks with a round 1 audit; ${q.firstPassClosed - q.firstPassAudited} without one are left out)`;
}

// A saved report from before the scores has no scores key, and one from before their problems has no scoreProblems key.
function scoreText(list, problems = []) {
  if (list === undefined) return 'not computed (report made before the score per task)';
  if (!list.length) return 'No closed tasks.';
  const lines = table(['Item', 'Task', 'Score', 'Confirmed', 'Rounds', 'Escaped'],
    list.map((s) => [s.item, s.task, s.score ?? `n/a (${s.reason})`, s.confirmed ?? 'n/a', s.rounds ?? 'n/a', s.escaped ?? 'n/a']));
  // A blank line before each: right under a table, a line reads as one more of its rows.
  return [lines, ...problems.map((p) => `${p.rows} ledger row(s) of ${p.item} could not be read: its scores may be wrong.`)].join('\n\n');
}

// The cap is a percent; a share equal to it is within it.
function factoryLine({ item, sharePct, cap }) {
  const text = `factory item ${item}: ${sharePct === null ? 'n/a' : `${sharePct.toFixed(1)}%`} of spend`;
  if (cap === null) return text;
  if (!Number.isFinite(cap)) return `${text}, cap n/a, n/a`;
  // The tolerance keeps a share that equals the cap from reading as above it through rounding.
  return `${text}, cap ${cap}%, ${sharePct === null ? 'n/a' : sharePct - cap > 1e-9 ? 'OVER' : 'OK'}`;
}

export function renderWeek(j) {
  const conflicts = (j.titleConflicts ?? []).map((c) => `- title conflict: session ${c.session} is titled for ${c.ambiguous
    ? `item ${c.ambiguous}, a number that more than one item folder carries (ambiguous); the ledger item ${c.ledgerItem} stays`
    : `${c.titleItem}, the ledger says ${c.ledgerItem}; the title wins`}`).join('\n');
  const named = (obj) => Object.entries(obj).map(([name, g]) => ({ name, ...g }));
  const top = (title, rows) => [`${title} (top 5 by cost):`, ...byCost(rows).slice(0, 5).map((r) => `- ${r.name}: ${money(r.cost)} (${share(r.cost, j.totals.cost)})`)].join('\n');
  const groupTable = (label, obj) => table([label, 'Responses', 'Tokens', 'Cost'], byCost(named(obj)).map((r) => [r.name, r.responses, r.tokens.total, money(r.cost)]));
  const codexTable = (label, obj) => table([label, 'Input', 'Cached input', 'Output', 'Reasoning', 'Total'], Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, c]) => [name, c.input_tokens, c.cached_input_tokens, c.output_tokens, c.reasoning_output_tokens, c.total]));
  const accounts = byCost(named(j.byAccount));
  const auditRows = accounts.flatMap((a) => Object.entries(a.audits).flatMap(([role, models]) => byCost(named(models)).map((m) => [a.name, role, m.name, m.responses, money(m.cost)])));
  const q = j.quality;
  const sections = [
    ['Totals', bullets([['responses', j.totals.responses], ['tokens', tokenText(j.totals.tokens)], ['cost', money(j.totals.cost)], ['active time', duration(j.totals.activeMs)]])],
    ['Where the cost went', [top('Items', named(j.byItem)), top('Sessions', j.sessions.map((s) => ({ ...s, name: s.id }))), top('Roles', named(j.byRole))].join('\n\n')],
    ['By item', table(['Item', 'Sessions', 'Responses', 'Tokens', 'Cost', 'Closed tasks', 'Owner messages', 'Codex tokens'],
      byCost(named(j.byItem)).map((i) => [i.name, i.sessions, i.responses, i.tokens.total, money(i.cost), i.quality.closedTasks, i.owner.ownerMessages, i.codex.total]))],
    ['By session', table(['Session', 'Title', 'Item', 'Account', 'Attribution', 'Responses', 'Tokens', 'Cost', 'Active', 'Owner messages'],
      byCost(j.sessions.map((s) => ({ ...s, name: s.id }))).map((s) => [s.id, s.title, s.item, s.account, s.attribution, s.responses, s.tokens.total, money(s.cost), duration(s.activeMs), s.owner.ownerMessages]))],
    ['By role', groupTable('Role', j.byRole)],
    ['By model', groupTable('Model', j.byModel)],
    ['By account', [
      table(['Account', 'Sessions', 'Responses', 'Tokens', 'Cost'], accounts.map((a) => [a.name, a.sessions, a.responses, a.tokens.total, money(a.cost)])),
      table(['Account', 'Model', 'Responses', 'Tokens', 'Cost'], accounts.flatMap((a) => byCost(named(a.byModel)).map((m) => [a.name, m.name, m.responses, m.tokens.total, money(m.cost)]))),
      auditRows.length ? table(['Account', 'Role', 'Model', 'Responses', 'Cost'], auditRows) : '(none)',
    ].join('\n\n')],
    ['Codex', [bullets([['total tokens', j.codex.totals.total], ['cost', 'n/a (tokens only)']]), codexTable('Home', j.codex.byHome), codexTable('Item', j.codex.byItem), codexTable('Model', j.codex.byModel)].join('\n\n')],
    ['Quality', [bullets([['closed tasks', q.closedTasks], ['backfilled closes (not counted)', q.backfilledCloses], ['audit reported', q.reported], ['audit unique', q.unique], ['audit confirmed', q.confirmed], ['audit refuted', q.refuted], ['audit unproven', q.unproven],
      ['corrections', q.corrections], ['escaped', q.escaped], ['tdd red', q.tddRed], ['first pass yield', firstPassText(q)], ['ledger problems', q.ledgerProblems]]), '### Score per task', scoreText(j.scores, j.scoreProblems)].join('\n\n')],
    // A saved report from before this section has no estimates key.
    ['Estimate vs actual', j.estimates === undefined ? 'not computed (report made before the Estimate section)' : j.estimates.tasks.length === 0 ? 'No closed tasks.' : [
      table(['Item', 'Task', 'Type', 'Estimate wall', 'Actual wall', 'Error'], j.estimates.tasks.map((t) => [t.item, t.task, t.type ?? 'n/a',
        t.estimateWallMs === null ? 'no estimate' : `${minutes(t.estimateWallMs)}${t.backfilled ? ' (backfilled)' : ''}`,
        t.actualWallMs === null ? 'n/a' : minutes(t.actualWallMs), t.errorPct === null ? 'n/a' : `${t.errorPct}%`])),
      j.estimates.byType.length ? table(['Type', 'Median absolute error', 'Tasks'], j.estimates.byType.map((x) => [x.type, `${x.medianAbsErrorPct}%`, x.tasks])) : 'No calibration data.',
    ].join('\n\n')],
    // A saved report from before this section has no byTier key.
    ['By tier', j.byTier === undefined ? 'not computed (report made before the By tier section)' : TIERS.every((k) => j.byTier[k].closes === 0) ? 'No closed tasks.'
      : table(['Tier', 'Closes', 'Audit rows', 'Median wall'], TIERS.filter((k) => j.byTier[k].closes > 0).map((k) => [k, j.byTier[k].closes, j.byTier[k].auditRows, j.byTier[k].medianWallMs === null ? 'n/a' : minutes(j.byTier[k].medianWallMs)]))],
    ['Normalized', bullets(Object.entries(NORMALIZED).map(([k, f]) => [words(k), f(j.normalized[k])]))],
    ['Practice', practiceSection(j.practice)],
    ['Owner interactions', bullets([['owner messages', j.owner.ownerMessages], ['interrupts', j.owner.interrupts], ['questions asked', j.owner.questionsAsked], ['avoidable', 'unknown (not marked)'], ['supervision time', 'unknown']])],
    ...(j.periods ? [['Before / after split', splitTable(j.periods)]] : []),
    ['Delta vs previous week', j.delta?.previous ? deltaTable(j.delta) : [gapLines(j.delta ?? {}).join('\n'), 'no previous week'].filter(Boolean).join('\n\n')],
    ['Notes', conflicts ? [j.notes, conflicts].filter(Boolean).join('\n\n') : j.notes ?? '(none)'],
    ['Sources', bullets([
      ['claude transcripts', `read ${j.sources.claude.read}, skipped ${j.sources.claude.skipped}`],
      ['codex rollouts', `read ${j.sources.codex.read}, skipped ${j.sources.codex.skipped}`],
      ['unreadable lines', j.sources.unreadable],
      ['missing homes', j.sources.missing.length ? j.sources.missing.join(', ') : 'none'],
      ['command', j.sources.command === null ? 'n/a' : `\`${j.sources.command}\``],
    ])],
  ];
  // A saved report from before the factory share has no factory key.
  const factory = j.factory ? `${factoryLine(j.factory)}${j.factory.cause ? ` (${j.factory.cause})` : ''}\n\n` : '';
  return `# Weekly factory report ${j.from} -> ${j.to}\n\n${factory}${sections.map(([title, body]) => `## ${title}\n\n${body}`).join('\n\n')}\n`;
}

const VALUE = { '--from': 'from', '--to': 'to', '--split': 'split', '--out': 'out', '--root': 'root', '--claude-home': 'claudeHomes', '--codex-home': 'codexHomes', '--config': 'configPath', '--notes': 'notes' };

// null on an unknown option, a missing value (absent or itself an option) or a stray argument.
function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const key = Object.hasOwn(VALUE, argv[i]) ? VALUE[argv[i]] : null;
    const v = argv[i + 1];
    if (!key || v === undefined || v.startsWith('--')) return null;
    i++;
    if (key === 'claudeHomes' || key === 'codexHomes') (o[key] ??= []).push(v); else o[key] = v;
  }
  return o;
}

// A date needs an explicit offset: without one the same text means different instants on different machines.
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
function isoMs(s) {
  const m = ISO.exec(s);
  if (!m) return NaN;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const back = new Date(Date.UTC(y, mo - 1, d, h, mi));
  // Date.parse rolls an impossible date over (Feb 30 becomes Mar 2); the parts must survive a round trip.
  const same = back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d && back.getUTCHours() === h && back.getUTCMinutes() === mi;
  return same ? Date.parse(s) : NaN;
}

export async function main(argv, { now = new Date(), wrote } = {}) {
  const usage = () => { console.error(WEEK_USAGE); return 1; };
  const a = parseArgs(argv);
  const root = a?.root ?? process.env.KAIZEN_ITEMS_ROOT;
  if (!a?.out || !root) return usage();
  try {
    const config = loadConfig(a.configPath);
    // Checked before the out folder is made, so a bad span leaves nothing behind.
    usageGapsOf(config);
    const to = a.to ? isoMs(a.to) : Date.parse(weekWindow(now, config).to);
    const from = a.from ? isoMs(a.from) : to - 7 * DAY_MS;
    const split = a.split ? isoMs(a.split) : null;
    if (!(from < to) || (a.split && !(split > from && split < to))) return usage();
    const notes = a.notes ? fs.readFileSync(a.notes, 'utf8') : null;
    fs.mkdirSync(a.out, { recursive: true });
    const j = await buildWeek({ from, to, split, root, claudeHome: a.claudeHomes, codexHomes: a.codexHomes, configPath: a.configPath, out: a.out, now });
    j.notes = notes;
    j.sources.command = ['node tools/metrics/metrics.mjs week', ...argv.map((x) => (/[\s"]/.test(x) ? JSON.stringify(x) : x))].join(' ');
    const date = reportDate(to, config);
    const files = ['md', 'json'].map((ext) => path.join(a.out, `WEEKLY-REPORT-${date}.${ext}`));
    fs.writeFileSync(files[0], renderWeek(j));
    fs.writeFileSync(files[1], `${JSON.stringify(j, null, 2)}\n`);
    for (const f of files) console.log(`wrote ${f}`);
    wrote?.({ from, to, date, file: files[0] });
    return 0;
  } catch (e) { console.error(e.message); return 1; }
}
