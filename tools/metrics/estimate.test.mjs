import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateTasks, buildEstimate, formatEstimate, errorPct, calibrationRows } from './estimate.mjs';
import { readSession } from './session.mjs';
import { record } from './ledger.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));
const defaultConfig = fileURLToPath(new URL('./config.json', import.meta.url));
const SONNET = 'claude-sonnet-5-5';
const MIN = 60000;

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-estimate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const folder = (...parts) => {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
// A history row as readHistory returns it.
const row = (type, o = {}) => ({ item: '100 - A', task: 'T1', type, activeMs: 0, wallMs: 0, tokens: 0, costUsd: 0, rounds: 1, confirmed: 0, backfilled: false, ...o });
// Five rows of one type whose active time is 10..50 (times `scale`).
const five = (type, scale = 1) => [1, 2, 3, 4, 5].map((k) => row(type, { activeMs: 10 * k * scale, wallMs: 20 * k * scale, tokens: 100 * k * scale, costUsd: k * scale }));
const one = (type, rows, task = 'T1') => estimateTasks([{ task, type }], rows);
function cli(t, args, env = {}) {
  const home = folder(scratch(t), 'claude');
  const { KAIZEN_ITEMS_ROOT, ...rest } = process.env;
  return spawnSync(process.execPath, [metrics, 'estimate', ...args, '--claude-home', home], { encoding: 'utf8', env: { ...rest, ...env } });
}
// An items root with closed tasks T1..Tn of one type and no sessions (durations null, tokens 0).
function rootWith(t, type, n, extra = {}) {
  const root = scratch(t);
  const item = folder(root, '100 - A');
  for (let i = 1; i <= n; i++) {
    record(item, 'task', { task: `T${i}`, type, ...extra });
    record(item, 'close', { task: `T${i}`, ...extra });
  }
  return root;
}

test('nearest-rank median/p80 10..50 -> 30/40', () => {
  const [r] = one('tool', five('tool')).tasks;
  assert.deepEqual(r.activeMs, { median: 30, p80: 40 });
  assert.deepEqual(r.wallMs, { median: 60, p80: 80 });
  assert.deepEqual(r.tokens, { median: 300, p80: 400 });
  assert.deepEqual(r.costUsd, { median: 3, p80: 4 });
});

test('n=4 -> low data, all types', () => {
  const rows = [...five('tool').slice(0, 4), ...five('bugfix', 10)];
  const e = one('tool', rows);
  const [r] = e.tasks;
  assert.equal(r.n, 4);
  assert.equal(r.basis, 'all');
  assert.equal(r.activeMs.median, 100); // nine rows: 10 20 30 40 100 200 300 400 500
  assert.match(formatEstimate(e), /low data \(n=4\), all types used/);
});

test('n=5 -> own type', () => {
  const e = one('tool', [...five('tool'), ...five('bugfix', 10)]);
  assert.equal(e.tasks[0].n, 5);
  assert.equal(e.tasks[0].basis, 'type');
  assert.equal(e.tasks[0].activeMs.median, 30);
  assert.doesNotMatch(formatEstimate(e), /low data/);
});

test('n=0 -> no history', () => {
  const e = one('tool', []);
  const [r] = e.tasks;
  assert.deepEqual([r.n, r.basis], [0, 'none']);
  for (const f of ['activeMs', 'wallMs', 'tokens', 'costUsd']) assert.deepEqual(r[f], { median: null, p80: null });
  assert.deepEqual(e.total.activeMs, { median: null, p80: null });
  assert.match(formatEstimate(e), /no history/);
});

test('JSON task list input', (t) => {
  const root = rootWith(t, 'tool', 5);
  const file = path.join(scratch(t), 'tasks.json');
  fs.writeFileSync(file, JSON.stringify([{ task: 'T1', type: 'tool' }, { task: 'T2', type: 'nonsense' }]));
  const r = cli(t, [file, '--json', '--root', root]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^skip T2: no known type$/m);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.tasks.map((x) => [x.task, x.type, x.n, x.basis]), [['T1', 'tool', 5, 'type']]);
  assert.deepEqual(out.tasks[0].tokens, { median: 0, p80: 0 });
});

test('plan Type column input', (t) => {
  const root = rootWith(t, 'tool', 5);
  const plan = path.join(scratch(t), 'plan.md');
  fs.writeFileSync(plan, [
    '# Plan', '',
    '| Id | Note |', '|---|---|', '| G1 | not the task table |', '',
    '| Task | Type | State |', '|---|---|---|',
    '| T1 Build the tool | tool | pending |',
    '| T2 Mystery | weird | pending |',
    '| T3 Second tool | tool | pending |', '',
    '| Task | Type |', '|---|---|', '| T9 Later table | tool |', '',
  ].join('\n'));
  const r = cli(t, [plan, '--json', '--root', root]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^skip T2: no known type$/m);
  assert.deepEqual(JSON.parse(r.stdout).tasks.map((x) => x.task), ['T1', 'T3']);
  const text = cli(t, [plan, '--root', root]);
  assert.match(text.stdout, /^\| Task \| Type \| n \| Basis \| Active \| Wall \| Tokens \| Cost \|$/m);
  assert.match(text.stdout, /^\| T1 \| tool \| 5 \| type \|/m);
  assert.match(text.stdout, /^Total: /m);
});

