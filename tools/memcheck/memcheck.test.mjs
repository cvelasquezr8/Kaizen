import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measure, killOrphans, selectOrphans, runMeasure, powershellCommand, parseWindowsSnapshot, validateSnapshot, MEASURE_TIMEOUT_MS } from './memcheck.mjs';

const script = fileURLToPath(new URL('./memcheck.mjs', import.meta.url));
// Dry mode is always on: no test may kill a real process.
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, KAIZEN_MEMCHECK_DRY: '1' } });

test('--need 0 is always OK and prints the summary', () => {
  const r = run('--need', '0');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^OK: [\d.]+ GB free of [\d.]+ GB/);
  assert.match(r.stdout, /top processes by private memory:/);
});

test('an impossible need is LOW with exit 2', () => {
  const r = run('--need', '100000');
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /^LOW: /);
});

test('dry mode lists orphans and never kills with --kill-orphans', () => {
  const r = run('--need', '0', '--kill-orphans');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /^killed /m);
});

test('bad arguments exit 1 with usage', () => {
  for (const args of [['--need', 'abc'], ['--need'], ['--need', '-1'], ['--bogus']]) {
    const r = run(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /usage: node memcheck\.mjs/);
    assert.equal(r.stdout, '');
  }
});

test('measure returns the shape the hook uses', () => {
  const r = measure(0);
  assert.equal(r.ok, true);
  assert.ok(r.freeGb > 0 && r.totalGb >= r.freeGb);
  assert.ok(Array.isArray(r.orphans) && Array.isArray(r.top) && r.top.length > 0);
  assert.deepEqual(Object.keys(r.top[0]).sort(), ['cmd', 'mb', 'name', 'pid']);
  assert.equal(measure(1e6).ok, false);
});

test('only tool processes whose parent died count as orphans', () => {
  const procs = [
    { pid: 10, ppid: 1, name: 'node.exe' },
    { pid: 11, ppid: 99, name: 'node.exe' },
    { pid: 12, ppid: 1, name: 'chrome.exe' },
    { pid: 13, ppid: 1, name: 'npx.cmd' },
    { pid: 14, ppid: 1, name: 'node.exe' },
  ];
  const snapshot = { procs, isOrphan: (p) => p.ppid === 1 };
  assert.deepEqual(selectOrphans(snapshot, 14).map((p) => p.pid), [10, 13]);
});

test('killOrphans does nothing in dry mode', async () => {
  const before = process.env.KAIZEN_MEMCHECK_DRY;
  process.env.KAIZEN_MEMCHECK_DRY = '1';
  try {
    assert.deepEqual(await killOrphans([{ pid: process.pid, name: 'node' }]), []);
  } finally {
    if (before === undefined) delete process.env.KAIZEN_MEMCHECK_DRY;
    else process.env.KAIZEN_MEMCHECK_DRY = before;
  }
});

test('a measurement command that outlives its deadline is a measurement error', () => {
  assert.equal(MEASURE_TIMEOUT_MS, 10000);
  assert.throws(() => runMeasure(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], 300), /^Error: measurement error: .* timed out after 300 ms/);
  assert.throws(() => runMeasure(path.join(os.tmpdir(), 'kaizen-no-such-command'), []), /measurement error: .* failed: /);
});

// On Windows the SystemRoot fallback finds PowerShell whatever PATH holds, and node cannot start with a wrong SystemRoot, so
// the missing-command error is covered there by the runMeasure test above.
test('a missing measurement tool makes the CLI exit 1 with a diagnostic, not a verdict', { skip: process.platform === 'win32' && 'PowerShell is found through SystemRoot' }, (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-empty-path-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k)));
  const r = spawnSync(process.execPath, [script, '--need', '0'], { encoding: 'utf8', env: { ...env, PATH: empty, KAIZEN_MEMCHECK_DRY: '1' } });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /^memcheck failed: measurement error: /);
  assert.equal(r.stdout, '');
});

