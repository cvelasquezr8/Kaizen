// Tests of the status line usage recorder. Every run gets a scratch home and config folder, so no real profile is read or written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { configDir, usageFile, writeUsage } from './usage-file.mjs';

const RECORDER = fileURLToPath(new URL('./record-statusline.mjs', import.meta.url));
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
const FIVE_RESET = '2099-01-01T05:00:00.000Z';
const WEEK_RESET = '2099-01-08T00:00:00.000Z';
const epoch = (iso) => Date.parse(iso) / 1000;

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(dir, input, args = [], env = {}) {
  return spawnSync(process.execPath, [RECORDER, ...args], {
    input: typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input),
    env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, ...env },
    timeout: 60000,
    maxBuffer: 1 << 26,
  });
}

// A wrapped command as one shell string: a node script of the scratch folder, with paths every shell reads.
function nodeCommand(dir, source) {
  const script = path.join(dir, 'wrapped.cjs');
  fs.writeFileSync(script, source);
  const quoted = (p) => `"${p.replaceAll('\\', '/')}"`;
  return `${quoted(process.execPath)} ${quoted(script)}`;
}
const ECHO = 'process.stdin.pipe(process.stdout);';

const fileOf = (dir) => path.join(dir, 'kaizen', 'state', 'usage-claude.json');
const read = (dir) => JSON.parse(fs.readFileSync(fileOf(dir), 'utf8'));
const limits = (five, week) => ({ session_id: 'abc-123', rate_limits: { ...(five && { five_hour: five }), ...(week && { seven_day: week }) } });
const FIVE = { used_percentage: 41.5, resets_at: epoch(FIVE_RESET) };
const WEEK = { used_percentage: 68, resets_at: epoch(WEEK_RESET) };

function assertReadNow(readAt, before, after) {
  assert.equal(new Date(readAt).toISOString(), readAt);
  assert.ok(Date.parse(readAt) >= before && Date.parse(readAt) <= after, `${readAt} is not the time of the run`);
}

test('a_script_of_the_node_tools_folder_starts_through_the_shell', (t) => {
  const dir = scratch(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // The pair a global Node install leaves there: a shell script and a .cmd file.
  fs.writeFileSync(path.join(bin, 'kaizen-fake-tool'), '#!/bin/sh\nprintf \'[%s]\' "$1"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'kaizen-fake-tool.cmd'), '@echo off\r\necho wrong shell\r\n');
  const r = run(dir, limits(FIVE, WEEK), ['--', "kaizen-fake-tool 'two words'"], { [PATH_KEY]: `${bin}${path.delimiter}${process.env[PATH_KEY]}` });
  assert.equal(r.stderr.toString(), '');
  assert.equal(r.stdout.toString(), '[two words]');
  assert.equal(r.status, 0);
});

test('both_windows_are_written_with_the_time_of_the_reading', (t) => {
  const home = scratch(t);
  const dir = path.join(home, '.claude');
  fs.mkdirSync(dir);
  assert.equal(configDir({}, home), dir);
  assert.equal(configDir({ CLAUDE_CONFIG_DIR: home }, 'unused'), home);
  const before = Date.now();
  const r = run(home, limits(FIVE, { used_percentage: 68, resets_at: '2099-01-07T19:00:00-05:00' }), [], { CLAUDE_CONFIG_DIR: '' });
  const after = Date.now();
  assert.equal(r.status, 0);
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
  assert.equal(usageFile(dir), fileOf(dir));
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir))), ['usage-claude.json']);
});

test('a_missing_window_keeps_the_old_one', (t) => {
  const dir = scratch(t);
  const old = new Date('2020-05-05T05:05:05.000Z');
  writeUsage(dir, { five_hour: { usedPercent: 12, resetsAt: FIVE_RESET }, seven_day: { usedPercent: 30, resetsAt: WEEK_RESET } }, old);
  const kept = { usedPercent: 12, resetsAt: FIVE_RESET, readAt: old.toISOString() };
  for (const five of [null, { used_percentage: '99', resets_at: epoch(FIVE_RESET) }]) {
    const before = Date.now();
    assert.equal(run(dir, limits(five, WEEK)).status, 0);
    const { windows } = read(dir);
    assert.deepEqual(windows.five_hour, kept);
    assert.equal(windows.seven_day.usedPercent, 68);
    assertReadNow(windows.seven_day.readAt, before, Date.now());
  }
  const empty = scratch(t);
  assert.equal(run(empty, limits(FIVE)).status, 0);
  assert.equal(read(empty).windows.seven_day, null);
});

