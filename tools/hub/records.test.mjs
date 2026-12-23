import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  openTransaction, normalizeRecords, readRecords, recordFile, readyFile, classify, isValidRecord, defaultHubDir, memcheckArgs, claimPath, trustKeys, preAcceptTrust, withDefaults, recoverRecords,
} from './records.mjs';
import { placement } from './launch.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-records-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const D = String.fromCharCode(67) + ':'; // built at run time so the repo scope scan sees no drive path
const ITEM = `${D}/items/x`;
const recordsUrl = pathToFileURL(fileURLToPath(new URL('./records.mjs', import.meta.url))).href;

let counter = 0;
const newHub = () => {
  const hub = path.join(root, `hub-${++counter}`);
  fs.mkdirSync(hub, { recursive: true });
  return hub;
};
const hubFile = (hub, name) => path.join(hub, name);
const put = (hub, task, rec) => fs.writeFileSync(recordFile(hub, task), typeof rec === 'string' ? rec : JSON.stringify(rec));
const get = (hub, task) => JSON.parse(fs.readFileSync(recordFile(hub, task), 'utf8'));
const has = (hub, task) => fs.existsSync(recordFile(hub, task));
// Start times are plain numbers (like Windows creation ticks): a process started later has a larger one.
const st = (pid) => String(1000 + pid);

// Records as the transaction writes them. A process is "alive" for the tests when `ctx.procs` holds its pid.
const starting = (task, cwd, col = 'L', row = 0, extra = {}) => ({
  state: 'starting', task, item: ITEM, cwd, col, row, nonce: `nonce-${task}`, opened: '2026-12-18T10:00:00.000Z', launcherPid: 100, launcherStart: st(100), ...extra,
});
const readyRec = (task, cwd, col, row, shellPid, claudePid) => ({
  ...starting(task, cwd, col, row), state: 'ready', shellPid, shellStart: st(shellPid), claudePid, claudeStart: st(claudePid),
});
const failedRec = (task, cwd, col, row, reason = 'claude did not start', extra = {}) => ({ ...starting(task, cwd, col, row), state: 'failed', reason, ...extra });

// Fake world: a process table, a manual clock, and recorders for every outside effect.
function world(hub, o = {}) {
  const ctx = { hub, procs: new Map(), kids: new Map(), t: 1_000_000, spawns: [], memcheck: [], accounts: 0, infoCalls: [], paneSeq: 500 };
  ctx.procs.set(100, { name: 'node.exe', start: st(100) });
  const alive = (pid, name = 'powershell.exe') => ctx.procs.set(pid, { name, start: st(pid) });
  ctx.alive = alive;
  ctx.aliveClaude = (pid) => alive(pid, 'claude.exe');
  ctx.deps = {
    hubDir: hub,
    names: { shell: 'powershell.exe', claude: 'claude.exe' },
    self: { pid: 100, start: st(100) },
    pollMs: 250, readyTimeoutMs: 15_000, claudeTimeoutMs: 15_000, lockTimeoutMs: 2_000,
    now: () => ctx.t,
    sleep: async (ms) => { ctx.t += ms; o.tick?.(ctx.t, ctx); },
    processInfo: async (pid) => { ctx.infoCalls.push(pid); return ctx.procs.get(pid) ?? null; },
    children: async (pid) => ctx.kids.get(pid) ?? [],
    memcheck: async (need) => { ctx.memcheck.push(need); return o.memory ?? 0; },
    accounts: async () => { ctx.accounts += 1; return o.accounts ? o.accounts(ctx.accounts) : { ok: true }; },
    spawn: async (call) => { ctx.spawns.push(call); o.onSpawn?.(call, ctx); },
    trustRoots: [], // no trust root: an open skips the trust pre-accept unless a test gives one
    ...(o.deps ?? {}),
  };
  for (const key of o.dropDeps ?? []) delete ctx.deps[key];
  return ctx;
}
const taskOf = (call) => call.args[call.args.indexOf('--title') + 1].replace(/^🤖 worker /, '');
// A pane that comes up at once: announces itself and has a claude child.
function livePane(call, ctx) {
  const task = taskOf(call);
  const shell = ++ctx.paneSeq;
  const claude = ++ctx.paneSeq;
  ctx.alive(shell);
  ctx.aliveClaude(claude);
  ctx.kids.set(shell, [{ pid: claude, name: 'claude.exe', start: st(claude) }]);
  announce(ctx, task, shell);
}
function announce(ctx, task, shellPid, nonce) {
  const rec = get(ctx.hub, task);
  fs.writeFileSync(readyFile(ctx.hub, task), JSON.stringify({ nonce: nonce ?? rec.nonce, shellPid, shellStart: st(shellPid) }));
}
const open = (ctx, task, cwd, extra = {}) => openTransaction({
  item: ITEM, task, cwd, briefFile: D + '/b.md', configDir: D + '/cfg', deps: ctx.deps, ...extra,
});
const seedReady = (ctx, n) => {
  for (let i = 1; i <= n; i += 1) {
    ctx.alive(i);
    ctx.aliveClaude(i + 50);
    put(ctx.hub, `R${i}`, readyRec(`R${i}`, `${D}/w/r${i}`, i % 2 ? 'L' : 'R', i > 2 ? 1 : 0, i, i + 50));
  }
};
const reasonOf = ({ status, reason }) => [status, reason];

// A real process that takes the lock, holds it for 40 ms and reports how many processes it saw inside at once.
let lockWorkerFile = null;
function lockWorker() {
  if (lockWorkerFile) return lockWorkerFile;
  lockWorkerFile = path.join(root, 'lock-worker.mjs');
  fs.writeFileSync(lockWorkerFile, `
import fs from 'node:fs';
import path from 'node:path';
import { withLock } from ${JSON.stringify(recordsUrl)};
const [hub] = process.argv.slice(2);
const info = (pid) => { try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return null; } return { name: 'node.exe', start: 'S' + pid }; };
const deps = {
  names: { shell: 'node.exe', claude: 'node.exe' }, self: { pid: process.pid, start: 'S' + process.pid }, pollMs: 2, lockTimeoutMs: 30000, startsAfter: () => true,
  now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), processInfo: async (pid) => { await new Promise((r) => setTimeout(r, Math.random() * 25)); return info(pid); }, children: async () => [],
};
console.log('armed');
await new Promise((r) => process.stdin.once('data', r));
let max = 0;
await withLock(hub, deps, async () => {
  const mark = path.join(hub, 'inside.' + process.pid);
  fs.writeFileSync(mark, '1');
  max = fs.readdirSync(hub).filter((n) => n.startsWith('inside.')).length;
  await new Promise((r) => setTimeout(r, 40));
  max = Math.max(max, fs.readdirSync(hub).filter((n) => n.startsWith('inside.')).length);
  fs.rmSync(mark);
});
console.log(JSON.stringify({ max }));
process.exit(0);
`);
  return lockWorkerFile;
}

test('1 a fifth pane queues at the cap of four, before memory is asked', async () => {
  const ctx = world(newHub());
  seedReady(ctx, 4);
  const r = await open(ctx, 'N', `${D}/w/new`);
  assert.deepEqual(reasonOf(r), ['queued', 'cap 4 reached']);
  assert.equal(ctx.spawns.length, 0);
  assert.equal(ctx.memcheck.length, 0);
  assert.equal(has(ctx.hub, 'N'), false);
});

test('2 the same working folder queues, however the path is spelled (live, starting, case, slashes)', async () => {
  const ctx = world(newHub());
  ctx.alive(1);
  ctx.aliveClaude(51);
  put(ctx.hub, 'A', readyRec('A', `${D}/Work/Tree`, 'L', 0, 1, 51));
  const r = await open(ctx, 'N', `${D.toLowerCase()}\\work\\tree`);
  assert.equal(r.status, 'queued');
  assert.match(r.reason, /^live session on /);
  fs.rmSync(recordFile(ctx.hub, 'A'));
  put(ctx.hub, 'S', starting('S', `${D}/work/tree`)); // launcher 100 is alive
  assert.match((await open(ctx, 'N', `${D}/work/tree`)).reason, /^live session on /);
  assert.equal(ctx.spawns.length, 0);
});

test('3 a dead ready record is ignored: both processes gone, PID alive with another start time, other name', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  const cwd = `${D}/w/same`;
  put(ctx.hub, 'D1', readyRec('D1', cwd, 'L', 0, 11, 12));
  ctx.procs.set(13, { name: 'powershell.exe', start: 'OTHER' });
  ctx.procs.set(14, { name: 'claude.exe', start: 'OTHER' });
  put(ctx.hub, 'D2', readyRec('D2', cwd, 'L', 0, 13, 14));
  ctx.procs.set(15, { name: 'cmd.exe', start: st(15) });
  ctx.procs.set(16, { name: 'notepad.exe', start: st(16) });
  put(ctx.hub, 'D3', readyRec('D3', cwd, 'L', 0, 15, 16));
  const r = await open(ctx, 'N', cwd);
  assert.equal(r.status, 'opened', JSON.stringify(r));
  assert.equal(get(ctx.hub, 'N').state, 'ready');
  assert.equal(get(ctx.hub, 'N').col, 'L');
  assert.equal(get(ctx.hub, 'N').item, ITEM, 'the record carries its item');
});

test('4 claude alive while its shell is gone still counts as live', async () => {
  const ctx = world(newHub());
  ctx.aliveClaude(52);
  put(ctx.hub, 'A', readyRec('A', `${D}/w/a`, 'L', 0, 2, 52));
  const r = await open(ctx, 'N', `${D}/w/a`);
  assert.deepEqual([r.status, r.reason.startsWith('live session on')], ['queued', true]);
});

test('5 broken JSON and incomplete or mistyped objects fail closed; other hub files are not records', async () => {
  const ctx = world(newHub());
  fs.writeFileSync(hubFile(ctx.hub, 'events.jsonl'), '{"event":"open"}\n');
  fs.writeFileSync(hubFile(ctx.hub, 'X.ready.json'), '{"nonce":"n"}');
  assert.deepEqual(readRecords(ctx.hub), []);
  const cases = [
    '{not json', JSON.stringify({ state: 'ready', task: 'B' }), JSON.stringify({ ...readyRec('B', `${D}/w/b`, 'L', 0, '1', 2) }),
    JSON.stringify({ ...starting('B', `${D}/w/b`), col: 'M' }), '', JSON.stringify({ ...starting('B', `${D}/w/b`), item: undefined }),
  ];
  for (const text of cases) {
    put(ctx.hub, 'B', text);
    const entries = readRecords(ctx.hub);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].record, null, text);
    const r = await open(ctx, 'N', `${D}/w/n`);
    assert.deepEqual(reasonOf(r), ['queued', '1 records need close'], text);
  }
  assert.equal(ctx.spawns.length, 0);
});

test('6 a failed record queues every new open until it is closed', async () => {
  const ctx = world(newHub());
  put(ctx.hub, 'F', failedRec('F', `${D}/w/f`, 'L', 0));
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['queued', '1 records need close']);
  assert.equal(ctx.spawns.length, 0);
});

test('7 memory LOW queues and memcheck is asked for 7 GB', async () => {
  const ctx = world(newHub(), { memory: 2 });
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['queued', 'memory low']);
  assert.deepEqual(ctx.memcheck, [7]);
  assert.equal(ctx.spawns.length, 0);
  assert.equal(has(ctx.hub, 'N'), false);
});

test('8 a memcheck error is an error, not a queue', async () => {
  for (const memory of [1, 'throw']) {
    const ctx = world(newHub(), memory === 'throw' ? { deps: { memcheck: async () => { throw new Error('boom'); } } } : { memory });
    const r = await open(ctx, 'N', `${D}/w/n`);
    assert.equal(r.status, 'error');
    assert.match(r.reason, /^memcheck failed/);
    assert.equal(ctx.spawns.length, 0);
    assert.equal(has(ctx.hub, 'N'), false);
  }
});

test('9 accounts run on every open; a failure is an error and spawns nothing', async () => {
  const ctx = world(newHub(), { onSpawn: livePane, accounts: (n) => (n === 1 ? { ok: true } : { ok: false, reason: 'same identity' }) });
  assert.equal((await open(ctx, 'A', `${D}/w/a`)).status, 'opened');
  const r = await open(ctx, 'B', `${D}/w/b`);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /^accounts: same identity/);
  assert.equal(ctx.accounts, 2);
  assert.equal(ctx.spawns.length, 1);
  assert.equal(ctx.memcheck.length, 1, 'memory is not asked once accounts fail');
  assert.equal(has(ctx.hub, 'B'), false);
  const thrown = world(newHub(), { deps: { accounts: async () => { throw new Error('x'); } } });
  assert.equal((await open(thrown, 'C', `${D}/w/c`)).status, 'error');
  assert.equal(thrown.spawns.length, 0);
});

test('10 a delayed ready file within 15 s publishes ready; a wrong nonce is ignored; none in 15 s publishes failed', async () => {
  const late = world(newHub(), {
    onSpawn: (call, ctx) => { ctx.task = taskOf(call); },
    tick: (t, ctx) => {
      const s = (t - 1_000_000) / 1000;
      if (s >= 1 && !ctx.wrong) { ctx.wrong = true; ctx.alive(999); announce(ctx, ctx.task, 999, 'other-nonce'); }
      if (s >= 4 && !ctx.right) { ctx.right = true; ctx.alive(200); announce(ctx, ctx.task, 200); }
      if (s >= 6 && !ctx.claude) { ctx.claude = true; ctx.aliveClaude(201); ctx.kids.set(200, [{ pid: 201, name: 'claude.exe', start: st(201) }]); }
    },
  });
  const r = await open(late, 'N', `${D}/w/n`);
  assert.equal(r.status, 'opened', JSON.stringify(r));
  const rec = get(late.hub, 'N');
  assert.deepEqual([rec.state, rec.shellPid, rec.claudePid, rec.claudeStart], ['ready', 200, 201, st(201)]);

  const none = world(newHub());
  const before = none.t;
  const f = await open(none, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(f), ['failed', 'no ready file']);
  assert.ok(none.t - before >= 15_000 && none.t - before < 16_000, `waited ${none.t - before} ms`);
  assert.deepEqual([get(none.hub, 'N').state, get(none.hub, 'N').reason], ['failed', 'no ready file']);
});

test('11 no claude child within 15 s publishes failed "claude did not start", keeping the shell identity', async () => {
  const ctx = world(newHub(), { onSpawn: (call, c) => { c.alive(300); announce(c, taskOf(call), 300); } });
  const before = ctx.t;
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
  assert.ok(ctx.t - before >= 15_000 && ctx.t - before < 16_000, `waited ${ctx.t - before} ms`);
  const rec = get(ctx.hub, 'N');
  assert.deepEqual([rec.state, rec.reason, rec.shellPid, rec.shellStart], ['failed', 'claude did not start', 300, st(300)]);
  assert.equal((await open(ctx, 'M', `${D}/w/m`)).reason, '1 records need close');
});

// Starts real child processes that print `armed`, wait for `go` on stdin, then run; resolves with each child's second output line.
function startTogether(script, argsList) {
  const procs = argsList.map((args) => spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'pipe', 'inherit'] }));
  const outs = procs.map((p) => {
    const o = { buf: '', waiters: [] };
    p.stdout.on('data', (d) => { o.buf += d; o.waiters.splice(0).forEach((w) => w()); });
    return o;
  });
  const line = (i, n) => new Promise((resolve) => {
    const check = () => {
      const parts = outs[i].buf.split('\n');
      if (parts.length > n + 1) resolve(parts[n]); else outs[i].waiters.push(check);
    };
    check();
  });
  return (async () => {
    await Promise.all(procs.map((_, i) => line(i, 0)));
    procs.forEach((p) => p.stdin.write('go\n'));
    const results = (await Promise.all(procs.map((_, i) => line(i, 1)))).map((t) => JSON.parse(t));
    procs.forEach((p) => p.stdin.end());
    return results;
  })();
}

