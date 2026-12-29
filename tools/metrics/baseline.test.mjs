import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { doneCounts, inScope, isStartTime, readBaseline, stopBaseline, writeBaseline, writeBaselines } from './baseline.mjs';

const script = fileURLToPath(new URL('./metrics.mjs', import.meta.url));
const START = '2026-12-20T12:00:00Z';
const BEFORE = '2026-12-20T11:59:00.000Z';
const AFTER = '2026-12-20T12:01:00.000Z';

const row = (id, state) => `| ${id} Export | ${state} |`;
const board = (...rows) => ['# Board', '', '| Task | State |', '| --- | --- |', ...rows, ''].join('\n');
const entry = (kind, task, time, fields = {}) => ({ kind, time, task, ...fields });
const closeRow = (task, time = BEFORE) => entry('close', task, time);
const auditRow = (task, time) => entry('audit', task, time, { round: 1, auditor: 'validator', reported: 0, unique: 0, confirmed: 0, refuted: 0, unproven: 0 });

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-baseline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const ledgerFile = (dir) => path.join(dir, 'metrics', 'ledger.jsonl');
const baselineFile = (dir) => path.join(dir, 'metrics', 'gate-baseline.json');
const append = (dir, ...rows) => fs.appendFileSync(ledgerFile(dir), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
const records = (dir) => fs.readFileSync(ledgerFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'baseline');
const writeBoard = (dir, ...rows) => fs.writeFileSync(path.join(dir, 'STATUS.md'), board(...rows));
function item(t, rows, ledger = [], dir = scratch(t)) {
  fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
  writeBoard(dir, ...rows);
  fs.writeFileSync(ledgerFile(dir), '');
  if (ledger.length) append(dir, ...ledger);
  return dir;
}
const readBoard = (dir) => () => fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8');
const stop = (dir, since = START) => stopBaseline(dir, { readBoard: readBoard(dir), since });
const asked = (dir, id, since = START) => {
  const { board: seen, ledger, baseline } = stop(dir, since);
  return inScope(id, { count: doneCounts(seen)[id] ?? 0, baseline, ledger });
};
const reopenedIds = (dir) => Object.keys(stop(dir).baseline.reopened);

test('a task finished after the start gets a reopened time when it opens again, with or without a close row', (t) => {
  for (const rows of [[closeRow('T1', AFTER)], []]) {
    const dir = item(t, [row('T1', 'pending')]);
    stop(dir);
    // It turns done, and only then has its close row, if any.
    writeBoard(dir, row('T1', 'done'));
    if (rows.length) append(dir, ...rows);
    assert.deepEqual(reopenedIds(dir), []);
    writeBoard(dir, row('T1', 'pending'));
    assert.deepEqual(reopenedIds(dir), ['T1'], JSON.stringify(rows));
  }
  // Finished and closed between two Stops: only the close row says so.
  const unseen = item(t, [row('T1', 'pending')], [closeRow('T9', AFTER)]);
  stop(unseen);
  writeBoard(unseen, row('T1', 'pending'), row('T9', 'pending'));
  assert.deepEqual(reopenedIds(unseen), ['T9']);
  const second = item(t, [row('T1', 'done')]);
  stop(second);
  writeBoard(second, row('T1', 'done'), row('T1', 'pending'));
  assert.deepEqual(reopenedIds(second), ['T1']);
});

test('a task done before the start with no proof of it gets its reopened time, and a new pending task gets none', (t) => {
  const tdd = entry('tdd', 'T1', BEFORE, { red: 'yes', green: 'yes', tests_added: 1 });
  const dir = item(t, [row('T1', 'done')], [tdd]);
  // A tdd row is no proof that the task was done, so it is not exempt.
  assert.deepEqual(stop(dir).baseline.done, { T1: 0 });
  writeBoard(dir, row('T1', 'pending'), row('T2', 'pending'));
  assert.deepEqual(reopenedIds(dir), ['T1']);
});

test('a second reopening takes the time it is seen', (t) => {
  const dir = item(t, [row('T1', 'done')], [closeRow('T1')]);
  stop(dir);
  writeBoard(dir, row('T1', 'pending'));
  const first = stop(dir).baseline.reopened.T1;
  writeBoard(dir, row('T1', 'done'));
  assert.equal(stop(dir).baseline.reopened.T1, first);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  writeBoard(dir, row('T1', 'pending'));
  assert.ok(Date.parse(stop(dir).baseline.reopened.T1) > Date.parse(first));
});

test('a reopened time is cleared when the open row ends dropped, and kept when it ends done, is still open or leaves the board whole', (t) => {
  const first = row('T1', 'done');
  const cases = [
    ['ends dropped', [first, row('T1', 'dropped')], []],
    ['ends done', [first, row('T1', 'done')], ['T1']],
    ['still open', [first, row('T1', 'blocked'), row('T1', 'dropped')], ['T1']],
    ['leaves the board', [first], ['T1']],
  ];
  for (const [what, rows, kept] of cases) {
    const dir = item(t, [first], [closeRow('T1')]);
    stop(dir);
    writeBoard(dir, first, row('T1', 'pending'));
    assert.deepEqual(reopenedIds(dir), ['T1'], what);
    writeBoard(dir, ...rows);
    assert.deepEqual(reopenedIds(dir), kept, what);
  }
});

test('at the first write a finished id with an open row gets the start, close row or not', (t) => {
  const dir = item(t, [row('T1', 'done'), row('T1', 'pending')]);
  assert.deepEqual(stop(dir).baseline.reopened, { T1: START });
});

test('the start kept for an item judges it, not the start of this Stop', (t) => {
  const later = '2026-12-25T00:00:00Z';
  const dir = item(t, [row('T1', 'done')], [closeRow('T1'), auditRow('T1', '2026-12-22T00:00:00Z')]);
  // The audit row between the two starts would put the task in scope if the setting of this Stop judged it.
  assert.equal(asked(dir, 'T1', later), false);
  assert.equal(asked(dir, 'T1', START), false);
  assert.equal(stop(dir, START).baseline.since, later);
});

test('a write that fails comes back with the computed values, keeps the old file and leaves no temporary file and no ledger row', (t) => {
  const dir = item(t, [row('T1', 'done')], [closeRow('T1')]);
  stop(dir);
  const kept = fs.readFileSync(baselineFile(dir), 'utf8');
  const recorded = records(dir).length;
  writeBoard(dir, row('T1', 'pending'));
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); });
  const found = stop(dir);
  assert.equal(found.unsaved.code, 'EPERM');
  assert.deepEqual([found.baseline.done, found.baseline.open], [{ T1: 0 }, { T1: 1 }]);
  assert.equal(fs.readFileSync(baselineFile(dir), 'utf8'), kept);
  assert.equal(records(dir).length, recorded);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'metrics')).sort(), ['gate-baseline.json', 'ledger.jsonl']);
});

