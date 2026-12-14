import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from './week.mjs';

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
async function run(fx) {
  const err = [];
  const { log, error } = console;
  console.log = () => {};
  console.error = (...a) => err.push(a.join(' '));
  try {
    const code = await main(['--from', FROM, '--to', TO, '--root', fx.root, '--claude-home', fx.home, '--codex-home', fx.codex, '--out', fx.out], { now: NOW });
    assert.equal(code, 0, err.join('\n'));
  } finally { console.log = log; console.error = error; }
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