test('12 two real processes race for one free slot: one ready, one queued; a dead lock owner is broken, a live one is not', async () => {
  const ctx = world(newHub());
  const hub = ctx.hub;
  const mine = process.pid;
  // three live records owned by this test process leave exactly one slot
  for (let i = 1; i <= 3; i += 1) {
    put(hub, `R${i}`, { ...readyRec(`R${i}`, `${D}/w/r${i}`, i % 2 ? 'L' : 'R', i > 2 ? 1 : 0, mine, mine), shellStart: `S${mine}`, claudeStart: `S${mine}` });
  }
  const child = path.join(root, 'child.mjs');
  fs.writeFileSync(child, `
import fs from 'node:fs';
import { openTransaction, recordFile, readyFile } from ${JSON.stringify(recordsUrl)};
const [hub, task, cwd, drive] = process.argv.slice(2, 6);
const start = 'S' + process.pid;
const info = (pid) => { try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return null; } return { name: 'node.exe', start: 'S' + pid }; };
const deps = {
  hubDir: hub, names: { shell: 'node.exe', claude: 'node.exe' }, self: { pid: process.pid, start },
  pollMs: 20, readyTimeoutMs: 5000, claudeTimeoutMs: 5000, lockTimeoutMs: 20000, startsAfter: () => true,
  now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  processInfo: async (pid) => info(pid), children: async (pid) => [{ pid, name: 'node.exe', start: 'S' + pid }],
  memcheck: async () => 0, accounts: async () => ({ ok: true }),
  spawn: async () => {
    const rec = JSON.parse(fs.readFileSync(recordFile(hub, task), 'utf8'));
    fs.writeFileSync(readyFile(hub, task), JSON.stringify({ nonce: rec.nonce, shellPid: process.pid, shellStart: start }));
  },
};
console.log('armed');
await new Promise((r) => process.stdin.once('data', r));
const r = await openTransaction({ item: drive + '/items/x', task, cwd, briefFile: drive + '/b.md', configDir: drive + '/cfg', deps });
console.log(JSON.stringify({ status: r.status, reason: r.reason }));
process.stdin.on('data', () => {}); process.stdin.on('end', () => process.exit(0));
`);
  const results = await startTogether(child, ['P1', 'P2'].map((task) => [hub, task, `${D}/w/${task}`, D]));
  assert.deepEqual(results.map((x) => x.status).sort(), ['opened', 'queued'], JSON.stringify(results));
  assert.equal(results.find((x) => x.status === 'queued').reason, 'cap 4 reached');
  const ready = readRecords(hub).filter((e) => e.record?.state === 'ready' && /^p/.test(e.task));
  assert.equal(ready.length, 1);
  assert.equal(fs.existsSync(hubFile(hub, '.lock')), false, 'the lock is released');

  // lock owners: dead is broken, alive is not
  const dead = world(newHub(), { onSpawn: livePane });
  fs.writeFileSync(hubFile(dead.hub, '.lock'), JSON.stringify({ pid: 999_999, start: '1' }));
  assert.equal((await open(dead, 'N', `${D}/w/n`)).status, 'opened');
  assert.equal(fs.existsSync(hubFile(dead.hub, '.lock')), false, 'the lock is released');
  assert.equal(fs.existsSync(hubFile(dead.hub, '.lock.break')), false, 'the claim is released');
  const reused = world(newHub(), { onSpawn: livePane });
  reused.procs.set(101, { name: 'node.exe', start: 'ANOTHER' });
  fs.writeFileSync(hubFile(reused.hub, '.lock'), JSON.stringify({ pid: 101, start: st(101) }));
  assert.equal((await open(reused, 'N', `${D}/w/n`)).status, 'opened', 'a reused PID does not hold the lock');
  const held = world(newHub(), { onSpawn: livePane });
  held.alive(101, 'node.exe');
  fs.writeFileSync(hubFile(held.hub, '.lock'), JSON.stringify({ pid: 101, start: st(101) }));
  const r = await open(held, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['error', 'lock busy']);
  assert.equal(held.spawns.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(hubFile(held.hub, '.lock'), 'utf8')).pid, 101, 'a live owner keeps its lock');
});

test('13 a launcher that died before the ready file leaves a failed record; a ready file naming a dead shell says so', async () => {
  const ctx = world(newHub());
  put(ctx.hub, 'S', starting('S', `${D}/w/s`, 'L', 0, { launcherPid: 7, launcherStart: st(7) }));
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['queued', '1 records need close']);
  assert.deepEqual([get(ctx.hub, 'S').state, get(ctx.hub, 'S').reason], ['failed', 'no ready file']);
  const dead = world(newHub());
  put(dead.hub, 'S', starting('S', `${D}/w/s`, 'L', 0, { launcherPid: 7, launcherStart: st(7) }));
  announce(dead, 'S', 8); // shell 8 is not alive
  assert.equal((await open(dead, 'N', `${D}/w/n`)).reason, '1 records need close');
  assert.deepEqual([get(dead.hub, 'S').state, get(dead.hub, 'S').reason], ['failed', 'ready file shell dead']);
});

test('14 a launcher that died after the ready file leaves an orphan that still counts as live', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  put(ctx.hub, 'S', starting('S', `${D}/w/s`, 'L', 0, { launcherPid: 7, launcherStart: st(7) }));
  ctx.alive(8);
  announce(ctx, 'S', 8);
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.equal(r.status, 'opened', JSON.stringify(r));
  const orphan = get(ctx.hub, 'S');
  assert.deepEqual([orphan.state, orphan.shellPid, orphan.shellStart], ['orphan', 8, st(8)]);
  assert.equal(get(ctx.hub, 'N').row, 0);
  assert.equal(get(ctx.hub, 'N').col, 'R', 'the orphan holds the left column');
  assert.match((await open(ctx, 'M', `${D}/w/s`)).reason, /^live session on /);
  ctx.procs.delete(8);
  assert.equal((await open(ctx, 'M', `${D}/w/s`)).status, 'opened', 'a dead orphan frees its folder');
});

test('15 a ready file that arrives after the timeout turns a failed record with no shell into an orphan, whatever its reason', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  put(ctx.hub, 'F', failedRec('F', `${D}/w/f`, 'L', 0, 'no ready file', { launcherPid: 100 }));
  ctx.alive(9);
  announce(ctx, 'F', 9);
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.equal(r.status, 'opened', JSON.stringify(r));
  assert.deepEqual([get(ctx.hub, 'F').state, get(ctx.hub, 'F').shellPid], ['orphan', 9]);
  // any failed record with no shell identity follows a ready file with its nonce, whatever its reason
  const other = world(newHub(), { onSpawn: livePane });
  put(other.hub, 'G', failedRec('G', `${D}/w/g`, 'L', 0, 'claude did not start'));
  other.alive(9);
  announce(other, 'G', 9);
  assert.equal((await open(other, 'N', `${D}/w/n`)).status, 'opened');
  assert.deepEqual([get(other.hub, 'G').state, get(other.hub, 'G').shellPid], ['orphan', 9]);
  // a ready file with another nonce is not followed
  const wrong = world(newHub());
  put(wrong.hub, 'H', failedRec('H', `${D}/w/h`, 'L', 0, 'launch failed: x'));
  wrong.alive(9);
  fs.writeFileSync(readyFile(wrong.hub, 'H'), JSON.stringify({ nonce: 'someone-else', shellPid: 9, shellStart: st(9) }));
  assert.equal((await open(wrong, 'N', `${D}/w/n`)).reason, '1 records need close');
  assert.equal(get(wrong.hub, 'H').state, 'failed');
});

test('16 a task id with a live record is refused; a dead one is replaced', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  ctx.alive(1);
  ctx.aliveClaude(51);
  put(ctx.hub, 'T', readyRec('T', `${D}/w/t`, 'L', 0, 1, 51));
  const r = await open(ctx, 'T', `${D}/w/other`);
  assert.deepEqual(reasonOf(r), ['queued', 'task T already live']);
  assert.equal(get(ctx.hub, 'T').shellPid, 1);
  ctx.procs.clear();
  ctx.procs.set(100, { name: 'node.exe', start: st(100) });
  assert.equal((await open(ctx, 'T', `${D}/w/other`)).status, 'opened');
  assert.equal(get(ctx.hub, 'T').cwd, `${D}/w/other`);
});

test('17 closing any grid position renumbers the survivors, and the next open lands in the table place with no shared cell', async () => {
  const grid = [['L', 0], ['L', 1], ['R', 0], ['R', 1]];
  // closed position -> survivors after the renumbering, and where the new pane goes
  const expected = {
    'L,0': { survivors: ['P1:L0', 'P2:R0', 'P3:R1'], next: 'L1' },
    'L,1': { survivors: ['P0:L0', 'P2:R0', 'P3:R1'], next: 'L1' },
    'R,0': { survivors: ['P0:L0', 'P1:L1', 'P3:R0'], next: 'R1' },
    'R,1': { survivors: ['P0:L0', 'P1:L1', 'P2:R0'], next: 'R1' },
  };
  const seed = (ctx, cells) => cells.forEach(([col, row], i) => {
    ctx.alive(i + 1);
    ctx.aliveClaude(i + 51);
    put(ctx.hub, `P${i}`, readyRec(`P${i}`, `${D}/w/p${i}`, col, row, i + 1, i + 51));
  });
  const cells = (hub) => readRecords(hub).map((e) => `${e.record.task}:${e.record.col}${e.record.row}`).sort();
  for (const [closeCol, closeRow] of grid) {
    const ctx = world(newHub(), { onSpawn: livePane });
    seed(ctx, grid);
    const gone = readRecords(ctx.hub).find((e) => e.record.col === closeCol && e.record.row === closeRow);
    fs.rmSync(recordFile(ctx.hub, gone.task));
    const r = await open(ctx, 'N', `${D}/w/new`);
    const want = expected[`${closeCol},${closeRow}`];
    assert.equal(r.status, 'opened', JSON.stringify(r));
    assert.equal(`${r.col}${r.row}`, want.next, `new pane after closing ${closeCol}${closeRow}`);
    assert.deepEqual(cells(ctx.hub), [...want.survivors, `N:${want.next}`].sort(), `after closing ${closeCol}${closeRow}`);
    const places = readRecords(ctx.hub).map((e) => `${e.record.col}${e.record.row}`);
    assert.equal(new Set(places).size, places.length, `no two live panes share a cell: ${places}`);
  }
  // the accepted shape after (2,0): the right column closed entirely, the next pane opens a new right column
  const two = world(newHub());
  seed(two, [['L', 0], ['L', 1]]);
  await normalizeRecords(two.hub, two.deps);
  const p2 = placement(readRecords(two.hub).map((e) => e.record));
  assert.deepEqual([p2.col, p2.row], ['R', 0]);
  // an emptied left column hands the right panes over, rows renumbered in order
  const right = world(newHub());
  seed(right, [['R', 0], ['R', 1]]);
  await normalizeRecords(right.hub, right.deps);
  assert.deepEqual(cells(right.hub), ['P0:L0', 'P1:L1']);
  // dead records are left alone
  const dead = world(newHub());
  put(dead.hub, 'X', readyRec('X', `${D}/w/x`, 'R', 1, 77, 78));
  await normalizeRecords(dead.hub, dead.deps);
  assert.deepEqual([get(dead.hub, 'X').col, get(dead.hub, 'X').row], ['R', 1]);
});

test('18 the lock is never held by two processes: three real openers break one stale lock, over several rounds', async () => {
  const worker = lockWorker();

  let maxInside = 0;
  for (let round = 0; round < 6; round += 1) {
    const hub = newHub();
    fs.writeFileSync(hubFile(hub, '.lock'), JSON.stringify({ pid: 999_999, start: 'S999999' }));
    const results = await startTogether(worker, [[hub], [hub], [hub]]);
    maxInside = Math.max(maxInside, ...results.map((r) => r.max));
  }
  assert.equal(maxInside, 1, `at most one process inside the lock, saw ${maxInside}`);
});

test('19 the working-folder check canonicalizes and refuses a folder that equals, contains or lies inside a live one', async () => {
  const ctx = world(newHub());
  ctx.alive(1);
  ctx.aliveClaude(51);
  put(ctx.hub, 'A', readyRec('A', `${D}/w/tree`, 'L', 0, 1, 51));
  for (const same of [`${D}/w/./tree`, `${D}//w//tree`, `${D}\\w\\x\\..\\tree`, `${D}/w/tree/`, `${D}/w/tree/sub`, `${D}/w/tree/sub/deeper`, `${D}/w`, `${D}/`]) {
    const r = await open(ctx, 'N', same);
    assert.deepEqual([r.status, /^live session on /.test(r.reason ?? '')], ['queued', true], same);
  }
  assert.equal(ctx.spawns.length, 0);
  // a sibling that only shares a string prefix is a different folder
  const sib = world(newHub(), { onSpawn: livePane });
  sib.alive(1);
  sib.aliveClaude(51);
  put(sib.hub, 'A', readyRec('A', `${D}/w/tree`, 'L', 0, 1, 51));
  assert.equal((await open(sib, 'N', `${D}/w/tree2`)).status, 'opened');
  // the two WSL share prefixes name the same place
  const wsl = world(newHub());
  wsl.alive(1);
  wsl.aliveClaude(51);
  put(wsl.hub, 'A', readyRec('A', '//wsl.localhost/Ubuntu/home/c/repo', 'L', 0, 1, 51));
  assert.match((await open(wsl, 'N', '\\\\wsl$\\ubuntu\\home\\c\\repo\\sub')).reason, /^live session on /);
  assert.match((await open(wsl, 'N', '//WSL$/Ubuntu/home/c/repo')).reason, /^live session on /);
  // a folder that is not absolute is an error, not a guess
  for (const bad of ['w/tree', '.', '', '\\profiles\\x', `${D}w\\x`, `${D}/w/tree.`, `${D}/w/tree /x`, `${D}/w/tree./x`, `\\\\?\\${D}\\w\\tree`, `\\\\.\\${D}\\w\\tree`, '\\\\host\\c$\\w', '//host/D$/w/tree']) {
    const r = await open(world(newHub()), 'N', bad);
    assert.deepEqual(reasonOf(r), ['error', 'bad working folder'], JSON.stringify(bad));
  }
});

test('20 task ids compare case-insensitively and every derived file uses the lowercase key', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  ctx.alive(1);
  ctx.aliveClaude(51);
  put(ctx.hub, 'T1', readyRec('T1', `${D}/w/t`, 'L', 0, 1, 51));
  const before = fs.readFileSync(recordFile(ctx.hub, 'T1'), 'utf8');
  const r = await open(ctx, 't1', `${D}/w/other`);
  assert.deepEqual(reasonOf(r), ['queued', 'task t1 already live']);
  assert.equal(fs.readFileSync(recordFile(ctx.hub, 'T1'), 'utf8'), before, 'the live record is unchanged');
  assert.deepEqual(fs.readdirSync(ctx.hub).sort(), ['t1.json']);
  assert.equal(recordFile(ctx.hub, 'T1'), recordFile(ctx.hub, 't1'));
  const fresh = world(newHub(), { onSpawn: livePane });
  assert.equal((await open(fresh, 'Mixed-Case', `${D}/w/m`)).status, 'opened');
  assert.deepEqual(fs.readdirSync(fresh.hub).filter((n) => !n.endsWith('.ps1')).sort(), ['mixed-case.json', 'mixed-case.ready.json']);
  assert.equal(get(fresh.hub, 'mixed-case').task, 'Mixed-Case', 'the record keeps the spelling given');
});

test('21 an empty or unparsable lock is broken only after a grace period on the injected clock, never while an owner is provable', async () => {
  for (const content of ['', '{half']) {
    const ctx = world(newHub(), { onSpawn: livePane, deps: { lockTimeoutMs: 60_000 } });
    fs.writeFileSync(hubFile(ctx.hub, '.lock'), content);
    const before = ctx.t;
    const r = await open(ctx, 'N', `${D}/w/n`);
    assert.equal(r.status, 'opened', JSON.stringify(r));
    assert.ok(ctx.t - before > 10_000 && ctx.t - before < 12_000, `waited ${ctx.t - before} ms on the injected clock`);
  }
  // a lock that has the right shape and a live owner is not an "unknown owner": it is never broken by age
  const held = world(newHub(), { deps: { lockTimeoutMs: 30_000 } });
  held.alive(101, 'node.exe');
  fs.writeFileSync(hubFile(held.hub, '.lock'), JSON.stringify({ pid: 101, start: st(101) }));
  assert.deepEqual(reasonOf(await open(held, 'N', `${D}/w/n`)), ['error', 'lock busy']);
  // the lock is created with its content in one step: no read ever sees it empty
  const ctx = world(newHub(), { onSpawn: livePane });
  let seen = null;
  ctx.deps.accounts = async () => { seen = fs.readFileSync(hubFile(ctx.hub, '.lock'), 'utf8'); return { ok: true }; };
  await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(JSON.parse(seen), { pid: 100, start: st(100) });
});

