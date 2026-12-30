import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHistory } from './history.mjs';
import { record } from './ledger.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));
const defaultConfig = fileURLToPath(new URL('./config.json', import.meta.url));
// The ledger derives the instruction hash from the real install; a missing guard home keeps these tests independent of it.
process.env.KAIZEN_GUARD_HOME = path.join(os.tmpdir(), `kaizen-history-no-guard-home-${process.pid}`);

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const folder = (...parts) => {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
// Records a task row and a close row; `closed` false leaves the task open.
function addTask(item, task, type, { closed = true, backfilled } = {}) {
  const extra = backfilled ? { backfilled } : {};
  if (type) record(item, 'task', { task, type, ...extra });
  if (closed) record(item, 'close', { task, ...extra });
}
function cli(t, args, env = {}) {
  const home = folder(scratch(t), 'claude');
  const { KAIZEN_ITEMS_ROOT, ...rest } = process.env;
  return spawnSync(process.execPath, [metrics, 'history', ...args, '--claude-home', home], { encoding: 'utf8', env: { ...rest, ...env } });
}

test('history: one row per closed task across open and resolved folders, bad lines counted', (t) => {
  const root = scratch(t);
  const a = folder(root, '100 - A');
  addTask(a, 'T1', 'tool');
  addTask(a, 'T2', 'bugfix', { closed: false });
  addTask(folder(root, 'items-resolved', '101 - B'), 'T1', 'tool', { backfilled: 'yes' });
  folder(root, 'items-resolved', '102 - C');
  const d = folder(root, 'items-resolved', '103 - D');
  fs.mkdirSync(path.join(d, 'metrics'));
  fs.writeFileSync(path.join(d, 'metrics', 'ledger.jsonl'), 'not json\n');

  const r = cli(t, ['--json', '--root', root]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    rows: [
      { item: '100 - A', task: 'T1', type: 'tool', instructions: null, activeMs: null, wallMs: null, tokens: 0, costUsd: 0, rounds: 0, confirmed: 0, backfilled: false },
      { item: '101 - B', task: 'T1', type: 'tool', instructions: null, activeMs: null, wallMs: null, tokens: 0, costUsd: 0, rounds: 0, confirmed: 0, backfilled: true },
    ],
    ledgerProblems: 1,
  });
});

test('history: a folder listed in historyDirs is read', async (t) => {
  const base = scratch(t);
  const root = folder(base, 'root');
  const extra = folder(base, 'elsewhere', 'any name');
  addTask(extra, 'T1', 'tool');
  const configPath = path.join(base, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(defaultConfig, 'utf8')), historyDirs: [extra] }));
  const { rows } = await readHistory({ root, claudeHome: folder(base, 'claude'), configPath });
  assert.deepEqual(rows.map((r) => [r.item, r.task]), [['any name', 'T1']]);
});

test('history: no root and no KAIZEN_ITEMS_ROOT is a usage error', (t) => {
  const r = cli(t, ['--json']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage/);
});

test('history: the root defaults to KAIZEN_ITEMS_ROOT', (t) => {
  const root = scratch(t);
  addTask(folder(root, '100 - A'), 'T1', 'tool');
  const r = cli(t, ['--json'], { KAIZEN_ITEMS_ROOT: root });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).rows.map((x) => x.item), ['100 - A']);
});

test('history: a close without a task row has type null', async (t) => {
  const root = scratch(t);
  addTask(folder(root, '100 - A'), 'T1', null);
  const { rows } = await readHistory({ root, claudeHome: folder(scratch(t), 'claude') });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, null);
});

test('history: actuals come from the sessions of the item, confirmed from its audits', async (t) => {
  const base = scratch(t);
  const root = folder(base, 'root');
  const item = folder(root, '100 - A');
  const home = folder(base, 'claude');
  const proj = folder(home, 'projects', 'proj');
  const line = (id, ts, input, output) => JSON.stringify({
    type: 'assistant', timestamp: ts,
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed: 'standard' } },
  });
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), line('m1', '2026-01-01T00:00:00.000Z', 1, 1) + '\n');
  const subs = folder(proj, 'sess-1', 'subagents');
  const agent = (name, description, lines) => {
    fs.writeFileSync(path.join(subs, `agent-${name}.jsonl`), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(subs, `agent-${name}.meta.json`), JSON.stringify({ agentType: 'worker', description }));
  };
  agent('w1', '[T1/r1] build', [line('a1', '2026-01-01T01:00:00.000Z', 1000, 100), line('a2', '2026-01-01T01:01:00.000Z', 0, 0)]);
  agent('w2', '[T1/r2] fix', [line('b1', '2026-01-01T02:00:00.000Z', 500, 0)]);
  record(item, 'session', { id: 'sess-1' });
  record(item, 'session', { id: 'missing-session' });
  addTask(item, 'T1', 'tool');
  record(item, 'audit', { task: 'T1', round: 1, auditor: 'validator', reported: 2, unique: 2, confirmed: 2, refuted: 0, unproven: 0 });

  const { rows, ledgerProblems } = await readHistory({ root, claudeHome: home });
  assert.equal(ledgerProblems, 0);
  assert.equal(rows.length, 1);
  const [r] = rows;
  assert.equal(r.wallMs, 60000);
  assert.equal(r.activeMs, 60000);
  assert.equal(r.tokens, 1600);
  assert.ok(Math.abs(r.costUsd - 0.004) < 1e-9, String(r.costUsd));
  assert.equal(r.rounds, 2);
  assert.equal(r.confirmed, 2);
});