test('the write never goes through a temporary file that is already there', (t) => {
  const dir = item(t, [row('T1', 'done')]);
  const temp = `${baselineFile(dir)}.${process.pid}.tmp`;
  fs.writeFileSync(temp, 'not ours');
  assert.equal(stop(dir).unsaved.code, 'EEXIST');
  assert.equal(fs.readFileSync(temp, 'utf8'), 'not ours');
  assert.equal(fs.existsSync(baselineFile(dir)), false);
});

test('a baseline behind a metrics folder or a file that leaves the item is neither read nor written', (t) => {
  const source = item(t, [row('T1', 'done')]);
  stop(source);
  const dir = scratch(t);
  writeBoard(dir, row('T1', 'done'));
  fs.symlinkSync(path.join(source, 'metrics'), path.join(dir, 'metrics'), 'junction');
  assert.throws(() => readBaseline(dir), /^Error: baseline unreadable: is a link$/);
  const before = fs.readFileSync(baselineFile(source), 'utf8');
  assert.throws(() => writeBaseline(dir, JSON.parse(before)), /is a link/);
  assert.equal(fs.readFileSync(baselineFile(source), 'utf8'), before);
  // A file symlink needs a privilege on Windows: without it this half cannot be set up.
  const other = item(t, [row('T1', 'done')]);
  try {
    fs.symlinkSync(baselineFile(source), baselineFile(other), 'file');
  } catch (err) {
    t.diagnostic(`file link not made: ${err.code}`);
    return;
  }
  assert.throws(() => readBaseline(other), /is a link/);
  assert.throws(() => writeBaseline(other, JSON.parse(before)), /is a link/);
});

