import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { record } from './ledger.mjs';
import { runStats, formatRuns, run } from './runs.mjs';
import { loadConfig } from './session.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));
const MIN = 60000;
const T0 = Date.parse('2026-06-01T00:00:00Z');
const at = (min) => new Date(T0 + min * MIN).toISOString();
const NOW = T0 + 1000 * MIN;
const CONFIG = {
  quotaFreshMs: 900000,
  reactions: [
    { event: 'stalled', retries: 1, escalateAfterMin: 20 },
    { event: 'timeout', retries: 1, escalateAfterMin: 30 },
    { event: 'quota-death', retries: 0, escalateAfterMin: 0 },
  ],
};
const launch = (task, min, extra = {}) => ({ kind: 'launch', time: at(min), task, round: 1, role: 'worker', ...extra });
const quota = (min, extra) => ({ kind: 'quota', time: at(min), source: 'claude', window: '5h', used: 10, read_at: at(min), ...extra });
const stats = (rows, errors = [], opts = {}, config = CONFIG) => runStats(rows, errors, config, { now: NOW, ...opts });

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-runs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const cli = (...args) => spawnSync(process.execPath, [metrics, 'runs', ...args], { encoding: 'utf8' });

test('counts launches, retries (a launch with an event) and owner-requested launches per task, with roles and per round and event lines', () => {
  const s = stats([
    launch('T1', 0), launch('T1', 5, { event: 'stalled' }), launch('T1', 6, { role: 'validator' }),
    launch('T1', 7, { event: 'quota-death', owner: 'yes' }), launch('T1', 8, { round: 2, event: 'timeout' }), launch('T1', 9, { owner: 'yes' }),
  ]);
  assert.deepEqual(s.tasks, [{
    task: 'T1', launches: 6, retries: 2, ownerRequested: 2, roles: { validator: 1, worker: 5 },
    events: [
      { round: 1, event: 'quota-death', retries: 0, ownerRequested: 1, cap: 0 },
      { round: 1, event: 'stalled', retries: 1, ownerRequested: 0, cap: 1 },
      { round: 2, event: 'timeout', retries: 1, ownerRequested: 0, cap: 1 },
    ],
  }]);
  assert.deepEqual(formatRuns(s).split('\n').slice(0, 5), [
    'T1: 6 launches, 2 retries, 2 owner-requested',
    '  roles: validator 1, worker 5',
    '  r1 quota-death: 0 retries, 1 owner-requested (cap 0)',
    '  r1 stalled: 1 retries, 0 owner-requested (cap 1)',
    '  r2 timeout: 1 retries, 0 owner-requested (cap 1)',
  ]);
  assert.deepEqual(s.problems, []);
});

test('retries over the cap of one round and event are a problem; retries equal to the cap and other rounds are not', () => {
  const s = stats([
    launch('T1', 0, { event: 'stalled' }), launch('T1', 1, { event: 'stalled' }),
    launch('T2', 0, { event: 'stalled' }), launch('T2', 1, { round: 2, event: 'stalled' }),
    launch('T3', 0, { event: 'quota-death', owner: 'yes' }), launch('T3', 1, { event: 'quota-death', owner: 'yes' }),
  ]);
  assert.deepEqual(s.problems, ['T1 r1 stalled: 2 retries over cap 1']);
});

test('an event missing from the table is a problem once per task and event, and its line has no cap', () => {
  const s = stats([launch('T1', 0, { event: 'mystery' }), launch('T1', 1, { event: 'mystery' }), launch('T1', 2, { round: 2, event: 'mystery', owner: 'yes' })]);
  assert.deepEqual(s.problems, ['T1: unknown event mystery']);
  assert.equal(s.tasks[0].events[0].cap, null);
  assert.match(formatRuns(s), /  r1 mystery: 2 retries, 0 owner-requested \(cap n\/a\)/);
  assert.deepEqual(s.warnings, []);
});

test('ledger error lines come first among the problems', () => {
  const s = stats([launch('T1', 0, { event: 'mystery' })], [{ line: 3, message: 'bad time' }]);
  assert.deepEqual(s.problems, ['ledger line 3: bad time', 'T1: unknown event mystery']);
});

