// The schedule table, the results of its functions and the check that reads both, on scratch homes only.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDue, loadTable, readResult, renameOver, schedule, stateDir, writeResult } from './schedule.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-schedule-'));
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// A local noon, so that a few hours either way stay on the same day.
const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const iso = (ms) => new Date(ms).toISOString();

const result = (id, at, over = {}) => ({ schema: 1, id, at: iso(at), status: 'ok', summary: 'done', named: [], artifact: null, ...over });
const job = (over = {}) => ({ name: 'daily memory backup', every: 'day', graceHours: 48, limitSeconds: 60, kind: 'job', state: 'built', command: ['tools/daily/backup-job.mjs'], ...over });
const report = (over = {}) => ({ name: 'weekly report', every: 'week', graceHours: 24, kind: 'report', state: 'built', ...over });
// Written as text, past writeResult, so a test can put a result nothing valid would write.
const put = (home, file, text) => {
  fs.mkdirSync(stateDir(home), { recursive: true });
  fs.writeFileSync(path.join(stateDir(home), file), typeof text === 'string' ? text : JSON.stringify(text));
};
const run = (table, stored = {}, over = {}) => {
  const home = tmp();
  for (const [id, r] of Object.entries(stored)) put(home, `${id}.json`, r);
  return schedule({ home, table, now: NOW, ...over });
};

// ---- the table ----

test('the shipped table holds the scheduled functions with their periods and limits', () => {
  const table = loadTable();
  const row = (name, every, kind, graceHours, limitSeconds) => ({ name, every, graceHours, kind, ...(limitSeconds ? { limitSeconds } : {}) });
  const shape = Object.fromEntries(Object.entries(table).map(([id, { state, command, ...rest }]) => [id, rest]));
  assert.deepEqual(shape, {
    F63: row('daily memory backup', 'day', 'job', 48, 60),
    F67: row('daily doctor', 'day', 'job', 48, 300),
    F68: row('daily liveness check', 'day', 'job', 48, 300),
    F13: row('weekly report', 'week', 'report', 24),
    F14: row('general report', 'week', 'report', 24),
    F42: row('surprise audit', 'week', 'report', 24),
    F06: row('monthly review of rules, ask the owner keep or retire (tools/daily/rule-review.mjs)', 'month', 'job', 24, 300),
  });
  for (const e of Object.values(table)) assert.match(e.state, /^(waits|built)$/);
});

test('no entry of the shipped table is a bad one, whatever its state', () => {
  const r = schedule({ home: tmp(), table: loadTable(), now: NOW });
  assert.deepEqual(r.items.filter((i) => i.status === 'FAILED'), []);
  assert.equal(r.items.length, 7);
});

// For each built function, in days: the period after which an ok result is due again ('midnight' is the end of its local day)
// and the oldest the result may be, the period and the grace. Written here and not worked out from the entry, so that a
// change of either, or a function no longer built, is seen.
const LIMITS = {
  F06: [31, 32], F13: [7, 8], F14: [7, 8], F42: [7, 8], F63: ['midnight', 3], F67: ['midnight', 3], F68: ['midnight', 3],
};