const planCli = (t, lines, extra = []) => {
  const root = rootWith(t, 'bugfix', 5);
  const plan = path.join(scratch(t), 'plan.md');
  fs.writeFileSync(plan, lines.join('\n'));
  return cli(t, [plan, '--json', '--root', root, ...extra]);
};

test('an escaped pipe in a Task cell keeps the type column', (t) => {
  const r = planCli(t, ['| Task | Type |', '|---|---|', '| T1 Support a\\|tool | bugfix |']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).tasks.map((x) => [x.task, x.type]), [['T1', 'bugfix']]);
});

test('a fenced example table is ignored', (t) => {
  const r = planCli(t, [
    '```', '| Task | Type |', '|---|---|', '| F1 Example | tool |', '```', '',
    '~~~', '| Task | Type |', '|---|---|', '| F2 Example | tool |', '~~~', '',
    '| Task | Type |', '|---|---|', '| T1 Real | bugfix |',
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).tasks.map((x) => x.task), ['T1']);
});

test('a table without a separator row is not read', (t) => {
  const r = planCli(t, ['| Task | Type |', '| T1 First | bugfix |', '', '| Task | Type |', '|:---|---:|', '| T2 Second | bugfix |']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).tasks.map((x) => x.task), ['T2']);
  const only = planCli(t, ['| Task | Type |', '| T1 First | bugfix |']);
  assert.equal(only.status, 1);
  assert.match(only.stderr, /no tasks/);
});

test('a row with an empty task id is skipped', (t) => {
  const r = planCli(t, ['| Task | Type |', '|---|---|', '|  | bugfix |', '| T1 Real | bugfix |']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^skip : no known type$/m);
  assert.deepEqual(JSON.parse(r.stdout).tasks.map((x) => x.task), ['T1']);
});

test('zero samples of the type with other history uses all types', () => {
  const [r] = one('bugfix', [row('tool', { activeMs: 10 * MIN })]).tasks;
  assert.deepEqual([r.n, r.basis], [0, 'all']);
  assert.deepEqual(r.activeMs, { median: 10 * MIN, p80: 10 * MIN });
});

test('backfilled samples change the numbers', () => {
  const min = [10, 20, 30, 40, 50, 100, 200, 300, 400, 500];
  const rows = min.map((m, i) => row('tool', { activeMs: m * MIN, backfilled: i < 5 }));
  const [r] = one('tool', rows).tasks;
  assert.equal(r.n, 10);
  assert.deepEqual(r.activeMs, { median: 50 * MIN, p80: 300 * MIN });
});

test('header rounds minutes', () => {
  const rows = Array.from({ length: 5 }, () => row('tool', { activeMs: 90000, wallMs: 90000 }));
  assert.match(formatEstimate(one('tool', rows), { header: true }), /^Estimate: active 2m-2m, wall 2m-2m,/);
});

test('a plan or list with no typed task exits 1', (t) => {
  const root = rootWith(t, 'tool', 5);
  const file = path.join(scratch(t), 'tasks.json');
  fs.writeFileSync(file, JSON.stringify([{ task: 'T1', type: 'nonsense' }]));
  const r = cli(t, [file, '--root', root]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no tasks/);
});

test('item totals = sum of medians and p80s', () => {
  const rows = [...five('tool'), ...five('bugfix', 10)];
  const e = estimateTasks([{ task: 'T1', type: 'tool' }, { task: 'T2', type: 'bugfix' }], rows);
  assert.deepEqual(e.total.activeMs, { median: 30 + 300, p80: 40 + 400 });
  assert.deepEqual(e.total.tokens, { median: 300 + 3000, p80: 400 + 4000 });
  assert.deepEqual(e.total.costUsd, { median: 3 + 30, p80: 4 + 40 });
});

