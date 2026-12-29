// Closed tasks across item folders: one row per task with a `close` ledger row, with its actuals from the
// sessions the ledger lists. Same actuals rule as the item report. Usage: node metrics.mjs history [--json].
import fs from 'node:fs';
import path from 'node:path';
import { readSession, loadConfig } from './session.mjs';
import { readLedger } from './ledger.mjs';
import { taskScores } from './score.mjs';

const ITEM_DIR = /^\d{3} - /;
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
// Only a missing folder is empty: one that cannot be listed would pass for a root without its items.
const subfolders = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && ITEM_DIR.test(e.name)).map((e) => path.join(dir, e.name)); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
};

async function itemRows(dir, { claudeHome, configPath, config }) {
  const { rows, errors } = readLedger(dir);
  // A later tag row for the same agent wins, as in the report.
  const overrides = Object.fromEntries(rows.filter((r) => r.kind === 'tag').map((r) => [r.agent, { task: r.task, round: r.round }]));
  const sessions = [];
  for (const id of new Set(rows.filter((r) => r.kind === 'session').map((r) => r.id))) {
    try { sessions.push(await readSession(id, { claudeHome, configPath, overrides })); } catch { /* a missing session is skipped */ }
  }
  const agents = sessions.flatMap((s) => s.agents);
  const durations = sessions.flatMap((s) => s.durations);
  const scores = taskScores(rows, config.score);
  // The first close of a task wins; each extra close row is a ledger problem, not another history row.
  const closes = rows.filter((r, i) => r.kind === 'close' && rows.findIndex((x) => x.kind === 'close' && x.task === r.task) === i);
  const extraCloses = rows.filter((r) => r.kind === 'close').length - closes.length;
  const out = closes.map((close) => {
    const task = close.task;
    const mine = agents.filter((a) => a.task === task);
    // Null when no duration is known, never 0: a missing measure must not pull a median down.
    const known = (field) => {
      const v = durations.filter((d) => d.task === task && d[field] !== null).map((d) => d[field]);
      return v.length ? v.reduce((a, b) => a + b, 0) : null;
    };
    const rounds = new Set([...mine.map((a) => a.round), ...rows.filter((r) => r.kind === 'audit' && r.task === task).map((r) => r.round)].filter((n) => n !== null));
    return {
      item: path.basename(path.resolve(dir)),
      task,
      type: rows.find((r) => r.kind === 'task' && r.task === task)?.type ?? null,
      instructions: close.instructions ?? null,
      activeMs: known('activeMs'),
      wallMs: known('wallMs'),
      tokens: mine.reduce((n, a) => n + Object.values(a.tokens).reduce((x, y) => x + y, 0), 0),
      costUsd: mine.reduce((n, a) => (n === null || a.cost === null ? null : n + a.cost), 0),
      rounds: rounds.size,
      confirmed: scores.find((s) => s.task === task)?.confirmed ?? 0,
      backfilled: close.backfilled === 'yes',
    };
  });
  return { rows: out, problems: errors.length + extraCloses };
}

// The item folders of a root: its `NNN - Name` children, the same under items-resolved, and config.historyDirs.
export function itemDirs(root, config) {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`items root not found: ${root}`);
  return new Set([root, path.join(root, 'items-resolved')].flatMap(subfolders).concat(config.historyDirs ?? []).map((d) => path.resolve(d)));
}

export async function readHistory({ root, claudeHome, configPath } = {}) {
  const config = loadConfig(configPath);
  const dirs = itemDirs(root, config);
  const rows = [];
  let ledgerProblems = 0;
  for (const dir of dirs) {
    const r = await itemRows(dir, { claudeHome, configPath, config });
    rows.push(...r.rows);
    ledgerProblems += r.problems;
  }
  rows.sort((a, b) => natural(a.item, b.item) || natural(a.task, b.task));
  return { rows, ledgerProblems };
}

const COLUMNS = ['item', 'task', 'type', 'instructions', 'activeMs', 'wallMs', 'tokens', 'costUsd', 'rounds', 'confirmed', 'backfilled'];
const show = (k, v) => (v === null ? 'n/a' : k === 'costUsd' ? `$${v.toFixed(2)}` : k === 'backfilled' ? (v ? 'yes' : 'no') : k === 'instructions' ? v.slice(0, 12) : v);
// Cells come from ledger text: a pipe must not split a column.
const cell = (v) => String(v).replace(/\|/g, '\\|');

export function formatHistory({ rows, ledgerProblems }) {
  const line = (cells) => `| ${cells.map(cell).join(' | ')} |`;
  return [line(COLUMNS), line(COLUMNS.map(() => '---')), ...rows.map((r) => line(COLUMNS.map((k) => show(k, r[k])))), '', `ledger problems: ${ledgerProblems}`].join('\n');
}
