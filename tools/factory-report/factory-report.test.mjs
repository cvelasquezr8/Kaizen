import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFactoryReport, main, OPTIONS, EXIT_CODES } from './factory-report.mjs';

const ALPHA = '100 - Alpha';
const BETA = '101 - Beta';
const ASOF = '2026-01-10T00:00:00Z';
const SPLIT = '2026-01-05T00:00:00Z';
const START = '<!-- factory-report:generated:start -->';
const END = '<!-- factory-report:generated:end -->';
const SUBS = ['Where we are', 'Learned', 'Improved', 'Cost and savings', 'Built and used', 'Deficiencies and patterns', 'Errors and fixes', 'Estimate vs actual'];

const day = (d, h = 0) => `2026-01-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00.000Z`;
const jl = (rows) => `${rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`;
const task = (id, type, extra = {}) => ({ kind: 'task', time: day(1), task: id, type, ...extra });
const close = (id, time) => ({ kind: 'close', time, task: id });
const tdd = (id) => ({ kind: 'tdd', time: day(1), task: id, red: 'yes', green: 'yes', tests_added: 1 });
const audit = (id, time, confirmed, auditor = 'codex', round = 1) => ({ kind: 'audit', time, task: id, round, auditor, reported: confirmed, unique: confirmed, confirmed, refuted: 0, unproven: 0 });

// Fixture A: P1, P2 (tool) close before the split, P3, P4 (bugfix) after it, plus late rows after the as-of.
const alphaRows = ({ late = true } = {}) => [
  task('P1', 'tool'), task('P2', 'tool'), task('P3', 'bugfix'),
  task('P4', 'bugfix', { estimate: { activeMs: 40000, wallMs: 90000, tokens: 1000, costUsd: 3 } }),
  tdd('P1'), tdd('P2'), tdd('P3'), tdd('P4'),
  audit('P1', day(2), 2), { ...audit('P1', day(2), 2, 'verifier') }, audit('P2', day(3), 0), audit('P3', day(6), 1), audit('P4', day(7), 0),
  { kind: 'correction', time: day(2), task: 'P1', round: 2 },
  close('P1', day(2)), close('P2', day(3)), close('P3', day(6)), close('P4', day(7)),
  { kind: 'escaped', time: day(4), task: 'P2', note: 'slipped past review' },
  ...(late ? [audit('P4', day(11), 5), close('P5', day(11))] : []),
];
const STATUS = [
  '# Alpha', '', '| Task | State | Validator | Updated |', '| --- | --- | --- | --- |',
  '| P1 Sample tool | done | `node --test` commit abc1234 | 2026-01-02 |',
  '| P2 Second tool | done |  | 2026-01-03 |',
  '| P3 Third fix | done | `node x.mjs` | 2026-01-06 |',
  '| P4 Fourth fix | pending | `node y.mjs` | 2026-01-07 |', '',
].join('\n');
const betaRows = () => [task('P9', 'product feature'), close('P9', day(8)), audit('P9', day(8), 0)];

const hist = (item, id, activeMs, tokens, costUsd) => ({ item, task: id, type: null, activeMs, wallMs: null, tokens, costUsd, rounds: 1, confirmed: 0, backfilled: false });
const HISTORY = {
  rows: [
    hist(ALPHA, 'P1', 60000, 100, 4), hist(ALPHA, 'P2', 120000, 200, 6), hist(ALPHA, 'P3', 30000, 0, 2), hist(ALPHA, 'P4', 60000, 300, 4),
    hist(BETA, 'P9', 600000, 500, 10),
  ],
  ledgerProblems: 0,
};
const withHistory = (...patches) => ({ ...HISTORY, rows: HISTORY.rows.map((r) => patches.reduce((x, p) => (p.item === x.item && p.task === x.task ? { ...x, ...p.set } : x), r)) });
const CONFIG = {
  prices: {}, historyDirs: [], idleCutoffMs: 300000,
  auditor_roles: { validator: 'validator', codex: null, verifier: 'finding-verifier', recheck: 'review-validator' },
  score: { start: 100, per_confirmed: 15, per_extra_round: 20, per_escaped: 30, floor: 0 },
};
const LESSON_FILE = '# Lesson: sample\n\n- Probe result: unprobed\n- Control: not run\n- Decision: deferred (unprobed)\n';
const noGaps = () => ({ tasks: [], item: [] });

const alphaFiles = (over = {}) => ({ 'metrics/ledger.jsonl': jl(alphaRows()), 'STATUS.md': STATUS, ...over });
const betaFiles = (over = {}) => ({ 'metrics/ledger.jsonl': jl(betaRows()), ...over });

// A scratch world: <base>/items holds the item folders, <base>/kaizen the lessons, plus a config copy; removed after the test.
function world(t, { alpha = alphaFiles(), beta = betaFiles(), extra = {}, history = HISTORY, compliance = noGaps } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-report-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'items');
  const put = (abs, text) => { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, text); };
  for (const [name, files] of Object.entries({ [ALPHA]: alpha, [BETA]: beta, ...extra })) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    for (const [rel, text] of Object.entries(files ?? {})) put(path.join(root, name, rel), text);
  }
  const kaizenRoot = path.join(base, 'kaizen');
  put(path.join(kaizenRoot, 'lessons', 'sample.md'), LESSON_FILE);
  const configPath = path.join(base, 'config.json');
  put(configPath, JSON.stringify(CONFIG));
  fs.mkdirSync(path.join(base, 'out'));
  return { base, root, kaizenRoot, configPath, history, compliance, out: path.join(base, 'out', 'FACTORY-REPORT.md') };
}