test('--header on one input task of type tool against five historical tool samples (active 10..50 min, wall 20..100 min, tokens 50000..250000, cost $0.50..$2.50) prints exactly `Estimate: active 30m-40m, wall 60m-80m, 150000-200000 tokens, $1.50-$2.00 (n=5)`', async (t) => {
  const base = scratch(t);
  const root = folder(base, 'root');
  const item = folder(root, '100 - A');
  const home = folder(base, 'claude');
  const proj = folder(home, 'projects', 'proj');
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const line = (id, min, output = 0) => JSON.stringify({
    type: 'assistant', timestamp: new Date(start + min * MIN).toISOString(),
    message: { id, model: SONNET, usage: { input_tokens: 0, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed: 'standard' } },
  });
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), JSON.stringify({ type: 'user' }) + '\n');
  const subs = folder(proj, 'sess-1', 'subagents');
  for (let k = 1; k <= 5; k++) {
    const active = 10 * k;
    // One-minute gaps are active; the last gap of `active` minutes is waiting, so wall = 2 x active.
    const lines = Array.from({ length: active + 1 }, (_, m) => line(`t${k}-${m}`, m, m === 0 ? 50000 * k : 0));
    lines.push(line(`t${k}-end`, 2 * active));
    fs.writeFileSync(path.join(subs, `agent-w${k}.jsonl`), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(subs, `agent-w${k}.meta.json`), JSON.stringify({ agentType: 'worker', description: `[T${k}] work` }));
    record(item, 'task', { task: `T${k}`, type: 'tool' });
    record(item, 'close', { task: `T${k}` });
  }
  record(item, 'session', { id: 'sess-1' });
  const file = path.join(base, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify([{ task: 'N1', type: 'tool' }]));
  const r = spawnSync(process.execPath, [metrics, 'estimate', file, '--header', '--root', root, '--claude-home', home], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'Estimate: active 30m-40m, wall 60m-80m, 150000-200000 tokens, $1.50-$2.00 (n=5)');
});

test('--header uses the smallest n among the tasks and whole minutes', () => {
  const rows = [...five('tool', 3000), row('bugfix', { activeMs: 90000, wallMs: 90000, tokens: 7, costUsd: 0.005 })];
  const out = formatEstimate(estimateTasks([{ task: 'T1', type: 'tool' }, { task: 'T2', type: 'bugfix' }], rows), { header: true });
  assert.match(out, /\(n=1\)$/);
  assert.equal(out.split('\n').length, 1);
});

test('historyDirs folders are read', async (t) => {
  const base = scratch(t);
  const root = folder(base, 'root');
  const extra = folder(base, 'elsewhere', 'any name');
  for (let i = 1; i <= 5; i++) {
    record(extra, 'task', { task: `T${i}`, type: 'tool' });
    record(extra, 'close', { task: `T${i}` });
  }
  const configPath = path.join(base, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(defaultConfig, 'utf8')), historyDirs: [extra] }));
  const e = await buildEstimate([{ task: 'N1', type: 'tool' }], { root, claudeHome: folder(base, 'claude'), configPath });
  assert.deepEqual([e.tasks[0].n, e.tasks[0].basis], [5, 'type']);
});

test('error rounds to whole percent (est 3, act 4 -> 33%)', () => {
  assert.equal(errorPct(3, 4), 33);
  assert.equal(errorPct(100, 150), 50);
  assert.equal(errorPct(4, 3), -25);
  assert.equal(errorPct(0, 5), null);
});

test('a main-thread response before any tagged agent -> orchestration', async (t) => {
  const home = folder(scratch(t), 'claude');
  const proj = folder(home, 'projects', 'proj');
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const line = (id, sec) => JSON.stringify({
    type: 'assistant', timestamp: new Date(start + sec * 1000).toISOString(),
    message: { id, model: SONNET, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed: 'standard' } },
  });
  const file = path.join(proj, 'sess-1.jsonl');
  fs.writeFileSync(file, line('m1', 5) + '\n');
  const subs = folder(proj, 'sess-1', 'subagents');
  fs.writeFileSync(path.join(subs, 'agent-a1.jsonl'), [line('a1', 100), line('a2', 110)].join('\n') + '\n');
  fs.writeFileSync(path.join(subs, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'worker', description: '[T1] work' }));
  const s = await readSession(file);
  assert.deepEqual(s.durations.find((d) => d.task === 'orchestration' && d.round === null), { task: 'orchestration', round: null, wallMs: 0, activeMs: 0, waitingMs: 0 });
  assert.equal(s.durations.find((d) => d.task === 'T1' && d.round === 1).wallMs, 10000);
});

test('backfilled samples count in estimates', async (t) => {
  const root = rootWith(t, 'tool', 5, { backfilled: 'yes' });
  const e = await buildEstimate([{ task: 'N1', type: 'tool' }], { root, claudeHome: folder(scratch(t), 'claude') });
  assert.deepEqual([e.tasks[0].n, e.tasks[0].basis], [5, 'type']);
});

test('backfilled closes are excluded from calibration', () => {
  const rows = [row('tool', { task: 'T1', backfilled: true }), row('tool', { task: 'T2' })];
  assert.deepEqual(calibrationRows(rows).map((r) => r.task), ['T2']);
});