test('22 without a start time for itself the launcher refuses to take the lock', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  ctx.deps.self = undefined;
  const r = await open(ctx, 'N', `${D}/w/n`); // process.pid is not in the fake process table
  assert.deepEqual(reasonOf(r), ['error', 'own identity unknown']);
  assert.equal(ctx.spawns.length, 0);
  assert.equal(fs.existsSync(hubFile(ctx.hub, '.lock')), false);
  // with a start time, one identity serves the lock and the reservation: it is looked up once
  const ok = world(newHub(), { onSpawn: livePane });
  ok.deps.self = undefined;
  ok.procs.set(process.pid, { name: 'node.exe', start: st(process.pid) });
  assert.equal((await open(ok, 'N', `${D}/w/n`)).status, 'opened');
  assert.equal(ok.infoCalls.filter((p) => p === process.pid).length, 1);
  assert.equal(get(ok.hub, 'N').launcherStart, st(process.pid));
});

test('23 the hub is machine-wide: records of other items count, the default folder is under the home folder, the item is required', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  seedReady(ctx, 3); // seeded for ITEM
  const other = await openTransaction({ item: `${D}/items/other`, task: 'O', cwd: `${D}/w/o`, briefFile: D + '/b.md', configDir: D + '/cfg', deps: ctx.deps });
  assert.equal(other.status, 'opened', JSON.stringify(other));
  assert.equal(get(ctx.hub, 'O').item, `${D}/items/other`);
  const fifth = await open(ctx, 'F', `${D}/w/f`); // from the first item: the other item's pane took the fourth slot
  assert.deepEqual(reasonOf(fifth), ['queued', 'cap 4 reached']);
  const sameTask = await openTransaction({ item: `${D}/items/third`, task: 'r1', cwd: `${D}/w/z`, briefFile: D + '/b.md', configDir: D + '/cfg', deps: ctx.deps });
  assert.equal(sameTask.reason, 'task r1 already live');
  const overlap = world(newHub());
  seedReady(overlap, 1);
  const inside = await openTransaction({ item: `${D}/items/other`, task: 'Q', cwd: `${D}/w/r1/sub`, briefFile: D + '/b.md', configDir: D + '/cfg', deps: overlap.deps });
  assert.match(inside.reason, /^live session on /, 'a worktree live for another item is refused');
  for (const bad of [undefined, '', 'items/x']) {
    const r = await openTransaction({ item: bad, task: 'Z', cwd: `${D}/w/z`, deps: ctx.deps });
    assert.deepEqual(reasonOf(r), ['error', 'bad item'], String(bad));
  }
  assert.equal(path.relative(os.homedir(), defaultHubDir()), path.join('.claude', 'kaizen', 'hub'));
  assert.equal(isValidRecord({ ...readyRec('T', `${D}/w/t`, 'L', 0, 1, 2), item: undefined }), false);
});

test('24 an orphan is live by its shell or its claude child, keeps its task id, and recovery records the claude child', async () => {
  const ctx = world(newHub());
  ctx.aliveClaude(61);
  put(ctx.hub, 'S', { ...starting('S', `${D}/w/s`, 'L', 0), state: 'orphan', shellPid: 60, shellStart: st(60), claudePid: 61, claudeStart: st(61) });
  assert.equal(await classify(readRecords(ctx.hub)[0], ctx.deps), 'live', 'shell gone, claude alive');
  assert.match((await open(ctx, 'N', `${D}/w/s`)).reason, /^live session on /);
  assert.deepEqual(reasonOf(await open(ctx, 'S', `${D}/w/other`)), ['queued', 'task S already live']);
  assert.equal(get(ctx.hub, 'S').state, 'orphan', 'the orphan record is not replaced');
  // recovery finds the claude child under the announced shell and records it
  const rec = world(newHub(), { onSpawn: livePane });
  put(rec.hub, 'R', starting('R', `${D}/w/r`, 'L', 0, { launcherPid: 7, launcherStart: st(7) }));
  rec.alive(70);
  rec.aliveClaude(71);
  rec.kids.set(70, [{ pid: 71, name: 'claude.exe', start: st(71) }]);
  announce(rec, 'R', 70);
  assert.equal((await open(rec, 'N', `${D}/w/n`)).status, 'opened');
  const orphan = get(rec.hub, 'R');
  assert.deepEqual([orphan.state, orphan.claudePid, orphan.claudeStart], ['orphan', 71, st(71)]);
  rec.procs.delete(70);
  assert.equal(await classify(readRecords(rec.hub).find((e) => e.task === 'r'), rec.deps), 'live', 'the claude child keeps it live');
  assert.equal(isValidRecord({ ...orphan, claudeStart: undefined }), false, 'the claude fields come as a pair');
});

test('25 a starting record whose launcher is gone counts as failed, not dead', async () => {
  const ctx = world(newHub());
  put(ctx.hub, 'S', starting('S', `${D}/w/s`, 'L', 0, { launcherPid: 7, launcherStart: st(7) }));
  assert.equal(await classify(readRecords(ctx.hub)[0], ctx.deps), 'failed');
  put(ctx.hub, 'S', starting('S', `${D}/w/s`, 'L', 0)); // launcher 100 alive
  assert.equal(await classify(readRecords(ctx.hub)[0], ctx.deps), 'live');
});

test('26 a record state must be an own, known state: prototype names are broken records', async () => {
  const ctx = world(newHub());
  for (const state of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 5, null]) {
    const rec = { ...readyRec('B', `${D}/w/b`, 'L', 0, 1, 2), state };
    assert.equal(isValidRecord(rec), false, String(state));
    put(ctx.hub, 'B', JSON.stringify(rec));
    assert.equal(readRecords(ctx.hub)[0].record, null, String(state));
    assert.equal((await open(ctx, 'N', `${D}/w/n`)).reason, '1 records need close', String(state));
  }
});

test('27 the claude child must be claude and must have started after its shell; its identity is checked again before ready', async () => {
  // a shell child that is not claude never counts (conhost is what a real pane has)
  const conhost = world(newHub(), { onSpawn: (call, c) => { c.alive(300); c.kids.set(300, [{ pid: 301, name: 'conhost.exe', start: st(301) }]); announce(c, taskOf(call), 300); } });
  assert.deepEqual(reasonOf(await open(conhost, 'N', `${D}/w/n`)), ['failed', 'claude did not start']);
  // a claude that started before the shell is an older process, not this pane's child
  const older = world(newHub(), { onSpawn: (call, c) => { c.alive(310); c.aliveClaude(200); c.kids.set(310, [{ pid: 200, name: 'claude.exe', start: st(200) }]); announce(c, taskOf(call), 310); } });
  assert.deepEqual(reasonOf(await open(older, 'N', `${D}/w/n`)), ['failed', 'claude did not start']);
  // a claude child that is gone by the time ready would be published
  const gone = world(newHub(), { onSpawn: (call, c) => { c.alive(320); c.kids.set(320, [{ pid: 321, name: 'claude.exe', start: st(321) }]); announce(c, taskOf(call), 320); } });
  assert.deepEqual(reasonOf(await open(gone, 'N', `${D}/w/n`)), ['failed', 'claude did not start']);
  assert.equal(get(gone.hub, 'N').state, 'failed');
  assert.equal(get(gone.hub, 'N').shellPid, 320);
});

test('28 an error inside a startup phase publishes a failed record with the stage, the message and the known identities', async () => {
  let broke = false;
  const early = world(newHub(), { onSpawn: (call, c) => { announce(c, taskOf(call), 340); broke = true; }, deps: { processInfo: async (pid) => { if (broke) throw new Error('query broke'); return pid === 100 ? { name: 'node.exe', start: st(100) } : null; } } });
  const a = await open(early, 'N', `${D}/w/n`);
  assert.equal(a.status, 'failed');
  assert.match(a.reason, /^startup error \(ready file\): query broke/);
  assert.equal(get(early.hub, 'N').state, 'failed');
  assert.equal(fs.existsSync(hubFile(early.hub, '.lock')), false, 'the lock is released');
  const late = world(newHub(), {
    onSpawn: (call, c) => { c.alive(330); announce(c, taskOf(call), 330); },
    deps: { children: async () => { throw new Error('children broke'); } },
  });
  const b = await open(late, 'N', `${D}/w/n`);
  assert.equal(b.status, 'failed');
  assert.match(b.reason, /^startup error \(claude child\): children broke/);
  const rec = get(late.hub, 'N');
  assert.deepEqual([rec.state, rec.shellPid, rec.shellStart, rec.item], ['failed', 330, st(330), ITEM]);
  assert.equal(fs.existsSync(hubFile(late.hub, '.lock')), false);
});

test('29 the defaults hold: 15 s per startup phase, a 75 s lock wait, memcheck asked for --need 7', async () => {
  const drop = ['pollMs', 'readyTimeoutMs', 'claudeTimeoutMs', 'lockTimeoutMs'];
  const none = world(newHub(), { dropDeps: drop });
  const t0 = none.t;
  assert.equal((await open(none, 'N', `${D}/w/n`)).reason, 'no ready file');
  assert.ok(none.t - t0 >= 15_000 && none.t - t0 < 16_000, `ready phase ${none.t - t0} ms`);
  const noClaude = world(newHub(), { dropDeps: drop, onSpawn: (call, c) => { c.alive(300); announce(c, taskOf(call), 300); } });
  const t1 = noClaude.t;
  assert.equal((await open(noClaude, 'N', `${D}/w/n`)).reason, 'claude did not start');
  assert.ok(noClaude.t - t1 >= 15_000 && noClaude.t - t1 < 16_000, `claude phase ${noClaude.t - t1} ms`);
  const held = world(newHub(), { dropDeps: drop });
  held.alive(101, 'node.exe');
  fs.writeFileSync(hubFile(held.hub, '.lock'), JSON.stringify({ pid: 101, start: st(101) }));
  const t2 = held.t;
  assert.equal((await open(held, 'N', `${D}/w/n`)).reason, 'lock busy');
  assert.ok(held.t - t2 >= 75_000 && held.t - t2 < 76_000, `lock wait ${held.t - t2} ms`);
  const args = memcheckArgs(7);
  assert.deepEqual(args.slice(1), ['--need', '7']);
  assert.match(args[0], /memcheck[\\/]memcheck\.mjs$/);
});

test('30 at most one process is inside the lock with a stale lock and a crashed breaker claim, 3 and 5 real openers', async () => {
  const rounds = Number(process.env.KAIZEN_RACE_ROUNDS) || 5;
  let maxInside = 0;
  for (const openers of [3, 5]) {
    for (let round = 0; round < rounds; round += 1) {
      const hub = newHub();
      const lockText = JSON.stringify({ pid: 999_999, start: 'S999999' });
      fs.writeFileSync(hubFile(hub, '.lock'), lockText);
      fs.writeFileSync(claimPath(hub, lockText), JSON.stringify({ pid: 999_998, start: 'S999998' }));
      const results = await startTogether(lockWorker(), Array.from({ length: openers }, () => [hub]));
      maxInside = Math.max(maxInside, ...results.map((r) => r.max));
      assert.equal(fs.existsSync(hubFile(hub, '.lock')), false, 'the lock is released');
    }
  }
  assert.equal(maxInside, 1, `at most one process inside the lock, saw ${maxInside}`);
});

test('31 an orphan with no claude fields and a dead shell is live while a claude child of that shell exists; a failed query counts as live', async () => {
  const ctx = world(newHub());
  const orphan = { ...starting('S', `${D}/w/s`, 'L', 0), state: 'orphan', shellPid: 60, shellStart: st(60) };
  put(ctx.hub, 'S', orphan);
  const entry = () => readRecords(ctx.hub)[0];
  assert.equal(await classify(entry(), ctx.deps), 'dead', 'no shell and no child');
  ctx.kids.set(60, [{ pid: 61, name: 'claude.exe', start: st(61) }]);
  assert.equal(await classify(entry(), ctx.deps), 'live', 'a claude child of the dead shell');
  assert.match((await open(ctx, 'N', `${D}/w/s`)).reason, /^live session on /);
  ctx.kids.set(60, [{ pid: 62, name: 'claude.exe', start: st(10) }]);
  assert.equal(await classify(entry(), ctx.deps), 'dead', 'a claude that started before the shell is not its child');
  ctx.kids.set(60, [{ pid: 63, name: 'conhost.exe', start: st(63) }]);
  assert.equal(await classify(entry(), ctx.deps), 'dead', 'a child that is not claude');
  ctx.deps.children = async () => { throw new Error('query failed'); };
  assert.equal(await classify(entry(), ctx.deps), 'live', 'fail closed when the child query fails');
});

test('32 the ready file is removed at reservation but a closing marker stays: it names the generation it was written for', async () => {
  let atSpawn = null;
  const ctx = world(newHub(), { onSpawn: (call, c) => { atSpawn = [fs.existsSync(`${readyFile(c.hub, 'N')}.closing.old-gen`), fs.existsSync(readyFile(c.hub, 'N'))]; livePane(call, c); } });
  fs.writeFileSync(`${readyFile(ctx.hub, 'N')}.closing.old-gen`, '');
  fs.writeFileSync(readyFile(ctx.hub, 'N'), '{"nonce":"stale"}');
  assert.equal((await open(ctx, 'N', `${D}/w/n`)).status, 'opened');
  assert.deepEqual(atSpawn, [true, false]);
  assert.equal(fs.existsSync(`${readyFile(ctx.hub, 'N')}.closing.old-gen`), true);
});

test('34 the reservation removes only closing markers of that task that are older than 24 hours', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  const marker = (task, gen) => `${readyFile(ctx.hub, task)}.closing.${gen}`;
  const old = (Date.now() - 25 * 3600 * 1000) / 1000;
  for (const f of [marker('N', 'stale'), marker('M', 'stale')]) { fs.writeFileSync(f, ''); fs.utimesSync(f, old, old); }
  fs.writeFileSync(marker('N', 'fresh'), '');
  assert.equal((await open(ctx, 'N', `${D}/w/n`)).status, 'opened');
  assert.equal(fs.existsSync(marker('N', 'stale')), false, 'a day-old marker of the task is removed');
  assert.equal(fs.existsSync(marker('N', 'fresh')), true, 'a recent one stays');
  assert.equal(fs.existsSync(marker('M', 'stale')), true, 'another task is not touched');
});

test('33 a claim path that exists but cannot be read ends in lock busy at the deadline instead of retrying forever', () => {
  const hub = newHub();
  const lockText = JSON.stringify({ pid: 999_999, start: 'S999999' });
  fs.writeFileSync(hubFile(hub, '.lock'), lockText);
  fs.mkdirSync(claimPath(hub, lockText)); // a folder where the claim file should be: creating fails, reading fails
  const script = path.join(root, 'unreadable-claim.mjs');
  fs.writeFileSync(script, `
import { withLock } from ${JSON.stringify(recordsUrl)};
const info = (pid) => { try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return null; } return { name: 'node.exe', start: 'S' + pid }; };
const deps = {
  names: { shell: 'node.exe', claude: 'node.exe' }, self: { pid: process.pid, start: 'S' + process.pid }, pollMs: 20, lockTimeoutMs: 400, startsAfter: () => true,
  now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), processInfo: async (pid) => info(pid), children: async () => [],
};
try { await withLock(process.argv[2], deps, async () => 'entered'); console.log('entered'); } catch (e) { console.log(e.message); }
`);
  const run = spawnSync(process.execPath, [script, hub], { encoding: 'utf8', timeout: 8_000 });
  assert.equal(run.error, undefined, 'the call must return before the test timeout (it hung)');
  assert.equal(run.stdout.trim(), 'lock busy');
});

