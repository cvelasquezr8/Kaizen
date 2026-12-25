// Tests of the command a session records its limits with. Every run gets a scratch folder, so no real profile is read or written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setUsage } from './record.mjs';
import { writeUsage } from './usage-file.mjs';

const COMMAND = fileURLToPath(new URL('./record.mjs', import.meta.url));
const RECORDER = fileURLToPath(new URL('./record-statusline.mjs', import.meta.url));
const FIVE_RESET = '2099-01-01T05:00:00.000Z';
const WEEK_RESET = '2099-01-08T00:00:00.000Z';
const USAGE_LINE = 'record: usage: set --home <config folder> [--five-hour <percent> <reset time>] [--seven-day <percent> <reset time>]\n';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A scratch folder that counts as a Claude config folder.
function profile(t) {
  const dir = scratch(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  return dir;
}

// The environment points every home and config folder at the given scratch folder.
const envOf = (dir) => ({ ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir });

function run(dir, args, { script = COMMAND, node = [], env = {} } = {}) {
  const r = spawnSync(process.execPath, [...node, script, ...args], { env: { ...envOf(dir), ...env }, timeout: 60000 });
  return { status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

const set = (dir, ...args) => run(dir, ['set', '--home', dir, ...args]);
const refused = (words) => ({ status: 2, stdout: '', stderr: `record: ${words}\n` });
const recorded = (names) => ({ status: 0, stdout: `USAGE RECORDED windows=${names}\n`, stderr: '' });

const fileOf = (dir) => path.join(dir, 'kaizen', 'state', 'usage-claude.json');
const read = (dir) => JSON.parse(fs.readFileSync(fileOf(dir), 'utf8'));
const untouched = (dir) => assert.equal(fs.existsSync(path.join(dir, 'kaizen')), false);

function assertReadNow(readAt, before, after) {
  assert.equal(new Date(readAt).toISOString(), readAt);
  assert.ok(Date.parse(readAt) >= before && Date.parse(readAt) <= after, `${readAt} is not the time of the run`);
}

test('both_windows_are_written', (t) => {
  const dir = profile(t);
  const before = Date.now();
  const r = set(dir, '--seven-day', '68', '2099-01-07T19:00:00-05:00', '--five-hour', '41.5', FIVE_RESET);
  const after = Date.now();
  assert.deepEqual(r, recorded('five_hour,seven_day'));
  const data = read(dir);
  const { readAt } = data.windows.five_hour;
  assertReadNow(readAt, before, after);
  assert.deepEqual(data, {
    schema: 1,
    windows: {
      five_hour: { usedPercent: 41.5, resetsAt: FIVE_RESET, readAt },
      seven_day: { usedPercent: 68, resetsAt: WEEK_RESET, readAt },
    },
  });
  // The markers of the sessions belong to the status line recorder.
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir))), ['usage-claude.json']);
});

test('one_window_given_keeps_the_other_with_its_old_time', (t) => {
  const dir = profile(t);
  const old = new Date('2020-05-05T05:05:05.000Z');
  writeUsage(dir, { five_hour: { usedPercent: 12, resetsAt: FIVE_RESET }, seven_day: { usedPercent: 30, resetsAt: WEEK_RESET } }, old);
  const before = Date.now();
  assert.deepEqual(set(dir, '--seven-day', '7', WEEK_RESET), recorded('seven_day'));
  const { windows } = read(dir);
  assert.deepEqual(windows.five_hour, { usedPercent: 12, resetsAt: FIVE_RESET, readAt: old.toISOString() });
  assert.equal(windows.seven_day.usedPercent, 7);
  assertReadNow(windows.seven_day.readAt, before, Date.now());

  writeUsage(dir, { seven_day: { usedPercent: 30, resetsAt: '2020-05-05T09:00:00.000Z' } }, old);
  const now = new Date('2030-01-01T00:00:00.000Z');
  assert.deepEqual(setUsage({ home: dir, fiveHour: { percent: '3', reset: FIVE_RESET }, now }), ['five_hour']);
  assert.deepEqual(read(dir).windows, { five_hour: { usedPercent: 3, resetsAt: FIVE_RESET, readAt: now.toISOString() }, seven_day: null });
});

test('a_percent_outside_0_to_100_is_refused', (t) => {
  const dir = profile(t);
  for (const percent of ['101', '100.1', '-1', '12%', 'abc', '', '1e2', '0x10', ' 5']) {
    assert.deepEqual(set(dir, '--five-hour', percent, FIVE_RESET), refused('bad percent'), JSON.stringify(percent));
    assert.deepEqual(set(dir, '--five-hour', '5', FIVE_RESET, '--seven-day', percent, WEEK_RESET), refused('bad percent'), JSON.stringify(percent));
  }
  untouched(dir);
  assert.deepEqual(set(dir, '--five-hour', '0', FIVE_RESET, '--seven-day', '100', WEEK_RESET), recorded('five_hour,seven_day'));
  const { windows } = read(dir);
  assert.equal(windows.five_hour.usedPercent, 0);
  assert.equal(windows.seven_day.usedPercent, 100);
});

