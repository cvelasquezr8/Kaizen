// Factory report: one markdown report for the whole factory and for each item (where we are, what was learned, what
// improved, what it cost and saved, what was built and used, deficiencies, errors and fixes, estimate vs actual).
// Every number comes from this script. A human reading goes in the `## Reading` section after the generated block.
// Usage: node factory-report.mjs --root <items-dir> --item <dir> [--item <dir> ...] [--as-of <iso>] [--split <iso>]
//                                [--out <file>] [--config <file>]
//        node factory-report.mjs --verify <file> --root <items-dir> [--config <file>]
// Exit 0 ok, 1 verify or write failed, 2 usage. Read-only except --out.
// --out also saves every input of the block in <file>.snapshot.json; --verify renders from it when it exists.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readHistory } from '../metrics/history.mjs';
import { readLedger, TYPES } from '../metrics/ledger.mjs';
import { loadConfig } from '../metrics/session.mjs';
import { taskScores, firstPassYield } from '../metrics/score.mjs';
import { errorPct } from '../metrics/estimate.mjs';
import { checkItem } from '../compliance/compliance.mjs';
import { cells, findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { taskId } from '../compliance/readme-status.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const OPTIONS = ['--root', '--item', '--as-of', '--split', '--out', '--verify', '--config'];
export const EXIT_CODES = { 0: 'ok', 1: 'verify or write failed', 2: 'usage error' };
const START = '<!-- factory-report:generated:start -->';
const END = '<!-- factory-report:generated:end -->';
const HEAD = '# Factory report\r\n\r\n';
const SUBS = ['Where we are', 'Learned', 'Improved', 'Cost and savings', 'Built and used', 'Deficiencies and patterns', 'Errors and fixes', 'Estimate vs actual'];
const USAGE = 'usage: factory-report.mjs --root <items-dir> --item <dir> [--item <dir> ...] [--as-of <iso>] [--split <iso>] [--out <file>] [--config <file>]\n'
  + '       factory-report.mjs --verify <file> --root <items-dir> [--config <file>]';
const U = 'unknown';
const DAY = 86400000;
const STATES = ['done', 'in progress', 'pending', 'question', 'blocked', 'dropped'];
const NO_USAGE = 'used: unknown (no usage record)';

const usageError = (message, showUsage = true) => Object.assign(new Error(message), { usage: true, showUsage });
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
// -0.00 is printed as 0.00.
const fix = (n, d) => n.toFixed(d).replace(/^-(0(?:\.0+)?)$/, '$1');
const cell = (v) => oneLine(v ?? '').replace(/\|/g, '\\|') || U;
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)];
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

// Strict ISO date or date-time (a time needs Z or an offset); a date alone is UTC midnight. Date.parse alone accepts 2026-02-30.
function isoMs(value, name) {
  const bad = () => usageError(`bad ISO date for ${name}: ${value}`);
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(String(value));
  if (!m) throw bad();
  const probe = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (probe.getUTCMonth() !== +m[2] - 1 || probe.getUTCDate() !== +m[3] || +(m[4] ?? 0) > 23 || +(m[5] ?? 0) > 59 || +(m[6] ?? 0) > 59) throw bad();
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw bad();
  return ms;
}

// ---------- readers ----------
const isDelim = (l) => l.includes('|') && cells(l).every((c) => /^:?-{3,}:?$/.test(c));
// Every table of a markdown text: { head: lowercase names, rows: cells[] }.
function tablesOf(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].includes('|') || !isDelim(lines[i + 1])) continue;
    const rows = [];
    let j = i + 2;
    for (; j < lines.length && lines[j].trim().startsWith('|'); j++) rows.push(cells(lines[j]));
    out.push({ head: cells(lines[i]).map((c) => plain(c).toLowerCase()), rows });
    i = j - 1;
  }
  return out;
}

// The first table with Task, State and Updated columns, the same rule as the compliance tool; null when there is none.
function readBoard(dir) {
  const text = read(path.join(dir, 'STATUS.md'));
  const cols = text === null ? null : findColumns(text, true);
  if (!cols) return null;
  return {
    hasValidator: cols.validator >= 0,
    rows: cols.rows.map((c) => ({ id: taskId(c[cols.task] ?? ''), task: oneLine(c[cols.task] ?? ''), state: plain(c[cols.state] ?? ''), validator: cols.validator >= 0 ? c[cols.validator] ?? '' : null, text: c.join(' ') })),
  };
}