test('the shipped entries F06, F13, F14, F42, F63, F67 and F68: not due after an ok result until the period passes, OK at the period plus the grace, LATE one minute later', () => {
  const built = Object.entries(loadTable()).filter(([, e]) => e.state === 'built');
  assert.deepEqual(built.map(([id]) => id).sort(), Object.keys(LIMITS));
  const home = tmp();
  const store = (id, age) => writeResult(home, result(id, NOW - age));
  for (const [id] of built) store(id, 0);
  // No table of its own: the check reads the shipped one.
  const items = () => schedule({ home, now: NOW }).items;
  const open = () => items().filter((i) => i.open).map((i) => i.line);
  const midnight = new Date(2026, 5, 16).getTime();
  for (const [id, entry] of built) {
    const [period, days] = LIMITS[id];
    const own = () => items().find((i) => i.id === id).line;
    const due = (now) => isDue(entry, readResult(home, id), now);
    const after = period === 'midnight' ? midnight : NOW + period * DAY;
    assert.equal(due(NOW), false, `${id}: due right after an ok result`);
    assert.equal(due(after - MIN), false, `${id}: due before its period passed`);
    assert.equal(due(after), true, `${id}: not due after its period passed`);
    assert.equal(own(), `OK ${id} ${entry.name}`, id);
    store(id, days * DAY);
    assert.equal(own(), `OK ${id} ${entry.name}`, `${id}: at its period plus the grace`);
    store(id, days * DAY + MIN);
    assert.deepEqual(open(), [`LATE ${id} ${entry.name}: ${days}`], `${id}: one minute past its period plus the grace`);
    const { ok, summary } = schedule({ home, now: NOW });
    assert.deepEqual([ok, summary], [false, 'SCHEDULE OPEN 1'], id);
    store(id, 0);
  }
});

test('loadTable refuses a file that is missing, is not JSON or is not an object, and quotes none of its text', () => {
  const dir = tmp();
  const file = path.join(dir, 't.json');
  assert.throws(() => loadTable(file), /cannot read the schedule table/);
  for (const text of ['{ "secret-word": ', '[]', 'null', '"secret-word"']) {
    fs.writeFileSync(file, text);
    assert.throws(() => loadTable(file), (e) => /cannot read the schedule table/.test(e.message) && !e.message.includes('secret-word'), text);
  }
});

// ---- results ----

test('the state folder is one folder of the user home', () => {
  assert.equal(stateDir('h'), path.join('h', '.claude', 'kaizen', 'state', 'schedule'));
});

test('a written result is read back, in the state folder, with no temporary file left', () => {
  const home = tmp();
  const r = result('F63', NOW, { status: 'found', named: ['a'], artifact: 'x.txt', failedToday: 1 });
  writeResult(home, r);
  assert.deepEqual(readResult(home, 'F63'), r);
  assert.deepEqual(fs.readdirSync(stateDir(home)), ['F63.json']);
});

test('writeResult refuses a result that is not valid and writes nothing', () => {
  const home = tmp();
  const bad = [
    { schema: 2 }, { id: '../F63' }, { id: 'x' }, { at: 'yesterday' }, { status: 'fine' }, { summary: 3 }, { named: 'a' },
    { named: [1] }, { artifact: 2 }, { artifact: undefined }, { summary: undefined }, { failedToday: 0 }, { failedToday: '1' },
  ];
  for (const over of bad) assert.throws(() => writeResult(home, result('F63', NOW, over)), /result/, JSON.stringify(over));
  assert.throws(() => writeResult(home, null), /result/);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
});

test('writeResult fails when the state folder cannot be made', () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, '.claude'), 'a file');
  assert.throws(() => writeResult(home, result('F63', NOW)));
});

test('writeResult that cannot write leaves the earlier result and no temporary file', () => {
  const home = tmp();
  writeResult(home, result('F63', NOW));
  const write = mock.method(fs, 'writeFileSync', () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
  try {
    assert.throws(() => writeResult(home, result('F63', NOW, { summary: 'new' })), /no space/);
  } finally { write.mock.restore(); }
  assert.equal(readResult(home, 'F63').summary, 'done');
  assert.deepEqual(fs.readdirSync(stateDir(home)), ['F63.json']);
});

test('writeResult makes its temporary file anew, never writing through a link left at that name', () => {
  const home = tmp();
  writeResult(home, result('F63', NOW));
  const other = path.join(home, 'other');
  fs.writeFileSync(other, 'theirs');
  fs.linkSync(other, path.join(stateDir(home), `F63.json.${process.pid}.tmp`));
  writeResult(home, result('F63', NOW, { summary: 'new' }));
  assert.equal(fs.readFileSync(other, 'utf8'), 'theirs');
  assert.equal(readResult(home, 'F63').summary, 'new');
  assert.deepEqual(fs.readdirSync(stateDir(home)), ['F63.json']);

  // A name that cannot be cleared is a failed write, never a write through it.
  const remove = mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); });
  try { assert.throws(() => writeResult(home, result('F63', NOW, { summary: 'third' })), /locked/); } finally { remove.mock.restore(); }
  assert.equal(readResult(home, 'F63').summary, 'new');
});