test('an open event past its limit warns; the limit itself warns, 1 ms before it does not', () => {
  const warn = (min) => stats([launch('T1', min, { event: 'stalled' })], [], { now: T0 + min * MIN + 20 * MIN }).warnings;
  assert.deepEqual(warn(5), ['escalate T1 stalled: open 20 min, limit 20 min']);
  assert.deepEqual(stats([launch('T1', 0, { event: 'stalled' })], [], { now: T0 + 20 * MIN - 1 }).warnings, []);
  assert.deepEqual(stats([launch('T1', 0, { event: 'stalled' })], [], { now: T0 + 90 * MIN + 59999 }).warnings, ['escalate T1 stalled: open 90 min, limit 20 min']);
});

test('the age counts from the first retry; owner-requested launches are never retries', () => {
  const s = stats([launch('T1', 0), launch('T1', 100, { event: 'stalled' }), launch('T1', 200, { event: 'stalled' }), launch('T1', 0, { event: 'quota-death', owner: 'yes' })], [], { now: T0 + 130 * MIN });
  assert.deepEqual(s.warnings, ['escalate T1 stalled: open 30 min, limit 20 min']);
});

test('a closed task, an escalated event and an event under its limit give no warning', () => {
  const s = stats([
    launch('T1', 0, { event: 'stalled' }), { kind: 'close', time: at(1), task: 'T1' },
    launch('T2', 0, { event: 'stalled' }), { kind: 'escalation', time: at(30), task: 'T2', event: 'stalled', to: 'hub' },
    launch('T3', 990, { event: 'stalled' }),
    launch('T4', 0, { event: 'stalled' }), { kind: 'escalation', time: at(30), task: 'T4', event: 'timeout', to: 'hub' },
  ]);
  assert.deepEqual(s.warnings, ['escalate T4 stalled: open 1000 min, limit 20 min']);
});

test('--task narrows tasks, warnings and problems; quota readings and ledger errors stay', () => {
  const rows = [launch('T1', 0, { event: 'stalled' }), launch('T9', 0, { event: 'timeout' }), launch('T9', 1, { event: 'timeout' }), quota(0)];
  const all = stats(rows, [{ line: 1, message: 'x' }]);
  assert.deepEqual(all.tasks.map((t) => t.task), ['T1', 'T9']);
  assert.equal(all.warnings.length, 2);
  assert.equal(all.problems.length, 2);
  const one = stats(rows, [{ line: 1, message: 'x' }], { task: 'T1' });
  assert.deepEqual(one.tasks.map((t) => t.task), ['T1']);
  assert.deepEqual(one.warnings, ['escalate T1 stalled: open 1000 min, limit 20 min']);
  assert.deepEqual(one.problems, ['ledger line 1: x']);
  assert.equal(one.quota.length, 1);
});

test('tasks come in natural order', () => {
  assert.deepEqual(stats([launch('T10', 0), launch('T2', 0), launch('T1', 0)]).tasks.map((t) => t.task), ['T1', 'T2', 'T10']);
});

test('quota: the latest row per source, account and window; accounts and windows stay apart; sorted', () => {
  const s = stats([
    quota(0, { used: 50 }), quota(10, { used: 95, read_at: at(5) }),
    quota(10, { window: 'weekly', used: 'unknown', read_at: 'unknown' }),
    quota(10, { source: 'codex', account: 'second', used: 40, read_at: at(-20) }),
    quota(10, { source: 'codex', account: 'first', used: 70 }),
    quota(10, { source: 'codex', account: 'second', window: 'weekly', used: 20 }),
  ]);
  assert.deepEqual(formatRuns(s).split('\n'), [
    'quota claude 5h: used 95%, read 5 min before record (fresh)',
    'quota claude weekly: used unknown (treat as high), read time unknown (freshness unknown)',
    'quota codex/first 5h: used 70%, read 0 min before record (fresh)',
    'quota codex/second 5h: used 40%, read 30 min before record (stale)',
    'quota codex/second weekly: used 20%, read 0 min before record (fresh)',
    'warnings: 0',
    'problems: 0',
  ]);
  const weekly = s.quota.find((q) => q.window === 'weekly' && q.source === 'claude');
  assert.deepEqual({ ...weekly }, { source: 'claude', account: null, window: 'weekly', used: 'unknown', readAt: 'unknown', ageMs: null, fresh: null });
});