const build = (w, over = {}) => buildFactoryReport({ root: w.root, items: [ALPHA, BETA], asOf: ASOF, split: SPLIT, configPath: w.configPath, kaizenRoot: w.kaizenRoot, history: w.history, compliance: w.compliance, ...over });
const sec = (report, title) => {
  const part = report.split(/^## /m).slice(1).find((p) => p.split('\n')[0].trim() === title);
  assert.ok(part, `section ${title} exists`);
  return part;
};
const args = (w, items = [ALPHA, BETA], more = ['--as-of', ASOF, '--split', SPLIT]) => ['--root', w.root, ...items.flatMap((i) => ['--item', i]), ...more, '--config', w.configPath];
async function run(w, argv, deps = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { log: (s) => out.push(s), error: (s) => err.push(s), history: w.history, compliance: w.compliance, kaizenRoot: w.kaizenRoot, env: {}, ...deps });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
// A mini fixture: A1 closes before the split, B1 after it.
const mini = (aConfirmed, bConfirmed) => ({ 'metrics/ledger.jsonl': jl([task('A1', 'tool'), task('B1', 'tool'), audit('A1', day(2), aConfirmed), audit('B1', day(6), bConfirmed), close('A1', day(2)), close('B1', day(6))]) });

// ---------- S1 ----------
test('S1 layout: Factory first, one section per item in order, 8 sub-headings each', async (t) => {
  const report = await build(world(t));
  assert.deepEqual(report.split(/\r?\n/).filter((l) => l.startsWith('## ')), ['## Factory', `## ${ALPHA}`, `## ${BETA}`]);
  assert.equal(report.split(/\r?\n/).filter((l) => l.startsWith('### ')).length, 24);
  for (const title of ['Factory', ALPHA, BETA]) {
    assert.deepEqual(sec(report, title).split(/\r?\n/).filter((l) => l.startsWith('### ')), SUBS.map((s) => `### ${s}`));
  }
  assert.ok(report.startsWith(START) && report.trimEnd().endsWith(END));
});

test('S1 an item with no ledger still gets its section and its numbers print unknown', async (t) => {
  const w = world(t, { extra: { '102 - Empty': {} } });
  const report = await build(w, { items: [ALPHA, '102 - Empty'] });
  const empty = sec(report, '102 - Empty');
  assert.equal(empty.split(/\r?\n/).filter((l) => l.startsWith('### ')).length, 8);
  for (const text of ['board unknown', 'lessons unknown', 'cost per task | unknown | unknown | unknown | unknown', 'confirmed per task | unknown | unknown | unknown | unknown', 'malformed ledger lines unknown']) {
    assert.ok(empty.includes(text), `missing: ${text}`);
  }
  assert.doesNotMatch(report, /NaN|Infinity|undefined|\bnull\b|\|[ \t]*\|/);
});

test('S1 an --item folder that does not exist exits 2 with the message', async (t) => {
  const w = world(t);
  const r = await run(w, ['--root', w.root, '--item', 'nope', '--config', w.configPath]);
  assert.equal(r.code, 2);
  assert.ok(r.err.includes(`factory-report: item not found: ${path.resolve(w.root, 'nope')}`), r.err);
});

// ---------- S2 ----------
const TODO3 = '# TODO\n\n- 2026-01-02: did X. Lesson: one\n- 2026-01-03: did Y. Lesson: two\n- 2026-01-04: did Z. Lesson: three\n- 2026-01-05: no lesson here\n';
const lessonsTable = (...rows) => ['# Lessons', '', '| Date | Lesson | Route | Where | Reason |', '|---|---|---|---|---|', ...rows, ''].join('\n');

test('S2 counts lessons and routes and prints the kaizen lesson probe and decision verbatim', async (t) => {
  const w = world(t, { alpha: alphaFiles({ 'TODO.md': TODO3, 'LESSONS.md': lessonsTable('| 2026-01-02 | one | kaizen | lessons/sample.md | r |', '| 2026-01-03 | two | dropped | | r |') }) });
  const a = sec(await build(w), ALPHA);
  assert.ok(a.includes('lessons 3, kaizen 1, project 0, dropped 1, unrouted 1'));
  assert.ok(a.includes('lessons/sample.md'));
  assert.ok(a.includes('- Probe result: unprobed'));
  assert.ok(a.includes('- Decision: deferred (unprobed)'));
});

test('S2 unrouted never goes below 0 and a missing lesson file is named', async (t) => {
  const w = world(t, { alpha: alphaFiles({
    'TODO.md': '- Lesson: only one\n',
    'LESSONS.md': lessonsTable('| d | a | kaizen | lessons/gone.md | r |', '| d | b | project | somewhere | r |', '| d | c | dropped | | r |'),
  }) });
  const a = sec(await build(w), ALPHA);
  assert.ok(a.includes('lessons 1, kaizen 1, project 1, dropped 1, unrouted 0 (routed rows exceed lessons by 2)'));
  assert.ok(a.includes('missing lesson file: lessons/gone.md'));
});

test('S2 no TODO.md and no LESSONS.md prints lessons unknown', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  assert.ok(a.includes('lessons unknown'));
  assert.doesNotMatch(a, /unrouted/);
});

test('S2 a Lesson for <name>: line counts like a Lesson: line', async (t) => {
  const w = world(t, { alpha: alphaFiles({ 'TODO.md': '- 2026-01-02: a. Lesson: one\n- 2026-01-03: b. Lesson for X: two\n' }) });
  assert.ok(sec(await build(w), ALPHA).includes('lessons 2, kaizen 0, project 0, dropped 0, unrouted 2'));
});

test('S2 LESSONS.md without TODO.md prints lessons unknown and unrouted unknown', async (t) => {
  const w = world(t, { alpha: alphaFiles({ 'LESSONS.md': lessonsTable('| d | a | kaizen | lessons/sample.md | r |', '| d | b | dropped | | r |') }) });
  assert.ok(sec(await build(w), ALPHA).includes('lessons unknown, kaizen 1, project 0, dropped 1, unrouted unknown'));
});

// ---------- S3 ----------
test('S3 fixture prints before | after | delta | % per metric', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  for (const text of ['closed tasks | 2 | 2 | unknown | unknown', 'audited tasks | 2 | 2 | unknown | unknown', 'confirmed per task | 1.00 | 0.50 | -0.50 | -50.0%', 'corrections per task | 0.50 | 0.00 | -0.50 | -100.0%', 'first-pass yield | 50.0% | 50.0% | 0.0 | 0.0%']) {
    assert.ok(a.includes(text), `missing: ${text}`);
  }
});

test('S3 rows dated after the as-of change nothing', async (t) => {
  const withLate = await build(world(t));
  const without = await build(world(t, { alpha: alphaFiles({ 'metrics/ledger.jsonl': jl(alphaRows({ late: false })) }) }));
  assert.equal(withLate, without);
});

test('S3 a side with no tasks prints unknown for the side, the delta and the %', async (t) => {
  const a = sec(await build(world(t), { split: '2026-01-01T00:00:00Z' }), ALPHA);
  for (const text of ['closed tasks | 0 | 4 | unknown | unknown', 'audited tasks | 0 | 4 | unknown | unknown', 'confirmed per task | unknown | 0.75 | unknown | unknown', 'corrections per task | unknown | 0.25 | unknown | unknown', 'first-pass yield | unknown | 50.0% | unknown | unknown']) {
    assert.ok(a.includes(text), `missing: ${text}`);
  }
});

test('S3 a before value of 0 prints the % as unknown, never Infinity or NaN', async (t) => {
  const report = await build(world(t, { alpha: mini(0, 1) }), { items: [ALPHA] });
  const a = sec(report, ALPHA);
  assert.ok(a.includes('confirmed per task | 0.00 | 1.00 | 1.00 | unknown'));
  assert.ok(a.includes('corrections per task | 0.00 | 0.00 | 0.00 | unknown'));
  assert.ok(a.includes('first-pass yield | 100.0% | 0.0% | -100.0 | -100.0%'));
  assert.doesNotMatch(report, /NaN|Infinity/);
});