test('writeResult still fails when the temporary file cannot be removed either', () => {
  const home = tmp();
  const write = mock.method(fs, 'writeFileSync', () => { throw new Error('no space'); });
  const remove = mock.method(fs, 'rmSync', () => { throw new Error('locked'); });
  try {
    assert.throws(() => writeResult(home, result('F63', NOW)));
  } finally { write.mock.restore(); remove.mock.restore(); }
  assert.equal(readResult(home, 'F63'), null);
});

test('a rename refused for a moment is tried again', () => {
  const home = tmp();
  const real = fs.renameSync;
  let calls = 0;
  const rename = mock.method(fs, 'renameSync', (...a) => {
    if (++calls < 3) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return real(...a);
  });
  try { writeResult(home, result('F63', NOW)); } finally { rename.mock.restore(); }
  assert.equal(calls, 3);
  assert.equal(readResult(home, 'F63').status, 'ok');
});

test('a rename that stays refused fails, keeps the earlier result and removes the temporary file', () => {
  for (const [code, tries] of [['EBUSY', 'many'], ['EXDEV', 'one']]) {
    const home = tmp();
    writeResult(home, result('F63', NOW));
    const rename = mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('refused'), { code }); });
    try {
      assert.throws(() => writeResult(home, result('F63', NOW, { summary: 'new' })), /refused/);
      const calls = rename.mock.callCount();
      if (tries === 'one') assert.equal(calls, 1);
      else assert.ok(calls > 1 && calls <= 50, `${calls}`);
    } finally { rename.mock.restore(); }
    assert.equal(readResult(home, 'F63').summary, 'done');
    assert.deepEqual(fs.readdirSync(stateDir(home)), ['F63.json']);
  }
});

test('renameOver moves a file over another, tries a refused rename again and throws what stays refused', () => {
  const home = tmp();
  const [from, to] = ['from', 'to'].map((name) => path.join(home, name));
  fs.writeFileSync(from, 'new');
  fs.writeFileSync(to, 'old');
  const real = fs.renameSync;
  let calls = 0;
  const busy = mock.method(fs, 'renameSync', (...a) => {
    if (++calls < 3) throw Object.assign(new Error('busy'), { code: 'EACCES' });
    return real(...a);
  });
  try { renameOver(from, to); } finally { busy.mock.restore(); }
  assert.equal(calls, 3);
  assert.deepEqual(fs.readdirSync(home), ['to']);
  assert.equal(fs.readFileSync(to, 'utf8'), 'new');
  assert.throws(() => renameOver(from, to), { code: 'ENOENT' });
});

test('readResult: no file is null, anything that cannot be trusted names its reason', () => {
  const home = tmp();
  assert.equal(readResult(home, 'F63'), null);
  const reason = (content) => { put(home, 'F63.json', content); return readResult(home, 'F63').untrusted; };
  assert.equal(reason('{ half'), 'damaged file');
  assert.equal(reason('null'), 'damaged file');
  assert.equal(reason(result('F67', NOW)), 'the id in the file is not its name');
  assert.equal(reason(result('F63', NOW, { status: 'fine' })), 'unknown status');
  assert.equal(reason(result('F63', NOW, { named: undefined })), 'a field is missing or wrong');
  assert.equal(reason(result('F63', NOW, { at: 'soon' })), 'a field is missing or wrong');
  fs.rmSync(path.join(stateDir(home), 'F63.json'));
  fs.mkdirSync(path.join(stateDir(home), 'F63.json'));
  assert.equal(readResult(home, 'F63').untrusted, 'cannot be read');
});

// ---- due ----