test('null durations excluded from time columns, kept for tokens', () => {
  const rows = [
    row('tool', { activeMs: null, wallMs: null, tokens: 100, costUsd: null }),
    row('tool', { activeMs: null, wallMs: null, tokens: 200, costUsd: 1 }),
    row('tool', { activeMs: 10, wallMs: 20, tokens: 300, costUsd: 2 }),
    row('tool', { activeMs: 20, wallMs: 40, tokens: 400, costUsd: 3 }),
    row('tool', { activeMs: null, wallMs: null, tokens: 500, costUsd: 4 }),
  ];
  const [r] = one('tool', rows).tasks;
  assert.equal(r.n, 5);
  assert.deepEqual(r.activeMs, { median: 10, p80: 20 });
  assert.deepEqual(r.wallMs, { median: 20, p80: 40 });
  assert.deepEqual(r.tokens, { median: 300, p80: 400 });
  assert.deepEqual(r.costUsd, { median: 2, p80: 4 });
});

// A plan with minutes in the Detail cells: live Tasks rows, a Final review row, a dropped row and a fenced example row.
const minutesPlan = ({ t2 = 'est 45 min', a1 = 'est 15 min' } = {}) => [
  '# Plan', '', '## Tasks', '| Task | State | Validator | Expected | Detail | Updated |', '| --- | --- | --- | --- | --- | --- |',
  '| T1 Header | pending | `a` | `0 failed` | depends on none; est 30 min | 2026-12-16 |',
  `| T2 Docs | pending | \`b\` | \`0 failed\` | depends on T1; ${t2} | 2026-12-16 |`,
  '| T3 Old | dropped | `c` | `0 failed` | dropped: not needed; est 20 min | 2026-12-16 |', '',
  '```', '| T9 Example | pending | `d` | `0 failed` | fenced example; est 20 min | 2026-12-16 |', '```', '',
  '## Final review', '| Task | State | Validator | Expected | Detail | Updated |', '| --- | --- | --- | --- | --- | --- |',
  `| A1 Tests | pending | \`e\` | \`0 failed\` | depends on T2; ${a1} | 2026-12-16 |`,
  '| A2 Old | dropped | `f` | `0 failed` | dropped | 2026-12-16 |', '', '## Log', '- L1 fixture', '',
].join('\n');
function recordCli(t, plan, extra) {
  const dir = scratch(t);
  const item = folder(dir, '100 - A');
  const file = path.join(dir, 'plan.md');
  fs.writeFileSync(file, plan);
  const { KAIZEN_ITEMS_ROOT, ...env } = process.env;
  const rows = () => (fs.existsSync(path.join(item, 'metrics', 'ledger.jsonl')) ? fs.readFileSync(path.join(item, 'metrics', 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const run = (...args) => spawnSync(process.execPath, [metrics, 'estimate', file, ...args], { encoding: 'utf8', env: { ...env, KAIZEN_GUARD_HOME: path.join(dir, 'no-guard-home') }, cwd: dir });
  return { item, rows, run, args: ['--record', item, '--task', 'P1', '--type', 'tool', ...(extra ?? [])] };
}

test('estimate --record sums est minutes of live Tasks and Final review rows into the task row', (t) => {
  const c = recordCli(t, minutesPlan());
  const r = c.run(...c.args);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'recorded task P1: tool, estimate 90 min wall (3 rows)');
  assert.deepEqual(c.rows().map(({ time, ...x }) => x), [{ kind: 'task', task: 'P1', type: 'tool', estimate: { activeMs: null, wallMs: 5400000, tokens: null, costUsd: null } }]);
});

test('estimate --record refuses a live row without a valid est token, naming the row, and writes nothing', (t) => {
  for (const [opts, name] of [[{ t2: 'no estimate here' }, 'T2'], [{ t2: 'est 0 min' }, 'T2'], [{ t2: 'estimate 45 minutes' }, 'T2'], [{ a1: 'nothing' }, 'A1']]) {
    const c = recordCli(t, minutesPlan(opts));
    const r = c.run(...c.args);
    assert.equal(r.status, 2, JSON.stringify(opts));
    assert.match(r.stderr, new RegExp(name));
    assert.equal(r.stdout, '');
    assert.deepEqual(c.rows(), []);
  }
});

test('estimate --record refuses an unknown type and a second task row, and a plan with no rows', (t) => {
  const c = recordCli(t, minutesPlan());
  assert.equal(c.run('--record', c.item, '--task', 'P1', '--type', 'nonsense').status, 2);
  assert.deepEqual(c.rows(), []);
  assert.equal(c.run(...c.args).status, 0);
  assert.equal(c.run(...c.args).status, 2);
  assert.equal(c.rows().length, 1);
  const empty = recordCli(t, '# Plan\n\nnothing\n');
  assert.equal(empty.run(...empty.args).status, 2);
  assert.deepEqual(empty.rows(), []);
});

test('estimate --record refuses a missing item folder and creates nothing', (t) => {
  const c = recordCli(t, minutesPlan());
  const dir = path.dirname(c.item);
  const tree = () => fs.readdirSync(dir, { recursive: true }).sort();
  const before = tree();
  // By name (from the working folder), by path, and a file in the place of a folder.
  for (const missing of ['absent', path.join(dir, 'absent'), 'plan.md']) {
    const r = c.run('--record', missing, '--task', 'P1', '--type', 'tool');
    assert.equal(r.status, 2, missing);
    assert.equal(r.stderr, `no item folder: ${missing}\n`);
    assert.equal(r.stdout, '');
    assert.deepEqual(tree(), before);
  }
});

test('estimate --record refuses a missing item folder whose name holds a line break with one line', (t) => {
  const c = recordCli(t, minutesPlan());
  const dir = path.dirname(c.item);
  const tree = () => fs.readdirSync(dir, { recursive: true }).sort();
  const before = tree();
  const r = c.run('--record', 'absent\nsecond', '--task', 'P1', '--type', 'tool');
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'no item folder: absent second\n');
  assert.equal(r.stdout, '');
  assert.deepEqual(tree(), before);
});

test('estimate --record is a usage error without --task or --type, and --task alone is one too', (t) => {
  const c = recordCli(t, minutesPlan());
  for (const args of [['--record', c.item, '--type', 'tool'], ['--record', c.item, '--task', 'P1'], ['--record'], ['--task', 'P1', '--type', 'tool']]) {
    const r = c.run(...args);
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stderr, /usage:/);
  }
  assert.deepEqual(c.rows(), []);
});

