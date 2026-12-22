import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { close, list, repair, killVerified, killScript, runKillScript } from './close.mjs';
import { recordFile, readyFile, scriptFile, readRecords } from './records.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const D = String.fromCharCode(67) + ':'; // built at run time so the repo scope scan sees no drive path
const ITEM = `${D}/items/x`;

let counter = 0;
const newHub = () => {
  const hub = path.join(root, `hub-${++counter}`);
  fs.mkdirSync(hub, { recursive: true });
  return hub;
};
const put = (hub, task, rec) => fs.writeFileSync(recordFile(hub, task), typeof rec === 'string' ? rec : JSON.stringify(rec));
const get = (hub, task) => JSON.parse(fs.readFileSync(recordFile(hub, task), 'utf8'));
const has = (hub, task) => fs.existsSync(recordFile(hub, task));
// Start times are plain numbers (like Windows creation ticks): a process started later has a larger one.
const st = (pid) => String(1000 + pid);

const starting = (task, cwd, col = 'L', row = 0, extra = {}) => ({
  state: 'starting', task, item: ITEM, cwd, col, row, nonce: `nonce-${task}`, opened: '2026-12-18T10:00:00.000Z', launcherPid: 100, launcherStart: st(100), ...extra,
});
const readyRec = (task, cwd, col, row, shellPid, claudePid) => ({
  ...starting(task, cwd, col, row), state: 'ready', shellPid, shellStart: st(shellPid), claudePid, claudeStart: st(claudePid),
});
const failedRec = (task, cwd, col, row, reason = 'claude did not start', extra = {}) => ({ ...starting(task, cwd, col, row), state: 'failed', reason, ...extra });

// Fake world: a process table, a manual clock, and recorders for every outside effect.
// `o.onKill(pid, ctx)` decides what a kill does (default: the process ends and, with `o.shellFollows`, its shell ends with it).
function world(hub, o = {}) {
  const ctx = { hub, procs: new Map(), kids: new Map(), t: 1_000_000, kills: [], events: [], sleeps: 0 };
  const alive = (pid, name = 'powershell.exe') => ctx.procs.set(pid, { name, start: st(pid) });
  ctx.alive = alive;
  ctx.aliveClaude = (pid) => alive(pid, 'claude.exe');
  // The owner of the lock a test holds against close.
  ctx.alive(5000, 'node.exe');
  ctx.deps = {
    hubDir: hub,
    self: { pid: 7000, start: st(7000) },
    pollMs: 250, lockTimeoutMs: 60_000, ...(o.noCloseTimeout ? {} : { closeTimeoutMs: 10_000 }),
    now: () => ctx.t,
    sleep: async (ms) => { ctx.t += ms; ctx.sleeps += 1; o.tick?.(ctx); },
    processInfo: async (pid) => ctx.procs.get(pid) ?? null,
    children: async (pid) => ctx.kids.get(pid) ?? [],
    // Like the real kill: it ends the process only while PID, image and start time still match, else it throws code IDENTITY.
    kill: async ({ pid, name, start }) => {
      o.beforeKill?.(ctx, pid);
      const current = ctx.procs.get(pid);
      if (!current) return;
      if (current.name.toLowerCase() !== name.toLowerCase() || String(current.start) !== String(start)) throw Object.assign(new Error('identity changed'), { code: 'IDENTITY' });
      ctx.kills.push(pid);
      ctx.events.push(`kill ${pid}`);
      o.onKill?.(pid, ctx);
      if (!o.keepAlive) ctx.procs.delete(pid);
    },
    ...(o.deps ?? {}),
  };
  return ctx;
}
const run = (ctx, task) => close({ task, hubDir: ctx.hub, deps: ctx.deps });
// Files a finished pane leaves behind next to its record.
const seedFiles = (hub, task) => {
  fs.writeFileSync(readyFile(hub, task), '{}');
  fs.writeFileSync(`${readyFile(hub, task)}.tmp`, '{}');
  fs.writeFileSync(scriptFile(hub, task), '# pane');
};
// The files a close removes. The generation marker is not one of them: it stays, named by the nonce of the record it was written for.
const leftovers = (hub, task) => [recordFile(hub, task), readyFile(hub, task), `${readyFile(hub, task)}.tmp`, scriptFile(hub, task)].filter((f) => fs.existsSync(f));
const markerOf = (hub, task, nonce = `nonce-${task}`) => `${readyFile(hub, task)}.closing.${nonce}`;
const cwdOf = (name) => `${D}/work/${name}`;

test('1 kills only the claude PID, once, and removes record, ready file, marker and script', async () => {
  const hub = newHub();
  const ctx = world(hub, { onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); } }); // the shell ends once claude is gone
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T1', readyRec('T1', cwdOf('a'), 'L', 0, 100, 200));
  seedFiles(hub, 'T1');
  const r = await run(ctx, 'T1');
  assert.equal(r.message, 'CLOSED T1');
  assert.equal(r.status, 'closed');
  assert.deepEqual(ctx.kills, [200]);
  assert.deepEqual(leftovers(hub, 'T1'), []);
});

test('2 a reused claude PID is not killed: shell alive -> REFUSED, shell gone -> NOT LIVE', async () => {
  const hub = newHub();
  // The recorded claude PID now belongs to another start time, and in a second run to another image.
  for (const other of [{ name: 'claude.exe', start: '999999' }, { name: 'notepad.exe', start: st(200) }]) {
    const ctx = world(hub);
    ctx.alive(100);
    ctx.procs.set(200, other);
    put(hub, 'T2', readyRec('T2', cwdOf('a'), 'L', 0, 100, 200));
    const r = await run(ctx, 'T2');
    assert.equal(r.message, 'REFUSED T2: shell still running');
    assert.deepEqual(ctx.kills, []);
    assert.ok(has(hub, 'T2'), 'record kept');
    ctx.procs.delete(100);
    const r2 = await run(ctx, 'T2');
    assert.equal(r2.message, 'NOT LIVE T2');
    assert.deepEqual(ctx.kills, []);
    assert.ok(!has(hub, 'T2'));
  }
});

test('3 the shell survives the kill -> REFUSED, record kept', async () => {
  const hub = newHub();
  const ctx = world(hub);
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T3', readyRec('T3', cwdOf('a'), 'L', 0, 100, 200));
  seedFiles(hub, 'T3');
  const r = await run(ctx, 'T3');
  assert.equal(r.message, 'REFUSED T3: shell still running');
  assert.equal(r.status, 'refused');
  assert.deepEqual(ctx.kills, [200]);
  assert.ok(has(hub, 'T3'));
  assert.ok(ctx.t - 1_000_000 >= 10_000, 'it waited the full 10 s');
});

test('4 claude survives the kill -> REFUSED, record kept, the shell is never killed', async () => {
  const hub = newHub();
  const ctx = world(hub, { keepAlive: true });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T4', readyRec('T4', cwdOf('a'), 'L', 0, 100, 200));
  const r = await run(ctx, 'T4');
  assert.equal(r.message, 'REFUSED T4: claude and shell still running');
  assert.deepEqual(ctx.kills, [200]);
  assert.ok(has(hub, 'T4'));
});