test('a state with marks and an id behind another word are counted', (t) => {
  assert.deepEqual(doneCounts(board(row('T1', '**done**'), '| New T2 | `done` |', row('T3', 'pending'))), { T1: 1, T2: 1 });
  const dir = item(t, [row('constructor', 'done'), row('toString', 'pending'), row('__proto__', 'pending'), row('valueOf', 'done')]);
  assert.equal(asked(dir, 'constructor'), true);
  assert.equal(asked(dir, 'valueOf'), true);
  assert.equal(asked(dir, 'toString'), false);
});

test('a task that finishes beside a stray row is still judged', (t) => {
  const dir = item(t, [row('T1', 'pending')]);
  stop(dir);
  writeBoard(dir, row('T1', 'done'), '', row('T2', 'done'));
  assert.equal(asked(dir, 'T1'), true);
});

test('a count, a time or a start of the wrong shape is refused', (t) => {
  const dir = item(t, [row('T1', 'done')]);
  const shaped = (fields) => JSON.stringify({ since: START, done: {}, open: {}, reopened: {}, ...fields });
  for (const fields of [{ done: { T1: -1 } }, { done: { T1: 1.5 } }, { reopened: { T1: 'yesterday' } }, { since: '2026-12-20T12:00:00' }]) {
    fs.writeFileSync(baselineFile(dir), shaped(fields));
    assert.throws(() => readBaseline(dir), /wrong shape/, JSON.stringify(fields));
  }
  for (const value of ['2026-12-20T12:00:00', '2026-12-20', '2026-02-30T00:00:00Z', 7]) assert.equal(isStartTime(value), false, String(value));
  assert.equal(isStartTime(START), true);
});

test('a table without outer pipes split by a blank line lowers nothing', (t) => {
  const bare = (...rows) => ['# Board', '', 'Task | State', '--- | ---', ...rows, ''].join('\n');
  const dir = item(t, [], [closeRow('T1')]);
  const set = (...rows) => fs.writeFileSync(path.join(dir, 'STATUS.md'), bare(...rows));
  set('T1 | done');
  stop(dir);
  const written = fs.readFileSync(baselineFile(dir), 'utf8');
  set('T1 | pending', '', 'T1 | done');
  stop(dir);
  assert.equal(fs.readFileSync(baselineFile(dir), 'utf8'), written);
});

test('the board that is written is the one read under the ledger lock', (t) => {
  const dir = item(t, [row('T1', 'done')], [closeRow('T1')]);
  stop(dir);
  const lock = path.join(dir, 'metrics', 'ledger.lock');
  const reads = [];
  // The first read sees a reopened task; by the time the lock is held, another writer has finished it again.
  const found = stopBaseline(dir, { since: START, readBoard: () => board(row('T1', reads.push(fs.existsSync(lock)) === 1 ? 'pending' : 'done')) });
  assert.deepEqual(reads, [false, true]);
  assert.deepEqual(found.baseline.done, { T1: 1 });
  assert.equal(records(dir).length, 1);
  fs.writeFileSync(lock, '');
  writeBoard(dir, row('T1', 'pending'));
  assert.match(stop(dir).unsaved.message, /ledger is busy/);
  assert.equal(records(dir).length, 1);
});