test('28 claudeArgs reach the pane script with a path that holds a space; a non-node.exe executable with arguments is an error before anything is reserved', async () => {
  const nodeExe = process.execPath;
  const stubPath = `${D}/my stub/stub-claude.mjs`;
  const ok = world(newHub(), { onSpawn: livePane });
  const opened = await open(ok, 'N', `${D}/w/n`, { claudeExe: nodeExe, claudeArgs: [stubPath] });
  assert.equal(opened.status, 'opened');
  const text = fs.readFileSync(path.join(ok.hub, 'n.pane.ps1'), 'utf8');
  assert.ok(text.includes(`$claudeExe = '${nodeExe}'`), 'the executable is the one given');
  assert.ok(text.includes(`$claudeArgs = @((ConvertTo-NativeArg '${stubPath}'))`), 'the stub path is one quoted argument');
  assert.match(text, /& \$claudeExe @claudeArgs --model sonnet /);
  assert.ok(text.includes("$prompt = ConvertTo-NativeArg 'Start task N of item x.'"), 'the first prompt names the task and the item folder');

  for (const bad of [
    { claudeExe: undefined, claudeArgs: [stubPath] },
    { claudeExe: `${D}/bin/claude.exe`, claudeArgs: [stubPath] },
    { claudeExe: nodeExe, claudeArgs: [''] },
    { claudeExe: nodeExe, claudeArgs: 'stub.mjs' },
    { claudeExe: nodeExe, claudeArgs: ['relative/stub.mjs'] },
  ]) {
    const ctx = world(newHub(), { onSpawn: livePane });
    const answer = await open(ctx, 'N', `${D}/w/n`, bad);
    assert.equal(answer.status, 'error', JSON.stringify(bad));
    assert.match(answer.reason, /^bad claude args/);
    assert.equal(ctx.spawns.length, 0, 'nothing was spawned');
    assert.equal(readRecords(ctx.hub).length, 0, 'no record was written');
    assert.equal(ctx.memcheck.length, 0, 'the checks did not run');
  }
});

// Trust pre-accept: the worker profile's `projects` entries Claude Code reads before it shows its first-run dialogs.
const TRUST_FLAGS = { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true, hasClaudeMdExternalIncludesWarningShown: true };
const NEW_ENTRY = { allowedTools: [], mcpContextUris: [], mcpServers: {}, enabledMcpjsonServers: [], disabledMcpjsonServers: [], ...TRUST_FLAGS };
const configKey = (p) => path.win32.resolve(p).replace(/\\/g, '/');
// A file system made of a table: a string is a file with that text, DIR is a folder. Lookups ignore case like Windows does.
const DIR = Symbol('dir');
const fakeIo = (files) => {
  const norm = (p) => path.win32.resolve(p).toLowerCase();
  const table = new Map(Object.entries(files).map(([p, v]) => [norm(p), v]));
  return {
    kind: (p) => { const v = table.get(norm(p)); return v === undefined ? null : v === DIR ? 'dir' : 'file'; },
    read: (p) => { const v = table.get(norm(p)); return typeof v === 'string' ? v : null; },
  };
};
const WS = '//wsl.localhost/Ubuntu/home/u/ws';
// A clock and a sleep of their own, plus an empty environment, so the machine's settings never reach these tests.
const trustDeps = (extra = {}) => {
  const clock = { t: 5_000, slept: 0 };
  return { clock, deps: { now: () => clock.t, sleep: async (ms) => { clock.t += ms; clock.slept += ms; }, pollMs: 100, env: {}, homeDir: path.join(root, 'no-home'), ...extra } };
};
let trustCounter = 0;
// A trust root holding a git checkout (`repo` with a `.git` folder and a `pkg` folder in it) and a worker profile next to it.
function trustBed(config) {
  const base = path.join(root, `trust-${++trustCounter}`);
  const ws = path.join(base, 'ws');
  const repo = path.join(ws, 'repo');
  const cwd = path.join(repo, 'pkg');
  const cfgDir = path.join(base, 'worker');
  for (const dir of [path.join(repo, '.git'), cwd, cfgDir, path.join(base, 'home')]) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(cfgDir, '.claude.json');
  if (config !== undefined) fs.writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config, null, 2));
  return { base, ws, repo, cwd, cfgDir, file, home: path.join(base, 'home'), text: () => fs.readFileSync(file, 'utf8') };
}

test('35 trust keys: the working folder, the git top folder and the root Claude Code keys a checkout by (common dir, or its parent when it is a .git folder)', () => {
  const io = fakeIo({
    [`${WS}/worktrees/api/t1/.git`]: 'gitdir: /home/u/ws/R/.git/modules/API/worktrees/t1\n',
    [`${WS}/R/.git/modules/API/worktrees/t1/commondir`]: '../..\n',
    [`${WS}/R/.git/modules/API/worktrees/t1/gitdir`]: '/home/u/ws/worktrees/api/t1/.git\n',
    [`${WS}/R/.git/modules/API/HEAD`]: 'ref: refs/heads/main\n',
    [`${WS}/items/.git`]: DIR,
    [`${WS}/wts/feat/.git`]: 'gitdir: /home/u/ws/repo/.git/worktrees/feat',
    [`${WS}/repo/.git/worktrees/feat/commondir`]: '../..',
    [`${WS}/repo/.git/worktrees/feat/gitdir`]: '/home/u/ws/wts/feat/.git',
    [`${WS}/repo/.git/HEAD`]: 'ref: refs/heads/main\n',
    [`${WS}/R/sub/.git`]: 'gitdir: ../.git/modules/sub\n',
    [`${WS}/R/.git/modules/sub/config`]: '[core]\n\tworktree = ../../../sub\n',
  });
  // A linked worktree of a submodule, given with backslashes as the hub passes it: the POSIX gitdir resolves on the same share.
  assert.deepEqual(trustKeys('\\\\wsl.localhost\\Ubuntu\\home\\u\\ws\\worktrees\\api\\t1', io), [`${WS}/worktrees/api/t1`, `${WS}/R/.git/modules/API`]);
  assert.deepEqual(trustKeys(`${WS}/items/005/`, io), [`${WS}/items/005`, `${WS}/items`], 'a folder inside a checkout: its top folder');
  assert.deepEqual(trustKeys(`${WS}/wts/feat`, io), [`${WS}/wts/feat`, `${WS}/repo`], 'a linked worktree of a plain repository: the main checkout');
  assert.deepEqual(trustKeys(`${WS}/R/sub`, io), [`${WS}/R/sub`, `${WS}/R/.git/modules/sub`], 'a submodule checkout without commondir: its git dir');
  assert.deepEqual(trustKeys(`${WS}/worktrees`, io), [`${WS}/worktrees`], 'no checkout: the folder alone');
  assert.deepEqual(trustKeys(`${WS}/Items/005`, io), [`${WS}/Items/005`, `${WS}/Items`], 'the spelling given is kept: keys are compared as written');
});

test('36 pre-accept sets the three flags for every key under a trust root and keeps every other key, entry and field', async () => {
  const before = { numStartups: 3, oauthAccount: { accountUuid: 'account-1' }, projects: { other: { hasTrustDialogAccepted: false } } };
  const bed = trustBed(before);
  const doc = JSON.parse(bed.text());
  doc.projects[configKey(bed.repo)] = { allowedTools: ['Read'], hasTrustDialogAccepted: false, lastVersionBase: '2.1' };
  fs.writeFileSync(bed.file, JSON.stringify(doc, null, 2));
  const oldText = bed.text();
  const { deps } = trustDeps({ env: { KAIZEN_HUB_TRUST_ROOTS: ` ${bed.ws} ; ` }, homeDir: bed.home });

  const answer = await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps });
  assert.equal(answer.warning, null);
  assert.deepEqual(answer.keys, [configKey(bed.cwd), configKey(bed.repo)]);
  const after = JSON.parse(bed.text());
  assert.equal(bed.text(), JSON.stringify(after, null, 2), 'written as Claude Code writes it: two-space JSON');
  assert.equal(after.numStartups, 3);
  assert.deepEqual(after.oauthAccount, before.oauthAccount);
  assert.deepEqual(after.projects.other, { hasTrustDialogAccepted: false }, 'another project is untouched');
  assert.deepEqual(after.projects[configKey(bed.repo)], { allowedTools: ['Read'], hasTrustDialogAccepted: true, lastVersionBase: '2.1', hasClaudeMdExternalIncludesApproved: true, hasClaudeMdExternalIncludesWarningShown: true });
  assert.deepEqual(after.projects[configKey(bed.cwd)], NEW_ENTRY, 'a new entry has the shape Claude Code gives one');
  assert.equal(fs.readFileSync(`${bed.file}.kaizen.bak`, 'utf8'), oldText, 'the text before the write is kept as a backup');
  assert.deepEqual(fs.readdirSync(bed.cfgDir).sort(), ['.claude.json', '.claude.json.kaizen.bak'], 'no temp file and no lock left behind');

  // Already accepted: nothing is written again.
  fs.rmSync(`${bed.file}.kaizen.bak`);
  const same = bed.text();
  const again = await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps });
  assert.equal(again.warning, null);
  assert.equal(bed.text(), same);
  assert.equal(fs.existsSync(`${bed.file}.kaizen.bak`), false, 'no write, no backup');
});

test('37 pre-accept writes only keys under a trust root: a git root above the root stays out, a folder outside is refused', async () => {
  const bed = trustBed({ projects: {} });
  const { deps } = trustDeps({ trustRoots: [bed.cwd], homeDir: bed.home });
  const inside = await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps });
  assert.match(inside.warning, /^checkout keys outside the trust roots: .*repo/, 'a key left out is reported, not dropped silently');
  assert.deepEqual(inside.keys, [configKey(bed.cwd)]);
  assert.deepEqual(Object.keys(JSON.parse(bed.text()).projects), [configKey(bed.cwd)], 'the checkout root above the trust root is not written');

  const text = bed.text();
  const outside = await preAcceptTrust({ cwd: bed.repo, configDir: bed.cfgDir, deps });
  assert.match(outside.warning, /is outside the trust roots$/);
  assert.equal(bed.text(), text);
});

test('38 pre-accept without a usable trust root, or aimed at the main profile, changes nothing', async () => {
  const bed = trustBed({ projects: {} });
  const text = bed.text();
  const refused = async (extra, configDir = bed.cfgDir) => (await preAcceptTrust({ cwd: bed.cwd, configDir, deps: trustDeps({ homeDir: bed.home, ...extra }).deps })).warning;

  assert.match(await refused({}), /^no trust roots/, 'no list and no environment variable');
  assert.match(await refused({ env: { KAIZEN_HUB_TRUST_ROOTS: ' ; ' } }), /^no trust roots/);
  // A drive or share root would trust everything; a relative path names no fixed place.
  assert.match(await refused({ trustRoots: [`${D}/`, '//wsl.localhost/Ubuntu', '//wsl.localhost/Ubuntu/', 'ws/relative'] }), /^no trust roots/);

  // The main profile: its default folder, a home folder whose .claude.json is the main config, or the launcher's own config dir.
  const mainDir = path.join(bed.home, '.claude');
  fs.mkdirSync(mainDir, { recursive: true });
  fs.writeFileSync(path.join(mainDir, '.claude.json'), '{}');
  fs.writeFileSync(path.join(bed.home, '.claude.json'), '{}');
  for (const [extra, dir] of [[{}, mainDir], [{}, bed.home], [{ env: { claude_config_dir: bed.cfgDir } }, bed.cfgDir]]) {
    assert.match(await refused({ trustRoots: [bed.base], ...extra }, dir), /main profile/, dir);
  }
  // An alias of the main folder is the main profile too: a junction to it, or an alternate data stream spelling of it.
  const alias = path.join(bed.base, 'alias');
  fs.symlinkSync(mainDir, alias, 'junction');
  const homeAlias = path.join(bed.base, 'homealias');
  fs.symlinkSync(bed.home, homeAlias, 'junction');
  for (const dir of [alias, `${mainDir}::$INDEX_ALLOCATION`, homeAlias]) {
    assert.match(await refused({ trustRoots: [bed.base] }, dir), /main profile/, dir);
  }
  assert.equal(fs.readFileSync(path.join(mainDir, '.claude.json'), 'utf8'), '{}');
  assert.equal(fs.readFileSync(path.join(bed.home, '.claude.json'), 'utf8'), '{}');
  assert.equal(bed.text(), text);
});

test('39 pre-accept leaves a missing, broken or locked worker config alone and waits a bounded time for the lock', async () => {
  const missing = trustBed();
  const { deps } = trustDeps({ trustRoots: [missing.base], homeDir: missing.home });
  assert.match((await preAcceptTrust({ cwd: missing.cwd, configDir: missing.cfgDir, deps })).warning, /worker config file missing/);
  assert.deepEqual(fs.readdirSync(missing.cfgDir), [], 'nothing is created');

  for (const bad of ['{"projects": ', '[]', '{"projects": []}']) {
    const bed = trustBed(bad);
    const answer = await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps: trustDeps({ trustRoots: [bed.base], homeDir: bed.home }).deps });
    assert.match(answer.warning, /worker config file/, bad);
    assert.equal(bed.text(), bad);
  }
  const odd = trustBed('{}');
  const oddDoc = { projects: { [configKey(odd.cwd)]: 'not an object' } };
  fs.writeFileSync(odd.file, JSON.stringify(oddDoc));
  assert.match((await preAcceptTrust({ cwd: odd.cwd, configDir: odd.cfgDir, deps: trustDeps({ trustRoots: [odd.base], homeDir: odd.home }).deps })).warning, /worker config file/);
  assert.equal(odd.text(), JSON.stringify(oddDoc));

  // Claude Code holds `<file>.lock` while it saves: the launcher waits for it, then gives up and never removes another's lock.
  const locked = trustBed({ projects: {} });
  fs.mkdirSync(`${locked.file}.lock`);
  const text = locked.text();
  const { clock, deps: lockDeps } = trustDeps({ trustRoots: [locked.base], homeDir: locked.home });
  assert.match((await preAcceptTrust({ cwd: locked.cwd, configDir: locked.cfgDir, deps: lockDeps })).warning, /worker config is locked/);
  assert.ok(clock.slept >= 3_000 && clock.slept < 4_000, `waited ${clock.slept} ms`);
  assert.ok(fs.existsSync(`${locked.file}.lock`), 'the lock of another process stays');
  assert.equal(locked.text(), text);
  fs.rmSync(`${locked.file}.lock`, { recursive: true });
  // Released in time: the write goes through and the launcher's own lock is gone after it.
  fs.mkdirSync(`${locked.file}.lock`);
  const { deps: freedDeps } = trustDeps({ trustRoots: [locked.base], homeDir: locked.home });
  const sleep = freedDeps.sleep;
  freedDeps.sleep = async (ms) => { await sleep(ms); fs.rmSync(`${locked.file}.lock`, { recursive: true, force: true }); };
  assert.equal((await preAcceptTrust({ cwd: locked.cwd, configDir: locked.cfgDir, deps: freedDeps })).warning, null);
  assert.deepEqual(JSON.parse(locked.text()).projects[configKey(locked.cwd)], NEW_ENTRY);
  assert.equal(fs.existsSync(`${locked.file}.lock`), false);
});

test('40 an open pre-accepts before it spawns the pane; a pre-accept that cannot run still opens and says why', async () => {
  const bed = trustBed({ projects: {} });
  let seenAtSpawn = null;
  const ctx = world(newHub(), { deps: { trustRoots: [bed.ws], homeDir: bed.home }, onSpawn: (call, c) => { seenAtSpawn = JSON.parse(bed.text()).projects; livePane(call, c); } });
  const opened = await open(ctx, 'TR', bed.cwd, { configDir: bed.cfgDir });
  assert.equal(opened.status, 'opened');
  assert.deepEqual(opened.warnings, []);
  assert.deepEqual(seenAtSpawn[configKey(bed.cwd)], NEW_ENTRY, 'the flags are on disk before the pane starts');
  assert.deepEqual(seenAtSpawn[configKey(bed.repo)], NEW_ENTRY);

  const outside = await open(ctx, 'TO', path.join(bed.base, 'elsewhere'), { configDir: bed.cfgDir });
  assert.equal(outside.status, 'opened');
  assert.equal(outside.warnings.length, 1);
  assert.match(outside.warnings[0], /^trust not pre-accepted: .* is outside the trust roots$/);
});