const SHA = 'b'.repeat(40);

test('boundary: estimate row records only its minutes', (t) => {
  const c = recordCli(t, minutesPlan());
  const r = c.run(...c.args, '--row', 'T2');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'recorded task P1: tool, estimate 45 min wall (row T2)');
  assert.deepEqual(c.rows().map(({ time, ...x }) => x), [{ kind: 'task', task: 'P1', type: 'tool', estimate: { activeMs: null, wallMs: 2700000, tokens: null, costUsd: null } }]);
  // A Final review row is a row too; the whole-plan sum stays the default without --row.
  const f = recordCli(t, minutesPlan());
  assert.equal(f.run(...f.args, '--row', 'A1').status, 0);
  assert.equal(f.rows()[0].estimate.wallMs, 900000);
});

test('boundary: estimate records base and risk', (t) => {
  const c = recordCli(t, minutesPlan());
  const r = c.run(...c.args, '--row', 'T1', '--base', SHA, '--risk', 'high');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(c.rows().map(({ time, ...x }) => x), [{ kind: 'task', task: 'P1', type: 'tool', estimate: { activeMs: null, wallMs: 1800000, tokens: null, costUsd: null }, base: SHA, risk: 'high' }]);
  // Without --row the whole-plan sum is recorded together with the flags.
  const w = recordCli(t, minutesPlan());
  assert.equal(w.run(...w.args, '--base', SHA, '--risk', 'normal').status, 0);
  assert.deepEqual(w.rows().map(({ time, ...x }) => [x.estimate.wallMs, x.base, x.risk]), [[5400000, SHA, 'normal']]);
});

test('negative: duplicate row id refused', (t) => {
  const plan = minutesPlan().replace('| T2 Docs', '| T2 Again | pending | `z` | `0 failed` | est 10 min | 2026-12-16 |\n| T2 Docs');
  const c = recordCli(t, plan);
  const r = c.run(...c.args, '--row', 'T2');
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /T2/);
  assert.equal(r.stdout, '');
  assert.deepEqual(c.rows(), []);
});