test('a_passed_reset_time_drops_the_old_one', (t) => {
  const dir = scratch(t);
  const old = new Date('2020-05-05T05:05:05.000Z');
  writeUsage(dir, { five_hour: { usedPercent: 90, resetsAt: '2020-05-05T09:00:00.000Z' }, seven_day: { usedPercent: 30, resetsAt: WEEK_RESET } }, old);
  assert.equal(run(dir, limits()).status, 0);
  assert.deepEqual(read(dir).windows, { five_hour: null, seven_day: { usedPercent: 30, resetsAt: WEEK_RESET, readAt: old.toISOString() } });
});

test('no_rate_limits_leaves_the_file_untouched', (t) => {
  const dir = scratch(t);
  assert.equal(run(dir, { session_id: 'abc-123' }).status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'kaizen')), false);
  writeUsage(dir, { five_hour: { usedPercent: 12, resetsAt: '2020-05-05T09:00:00.000Z' } }, new Date('2020-05-05T05:05:05.000Z'));
  const bytes = fs.readFileSync(fileOf(dir));
  for (const input of [{ session_id: 'abc-123' }, { rate_limits: null }, 'null']) {
    const r = run(dir, input);
    assert.equal(r.status, 0);
    assert.equal(r.stderr.toString(), '');
    assert.deepEqual(fs.readFileSync(fileOf(dir)), bytes);
  }
});

test('a_bad_input_still_runs_the_wrapped_command', (t) => {
  const dir = scratch(t);
  writeUsage(dir, { five_hour: { usedPercent: 12, resetsAt: FIVE_RESET } });
  const bytes = fs.readFileSync(fileOf(dir));
  const command = nodeCommand(dir, ECHO);
  for (const input of ['{"rate_limits": nope', '']) {
    const r = run(dir, input, ['--', command]);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.toString(), input);
    assert.equal(r.stderr.toString(), 'record-statusline: input is not JSON\n');
    assert.deepEqual(fs.readFileSync(fileOf(dir)), bytes);
  }
});

test('the_wrapped_output_is_passed_unchanged', (t) => {
  const dir = scratch(t);
  // Color codes, a byte that is no UTF-8, the input echoed back and no closing newline.
  const command = nodeCommand(dir, `
    const chunks = [];
    process.stdin.on('data', (d) => chunks.push(d));
    process.stdin.on('end', () => {
      process.stderr.write('wrapped note');
      process.stdout.write(Buffer.concat([Buffer.from([27, 91, 51, 50, 109, 255, 10]), ...chunks]));
    });
  `);
  const input = Buffer.from(`  ${JSON.stringify({ ...limits(FIVE, WEEK), cwd: 'C:\\año' })}\r\n`);
  const r = run(dir, input, ['--', command]);
  assert.equal(r.status, 0);
  assert.deepEqual(r.stdout, Buffer.concat([Buffer.from([27, 91, 51, 50, 109, 255, 10]), input]));
  assert.equal(r.stderr.toString(), 'wrapped note');
  assert.equal(read(dir).windows.five_hour.usedPercent, 41.5);
});

test('the_wrapped_exit_code_is_passed', (t) => {
  const dir = scratch(t);
  const command = nodeCommand(dir, 'process.exit(7);');
  // An input larger than a pipe holds, which the command never reads.
  const r = run(dir, { ...limits(FIVE), padding: 'x'.repeat(4 << 20) }, ['--', command]);
  assert.equal(r.stderr.toString(), '');
  assert.equal(r.status, 7);
});

