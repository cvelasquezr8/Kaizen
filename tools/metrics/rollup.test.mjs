import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSession, parseTag } from './session.mjs';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';

function asst(id, model, { input = 0, output = 0, read = 0, w5 = 0, w1 = 0 } = {}) {
  return JSON.stringify({
    type: 'assistant',
    message: { id, model, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: w5 + w1, cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 }, speed: 'standard' } },
  });
}
// agents: { <agentId>: { type, description, lines } } written as subagent files with meta.
function makeSession(t, mainLines, agents) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-rollup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const proj = path.join(home, 'projects', 'proj');
  const sub = path.join(proj, 'sess-r', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(proj, 'sess-r.jsonl');
  fs.writeFileSync(file, mainLines.join('\n') + '\n');
  for (const [id, a] of Object.entries(agents)) {
    fs.writeFileSync(path.join(sub, `agent-${id}.jsonl`), a.lines.join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${id}.meta.json`), JSON.stringify({ agentType: a.type, description: a.description, model: SONNET }));
  }
  return file;
}
const FIVE = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'];

test('parseTag [T3/r2] gives task T3 round 2', () => {
  assert.deepEqual(parseTag('[T3/r2] Audit the change'), { task: 'T3', round: 2 });
});

test('parseTag [T3] means round 1', () => {
  assert.deepEqual(parseTag('[T3] Write the tests'), { task: 'T3', round: 1 });
});

test('parseTag with no tag is untagged with a null round', () => {
  assert.deepEqual(parseTag('Recheck 12 confirmed findings'), { task: 'untagged', round: null });
  assert.deepEqual(parseTag(''), { task: 'untagged', round: null });
  assert.deepEqual(parseTag(undefined), { task: 'untagged', round: null });
  assert.deepEqual(parseTag('see [T3/r2] later'), { task: 'untagged', round: null });
});

test('parseTag [T3/rx] is untagged', () => {
  assert.deepEqual(parseTag('[T3/rx] bad round'), { task: 'untagged', round: null });
});

test('parseTag [ ] is untagged', () => {
  assert.deepEqual(parseTag('[ ] empty tag'), { task: 'untagged', round: null });
});

test('parseTag accepts dotted and dashed task names and multi-digit rounds', () => {
  assert.deepEqual(parseTag('[T1.2-a/r12] x'), { task: 'T1.2-a', round: 12 });
});

test('task and round come from the description of each subagent', async (t) => {
  const file = makeSession(t, [asst('m1', OPUS, { input: 1 })], {
    a1: { type: 'validator', description: '[T3/r2] Audit', lines: [asst('s1', SONNET, { input: 10 })] },
    a2: { type: 'worker', description: '[T3] Build', lines: [asst('s2', SONNET, { input: 20 })] },
    a3: { type: 'worker', description: 'No tag here', lines: [asst('s3', SONNET, { input: 40 })] },
  });
  const s = await readSession(file);
  const by = Object.fromEntries(s.agents.map((a) => [a.id, a]));
  assert.deepEqual([by.a1.task, by.a1.round], ['T3', 2]);
  assert.deepEqual([by.a2.task, by.a2.round], ['T3', 1]);
  assert.deepEqual([by.a3.task, by.a3.round], ['untagged', null]);
  assert.deepEqual(Object.keys(s.byTaskRound).sort(), ['T3/1', 'T3/2', 'untagged/-']);
  assert.equal(s.byTaskRound['T3/2'].tokens.input, 10);
  assert.equal(s.byTask.T3.tokens.input, 30);
  assert.equal(s.byTask.T3.agents, 2);
  assert.equal(s.byTask.untagged.tokens.input, 41);
});

test('override wins over the description and over a missing tag', async (t) => {
  const file = makeSession(t, [asst('m1', OPUS, { input: 1 })], {
    a1: { type: 'validator', description: '[T3/r2] Audit', lines: [asst('s1', SONNET, { input: 10 })] },
    a2: { type: 'worker', description: 'No tag here', lines: [asst('s2', SONNET, { input: 20 })] },
  });
  const s = await readSession(file, { overrides: { a1: { task: 'T9', round: 3 }, a2: { task: 'T4', round: 1 } } });
  const by = Object.fromEntries(s.agents.map((a) => [a.id, a]));
  assert.deepEqual([by.a1.task, by.a1.round], ['T9', 3]);
  assert.deepEqual([by.a2.task, by.a2.round], ['T4', 1]);
  assert.equal(s.byTaskRound['T9/3'].tokens.input, 10);
  assert.equal(s.byTaskRound['T3/2'], undefined);
});

test('rollup sums equal the agent sums for role, task, round, model and total', async (t) => {
  const file = makeSession(t, [asst('m1', OPUS, { input: 1e6, output: 1000, read: 5, w5: 7, w1: 9 }), asst('m2', OPUS, { input: 3 })], {
    a1: { type: 'validator', description: '[T1/r1] A', lines: [asst('s1', SONNET, { input: 100, output: 10, read: 1, w5: 2, w1: 3 })] },
    a2: { type: 'validator', description: '[T1/r2] B', lines: [asst('s2', SONNET, { input: 200, output: 20 }), asst('s3', 'claude-haiku-5-5', { input: 7 })] },
    a3: { type: 'worker', description: '[T2] C', lines: [asst('s4', SONNET, { input: 400, w1: 50 })] },
  });
  const s = await readSession(file);
  const sumOf = (agents) => ({
    responses: agents.reduce((n, a) => n + a.responses, 0),
    cost: agents.reduce((n, a) => n + a.cost_priced, 0),
    tokens: Object.fromEntries(FIVE.map((k) => [k, agents.reduce((n, a) => n + a.tokens[k], 0)])),
  });
  const check = (rolled, agents) => {
    const e = sumOf(agents);
    assert.equal(rolled.agents, agents.length);
    assert.equal(rolled.responses, e.responses);
    assert.deepEqual(rolled.tokens, e.tokens);
    near(rolled.cost, e.cost);
    near(rolled.cost_priced, e.cost);
  };
  check(s.total, s.agents);
  for (const role of new Set(s.agents.map((a) => a.role))) check(s.byRole[role], s.agents.filter((a) => a.role === role));
  for (const task of new Set(s.agents.map((a) => a.task))) check(s.byTask[task], s.agents.filter((a) => a.task === task));
  for (const key of Object.keys(s.byTaskRound)) check(s.byTaskRound[key], s.agents.filter((a) => `${a.task}/${a.round ?? '-'}` === key));
  assert.equal(Object.values(s.byTaskRound).reduce((n, x) => n + x.responses, 0), s.total.responses);
  // per model: the same tokens regrouped by model
  const modelTotal = Object.values(s.byModel).reduce((n, x) => n + x.cost_priced, 0);
  near(modelTotal, s.total.cost_priced);
  assert.equal(Object.values(s.byModel).reduce((n, x) => n + x.responses, 0), s.total.responses);
  assert.equal(s.byModel['claude-haiku-5-5'].responses, 1);
  assert.equal(s.byModel[SONNET].agents, 3);
});

test('rollup sum with an unpriced agent: cost null in each rollup that holds it, priced part kept', async (t) => {
  const file = makeSession(t, [asst('m1', OPUS, { input: 1e6 })], {
    a1: { type: 'worker', description: '[T1/r1] A', lines: [asst('s1', 'claude-mystery-9', { input: 5 })] },
    a2: { type: 'worker', description: '[T2/r1] B', lines: [asst('s2', SONNET, { input: 1e6 })] },
  });
  const s = await readSession(file);
  assert.equal(s.byTask.T1.cost, null);
  near(s.byTask.T1.cost_priced, 0);
  near(s.byTask.T2.cost, 2);
  assert.equal(s.byRole.worker.cost, null);
  near(s.byRole.worker.cost_priced, 2);
  assert.equal(s.total.cost, null);
  near(s.total.cost_priced, 6);
});