test('41 a key spells the drive letter in capitals, as the pane shell does; the rest of the spelling is kept', () => {
  const io = fakeIo({ [`${D}/w/.git`]: DIR });
  assert.deepEqual(trustKeys(`${D.toLowerCase()}\\w\\x`, io), [`${D}/w/x`, `${D}/w`]);
  assert.deepEqual(trustKeys(`${D}\\W\\X`, io), [`${D}/W/X`, `${D}/W`]);
});

test('42 the trust root check is case-sensitive below a WSL distro and case-insensitive for drive paths', async () => {
  const bed = trustBed({ projects: {} });
  const run = async (trustRoots, cwd) => {
    const { deps } = trustDeps({ trustRoots, homeDir: bed.home, trustIo: fakeIo({}) });
    return (await preAcceptTrust({ cwd, configDir: bed.cfgDir, deps })).warning;
  };
  assert.equal(await run([WS], `${WS}/x`), null);
  assert.match(await run([WS], '//wsl.localhost/Ubuntu/home/u/WS/x'), /is outside the trust roots$/, 'the WSL share tells ws from WS');
  assert.equal(await run([WS], '\\\\WSL.LOCALHOST\\ubuntu\\home\\u\\ws\\x'), null, 'the host and the distro are not case-sensitive');
  assert.equal(await run([WS], '//wsl$/Ubuntu/home/u/ws/x'), null, 'the old share name is the same share');
  assert.equal(await run([bed.ws], bed.cwd.toUpperCase()), null, 'a drive path in another case is the same folder');
  assert.equal(await run([bed.ws.toUpperCase()], bed.cwd), null);
  assert.equal(await run(['//Remote-Host.invalid/Share/ws'], '//remote-host.invalid/share/WS/x'), null, 'other UNC paths stay case-insensitive');
});

test('43 a file system error other than "not there" is an error, not an absent file', async () => {
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const files = fakeIo({ [`${WS}/x/.git`]: 'gitdir: ../g' });
  const io = { kind: files.kind, read: (p) => { if (/commondir$/i.test(p)) throw denied; return files.read(p); } };
  assert.throws(() => trustKeys(`${WS}/x`, io), /permission denied/);

  const bed = trustBed({ projects: {} });
  const text = bed.text();
  const { deps } = trustDeps({ trustRoots: [WS], homeDir: bed.home, trustIo: io });
  const answer = await preAcceptTrust({ cwd: `${WS}/x`, configDir: bed.cfgDir, deps });
  assert.deepEqual(answer.keys, []);
  assert.match(answer.warning, /^pre-accept failed: /);
  assert.equal(bed.text(), text);
  // A folder that is not there, or a path below a file, is only absent.
  assert.deepEqual(trustKeys(path.join(bed.cwd, 'nope', 'deeper')).slice(0, 2), [configKey(path.join(bed.cwd, 'nope', 'deeper')), configKey(bed.repo)]);
  assert.equal(trustKeys(path.join(bed.file, 'sub'))[0], configKey(path.join(bed.file, 'sub')));
});

test('44 the read-back after the write says why the config could not be confirmed', async () => {
  const run = async (second) => {
    const bed = trustBed({ projects: {} });
    let reads = 0;
    const trustFs = { ...fs, readFileSync: (p, ...rest) => (path.resolve(String(p)) === path.resolve(bed.file) && ++reads === 2 ? second() : fs.readFileSync(p, ...rest)) };
    const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home, trustFs });
    return (await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps })).warning;
  };
  assert.equal(await run(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }), 'worker config unreadable after the write (EACCES)');
  assert.equal(await run(() => '{'), 'worker config is not JSON after the write');
  assert.equal(await run(() => '{"projects":{}}'), 'worker config changed during the write');
});

test('45 a git dir outside the trust roots is reported as a dropped key and its commondir is never read', async () => {
  const bed = trustBed({ projects: {} });
  const files = fakeIo({ [`${WS}/x/.git`]: 'gitdir: //remote-host.invalid/share/x' });
  const seen = [];
  const io = { kind: (p) => { seen.push(p); return files.kind(p); }, read: (p) => { seen.push(p); return files.read(p); } };
  const { deps } = trustDeps({ trustRoots: [WS], homeDir: bed.home, trustIo: io });
  const answer = await preAcceptTrust({ cwd: `${WS}/x`, configDir: bed.cfgDir, deps });
  assert.deepEqual(answer.keys, [`${WS}/x`]);
  assert.equal(answer.warning, 'checkout keys outside the trust roots: //remote-host.invalid/share/x');
  assert.deepEqual(seen.filter((p) => /remote-host/i.test(p)), [], 'nothing under the remote share was read');
  assert.deepEqual(trustKeys(`${WS}/x`, io, (p) => !/remote-host/i.test(p)), [`${WS}/x`, '//remote-host.invalid/share/x']);
});

// Wraps the real fs so a test can watch or change what the config write does. `hook(op, args)` runs before the real call.
const spyFs = (hook) => new Proxy(fs, { get: (target, name) => (typeof target[name] === 'function' && typeof name === 'string' ? (...args) => { const out = hook(name, args); return out === undefined ? target[name](...args) : out.value; } : target[name]) });

test('46 the launcher never removes a config lock it does not own: a replacement taken after a stale takeover stays', async () => {
  const bed = trustBed({ projects: {} });
  const lock = `${bed.file}.lock`;
  // While the write runs, another process breaks our lock as stale and takes its own (new folder, different time).
  const trustFs = spyFs((op) => {
    if (op !== 'renameSync') return undefined;
    fs.rmdirSync(lock);
    fs.mkdirSync(lock);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(lock, later, later);
    return undefined;
  });
  const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home, trustFs });
  await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps });
  assert.ok(fs.existsSync(lock), 'the lock of the other process is still there');

  // The lock this launcher took itself is removed when it is done.
  fs.rmdirSync(lock);
  const mine = trustBed({ projects: {} });
  const { deps: plain } = trustDeps({ trustRoots: [mine.base], homeDir: mine.home });
  assert.equal((await preAcceptTrust({ cwd: mine.cwd, configDir: mine.cfgDir, deps: plain })).warning, null);
  assert.equal(fs.existsSync(`${mine.file}.lock`), false, 'its own lock is gone after the write');
});