test('isDue: a result that is missing or cannot be trusted is due', () => {
  assert.equal(isDue(job(), null, NOW), true);
  assert.equal(isDue(job(), { untrusted: 'damaged file' }, NOW), true);
  assert.equal(isDue(job(), result('F63', NOW + 6 * MIN), NOW), true);
  assert.equal(isDue(report(), result('F13', NOW + 6 * MIN), NOW), true);
});

test('isDue: a daily job is quiet after a result of today that did not fail', () => {
  const late = new Date(2026, 5, 15, 23, 59).getTime();
  assert.equal(isDue(job(), result('F63', new Date(2026, 5, 15, 0, 0, 1).getTime()), late), false);
  assert.equal(isDue(job(), result('F63', late - HOUR, { status: 'found', named: ['a'] }), late), false);
  assert.equal(isDue(job(), result('F63', late), new Date(2026, 5, 16, 0, 1).getTime()), true);
});

test('isDue: a failed daily job is due again after 6 hours, at most twice in a day', () => {
  const failed = (ago, failedToday) => result('F63', NOW - ago, { status: 'failed', ...(failedToday ? { failedToday } : {}) });
  for (const n of [undefined, 1, 2]) {
    assert.equal(isDue(job(), failed(6 * HOUR - MIN, n), NOW), false, `${n}`);
    assert.equal(isDue(job(), failed(6 * HOUR, n), NOW), true, `${n}`);
  }
  assert.equal(isDue(job(), failed(10 * HOUR, 3), NOW), false);
  assert.equal(isDue(job(), failed(10 * HOUR, 3), NOW + DAY), true);
  const yesterday = result('F63', new Date(2026, 5, 14, 23, 0).getTime(), { status: 'failed', failedToday: 1 });
  assert.equal(isDue(job(), yesterday, new Date(2026, 5, 15, 1, 0).getTime()), true);
});

test('isDue: a week or a month is due when its period has passed', () => {
  for (const [every, days] of [['week', 7], ['month', 31]]) {
    const entry = report({ every });
    assert.equal(isDue(entry, result('F13', NOW - days * DAY + MIN), NOW), false, every);
    assert.equal(isDue(entry, result('F13', NOW - days * DAY), NOW), true, every);
  }
});

test('isDue: a failed result of an earlier day is due whatever the period; one of today keeps the 6 hours and the three failures', () => {
  for (const [every, entry] of [['day', job()], ['week', report()], ['month', report({ every: 'month' })]]) {
    const failed = (at, failedToday) => result('F13', at, { status: 'failed', failedToday });
    assert.equal(isDue(entry, failed(new Date(2026, 5, 14, 23, 0).getTime(), 3), new Date(2026, 5, 15, 0, 1).getTime()), true, every);
    assert.equal(isDue(entry, failed(NOW - 6 * HOUR + MIN, 1), NOW), false, every);
    assert.equal(isDue(entry, failed(NOW - 6 * HOUR, 2), NOW), true, every);
    assert.equal(isDue(entry, failed(NOW - 10 * HOUR, 3), NOW), false, every);
  }
});

// ---- the check ----

test('a waiting function is printed and not counted', () => {
  const r = run({ F63: job({ state: 'waits', command: undefined }), F13: report({ state: 'waits' }) }, { F63: '{ half' });
  assert.deepEqual(r.lines, ['WAITS F63 daily memory backup', 'WAITS F13 weekly report', 'SCHEDULE OK 0']);
  assert.equal(r.summary, 'SCHEDULE OK 0');
  assert.equal(r.ok, true);
  assert.equal(r.items.some((i) => i.open), false);
});

test('a built function with no result is NEVER and open, with --ran too', () => {
  for (const ran of [false, true]) {
    const r = run({ F63: job() }, {}, { ran });
    assert.deepEqual(r.lines, ['NEVER F63 daily memory backup', 'SCHEDULE OPEN 1']);
    assert.equal(r.ok, false);
  }
});

