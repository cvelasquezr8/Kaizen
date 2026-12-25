import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { home } from './home.mjs';

const COMMAND = fileURLToPath(new URL('./home.mjs', import.meta.url));
const NOW = Date.parse('2030-01-10T12:00:00.000Z');
const HOUR = 3600 * 1000;
const GB = 1024 ** 3;
const fakeOs = { freemem: () => 3.25 * GB, totalmem: () => 16 * GB };

const boardText = (states) => [
  '| Task | State | Validator | Expected | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- |',
  ...states.map((state, i) => `| T${i + 1} Sample task | ${state} | cmd | ok | | 2030-01-01 |`),
  '',
].join('\n');

// An items root in a temp folder. Change times are not the ones of the disk: `stat` answers with the hours given per file.
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-items-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const times = new Map();
  const put = (dir, name, text, hoursAgo) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    times.set(file, NOW - hoursAgo * HOUR);
  };
  // `status` and `todo` are the hours since the file changed; a file without them is not written.
  const item = (folder, { status, todo, states = ['pending'], resolved = false } = {}) => {
    const dir = path.join(root, ...(resolved ? ['items-resolved'] : []), folder);
    fs.mkdirSync(dir, { recursive: true });
    if (status !== undefined) put(dir, 'STATUS.md', boardText(states), status);
    if (todo !== undefined) put(dir, 'TODO.md', 'notes\n', todo);
    return dir;
  };
  const stat = (file) => ({ ...fs.statSync(file), mtimeMs: times.get(file) ?? fs.statSync(file).mtimeMs });
  const read = (options = {}) => home({ itemsRoot: root, now: NOW, os: fakeOs, stat, ...options });
  return { root, item, put, read };
}

const folders = (result) => result.items.map((i) => i.folder);

test('the three newest of five items', (t) => {
  const fx = setup(t);
  fx.item('001 - One', { status: 50 });
  fx.item('002 - Two', { status: 10 });
  fx.item('003 - Three', { status: 40, todo: 1 });
  fx.item('004 - Four', { status: 20 });
  fx.item('005 - Five', { status: 30 });
  // Not item folders, however new.
  fx.item('06 - Short number', { status: 0 });
  fx.item('notes', { status: 0 });
  const result = fx.read();
  assert.deepEqual(folders(result), ['003 - Three', '002 - Two', '004 - Four']);
  assert.equal(result.items[0].lastWorked, new Date(NOW - HOUR).toISOString());
  assert.equal(result.items[0].number, '003');
  assert.equal(result.items[0].name, 'Three');
  assert.equal(result.items[0].resolved, false);
  assert.equal(result.readAt, new Date(NOW).toISOString());
});

test('equal times are ordered by folder name, highest first', (t) => {
  const fx = setup(t);
  fx.item('002 - Two', { status: 5 });
  fx.item('010 - Ten', { status: 5, resolved: true });
  fx.item('007 - Seven', { status: 5 });
  assert.deepEqual(folders(fx.read()), ['010 - Ten', '007 - Seven', '002 - Two']);
});

test('a folder with only TODO.md is listed', (t) => {
  const fx = setup(t);
  fx.item('001 - Notes only', { todo: 2 });
  const result = fx.read();
  assert.deepEqual(folders(result), ['001 - Notes only']);
  assert.equal(result.items[0].lastWorked, new Date(NOW - 2 * HOUR).toISOString());
});

test('a folder with neither file is left out', (t) => {
  const fx = setup(t);
  const dir = fx.item('001 - Empty');
  fx.put(dir, 'AUDIT.md', boardText(['pending']), 0);
  fx.item('002 - Kept', { status: 9 });
  const result = fx.read();
  assert.deepEqual(folders(result), ['002 - Kept']);
  assert.equal(result.totals.activeItems, 1);
});

test('a newer ledger does not move a folder up', (t) => {
  const fx = setup(t);
  const dir = fx.item('001 - Old board', { status: 30, todo: 20 });
  fx.put(dir, 'ledger.jsonl', '{}\n', 0);
  fx.item('002 - Newer board', { status: 10 });
  const result = fx.read();
  assert.deepEqual(folders(result), ['002 - Newer board', '001 - Old board']);
  assert.equal(result.items[1].lastWorked, new Date(NOW - 20 * HOUR).toISOString());
});

test('a resolved folder is listed as resolved', (t) => {
  const fx = setup(t);
  fx.item('001 - Open', { status: 8 });
  fx.item('002 - Shut', { status: 1, states: ['done'], resolved: true });
  const result = fx.read();
  assert.deepEqual(result.items.map((i) => [i.folder, i.resolved, i.state]), [['002 - Shut', true, 'complete'], ['001 - Open', false, 'in_progress']]);
  assert.deepEqual(result.items[0].counts, { done: 1, inProgress: 0, question: 0, blocked: 0, pending: 0, dropped: 0, total: 1 });
});

