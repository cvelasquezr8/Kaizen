import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReport } from './report.mjs';
import { record, readLedger, MEASURE_FIELDS } from './ledger.mjs';
import { readHistory } from './history.mjs';
import { taskScores, firstPassYield } from './score.mjs';
import { loadConfig } from './session.mjs';
import { buildWeek } from './week.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));
const template = fileURLToPath(new URL('../../templates/metrics-report.md', import.meta.url));
const SECTIONS = ['Totals', 'Per session', 'Per role', 'Per task and round', 'Estimate vs actual', 'Codex', 'Quality per task', 'First-pass yield', 'Metrics coverage', 'Where tokens went', 'Which steps paid off', 'Score formula'];
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const asst = (id, model, input, { output = 0, ts } = {}) => JSON.stringify({
  type: 'assistant', timestamp: ts,
  message: { id, model, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed: 'standard' } },
});
const costState = (total, models) => JSON.stringify({ type: 'cost-state', totalCostUSD: total, modelUsage: Object.fromEntries(Object.entries(models).map(([m, c]) => [m, { costUSD: c }])) });

// <home>/projects/proj/<id>.jsonl plus subagents { agentId: { role, description, lines } }.
function makeSession(home, id, mainLines, agents = {}) {
  const proj = path.join(home, 'projects', 'proj');
  fs.mkdirSync(path.join(proj, id, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(proj, `${id}.jsonl`), mainLines.join('\n') + '\n');
  for (const [a, { role, description, lines }] of Object.entries(agents)) {
    fs.writeFileSync(path.join(proj, id, 'subagents', `agent-${a}.jsonl`), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(proj, id, 'subagents', `agent-${a}.meta.json`), JSON.stringify({ agentType: role, description }));
  }
}

// Costs at the config prices: main $4.00; T1/r1 = worker 3.00 + validator 1.00 + verifier 0.20; T1/r2 validator 1.00;
// untagged worker 0.20, moved to T2/r1 by a tag row. Total 9.40, Claude Code reported 9.00.
function fixture(t, { withState = true } = {}) {
  const base = scratch(t);
  const home = path.join(base, 'claude');
  const item = path.join(base, '042 Sample item');
  fs.mkdirSync(item);
  const main = [asst('m1', OPUS, 1e6)];
  if (withState) main.push(costState(9, { [OPUS]: 4, [SONNET]: 5 }));
  makeSession(home, 'sess-a', main, {
    w1: { role: 'worker', description: '[T1/r1] build the feature', lines: [asst('a1', SONNET, 1e6, { output: 1e5 })] },
    v1: { role: 'validator', description: '[T1/r1] audit', lines: [asst('b1', SONNET, 5e5)] },
    v2: { role: 'validator', description: '[T1/r2] recheck', lines: [asst('c1', SONNET, 5e5)] },
    fv: { role: 'finding-verifier', description: '[T1/r1] verify', lines: [asst('d1', SONNET, 1e5)] },
    u1: { role: 'worker', description: 'misc chore', lines: [asst('e1', SONNET, 1e5)] },
  });
  const log = path.join(base, 'codex.log');
  fs.writeFileSync(log, 'model: gpt-synth-1\ncodex-audit: account=main\ntokens used\n134,333\ndone\n');
  record(item, 'session', { id: 'sess-a' });
  record(item, 'session', { id: 'sess-gone' });
  record(item, 'tag', { agent: 'u1', task: 'T2', round: 1 });
  const audit = (auditor, round, confirmed, extra = {}) => record(item, 'audit', { task: 'T1', round, auditor, reported: 3, unique: 3, confirmed, refuted: 0, unproven: 0, ...extra });
  audit('validator', 1, 2, { found_confirmed: 2 });
  audit('codex', 1, 1, { found_confirmed: 1 });
  audit('verifier', 1, 2);
  audit('validator', 2, 0);
  record(item, 'codex', { task: 'T1', round: 1, log });
  record(item, 'tdd', { task: 'T1', red: 'yes', green: 'yes', tests_added: 7 });
  record(item, 'correction', { task: 'T1', round: 2 });
  record(item, 'escaped', { task: 'T1', note: 'late defect' });
  return { base, home, item };
}

const section = (md, name) => {
  const m = new RegExp(`^## ${name}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(md);
  assert.ok(m, `section ${name} missing`);
  return m[1];
};
const rows = (text) => text.split('\n').filter((l) => l.startsWith('|')).map((l) => l.slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim())).filter((r, i) => i !== 1 || !/^-+$/.test(r[0]));
const header = (text) => rows(text)[0].join(' | ');
const body = (text) => rows(text).slice(1);

function judgeHome(base, item, text) {
  const home = path.join(base, 'judge-home');
  fs.mkdirSync(path.join(home, 'scores'), { recursive: true });
  fs.writeFileSync(path.join(home, 'scores', `${item}.md`), text);
  return home;
}
const SCORES = '# Scores: 042 Sample item\r\n\r\n| Time | Task | Run | Value |\r\n| --- | --- | --- | --- |\r\n| 2026-12-11T10:00:00.000Z | T1 | r1 | JV-4417 |\r\n| not a score line\r\n| 2026-12-11T11:00:00.000Z | T1 | r2 | JV-9023 |\r\n';

test('every section is present, in order, with the exact table headers', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  const found = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(found.filter((h) => SECTIONS.includes(h)), SECTIONS);
  assert.match(markdown, /^# Metrics report: 042 Sample item$/m);
  assert.match(markdown, /^Prices: .*claude-api skill/m);
  assert.match(markdown, /^Sessions: 2$/m);
  assert.equal(header(section(markdown, 'Per session')), 'Session | Responses | Input | Output | Cache read | Cache write 5m | Cache write 1h | Cost | Claude Code reported');
  assert.equal(header(section(markdown, 'Per role')), 'Role | Agents | Responses | Input | Output | Cache read | Cache write 5m | Cache write 1h | Cost | Share');
  assert.equal(header(section(markdown, 'Per task and round')), 'Task | Round | Agents | Responses | Input | Output | Cache read | Cache write 5m | Cache write 1h | Cost | Share | Setting');
  assert.equal(header(section(markdown, 'Codex')), 'Task | Round | Tokens | Model | Account | Cost');
  assert.equal(header(section(markdown, 'Quality per task')), 'Task | Confirmed | Rounds | Escaped | Score | RED | GREEN | Tests added | Judge');
  assert.match(section(markdown, 'Which steps paid off'), /^\| Auditor \| Audit rows \| Confirmed found \| Claude cost \| Cost per confirmed \|$/m);
  assert.match(section(markdown, 'Which steps paid off'), /^\| Round \| Agents \| Cost \| Confirmed \|$/m);
});

test('the template holds a Read when line and the same section headings in report order', async (t) => {
  const text = fs.readFileSync(template, 'utf8');
  assert.match(text, /^Read when:/m);
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  const heads = (s) => [...s.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(heads(text).filter((h) => SECTIONS.includes(h)), SECTIONS);
  assert.deepEqual(heads(text), [...SECTIONS, 'Missing sessions', 'Ledger problems']);
  assert.ok(heads(markdown).every((h) => heads(text).includes(h)));
});

test('totals: token row, one total cost line, Claude Code reported and unattributed', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  const totals = section(markdown, 'Totals');
  assert.equal(header(totals), 'Responses | Input | Output | Cache read | Cache write 5m | Cache write 1h');
  assert.deepEqual(body(totals), [['6', '3,200,000', '100,000', '0', '0', '0']]);
  assert.equal(totals.match(/^Total cost:/gm).length, 1);
  assert.match(totals, /^Total cost: \$9\.40 \(Claude Code reported \$9\.00, unattributed \$-0\.40\)$/m);
});

test('per-task cost equals the sum of that task\'s agents, and tag rows move an untagged agent', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  const perTask = body(section(markdown, 'Per task and round'));
  const cell = (task, round) => perTask.find((r) => r[0] === task && r[1] === round);
  assert.equal(cell('T1', '1')[9], '$4.20');
  assert.equal(cell('T1', '2')[9], '$1.00');
  assert.equal(cell('T2', '1')[9], '$0.20');
  assert.equal(cell('untagged', '-')[9], '$4.00');
  assert.equal(cell('T1', '1')[2], '3');
  assert.equal(cell('T1', '1')[10], '44.7%');
  const topTasks = rows(section(markdown, 'Where tokens went').split('\n\n').find((b) => b.startsWith('| Task |')));
  assert.deepEqual(topTasks.find((r) => r[0] === 'T1'), ['T1', '2,200,000', '$5.20', '55.3%']);
});

test('per session and per role rows carry tokens, cost and share', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  assert.deepEqual(body(section(markdown, 'Per session'))[0], ['sess-a', '6', '3,200,000', '100,000', '0', '0', '0', '$9.40', '$9.00']);
  const roles = body(section(markdown, 'Per role'));
  assert.deepEqual(roles.find((r) => r[0] === 'validator'), ['validator', '2', '2', '1,000,000', '0', '0', '0', '0', '$2.00', '21.3%']);
  assert.equal(roles.find((r) => r[0] === 'orchestrator')[9], '42.6%');
});

test('quality per task: raw counts, score, tdd, codex tokens, first-pass yield and the formula', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  assert.deepEqual(body(section(markdown, 'Quality per task')), [['T1', '2', '2', '1', '20', 'yes', 'yes', '7', 'hidden until close']]);
  assert.deepEqual(body(section(markdown, 'Codex')), [['T1', '1', '134,333', 'gpt-synth-1', 'main', 'n/a']]);
  assert.match(section(markdown, 'First-pass yield'), /0\.0%/);
  assert.match(section(markdown, 'Score formula'), /100.*15.*20.*30.*0/s);
});

test('which steps paid off: per auditor with its role cost and per round', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  const paid = section(markdown, 'Which steps paid off');
  const [auditors, rounds] = paid.split('\n\n').filter((b) => b.startsWith('|'));
  assert.deepEqual(body(auditors), [
    ['validator', '2', '2 (1 unknown)', '$2.00', 'n/a'],
    ['codex', '1', '1', 'n/a', 'n/a'],
    ['verifier', '1', 'n/a', '$0.20', 'n/a'],
  ]);
  assert.deepEqual(body(rounds), [['1', '4', '$4.40', '2'], ['2', '1', '$1.00', '0']]);
});

test('judge cells say hidden until close and no judge value appears without --close', async (t) => {
  const { base, home, item } = fixture(t);
  const jh = judgeHome(base, '042 Sample item', SCORES);
  const { markdown } = await buildReport(item, { claudeHome: home, judgeHome: jh });
  assert.equal(body(section(markdown, 'Quality per task'))[0][8], 'hidden until close');
  assert.doesNotMatch(markdown, /JV-|judge: no scores/);
});

test('with --close the last judge value per task shows and a bad judge line is skipped', async (t) => {
  const { base, home, item } = fixture(t);
  const jh = judgeHome(base, '042 Sample item', SCORES);
  const { markdown } = await buildReport(item, { close: true, claudeHome: home, judgeHome: jh });
  assert.equal(body(section(markdown, 'Quality per task'))[0][8], 'JV-9023');
  assert.doesNotMatch(markdown, /JV-4417/);
  const other = judgeHome(base, 'other-name', SCORES);
  const r = await buildReport(item, { close: true, judgeItem: 'other-name', claudeHome: home, judgeHome: other });
  assert.equal(body(section(r.markdown, 'Quality per task'))[0][8], 'JV-9023');
});

test('with --close and no score file the report says judge: no scores', async (t) => {
  const { base, home, item } = fixture(t);
  const { markdown } = await buildReport(item, { close: true, claudeHome: home, judgeHome: path.join(base, 'empty-judge-home') });
  assert.match(markdown, /^judge: no scores$/m);
  assert.equal(body(section(markdown, 'Quality per task'))[0][8], 'no scores');
});

test('a judge item name that is a path is refused', async (t) => {
  const { home, item } = fixture(t);
  await assert.rejects(buildReport(item, { close: true, judgeItem: '../x', claudeHome: home }), /judge item/);
});

test('missing session is listed and the report still renders', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  const missing = section(markdown, 'Missing sessions');
  assert.match(missing, /sess-gone/);
  assert.match(missing, /session not found/);
  assert.match(markdown, /^## Quality per task$/m);
  assert.doesNotMatch(markdown, /## Ledger problems/);
});

test('bad line in the ledger is listed with its line number and the rest is used', async (t) => {
  const { home, item } = fixture(t);
  const file = path.join(item, 'metrics', 'ledger.jsonl');
  const count = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
  fs.appendFileSync(file, '{not json\n');
  const { markdown } = await buildReport(item, { claudeHome: home });
  assert.match(section(markdown, 'Ledger problems'), new RegExp(`line ${count + 1}\\b`));
  assert.equal(body(section(markdown, 'Quality per task'))[0][0], 'T1');
});

test('snapshot suffix: responses after the last cost-state are reported apart', async (t) => {
  const base = scratch(t);
  const item = path.join(base, 'item');
  fs.mkdirSync(item);
  makeSession(path.join(base, 'home'), 'sess-s', [asst('m1', OPUS, 1e6, { ts: '2026-12-01T10:00:00.000Z' }), costState(4, { [OPUS]: 4 }), asst('m2', OPUS, 1e6, { ts: '2026-12-01T11:00:00.000Z' })]);
  record(item, 'session', { id: 'sess-s' });
  const { markdown } = await buildReport(item, { claudeHome: path.join(base, 'home') });
  assert.match(markdown, /^Total cost: \$8\.00 \(Claude Code reported \$4\.00, unattributed \$0\.00\) after its last snapshot: \$4\.00$/m);
});

test('no cost-state prints n/a for reported and unattributed; an unpriced model prints n/a cost', async (t) => {
  const base = scratch(t);
  const item = path.join(base, 'item');
  fs.mkdirSync(item);
  makeSession(path.join(base, 'home'), 'sess-n', [asst('m1', 'claude-unknown-9', 1e6)]);
  record(item, 'session', { id: 'sess-n' });
  const { markdown } = await buildReport(item, { claudeHome: path.join(base, 'home') });
  assert.match(markdown, /^Total cost: n\/a \(Claude Code reported n\/a, unattributed n\/a\) no cost-state: 1 session\(s\), n\/a$/m);
  assert.deepEqual(body(section(markdown, 'Per session'))[0].slice(7), ['n/a', 'n/a']);
});

test('an item with no ledger renders every section with empty tables', async (t) => {
  const item = path.join(scratch(t), 'empty item');
  fs.mkdirSync(item);
  const { markdown } = await buildReport(item, {});
  for (const s of SECTIONS) section(markdown, s);
  assert.match(markdown, /^Sessions: 0$/m);
  assert.match(markdown, /^First-pass yield: n\/a$/m);
  assert.equal(section(markdown, 'Estimate vs actual').trim(), 'No task rows.');
});

// Item with one tagged worker per task that has an actual (minutes of 1-minute-spaced responses).
// spec: { task, type, est (minutes; null = estimate with no active time; omit for none) or estMs, act (minutes) or actMs
// (one gap of that length; omit both for no actual), taskBackfilled, closeBackfilled }
function estimateFixture(t, specs) {
  const base = scratch(t);
  const home = path.join(base, 'claude');
  const item = path.join(base, '042 Sample item');
  fs.mkdirSync(item);
  const active = (id, offsets) => offsets.map((o, i) => asst(`${id}-${i}`, SONNET, 1, { ts: new Date(Date.UTC(2026, 11, 1, 10, 0, 0) + o).toISOString() }));
  const offsetsOf = (s) => (s.actMs !== undefined ? [0, s.actMs] : Array.from({ length: s.act + 1 }, (_, i) => i * 60000));
  const agents = Object.fromEntries(specs.filter((s) => s.act !== undefined || s.actMs !== undefined).map((s) => [`w${s.task}`, { role: 'worker', description: `[${s.task}/r1] build`, lines: active(s.task, offsetsOf(s)) }]));
  makeSession(home, 'sess-e', [asst('m1', OPUS, 1)], agents);
  record(item, 'session', { id: 'sess-e' });
  for (const s of specs) {
    const fields = { task: s.task, type: s.type };
    if (s.est !== undefined || s.estMs !== undefined) fields.estimate = { activeMs: s.estMs ?? (s.est === null ? null : s.est * 60000), wallMs: null, tokens: 0, costUsd: 0 };
    if (s.taskBackfilled) fields.backfilled = 'yes';
    record(item, 'task', fields);
    if (s.closeBackfilled !== undefined) record(item, 'close', s.closeBackfilled ? { task: s.task, backfilled: 'yes' } : { task: s.task });
  }
  return { home, item };
}
const estimateSection = async (t, specs) => {
  const { home, item } = estimateFixture(t, specs);
  return section((await buildReport(item, { claudeHome: home })).markdown, 'Estimate vs actual');
};

test('error % per task (est 100, act 150 -> 50%)', async (t) => {
  const text = await estimateSection(t, [{ task: 'T1', type: 'tool', est: 100, act: 150 }]);
  const [perTask, perType] = text.trim().split(/\n\n/);
  assert.equal(header(perTask), 'Task | Type | Estimate active | Actual active | Error | Estimate wall | Actual wall | Wall error');
  assert.deepEqual(body(perTask), [['T1', 'tool', '100m', '150m', '50%', 'no estimate', 'n/a', 'no estimate']]);
  assert.deepEqual(body(perType), [['tool', '50%', '1']]);
});

test('estimate 0 -> n/a', async (t) => {
  const text = await estimateSection(t, [{ task: 'T1', type: 'tool', est: 0, act: 5 }]);
  assert.deepEqual(body(text)[0].slice(0, 5), ['T1', 'tool', '0m', '5m', 'n/a']);
  assert.match(text, /^No calibration data\.$/m);
});

test('no estimate', async (t) => {
  const text = await estimateSection(t, [{ task: 'T1', type: 'tool', act: 5 }]);
  assert.deepEqual(body(text).map((r) => r.slice(0, 5)), [['T1', 'tool', 'no estimate', '5m', 'no estimate']]);
  assert.match(text, /^No calibration data\.$/m);
});

test('actual unknown -> n/a', async (t) => {
  const text = await estimateSection(t, [{ task: 'T2', type: 'bugfix', est: 10 }]);
  assert.deepEqual(body(text).map((r) => r.slice(0, 5)), [['T2', 'bugfix', '10m', 'n/a', 'n/a']]);
  assert.match(text, /^No calibration data\.$/m);
});

test('estimate with null activeMs -> no estimate', async (t) => {
  const text = await estimateSection(t, [{ task: 'T1', type: 'tool', est: null, act: 1 }]);
  assert.deepEqual(body(text).map((r) => r.slice(0, 5)), [['T1', 'tool', 'no estimate', '1m', 'no estimate']]);
});

test('actual sums durations across rounds and sessions', async (t) => {
  const base = scratch(t);
  const home = path.join(base, 'claude');
  const item = path.join(base, '042 Sample item');
  fs.mkdirSync(item);
  const at = (id, min) => [asst(`${id}-0`, SONNET, 1, { ts: '2026-12-01T10:00:00.000Z' }), asst(`${id}-1`, SONNET, 1, { ts: new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString() })];
  makeSession(home, 'sess-1', [asst('m1', OPUS, 1)], { w1: { role: 'worker', description: '[T1/r1] build', lines: at('a', 1) } });
  makeSession(home, 'sess-2', [asst('m2', OPUS, 1)], { w2: { role: 'worker', description: '[T1/r2] fix', lines: at('b', 2) } });
  record(item, 'session', { id: 'sess-1' });
  record(item, 'session', { id: 'sess-2' });
  record(item, 'task', { task: 'T1', type: 'tool', estimate: { activeMs: 180000, wallMs: null, tokens: 0, costUsd: 0 } });
  const text = section((await buildReport(item, { claudeHome: home })).markdown, 'Estimate vs actual');
  assert.deepEqual(body(text.trim().split(/\n\n/)[0]).map((r) => r.slice(0, 5)), [['T1', 'tool', '3m', '3m', '0%']]);
});

test('minutes are rounded', async (t) => {
  const text = await estimateSection(t, [{ task: 'T1', type: 'tool', estMs: 96000, actMs: 156000 }]);
  assert.deepEqual(body(text.trim().split(/\n\n/)[0]).map((r) => r.slice(0, 5)), [['T1', 'tool', '2m', '3m', '63%']]);
});

// Wall time comes from the ledger alone: the close time minus the task's earliest other non-backfilled row.
test('wall columns: estimate wall, actual wall and wall error from the ledger rows', async (t) => {
  const item = path.join(scratch(t), '042 Sample item');
  fs.mkdirSync(path.join(item, 'metrics'), { recursive: true });
  const wall = (m) => ({ activeMs: null, wallMs: m * 60000, tokens: null, costUsd: null });
  const rowsOf = [
    { kind: 'tag', time: '2026-12-01T10:00:00Z', agent: 'a1', task: 'C1', round: 1 },
    { kind: 'task', time: '2026-12-01T10:10:00Z', task: 'C1', type: 'tool', estimate: wall(75) },
    { kind: 'close', time: '2026-12-01T11:00:00Z', task: 'C1' },
    { kind: 'tag', time: '2026-12-01T10:00:00Z', agent: 'a2', task: 'C2', round: 1 },
    { kind: 'close', time: '2026-12-01T10:30:00Z', task: 'C2' },
    { kind: 'task', time: '2026-12-01T10:00:00Z', task: 'C3', type: 'tool', estimate: wall(60) },
    { kind: 'close', time: '2026-12-01T12:00:00Z', task: 'C3', backfilled: 'yes' },
    { kind: 'task', time: '2026-12-01T10:00:00Z', task: 'C4', type: 'tool', estimate: wall(60) },
  ];
  fs.writeFileSync(path.join(item, 'metrics', 'ledger.jsonl'), rowsOf.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const text = section((await buildReport(item, { claudeHome: path.join(scratch(t), 'none') })).markdown, 'Estimate vs actual');
  const wallCells = Object.fromEntries(body(text.trim().split(/\n\n/)[0]).map((r) => [r[0], r.slice(5)]));
  assert.deepEqual(wallCells.C1, ['75m', '60m', '-20%']);
  assert.equal(wallCells.C2, undefined,'a close without a task row has no row in the estimate table');
  assert.deepEqual(wallCells.C3, ['60m', 'n/a', 'n/a'], 'a backfilled close has no actual wall');
  assert.deepEqual(wallCells.C4, ['60m', 'n/a', 'n/a'], 'a task that is not closed has no actual wall');
});

test('calibration median uses nearest rank on even counts', async (t) => {
  const text = await estimateSection(t, [{ task: 'T1', type: 'tool', est: 100, act: 110 }, { task: 'T2', type: 'tool', est: 100, act: 150 }]);
  assert.deepEqual(body(text.trim().split(/\n\n/)[1]), [['tool', '10%', '2']]);
});

test('per-type median absolute error skips backfilled', async (t) => {
  const text = await estimateSection(t, [
    { task: 'T3', type: 'tool', est: 100, act: 110 },
    { task: 'T1', type: 'tool', est: 100, act: 150 },
    { task: 'T2', type: 'tool', est: 100, act: 80, closeBackfilled: false },
    { task: 'T4', type: 'tool', est: 10, act: 50, taskBackfilled: true },
    { task: 'T5', type: 'tool', est: 10, act: 40, closeBackfilled: true },
    { task: 'T10', type: 'bugfix', est: 20, act: 30 },
  ]);
  const [perTask, perType] = text.trim().split(/\n\n/);
  assert.deepEqual(body(perTask).map((r) => r[0]), ['T1', 'T2', 'T3', 'T4', 'T5', 'T10']);
  assert.equal(header(perType), 'Type | Median absolute error | Tasks');
  assert.deepEqual(body(perType), [['bugfix', '50%', '1'], ['tool', '20%', '3']]);
});

test('buildReport writes the file METRICS-REPORT.md with the returned markdown', async (t) => {
  const { home, item } = fixture(t);
  const { markdown, file } = await buildReport(item, { claudeHome: home });
  assert.equal(file, path.join(item, 'METRICS-REPORT.md'));
  assert.equal(fs.readFileSync(file, 'utf8'), markdown);
});

test('CLI record refusal exits 2 and writes nothing', (t) => {
  const item = scratch(t);
  const r = spawnSync(process.execPath, [metrics, 'record', item, 'audit', 'task=T1'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^ledger: /);
  assert.equal(fs.existsSync(path.join(item, 'metrics', 'ledger.jsonl')), false);
});

test('CLI record appends a row and report writes the file, honouring --out, --close and --judge-item', (t) => {
  const { base, home, item } = fixture(t);
  const jh = judgeHome(base, 'alias', SCORES);
  const env = { ...process.env, KAIZEN_JUDGE_HOME: jh };
  const cli = (...a) => spawnSync(process.execPath, [metrics, ...a], { encoding: 'utf8', env });
  assert.equal(cli('record', item, 'escaped', 'task=T1', 'note=second').status, 0);
  const plain = cli('report', item, '--claude-home', home);
  assert.equal(plain.status, 0, plain.stderr);
  const file = path.join(item, 'METRICS-REPORT.md');
  assert.match(fs.readFileSync(file, 'utf8'), /hidden until close/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /JV-/);
  const out = path.join(base, 'out.md');
  const closed = cli('report', item, '--close', '--judge-item', 'alias', '--claude-home', home, '--out', out);
  assert.equal(closed.status, 0, closed.stderr);
  assert.match(fs.readFileSync(out, 'utf8'), /JV-9023/);
  assert.equal(cli('report', path.join(base, 'nope'), '--claude-home', home).status, 1);
  assert.equal(cli('report').status, 1);
});

test('V1 partial cost-state coverage: reported and unattributed use only sessions with a cost-state, the rest is listed', async (t) => {
  const base = scratch(t);
  const item = path.join(base, 'item');
  const home = path.join(base, 'home');
  fs.mkdirSync(item);
  makeSession(home, 'sess-a', [asst('m1', OPUS, 1e6, { ts: '2026-12-01T10:00:00.000Z' }), costState(4, { [OPUS]: 4 }), asst('m2', OPUS, 1e6, { ts: '2026-12-01T11:00:00.000Z' })]);
  makeSession(home, 'sess-b', [asst('m1', SONNET, 1e6)]);
  record(item, 'session', { id: 'sess-a' });
  record(item, 'session', { id: 'sess-b' });
  const { markdown } = await buildReport(item, { claudeHome: home });
  assert.match(markdown, /^Total cost: \$10\.00 \(Claude Code reported \$4\.00, unattributed \$0\.00\) after its last snapshot: \$4\.00 no cost-state: 1 session\(s\), \$2\.00$/m);
});

test('V2 an unknown auditor key is listed under Ledger problems, still counts for the score and has no Claude cost', async (t) => {
  const { home, item } = fixture(t);
  record(item, 'audit', { task: 'T9', round: 1, auditor: 'finding-verifier', reported: 1, unique: 1, confirmed: 1, refuted: 0, unproven: 0 });
  record(item, 'audit', { task: 'T9', round: 2, auditor: 'Validator', reported: 0, unique: 0, confirmed: 0, refuted: 0, unproven: 0 });
  const lines = fs.readFileSync(path.join(item, 'metrics', 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).length;
  const { markdown } = await buildReport(item, { claudeHome: home });
  const problems = section(markdown, 'Ledger problems');
  assert.match(problems, new RegExp(`unknown auditor "finding-verifier" on line ${lines - 1}\\b`));
  assert.match(problems, new RegExp(`unknown auditor "Validator" on line ${lines}\\b`));
  assert.doesNotMatch(problems, /unknown auditor "(validator|codex|verifier|recheck)"/);
  assert.deepEqual(body(section(markdown, 'Quality per task')).find((r) => r[0] === 'T9').slice(0, 5), ['T9', '1', '2', '0', '65']);
  const [auditors] = section(markdown, 'Which steps paid off').split('\n\n').filter((b) => b.startsWith('|'));
  assert.equal(body(auditors).find((r) => r[0] === 'Validator')[3], 'n/a');
});

test('V3 found_confirmed: unknown values are marked, all-unknown is n/a, cost per confirmed needs every value', async (t) => {
  const base = scratch(t);
  const item = path.join(base, 'item');
  const home = path.join(base, 'home');
  fs.mkdirSync(item);
  makeSession(home, 'sess-f', [asst('m1', OPUS, 1e5)], {
    v1: { role: 'validator', description: '[T1/r1] audit', lines: [asst('b1', SONNET, 5e5)] },
    rv: { role: 'review-validator', description: '[T1/r2] recheck', lines: [asst('c1', SONNET, 5e5)] },
  });
  record(item, 'session', { id: 'sess-f' });
  const audit = (auditor, round, extra = {}) => record(item, 'audit', { task: 'T1', round, auditor, reported: 2, unique: 2, confirmed: 1, refuted: 0, unproven: 0, ...extra });
  audit('validator', 1, { found_confirmed: 2 });
  audit('validator', 2);
  audit('verifier', 1);
  audit('recheck', 2, { found_confirmed: 2 });
  audit('codex', 1, { found_confirmed: 0 });
  const { markdown } = await buildReport(item, { claudeHome: home });
  const [auditors] = section(markdown, 'Which steps paid off').split('\n\n').filter((b) => b.startsWith('|'));
  assert.deepEqual(body(auditors), [
    ['validator', '2', '2 (1 unknown)', '$1.00', 'n/a'],
    ['verifier', '1', 'n/a', 'n/a', 'n/a'],
    ['recheck', '1', '2', '$1.00', '$0.50'],
    ['codex', '1', '0', 'n/a', 'n/a'],
  ]);
});

test('an auditor whose role has no agent in the sessions shows Claude cost n/a, not $0.00', async (t) => {
  const { home, item } = fixture(t);
  record(item, 'audit', { task: 'T1', round: 1, auditor: 'recheck', reported: 0, unique: 0, confirmed: 0, refuted: 0, unproven: 0 });
  const { markdown } = await buildReport(item, { claudeHome: home });
  const [auditors] = section(markdown, 'Which steps paid off').split('\n\n').filter((b) => b.startsWith('|'));
  assert.deepEqual(body(auditors).find((r) => r[0] === 'recheck'), ['recheck', '1', 'n/a', 'n/a', 'n/a']);
});

test('report prints 2 subagent runs untagged with descriptions', async (t) => {
  const { home, item } = fixture(t);
  const sonnet = (id) => [asst(id, SONNET, 1)];
  makeSession(home, 'sess-b', [asst('m9', OPUS, 1)], {
    x1: { role: 'worker', description: 'first chore', lines: sonnet('x1') },
    x2: { role: 'worker', description: '', lines: sonnet('x2') },
  });
  record(item, 'session', { id: 'sess-b' });
  const { markdown } = await buildReport(item, { claudeHome: home });
  const text = section(markdown, 'Per task and round');
  assert.ok(text.trimEnd().endsWith('2 subagent runs untagged:\n- first chore\n- (no description)'), text);
  assert.doesNotMatch(markdown, /misc chore/);
});

test('untagged runs from two sessions are both listed', async (t) => {
  const { home, item } = fixture(t);
  for (const [s, d] of [['sess-b', 'first'], ['sess-c', 'second']]) {
    makeSession(home, s, [asst(`m-${s}`, OPUS, 1)], { [`x-${s}`]: { role: 'worker', description: d, lines: [asst(`a-${s}`, SONNET, 1)] } });
    record(item, 'session', { id: s });
  }
  const { markdown } = await buildReport(item, { claudeHome: home });
  assert.ok(section(markdown, 'Per task and round').trimEnd().endsWith('2 subagent runs untagged:\n- first\n- second'));
});

test('no warning when all tagged', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  assert.doesNotMatch(markdown, /untagged:/);
});

test('V4 report: a value option with no value or followed by an option is a usage error and writes nothing', (t) => {
  const item = scratch(t);
  const cwd = scratch(t);
  for (const args of [['--out', '--close'], ['--judge-item', '--close'], ['--claude-home', '--close'], ['--out']]) {
    const r = spawnSync(process.execPath, [metrics, 'report', item, ...args], { encoding: 'utf8', cwd });
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /^usage:/, args.join(' '));
  }
  assert.deepEqual(fs.readdirSync(cwd), []);
  assert.equal(fs.existsSync(path.join(item, 'METRICS-REPORT.md')), false);
});

test('MT.h a tag row for the session id puts the main agent under that task, not untagged', async (t) => {
  const base = scratch(t);
  const home = path.join(base, 'claude');
  const item = path.join(base, '042 Sample item');
  fs.mkdirSync(item);
  makeSession(home, 'sess-m', [asst('m1', OPUS, 1e6, { ts: '2026-01-01T10:00:00.000Z' })]);
  record(item, 'session', { id: 'sess-m' });
  record(item, 'tag', { agent: 'sess-m', task: 'T1', round: 1 });
  const { markdown } = await buildReport(item, { claudeHome: home });
  const perTask = body(section(markdown, 'Per task and round'));
  assert.equal(perTask.find((r) => r[0] === 'T1' && r[1] === '1')[9], '$4.00');
  assert.equal(perTask.find((r) => r[0] === 'untagged'), undefined);
});

// The report of the fixture ledger as it was before the Findings section existed (Generated, Prices and Score lines left out: they change on their own).
const BASELINE_REPORT = `# Metrics report: 042 Sample item
Sessions: 2

## Totals
| Responses | Input | Output | Cache read | Cache write 5m | Cache write 1h |
| --- | --- | --- | --- | --- | --- |
| 6 | 3,200,000 | 100,000 | 0 | 0 | 0 |

Total cost: $9.40 (Claude Code reported $9.00, unattributed $-0.40)

## Per session
| Session | Responses | Input | Output | Cache read | Cache write 5m | Cache write 1h | Cost | Claude Code reported |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sess-a | 6 | 3,200,000 | 100,000 | 0 | 0 | 0 | $9.40 | $9.00 |

## Per role
| Role | Agents | Responses | Input | Output | Cache read | Cache write 5m | Cache write 1h | Cost | Share |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| finding-verifier | 1 | 1 | 100,000 | 0 | 0 | 0 | 0 | $0.20 | 2.1% |
| orchestrator | 1 | 1 | 1,000,000 | 0 | 0 | 0 | 0 | $4.00 | 42.6% |
| validator | 2 | 2 | 1,000,000 | 0 | 0 | 0 | 0 | $2.00 | 21.3% |
| worker | 2 | 2 | 1,100,000 | 100,000 | 0 | 0 | 0 | $3.20 | 34.0% |

## Per task and round
| Task | Round | Agents | Responses | Input | Output | Cache read | Cache write 5m | Cache write 1h | Cost | Share | Setting |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | 1 | 3 | 3 | 1,600,000 | 100,000 | 0 | 0 | 0 | $4.20 | 44.7% | sonnet/- |
| T1 | 2 | 1 | 1 | 500,000 | 0 | 0 | 0 | 0 | $1.00 | 10.6% | - |
| T2 | 1 | 1 | 1 | 100,000 | 0 | 0 | 0 | 0 | $0.20 | 2.1% | sonnet/- |
| untagged | - | 1 | 1 | 1,000,000 | 0 | 0 | 0 | 0 | $4.00 | 42.6% | - |

## Estimate vs actual
No task rows.

## Codex
| Task | Round | Tokens | Model | Account | Cost |
| --- | --- | --- | --- | --- | --- |
| T1 | 1 | 134,333 | gpt-synth-1 | main | n/a |

## Quality per task
| Task | Confirmed | Rounds | Escaped | Score | RED | GREEN | Tests added | Judge |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | 2 | 2 | 1 | 20 | yes | yes | 7 | hidden until close |

## First-pass yield
Tasks with 0 confirmed findings in round 1 / tasks audited in round 1.

First-pass yield: 0.0%

## Metrics coverage
Lesson coverage of signals: 0/1 (0.0%), dropped 0 (0.0%)
First-pass yield: 0.0%
Tasks measured: 0

## Where tokens went
| Role | Tokens | Cost | Share |
| --- | --- | --- | --- |
| orchestrator | 1,000,000 | $4.00 | 42.6% |
| worker | 1,200,000 | $3.20 | 34.0% |
| validator | 1,000,000 | $2.00 | 21.3% |
| finding-verifier | 100,000 | $0.20 | 2.1% |

| Task | Tokens | Cost | Share |
| --- | --- | --- | --- |
| T1 | 2,200,000 | $5.20 | 55.3% |
| untagged | 1,000,000 | $4.00 | 42.6% |
| T2 | 100,000 | $0.20 | 2.1% |

## Which steps paid off
| Auditor | Audit rows | Confirmed found | Claude cost | Cost per confirmed |
| --- | --- | --- | --- | --- |
| validator | 2 | 2 (1 unknown) | $2.00 | n/a |
| codex | 1 | 1 | n/a | n/a |
| verifier | 1 | n/a | $0.20 | n/a |

| Round | Agents | Cost | Confirmed |
| --- | --- | --- | --- |
| 1 | 4 | $4.40 | 2 |
| 2 | 1 | $1.00 | 0 |

## Score formula

## Missing sessions
- sess-gone: session not found: sess-gone
`;
const volatile = (md) => md.split('\n').filter((l) => !/^(Generated|Prices): /.test(l) && !l.startsWith('Score = ')).join('\n');
const FINDINGS = [
  { id: 'U1', sources: 'validator:V-F1,codex:C-F1', verdict: 'CONFIRMED', outcome: 'RESOLVED' },
  { id: 'U2', sources: 'codex:C-F2', verdict: 'REFUTED' },
];
const addFindings = (item) => { for (const f of FINDINGS) record(item, 'finding', { task: 'T7', round: 1, ...f }); };

test('a report without finding rows is identical to the report before the Findings section existed', async (t) => {
  const { home, item } = fixture(t);
  const { markdown } = await buildReport(item, { claudeHome: home });
  assert.equal(volatile(markdown), BASELINE_REPORT);
  assert.doesNotMatch(markdown, /^## Findings$/m);
});

test('with finding rows the report gains a Findings section between Which steps paid off and Score formula, nothing else changes', async (t) => {
  const { home, item } = fixture(t);
  const { markdown: plain } = await buildReport(item, { claudeHome: home });
  addFindings(item);
  const { markdown } = await buildReport(item, { claudeHome: home });
  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings.filter((h) => SECTIONS.includes(h) || h === 'Findings'), [...SECTIONS.slice(0, SECTIONS.indexOf('Score formula')), 'Findings', 'Score formula']);
  const text = section(markdown, 'Findings');
  assert.match(text, /^T7 r1: 3 reported, 2 unique, 1 confirmed, 1 refuted, 0 unproven, 0 unverified$/m);
  assert.match(text, /^\| codex \| 2 \| 2 \| 1 \| 1 \| 0 \| 0 \| 50\.0% \|$/m);
  assert.match(text, /^problems: 0$/m);
  // A confirmed finding is a signal, so the coverage counts one more task; nothing else changes.
  assert.match(section(markdown, 'Metrics coverage'), /^Lesson coverage of signals: 0\/2 \(0\.0%\), dropped 0 \(0\.0%\)$/m);
  const rest = (md) => volatile(md.replace(/^## (?:Findings|Metrics coverage)\n[\s\S]*?(?=^## )/gm, ''));
  assert.equal(rest(markdown), rest(plain));
});

test('finding rows change no other number: history, task scores and first-pass yield stay the same', async (t) => {
  const { base, item } = fixture(t);
  const root = path.join(base, 'items');
  const copy = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
    fs.copyFileSync(path.join(item, 'metrics', 'ledger.jsonl'), path.join(dir, 'metrics', 'ledger.jsonl'));
    record(dir, 'task', { task: 'T1', type: 'tool' });
    record(dir, 'close', { task: 'T1' });
    return dir;
  };
  const plain = copy('001 - Plain');
  const withFindings = copy('002 - With');
  addFindings(withFindings);
  const history = await readHistory({ root, claudeHome: path.join(base, 'claude') });
  const of = (name) => history.rows.filter((r) => r.item.includes(name)).map(({ item: _item, ...r }) => r);
  assert.equal(of('Plain').length, 1);
  assert.deepEqual(of('With'), of('Plain'));
  assert.equal(history.ledgerProblems, 0);
  assert.deepEqual(readLedger(withFindings).errors, []);
  const score = loadConfig().score;
  assert.deepEqual(taskScores(readLedger(withFindings).rows, score), taskScores(readLedger(plain).rows, score));
  assert.equal(firstPassYield(readLedger(withFindings).rows), firstPassYield(readLedger(plain).rows));
});

test('finding rows change no weekly quality sum', async (t) => {
  const base = scratch(t);
  const root = path.join(base, 'items');
  const at = '2026-12-10T12:00:00Z';
  const rows = [
    { kind: 'close', time: at, task: 'T1' },
    { kind: 'audit', time: at, task: 'T1', round: 1, auditor: 'validator', reported: 5, unique: 4, confirmed: 2, refuted: 1, unproven: 1 },
    { kind: 'tdd', time: at, task: 'T1', red: 'yes', green: 'yes', tests_added: 1 },
  ];
  const finding = { kind: 'finding', time: at, task: 'T1', round: 1, id: 'U1', sources: 'validator:V-F1', verdict: 'CONFIRMED' };
  for (const [name, extra] of [['001 - Plain', []], ['002 - With', [finding]]]) {
    fs.mkdirSync(path.join(root, name, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'metrics', 'ledger.jsonl'), [...rows, ...extra].map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  const week = await buildWeek({ from: '2026-12-07T20:00:00Z', to: '2026-12-14T20:00:00Z', root, claudeHome: path.join(base, 'claude'), codexHomes: [] });
  const q = week.byItem['001 - Plain'].quality;
  assert.deepEqual([q.closedTasks, q.reported, q.unique, q.confirmed, q.refuted, q.unproven], [1, 5, 4, 2, 1, 1]);
  assert.deepEqual(week.byItem['002 - With'].quality, q);
  assert.equal(week.quality.ledgerProblems, 0);
});

test('the README documents the finding kind, the findings command and the rates', () => {
  const readme = fs.readFileSync(fileURLToPath(new URL('./README.md', import.meta.url)), 'utf8');
  const usage = 'node tools/metrics/metrics.mjs findings <item-dir> [--task <id>] [--round <n>] [--json] [--record]';
  assert.ok(readme.includes(usage), 'usage line');
  assert.match(readme, /^- `findings`/m);
  for (const word of ['`finding`', 'falseRate', 'seal', 'already recorded', 'resumed', 'repeats', 'warnings', 'problems', 'UNVERIFIED', 'PARKED', 'found_confirmed']) assert.ok(readme.includes(word), word);
});

const addRuns = (item) => {
  record(item, 'launch', { task: 'T7', round: 1, role: 'worker' });
  record(item, 'launch', { task: 'T7', round: 1, role: 'worker', event: 'stalled' });
  record(item, 'launch', { task: 'T7', round: 1, role: 'worker', event: 'stalled' });
  record(item, 'quota', { source: 'claude', window: 'weekly', used: 'unknown', read_at: 'unknown' });
};

test('with launch, quota or escalation rows the report gains a Runs section before Score formula, nothing else changes', async (t) => {
  const { home, item } = fixture(t);
  const { markdown: plain } = await buildReport(item, { claudeHome: home });
  record(item, 'escalation', { task: 'T7', event: 'stalled', to: 'hub' });
  const { markdown: onlyEscalation } = await buildReport(item, { claudeHome: home });
  assert.match(section(onlyEscalation, 'Runs'), /^warnings: 0$/m);
  addRuns(item);
  const { markdown } = await buildReport(item, { claudeHome: home });
  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings.filter((h) => SECTIONS.includes(h) || h === 'Runs'), [...SECTIONS.slice(0, SECTIONS.indexOf('Score formula')), 'Runs', 'Score formula']);
  const text = section(markdown, 'Runs');
  assert.match(text, /^T7: 3 launches, 2 retries, 0 owner-requested$/m);
  assert.match(text, /^quota claude weekly: used unknown \(treat as high\), read time unknown \(freshness unknown\)$/m);
  assert.match(text, /^- T7 r1 stalled: 2 retries over cap 1$/m);
  assert.equal(volatile(markdown.replace(/^## Runs\n[\s\S]*?(?=^## )/m, '')), volatile(plain));
});

test('a ledger with only a task row has no Runs section', async (t) => {
  const { home, item } = fixture(t);
  record(item, 'task', { task: 'T7', type: 'tool' });
  const { markdown } = await buildReport(item, { claudeHome: home });
  assert.doesNotMatch(markdown, /^## Runs$/m);
  assert.doesNotMatch(markdown, /launches,/);
});

// An item that holds only a ledger, written by hand: the rows stand for work already recorded.
function ledgerItem(t, ledger) {
  const base = scratch(t);
  const item = path.join(base, '043 Coverage item');
  fs.mkdirSync(path.join(item, 'metrics'), { recursive: true });
  fs.writeFileSync(path.join(item, 'metrics', 'ledger.jsonl'), ledger.map((r) => JSON.stringify({ time: '2026-12-20T10:00:00.000Z', ...r })).join('\n') + '\n');
  return { item, home: path.join(base, 'claude') };
}
async function coverage(t, ledger) {
  const { item, home } = ledgerItem(t, ledger);
  const { markdown } = await buildReport(item, { claudeHome: home });
  return section(markdown, 'Metrics coverage').split('\n').filter(Boolean);
}
const corrected = (task) => ({ kind: 'correction', task, round: 2 });
const lesson = (task, note) => ({ kind: 'lesson', task, note });
const audited = (task, confirmed) => ({ kind: 'audit', task, round: 1, auditor: 'validator', reported: confirmed, unique: confirmed, confirmed, refuted: 0, unproven: 0 });
const measured = (task, nulls = {}) => ({
  kind: 'measure', task,
  ...Object.fromEntries(MEASURE_FIELDS.map((f) => [f, Object.hasOwn(nulls, f) ? null : 1])),
  reasons: nulls,
});

test('coverage: a task with a signal is covered by a kaizen or project lesson, and dropped is counted apart', async (t) => {
  const lines = await coverage(t, [
    corrected('T1'), lesson('T1', 'kaizen:one.md'),
    { kind: 'owner-correction', task: 'T2', note: 'wrong total' }, lesson('T2', 'project:notes.md'),
    { kind: 'finding', task: 'T3', round: 1, id: 'F1', sources: 'validator:1', verdict: 'CONFIRMED' }, lesson('T3', 'dropped: one-off'),
    audited('T4', 1), lesson('T4', 'none'),
    corrected('T5'),
    audited('T6', 0), lesson('T6', 'kaizen:six.md'),
  ]);
  assert.deepEqual(lines, ['Lesson coverage of signals: 2/5 (40.0%), dropped 1 (20.0%)', 'First-pass yield: 50.0%', 'Tasks measured: 0']);
});

test('coverage: with no signal the lesson coverage is n/a', async (t) => {
  const lines = await coverage(t, [
    lesson('T1', 'none'),
    { kind: 'finding', task: 'T2', round: 1, id: 'F1', sources: 'validator:1', verdict: 'REFUTED' },
  ]);
  assert.deepEqual(lines, ['Lesson coverage of signals: n/a', 'First-pass yield: n/a', 'Tasks measured: 0']);
});

test('coverage: the latest lesson row of a task counts', async (t) => {
  const lines = await coverage(t, [
    corrected('T1'), lesson('T1', 'none'), lesson('T1', 'kaizen:one.md'),
    corrected('T2'), lesson('T2', 'project:two.md'), lesson('T2', 'dropped:no repeat'),
    corrected('T3'), lesson('T3', 'kaizen:three.md'), lesson('T3', 'none'),
  ]);
  assert.equal(lines[0], 'Lesson coverage of signals: 1/3 (33.3%), dropped 1 (33.3%)');
});

test('coverage: nulls are counted per field and reason over the latest measure row of each task', async (t) => {
  const lines = await coverage(t, [
    measured('T1', { tokens: 'superseded', wallMs: 'superseded' }),
    measured('T1', { costUsd: 'no price for x', codexTokens: 'Codex did not audit' }),
    measured('T2', { costUsd: 'no price for x', codexTokens: 'Codex did not audit' }),
    measured('T3', { codexTokens: 'log a|b\r\n## lost' }),
    measured('T4'),
  ]);
  assert.deepEqual(lines.slice(2), [
    'Tasks measured: 4',
    'costUsd: 2 null (no price for x x2)',
    'codexTokens: 3 null (Codex did not audit x2, log a\\|b ## lost x1)',
  ]);
});

test('coverage: a measured 0 is not a null', async (t) => {
  const zero = { ...measured('T1'), ...Object.fromEntries(MEASURE_FIELDS.map((f) => [f, 0])) };
  assert.deepEqual((await coverage(t, [zero])).slice(2), ['Tasks measured: 1']);
});

test('coverage: reasons are sorted in natural order and compared without outer spaces', async (t) => {
  const lines = await coverage(t, ['r10', 'r2', ' r2 '].map((why, i) => measured(`T${i}`, { tokens: why })));
  assert.equal(lines[3], 'tokens: 3 null (r2 x2, r10 x1)');
});

test('report: a ledger that exists and cannot be read is exit 1 and writes no report', (t) => {
  const item = path.join(scratch(t), '001 - Unreadable');
  const written = path.join(item, 'METRICS-REPORT.md');
  fs.mkdirSync(item);
  const report = () => spawnSync(process.execPath, [metrics, 'report', item], { encoding: 'utf8' });
  // No ledger at all is an empty one.
  assert.equal(report().status, 0);
  const before = fs.readFileSync(written, 'utf8');
  // A folder where the ledger should be cannot be read.
  fs.mkdirSync(path.join(item, 'metrics', 'ledger.jsonl'), { recursive: true });
  const r = report();
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^ledger unreadable: EISDIR/);
  assert.equal(r.stdout, '');
  assert.equal(fs.readFileSync(written, 'utf8'), before);
});

test('boundary: task with two settings shows both', async (t) => {
  const base = scratch(t);
  const home = path.join(base, 'claude');
  const item = path.join(base, '042 Sample item');
  fs.mkdirSync(item);
  const run = (id, role, description, model, effort) => ({ role, description, lines: [JSON.stringify({ ...JSON.parse(asst(id, model, 1)), effort })] });
  makeSession(home, 'sess-e', [asst('m1', OPUS, 1)], {
    a: run('a', 'worker', '[T1/r1] build', SONNET, 'low'),
    b: run('b', 'worker', '[T1/r1] build again', SONNET, 'high'),
    c: run('c', 'worker', '[T1/r1] same setting', SONNET, 'low'),
    d: run('d', 'validator', '[T1/r1] audit', OPUS, 'max'),
    e: run('e', 'validator', '[T1/r2] recheck', OPUS, 'max'),
    f: run('f', 'worker', '[T2/r1] no effort line', SONNET, undefined),
  });
  record(item, 'session', { id: 'sess-e' });
  const { markdown } = await buildReport(item, { claudeHome: home });
  const settings = body(section(markdown, 'Per task and round')).map((r) => [r[0], r[1], r.at(-1)]);
  assert.deepEqual(settings, [['T1', '1', 'sonnet/high,sonnet/low'], ['T1', '2', '-'], ['T2', '1', 'sonnet/-'], ['untagged', '-', '-']]);
  assert.match(fs.readFileSync(template, 'utf8'), /`Setting`/);
});