test('no_wrapped_command_prints_nothing_and_exits_0', (t) => {
  for (const args of [[], ['--']]) {
    const dir = scratch(t);
    const r = run(dir, limits(FIVE, WEEK), args);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.toString(), '');
    assert.equal(r.stderr.toString(), '');
    assert.equal(read(dir).windows.seven_day.usedPercent, 68);
  }
});

test('a_folder_that_cannot_be_written_ends_with_exit_0', (t) => {
  const blocked = scratch(t);
  fs.writeFileSync(path.join(blocked, 'kaizen'), 'a file where the folder goes');
  const missing = path.join(scratch(t), 'no-profile');
  for (const dir of [blocked, missing]) {
    const work = scratch(t);
    const r = run(work, limits(FIVE, WEEK), ['--', nodeCommand(work, 'process.stdout.write("still here");')], { CLAUDE_CONFIG_DIR: dir });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.toString(), 'still here');
    const hash = createHash('sha256').update(usageFile(dir)).digest('hex').slice(0, 16);
    const line = r.stderr.toString();
    assert.match(line, /^ts=\d{4}-\d\d-\d\dT[\d:.]+Z level=warn event=usage_write_failed session_id=abc-123 path_hash=[0-9a-f]{16} cause=[A-Z0-9_]+\n$/);
    assert.ok(line.includes(` path_hash=${hash} cause=`), line);
  }
  assert.equal(fs.existsSync(missing), false);
});

test('the_file_is_replaced_by_a_rename_and_survives_a_failed_one', (t) => {
  const dir = scratch(t);
  writeUsage(dir, { five_hour: { usedPercent: 12, resetsAt: FIVE_RESET } });
  const bytes = fs.readFileSync(fileOf(dir));
  // A second name of the old file: a rename leaves it as it was, a write in place changes it.
  const link = path.join(dir, 'old-link.json');
  fs.linkSync(fileOf(dir), link);
  assert.equal(run(dir, limits(FIVE, WEEK)).status, 0);
  assert.deepEqual(fs.readFileSync(link), bytes);
  const now = fs.readFileSync(fileOf(dir));
  t.mock.method(fs, 'renameSync', () => { throw new Error('locked'); });
  assert.throws(() => writeUsage(dir, { five_hour: { usedPercent: 50, resetsAt: FIVE_RESET } }), /locked/);
  assert.deepEqual(fs.readFileSync(fileOf(dir)), now);
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir))), ['usage-claude.json']);
});

test('a_failed_recording_with_no_wrapped_command_exits_0', (t) => {
  const missing = path.join(scratch(t), 'no-profile');
  const r = run(scratch(t), { rate_limits: { five_hour: FIVE } }, [], { CLAUDE_CONFIG_DIR: missing });
  assert.equal(r.status, 0);
  assert.match(r.stderr.toString(), / event=usage_write_failed session_id=unknown path_hash=/);
  assert.equal(run(scratch(t), 'nope').status, 0);
});

test('the_words_after_the_dashes_are_one_command_line', (t) => {
  const r = run(scratch(t), limits(FIVE), ['--', 'echo', 'a', '--', 'b']);
  assert.equal(r.stdout.toString().trim(), 'a -- b');
});

test('a_window_with_no_readable_reset_time_is_kept_with_null', (t) => {
  const dir = scratch(t);
  for (const resets_at of [undefined, 'soon', 1e20]) {
    assert.equal(run(dir, limits({ used_percentage: 5, resets_at })).status, 0);
    const { readAt, ...rest } = read(dir).windows.five_hour;
    assert.deepEqual(rest, { usedPercent: 5, resetsAt: null });
  }
  assert.equal(run(dir, limits(null, WEEK)).status, 0);
  assert.equal(read(dir).windows.five_hour.usedPercent, 5);
});

const warningLine = (dir, cause) => {
  const hash = createHash('sha256').update(usageFile(dir)).digest('hex').slice(0, 16);
  return new RegExp(`^ts=\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z level=warn event=usage_write_failed session_id=abc-123 path_hash=${hash} cause=${cause}\\n$`);
};