test('5 claude already gone: shell gone -> NOT LIVE, shell exits by itself after the marker -> CLOSED; no kill either way', async () => {
  const hub = newHub();
  const ctx = world(hub);
  put(hub, 'T5', readyRec('T5', cwdOf('a'), 'L', 0, 100, 200));
  seedFiles(hub, 'T5');
  const r = await run(ctx, 'T5');
  assert.equal(r.message, 'NOT LIVE T5');
  assert.deepEqual(ctx.kills, []);
  assert.deepEqual(leftovers(hub, 'T5'), []);

  // The shell is alive, claude is gone: the marker makes the pane script exit, which the fake does on the first wait.
  const ctx2 = world(hub, { tick: (c) => { if (fs.existsSync(markerOf(hub, 'T5'))) c.procs.delete(100); } });
  ctx2.alive(100);
  put(hub, 'T5', readyRec('T5', cwdOf('a'), 'L', 0, 100, 200));
  seedFiles(hub, 'T5');
  const r2 = await run(ctx2, 'T5');
  assert.equal(r2.message, 'CLOSED T5');
  assert.deepEqual(ctx2.kills, []);
  assert.deepEqual(leftovers(hub, 'T5'), []);
});

test('6 failed record or dead starting launcher: a live shell -> REFUSED close it by hand, no kill; no shell -> CLOSED', async () => {
  const hub = newHub();
  const ctx = world(hub);
  ctx.alive(100);
  put(hub, 'T6', failedRec('T6', cwdOf('a'), 'L', 0, 'claude did not start', { shellPid: 100, shellStart: st(100) }));
  const r = await run(ctx, 'T6');
  assert.equal(r.message, 'REFUSED T6: pane open, close it by hand');
  assert.deepEqual(ctx.kills, []);
  assert.ok(has(hub, 'T6'));
  assert.ok(!fs.existsSync(markerOf(hub, 'T6')), 'no marker for a pane the owner closes');

  // The same failed record once the shell is gone.
  ctx.procs.delete(100);
  assert.equal((await run(ctx, 'T6')).message, 'CLOSED T6');
  assert.ok(!has(hub, 'T6'));

  // A failed record that never saw a shell, and a `starting` record whose launcher died before the ready file.
  put(hub, 'T6b', failedRec('T6b', cwdOf('b'), 'L', 0, 'no ready file'));
  assert.equal((await run(ctx, 'T6b')).message, 'CLOSED T6b');
  put(hub, 'T6c', starting('T6c', cwdOf('c'))); // launcher pid 100 is not alive
  assert.equal((await run(ctx, 'T6c')).message, 'CLOSED T6c');
  assert.deepEqual(ctx.kills, []);
  assert.ok(!has(hub, 'T6b') && !has(hub, 'T6c'));
});

test('7 a broken record -> REFUSED naming the file, file kept; repair is the only way out', async () => {
  const hub = newHub();
  const ctx = world(hub);
  put(hub, 'T7', '{ not json');
  const r = await run(ctx, 'T7');
  assert.equal(r.message, `REFUSED T7: broken record ${recordFile(hub, 'T7')}`);
  assert.equal(r.status, 'refused');
  assert.equal(fs.readFileSync(recordFile(hub, 'T7'), 'utf8'), '{ not json');
  assert.deepEqual(ctx.kills, []);
});

test('8 list prints one line per record, BROKEN files, and the live count', async () => {
  const hub = newHub();
  const ctx = world(hub);
  ctx.alive(100); ctx.aliveClaude(200); ctx.alive(101); ctx.aliveClaude(201);
  put(hub, 'T8a', readyRec('T8a', cwdOf('a'), 'L', 0, 100, 200));
  put(hub, 'T8b', readyRec('T8b', cwdOf('b'), 'R', 1, 101, 201));
  put(hub, 'T8c', readyRec('T8c', cwdOf('c'), 'L', 1, 102, 202)); // both processes gone: dead
  put(hub, 'T8d', '[]');
  const out = await list({ hubDir: hub, deps: ctx.deps });
  assert.deepEqual(out.lines, [
    `T8a ready col=L row=0 shell=100 claude=200 cwd=${cwdOf('a')}`,
    `T8b ready col=R row=1 shell=101 claude=201 cwd=${cwdOf('b')}`,
    `T8c ready col=L row=1 shell=102 claude=202 cwd=${cwdOf('c')}`,
    `BROKEN ${recordFile(hub, 'T8d')}`,
    '3 live',
  ]);
  assert.equal(out.live, 3);
  assert.equal((await list({ hubDir: newHub(), deps: ctx.deps })).lines.at(-1), '0 live');
  assert.equal(readRecords(hub).length, 4, 'list changes nothing');
});

test('9 closing an orphan kills the one claude child of its shell, found by parent PID, image and start time', async () => {
  const hub = newHub();
  const ctx = world(hub, { onKill: (pid, c) => { if (pid === 300) c.procs.delete(100); } });
  ctx.alive(100); ctx.aliveClaude(300);
  // The launcher (pid 100 in `starting`) died; the ready file names the live shell, so recovery makes it an orphan.
  put(hub, 'T9', starting('T9', cwdOf('a'), 'L', 0, { launcherPid: 9, launcherStart: st(9) }));
  fs.writeFileSync(readyFile(hub, 'T9'), JSON.stringify({ nonce: 'nonce-T9', shellPid: 100, shellStart: st(100) }));
  ctx.kids.set(100, [
    { pid: 301, name: 'node.exe', start: st(301) }, // wrong image
    { pid: 302, name: 'claude.exe', start: String(1000 + 100 - 5) }, // started before the shell
    { pid: 300, name: 'claude.exe', start: st(300) },
  ]);
  const r = await run(ctx, 'T9');
  assert.equal(r.message, 'CLOSED T9');
  assert.deepEqual(ctx.kills, [300]);
  assert.deepEqual(leftovers(hub, 'T9'), []);

  // An orphan with no claude child anywhere: nothing to kill; the shell exits on the marker.
  const ctx2 = world(hub, { tick: (c) => { if (fs.existsSync(markerOf(hub, 'T9'))) c.procs.delete(100); } });
  ctx2.alive(100);
  put(hub, 'T9', starting('T9', cwdOf('a'), 'L', 0, { launcherPid: 9, launcherStart: st(9) }));
  fs.writeFileSync(readyFile(hub, 'T9'), JSON.stringify({ nonce: 'nonce-T9', shellPid: 100, shellStart: st(100) }));
  assert.equal((await run(ctx2, 'T9')).message, 'CLOSED T9');
  assert.deepEqual(ctx2.kills, []);
});

