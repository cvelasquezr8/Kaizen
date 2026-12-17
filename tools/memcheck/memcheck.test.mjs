import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measure, takeSnapshot, selectOrphans, selectKillable, killListed, taskkillArgs, recordListing, readListing, listingFile, runMeasure, powershellCommand, parseWindowsSnapshot, parseMacPs, validateSnapshot, MEASURE_TIMEOUT_MS } from './memcheck.mjs';
import * as mem from './memcheck.mjs';

const script = fileURLToPath(new URL('./memcheck.mjs', import.meta.url));
// Every listing is saved under the guard home: point it at a temp folder, never the real profile.
const guardHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memcheck-guard-'));
after(() => fs.rmSync(guardHome, { recursive: true, force: true }));
// Dry mode is always on: no test may kill a real process.
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, KAIZEN_MEMCHECK_DRY: '1', KAIZEN_GUARD_HOME: guardHome } });

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempHome = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memcheck-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
// The real CLI with a private guard home and dry mode off: only for tests whose targets are processes the test spawned and holds.
const runReal = (home, ...args) => {
  const env = { ...process.env, KAIZEN_GUARD_HOME: home };
  delete env.KAIZEN_MEMCHECK_DRY;
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
};
// A node process whose parent already exited: a real orphan candidate, held by PID and removed when the test ends.
function spawnOrphan(t, marker) {
  const inner = `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', '${marker}'], { detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid);`;
  const r = spawnSync(process.execPath, ['-e', inner], { encoding: 'utf8' });
  const pid = Number(r.stdout.trim());
  assert.ok(pid > 0, r.stderr);
  t.after(() => { try { process.kill(pid); } catch { /* already gone */ } });
  return pid;
}
const listed = (pid) => readListing()?.orphans.find((o) => o.pid === pid);
// On Linux a detached orphan can be re-parented to a subreaper (a user systemd, a WSL session init) instead of pid 1; memcheck
// lists only pid-1 orphans, so the test cannot see that one. The parent pid when it is not 1, else null (always null elsewhere).
const subreaperOf = (pid) => {
  if (process.platform !== 'linux') return null;
  const parent = Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
  return parent === 1 || !parent ? null : parent;
};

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

test('bad arguments exit 1 with usage', () => {
  for (const args of [['--need', 'abc'], ['--need'], ['--need', '-1'], ['--bogus'], ['--kill-orphans'], ['--kill'], ['--kill', 'abc'], ['--kill', '1,,2'], ['--kill', '0'], ['--kill', '-5']]) {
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
  assert.deepEqual(Object.keys(r.top[0]).sort(), ['mb', 'name', 'pid']);
  for (const o of r.orphans) assert.deepEqual(Object.keys(o).sort(), ['mb', 'name', 'pid', 'start']);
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
  const r = spawnSync(process.execPath, [script, '--need', '0'], { encoding: 'utf8', env: { ...env, PATH: empty, KAIZEN_MEMCHECK_DRY: '1', KAIZEN_GUARD_HOME: guardHome } });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /^memcheck failed: measurement error: /);
  assert.equal(r.stdout, '');
});

test('without powershell.exe on PATH, Windows measures through the copy under SystemRoot', { skip: process.platform !== 'win32' && 'Windows only' }, (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-empty-path-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k)));
  assert.ok(env.SystemRoot || env.SYSTEMROOT, 'SystemRoot is set');
  const r = spawnSync(process.execPath, [script, '--need', '0'], { encoding: 'utf8', env: { ...env, PATH: empty, KAIZEN_MEMCHECK_DRY: '1', KAIZEN_GUARD_HOME: guardHome } });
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
  const raw = JSON.stringify({ limit: 1000, free: 400, procs: [{ ProcessId: 5, ParentProcessId: 1, Name: 'node@exe', CommandLine: 'node secret-flag', PrivatePageCount: 2048, Start: '639000000000000001' }] })
    .replace('@', String.fromCharCode(1)); // a raw control character, as Windows PowerShell 5.1 emits it
  const s = parseWindowsSnapshot(raw);
  assert.deepEqual([s.total, s.free, s.procs.length], [1000, 400, 1]);
  assert.equal(s.procs[0].name, 'node exe');
  assert.equal(s.procs[0].start, '639000000000000001');
  assert.deepEqual(Object.keys(s.procs[0]).sort(), ['bytes', 'name', 'pid', 'ppid', 'start']); // no command line is kept
  assert.equal(s.isOrphan(s.procs[0]), true);
  assert.doesNotThrow(() => validateSnapshot(s));
  assert.throws(() => parseWindowsSnapshot('not json'), /measurement error: unreadable PowerShell output/);
  for (const bad of ['null', '{}', '{"limit":"x","free":1,"procs":[]}', '{"limit":10,"free":1}']) {
    assert.throws(() => validateSnapshot(parseWindowsSnapshot(bad)), /measurement error: invalid snapshot/, bad);
  }
});