test('the_warning_line_names_the_cause', (t) => {
  const missing = path.join(scratch(t), 'no-profile');
  const notAFolder = path.join(scratch(t), 'profile');
  fs.writeFileSync(notAFolder, 'a file where the config folder goes');
  const taken = scratch(t);
  fs.mkdirSync(fileOf(taken), { recursive: true });
  for (const [dir, cause] of [[missing, 'ENOENT'], [notAFolder, 'ENOTDIR'], [taken, 'EISDIR']]) {
    const r = run(scratch(t), limits(FIVE), [], { CLAUDE_CONFIG_DIR: dir });
    assert.equal(r.status, 0);
    assert.match(r.stderr.toString(), warningLine(dir, cause));
  }
});

test('an_error_with_no_system_code_gives_the_cause_other', (t) => {
  const dir = scratch(t);
  // Loaded into the recorder: the rename fails with a message that names the path, and with the code asked for.
  const preload = path.join(dir, 'fail-rename.cjs');
  fs.writeFileSync(preload, `require('node:fs').renameSync = (from) => {
    throw Object.assign(new Error('cannot rename ' + from), { code: process.env.KAIZEN_TEST_CODE });
  };`);
  const NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
  for (const [code, cause] of [['EPERM', 'EPERM'], [undefined, 'other'], [`${dir} is locked`, 'other']]) {
    const r = run(dir, limits(FIVE), [], { NODE_OPTIONS, KAIZEN_TEST_CODE: code });
    assert.equal(r.status, 0);
    assert.match(r.stderr.toString(), warningLine(dir, cause));
  }
});

const sessionsOf = (dir) => path.join(dir, 'kaizen', 'state', 'usage-sessions.json');
const sessions = (dir) => JSON.parse(fs.readFileSync(sessionsOf(dir), 'utf8')).sessions;
// An input of one session after the response that left its API time at `marker`.
const response = (marker, used = 41.5, session = 'abc-123') => ({
  ...limits({ used_percentage: used, resets_at: epoch(FIVE_RESET) }, WEEK),
  session_id: session,
  cost: { total_api_duration_ms: marker },
});
const used = (dir) => read(dir).windows.five_hour.usedPercent;

test('the_same_response_leaves_the_file_untouched', (t) => {
  const dir = scratch(t);
  assert.equal(run(dir, response(1200)).status, 0);
  const past = new Date('2020-05-05T05:05:05.000Z');
  fs.utimesSync(fileOf(dir), past, past);
  const bytes = fs.readFileSync(fileOf(dir));
  const markers = () => (fs.existsSync(sessionsOf(dir)) ? fs.readFileSync(sessionsOf(dir), 'utf8') : null);
  const stored = markers();
  for (const figure of [41.5, 3, 99]) {
    const r = run(dir, response(1200, figure), ['--', 'echo', 'shown']);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.toString().trim(), 'shown');
    assert.equal(r.stderr.toString(), '');
    assert.deepEqual(fs.readFileSync(fileOf(dir)), bytes);
    assert.equal(fs.statSync(fileOf(dir)).mtimeMs, past.getTime());
    assert.equal(markers(), stored);
  }
});

test('a_new_response_of_the_session_is_recorded', (t) => {
  const dir = scratch(t);
  for (const [marker, figure] of [[1200, 41.5], [1300, 50], [900, 2]]) {
    const before = Date.now();
    assert.equal(run(dir, response(marker, figure)).status, 0);
    assert.equal(used(dir), figure);
    const { at } = sessions(dir)['abc-123'];
    assertReadNow(at, before, Date.now());
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionsOf(dir), 'utf8')), { schema: 1, sessions: { 'abc-123': { marker, at } } });
  }
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir))).sort(), ['usage-claude.json', 'usage-sessions.json']);
  // A run with no figures records nothing, so it remembers no response either.
  const stored = fs.readFileSync(sessionsOf(dir), 'utf8');
  assert.equal(run(dir, { session_id: 'abc-123', cost: { total_api_duration_ms: 1400 } }).status, 0);
  assert.equal(fs.readFileSync(sessionsOf(dir), 'utf8'), stored);
});

