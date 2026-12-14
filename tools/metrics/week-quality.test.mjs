import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek } from './week.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const OLD = '2026-12-01T12:00:00Z';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const close = (task, time = MID) => ({ kind: 'close', time, task });
const audit = (task, time, n = {}) => ({ kind: 'audit', time, task, round: 1, auditor: 'validator', reported: 0, unique: 0, confirmed: 0, refuted: 0, unproven: 0, ...n });
const correction = (task, time) => ({ kind: 'correction', time, task, round: 2 });
const escaped = (task, time) => ({ kind: 'escaped', time, task, note: 'x' });
const tdd = (task, time, red) => ({ kind: 'tdd', time, task, red, green: 'yes', tests_added: 1 });
const sessionRow = (id) => ({ kind: 'session', time: MID, id });
const asst = (id, input, model = 'claude-opus-5-5') => JSON.stringify({ type: 'assistant', timestamp: MID, message: { id, model, usage: { input_tokens: input } } });
const human = (uuid) => JSON.stringify({ type: 'user', uuid, timestamp: MID, origin: { kind: 'human' }, message: { content: 'go' } });
const tc = (total) => JSON.stringify({ timestamp: MID, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total } } } });

// items: { name: rows | raw text lines }; transcripts: { '<project>/<file>': lines }; codex: rollout lines.
function week(t, { items = {}, transcripts = {}, codex = [] } = {}) {
  const root = scratch(t);
  for (const [name, rows] of Object.entries(items)) {
    fs.mkdirSync(path.join(root, name, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'metrics', 'ledger.jsonl'), rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  }
  const home = scratch(t);
  for (const [rel, lines] of Object.entries(transcripts)) {
    const f = path.join(home, 'projects', rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    fs.utimesSync(f, new Date(TO), new Date(TO));
  }
  const codexHome = scratch(t);
  if (codex.length) {
    const f = path.join(codexHome, 'sessions', 'r.jsonl');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, codex.join('\n') + '\n');
    fs.utimesSync(f, new Date(TO), new Date(TO));
  }
  return buildWeek({ from: FROM, to: TO, root, claudeHome: home, codexHomes: [codexHome] });
}

test('S7.a only ledger rows in the window count, per item and in total', async (t) => {
  const r = await week(t, {
    items: {
      '001 - Alpha': [
        close('T1'), close('T0', OLD), close('T9', TO), close('T8', FROM),
        audit('T1', MID, { reported: 5, unique: 4, confirmed: 2, refuted: 1, unproven: 1 }), audit('T1', OLD, { confirmed: 100 }),
        correction('T1', MID), correction('T1', OLD), escaped('T1', MID), escaped('T0', OLD),
        tdd('T1', MID, 'yes'), tdd('T1', MID, 'no'), tdd('T0', OLD, 'yes'),
      ],
      '002 - Beta': [close('B1')],
    },
  });
  const a = r.byItem['001 - Alpha'].quality;
  assert.deepEqual([a.closedTasks, a.reported, a.unique, a.confirmed, a.refuted, a.unproven], [2, 5, 4, 2, 1, 1]);
  assert.deepEqual([a.corrections, a.escaped, a.tddRed], [1, 1, 1]);
  assert.equal(r.byItem['002 - Beta'].quality.closedTasks, 1);
  assert.equal(r.quality.closedTasks, 3);
  assert.equal(r.quality.confirmed, 2);
});

test('S7.b first-pass yield sees a correction older than the window, in the same ledger only', async (t) => {
  const r = await week(t, {
    items: {
      '001 - Alpha': [correction('T1', OLD), close('T1'), close('T2')],
      '002 - Beta': [correction('T2', MID), correction('B1', MID), close('B1')],
    },
  });
  assert.equal(r.byItem['001 - Alpha'].quality.firstPassYield, 0.5);
  assert.equal(r.byItem['002 - Beta'].quality.firstPassYield, 0);
  assert.equal(r.quality.firstPassYield, 1 / 3);
});

test('S7.c unreadable ledger lines are counted and the good rows still count', async (t) => {
  const r = await week(t, { items: { '001 - Alpha': ['{not json', JSON.stringify({ kind: 'nope', time: MID }), close('T1')] } });
  assert.equal(r.quality.ledgerProblems, 2);
  assert.equal(r.quality.closedTasks, 1);
});

test('S7.d backfilled close rows are not counted and are shown apart', async (t) => {
  const r = await week(t, {
    items: { '001 - Alpha': [sessionRow('s1'), close('T1'), { ...close('T2'), backfilled: 'yes' }, { ...close('T3'), backfilled: 'yes' }, { ...close('T0', OLD), backfilled: 'yes' }, correction('T2', MID)] },
    transcripts: { 'p/s1.jsonl': [asst('m1', 1e6)] },
  });
  for (const q of [r.quality, r.byItem['001 - Alpha'].quality]) {
    assert.equal(q.closedTasks, 1);
    assert.equal(q.backfilledCloses, 2);
    assert.equal(q.firstPassYield, 1);
  }
  assert.equal(r.normalized.costPerClosedTask, 4);
  assert.equal(r.normalized.tokensPerClosedTask, 1e6);
});

test('S8.a normalized values on a known fixture', async (t) => {
  const r = await week(t, {
    items: { '001 - Alpha': [sessionRow('s1'), close('T1'), close('T2'), audit('T1', MID, { confirmed: 4 })] },
    transcripts: { 'p/s1.jsonl': [asst('m1', 1e6), human('u1'), human('u2'), human('u3')] },
    codex: [tc(10)],
  });
  const want = { costPerClosedTask: 2, tokensPerClosedTask: 500000, costPerConfirmedFinding: 1, confirmedPerClosedTask: 2, ownerMessagesPerClosedTask: 1.5, codexTokensPerClosedTask: 5 };
  assert.deepEqual(r.normalized, want);
  assert.deepEqual(r.byItem['001 - Alpha'].normalized, { ...want, codexTokensPerClosedTask: 0 });
});

test('S8.b a zero divisor gives null', async (t) => {
  const none = await week(t, { transcripts: { 'p/s1.jsonl': [asst('m1', 1e6)] } });
  assert.deepEqual(Object.values(none.normalized), [null, null, null, null, null, null]);
  const noFindings = await week(t, { items: { '001 - Alpha': [sessionRow('s1'), close('T1')] }, transcripts: { 'p/s1.jsonl': [asst('m1', 1e6)] } });
  assert.equal(noFindings.normalized.costPerClosedTask, 4);
  assert.equal(noFindings.normalized.costPerConfirmedFinding, null);
});

test('S8.c a null cost gives null, token metrics stay', async (t) => {
  const r = await week(t, {
    items: { '001 - Alpha': [sessionRow('s1'), close('T1'), audit('T1', MID, { confirmed: 2 })] },
    transcripts: { 'p/s1.jsonl': [asst('m1', 1000, 'claude-unpriced-9')] },
  });
  assert.equal(r.normalized.costPerClosedTask, null);
  assert.equal(r.normalized.costPerConfirmedFinding, null);
  assert.equal(r.normalized.tokensPerClosedTask, 1000);
  assert.equal(r.normalized.confirmedPerClosedTask, 2);
});