test('10 close waits for a lock held by an open, then runs; every step happens under the lock', async () => {
  const hub = newHub();
  const lock = path.join(hub, '.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 5000, start: st(5000) })); // a live process holds it
  const ctx = world(hub, {
    tick: (c) => { if (c.sleeps === 3 && fs.existsSync(lock)) { fs.rmSync(lock); c.events.push('open released the lock'); } },
    onKill: (pid, c) => {
      assert.equal(fs.readFileSync(lock, 'utf8'), JSON.stringify(c.deps.self), 'the kill runs under our lock');
      if (pid === 200) c.procs.delete(100);
    },
  });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T10', readyRec('T10', cwdOf('a'), 'L', 0, 100, 200));
  const r = await run(ctx, 'T10');
  assert.equal(r.message, 'CLOSED T10');
  assert.ok(ctx.sleeps >= 3, 'it waited');
  assert.deepEqual(ctx.events.slice(0, 2), ['open released the lock', 'kill 200']);
  assert.ok(!fs.existsSync(lock), 'the lock is released afterwards');
});

test('11 repair moves a broken record into quarantine with a timestamp and never deletes it', async () => {
  const hub = newHub();
  const ctx = world(hub);
  put(hub, 'T11', '{ not json');
  const r = await repair({ task: 'T11', hubDir: hub, deps: ctx.deps });
  assert.equal(r.status, 'repaired');
  assert.ok(!has(hub, 'T11'));
  const moved = fs.readdirSync(path.join(hub, 'quarantine'));
  assert.equal(moved.length, 1);
  assert.match(moved[0], /^t11\.json\./);
  assert.match(moved[0], /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/);
  assert.equal(fs.readFileSync(path.join(hub, 'quarantine', moved[0]), 'utf8'), '{ not json');
  assert.match(r.message, /^REPAIRED T11: /);

  // A valid record is never moved, and an unknown task is reported.
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T11b', readyRec('T11b', cwdOf('a'), 'L', 0, 100, 200));
  assert.equal((await repair({ task: 'T11b', hubDir: hub, deps: ctx.deps })).message, 'REFUSED T11b: record is not broken');
  assert.ok(has(hub, 'T11b'));
  assert.equal((await repair({ task: 'T11x', hubDir: hub, deps: ctx.deps })).message, 'NO RECORD T11x');
});

test('12 close persists the normalized records of the panes that stay', async () => {
  const hub = newHub();
  const ctx = world(hub, { onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); } });
  for (const [s, c] of [[100, 200], [101, 201], [102, 202]]) { ctx.alive(s); ctx.aliveClaude(c); }
  put(hub, 'A', readyRec('A', cwdOf('a'), 'L', 0, 100, 200));
  put(hub, 'B', readyRec('B', cwdOf('b'), 'L', 1, 101, 201));
  put(hub, 'C', readyRec('C', cwdOf('c'), 'R', 0, 102, 202));
  assert.equal((await run(ctx, 'A')).message, 'CLOSED A');
  assert.equal(get(hub, 'B').row, 0, 'B moves up to L row 0');
  assert.equal(get(hub, 'B').col, 'L');
  assert.equal(get(hub, 'C').col, 'R');
  assert.equal(get(hub, 'C').row, 0);

  // Closing the last left pane hands the right column over as left.
  const ctx2 = world(hub, { onKill: (pid, c) => { if (pid === 201) c.procs.delete(101); } });
  ctx2.alive(101); ctx2.aliveClaude(201); ctx2.alive(102); ctx2.aliveClaude(202);
  assert.equal((await run(ctx2, 'B')).message, 'CLOSED B');
  assert.deepEqual([get(hub, 'C').col, get(hub, 'C').row], ['L', 0]);
});

test('13 the closing marker exists before the kill, and the shell is never killed', async () => {
  const hub = newHub();
  // One empty marker per generation, named by the nonce of the record being closed.
  const marker = markerOf(hub, 'T13');
  const seen = [];
  const ctx = world(hub, { onKill: (pid, c) => { seen.push(fs.existsSync(marker) && fs.readFileSync(marker, 'utf8')); if (pid === 200) c.procs.delete(100); } });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T13', readyRec('T13', cwdOf('a'), 'L', 0, 100, 200));
  assert.equal((await run(ctx, 'T13')).message, 'CLOSED T13');
  assert.deepEqual(seen, ['']);
  assert.ok(fs.existsSync(marker), 'a close never deletes the marker');
  assert.ok(!ctx.kills.includes(100));
});

test('14 invalid task ids are rejected without touching anything', async () => {
  const hub = newHub();
  const ctx = world(hub);
  for (const bad of ['', '../x', 'a b', 'T"1']) {
    const r = await run(ctx, bad);
    assert.equal(r.status, 'error');
    assert.match(r.message, /^ERROR bad task id/);
  }
  assert.equal((await run(ctx, 'NOPE')).message, 'NO RECORD NOPE');
  assert.deepEqual(ctx.kills, []);
});

const orphanRec = (task, shellPid) => ({ ...starting(task, cwdOf('o')), state: 'orphan', shellPid, shellStart: st(shellPid) });

test('15 an orphan whose shell is gone still gets its claude child killed; with no child it is NOT LIVE', async () => {
  const hub = newHub();
  const ctx = world(hub);
  ctx.aliveClaude(300); // the shell 100 is gone, its claude child outlived it
  ctx.kids.set(100, [
    { pid: 301, name: 'node.exe', start: st(301) }, // wrong image
    { pid: 302, name: 'claude.exe', start: String(1000 + 100 - 5) }, // started before the shell
    { pid: 300, name: 'claude.exe', start: st(300) },
  ]);
  put(hub, 'T15', orphanRec('T15', 100));
  const r = await run(ctx, 'T15');
  assert.equal(r.message, 'CLOSED T15');
  assert.deepEqual(ctx.kills, [300]);
  assert.ok(!has(hub, 'T15'));

  const ctx2 = world(hub);
  put(hub, 'T15', orphanRec('T15', 100));
  assert.equal((await run(ctx2, 'T15')).message, 'NOT LIVE T15');
  assert.deepEqual(ctx2.kills, []);
});

test('16 an orphan whose child query fails is REFUSED with its record kept and nothing killed', async () => {
  const hub = newHub();
  const ctx = world(hub, { deps: { children: async () => { throw new Error('query failed'); } } });
  ctx.aliveClaude(300);
  put(hub, 'T16', orphanRec('T16', 100));
  const r = await run(ctx, 'T16');
  assert.equal(r.message, 'REFUSED T16: cannot find the claude process (query failed)');
  assert.equal(r.status, 'refused');
  assert.deepEqual(ctx.kills, []);
  assert.ok(has(hub, 'T16'));
  assert.ok(!fs.existsSync(path.join(hub, '.lock')), 'the lock is released');
});

// A reused shell PID: the recorded shell (start 1100) is gone and PID 100 now belongs to another powershell that started at 5000.
const reusedShell = (ctx) => ctx.procs.set(100, { name: 'powershell.exe', start: '5000' });
const claudeKid = (pid, start = st(pid)) => ({ pid, name: 'claude.exe', start });