test('another_session_is_recorded_and_each_keeps_its_own_marker', (t) => {
  const dir = scratch(t);
  assert.equal(run(dir, response(1200, 10)).status, 0);
  assert.equal(run(dir, response(1200, 50, 'other')).status, 0);
  assert.equal(used(dir), 50);
  assert.equal(run(dir, response(1200, 10)).status, 0);
  assert.equal(used(dir), 50);
  assert.equal(run(dir, response(7, 60, 'third')).status, 0);
  assert.equal(used(dir), 60);
});

test('a_run_with_no_marker_or_no_session_is_recorded', (t) => {
  const noCost = (figure) => ({ ...response(0, figure), cost: undefined });
  const noNumber = (figure) => response('1200', figure);
  const noSession = (figure) => ({ ...response(1200, figure), session_id: undefined });
  for (const input of [noCost, noNumber, noSession]) {
    const dir = scratch(t);
    for (const figure of [10, 20]) {
      assert.equal(run(dir, input(figure)).status, 0);
      assert.equal(used(dir), figure);
    }
    assert.equal(fs.existsSync(sessionsOf(dir)), false);
  }
});

test('the_markers_file_keeps_32_sessions_and_drops_the_oldest', (t) => {
  const dir = scratch(t);
  fs.mkdirSync(path.dirname(sessionsOf(dir)), { recursive: true });
  // The order in the file is not the order in time: s12 is the oldest.
  const minute = (i) => String((i + 20) % 32).padStart(2, '0');
  const seeded = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`s${i}`, { marker: i, at: `2020-01-01T00:${minute(i)}:00.000Z` }]));
  fs.writeFileSync(sessionsOf(dir), JSON.stringify({ schema: 1, sessions: seeded }));
  assert.equal(run(dir, response(1, 10, 'new')).status, 0);
  const expected = [...Object.keys(seeded).filter((id) => id !== 's12'), 'new'].sort();
  assert.deepEqual(Object.keys(sessions(dir)).sort(), expected);
  assert.deepEqual(sessions(dir).s5, seeded.s5);
  // A session already in the file takes no other one's place.
  assert.equal(run(dir, response(99, 20, 's5')).status, 0);
  assert.deepEqual(Object.keys(sessions(dir)).sort(), expected);
  assert.equal(sessions(dir).s5.marker, 99);
});

test('a_markers_file_that_is_not_json_counts_as_empty', (t) => {
  for (const text of ['{nope', 'null', '{"schema":1,"sessions":null}', '{"schema":1,"sessions":{"abc-123":null}}']) {
    const dir = scratch(t);
    fs.mkdirSync(path.dirname(sessionsOf(dir)), { recursive: true });
    fs.writeFileSync(sessionsOf(dir), text);
    const r = run(dir, response(1200, 10));
    assert.equal(r.status, 0);
    assert.equal(r.stderr.toString(), '');
    assert.equal(used(dir), 10);
    assert.equal(sessions(dir)['abc-123'].marker, 1200);
  }
});

test('a_markers_file_that_cannot_be_used_does_not_stop_the_recording', (t) => {
  const dir = scratch(t);
  fs.mkdirSync(sessionsOf(dir), { recursive: true });
  for (const figure of [10, 20]) {
    const r = run(dir, response(1200, figure), ['--', 'echo', 'shown']);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.toString().trim(), 'shown');
    assert.equal(r.stderr.toString(), '');
    assert.equal(used(dir), figure);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir))).sort(), ['usage-claude.json', 'usage-sessions.json']);
});

test('a_failed_write_stores_no_marker', (t) => {
  const dir = scratch(t);
  fs.mkdirSync(fileOf(dir), { recursive: true });
  const failed = run(dir, response(1200, 10));
  assert.equal(failed.status, 0);
  assert.match(failed.stderr.toString(), / event=usage_write_failed /);
  assert.equal(fs.existsSync(sessionsOf(dir)), false);
  fs.rmdirSync(fileOf(dir));
  assert.equal(run(dir, response(1200, 10)).status, 0);
  assert.equal(used(dir), 10);
});
