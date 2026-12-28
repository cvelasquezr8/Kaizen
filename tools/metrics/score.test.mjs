import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskScores, firstPassYield, firstPassCounts } from './score.mjs';

const W = { start: 100, per_confirmed: 15, per_extra_round: 20, per_escaped: 30, floor: 0 };
const audit = (task, round, auditor, confirmed) => ({ kind: 'audit', task, round, auditor, reported: confirmed, unique: confirmed, confirmed, refuted: 0, unproven: 0 });
const escaped = (task) => ({ kind: 'escaped', task, note: 'later defect' });
const one = (rows, task) => taskScores(rows, W).find((s) => s.task === task);

test('0 confirmed in 1 round -> 100', () => {
  const s = one([audit('T1', 1, 'validator', 0), audit('T1', 1, 'codex', 0)], 'T1');
  assert.deepEqual(s, { task: 'T1', confirmed: 0, rounds: 1, escaped: 0, score: 100, red: null, green: null, tests_added: null });
});

test('3 confirmed over 2 rounds -> 35', () => {
  const rows = [audit('T1', 1, 'validator', 2), audit('T1', 2, 'validator', 1)];
  const s = one(rows, 'T1');
  assert.equal(s.confirmed, 3);
  assert.equal(s.rounds, 2);
  assert.equal(s.score, 35);
});

test('8 confirmed -> 0: the floor stops the score from going negative', () => {
  const s = one([audit('T1', 1, 'validator', 8)], 'T1');
  assert.equal(s.confirmed, 8);
  assert.equal(s.score, 0);
  assert.equal(taskScores([audit('T1', 1, 'v', 8)], { ...W, floor: 10 })[0].score, 10);
});

test('1 escaped only -> 70', () => {
  const s = one([escaped('T1')], 'T1');
  assert.deepEqual(s, { task: 'T1', confirmed: 0, rounds: 1, escaped: 1, score: 70, red: null, green: null, tests_added: null });
});

test('the verifier row of a round wins over the per-auditor rows; max auditor count otherwise', () => {
  const rows = [
    audit('T1', 1, 'validator', 3), audit('T1', 1, 'codex', 2), audit('T1', 1, 'verifier', 2),
    audit('T1', 2, 'validator', 1), audit('T1', 2, 'codex', 4),
    audit('T2', 1, 'validator', 5), audit('T2', 1, 'verifier', 0),
  ];
  assert.equal(one(rows, 'T1').confirmed, 2 + 4);
  assert.equal(one(rows, 'T2').confirmed, 0);
});

test('tasks come sorted, include escaped-only and tdd-only tasks, and carry the last tdd row', () => {
  const rows = [
    escaped('T10'),
    { kind: 'tdd', task: 'T2', red: 'no', green: 'no', tests_added: 1 },
    { kind: 'tdd', task: 'T2', red: 'yes', green: 'yes', tests_added: 9 },
    audit('T3', 1, 'validator', 0),
    { kind: 'session', id: 's' },
    { kind: 'tag', agent: 'a', task: 'T9', round: 1 },
  ];
  const all = taskScores(rows, W);
  assert.deepEqual(all.map((s) => s.task), ['T2', 'T3', 'T10']);
  assert.deepEqual([all[0].red, all[0].green, all[0].tests_added], ['yes', 'yes', 9]);
  assert.equal(all[1].red, null);
  assert.deepEqual(taskScores([], W), []);
});

test('first-pass yield: tasks with 0 confirmed in round 1 over tasks audited in round 1', () => {
  const rows = [
    audit('T1', 1, 'validator', 0),
    audit('T2', 1, 'validator', 2), audit('T2', 2, 'validator', 0),
    audit('T3', 1, 'validator', 3), audit('T3', 1, 'verifier', 0),
    audit('T4', 2, 'validator', 0),
    escaped('T5'),
  ];
  assert.equal(firstPassYield(rows), 2 / 3);
});

test('first-pass yield is null when no task has a round-1 audit row', () => {
  assert.equal(firstPassYield([]), null);
  assert.equal(firstPassYield([escaped('T1'), audit('T1', 2, 'validator', 0)]), null);
});

test('weights come from the parameter, not from the code', () => {
  const rows = [audit('T1', 1, 'validator', 2), audit('T1', 2, 'validator', 0), escaped('T1')];
  assert.equal(taskScores(rows, W)[0].score, 100 - 30 - 20 - 30);
  const other = { start: 50, per_confirmed: 1, per_extra_round: 2, per_escaped: 3, floor: 40 };
  assert.equal(taskScores(rows, other)[0].score, 43);
  assert.equal(taskScores(rows, { ...other, floor: 45 })[0].score, 45);
});

const correction = (task, round) => ({ kind: 'correction', task, round });

test('a correction row raises rounds even without an audit of that round', () => {
  const s = one([audit('T1', 1, 'validator', 0), correction('T1', 2)], 'T1');
  assert.equal(s.rounds, 2);
  assert.equal(s.score, 80);
});

test('rounds is at least 1 for a task with only escaped or only tdd rows', () => {
  assert.equal(one([escaped('T1')], 'T1').rounds, 1);
  assert.equal(one([{ kind: 'tdd', task: 'T2', red: 'yes', green: 'yes', tests_added: 1 }], 'T2').rounds, 1);
  assert.equal(one([{ kind: 'tdd', task: 'T2', red: 'yes', green: 'yes', tests_added: 1 }], 'T2').score, 100);
});

test('combined: 2 confirmed in round 1, a round 2 correction and 1 escaped -> 20', () => {
  const rows = [audit('T1', 1, 'validator', 2), correction('T1', 2), escaped('T1')];
  const s = one(rows, 'T1');
  assert.equal(s.rounds, 2);
  assert.equal(s.score, 100 - 30 - 20 - 30);
});

test('first-pass counts: the two numbers behind the yield, over the rows given', () => {
  const rows = [
    audit('T1', 1, 'validator', 0),
    audit('T2', 1, 'validator', 2),
    audit('T3', 1, 'validator', 3), audit('T3', 1, 'verifier', 0),
    audit('T4', 2, 'validator', 0),
    escaped('T5'),
  ];
  assert.deepEqual(firstPassCounts(rows), { passed: 2, audited: 3 });
  assert.deepEqual(firstPassCounts([escaped('T1')]), { passed: 0, audited: 0 });
});