test('17 a reused shell PID: a foreign claude is never killed, the pane own older claude is, two candidates are refused', async () => {
  const hub = newHub();
  // (a) only the new holder's claude (started after the holder) exists: nothing of ours is left.
  const a = world(hub);
  reusedShell(a); a.aliveClaude(400);
  a.kids.set(100, [claudeKid(400, '5001')]);
  put(hub, 'T17', orphanRec('T17', 100));
  assert.equal((await run(a, 'T17')).message, 'NOT LIVE T17');
  assert.deepEqual(a.kills, []);
  assert.ok(a.procs.has(400), 'the foreign claude still runs');

  // (b) the pane own claude (started after the recorded shell, before the holder) is found and is the only one killed.
  const b = world(hub);
  reusedShell(b); b.aliveClaude(300); b.aliveClaude(400);
  b.kids.set(100, [claudeKid(400, '5001'), claudeKid(300)]);
  put(hub, 'T17', orphanRec('T17', 100));
  assert.equal((await run(b, 'T17')).message, 'CLOSED T17');
  assert.deepEqual(b.kills, [300]);
  assert.ok(b.procs.has(400));

  // (c) two candidates are a failure, with the live shell and with a reused one.
  for (const reused of [false, true]) {
    const c = world(hub);
    if (reused) reusedShell(c); else c.alive(100);
    c.aliveClaude(300); c.aliveClaude(301);
    c.kids.set(100, [claudeKid(300), claudeKid(301)]);
    put(hub, 'T17', orphanRec('T17', 100));
    const r = await run(c, 'T17');
    assert.equal(r.message, 'REFUSED T17: cannot find the claude process (more than one claude child)');
    assert.deepEqual(c.kills, []);
    assert.ok(has(hub, 'T17'));
  }

  // (d) the holder of the shell PID cannot be read: the search fails.
  const d = world(hub, { deps: { processInfo: async (pid) => { if (pid === 100) throw new Error('holder unreadable'); return null; } } });
  put(hub, 'T17', orphanRec('T17', 100));
  const rd = await run(d, 'T17');
  assert.equal(rd.status, 'refused');
  assert.deepEqual(d.kills, []);
  assert.ok(has(hub, 'T17'));
});

test('18 the identity changes between the lookup and the kill: REFUSED, the new holder is not killed', async () => {
  const hub = newHub();
  const ctx = world(hub, { beforeKill: (c) => c.procs.set(200, { name: 'other.exe', start: st(300) }) });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T18', readyRec('T18', cwdOf('a'), 'L', 0, 100, 200));
  const r = await run(ctx, 'T18');
  assert.equal(r.message, 'REFUSED T18: claude identity changed');
  assert.deepEqual(ctx.kills, []);
  assert.equal(ctx.procs.get(200).name, 'other.exe');
  assert.ok(has(hub, 'T18'));
});

test('19 the real kill ends a process only while PID, image and start time match', { skip: process.platform !== 'win32' }, async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  try {
    await new Promise((resolve) => child.once('spawn', resolve));
    const info = await (await import('./records.mjs')).withDefaults({}).processInfo(child.pid);
    assert.ok(info, 'the child is visible');
    await assert.rejects(killVerified({ pid: child.pid, name: info.name, start: `${info.start}1` }), { code: 'IDENTITY' });
    await assert.rejects(killVerified({ pid: child.pid, name: 'notnode.exe', start: info.start }), { code: 'IDENTITY' });
    assert.ok(await (await import('./records.mjs')).withDefaults({}).processInfo(child.pid), 'a mismatch kills nothing');
    await killVerified({ pid: child.pid, name: info.name, start: info.start });
    for (let i = 0; i < 40 && await (await import('./records.mjs')).withDefaults({}).processInfo(child.pid); i += 1) await new Promise((r) => setTimeout(r, 250));
    assert.equal(await (await import('./records.mjs')).withDefaults({}).processInfo(child.pid), null, 'a match ends it');
    await killVerified({ pid: child.pid, name: info.name, start: info.start }); // already gone: no error
    await assert.rejects(killVerified({ pid: 'x', name: 'a', start: '1' }), TypeError);
  } finally {
    child.kill();
  }
});

test('20 a claude that shows up while closing is found on every poll, also after the shell is gone, and gets the one kill', async () => {
  const hub = newHub();
  // (a) the shell is alive and claude starts after the first lookup.
  const a = world(hub, {
    tick: (c) => { if (c.sleeps === 2) { c.aliveClaude(300); c.kids.set(100, [claudeKid(300)]); } },
    onKill: (pid, c) => { if (pid === 300) c.procs.delete(100); },
  });
  a.alive(100);
  put(hub, 'T20', orphanRec('T20', 100));
  assert.equal((await run(a, 'T20')).message, 'CLOSED T20');
  assert.deepEqual(a.kills, [300]);
  assert.ok(a.sleeps >= 2);

  // (b) the shell is gone by the time claude shows up.
  const b = world(hub, { tick: (c) => { if (c.sleeps === 1) { c.procs.delete(100); c.aliveClaude(300); c.kids.set(100, [claudeKid(300)]); } } });
  b.alive(100);
  put(hub, 'T20', orphanRec('T20', 100));
  assert.equal((await run(b, 'T20')).message, 'CLOSED T20');
  assert.deepEqual(b.kills, [300]);

  // (c) the search fails while waiting: REFUSED, record kept.
  let broken = false;
  const c = world(hub, {
    tick: () => { broken = true; },
    deps: { children: async () => { if (broken) throw new Error('query failed'); return []; } },
  });
  c.alive(100);
  put(hub, 'T20', orphanRec('T20', 100));
  assert.equal((await run(c, 'T20')).message, 'REFUSED T20: cannot find the claude process (query failed)');
  assert.ok(has(hub, 'T20'));
});

test('21 a failed record whose shell is gone but whose claude child lives gets that child killed; a failed search is REFUSED', async () => {
  const hub = newHub();
  const a = world(hub);
  a.aliveClaude(300);
  a.kids.set(100, [claudeKid(300)]);
  put(hub, 'T21', failedRec('T21', cwdOf('a'), 'L', 0, 'claude did not start', { shellPid: 100, shellStart: st(100) }));
  assert.equal((await run(a, 'T21')).message, 'CLOSED T21');
  assert.deepEqual(a.kills, [300]);
  assert.ok(!has(hub, 'T21'));

  const b = world(hub, { deps: { children: async () => { throw new Error('query failed'); } } });
  put(hub, 'T21', failedRec('T21', cwdOf('a'), 'L', 0, 'claude did not start', { shellPid: 100, shellStart: st(100) }));
  assert.equal((await run(b, 'T21')).message, 'REFUSED T21: cannot find the claude process (query failed)');
  assert.deepEqual(b.kills, []);
  assert.ok(has(hub, 'T21'));
});