test('negative: repeated risk option refused', (t) => {
  const c = recordCli(t, minutesPlan());
  const other = scratch(t);
  for (const args of [['--risk', 'normal', '--risk', 'high'], ['--row', 'T1', '--row', 'T2'], ['--base', SHA, '--base', SHA], ['--root', other, '--root', other], ['--claude-home', other, '--claude-home', other], ['--header', '--header'], ['--json', '--json'], ['--record', c.item], ['--task', 'P2'], ['--type', 'tool']]) {
    const r = c.run(...c.args, ...args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.match(r.stderr, /repeated option/);
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(c.rows(), []);
});

test('negative: unknown row refused', (t) => {
  const c = recordCli(t, minutesPlan());
  // T9 is only in a fenced example, T3 is dropped, and a row name is its first word.
  for (const row of ['T9', 'T3', 'T', 'Docs']) {
    const r = c.run(...c.args, '--row', row);
    assert.equal(r.status, 2, row);
    assert.match(r.stderr, new RegExp(`^${row}: no such live row in the plan`));
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(c.rows(), []);
  // Bad flags are refused too and leave the ledger alone; a flag without --record is a usage error.
  for (const extra of [['--base', 'abc1234'], ['--risk', 'low'], ['--risk', 'critical']]) {
    assert.equal(c.run(...c.args, ...extra).status, 2, JSON.stringify(extra));
  }
  assert.deepEqual(c.rows(), []);
  for (const args of [['--row', 'T1'], ['--base', SHA], ['--risk', 'high'], [...c.args, '--row'], [...c.args, '--risk']]) {
    const r = c.run(...args);
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stderr, /usage:/);
  }
  assert.deepEqual(c.rows(), []);
});

// The approval recorded with the estimate: scratch repositories and a scratch guard home; the real list is never read.
const slashed = (p) => p.replaceAll('\\', '/');
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=x', '-c', 'user.email=x', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function approvalWorld(t, branch = 'feat/x') {
  const dir = slashed(fs.realpathSync.native(scratch(t)));
  const item = folder(dir, '100 - A');
  const home = path.join(dir, 'home');
  const repoAt = (name, on) => {
    const repo = slashed(folder(dir, name));
    git(repo, 'init', '-q', '-b', on);
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: init');
    return repo;
  };
  const repo = repoAt('repo', branch);
  fs.writeFileSync(path.join(repo, 'plan.md'), minutesPlan());
  const { KAIZEN_ITEMS_ROOT, KAIZEN_ROLE, CLAUDE_CONFIG_DIR, KAIZEN_GUARD_TEST, KAIZEN_GUARD_WSL, ...env } = process.env;
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const listFile = path.join(home, 'state', 'approved-work.json');
  return {
    item, repo, repoAt, listFile,
    rows: () => read(path.join(item, 'metrics', 'ledger.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    entries: () => JSON.parse(read(listFile) || '[]'),
    // The plan is given relative to the folder the command runs in.
    run: (args, more = {}) => spawnSync(process.execPath, [metrics, 'estimate', 'plan.md', ...args], { encoding: 'utf8', cwd: repo, env: { ...env, KAIZEN_GUARD_HOME: home, ...more } }),
    record: (task = 'P1') => ['--record', item, '--task', task, '--type', 'tool'],
  };
}
const recordedLine = (task = 'P1', minutes = 90, rows = '3 rows') => `recorded task ${task}: tool, estimate ${minutes} min wall (${rows})`;
const QUOTE = ['--quote', 'go ahead with it'];

test('approval: estimate --record with --quote records the row and approves the repository of the current folder', (t) => {
  const w = approvalWorld(t);
  const plain = w.run(w.record());
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!fs.existsSync(w.listFile), 'without --quote no list is written');
  const r = w.run([...w.record('P2'), ...QUOTE]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  const [e] = w.entries();
  assert.equal(w.entries().length, 1);
  assert.deepEqual([e.repo, e.branch, e.plan, e.quote], [git(w.repo, 'rev-parse', '--show-toplevel'), 'feat/x', `${w.repo}/plan.md`, 'go ahead with it']);
  assert.deepEqual(r.stdout.split('\n'), [recordedLine('P2'), `APPROVED feat/x in ${e.repo} until ${e.until}`, '']);
  assert.equal(w.rows().length, 2);
  // --repo names the folder that takes the commits, wherever the command runs.
  const other = w.repoAt('other', 'feat/y');
  const named = w.run([...w.record('P3'), ...QUOTE, '--repo', other]);
  assert.equal(named.status, 0, named.stderr);
  assert.deepEqual(w.entries().map((x) => [x.branch, x.plan]), [['feat/x', `${w.repo}/plan.md`], ['feat/y', `${w.repo}/plan.md`]]);
});

test('approval: a second row of the same plan renews the same entry', (t) => {
  const w = approvalWorld(t);
  const one = w.run([...w.record('T1'), '--row', 'T1', ...QUOTE]);
  assert.equal(one.status, 0, one.stderr);
  const [first] = w.entries();
  const r = w.run([...w.record('T2'), '--row', 'T2', '--quote', 'and the second']);
  assert.equal(r.status, 0, r.stderr);
  const after = w.entries();
  assert.equal(after.length, 1);
  assert.deepEqual([after[0].repo, after[0].branch, after[0].plan, after[0].quote], [first.repo, first.branch, first.plan, 'and the second']);
  assert.ok(Date.parse(after[0].added) >= Date.parse(first.added));
  assert.deepEqual(w.rows().map((x) => x.task), ['T1', 'T2']);
});

test('approval: a refused approval keeps the row and says how to record it by hand', (t) => {
  const tool = slashed(fileURLToPath(new URL('../approve-work/approve-work.mjs', import.meta.url)));
  const cases = [
    ['main', [], /^approve-work: no approval is recorded for main: commit on a feature branch$/],
    ['detached', [], /^approve-work: HEAD is detached in .+: check out the branch of the task first$/],
    ['feat/x', ['--repo', '//wsl.localhost/Ubuntu/home/a/repo'], /^approve-work: for a repository inside WSL, give --wsl <distro> and the Linux path$/],
  ];
  for (const [branch, extra, why] of cases) {
    const w = approvalWorld(t, branch === 'detached' ? 'feat/x' : branch);
    if (branch === 'detached') git(w.repo, 'checkout', '-q', '--detach');
    const r = w.run([...w.record(), ...QUOTE, ...extra]);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, `${recordedLine()}\n`);
    const said = r.stderr.split('\n');
    assert.match(said[0], why);
    assert.deepEqual(said.slice(1), [`the task row is recorded and the approval is not: record it with node '${tool}' add --repo '<folder that takes the commits>' --plan '${w.repo}/plan.md' --quote '<the words of the owner>'`, '']);
    assert.equal(w.rows().length, 1);
    assert.ok(!fs.existsSync(w.listFile), branch);
  }
});

test('approval: a usage error writes neither the row nor the list', (t) => {
  const w = approvalWorld(t);
  const linux = ['--wsl', 'Ubuntu'];
  const cases = [
    [...w.record(), '--quote', ''],
    [...w.record(), '--quote', '   '],
    [...w.record(), '--quote'],
    [...w.record(), '--repo', w.repo],
    [...w.record(), ...linux],
    [...w.record(), ...QUOTE, '--repo', ''],
    [...w.record(), ...QUOTE, '--repo'],
    [...w.record(), ...QUOTE, '--wsl', ''],
    // With --wsl the folder is an absolute Linux path and the distro a name.
    [...w.record(), ...QUOTE, ...linux, '--repo', 'C:/work/repo'],
    [...w.record(), ...QUOTE, ...linux, '--repo', 'work/repo'],
    [...w.record(), ...QUOTE, '--wsl', 'two words', '--repo', '/home/a/repo'],
    QUOTE,
    ['--repo', w.repo],
    linux,
  ];
  for (const args of cases) {
    const r = w.run(args);
    assert.equal(r.status, 1, `${JSON.stringify(args)} ${r.stderr}`);
    assert.match(r.stderr, /usage: node metrics\.mjs/, JSON.stringify(args));
    assert.equal(r.stdout, '');
  }
  const twice = w.run([...w.record(), ...QUOTE, ...QUOTE]);
  assert.deepEqual([twice.status, twice.stderr], [2, 'repeated option: --quote\n']);
  assert.deepEqual(w.rows(), []);
  assert.ok(!fs.existsSync(w.listFile));
});

test('after the audit: estimate --record with --wsl approves in that distro, at the Linux folder', (t) => {
  const w = approvalWorld(t);
  const dir = path.dirname(w.listFile);
  fs.mkdirSync(dir, { recursive: true });
  // Stands for wsl: it notes its arguments and answers the git calls as a repository on a feature branch would.
  const fake = path.join(dir, 'fake-wsl.mjs');
  const log = path.join(dir, 'fake-wsl.log');
  fs.writeFileSync(fake, `import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
const last = argv.at(-1);
console.log(last === '--show-toplevel' ? '/home/a/repo' : argv.includes('--abbrev-ref') ? 'feat/x' : 'refs/heads/feat/x');
`);
  const r = spawnSync(process.execPath, [metrics, 'estimate', 'plan.md', ...w.record(), ...QUOTE, '--wsl', 'Ubuntu', '--repo', '/home/a/repo'],
    { encoding: 'utf8', cwd: w.repo, env: { ...process.env, KAIZEN_GUARD_HOME: path.dirname(dir), KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: fake } });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(calls.length > 0 && calls.every((c) => c[0] === '-d' && c[1] === 'Ubuntu' && c.includes('/home/a/repo')), JSON.stringify(calls));
  assert.deepEqual(w.entries().map((e) => [e.repo, e.branch, e.quote]), [['//wsl.localhost/Ubuntu/home/a/repo', 'feat/x', 'go ahead with it']]);
});

test('approval record: metrics estimate <plan> --header --type prints the line of the plan, every live task as one of that type', (t) => {
  const base = scratch(t);
  const root = folder(base, 'root');
  const item = folder(root, '100 - A');
  const home = folder(base, 'claude');
  const proj = folder(home, 'projects', 'proj');
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const line = (id, min, output = 0) => JSON.stringify({
    type: 'assistant', timestamp: new Date(start + min * MIN).toISOString(),
    message: { id, model: SONNET, usage: { input_tokens: 0, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed: 'standard' } },
  });
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), JSON.stringify({ type: 'user' }) + '\n');
  const subs = folder(proj, 'sess-1', 'subagents');
  // The history of the test of one typed input task: five samples whose median is 30 min active and 60 min wall.
  for (let k = 1; k <= 5; k++) {
    const lines = Array.from({ length: 10 * k + 1 }, (_, m) => line(`t${k}-${m}`, m, m === 0 ? 50000 * k : 0));
    lines.push(line(`t${k}-end`, 20 * k));
    fs.writeFileSync(path.join(subs, `agent-w${k}.jsonl`), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(subs, `agent-w${k}.meta.json`), JSON.stringify({ agentType: 'worker', description: `[T${k}] work` }));
    record(item, 'task', { task: `T${k}`, type: 'tool' });
    record(item, 'close', { task: `T${k}` });
  }
  record(item, 'session', { id: 'sess-1' });
  const plan = path.join(base, 'plan.md');
  fs.writeFileSync(plan, minutesPlan().replace('| T1 Header | pending', '| T1 Header | done').replace('| T3 Old | dropped', '| T4 New | in progress | `g` | `0 failed` | depends on none; est 5 min | 2026-12-16 |\n| T3 Old | dropped'));
  const run = (...args) => spawnSync(process.execPath, [metrics, 'estimate', plan, ...args, '--root', root, '--claude-home', home], { encoding: 'utf8' });
  // Three live rows of the task table: the dropped row, the fenced example and the final review count for nothing.
  const typed = run('--header', '--type', 'tool');
  assert.equal(typed.status, 0, typed.stderr);
  assert.equal(typed.stderr, '');
  assert.equal(typed.stdout, 'Estimate: active 90m-120m, wall 180m-240m, 450000-600000 tokens, $4.50-$6.00 (n=5)\n');
  for (const args of [['--header', '--type', 'nothing'], ['--header', '--type'], ['--type', 'tool'], ['--header', '--type', 'tool', '--json']]) {
    const r = run(...args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /usage: node metrics\.mjs/, args.join(' '));
  }
  // Without --type the plan is read as before: it has no Type column.
  const bare = run('--header');
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /no tasks with a known type/);
});

