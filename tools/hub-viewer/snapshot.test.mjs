import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { isValidRecord } from '../hub/records.mjs';
import { makeFixture } from './fixture.mjs';
import { snapshot } from './snapshot.mjs';

const NOW = Date.now();
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

const setup = (t) => {
  const fx = makeFixture({ now: NOW });
  t.after(fx.cleanup);
  return fx;
};
const snap = (fx, options = {}) => snapshot({ itemDir: fx.itemDir, hubDir: fx.hubDir, now: NOW, ...options });
const workerOf = (result, task) => result.workers.find((w) => w.task === task);
const boardFile = (fx) => path.join(fx.itemDir, 'STATUS.md');
const eventsFile = (fx) => path.join(fx.itemDir, 'hub', 'events.jsonl');
const editRecord = (fx, task, changes) => {
  const file = path.join(fx.hubDir, `${task.toLowerCase()}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...changes }));
};
const filesUnder = (dir) => ['.', ...fs.readdirSync(dir, { recursive: true }).sort()].map((name) => {
  const stat = fs.statSync(path.join(dir, name));
  return [name, stat.isDirectory() ? 'dir' : stat.size, stat.mtimeMs];
});

test('board counts', (t) => {
  const fx = setup(t);
  const result = snap(fx);
  assert.deepEqual(result.board.counts, { done: 2, inProgress: 1, question: 1, blocked: 1, pending: 1, dropped: 1, other: 1, total: 7 });
  assert.equal(result.board.rows.length, 8);
  assert.equal(result.board.stray, 0);
  assert.deepEqual(result.item, { id: '777', name: 'Sample', dir: fx.itemDir });
  assert.equal(result.generatedAt, new Date(NOW).toISOString());
  assert.deepEqual(result.warnings, []);
});

test('state, note and id', (t) => {
  const fx = setup(t);
  const { rows } = snap(fx).board;
  assert.deepEqual(rows[1], {
    id: 'T2', task: '🆕 T2 Add pane', state: 'in progress', note: 'half way',
    validator: 'node pane', expected: 'pane', detail: 'second', updated: '2026-01-02',
  });
  assert.deepEqual([rows[2].state, rows[2].note], ['question', 'which port?']);
  assert.deepEqual([rows[0].state, rows[0].note], ['done', '']);
  assert.deepEqual([rows[6].state, rows[6].task], ['other', 'T7 <b>Odd</b>']);

  fx.writeBoard([
    '| Task | State |',
    '| --- | --- |',
    '| T1 | blocked (waiting for review (API (v2))) |',
    '| T2 | blocked (a (b (c)) d) |',
    '| T3 | blocked (cut (x) |',
    '| T4 | **Done** |',
    '| T5 | In Progress (half) |',
  ].join('\n'));
  assert.deepEqual(snap(fx).board.rows.map((r) => [r.state, r.note]), [
    ['blocked', 'waiting for review (API (v2))'],
    ['blocked', 'a (b (c)) d'],
    ['blocked', ''],
    ['done', ''],
    ['in progress', 'half'],
  ]);
});

test('stray rows', (t) => {
  const fx = setup(t);
  fs.appendFileSync(boardFile(fx), '\n| T9 Late | pending | v | e | d | 2026-01-09 |\n');
  const result = snap(fx);
  assert.equal(result.board.stray, 1);
  assert.equal(result.board.rows.length, 8);
  assert.deepEqual(result.warnings, ['1 row outside the table']);
  fs.appendFileSync(boardFile(fx), '| T10 Later | pending | v | e | d | 2026-01-10 |\n');
  assert.deepEqual(snap(fx).warnings, ['2 rows outside the table']);
});

test('audit', (t) => {
  const fx = setup(t);
  assert.equal(snap(fx).audit, null);
  fs.writeFileSync(path.join(fx.itemDir, 'AUDIT.md'), '# Audit without a task table\n');
  assert.equal(snap(fx).audit, null);
  fs.writeFileSync(path.join(fx.itemDir, 'AUDIT.md'), [
    '| Task | State | Validator | Expected | Updated |',
    '| --- | --- | --- | --- | --- |',
    '| A1 Tests | done | node test | fail 0 | 2026-01-01 |',
    '| A2 Squash | pending | git log | one commit | 2026-01-02 |',
  ].join('\r\n'));
  const { audit } = snap(fx);
  assert.deepEqual(audit.counts, { done: 1, inProgress: 0, question: 0, blocked: 0, pending: 1, dropped: 0, other: 0, total: 2 });
  assert.equal(audit.stray, 0);
  assert.deepEqual(audit.rows.map((r) => [r.id, r.expected, r.detail]), [['A1', 'fail 0', ''], ['A2', 'one commit', '']]);
  // A warning of the audit board says so, to tell it from the same one of the board.
  fs.writeFileSync(path.join(fx.itemDir, 'AUDIT.md'), '| Task | State |\n| --- | --- |\n| A1 Tests | done | extra |\n');
  assert.deepEqual(snap(fx).warnings, ['audit: 1 long row']);
  fs.writeFileSync(path.join(fx.itemDir, 'AUDIT.md'), '| Task | State |\n| --- | --- |\n| A1 Tests | done |\n| A2 |\n\n| A3 Late | pending |\n');
  assert.deepEqual(snap(fx).warnings, ['audit: 1 short row skipped', 'audit: 1 row outside the table']);
});

test('live worker', (t) => {
  const fx = setup(t);
  const worker = workerOf(snap(fx), '777-T2');
  assert.deepEqual([worker.pane, worker.col, worker.row, worker.opened, worker.closed], ['live', 'L', 0, ago(41), null]);
  assert.equal(worker.elapsedMs, NOW - Date.parse(worker.opened));
  assert.equal(isValidRecord(JSON.parse(fs.readFileSync(path.join(fx.hubDir, '777-t2.json'), 'utf8'))), true);
});

test('other item', (t) => {
  const fx = setup(t);
  fx.addRecord('777-T5');
  editRecord(fx, '777-T5', { item: path.join(fx.root, '778 - Other') });
  // The same folder in another spelling is still this item.
  editRecord(fx, '777-T2', { item: fx.itemDir.toUpperCase().replaceAll('\\', '/') });
  // A pane of another item with the same task name does not hide the pane this item closed.
  fx.addRecord('777-T1');
  editRecord(fx, '777-T1', { item: path.join(fx.root, '778 - Other') });
  const result = snap(fx);
  assert.deepEqual(result.workers.map((w) => [w.task, w.pane]), [['777-T2', 'live'], ['777-T1', 'closed']]);
  assert.deepEqual(result.warnings, []);
});

test('broken record', (t) => {
  const fx = setup(t);
  fx.writeBrokenRecord('777-t9.json');
  const result = snap(fx);
  assert.deepEqual(result.warnings, ['broken record 777-t9.json']);
  assert.deepEqual(result.workers.map((w) => w.task), ['777-T2', '777-T1']);
});

test('closed worker', (t) => {
  const fx = setup(t);
  fx.appendEvent('777-T7', 'open', 14 * 60);
  fx.appendEvent('777-T7', 'close', 13 * 60);
  fx.appendEvent('777-T8', 'close', 12 * 60 - 1);
  fx.appendEvent('777-T6', 'close', 12 * 60);
  fx.appendEvent('777-T5', 'fail', 5);
  fx.appendEvent('777-T4', 'open', 5);
  const result = snap(fx);
  assert.deepEqual(result.workers.map((w) => w.task), ['777-T2', '777-T1', '777-T8']);
  const closed = workerOf(result, '777-T1');
  assert.deepEqual(
    [closed.pane, closed.col, closed.row, closed.opened, closed.closed, closed.elapsedMs],
    ['closed', null, null, ago(30), ago(10), 20 * 60_000],
  );
  const unopened = workerOf(result, '777-T8');
  assert.deepEqual([unopened.opened, unopened.elapsedMs], [null, null]);

  const base = setup(t);
  const listed = () => snap(base).workers.map((w) => [w.task, w.pane]);
  // A record hides its own close.
  base.appendEvent('777-T2', 'close', 1);
  assert.deepEqual(listed(), [['777-T2', 'live'], ['777-T1', 'closed']]);
  // A close may be a little ahead of `now`, not far ahead.
  base.appendEvent('777-T3', 'close', -0.5);
  base.appendEvent('777-T4', 'close', -60);
  assert.deepEqual(listed(), [['777-T2', 'live'], ['777-T3', 'closed'], ['777-T1', 'closed']]);
  // A task with a line break is a task like any other.
  base.appendEvent('777-T9\nretry', 'close', 5);
  assert.deepEqual(listed(), [['777-T2', 'live'], ['777-T3', 'closed'], ['777-T9\nretry', 'closed'], ['777-T1', 'closed']]);
});

test('board join', (t) => {
  const fx = setup(t);
  fx.appendEvent('777-T1-r2', 'open', 3);
  fx.appendEvent('777-T1-r2', 'close', 2);
  fx.addRecord('777-X9');
  const result = snap(fx);
  const joined = (task) => {
    const w = workerOf(result, task);
    return [w.boardState, w.boardNote, w.boardTask];
  };
  assert.deepEqual(joined('777-T2'), ['in progress', 'half way', '🆕 T2 Add pane']);
  assert.deepEqual(joined('777-T1-r2'), ['done', '', 'T1 Parse']);
  assert.deepEqual(joined('777-X9'), [null, null, null]);
});

test('report file', (t) => {
  const fx = setup(t);
  const report = (task) => {
    const w = workerOf(snap(fx), task);
    return [w.hasReport, w.reportFile];
  };
  assert.deepEqual(report('777-T2'), [true, 'T2-worker-report.md']);
  fx.writeReport('T2-worker-report-r2.md', 'two');
  fx.writeReport('t2-Worker-Report-r10.md', 'ten');
  assert.deepEqual(report('777-T2'), [true, 't2-Worker-Report-r10.md']);
  fs.rmSync(path.join(fx.itemDir, 'audits', 't2-Worker-Report-r10.md'));
  fx.writeReport('T2-worker-report-r3.md', 'three');
  assert.deepEqual(report('777-T2'), [true, 'T2-worker-report-r3.md']);
  // Rounds are compared exactly, past the integers a number can tell apart.
  const [lower, higher] = ['T2-worker-report-r9007199254740992.md', 'T2-worker-report-r9007199254740993.md'];
  for (const order of [[lower, higher], [higher, lower]]) {
    for (const name of order) fs.rmSync(path.join(fx.itemDir, 'audits', name), { force: true });
    for (const name of order) fx.writeReport(name, name);
    assert.deepEqual(report('777-T2'), [true, higher]);
  }

  fx.appendEvent('777-T1-r2', 'close', 2);
  fx.writeReport('T1-worker-report.md', 'first round');
  assert.deepEqual(report('777-T1-r2'), [false, null]);
  fx.writeReport('T1-worker-report-r2.md', 'second round');
  assert.deepEqual(report('777-T1-r2'), [true, 'T1-worker-report-r2.md']);

  fx.addRecord('777-X9');
  assert.deepEqual(report('777-X9'), [false, null]);
  fs.rmSync(path.join(fx.itemDir, 'audits'), { recursive: true });
  assert.deepEqual(report('777-T2'), [false, null]);
});

test('events', (t) => {
  const fx = setup(t);
  const line = (i) => JSON.stringify({ time: ago(100 - i), run: null, event: 'open', task: `777-T${i}` });
  const lines = Array.from({ length: 60 }, (_, i) => line(i + 1));
  fs.writeFileSync(eventsFile(fx), `${lines.join('\n')}\n`);
  const { events, warnings } = snap(fx);
  assert.equal(events.length, 50);
  assert.deepEqual(events[0], { time: ago(89), event: 'open', task: '777-T11' });
  assert.equal(events.at(-1).task, '777-T60');
  assert.deepEqual(warnings, []);

  fs.appendFileSync(eventsFile(fx), '{"time":"half\n');
  const bad = snap(fx);
  assert.deepEqual(bad.warnings, ['1 bad event line']);
  assert.equal(bad.events.length, 50);
  fs.appendFileSync(eventsFile(fx), 'null\n{"time":1,"event":"open","task":"777-T1"}\n');
  assert.deepEqual(snap(fx).warnings, ['3 bad event lines']);

  fs.writeFileSync(eventsFile(fx), `${line(1)}\n \t \n${line(2)}\n`);
  assert.deepEqual(snap(fx).warnings, ['1 bad event line']);
  fs.writeFileSync(eventsFile(fx), `${line(1)}\n\n  \r\n\n`);
  assert.deepEqual(snap(fx).warnings, []);

  // Only blank lines are dropped at the end: the last line is parsed as written, other white space included.
  const closing = JSON.stringify({ time: ago(1), run: null, event: 'close', task: '777-T9' });
  const rejected = () => {
    const { warnings, workers } = snap(fx);
    return [warnings, workers.some((w) => w.task === '777-T9')];
  };
  fs.writeFileSync(eventsFile(fx), `${line(1)}\n${closing}\u00a0\n`);
  assert.deepEqual(rejected(), [['1 bad event line'], false]);
  fs.appendFileSync(eventsFile(fx), `${line(2)}\n`);
  assert.deepEqual(rejected(), [['1 bad event line'], false]);

  fs.rmSync(eventsFile(fx));
  const none = snap(fx);
  assert.deepEqual([none.events, none.warnings], [[], []]);

  // A fixture made without `now` follows the clock, so a later event has a later time.
  const live = makeFixture();
  t.after(live.cleanup);
  live.appendEvent('777-T5', 'open');
  const appended = Date.now();
  while (Date.now() === appended);
  live.appendEvent('777-T5', 'close');
  const [open, close] = snap(live).events.slice(-2);
  assert.ok(Date.parse(close.time) > Date.parse(open.time), `${close.time} is not later than ${open.time}`);
});

test('no board', (t) => {
  const fx = setup(t);
  fs.rmSync(boardFile(fx));
  assert.throws(() => snap(fx), { code: 'NO_STATUS' });
});

test('machine', (t) => {
  const fx = setup(t);
  const os = (free, total) => ({ freemem: () => free * 1024 ** 3, totalmem: () => total * 1024 ** 3 });
  assert.deepEqual(snap(fx, { os: os(16, 32) }).machine, { freeGb: 16, totalGb: 32, cpuPercent: null });
  assert.deepEqual(snap(fx, { os: os(12.96, 31.64), cpu: 12 }).machine, { freeGb: 13, totalGb: 31.6, cpuPercent: 12 });
});

test('last event', (t) => {
  const fx = setup(t);
  fx.addRecord('777-T5');
  const result = snap(fx);
  assert.deepEqual(workerOf(result, '777-T1').lastEvent, { event: 'close', time: ago(10) });
  assert.equal(workerOf(result, '777-T5').lastEvent, null);
  fx.appendEvent('777-t5', 'open', 1);
  assert.deepEqual(workerOf(snap(fx), '777-T5').lastEvent, { event: 'open', time: ago(1) });
});

test('nothing written', (t) => {
  const fx = setup(t);
  fx.writeBrokenRecord('777-t9.json');
  fs.writeFileSync(path.join(fx.itemDir, 'AUDIT.md'), '| Task | State |\n| --- | --- |\n| A1 Tests | done |\n');
  // With every folder dated in the past, a file created and removed again would show.
  const past = new Date('2020-01-01T00:00:00Z');
  for (const [name, size] of filesUnder(fx.root)) if (size === 'dir') fs.utimesSync(path.join(fx.root, name), past, past);
  const before = filesUnder(fx.root);
  assert.equal(snap(fx).workers.length, 2);
  assert.equal(snap(fx).workers.length, 2);
  assert.deepEqual(filesUnder(fx.root), before);
});

test('worker keys', (t) => {
  const { workers } = snap(setup(t));
  const keys = ['task', 'pane', 'col', 'row', 'opened', 'closed', 'elapsedMs', 'lastEvent', 'boardState', 'boardNote', 'boardTask', 'hasReport', 'reportFile'];
  assert.equal(workers.length, 2);
  for (const worker of workers) assert.deepEqual(Object.keys(worker).sort(), [...keys].sort());
});

test('damaged board', (t) => {
  const fx = setup(t);
  const board = fs.readFileSync(boardFile(fx), 'utf8');
  fx.writeBoard('# Sample\n');
  assert.throws(() => snap(fx), { code: 'NO_TABLE' });

  fx.writeBoard(board.slice(0, board.indexOf('(which port?)')));
  const cut = snap(fx);
  assert.equal(cut.board.rows.length, 2);
  assert.deepEqual(cut.warnings, ['1 short row skipped']);
  fx.writeBoard(`${board.slice(0, board.indexOf('(which port?)'))}\n| T4 Cut |\n`);
  assert.deepEqual(snap(fx).warnings, ['2 short rows skipped']);

  fx.writeBoard(board.replace('| T1 Parse | done | node parse |', '| T1 Parse | done | node | parse |'));
  const long = snap(fx);
  assert.equal(long.board.rows.length, 8);
  assert.equal(long.board.rows[0].state, 'done');
  assert.deepEqual(long.warnings, ['1 long row']);
  fx.writeBoard(board.replace('| first |', '| fi | rst |').replace('| fourth |', '| four | th |'));
  assert.deepEqual(snap(fx).warnings, ['2 long rows']);
});

test('orphan record', (t) => {
  const fx = setup(t);
  fx.addRecord('777-T3', 'orphan', 5);
  fx.addRecord('777-T4', 'starting', 1);
  const result = snap(fx);
  assert.equal(workerOf(result, '777-T3').pane, 'orphan');
  assert.equal(workerOf(result, '777-T4').pane, 'starting');
});

test('many closed', (t) => {
  const fx = setup(t);
  fs.rmSync(eventsFile(fx));
  fx.addRecord('777-T5', 'ready', 5);
  const tasks = Array.from({ length: 10 }, (_, i) => `777-T${10 + i}`);
  tasks.forEach((task, i) => {
    fx.appendEvent(task, 'open', 59 - i);
    fx.appendEvent(task, 'close', 50 - i);
  });
  const { workers } = snap(fx);
  assert.deepEqual(workers.map((w) => w.task), ['777-T5', '777-T2', ...[...tasks].reverse()]);
  assert.equal(workers.filter((w) => w.pane === 'closed').length, 10);
});

test('dead process', (t) => {
  const fx = setup(t);
  fx.addRecord('777-T3', 'orphan', 5);
  fx.addRecord('777-T4', 'failed', 3);
  const panes = (options) => {
    const result = snap(fx, options);
    return ['777-T2', '777-T3'].map((task) => workerOf(result, task).pane);
  };
  assert.deepEqual(panes({ isAlive: () => false }), ['dead', 'dead']);
  assert.equal(workerOf(snap(fx, { isAlive: () => false }), '777-T4').pane, 'failed');

  // Either of the two recorded processes keeps a pane live.
  editRecord(fx, '777-T2', { shellPid: 111, claudePid: 222 });
  assert.equal(panes({ isAlive: (pid) => pid === 111 })[0], 'live');
  assert.equal(panes({ isAlive: (pid) => pid === 222 })[0], 'live');

  const exited = spawnSync(process.execPath, ['-e', '']).pid;
  editRecord(fx, '777-T2', { shellPid: exited, claudePid: exited });
  assert.deepEqual(panes(), ['dead', 'orphan']);
  editRecord(fx, '777-T2', { shellPid: process.pid, claudePid: process.pid });
  assert.deepEqual(panes(), ['live', 'orphan']);

  // A process of another user answers EPERM: it exists.
  editRecord(fx, '777-T2', { shellPid: exited, claudePid: exited });
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); });
  assert.equal(panes()[0], 'live');
});

test('join fallbacks', (t) => {
  const fx = setup(t);
  const board = fs.readFileSync(boardFile(fx), 'utf8');
  fx.addRecord('777-T2b');
  const lettered = () => workerOf(snap(fx), '777-T2b');
  assert.equal(lettered().boardTask, '🆕 T2 Add pane');
  assert.equal(lettered().reportFile, null);
  fx.writeReport('T2b-worker-report.md', 'lettered');
  assert.equal(lettered().reportFile, 'T2b-worker-report.md');

  fx.addRecord('777-T8');
  fx.writeBoard(`${board}| T2b Lettered | pending | v | e | d | 2026-01-09 |\n| T8 Again | pending | v | e | d | 2026-01-10 |\n`);
  assert.equal(lettered().boardTask, 'T2b Lettered');
  assert.equal(workerOf(snap(fx), '777-T8').boardTask, 'T8 Again');
});