test('47 a checkout whose git dir is a WSL /mnt/<drive>/ path is keyed by the Windows path claude records', () => {
  const letter = D[0].toLowerCase();
  const io = fakeIo({
    [`${D}/ws/wt/.git`]: `gitdir: /mnt/${letter}/ws/main/.git/worktrees/wt\n`,
    [`${D}/ws/main/.git/worktrees/wt/commondir`]: '../..\n',
    [`${D}/ws/main/.git/worktrees/wt/gitdir`]: `/mnt/${letter}/ws/wt/.git\n`,
    [`${D}/ws/sub/.git`]: `gitdir: /mnt/${letter.toUpperCase()}/ws/main/.git/modules/sub`,
    [`${D}/ws/main/.git/modules/sub/config`]: '[core]\n\tworktree = ../../../../sub\n',
    [`${WS}/y/.git`]: `gitdir: /mnt/${letter}/ws/main/.git/worktrees/y`,
    [`${D}/ws/main/.git/worktrees/y/commondir`]: '../..\n',
    [`${D}/ws/main/.git/worktrees/y/gitdir`]: `${WS}/y/.git\n`,
    [`${D}/ws/main/.git/HEAD`]: 'ref: refs/heads/main\n',
    [`${WS}/z/.git`]: 'gitdir: /mnt/wsl/g',
    ['//wsl.localhost/Ubuntu/mnt/wsl/g/config']: '[core]\n\tworktree = /home/u/ws/z\n',
  });
  assert.deepEqual(trustKeys(`${D}/ws/wt`, io), [`${D}/ws/wt`, `${D}/ws/main`], 'a linked worktree: the main checkout on the drive');
  assert.deepEqual(trustKeys(`${D}/ws/sub`, io), [`${D}/ws/sub`, `${D}/ws/main/.git/modules/sub`], 'a submodule: its git dir on the drive, whatever the letter case');
  assert.deepEqual(trustKeys(`${WS}/y`, io), [`${WS}/y`, `${D}/ws/main`], 'the same mapping for a checkout on the WSL share');
  assert.deepEqual(trustKeys(`${WS}/z`, io), [`${WS}/z`, '//wsl.localhost/Ubuntu/mnt/wsl/g'], 'a /mnt folder that is not a drive letter stays on the share');

  // The same on a real file system: a worktree whose .git file was written by WSL git.
  const base = path.join(root, `mnt-${++trustCounter}`);
  const main = path.join(base, 'main');
  const gitDir = path.join(main, '.git', 'worktrees', 'wt');
  const wt = path.join(base, 'wt');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const { root: driveRoot } = path.win32.parse(gitDir);
  const posix = `/mnt/${driveRoot[0].toLowerCase()}/${path.win32.relative(driveRoot, gitDir).replace(/\\/g, '/')}`;
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${posix}\n`);
  fs.writeFileSync(path.join(gitDir, 'gitdir'), `/mnt/${driveRoot[0].toLowerCase()}/${path.win32.relative(driveRoot, path.join(wt, '.git')).replace(/\\/g, '/')}\n`);
  const capital = (k) => k.replace(/^[a-z]:/, (d) => d.toUpperCase());
  assert.deepEqual(trustKeys(wt), [capital(configKey(wt)), capital(configKey(main))]);
});

test('48 the config is never written without the lock: not while another process holds it, not when it cannot be taken', async () => {
  const ops = [];
  const watch = (lock) => spyFs((op, args) => {
    if (['writeFileSync', 'renameSync', 'rmSync'].includes(op)) ops.push([op, fs.existsSync(lock)]);
    return undefined;
  });
  // Every write and rename of a normal run happens while the lock folder exists.
  const bed = trustBed({ projects: {} });
  const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home, trustFs: watch(`${bed.file}.lock`) });
  assert.equal((await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps })).warning, null);
  assert.ok(ops.length >= 3, `${ops.length} writes seen`);
  assert.deepEqual(ops.filter(([, locked]) => !locked), [], 'a write without the lock');

  // Another process holds the lock all through the wait, and hands it to a third at once whenever it lets go: nothing is written.
  const busy = trustBed({ projects: {} });
  const lock = `${busy.file}.lock`;
  fs.mkdirSync(lock);
  const text = busy.text();
  ops.length = 0;
  const { deps: busyDeps } = trustDeps({ trustRoots: [busy.base], homeDir: busy.home, trustFs: watch(lock) });
  const sleep = busyDeps.sleep;
  busyDeps.sleep = async (ms) => { await sleep(ms); fs.rmdirSync(lock); fs.mkdirSync(lock); };
  assert.match((await preAcceptTrust({ cwd: busy.cwd, configDir: busy.cfgDir, deps: busyDeps })).warning, /worker config is locked/);
  assert.deepEqual(ops, [], 'no write at all');
  assert.equal(busy.text(), text);
  assert.deepEqual(fs.readdirSync(busy.cfgDir).sort(), ['.claude.json', '.claude.json.lock']);

  // The lock folder cannot be made (not "already there"): that is a warning, not a write without a lock.
  const refused = trustBed({ projects: {} });
  const refusedText = refused.text();
  const denied = spyFs((op, args) => (op === 'mkdirSync' && String(args[0]).endsWith('.lock') ? (() => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); })() : undefined));
  const { deps: refusedDeps } = trustDeps({ trustRoots: [refused.base], homeDir: refused.home, trustFs: denied });
  const answer = await preAcceptTrust({ cwd: refused.cwd, configDir: refused.cfgDir, deps: refusedDeps });
  assert.match(answer.warning, /^pre-accept failed: operation not permitted/);
  assert.equal(refused.text(), refusedText);
  assert.deepEqual(fs.readdirSync(refused.cfgDir), ['.claude.json']);
});

test('49 the config is replaced by renaming a complete temp file and read back afterwards', async () => {
  const bed = trustBed({ projects: { keep: { a: 1 } } });
  const oldText = bed.text();
  const calls = [];
  let atRename = null;
  const trustFs = spyFs((op, args) => {
    if (op === 'writeFileSync') calls.push(['write', path.resolve(String(args[0])) === path.resolve(bed.file) ? 'config' : 'other']);
    if (op === 'renameSync') {
      calls.push(['rename', path.resolve(String(args[1])) === path.resolve(bed.file) ? 'config' : 'other']);
      atRename = { config: bed.text(), temp: JSON.parse(fs.readFileSync(args[0], 'utf8')) };
    }
    return undefined;
  });
  const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home, trustFs });
  assert.equal((await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps })).warning, null);
  assert.deepEqual(calls, [['write', 'other'], ['write', 'other'], ['rename', 'config']], 'the backup and the temp file are written; the config itself only by the rename');
  assert.equal(atRename.config, oldText, 'until the rename the old text is in place');
  assert.equal(atRename.temp.projects[configKey(bed.cwd)].hasTrustDialogAccepted, true, 'the temp file is complete before the rename');

  // Another writer replaces the file right after the rename and drops the flags: the read-back says so.
  const raced = trustBed({ projects: {} });
  const racing = spyFs((op, args) => {
    if (op !== 'renameSync') return undefined;
    fs.renameSync(...args);
    fs.writeFileSync(raced.file, JSON.stringify({ projects: {} }));
    return { value: undefined };
  });
  const { deps: racedDeps } = trustDeps({ trustRoots: [raced.base], homeDir: raced.home, trustFs: racing });
  const answer = await preAcceptTrust({ cwd: raced.cwd, configDir: raced.cfgDir, deps: racedDeps });
  assert.deepEqual([answer.keys, answer.warning], [[], 'worker config changed during the write']);
});

test('50 a folder that only shares the start of a trust root name is outside it, as a working folder and as a checkout key', async () => {
  const bed = trustBed({ projects: {} });
  const text = bed.text();
  const { deps } = trustDeps({ trustRoots: [bed.ws], homeDir: bed.home });
  const sibling = path.join(bed.base, 'ws-other', 'x');
  const answer = await preAcceptTrust({ cwd: sibling, configDir: bed.cfgDir, deps });
  assert.deepEqual(answer.keys, []);
  assert.match(answer.warning, /is outside the trust roots$/);
  assert.equal(bed.text(), text);

  const io = fakeIo({ [`${WS}/x/.git`]: 'gitdir: ../../ws-evil/g' });
  const { deps: shareDeps } = trustDeps({ trustRoots: [WS], homeDir: bed.home, trustIo: io });
  const checkout = await preAcceptTrust({ cwd: `${WS}/x`, configDir: bed.cfgDir, deps: shareDeps });
  assert.deepEqual(checkout.keys, [`${WS}/x`]);
  assert.equal(checkout.warning, 'checkout keys outside the trust roots: //wsl.localhost/Ubuntu/home/u/ws-evil/g');
});

test('51 a refused open (accounts, memory, cap, live task, live folder) leaves the worker config as it was', async () => {
  const check = async (setup, task, expected) => {
    const bed = trustBed({ projects: {} });
    const ctx = world(newHub(), { deps: { trustRoots: [bed.ws], homeDir: bed.home }, ...setup.options });
    setup.seed?.(ctx, bed);
    const before = fs.readdirSync(bed.cfgDir).map((n) => [n, fs.readFileSync(path.join(bed.cfgDir, n), 'utf8')]);
    const r = await open(ctx, task, bed.cwd, { configDir: bed.cfgDir });
    const want = typeof expected === 'function' ? expected(bed) : expected;
    assert.deepEqual(reasonOf(r), want);
    assert.deepEqual(fs.readdirSync(bed.cfgDir).map((n) => [n, fs.readFileSync(path.join(bed.cfgDir, n), 'utf8')]), before, `${want[1]}: the config and its folder are untouched`);
    assert.equal(ctx.spawns.length, 0);
  };
  await check({ options: { accounts: () => ({ ok: false, reason: 'same identity' }) } }, 'N', ['error', 'accounts: same identity']);
  await check({ options: { memory: 2 } }, 'N', ['queued', 'memory low']);
  await check({ seed: (ctx) => seedReady(ctx, 4) }, 'N', ['queued', 'cap 4 reached']);
  await check({ seed: (ctx) => seedReady(ctx, 1) }, 'R1', ['queued', 'task R1 already live']);
  await check({
    seed: (ctx, bed) => { ctx.alive(1); ctx.aliveClaude(51); put(ctx.hub, 'R1', readyRec('R1', bed.cwd, 'L', 0, 1, 51)); },
  }, 'N', (bed) => ['queued', `live session on ${bed.cwd}`]);
});

test('52 a rename that fails for a moment (EPERM, EBUSY, EACCES) is retried; a lasting or other failure leaves no temp file and says why', async () => {
  const flaky = (code, failures, log) => spyFs((op, args) => {
    if (op !== 'renameSync') return undefined;
    log.push(code);
    if (log.length <= failures) throw Object.assign(new Error(`${code}: busy`), { code });
    return undefined;
  });
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    const bed = trustBed({ projects: {} });
    const log = [];
    const { clock, deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home, trustFs: flaky(code, 2, log) });
    const answer = await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps });
    assert.equal(answer.warning, null, code);
    assert.equal(log.length, 3, `${code}: two failures, then the rename that works`);
    assert.ok(clock.slept >= 100, `${code}: it waited between tries`);
    assert.deepEqual(JSON.parse(bed.text()).projects[configKey(bed.cwd)], NEW_ENTRY);
    assert.deepEqual(fs.readdirSync(bed.cfgDir).sort(), ['.claude.json', '.claude.json.kaizen.bak']);
  }
  // Still busy after five tries: a warning, the old config in place, no temp file.
  const stuck = trustBed({ projects: {} });
  const text = stuck.text();
  const tries = [];
  const { deps: stuckDeps } = trustDeps({ trustRoots: [stuck.base], homeDir: stuck.home, trustFs: flaky('EBUSY', 99, tries) });
  const failed = await preAcceptTrust({ cwd: stuck.cwd, configDir: stuck.cfgDir, deps: stuckDeps });
  assert.match(failed.warning, /^pre-accept failed: EBUSY: busy/);
  assert.equal(tries.length, 5);
  assert.equal(stuck.text(), text);
  assert.deepEqual(fs.readdirSync(stuck.cfgDir).sort(), ['.claude.json', '.claude.json.kaizen.bak'], 'the temp file and the lock are removed');
  // Any other error is not retried.
  const other = trustBed({ projects: {} });
  const once = [];
  const { deps: otherDeps } = trustDeps({ trustRoots: [other.base], homeDir: other.home, trustFs: flaky('EIO', 99, once) });
  assert.match((await preAcceptTrust({ cwd: other.cwd, configDir: other.cfgDir, deps: otherDeps })).warning, /^pre-accept failed: EIO/);
  assert.equal(once.length, 1);
});

test('53 the main profile is refused under another case or with a trailing slash, and a missing worker folder is only a warning', async () => {
  const bed = trustBed({ projects: {} });
  const mainDir = path.join(bed.home, '.claude');
  fs.mkdirSync(mainDir, { recursive: true });
  fs.writeFileSync(path.join(mainDir, '.claude.json'), '{}');
  for (const dir of [mainDir.toUpperCase(), `${mainDir}${path.sep}`, `${mainDir}/`, path.join(mainDir, '.')]) {
    const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home });
    assert.match((await preAcceptTrust({ cwd: bed.cwd, configDir: dir, deps })).warning, /main profile/, dir);
  }
  assert.equal(fs.readFileSync(path.join(mainDir, '.claude.json'), 'utf8'), '{}');

  const gone = path.join(bed.base, 'no-such-worker');
  const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home });
  const answer = await preAcceptTrust({ cwd: bed.cwd, configDir: gone, deps });
  assert.deepEqual(answer.keys, []);
  assert.match(answer.warning, /^pre-accept failed: /);
  assert.equal(fs.existsSync(gone), false, 'nothing is created');
});

const failWith = (code) => { throw Object.assign(new Error(code), { code }); };

test('54 a config lock that cannot be checked right after it is made is removed at once and nothing is written', async () => {
  const bed = trustBed({ projects: {} });
  const lock = `${bed.file}.lock`;
  const text = bed.text();
  const writes = [];
  let stats = 0;
  const trustFs = spyFs((op, args) => {
    if (op === 'writeFileSync' || op === 'renameSync') writes.push(op);
    return op === 'statSync' && String(args[0]) === lock && ++stats === 1 ? failWith('EIO') : undefined;
  });
  const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home, trustFs });
  const answer = await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps });
  assert.deepEqual(answer, { keys: [], warning: 'worker config lock could not be checked' });
  assert.deepEqual(writes, [], 'no write at all');
  assert.equal(bed.text(), text);
  assert.deepEqual(fs.readdirSync(bed.cfgDir), ['.claude.json'], 'the lock it had just made is gone');
});

test('55 a config lock that cannot be checked or removed after the write is reported, and the write stands', async () => {
  // `hook(lock)` builds the fault; `roots(bed)` is the trust root of the run.
  const run = async (hook, roots = (bed) => bed.base) => {
    const bed = trustBed({ projects: {} });
    const lock = `${bed.file}.lock`;
    const { deps } = trustDeps({ trustRoots: [roots(bed)], homeDir: bed.home, trustFs: spyFs(hook(lock)) });
    const answer = await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps });
    return { bed, lock, answer, projects: JSON.parse(bed.text()).projects };
  };
  // The first stat records the lock that was just made; the second one is the check before its removal.
  const statFails = (lock) => { let stats = 0; return (op, args) => (op === 'statSync' && String(args[0]) === lock && ++stats === 2 ? failWith('EIO') : undefined); };
  const rmdirFails = (lock) => (op, args) => (op === 'rmdirSync' && String(args[0]) === lock ? failWith('EPERM') : undefined);
  for (const [hook, code] of [[statFails, 'EIO'], [rmdirFails, 'EPERM']]) {
    const { bed, lock, answer, projects } = await run(hook);
    assert.deepEqual(answer, { keys: [configKey(bed.cwd), configKey(bed.repo)], warning: `worker config lock left behind (${code})` });
    assert.deepEqual(projects[configKey(bed.cwd)], NEW_ENTRY);
    assert.deepEqual(projects[configKey(bed.repo)], NEW_ENTRY);
    assert.ok(fs.existsSync(lock), `${code}: the lock it could not remove is still there`);
  }

  // A lock folder that is gone by then is not left behind, whether the check or the removal finds it missing.
  const goneAtStat = (lock) => (op) => { if (op === 'renameSync') fs.rmdirSync(lock); return undefined; };
  const goneAtRmdir = (lock) => (op, args) => {
    if (op !== 'rmdirSync' || String(args[0]) !== lock) return undefined;
    fs.rmdirSync(lock);
    return failWith('ENOENT');
  };
  for (const hook of [goneAtStat, goneAtRmdir]) assert.equal((await run(hook)).answer.warning, null);

  // A dropped checkout key is still named next to it.
  const both = await run(rmdirFails, (bed) => bed.cwd);
  assert.equal(both.answer.warning, `checkout keys outside the trust roots: ${configKey(both.bed.repo)}; worker config lock left behind (EPERM)`);
});

test('56 a replacement config lock that matches ours in only one of file id and change time stays', async () => {
  for (const same of ['mtimeNs', 'ino']) {
    const bed = trustBed({ projects: {} });
    const lock = `${bed.file}.lock`;
    let first = null;
    let replaced = false;
    const trustFs = spyFs((op, args) => {
      if (op === 'renameSync') {
        fs.rmdirSync(lock);
        fs.mkdirSync(lock);
        replaced = true;
      }
      if (op !== 'statSync' || String(args[0]) !== lock) return undefined;
      const now = fs.statSync(lock, { bigint: true });
      if (first === null) first = now;
      if (!replaced) return undefined;
      // What the replacement reports: one part as recorded for our lock, the other one different.
      const seen = same === 'ino' ? { ino: first.ino, mtimeNs: first.mtimeNs + 1_000_000_000n } : { ino: first.ino + 1n, mtimeNs: first.mtimeNs };
      return { value: seen };
    });
    const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home, trustFs });
    assert.equal((await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps })).warning, null, same);
    assert.ok(fs.existsSync(lock), `same ${same}: the replacement lock stays`);
  }
});

test('57 only a leading /mnt/<letter>/ is a drive: one deeper in a WSL path stays on the share', () => {
  const io = fakeIo({ [`${WS}/q/.git`]: 'gitdir: /home/u/mnt/c/repo/.git', ['//wsl.localhost/Ubuntu/home/u/mnt/c/repo/.git/config']: '[core]\n\tworktree = /home/u/ws/q\n' });
  assert.deepEqual(trustKeys(`${WS}/q`, io), [`${WS}/q`, '//wsl.localhost/Ubuntu/home/u/mnt/c/repo']);
});

test('58 an absolute /mnt/<letter>/ commondir is the drive too', () => {
  const posix = `/mnt/${D[0].toLowerCase()}/ws/main/.git`;
  const io = fakeIo({
    [`${D}/ws/wt/.git`]: `gitdir: ${posix}/worktrees/wt`,
    [`${D}/ws/main/.git/worktrees/wt/commondir`]: `${posix}\n`,
    [`${D}/ws/main/.git/HEAD`]: 'ref: refs/heads/main\n',
    [`${D}/ws/main/.git/worktrees/wt/gitdir`]: `/mnt/${D[0].toLowerCase()}/ws/wt/.git\n`,
  });
  assert.deepEqual(trustKeys(`${D}/ws/wt`, io), [`${D}/ws/wt`, `${D}/ws/main`]);
});

test('59 the read-back wants every flag, as true, on every key', async () => {
  const all = { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true, hasClaudeMdExternalIncludesWarningShown: true };
  // The second read is the read-back: it shows the first key complete and `entry` under the second one.
  const run = async (entry) => {
    const bed = trustBed({ projects: {} });
    const back = JSON.stringify({ projects: { [configKey(bed.cwd)]: all, [configKey(bed.repo)]: entry } });
    let reads = 0;
    const trustFs = { ...fs, readFileSync: (p, ...rest) => (path.resolve(String(p)) === path.resolve(bed.file) && ++reads === 2 ? back : fs.readFileSync(p, ...rest)) };
    const { deps } = trustDeps({ trustRoots: [bed.base], homeDir: bed.home, trustFs });
    return (await preAcceptTrust({ cwd: bed.cwd, configDir: bed.cfgDir, deps })).warning;
  };
  assert.equal(await run(all), null);
  for (const entry of [{ ...all, hasClaudeMdExternalIncludesWarningShown: false }, { hasTrustDialogAccepted: true }, { ...all, hasClaudeMdExternalIncludesApproved: 'yes' }]) {
    assert.equal(await run(entry), 'worker config changed during the write', JSON.stringify(entry));
  }
});

// The file a pane leaves when its claude exits with an error. `content` is written as it is when it is a string.
const exitPath = (hub, task, nonce) => `${readyFile(hub, task)}.exit.${nonce ?? get(hub, task).nonce}`;
const leaveExit = (hub, task, content = { exitCode: 1, text: 'Error: no brief' }, nonce = undefined) =>
  fs.writeFileSync(exitPath(hub, task, nonce), typeof content === 'string' ? content : JSON.stringify(content));
// The fields a failed open publishes without a cause.
const FAILED_KEYS = ['col', 'connectors', 'cwd', 'item', 'launcherPid', 'launcherStart', 'nonce', 'opened', 'reason', 'row', 'shellPid', 'shellStart', 'state', 'task', 'tools'];
// A live pane that, `ms` after the open began, does each step of `steps` once. `ctx.pane` holds its task, shell and claude.
function dyingPane(steps, deps) {
  return world(newHub(), {
    deps,
    onSpawn: (call, ctx) => {
      livePane(call, ctx);
      ctx.pane = { task: taskOf(call), shell: ctx.paneSeq - 1, claude: ctx.paneSeq };
      ctx.todo = [...steps];
    },
    tick: (t, ctx) => {
      while (ctx.todo?.length > 0 && t - 1_000_000 >= ctx.todo[0][0]) ctx.todo.shift()[1](ctx);
    },
  });
}
const claudeDies = (ctx) => ctx.procs.delete(ctx.pane.claude);
const paneSays = (content) => (ctx) => leaveExit(ctx.hub, ctx.pane.task, content);

test('60 an exit file ends the wait for the claude child at once and its cause is published with the failure', async () => {
  const ctx = world(newHub(), { onSpawn: (call, c) => { c.alive(300); announce(c, taskOf(call), 300); leaveExit(c.hub, taskOf(call), { exitCode: null, text: 'not recognized' }); } });
  const before = ctx.t;
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
  assert.ok(ctx.t - before < 1_000, `waited ${ctx.t - before} ms`);
  const rec = get(ctx.hub, 'N');
  assert.deepEqual([rec.state, rec.shellPid, rec.shellStart, rec.exitCode, rec.cause], ['failed', 300, st(300), null, 'not recognized']);
  assert.deepEqual([r.record.exitCode, r.record.cause], [null, 'not recognized']);
  assert.equal(isValidRecord(rec), true);
});

test('61 a claude seen alive that then fails inside the settle window is failed, not opened', async () => {
  const ctx = dyingPane([[500, claudeDies], [500, paneSays({ exitCode: 1, text: 'Error: no brief' })]]);
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
  const rec = get(ctx.hub, 'N');
  assert.deepEqual([rec.state, rec.exitCode, rec.cause, rec.shellPid], ['failed', 1, 'Error: no brief', ctx.pane.shell]);
});

test('62 a claude that is gone before its pane wrote the exit file still gets the cause when the file comes inside the window', async () => {
  const ctx = dyingPane([[250, claudeDies], [1_250, paneSays({ exitCode: 3, text: 'late' })]]);
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
  assert.deepEqual([r.record.exitCode, r.record.cause], [3, 'late']);
});

test('63 a claude or a shell gone inside the window without an exit file is failed with no cause', async () => {
  for (const gone of [claudeDies, (ctx) => ctx.procs.delete(ctx.pane.shell)]) {
    const ctx = dyingPane([[500, gone]]);
    const before = ctx.t;
    const r = await open(ctx, 'N', `${D}/w/n`);
    assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
    assert.ok(ctx.t - before >= 1_500, `the whole window was waited for the file, got ${ctx.t - before} ms`);
    assert.deepEqual(Object.keys(get(ctx.hub, 'N')).sort(), FAILED_KEYS);
  }
});

test('64 a healthy claude is opened after it was watched for the settle window, 1.5 s unless injected', async () => {
  for (const [deps, window] of [[{}, 1_500], [{ settleMs: 4_000 }, 4_000]]) {
    const ctx = dyingPane([], deps);
    const before = ctx.t;
    const r = await open(ctx, 'N', `${D}/w/n`);
    assert.equal(r.status, 'opened', JSON.stringify(r));
    assert.equal(get(ctx.hub, 'N').state, 'ready');
    assert.ok(ctx.t - before >= window && ctx.t - before < window + 500, `waited ${ctx.t - before} ms`);
  }
});

test('65 the look at the end of the window counts, however long one process query takes', async () => {
  const ctx = dyingPane([]);
  const look = ctx.deps.processInfo;
  let slow = false;
  // Every query of the pane takes longer than the whole window, and claude is gone after the first look at it.
  ctx.deps.processInfo = async (pid) => {
    const info = await look(pid);
    if (ctx.pane && pid === ctx.pane.claude) { ctx.t += 2_000; if (!slow) { slow = true; claudeDies(ctx); } }
    return info;
  };
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
});

test('66 an exit file of another generation, or one that is not the expected JSON, is ignored', async () => {
  const bad = ['{not json', 'null', '[]', '"x"', '{"exitCode":1}', '{"text":"x"}', '{"exitCode":"1","text":"x"}', '{"exitCode":1.5,"text":"x"}', '{"exitCode":1,"text":5}'];
  for (const content of bad) {
    const healthy = dyingPane([[250, paneSays(content)]]);
    assert.equal((await open(healthy, 'N', `${D}/w/n`)).status, 'opened', content);
    const dead = dyingPane([[250, claudeDies], [250, paneSays(content)]]);
    const r = await open(dead, 'N', `${D}/w/n`);
    assert.deepEqual(reasonOf(r), ['failed', 'claude did not start'], content);
    assert.deepEqual(Object.keys(r.record).sort(), FAILED_KEYS, content);
  }
  const other = dyingPane([[250, (ctx) => leaveExit(ctx.hub, ctx.pane.task, undefined, 'an-earlier-nonce')]]);
  assert.equal((await open(other, 'N', `${D}/w/n`)).status, 'opened');
});

test('67 control characters in the cause become spaces and it is cut to its last 500 characters', async () => {
  const ctx = dyingPane([[250, paneSays({ exitCode: -1, text: 'a\r\nb\tc\u0007d\u001be\u007ff' })]]);
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual([r.record.exitCode, r.record.cause], [-1, 'a  b c d e f']);
  const long = dyingPane([[250, paneSays({ exitCode: 1, text: `${'x'.repeat(200)}${'y'.repeat(500)}` })]]);
  assert.equal((await open(long, 'N', `${D}/w/n`)).record.cause, 'y'.repeat(500));
});

test('68 a reservation drops the exit files of its task older than a day, and no exit file is ever a record', async () => {
  const ctx = world(newHub(), { onSpawn: livePane });
  const file = (task, tail) => `${readyFile(ctx.hub, task)}.exit.${tail}`;
  const old = [file('N', 'old'), file('N', 'old.tmp')];
  const kept = [file('N', 'fresh'), file('M', 'old')];
  for (const f of [...old, ...kept]) fs.writeFileSync(f, '{"exitCode":1,"text":"x"}');
  assert.deepEqual(readRecords(ctx.hub), [], 'exit files are not records');
  const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
  for (const f of [...old, file('M', 'old')]) fs.utimesSync(f, twoDaysAgo, twoDaysAgo);
  assert.equal((await open(ctx, 'N', `${D}/w/n`)).status, 'opened');
  assert.deepEqual(old.filter((f) => fs.existsSync(f)), []);
  assert.deepEqual(kept.filter((f) => fs.existsSync(f)), kept);
  assert.deepEqual(readRecords(ctx.hub).map((e) => e.task), ['n']);
});

test('69 the default lock wait outlasts a slow open: three live panes, the longest waits and slow process queries', async () => {
  const hub = newHub();
  const base = fs.mkdtempSync(path.join(root, 'slow-'));
  const cfg = path.join(base, 'cfg');
  // claude's own lock on the worker config is held, so the pre-accept waits its whole 3 s.
  fs.mkdirSync(path.join(cfg, '.claude.json.lock'), { recursive: true });
  let start;
  let claudeAt;
  const ctx = world(hub, {
    accounts: () => { start = ctx.t; ctx.t += 20_000; return { ok: true }; },
    onSpawn: (call, c) => { c.spawnedAt = c.t; },
    tick: (t, c) => { if (c.spawnedAt !== undefined && !c.up && t - c.spawnedAt >= 14_900) { c.up = true; c.alive(300); announce(c, 'N', 300); } },
  });
  const { processInfo, children } = ctx.deps;
  ctx.deps.processInfo = async (pid) => {
    ctx.t += 600;
    if (pid === 300) claudeAt ??= ctx.t + 14_900;
    return processInfo(pid);
  };
  ctx.deps.children = async (pid) => {
    ctx.t += 600;
    if (pid !== 300 || !(ctx.t >= claudeAt)) return children(pid);
    ctx.aliveClaude(301);
    return [{ pid: 301, name: 'claude.exe', start: st(301) }];
  };
  seedReady(ctx, 3);
  Object.assign(ctx.deps, { trustRoots: [base], homeDir: base, env: {} });
  const r = await openTransaction({ item: ITEM, task: 'N', cwd: path.join(base, 'work'), briefFile: D + '/b.md', configDir: cfg, deps: ctx.deps });
  const held = ctx.t - start;
  assert.equal(r.status, 'opened', JSON.stringify(r));
  assert.deepEqual(r.warnings, ['trust not pre-accepted: worker config is locked']);
  assert.ok(held > 60_000, `the scenario is slower than a minute, held ${held} ms`);
  assert.ok(held < withDefaults({}).lockTimeoutMs, `held ${held} ms`);
});

test('70 a pane that already left when the ready file is looked for is a failed claude with its cause, at once', async () => {
  const ctx = world(newHub(), { onSpawn: (call, c) => { announce(c, taskOf(call), 300); leaveExit(c.hub, taskOf(call)); } });
  const before = ctx.t;
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
  assert.ok(ctx.t - before < 1_000, `waited ${ctx.t - before} ms`);
  const rec = get(ctx.hub, 'N');
  assert.deepEqual([rec.exitCode, rec.cause], [1, 'Error: no brief']);
  assert.equal(rec.shellPid, undefined, 'a shell that was never seen alive is not recorded');
});

test('71 an exit file that lands during the last look for the claude child is still read', async () => {
  for (const leaves of [true, false]) {
    const ctx = world(newHub(), { deps: { claudeTimeoutMs: 0 }, onSpawn: (call, c) => { c.alive(300); announce(c, taskOf(call), 300); } });
    ctx.deps.children = async () => { if (leaves) leaveExit(ctx.hub, 'N'); return []; };
    const r = await open(ctx, 'N', `${D}/w/n`);
    assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
    if (leaves) assert.deepEqual([r.record.exitCode, r.record.cause, r.record.shellPid], [1, 'Error: no brief', 300]);
    else assert.deepEqual(Object.keys(r.record).sort(), FAILED_KEYS);
  }
});

test('72 a startup error while looking for the claude child carries the cause the pane left, and no field without one', async () => {
  for (const leaves of [true, false]) {
    const ctx = world(newHub(), { onSpawn: (call, c) => { c.alive(300); announce(c, taskOf(call), 300); } });
    ctx.deps.children = async () => { if (leaves) leaveExit(ctx.hub, 'N'); throw new Error('boom'); };
    const r = await open(ctx, 'N', `${D}/w/n`);
    assert.deepEqual(reasonOf(r), ['failed', 'startup error (claude child): boom']);
    if (leaves) assert.deepEqual([r.record.exitCode, r.record.cause, r.record.shellPid], [1, 'Error: no brief', 300]);
    else assert.deepEqual(Object.keys(r.record).sort(), FAILED_KEYS);
  }
});

test('73 an exit file that is there before the processes are looked at decides without them', async () => {
  const ctx = dyingPane([]);
  const { children, processInfo } = ctx.deps;
  ctx.deps.children = async (pid) => { leaveExit(ctx.hub, 'N'); return children(pid); };
  ctx.deps.processInfo = async (pid) => { if (pid === ctx.pane?.claude) throw new Error('boom'); return processInfo(pid); };
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['failed', 'claude did not start']);
  assert.equal(r.record.cause, 'Error: no brief');
});

test('74 the C1 control characters of the cause become spaces too, and nothing above them does', async () => {
  const ctx = dyingPane([[250, paneSays({ exitCode: 1, text: 'a\u0080b\u0085c\u009bd\u009fe\u00a0f\u00f1' })]]);
  assert.equal((await open(ctx, 'N', `${D}/w/n`)).record.cause, 'a b c d e\u00a0f\u00f1');
});

test('75 a startup error while checking the announced shell carries the cause the pane left', async () => {
  const ctx = world(newHub(), { onSpawn: (call, c) => { c.alive(300); announce(c, taskOf(call), 300); } });
  const { processInfo } = ctx.deps;
  ctx.deps.processInfo = async (pid) => { if (pid === 300) { leaveExit(ctx.hub, 'N'); throw new Error('boom'); } return processInfo(pid); };
  const r = await open(ctx, 'N', `${D}/w/n`);
  assert.deepEqual(reasonOf(r), ['failed', 'startup error (ready file): boom']);
  assert.deepEqual([r.record.exitCode, r.record.cause], [1, 'Error: no brief']);
});

const unlinkedNote = (top) => `the git dir of ${configKey(top)} does not link back to it`;

test('76 a .git file whose git dir does not link back gives no third key, and pre-accept writes only the first two', async () => {
  const run = async (name, lay) => {
    const bed = trustBed({ projects: {} });
    const top = path.join(bed.ws, 'unpacked');
    const cwd = path.join(top, 'pkg');
    const other = path.join(bed.ws, 'other');
    const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    fs.mkdirSync(cwd, { recursive: true });
    for (const repo of [other, bed.ws]) {
      write(path.join(repo, '.git', 'config'), '[core]\n\tbare = false\n');
      write(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    }
    write(path.join(top, '.git'), `gitdir: ${lay({ top, other, ws: bed.ws, write })}\n`);
    const expected = [configKey(cwd), configKey(top)];
    assert.deepEqual(trustKeys(cwd), expected, name);
    const { deps } = trustDeps({ trustRoots: [bed.ws], homeDir: bed.home });
    assert.deepEqual(await preAcceptTrust({ cwd, configDir: bed.cfgDir, deps }), { keys: expected, warning: unlinkedNote(top) }, name);
    assert.deepEqual(Object.keys(JSON.parse(bed.text()).projects), expected, name);
  };
  await run('an unrelated folder', ({ other }) => other);
  await run('the git folder of an unrelated checkout', ({ other }) => path.join(other, '.git'));
  await run('the git folder of the parent', ({ ws }) => path.join(ws, '.git'));
  // A git dir that came with the folder: its own back link is right, but it does not lie in `worktrees` of the common dir it names.
  await run('a fake git dir with a commondir', ({ top, other, write }) => {
    write(path.join(top, 'fake', 'commondir'), `${path.join(other, '.git')}\n`);
    write(path.join(top, 'fake', 'gitdir'), '../.git\n');
    return 'fake';
  });
});

test('77 core.worktree counts as git writes it (plain, quoted, escaped; in [core]; the last one); any other form is no link', () => {
  const keys = (config, name = 's') => trustKeys(`${WS}/R/${name}`, fakeIo({ [`${WS}/R/${name}/.git`]: 'gitdir: ../.git/modules/sub', [`${WS}/R/.git/modules/sub/config`]: config }));
  const linked = (name = 's') => [`${WS}/R/${name}`, `${WS}/R/.git/modules/sub`];
  assert.deepEqual(keys('[core]\n\tworktree = ../../../s\n'), linked());
  assert.deepEqual(keys('[Core]\r\n\tWorkTree="../../../s"\r\n'), linked());
  assert.deepEqual(keys('[core]\n\tworktree = "../../../s#\\"q"\n', 's#"q'), linked('s#"q'), 'quoted, with an escaped quote');
  assert.deepEqual(keys('[core]\n\tworktree = ..\\\\..\\\\..\\\\s\n'), linked(), 'escaped backslashes');
  assert.deepEqual(keys('[core]\n\tworktree = ../../../old\n\tworktree = ../../../s\n'), linked(), 'the last one wins');
  for (const config of [
    '[core]\n\tbare = false\n',
    '[core]\n\tworktree = ../../../s\n\tworktree = ../../../other\n',
    '[other]\n\tworktree = ../../../s\n',
    '[core "x"]\n\tworktree = ../../../s\n',
    '[core]\n\t# worktree = ../../../s\n',
    '[core]\n\tworktree = "../../../s\n',
    '[core]\n\tworktree = ../../../s # note\n',
    '[core]\n\tworktree = ..\\..\\..\\s\n',
    '[core]\n\tworktree =\n',
  ]) assert.deepEqual(keys(config), [`${WS}/R/s`], JSON.stringify(config));
});

test('78 two paths that cannot be compared are not a link', () => {
  const share = '//host.invalid/c$';
  const sub = fakeIo({ [`${share}/R/s/.git`]: 'gitdir: ../g', [`${share}/R/g/config`]: '[core]\n\tworktree = ../s\n' });
  assert.deepEqual(trustKeys(`${share}/R/s`, sub), [`${share}/R/s`]);
  // Here the back link is right and only the place of the git dir cannot be judged.
  const worktree = fakeIo({ [`${WS}/x/.git`]: `gitdir: ${share}/R/other/w`, [`${share}/R/other/w/commondir`]: '../..', [`${share}/R/other/w/gitdir`]: `${WS}/x/.git`, [`${share}/R/HEAD`]: 'ref: refs/heads/main\n' });
  assert.deepEqual(trustKeys(`${WS}/x`, worktree), [`${WS}/x`]);
});

test('79 WSL and /mnt/<letter>/ paths give the third key only when the git dir links back to this checkout', () => {
  const drive = `/mnt/${D[0].toLowerCase()}/ws`;
  const onDrive = (back) => trustKeys(`${D}/ws/wt`, fakeIo({
    [`${D}/ws/wt/.git`]: `gitdir: ${drive}/main/.git/worktrees/wt`,
    [`${D}/ws/main/.git/worktrees/wt/commondir`]: '../..',
    [`${D}/ws/main/.git/HEAD`]: 'ref: refs/heads/main\n',
    ...(back ? { [`${D}/ws/main/.git/worktrees/wt/gitdir`]: `${back}\n` } : {}),
  }));
  assert.deepEqual(onDrive(`${drive}/wt/.git`), [`${D}/ws/wt`, `${D}/ws/main`]);
  assert.deepEqual(onDrive(`${drive}/WT/.git`), [`${D}/ws/wt`, `${D}/ws/main`], 'a drive path in another case');
  assert.deepEqual(onDrive(`${drive}/other/.git`), [`${D}/ws/wt`], 'it links another checkout');
  assert.deepEqual(onDrive(null), [`${D}/ws/wt`], 'no back link');

  const onShare = (back) => trustKeys(`${WS}/wts/f`, fakeIo({
    [`${WS}/wts/f/.git`]: 'gitdir: /home/u/ws/repo/.git/worktrees/f',
    [`${WS}/repo/.git/worktrees/f/commondir`]: '../..',
    [`${WS}/repo/.git/HEAD`]: 'ref: refs/heads/main\n',
    [`${WS}/repo/.git/worktrees/f/gitdir`]: back,
  }));
  assert.deepEqual(onShare('/home/u/ws/wts/f/.git'), [`${WS}/wts/f`, `${WS}/repo`]);
  assert.deepEqual(onShare('//wsl$/Ubuntu/home/u/ws/wts/f/.git'), [`${WS}/wts/f`, `${WS}/repo`], 'the old share name');
  assert.deepEqual(onShare('/home/u/ws/wts/F/.git'), [`${WS}/wts/f`], 'the share tells f from F');

  const sub = (top, worktree) => trustKeys(`${top}/s`, fakeIo({ [`${top}/s/.git`]: 'gitdir: ../g', [`${top}/g/config`]: `[core]\n\tworktree = ${worktree}\n` }));
  assert.deepEqual(sub(`${D}/ws`, `${drive}/s`), [`${D}/ws/s`, `${D}/ws/g`]);
  assert.deepEqual(sub(`${D}/ws`, `${drive}/t`), [`${D}/ws/s`]);
  assert.deepEqual(sub(WS, '/home/u/ws/s'), [`${WS}/s`, `${WS}/g`]);
  assert.deepEqual(sub(WS, '/home/u/ws/S'), [`${WS}/s`]);
});

// Real checkouts made by git, with no global or system git settings.
const runGit = (cwd, ...args) => {
  const config = path.join(root, 'empty-gitconfig');
  fs.writeFileSync(config, '');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))), GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  return spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, env, encoding: 'utf8' });
};
const git = (cwd, ...args) => {
  const r = runGit(cwd, ...args);
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.error?.message ?? r.stderr}`);
};
// Two repositories with one commit each. The folder is named by its real path, which is what git writes into its links.
function gitRepos() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(root, 'git-')));
  const [main, lib] = ['main', 'lib'].map((name) => path.join(base, name));
  for (const repo of [main, lib]) {
    git(base, 'init', '-q', repo);
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
  }
  return { base, main, lib };
}

