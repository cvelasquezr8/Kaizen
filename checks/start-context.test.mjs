// Runs checks/start-context.mjs against scratch homes with small fixture transcripts. The real profile is never read.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startContext } from './start-context.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'start-context.mjs');
const DAY = 86400000;
const NOTHING = 'no session in the last 7 days to measure';

const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-start-context-'));
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
// A model call: its usage is split over the three input counts, which the measure adds up.
const call = (total, { surface = 'cli', days = 0, ...over } = {}) => ({
  type: 'assistant', timestamp: ago(days), entrypoint: surface, isSidechain: false,
  message: { role: 'assistant', usage: { input_tokens: 3, cache_creation_input_tokens: 1000, cache_read_input_tokens: total - 1003, output_tokens: 999999 } },
  ...over,
});
let n = 0;
// Writes one transcript (a string row is written as it is) and returns its path.
function session(home, rows, { folder = 'work', name = `s${n += 1}.jsonl` } = {}) {
  const file = path.join(home, '.claude', 'projects', folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`).join(''));
  return file;
}
const sessions = (home, count, total, over) => { for (let i = 0; i < count; i++) session(home, [call(total, over)]); };
const run = (home, extra = []) => spawnSync(process.execPath, [SCRIPT, '--home', home, ...extra], { encoding: 'utf8' });
const expectRun = (home, code, line) => {
  const r = run(home);
  assert.equal(r.stdout, `${line}\n`, r.stderr);
  assert.equal(r.status, code, r.stdout + r.stderr);
};

test('inside the budget: one line, surfaces sorted by name, exit 0', () => {
  const home = tmp();
  sessions(home, 5, 68000);
  sessions(home, 6, 83000, { surface: 'claude-desktop' });
  expectRun(home, 0, 'START-CONTEXT OK: claude-desktop median 83000 of 90000 tokens (6 sessions); cli median 68000 of 75000 tokens (5 sessions)');
});

test('a median equal to its budget is inside', () => {
  const home = tmp();
  sessions(home, 5, 75000);
  sessions(home, 5, 90000, { surface: 'claude-desktop' });
  expectRun(home, 0, 'START-CONTEXT OK: claude-desktop median 90000 of 90000 tokens (5 sessions); cli median 75000 of 75000 tokens (5 sessions)');
});

test('one token over the budget is over and exits 1; any surface but the desktop app has the lower budget', () => {
  const home = tmp();
  sessions(home, 5, 75001, { surface: 'sdk-ts' });
  sessions(home, 5, 80000, { surface: 'claude-desktop' });
  expectRun(home, 1, 'START-CONTEXT OVER: claude-desktop median 80000 of 90000 tokens (5 sessions); sdk-ts median 75001 of 75000 tokens (5 sessions)');
});

test('the desktop app over its own budget is over', () => {
  const home = tmp();
  sessions(home, 5, 90001, { surface: 'claude-desktop' });
  expectRun(home, 1, 'START-CONTEXT OVER: claude-desktop median 90001 of 90000 tokens (5 sessions)');
});

test('the median is the middle of the totals in number order, the upper one of an even count', () => {
  const home = tmp();
  for (const total of [100000, 9000, 20000, 80000, 76000, 2000]) sessions(home, 1, total);
  expectRun(home, 1, 'START-CONTEXT OVER: cli median 76000 of 75000 tokens (6 sessions)');
});

test('a surface with fewer than 5 sessions is shown and not judged', () => {
  const home = tmp();
  sessions(home, 4, 900000);
  sessions(home, 1, 800000, { surface: 'claude-desktop' });
  expectRun(home, 0, 'START-CONTEXT OK: claude-desktop median 800000 (1 session, not judged); cli median 900000 (4 sessions, not judged)');
});

test('the measure is the first model call that is no sidechain and has a usage above 0; a row that is not JSON is skipped', () => {
  const home = tmp();
  for (let i = 0; i < 5; i++) {
    session(home, [
      'not json {',
      'null',
      { type: 'user', entrypoint: 'cli', timestamp: ago(0), message: { usage: { input_tokens: 5 } } },
      call(500000, { isSidechain: true }),
      { ...call(0), message: { usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
      { ...call(0), message: { role: 'assistant' } },
      call(60000),
      call(400000),
    ]);
  }
  expectRun(home, 0, 'START-CONTEXT OK: cli median 60000 of 75000 tokens (5 sessions)');
});

test('the surface comes from the rows up to the model call, and is unknown when none has it', () => {
  const home = tmp();
  const bare = () => call(60000, { entrypoint: undefined });
  for (let i = 0; i < 5; i++) session(home, [{ type: 'user', entrypoint: 'claude-desktop' }, bare(), { type: 'user', entrypoint: 'cli' }]);
  for (let i = 0; i < 5; i++) session(home, [{ type: 'user' }, bare()]);
  expectRun(home, 0, 'START-CONTEXT OK: claude-desktop median 60000 of 90000 tokens (5 sessions); unknown median 60000 of 75000 tokens (5 sessions)');
});

test('a session with no model call, a file not modified in 7 days and a first call older than 7 days are not counted', () => {
  const home = tmp();
  sessions(home, 5, 60000);
  session(home, [{ type: 'user', entrypoint: 'cli', timestamp: ago(0) }]);
  const old = session(home, [call(500000)]);
  fs.utimesSync(old, new Date(ago(8)), new Date(ago(8)));
  // A session resumed now whose first call is old: a later call inside the window does not count it.
  session(home, [call(500000, { days: 8 }), call(500000)]);
  session(home, [call(500000, { timestamp: undefined })]);
  expectRun(home, 0, 'START-CONTEXT OK: cli median 60000 of 75000 tokens (5 sessions)');
});

test('the 7 days are counted back from `now`', () => {
  const home = tmp();
  sessions(home, 5, 60000);
  assert.deepEqual(startContext({ home, now: Date.now() + 6 * DAY }), { sessions: 5, over: false, text: 'cli median 60000 of 75000 tokens (5 sessions)' });
  assert.deepEqual(startContext({ home, now: Date.now() + 8 * DAY }), { sessions: 0, over: false, text: NOTHING });
});

test('only the transcripts at the top of a project folder are read: subagent transcripts and other files are left out', () => {
  const home = tmp();
  sessions(home, 5, 60000);
  for (let i = 0; i < 6; i++) session(home, [call(500000)], { folder: `work/s1/subagents` });
  for (let i = 0; i < 6; i++) session(home, [call(500000)], { name: `notes${i}.txt` });
  session(home, [call(500000)], { folder: '.', name: 'loose.jsonl' });
  expectRun(home, 0, 'START-CONTEXT OK: cli median 60000 of 75000 tokens (5 sessions)');
});

test('the sessions of every project folder count together', () => {
  const home = tmp();
  for (const folder of ['a', 'b', 'c', 'd', 'e']) session(home, [call(76000)], { folder });
  expectRun(home, 1, 'START-CONTEXT OVER: cli median 76000 of 75000 tokens (5 sessions)');
});

test('a first call that crosses read chunks is read whole', () => {
  const home = tmp();
  const long = 'é'.repeat(150000);
  for (let i = 0; i < 5; i++) {
    session(home, [{ type: 'user', entrypoint: 'cli', message: `${'x'.repeat(65000 + i)}` }, call(60000, { entrypoint: undefined, note: long }), call(400000)]);
  }
  expectRun(home, 0, 'START-CONTEXT OK: cli median 60000 of 75000 tokens (5 sessions)');
});

test('a model call on a last line without a newline is read', () => {
  const home = tmp();
  for (let i = 0; i < 5; i++) fs.writeFileSync(session(home, []), JSON.stringify(call(60000)));
  expectRun(home, 0, 'START-CONTEXT OK: cli median 60000 of 75000 tokens (5 sessions)');
});

test('no session at all: nothing to judge, exit 0', () => {
  const empty = tmp();
  expectRun(empty, 0, `START-CONTEXT OK: ${NOTHING}`);
  fs.mkdirSync(path.join(empty, '.claude', 'projects', 'work'), { recursive: true });
  expectRun(empty, 0, `START-CONTEXT OK: ${NOTHING}`);
});

test('a projects folder that cannot be listed is an error, a transcript that cannot be opened is skipped', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'projects'), 'a file, not a folder');
  assert.throws(() => startContext({ home }), { code: 'ENOTDIR' });

  const other = tmp();
  sessions(other, 5, 60000);
  const locked = session(other, [call(500000)]);
  const open = fs.openSync;
  const spy = mock.method(fs, 'openSync', (file, ...rest) => {
    if (file === locked) throw Object.assign(new Error('locked'), { code: 'EACCES' });
    return open(file, ...rest);
  });
  try {
    assert.equal(startContext({ home: other }).text, 'cli median 60000 of 75000 tokens (5 sessions)');
    assert.ok(spy.mock.calls.some((c) => c.arguments[0] === locked), 'the transcript was tried');
  } finally {
    spy.mock.restore();
  }
});

test('the command writes nothing', () => {
  const home = tmp();
  sessions(home, 5, 60000);
  const list = () => fs.readdirSync(home, { recursive: true }).sort().map((f) => {
    const s = fs.statSync(path.join(home, f));
    return `${f} ${s.isFile() ? `${s.size} ${s.mtimeMs}` : 'dir'}`;
  });
  const before = list();
  assert.equal(run(home).status, 0);
  assert.deepEqual(list(), before);
});

test('an unknown argument or a missing value is a usage error, exit 2', () => {
  for (const args of [['--bogus'], ['--home'], ['--home', 'x', 'y'], ['--home', '--home'], ['--home', '']]) {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /usage: node checks\/start-context\.mjs \[--home <dir>\]/);
  }
});

test('a session whose measured row says its surface is inherited is left out', () => {
  const home = tmp();
  const desktop = { surface: 'claude-desktop' };
  sessions(home, 5, 60000, desktop);
  // Started from another session: left out as a whole, a later call without the mark does not bring it back.
  for (let i = 0; i < 6; i++) session(home, [call(1400, { ...desktop, entrypointInherited: true }), call(400000, desktop)]);
  // Only the measured row counts: the mark on another row leaves the session in.
  session(home, [{ type: 'user', entrypoint: 'claude-desktop', entrypointInherited: true }, call(60000, { ...desktop, entrypointInherited: false })]);
  expectRun(home, 0, 'START-CONTEXT OK: claude-desktop median 60000 of 90000 tokens (6 sessions)');
});

test('a transcript that fails on stat or on read is left out', () => {
  const home = tmp();
  sessions(home, 5, 60000);
  const noStat = session(home, [call(500000)]);
  const noRead = session(home, [call(500000)]);
  const { statSync, openSync, readSync } = fs;
  const failed = [];
  const fail = (what) => {
    failed.push(what);
    throw Object.assign(new Error(what), { code: 'EBUSY' });
  };
  let locked;
  const spies = [
    mock.method(fs, 'statSync', (file, ...rest) => (file === noStat ? fail('stat') : statSync(file, ...rest))),
    mock.method(fs, 'openSync', (file, ...rest) => {
      const fd = openSync(file, ...rest);
      if (file === noRead) locked = fd;
      else if (fd === locked) locked = undefined;
      return fd;
    }),
    mock.method(fs, 'readSync', (fd, ...rest) => (fd === locked ? fail('read') : readSync(fd, ...rest))),
  ];
  try {
    assert.equal(startContext({ home }).text, 'cli median 60000 of 75000 tokens (5 sessions)');
    assert.deepEqual(failed.sort(), ['read', 'stat']);
  } finally {
    spies.forEach((spy) => spy.mock.restore());
  }
});

test('a folder in the projects folder that cannot be listed is an error', () => {
  const home = tmp();
  const folder = path.dirname(session(home, [call(60000)]));
  const list = fs.readdirSync;
  const spy = mock.method(fs, 'readdirSync', (dir, ...rest) => {
    if (dir === folder) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return list(dir, ...rest);
  });
  try {
    assert.throws(() => startContext({ home }), { code: 'EACCES' });
  } finally {
    spy.mock.restore();
  }
});

test('the command on a projects folder that cannot be listed: one line on stderr, exit 2, never the over-budget 1', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'projects'), 'a file, not a folder');
  const r = run(home);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^start-context: cannot check: ENOTDIR[^\n]*\n$/);
});

test('the texts that say what exit 4 means name start-context', () => {
  const root = path.join(path.dirname(SCRIPT), '..');
  const doctor = (file, start) => fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/).find((l) => l.startsWith(start));
  const verify = doctor('README.md', '- Doctor: healthy');
  const reference = doctor('README.md', 'One line per item:');
  assert.match(verify, /Exit 4 means[^.]*start-context/);
  assert.match(reference, /`4` when[^,]*start-context/);
  // What a line over its budget asks for.
  for (const text of [verify, reference]) assert.match(text, /not fixed by an install step[^.]*`\/context`[^.]*take out what is not needed/);
  assert.match(doctor('catalog/tools.md', '| `doctor` |'), /\b4 only [^,]*start-context/);
});