test('the macOS process list keeps pid, parent, memory, start time and the program name, never the command line', () => {
  const out = [
    '  101     1  20480 Mon Dec  8 10:00:00 2026 /usr/local/bin/node /work/app.js --token=abc',
    '  102   101   1024 Tue Dec  9 01:02:03 2026 npm run test',
    'garbage line',
  ].join('\n');
  assert.deepEqual(parseMacPs(out), [
    { pid: 101, ppid: 1, name: 'node', start: 'Mon Dec  8 10:00:00 2026', bytes: 20480 * 1024 },
    { pid: 102, ppid: 101, name: 'npm', start: 'Tue Dec  9 01:02:03 2026', bytes: 1024 * 1024 },
  ]);
});

const MEMINFO = [
  'MemTotal:       16384000 kB',
  'MemFree:          512000 kB',
  'MemAvailable:    8192000 kB',
  'Buffers:          204800 kB',
  'Cached:          4096000 kB',
].join('\n');

test('/proc/meminfo is read as total = MemTotal and free = MemAvailable, in bytes', () => {
  const s = mem.parseLinuxMeminfo(MEMINFO);
  assert.equal(s.total, 16384000 * 1024);
  assert.equal(s.free, 8192000 * 1024);
  assert.doesNotThrow(() => validateSnapshot({ ...s, procs: [] }));
});

test('a /proc/meminfo without MemAvailable or MemTotal is a measurement error, never a guessed reading', () => {
  const noAvailable = MEMINFO.split('\n').filter((l) => !l.startsWith('MemAvailable')).join('\n');
  const noTotal = MEMINFO.split('\n').filter((l) => !l.startsWith('MemTotal')).join('\n');
  for (const text of [noAvailable, noTotal, '', 'MemTotal: lots kB\nMemAvailable: some kB']) {
    assert.throws(() => validateSnapshot({ ...mem.parseLinuxMeminfo(text), procs: [] }), /measurement error/, text);
  }
});

test('on Linux only a process whose parent is pid 1 is an orphan: a live parent or a subreaper parent is not', () => {
  const procs = [
    { pid: 1, ppid: 0, name: 'init' },
    { pid: 500, ppid: 1, name: 'systemd' },
    { pid: 10, ppid: 1, name: 'node' },
    { pid: 11, ppid: 500, name: 'node' },
    { pid: 12, ppid: 4242, name: 'node' },
  ];
  assert.deepEqual(procs.filter(mem.isLinuxOrphan).map((p) => p.pid), [500, 10]);
  assert.equal(mem.isLinuxOrphan({ pid: 11, ppid: 500 }), false);
  assert.equal(mem.isLinuxOrphan({ pid: 12, ppid: 4242 }), false);
});

test('a spent budget stops measuring before any command runs', () => {
  const spent = Date.now() - 1;
  assert.throws(() => runMeasure(path.join(os.tmpdir(), 'kaizen-no-such-command'), [], 10000, spent), /measurement error: out of time before running/);
  assert.throws(() => measure(0, spent), /measurement error: out of time before running/);
  // A budget with time left still lets the command run (and fail here for its own reason).
  assert.throws(() => runMeasure(path.join(os.tmpdir(), 'kaizen-no-such-command'), [], 10000, Date.now() + 60000), /failed: /);
});

// Fake process table: 50 is a dead-parent node, 60 has a live parent, 70 is a dead-parent browser.
const fakeSnapshot = (procs) => {
  const alive = new Set(procs.map((p) => p.pid));
  return { procs, isOrphan: (p) => !alive.has(p.ppid) };
};
const table = () => fakeSnapshot([
  { pid: 1, ppid: 0, name: 'init', start: 's0' },
  { pid: 50, ppid: 999, name: 'node.exe', start: 's50', bytes: 0 },
  { pid: 60, ppid: 1, name: 'node.exe', start: 's60', bytes: 0 },
  { pid: 70, ppid: 999, name: 'chrome.exe', start: 's70', bytes: 0 },
]);
const entry = (pid, name, start) => ({ pid, name, mb: 1, start });