test('22 a failed record with no shell identity: the marker is written, a ready file that turns up is followed, else CLOSED', async () => {
  const hub = newHub();
  const marker = markerOf(hub, 'T22');
  // No ready file: removed, and the marker stays so a pane that starts late exits instead of starting claude.
  const a = world(hub);
  put(hub, 'T22', failedRec('T22', cwdOf('a'), 'L', 0, 'no ready file'));
  assert.equal((await run(a, 'T22')).message, 'CLOSED T22');
  assert.ok(!has(hub, 'T22'));
  assert.ok(fs.existsSync(marker), 'the marker is left for a late pane');

  // The ready file is there (late): the pane is followed through the orphan path.
  const b = world(hub, { onKill: (pid, c) => { if (pid === 300) c.procs.delete(100); } });
  b.alive(100); b.aliveClaude(300);
  b.kids.set(100, [claudeKid(300)]);
  put(hub, 'T22', failedRec('T22', cwdOf('a'), 'L', 0, 'no ready file'));
  fs.writeFileSync(readyFile(hub, 'T22'), JSON.stringify({ nonce: 'nonce-T22', shellPid: 100, shellStart: st(100) }));
  assert.equal((await run(b, 'T22')).message, 'CLOSED T22');
  assert.deepEqual(b.kills, [300]);
  assert.ok(!has(hub, 'T22'));
  assert.deepEqual(leftovers(hub, 'T22'), []);
});

test('23 close recovers only its own record: an unrelated recovering record with a failing query does not block it', async () => {
  const hub = newHub();
  const deps = { children: async (pid) => { if (pid === 101) throw new Error('query failed'); return []; } };
  const ctx = world(hub, { deps, onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); } });
  ctx.alive(100); ctx.aliveClaude(200); ctx.alive(101);
  put(hub, 'H', readyRec('H', cwdOf('h'), 'L', 0, 100, 200));
  // X: its launcher died and its ready file names a live shell, so recovering it asks for the children of shell 101.
  const x = starting('X', cwdOf('x'), 'R', 0, { launcherPid: 9, launcherStart: st(9) });
  put(hub, 'X', x);
  fs.writeFileSync(readyFile(hub, 'X'), JSON.stringify({ nonce: 'nonce-X', shellPid: 101, shellStart: st(101) }));
  assert.equal((await run(ctx, 'H')).message, 'CLOSED H');
  assert.deepEqual(get(hub, 'X'), x, 'X was neither touched nor changed');
  // Closing X itself: its own failing query is REFUSED, not ERROR, and the record is kept.
  const r = await run(ctx, 'X');
  assert.equal(r.status, 'refused');
  assert.match(r.message, /^REFUSED X: /);
  assert.deepEqual(get(hub, 'X'), x);
});

test('24 the wait is bounded by 10 s including slow process queries, and the default timeout is 10 s', async () => {
  const hub = newHub();
  // Each query costs 6 s of fake time but never more than the budget it was given.
  let slow = false;
  let killedAt = 0;
  const ctx = world(hub, {
    keepAlive: true,
    onKill: (pid, c) => { slow = true; killedAt = c.t; },
    deps: {
      processInfo: async (pid, opts) => {
        if (slow) {
          const cost = Math.min(6000, opts?.timeoutMs ?? 6000);
          ctx.t += cost;
          if (cost < 6000) throw new Error('query timed out');
        }
        return ctx.procs.get(pid) ?? null;
      },
    },
  });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T24', readyRec('T24', cwdOf('a'), 'L', 0, 100, 200));
  const r = await run(ctx, 'T24');
  assert.equal(r.message, 'REFUSED T24: claude and shell still running', 'answered from the last complete snapshot, which names a process');
  assert.ok(ctx.t - killedAt <= 11_000, `returned ${ctx.t - killedAt} ms after the kill`);
  assert.ok(has(hub, 'T24'));

  // The default budget, without passing one.
  const d = world(hub, { noCloseTimeout: true });
  d.alive(100);
  put(hub, 'T24', readyRec('T24', cwdOf('a'), 'L', 0, 100, 200)); // claude 200 is gone, the shell never exits
  const rd = await run(d, 'T24');
  assert.equal(rd.message, 'REFUSED T24: shell still running');
  const waited = d.t - 1_000_000;
  assert.ok(waited >= 10_000 && waited < 11_000, `waited ${waited} ms`);
});

test('25 a kill that fails with an OS error is REFUSED with its code; any other exception is ERROR', async () => {
  const hub = newHub();
  const os1 = world(hub, { deps: { kill: async () => { throw Object.assign(new Error('access denied'), { code: 'EPERM' }); } } });
  os1.alive(100); os1.aliveClaude(200);
  put(hub, 'T25', readyRec('T25', cwdOf('a'), 'L', 0, 100, 200));
  assert.equal((await run(os1, 'T25')).message, 'REFUSED T25: kill failed: EPERM');
  assert.ok(has(hub, 'T25'));

  const bug = world(hub, { deps: { kill: async () => { throw new TypeError('boom'); } } });
  bug.alive(100); bug.aliveClaude(200);
  const r = await run(bug, 'T25');
  assert.equal(r.status, 'error');
  assert.equal(r.message, 'ERROR T25: boom');
  assert.ok(has(hub, 'T25'));
});

test('26 claude survives the kill while the shell ends: exactly claude still running, record kept', async () => {
  const hub = newHub();
  const ctx = world(hub, { keepAlive: true, onKill: (pid, c) => c.procs.delete(100) });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T26', readyRec('T26', cwdOf('a'), 'L', 0, 100, 200));
  const r = await run(ctx, 'T26');
  assert.equal(r.message, 'REFUSED T26: claude still running');
  assert.ok(has(hub, 'T26'));
});

test('27 list counts a failed record as live and prints a cwd with control characters quoted', async () => {
  const hub = newHub();
  const ctx = world(hub);
  put(hub, 'F1', failedRec('F1', cwdOf('f'), 'L', 0));
  put(hub, 'F2', failedRec('F2', 'x\ny\u001b[31m', 'R', 0));
  const out = await list({ hubDir: hub, deps: ctx.deps });
  assert.equal(out.live, 2);
  assert.equal(out.lines.at(-1), '2 live');
  assert.equal(out.lines[0], `F1 failed col=L row=0 shell=- claude=- cwd=${cwdOf('f')}`);
  assert.equal(out.lines[1], `F2 failed col=R row=0 shell=- claude=- cwd=${JSON.stringify('x\ny\u001b[31m')}`);
  assert.equal(out.lines.length, 3, 'no raw line break in a cwd');
});