test('OK at exactly its period plus the grace, LATE with whole days one minute older', () => {
  const rows = [['day', 48, 3], ['week', 24, 8], ['month', 24, 32]];
  for (const [every, graceHours, days] of rows) {
    const entry = report({ every, graceHours });
    const at = (age) => run({ F13: entry }, { F13: result('F13', NOW - age) });
    assert.deepEqual(at(days * DAY).lines, ['OK F13 weekly report', 'SCHEDULE OK 1'], every);
    assert.deepEqual(at(days * DAY + MIN).lines, [`LATE F13 weekly report: ${days}`, 'SCHEDULE OPEN 1'], every);
    assert.equal(at(days * DAY + DAY - MIN).lines[0], `LATE F13 weekly report: ${days}`, every);
  }
});

test('FOUND names what is wrong, is open, and counts as having run', () => {
  const stored = { F63: result('F63', NOW, { status: 'found', named: ['a', 'b'] }) };
  const r = run({ F63: job() }, stored);
  assert.deepEqual(r.lines, ['FOUND F63 daily memory backup: a, b', 'SCHEDULE OPEN 1']);
  assert.deepEqual(r.items[0].named, ['a', 'b']);
  const ran = run({ F63: job() }, stored, { ran: true });
  assert.deepEqual(ran.lines, ['FOUND F63 daily memory backup: a, b', 'SCHEDULE RAN 1']);
  assert.equal(ran.ok, true);
  assert.equal(run({ F63: job() }, { F63: result('F63', NOW, { status: 'found' }) }).lines[0], 'FAILED F63 daily memory backup: found with no name');
});

test('the number of the last line is the built functions when all is in order, else the open ones', () => {
  const table = { F63: job(), F67: job({ name: 'daily doctor' }), F68: job({ state: 'waits' }) };
  const both = { F63: result('F63', NOW), F67: result('F67', NOW) };
  assert.equal(run(table, both).summary, 'SCHEDULE OK 2');
  assert.equal(run(table, both, { ran: true }).summary, 'SCHEDULE RAN 2');
  assert.equal(run(table, { F63: both.F63 }).summary, 'SCHEDULE OPEN 1');
  assert.equal(run(table).summary, 'SCHEDULE OPEN 2');
});

test('FAILED carries its summary and stays FAILED when it is late', () => {
  for (const age of [0, 10 * DAY]) {
    const r = run({ F63: job() }, { F63: result('F63', NOW - age, { status: 'failed', summary: 'the backup did not finish' }) }, { ran: true });
    assert.deepEqual(r.lines, ['FAILED F63 daily memory backup: the backup did not finish', 'SCHEDULE OPEN 1']);
  }
});

test('LATE wins over OK and FOUND', () => {
  for (const status of ['ok', 'found']) {
    const r = run({ F63: job() }, { F63: result('F63', NOW - 4 * DAY, { status, named: ['a'] }) }, { ran: true });
    assert.deepEqual(r.lines, ['LATE F63 daily memory backup: 4', 'SCHEDULE OPEN 1']);
  }
});

test('a result that cannot be trusted is FAILED with its reason and never counts as OK', () => {
  const cases = [
    [result('F63', NOW + 5 * MIN + 1000), 'a time in the future'],
    ['{ half', 'damaged file'],
    [result('F63', NOW, { status: 'fine' }), 'unknown status'],
    [result('F67', NOW), 'the id in the file is not its name'],
  ];
  for (const [stored, reason] of cases) for (const ran of [false, true]) {
    const r = run({ F63: job() }, { F63: stored }, { ran });
    assert.deepEqual(r.lines, [`FAILED F63 daily memory backup: ${reason}`, 'SCHEDULE OPEN 1'], reason);
  }
  assert.equal(run({ F63: job() }, { F63: result('F63', NOW + 5 * MIN) }).summary, 'SCHEDULE OK 1');
});

