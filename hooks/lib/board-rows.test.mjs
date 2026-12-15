import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardRows } from './board-rows.mjs';

const head = '| Task | State | Validator | Detail | Updated |';
const delim = '|---|---|---|---|---|';
const row = (n, state = 'pending') => `| T${n} x | ${state} | v | d | 2026-12-01 |`;
const board = (...parts) => parts.flat().join('\n') + '\n';
const rows = (from, count, state) => Array.from({ length: count }, (_, i) => row(from + i, state));

test('BR.a rows above the title are strays, first at line 1, and the main table is untouched', () => {
  const r = boardRows(board(rows(100, 28, 'done'), '# Status', '', head, delim, rows(1, 39)));
  assert.equal(r.stray, 28);
  assert.equal(r.first, 1);
  assert.equal(r.main.length, 39);
});

test('BR.b rows after a blank line inside the main table are strays', () => {
  const r = boardRows(board('# Status', '', head, delim, rows(1, 2), '', rows(3, 2, 'done')));
  assert.equal(r.stray, 2);
  assert.equal(r.first, 8);
  assert.equal(r.main.length, 2);
});

test('BR.c every data row of a second task table is a stray', () => {
  const r = boardRows(board('# Status', '', head, delim, rows(1, 2), '', '## More', '', head, delim, rows(3, 2, 'done')));
  assert.equal(r.stray, 2);
  assert.equal(r.first, 12);
  assert.equal(r.main.length, 2);
});

test('BR.d a legend table, a fenced example and prose with a pipe are not strays', () => {
  const r = boardRows(board('# Status', '', head, delim, rows(1, 2), '',
    '| Name | Value |', '|---|---|', '| Meaning | done |', '',
    '```', '| Task | State |', '|---|---|', '| T9 x | done |', '| T8 x | pending |', '```', '',
    'The state a | done and pending | is shown above.'));
  assert.equal(r.stray, 0);
  assert.equal(r.first, 0);
  assert.equal(r.main.length, 2);
});

test('BR.e a clean board has no strays', () => {
  const r = boardRows(board('# Status', '', head, delim, rows(1, 3, 'dropped (x)')));
  assert.deepEqual({ stray: r.stray, first: r.first, main: r.main.length }, { stray: 0, first: 0, main: 3 });
});

test('BR.f without a main table, headerless rows with a state word are strays', () => {
  const r = boardRows(board('# Status', '', '| T1 a | Done (partial) | v |', '| T2 b | In Progress | v |', '| T3 c | pending (not now) | v |', '| T4 d | note | v |'));
  assert.equal(r.stray, 3);
  assert.equal(r.first, 3);
  assert.equal(r.main.length, 0);
});

test('BR.g headerless rows are read at the State column of a reordered main table', () => {
  const r = boardRows(board('# Status', '', '| Id | Task | Updated | State |', '|---|---|---|---|', '| 1 | T1 a | d | done |', '',
    '| 2 | T2 b | d | done |', '| 3 | done | d | note |'));
  assert.equal(r.stray, 1);
  assert.equal(r.first, 7);
  assert.equal(r.main.length, 1);
});

const main = ['| Task | State |', '|---|---|', '| T1 | pending |', ''];
const strayOf = (...tail) => boardRows(main.concat(tail).join('\r\n'));

test('BR.h fences follow CommonMark: the closing fence has the same character and at least the opening length', () => {
  const a = strayOf('````markdown', '```', '````', '', '| T2 | done |');
  assert.deepEqual({ stray: a.stray, first: a.first }, { stray: 1, first: 9 });
  const b = strayOf('```', '~~~', '```', '| T2 | done |');
  assert.deepEqual({ stray: b.stray, first: b.first }, { stray: 1, first: 8 });
  const c = strayOf('````', '```', '| T2 | done |', '````');
  assert.deepEqual({ stray: c.stray, first: c.first }, { stray: 0, first: 0 });
});

test('BR.i a header row needs a delimiter row of its width, and states ignore backticks and asterisks', () => {
  const a = strayOf('| Name | Value |', '|---|', '| T2 | done |');
  assert.deepEqual({ stray: a.stray, first: a.first }, { stray: 1, first: 7 });
  const b = strayOf('| **Task** | **State** |', '|---|---|', '| T2 | pending |');
  assert.deepEqual({ stray: b.stray, first: b.first }, { stray: 1, first: 7 });
  const c = strayOf('| T2 | **done** |');
  assert.deepEqual({ stray: c.stray, first: c.first }, { stray: 1, first: 5 });
});
