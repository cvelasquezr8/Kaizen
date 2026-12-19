import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reviewState } from './review-state.mjs';

const script = fileURLToPath(new URL('./review-state.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-review-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const plan = (rows, { crlf = false } = {}) => [
  '# Plan',
  '',
  '## Tasks',
  '| Task | State | Validator | Expected | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- |',
  '| T1 First | done | `x` | `y` | z | 2026-12-18 |',
  '',
  '## Final review',
  '| Task | State | Validator | Expected | Updated |',
  '| --- | --- | --- | --- | --- |',
  ...rows,
  '',
  '## Log',
  '- L1 | A9 | pending',
  '',
].join(crlf ? '\r\n' : '\n');

const row = (id, state, extra = 'check') => `| ${id} ${extra} | ${state} | \`node --test a | b\` | \`fail 0\` | 2026-12-18 |`;

test('1 every id done prints REVIEW DONE with the ids in the order asked', () => {
  const text = plan([row('A1', 'done'), row('A2', 'done'), row('A3', 'done'), row('A4', 'done')]);
  assert.deepEqual(reviewState(text, ['A1', 'A2', 'A3', 'A4']), { ok: true, line: 'REVIEW DONE A1 A2 A3 A4' });
  assert.deepEqual(reviewState(text, ['A4', 'A1']), { ok: true, line: 'REVIEW DONE A4 A1' });
});

test('2 one pending id prints REVIEW NOT DONE with its state and fails', () => {
  const text = plan([row('A1', 'done'), row('A2', 'pending'), row('A3', 'done')]);
  assert.deepEqual(reviewState(text, ['A1', 'A2', 'A3']), { ok: false, line: 'REVIEW NOT DONE A2=pending' });
  const two = plan([row('A1', 'partial'), row('A2', 'pending')]);
  assert.deepEqual(reviewState(two, ['A1', 'A2']), { ok: false, line: 'REVIEW NOT DONE A1=partial A2=pending' });
});

test('3 the word done in another cell does not count; only the State cell, exactly', () => {
  const text = plan([
    '| A1 done check | pending | `node --test done` | `done` | done |',
    '| A2 check | done later | `x` | `y` | 2026-12-18 |',
    '| A3 check | Done | `x` | `y` | 2026-12-18 |',
    '| A4 check | `done` | `x` | `y` | 2026-12-18 |',
  ]);
  assert.deepEqual(reviewState(text, ['A1', 'A2', 'A3', 'A4']), {
    ok: false, line: 'REVIEW NOT DONE A1=pending A2=done later A3=Done A4=`done`',
  });
});

test('4 an id with no row is reported missing; the task table and later sections are not read', () => {
  const text = plan([row('A1', 'done')]);
  assert.deepEqual(reviewState(text, ['A1', 'A9']), { ok: false, line: 'REVIEW NOT DONE A9=missing' });
  // T1 is `done` in the Tasks table and A9 is `pending` in the Log: neither is part of the Final review table.
  assert.deepEqual(reviewState(text, ['T1']), { ok: false, line: 'REVIEW NOT DONE T1=missing' });
});

test('5 a pipe inside a backtick span or after a backslash, left of the State column, does not shift it; CRLF is read', () => {
  const text = [
    '## Final review',
    '| Task | Validator | Expected | State |',
    '| --- | --- | --- | --- |',
    '| A1 check | `a | b` | `x \\| y` | done |',
    '| A2 check | plain | `p | q | r` | done |',
    '| A3 check | `a | b` | `c` | pending |',
    '',
  ].join('\r\n');
  assert.deepEqual(reviewState(text, ['A1', 'A2']), { ok: true, line: 'REVIEW DONE A1 A2' });
  assert.deepEqual(reviewState(text, ['A3']), { ok: false, line: 'REVIEW NOT DONE A3=pending' });
});

test('6 the State column is found by its header name, wherever it is', () => {
  const text = [
    '## Final review',
    '| Task | Validator | State |',
    '| --- | --- | --- |',
    '| A1 x | `v` | done |',
  ].join('\n');
  assert.deepEqual(reviewState(text, ['A1']), { ok: true, line: 'REVIEW DONE A1' });
});

test('7 no Final review section, no table or no State column is an error, never DONE', () => {
  assert.deepEqual(reviewState('# Plan\n\n## Tasks\n| Task | State |\n| --- | --- |\n| A1 x | done |\n', ['A1']), { ok: false, line: 'REVIEW ERROR no Final review section' });
  assert.deepEqual(reviewState('## Final review\nnothing here\n', ['A1']), { ok: false, line: 'REVIEW ERROR no Final review table' });
  assert.deepEqual(reviewState('## Final review\n| Task | Validator |\n| --- | --- |\n| A1 x | done |\n', ['A1']), { ok: false, line: 'REVIEW ERROR no State column' });
  assert.deepEqual(reviewState(plan([row('A1', 'done')]), []), { ok: false, line: 'REVIEW ERROR no ids given' });
});

test('8 command line: exit 0 and DONE, exit 1 and NOT DONE, exit 1 and usage, exit 1 for an unreadable plan', () => {
  const file = path.join(root, 'plan.md');
  fs.writeFileSync(file, plan([row('A1', 'done'), row('A2', 'pending')]));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const ok = run(file, 'A1');
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), 'REVIEW DONE A1');
  const no = run(file, 'A1', 'A2');
  assert.equal(no.status, 1);
  assert.equal(no.stdout.trim(), 'REVIEW NOT DONE A2=pending');
  const usage = run(file);
  assert.equal(usage.status, 1);
  assert.match(usage.stdout, /^REVIEW ERROR/);
  const gone = run(path.join(root, 'missing.md'), 'A1');
  assert.equal(gone.status, 1);
  assert.match(gone.stdout, /^REVIEW ERROR cannot read /);
});

test('9 only the table right after the heading counts: a later table under a sub heading or after prose supplies no id', () => {
  const text = [
    '## Final review',
    '| Task | State |',
    '| --- | --- |',
    '| A1 x | done |',
    '',
    '### Examples',
    '| Task | State |',
    '| --- | --- |',
    '| A9 x | done |',
    '',
    'Some prose.',
    '| A8 x | done |',
    '',
  ].join('\n');
  assert.deepEqual(reviewState(text, ['A1']), { ok: true, line: 'REVIEW DONE A1' });
  assert.deepEqual(reviewState(text, ['A1', 'A9', 'A8']), { ok: false, line: 'REVIEW NOT DONE A9=missing A8=missing' });
  // a blank line between the heading and the table is fine; prose between them means there is no table
  assert.deepEqual(reviewState('## Final review\n\n| Task | State |\n| --- | --- |\n| A1 x | done |\n', ['A1']), { ok: true, line: 'REVIEW DONE A1' });
  assert.deepEqual(reviewState('## Final review\nSee below.\n| Task | State |\n| --- | --- |\n| A1 x | done |\n', ['A1']), { ok: false, line: 'REVIEW ERROR no Final review table' });
});

test('10 an id with two rows is NOT DONE as duplicate, even when both say done', () => {
  const text = plan([row('A1', 'done'), row('A2', 'done'), row('A1', 'done'), row('A3', 'done'), row('A3', 'pending')]);
  assert.deepEqual(reviewState(text, ['A1', 'A2']), { ok: false, line: 'REVIEW NOT DONE A1=duplicate' });
  assert.deepEqual(reviewState(text, ['A3', 'A1']), { ok: false, line: 'REVIEW NOT DONE A3=duplicate A1=duplicate' });
  assert.deepEqual(reviewState(text, ['A2']), { ok: true, line: 'REVIEW DONE A2' });
});
