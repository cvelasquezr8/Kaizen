import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from './week.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const SPLIT = '2026-12-11T14:48:22Z';
const BEFORE = '2026-12-09T12:00:00Z';
const AFTER = '2026-12-12T12:00:00Z';
const NOW = new Date('2026-12-16T12:00:00-05:00');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const asst = (id, ts, input) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model: 'claude-opus-5-5', usage: { input_tokens: input } } });
const human = (uuid, ts) => JSON.stringify({ type: 'user', uuid, timestamp: ts, origin: { kind: 'human' }, message: { content: 'go' } });
const tc = (ts, total) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total } } } });
const close = (task, time) => JSON.stringify({ kind: 'close', time, task });
const backfilled = (task, time) => JSON.stringify({ kind: 'close', time, task, backfilled: 'yes' });

// Events before, exactly at, and after the split, in every source.
function fixture(t) {
  const home = scratch(t);
  const root = scratch(t);
  const codex = scratch(t);
  const write = (f, lines) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    fs.utimesSync(f, new Date(TO), new Date(TO));
  };
  write(path.join(home, 'projects', 'p', 's1.jsonl'), [
    asst('m1', BEFORE, 10), asst('m2', SPLIT, 20), asst('m3', AFTER, 40), human('u1', BEFORE), human('u2', SPLIT), human('u3', AFTER),
  ]);
  write(path.join(codex, 'sessions', 'r.jsonl'), [tc(BEFORE, 5), tc(SPLIT, 12), tc(AFTER, 30)]);
  write(path.join(root, '001 - Alpha', 'metrics', 'ledger.jsonl'), [close('T1', BEFORE), close('T2', SPLIT), close('T3', AFTER), backfilled('T8', BEFORE), backfilled('T9', SPLIT)]);
  return { home, root, codex, out: path.join(scratch(t), 'out') };
}
const argsOf = (fx, split) => ['--from', FROM, '--to', TO, '--split', split, '--root', fx.root, '--claude-home', fx.home, '--codex-home', fx.codex, '--out', fx.out];
async function run(argv) {
  const out = [];
  const err = [];
  const { log, error } = console;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try { return { code: await main(argv, { now: NOW }), out: out.join('\n'), err: err.join('\n') }; } finally { console.log = log; console.error = error; }
}
const read = (fx) => ({
  json: JSON.parse(fs.readFileSync(path.join(fx.out, 'WEEKLY-REPORT-2026-12-14.json'), 'utf8')),
  md: fs.readFileSync(path.join(fx.out, 'WEEKLY-REPORT-2026-12-14.md'), 'utf8'),
});

test('S9.a a split on or outside the window edges exits 1', async (t) => {
  const fx = fixture(t);
  for (const split of [FROM, TO, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z']) {
    const r = await run(argsOf(fx, split));
    assert.equal(r.code, 1, split);
    assert.match(r.err, /usage: node metrics\.mjs week/);
    assert.equal(r.out, '');
  }
  assert.ok(!fs.existsSync(fx.out));
});

test('S9.b before plus after equals the whole week', async (t) => {
  const fx = fixture(t);
  assert.equal((await run(argsOf(fx, SPLIT))).code, 0);
  const { json, md } = read(fx);
  const { before, after } = json.periods;
  assert.deepEqual(Object.keys(before).sort(), ['byItem', 'codex', 'normalized', 'owner', 'quality', 'totals']);
  assert.equal(before.totals.tokens.total + after.totals.tokens.total, json.totals.tokens.total);
  assert.equal(before.totals.tokens.total + after.totals.tokens.total, 70);
  assert.equal(before.totals.responses + after.totals.responses, json.totals.responses);
  assert.equal(before.owner.ownerMessages + after.owner.ownerMessages, json.owner.ownerMessages);
  assert.equal(before.quality.closedTasks + after.quality.closedTasks, json.quality.closedTasks);
  assert.equal(before.quality.backfilledCloses + after.quality.backfilledCloses, json.quality.backfilledCloses);
  assert.equal(json.quality.backfilledCloses, 2);
  assert.equal(before.codex.totals.total + after.codex.totals.total, json.codex.totals.total);
  assert.equal(json.split, new Date(SPLIT).toISOString());
  const heads = md.split('\n').filter((l) => l.startsWith('## '));
  assert.equal(heads[heads.indexOf('## Owner interactions') + 1], '## Before / after split');
  assert.equal(heads[heads.indexOf('## Before / after split') + 1], '## Delta vs previous week');
});

test('S9.c an event exactly at the split belongs to after', async (t) => {
  const fx = fixture(t);
  await run(argsOf(fx, SPLIT));
  const { before, after } = read(fx).json.periods;
  assert.equal(before.totals.responses, 1);
  assert.equal(after.totals.responses, 2);
  assert.equal(before.owner.ownerMessages, 1);
  assert.equal(after.owner.ownerMessages, 2);
  assert.equal(before.quality.closedTasks, 1);
  assert.equal(after.quality.closedTasks, 2);
  assert.equal(before.codex.totals.total, 5);
  assert.equal(after.codex.totals.total, 25);
  assert.equal(after.byItem['001 - Alpha'].quality.closedTasks, 2);
});