test('a built job with no command, or one outside tools/daily, is named even with a fresh result', () => {
  const stored = { F63: result('F63', NOW) };
  for (const command of [undefined, [], 'tools/daily/a.mjs', [1]]) {
    assert.equal(run({ F63: job({ command }) }, stored).lines[0], 'FAILED F63 daily memory backup: built with no command', JSON.stringify(command));
  }
  for (const script of ['tools/other/a.mjs', 'tools/daily/../a.mjs', 'tools\\daily\\..\\a.mjs', '/tools/daily/a.mjs', 'C:/tools/daily/a.mjs', 'tools/daily/']) {
    assert.equal(run({ F63: job({ command: [script] }) }, stored).lines[0], 'FAILED F63 daily memory backup: command is not under tools/daily/', script);
  }
  assert.equal(run({ F63: job({ command: ['tools/daily/a.mjs', '--x'] }) }, stored).summary, 'SCHEDULE OK 1');
  assert.equal(run({ F13: report() }, { F13: result('F13', NOW) }).summary, 'SCHEDULE OK 1');
});

test('a bad table entry is FAILED, never OK and never left uncounted', () => {
  const bad = [
    { name: '' }, { every: 'year' }, { every: undefined }, { graceHours: -1 }, { graceHours: '48' }, { kind: 'task' },
    { state: 'buit' }, { state: undefined }, { limitSeconds: 0 }, { limitSeconds: undefined },
  ];
  for (const over of bad) {
    const r = run({ F63: job(over) }, { F63: result('F63', NOW) });
    assert.match(r.lines[0], /^FAILED F63( daily memory backup)?: a bad table entry$/, JSON.stringify(over));
    assert.equal(r.summary, 'SCHEDULE OPEN 1');
  }
  assert.equal(run({ F63: null }).lines[0], 'FAILED F63: a bad table entry');
});

test('a result file of a function that is not in the table is named; other files are not', () => {
  const home = tmp();
  put(home, 'F99.json', result('F99', NOW));
  for (const f of ['.F63.json.12.tmp', 'run.log', 'lock.json', 'doctor-2026-06-15.txt']) put(home, f, 'x');
  const r = schedule({ home, table: { F13: report({ state: 'waits' }) }, now: NOW });
  assert.deepEqual(r.lines, ['WAITS F13 weekly report', 'FAILED F99: not in the table', 'SCHEDULE OPEN 1']);
});

test('a state folder that cannot be listed is not OK', () => {
  const home = tmp();
  fs.mkdirSync(path.dirname(stateDir(home)), { recursive: true });
  fs.writeFileSync(stateDir(home), 'a file');
  const r = schedule({ home, table: { F13: report({ state: 'waits' }) }, now: NOW });
  assert.deepEqual(r.lines, ['WAITS F13 weekly report', 'FAILED state folder: cannot be listed', 'SCHEDULE OPEN 1']);
});

test('no printed line holds a control character', () => {
  const r = run({ F63: job() }, { F63: result('F63', NOW, { status: 'found', named: ['a\nOK forged', 'b\u001b[2J'] }) });
  assert.equal(r.lines[0], 'FOUND F63 daily memory backup: a?OK forged, b?[2J');
});

test('a found result needs at least one name that is not blank, for the reader and for the writer', () => {
  const home = tmp();
  for (const named of [[], [''], [' ', '\t']]) {
    const r = result('F63', NOW, { status: 'found', named });
    put(home, 'F63.json', r);
    assert.equal(readResult(home, 'F63').untrusted, 'found with no name', JSON.stringify(named));
    assert.throws(() => writeResult(home, r), /invalid schedule result: found with no name/, JSON.stringify(named));
  }
  writeResult(home, result('F63', NOW, { status: 'found', named: ['', 'a'] }));
  assert.equal(readResult(home, 'F63').status, 'found');
});

test('a key that is not a function id, or a period that is not a string, is a bad entry', () => {
  for (const id of ['backup', 'F63x', 'f63', 'F']) {
    assert.deepEqual(run({ [id]: job() }).lines, [`FAILED ${id} daily memory backup: a bad table entry`, 'SCHEDULE OPEN 1'], id);
  }
  for (const every of [['day'], { day: 1 }, 1]) {
    assert.deepEqual(run({ F63: job({ every }) }).lines, ['FAILED F63 daily memory backup: a bad table entry', 'SCHEDULE OPEN 1'], JSON.stringify(every));
  }
});

