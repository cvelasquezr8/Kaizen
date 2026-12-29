import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { liveEntries, readTurns, sessionRecords, userHome, MAX_TURN_MS, DEFAULT_PRIORITY } from './turns.mjs';

const script = fileURLToPath(new URL('./turns.mjs', import.meta.url));
const memcheck = fileURLToPath(new URL('./memcheck.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-turns-'));
const HOUR = 3600 * 1000;

// Real live processes for the session records, held by handle and ended with the tests; one pid that cannot exist.
const sleepers = [];
let pids;
let deadPid;
before(() => {
  for (let i = 0; i < 6; i++) sleepers.push(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
  const [coord, worker, third, twinA, twinB, ignored] = sleepers.map((p) => p.pid);
  pids = { coord, worker, third, twinA, twinB, ignored };
  deadPid = 2 ** 30; // no process can have it
});
after(() => {
  for (const p of sleepers) p.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

const COORD = 'aaaaaaaa-1111';
const WORKER = 'bbbbbbbb-2222';
const THIRD = 'cccccccc-3333';

// A fake user home: two profiles with Kaizen (.claude, .claude-worker) and one without (.claude-other), each with session files.
function makeHome() {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const record = (profile, pid, sessionId, hostSessionId, name) => {
    const dir = path.join(home, profile, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId, hostSessionId, name, cwd: '/w' }));
  };
  fs.mkdirSync(path.join(home, '.claude', 'kaizen'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-worker', 'kaizen'), { recursive: true });
  record('.claude', pids.coord, COORD, 'local_coord', 'Hub');
  record('.claude-worker', pids.worker, WORKER, 'local_worker', 'Rater work');
  record('.claude', pids.third, THIRD, 'local_third', 'Third');
  record('.claude', pids.twinA, 'twin-a', 'local_twin', 'Twin A');
  record('.claude-worker', pids.twinB, 'twin-b', 'local_twin', 'Twin B');
  record('.claude-other', pids.ignored, 'ignored-id', 'local_ignored', 'No Kaizen');
  record('.claude', deadPid, 'dead-id', 'local_dead', 'Closed');
  // The secret files next to the records: one even looks like a record, and must still never be read.
  fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pids.coord}.abc123.key`), JSON.stringify({ pid: pids.coord, sessionId: 'keyed-id', name: 'from key' }));
  return { home, record, file: path.join(home, '.claude', 'kaizen', 'state', 'session-turns.json') };
}

const envFor = (h, caller) => {
  const env = { ...process.env, KAIZEN_GUARD_TEST: '1', KAIZEN_RAMQUEUE_USER_HOME: h.home, KAIZEN_GUARD_HOME: path.join(h.home, '.claude', 'kaizen') };
  if (caller) env.CLAUDE_CODE_SESSION_ID = caller;
  else delete env.CLAUDE_CODE_SESSION_ID;
  return env;
};
const run = (h, caller, ...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: envFor(h, caller) });
const ok = (h, caller, ...args) => {
  const r = run(h, caller, ...args);
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r;
};
const stored = (h) => JSON.parse(fs.readFileSync(h.file, 'utf8'));
const raw = (h) => (fs.existsSync(h.file) ? fs.readFileSync(h.file, 'utf8') : null);
// A refused or failed command: the exit code, a message, and a turns file exactly as before.
const refused = (h, caller, status, message, ...args) => {
  const before_ = raw(h);
  const r = run(h, caller, ...args);
  assert.equal(r.status, status, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, message, args.join(' '));
  assert.equal(raw(h), before_, `${args.join(' ')} changed the turns file`);
  return r;
};
const writeTurns = (h, data) => {
  fs.mkdirSync(path.dirname(h.file), { recursive: true });
  fs.writeFileSync(h.file, typeof data === 'string' ? data : JSON.stringify({ version: 1, coordinator: null, updatedAt: 0, sessions: [], ...data }));
};
const entry = (session, state, over = {}) => ({ session, name: session, state, priority: 50, reason: '', setAt: Date.now() - 1000, expiresAt: Date.now() + HOUR, ...over });

test('turns file: expired, future, over-long, unknown-state and nameless entries are ignored; priority defaults to 50', () => {
  const now = 10_000_000;
  const at = (over) => ({ session: 's', name: 'n', state: 'wait', priority: 7, reason: 'r', setAt: now - 10, expiresAt: now + 10, ...over });
  assert.equal(MAX_TURN_MS, 12 * HOUR);
  assert.equal(DEFAULT_PRIORITY, 50);
  assert.deepEqual(liveEntries([at({})], now), [at({})]);
  for (const [why, bad] of [['expired', { expiresAt: now }], ['set in the future', { setAt: now + 6000, expiresAt: now + 7000 }], ['longer than 12 h', { expiresAt: now - 10 + 12 * HOUR + 1 }], ['unknown state', { state: 'stop' }], ['no session', { session: '' }], ['no times', { setAt: 'x' }]]) {
    assert.deepEqual(liveEntries([at(bad)], now), [], why);
  }
  assert.equal(liveEntries([at({ setAt: now + 4000, expiresAt: now + 5000 })], now).length, 1, 'the clock slack of the tickets');
  for (const priority of [undefined, -1, 100, 1.5, '3']) assert.equal(liveEntries([at({ priority })], now)[0].priority, 50, String(priority));
  assert.deepEqual(liveEntries([null, 7, at({ state: 'bogus' }), at({})], now), [at({})], 'one bad entry does not spoil the others');
});

test('turns file: missing means no turns and no message; damaged means no turns plus one stderr line', () => {
  const h = makeHome();
  const missing = ok(h, null, 'show', '--json');
  assert.equal(missing.stderr, '');
  assert.deepEqual(JSON.parse(missing.stdout).sessions, []);
  for (const bad of ['{ nope', 'null', '{"version":2,"sessions":[]}', '{"version":1,"sessions":{}}']) {
    writeTurns(h, bad);
    const r = ok(h, null, 'show', '--json');
    assert.deepEqual(JSON.parse(r.stdout).sessions, [], bad);
    assert.equal(JSON.parse(r.stdout).coordinator, null, bad);
    assert.match(r.stderr, /^[^\n]*session-turns\.json[^\n]*\n$/, bad);
  }
  assert.deepEqual(readTurns(path.join(root, 'nowhere', 'session-turns.json'), Date.now()), { coordinator: null, sessions: [] });
});

test('claim: the caller becomes coordinator, and a second live session is refused with the holder named unless it takes over', () => {
  const h = makeHome();
  assert.match(ok(h, COORD, 'claim').stdout, /Hub/);
  const data = stored(h);
  assert.equal(data.version, 1);
  assert.deepEqual(data.coordinator, { session: COORD, pid: pids.coord, name: 'Hub' });
  assert.ok(Number.isFinite(data.updatedAt));
  assert.deepEqual(data.sessions, []);
  ok(h, COORD, 'claim');
  refused(h, WORKER, 2, /Hub/, 'claim');
  ok(h, WORKER, 'claim', '--take-over');
  assert.equal(stored(h).coordinator.session, WORKER);
});

test('claim: a holder whose process is gone, or whose pid now belongs to another session, does not count; its pauses stay', () => {
  for (const holder of [{ session: 'dead-id', pid: deadPid, name: 'Closed' }, { session: 'gone-session', pid: 0, name: 'x' }]) {
    const h = makeHome();
    // A live pid whose session file names another session is a reused pid.
    writeTurns(h, { coordinator: holder.pid ? holder : { ...holder, pid: pids.third }, sessions: [entry(WORKER, 'pause')] });
    ok(h, COORD, 'claim');
    assert.equal(stored(h).coordinator.session, COORD);
    assert.deepEqual(stored(h).sessions.map((s) => s.session), [WORKER], 'a new coordinator inherits the entries');
    ok(h, COORD, 'clear', WORKER);
    assert.deepEqual(stored(h).sessions, []);
  }
});

test('claim: the caller loses its own pause, plain or taking over; its other entries and the pauses of others stay', () => {
  const sessions = () => stored(h).sessions.map((s) => [s.session, s.state]);
  let h = makeHome();
  writeTurns(h, { sessions: [entry(COORD, 'pause'), entry(WORKER, 'pause')] });
  ok(h, COORD, 'claim');
  assert.deepEqual(sessions(), [[WORKER, 'pause']]);
  h = makeHome();
  writeTurns(h, { coordinator: { session: COORD, pid: pids.coord, name: 'Hub' }, sessions: [entry(WORKER, 'pause'), entry(THIRD, 'pause')] });
  ok(h, WORKER, 'claim', '--take-over');
  assert.deepEqual(sessions(), [[THIRD, 'pause']]);
  h = makeHome();
  writeTurns(h, { sessions: [entry(COORD, 'wait'), entry(WORKER, 'turn')] });
  ok(h, COORD, 'claim');
  assert.deepEqual(sessions(), [[COORD, 'wait'], [WORKER, 'turn']], 'only a pause goes away');
});

test('claim: two at the same time give exactly one coordinator', async () => {
  const h = makeHome();
  const claim = (caller) => new Promise((resolve) => {
    const p = spawn(process.execPath, [script, 'claim'], { env: envFor(h, caller), stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (status) => resolve({ caller, status, stderr }));
  });
  const results = await Promise.all([claim(COORD), claim(WORKER)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [0, 2], results.map((r) => r.stderr).join(''));
  assert.equal(stored(h).coordinator.session, results.find((r) => r.status === 0).caller);
});

test('every changing command needs a calling session: without CLAUDE_CODE_SESSION_ID it exits 1, and claim needs its session file', () => {
  const h = makeHome();
  for (const args of [['claim'], ['set', WORKER, '--state', 'wait'], ['clear'], ['release']]) refused(h, null, 1, /CLAUDE_CODE_SESSION_ID/, ...args);
  refused(h, 'no-file-session', 1, /session file/, 'claim');
  assert.equal(fs.existsSync(h.file), false);
});

test('set, clear and release are for the coordinator only: anyone else is refused with exit 2', () => {
  const h = makeHome();
  refused(h, WORKER, 2, /coordinator/, 'set', THIRD, '--state', 'wait');
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', THIRD, '--state', 'wait');
  for (const args of [['set', THIRD, '--state', 'turn'], ['clear'], ['clear', THIRD], ['release']]) refused(h, WORKER, 2, /Hub/, ...args);
});

test('set: writes the entry with its defaults, and takes a Claude session id or a desktop app id', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', 'local_worker', '--state', 'pause', '--reason', 'company work first');
  const [first] = stored(h).sessions;
  assert.deepEqual([first.session, first.name, first.state, first.priority, first.reason], [WORKER, 'Rater work', 'pause', 50, 'company work first']);
  assert.equal(first.expiresAt - first.setAt, 12 * HOUR);
  assert.ok(Math.abs(first.setAt - Date.now()) < 60000);
  ok(h, COORD, 'set', WORKER, '--state', 'turn', '--priority', '5', '--hours', '0.5');
  const [second, ...rest] = stored(h).sessions;
  assert.equal(rest.length, 0, 'one entry per session');
  assert.deepEqual([second.state, second.priority, second.reason], ['turn', 5, '']);
  assert.equal(second.expiresAt - second.setAt, HOUR / 2);
  ok(h, COORD, 'set', WORKER, '--state', 'wait', '--hours', '12');
  assert.equal(stored(h).sessions[0].expiresAt - stored(h).sessions[0].setAt, 12 * HOUR);
});

test('set: bad options exit 1 and change nothing', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  const base = ['set', WORKER, '--state', 'wait'];
  for (const args of [['set', WORKER], ['set', WORKER, '--state', 'stop'], ['set', '--state', 'wait'], [...base, '--hours', '0'], [...base, '--hours', '12.5'], [...base, '--hours', '-1'], [...base, '--hours', 'two'], [...base, '--priority', '100'], [...base, '--priority', '-1'], [...base, '--priority', '1.5'], [...base, '--reason'], [...base, '--nope'], [...base, THIRD], ['claim', '--nope'], ['bogus'], []]) {
    refused(h, COORD, 1, /usage/, ...args);
  }
});

test('set: an unknown or ambiguous id, a closed session, a profile without Kaizen and a key file resolve nothing', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  for (const id of ['nobody', 'dead-id', 'local_dead', 'ignored-id', 'local_ignored', 'keyed-id']) refused(h, COORD, 1, /unknown session/, 'set', id, '--state', 'wait');
  refused(h, COORD, 1, /ambiguous/, 'set', 'local_twin', '--state', 'wait');
  ok(h, COORD, 'set', 'twin-a', '--state', 'wait');
});

test('session records: only <pid>.json files are opened, never the key files', () => {
  const h = makeHome();
  const opened = [];
  const records = sessionRecords(h.home, { readFile: (file, enc) => { opened.push(file); return fs.readFileSync(file, enc); } });
  assert.ok(opened.length >= 6);
  assert.ok(opened.every((f) => /[\\/]\d+\.json$/.test(f)), opened.join('\n'));
  assert.ok(!records.some((r) => r.sessionId === 'keyed-id' || r.sessionId === 'ignored-id'));
  assert.deepEqual(Object.keys(records[0]).sort(), ['hostSessionId', 'name', 'pid', 'sessionId']);
});

test('the coordinator cannot pause itself, by either id; it can give itself a turn', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  for (const id of [COORD, 'local_coord']) refused(h, COORD, 1, /cannot pause itself/, 'set', id, '--state', 'pause');
  ok(h, COORD, 'set', COORD, '--state', 'turn');
});

test('reason and name are cut to one line of 120 characters with no control characters', () => {
  const h = makeHome();
  const ctl = String.fromCharCode(7, 27, 0x85);
  h.record('.claude', pids.third, THIRD, 'local_third', `Line one\nline${ctl} two ${'n'.repeat(300)}`);
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', THIRD, '--state', 'wait', '--reason', `first\r\nsecond${ctl}\u2028third ${'r'.repeat(300)}`);
  const [e] = stored(h).sessions;
  for (const text of [e.name, e.reason]) {
    assert.equal(text.length, 120);
    assert.doesNotMatch(text, /[\p{Cc}\u2028\u2029]/u);
  }
  assert.match(e.name, /^Line one line two n+$/);
  assert.match(e.reason, /^first second third r+$/);
});

test('clear: one entry, all of them, or the entry of a closed session; an unknown id changes nothing', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  writeTurns(h, { coordinator: stored(h).coordinator, sessions: [entry(WORKER, 'wait'), entry(THIRD, 'pause'), entry('dead-id', 'pause')] });
  ok(h, COORD, 'clear', 'local_worker');
  assert.deepEqual(stored(h).sessions.map((s) => s.session), [THIRD, 'dead-id']);
  ok(h, COORD, 'clear', 'dead-id');
  assert.deepEqual(stored(h).sessions.map((s) => s.session), [THIRD]);
  refused(h, COORD, 1, /unknown session/, 'clear', 'dead-id');
  refused(h, COORD, 1, /ambiguous/, 'clear', 'local_twin');
  const untouched = raw(h);
  ok(h, COORD, 'clear', WORKER);
  assert.equal(raw(h), untouched, 'a known session with no entry: nothing to remove');
  ok(h, COORD, 'set', WORKER, '--state', 'wait');
  ok(h, COORD, 'clear');
  assert.deepEqual(stored(h).sessions, []);
  assert.equal(stored(h).coordinator.session, COORD);
});

test('release: the role and every entry go away', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', WORKER, '--state', 'pause');
  ok(h, COORD, 'release');
  assert.equal(stored(h).coordinator, null);
  assert.deepEqual(stored(h).sessions, []);
  refused(h, COORD, 2, /coordinator/, 'set', WORKER, '--state', 'wait');
});

test('show: the coordinator, the live entries in order and the live sessions with no entry', () => {
  const h = makeHome();
  writeTurns(h, {
    coordinator: { session: COORD, pid: pids.coord, name: 'Hub' },
    sessions: [entry(THIRD, 'wait', { priority: 1 }), entry(WORKER, 'turn', { reason: 'ends soon' }), entry('old', 'turn', { expiresAt: Date.now() - 1 })],
  });
  const j = JSON.parse(ok(h, null, 'show', '--json').stdout);
  assert.deepEqual(j.coordinator, { session: COORD, pid: pids.coord, name: 'Hub', live: true });
  assert.deepEqual(j.sessions.map((s) => [s.session, s.state]), [[WORKER, 'turn'], [THIRD, 'wait']]);
  assert.deepEqual(j.unlisted.map((s) => s.session).sort(), [COORD, 'twin-a', 'twin-b']);
  const text = ok(h, null, 'show').stdout;
  assert.match(text, /^coordinator: "Hub" /);
  assert.ok(text.indexOf(WORKER) < text.indexOf(THIRD));
  assert.match(text, /turn +p50 +"bbbbbbbb-2222" +bbbbbbbb-2222 .*ends soon/);
  assert.match(text, /no entry:/);
  writeTurns(h, { coordinator: { session: 'dead-id', pid: deadPid, name: 'Closed' } });
  assert.match(ok(h, null, 'show').stdout, /^coordinator: "Closed" .*not running/);
  writeTurns(h, {});
  assert.match(ok(h, null, 'show').stdout, /^coordinator: none/);
});

test('a lock that cannot be taken fails the command and changes nothing', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  const lock = path.join(h.home, '.claude', 'kaizen', 'ramqueue', 'queue.lock');
  fs.writeFileSync(lock, 'someone.else'); // fresh: not stale for 10 s
  refused(h, COORD, 1, /cannot lock/, 'set', WORKER, '--state', 'pause');
});

test('memcheck: a LOW verdict adds the coordination line, with the live coordinator by name; OK adds nothing', () => {
  const h = makeHome();
  const check = (need) => spawnSync(process.execPath, [memcheck, '--need', need], { encoding: 'utf8', env: envFor(h, null) });
  const lines = (r) => r.stdout.split(/\r?\n/);
  const alone = check('100000');
  assert.equal(alone.status, 2, alone.stderr);
  assert.match(lines(alone)[0], /^LOW: [\d.]+ GB free of /);
  assert.equal(lines(alone)[1], 'coordinate: run the coordinador skill');
  writeTurns(h, { coordinator: { session: COORD, pid: pids.coord, name: 'Hub' } });
  const led = check('100000');
  assert.equal(led.status, 2);
  assert.equal(lines(led)[1], 'coordinate: tell the live coordinator: "Hub"');
  writeTurns(h, { coordinator: { session: 'dead-id', pid: deadPid, name: 'Closed' } });
  assert.equal(lines(check('100000'))[1], 'coordinate: run the coordinador skill');
  const fine = check('0');
  assert.equal(fine.status, 0);
  assert.doesNotMatch(fine.stdout, /coordinate:/);
});

// ---- strict reads, one "live" rule, who set an entry ------------------------------------------------------------------

const fileTime = (ms) => String((BigInt(Math.round(ms)) + 11644473600000n) * 10000n); // Windows file time, 100 ns units since 1601
const bootMs = () => Date.now() - os.uptime() * 1000;
const sessionFile = (h, pid, fields, profile = '.claude') => fs.writeFileSync(path.join(h.home, profile, 'sessions', `${pid}.json`), JSON.stringify({ pid, ...fields }));
const lockOf = (h) => path.join(h.home, '.claude', 'kaizen', 'ramqueue', 'queue.lock');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const runAsync = (h, caller, ...args) => new Promise((resolve) => {
  const p = spawn(process.execPath, [script, ...args], { env: envFor(h, caller), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  p.on('close', (status) => resolve({ status, stdout, stderr }));
});
// Runs the command with every read of a path ending in `suffix` failing as a busy file does.
const runBusy = (h, caller, suffix, ...args) => {
  const preload = path.join(h.home, 'busy.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');
for (const name of ['readFileSync', 'readdirSync']) {
  const real = fs[name];
  fs[name] = function (target, ...rest) {
    if (String(target).endsWith(${JSON.stringify(suffix)})) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return real.call(this, target, ...rest);
  };
}
`);
  return spawnSync(process.execPath, ['--require', preload, script, ...args], { encoding: 'utf8', env: envFor(h, caller) });
};

test('a changing command stops on a file it cannot read, the turns file or a session file, and writes nothing', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', THIRD, '--state', 'pause');
  const before_ = raw(h);
  const cases = [
    ['session-turns.json', WORKER, ['claim']],
    ['session-turns.json', COORD, ['set', WORKER, '--state', 'wait']],
    ['session-turns.json', COORD, ['clear']],
    ['session-turns.json', COORD, ['release']],
    [`${pids.coord}.json`, WORKER, ['claim']],
    [`${pids.third}.json`, COORD, ['clear']],
    [path.join('.claude-worker', 'sessions'), WORKER, ['claim']],
  ];
  for (const [suffix, caller, args] of cases) {
    const r = runBusy(h, caller, suffix, ...args);
    assert.equal(r.status, 1, `${args[0]} with ${suffix} busy: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /EBUSY/, `${args[0]} with ${suffix} busy`);
    assert.equal(raw(h), before_, `${args[0]} with ${suffix} busy changed the turns file`);
  }
});

test('a turns file with bad JSON is still replaced by claim', () => {
  const h = makeHome();
  writeTurns(h, '{ nope');
  ok(h, COORD, 'claim');
  assert.equal(stored(h).coordinator.session, COORD);
});

test('set: a session that closed while the command waited for the lock gets no entry', async () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  const before_ = raw(h);
  fs.mkdirSync(path.dirname(lockOf(h)), { recursive: true });
  fs.writeFileSync(lockOf(h), 'someone.else');
  const pending = runAsync(h, COORD, 'set', WORKER, '--state', 'wait');
  await pause(1000);
  fs.rmSync(path.join(h.home, '.claude-worker', 'sessions', `${pids.worker}.json`));
  fs.rmSync(lockOf(h));
  const r = await pending;
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /unknown session/);
  assert.equal(raw(h), before_);
});

test('set, clear and release: a coordinator that closed while its command waited for the lock changes nothing', async () => {
  for (const args of [['set', WORKER, '--state', 'wait'], ['clear'], ['release']]) {
    const h = makeHome();
    ok(h, COORD, 'claim');
    ok(h, COORD, 'set', THIRD, '--state', 'pause');
    const before_ = raw(h);
    fs.mkdirSync(path.dirname(lockOf(h)), { recursive: true });
    fs.writeFileSync(lockOf(h), 'someone.else');
    const pending = runAsync(h, COORD, ...args);
    await pause(1000);
    fs.rmSync(path.join(h.home, '.claude', 'sessions', `${pids.coord}.json`));
    fs.rmSync(lockOf(h));
    const r = await pending;
    assert.equal(r.status, 1, `${args[0]}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /no session file names the calling session/, args[0]);
    assert.equal(raw(h), before_, `${args[0]} changed the turns file`);
  }
});