test('a_reset_time_that_is_no_date_is_refused', (t) => {
  const dir = profile(t);
  const bad = [
    'tomorrow',
    '',
    '2099-01-01',
    '2099-01-01T05:00:00',
    '2099-13-01T05:00:00Z',
    '2099-02-30T05:00:00Z',
    '2099-01-01T24:00:00Z',
    '4070926800',
    '2020-05-05T09:00:00Z',
  ];
  for (const reset of bad) {
    assert.deepEqual(set(dir, '--five-hour', '5', reset), refused('bad reset time'), JSON.stringify(reset));
    assert.deepEqual(set(dir, '--five-hour', '5', FIVE_RESET, '--seven-day', '5', reset), refused('bad reset time'), JSON.stringify(reset));
  }
  // A window that resets at this very moment has reset already.
  const now = new Date(FIVE_RESET);
  assert.throws(() => setUsage({ home: dir, fiveHour: { percent: '5', reset: FIVE_RESET }, now }), { message: 'record: bad reset time' });
  untouched(dir);
  assert.deepEqual(set(dir, '--five-hour', '5', '2099-01-01T05:00Z'), recorded('five_hour'));
  assert.equal(read(dir).windows.five_hour.resetsAt, FIVE_RESET);
});

test('a_folder_that_is_no_claude_config_folder_is_refused', (t) => {
  const root = scratch(t);
  const empty = path.join(root, 'empty');
  const missing = path.join(root, 'missing');
  const file = path.join(root, 'file');
  const nested = path.join(root, 'nested');
  fs.mkdirSync(empty);
  fs.writeFileSync(file, 'not a folder');
  fs.mkdirSync(path.join(nested, 'settings.json'), { recursive: true });
  for (const home of [empty, missing, file, nested]) {
    const r = run(root, ['set', '--home', home, '--five-hour', '5', FIVE_RESET]);
    assert.deepEqual(r, refused('not a Claude config folder'), home);
  }
  assert.equal(fs.existsSync(missing), false);
  assert.deepEqual(fs.readdirSync(empty), []);
  assert.deepEqual(fs.readdirSync(nested), ['settings.json']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a folder');
});

test('the_file_equals_the_one_the_status_line_recorder_writes_for_the_same_figures', (t) => {
  const byStatusLine = profile(t);
  const byCommand = profile(t);
  const epoch = (iso) => Date.parse(iso) / 1000;
  const input = {
    session_id: 'abc-123',
    rate_limits: { five_hour: { used_percentage: 41.5, resets_at: epoch(FIVE_RESET) }, seven_day: { used_percentage: 68, resets_at: epoch(WEEK_RESET) } },
  };
  const before = Date.now();
  const line = spawnSync(process.execPath, [RECORDER], { input: JSON.stringify(input), env: envOf(byStatusLine), timeout: 60000 });
  assert.equal(line.status, 0);
  assert.equal(set(byCommand, '--five-hour', '41.5', FIVE_RESET, '--seven-day', '68', WEEK_RESET).status, 0);
  const after = Date.now();
  const [one, other] = [byStatusLine, byCommand].map((dir) => {
    const text = fs.readFileSync(fileOf(dir), 'utf8');
    for (const window of Object.values(JSON.parse(text).windows)) assertReadNow(window.readAt, before, after);
    return text.replace(/"readAt":"[^"]*"/g, '"readAt":""');
  });
  assert.equal(other, one);
});

test('a_write_that_fails_exits_1_and_leaves_the_old_file', (t) => {
  const dir = profile(t);
  writeUsage(dir, { five_hour: { usedPercent: 12, resetsAt: FIVE_RESET } });
  const bytes = fs.readFileSync(fileOf(dir));
  // Loaded before the command, this makes the rename onto the usage file fail on every system, with an error that names a path.
  const preload = path.join(dir, 'locked.mjs');
  fs.writeFileSync(
    preload,
    "import fs from 'node:fs';\nfs.renameSync = (from, to) => { throw Object.assign(new Error(`locked ${to}`), { code: process.env.FAIL_CODE }); };\n",
  );
  const args = ['set', '--home', dir, '--five-hour', '50', FIVE_RESET];
  for (const [code, cause] of [['EPERM', 'EPERM'], ['EBUSY_2', 'EBUSY_2'], ['bad code', 'other'], [dir, 'other']]) {
    const r = run(dir, args, { node: ['--import', pathToFileURL(preload).href], env: { FAIL_CODE: code } });
    assert.deepEqual(r, { status: 1, stdout: '', stderr: `record: write failed cause=${cause}\n` });
    assert.deepEqual(fs.readFileSync(fileOf(dir)), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir))), ['usage-claude.json']);
  }
  // A real failure of the file system: a file where the folder goes.
  const blocked = profile(t);
  fs.writeFileSync(path.join(blocked, 'kaizen'), 'a file where the folder goes');
  const r = set(blocked, '--five-hour', '50', FIVE_RESET);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^record: write failed cause=[A-Z0-9_]+\n$/);
});

