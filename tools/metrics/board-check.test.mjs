import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'metrics.mjs');
const TIME = '2026-12-10T12:00:00Z';
const close = (task, extra = {}) => JSON.stringify({ kind: 'close', time: TIME, task, ...extra });
const board = (...rows) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |',
  ...rows.map(([task, state]) => `| ${task} | ${state} | v | d | 2026-12-10 |`), ''].join('\n');

// An item folder with the given STATUS.md text and ledger lines; null leaves the file out.
function item(t, status, ledger) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (status !== null) fs.writeFileSync(path.join(dir, 'STATUS.md'), status);
  if (ledger !== null) {
    fs.mkdirSync(path.join(dir, 'metrics'));
    fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), ledger.join('\n') + '\n');
  }
  return dir;
}
const run = (...args) => spawnSync(process.execPath, [CLI, 'board-check', ...args], { encoding: 'utf8' });
const linesOf = (s) => s.split(/\r?\n/).filter(Boolean);
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((f) => {
  const p = path.join(dir, f);
  return [f, fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : null];
});

test('every closed task done or dropped on the board is OK with the number of closed tasks', (t) => {
  const dir = item(t, board(['🆕 T1 first part', '**done**'], ['T2', 'dropped'], ['T3', 'pending']), [close('T1'), close('T2', { backfilled: 'yes' }), close('T1')]);
  const before = snapshot(dir);
  const r = run(dir);
  assert.deepEqual([r.status, linesOf(r.stdout), r.stderr], [0, ['BOARD-CHECK OK 2'], '']);
  assert.deepEqual(snapshot(dir), before, 'read only');
});

test('one line per mismatch: another state, or no row on the board', (t) => {
  const r = run(item(t, board(['T1', 'done'], ['T2', 'in progress'], ['T3', 'pending']), [close('T1'), close('T2'), close('T9')]));
  assert.equal(r.status, 1);
  assert.deepEqual(linesOf(r.stdout), [
    'MISMATCH T2: closed in the ledger, in progress on the board',
    'MISMATCH T9: closed in the ledger, no row on the board',
  ]);
});

test('a task with several rows is OK when one of them is done', (t) => {
  const r = run(item(t, board(['T1', 'pending'], ['T1 again', 'done']), [close('T1')]));
  assert.deepEqual([r.status, linesOf(r.stdout)], [0, ['NOTE T1: also has a row in state pending', 'BOARD-CHECK OK 1']]);
});

test('no ledger or no close row is OK 0', (t) => {
  for (const ledger of [null, [JSON.stringify({ kind: 'session', time: TIME, id: 's1' })]]) {
    const r = run(item(t, board(['T1', 'pending']), ledger));
    assert.deepEqual([r.status, linesOf(r.stdout)], [0, ['BOARD-CHECK OK 0']]);
  }
});

test('an unreadable ledger line is told on stderr', (t) => {
  const r = run(item(t, board(['T1', 'done']), [close('T1'), '{broken']));
  assert.deepEqual([r.status, linesOf(r.stdout)], [1, []]);
  assert.match(r.stderr, /1 unreadable ledger line/);
});

test('a board or ledger that cannot be read never says OK', (t) => {
  const noBoard = item(t, null, [close('T1')]);
  const noTable = item(t, '# Board\n', [close('T1')]);
  const badLedger = item(t, board(['T1', 'done']), null);
  fs.mkdirSync(path.join(badLedger, 'metrics', 'ledger.jsonl'), { recursive: true });
  for (const dir of [noBoard, noTable, badLedger]) {
    const r = run(dir);
    assert.deepEqual([r.status, r.stdout], [1, ''], dir);
    assert.match(r.stderr, /^board-check: /);
  }
});

test('a missing item folder argument or an extra one is a usage error', (t) => {
  const dir = item(t, board(), []);
  for (const args of [[], [dir, dir], ['--json', dir]]) {
    const r = run(...args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /usage: node metrics\.mjs/);
  }
});