test('S3 confirmed and corrections per task divide by audited tasks, none audited prints unknown', async (t) => {
  const ledger = jl([task('A1', 'tool'), task('B1', 'tool'), close('A1', day(2)), close('B1', day(6))]);
  const report = await build(world(t, { alpha: { 'metrics/ledger.jsonl': ledger } }), { items: [ALPHA] });
  const a = sec(report, ALPHA);
  assert.ok(a.includes('closed tasks | 1 | 1 | unknown | unknown'));
  assert.ok(a.includes('audited tasks | 0 | 0 | unknown | unknown'));
  assert.ok(a.includes('confirmed per task | unknown | unknown | unknown | unknown'));
  assert.ok(a.includes('corrections per task | unknown | unknown | unknown | unknown'));
  assert.ok(sec(report, 'Factory').includes('| 100 - Alpha | 2 | unknown | unknown | unknown | unknown |'));
});

test('S3 an unaudited task does not enter the confirmed average', async (t) => {
  const ledger = jl([task('A1', 'tool'), task('A2', 'tool'), audit('A1', day(2), 3), close('A1', day(2)), close('A2', day(3))]);
  const a = sec(await build(world(t, { alpha: { 'metrics/ledger.jsonl': ledger } }), { items: [ALPHA] }), ALPHA);
  assert.ok(a.includes('closed tasks | 2 | 0 | unknown | unknown'));
  assert.ok(a.includes('audited tasks | 1 | 0 | unknown | unknown'));
  assert.ok(a.includes('confirmed per task | 3.00 | unknown | unknown | unknown'));
});

test('S3 a backfilled close is left out', async (t) => {
  const rows = [...alphaRows(), task('P6', 'tool'), { kind: 'close', time: day(2), task: 'P6', backfilled: 'yes' }];
  const a = sec(await build(world(t, { alpha: alphaFiles({ 'metrics/ledger.jsonl': jl(rows) }) })), ALPHA);
  assert.ok(a.includes('closed tasks | 2 | 2 |'));
  assert.ok(a.includes('unmeasured 1 of 4 closed tasks'));
});

test('S3 a close exactly at the split counts as after', async (t) => {
  const a = sec(await build(world(t), { split: day(3) }), ALPHA);
  assert.ok(a.includes('closed tasks | 1 | 3 | unknown | unknown'));
});

test('S3 the first close row of a task wins and a later close is ignored', async (t) => {
  const rows = [...alphaRows(), close('P1', day(6))];
  const a = sec(await build(world(t, { alpha: alphaFiles({ 'metrics/ledger.jsonl': jl(rows) }) })), ALPHA);
  assert.ok(a.includes('closed tasks | 2 | 2 |'));
  assert.ok(a.includes('unmeasured 1 of 4 closed tasks'));
});

test('S3 two items with the same task id keep their own history and pool apart', async (t) => {
  const a1 = jl([task('P1', 'tool'), audit('P1', day(6), 0), close('P1', day(6))]);
  const b1 = jl([task('P1', 'tool'), audit('P1', day(7), 1), close('P1', day(7))]);
  const history = { rows: [hist(ALPHA, 'P1', 60000, 100, 4), hist(BETA, 'P1', 120000, 100, 10)], ledgerProblems: 0 };
  const report = await build(world(t, { alpha: { 'metrics/ledger.jsonl': a1 }, beta: { 'metrics/ledger.jsonl': b1 }, history }));
  assert.ok(sec(report, ALPHA).includes('cost per task | unknown | 4.00 |'));
  assert.ok(sec(report, BETA).includes('cost per task | unknown | 10.00 |'));
  const f = sec(report, 'Factory');
  assert.ok(f.includes('cost per task | unknown | 7.00 |'));
  assert.ok(f.includes('audited tasks | 0 | 2 |'));
  assert.ok(f.includes('first-pass yield | unknown | 50.0% |'));
});

// ---------- S4 ----------
test('S4 fixture prints cost per task, the savings and the unmeasured count', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  for (const text of ['cost per task | 5.00 | 4.00 | -1.00 | -20.0%', 'saving cost 1.00', 'saving active 0.5m', 'unmeasured 1 of 4 closed tasks', 'tokens per task | 150 | 300 | 150 | 100.0%']) {
    assert.ok(a.includes(text), `missing: ${text}`);
  }
  assert.ok(a.includes('read at run time'));
});

test('S4 unmeasured tasks (tokens 0) are unknown and left out of every average and saving', async (t) => {
  const w = world(t, { history: withHistory({ item: ALPHA, task: 'P4', set: { tokens: 0 } }) });
  const a = sec(await build(w), ALPHA);
  for (const text of ['cost per task | 5.00 | unknown | unknown | unknown', 'active per task | 1.5m | unknown | unknown | unknown', 'saving cost unknown', 'saving active unknown', 'unmeasured 2 of 4 closed tasks']) {
    assert.ok(a.includes(text), `missing: ${text}`);
  }
});

test('S4 factory pools the tasks of all items and lists one comparison row per item', async (t) => {
  const f = sec(await build(world(t)), 'Factory');
  assert.ok(f.includes('cost per task | 5.00 | 7.00 | 2.00 | 40.0%'));
  assert.ok(f.includes('| 100 - Alpha | 4 | 4.67 | 1.3m | 0.75 | 50.0% |'));
  assert.ok(f.includes('| 101 - Beta | 1 | 10.00 | 10.0m | 0.00 | 100.0% |'));
  assert.ok(f.includes('| item | closed tasks | cost per task | active per task | confirmed per task | first-pass yield | exceptions | compliance gaps |'));
});

test('S4 a null cost in history (unpriced model) prints cost unknown for that side', async (t) => {
  const w = world(t, { history: withHistory({ item: ALPHA, task: 'P4', set: { costUsd: null } }) });
  const a = sec(await build(w), ALPHA);
  assert.ok(a.includes('cost per task | 5.00 | unknown | unknown | unknown'));
  assert.ok(a.includes('saving cost unknown'));
  assert.ok(a.includes('saving active 0.5m'));
});

test('S4 a worse after side prints a negative saving, never hidden or clamped', async (t) => {
  const w = world(t, { alpha: mini(0, 0), history: { rows: [hist(ALPHA, 'A1', 60000, 10, 2), hist(ALPHA, 'B1', 60000, 10, 4)], ledgerProblems: 0 } });
  const a = sec(await build(w, { items: [ALPHA] }), ALPHA);
  assert.ok(a.includes('cost per task | 2.00 | 4.00 | 2.00 | 100.0%'));
  assert.ok(a.includes('saving cost -2.00'));
});

// ---------- S5 ----------
test('S5 created counts closed tasks per ledger type and has a hooks line', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  assert.ok(a.includes('tool 2'));
  assert.ok(a.includes('bugfix 2'));
  assert.ok(a.includes('hooks (guard/hook) 0'));
});