// null when there is neither TODO.md nor LESSONS.md.
function readLessons(dir, kaizenRoot) {
  const todo = read(path.join(dir, 'TODO.md'));
  const lessons = read(path.join(dir, 'LESSONS.md'));
  if (todo === null && lessons === null) return null;
  const routes = [];
  for (const t of lessons === null ? [] : tablesOf(lessons)) {
    const [r, w] = [t.head.indexOf('route'), t.head.indexOf('where')];
    if (r < 0) continue;
    for (const row of t.rows) routes.push({ route: plain(row[r] ?? '').toLowerCase(), where: w < 0 ? '' : plain(row[w] ?? '') });
  }
  const count = (route) => routes.filter((x) => x.route === route).length;
  const routed = count('kaizen') + count('project') + count('dropped');
  // The same line rule as the lessons check of the Kaizen repo (checks/check-lessons.mjs).
  const total = todo === null ? null : todo.split(/\r?\n/).filter((l) => /\bLesson( for [^:]+)?:/.test(l)).length;
  const kaizen = routes.filter((x) => x.route === 'kaizen').map(({ where }) => {
    const ref = /lessons\/[^\s`|]+\.md/.exec(where)?.[0] ?? where;
    const body = ref ? read(path.join(kaizenRoot, ref)) : null;
    return { where, found: body !== null, lines: (body ?? '').split(/\r?\n/).filter((l) => /^\s*-\s*(Probe result|Decision):/.test(l)).map((l) => l.trim()) };
  });
  return { total, kaizen: count('kaizen'), project: count('project'), dropped: count('dropped'), unrouted: total === null ? null : Math.max(0, total - routed), excess: total === null ? 0 : Math.max(0, routed - total), details: kaizen };
}

// Rows of every table with a `What was not met` column whose first cell is X<n> or L<n>.
function readExceptions(dir) {
  const text = read(path.join(dir, 'EXCEPTIONS.md'));
  const out = [];
  for (const t of text === null ? [] : tablesOf(text)) {
    const [k, w, i] = ['task', 'what was not met', 'idea to resolve later'].map((n) => t.head.indexOf(n));
    if (w < 0) continue;
    for (const row of t.rows) if (/^[XL]\d+$/.test(plain(row[0] ?? ''))) out.push({ id: plain(row[0]), task: row[k] ?? '', what: row[w] ?? '', idea: i < 0 ? '' : row[i] ?? '' });
  }
  return out;
}

// Audit report files of a task and the fix lines they hold: the only audit data the report reads.
const FIX_LINE = /CONFIRMED|RESOLVED|Fix:/;
const NOT_FIXED = /\b(?:UN|NOT )(?:RESOLVED|CONFIRMED)\b/;
function readFixes(dir, task) {
  const audits = path.join(dir, 'audits');
  let files = [];
  // Only `<task>-<kind>[-<n>].md`: a longer task id (P1-T7) or a plan file (P1-p2) is another task's file.
  const own = new RegExp(`^${task.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(?:codex|validator|recheck|findings|decision|packet|verifier)(?:-\\d+)?\\.md$`);
  try { files = fs.readdirSync(audits).filter((f) => own.test(f)).sort(natural); } catch { /* no audits folder */ }
  const lines = files.flatMap((f) => (read(path.join(audits, f)) ?? '').split(/\r?\n/).filter((l) => FIX_LINE.test(l) && !NOT_FIXED.test(l))).slice(0, 5);
  return { task, files, lines };
}

// Everything the report renders from for one item, read now. Holds no absolute path.
function loadItem(dir, ctx) {
  const label = path.basename(dir);
  const { rows: all, errors } = readLedger(dir);
  const rows = all.filter((r) => Date.parse(r.time) <= ctx.asOfMs);
  const seen = new Set();
  const closed = [];
  // The first close row of a task decides when it closed; a backfilled close has no measured history and is left out.
  for (const r of rows) {
    if (r.kind !== 'close' || seen.has(r.task)) continue;
    seen.add(r.task);
    if (r.backfilled === 'yes') continue;
    const row = rows.find((x) => x.kind === 'task' && x.task === r.task);
    const h = ctx.history.rows.find((x) => x.item === label && x.task === r.task) ?? null;
    closed.push({ task: r.task, type: row?.type ?? null, estimate: row?.estimate ?? null, h, measured: !!h && h.tokens > 0, side: Date.parse(r.time) < ctx.splitMs ? 'before' : 'after' });
  }
  closed.sort((a, b) => natural(a.task, b.task));
  let gaps;
  try { gaps = { result: ctx.compliance(dir) }; } catch (e) { gaps = { error: oneLine(e.message) }; }
  return {
    label, rows, closed, gaps,
    hasLedger: fs.existsSync(path.join(dir, 'metrics', 'ledger.jsonl')),
    malformed: errors.length,
    fixes: taskScores(rows, ctx.config.score).filter((s) => s.confirmed > 0 || s.escaped > 0).map((s) => readFixes(dir, s.task)),
    board: readBoard(dir),
    lessons: readLessons(dir, ctx.kaizenRoot),
    exceptions: readExceptions(dir),
  };
}

// ---------- numbers ----------
// Pooled stats of the given closed tasks of one or more items: sums and counts, never an average of averages.
// Tasks are keyed by item and id so two items with the same task id never merge.
function sideStats(parts, score) {
  const tasks = parts.flatMap(({ d, tasks: ts }) => ts.map((t) => ({ d, t })));
  if (!tasks.length) return { n: 0 };
  const key = (d, id) => `${d.label}\u0001${id}`;
  const keys = new Set(tasks.map(({ d, t }) => key(d, t.task)));
  const rows = parts.flatMap(({ d }) => d.rows.filter((r) => keys.has(key(d, r.task))).map((r) => ({ ...r, task: key(d, r.task) })));
  const n = tasks.length;
  // Confirmed and corrections per task are averaged over the tasks that were audited: an unaudited task has no value, not a 0.
  const audited = new Set(rows.filter((r) => r.kind === 'audit').map((r) => r.task));
  const mine = rows.filter((r) => audited.has(r.task));
  const measured = tasks.filter(({ t }) => t.measured).map(({ t }) => t.h);
  const active = measured.filter((h) => typeof h.activeMs === 'number');
  const mean = (xs) => (xs.length ? sum(xs) / xs.length : null);
  return {
    n,
    audited: audited.size,
    confirmed: audited.size ? sum(taskScores(mine, score).map((s) => s.confirmed)) / audited.size : null,
    corrections: audited.size ? mine.filter((r) => r.kind === 'correction').length / audited.size : null,
    fpy: firstPassYield(rows),
    cost: measured.length && measured.every((h) => typeof h.costUsd === 'number') ? mean(measured.map((h) => h.costUsd)) : null,
    costN: measured.length,
    tokens: mean(measured.map((h) => h.tokens)),
    active: mean(active.map((h) => h.activeMs)),
    activeN: active.length,
  };
}

const FMT = {
  two: { v: (x) => fix(x, 2), d: (x) => fix(x, 2) },
  whole: { v: (x) => fix(x, 0), d: (x) => fix(x, 0) },
  min: { v: (x) => `${fix(x / 60000, 1)}m`, d: (x) => `${fix(x / 60000, 1)}m` },
  share: { v: (x) => `${fix(x * 100, 1)}%`, d: (x) => fix(x * 100, 1) },
};
// One before | after | delta | % row; a missing side, or a zero before for the %, prints unknown.
function trend(name, b, a, f) {
  const both = b !== null && a !== null;
  return [name, b === null ? U : f.v(b), a === null ? U : f.v(a), both ? f.d(a - b) : U, both && b !== 0 ? `${fix(((a - b) / b) * 100, 1)}%` : U];
}
const known = (v, f) => (v === null || v === undefined ? U : f(v));
const saving = (b, a, n, f) => (b === null || a === null || !n ? U : f((b - a) * n));
const headTrend = ['metric', 'before', 'after', 'delta', '%'];

function sides(parts, ctx) {
  const side = (name) => sideStats(parts.map((d) => ({ d, tasks: d.closed.filter((t) => t.side === name) })), ctx.config.score);
  return { b: side('before'), a: side('after') };
}
const orNull = (s, k) => (s.n ? s[k] ?? null : null);

// ---------- sections ----------
function whereWeAre(parts) {
  const boards = parts.map((d) => d.board).filter(Boolean);
  const lines = [];
  if (!boards.length) lines.push('- board unknown');
  else {
    const rows = boards.flatMap((b) => b.rows);
    const count = (s) => rows.filter((r) => r.state === s).length;
    const other = rows.filter((r) => !STATES.includes(r.state)).length;
    const states = [...STATES.map((s) => [s, count(s)]), ['other', other]].filter(([, n]) => n > 0).map(([s, n]) => `${s} ${n}`);
    const withValidator = boards.filter((b) => b.hasValidator);
    lines.push('- board read at run time', `- states: ${states.join(', ') || U}`, `- done share ${rows.length ? `${fix((count('done') / rows.length) * 100, 1)}%` : U}`);
    lines.push(`- done without validator ${withValidator.length ? sum(withValidator.map((b) => b.rows.filter((r) => r.state === 'done' && !/`[^`]+`/.test(r.validator)).length)) : U}`);
    if (boards.length < parts.length) lines.push(`- boards unknown ${parts.length - boards.length} of ${parts.length}`);
  }
  const ledgers = parts.filter((d) => d.hasLedger);
  lines.push(`- closed tasks in the ledger up to the as-of ${ledgers.length ? sum(ledgers.map((d) => d.closed.length)) : U}`);
  return lines;
}

function learned(parts, scope) {
  const ls = parts.map((d) => d.lessons).filter(Boolean);
  if (!ls.length) return ['- lessons unknown'];
  const t = (k) => sum(ls.map((l) => l[k]));
  const counted = ls.filter((l) => l.total !== null);
  const lines = [`- lessons ${counted.length ? sum(counted.map((l) => l.total)) : U}, kaizen ${t('kaizen')}, project ${t('project')}, dropped ${t('dropped')}, unrouted ${counted.length ? sum(counted.map((l) => l.unrouted)) : U}${t('excess') ? ` (routed rows exceed lessons by ${t('excess')})` : ''}`];
  if (scope === 'item') {
    for (const k of ls[0].details) {
      lines.push(`- kaizen lesson ${k.where || U}`);
      if (!k.found) lines.push(`  - missing lesson file: ${k.where || U}`);
      for (const l of k.lines) lines.push(`  ${l}`);
    }
  }
  return lines;
}

function improved(parts, ctx) {
  const { b, a } = sides(parts, ctx);
  const ledger = parts.some((d) => d.hasLedger);
  return [
    '- before: tasks closed before the split; after: tasks closed from the split to the as-of; backfilled closes are left out',
    '',
    ...table(headTrend, [
      // The two windows differ in length, so counts are shown but never compared.
      ['closed tasks', ...(ledger ? [b.n, a.n] : [U, U]), U, U],
      ['audited tasks', ...(ledger ? [b.audited ?? 0, a.audited ?? 0] : [U, U]), U, U],
      trend('confirmed per task', orNull(b, 'confirmed'), orNull(a, 'confirmed'), FMT.two),
      trend('corrections per task', orNull(b, 'corrections'), orNull(a, 'corrections'), FMT.two),
      trend('first-pass yield', orNull(b, 'fpy'), orNull(a, 'fpy'), FMT.share),
    ]),
  ];
}

// Closed tasks, in total and unmeasured (no tagged agent, so tokens, cost and active time are unknown).
function costSavings(parts, ctx, scope) {
  const { b, a } = sides(parts, ctx);
  const ledgers = parts.filter((d) => d.hasLedger);
  const closed = ledgers.flatMap((d) => d.closed);
  const lines = [
    '- cost, tokens and active time are read at run time from the session transcripts',
    `- unmeasured ${ledgers.length ? `${closed.filter((t) => !t.measured).length} of ${closed.length} closed tasks` : U}`,
    '',
    ...table(headTrend, [
      trend('cost per task', orNull(b, 'cost'), orNull(a, 'cost'), FMT.two),
      trend('tokens per task', orNull(b, 'tokens'), orNull(a, 'tokens'), FMT.whole),
      trend('active per task', orNull(b, 'active'), orNull(a, 'active'), FMT.min),
    ]),
    '',
    `- saving cost ${saving(orNull(b, 'cost'), orNull(a, 'cost'), a.costN, (x) => fix(x, 2))}`,
    `- saving active ${saving(orNull(b, 'active'), orNull(a, 'active'), a.activeN, FMT.min.v)}`,
  ];
  if (scope === 'factory') {
    lines.push('', ...table(['item', 'closed tasks', 'cost per task', 'active per task', 'confirmed per task', 'first-pass yield', 'exceptions', 'compliance gaps'], parts.map((d) => {
      const s = sideStats([{ d, tasks: d.closed }], ctx.config.score);
      return [d.label, d.hasLedger ? s.n : U, known(s.cost, FMT.two.v), known(s.active, FMT.min.v), known(s.confirmed, FMT.two.v), known(s.fpy, FMT.share.v), d.exceptions.length, d.gaps.error ? U : gapGroups(d).total];
    })));
  }
  return lines;
}

const HASH = /(?<![0-9A-Za-z])(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9A-Za-z])/;
// The tools the ledger rows prove were used: the agent of each auditor role, codex-audit and tdd.
function provenTools(rows, roles) {
  const tools = new Set();
  for (const r of rows) {
    if (r.kind === 'tdd') tools.add('tdd');
    else if (r.kind === 'codex') tools.add('codex-audit');
    else if (r.kind === 'audit') tools.add(r.auditor === 'codex' ? 'codex-audit' : roles[r.auditor] ?? null);
  }
  tools.delete(null);
  return [...tools].sort(natural);
}

function builtUsed(parts, ctx, scope) {
  const ledgers = parts.filter((d) => d.hasLedger);
  if (!ledgers.length) return ['- built unknown', '- used unknown'];
  const closed = ledgers.flatMap((d) => d.closed);
  const rows = ledgers.flatMap((d) => d.rows);
  const roles = ctx.config.auditor_roles ?? {};
  const types = [...TYPES.map((ty) => [ty, closed.filter((t) => t.type === ty).length]), [U, closed.filter((t) => !TYPES.includes(t.type)).length]].filter(([, n]) => n > 0);
  const tools = provenTools(rows, roles);
  const built = closed.filter((t) => t.type === 'tool' || t.type === 'guard/hook');
  const lines = [closed.length ? `- created: ${types.map(([ty, n]) => `${ty} ${n}`).join(', ')}` : '- built none', `- hooks (guard/hook) ${closed.filter((t) => t.type === 'guard/hook').length}`];
  if (scope === 'item') {
    const board = ledgers[0].board;
    for (const t of built) {
      const row = board?.rows.find((r) => r.id === t.task);
      lines.push(`- built: ${t.task} | ${row ? row.task : U} | ${row ? HASH.exec(row.text)?.[0] ?? U : U} | ${NO_USAGE}`);
    }
  } else lines.push(`- tools and hooks built ${built.length}`);
  const audits = [...new Set(rows.filter((r) => r.kind === 'audit').map((r) => r.auditor))].sort(natural);
  const tdds = rows.filter((r) => r.kind === 'tdd');
  lines.push(`- used: ${[
    ...(audits.length ? audits.map((a) => `audit ${a} ${rows.filter((r) => r.kind === 'audit' && r.auditor === a).length}`) : ['audit none']),
    `codex runs ${rows.filter((r) => r.kind === 'codex').length}`,
    `tdd ${tdds.length} (red yes ${tdds.filter((r) => r.red === 'yes').length})`,
    `corrections ${rows.filter((r) => r.kind === 'correction').length}`,
  ].join(', ')}`);
  lines.push(`- tools used: ${tools.join(', ') || 'none recorded'}`, `- other tools and hooks: ${NO_USAGE}`);
  return lines;
}

// Compliance gaps grouped by check: { total, groups: [{ check, count, ids, recurring }] }.
function gapGroups(...ds) {
  const by = new Map();
  for (const d of ds) {
    if (d.gaps.error) continue;
    const { tasks, item } = d.gaps.result;
    const add = (check, id) => { const g = by.get(check) ?? { check, count: 0, ids: new Set() }; g.count++; g.ids.add(id); by.set(check, g); };
    for (const t of tasks) for (const g of t.gaps) add(g.check, ds.length > 1 ? `${t.id} (${d.label})` : t.id);
    for (const g of item) add(g.check, 'item');
  }
  const groups = [...by.values()].sort((x, y) => natural(x.check, y.check)).map((g) => ({ ...g, ids: [...g.ids].sort(natural), recurring: [...g.ids].filter((i) => i !== 'item').length >= 2 }));
  return { total: sum(groups.map((g) => g.count)), groups };
}

function deficiencies(parts) {
  const lines = [];
  const ok = parts.filter((d) => !d.gaps.error);
  for (const d of parts) if (d.gaps.error) lines.push(`- compliance unknown: ${d.gaps.error}${parts.length > 1 ? ` (${d.label})` : ''}`);
  if (ok.length) {
    const { total, groups } = gapGroups(...ok);
    lines.push(`- compliance gaps ${total}`);
    for (const g of groups) lines.push(`  - ${g.check} ${g.count}: ${g.ids.join(', ')}${g.recurring ? ' (recurring)' : ''}`);
    lines.push('- memory not checked');
  }
  const ledgers = parts.filter((d) => d.hasLedger);
  if (!ledgers.length) return [...lines, '- escaped unknown', '- malformed ledger lines unknown'];
  const escaped = ledgers.flatMap((d) => d.rows.filter((r) => r.kind === 'escaped').map((r) => `${parts.length > 1 ? `${d.label} ` : ''}${r.task}: ${oneLine(r.note)}`));
  lines.push(escaped.length ? `- escaped ${escaped.length}` : '- escaped none', ...escaped.map((e) => `  - ${e}`));
  lines.push(`- malformed ledger lines ${sum(ledgers.map((d) => d.malformed))}`);
  return lines;
}

function taskFix(d, s) {
  const { files, lines: fixes } = d.fixes.find((f) => f.task === s.task);
  const recheck = d.rows.findLast((r) => r.kind === 'audit' && r.task === s.task && r.auditor === 'recheck');
  const corrections = d.rows.filter((r) => r.kind === 'correction' && r.task === s.task).length;
  const escaped = s.escaped ? ` | escaped ${s.escaped}` : '';
  return [
    `- ${s.task} | confirmed ${s.confirmed} | corrections ${corrections} | ${recheck ? `recheck ${recheck.reported}/${recheck.confirmed}` : 'no recheck'} | ${d.board?.rows.find((r) => r.id === s.task)?.state || U} | ${files.map((f) => `audits/${f}`).join(', ') || U}${escaped}`,
    ...(fixes.length ? fixes : ['fix unknown']).map((f) => `  - ${f}`),
  ];
}

function errorsFixes(parts, scope) {
  const lines = [];
  if (scope === 'item') {
    const ex = parts[0].exceptions;
    lines.push(...(ex.length ? ex.map((e) => `- ${e.id} | ${cell(e.task)} | ${cell(e.what)} | ${cell(e.idea)}`) : ['- exceptions none recorded']));
  } else lines.push(`- exceptions and limits recorded ${sum(parts.map((d) => d.exceptions.length))}`);
  const ledgers = parts.filter((d) => d.hasLedger);
  if (!ledgers.length) return [...lines, '- confirmed total unknown, corrections total unknown', '- tasks with confirmed findings unknown'];
  const withFindings = ledgers.flatMap((d) => d.scores.filter((s) => s.confirmed > 0).map((s) => ({ d, s })));
  const fixed = withFindings.filter(({ d, s }) => d.rows.some((r) => r.kind === 'correction' && r.task === s.task)).length;
  lines.push(`- confirmed total ${sum(ledgers.flatMap((d) => d.scores).map((s) => s.confirmed))}, corrections total ${sum(ledgers.map((d) => d.rows.filter((r) => r.kind === 'correction').length))}`);
  lines.push(`- ${fixed} of ${withFindings.length} tasks with confirmed findings had a correction round`);
  if (scope === 'item') for (const s of ledgers[0].scores.filter((x) => x.confirmed > 0 || x.escaped > 0)) lines.push(...taskFix(ledgers[0], s));
  return lines;
}

function estimateActual(parts, scope) {
  const ledgers = parts.filter((d) => d.hasLedger);
  if (!ledgers.length) return ['- closed tasks unknown'];
  const pairs = ledgers.flatMap((d) => d.closed.map((t) => ({ d, t, est: t.estimate?.activeMs ?? null, act: t.measured && typeof t.h.activeMs === 'number' ? t.h.activeMs : null })));
  if (scope === 'factory') {
    const both = pairs.filter((p) => p.est !== null && p.act !== null);
    const e = sum(both.map((p) => p.est));
    const a = sum(both.map((p) => p.act));
    return [`- tasks compared ${both.length}`, ...(both.length ? [`- estimate active ms ${e}, actual active ms ${a}, error ${known(errorPct(e, a), (x) => `${x}%`)}`] : ['- error unknown'])];
  }
  if (!pairs.length) return ['- closed tasks none'];
  return table(['task', 'type', 'estimate active ms', 'actual active ms', 'error %', 'confirmed', 'rounds', 'tokens', 'cost'], pairs.map(({ d, t, est, act }) => {
    const s = d.scores.find((x) => x.task === t.task);
    return [t.task, t.type, known(est, String), known(act, String), est !== null && act !== null ? known(errorPct(est, act), (x) => `${x}%`) : U, known(s?.confirmed, String), known(s?.rounds, String), t.measured ? t.h.tokens : U, t.measured ? known(t.h.costUsd, (x) => fix(x, 2)) : U];
  }));
}

function render(title, parts, ctx, scope) {
  const bodies = [whereWeAre(parts), learned(parts, scope), improved(parts, ctx), costSavings(parts, ctx, scope), builtUsed(parts, ctx, scope), deficiencies(parts), errorsFixes(parts, scope), estimateActual(parts, scope)];
  return [`## ${title}`, '', ...SUBS.flatMap((s, i) => [`### ${s}`, '', ...bodies[i], ''])];
}

// ---------- public ----------
// Reads every input of the report now and returns it as plain data (what a JSON file round trip gives), so the block is
// always rendered from data that can be saved and read back unchanged.
export async function collectSnapshot({ root, items, asOf, split, configPath, claudeHome, kaizenRoot, history, compliance, now = Date.now } = {}) {
  if (!root) throw usageError('missing --root');
  if (!items?.length) throw usageError('missing --item');
  const nowMs = now();
  const asOfMs = asOf === undefined ? nowMs : isoMs(asOf, '--as-of');
  // Rows written after the as-of would change a rerun, so the report never describes the future.
  if (asOfMs > nowMs) throw usageError('--as-of is in the future');
  const splitMs = split === undefined ? asOfMs - 7 * DAY : isoMs(split, '--split');
  if (splitMs >= asOfMs) throw usageError('--split must be before --as-of');
  const dirs = items.map((i) => {
    const dir = path.resolve(root, i);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw usageError(`item not found: ${dir}`, false);
    return dir;
  });
  const names = dirs.map((d) => path.basename(d));
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw usageError(`duplicate item name: ${dup}`);
  let config;
  try { config = loadConfig(configPath); } catch (e) { throw usageError(`cannot read config: ${oneLine(e.message)}`); }
  const kRoot = kaizenRoot ?? process.env.KAIZEN_ROOT ?? path.resolve(here, '..', '..');
  const ctx = {
    asOfMs, splitMs, config, kaizenRoot: kRoot,
    history: history ?? await readHistory({ root: path.resolve(root), claudeHome, configPath }),
    compliance: compliance ?? ((dir) => checkItem(dir, { memory: null, kaizenRoot: kRoot })),
  };
  return JSON.parse(JSON.stringify({
    asOf: new Date(asOfMs).toISOString(),
    split: new Date(splitMs).toISOString(),
    items,
    config: { score: config.score, auditor_roles: config.auditor_roles },
    parts: dirs.map((d) => loadItem(d, ctx)),
  }));
}

// Returns the generated block from a snapshot: the start marker, the as-of line, the Factory section, one section per item, the end marker.
export function renderSnapshot(snap) {
  const ctx = { config: snap.config };
  const data = snap.parts.map((d) => ({ ...d, scores: taskScores(d.rows, snap.config.score) }));
  return [
    START,
    `as-of: ${snap.asOf} | split: ${snap.split} | items: ${JSON.stringify(snap.items)}`,
    '',
    'Every number below is computed by this script. Ledger counts use rows with a time up to the as-of; tokens, cost, active time, the board and compliance are read when the report is generated, and --out saves them in <file>.snapshot.json for --verify.',
    '',
    ...render('Factory', data, ctx, 'factory'),
    ...data.flatMap((d) => render(d.label, [d], ctx, 'item')),
    END,
    '',
  ].join('\n');
}

export async function buildFactoryReport(opts = {}) {
  return renderSnapshot(await collectSnapshot(opts));
}

// The `## Reading` section after the end marker (or anywhere when the file has no marker), to the end of the file; null when absent.
function readingOf(text) {
  const at = text.indexOf(END);
  const tail = at < 0 ? text : text.slice(at + END.length);
  const m = /^## Reading[ \t]*\r?$/m.exec(tail);
  return m ? tail.slice(m.index) : null;
}

// Backs the old report and snapshot up to <file>.prev and <file>.snapshot.json.prev, writes both through temp files, renames
// the snapshot over the old one first, then the report. A write that fails before the renames leaves both old files as they were.
function writeReport(file, block, snapshot, fsx) {
  const existing = fsx.existsSync(file) ? fsx.readFileSync(file, 'utf8') : null;
  const head = existing !== null && existing.includes(START) ? existing.slice(0, existing.indexOf(START)) : HEAD;
  const gen = block.replace(/\r?\n/g, '\r\n');
  // A report written by this tool keeps every byte after its end marker; an older file keeps only its Reading section.
  const at = existing === null ? -1 : existing.indexOf(END);
  const reading = existing === null || at >= 0 ? null : readingOf(existing);
  const text = at >= 0 ? head + gen.replace(/\r\n$/, '') + existing.slice(at + END.length) : head + gen + (reading ? `\r\n${reading}` : '');
  const snapFile = `${file}.snapshot.json`;
  if (existing !== null) fsx.copyFileSync(file, `${file}.prev`);
  const hadSnap = fsx.existsSync(snapFile);
  // The snapshot .prev is always the pair of the report .prev: with no old snapshot, an older .prev is stale.
  if (hadSnap) fsx.copyFileSync(snapFile, `${snapFile}.prev`); else fsx.rmSync(`${snapFile}.prev`, { force: true });
  const [snapTmp, tmp] = [`${snapFile}.tmp`, `${file}.tmp`];
  let snapRenamed = false;
  try {
    fsx.writeFileSync(snapTmp, snapshot);
    fsx.writeFileSync(tmp, text);
    fsx.renameSync(snapTmp, snapFile);
    snapRenamed = true;
    fsx.renameSync(tmp, file);
  } catch (e) {
    for (const f of [snapTmp, tmp]) try { fsx.rmSync(f, { force: true }); } catch { /* best effort */ }
    // The report rename failed after the snapshot rename: put the old snapshot back, or remove the new one on a first creation.
    if (snapRenamed) try { if (hadSnap) fsx.copyFileSync(`${snapFile}.prev`, snapFile); else fsx.rmSync(snapFile, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}

async function verify(o, deps, log) {
  const fsx = deps.fs ?? fs;
  let file;
  try { file = fsx.readFileSync(o.verify, 'utf8'); } catch (e) { throw usageError(`cannot read ${o.verify}: ${oneLine(e.message)}`, false); }
  const fail = (m) => { log(`VERIFY FAIL ${m}`); return 1; };
  const [from, to] = [file.indexOf(START), file.indexOf(END)];
  if (from < 0 || to < from) return fail('no generated block');
  const norm = (s) => s.replace(/\r\n/g, '\n').trim();
  const recorded = norm(file.slice(from, to + END.length));
  const header = /^as-of: (\S+) \| split: (\S+) \| items: (.+)$/m.exec(recorded);
  let items;
  try { items = JSON.parse(header?.[3]); } catch { items = null; }
  if (!header || !Array.isArray(items)) return fail('no as-of line');
  const snapFile = `${o.verify}.snapshot.json`;
  let snap = null;
  if (fsx.existsSync(snapFile)) {
    try {
      snap = JSON.parse(fsx.readFileSync(snapFile, 'utf8'));
      if (snap === null || typeof snap !== 'object' || Array.isArray(snap)) throw new Error('not a snapshot object');
    } catch (e) { return fail(`bad snapshot: ${oneLine(e.message)}`); }
    if (snap.asOf !== header[1] || snap.split !== header[2] || JSON.stringify(snap.items) !== JSON.stringify(items)) return fail('snapshot does not match the report');
  }
  let fresh;
  try { fresh = norm(snap ? renderSnapshot(snap) : await buildFactoryReport({ ...deps.build, root: o.root, items, asOf: header[1], split: header[2], configPath: o.config })); } catch (e) { if (!snap) throw e; return fail(`bad snapshot: ${oneLine(e.message)}`); }
  if (fresh !== recorded) return fail('generated block differs');
  // Exact membership: a typed 202 is not found inside 2026. The as-of line is left out (its date digits are not report numbers).
  const numbers = (text) => [...text.matchAll(/\d+(?:[.,]\d+)*%?/g)].map((m) => m[0]);
  const fromScript = new Set(numbers(recorded.replace(/^as-of: .*$/m, '')));
  for (const token of numbers(file.slice(to + END.length))) if (!fromScript.has(token)) return fail(`number not from script: ${token}`);
  log(`VERIFY OK ${o.verify} (${snap ? 'snapshot' : 'live'})`);
  return 0;
}

function parse(argv, env) {
  const o = { items: [] };
  const value = (i) => { if (i >= argv.length || argv[i].startsWith('--')) throw usageError(`${argv[i - 1]} needs a value`); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') o.root = value(++i);
    else if (a === '--item') o.items.push(value(++i));
    else if (a === '--as-of') o.asOf = value(++i);
    else if (a === '--split') o.split = value(++i);
    else if (a === '--out') o.out = value(++i);
    else if (a === '--verify') o.verify = value(++i);
    else if (a === '--config') o.config = value(++i);
    else if (a.startsWith('--')) throw usageError(`unknown option: ${a}`);
    else throw usageError(`unexpected argument: ${a}`);
  }
  o.root ??= env.KAIZEN_ITEMS_ROOT;
  if (!o.root) throw usageError('missing --root and KAIZEN_ITEMS_ROOT is not set');
  if (o.verify && (o.items.length || o.asOf || o.split || o.out)) throw usageError('--verify takes only --root and --config');
  if (!o.verify && !o.items.length) throw usageError('missing --item');
  return o;
}

// deps (tests): log, error, env, fs (the writer's file system), history, compliance, kaizenRoot.
export async function main(argv, deps = {}) {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  try {
    const o = parse(argv, deps.env ?? process.env);
    deps.build = { history: deps.history, compliance: deps.compliance, kaizenRoot: deps.kaizenRoot, now: deps.now };
    if (o.verify) return await verify(o, deps, log);
    const snap = await collectSnapshot({ ...deps.build, root: o.root, items: o.items, asOf: o.asOf, split: o.split, configPath: o.config });
    const block = renderSnapshot(snap);
    if (!o.out) { log(block.trimEnd()); return 0; }
    try { writeReport(o.out, block, JSON.stringify(snap, null, 2).replace(/\n/g, '\r\n'), deps.fs ?? fs); } catch (e) {
      error(`factory-report: write failed: ${oneLine(e.message)}`);
      return 1;
    }
    log(`wrote ${o.out}`);
    return 0;
  } catch (e) {
    error(`factory-report: ${oneLine(e.message)}`);
    if (e.usage && e.showUsage) error(USAGE);
    return e.usage ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