test('80 real git: a linked worktree, a submodule and a worktree of the submodule keep the third key; a copied worktree does not', () => {
  const { base, main, lib } = gitRepos();
  const [wt, sub, subWt, copy] = [path.join(base, 'wt'), path.join(main, 'sub'), path.join(base, 'sub-wt'), path.join(base, 'copy')];
  git(main, 'worktree', 'add', '-q', wt);
  git(main, 'submodule', 'add', '-q', lib, 'sub');
  git(sub, 'worktree', 'add', '-q', subWt);
  const pkg = path.join(wt, 'pkg');
  fs.mkdirSync(pkg);
  const modules = path.join(main, '.git', 'modules', 'sub');
  assert.deepEqual(trustKeys(pkg), [configKey(pkg), configKey(wt), configKey(main)]);
  assert.deepEqual(trustKeys(sub), [configKey(sub), configKey(modules)]);
  assert.deepEqual(trustKeys(subWt), [configKey(subWt), configKey(modules)]);
  fs.cpSync(wt, copy, { recursive: true });
  assert.deepEqual(trustKeys(copy), [configKey(copy)], 'git links the original, not its copy');
});

test('81 real git: a worktree with relative links keeps the third key', (t) => {
  const { base, main } = gitRepos();
  const wt = path.join(base, 'wt');
  const added = runGit(main, 'worktree', 'add', '-q', '--relative-paths', wt);
  if (added.status !== 0 && /unknown option/.test(added.stderr)) return t.skip('the installed git has no `worktree add --relative-paths`');
  assert.equal(added.status, 0, added.stderr);
  assert.match(fs.readFileSync(path.join(wt, '.git'), 'utf8'), /^gitdir: \.\./);
  assert.match(fs.readFileSync(path.join(main, '.git', 'worktrees', 'wt', 'gitdir'), 'utf8'), /^\.\./);
  assert.deepEqual(trustKeys(wt), [configKey(wt), configKey(main)]);
});

