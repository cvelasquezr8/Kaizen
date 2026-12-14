import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek } from './week.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const asst = (id, ts, content = []) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1 }, content } });
const ask = (id) => ({ type: 'tool_use', id, name: 'AskUserQuestion', input: {} });
const human = (uuid, ts, text = 'hello', extra = {}) => JSON.stringify({ type: 'user', uuid, timestamp: ts, origin: { kind: 'human' }, message: { content: text }, ...extra });
const interrupt = (uuid, ts, asBlocks = false) => JSON.stringify({ type: 'user', uuid, timestamp: ts, message: { content: asBlocks ? [{ type: 'text', text: '[Request interrupted by user]' }] : '[Request interrupted by user for tool use]' } });

function fixture(t, files, items = []) {
  const home = scratch(t);
  const root = scratch(t);
  for (const [rel, lines] of Object.entries(files)) {
    const f = path.join(home, 'projects', rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    fs.utimesSync(f, new Date(TO), new Date(TO));
  }
  for (const name of items) fs.mkdirSync(path.join(root, name), { recursive: true });
  return { home, root };
}
const week = ({ home, root }) => buildWeek({ from: FROM, to: TO, root, claudeHome: home, codexHomes: [] });
const byId = (r, id) => r.sessions.find((s) => s.id === id);

test('S5.a human origin counts, meta, tool_result and task-notification lines do not', async (t) => {
  const r = await week(fixture(t, {
    'p/s1.jsonl': [
      human('u1', MID),
      JSON.stringify({ type: 'user', uuid: 'u2', timestamp: MID, origin: { kind: 'human' }, message: { content: [{ type: 'text', text: 'blocks' }] } }),
      human('u3', MID, 'meta', { isMeta: true }),
      JSON.stringify({ type: 'user', uuid: 'u4', timestamp: MID, origin: { kind: 'human' }, message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } }),
      JSON.stringify({ type: 'user', uuid: 'u5', timestamp: MID, origin: { kind: 'task-notification' }, message: { content: 'done' } }),
      JSON.stringify({ type: 'user', uuid: 'u6', timestamp: MID, message: { content: 'a subagent brief' } }),
      asst('m1', MID),
    ],
    'p/s2.jsonl': [human('u7', MID)],
  }));
  assert.deepEqual(r.owner, { ownerMessages: 3, interrupts: 0, questionsAsked: 0 });
  assert.equal(byId(r, 's1').owner.ownerMessages, 2);
  assert.equal(byId(r, 's2').owner.ownerMessages, 1);
  assert.equal(byId(r, 's2').responses, 0);
  assert.equal(Object.values(r.byItem).reduce((n, i) => n + i.owner.ownerMessages, 0), 3);
});

test('S5.b one uuid in two files counts once', async (t) => {
  const r = await week(fixture(t, {
    'a/s1.jsonl': [human('same', MID), asst('m1', MID)],
    'b/s2.jsonl': [human('same', MID), human('other', MID), asst('m2', MID)],
  }));
  assert.equal(r.owner.ownerMessages, 2);
  assert.equal(byId(r, 's1').owner.ownerMessages, 1);
  assert.equal(byId(r, 's2').owner.ownerMessages, 1);
});

test('S5.c interrupts count once per uuid, as text or as blocks', async (t) => {
  const r = await week(fixture(t, {
    'a/s1.jsonl': [interrupt('i1', MID), interrupt('i2', MID, true), asst('m1', MID)],
    'b/s2.jsonl': [interrupt('i1', MID), asst('m2', MID)],
  }));
  assert.equal(r.owner.interrupts, 2);
  assert.equal(r.owner.ownerMessages, 0);
});

test('S5.d AskUserQuestion counts once per tool_use id', async (t) => {
  const r = await week(fixture(t, {
    'a/s1.jsonl': [asst('m1', MID, [ask('t1'), ask('t2'), { type: 'tool_use', id: 't3', name: 'Bash' }])],
    'b/s2.jsonl': [asst('m2', MID, [ask('t1')]), asst('m3', MID, [ask('t4')])],
  }));
  assert.equal(r.owner.questionsAsked, 3);
  assert.equal(byId(r, 's1').owner.questionsAsked, 2);
  assert.equal(byId(r, 's2').owner.questionsAsked, 1);
});

test('S5.e lines outside the window are not counted', async (t) => {
  const r = await week(fixture(t, {
    'a/s1.jsonl': [
      human('u1', '2026-12-07T19:59:59Z'), human('u2', TO), interrupt('i1', '2026-12-01T00:00:00Z'),
      asst('m1', TO, [ask('t1')]), human('u3', FROM), asst('m2', MID),
    ],
  }));
  assert.deepEqual(r.owner, { ownerMessages: 1, interrupts: 0, questionsAsked: 0 });
});

test('S5.f AskUserQuestion in a later line of the same message id is counted', async (t) => {
  const r = await week(fixture(t, {
    'a/s1.jsonl': [asst('m1', MID, [{ type: 'text', text: 'thinking' }]), asst('m1', MID, [ask('t1')]), asst('m1', MID, [ask('t2')])],
    'b/s2.jsonl': [asst('m1', MID, [ask('t2'), ask('t3')])],
  }));
  assert.equal(r.owner.questionsAsked, 3);
  assert.equal(byId(r, 's1').owner.questionsAsked, 2);
  assert.equal(byId(r, 's2').owner.questionsAsked, 1);
  // tokens and responses still count once per message id
  assert.equal(r.totals.responses, 1);
  assert.equal(r.totals.tokens.total, 1);
});

test('S5.g an interrupt line with isMeta is counted', async (t) => {
  const r = await week(fixture(t, {
    'a/s1.jsonl': [interrupt('i1', MID).replace('"type":"user"', '"type":"user","isMeta":true'), human('u1', MID, 'meta', { isMeta: true }), asst('m1', MID)],
  }));
  assert.equal(r.owner.interrupts, 1);
  assert.equal(r.owner.ownerMessages, 0);
});

test('S4.e2 the first owner message joins the titles in the item-number rule', async (t) => {
  const r = await week(fixture(t, {
    'p/s1.jsonl': [human('u1', MID, 'please continue item 002'), asst('m1', MID)],
    'p/s2.jsonl': [human('u2', MID, 'compare 001 and 002'), asst('m2', MID)],
    'p/s3.jsonl': [JSON.stringify({ type: 'ai-title', aiTitle: 'about 001', sessionId: 's3' }), human('u3', MID, 'and 002 too'), asst('m3', MID)],
  }, ['001 - Alpha', '002 - Beta']));
  assert.equal(byId(r, 's1').item, '002 - Beta');
  assert.equal(byId(r, 's1').attribution, 'title');
  assert.equal(byId(r, 's2').item, 'unassigned');
  assert.equal(byId(r, 's3').item, 'unassigned');
});
