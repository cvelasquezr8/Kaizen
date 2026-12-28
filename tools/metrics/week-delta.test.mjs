import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from './week.mjs';
import { loadConfig } from './session.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const NOW = new Date('2026-12-16T12:00:00-05:00');
const METRICS = ['tokens', 'cost', 'responses', 'closedTasks', 'confirmed', 'ownerMessages', 'codexTokens',
  'costPerClosedTask', 'tokensPerClosedTask', 'costPerConfirmedFinding', 'confirmedPerClosedTask', 'ownerMessagesPerClosedTask', 'codexTokensPerClosedTask'];

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// Cost of an opus response = input x 4 / 1e6.
const asst = (id, input, model = 'claude-opus-5-5') => JSON.stringify({ type: 'assistant', timestamp: MID, message: { id, model, usage: { input_tokens: input } } });

// A week with one response; `previous` = { <to iso>: overrides } writes earlier reports into the out folder.
function fixture(t, { input = 3.75e6, model, previous = {} } = {}) {
  const home = scratch(t);
  const f = path.join(home, 'projects', 'p', 's1.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, asst('m1', input, model) + '\n');
  fs.utimesSync(f, new Date(TO), new Date(TO));
  const out = path.join(scratch(t), 'out');
  fs.mkdirSync(out);
  for (const [to, over] of Object.entries(previous)) {
    const report = {
      from: new Date(Date.parse(to) - 7 * 86400000).toISOString(), to,
      totals: { responses: 4, tokens: { total: 1000 }, cost: 10 },
      quality: { closedTasks: 2, confirmed: 1 }, owner: { ownerMessages: 3 }, codex: { totals: { total: 50 } },
      normalized: { costPerClosedTask: 5, tokensPerClosedTask: 500, costPerConfirmedFinding: 10, confirmedPerClosedTask: 0.5, ownerMessagesPerClosedTask: 1.5, codexTokensPerClosedTask: 25 },
      ...over,
    };
    fs.writeFileSync(path.join(out, `WEEKLY-REPORT-${to.slice(0, 10)}.json`), JSON.stringify(report));
  }
  return { home, root: scratch(t), codex: scratch(t), out };
}
async function attempt(fx, extra = []) {
  const out = [];
  const err = [];
  const { log, error } = console;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    const code = await main(['--from', FROM, '--to', TO, '--root', fx.root, '--claude-home', fx.home, '--codex-home', fx.codex, '--out', fx.out, ...extra], { now: NOW });
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally { console.log = log; console.error = error; }
}
async function run(fx, extra) {
  const r = await attempt(fx, extra);
  assert.equal(r.code, 0, r.err);
  return {
    json: JSON.parse(fs.readFileSync(path.join(fx.out, 'WEEKLY-REPORT-2026-12-14.json'), 'utf8')),
    md: fs.readFileSync(path.join(fx.out, 'WEEKLY-REPORT-2026-12-14.md'), 'utf8'),
  };
}

test('S11.a the previous week is the report with the largest end at or before from, a later one is ignored', async (t) => {
  const fx = fixture(t, { previous: { '2026-11-30T20:00:00.000Z': { totals: { responses: 1, tokens: { total: 1 }, cost: 1 } }, '2026-12-07T20:00:00.000Z': {}, '2026-12-21T20:00:00.000Z': { totals: { responses: 99, tokens: { total: 99 }, cost: 99 } } } });
  const { json } = await run(fx);
  assert.equal(json.delta.previous.to, '2026-12-07T20:00:00.000Z');
  assert.equal(json.delta.responses.previous, 4);
  // a rerun does not compare the week with its own earlier report
  assert.equal((await run(fx)).json.delta.previous.to, '2026-12-07T20:00:00.000Z');
});

test('S11.b pct is null when the previous value is 0', async (t) => {
  const { json } = await run(fixture(t, { previous: { '2026-12-07T20:00:00.000Z': { quality: { closedTasks: 0, confirmed: 0 } } } }));
  assert.deepEqual([json.delta.closedTasks.abs, json.delta.closedTasks.pct], [0, null]);
  assert.equal(json.delta.responses.abs, -3);
  assert.equal(json.delta.responses.pct, -75);
});

test('S11.c without a previous report the delta says so', async (t) => {
  const none = await run(fixture(t));
  assert.equal(none.json.delta.previous, null);
  assert.match(none.md, /## Delta vs previous week\n\nno previous week\n/);
  const later = await run(fixture(t, { previous: { '2026-12-21T20:00:00.000Z': {} } }));
  assert.equal(later.json.delta.previous, null);
});

test('S11.d cost 10 to 15 gives abs 5 and pct 50', async (t) => {
  const { json, md } = await run(fixture(t, { previous: { '2026-12-07T20:00:00.000Z': {} } }));
  assert.equal(json.delta.cost.abs, 5);
  assert.equal(json.delta.cost.pct, 50);
  const section = md.slice(md.indexOf('## Delta vs previous week'), md.indexOf('## Notes'));
  assert.ok(section.includes('WEEKLY-REPORT-2026-12-07'));
  assert.ok(!section.includes('no previous week'));
});

test('S11.e a null current or previous value gives abs null and pct null', async (t) => {
  const prevNull = await run(fixture(t, { previous: { '2026-12-07T20:00:00.000Z': { totals: { responses: 4, tokens: { total: 1000 }, cost: null } } } }));
  assert.deepEqual([prevNull.json.delta.cost.abs, prevNull.json.delta.cost.pct], [null, null]);
  const curNull = await run(fixture(t, { model: 'claude-unpriced-9', previous: { '2026-12-07T20:00:00.000Z': {} } }));
  assert.equal(curNull.json.totals.cost, null);
  assert.deepEqual([curNull.json.delta.cost.abs, curNull.json.delta.cost.pct], [null, null]);
  assert.equal(curNull.json.delta.responses.abs, -3);
});

test('S11.f the delta has a key for every metric', async (t) => {
  const { json } = await run(fixture(t, { previous: { '2026-12-07T20:00:00.000Z': {} } }));
  for (const k of METRICS) {
    assert.ok(Object.hasOwn(json.delta, k), k);
    assert.deepEqual(Object.keys(json.delta[k]).sort(), ['abs', 'current', 'pct', 'previous']);
  }
});

const USAGE = ['tokens', 'cost', 'responses', 'ownerMessages', 'codexTokens'];
const MIXED = ['costPerClosedTask', 'tokensPerClosedTask', 'costPerConfirmedFinding', 'ownerMessagesPerClosedTask', 'codexTokensPerClosedTask', 'toolsNotLive'];
const OTHER = { closedTasks: 2, confirmed: 1, confirmedPerClosedTask: 0.5, practiceGaps: 7, closesNotOnBoard: 6, notYetPracticed: 5, estimateMissing: 4 };
const PRACTICE = { practiceGaps: 7, closesNotOnBoard: 6, toolsNotLive: 3, notYetPracticed: 5, estimateMissing: 4 };
const NOT_COMPARED_MIXED = 'cost per closed task, tokens per closed task, cost per confirmed finding, owner messages per closed task, codex tokens per closed task, tools not live';
const PREV = '2026-12-07T20:00:00.000Z';
const EARLIER = '2026-11-30T20:00:00.000Z';
const PREV_FILE = 'WEEKLY-REPORT-2026-12-07.json';
const EARLIER_FILE = 'WEEKLY-REPORT-2026-11-30.json';
const named = (file, to) => ({ file, from: new Date(Date.parse(to) - 7 * 86400000).toISOString(), to });
// The previous report, and an earlier complete one whose usage differs from it.
const twoReports = () => ({
  [PREV]: { practice: PRACTICE },
  [EARLIER]: { totals: { responses: 2, tokens: { total: 500 }, cost: 5 }, owner: { ownerMessages: 8 }, codex: { totals: { total: 20 } } },
});
const span = (from, to, reason = 'a disk was lost') => ({ from, to, reason });
const inPrevious = span('2026-12-03T10:00:00-05:00', '2026-12-05T10:00:00-05:00');
const inCurrent = span('2026-12-09T10:00:00-05:00', '2026-12-10T10:00:00-05:00', 'the logs\nwere pruned');

function configOf(t, usageGaps) {
  const file = path.join(scratch(t), 'config.json');
  const config = loadConfig();
  fs.writeFileSync(file, JSON.stringify({ ...config, weekly: { ...config.weekly, usageGaps } }));
  return ['--config', file];
}
const deltaSection = (md) => md.slice(md.indexOf('## Delta vs previous week'), md.indexOf('## Notes'));
const assertNotCompared = (delta, keys) => {
  for (const k of keys) assert.deepEqual([delta[k].previous, delta[k].abs, delta[k].pct], [null, null, null], k);
};
const assertOthersCompared = (delta) => {
  for (const [k, v] of Object.entries(OTHER)) assert.equal(delta[k].previous, v, k);
};

test('usage gaps: a malformed usageGaps value exits 1 with a message and writes nothing', async (t) => {
  const good = inPrevious;
  const cases = {
    'not a list': {}, 'a text': 'x', 'a null': null, 'an entry that is not an object': ['x'], 'a null entry': [null],
    'from that does not parse': [{ ...good, from: 'last week' }], 'from without offset': [{ ...good, from: '2026-12-03T10:00:00' }],
    'to without offset': [{ ...good, to: '2026-12-05' }], 'an impossible date': [{ ...good, to: '2026-02-30T10:00:00Z' }],
    'a date that is not a text': [{ ...good, from: [good.from] }], 'from missing': [{ to: good.to, reason: 'x' }],
    'from equal to to': [{ ...good, to: good.from }], 'from after to': [span(good.to, good.from)],
    'an empty reason': [{ ...good, reason: '' }], 'a blank reason': [{ ...good, reason: '  ' }], 'no reason': [{ from: good.from, to: good.to }],
    'a reason that is not a text': [{ ...good, reason: 3 }], 'a bad second entry': [good, { ...good, reason: '' }],
  };
  for (const [name, usageGaps] of Object.entries(cases)) {
    const fx = fixture(t);
    fs.rmSync(fx.out, { recursive: true });
    const r = await attempt(fx, configOf(t, usageGaps));
    assert.equal(r.code, 1, name);
    assert.match(r.err, /weekly\.usageGaps/, name);
    assert.equal(r.out, '', name);
    assert.equal(fs.existsSync(fx.out), false, name);
  }
});

test('usage gaps: a gap that only touches a window edge does not make a report partial', async (t) => {
  const usageGaps = [span(TO, '2026-12-15T00:00:00Z'), span('2026-11-20T00:00:00Z', EARLIER)];
  const { json } = await run(fixture(t, { previous: { [PREV]: {} } }), configOf(t, usageGaps));
  assert.deepEqual(json.delta.usageGaps, []);
  assert.deepEqual(json.delta.usagePrevious, json.delta.previous);
  assert.equal(json.delta.cost.previous, 10);
});

test('usage gaps: a gap on one side of the shared edge makes only that window partial', async (t) => {
  const before = span('2026-12-07T19:00:00Z', PREV);
  const after = span(FROM, '2026-12-07T21:00:00Z');
  const one = await run(fixture(t, { previous: { [PREV]: {} } }), configOf(t, [before]));
  assert.deepEqual(one.json.delta.usageGaps, [{ file: PREV_FILE, ...before }]);
  const other = await run(fixture(t, { previous: { [PREV]: {} } }), configOf(t, [after]));
  assert.deepEqual(other.json.delta.usageGaps, [{ file: null, ...after }]);
});

test('usage gaps: a partial previous report: usage compares with an earlier complete one, mixed measures with none', async (t) => {
  const { json, md } = await run(fixture(t, { previous: twoReports() }), configOf(t, [inPrevious]));
  const d = json.delta;
  assert.deepEqual(d.previous, named(PREV_FILE, PREV));
  assert.deepEqual(d.usagePrevious, named(EARLIER_FILE, EARLIER));
  assert.deepEqual(d.usageGaps, [{ file: PREV_FILE, ...inPrevious }]);
  assert.deepEqual(d.cost, { previous: 5, current: 15, abs: 10, pct: 200 });
  assert.deepEqual([d.tokens.previous, d.responses.previous, d.ownerMessages.previous, d.codexTokens.previous], [500, 2, 8, 20]);
  assertNotCompared(d, MIXED);
  assertOthersCompared(d);
  for (const k of [...USAGE, ...MIXED, ...Object.keys(OTHER)]) assert.deepEqual(Object.keys(d[k]).sort(), ['abs', 'current', 'pct', 'previous'], k);
  assert.equal(json.practice.weeklyRun.previous, PREV_FILE);
  assert.ok(deltaSection(md).startsWith([
    '## Delta vs previous week',
    '',
    `previous report: ${PREV_FILE} (to ${PREV})`,
    '',
    `- partial report: ${PREV_FILE} lacks usage data from ${inPrevious.from} to ${inPrevious.to} (a disk was lost)`,
    `- usage measures compared with: ${EARLIER_FILE} (to ${EARLIER})`,
    `- not compared: ${NOT_COMPARED_MIXED}`,
    '',
    '| Measure | Previous | Current | Change | Change % |',
  ].join('\n')), deltaSection(md));
});

test('usage gaps: without a complete earlier report the usage measures are not compared', async (t) => {
  const { json, md } = await run(fixture(t, { previous: { [PREV]: { practice: PRACTICE } } }), configOf(t, [inPrevious]));
  assert.equal(json.delta.usagePrevious, null);
  assertNotCompared(json.delta, [...USAGE, ...MIXED]);
  assertOthersCompared(json.delta);
  assert.equal(json.delta.responses.current, 1);
  assert.ok(deltaSection(md).includes(`- usage measures compared with: none, there is no complete earlier report\n- not compared: tokens, cost, responses, owner messages, codex tokens, ${NOT_COMPARED_MIXED}\n`), deltaSection(md));
});

test('usage gaps: a partial current window keeps the current values and compares neither usage nor mixed measures', async (t) => {
  const { json, md } = await run(fixture(t, { previous: twoReports() }), configOf(t, [inCurrent]));
  const d = json.delta;
  assert.deepEqual(d.usageGaps, [{ file: null, ...inCurrent }]);
  assert.deepEqual(d.previous, named(PREV_FILE, PREV));
  assert.deepEqual(d.usagePrevious, named(PREV_FILE, PREV));
  assertNotCompared(d, [...USAGE, ...MIXED]);
  assert.deepEqual([d.tokens.current, d.cost.current, d.responses.current], [3750000, 15, 1]);
  assertOthersCompared(d);
  assert.ok(deltaSection(md).includes([
    `- partial report: this one lacks usage data from ${inCurrent.from} to ${inCurrent.to} (the logs were pruned)`,
    '- usage measures compared with: none, this report is partial',
    `- not compared: tokens, cost, responses, owner messages, codex tokens, ${NOT_COMPARED_MIXED}`,
    '',
    '| Measure |',
  ].join('\n')), deltaSection(md));
});

test('usage gaps: both windows partial: each one is named, the previous report first', async (t) => {
  const { json, md } = await run(fixture(t, { previous: twoReports() }), configOf(t, [inCurrent, inPrevious]));
  assert.deepEqual(json.delta.usageGaps, [{ file: PREV_FILE, ...inPrevious }, { file: null, ...inCurrent }]);
  assert.deepEqual(json.delta.usagePrevious, named(EARLIER_FILE, EARLIER));
  const lines = deltaSection(md).split('\n').filter((l) => l.startsWith('- partial report: '));
  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes(PREV_FILE) && lines[1].includes('this one'), lines.join('\n'));
});

test('usage gaps: without a gap involved the usage report is the previous one and the section does not change', async (t) => {
  const previous = twoReports();
  const plain = await run(fixture(t, { previous }));
  const configured = await run(fixture(t, { previous }), configOf(t, [span('2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z')]));
  for (const { json } of [plain, configured]) {
    assert.deepEqual(json.delta.usagePrevious, json.delta.previous);
    assert.deepEqual(json.delta.usageGaps, []);
  }
  assert.equal(deltaSection(configured.md), deltaSection(plain.md));
  assert.ok(deltaSection(plain.md).startsWith(`## Delta vs previous week\n\nprevious report: ${PREV_FILE} (to ${PREV})\n\n| Measure | Previous |`), deltaSection(plain.md));
});

test('usage gaps: a partial window with no earlier report says so above the no previous week line', async (t) => {
  const { json, md } = await run(fixture(t), configOf(t, [inCurrent]));
  assert.equal(json.delta.previous, null);
  assert.equal(json.delta.usagePrevious, null);
  assert.deepEqual(json.delta.usageGaps, [{ file: null, ...inCurrent }]);
  assert.equal(deltaSection(md), [
    '## Delta vs previous week',
    '',
    `- partial report: this one lacks usage data from ${inCurrent.from} to ${inCurrent.to} (the logs were pruned)`,
    '- usage measures compared with: none, this report is partial',
    `- not compared: tokens, cost, responses, owner messages, codex tokens, ${NOT_COMPARED_MIXED}`,
    '',
    'no previous week',
    '',
    '',
  ].join('\n'));
});

test('usage gaps: a partial window with no earlier report keeps every current value in the delta', async (t) => {
  const fx = fixture(t);
  const ledger = path.join(fx.root, '001 - Alpha', 'metrics', 'ledger.jsonl');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(ledger, [{ kind: 'session', time: MID, id: 's1' }, { kind: 'close', time: MID, task: 'T1' }].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const { json } = await run(fx, configOf(t, [inCurrent]));
  const d = json.delta;
  const all = [...USAGE, ...MIXED, ...Object.keys(OTHER)];
  assert.deepEqual(Object.keys(d).sort(), ['previous', 'usagePrevious', 'usageGaps', ...all].sort());
  assertNotCompared(d, all);
  for (const k of all) assert.deepEqual(Object.keys(d[k]).sort(), ['abs', 'current', 'pct', 'previous'], k);
  assert.deepEqual([d.tokens.current, d.cost.current, d.responses.current, d.closedTasks.current, d.costPerClosedTask.current], [3750000, 15, 1, 1, 15]);
  assert.equal(d.toolsNotLive.current, json.practice.toolsNotLive);
});

test('usage gaps: with no earlier report and no gap the delta holds no measure', async (t) => {
  const { json, md } = await run(fixture(t));
  assert.deepEqual(json.delta, { previous: null, usagePrevious: null, usageGaps: [] });
  assert.equal(deltaSection(md), '## Delta vs previous week\n\nno previous week\n\n');
});

test('usage gaps: a saved report without its start counts as the week before its end', async (t) => {
  const previous = () => ({ [PREV]: { from: undefined } });
  const inside = await run(fixture(t, { previous: previous() }), configOf(t, [inPrevious]));
  assert.deepEqual(inside.json.delta.usageGaps, [{ file: PREV_FILE, ...inPrevious }]);
  const older = await run(fixture(t, { previous: previous() }), configOf(t, [span('2026-11-20T00:00:00Z', '2026-11-21T00:00:00Z')]));
  assert.deepEqual(older.json.delta.usageGaps, []);
  assert.equal(older.json.delta.previous.from, null);
});