test('without powershell.exe on PATH, Windows measures through the copy under SystemRoot', { skip: process.platform !== 'win32' && 'Windows only' }, (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-empty-path-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k)));
  assert.ok(env.SystemRoot || env.SYSTEMROOT, 'SystemRoot is set');
  const r = spawnSync(process.execPath, [script, '--need', '0'], { encoding: 'utf8', env: { ...env, PATH: empty, KAIZEN_MEMCHECK_DRY: '1' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^OK: [\d.]+ GB free of [\d.]+ GB/);
});

test('powershellCommand keeps the bare name when it is on PATH, else uses the SystemRoot path, else the bare name', (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-ps-path-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'powershell.exe'), 'x');
  const full = 'Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  assert.equal(powershellCommand({ PATH: bin, SystemRoot: 'Windows' }), 'powershell.exe');
  assert.equal(powershellCommand({ PATH: os.tmpdir(), SystemRoot: 'Windows' }), full);
  assert.equal(powershellCommand({ PATH: os.tmpdir() }), 'powershell.exe');
  assert.equal(powershellCommand({ SystemRoot: 'Windows' }), full);
});

test('implausible snapshots are rejected, plausible ones pass', () => {
  const good = { total: 100, free: 40, procs: [] };
  assert.equal(validateSnapshot(good), good);
  assert.equal(validateSnapshot({ ...good, free: 0 }).free, 0);
  assert.equal(validateSnapshot({ ...good, free: 100 }).free, 100);
  const bad = [
    [{ ...good, total: NaN }, /total memory/],
    [{ ...good, total: 0 }, /total memory/],
    [{ ...good, total: Infinity }, /total memory/],
    [{ ...good, free: NaN }, /free memory/],
    [{ ...good, free: -1 }, /free memory/],
    [{ ...good, free: 101 }, /free memory/],
    [{ ...good, procs: null }, /process list/],
    [{ ...good, procs: {} }, /process list/],
  ];
  for (const [s, re] of bad) assert.throws(() => validateSnapshot(s), (e) => /^measurement error: invalid snapshot/.test(e.message) && re.test(e.message));
});

test('the PowerShell output is parsed into a snapshot, and garbage into a measurement error', () => {
  const raw = JSON.stringify({ limit: 1000, free: 400, procs: [{ ProcessId: 5, ParentProcessId: 1, Name: 'node.exe', CommandLine: 'node@x', PrivatePageCount: 2048 }] })
    .replace('@', String.fromCharCode(1)); // a raw control character, as Windows PowerShell 5.1 emits it
  const s = parseWindowsSnapshot(raw);
  assert.deepEqual([s.total, s.free, s.procs.length], [1000, 400, 1]);
  assert.equal(s.procs[0].cmd, 'node x');
  assert.equal(s.isOrphan(s.procs[0]), true);
  assert.doesNotThrow(() => validateSnapshot(s));
  assert.throws(() => parseWindowsSnapshot('not json'), /measurement error: unreadable PowerShell output/);
  for (const bad of ['null', '{}', '{"limit":"x","free":1,"procs":[]}', '{"limit":10,"free":1}']) {
    assert.throws(() => validateSnapshot(parseWindowsSnapshot(bad)), /measurement error: invalid snapshot/, bad);
  }
});

test('a spent budget stops measuring before any command runs', () => {
  const spent = Date.now() - 1;
  assert.throws(() => runMeasure(path.join(os.tmpdir(), 'kaizen-no-such-command'), [], 10000, spent), /measurement error: out of time before running/);
  assert.throws(() => measure(0, spent), /measurement error: out of time before running/);
  // A budget with time left still lets the command run (and fail here for its own reason).
  assert.throws(() => runMeasure(path.join(os.tmpdir(), 'kaizen-no-such-command'), [], 10000, Date.now() + 60000), /failed: /);
});

test('killOrphans stops when the budget is spent, before touching any process', async (t) => {
  // The only process offered is a child of this test, so a bug here can hurt nothing else.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  const before = process.env.KAIZEN_MEMCHECK_DRY;
  delete process.env.KAIZEN_MEMCHECK_DRY;
  try {
    assert.deepEqual(await killOrphans([{ pid: child.pid, name: 'node' }], Date.now() - 1), []);
  } finally {
    if (before !== undefined) process.env.KAIZEN_MEMCHECK_DRY = before;
  }
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'the process is still alive');
});