test('totals cover the folders outside items-resolved, listed or not', (t) => {
  const fx = setup(t);
  fx.item('001 - A', { status: 90, states: ['done', 'blocked', 'blocked', 'pending'] });
  fx.item('002 - B', { status: 2, states: ['done', 'blocked', 'blocked', 'dropped'] });
  fx.item('003 - C', { status: 1, states: ['in progress', 'question (which one)'] });
  fx.item('004 - D', { status: 0, states: ['blocked', 'blocked', 'blocked'], resolved: true });
  const result = fx.read({ limit: 1 });
  assert.deepEqual(folders(result), ['004 - D']);
  // Equal blocked counts: the folder worked on later wins.
  assert.deepEqual(result.totals, { activeItems: 3, tasksOpen: 7, tasksTotal: 9, blocked: { folder: '002 - B', count: 2 } });
});

test('no blocked row gives blocked null', (t) => {
  const fx = setup(t);
  fx.item('001 - A', { status: 1, states: ['done', 'pending'] });
  assert.equal(fx.read().totals.blocked, null);
});

test('an empty root gives no items', (t) => {
  const fx = setup(t);
  const result = fx.read();
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.totals, { activeItems: 0, tasksOpen: 0, tasksTotal: 0, blocked: null });
  assert.deepEqual(result.machine, { freeGb: 3.3, totalGb: 16 });
  assert.deepEqual(result.warnings, []);
});

test('complete needs every row done or dropped, and at least one row', (t) => {
  const fx = setup(t);
  fx.item('001 - All closed', { status: 1, states: ['done', 'dropped', 'done'] });
  fx.item('002 - One left', { status: 2, states: ['done', 'pending'] });
  fx.item('003 - No rows', { status: 3, states: [] });
  const result = fx.read();
  assert.deepEqual(result.items.map((i) => i.state), ['complete', 'in_progress', 'in_progress']);
  assert.deepEqual(result.items[0].counts, { done: 2, inProgress: 0, question: 0, blocked: 0, pending: 0, dropped: 1, total: 2 });
  assert.deepEqual(result.machine, { freeGb: 3.3, totalGb: 16 });
});

test('the command prints schema first and exits 1 on a missing root', (t) => {
  const fx = setup(t);
  fx.item('001 - A', { status: 1 });
  fx.item('002 - B', { status: 1 });
  const run = (...args) => spawnSync(process.execPath, [COMMAND, ...args], { encoding: 'utf8' });
  const ok = run('--root', fx.root, '--limit', '1');
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.startsWith('{"schema":1,'), ok.stdout);
  const result = JSON.parse(ok.stdout);
  assert.deepEqual(Object.keys(result), ['schema', 'readAt', 'items', 'totals', 'machine', 'warnings']);
  assert.equal(result.items.length, 1);
  assert.deepEqual(Object.keys(result.items[0]), ['folder', 'number', 'name', 'resolved', 'lastWorked', 'counts', 'state']);
  const missing = run('--root', path.join(fx.root, 'absent'));
  assert.deepEqual([missing.status, missing.stdout, missing.stderr], [1, '', 'home: root not found\n']);
});

test('a board that cannot be used is listed with zero counts and a warning', (t) => {
  const fx = setup(t);
  fx.item('004 - Only notes', { todo: 1 });
  const noTable = fx.item('003 - No table', { status: 2 });
  fx.put(noTable, 'STATUS.md', 'no table here\n', 2);
  const broken = fx.item('002 - Broken events', { status: 3 });
  fs.mkdirSync(path.join(broken, 'hub', 'events.jsonl'), { recursive: true });
  fx.item('001 - Odd state', { status: 4, states: ['done', 'maybe', 'someday'] });
  const result = fx.read({ limit: 4 });
  const zero = { done: 0, inProgress: 0, question: 0, blocked: 0, pending: 0, dropped: 0, total: 0 };
  assert.deepEqual(result.items.slice(0, 3).map((i) => [i.counts, i.state]), [[zero, 'in_progress'], [zero, 'in_progress'], [zero, 'in_progress']]);
  assert.deepEqual(result.items[3].counts, { ...zero, done: 1, total: 3 });
  assert.deepEqual(result.warnings, [
    { folder: '004 - Only notes', reason: 'no_status' },
    { folder: '003 - No table', reason: 'no_table' },
    { folder: '002 - Broken events', reason: 'unreadable' },
    { folder: '001 - Odd state', reason: 'unknown_state', count: 2 },
  ]);
});

test('the command refuses a missing root, a bad limit and a root that is a file', (t) => {
  const fx = setup(t);
  const file = path.join(fx.root, 'plain.txt');
  fs.writeFileSync(file, 'x');
  const run = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [COMMAND, ...args], { encoding: 'utf8' });
    return [status, stdout, stderr];
  };
  assert.deepEqual(run(), [1, '', 'home: no root given\n']);
  assert.deepEqual(run('--root'), [1, '', 'home: no root given\n']);
  for (const limit of ['0', '51', '1.5', 'x', '']) assert.deepEqual(run('--root', fx.root, `--limit=${limit}`), [1, '', 'home: bad limit\n'], limit);
  assert.deepEqual(run('--root', fx.root, '--limit'), [1, '', 'home: bad limit\n']);
  assert.deepEqual(run('--root', file), [1, '', 'home: root not found\n']);
});