test('S5 each built tool names its id, its board text and its commit hash', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  assert.ok(a.includes('P1 | P1 Sample tool | abc1234'));
  assert.ok(a.includes('P2 | P2 Second tool | unknown'));
  assert.doesNotMatch(a, /P3 \| P3 Third fix \|/);
});

test('S5 used counts ledger rows up to the as-of and names the tools they prove', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  assert.ok(a.includes('audit codex 4, audit verifier 1, codex runs 0, tdd 4 (red yes 4), corrections 1'));
  assert.ok(a.includes('tools used: codex-audit, finding-verifier, tdd'));
  assert.ok(a.includes('used: unknown (no usage record)'));
});

test('S5 a closed task with no task row counts as unknown, a tool with no board row is unknown, no closed task prints built none', async (t) => {
  const ledger = jl([task('P7', 'tool'), task('P8', 'tool'), close('P7', day(2)), close('P8', day(3)), close('P6', day(4))]);
  const w = world(t, { alpha: alphaFiles({ 'metrics/ledger.jsonl': ledger }), extra: { '102 - Empty': { 'metrics/ledger.jsonl': jl([task('Q1', 'tool')]) } } });
  const report = await build(w, { items: [ALPHA, '102 - Empty'] });
  const a = sec(report, ALPHA);
  assert.ok(a.includes('unknown 1'));
  assert.ok(a.includes('P8 | unknown | unknown'));
  assert.ok(sec(report, '102 - Empty').includes('built none'));
});

test('S5 a board title that names a tool does not make the tool used', async (t) => {
  const w = world(t, { alpha: alphaFiles({ 'STATUS.md': STATUS.replace('P1 Sample tool', 'P1 tdd helper') }) });
  const a = sec(await build(w), ALPHA);
  assert.ok(a.includes('P1 | P1 tdd helper | abc1234 | used: unknown (no usage record)'));
  assert.ok(a.includes('tools used: codex-audit, finding-verifier, tdd'));
});

// ---------- S6 ----------
test('S6 board states, done share and done rows with no validator', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  assert.ok(a.includes('done 3, pending 1'));
  assert.ok(a.includes('75.0%'));
  assert.ok(a.includes('done without validator 1'));
});

test('S6 no STATUS.md prints board unknown', async (t) => {
  const w = world(t, { alpha: { 'metrics/ledger.jsonl': jl(alphaRows()) } });
  assert.ok(sec(await build(w), ALPHA).includes('board unknown'));
});

test('S6 a second table after the board is not counted', async (t) => {
  const w = world(t, { alpha: alphaFiles({ 'STATUS.md': `${STATUS}\n| Task | State | Validator | Updated |\n| --- | --- | --- | --- |\n| Z1 Extra | done | \`x\` | 2026-01-08 |\n| Z2 Extra | done | \`x\` | 2026-01-08 |\n` }) });
  const a = sec(await build(w), ALPHA);
  assert.ok(a.includes('done 3, pending 1'));
  assert.ok(a.includes('75.0%'));
});

// ---------- S7 ----------
const gaps = (dir) => (path.basename(dir) === ALPHA
  ? { tasks: [{ id: 'P1', gaps: [{ check: 'reports', detail: 'missing audits/P1-codex.md' }] }, { id: 'P2', gaps: [{ check: 'reports', detail: 'missing audits/P2-codex.md' }, { check: 'ledger', detail: 'no codex row' }] }], item: [] }
  : noGaps());

test('S7 gaps grouped by check with task ids, recurring marked, escaped rows and malformed lines', async (t) => {
  const w = world(t, { alpha: alphaFiles({ 'metrics/ledger.jsonl': jl([...alphaRows(), '{not json']) }), compliance: gaps });
  const a = sec(await build(w), ALPHA);
  assert.ok(a.includes('compliance gaps 3'));
  assert.ok(a.includes('reports 2: P1, P2 (recurring)'));
  assert.ok(a.includes('ledger 1: P2'));
  assert.doesNotMatch(a, /ledger 1: P2 \(recurring\)/);
  assert.ok(a.includes('P2: slipped past review'));
  assert.ok(a.includes('malformed ledger lines 1'));
  assert.ok(a.includes('memory not checked'));
});

test('S7 no gaps prints compliance gaps 0', async (t) => {
  assert.ok(sec(await build(world(t)), ALPHA).includes('compliance gaps 0'));
});

test('S7 a compliance call that throws prints compliance unknown and the run still exits 0', async (t) => {
  const w = world(t, { compliance: () => { throw new Error('boom'); } });
  const r = await run(w, args(w, [ALPHA]));
  assert.equal(r.code, 0);
  assert.ok(r.out.includes('compliance unknown: boom'));
});

// ---------- S8 ----------
const EXCEPTIONS = [
  '# Accepted exceptions', '', '## Exceptions', '',
  '| # | Task | Date | What was not met | Accepted by | Idea to resolve later | Evidence |', '|---|---|---|---|---|---|---|',
  '| X1 | F4 | 2026-01-02 | Plan approved below 90 | Owner | Re-plan later | x |',
  '| N1 | F5 | 2026-01-02 | a note, not an exception | Owner | nothing | x |', '',
  '## Limits', '',
  '| # | Task | Date | What was not met | Accepted by | Idea to resolve later | Evidence |', '|---|---|---|---|---|---|---|',
  '| L1 | F6 | 2026-01-03 | Limit of the sample | Owner | Raise it later | x |', '',
].join('\n');

test('S8 one line per exception and limit row, rows with another first cell are not counted', async (t) => {
  const a = sec(await build(world(t, { alpha: alphaFiles({ 'EXCEPTIONS.md': EXCEPTIONS }) })), ALPHA);
  assert.ok(a.includes('X1 | F4 | Plan approved below 90 | Re-plan later'));
  assert.ok(a.includes('L1 | F6 | Limit of the sample | Raise it later'));
  assert.doesNotMatch(a, /N1|not an exception/);
});

test('S8 confirmed total, corrections total and how many tasks with findings had a correction round', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  assert.ok(a.includes('confirmed total 3, corrections total 1'));
  assert.ok(a.includes('1 of 2 tasks with confirmed findings had a correction round'));
});