test('a field of the stored file never says whether its time is in the future or whether it can be used', () => {
  for (const untrusted of [false, 0, '', 'x', null]) {
    const ahead = result('F63', NOW + 400 * DAY, { untrusted });
    assert.deepEqual(run({ F63: job() }, { F63: ahead }).lines, ['FAILED F63 daily memory backup: a time in the future', 'SCHEDULE OPEN 1'], JSON.stringify(untrusted));
    const home = tmp();
    put(home, 'F63.json', ahead);
    assert.equal(isDue(job(), readResult(home, 'F63'), NOW), true, JSON.stringify(untrusted));
    assert.equal(run({ F63: job() }, { F63: result('F63', NOW, { untrusted }) }).summary, 'SCHEDULE OK 1', JSON.stringify(untrusted));
  }
});

// ---- the command line ----

// A copy of the script beside a table of the test, so the command line is tried on built entries whatever the shipped one holds.
const copy = (table) => {
  const dir = tmp();
  fs.copyFileSync(path.join(HERE, 'schedule.mjs'), path.join(dir, 'schedule.mjs'));
  if (table !== undefined) fs.writeFileSync(path.join(dir, 'schedule.json'), typeof table === 'string' ? table : JSON.stringify(table));
  return path.join(dir, 'schedule.mjs');
};
const cli = (script, args, home = tmp()) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('command line: exit 0 with SCHEDULE OK, 1 with SCHEDULE OPEN, --ran asks only that the work was done', () => {
  const script = copy({ F63: job() });
  const home = tmp();
  assert.deepEqual(cli(script, ['--home', home]), { code: 1, out: 'NEVER F63 daily memory backup\nSCHEDULE OPEN 1\n', err: '' });
  writeResult(home, result('F63', Date.now()));
  assert.deepEqual(cli(script, ['--home', home]), { code: 0, out: 'OK F63 daily memory backup\nSCHEDULE OK 1\n', err: '' });
  writeResult(home, result('F63', Date.now(), { status: 'found', named: ['a'] }));
  assert.equal(cli(script, ['--home', home]).code, 1);
  assert.deepEqual(cli(script, ['--ran', '--home', home]), { code: 0, out: 'FOUND F63 daily memory backup: a\nSCHEDULE RAN 1\n', err: '' });
});

test('command line: without --home it reads the home of the user', () => {
  const script = copy({ F63: job() });
  const home = tmp();
  writeResult(home, result('F63', Date.now()));
  assert.deepEqual(cli(script, [], home), { code: 0, out: 'OK F63 daily memory backup\nSCHEDULE OK 1\n', err: '' });
});

test('command line: the shipped table on a new home prints every function and exits 0 or 1 with its last line', () => {
  const r = cli(path.join(HERE, 'schedule.mjs'), ['--home', tmp()]);
  const lines = r.out.trimEnd().split('\n');
  assert.equal(lines.length, Object.keys(loadTable()).length + 1, r.out + r.err);
  assert.match(lines.at(-1), r.code === 0 ? /^SCHEDULE OK \d+$/ : /^SCHEDULE OPEN \d+$/);
});

test('command line: a table that cannot be read is one line on stderr and exit 1', () => {
  for (const table of [undefined, '{ half', '[]']) {
    const r = cli(copy(table), ['--home', tmp()]);
    assert.equal(r.code, 1, String(table));
    assert.equal(r.out, '');
    assert.match(r.err, /^schedule: cannot read the schedule table[^\n]*\n$/);
  }
});

test('command line: a wrong argument or a missing value is a usage error, exit 2', () => {
  const script = copy({ F63: job() });
  for (const args of [['--x'], ['--home'], ['--home', '--ran'], ['--ran', 'x']]) {
    const r = cli(script, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.out, '');
    assert.match(r.err, /^usage: node checks\/schedule\.mjs \[--home <dir>\] \[--ran\]\n$/);
  }
});