test('every task id the ledger accepts is found on the board', (t) => {
  for (const id of ['WC', 'GRD-PUSH', 'HWCLI', 'T1.2', 'T1_a', '2A']) {
    const r = run(item(t, board([id, 'done']), [close(id)]));
    assert.deepEqual([r.status, linesOf(r.stdout)], [0, ['BOARD-CHECK OK 1']], id);
  }
  const marked = run(item(t, board(['🆕 **WC** after T1', 'done'], ['⚠️`T2`: part', 'done']), [close('WC'), close('T2')]));
  assert.deepEqual([marked.status, linesOf(marked.stdout)], [0, ['BOARD-CHECK OK 2']]);
});

test('a closing dot, colon or comma after the id in the Task cell is not part of it', (t) => {
  for (const [cell, id] of [['T1. title', 'T1'], ['T1: title', 'T1'], ['T1, title', 'T1'], ['**T1.2.** title', 'T1.2']]) {
    const r = run(item(t, board([cell, 'done']), [close(id)]));
    assert.deepEqual([r.status, linesOf(r.stdout)], [0, ['BOARD-CHECK OK 1']], cell);
  }
});

test('an id named later in the Task cell of another row does not settle a pending task', (t) => {
  const r = run(item(t, board(['WC after T1', 'done'], ['T1', 'pending']), [close('T1')]));
  assert.deepEqual([r.status, linesOf(r.stdout)], [1, ['MISMATCH T1: closed in the ledger, pending on the board']]);
});

test('a settled task with another row in another state is noted and stays OK', (t) => {
  const reopened = run(item(t, board(['T1', 'done'], ['T1 reopened', 'pending'], ['T1 again', 'question']), [close('T1')]));
  assert.deepEqual([reopened.status, linesOf(reopened.stdout)], [0, ['NOTE T1: also has a row in state pending', 'BOARD-CHECK OK 1']]);
  const dropped = run(item(t, board(['T2 build', 'in progress'], ['T2 docs', 'dropped'], ['T3', 'done'], ['T3 b', 'dropped'], ['T4', 'done'], ['T4 b', 'pending']), [close('T2'), close('T3')]));
  assert.deepEqual([dropped.status, linesOf(dropped.stdout)], [0, ['NOTE T2: also has a row in state in progress', 'BOARD-CHECK OK 2']]);
});

test('a ledger line that cannot be read or fails the schema is exit 1 with the count and no OK', (t) => {
  for (const [status, ledger, count] of [
    [board(['T1', 'pending']), [close('T1', { tier: 'extreme' })], 1],
    [board(['T1', 'pending'], ['T2', 'done']), [close('T2'), JSON.stringify({ kind: 'close', time: 'invalid', task: 'T1' })], 1],
    [board(['T1', 'done']), [close('T1'), '{broken', '[1]'], 2],
  ]) {
    const r = run(item(t, status, ledger));
    assert.deepEqual([r.status, linesOf(r.stdout)], [1, []], ledger.join());
    assert.match(r.stderr, new RegExp(`^board-check: ${count} unreadable ledger line\\(s\\), first at line \\d+\\r?\\n$`));
  }
});

test('control characters in board text are printed escaped', (t) => {
  const state = 'pending\rBOARD-CHECK OK 1\x1b[2K\x9b1G';
  const shown = 'pending\\x0dBOARD-CHECK OK 1\\x1b[2K\\x9b1G';
  const mismatch = run(item(t, board(['T1', state]), [close('T1')]));
  assert.deepEqual([mismatch.status, mismatch.stdout], [1, `MISMATCH T1: closed in the ledger, ${shown} on the board\n`]);
  const note = run(item(t, board(['T1', 'done'], ['T1 b', state]), [close('T1')]));
  assert.deepEqual([note.status, note.stdout], [0, `NOTE T1: also has a row in state ${shown}\nBOARD-CHECK OK 1\n`]);
});

test('a board table without the Updated column is rejected', (t) => {
  const r = run(item(t, ['| Task | State |', '| --- | --- |', '| T1 | done |', ''].join('\n'), [close('T1')]));
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', 'board-check: STATUS.md has no table with Task, State and Updated columns\n']);
});

test('a state that only starts with done is a mismatch', (t) => {
  const r = run(item(t, board(['T1', 'done (partial)']), [close('T1')]));
  assert.deepEqual([r.status, linesOf(r.stdout)], [1, ['MISMATCH T1: closed in the ledger, done (partial) on the board']]);
});