test('S8 one fix line per task with findings, from the recheck row and the audit report lines', async (t) => {
  const report = ['# Audit P1', 'F1 CONFIRMED: sample defect. Fix: sample change', 'F1 RESOLVED', 'F2 REFUTED: not real', 'plain prose'].join('\n');
  const rows = [...alphaRows(), audit('P1', day(3), 0, 'recheck', 2)];
  const w = world(t, { alpha: alphaFiles({ 'metrics/ledger.jsonl': jl(rows), 'audits/P1-validator.md': report }) });
  const lines = sec(await build(w), ALPHA).split(/\r?\n/);
  const p1 = lines.findIndex((l) => l.includes('P1 | confirmed 2 | corrections 1 | recheck 0/0 | done | audits/P1-validator.md'));
  assert.ok(p1 >= 0, 'P1 line');
  assert.ok(lines[p1 + 1].includes('F1 CONFIRMED: sample defect. Fix: sample change'));
  assert.ok(lines[p1 + 2].includes('F1 RESOLVED'));
  assert.ok(!lines.some((l) => l.includes('F2 REFUTED') || l.includes('plain prose')));
  const p3 = lines.findIndex((l) => l.includes('P3 | confirmed 1 | corrections 0 | no recheck | done | unknown'));
  assert.ok(p3 >= 0, 'P3 line');
  assert.ok(lines[p3 + 1].includes('fix unknown'));
});

const withAudits = (rows, files) => alphaFiles({ 'metrics/ledger.jsonl': jl(rows), ...files });

test('S8 only audit files of the task itself are used, not those of a longer id', async (t) => {
  const files = { 'audits/P1-validator.md': 'F1 CONFIRMED: own', 'audits/P1-T7-validator.md': 'F2 CONFIRMED: other task', 'audits/P1-p2-validator.md': 'F3 CONFIRMED: other plan' };
  const a = sec(await build(world(t, { alpha: withAudits(alphaRows(), files) })), ALPHA);
  assert.ok(a.includes('| done | audits/P1-validator.md'));
  assert.ok(a.includes('F1 CONFIRMED: own'));
  assert.doesNotMatch(a, /F2 CONFIRMED|F3 CONFIRMED|P1-T7|P1-p2/);
});

test('S8 at most 5 fix lines per task', async (t) => {
  const lines = Array.from({ length: 7 }, (_, i) => `F${i + 1} CONFIRMED: item ${i + 1}`).join('\n');
  const a = sec(await build(world(t, { alpha: withAudits(alphaRows(), { 'audits/P1-validator.md': lines }) })), ALPHA);
  assert.equal(a.split('\n').filter((l) => /^ {2}- F\d CONFIRMED/.test(l)).length, 5);
  assert.ok(a.includes('F5 CONFIRMED: item 5') && !a.includes('F6 CONFIRMED'));
});

test('S8 a task with only an escaped row gets a fix line with escaped 1', async (t) => {
  const lines = sec(await build(world(t)), ALPHA).split('\n');
  const p2 = lines.findIndex((l) => l.includes('P2 | confirmed 0 | corrections 0 | no recheck | done | unknown | escaped 1'));
  assert.ok(p2 >= 0, 'P2 line');
  assert.ok(lines[p2 + 1].includes('fix unknown'));
});

test('S8 the last recheck row of a task wins', async (t) => {
  const rows = [...alphaRows(), { ...audit('P1', day(3), 1, 'recheck', 2), reported: 3 }, audit('P1', day(4), 0, 'recheck', 3)];
  const a = sec(await build(world(t, { alpha: withAudits(rows, {}) })), ALPHA);
  assert.ok(a.includes('P1 | confirmed 3 | corrections 1 | recheck 0/0 |'));
});

test('S8 fix lines keep their text unchanged and skip UNRESOLVED and NOT CONFIRMED lines', async (t) => {
  const file = '    F1 CONFIRMED: indented. Fix: kept  \nF2 UNRESOLVED: still open\nF3 NOT CONFIRMED: refuted\nF4 RESOLVED';
  const a = sec(await build(world(t, { alpha: withAudits(alphaRows(), { 'audits/P1-validator.md': file }) })), ALPHA);
  assert.ok(a.includes('  -     F1 CONFIRMED: indented. Fix: kept  \n'));
  assert.ok(a.includes('F4 RESOLVED'));
  assert.doesNotMatch(a, /F2 UNRESOLVED|F3 NOT CONFIRMED/);
});

test('S8 no EXCEPTIONS.md prints exceptions none recorded', async (t) => {
  assert.ok(sec(await build(world(t)), ALPHA).includes('exceptions none recorded'));
});

// ---------- S9 ----------
test('S9 one row per closed task with estimate, actual and error', async (t) => {
  const a = sec(await build(world(t)), ALPHA);
  assert.ok(a.includes('P4 | bugfix | 40000 | 60000 | 50% |'));
  assert.ok(a.includes('| P4 | bugfix | 40000 | 60000 | 50% | 0 | 1 | 300 | 4.00 |'));
  assert.ok(a.includes('| task | type | estimate active ms | actual active ms | error % | confirmed | rounds | tokens | cost |'));
});

test('S9 a task with no estimate prints unknown for the estimate and the error', async (t) => {
  assert.ok(sec(await build(world(t)), ALPHA).includes('| P1 | tool | unknown | 60000 | unknown | 2 | 2 | 100 | 4.00 |'));
});

test('S9 an unmeasured task prints unknown for actual, tokens, cost and error, never 0', async (t) => {
  assert.ok(sec(await build(world(t)), ALPHA).includes('| P3 | bugfix | unknown | unknown | unknown | 1 | 1 | unknown | unknown |'));
});

test('S9 the Factory estimate line pools the compared tasks of all items', async (t) => {
  const beta = jl([task('P9', 'tool', { estimate: { activeMs: 300000, wallMs: 400000, tokens: 10, costUsd: 1 } }), close('P9', day(8)), audit('P9', day(8), 0)]);
  const f = sec(await build(world(t, { beta: { 'metrics/ledger.jsonl': beta } })), 'Factory');
  assert.ok(f.includes('tasks compared 2'));
  assert.ok(f.includes('estimate active ms 340000, actual active ms 660000, error 94%'));
});

// ---------- S10 ----------
const readFile = (f) => fs.readFileSync(f, 'utf8');
const readingOf = (text) => text.slice(text.indexOf('## Reading'));
async function created(t, deps = {}) {
  const w = world(t);
  const r = await run(w, [...args(w), '--out', w.out], deps);
  assert.equal(r.code, 0, r.err);
  return w;
}

test('S10 --out writes the markers and the as-of line, and --verify prints VERIFY OK', async (t) => {
  const w = await created(t);
  const text = readFile(w.out);
  assert.ok(text.includes(START) && text.includes(END));
  const first = text.slice(text.indexOf(START) + START.length).split(/\r?\n/).find((l) => l.trim());
  assert.ok(first.includes('as-of: 2026-01-10T00:00:00.000Z') && first.includes('split: 2026-01-05T00:00:00.000Z') && first.includes(ALPHA) && first.includes(BETA), first);
  assert.equal(fs.existsSync(`${w.out}.prev`), false);
  const v = await run(w, ['--verify', w.out, '--root', w.root, '--config', w.configPath]);
  assert.equal(v.code, 0, v.out + v.err);
  assert.ok(v.out.includes(`VERIFY OK ${w.out}`));
  const dflt = await run(w, ['--root', w.root, '--item', ALPHA, '--as-of', ASOF, '--config', w.configPath]);
  assert.ok(dflt.out.includes('split: 2026-01-03T00:00:00.000Z'), 'default split is as-of minus 7 days');
});

