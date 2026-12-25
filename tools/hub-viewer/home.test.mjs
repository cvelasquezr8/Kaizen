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
  const stat = (file) => {
    const real = fs.statSync(file);
    return { mtimeMs: times.get(file) ?? real.mtimeMs, isFile: () => real.isFile() };
  };
  const read = (options = {}) => home({ itemsRoot: root, now: NOW, os: fakeOs, stat, ...options });
  return { root, item, put, read, stat, times };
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

const denied = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };

// The command started as `script`, with `env` over the environment of this process.
const start = (script, args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('the command answers when it is started through a link to its folder', (t) => {
  const fx = setup(t);
  fx.item('001 - One', { status: 1 });
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'home-link-'));
  const link = path.join(holder, 'viewer');
  // The link goes first: a recursive delete must never reach what it points at.
  t.after(() => { fs.rmSync(link, { force: true, recursive: false }); fs.rmdirSync(holder); });
  try {
    fs.symlinkSync(path.dirname(COMMAND), link, 'junction');
  } catch (e) {
    t.skip(`no link to a folder can be made here (${e.code})`);
    return;
  }
  const ok = start(path.join(link, 'home.mjs'), ['--root', fx.root]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).items.length, 1);
  const missing = start(path.join(link, 'home.mjs'), ['--root', path.join(fx.root, 'absent')]);
  assert.deepEqual([missing.status, missing.stdout, missing.stderr], [1, '', 'home: root not found\n']);
});

test('an unusable pane-record folder does not empty a good board', (t) => {
  const fx = setup(t);
  fx.item('001 - One', { status: 1, states: ['done', 'blocked'] });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'home-profile-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.mkdirSync(path.join(profile, '.claude', 'kaizen'), { recursive: true });
  fs.writeFileSync(path.join(profile, '.claude', 'kaizen', 'hub'), 'a file where the folder of the records belongs');
  const run = start(COMMAND, ['--root', fx.root], { HOME: profile, USERPROFILE: profile });
  const result = JSON.parse(run.stdout);
  assert.deepEqual([result.items[0].counts.total, result.totals.blocked, result.warnings], [2, { folder: '001 - One', count: 1 }, []]);
});

test('rows the collector leaves out are reported and do not change the state', (t) => {
  const fx = setup(t);
  const stray = fx.item('003 - Stray rows', { status: 1 });
  fx.put(stray, 'STATUS.md', `${boardText(['done'])}\n| T8 Later | pending | cmd | ok | | 2030-01-01 |\n| T9 Later | blocked | cmd | ok | | 2030-01-01 |\n`, 1);
  const cut = fx.item('002 - Cut row', { status: 2 });
  fx.put(cut, 'STATUS.md', `${boardText(['done'])}| T2 Cut | pending |\n`, 2);
  const result = fx.read();
  assert.deepEqual(result.items.map((i) => i.state), ['complete', 'complete']);
  assert.deepEqual(result.warnings, [
    { folder: '003 - Stray rows', reason: 'skipped_rows', count: 2 },
    { folder: '003 - Stray rows', reason: 'board_warnings', count: 1 },
    { folder: '002 - Cut row', reason: 'board_warnings', count: 1 },
  ]);
});

test('an item whose change times cannot be read comes last, with no time and a warning', (t) => {
  const fx = setup(t);
  fx.item('001 - Timed', { status: 500 });
  fx.item('002 - Locked', { status: 1, states: ['blocked'] });
  fx.item('003 - Locked too', { status: 1, todo: 1, resolved: true });
  const stat = (file) => (file.includes('Locked') && fs.existsSync(file) ? denied() : fx.stat(file));
  const result = fx.read({ stat });
  assert.deepEqual(result.items.map((i) => [i.folder, i.lastWorked]), [
    ['001 - Timed', new Date(NOW - 500 * HOUR).toISOString()], ['003 - Locked too', null], ['002 - Locked', null],
  ]);
  assert.deepEqual(result.totals, { activeItems: 2, tasksOpen: 2, tasksTotal: 2, blocked: { folder: '002 - Locked', count: 1 } });
  assert.deepEqual(result.warnings, [{ folder: '003 - Locked too', reason: 'no_time' }, { folder: '002 - Locked', reason: 'no_time' }]);
});