test('a listed orphan that is still an orphan with the same name and start time is killable', () => {
  const r = selectKillable({ orphans: [entry(50, 'node.exe', 's50')] }, [50], table());
  assert.deepEqual(r.killable.map((p) => p.pid), [50]);
  assert.deepEqual(r.skipped, []);
});

test('the same PID with a new start time (PID reuse) is not killed', () => {
  const r = selectKillable({ orphans: [entry(50, 'node.exe', 'old-start')] }, [50], table());
  assert.deepEqual(r.killable, []);
  assert.match(r.skipped[0].reason, /start time changed/);
});

test('a process whose parent is alive is not killed', () => {
  const r = selectKillable({ orphans: [entry(60, 'node.exe', 's60')] }, [60], table());
  assert.deepEqual(r.killable, []);
  assert.match(r.skipped[0].reason, /parent is alive/);
});

test('a changed name, an unknown start time, an unlisted PID, a gone PID, a non-tool name and this process are not killed', () => {
  const cases = [
    [{ orphans: [entry(50, 'jest.exe', 's50')] }, 50, /name changed/],
    [{ orphans: [entry(50, 'node.exe', '')] }, 50, /start time unknown/],
    [{ orphans: [entry(51, 'node.exe', 's50')] }, 50, /not in the last listing/],
    [{ orphans: [entry(80, 'node.exe', 's80')] }, 80, /no longer running/],
    [{ orphans: [entry(70, 'chrome.exe', 's70')] }, 70, /not a node, jest, tsc, npm or npx process/],
    [{ orphans: [entry(50, 'node.exe', 's50')] }, process.pid, /not in the last listing|this process/],
    [null, 50, /no listing/],
  ];
  for (const [listing, pid, re] of cases) {
    const r = selectKillable(listing, [pid], table(), 12345);
    assert.deepEqual(r.killable, [], String(re));
    assert.match(r.skipped[0].reason, re);
  }
  const self = selectKillable({ orphans: [entry(50, 'node.exe', 's50')] }, [50], table(), 50);
  assert.match(self.skipped[0].reason, /this process/);
});

test('killListed kills only the revalidated PIDs, one by one, and reports the rest', async () => {
  const killed = [];
  const listing = { orphans: [entry(50, 'node.exe', 's50'), entry(60, 'node.exe', 's60')] };
  const r = await killListed([50, 60, 61], { listing, snapshot: table(), kill: (pid) => killed.push(pid) });
  assert.deepEqual(killed, [50]);
  assert.deepEqual(r.killed.map((p) => p.pid), [50]);
  assert.deepEqual(r.skipped.map((s) => s.pid), [60, 61]);
});

test('killListed re-reads each PID right before killing it and skips one whose identity changed meanwhile', async () => {
  // The process table changes while the first kill runs: PID 51 is reused by a new process (new start time).
  let procs = [
    { pid: 50, ppid: 999, name: 'node.exe', start: 's50', bytes: 0 },
    { pid: 51, ppid: 999, name: 'node.exe', start: 's51', bytes: 0 },
  ];
  const snapshot = { get procs() { return procs; }, isOrphan: (p) => p.ppid === 999 };
  const killed = [];
  const kill = (pid) => {
    killed.push(pid);
    procs = procs.map((p) => (p.pid === 51 ? { ...p, start: 'reused' } : p));
  };
  const listing = { orphans: [entry(50, 'node.exe', 's50'), entry(51, 'node.exe', 's51')] };
  const r = await killListed([50, 51], { listing, snapshot, kill });
  assert.deepEqual(killed, [50]);
  assert.deepEqual(r.killed.map((p) => p.pid), [50]);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].pid, 51);
  assert.match(r.skipped[0].reason, /start time changed/);
});

test('killListed in dry mode kills nothing and says what it would kill', async () => {
  const before = process.env.KAIZEN_MEMCHECK_DRY;
  process.env.KAIZEN_MEMCHECK_DRY = '1';
  try {
    const killed = [];
    const r = await killListed([50], { listing: { orphans: [entry(50, 'node.exe', 's50')] }, snapshot: table(), kill: (pid) => killed.push(pid) });
    assert.deepEqual(killed, []);
    assert.deepEqual(r.wouldKill.map((p) => p.pid), [50]);
  } finally {
    if (before === undefined) delete process.env.KAIZEN_MEMCHECK_DRY;
    else process.env.KAIZEN_MEMCHECK_DRY = before;
  }
});