test('quota freshness: age equal to quotaFreshMs is fresh, one ms more is stale; an unknown used with a known time and the reverse are kept apart', () => {
  const s = stats([
    quota(100, { source: 'a', read_at: at(85) }),
    { ...quota(100, { source: 'b', read_at: at(85) }), time: new Date(T0 + 100 * MIN + 1).toISOString() },
    quota(100, { source: 'c', used: 'unknown', read_at: at(99) }),
    quota(100, { source: 'd', read_at: 'unknown' }),
  ]);
  const by = Object.fromEntries(s.quota.map((q) => [q.source, q]));
  assert.deepEqual([by.a.ageMs, by.a.fresh, by.b.ageMs, by.b.fresh], [900000, true, 900001, false]);
  assert.deepEqual(formatRuns(s).split('\n').slice(0, 4), [
    'quota a 5h: used 10%, read 15 min before record (fresh)',
    'quota b 5h: used 10%, read 15 min before record (stale)',
    'quota c 5h: used unknown (treat as high), read 1 min before record (fresh)',
    'quota d 5h: used 10%, read time unknown (freshness unknown)',
  ]);
  assert.equal(stats([quota(100, { read_at: at(85) })], [], {}, { ...CONFIG, quotaFreshMs: 1000 }).quota[0].fresh, false);
});

test('a ledger without launch, quota or escalation rows is empty and prints no run rows; problems are still listed', () => {
  const s = stats([{ kind: 'task', time: at(0), task: 'T1', type: 'tool' }]);
  assert.equal(s.empty, true);
  assert.equal(formatRuns(s), 'no run rows');
  assert.equal(formatRuns(stats([], [{ line: 1, message: 'bad' }])), 'no run rows\nproblems: 1\n- ledger line 1: bad');
  assert.equal(stats([{ kind: 'escalation', time: at(0), task: 'T1', event: 'stalled', to: 'hub' }]).empty, false);
});

test('text lists task blocks, quota lines, then warnings and problems like findings', () => {
  const s = stats([launch('T1', 0, { event: 'stalled' }), launch('T1', 1, { event: 'stalled' }), quota(0)]);
  assert.deepEqual(formatRuns(s).split('\n'), [
    'T1: 2 launches, 2 retries, 0 owner-requested',
    '  roles: worker 2',
    '  r1 stalled: 2 retries, 0 owner-requested (cap 1)',
    'quota claude 5h: used 10%, read 0 min before record (fresh)',
    'warnings: 1',
    '- escalate T1 stalled: open 1000 min, limit 20 min',
    'problems: 1',
    '- T1 r1 stalled: 2 retries over cap 1',
  ]);
});

test('the shipped config has the reaction table and quotaFreshMs', () => {
  const config = loadConfig();
  assert.equal(config.quotaFreshMs, 900000);
  assert.deepEqual(config.reactions.map((r) => [r.event, r.retries, r.escalateAfterMin]), [
    ['worker-failed', 1, 30], ['stalled', 1, 20], ['auditor-unavailable', 1, 30], ['codex-out-of-credits', 1, 10], ['timeout', 1, 30], ['quota-death', 0, 0],
  ]);
});