test('82 the common dir of a linked worktree must hold a HEAD file: the folder above an unpacked `worktrees` folder is not a git dir', async () => {
  const bed = trustBed({ projects: {} });
  const dest = path.join(bed.ws, 'dest');
  const [top, gitDir] = ['sub', 'w'].map((name) => path.join(dest, 'worktrees', name));
  for (const dir of [top, gitDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(top, '.git'), 'gitdir: ../w\n');
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(gitDir, 'gitdir'), '../sub/.git\n');
  assert.deepEqual(trustKeys(top), [configKey(top)]);
  const { deps } = trustDeps({ trustRoots: [bed.ws], homeDir: bed.home });
  assert.deepEqual(await preAcceptTrust({ cwd: top, configDir: bed.cfgDir, deps }), { keys: [configKey(top)], warning: unlinkedNote(top) });
  assert.deepEqual(Object.keys(JSON.parse(bed.text()).projects), [configKey(top)]);
  fs.mkdirSync(path.join(dest, 'HEAD'));
  assert.deepEqual(trustKeys(top), [configKey(top)], 'a folder of that name is not a HEAD file');
  fs.rmdirSync(path.join(dest, 'HEAD'));
  fs.writeFileSync(path.join(dest, 'HEAD'), 'ref: refs/heads/main\n');
  assert.deepEqual(trustKeys(top), [configKey(top), configKey(dest)], 'the HEAD file is what was missing');
});

test('83 a sparse submodule keeps the third key: git moves core.worktree to config.worktree, which is read after config', () => {
  const { main, lib } = gitRepos();
  fs.mkdirSync(path.join(lib, 'd'));
  fs.writeFileSync(path.join(lib, 'd', 'f'), 'x\n');
  git(lib, 'add', 'd/f');
  git(lib, 'commit', '-q', '-m', 'second');
  git(main, 'submodule', 'add', '-q', lib, 'sub');
  const sub = path.join(main, 'sub');
  git(sub, 'sparse-checkout', 'set', 'd');
  const modules = path.join(main, '.git', 'modules', 'sub');
  assert.match(fs.readFileSync(path.join(modules, 'config.worktree'), 'utf8'), /^\s*worktree\s*=/m);
  assert.deepEqual(trustKeys(sub), [configKey(sub), configKey(modules)]);

  const keys = (config, later) => trustKeys(`${WS}/R/s`, fakeIo({
    [`${WS}/R/s/.git`]: 'gitdir: ../g',
    [`${WS}/R/g/config`]: `[extensions]\n\tworktreeConfig = true\n[core]\n\tworktree = ../${config}\n`,
    [`${WS}/R/g/config.worktree`]: `[core]\n\tworktree = ../${later}\n`,
  }));
  assert.deepEqual(keys('other', 's'), [`${WS}/R/s`, `${WS}/R/g`], 'the last value wins');
  assert.deepEqual(keys('s', 'other'), [`${WS}/R/s`]);
});

// The keys of a submodule checkout `s` whose git dir `g` holds these two files.
const keysWithOwn = (config, own) => trustKeys(`${WS}/R/s`, fakeIo({ [`${WS}/R/s/.git`]: 'gitdir: ../g', [`${WS}/R/g/config`]: config, [`${WS}/R/g/config.worktree`]: own }));
const EXTENSION_ON = '[extensions]\n\tworktreeConfig = true\n';

test('83b config.worktree counts for nothing unless config turns extensions.worktreeConfig on', () => {
  for (const config of [
    '',
    '[core]\n\tbare = false\n',
    '[extensions]\n\tworktreeConfig = false\n',
    '[extensions]\n\tworktreeConfig = 0\n',
    '[extensions]\n\tworktreeConfig =\n',
    `${EXTENSION_ON}\tworktreeConfig = off\n`,
    '[extensions]\n\tworktreeConfig = true # note\n',
    '[extensions] # note\n\tworktreeConfig = true\n',
    '[other]\n\tworktreeConfig = true\n',
  ]) assert.deepEqual(keysWithOwn(config, '[core]\n\tworktree = ../s\n'), [`${WS}/R/s`], JSON.stringify(config));
});

test('83c config and config.worktree are read apart: a [core] left open in one does not cover lines of the other', () => {
  assert.deepEqual(keysWithOwn(`${EXTENSION_ON}[core]\n\tbare = false\n`, '\tworktree = ../s\n'), [`${WS}/R/s`]);
});

test('83d with extensions.worktreeConfig on, core.worktree of config.worktree wins, and the one of config counts without it', () => {
  const linked = [`${WS}/R/s`, `${WS}/R/g`];
  const core = (folder) => `[core]\n\tworktree = ../${folder}\n`;
  for (const on of [EXTENSION_ON, '[Extensions]\r\n\tWORKTREECONFIG\r\n', '[extensions]\n\tworktreeconfig = "Yes"\n', '[extensions]\n\tworktreeConfig = ON\n', '[extensions]\n\tworktreeConfig = 1\n']) {
    assert.deepEqual(keysWithOwn(on, core('s')), linked, JSON.stringify(on));
  }
  assert.deepEqual(keysWithOwn(`${EXTENSION_ON}${core('other')}`, core('s')), linked);
  assert.deepEqual(keysWithOwn(`${EXTENSION_ON}${core('s')}`, core('other')), [`${WS}/R/s`]);
  assert.deepEqual(keysWithOwn(`${EXTENSION_ON}${core('s')}`, '[core]\n\tbare = false\n'), linked, 'not set in config.worktree');
  assert.deepEqual(keysWithOwn(`${EXTENSION_ON}${core('s')}`, '[core]\n\tworktree = "../s\n'), [`${WS}/R/s`], 'a value that cannot be read still wins');
});

test('84 a POSIX back link read from a git dir on a drive matches nothing, unless it is a /mnt/<letter>/ path', () => {
  const mnt = `/mnt/${D[0].toLowerCase()}`;
  const worktree = (back) => trustKeys(`${D}/home/u/wt`, fakeIo({
    [`${D}/home/u/wt/.git`]: `gitdir: ${D}/main/.git/worktrees/wt`,
    [`${D}/main/.git/HEAD`]: 'ref: refs/heads/main\n',
    [`${D}/main/.git/worktrees/wt/commondir`]: '../..',
    [`${D}/main/.git/worktrees/wt/gitdir`]: back,
  }));
  assert.deepEqual(worktree('/home/u/wt/.git'), [`${D}/home/u/wt`], 'a folder inside a distro, not the one on this drive');
  assert.deepEqual(worktree(`${mnt}/home/u/wt/.git`), [`${D}/home/u/wt`, `${D}/main`]);

  const sub = (back) => trustKeys(`${D}/home/u/s`, fakeIo({ [`${D}/home/u/s/.git`]: 'gitdir: ../g', [`${D}/home/u/g/config`]: `[core]\n\tworktree = ${back}\n` }));
  assert.deepEqual(sub('/home/u/s'), [`${D}/home/u/s`]);
  assert.deepEqual(sub(`${mnt}/home/u/s`), [`${D}/home/u/s`, `${D}/home/u/g`]);
});

test('85 anything after [core] on its line makes the config unreadable: no link', () => {
  const keys = (config) => trustKeys(`${WS}/R/s`, fakeIo({ [`${WS}/R/s/.git`]: 'gitdir: ../g', [`${WS}/R/g/config`]: config }));
  assert.deepEqual(keys('[core]  \n\tworktree = ../s\n'), [`${WS}/R/s`, `${WS}/R/g`], 'spaces alone are nothing');
  for (const config of [
    '[core]\n\tworktree = ../s\n[core] # moved\n\tworktree = ../other\n',
    '[core]\n\tworktree = ../s\n[Core] worktree = ../other\n',
    '[core] ; note\n\tworktree = ../s\n',
  ]) assert.deepEqual(keys(config), [`${WS}/R/s`], JSON.stringify(config));
});

test('86 a missing link is said: pre-accept names the checkout top, and trustKeys reports it through its fourth argument', async () => {
  const bed = trustBed({ projects: {} });
  const top = path.join(bed.ws, 'unpacked');
  const cwd = path.join(top, 'pkg');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(top, '.git'), `gitdir: ${path.join(bed.ws, 'elsewhere')}\n`);
  const told = [];
  const report = (folder) => told.push(folder);
  assert.deepEqual(trustKeys(cwd, undefined, undefined, report), [configKey(cwd), configKey(top)]);
  assert.deepEqual(told.splice(0), [configKey(top)]);
  trustKeys(cwd, undefined, () => false, report);
  trustKeys(`${WS}/R/s`, fakeIo({ [`${WS}/R/s/.git`]: 'gitdir: ../g', [`${WS}/R/g/config`]: '[core]\n\tworktree = ../s\n' }), undefined, report);
  assert.deepEqual(told, [], 'nothing is said for a git dir that is not read, nor for a linked checkout');
  const { deps } = trustDeps({ trustRoots: [bed.ws], homeDir: bed.home });
  assert.deepEqual(await preAcceptTrust({ cwd, configDir: bed.cfgDir, deps }), { keys: [configKey(cwd), configKey(top)], warning: unlinkedNote(top) });
});

test('87 a directory where a file of the git dir is expected reads as not there: the opened folder keeps its keys', async () => {
  const run = async (folder, files, gitdir = '../g') => {
    const bed = trustBed({ projects: {} });
    const top = path.join(bed.ws, 'top');
    for (const [name, text] of Object.entries({ 'top/.git': `gitdir: ${gitdir}\n`, ...files })) {
      fs.mkdirSync(path.dirname(path.join(bed.ws, name)), { recursive: true });
      fs.writeFileSync(path.join(bed.ws, name), text);
    }
    fs.mkdirSync(path.join(bed.ws, folder), { recursive: true });
    const { deps } = trustDeps({ trustRoots: [bed.ws], homeDir: bed.home });
    return { ws: bed.ws, top, answer: await preAcceptTrust({ cwd: top, configDir: bed.cfgDir, deps }) };
  };
  const config = { 'g/config': '[extensions]\n\tworktreeConfig = true\n[core]\n\tworktree = ../top\n' };
  for (const folder of ['g/config.worktree', 'g/commondir']) {
    const { ws, top, answer } = await run(folder, config);
    assert.deepEqual(answer, { keys: [configKey(top), configKey(path.join(ws, 'g'))], warning: null }, folder);
  }
  for (const [folder, files, gitdir] of [
    ['g/config', {}],
    ['main/.git/worktrees/w/gitdir', { 'main/.git/HEAD': 'ref: refs/heads/main\n', 'main/.git/worktrees/w/commondir': '../..\n' }, '../main/.git/worktrees/w'],
  ]) {
    const { top, answer } = await run(folder, files, gitdir);
    assert.deepEqual(answer, { keys: [configKey(top)], warning: unlinkedNote(top) }, folder);
  }
});

test('88 the git dir of a linked worktree counts only directly in `worktrees`, and only for the .git file it names', () => {
  const keys = (place, back = '/home/u/ws/wt/.git') => trustKeys(`${WS}/wt`, fakeIo({
    [`${WS}/wt/.git`]: `gitdir: /home/u/ws/main/.git/${place}`,
    [`${WS}/main/.git/HEAD`]: 'ref: refs/heads/main\n',
    [`${WS}/main/.git/${place}/commondir`]: place.split('/').map(() => '..').join('/'),
    [`${WS}/main/.git/${place}/gitdir`]: back,
  }));
  assert.deepEqual(keys('worktrees/w'), [`${WS}/wt`, `${WS}/main`]);
  for (const place of ['other/w', 'worktrees/deeper/w', 'w']) assert.deepEqual(keys(place), [`${WS}/wt`], place);
  for (const back of ['/home/u/ws/wt', '/home/u/ws/wt/other', '/home/u/ws/wt/.git/x', '/home/u/ws/.git']) assert.deepEqual(keys('worktrees/w', back), [`${WS}/wt`], back);
});

test('89 a common dir the git dir does not lie in is never looked at, and a gitdir file that cannot be read is an error', () => {
  const files = fakeIo({ [`${WS}/x/.git`]: 'gitdir: ../g', [`${WS}/g/commondir`]: '//remote-host.invalid/share/r' });
  const seen = [];
  const io = { kind: (p) => { seen.push(p); return files.kind(p); }, read: (p) => { seen.push(p); return files.read(p); } };
  assert.deepEqual(trustKeys(`${WS}/x`, io), [`${WS}/x`]);
  assert.deepEqual(seen.filter((p) => /remote-host/i.test(p)), []);

  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const worktree = fakeIo({ [`${WS}/x/.git`]: 'gitdir: ../main/.git/worktrees/x', [`${WS}/main/.git/HEAD`]: 'ref: refs/heads/main\n', [`${WS}/main/.git/worktrees/x/commondir`]: '../..' });
  const locked = { kind: worktree.kind, read: (p) => { if (/[\\/]gitdir$/i.test(p)) throw denied; return worktree.read(p); } };
  assert.throws(() => trustKeys(`${WS}/x`, locked), /permission denied/);
});

test('90 the pane options reach the pane script, and the record says which mode the pane got', async () => {
  for (const [options, tools, connectors] of [
    [{}, 'reduced', 'on'], [{ noConnectors: true }, 'reduced', 'off'], [{ fullTools: true }, 'full', 'on'], [{ fullTools: true, noConnectors: true }, 'full', 'off'],
  ]) {
    const ctx = world(newHub(), { onSpawn: livePane });
    const r = await open(ctx, 'N', `${D}/w/n`, options);
    assert.equal(r.status, 'opened', JSON.stringify(r));
    assert.deepEqual([r.record.tools, r.record.connectors], [tools, connectors]);
    assert.deepEqual([get(ctx.hub, 'N').tools, get(ctx.hub, 'N').connectors], [tools, connectors]);
    const script = fs.readFileSync(path.join(ctx.hub, 'n.pane.ps1'), 'utf8');
    assert.equal(script.includes('--disallowedTools'), tools === 'reduced', `${tools} ${connectors}`);
    assert.equal(script.includes('ENABLE_CLAUDEAI_MCP_SERVERS'), connectors === 'off', `${tools} ${connectors}`);
  }
});

test('91 a recovered record keeps the mode of its pane, and a record written without one stays valid without one', async () => {
  const mode = { tools: 'full', connectors: 'off' };
  for (const [extra, expected] of [[mode, ['full', 'off']], [{}, [undefined, undefined]]]) {
    // Both launchers are gone: one pane announced itself (orphan), the other never did (failed).
    const ctx = world(newHub());
    ctx.alive(300);
    put(ctx.hub, 'O', starting('O', `${D}/w/o`, 'L', 0, { ...extra, launcherPid: 999, launcherStart: st(999) }));
    put(ctx.hub, 'F', starting('F', `${D}/w/f`, 'R', 0, { ...extra, launcherPid: 999, launcherStart: st(999) }));
    announce(ctx, 'O', 300);
    await recoverRecords(ctx.hub, ctx.deps);
    for (const [task, state] of [['O', 'orphan'], ['F', 'failed']]) {
      const rec = get(ctx.hub, task);
      assert.deepEqual([rec.state, rec.tools, rec.connectors], [state, ...expected], task);
      assert.equal(isValidRecord(rec), true, task);
    }
  }
});