test('S10 a file with no Reading section verifies OK', async (t) => {
  const w = await created(t);
  const block = await build(w);
  fs.writeFileSync(w.out, `# Factory report\r\n\r\n${block}`);
  const v = await run(w, ['--verify', w.out, '--root', w.root, '--config', w.configPath]);
  assert.equal(v.code, 0, v.out + v.err);
  assert.ok(v.out.includes('VERIFY OK'));
});

test('S10 --out keeps an existing Reading section byte for byte', async (t) => {
  const w = await created(t);
  const reading = '## Reading\r\n\r\nDone share is 75.0% with a café note.\r\n\r\n  indented line\r\n';
  fs.appendFileSync(w.out, `\r\n${reading}`);
  const again = await run(w, [...args(w), '--out', w.out]);
  assert.equal(again.code, 0, again.err);
  assert.ok(readFile(w.out).endsWith(reading));
  assert.equal(readingOf(readFile(w.out)), reading);
  const v = await run(w, ['--verify', w.out, '--root', w.root, '--config', w.configPath]);
  assert.equal(v.code, 0, v.out + v.err);
});

test('S10 --out copies an existing file to <file>.prev first', async (t) => {
  const w = world(t);
  fs.mkdirSync(path.dirname(w.out), { recursive: true });
  fs.writeFileSync(w.out, 'old report text\r\n');
  const r = await run(w, [...args(w), '--out', w.out]);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFile(`${w.out}.prev`), 'old report text\r\n');
  assert.ok(readFile(w.out).includes(START));
});

for (const step of ['copyFileSync', 'writeFileSync', 'renameSync']) {
  test(`S10 a failing ${step} exits 1 and leaves the existing report byte-identical`, async (t) => {
    const w = await created(t);
    fs.appendFileSync(w.out, '\r\n## Reading\r\n\r\nkept words\r\n');
    const before = fs.readFileSync(w.out);
    const broken = { ...fs, [step]: () => { throw new Error(`boom ${step}`); } };
    const r = await run(w, [...args(w), '--out', w.out], { fs: broken });
    assert.equal(r.code, 1);
    assert.ok(r.err.includes(`factory-report: write failed: boom ${step}`), r.err);
    assert.ok(fs.readFileSync(w.out).equals(before));
  });
}

test('S10 a changed generated number prints VERIFY FAIL generated block differs', async (t) => {
  const w = await created(t);
  fs.writeFileSync(w.out, readFile(w.out).replace('cost per task | 5.00', 'cost per task | 6.00'));
  const v = await run(w, ['--verify', w.out, '--root', w.root, '--config', w.configPath]);
  assert.equal(v.code, 1);
  assert.ok(v.out.includes('VERIFY FAIL generated block differs'));
});

test('S10 a Reading number absent from the generated block prints VERIFY FAIL number not from script', async (t) => {
  const w = await created(t);
  fs.appendFileSync(w.out, '\r\n## Reading\r\n\r\nWe saved 42% of the cost.\r\n');
  const v = await run(w, ['--verify', w.out, '--root', w.root, '--config', w.configPath]);
  assert.equal(v.code, 1);
  assert.ok(v.out.includes('VERIFY FAIL number not from script: 42%'), v.out);
});

test('S10 a Reading number that only occurs inside a larger number is not from the script', async (t) => {
  const w = await created(t);
  fs.appendFileSync(w.out, '\r\n## Reading\r\n\r\nWe closed 202 tasks.\r\n');
  const v = await run(w, ['--verify', w.out, '--root', w.root, '--config', w.configPath]);
  assert.equal(v.code, 1);
  assert.ok(v.out.includes('VERIFY FAIL number not from script: 202'), v.out);
});

test('S10 --out keeps the text before the start marker and every line after the end marker', async (t) => {
  const w = await created(t);
  const text = readFile(w.out).replace('# Factory report', '# My own title\r\n\r\nnote above the block');
  const reading = '## Reading\r\n\r\nwords only\r\n';
  fs.writeFileSync(w.out, `${text}\r\nA note below the block.\r\n\r\n${reading}`);
  const r = await run(w, [...args(w), '--out', w.out]);
  assert.equal(r.code, 0, r.err);
  const after = readFile(w.out);
  assert.ok(after.startsWith('# My own title\r\n\r\nnote above the block'));
  assert.ok(after.includes(`${END}\r\n\r\nA note below the block.\r\n\r\n${reading}`));
});

test('S10 an --as-of in the future exits 2', async (t) => {
  const w = world(t);
  const r = await run(w, args(w), { now: () => Date.parse('2026-01-09T00:00:00Z') });
  assert.equal(r.code, 2);
  assert.ok(r.err.includes('factory-report: --as-of is in the future'), r.err);
});

test('S10 the same item folder name given twice exits 2', async (t) => {
  const w = world(t, { extra: { 'items-resolved/100 - Alpha': {} } });
  const r = await run(w, args(w, [ALPHA, `items-resolved/${ALPHA}`]));
  assert.equal(r.code, 2);
  assert.ok(r.err.includes(`factory-report: duplicate item name: ${ALPHA}`), r.err);
});

test('S10 usage errors exit 2 with the usage on stderr', async (t) => {
  const w = world(t);
  const cases = [
    ['unknown option', ['--bogus']],
    ['missing --root with no KAIZEN_ITEMS_ROOT', ['--item', ALPHA]],
    ['bad ISO date', ['--root', w.root, '--item', ALPHA, '--as-of', '2026-13-45']],
    ['split not before as-of', ['--root', w.root, '--item', ALPHA, '--as-of', ASOF, '--split', ASOF]],
    ['no --item', ['--root', w.root]],
  ];
  for (const [name, argv] of cases) {
    const r = await run(w, argv);
    assert.equal(r.code, 2, name);
    assert.ok(r.err.includes('usage:'), `${name}: ${r.err}`);
  }
});

// ---------- S11 ----------
const readmePath = fileURLToPath(new URL('./README.md', import.meta.url));
// Names every option and exit code the README does not document.
function readmeGaps(text) {
  const exit = text.split(/^## /m).find((s) => /^Exit codes/i.test(s)) ?? '';
  return [...OPTIONS.filter((o) => !text.includes(o)), ...Object.keys(EXIT_CODES).filter((c) => !exit.includes(`\`${c}\``)).map((c) => `exit code ${c}`)];
}

test('S11 the README documents every option and exit code', () => {
  assert.ok(OPTIONS.length >= 7 && Object.keys(EXIT_CODES).length === 3);
  assert.deepEqual(readmeGaps(fs.readFileSync(readmePath, 'utf8')), []);
});

test('S11 a README with one option removed is rejected by the same check', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-report-readme-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copy = path.join(dir, 'README.md');
  fs.writeFileSync(copy, fs.readFileSync(readmePath, 'utf8').replaceAll('--split', '--removed'));
  assert.deepEqual(readmeGaps(fs.readFileSync(copy, 'utf8')), ['--split']);
});

