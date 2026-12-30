// Estimate a plan from history: median and p80 per task type. Usage: node metrics.mjs estimate <plan.md|tasks.json>.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { plain } from '../../hooks/lib/board-rows.mjs';
import { readHistory } from './history.mjs';
import { TYPES, errorPct, record } from './ledger.mjs';
import { estimateRows } from '../plan-lint/gate.mjs';
import { planOf, scan } from '../plan-lint/plan-lint.mjs';

const MIN_SAMPLE = 5;
const FIELDS = ['activeMs', 'wallMs', 'tokens', 'costUsd'];

// Nearest rank: the value at index ceil(p * count) - 1 of the sorted values; null for no values.
export const percentile = (values, p) => (values.length ? [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1] : null);
const stats = (rows, field) => {
  // A missing measure (null) must not pull a statistic down.
  const v = rows.map((r) => r[field]).filter((x) => x !== null);
  return { median: percentile(v, 0.5), p80: percentile(v, 0.8) };
};
const sumOf = (parts, key) => {
  const v = parts.map((p) => p[key]).filter((x) => x !== null);
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
};

export function estimateTasks(tasks, history) {
  const out = tasks.map(({ task, type }) => {
    const own = history.filter((r) => r.type === type);
    const basis = own.length >= MIN_SAMPLE ? 'type' : history.length ? 'all' : 'none';
    const samples = basis === 'type' ? own : history;
    return { task, type, n: own.length, basis, ...Object.fromEntries(FIELDS.map((f) => [f, stats(samples, f)])) };
  });
  const total = Object.fromEntries(FIELDS.map((f) => [f, { median: sumOf(out.map((t) => t[f]), 'median'), p80: sumOf(out.map((t) => t[f]), 'p80') }]));
  return { tasks: out, total };
}

export async function buildEstimate(tasks, opts) {
  return estimateTasks(tasks, (await readHistory(opts)).rows);
}