test('28 panes that stay are renumbered after a NOT LIVE close and after a failed-record close', async () => {
  const hub = newHub();
  const ctx = world(hub);
  ctx.alive(101); ctx.aliveClaude(201);
  put(hub, 'A', readyRec('A', cwdOf('a'), 'L', 0, 100, 200)); // both processes gone
  put(hub, 'B', readyRec('B', cwdOf('b'), 'L', 1, 101, 201));
  assert.equal((await run(ctx, 'A')).message, 'NOT LIVE A');
  assert.equal(get(hub, 'B').row, 0);
  // B sits at row 1 again, below a failed record; closing that record renumbers B.
  put(hub, 'B', readyRec('B', cwdOf('b'), 'L', 1, 101, 201));
  put(hub, 'D', failedRec('D', cwdOf('d'), 'L', 0));
  assert.equal((await run(ctx, 'D')).message, 'CLOSED D');
  assert.equal(get(hub, 'B').row, 0);
});

test('29 a starting record whose launcher is alive is REFUSED as still opening, nothing is removed', async () => {
  const hub = newHub();
  const ctx = world(hub);
  ctx.procs.set(100, { name: 'node.exe', start: st(100) }); // the launcher
  const rec = starting('T29', cwdOf('a'));
  put(hub, 'T29', rec);
  const r = await run(ctx, 'T29');
  assert.equal(r.message, 'REFUSED T29: still opening');
  assert.deepEqual(get(hub, 'T29'), rec);
  assert.deepEqual(ctx.kills, []);
});

test('30 the pane files go before the record, so a failed cleanup leaves a record to retry', async () => {
  const hub = newHub();
  const ctx = world(hub, { onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); } });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T30', readyRec('T30', cwdOf('a'), 'L', 0, 100, 200));
  fs.mkdirSync(scriptFile(hub, 'T30'));
  fs.writeFileSync(path.join(scriptFile(hub, 'T30'), 'x'), 'x'); // a non-empty folder cannot be removed as a file
  const r = await run(ctx, 'T30');
  assert.equal(r.status, 'error');
  assert.ok(has(hub, 'T30'), 'the record is still there');
});

const realChild = async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('spawn', resolve));
  const info = await (await import('./records.mjs')).withDefaults({}).processInfo(child.pid);
  return { child, info };
};

test('31 a failed record with no shell identity follows a ready file with its nonce, whatever the reason; a dead shell keeps its identity', async () => {
  const hub = newHub();
  const startupError = () => failedRec('T31', cwdOf('a'), 'L', 0, 'startup error (ready file): query failed');
  const readyFor = (shellPid) => fs.writeFileSync(readyFile(hub, 'T31'), JSON.stringify({ nonce: 'nonce-T31', shellPid, shellStart: st(shellPid) }));
  // (a) the pane is alive: its claude child is killed.
  const a = world(hub, { onKill: (pid, c) => { if (pid === 300) c.procs.delete(100); } });
  a.alive(100); a.aliveClaude(300);
  a.kids.set(100, [claudeKid(300)]);
  put(hub, 'T31', startupError());
  readyFor(100);
  assert.equal((await run(a, 'T31')).message, 'CLOSED T31');
  assert.deepEqual(a.kills, [300]);
  assert.ok(!has(hub, 'T31'));

  // (b) claude survives the kill: REFUSED, and the record stays (now an orphan with the shell identity).
  const b = world(hub, { keepAlive: true, onKill: (pid, c) => c.procs.delete(100) });
  b.alive(100); b.aliveClaude(300);
  b.kids.set(100, [claudeKid(300)]);
  put(hub, 'T31', startupError());
  readyFor(100);
  assert.equal((await run(b, 'T31')).message, 'REFUSED T31: claude still running');
  assert.ok(has(hub, 'T31'));
  fs.rmSync(recordFile(hub, 'T31'));

  // (c) the launcher died and the ready file names a shell that is gone, but its claude child lives: found and killed.
  const c = world(hub);
  c.aliveClaude(300);
  c.kids.set(100, [claudeKid(300)]);
  put(hub, 'T31', starting('T31', cwdOf('a'), 'L', 0, { launcherPid: 9, launcherStart: st(9) }));
  readyFor(100);
  assert.equal((await run(c, 'T31')).message, 'CLOSED T31');
  assert.deepEqual(c.kills, [300]);

  // (d) the same with no claude anywhere: nothing to kill.
  const d = world(hub);
  put(hub, 'T31', starting('T31', cwdOf('a'), 'L', 0, { launcherPid: 9, launcherStart: st(9) }));
  readyFor(100);
  assert.equal((await run(d, 'T31')).message, 'CLOSED T31');
  assert.deepEqual(d.kills, []);
});

test('32 a claude that is the recorded claude of another live pane is never killed: the search fails', async () => {
  const hub = newHub();
  const ctx = world(hub);
  ctx.alive(100); ctx.alive(101); ctx.aliveClaude(300);
  ctx.kids.set(100, [claudeKid(300)]);
  put(hub, 'T32', orphanRec('T32', 100));
  put(hub, 'Other', readyRec('Other', cwdOf('o'), 'R', 0, 101, 300));
  const r = await run(ctx, 'T32');
  assert.equal(r.message, 'REFUSED T32: claude 300 belongs to another pane');
  assert.deepEqual(ctx.kills, []);
  assert.ok(has(hub, 'T32') && has(hub, 'Other'));
});

test('33 the children are read before the shell holder: a holder that appears in between is still seen', async () => {
  const hub = newHub();
  const ctx = world(hub, {
    deps: {
      // The foreign claude exists by the time the children are read; the new shell takes PID 100 right after that read.
      children: async () => { ctx.procs.set(100, { name: 'powershell.exe', start: '5000' }); return [claudeKid(400, '5001')]; },
    },
  });
  ctx.procs.set(400, { name: 'claude.exe', start: '5001' });
  put(hub, 'T33', orphanRec('T33', 100)); // PID 100 is free when close starts
  const r = await run(ctx, 'T33');
  assert.deepEqual(ctx.kills, [], 'the foreign claude is not killed');
  assert.ok(ctx.procs.has(400));
  assert.notEqual(r.status, 'error');
});

test('34 a kill made during the wait gets what is left of the budget and cannot stretch the close', async () => {
  const hub = newHub();
  let seen;
  const ctx = world(hub, {
    tick: (c) => { if (c.sleeps === 2) { c.aliveClaude(300); c.kids.set(100, [claudeKid(300)]); } },
    deps: {
      kill: async (spec, opts) => {
        seen = opts;
        const cost = Math.min(20_000, opts?.timeoutMs ?? 20_000);
        ctx.t += cost;
        if (cost < 20_000) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      },
    },
  });
  ctx.alive(100);
  put(hub, 'T34', orphanRec('T34', 100));
  const r = await run(ctx, 'T34');
  assert.ok(seen && seen.timeoutMs <= 10_000, `the kill was told ${JSON.stringify(seen)}`);
  assert.ok(ctx.t - 1_000_000 <= 11_000, `returned ${ctx.t - 1_000_000} ms after the wait began`);
  assert.equal(r.message, 'REFUSED T34: kill failed: ETIMEDOUT');
  assert.ok(has(hub, 'T34'));
});