test('history: text output is a markdown table and the problem count', (t) => {
  const root = scratch(t);
  addTask(folder(root, '100 - A'), 'T1', 'tool');
  const r = cli(t, ['--root', root]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\| item \| task \| type \| instructions \| activeMs \| wallMs \| tokens \| costUsd \| rounds \| confirmed \| backfilled \|$/m);
  assert.match(r.stdout, /^\| 100 - A \| T1 \| tool \| n\/a \| n\/a \| n\/a \| 0 \| \$0\.00 \| 0 \| 0 \| no \|$/m);
  assert.match(r.stdout, /^ledger problems: 0$/m);
});

test('history: a second close row for one task gives one row and one ledger problem', (t) => {
  const root = scratch(t);
  const item = folder(root, '100 - A');
  fs.mkdirSync(path.join(item, 'metrics'));
  const row = (o) => JSON.stringify({ time: '2026-01-01T00:00:00.000Z', ...o });
  fs.writeFileSync(path.join(item, 'metrics', 'ledger.jsonl'), [
    row({ kind: 'task', task: 'T1', type: 'tool' }),
    row({ kind: 'close', task: 'T1', backfilled: 'yes' }),
    row({ kind: 'close', task: 'T1' }),
  ].join('\n') + '\n');
  const r = cli(t, ['--json', '--root', root]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.rows.map((x) => [x.task, x.backfilled]), [['T1', true]]);
  assert.equal(out.ledgerProblems, 1);
});

test('history: a root that does not exist exits 1', (t) => {
  const missing = path.join(scratch(t), 'nowhere');
  const r = cli(t, ['--json', '--root', missing]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /items root not found/);
});

// Writes ledger lines as they would sit on disk, so a row can carry any instructions value.
function writeLedger(item, rows) {
  fs.mkdirSync(path.join(item, 'metrics'), { recursive: true });
  fs.writeFileSync(path.join(item, 'metrics', 'ledger.jsonl'), rows.map((o) => JSON.stringify({ time: '2026-01-01T00:00:00.000Z', ...o })).join('\n') + '\n');
}
const HASH_A = '0123456789abcdef'.repeat(4);
const HASH_B = 'fedcba9876543210'.repeat(4);

test('history: instructions comes from the close row', async (t) => {
  const root = scratch(t);
  writeLedger(folder(root, '100 - A'), [{ kind: 'task', task: 'T1', type: 'tool' }, { kind: 'close', task: 'T1', instructions: HASH_A }]);
  const { rows } = await readHistory({ root, claudeHome: folder(scratch(t), 'claude') });
  assert.equal(rows[0].instructions, HASH_A);
});

test('history: instructions is null without it', async (t) => {
  const root = scratch(t);
  writeLedger(folder(root, '100 - A'), [{ kind: 'task', task: 'T1', type: 'tool' }, { kind: 'close', task: 'T1', backfilled: 'yes' }]);
  const { rows } = await readHistory({ root, claudeHome: folder(scratch(t), 'claude') });
  assert.equal(rows[0].instructions, null);
});

test('history: the first close row wins for instructions', async (t) => {
  const root = scratch(t);
  writeLedger(folder(root, '100 - A'), [{ kind: 'task', task: 'T1', type: 'tool' }, { kind: 'close', task: 'T1', instructions: HASH_A }, { kind: 'close', task: 'T1', instructions: HASH_B }]);
  const { rows, ledgerProblems } = await readHistory({ root, claudeHome: folder(scratch(t), 'claude') });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].instructions, HASH_A);
  assert.equal(ledgerProblems, 1);
});

test('history: a task row hash never stands in for a missing close hash', async (t) => {
  const root = scratch(t);
  writeLedger(folder(root, '100 - A'), [{ kind: 'task', task: 'T1', type: 'tool', instructions: HASH_A }, { kind: 'close', task: 'T1' }]);
  const { rows } = await readHistory({ root, claudeHome: folder(scratch(t), 'claude') });
  assert.equal(rows[0].instructions, null);
});

test('history: the text column shows 12 hex', (t) => {
  const root = scratch(t);
  writeLedger(folder(root, '100 - A'), [{ kind: 'task', task: 'T1', type: 'tool' }, { kind: 'close', task: 'T1', instructions: HASH_A }]);
  const r = cli(t, ['--root', root]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\| item \| task \| type \| instructions \| activeMs /m);
  assert.match(r.stdout, /^\| 100 - A \| T1 \| tool \| 0123456789ab \| /m);
  assert.ok(!r.stdout.includes(HASH_A.slice(0, 13)));
});

test('history: the text column shows n/a', (t) => {
  const root = scratch(t);
  writeLedger(folder(root, '100 - A'), [{ kind: 'task', task: 'T1', type: 'tool' }, { kind: 'close', task: 'T1' }]);
  const r = cli(t, ['--root', root]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\| item \| task \| type \| instructions \| activeMs /m);
  assert.match(r.stdout, /^\| 100 - A \| T1 \| tool \| n\/a \| n\/a \| n\/a \| 0 \| /m);
});

test('history: a missing items-resolved is empty, one that cannot be listed ends the command and is named', (t) => {
  const root = scratch(t);
  addTask(folder(root, '100 - A'), 'T1', 'tool');
  const missing = cli(t, ['--json', '--root', root]);
  assert.equal(missing.status, 0, missing.stderr);
  // A plain file in the place of the folder cannot be listed on any system.
  const resolved = path.join(root, 'items-resolved');
  fs.writeFileSync(resolved, '');
  const r = cli(t, ['--json', '--root', root]);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes(resolved), r.stderr);
  assert.equal(r.stdout, '');
});