test('mode: estimate --record --quote hands the mode to the approval, and refuses an unknown one with no task row', (t) => {
  const w = approvalWorld(t);
  const plan = path.join(w.repo, 'plan.md');
  // Two tasks with no dependency and no shared file, so they can run together.
  const parallel = (id) => `| ${id} | pending | \`a\` | \`0 failed\` | code/${id}.mjs | depends on none; est 45 min | 2026-12-16 |`;
  fs.writeFileSync(plan, ['# Plan', '', '## Tasks', '| Task | State | Validator | Expected | Files | Detail | Updated |', '| --- | --- | --- | --- | --- | --- | --- |', parallel('T1'), parallel('T2'), ''].join('\n'));
  const scratchHomes = { KAIZEN_ITEMS_ROOT: folder(scratch(t), 'items'), KAIZEN_JUDGE_HOME: folder(scratch(t), 'judge-home') };
  const run = (...args) => w.run(args, scratchHomes);
  for (const args of [
    [...w.record(), ...QUOTE, '--mode', 'swarm'], [...w.record(), ...QUOTE, '--mode', ''], [...w.record(), ...QUOTE, '--mode'],
    [...w.record(), '--mode', 'single'], ['--mode', 'single'], ['--header', '--type', 'tool', '--mode', 'single'],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 1, `${JSON.stringify(args)} ${r.stderr}`);
    assert.match(r.stderr, /usage: node metrics\.mjs/, JSON.stringify(args));
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(w.rows(), []);
  assert.ok(!fs.existsSync(w.listFile));
  const record = () => JSON.parse(fs.readFileSync(plan.replace(/\.md$/, '.approval.json'), 'utf8'));
  const asked = run(...w.record('P1'), ...QUOTE);
  assert.equal(asked.status, 0, asked.stderr);
  assert.match(asked.stdout, /^[^\n]+\nAPPROVED [^\n]+\nHow should the work be split\? T1, T2 can run together\. [^\n]+\n$/);
  const given = run(...w.record('P2'), ...QUOTE, '--mode', 'hub-orquestador');
  assert.equal(given.status, 0, given.stderr);
  assert.ok(!given.stdout.includes('How should'), given.stdout);
  assert.equal(record().mode, 'hub-orquestador');
  // The command to repeat a refused approval carries the mode.
  git(w.repo, 'checkout', '-q', '-b', 'main');
  const refused = run(...w.record('P3'), ...QUOTE, '--mode', 'single');
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /--quote '<the words of the owner>' --mode single\n$/);
});