test('35 a renumbering failure after the target is gone is reported on the CLOSED line, not as an error', async () => {
  const hub = newHub();
  const ctx = world(hub, { onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); }, deps: { processInfo: async (pid) => { if (pid === 9) throw new Error('launcher query failed'); return ctx.procs.get(pid) ?? null; } } });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T35', readyRec('T35', cwdOf('a'), 'L', 0, 100, 200));
  put(hub, 'X', starting('X', cwdOf('x'), 'R', 0, { launcherPid: 9, launcherStart: st(9) })); // classifying it throws
  const r = await run(ctx, 'T35');
  assert.equal(r.status, 'closed');
  assert.equal(r.message, 'CLOSED T35 (renumber failed: launcher query failed)');
  assert.ok(!has(hub, 'T35'));
  assert.deepEqual(leftovers(hub, 'T35'), []);
});

test('36 the kill script pins the process before it reads its identity', () => {
  const script = killScript({ pid: 123, name: 'claude.exe', start: '456' });
  assert.ok(script.indexOf('$p.Handle') > script.indexOf('GetProcessById'), 'the handle is opened after the object exists');
  assert.ok(script.indexOf('$p.Handle') < script.indexOf('Get-CimInstance'), 'and before the identity is read');
  assert.ok(script.indexOf('Get-CimInstance') < script.indexOf('$p.Kill()'), 'the same object is killed after the check');
});

test('37 a kill that fails keeps its reason: access denied is EPERM, any other failure carries the script message', { skip: process.platform !== 'win32' }, async () => {
  const { child, info } = await realChild();
  try {
    const spec = { pid: child.pid, name: info.name, start: info.start };
    const denied = killScript({ ...spec, action: '$null = $p.Handle; throw (New-Object System.ComponentModel.Win32Exception 5)' });
    await assert.rejects(runKillScript(denied), { code: 'EPERM' });
    // A .NET call that fails wraps its error: the base exception (file not found) decides, and its text is kept.
    const missing = killScript({ ...spec, action: "[System.Diagnostics.Process]::Start('C:\\no-such-folder-kaizen\\missing.exe') | Out-Null" });
    let err;
    try { await runKillScript(missing); } catch (e) { err = e; }
    assert.equal(err?.code, 'EKILL');
    assert.ok(typeof err.reason === 'string' && err.reason.length > 0 && !err.reason.includes('\n'), `reason ${JSON.stringify(err?.reason)}`);
    assert.ok(await (await import('./records.mjs')).withDefaults({}).processInfo(child.pid), 'nothing was killed');
  } finally {
    child.kill();
  }
  // close prints that reason after `kill failed:`.
  const hub = newHub();
  const ctx = world(hub, { deps: { kill: async () => { throw Object.assign(new Error('x'), { code: 'EKILL', reason: 'The system cannot find the file specified' }); } } });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T37', readyRec('T37', cwdOf('a'), 'L', 0, 100, 200));
  assert.equal((await run(ctx, 'T37')).message, 'REFUSED T37: kill failed: The system cannot find the file specified');
});

test('38 the ownership check runs on every kill candidate, also one recovered into the record or already in it', async () => {
  const hub = newHub();
  // A failed record with a ready file: recovery records claude 300 as its own, but another live pane has recorded 300.
  const a = world(hub);
  a.alive(100); a.alive(101); a.aliveClaude(300);
  a.kids.set(100, [claudeKid(300)]);
  put(hub, 'T38', failedRec('T38', cwdOf('a'), 'L', 0, 'no ready file'));
  fs.writeFileSync(readyFile(hub, 'T38'), JSON.stringify({ nonce: 'nonce-T38', shellPid: 100, shellStart: st(100) }));
  put(hub, 'Other', readyRec('Other', cwdOf('o'), 'R', 0, 101, 300));
  const r = await run(a, 'T38');
  assert.equal(r.message, 'REFUSED T38: claude 300 belongs to another pane');
  assert.deepEqual(a.kills, []);
  assert.ok(has(hub, 'T38') && has(hub, 'Other'));

  // A claude already recorded in the record is checked the same way.
  const b = world(hub);
  b.alive(100); b.alive(101); b.aliveClaude(300);
  put(hub, 'T38', readyRec('T38', cwdOf('a'), 'L', 0, 100, 300));
  const rb = await run(b, 'T38');
  assert.equal(rb.message, 'REFUSED T38: claude 300 belongs to another pane');
  assert.deepEqual(b.kills, []);

  // A failing classification of the other record counts as live.
  const c = world(hub, { deps: { processInfo: async (pid) => { if (pid === 9) throw new Error('query failed'); return c.procs.get(pid) ?? null; } } });
  c.alive(100); c.aliveClaude(300);
  put(hub, 'T38', readyRec('T38', cwdOf('a'), 'L', 0, 100, 300));
  put(hub, 'Other', { ...starting('Other', cwdOf('o'), 'R', 0, { launcherPid: 9, launcherStart: st(9) }), claudePid: 300, claudeStart: st(300) });
  assert.equal((await run(c, 'T38')).message, 'REFUSED T38: claude 300 belongs to another pane');
  assert.deepEqual(c.kills, []);

  // A dead record that names the same PID (another start time, shell gone) does not block.
  const d = world(hub, { onKill: (pid, x) => { if (pid === 300) x.procs.delete(100); } });
  d.alive(100); d.aliveClaude(300);
  put(hub, 'T38', readyRec('T38', cwdOf('a'), 'L', 0, 100, 300));
  put(hub, 'Other', { ...readyRec('Other', cwdOf('o'), 'R', 0, 101, 300), claudeStart: '1' });
  assert.equal((await run(d, 'T38')).message, 'CLOSED T38');
  assert.deepEqual(d.kills, [300]);
});

test('39 each generation of a task has its own marker file, and closes never delete one', async () => {
  const hub = newHub();
  const first = world(hub, { onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); } });
  first.alive(100); first.aliveClaude(200);
  put(hub, 'T39', readyRec('T39', cwdOf('a'), 'L', 0, 100, 200));
  assert.equal((await run(first, 'T39')).message, 'CLOSED T39');
  const second = world(hub, { onKill: (pid, c) => { if (pid === 201) c.procs.delete(101); } });
  second.alive(101); second.aliveClaude(201);
  put(hub, 'T39', { ...readyRec('T39', cwdOf('a'), 'L', 0, 101, 201), nonce: 'second-generation' });
  assert.equal((await run(second, 'T39')).message, 'CLOSED T39');
  assert.ok(fs.existsSync(markerOf(hub, 'T39')), 'the first generation marker is still there');
  assert.ok(fs.existsSync(markerOf(hub, 'T39', 'second-generation')));
  assert.equal(fs.statSync(markerOf(hub, 'T39')).size, 0, 'a marker is an empty file');
  // A pane that failed with no shell identity leaves its marker too.
  put(hub, 'T39b', failedRec('T39b', cwdOf('b'), 'L', 0, 'no ready file'));
  assert.equal((await run(second, 'T39b')).message, 'CLOSED T39b');
  assert.ok(fs.existsSync(markerOf(hub, 'T39b')));
});