test('each write of a baseline is one ledger row, and only a file that row matches is used', (t) => {
  const dir = item(t, [row('T1', 'pending')], [closeRow('T1')]);
  assert.equal(stop(dir).ignored, null);
  assert.equal(records(dir).length, 1);
  assert.equal(records(dir)[0].since, START);
  const { kind, time, ...held } = records(dir)[0];
  assert.deepEqual(held, { since: START, done: {}, open: { T1: 1 }, reopened: { T1: START } });
  stop(dir);
  assert.equal(records(dir).length, 1);
  writeBoard(dir, row('T1', 'done'));
  stop(dir);
  const text = fs.readFileSync(baselineFile(dir), 'utf8');
  for (const [changed, why] of [[text.replace('"done":{"T1":0}', '"done":{"T1":1}'), 'the file differs from its ledger row'], [text.replace(START, '2099-01-01T00:00:00Z'), 'the file differs from its ledger row'], [null, 'the file is missing']]) {
    assert.notEqual(changed, text);
    if (changed === null) fs.rmSync(baselineFile(dir));
    else fs.writeFileSync(baselineFile(dir), changed);
    const found = stop(dir, '2026-12-25T00:00:00Z');
    assert.equal(found.ignored, why);
    // The recorded start holds, and nothing is written over what differs.
    assert.equal(found.baseline.since, START);
    assert.equal(fs.existsSync(baselineFile(dir)) ? fs.readFileSync(baselineFile(dir), 'utf8') : null, changed);
  }
  fs.writeFileSync(baselineFile(dir), text);
  assert.equal(stop(dir).ignored, null);
  const unrecorded = item(t, [row('T1', 'done')]);
  fs.writeFileSync(baselineFile(unrecorded), JSON.stringify({ since: START, done: { T1: 1 }, open: {}, reopened: {} }));
  assert.equal(stop(unrecorded).ignored, 'no ledger row records the file');
  assert.equal(asked(unrecorded, 'T1'), true);
});

const command = (args, env = {}) => {
  const base = { ...process.env, ...env };
  if (!('KAIZEN_ROLE' in env)) delete base.KAIZEN_ROLE;
  return spawnSync(process.execPath, [script, 'baseline', ...args], { encoding: 'utf8', env: base });
};
const errorLines = (r) => r.stderr.split(/\r?\n/).filter(Boolean);
const itemsRoot = (t) => path.join(scratch(t), 'items');
const exemptIn = (dir) => readBaseline(dir).done;

test('the baseline command exempts no id with a ledger row after the start', (t) => {
  const root = itemsRoot(t);
  const dir = item(t, [row('T1', 'done'), row('T2', 'done'), row('T3', 'done')], [closeRow('T1', AFTER), closeRow('T2'), auditRow('T3', AFTER)], path.join(root, '001 - Alpha'));
  assert.equal(command([root, '--since', START]).status, 0);
  assert.deepEqual(exemptIn(dir), { T1: 0, T2: 1, T3: 0 });
  assert.equal(records(dir).length, 1);
});

test('the baseline command refuses a start in the future and a worker pane, and writes nothing', (t) => {
  const root = itemsRoot(t);
  const dir = item(t, [row('T1', 'done')], [], path.join(root, '001 - Alpha'));
  for (const [args, env, line] of [[[root, '--since', '2099-01-01T00:00:00Z'], {}, 'baseline: the start is in the future'], [[root, '--since', START], { KAIZEN_ROLE: 'worker' }, 'baseline: not run from a worker pane']]) {
    const r = command(args, env);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.deepEqual(errorLines(r), [line]);
    assert.equal(fs.existsSync(baselineFile(dir)), false);
    assert.equal(records(dir).length, 0);
  }
});

test('the baseline command keeps a recorded baseline and refuses an item whose file is gone or unrecorded', (t) => {
  const root = itemsRoot(t);
  const gone = item(t, [row('T1', 'done')], [], path.join(root, '001 - Gone'));
  const kept = item(t, [row('T1', 'done')], [], path.join(root, '002 - Kept'));
  assert.equal(command([root, '--since', START]).stdout, 'BASELINES 2 of 2\n');
  const own = fs.readFileSync(baselineFile(kept), 'utf8');
  fs.rmSync(baselineFile(gone));
  const unrecorded = item(t, [row('T1', 'done')], [], path.join(root, '003 - Unrecorded'));
  fs.writeFileSync(baselineFile(unrecorded), own);
  const r = command([root, '--since', AFTER]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, 'BASELINES 1 of 3\n');
  assert.deepEqual(errorLines(r).sort(), ['baseline: 001 - Gone not written: its baseline is already recorded and the file does not match it', 'baseline: 003 - Unrecorded not written: its baseline file has no ledger row, remove the file first']);
  assert.equal(fs.existsSync(baselineFile(gone)), false);
  assert.equal(fs.readFileSync(baselineFile(kept), 'utf8'), own);
  assert.equal(records(kept).length, 1);
  assert.equal(records(unrecorded).length, 0);
});