// ---------- S12 ----------
const verifyArgs = (w) => ['--verify', w.out, '--root', w.root, '--config', w.configPath];
const snapFile = (w) => `${w.out}.snapshot.json`;
const readSnap = (w) => JSON.parse(readFile(snapFile(w)));

test('S12 --verify renders from the saved snapshot, so later changes to the board, exceptions, history and ledger do not matter', async (t) => {
  const w = await created(t);
  const alpha = (rel) => path.join(w.root, ALPHA, rel);
  fs.writeFileSync(alpha('STATUS.md'), STATUS.replace('| P4 Fourth fix | pending |', '| P4 Fourth fix | done |'));
  fs.writeFileSync(alpha('EXCEPTIONS.md'), EXCEPTIONS);
  fs.appendFileSync(alpha('metrics/ledger.jsonl'), jl([audit('P3', day(8), 4)]));
  const history = withHistory({ item: ALPHA, task: 'P1', set: { costUsd: 99, tokens: 999 } });
  const v = await run(w, verifyArgs(w), { history });
  assert.equal(v.code, 0, v.out + v.err);
  assert.ok(v.out.includes(`VERIFY OK ${w.out} (snapshot)`), v.out);
  // The same changes do change a live rebuild, so the test above proves the snapshot was used.
  fs.rmSync(snapFile(w));
  const live = await run(w, verifyArgs(w), { history });
  assert.equal(live.code, 1);
  assert.ok(live.out.includes('VERIFY FAIL generated block differs'), live.out);
});

test('S12 --out writes <file>.snapshot.json with the inputs and no absolute item folder path', async (t) => {
  const w = await created(t);
  const text = readFile(snapFile(w));
  const snap = JSON.parse(text);
  assert.equal(snap.asOf, '2026-01-10T00:00:00.000Z');
  assert.equal(snap.split, '2026-01-05T00:00:00.000Z');
  assert.deepEqual(snap.items, [ALPHA, BETA]);
  assert.deepEqual(snap.config.score, CONFIG.score);
  assert.deepEqual(snap.config.auditor_roles, CONFIG.auditor_roles);
  assert.deepEqual(snap.parts.map((p) => p.label), [ALPHA, BETA]);
  const alpha = snap.parts[0];
  assert.equal(alpha.hasLedger, true);
  assert.equal(alpha.rows.some((r) => r.time > ASOF.replace('Z', '.000Z')), false, 'only rows up to the as-of');
  assert.equal(alpha.closed.length, 4);
  assert.equal(alpha.board.rows.length, 4);
  for (const needle of [w.root, w.base, path.resolve(w.root, ALPHA), JSON.stringify(path.resolve(w.root, ALPHA)).slice(1, -1)]) assert.ok(!text.includes(needle), `path in snapshot: ${needle}`);
});

test('S12 the audit fix data of a task is saved, so a later audit file change does not matter', async (t) => {
  const w = world(t, { alpha: withAudits(alphaRows(), { 'audits/P1-validator.md': 'F1 CONFIRMED: sample defect. Fix: sample change' }) });
  const first = await run(w, [...args(w), '--out', w.out]);
  assert.equal(first.code, 0, first.err);
  assert.ok(readFile(w.out).includes('F1 CONFIRMED: sample defect. Fix: sample change'));
  fs.writeFileSync(path.join(w.root, ALPHA, 'audits/P1-validator.md'), 'F9 CONFIRMED: changed later');
  fs.writeFileSync(path.join(w.root, ALPHA, 'audits/P1-codex.md'), 'F8 CONFIRMED: new file');
  const v = await run(w, verifyArgs(w));
  assert.equal(v.code, 0, v.out + v.err);
  assert.ok(v.out.includes('(snapshot)'));
});

test('S12 a snapshot whose as-of, split or items differ from the report header fails', async (t) => {
  for (const [field, value] of [['asOf', '2026-01-09T00:00:00.000Z'], ['split', '2026-01-04T00:00:00.000Z'], ['items', [BETA, ALPHA]]]) {
    const w = await created(t);
    fs.writeFileSync(snapFile(w), JSON.stringify({ ...readSnap(w), [field]: value }));
    const v = await run(w, verifyArgs(w));
    assert.equal(v.code, 1, field);
    assert.ok(v.out.includes('VERIFY FAIL snapshot does not match the report'), `${field}: ${v.out}`);
  }
});

test('S12 an unreadable or invalid snapshot prints VERIFY FAIL bad snapshot', async (t) => {
  for (const bad of ['{not json', 'null', '']) {
    const w = await created(t);
    fs.writeFileSync(snapFile(w), bad);
    const v = await run(w, verifyArgs(w));
    assert.equal(v.code, 1, JSON.stringify(bad));
    assert.ok(/VERIFY FAIL bad snapshot: \S/.test(v.out), `${JSON.stringify(bad)}: ${v.out}`);
  }
  const w = await created(t);
  fs.rmSync(snapFile(w));
  fs.mkdirSync(snapFile(w));
  const dir = await run(w, verifyArgs(w));
  assert.equal(dir.code, 1);
  assert.ok(dir.out.includes('VERIFY FAIL bad snapshot:'), dir.out);
});

test('S12 a hand-changed number in the block still fails when a snapshot is present', async (t) => {
  const w = await created(t);
  fs.writeFileSync(w.out, readFile(w.out).replace('cost per task | 5.00', 'cost per task | 6.00'));
  const v = await run(w, verifyArgs(w));
  assert.equal(v.code, 1);
  assert.ok(v.out.includes('VERIFY FAIL generated block differs'), v.out);
});

test('S12 a Reading number not from the script still fails when a snapshot is present', async (t) => {
  const w = await created(t);
  fs.appendFileSync(w.out, '\r\n## Reading\r\n\r\nWe saved 42% of the cost.\r\n');
  const v = await run(w, verifyArgs(w));
  assert.equal(v.code, 1);
  assert.ok(v.out.includes('VERIFY FAIL number not from script: 42%'), v.out);
});

test('S12 with no snapshot file --verify rebuilds from live data and prints (live)', async (t) => {
  const w = await created(t);
  fs.rmSync(snapFile(w));
  const v = await run(w, verifyArgs(w));
  assert.equal(v.code, 0, v.out + v.err);
  assert.ok(v.out.includes(`VERIFY OK ${w.out} (live)`), v.out);
});