test('killListed stops when the budget is spent, before touching any process', async () => {
  const killed = [];
  const r = await killListed([50], { listing: { orphans: [entry(50, 'node.exe', 's50')] }, snapshot: table(), kill: (pid) => killed.push(pid), deadline: Date.now() - 1 });
  assert.deepEqual(killed, []);
  assert.deepEqual(r.killed, []);
});

test('the Windows kill is a single-process taskkill: no /T (tree) and no image name', () => {
  assert.deepEqual(taskkillArgs(123), ['/F', '/PID', '123']);
  const source = fs.readFileSync(script, 'utf8');
  assert.doesNotMatch(source, /['"]\/T['"]/);
  assert.doesNotMatch(source, /\/IM\b/);
});

test('the listing is written atomically per listing, replaced by the next one, and holds no command line', (t) => {
  const home = tempHome(t);
  const before = process.env.KAIZEN_GUARD_HOME;
  process.env.KAIZEN_GUARD_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.KAIZEN_GUARD_HOME; else process.env.KAIZEN_GUARD_HOME = before; });
  assert.equal(readListing(), null);
  recordListing([entry(50, 'node.exe', 's50'), { ...entry(51, 'npm.cmd', 's51'), cmd: 'npm secret' }]);
  assert.equal(listingFile(), path.join(home, 'state', 'memcheck-listing.json'));
  assert.deepEqual(readListing().orphans, [entry(50, 'node.exe', 's50'), entry(51, 'npm.cmd', 's51')]);
  assert.doesNotMatch(fs.readFileSync(listingFile(), 'utf8'), /secret/);
  recordListing([]);
  assert.deepEqual(readListing().orphans, []);
  assert.deepEqual(fs.readdirSync(path.join(home, 'state')), ['memcheck-listing.json']);
});

test('real orphan: listed without its command line, a stale start time refuses the kill, the matching one kills only it', async (t) => {
  const home = tempHome(t);
  const marker = 'kaizen-cmdline-marker-9f3a';
  const pid = spawnOrphan(t, marker);
  const bystander = spawnOrphan(t, marker + '-other');
  const parent = subreaperOf(pid);
  if (parent !== null) return t.skip(`this system re-parents orphans to a subreaper (pid ${parent}); memcheck lists only pid-1 orphans`);

  const listing = runReal(home, '--need', '0');
  assert.equal(listing.status, 0, listing.stderr);
  assert.match(listing.stdout, new RegExp(`^  ${pid} node(\\.exe)? +\\d+ MB`, 'm'));
  assert.doesNotMatch(listing.stdout, new RegExp(marker));
  const file = path.join(home, 'state', 'memcheck-listing.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const mine = saved.orphans.find((o) => o.pid === pid);
  assert.ok(mine && mine.start, 'the orphan is listed with a start time');

  // Same PID, different start time: a recycled PID. Nothing is killed.
  fs.writeFileSync(file, JSON.stringify({ ...saved, orphans: saved.orphans.map((o) => (o.pid === pid ? { ...o, start: 'recycled' } : o)) }));
  const refused = runReal(home, '--kill', String(pid));
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, new RegExp(`skipped ${pid}: start time changed`));
  assert.ok(isAlive(pid));

  fs.writeFileSync(file, JSON.stringify(saved));
  const done = runReal(home, '--kill', String(pid));
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, new RegExp(`killed ${pid} node`));
  assert.doesNotMatch(done.stdout, new RegExp(marker));
  for (let i = 0; i < 50 && isAlive(pid); i++) await sleep(100);
  assert.equal(isAlive(pid), false, 'the listed orphan is gone');
  assert.equal(isAlive(bystander), true, 'an orphan that was not named is untouched');
});

test('real process with a live parent is never killed, even when it is listed with its real start time', (t) => {
  const home = tempHome(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  const before = process.env.KAIZEN_GUARD_HOME;
  process.env.KAIZEN_GUARD_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.KAIZEN_GUARD_HOME; else process.env.KAIZEN_GUARD_HOME = before; });
  const mine = takeSnapshot().procs.find((p) => p.pid === child.pid);
  assert.ok(mine && mine.start, 'the child has a start time');
  recordListing([{ pid: child.pid, name: mine.name, mb: 1, start: mine.start }]);
  const r = runReal(home, '--kill', String(child.pid));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, new RegExp(`skipped ${child.pid}: parent is alive`));
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'the process is still alive');
});

test('--kill with no listing refuses and kills nothing', (t) => {
  const home = tempHome(t);
  const r = runReal(home, '--kill', '4242');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /skipped 4242: no listing/);
});