test('CLI: text, --json and --task over a real ledger; exit 2 with problems, 0 without', (t) => {
  const item = scratch(t);
  assert.equal(cli(item).stdout.trim(), 'no run rows');
  record(item, 'launch', { task: 'T1', round: 1, role: 'worker' });
  record(item, 'launch', { task: 'T1', round: 1, role: 'worker', event: 'stalled' });
  record(item, 'quota', { source: 'claude', window: '5h', used: 'unknown', read_at: 'unknown' });
  const ok = cli(item);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^T1: 2 launches, 1 retries, 0 owner-requested\n/);
  assert.match(ok.stdout, /quota claude 5h: used unknown \(treat as high\), read time unknown \(freshness unknown\)/);
  const j = JSON.parse(cli(item, '--json', '--task', 'T1').stdout);
  assert.deepEqual([j.tasks[0].launches, j.tasks[0].retries, j.tasks[0].ownerRequested, j.quota[0].used], [2, 1, 0, 'unknown']);
  record(item, 'launch', { task: 'T1', round: 1, role: 'worker', event: 'stalled' });
  const bad = cli(item);
  assert.equal(bad.status, 2);
  assert.match(bad.stdout, /T1 r1 stalled: 2 retries over cap 1/);
});

test('CLI: a ledger line that does not parse is a problem, exit 2; no item folder or a bad option is a usage error, exit 1', (t) => {
  const item = scratch(t);
  record(item, 'launch', { task: 'T1', round: 1, role: 'worker' });
  fs.appendFileSync(path.join(item, 'metrics', 'ledger.jsonl'), 'not json\n');
  const r = cli(item);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /ledger line 2/);
  for (const args of [[], ['--json'], [item, '--task'], [item, '--bogus'], [item, 'extra']]) assert.equal(cli(...args).status, 1, args.join(' '));
});

test('run: a malformed reactions entry or quotaFreshMs is exit 1 with a message, never ignored', (t) => {
  const item = scratch(t);
  record(item, 'launch', { task: 'T1', round: 1, role: 'worker' });
  const errors = mock.method(console, 'error', () => {});
  const out = mock.method(console, 'log', () => {});
  t.after(() => mock.restoreAll());
  const bad = [
    { reactions: [{ event: 5, retries: 1, escalateAfterMin: 1 }] }, { reactions: [{ event: '', retries: 1, escalateAfterMin: 1 }] },
    { reactions: [{ event: 'a', retries: -1, escalateAfterMin: 1 }] }, { reactions: [{ event: 'a', retries: 1.5, escalateAfterMin: 1 }] },
    { reactions: [{ event: 'a', retries: '1', escalateAfterMin: 1 }] }, { reactions: [{ event: 'a', retries: 1, escalateAfterMin: -1 }] },
    { reactions: [{ event: 'a', retries: 1, escalateAfterMin: 'x' }] }, { reactions: [{ event: 'a', retries: 1 }] },
    { reactions: [{ event: 'a', retries: 1, escalateAfterMin: 1 }, { event: 'a', retries: 1, escalateAfterMin: 1 }] },
    { reactions: 'x' }, { reactions: undefined }, { quotaFreshMs: -1 }, { quotaFreshMs: '900000' }, { quotaFreshMs: undefined },
  ];
  for (const patch of bad) {
    errors.mock.resetCalls();
    out.mock.resetCalls();
    assert.equal(run(item, { config: { ...CONFIG, ...patch } }), 1, JSON.stringify(patch));
    assert.match(String(errors.mock.calls[0]?.arguments[0]), /^runs: /, JSON.stringify(patch));
    assert.equal(out.mock.calls.length, 0);
  }
  assert.equal(run(item, { config: { ...CONFIG, reactions: [{ event: 'a', retries: 0, escalateAfterMin: 0.5 }] } }), 0);
});

test('README documents runs: the usage line, the three record kinds, the reaction table, quotaFreshMs and the rules', () => {
  const readme = fs.readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('node tools/metrics/metrics.mjs runs <item-dir> [--task <id>] [--json]'), 'usage line');
  assert.match(readme, /^- `runs`/m);
  for (const word of ['`launch`', '`quota`', '`escalation`', 'quota-death', 'owner=yes', '`reactions`', 'quotaFreshMs', 'unknown', 'treat as high', 'no run rows', '## Runs', 'over cap', 'escalate <task> <event>', 'owner-requested']) assert.ok(readme.includes(word), word);
  const usage = spawnSync(process.execPath, [metrics, 'nope'], { encoding: 'utf8' });
  assert.ok(usage.stderr.includes('metrics.mjs runs <item-dir> [--task <id>] [--json]'));
});