test('a_percent_just_above_100_is_refused', (t) => {
  const dir = profile(t);
  writeUsage(dir, { five_hour: { usedPercent: 12, resetsAt: FIVE_RESET } });
  const bytes = fs.readFileSync(fileOf(dir));
  // Each of these is above 100 in its text, while some of them are exactly 100 once converted to a number.
  for (const percent of ['100.000000000000001', '100.00000000000000000001', '0100.000000000000001', '1000', '100000000000000000000']) {
    assert.deepEqual(set(dir, '--five-hour', percent, FIVE_RESET), refused('bad percent'), percent);
    assert.deepEqual(set(dir, '--five-hour', '5', FIVE_RESET, '--seven-day', percent, WEEK_RESET), refused('bad percent'), percent);
  }
  assert.deepEqual(fs.readFileSync(fileOf(dir)), bytes);
  for (const [percent, stored] of [['100', 100], ['100.0', 100], ['100.0000', 100], ['0100', 100], ['007.5', 7.5], ['99.999', 99.999]]) {
    assert.deepEqual(set(dir, '--five-hour', percent, FIVE_RESET), recorded('five_hour'), percent);
    assert.equal(read(dir).windows.five_hour.usedPercent, stored, percent);
  }
});

test('a_lookup_that_fails_is_reported_as_a_failed_read', (t) => {
  const dir = profile(t);
  writeUsage(dir, { five_hour: { usedPercent: 12, resetsAt: FIVE_RESET } });
  const bytes = fs.readFileSync(fileOf(dir));
  // Loaded before the command, this makes the lookup of the settings file fail on every system, with an error that names a path.
  const preload = path.join(dir, 'denied.mjs');
  fs.writeFileSync(
    preload,
    [
      "import fs from 'node:fs';",
      'const stat = fs.statSync;',
      'fs.statSync = (file, ...rest) => {',
      "  if (String(file).endsWith('settings.json')) throw Object.assign(new Error(`denied ${file}`), { code: process.env.FAIL_CODE });",
      '  return stat(file, ...rest);',
      '};',
      '',
    ].join('\n'),
  );
  const fail = (code) =>
    run(dir, ['set', '--home', dir, '--five-hour', '50', FIVE_RESET], { node: ['--import', pathToFileURL(preload).href], env: { FAIL_CODE: code } });
  const readFailed = (cause) => ({ status: 1, stdout: '', stderr: `record: read failed cause=${cause}\n` });
  for (const [code, cause] of [['EACCES', 'EACCES'], ['EPERM', 'EPERM'], ['bad code', 'other'], [dir, 'other'], [undefined, 'other']]) {
    assert.deepEqual(fail(code), readFailed(cause), String(code));
  }
  // A path that leads nowhere is still a folder that is no config folder.
  for (const code of ['ENOENT', 'ENOTDIR']) assert.deepEqual(fail(code), refused('not a Claude config folder'), code);
  assert.deepEqual(fs.readFileSync(fileOf(dir)), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir))), ['usage-claude.json']);
});

test('any_other_command_line_is_answered_with_the_usage', (t) => {
  const dir = profile(t);
  const five = ['--five-hour', '5', FIVE_RESET];
  const lines = [
    [],
    ['get', '--home', dir, ...five],
    ['--home', dir, ...five],
    ['set', ...five],
    ['set', '--home'],
    ['set', '--home', '', ...five],
    ['set', '--home', dir],
    ['set', '--home', dir, '--five-hour', '5'],
    ['set', '--home', dir, '--five-hour', '5', '--seven-day', '5', WEEK_RESET],
    ['set', '--home', dir, ...five, '--monthly', '5', WEEK_RESET],
    ['set', '--home', dir, ...five, 'extra'],
    ['set', '--home', dir, ...five, ...five],
    ['set', '--home', dir, '--home', dir, ...five],
  ];
  for (const args of lines) {
    assert.deepEqual(run(dir, args), { status: 2, stdout: '', stderr: USAGE_LINE }, args.join(' '));
  }
  untouched(dir);
});

test('any_spelling_of_its_path_starts_it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-record-'));
  const link = path.join(root, 'link');
  // The link goes first and alone, so that removing the scratch folder never reaches what it leads to.
  t.after(() => {
    if (fs.existsSync(link)) fs.unlinkSync(link);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.symlinkSync(path.dirname(COMMAND), link, 'junction');
  const dir = profile(t);
  const r = run(dir, ['set', '--home', dir, '--five-hour', '5', FIVE_RESET], { script: path.join(link, 'record.mjs') });
  assert.deepEqual(r, recorded('five_hour'));
});