test('S12 a second --out copies the old snapshot to <file>.snapshot.json.prev', async (t) => {
  const w = await created(t);
  assert.equal(fs.existsSync(`${snapFile(w)}.prev`), false);
  const first = readFile(snapFile(w));
  const again = await run(w, [...args(w), '--out', w.out], { history: withHistory({ item: ALPHA, task: 'P1', set: { costUsd: 50 } }) });
  assert.equal(again.code, 0, again.err);
  assert.equal(readFile(`${snapFile(w)}.prev`), first);
  assert.notEqual(readFile(snapFile(w)), first);
  const v = await run(w, verifyArgs(w));
  assert.equal(v.code, 0, v.out + v.err);
});

for (const step of ['writeFileSync', 'renameSync']) {
  test(`S12 a failing ${step} of the snapshot exits 1 and leaves the report and the old snapshot byte-identical`, async (t) => {
    const w = await created(t);
    fs.appendFileSync(w.out, '\r\n## Reading\r\n\r\nkept words\r\n');
    const [report, snap] = [fs.readFileSync(w.out), fs.readFileSync(snapFile(w))];
    const broken = { ...fs, [step]: (from, ...rest) => { if (String(from).endsWith('.snapshot.json.tmp')) throw new Error(`boom ${step}`); return fs[step](from, ...rest); } };
    const r = await run(w, [...args(w), '--out', w.out], { fs: broken, history: withHistory({ item: ALPHA, task: 'P1', set: { costUsd: 50 } }) });
    assert.equal(r.code, 1);
    assert.ok(r.err.includes(`factory-report: write failed: boom ${step}`), r.err);
    assert.ok(fs.readFileSync(w.out).equals(report));
    assert.ok(fs.readFileSync(snapFile(w)).equals(snap));
    assert.equal(fs.existsSync(`${snapFile(w)}.tmp`), false);
  });
}

test('S12 the block sentence says the inputs are read when the report is generated and saved by --out', async (t) => {
  const report = await build(world(t));
  assert.ok(report.includes('are read when the report is generated, and --out saves them in <file>.snapshot.json for --verify.'));
});

test('S12 the README documents the snapshot file, the two OK lines and the two new FAIL messages', () => {
  const text = fs.readFileSync(readmePath, 'utf8');
  for (const needle of ['.snapshot.json', 'VERIFY OK <file> (snapshot)', 'VERIFY OK <file> (live)', 'VERIFY FAIL snapshot does not match the report', 'VERIFY FAIL bad snapshot']) assert.ok(text.includes(needle), needle);
  assert.doesNotMatch(text, /`--verify` fails until the report is rewritten/);
  for (const needle of ['copy `<file>.prev` over `<file>`', 'copy `<file>.snapshot.json.prev` over `<file>.snapshot.json`', 'delete `<file>.snapshot.json`', 'Undo a first creation: delete `<file>` and `<file>.snapshot.json`', 'adds no folder path of its own']) assert.ok(text.includes(needle), needle);
  assert.doesNotMatch(text, /No absolute item folder path is stored/);
});

test('S12 the snapshot file is written with CRLF line endings only and --verify still parses it', async (t) => {
  const w = await created(t);
  const text = readFile(snapFile(w));
  assert.ok(text.includes('\r\n'));
  assert.doesNotMatch(text, /(^|[^\r])\n/);
  const v = await run(w, verifyArgs(w));
  assert.equal(v.code, 0, v.out + v.err);
  assert.ok(v.out.includes('(snapshot)'), v.out);
});

test('S12 a report rename that fails after the snapshot rename puts the old snapshot back', async (t) => {
  const w = await created(t);
  const [report, snap] = [fs.readFileSync(w.out), fs.readFileSync(snapFile(w))];
  const broken = { ...fs, renameSync: (from, ...rest) => { if (String(from).endsWith('FACTORY-REPORT.md.tmp')) throw new Error('boom report'); return fs.renameSync(from, ...rest); } };
  const r = await run(w, [...args(w), '--out', w.out], { fs: broken, history: withHistory({ item: ALPHA, task: 'P1', set: { costUsd: 50 } }) });
  assert.equal(r.code, 1);
  assert.ok(r.err.includes('factory-report: write failed: boom report'), r.err);
  assert.ok(fs.readFileSync(w.out).equals(report));
  assert.ok(fs.readFileSync(snapFile(w)).equals(snap));
  assert.equal(fs.existsSync(`${w.out}.tmp`), false);
  assert.equal(fs.existsSync(`${snapFile(w)}.tmp`), false);
  const v = await run(w, verifyArgs(w));
  assert.equal(v.code, 0, v.out + v.err);
});

test('S12 a report rename that fails on a first creation leaves neither the report nor the snapshot', async (t) => {
  const w = world(t);
  const broken = { ...fs, renameSync: (from, ...rest) => { if (String(from).endsWith('FACTORY-REPORT.md.tmp')) throw new Error('boom report'); return fs.renameSync(from, ...rest); } };
  const r = await run(w, [...args(w), '--out', w.out], { fs: broken });
  assert.equal(r.code, 1);
  assert.ok(r.err.includes('factory-report: write failed: boom report'), r.err);
  assert.equal(fs.existsSync(w.out), false);
  assert.equal(fs.existsSync(snapFile(w)), false);
  assert.deepEqual(fs.readdirSync(path.dirname(w.out)), []);
});

test('S12 a stale <file>.snapshot.json.prev is removed when the old report has no snapshot', async (t) => {
  const w = await created(t);
  fs.rmSync(snapFile(w));
  fs.writeFileSync(`${snapFile(w)}.prev`, 'stale');
  const r = await run(w, [...args(w), '--out', w.out]);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.existsSync(`${snapFile(w)}.prev`), false);
  assert.equal(fs.existsSync(snapFile(w)), true);
});

test('S12 a failing snapshot rename leaves no <file>.tmp either', async (t) => {
  const w = await created(t);
  const broken = { ...fs, renameSync: (from, ...rest) => { if (String(from).endsWith('.snapshot.json.tmp')) throw new Error('boom rename'); return fs.renameSync(from, ...rest); } };
  const r = await run(w, [...args(w), '--out', w.out], { fs: broken });
  assert.equal(r.code, 1);
  assert.equal(fs.existsSync(`${w.out}.tmp`), false);
  assert.equal(fs.existsSync(`${snapFile(w)}.tmp`), false);
});

test('S12 a snapshot with a matching header but no parts prints VERIFY FAIL bad snapshot', async (t) => {
  const w = await created(t);
  const { parts, ...rest } = readSnap(w);
  fs.writeFileSync(snapFile(w), JSON.stringify(rest));
  const v = await run(w, verifyArgs(w));
  assert.equal(v.code, 1);
  assert.ok(/VERIFY FAIL bad snapshot: \S/.test(v.out), v.out + v.err);
});