test('a folder named like a board file is not one', (t) => {
  const fx = setup(t);
  const asFolder = (dir, hoursAgo) => {
    fs.mkdirSync(path.join(dir, 'TODO.md'));
    fx.times.set(path.join(dir, 'TODO.md'), NOW - hoursAgo * HOUR);
  };
  asFolder(fx.item('001 - Only a folder'), 0);
  asFolder(fx.item('002 - Old board', { status: 30 }), 0);
  fx.item('003 - Newer board', { status: 10 });
  const result = fx.read();
  assert.deepEqual(folders(result), ['003 - Newer board', '002 - Old board']);
  assert.equal(result.totals.activeItems, 2);
});

test('the blocked total names the folder with the most blocked rows, not the newest one with any', (t) => {
  const fx = setup(t);
  fx.item('001 - Newest', { status: 1, states: ['blocked'] });
  fx.item('002 - Most', { status: 5, states: ['blocked', 'blocked', 'blocked'] });
  fx.item('003 - Oldest', { status: 9, states: ['blocked', 'blocked'] });
  assert.deepEqual(fx.read().totals.blocked, { folder: '002 - Most', count: 3 });
});

test('only a folder named with three digits, a spaced dash and a name is an item', (t) => {
  const fx = setup(t);
  fx.item('001 - One', { status: 9 });
  for (const name of ['1000 - Four digits', '002-Tight', '003 -Half', '004 Name']) fx.item(name, { status: 0 });
  assert.deepEqual(folders(fx.read({ limit: 50 })), ['001 - One']);
});

test('equal times and equal numbers are ordered by the rest of the folder name', (t) => {
  const fx = setup(t);
  fx.item('014 - Alpha', { status: 5 });
  fx.item('014 - Beta', { status: 5 });
  assert.deepEqual(folders(fx.read()), ['014 - Beta', '014 - Alpha']);
});

test('a board with only dropped rows is in progress', (t) => {
  const fx = setup(t);
  fx.item('001 - All dropped', { status: 1, states: ['dropped', 'dropped'] });
  const [item] = fx.read().items;
  assert.deepEqual([item.state, item.counts.dropped, item.counts.total], ['in_progress', 2, 0]);
});

test('warnings cover the unlisted folders of the totals and not the unlisted resolved ones', (t) => {
  const fx = setup(t);
  fx.item('001 - Listed', { status: 1 });
  fx.item('002 - Not listed', { todo: 5 });
  fx.item('003 - Resolved', { todo: 6, resolved: true });
  assert.deepEqual(fx.read({ limit: 1 }).warnings, [{ folder: '002 - Not listed', reason: 'no_status' }]);
});

test('one readable change time is enough, with no warning', (t) => {
  const fx = setup(t);
  fx.item('001 - One', { status: 4, todo: 1 });
  const result = fx.read({ stat: (file) => (file.endsWith('TODO.md') ? denied() : fx.stat(file)) });
  assert.equal(result.items[0].lastWorked, new Date(NOW - 4 * HOUR).toISOString());
  assert.deepEqual(result.warnings, []);
});

test('a root or a resolved folder that is there and cannot be listed is not readable', (t) => {
  const fx = setup(t);
  fx.item('001 - One', { status: 1 });
  const list = fs.readdirSync;
  for (const locked of [fx.root, path.join(fx.root, 'items-resolved')]) {
    const mock = t.mock.method(fs, 'readdirSync', (dir, ...rest) => (dir === locked ? denied() : list(dir, ...rest)));
    assert.throws(() => fx.read(), { message: 'root not readable' });
    mock.mock.restore();
  }
});

test('the command lists three items without --limit and takes 50', (t) => {
  const fx = setup(t);
  for (const n of [1, 2, 3, 4]) fx.item(`00${n} - Item`, { status: 1 });
  const count = (...args) => JSON.parse(start(COMMAND, ['--root', fx.root, ...args]).stdout).items.length;
  assert.equal(count(), 3);
  assert.equal(count('--limit', '50'), 4);
});

test('reading leaves the items root as it was', (t) => {
  const fx = setup(t);
  fx.item('001 - One', { status: 1, todo: 2 });
  fx.item('002 - Two', { status: 3, resolved: true });
  const tree = () => fs.readdirSync(fx.root, { recursive: true }).sort().map((name) => {
    const { size, mtimeMs } = fs.statSync(path.join(fx.root, name));
    return [name, size, mtimeMs];
  });
  const before = tree();
  fx.read();
  assert.deepEqual(tree(), before);
});