test('a profile marker that cannot be checked counts as present, and stops a strict read', (t) => {
  const h = makeHome();
  const marker = path.join(h.home, '.claude-worker', 'kaizen');
  let code = 'EPERM';
  const { existsSync, statSync } = fs;
  // existsSync answers false for any error, so both ways of looking at the marker fail here.
  t.mock.method(fs, 'existsSync', (target) => target !== marker && existsSync(target));
  t.mock.method(fs, 'statSync', (target, ...rest) => {
    if (target === marker) throw Object.assign(new Error(`${code}: cannot check the marker`), { code });
    return statSync(target, ...rest);
  });
  const listed = (options) => sessionRecords(h.home, options).some((r) => r.sessionId === WORKER);
  assert.equal(listed(), true);
  assert.throws(() => listed({ strict: true }), { code: 'EPERM' });
  for (code of ['ENOENT', 'ENOTDIR']) assert.deepEqual([listed(), listed({ strict: true })], [false, false], code);
});

test('a changing command stops when the profiles of the user home cannot be listed', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  const before_ = raw(h);
  for (const [caller, args] of [[WORKER, ['claim']], [COORD, ['release']]]) {
    const r = runBusy(h, caller, path.basename(h.home), ...args);
    assert.equal(r.status, 1, `${args[0]}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /EBUSY/, args[0]);
    assert.equal(raw(h), before_, `${args[0]} changed the turns file`);
  }
});

test('claim: a coordinator written while the command waited for the lock is the holder that counts', async () => {
  const h = makeHome();
  fs.mkdirSync(path.dirname(lockOf(h)), { recursive: true });
  fs.writeFileSync(lockOf(h), 'someone.else');
  const pending = runAsync(h, WORKER, 'claim');
  await pause(1000);
  writeTurns(h, { coordinator: { session: COORD, pid: pids.coord, name: 'Hub' } });
  fs.rmSync(lockOf(h));
  const r = await pending;
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /Hub/);
  assert.equal(stored(h).coordinator.session, COORD);
});

test('the coordinator is live by its session id, whatever its pid: a resumed session keeps the role', () => {
  const h = makeHome();
  writeTurns(h, { coordinator: { session: COORD, pid: 2 ** 30, name: 'Hub' } });
  refused(h, WORKER, 2, /Hub/, 'claim');
  assert.equal(JSON.parse(ok(h, null, 'show', '--json').stdout).coordinator.live, true);
});

test('a session file of a process that started before the last boot is dead, even when its pid is in use again', () => {
  for (const procStart of [fileTime(bootMs() - 10 * 60000), Number(fileTime(bootMs() - 10 * 60000))]) {
    const h = makeHome();
    sessionFile(h, pids.third, { sessionId: 'before-boot', name: 'Old', procStart });
    writeTurns(h, { coordinator: { session: 'before-boot', pid: pids.third, name: 'Old' } });
    const shown = JSON.parse(ok(h, null, 'show', '--json').stdout);
    assert.equal(shown.coordinator.live, false, String(procStart));
    assert.ok(!shown.unlisted.some((s) => s.session === 'before-boot'));
    ok(h, COORD, 'claim');
    refused(h, COORD, 1, /unknown session/, 'set', 'before-boot', '--state', 'wait');
  }
});

test('a start time inside the boot slack, after the boot, or in another form leaves the session live', () => {
  for (const procStart of [fileTime(bootMs() - 30000), fileTime(Date.now()), '12345', 'Tue Dec 22 10:00:00 2026', 5, null, { toString: 1 }]) {
    const h = makeHome();
    sessionFile(h, pids.third, { sessionId: THIRD, name: 'Third', procStart });
    writeTurns(h, { coordinator: { session: THIRD, pid: pids.third, name: 'Third' } });
    assert.equal(JSON.parse(ok(h, null, 'show', '--json').stdout).coordinator.live, true, JSON.stringify(procStart));
  }
});

test('set stores who set the entry, and it stays when another session takes the role', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', THIRD, '--state', 'pause');
  assert.deepEqual(stored(h).sessions[0].by, { session: COORD, name: 'Hub' });
  ok(h, WORKER, 'claim', '--take-over');
  assert.deepEqual(stored(h).sessions[0].by, { session: COORD, name: 'Hub' });
});

test('an entry keeps a valid author with its name cleaned, and drops an author with no session', () => {
  const now = 10_000_000;
  const at = (by) => ({ session: 's', name: 'n', state: 'wait', priority: 7, reason: 'r', setAt: now - 10, expiresAt: now + 10, by });
  assert.deepEqual(liveEntries([at({ session: 'c', name: 'a\nb', extra: 1 })], now)[0].by, { session: 'c', name: 'a b' });
  for (const by of [null, 'c', {}, { session: '' }, { session: 7 }]) assert.equal('by' in liveEntries([at(by)], now)[0], false, JSON.stringify(by));
});

test('a turns file whose coordinator is neither null nor a valid one is damaged: no turns and one stderr line', () => {
  const h = makeHome();
  for (const coordinator of ['x', 7, [], {}, { session: COORD }, { session: '', pid: 5 }, { session: COORD, pid: '5' }, undefined]) {
    writeTurns(h, JSON.stringify({ version: 1, coordinator, sessions: [entry(WORKER, 'pause')] }));
    const r = ok(h, null, 'show', '--json');
    assert.deepEqual(JSON.parse(r.stdout).sessions, [], JSON.stringify(coordinator));
    assert.equal(JSON.parse(r.stdout).coordinator, null);
    assert.match(r.stderr, /^[^\n]*session-turns\.json[^\n]*\n$/, JSON.stringify(coordinator));
  }
});

test('reading the turns file never throws: a value that cannot become text is empty text, or the entry is ignored', () => {
  const h = makeHome();
  const odd = { toString: 1 };
  writeTurns(h, { coordinator: { session: COORD, pid: pids.coord, name: odd }, sessions: [entry(WORKER, 'wait', { name: odd, reason: odd, by: { session: 'c', name: odd } }), entry(THIRD, odd)] });
  const turns = readTurns(h.file);
  assert.equal(turns.coordinator.name, '');
  assert.deepEqual(turns.sessions.map((e) => [e.session, e.name, e.reason, e.by.name]), [[WORKER, '', '', '']]);
});

test('reason and name lose invisible and direction characters', () => {
  const h = makeHome();
  const hidden = String.fromCodePoint(0x200b, 0x200f, 0x202e, 0x2066, 0xfeff, 0xe0041);
  h.record('.claude', pids.third, THIRD, 'local_third', `Th${hidden}ird`);
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', THIRD, '--state', 'wait', '--reason', `go${hidden}es`);
  assert.deepEqual([stored(h).sessions[0].name, stored(h).sessions[0].reason], ['Third', 'goes']);
});

test('memcheck: the coordinator is told it is the coordinator, and another session gets the name quoted as data', () => {
  const h = makeHome();
  writeTurns(h, { coordinator: { session: COORD, pid: pids.coord, name: 'The "Hub"' } });
  const line = (caller) => spawnSync(process.execPath, [memcheck, '--need', '100000'], { encoding: 'utf8', env: envFor(h, caller) }).stdout.split(/\r?\n/)[1];
  assert.equal(line(COORD), 'coordinate: you are the coordinator');
  assert.equal(line(WORKER), `coordinate: tell the live coordinator: ${JSON.stringify('The "Hub"')}`);
});

test('the home switch is ignored unless KAIZEN_GUARD_TEST=1', () => {
  const saved = { ...process.env };
  try {
    delete process.env.KAIZEN_GUARD_TEST;
    process.env.KAIZEN_RAMQUEUE_USER_HOME = root;
    assert.equal(userHome(), os.homedir());
    process.env.KAIZEN_GUARD_TEST = '1';
    assert.equal(userHome(), root);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

// ---- the run line of a command ----------------------------------------------------------------------------------------

const runLog = (h) => path.join(h.home, '.claude', 'kaizen', 'logs', 'runs.jsonl');
const runText = (h) => (fs.existsSync(runLog(h)) ? fs.readFileSync(runLog(h), 'utf8') : '');
// The lines without what changes from run to run.
const traced = (h) => runText(h).split('\n').filter(Boolean).map((line) => {
  const { time, ms, slow, ...rest } = JSON.parse(line);
  assert.ok(Number.isFinite(Date.parse(time)) && Number.isInteger(ms), line);
  return rest;
});
// `order` is the [session, state] of each entry in turn order.
const traceRow = (session, command, result, order, cause) => ({
  session, component: 'turns', toolUseId: null, command, result, ...(cause ? { cause } : {}), entries: order.map(([s, state], i) => ({ session: s, state, place: i + 1 })), sessions: order.length,
});

test('turns trace: claim, set and release each leave one line with the states, the places and the count, and no name or reason', () => {
  const h = makeHome();
  // The order in the file is not the turn order.
  writeTurns(h, { sessions: [entry(WORKER, 'wait', { name: 'secret name', reason: 'secret reason' }), entry(THIRD, 'turn')] });
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', 'local_worker', '--state', 'pause', '--reason', 'secret words');
  ok(h, COORD, 'release');
  const after = [[THIRD, 'turn'], [WORKER, 'pause']];
  assert.deepEqual(traced(h), [
    traceRow(COORD, 'claim', 'done', [[THIRD, 'turn'], [WORKER, 'wait']]),
    traceRow(COORD, 'set', 'done', after),
    traceRow(COORD, 'release', 'done', after), // what it removed
  ]);
  assert.doesNotMatch(runText(h), /secret|Hub|Rater|Third|local_/);
});

// Runs the command with the replacement of the turns file failing.
const runUnwritable = (h, caller, ...args) => {
  const preload = path.join(h.home, 'unwritable.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');
const real = fs.renameSync;
fs.renameSync = function (from, to) {
  if (String(to).endsWith('session-turns.json')) throw Object.assign(new Error('EIO: secret disk error'), { code: 'EIO' });
  return real.call(this, from, to);
};
`);
  return spawnSync(process.execPath, ['--require', preload, script, ...args], { encoding: 'utf8', env: envFor(h, caller) });
};

test('turns trace: a refused claim leaves its line as refused, and a command that failed leaves it as failed', () => {
  const h = makeHome();
  ok(h, COORD, 'claim');
  ok(h, COORD, 'set', THIRD, '--state', 'wait', '--reason', 'secret reason');
  fs.rmSync(runLog(h));
  const found = [[THIRD, 'wait']]; // as the command found the entries: nothing changed
  const lockHeld = (...args) => {
    fs.writeFileSync(lockOf(h), 'someone.else'); // fresh: not stale for 10 s
    const r = run(h, ...args);
    fs.rmSync(lockOf(h));
    return r;
  };
  const failed = (session, command, order, cause) => traceRow(session, command, 'failed', order, cause);
  const cases = [
    [2, () => run(h, WORKER, 'claim'), traceRow(WORKER, 'claim', 'refused', found)],
    [2, () => run(h, WORKER, 'release'), traceRow(WORKER, 'release', 'refused', found)],
    [1, () => run(h, COORD, 'set', 'secret-target', '--state', 'wait'), failed(COORD, 'set', found, 'target')],
    [1, () => run(h, COORD, 'set', 'local_twin', '--state', 'wait'), failed(COORD, 'set', found, 'target')],
    [1, () => run(h, COORD, 'set', COORD, '--state', 'pause'), failed(COORD, 'set', found, 'target')],
    [1, () => run(h, 'no-file-session', 'claim'), failed('no-file-session', 'claim', found, 'caller')],
    [1, () => run(h, 'my free text id', 'claim'), failed('not-an-id', 'claim', found, 'caller')],
    [1, () => run(h, null, 'release'), failed('', 'release', [], 'caller')],
    [1, () => runUnwritable(h, COORD, 'set', WORKER, '--state', 'pause'), failed(COORD, 'set', found, 'io')],
    [1, () => runBusy(h, COORD, `${pids.third}.json`, 'release'), failed(COORD, 'release', found, 'io')],
    [1, () => runBusy(h, COORD, 'session-turns.json', 'release'), failed(COORD, 'release', [], 'io')],
    [1, () => lockHeld(COORD, 'release'), failed(COORD, 'release', [], 'io')],
    // The role is held by a caller that no session file names.
    [1, () => {
      writeTurns(h, { coordinator: { session: 'no-file-session', pid: pids.coord, name: 'Gone' }, sessions: [entry(THIRD, 'wait')] });
      return run(h, 'no-file-session', 'release');
    }, failed('no-file-session', 'release', found, 'caller')],
  ];
  for (const [status, command, expected] of cases) {
    const r = command();
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.deepEqual(traced(h).at(-1), expected, r.stderr);
  }
  assert.equal(traced(h).length, cases.length, 'one line per command');
  assert.doesNotMatch(runText(h), /secret|free text|EBUSY|EIO|unknown|coordinator/);

  // Entries of a file edited by hand: only the shape of an id is written, up to 80 characters.
  const edited = makeHome();
  const longest = 'y'.repeat(80);
  writeTurns(edited, { sessions: [entry('some words by hand', 'turn'), entry(longest, 'wait'), entry(`${longest}y`, 'pause')] });
  ok(edited, COORD, 'claim');
  assert.deepEqual(traced(edited), [traceRow(COORD, 'claim', 'done', [['not-an-id', 'turn'], [longest, 'wait'], ['not-an-id', 'pause']])]);
});

test('turns trace: show, clear and bad usage leave no line', () => {
  const h = makeHome();
  writeTurns(h, { coordinator: { session: COORD, pid: pids.coord, name: 'Hub' }, sessions: [entry(WORKER, 'wait')] });
  ok(h, COORD, 'show');
  ok(h, null, 'show', '--json');
  assert.equal(run(h, WORKER, 'clear').status, 2);
  assert.equal(run(h, null, 'clear').status, 1);
  ok(h, COORD, 'clear', WORKER);
  ok(h, COORD, 'clear');
  for (const args of [[], ['bogus'], ['claim', '--nope'], ['set', WORKER], ['release', 'x']]) {
    assert.equal(run(h, COORD, ...args).status, 1, args.join(' '));
  }
  assert.equal(fs.existsSync(runLog(h)), false);
  ok(h, COORD, 'release'); // the same home does take a line, so the absence above means something
  assert.equal(traced(h).length, 1);
});

test('turns trace: a run log that cannot be written, or a guard core that fails, changes neither stdout nor the exit code', () => {
  const answers = (h, tool = script) => [[COORD, 'claim'], [WORKER, 'claim'], [COORD, 'release']].map(([caller, command]) => {
    const r = spawnSync(process.execPath, [tool, command], { encoding: 'utf8', env: envFor(h, caller) });
    return [r.status, r.stdout];
  });
  const plain = answers(makeHome());
  assert.deepEqual(plain.map(([status]) => status), [0, 2, 0], 'done and refused');

  const h = makeHome();
  fs.mkdirSync(runLog(h), { recursive: true }); // the log path is a folder
  assert.deepEqual(answers(h), plain);
  assert.match(ok(h, COORD, 'claim').stderr, /^turns: cannot write the run log: /);

  // A copy of the tool, with the guard core given or none at all.
  const copy = (core) => {
    const dir = fs.mkdtempSync(path.join(root, 'copy-'));
    fs.mkdirSync(path.join(dir, 'tools', 'memcheck'), { recursive: true });
    for (const name of ['turns.mjs', 'ramqueue.mjs', 'memcheck.mjs']) {
      fs.copyFileSync(fileURLToPath(new URL(name, import.meta.url)), path.join(dir, 'tools', 'memcheck', name));
    }
    if (core) {
      fs.mkdirSync(path.join(dir, 'hooks', 'lib'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'hooks', 'lib', 'guard-core.mjs'), core);
    }
    return path.join(dir, 'tools', 'memcheck', 'turns.mjs');
  };
  const throwing = copy(`import fs from 'node:fs';
export const guardHome = () => process.env.KAIZEN_GUARD_HOME;
export function logRun() {
  fs.writeFileSync(process.env.KAIZEN_GUARD_HOME + '/asked', '');
  throw new Error('broken writer');
}
`);
  const broken = makeHome();
  assert.deepEqual(answers(broken, throwing), plain);
  assert.equal(fs.existsSync(path.join(broken.home, '.claude', 'kaizen', 'asked')), true, 'the writer was called');

  // With no calling session nothing else loads the guard core, so only the trace misses it.
  const lone = spawnSync(process.execPath, [copy(null), 'release'], { encoding: 'utf8', env: envFor(makeHome(), null) });
  const whole = run(makeHome(), null, 'release');
  assert.deepEqual([lone.status, lone.stdout, lone.stderr], [whole.status, whole.stdout, whole.stderr]);
});

test('turns trace: the line of a done claim lists the entries as they are after it, without the pause it ended', () => {
  const h = makeHome();
  writeTurns(h, { sessions: [entry(COORD, 'pause'), entry(THIRD, 'wait')] });
  ok(h, COORD, 'claim');
  assert.deepEqual(traced(h), [traceRow(COORD, 'claim', 'done', [[THIRD, 'wait']])]);
});

test('turns trace: the line is written after the answer and with the lock given back', () => {
  const dir = fs.mkdtempSync(path.join(root, 'copy-'));
  fs.mkdirSync(path.join(dir, 'tools', 'memcheck'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'hooks', 'lib'), { recursive: true });
  for (const name of ['turns.mjs', 'ramqueue.mjs', 'memcheck.mjs']) {
    fs.copyFileSync(fileURLToPath(new URL(name, import.meta.url)), path.join(dir, 'tools', 'memcheck', name));
  }
  fs.writeFileSync(path.join(dir, 'hooks', 'lib', 'guard-core.mjs'), `import fs from 'node:fs';
export const guardHome = () => process.env.KAIZEN_GUARD_HOME;
export const logRun = () => fs.writeSync(2, 'traced, lock held: ' + fs.existsSync(process.env.KAIZEN_GUARD_HOME + '/ramqueue/queue.lock'));
`);
  const h = makeHome();
  const traceOf = (caller) => spawnSync(process.execPath, [path.join(dir, 'tools', 'memcheck', 'turns.mjs'), 'claim'], { encoding: 'utf8', env: envFor(h, caller) }).stderr;
  assert.equal(traceOf(COORD), 'traced, lock held: false');
  assert.match(traceOf(WORKER), /^turns: refused: .*\ntraced, lock held: false$/);
});