test('the baseline command leaves a damaged baseline and an unreadable ledger, and reads only item folders inside the root', (t) => {
  const root = itemsRoot(t);
  const damaged = item(t, [row('T1', 'done')], [], path.join(root, '001 - Damaged'));
  fs.writeFileSync(baselineFile(damaged), '{');
  const blocked = item(t, [row('T1', 'done')], [], path.join(root, '002 - a $(touch PWNED)'));
  fs.rmSync(ledgerFile(blocked));
  fs.mkdirSync(ledgerFile(blocked));
  const other = item(t, [row('T1', 'done')], [], path.join(root, 'notes'));
  const outside = scratch(t);
  const away = item(t, [row('T1', 'done')], [], path.join(outside, '003 - Away'));
  fs.symlinkSync(outside, path.join(root, 'items-resolved'), 'junction');
  const out = writeBaselines(root, START);
  assert.deepEqual([out.boards, out.written], [2, 0]);
  assert.deepEqual(out.failed.map((f) => f.name).sort(), ['001 - Damaged', '002 - a $(touch PWNED)', '003 - Away']);
  assert.equal(fs.readFileSync(baselineFile(damaged), 'utf8'), '{');
  for (const dir of [blocked, other, away]) assert.equal(fs.existsSync(baselineFile(dir)), false, dir);
  const r = command([root, '--since', START]);
  assert.ok(errorLines(r).some((l) => l.startsWith("baseline: '002 - a \\x24\\x28touch PWNED\\x29' not written: ")), r.stderr);
  assert.ok(!r.stderr.includes('$('), r.stderr);
});

// Each way of leaving a recorded baseline without its file as it was.
const rewrite = (dir, text) => fs.writeFileSync(baselineFile(dir), text);
const UNUSABLE = [
  [(dir) => rewrite(dir, fs.readFileSync(baselineFile(dir), 'utf8').replace(/"done":\{[^}]*\}/, '"done":{"T1":9}')), 'the file differs from its ledger row'],
  [(dir) => rewrite(dir, '{'), 'baseline unreadable: not JSON'],
  [(dir) => rewrite(dir, '[]'), 'baseline unreadable: wrong shape'],
  [(dir) => fs.rmSync(baselineFile(dir)), 'the file is missing'],
];
const fileText = (dir) => (fs.existsSync(baselineFile(dir)) ? fs.readFileSync(baselineFile(dir), 'utf8') : null);
const exemptNothingElse = { since: START, done: { T1: 1 }, open: {}, reopened: {} };

test('with the file unusable, an old task reopened and finished again is in scope, whenever the file was broken', (t) => {
  for (const [spoil, why] of UNUSABLE) {
    for (const when of ['before it reopened', 'after it reopened']) {
      const dir = item(t, [row('T1', 'done')], [closeRow('T1')]);
      assert.equal(asked(dir, 'T1'), false);
      if (when === 'before it reopened') spoil(dir);
      writeBoard(dir, row('T1', 'pending'));
      stop(dir);
      if (when === 'after it reopened') spoil(dir);
      writeBoard(dir, row('T1', 'done'));
      const left = fileText(dir);
      assert.equal(asked(dir, 'T1'), true, `${why}, ${when}`);
      assert.equal(stop(dir).ignored, why, when);
      assert.equal(fileText(dir), left, `${why}, ${when}`);
    }
  }
});

test('an unusable file leaves the recorded counts and start in force', (t) => {
  for (const [spoil, why] of UNUSABLE) {
    // T1 has no close row: only the recorded count exempts it.
    const dir = item(t, [row('T1', 'done')]);
    writeBaseline(dir, exemptNothingElse);
    spoil(dir);
    writeBoard(dir, row('T1', 'done'), row('T2', 'done'));
    assert.equal(asked(dir, 'T1', '2026-12-25T00:00:00Z'), false, why);
    assert.equal(asked(dir, 'T2'), true, why);
    assert.equal(stop(dir).baseline.since, START, why);
  }
});