// Tasks from a JSON array [{task, type}] or from the first markdown table with Task and Type columns.
// Rows without a known type are reported in `skipped`.
export function loadTasks(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let raw;
  if (file.toLowerCase().endsWith('.json')) {
    raw = JSON.parse(text);
    if (!Array.isArray(raw)) throw new Error('tasks.json must be an array of {task, type}');
    raw = raw.map((r) => ({ task: String(r?.task ?? ''), type: r?.type }));
  } else {
    // A pipe escaped as \| stays inside its cell.
    const cells = (l) => l.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
    // Lines inside a fenced block (and the fence lines) are examples, never the plan table.
    let fence = null;
    const lines = text.split(/\r?\n/).map((l) => {
      const m = /^\s*(```|~~~)/.exec(l);
      if (fence) { if (m?.[1] === fence) fence = null; return ''; }
      if (m) { fence = m[1]; return ''; }
      return l;
    });
    const isRow = (l) => l.trim().startsWith('|');
    const isSeparator = (l) => isRow(l) && cells(l).every((c) => /^[-: ]+$/.test(c));
    const h = lines.findIndex((l, i) => isRow(l) && ['task', 'type'].every((c) => cells(l).some((x) => x.toLowerCase() === c)) && isSeparator(lines[i + 1] ?? ''));
    raw = [];
    if (h >= 0) {
      const head = cells(lines[h]).map((x) => x.toLowerCase());
      for (const l of lines.slice(h + 2)) {
        if (!isRow(l)) break;
        const c = cells(l);
        raw.push({ task: (c[head.indexOf('task')] ?? '').split(/\s+/)[0], type: c[head.indexOf('type')] });
      }
    }
  }
  const known = (r) => r.task !== '' && TYPES.includes(r.type);
  const tasks = raw.filter(known);
  return { tasks, skipped: raw.filter((r) => !known(r)).map((r) => r.task) };
}

// Every live row of the task table of a plan as one task of the type given: a plan has no Type column.
export function typedTasks(file, type) {
  return planOf(scan(fs.readFileSync(file, 'utf8'))).rows.filter((r) => !r.dropped).map((r) => ({ task: plain(r.id), type }));
}

export const dur = (ms) => `${Math.round(ms / 60000)}m`;
const tok = (n) => String(Math.round(n));
const usd = (n) => `$${n.toFixed(2)}`;
const FMT = { activeMs: dur, wallMs: dur, tokens: tok, costUsd: usd };
const range = (f, { median, p80 }) => (median === null ? 'n/a' : `${FMT[f](median)}-${FMT[f](p80)}`);
const summary = (t) => `active ${range('activeMs', t.activeMs)}, wall ${range('wallMs', t.wallMs)}, ${range('tokens', t.tokens)} tokens, ${range('costUsd', t.costUsd)}`;
const basisText = (t) => (t.basis === 'type' ? 'type' : t.basis === 'all' ? `low data (n=${t.n}), all types used` : 'no history');

export function formatEstimate({ tasks, total }, { header = false } = {}) {
  if (header) return `Estimate: ${summary(total)} (n=${Math.min(...tasks.map((t) => t.n))})`;
  const line = (cells) => `| ${cells.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`;
  return [
    line(['Task', 'Type', 'n', 'Basis', 'Active', 'Wall', 'Tokens', 'Cost']),
    line(Array(8).fill('---')),
    ...tasks.map((t) => line([t.task, t.type, t.n, basisText(t), ...FIELDS.map((f) => range(f, t[f]))])),
    '',
    `Total: ${summary(total)}`,
  ].join('\n');
}

// Calibration compares estimates with real closes only: a backfilled close has no estimate to test.
export const calibrationRows = (rows) => rows.filter((r) => !r.backfilled);

export { errorPct };

// Sums the `est <n> min` minutes of the live plan rows into the task row of the item ledger; with `row` only the minutes of
// that row (its name is the first word of the Task cell). `base` and `risk` are stored as given. Any refusal leaves the ledger alone.
export function recordPlanEstimate(file, itemDir, task, type, { row, base, risk } = {}) {
  const refuse = (m) => Object.assign(new Error(String(m).replace(/\s+/g, ' ')), { code: 'REFUSED' });
  // The ledger writer creates the folders it needs, so a mistyped item folder would become a new one.
  let found = false;
  try { found = fs.statSync(itemDir).isDirectory(); } catch { /* not there */ }
  if (!found) throw refuse(`no item folder: ${itemDir}`);
  let rows = estimateRows(fs.readFileSync(file, 'utf8'));
  if (row !== undefined) {
    rows = rows.filter((r) => r.name.split(/\s+/)[0] === row);
    if (!rows.length) throw refuse(`${row}: no such live row in the plan`);
    if (rows.length > 1) throw refuse(`${row}: more than one live row (lines ${rows.map((r) => r.line).join(', ')})`);
  }
  const bad = rows.filter((r) => r.minutes === null);
  if (bad.length) throw refuse(`${bad.map((r) => `${r.name} (line ${r.line})`).join(', ')}: no est <n> min`);
  if (!rows.length) throw refuse('no live Tasks or Final review rows in the plan');
  const sum = rows.reduce((a, r) => a + r.minutes, 0);
  record(itemDir, 'task', { task, type, estimate: { activeMs: null, wallMs: sum * 60000, tokens: null, costUsd: null }, ...(base === undefined ? {} : { base }), ...(risk === undefined ? {} : { risk }) });
  return `recorded task ${task}: ${type}, estimate ${sum} min wall (${row === undefined ? `${rows.length} rows` : `row ${row}`})`;
}

// The approval of a plan, recorded after its row with the words of the owner: exit code 0, or 1 with the refusal and how to
// record it alone, as the row stays. approval: the approve-work module, which keeps its own refusals. The list names the plan
// by its absolute path, so it is found from any folder.
export async function recordPlanApproval(approval, file, { repo = process.cwd(), wsl, quote, mode }) {
  const plan = path.resolve(file).replaceAll('\\', '/');
  try {
    approval.add({ repo, wsl, plan, quote, mode });
    return 0;
  } catch (e) {
    const { approvalCommand } = await import('../compliance/close-steps.mjs');
    const command = approvalCommand(fileURLToPath(new URL('../approve-work/approve-work.mjs', import.meta.url)), plan, wsl);
    console.error(`approve-work: ${e.message}`);
    const again = command && mode ? `${command} --mode ${mode}` : command; // a mode is one of the known words
    console.error(`the task row is recorded and the approval is not: record it with ${again ?? 'the add command of approve-work'}`);
    return 1;
  }
}