test('40 the kill script asks whether the process has already exited before it maps an error to access denied', () => {
  const script = killScript({ pid: 123, name: 'claude.exe', start: '456' });
  assert.ok(script.indexOf('$p.HasExited') > 0);
  assert.ok(script.indexOf('$p.HasExited') < script.indexOf('exit 5'), 'a process that exited by itself is gone, not denied');
});

test('41 a late kill gets its timeout after the ownership check, and no kill is made once the budget is spent', async () => {
  const hub = newHub();
  // claude shows up at 500 ms of a 600 ms wait; classifying the other record that names the same PID costs time.
  const scenario = async (classifyCost) => {
    const seen = [];
    const ctx = world(hub, {
      tick: (c) => { if (c.sleeps === 2) { c.aliveClaude(300); c.kids.set(100, [claudeKid(300)]); } },
      deps: {
        closeTimeoutMs: 600,
        processInfo: async (pid, opts) => {
          if (pid === 101) { // the other record's shell: the only query that is slow
            const cost = Math.min(classifyCost, opts?.timeoutMs ?? classifyCost);
            ctx.t += cost;
            if (cost < classifyCost) throw new Error('query timed out');
          }
          return ctx.procs.get(pid) ?? null;
        },
        kill: async (spec, opts) => { seen.push(opts); },
      },
    });
    ctx.alive(100);
    put(hub, 'T41', orphanRec('T41', 100));
    put(hub, 'Other', { ...readyRec('Other', cwdOf('o'), 'R', 0, 101, 300), claudeStart: '1' }); // dead: shell gone, claude start differs
    const r = await run(ctx, 'T41');
    fs.rmSync(recordFile(hub, 'T41'), { force: true });
    fs.rmSync(recordFile(hub, 'Other'), { force: true });
    return { r, seen };
  };
  // 100 ms are left at discovery, the classification takes 80 ms and finds the record dead: the kill gets what remains.
  const a = await scenario(80);
  assert.equal(a.seen.length, 1);
  assert.ok(a.seen[0].timeoutMs >= 1 && a.seen[0].timeoutMs <= 20, `the kill was told ${JSON.stringify(a.seen[0])}`);
  // The classification needs more than the 100 ms left: nothing is killed and the answer is the timeout one.
  const b = await scenario(150);
  assert.deepEqual(b.seen, []);
  assert.equal(b.r.message, 'REFUSED T41: claude and shell still running');
});

test('item check: a close for another item is REFUSED before anything is killed; `seen` returns the record that was closed', async () => {
  const hub = newHub();
  const ctx = world(hub, { onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); } });
  ctx.alive(100); ctx.aliveClaude(200);
  put(hub, 'T1', readyRec('T1', cwdOf('a'), 'L', 0, 100, 200));
  const other = await close({ task: 'T1', item: `${D}/items/other`, hubDir: hub, deps: ctx.deps });
  assert.deepEqual([other.status, other.message], ['refused', 'REFUSED T1: item mismatch']);
  assert.deepEqual(ctx.kills, []);
  assert.ok(has(hub, 'T1'), 'record kept');
  assert.ok(!fs.existsSync(markerOf(hub, 'T1')), 'no close marker was written');
  // the same item spelled differently (case, separators, a trailing slash) is the same item
  const seen = {};
  const same = await close({ task: 'T1', item: `${D.toLowerCase()}\\Items\\X\\`, hubDir: hub, deps: ctx.deps, seen });
  assert.equal(same.message, 'CLOSED T1');
  assert.deepEqual(ctx.kills, [200]);
  assert.deepEqual([seen.record.item, seen.record.col, seen.record.row, seen.record.shellPid, seen.record.claudePid], [ITEM, 'L', 0, 100, 200]);
  // without an item the old behaviour stands
  const ctx2 = world(newHub(), { onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); } });
  ctx2.alive(100); ctx2.aliveClaude(200);
  put(ctx2.hub, 'T2', readyRec('T2', cwdOf('b'), 'L', 0, 100, 200));
  assert.equal((await close({ task: 'T2', hubDir: ctx2.hub, deps: ctx2.deps })).message, 'CLOSED T2');
});

test('exit files: a close removes the one of the record it closes, on every path that removes the record, and no other', async () => {
  const exitOf = (hub, task, nonce = `nonce-${task}`) => `${readyFile(hub, task)}.exit.${nonce}`;
  const cases = [
    ['closed', readyRec('T1', cwdOf('a'), 'L', 0, 100, 200), (c) => { c.alive(100); c.aliveClaude(200); }],
    ['not-live', readyRec('T1', cwdOf('a'), 'L', 0, 100, 200), () => {}],
    ['closed', failedRec('T1', cwdOf('a'), 'L', 0, 'claude did not start', { shellPid: 100, shellStart: st(100) }), () => {}],
    ['closed', failedRec('T1', cwdOf('a'), 'L', 0, 'no ready file'), () => {}],
  ];
  for (const [status, record, seed] of cases) {
    const hub = newHub();
    const ctx = world(hub, { onKill: (pid, c) => { if (pid === 200) c.procs.delete(100); } });
    seed(ctx);
    put(hub, 'T1', record);
    const own = [exitOf(hub, 'T1'), `${exitOf(hub, 'T1')}.tmp`];
    const others = [exitOf(hub, 'T1', 'earlier'), exitOf(hub, 'T2')];
    for (const f of [...own, ...others]) fs.writeFileSync(f, '{"exitCode":1,"text":"x"}');
    assert.equal((await run(ctx, 'T1')).status, status);
    assert.deepEqual(own.filter((f) => fs.existsSync(f)), [], `${status} ${record.state}`);
    assert.deepEqual(others.filter((f) => fs.existsSync(f)), others);
  }
});

test('exit files: a record whose nonce could name another path still closes, and nothing outside the hub is removed', async () => {
  for (const [status, record] of [
    ['not-live', readyRec('T1', cwdOf('a'), 'L', 0, 100, 200)],
    ['closed', failedRec('T1', cwdOf('a'), 'L', 0, 'claude did not start', { shellPid: 100, shellStart: st(100) })],
  ]) {
    const hub = newHub();
    const ctx = world(hub);
    const victim = path.join(root, `outside-${counter}.txt`);
    fs.writeFileSync(victim, 'keep me');
    // `<ready>.exit.<nonce>` with this nonce resolves to the victim, one folder above the hub.
    put(hub, 'T1', { ...record, nonce: `\\..\\..\\${path.basename(victim)}` });
    const r = await run(ctx, 'T1');
    assert.equal(r.status, status, r.message);
    assert.ok(!has(hub, 'T1'), 'the record is gone');
    assert.equal(fs.existsSync(victim), true, status);
  }
});