test('a baseline row whose counts are not whole numbers of zero or more is damaged: it records nothing and is named', (t) => {
  const damaged = (fields) => ({ kind: 'baseline', time: AFTER, since: START, done: { T1: 9 }, open: {}, reopened: {}, ...fields });
  for (const fields of [{ done: { T1: -1 } }, { done: { T1: 1.5 } }, { open: { T1: '1' } }, { done: null }]) {
    const dir = item(t, [row('T1', 'done')], [closeRow('T1')]);
    assert.equal(stop(dir).damaged, null);
    append(dir, damaged(fields));
    const found = stop(dir);
    assert.deepEqual([found.damaged, found.ignored, found.baseline.done], [3, null, { T1: 1 }], JSON.stringify(fields));
  }
  // It was still a record: the command does not write over it.
  const root = itemsRoot(t);
  const only = item(t, [row('T1', 'done')], [damaged({ done: { T1: -1 } })], path.join(root, '001 - Alpha'));
  const out = writeBaselines(root, START);
  assert.deepEqual(out.failed.map((f) => f.error.message), ['its baseline row in the ledger is damaged']);
  assert.equal(fileText(only), null);
});

test('a metrics folder that became a link is judged from the recorded row, and nothing is written through it', (t) => {
  const dir = item(t, [row('T1', 'done')]);
  writeBaseline(dir, exemptNothingElse);
  const away = path.join(scratch(t), 'away');
  fs.renameSync(path.join(dir, 'metrics'), away);
  fs.symlinkSync(away, path.join(dir, 'metrics'), 'junction');
  writeBoard(dir, row('T1', 'done'), row('T2', 'done'));
  const kept = fs.readFileSync(path.join(away, 'ledger.jsonl'), 'utf8');
  assert.equal(asked(dir, 'T2'), true);
  assert.equal(asked(dir, 'T1'), false);
  assert.equal(stop(dir).ignored, 'baseline unreadable: is a link');
  assert.equal(fs.readFileSync(path.join(away, 'ledger.jsonl'), 'utf8'), kept);
});

test('a reopened time stays when a done row is dropped later, with no open row at the last write', (t) => {
  const first = row('T1', 'done');
  const dir = item(t, [first], [closeRow('T1')]);
  stop(dir);
  writeBoard(dir, first, row('T1', 'pending'));
  assert.deepEqual(reopenedIds(dir), ['T1']);
  writeBoard(dir, first, row('T1', 'done'));
  assert.deepEqual(reopenedIds(dir), ['T1']);
  writeBoard(dir, row('T1', 'dropped'), row('T1', 'done'));
  assert.deepEqual(reopenedIds(dir), ['T1']);
});

// An owner-correction row is what the record of a correction leaves: writing it down must not open an old task again.
const ownerRow = (task, time = AFTER) => entry('owner-correction', task, time, { note: 'keep the old header' });

test('an owner-correction row alone does not bring an exempt task into scope, and does not hide another row', () => {
  const baseline = { since: START, done: { T1: 1 }, open: {}, reopened: {} };
  const covered = (ledger, count = 1) => inScope('T1', { count, baseline, ledger });
  assert.equal(covered([ownerRow('T1')]), false);
  assert.equal(covered([ownerRow('T1'), auditRow('T1', AFTER)]), true);
  assert.equal(covered([ownerRow('T1'), entry('correction', 'T1', AFTER, { round: 2 })]), true);
  assert.equal(covered([ownerRow('T1')], 2), true);
});

test('an owner-correction row does not deny the exemption when the first baseline of an item is made', (t) => {
  const atStop = item(t, [row('T1', 'done'), row('T2', 'done')], [closeRow('T1'), ownerRow('T1'), ownerRow('T2')]);
  assert.equal(asked(atStop, 'T1'), false);
  // With no close row the task has no proof that it was done before the start.
  assert.equal(asked(atStop, 'T2'), true);
  const root = itemsRoot(t);
  const byCommand = item(t, [row('T1', 'done'), row('T2', 'done')], [ownerRow('T1'), auditRow('T2', AFTER)], path.join(root, '001 - Alpha'));
  assert.equal(writeBaselines(root, START).written, 1);
  assert.deepEqual(stop(byCommand).baseline.done, { T1: 1, T2: 0 });
});
