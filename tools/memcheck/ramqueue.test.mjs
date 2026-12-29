import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  GRACE_MS, TTL_WAITING_MS, TTL_BACKGROUND_MS, TTL_FOREGROUND_MS,
  ownerPidOf, admission, expiryOf, enqueue, tryAdmit, release, remove, view, withLock, formatStatus, statusJson, waitingOf, keepLease,
} from './ramqueue.mjs';

const moduleUrl = pathToFileURL(fileURLToPath(new URL('./ramqueue.mjs', import.meta.url))).href;
const script = fileURLToPath(new URL('./ramqueue.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-ramqueue-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const freshDir = () => path.join(fs.mkdtempSync(path.join(root, 'q-')), 'ramqueue');

const alive = () => true;
const ok = () => ({ ok: true, freeGb: 20 });
const low = () => ({ ok: false, freeGb: 1 });
const fields = (over = {}) => ({ session: 's1', cwd: '/work', toolUseId: 'toolu_1', tool: 'Bash', command: 'npm test', needGb: 6, ownerPid: 111, hookPid: 222, background: false, ...over });
// A clock that tests move by hand.
const clock = (start = 1_000_000) => { const c = { t: start, now: () => c.t }; return c; };
const opts = (dir, c, extra = {}) => ({ dir, now: c.now, isAlive: alive, graceMs: GRACE_MS, measure: ok, ...extra });
const ids = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'meta.json');

test('ownerPidOf: the nearest claude ancestor, by name, case-insensitive, with or without .exe', () => {
  const procs = [
    { pid: 1, ppid: 0, name: 'init' },
    { pid: 10, ppid: 1, name: 'claude.exe' },
    { pid: 20, ppid: 10, name: 'cmd.exe' },
    { pid: 30, ppid: 20, name: 'Claude.EXE' },
    { pid: 40, ppid: 30, name: 'bash' },
    { pid: 50, ppid: 40, name: 'node' },
    { pid: 60, ppid: 1, name: 'claude' },
    { pid: 70, ppid: 60, name: 'node' },
  ];
  assert.equal(ownerPidOf(procs, 50), 30, 'the nearest one wins');
  assert.equal(ownerPidOf(procs, 70), 60);
  assert.equal(ownerPidOf(procs, 20), 10);
});

test('ownerPidOf: null when there is no claude ancestor, the chain is broken, the start is unknown, or the chain loops', () => {
  assert.equal(ownerPidOf([{ pid: 1, ppid: 0, name: 'init' }, { pid: 2, ppid: 1, name: 'node' }], 2), null);
  assert.equal(ownerPidOf([{ pid: 2, ppid: 99, name: 'node' }], 2), null);
  assert.equal(ownerPidOf([{ pid: 2, ppid: 1, name: 'node' }], 12345), null);
  assert.equal(ownerPidOf([{ pid: 2, ppid: 3, name: 'a' }, { pid: 3, ppid: 2, name: 'b' }], 2), null);
  assert.equal(ownerPidOf([{ pid: 2, ppid: 1, name: 'node' }, { pid: 1, ppid: 0, name: 'claude-helper' }], 2), null, 'only claude or claude.exe');
});

const T = (id, enqueuedAt, over = {}) => ({ id, enqueuedAt, admittedAt: null, needGb: 6, ttlMs: TTL_WAITING_MS, tool: 'Bash', ...over });

test('admission is FIFO: only the oldest waiting ticket can be admitted', () => {
  const tickets = [T('b', 200), T('a', 100), T('c', 300)];
  const at = { now: 10_000_000, memoryOk: true };
  assert.deepEqual(admission(tickets, null, 'a', at), { admit: true, why: 'ok', position: 1 });
  assert.deepEqual(admission(tickets, null, 'b', at), { admit: false, why: 'queue', position: 2 });
  assert.deepEqual(admission(tickets, null, 'c', at), { admit: false, why: 'queue', position: 3 });
  assert.equal(admission(tickets, null, 'zzz', at).why, 'gone');
});

test('admission: a held ticket is already admitted, and held tickets do not count as waiters', () => {
  const tickets = [T('h', 50, { admittedAt: 60 }), T('a', 100)];
  assert.equal(admission(tickets, null, 'h', { now: 10_000_000 }).why, 'held');
  assert.equal(admission(tickets, null, 'a', { now: 10_000_000, memoryOk: true }).admit, true);
});

test('admission: memory must be enough, and the head waiter asks to be measured first', () => {
  const tickets = [T('a', 100)];
  assert.equal(admission(tickets, null, 'a', { now: 10_000_000 }).why, 'unmeasured');
  assert.equal(admission(tickets, null, 'a', { now: 10_000_000, memoryOk: false }).why, 'memory');
  assert.equal(admission(tickets, null, 'a', { now: 10_000_000, memoryOk: true }).admit, true);
});

test('admission: the grace window blocks an admission within 20 s of the latest one, from a ticket or from meta', () => {
  const now = 5_000_000;
  const heldRecently = [T('h', 1, { admittedAt: now - 5000 }), T('a', 100)];
  const r = admission(heldRecently, null, 'a', { now, memoryOk: true });
  assert.equal(r.admit, false);
  assert.equal(r.why, 'grace');
  assert.equal(r.graceLeftMs, GRACE_MS - 5000);
  // The admitted ticket may be gone (a subagent launch holds none): meta remembers the time.
  assert.equal(admission([T('a', 100)], { lastAdmittedAt: now - 19999 }, 'a', { now, memoryOk: true }).why, 'grace');
  assert.equal(admission([T('a', 100)], { lastAdmittedAt: now - 20000 }, 'a', { now, memoryOk: true }).admit, true);
  assert.equal(admission(heldRecently, null, 'a', { now: now + 15000, memoryOk: true }).admit, true);
});

test('expiryOf: a dead owner, a dead hook while waiting, and each ttl', () => {
  const dead = () => false;
  const now = 10_000_000;
  assert.equal(expiryOf(T('a', now, { ownerPid: 5 }), now, dead), 'owner-gone');
  assert.equal(expiryOf(T('a', now, { ownerPid: 5 }), now, alive), null);
  assert.equal(expiryOf(T('a', now, { ownerPid: null, hookPid: 5 }), now, dead), 'hook-gone', 'a waiting hook that was interrupted');
  assert.equal(expiryOf(T('a', now, { ownerPid: null, hookPid: 5, admittedAt: now }), now, dead), null, 'a lease does not depend on its hook process');
  // waiting: 15 min
  // (a waiter that keeps its heartbeat; without one it would be pruned long before its ttl)
  assert.equal(expiryOf(T('a', now - TTL_WAITING_MS, { heartbeatAt: now }), now, alive), null);
  assert.equal(expiryOf(T('a', now - TTL_WAITING_MS - 1, { heartbeatAt: now }), now, alive), 'ttl');
  // leases count from admission
  const bg = (age) => T('a', 1, { admittedAt: now - age, ttlMs: TTL_BACKGROUND_MS });
  assert.equal(expiryOf(bg(TTL_BACKGROUND_MS), now, alive), null);
  assert.equal(expiryOf(bg(TTL_BACKGROUND_MS + 1), now, alive), 'ttl');
  const fg = (age) => T('a', 1, { admittedAt: now - age, ttlMs: TTL_FOREGROUND_MS });
  assert.equal(expiryOf(fg(TTL_FOREGROUND_MS), now, alive), null);
  assert.equal(expiryOf(fg(TTL_FOREGROUND_MS + 1), now, alive), 'ttl');
});

test('the ttl values are 15 min waiting, 30 min background, 2 h foreground', () => {
  assert.equal(TTL_WAITING_MS, 15 * 60000);
  assert.equal(TTL_BACKGROUND_MS, 30 * 60000);
  assert.equal(TTL_FOREGROUND_MS, 2 * 3600000);
});

test('enqueue writes one file per ticket with every field, younger than the existing ones', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ command: 'x'.repeat(300) }), opts(dir, c));
  const b = enqueue(fields(), opts(dir, c)); // same millisecond
  assert.notEqual(a.id, b.id);
  assert.ok(b.enqueuedAt > a.enqueuedAt, 'strictly increasing even within one millisecond');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, `${a.id}.json`), 'utf8'));
  for (const k of ['id', 'session', 'cwd', 'toolUseId', 'tool', 'command', 'needGb', 'ownerPid', 'background', 'enqueuedAt', 'admittedAt', 'ttlMs']) assert.ok(k in saved, k);
  assert.equal(saved.command.length, 120);
  assert.equal(saved.admittedAt, null);
  assert.equal(saved.ttlMs, TTL_WAITING_MS);
});

test('FIFO: three tickets are admitted one at a time in arrival order', () => {
  const dir = freshDir();
  const c = clock();
  const [a, b, d] = ['a', 'b', 'd'].map((n) => enqueue(fields({ toolUseId: n, session: n === 'a' ? 's1' : `s-${n}` }), opts(dir, c)));
  assert.equal(tryAdmit(b.id, opts(dir, c)).why, 'queue');
  assert.equal(tryAdmit(d.id, opts(dir, c)).position, 3);
  assert.equal(tryAdmit(a.id, opts(dir, c)).admitted, true);
  c.t += GRACE_MS;
  assert.equal(tryAdmit(d.id, opts(dir, c)).why, 'queue', 'the third still waits for the second');
  assert.equal(tryAdmit(b.id, opts(dir, c)).admitted, true);
  c.t += GRACE_MS;
  assert.equal(tryAdmit(d.id, opts(dir, c)).admitted, true);
});

test('the grace window blocks a second admission within 20 s (injected clock)', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ toolUseId: 'a' }), opts(dir, c));
  const b = enqueue(fields({ toolUseId: 'b', session: 's2' }), opts(dir, c));
  assert.equal(tryAdmit(a.id, opts(dir, c)).admitted, true);
  let measured = 0;
  const counting = () => { measured++; return ok(); };
  c.t += 19_999;
  const blocked = tryAdmit(b.id, opts(dir, c, { measure: counting }));
  assert.equal(blocked.admitted, false);
  assert.equal(blocked.why, 'grace');
  assert.equal(measured, 0, 'no measurement while the grace window runs');
  c.t += 1;
  assert.equal(tryAdmit(b.id, opts(dir, c, { measure: counting })).admitted, true);
  assert.equal(measured, 1);
});

test('low memory keeps the head waiting, and only the head measures', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ toolUseId: 'a' }), opts(dir, c));
  const b = enqueue(fields({ toolUseId: 'b' }), opts(dir, c));
  let measured = 0;
  const counting = (r) => () => { measured++; return r; };
  const behind = tryAdmit(b.id, opts(dir, c, { measure: counting(ok()) }));
  assert.equal(behind.why, 'queue');
  assert.equal(measured, 0, 'a waiter behind the head never measures');
  const headLow = tryAdmit(a.id, opts(dir, c, { measure: counting(low()) }));
  assert.equal(headLow.admitted, false);
  assert.equal(headLow.why, 'memory');
  assert.equal(headLow.reading.freeGb, 1);
  assert.equal(tryAdmit(a.id, opts(dir, c)).admitted, true);
});

test('a measurement error comes back as a result, not a throw, and leaves the ticket waiting', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields(), opts(dir, c));
  const r = tryAdmit(a.id, opts(dir, c, { measure: () => { throw new Error('measurement error: boom'); } }));
  assert.equal(r.admitted, false);
  assert.equal(r.why, 'measure-error');
  assert.match(r.error.message, /boom/);
  assert.equal(ids(dir).length, 1);
});

test('an admitted foreground ticket becomes a lease with the 2 h ttl; a background one gets 30 min', () => {
  const dir = freshDir();
  const c = clock();
  const fg = enqueue(fields({ toolUseId: 'fg' }), opts(dir, c));
  tryAdmit(fg.id, opts(dir, c));
  c.t += GRACE_MS;
  const bg = enqueue(fields({ toolUseId: 'bg', background: true, session: 's2' }), opts(dir, c));
  tryAdmit(bg.id, opts(dir, c));
  const v = view({ dir, now: c.now, isAlive: alive });
  assert.equal(v.waiting.length, 0);
  assert.deepEqual(v.held.map((t) => [t.toolUseId, t.ttlMs, t.admittedAt != null]), [['fg', TTL_FOREGROUND_MS, true], ['bg', TTL_BACKGROUND_MS, true]]);
});

test('an Agent or Task ticket is released at admission, but its admission still starts the grace window', () => {
  for (const tool of ['Agent', 'Task']) {
    const dir = freshDir();
    const c = clock();
    const sub = enqueue(fields({ tool, toolUseId: 'sub' }), opts(dir, c));
    const next = enqueue(fields({ toolUseId: 'next' }), opts(dir, c));
    assert.equal(tryAdmit(sub.id, opts(dir, c)).admitted, true);
    assert.deepEqual(ids(dir), [`${next.id}.json`], `${tool} holds no lease`);
    c.t += 5000;
    assert.equal(tryAdmit(next.id, opts(dir, c)).why, 'grace');
    c.t += GRACE_MS;
    assert.equal(tryAdmit(next.id, opts(dir, c)).admitted, true);
  }
});

test('release removes the foreground lease of a tool_use_id and nothing else', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ toolUseId: 'toolu_a' }), opts(dir, c));
  tryAdmit(a.id, opts(dir, c));
  c.t += GRACE_MS;
  const b = enqueue(fields({ toolUseId: 'toolu_b' }), opts(dir, c));
  tryAdmit(b.id, opts(dir, c));
  assert.equal(release('toolu_zzz', opts(dir, c)), 0);
  assert.equal(release('toolu_a', opts(dir, c)), 1);
  assert.deepEqual(ids(dir), [`${b.id}.json`]);
  assert.equal(release(undefined, opts(dir, c)), 0);
});

test('release leaves a background ticket in place', () => {
  const dir = freshDir();
  const c = clock();
  const bg = enqueue(fields({ toolUseId: 'toolu_bg', background: true }), opts(dir, c));
  tryAdmit(bg.id, opts(dir, c));
  assert.equal(release('toolu_bg', opts(dir, c)), 0);
  assert.deepEqual(ids(dir), [`${bg.id}.json`]);
});

test('release of a call that never ran ends its background lease too, and no other ticket', () => {
  const dir = freshDir();
  const c = clock();
  const bg = enqueue(fields({ toolUseId: 'toolu_bg', background: true }), opts(dir, c));
  tryAdmit(bg.id, opts(dir, c));
  c.t += GRACE_MS;
  const other = enqueue(fields({ session: 's2', toolUseId: 'toolu_other', background: true }), opts(dir, c));
  tryAdmit(other.id, opts(dir, c));
  assert.equal(release('toolu_bg', opts(dir, c, { neverRan: true })), 1);
  assert.deepEqual(ids(dir), [`${other.id}.json`]);
});

test('tryAdmit: a ticket withdrawn right before its admission is committed takes no turn and leaves the queue', () => {
  const dir = freshDir();
  const c = clock();
  const t = enqueue(fields(), opts(dir, c));
  const asked = [];
  const withdrawn = () => { asked.push(fs.existsSync(path.join(dir, 'queue.lock'))); return true; };
  const r = tryAdmit(t.id, opts(dir, c, { withdrawn }));
  assert.equal(r.admitted, false);
  assert.equal(r.why, 'withdrawn');
  assert.deepEqual(asked, [true], 'asked once, under the queue lock');
  assert.deepEqual(ids(dir), []);
  assert.equal(fs.existsSync(path.join(dir, 'meta.json')), false, 'no admission time: the next call does not wait a grace window');
});

test('tryAdmit: nobody is asked about a withdrawal while the ticket cannot be admitted, and a ticket not withdrawn is admitted', () => {
  const dir = freshDir();
  const c = clock();
  const first = enqueue(fields({ session: 'a' }), opts(dir, c));
  const second = enqueue(fields({ session: 'b' }), opts(dir, c));
  let asked = 0;
  const withdrawn = () => { asked++; return false; };
  assert.equal(tryAdmit(second.id, opts(dir, c, { withdrawn })).why, 'queue');
  assert.equal(tryAdmit(first.id, opts(dir, c, { withdrawn, measure: low })).why, 'memory');
  assert.equal(asked, 0);
  assert.equal(tryAdmit(first.id, opts(dir, c, { withdrawn })).admitted, true);
  assert.equal(asked, 1);
});

test('expiry is pruned on every operation: a dead owner frees the line', () => {
  const dir = freshDir();
  const c = clock();
  const gone = enqueue(fields({ ownerPid: 4242, toolUseId: 'gone' }), opts(dir, c));
  const mine = enqueue(fields({ ownerPid: 111, toolUseId: 'mine' }), opts(dir, c));
  const ownerDead = (pid) => pid !== 4242;
  const r = tryAdmit(mine.id, opts(dir, c, { isAlive: ownerDead }));
  assert.equal(r.admitted, true, 'the dead owner no longer stands ahead');
  assert.deepEqual(ids(dir), [`${mine.id}.json`]);
  assert.ok(!ids(dir).includes(`${gone.id}.json`));
});

test('expiry by ttl is pruned: a stale waiter, a stale background lease and a stale foreground lease', () => {
  const dir = freshDir();
  const c = clock();
  const waiter = enqueue(fields({ toolUseId: 'w', ownerPid: null, hookPid: null }), opts(dir, c));
  c.t += TTL_WAITING_MS + 1;
  assert.equal(enqueue(fields({ toolUseId: 'x', ownerPid: null }), opts(dir, c)).id !== waiter.id, true);
  assert.ok(!ids(dir).includes(`${waiter.id}.json`), 'waiting ticket older than 15 min is gone');

  for (const [name, background, ttl] of [['bg', true, TTL_BACKGROUND_MS], ['fg', false, TTL_FOREGROUND_MS]]) {
    const d = freshDir();
    const k = clock();
    const t = enqueue(fields({ toolUseId: name, background, ownerPid: null, hookPid: null }), opts(d, k));
    tryAdmit(t.id, opts(d, k));
    k.t += ttl - 1;
    assert.equal(view({ dir: d, now: k.now, isAlive: alive }).held.length, 1, `${name} lease still held just before its ttl`);
    k.t += 2;
    assert.equal(view({ dir: d, now: k.now, isAlive: alive }).held.length, 0, `${name} lease expired`);
    enqueue(fields({ toolUseId: 'next' }), opts(d, k));
    assert.ok(!ids(d).includes(`${t.id}.json`), `${name} lease pruned from disk by the next operation`);
  }
});

test('a waiting ticket whose hook process died is pruned, so an interrupted call does not block the line', () => {
  const dir = freshDir();
  const c = clock();
  const dead = enqueue(fields({ hookPid: 7777, ownerPid: 111, toolUseId: 'dead' }), opts(dir, c));
  const mine = enqueue(fields({ hookPid: 8888, ownerPid: 111, toolUseId: 'mine' }), opts(dir, c));
  assert.equal(tryAdmit(mine.id, opts(dir, c, { isAlive: (pid) => pid !== 7777 })).admitted, true);
  assert.ok(!ids(dir).includes(`${dead.id}.json`));
});

test('fail open: a corrupt or foreign file in the queue is ignored and removed, never a crash', () => {
  const dir = freshDir();
  const c = clock();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'garbage.json'), '{ not json');
  fs.writeFileSync(path.join(dir, 'wrongshape.json'), JSON.stringify({ id: 'other', enqueuedAt: 'x' }));
  fs.writeFileSync(path.join(dir, 'empty.json'), '');
  fs.writeFileSync(path.join(dir, 'meta.json'), 'oops');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'leave me');
  const a = enqueue(fields(), opts(dir, c));
  assert.equal(tryAdmit(a.id, opts(dir, c)).admitted, true);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${a.id}.json`, 'meta.json', 'notes.txt'].sort());
  assert.equal(view({ dir, now: c.now, isAlive: alive }).held.length, 1);
});

test('fail open: an unusable queue directory throws, so the caller can let the work through', () => {
  const blocker = path.join(fs.mkdtempSync(path.join(root, 'blocked-')), 'ramqueue');
  fs.writeFileSync(blocker, 'a file where the queue folder should be');
  assert.throws(() => enqueue(fields(), { dir: blocker }));
  assert.throws(() => release('toolu_1', { dir: blocker }));
});

test('a stale lock (older than 10 s) is broken; a fresh one makes the caller wait and then give up', () => {
  const dir = freshDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'queue.lock');
  fs.writeFileSync(lock, 'dead.owner');
  const old = new Date(Date.now() - 20000);
  fs.utimesSync(lock, old, old);
  assert.equal(withLock(dir, () => 'ran'), 'ran');
  assert.ok(!fs.existsSync(lock), 'the lock is released');
  fs.writeFileSync(lock, 'live.owner');
  assert.throws(() => withLock(dir, () => 'never', { waitMs: 100 }), /cannot lock the RAM queue/);
  assert.ok(fs.existsSync(lock), 'a fresh lock of another process is left alone');
});

test('lock contention: concurrent processes all enqueue, every ticket survives with a distinct id', async () => {
  const dir = freshDir();
  const code = `import(${JSON.stringify(moduleUrl)}).then(({ enqueue }) => { for (let i = 0; i < 5; i++) enqueue({ session: 's' + process.pid, cwd: '/w', toolUseId: process.pid + '-' + i, tool: 'Bash', command: 'npm test', needGb: 6, ownerPid: null, hookPid: null, background: false }, { dir: process.argv[1], isAlive: () => true }); });`;
  const children = [1, 2, 3, 4].map(() => new Promise((resolve) => {
    const p = spawn(process.execPath, ['-e', code, dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (status) => resolve({ status, err }));
  }));
  for (const r of await Promise.all(children)) assert.equal(r.status, 0, r.err);
  const files = ids(dir);
  assert.equal(files.length, 20);
  assert.equal(new Set(files).size, 20);
  const tickets = waitingOf(view({ dir, isAlive: alive }).waiting);
  assert.equal(new Set(tickets.map((t) => t.enqueuedAt)).size, 20, 'strictly ordered arrival');
  assert.equal(fs.existsSync(path.join(dir, 'queue.lock')), false, 'no lock left behind');
});

test('status text and JSON show held leases and waiters in order, with position, session, folder, command, GB and age', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ session: 'abcdef123456', cwd: '/proj/a', command: 'npm test', toolUseId: 'a' }), opts(dir, c));
  tryAdmit(a.id, opts(dir, c));
  c.t += 5000;
  enqueue(fields({ session: 'zzzz9999', cwd: '/proj/b', command: 'node --test', needGb: 8, toolUseId: 'b' }), opts(dir, c));
  c.t += 5000;
  enqueue(fields({ tool: 'Agent', cwd: '/proj/c', command: '', toolUseId: 'c' }), opts(dir, c));
  const v = view({ dir, now: c.now, isAlive: alive });
  const text = formatStatus(v);
  const lines = text.split('\n');
  assert.equal(lines[0], 'RAM queue: 1 held, 2 waiting');
  assert.match(lines[1], /^held +6 GB 10s s=abcdef12 \/proj\/a Bash: npm test$/);
  assert.match(lines[2], /^wait 1 +8 GB 5s s=zzzz9999 \/proj\/b Bash: node --test$/);
  assert.match(lines[3], /^wait 2 +6 GB 0s .*\/proj\/c Agent: -$/);
  const j = statusJson(v);
  assert.equal(j.held.length, 1);
  assert.deepEqual(j.waiting.map((t) => t.position), [1, 2]);
  assert.equal(j.waiting[0].needGb, 8);
  assert.equal(formatStatus({ time: 0, held: [], waiting: [] }), 'RAM queue: 0 held, 0 waiting');
});

test('CLI: --status and --status --json work against the guard home; anything else is a usage error', () => {
  const home = fs.mkdtempSync(path.join(root, 'cli-'));
  const env = { ...process.env, KAIZEN_GUARD_HOME: home };
  const dir = path.join(home, 'ramqueue');
  enqueue(fields({ cwd: '/proj/cli', command: 'npm test', ownerPid: null, hookPid: null }), { dir, now: Date.now, isAlive: alive });
  const text = spawnSync(process.execPath, [script, '--status'], { encoding: 'utf8', env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^RAM queue: 0 held, 1 waiting\r?\nwait 1 +6 GB .* \/proj\/cli Bash: npm test/);
  const json = spawnSync(process.execPath, [script, '--status', '--json'], { encoding: 'utf8', env });
  assert.equal(JSON.parse(json.stdout).waiting[0].position, 1);
  const empty = spawnSync(process.execPath, [script, '--status'], { encoding: 'utf8', env: { ...env, KAIZEN_GUARD_HOME: path.join(home, 'nothing-here') } });
  assert.match(empty.stdout, /RAM queue: 0 held, 0 waiting/);
  const bad = spawnSync(process.execPath, [script, '--nope'], { encoding: 'utf8', env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /usage/);
});

test('remove deletes a ticket by id and does not fail when it is already gone', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields(), opts(dir, c));
  remove(a.id, dir);
  remove(a.id, dir);
  remove('nope', path.join(dir, 'missing'));
  assert.equal(ids(dir).length, 0);
});

// ---- correction batch: clock, ghosts, locks, heartbeat, switches --------------------------------------------------------

import * as rq from './ramqueue.mjs';

const HOUR = 3600 * 1000;
const seedTicket = (dir, id, over = {}) => {
  fs.mkdirSync(dir, { recursive: true });
  const t = { session: 's', cwd: '/w', toolUseId: null, tool: 'Bash', command: '', needGb: 6, ownerPid: null, hookPid: process.pid, background: false, enqueuedAt: 1, admittedAt: null, ttlMs: TTL_WAITING_MS, ...over, id };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(t));
  return t;
};

test('a lastAdmittedAt in the future is invalid: it is reset under the lock and does not block admission', () => {
  const dir = freshDir();
  const c = clock();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ lastAdmittedAt: c.t + HOUR }));
  const a = enqueue(fields(), opts(dir, c));
  assert.equal(tryAdmit(a.id, opts(dir, c)).admitted, true, 'a clock that jumped back must not freeze the queue for an hour');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).lastAdmittedAt, c.t);
});

test('a future lastAdmittedAt is reset to null by a refused attempt too, and a status read ignores it', () => {
  const dir = freshDir();
  const c = clock();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ lastAdmittedAt: c.t + HOUR }));
  assert.equal(view({ dir, now: c.now, isAlive: alive }).lastAdmittedAt, 0);
  const a = enqueue(fields(), opts(dir, c));
  assert.equal(tryAdmit(a.id, opts(dir, c, { measure: low })).why, 'memory');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).lastAdmittedAt, null);
});

test('a lease admitted in the future is expired: it never blocks the next admission and is removed', () => {
  const dir = freshDir();
  const c = clock();
  seedTicket(dir, 'ghost', { enqueuedAt: c.t, admittedAt: c.t + HOUR, ttlMs: TTL_FOREGROUND_MS });
  assert.equal(view({ dir, now: c.now, isAlive: alive }).held.length, 0);
  const a = enqueue(fields(), opts(dir, c));
  assert.equal(tryAdmit(a.id, opts(dir, c)).admitted, true);
  assert.ok(!ids(dir).includes('ghost.json'));
});

test('enqueue does not inherit a future enqueuedAt: the future ticket is removed and the new one gets the clock time', () => {
  const dir = freshDir();
  const c = clock();
  seedTicket(dir, 'future', { enqueuedAt: c.t + HOUR });
  const a = enqueue(fields(), opts(dir, c));
  assert.equal(a.enqueuedAt, c.t);
  assert.deepEqual(ids(dir), [`${a.id}.json`]);
});

test('small clock differences between processes are not "the future": tickets a few ms ahead survive', () => {
  const dir = freshDir();
  const c = clock();
  seedTicket(dir, 'near', { enqueuedAt: c.t + 3, heartbeatAt: c.t + 3 });
  enqueue(fields(), opts(dir, c));
  assert.ok(ids(dir).includes('near.json'));
});

test('ghost tickets are invalid and removed: an absurd ttl, a lease with no ttl cap, a waiter without an integer hookPid', () => {
  const dir = freshDir();
  const c = clock();
  seedTicket(dir, 'huge-ttl', { enqueuedAt: c.t, admittedAt: c.t, ttlMs: 1e15 });
  seedTicket(dir, 'over-cap', { enqueuedAt: c.t, admittedAt: c.t, ttlMs: TTL_FOREGROUND_MS + 1 });
  seedTicket(dir, 'no-hook', { enqueuedAt: c.t, hookPid: null });
  seedTicket(dir, 'string-hook', { enqueuedAt: c.t, hookPid: '123' });
  seedTicket(dir, 'zero-ttl', { enqueuedAt: c.t, ttlMs: 0 });
  seedTicket(dir, 'fine-lease', { enqueuedAt: c.t, admittedAt: c.t, ttlMs: TTL_FOREGROUND_MS, hookPid: null });
  const v = view({ dir, now: c.now, isAlive: alive });
  assert.deepEqual(v.held.map((t) => t.id), ['fine-lease'], 'a lease needs no hookPid');
  assert.equal(v.waiting.length, 0);
  enqueue(fields(), opts(dir, c));
  assert.deepEqual(ids(dir).filter((n) => n !== 'fine-lease.json').length, 1, 'only the new ticket is left besides the valid lease');
});

test('withLock: a stale lock replaced by a fresh one before the break is left alone, and nobody else can take the lock', () => {
  const dir = freshDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'queue.lock');
  fs.writeFileSync(lock, 'dead.owner');
  const old = new Date(Date.now() - 20000);
  fs.utimesSync(lock, old, old);
  // Between the staleness check and the break another process removes the stale lock and takes a fresh one.
  const beforeBreak = () => { fs.rmSync(lock, { force: true }); fs.writeFileSync(lock, 'fresh.owner'); };
  assert.throws(() => withLock(dir, () => 'never', { waitMs: 150, beforeBreak }), /cannot lock the RAM queue/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'fresh.owner', 'the fresh lock was never touched');
  assert.throws(() => fs.openSync(lock, 'wx'), /EEXIST/, 'no gap in which a third process could take the lock');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n !== 'queue.lock'), [], 'no breaker or stale leftovers');
});

test('withLock: three processes: B sees a stale lock that A has replaced; B never renames or removes A\'s live lock, so C cannot take it', () => {
  const dir = freshDir();
  const lock = path.join(dir, 'queue.lock');
  let cHolds = false;
  let heldBy;
  withLock(dir, () => {
    heldBy = fs.readFileSync(lock, 'utf8');
    const realStat = fs.statSync;
    const realRename = fs.renameSync;
    // B reads the old, stale state of the lock once (A's lock looks stale to it).
    fs.statSync = (p, ...rest) => {
      const s = realStat(p, ...rest);
      if (p === lock) { fs.statSync = realStat; return { ...s, mtimeMs: Date.now() - 60000 }; }
      return s;
    };
    // If B ever moves the lock away, the lock path is empty for a moment and C takes it there.
    fs.renameSync = (a, b) => {
      realRename(a, b);
      if (a === lock) { fs.renameSync = realRename; fs.writeFileSync(lock, 'C-token', { flag: 'wx' }); cHolds = true; }
    };
    try {
      assert.throws(() => withLock(dir, () => 'never', { waitMs: 150 }), /cannot lock the RAM queue/);
    } finally {
      fs.statSync = realStat;
      fs.renameSync = realRename;
    }
    assert.equal(cHolds, false, 'C did not take the lock while A held it');
    assert.equal(fs.readFileSync(lock, 'utf8'), heldBy, 'A still holds its own lock');
  });
  assert.equal(fs.existsSync(lock), false, 'A released it normally');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('withLock: a genuinely stale lock is broken under the breaker lock, which is released afterwards', () => {
  const dir = freshDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'queue.lock');
  fs.writeFileSync(lock, 'dead.owner');
  const old = new Date(Date.now() - 20000);
  fs.utimesSync(lock, old, old);
  let breakerSeen = false;
  const beforeBreak = () => { breakerSeen = fs.existsSync(`${lock}.break`); };
  assert.equal(withLock(dir, () => 'ran', { beforeBreak }), 'ran');
  assert.equal(breakerSeen, false, 'the staleness is judged before the breaker is taken');
  assert.deepEqual(fs.readdirSync(dir), [], 'neither the lock nor the breaker is left behind');
});

test('withLock: a fresh breaker lock means someone else is breaking: do not break, keep waiting', () => {
  const dir = freshDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'queue.lock');
  fs.writeFileSync(lock, 'dead.owner');
  const old = new Date(Date.now() - 20000);
  fs.utimesSync(lock, old, old);
  fs.writeFileSync(`${lock}.break`, 'other.breaker');
  assert.throws(() => withLock(dir, () => 'never', { waitMs: 150 }), /cannot lock the RAM queue/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'dead.owner', 'the stale lock is untouched while another process holds the breaker');
  assert.equal(fs.readFileSync(`${lock}.break`, 'utf8'), 'other.breaker');
});

test('withLock: a stale breaker lock (older than 10 s) is removed and the queue still locks', () => {
  const dir = freshDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'queue.lock');
  fs.writeFileSync(lock, 'dead.owner');
  fs.writeFileSync(`${lock}.break`, 'dead.breaker');
  const old = new Date(Date.now() - 20000);
  fs.utimesSync(lock, old, old);
  fs.utimesSync(`${lock}.break`, old, old);
  assert.equal(withLock(dir, () => 'ran', { waitMs: 2000 }), 'ran');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('withLock: releasing never removes a lock it does not own', () => {
  const dir = freshDir();
  const lock = path.join(dir, 'queue.lock');
  // The lock was broken and taken by another process while this one still ran its critical section.
  assert.equal(withLock(dir, () => { fs.writeFileSync(lock, 'someone.else'); return 'ran'; }), 'ran');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'someone.else');
  // And when the lock is simply gone, the release is silent.
  fs.rmSync(lock);
  assert.equal(withLock(dir, () => { fs.rmSync(lock); return 'ran'; }), 'ran');
});

test('readTickets removes a file only for bad JSON or shape; any other read error keeps it', () => {
  const dir = freshDir();
  const c = clock();
  seedTicket(dir, 'lease', { enqueuedAt: c.t, admittedAt: c.t, ttlMs: TTL_FOREGROUND_MS });
  seedTicket(dir, 'other', { enqueuedAt: c.t + 1 });
  fs.writeFileSync(path.join(dir, 'junk.json'), '{ nope');
  const readFile = (file, enc) => {
    if (file.endsWith('lease.json')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return fs.readFileSync(file, enc);
  };
  const got = rq.readTickets(dir, { repair: true, readFile });
  assert.deepEqual(got.map((t) => t.id), ['other']);
  assert.ok(fs.existsSync(path.join(dir, 'lease.json')), 'a busy lease is skipped, not deleted');
  assert.ok(!fs.existsSync(path.join(dir, 'junk.json')), 'a damaged file is still removed');
});

test('withLock: a failed write of the owner token leaves no lock behind and rethrows', () => {
  const dir = freshDir();
  const write = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
  assert.throws(() => withLock(dir, () => 'never', { write }), /ENOSPC/);
  assert.equal(fs.existsSync(path.join(dir, 'queue.lock')), false);
  assert.equal(withLock(dir, () => 'ran'), 'ran', 'the next caller takes the lock at once');
});

test('heartbeat: every attempt refreshes the waiter, and a waiter silent for 30 s is pruned even if its pid looks alive', () => {
  const dir = freshDir();
  const c = clock();
  const quiet = enqueue(fields({ toolUseId: 'quiet' }), opts(dir, c));
  const active = enqueue(fields({ toolUseId: 'active' }), opts(dir, c));
  for (let i = 0; i < 5; i++) { c.t += 10000; tryAdmit(active.id, opts(dir, c, { measure: low })); }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, `${active.id}.json`), 'utf8'));
  assert.equal(saved.heartbeatAt, c.t, 'the heartbeat follows the clock');
  assert.ok(!ids(dir).includes(`${quiet.id}.json`), 'a waiter that stopped polling 30+ s ago is gone');
  assert.ok(ids(dir).includes(`${active.id}.json`));
  const fresh = enqueue(fields({ toolUseId: 'fresh' }), opts(dir, c));
  c.t += 30000;
  assert.ok(ids(dir).includes(`${fresh.id}.json`));
  assert.equal(view({ dir, now: c.now, isAlive: alive }).waiting.length, 2, 'exactly 30 s is still fine');
  c.t += 1;
  assert.equal(view({ dir, now: c.now, isAlive: alive }).waiting.length, 0, 'past 30 s without a heartbeat they are expired');
});

test('heartbeat: a lease does not need one', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields(), opts(dir, c));
  tryAdmit(a.id, opts(dir, c));
  c.t += 10 * 60 * 1000;
  assert.equal(view({ dir, now: c.now, isAlive: alive }).held.length, 1);
});

test('the heartbeat limit grows with the poll interval: max(30 s, 6 polls)', () => {
  const now = 10_000_000;
  const w = T('w', now - 40000, { heartbeatAt: now - 40000, hookPid: 1 });
  assert.equal(expiryOf(w, now, alive, 5000), 'heartbeat');
  assert.equal(expiryOf(w, now, alive, 7000), null, '6 x 7 s = 42 s');
  assert.equal(expiryOf(w, now, alive, 5000), 'heartbeat');
});

test('tryAdmit: a measurement that changes the queue (an older waiter appears) stops the admission', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ toolUseId: 'a' }), opts(dir, c));
  const older = () => { seedTicket(dir, 'older', { enqueuedAt: a.enqueuedAt - 1000, heartbeatAt: c.t }); return ok(); };
  const r = tryAdmit(a.id, opts(dir, c, { measure: older }));
  assert.equal(r.admitted, false);
  assert.equal(r.why, 'queue');
  assert.equal(r.position, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${a.id}.json`), 'utf8')).admittedAt, null);
});

test('tryAdmit: a measurement during which another admission lands (newer lastAdmittedAt) stops the admission', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ toolUseId: 'a' }), opts(dir, c));
  const landed = () => { fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ lastAdmittedAt: c.t })); return ok(); };
  const r = tryAdmit(a.id, opts(dir, c, { measure: landed }));
  assert.equal(r.admitted, false);
  assert.equal(r.why, 'grace');
});

test('tryAdmit never commits after the deadline: a measurement that outlasts it is not an admission', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ toolUseId: 'a' }), opts(dir, c));
  const slow = () => { c.t += 5000; return ok(); };
  const r = tryAdmit(a.id, opts(dir, c, { measure: slow, deadline: c.t + 4000 }));
  assert.equal(r.admitted, false);
  assert.equal(r.why, 'deadline');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${a.id}.json`), 'utf8')).admittedAt, null);
  assert.ok(!fs.existsSync(path.join(dir, 'meta.json')), 'no admission time was recorded');
});

test('tryAdmit with the deadline already passed does not measure at all', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields(), opts(dir, c));
  let measured = 0;
  const r = tryAdmit(a.id, opts(dir, c, { deadline: c.t, measure: () => { measured++; return ok(); } }));
  assert.equal(r.admitted, false);
  assert.equal(r.why, 'deadline');
  assert.equal(measured, 0);
});

test('the test switches are ignored unless KAIZEN_GUARD_TEST=1: grace, poll, owner, fixed reading and deadline', () => {
  const saved = { ...process.env };
  try {
    delete process.env.KAIZEN_GUARD_TEST;
    Object.assign(process.env, { KAIZEN_RAMQUEUE_GRACE_MS: '0', KAIZEN_RAMQUEUE_POLL_MS: '1', KAIZEN_RAMQUEUE_OWNER_PID: '424242', KAIZEN_MEMCHECK_FAKE_FREE_GB: '0', KAIZEN_MEMCHECK_DEADLINE_MS: '10' });
    assert.equal(rq.graceMs(), GRACE_MS);
    assert.equal(rq.pollMs(), rq.POLL_MS);
    assert.equal(rq.waitBudgetMs(), rq.WAIT_BUDGET_MS);
    assert.equal(rq.usesRealMeasure(), true);
    assert.notEqual(rq.findOwnerPid(Date.now() + 15000), 424242);
    assert.notEqual(rq.ramMeasure(0, Date.now() + 15000).measure, 'fixed test reading');
    process.env.KAIZEN_GUARD_TEST = '1';
    assert.equal(rq.graceMs(), 0);
    assert.equal(rq.pollMs(), 1);
    assert.equal(rq.waitBudgetMs(), 10);
    assert.equal(rq.findOwnerPid(), 424242);
    assert.equal(rq.ramMeasure(0).measure, 'fixed test reading');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('the wait budget is 540 s, a test deadline can only shorten it, and it leaves room under the 600 s hook timeout', () => {
  assert.equal(rq.WAIT_BUDGET_MS, 540000);
  assert.equal(rq.waitBudgetMs({ KAIZEN_GUARD_TEST: '1', KAIZEN_MEMCHECK_DEADLINE_MS: '99999999' }), 540000, 'capped');
  assert.equal(rq.waitBudgetMs({ KAIZEN_GUARD_TEST: '1', KAIZEN_MEMCHECK_DEADLINE_MS: '1500' }), 1500);
  assert.equal(rq.waitBudgetMs({ KAIZEN_MEMCHECK_DEADLINE_MS: '1500' }), 540000, 'ignored without the test switch');
  assert.equal(rq.waitBudgetMs({ KAIZEN_GUARD_TEST: '1', KAIZEN_MEMCHECK_DEADLINE_MS: 'x' }), 540000);
});

test('the command a ticket keeps is only what the caller gives; status shows nothing else', () => {
  const dir = freshDir();
  const c = clock();
  const a = enqueue(fields({ command: 'npm test' }), opts(dir, c));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${a.id}.json`), 'utf8')).command, 'npm test');
  assert.match(formatStatus(view({ dir, now: c.now, isAlive: alive })), /Bash: npm test/);
});

// ---- one queue, session turns, one suite per session, reservation -----------------------------------------------------

const MIN = 60 * 1000;
const turnsPath = (dir) => path.join(path.dirname(dir), 'state', 'session-turns.json');
const entry = (session, state, at, over = {}) => ({ session, name: `name of ${session}`, state, priority: 50, reason: '', setAt: at, expiresAt: at + HOUR, ...over });
const writeTurns = (dir, sessions, coordinator = null) => {
  fs.mkdirSync(path.dirname(turnsPath(dir)), { recursive: true });
  fs.writeFileSync(turnsPath(dir), JSON.stringify({ version: 1, coordinator, updatedAt: 0, sessions }));
};
const measuredGb = (freeGb) => (needGb) => ({ ok: freeGb >= needGb, freeGb });
const counter = (take = ok) => { const c = (needGb) => { c.calls++; return take(needGb); }; c.calls = 0; return c; };
// A queued ticket of one session, admitted when `admit` is set.
const queued = (dir, c, over, admit = false) => {
  const t = enqueue(fields({ toolUseId: over.session, ...over }), opts(dir, c));
  if (admit) assert.equal(tryAdmit(t.id, opts(dir, c)).admitted, true, `set-up admission of ${over.session}`);
  return t;
};

test('one queue: a copy installed in another profile uses <home>/.claude/kaizen/ramqueue, and KAIZEN_GUARD_HOME still wins', () => {
  const home = fs.mkdtempSync(path.join(root, 'profiles-'));
  const install = path.join(home, '.claude-worker', 'kaizen');
  for (const part of [['tools', 'memcheck'], ['hooks', 'lib']]) {
    fs.cpSync(fileURLToPath(new URL(`../../${part.join('/')}`, import.meta.url)), path.join(install, ...part), { recursive: true });
  }
  fs.writeFileSync(path.join(install, 'manifest.json'), '{}');
  const override = path.join(home, 'override');
  for (const [dir, cwd] of [[path.join(home, '.claude', 'kaizen', 'ramqueue'), '/shared'], [path.join(install, 'ramqueue'), '/own-install'], [path.join(override, 'ramqueue'), '/override']]) {
    enqueue(fields({ cwd, ownerPid: null, hookPid: null }), { dir });
  }
  const status = (extra) => {
    const env = { ...process.env, KAIZEN_GUARD_TEST: '1', KAIZEN_RAMQUEUE_USER_HOME: home };
    delete env.KAIZEN_GUARD_HOME;
    const r = spawnSync(process.execPath, [path.join(install, 'tools', 'memcheck', 'ramqueue.mjs'), '--status'], { encoding: 'utf8', env: { ...env, ...extra } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const shared = status({});
  assert.match(shared, /\/shared/);
  assert.doesNotMatch(shared, /\/own-install|\/override/);
  const forced = status({ KAIZEN_GUARD_HOME: override });
  assert.match(forced, /\/override/);
  assert.doesNotMatch(forced, /\/shared|\/own-install/);
});

test('order: turn before unlisted before wait, then priority, then age; with no turns it is plain FIFO', () => {
  const now = 10_000_000;
  const tickets = ['waiting', 'plain', 'late-turn', 'urgent-turn', 'younger-turn'].map((s, i) => T(s, 100 * (i + 1), { session: s }));
  const turns = [
    entry('waiting', 'wait', now, { priority: 0 }),
    entry('late-turn', 'turn', now, { priority: 20 }),
    entry('urgent-turn', 'turn', now, { priority: 10 }),
    entry('younger-turn', 'turn', now, { priority: 20 }),
  ];
  const order = ['urgent-turn', 'late-turn', 'younger-turn', 'plain', 'waiting'];
  assert.deepEqual(waitingOf(tickets, turns).map((t) => t.id), order);
  order.forEach((id, i) => {
    const a = admission(tickets, null, id, { now, memoryOk: true, turns });
    assert.deepEqual(a, i === 0 ? { admit: true, why: 'ok', position: 1 } : { admit: false, why: 'queue', position: i + 1 }, id);
  });
  assert.deepEqual(waitingOf(tickets).map((t) => t.id), ['waiting', 'plain', 'late-turn', 'urgent-turn', 'younger-turn']);
});

test('order: the turns file next to the queue folder moves a later session ahead, in admission and in the status', () => {
  const dir = freshDir();
  const c = clock();
  const older = queued(dir, c, { session: 'older' });
  const newer = queued(dir, c, { session: 'newer' });
  writeTurns(dir, [entry('newer', 'turn', c.t)]);
  assert.deepEqual(view({ dir, now: c.now, isAlive: alive }).waiting.map((t) => t.session), ['newer', 'older']);
  assert.equal(tryAdmit(older.id, opts(dir, c)).position, 2);
  assert.equal(tryAdmit(newer.id, opts(dir, c)).admitted, true);
});

test('pause: a waiter paused while it waits is told so, loses its ticket and is not measured; a paused launch too', () => {
  for (const tool of ['Bash', 'Agent']) {
    const dir = freshDir();
    const c = clock();
    const t = queued(dir, c, { session: 'p', tool });
    writeTurns(dir, [entry('p', 'pause', c.t, { reason: 'not urgent' })]);
    const measure = counter();
    const r = tryAdmit(t.id, opts(dir, c, { measure }));
    assert.equal(r.admitted, false);
    assert.equal(r.why, 'paused');
    assert.equal(r.pause.reason, 'not urgent');
    assert.equal(measure.calls, 0);
    assert.deepEqual(ids(dir), []);
  }
});

test('pause: a lease already held is never touched', () => {
  const dir = freshDir();
  const c = clock();
  const held = queued(dir, c, { session: 'p' }, true);
  writeTurns(dir, [entry('p', 'pause', c.t)]);
  assert.equal(tryAdmit(held.id, opts(dir, c)).why, 'held');
  assert.equal(view({ dir, now: c.now, isAlive: alive }).held.length, 1);
  assert.equal(release('p', opts(dir, c)), 1);
});

test('pause: a paused waiter never holds back the tickets behind it, and an expired pause no longer holds anyone', () => {
  const dir = freshDir();
  const c = clock();
  const paused = queued(dir, c, { session: 'p' });
  const behind = queued(dir, c, { session: 'q' });
  writeTurns(dir, [entry('p', 'pause', c.t, { expiresAt: c.t + GRACE_MS })]);
  assert.equal(tryAdmit(behind.id, opts(dir, c)).admitted, true);
  c.t += GRACE_MS;
  assert.equal(tryAdmit(paused.id, opts(dir, c)).admitted, true);
});

test('one suite per session: a second suite of the same session waits, is not measured, and the ticket behind it goes first', () => {
  const dir = freshDir();
  const c = clock();
  queued(dir, c, { session: 's', toolUseId: 'first' }, true);
  c.t += GRACE_MS;
  const second = queued(dir, c, { session: 's', toolUseId: 'second' });
  const other = queued(dir, c, { session: 'other' });
  const measure = counter();
  const r = tryAdmit(second.id, opts(dir, c, { measure }));
  assert.equal(r.admitted, false);
  assert.equal(r.why, 'session');
  assert.equal(measure.calls, 0);
  assert.equal(tryAdmit(other.id, opts(dir, c)).admitted, true);
  release('first', opts(dir, c));
  c.t += GRACE_MS;
  assert.equal(tryAdmit(second.id, opts(dir, c)).admitted, true);
});

test('one suite per session: a background lease blocks its session for 5 minutes, a foreground one for 15', () => {
  assert.equal(rq.RECENT_LEASE_MS, 5 * MIN);
  assert.equal(rq.FOREGROUND_BLOCK_MS, 15 * MIN);
  const now = 10_000_000;
  const why = (lease, waiter = {}) => admission(
    [T('lease', 1, { session: 's', ...lease }), T('next', 100, { session: 's', ...waiter })], null, 'next', { now, memoryOk: true },
  ).why;
  const background = (age) => ({ background: true, admittedAt: now - age });
  const foreground = (age) => ({ background: false, admittedAt: now - age });
  assert.equal(why(background(4 * MIN + 59_000)), 'session');
  assert.equal(why(background(5 * MIN)), 'ok');
  assert.equal(why(foreground(15 * MIN - 1)), 'session');
  assert.equal(why(foreground(15 * MIN)), 'ok');
  assert.equal(why({ ...foreground(MIN), tool: 'PowerShell' }), 'session', 'a PowerShell lease holds a Bash call');
  assert.equal(why(foreground(MIN), { tool: 'PowerShell' }), 'session');
  for (const tool of ['Agent', 'Task']) assert.equal(why(foreground(MIN), { tool }), 'ok', `${tool} is never held`);
});

test('one suite per session: tickets with no session id are not one session, and the 15 minutes change neither ttl nor grace', () => {
  const now = 10_000_000;
  const tickets = [T('lease', 1, { session: '', admittedAt: now - MIN }), T('next', 100, { session: '' })];
  assert.equal(admission(tickets, null, 'next', { now, memoryOk: true }).why, 'ok');
  assert.equal(TTL_FOREGROUND_MS, 2 * HOUR);
  assert.equal(expiryOf(T('a', 1, { admittedAt: now - 16 * MIN, ttlMs: TTL_FOREGROUND_MS }), now, alive), null);
});

test('reservation: 12 GB free with a fresh 6 GB lease admits 6 GB and refuses 7; after 5 minutes both pass', () => {
  for (const [needGb, age, admitted] of [[6, 0, true], [7, 0, false], [7, 5 * MIN - 1, false], [7, 5 * MIN, true]]) {
    const dir = freshDir();
    const c = clock();
    queued(dir, c, { session: 'a', needGb: 6 }, true);
    c.t += Math.max(age, GRACE_MS);
    const t = queued(dir, c, { session: 'b', needGb });
    const r = tryAdmit(t.id, opts(dir, c, { measure: measuredGb(12) }));
    assert.equal(r.admitted, admitted, `need ${needGb} GB, ${age} ms later`);
    assert.equal(r.reading.freeGb, 12, 'the measured number stays');
    assert.equal(r.reading.reservedGb ?? 0, age >= 5 * MIN ? 0 : 6);
  }
});

test('reservation: it sums every recent shell lease, ignores launches and old ones, and never goes below zero', () => {
  const now = 10_000_000;
  const lease = (id, over) => T(id, 1, { admittedAt: now - MIN, ...over });
  const tickets = [lease('a', { needGb: 4 }), lease('b', { needGb: 3, tool: 'PowerShell', background: true }), lease('c', { needGb: 9, tool: 'Agent' }), lease('d', { needGb: 8, admittedAt: now - 5 * MIN }), T('w', 5, { needGb: 2 })];
  assert.equal(rq.reservedGb(tickets, now), 7);
  const reading = rq.withReservation({ ok: true, freeGb: 2 }, 0, 7);
  assert.equal(reading.ok, true, '0 GB always fits');
  assert.equal(rq.withReservation({ ok: true, freeGb: 2 }, 1, 7).ok, false);
});

test('reservation: the status shows the reserved amount only when it is not zero', () => {
  const dir = freshDir();
  const c = clock();
  queued(dir, c, { session: 'a', needGb: 6 }, true);
  const fresh = view({ dir, now: c.now, isAlive: alive });
  assert.match(formatStatus(fresh), /^reserved +6 GB /m);
  assert.equal(statusJson(fresh).reservedGb, 6);
  c.t += 5 * MIN;
  const later = view({ dir, now: c.now, isAlive: alive });
  assert.doesNotMatch(formatStatus(later), /reserved/);
  assert.equal('reservedGb' in statusJson(later), false);
});

test('early stop: 120 s of low readings in a row; an enough reading or losing the head of the line starts over', () => {
  assert.equal(rq.EARLY_STOP_MS, 120_000);
  const lowReading = { why: 'memory', reading: { ok: false } };
  assert.equal(rq.lowSinceAfter(null, lowReading, 1000), 1000);
  assert.equal(rq.lowSinceAfter(1000, lowReading, 9000), 1000);
  assert.equal(rq.lowSinceAfter(1000, { why: 'grace' }, 9000), 1000, 'no reading, still the head');
  assert.equal(rq.lowSinceAfter(1000, { why: 'measure-error' }, 9000), 1000);
  assert.equal(rq.lowSinceAfter(1000, { why: 'grace', reading: { ok: true } }, 9000), null);
  assert.equal(rq.lowSinceAfter(1000, { why: 'queue' }, 9000), null);
  assert.equal(rq.lowSinceAfter(1000, { why: 'session' }, 9000), null);
  assert.equal(rq.lowSinceAfter(1000, { why: 'queue', reading: { ok: false } }, 9000), null);
  assert.equal(rq.earlyStopMs({ KAIZEN_MEMCHECK_EARLY_STOP_MS: '5' }), 120_000, 'ignored without the test switch');
  assert.equal(rq.earlyStopMs({ KAIZEN_GUARD_TEST: '1', KAIZEN_MEMCHECK_EARLY_STOP_MS: '5' }), 5);
});

test('early stop: memory held back for a job just admitted is not a shortage; a low measurement is', () => {
  const judged = (freeGb) => ({ why: 'memory', reading: rq.withReservation({ ok: freeGb >= 6, freeGb }, 6, 10) });
  assert.equal(judged(12).reading.ok, false, 'the reservation still refuses the admission');
  assert.equal(rq.lowSinceAfter(null, judged(12), 1000), null);
  assert.equal(rq.lowSinceAfter(1000, judged(12), 9000), null, 'an enough measurement starts over');
  assert.equal(rq.lowSinceAfter(null, judged(4), 1000), 1000);
  assert.equal(rq.lowSinceAfter(1000, judged(4), 9000), 1000);
});

// ---- exact reservation, turns changed during a measurement, atomic writes ---------------------------------------------

import * as mc from './memcheck.mjs';

const GIB = 1024 ** 3;
const machine = (freeGb) => ({ kind: 'fake machine', total: 64 * GIB, free: freeGb * GIB, procs: [], isOrphan: () => false });

test('reservation: the threshold is judged on the exact free amount, and only messages round it', () => {
  assert.equal(rq.withReservation({ ok: true, freeGb: 12, freeExactGb: 11.96 }, 6, 6).ok, false);
  assert.equal(rq.withReservation({ ok: true, freeGb: 12, freeExactGb: 12 }, 6, 6).ok, true);
  assert.equal(rq.withReservation({ ok: true, freeGb: 6.3, freeExactGb: 6.3 }, 6, 0.1 + 0.2).ok, true, 'a float error of the sum is not a shortage');
  for (const [freeGb, admitted] of [[11.96, false], [12, true]]) {
    const reading = mc.readingOf(machine(freeGb), 6);
    assert.deepEqual([reading.freeGb, reading.freeExactGb, reading.ok], [12, freeGb, true]);
    const dir = freshDir();
    const c = clock();
    queued(dir, c, { session: 'a', needGb: 6 }, true);
    c.t += GRACE_MS;
    const t = queued(dir, c, { session: 'b', needGb: 6 });
    assert.equal(tryAdmit(t.id, opts(dir, c, { measure: () => reading })).admitted, admitted, `${freeGb} GB free`);
  }
});

test('tryAdmit: a pause written during the measurement drops the ticket, and a turn written for another waiter goes first', () => {
  for (const tool of ['Bash', 'Agent']) {
    const dir = freshDir();
    const c = clock();
    const t = queued(dir, c, { session: 'p', tool });
    const r = tryAdmit(t.id, opts(dir, c, { measure: () => { writeTurns(dir, [entry('p', 'pause', c.t)]); return ok(); } }));
    assert.deepEqual([r.admitted, r.why], [false, 'paused'], tool);
    assert.deepEqual(ids(dir), [], `${tool}: the ticket is removed`);
    assert.equal(fs.existsSync(path.join(dir, 'meta.json')), false, `${tool}: no admission recorded`);
  }
  const dir = freshDir();
  const c = clock();
  const first = queued(dir, c, { session: 'first' });
  queued(dir, c, { session: 'second' });
  const r = tryAdmit(first.id, opts(dir, c, { measure: () => { writeTurns(dir, [entry('second', 'turn', c.t)]); return ok(); } }));
  assert.deepEqual([r.admitted, r.why, r.position], [false, 'queue', 2]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${first.id}.json`), 'utf8')).admittedAt, null);
  assert.equal(fs.existsSync(path.join(dir, 'meta.json')), false, 'no admission recorded');
});

// Runs `run` while the first `times` renames fail with `code`. Returns how many renames were tried.
const failingRename = (times, code, run) => {
  const real = fs.renameSync;
  let calls = 0;
  fs.renameSync = (from, to) => {
    if (++calls <= times) throw Object.assign(new Error(`${code}: rename`), { code });
    return real(from, to);
  };
  try { run(); } finally { fs.renameSync = real; }
  return calls;
};
const oldFile = () => {
  const dir = fs.mkdtempSync(path.join(root, 'atomic-'));
  const file = path.join(dir, 'turns.json');
  fs.writeFileSync(file, '"old"');
  return { dir, file };
};

test('writeAtomic retries a rename that a reader of the file refused for a moment', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const { dir, file } = oldFile();
    assert.equal(failingRename(2, code, () => rq.writeAtomic(file, 'new')), 3, code);
    assert.equal(fs.readFileSync(file, 'utf8'), '"new"');
    assert.deepEqual(fs.readdirSync(dir), ['turns.json']);
  }
});

test('writeAtomic gives up within its bound: the old file stays whole and no temporary file is left', () => {
  const busy = oldFile();
  const started = Date.now();
  const tries = failingRename(Infinity, 'EPERM', () => assert.throws(() => rq.writeAtomic(busy.file, 'new'), /EPERM/));
  assert.ok(tries > 1 && Date.now() - started < 2000, `${tries} tries in ${Date.now() - started} ms`);
  const other = oldFile();
  assert.equal(failingRename(Infinity, 'EXDEV', () => assert.throws(() => rq.writeAtomic(other.file, 'new'), /EXDEV/)), 1, 'another error is not retried');
  for (const { dir, file } of [busy, other]) {
    assert.equal(fs.readFileSync(file, 'utf8'), '"old"');
    assert.deepEqual(fs.readdirSync(dir), ['turns.json']);
  }
});

// ---- a lease kept over several jobs ---------------------------------------------------------------------------------

const MINUTE = 60000;
const admittedLease = (dir, c, over) => {
  const t = enqueue(fields(over), opts(dir, c));
  assert.equal(tryAdmit(t.id, opts(dir, c, { graceMs: 0 })).admitted, true);
  return t;
};
const admittedAtOf = (dir, c, id) => view({ dir, now: c.now, isAlive: alive }).held.find((t) => t.id === id)?.admittedAt;
const keep = (dir, c, id, reading = ok()) => keepLease(id, reading, { dir, now: c.now, isAlive: alive, waiterLimitMs: MINUTE });
// What a new caller of this session would be told, with 10 GB free; its ticket does not stay.
const askAs = (dir, c, session) => {
  const t = enqueue(fields({ session, toolUseId: 'toolu_ask' }), opts(dir, c));
  const r = tryAdmit(t.id, opts(dir, c, { graceMs: 0, measure: () => ({ ok: true, freeGb: 10 }) }));
  remove(t.id, dir);
  return r.why;
};
// A waiter that stays alive for this long: it refreshes its heartbeat as its hook would.
const waitFor = (dir, c, over, ms) => {
  const t = enqueue(fields(over), opts(dir, c));
  for (let left = ms; left > 0; left -= 20000) {
    c.t += Math.min(left, 20000);
    tryAdmit(t.id, opts(dir, c, { measure: low }));
  }
  return t;
};

test('keepLease renews a lease older than 60 s: it holds its memory and its session as a new one', () => {
  for (const minutes of [6, 16]) {
    const dir = freshDir();
    const c = clock();
    const lease = admittedLease(dir, c, { session: 'suite' });
    c.t += minutes * MINUTE;
    assert.equal(keep(dir, c, lease.id), null);
    assert.equal(admittedAtOf(dir, c, lease.id), c.t, `${minutes} min`);
    assert.equal(askAs(dir, c, 'other'), 'memory', `${minutes} min`);
    assert.equal(askAs(dir, c, 'suite'), 'session', `${minutes} min`);
    c.t += TTL_FOREGROUND_MS;
    assert.ok(admittedAtOf(dir, c, lease.id), 'the ttl started again');
  }
});

test('keepLease leaves a lease of 60 s or less as it is', () => {
  const dir = freshDir();
  const c = clock();
  const lease = admittedLease(dir, c);
  const at = c.t;
  c.t += MINUTE;
  assert.equal(keep(dir, c, lease.id), null);
  assert.equal(admittedAtOf(dir, c, lease.id), at);
  c.t += 1;
  assert.equal(keep(dir, c, lease.id), null);
  assert.equal(admittedAtOf(dir, c, lease.id), c.t);
});

test('keepLease says why a lease may not go on, and then does not renew it', () => {
  const setup = (session = 'suite') => {
    const dir = freshDir();
    const c = clock();
    const lease = admittedLease(dir, c, { session });
    const at = c.t;
    c.t += 2 * MINUTE;
    return { dir, c, lease, at };
  };
  const untouched = ({ dir, c, lease, at }) => assert.equal(admittedAtOf(dir, c, lease.id), at);

  const gone = setup();
  assert.deepEqual(keep(gone.dir, gone.c, 'no-such-ticket'), { why: 'lost' });
  assert.deepEqual(keep(gone.dir, gone.c, enqueue(fields(), opts(gone.dir, gone.c)).id), { why: 'lost' }, 'a waiting ticket is no lease');

  const paused = setup();
  const turns = path.join(path.dirname(paused.dir), 'state', 'session-turns.json');
  fs.mkdirSync(path.dirname(turns), { recursive: true });
  fs.writeFileSync(turns, JSON.stringify({ version: 1, coordinator: null, sessions: [{ session: 'suite', state: 'pause', setAt: paused.c.t, expiresAt: paused.c.t + MINUTE }] }));
  assert.deepEqual(keep(paused.dir, paused.c, paused.lease.id), { why: 'paused' });
  untouched(paused);

  const short = setup();
  admittedLease(short.dir, short.c, { session: 'other', toolUseId: 'toolu_2' });
  const lost = keep(short.dir, short.c, short.lease.id, { ok: true, freeGb: 10 });
  assert.deepEqual([lost.why, lost.reading.reservedGb], ['memory', 6]);
  assert.equal(keep(short.dir, short.c, short.lease.id, low()).why, 'memory');
  untouched(short);

  for (const [name, session, waiter, ms, why] of [
    ['another session, over the limit', 'suite', 'other', MINUTE + 1, 'waiter'],
    ['another session, at the limit', 'suite', 'other', MINUTE, undefined],
    ['the same session', 'suite', 'suite', 2 * MINUTE, undefined],
    ['neither has a session id', '', '', MINUTE + 1, 'waiter'],
  ]) {
    const s = setup(session);
    waitFor(s.dir, s.c, { session: waiter, toolUseId: 'toolu_w' }, ms);
    assert.equal(keep(s.dir, s.c, s.lease.id)?.why, why, name);
    if (why) untouched(s);
  }
});

// ---- the suite turn: a full suite takes the machine ----------------------------------------------------------------

// A pure waiting suite ticket, and a held one.
const S = (id, enqueuedAt, over = {}) => T(id, enqueuedAt, { suite: true, session: id, ...over });
const heldSuite = (id, session, at) => S(id, 1, { session, admittedAt: at });
const idsOf = (tickets) => tickets.map((t) => t.id);
// A queued suite of one session, admitted when `admit` is set.
const queuedSuite = (dir, c, session, over = {}, admit = false) => queued(dir, c, { session, suite: true, ...over }, admit);
const stored = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
// Makes the next write of this ticket fail: its temporary file cannot be written over a directory.
const blockWrite = (dir, id) => fs.mkdirSync(path.join(dir, `${id}.json.${process.pid}.tmp`));
// A shell job or a launch of `over.session` asks while the suites of `others` are in the queue.
const askWith = (others, over, { turns = [], meta = null, memoryOk = true, now = 10_000_000 } = {}) =>
  rq.admission([T('m', 100, { session: 'x', ...over }), ...others], meta, 'm', { now, memoryOk, turns });

test('suite turn: a suite goes before ordinary tickets, and two suites by session turns, then arrival', () => {
  const now = 10_000_000;
  const plain = T('plain', 100, { session: 'p' });
  const early = S('early', 200);
  const late = S('late', 300);
  const tickets = [late, plain, early];
  assert.deepEqual(idsOf(waitingOf(tickets, [], now)), ['early', 'late', 'plain']);
  assert.deepEqual(rq.suiteTurn(tickets, [], now), { held: null, waiting: [early, late] });
  const ask = (id, turns = []) => admission(tickets, null, id, { now, memoryOk: true, turns });
  assert.deepEqual(ask('early'), { admit: true, why: 'ok', position: 1 });
  assert.deepEqual(ask('late'), { admit: false, why: 'suite', position: 2, by: early });
  assert.deepEqual(ask('plain'), { admit: false, why: 'suite', position: 3, by: early });
  const turns = [entry('late', 'turn', now)];
  assert.deepEqual(idsOf(rq.suiteTurn(tickets, turns, now).waiting), ['late', 'early']);
  assert.deepEqual(idsOf(waitingOf(tickets, turns, now)), ['late', 'early', 'plain']);
  assert.deepEqual(ask('late', turns), { admit: true, why: 'ok', position: 1 });
  assert.deepEqual(ask('early', turns), { admit: false, why: 'suite', position: 2, by: late });
  assert.deepEqual(rq.suiteTurn([plain], [], now), { held: null, waiting: [] });

  // Through the queue: the mark is kept, and the suite that came later is the one admitted.
  const dir = freshDir();
  const c = clock();
  const job = queued(dir, c, { session: 'p' });
  const suite = queuedSuite(dir, c, 'a');
  assert.equal(suite.suite, true);
  assert.equal(stored(dir, suite.id).suite, true);
  assert.equal('suite' in stored(dir, job.id), false, 'an ordinary ticket has no mark');
  const refused = tryAdmit(job.id, opts(dir, c));
  assert.deepEqual([refused.admitted, refused.why, refused.position, refused.by.id], [false, 'suite', 2, suite.id]);
  assert.equal(tryAdmit(suite.id, opts(dir, c)).admitted, true);
});

test('suite turn: while one waits, the table of S1 (shell, own and other launch, a session with the turn)', () => {
  const now = 10_000_000;
  const suite = S('s', 500, { session: 'own' });
  const older = T('older', 50, { session: 'y' });
  const no = (position, by = suite) => ({ admit: false, why: 'suite', position, by });
  const yes = (position) => ({ admit: true, why: 'ok', position });

  for (const tool of ['Bash', 'PowerShell']) {
    assert.deepEqual(askWith([suite], { tool }), no(2), `${tool} of another session`);
    assert.deepEqual(askWith([suite], { tool, session: 'own' }), no(2), `${tool} of the session of the suite`);
  }
  for (const tool of ['Agent', 'Task']) {
    assert.deepEqual(askWith([suite], { tool, session: 'own' }), yes(2), `${tool} of the session of the suite`);
    assert.deepEqual(askWith([suite, older], { tool, session: 'own' }), yes(3), `${tool}: a job the suite keeps out holds nothing back`);
    assert.deepEqual(askWith([suite], { tool }), no(2), `${tool} of another session`);
  }
  const turns = [entry('x', 'turn', now)];
  for (const tool of ['Bash', 'PowerShell', 'Agent', 'Task']) assert.deepEqual(askWith([suite], { tool }, { turns }), yes(2), `${tool} with the turn`);
  assert.deepEqual(askWith([suite], {}, { turns: [entry('x', 'wait', now)] }), no(2), 'a wait is no turn');
  assert.deepEqual(askWith([suite], { tool: 'Agent', session: '' }), no(2), 'no session id is not the session of the suite');
  assert.deepEqual(askWith([S('s', 500, { session: '' })], { tool: 'Agent', session: '' }).why, 'suite', 'two without an id are not one session');

  // "As today" keeps every other rule.
  const both = [entry('x', 'turn', now), entry('y', 'turn', now)];
  assert.deepEqual(askWith([suite, older], {}, { turns: both }), { admit: false, why: 'queue', position: 3 });
  const lease = T('lease', 1, { session: 'x', admittedAt: now - 60000 });
  assert.equal(askWith([suite, lease], {}, { turns }).why, 'session');
  assert.equal(askWith([suite], { tool: 'Agent', session: 'own' }, { meta: { lastAdmittedAt: now - 1 } }).why, 'grace');
  assert.equal(askWith([suite], { tool: 'Agent', session: 'own' }, { memoryOk: false }).why, 'memory');
  assert.equal(askWith([suite], {}, { turns: [entry('x', 'pause', now)] }).why, 'paused');
  // Kept out by a suite is out of the head of the line, so the shortage seen until then is over.
  assert.equal(rq.lowSinceAfter(5, { why: 'suite' }, 9), null);
});

test('suite turn: the same table while one is held, also with a second suite whose session has the turn', () => {
  const now = 10_000_000;
  const held = heldSuite('h', 'own', now - 60000);
  const second = S('second', 500, { session: 'b' });
  const no = (position) => ({ admit: false, why: 'suite', position, by: held });
  const yes = (position) => ({ admit: true, why: 'ok', position });

  for (const tool of ['Bash', 'PowerShell']) {
    assert.deepEqual(askWith([held], { tool }), no(1), `${tool} of another session`);
    assert.deepEqual(askWith([held], { tool, session: 'own' }), no(1), `${tool} of the session of the suite`);
  }
  for (const tool of ['Agent', 'Task']) {
    assert.deepEqual(askWith([held], { tool, session: 'own' }), yes(1), `${tool} of the session of the suite`);
    assert.deepEqual(askWith([held], { tool }), no(1), `${tool} of another session`);
    // The held one decides whose launches pass, not the one that waits.
    assert.deepEqual(askWith([held, second], { tool, session: 'own' }), yes(2));
    assert.deepEqual(askWith([held, second], { tool, session: 'b' }), no(2));
  }
  const turns = [entry('x', 'turn', now)];
  for (const tool of ['Bash', 'PowerShell', 'Agent', 'Task']) assert.deepEqual(askWith([held], { tool }, { turns }), yes(1), `${tool} with the turn`);

  const secondTurn = [entry('b', 'turn', now)];
  for (const given of [[], secondTurn]) {
    assert.deepEqual(admission([held, second], null, 'second', { now, memoryOk: true, turns: given }), { admit: false, why: 'suite', position: 1, by: held });
  }
  assert.deepEqual(askWith([held, second], { session: 'b' }, { turns: secondTurn }), yes(2), 'its other work is work of a session with the turn');
  assert.deepEqual(admission([held, second], null, 'h', { now, memoryOk: null }), { admit: true, why: 'held', position: 0 });
  assert.deepEqual(rq.suiteTurn([second, held], secondTurn, now), { held, waiting: [second] });
});

test('suite turn: a second suite waits while one is held and enters when it ends, before the ordinary ones', () => {
  const dir = freshDir();
  const c = clock();
  const job = queued(dir, c, { session: 'p' });
  const first = queuedSuite(dir, c, 'a', {}, true);
  const second = queuedSuite(dir, c, 'b');
  const take = counter();
  const ask = (t) => tryAdmit(t.id, opts(dir, c, { measure: take }));
  c.t += GRACE_MS;
  for (const t of [second, job]) {
    const r = ask(t);
    assert.deepEqual([r.admitted, r.why, r.by.id], [false, 'suite', first.id]);
  }
  assert.equal(take.calls, 0, 'nothing is measured while the suite is held');
  remove(first.id, dir);
  const before = ask(job);
  assert.deepEqual([before.why, before.by.id], ['suite', second.id]);
  assert.equal(ask(second).admitted, true);
  c.t += GRACE_MS;
  assert.equal(ask(job).by.id, second.id);
  remove(second.id, dir);
  assert.equal(ask(job).admitted, true);

  // With a refusal comes the number of suites that go before, from the tickets of that same look.
  const line = freshDir();
  const [head, next, last] = [queuedSuite(line, c, 'a', {}, true), queuedSuite(line, c, 'b'), queuedSuite(line, c, 'd')];
  const plain = queued(line, c, { session: 'p' });
  const ahead = (...tickets) => tickets.map((t) => tryAdmit(t.id, opts(line, c)).ahead);
  assert.deepEqual(ahead(next, last, plain), [1, 2, 3]);
  // one that memory had held back counts behind all that count
  fs.writeFileSync(path.join(line, `${next.id}.json`), JSON.stringify({ ...stored(line, next.id), memorySince: c.t - rq.SUITE_STEP_OVER_MS }));
  assert.deepEqual(ahead(next), [2]);
  // with none held, the first one that waits is not counted behind itself
  remove(head.id, line);
  assert.deepEqual(ahead(last, plain), [1, 2]);
  // a suite that arrives while the memory is measured refuses too, with its count
  const late = freshDir();
  const early = queued(late, c, { session: 'p' });
  c.t += GRACE_MS;
  const refused = tryAdmit(early.id, opts(late, c, { measure: () => { queuedSuite(late, c, 'z'); return ok(); } }));
  assert.deepEqual([refused.why, refused.ahead], ['suite', 1]);

  // A remove that another program holds up is tried again, as a rename is, and says whether the file is gone.
  const stuckDir = freshDir();
  const real = fs.rmSync;
  const removeAgainst = (fails, code) => {
    const t = queuedSuite(stuckDir, c, 'a');
    let tries = 0;
    fs.rmSync = (...args) => {
      if (tries++ < fails) throw Object.assign(new Error(code), { code });
      return real(...args);
    };
    try {
      return [remove(t.id, stuckDir), tries, fs.existsSync(path.join(stuckDir, `${t.id}.json`))];
    } finally {
      fs.rmSync = real;
    }
  };
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) assert.deepEqual(removeAgainst(2, code), [true, 3, false], code);
  const since = Date.now();
  assert.deepEqual(removeAgainst(Infinity, 'EBUSY'), [false, 7, true]);
  assert.ok(Date.now() - since < 2000, 'the waits add up to half a second');
  assert.deepEqual(removeAgainst(Infinity, 'EISDIR'), [false, 1, true], 'another error is not tried again');
  assert.equal(remove('no-such-ticket', stuckDir), true);

  // A look reads a ticket file again while another program holds it: a held suite left out would let a second one in. The waits add
  // up to 200 ms over all the files, because a look runs under the lock. A file that is gone is not tried again.
  const busy = freshDir();
  const suite = queuedSuite(busy, c, 'a', {}, true);
  const other = queuedSuite(busy, c, 'b');
  const look = (fails) => {
    const tries = {};
    const waits = [];
    const readFile = (file, enc) => {
      const id = path.basename(file, '.json');
      tries[id] = (tries[id] ?? 0) + 1;
      const code = fails(id, tries[id]);
      if (code) throw Object.assign(new Error(code), { code });
      return fs.readFileSync(file, enc);
    };
    const read = idsOf(rq.readTickets(busy, { repair: true, readFile, pause: (ms) => waits.push(ms) }));
    return { read: read.sort(), waited: waits.reduce((sum, ms) => sum + ms, 0), waits: waits.length, tries: [tries[suite.id], tries[other.id]] };
  };
  const all = [suite.id, other.id].sort();
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    const r = look((id, n) => (id === suite.id && n < 3 ? code : null));
    assert.deepEqual([r.read, r.tries, r.waits], [all, [3, 1], 2], code);
    assert.ok(r.waited > 0 && r.waited <= 200, code);
  }
  const stuck = look(() => 'EBUSY');
  assert.deepEqual([stuck.read, stuck.waited], [[], 200], 'the two files share the 200 ms');
  assert.equal(stuck.tries[0] + stuck.tries[1], stuck.waits + 2);
  assert.equal(ids(busy).length, 2, 'a busy file is left out, never removed');
  for (const code of ['ENOENT', 'EISDIR']) {
    const r = look((id) => (id === suite.id ? code : null));
    assert.deepEqual([r.read, r.tries, r.waits], [[other.id], [1, 1], 0], code);
  }
});

test('suite turn: a suite that waited 20 minutes keeps its place, and a new ticket for its run keeps the first arrival, with a third suite between', () => {
  const dir = freshDir();
  const c = clock();
  const held = queuedSuite(dir, c, 'h', {}, true);
  c.t += 1000;
  const first = queuedSuite(dir, c, 'a');
  c.t += 10000;
  const between = queuedSuite(dir, c, 'b');
  for (let left = 20 * MIN; left > 0; left -= 20000) {
    c.t += 20000;
    for (const t of [first, between]) assert.equal(tryAdmit(t.id, opts(dir, c)).why, 'suite');
  }
  const waiting = () => idsOf(view({ dir, now: c.now, isAlive: alive }).waiting);
  assert.deepEqual(waiting(), [first.id, between.id]);
  assert.equal(keepLease(held.id, ok(), { dir, now: c.now, isAlive: alive }), null, 'a suite has no waiter limit');

  remove(first.id, dir);
  const again = (over) => queuedSuite(dir, c, 'a', over);
  const back = again({ arrivedAt: first.enqueuedAt });
  assert.equal(back.enqueuedAt, first.enqueuedAt);
  assert.equal(back.heartbeatAt, c.t);
  assert.notEqual(back.id, first.id);
  assert.deepEqual(waiting(), [back.id, between.id]);
  const twin = again({ arrivedAt: first.enqueuedAt });
  assert.equal(twin.enqueuedAt, back.enqueuedAt);
  assert.notEqual(twin.id, back.id);
  assert.equal(waiting().length, 3);
  remove(twin.id, dir);
  for (const arrivedAt of [c.t + 1, c.t + 10 * MIN, NaN, Infinity, `${first.enqueuedAt}`, null, undefined]) {
    const t = again({ arrivedAt });
    assert.ok(t.enqueuedAt >= c.t, `arrivedAt ${String(arrivedAt)} is not used`);
    assert.equal(waiting().at(-1), t.id);
    remove(t.id, dir);
  }
  remove(held.id, dir);
  c.t += GRACE_MS;
  assert.equal(tryAdmit(between.id, opts(dir, c)).by.id, back.id);
  assert.equal(tryAdmit(back.id, opts(dir, c)).admitted, true);

  // Only a suite keeps an arrival.
  const plain = queued(dir, c, { session: 'p', arrivedAt: first.enqueuedAt });
  assert.ok(plain.enqueuedAt >= c.t, 'arrivedAt of an ordinary ticket is not used');
  assert.equal(plain.heartbeatAt, plain.enqueuedAt);

  // No ttl ends a waiting suite here; it carries the longest one an older copy of this file accepts.
  const alone = freshDir();
  const old = queuedSuite(alone, c, 'a');
  assert.equal(stored(alone, old.id).ttlMs, TTL_FOREGROUND_MS, 'an older copy drops it only after 2 h');
  const later = c.t + TTL_FOREGROUND_MS + 1;
  assert.equal(expiryOf({ ...stored(alone, old.id), heartbeatAt: later }, later, alive), null);
});

test('suite turn: a killed process ends a waiting and a held suite', () => {
  const dir = freshDir();
  const c = clock();
  const dead = new Set();
  const isAlive = (pid) => !dead.has(pid);
  const held = queuedSuite(dir, c, 'h', { hookPid: 500, ownerPid: null }, true);
  const waiter = queuedSuite(dir, c, 'w', { hookPid: 600, ownerPid: 601 });
  const job = queued(dir, c, { session: 'p' });
  const ask = () => tryAdmit(job.id, opts(dir, c, { isAlive }));
  const seen = () => view({ dir, now: c.now, isAlive }).suite;
  c.t += GRACE_MS;
  assert.equal(ask().by.id, held.id);
  dead.add(500);
  assert.equal(seen().held, null);
  assert.equal(ask().by.id, waiter.id, 'the held one is gone at the next look');
  dead.add(600);
  assert.deepEqual(seen(), { held: null, waiting: [] });
  assert.equal(ask().admitted, true);
  assert.deepEqual(ids(dir), [`${job.id}.json`]);

  const lease = { ...heldSuite('h', 'h', c.t), hookPid: 7, ownerPid: null, ttlMs: rq.TTL_SUITE_MS };
  assert.equal(expiryOf(lease, c.t, () => false), 'hook-gone');
  const ordinary = { ...lease };
  delete ordinary.suite;
  assert.equal(expiryOf(ordinary, c.t, () => false), null, 'an ordinary lease outlives its hook');

  // A suite ticket needs its process number, admitted too: without one, a ticket of another program would hold the turn to its ttl.
  const q = freshDir();
  const bare = (id, over) => seedTicket(q, id, { enqueuedAt: c.t, admittedAt: c.t, hookPid: null, ttlMs: TTL_FOREGROUND_MS, ...over });
  bare('full', { suite: true });
  bare('text', { suite: true, hookPid: '7' });
  bare('plain', {});
  assert.deepEqual(view({ dir: q, now: c.now, isAlive: alive }).suite, { held: null, waiting: [] });
  assert.deepEqual(rq.readTickets(q, { repair: true }).map((t) => t.id), ['plain']);
  assert.deepEqual(ids(q), ['plain.json']);
});

test('suite turn: a held suite lives while renewed and ends 40 minutes after the last time', () => {
  const dir = freshDir();
  const c = clock();
  const look = { dir, now: c.now, isAlive: alive };
  const suite = queuedSuite(dir, c, 'a', { needGb: 4 }, true);
  assert.equal(rq.TTL_SUITE_MS, 40 * MIN);
  assert.equal(stored(dir, suite.id).ttlMs, rq.TTL_SUITE_MS);
  assert.equal(rq.reservedGb(view(look).held, c.t), 4, 'a held suite counts like any shell lease');
  const granted = c.t;
  assert.equal(stored(dir, suite.id).grantedAt, granted);
  for (let i = 0; i < 4; i++) {
    c.t += 30 * MIN;
    assert.equal(rq.renewSuite(suite.id, look), true);
    assert.equal(view(look).suite.held.admittedAt, c.t);
    assert.equal(rq.suiteSince(view(look).suite.held), granted, 'a renewal leaves the time of the grant');
  }
  // a waiting suite counts from its arrival, and one that an older copy admitted from its admission
  assert.equal(rq.suiteSince({ enqueuedAt: 5, admittedAt: null }), 5);
  assert.equal(rq.suiteSince({ enqueuedAt: 5, admittedAt: 9 }), 9);
  c.t += rq.TTL_SUITE_MS;
  assert.equal(view(look).suite.held.id, suite.id);
  c.t += 1;
  assert.equal(view(look).suite.held, null);
  assert.equal(rq.renewSuite(suite.id, look), false);
  assert.deepEqual(ids(dir), []);

  // Only a held suite is renewed.
  const lease = queued(dir, c, { session: 'p' }, true);
  const waiter = queuedSuite(dir, c, 'w');
  const at = c.t;
  c.t += 10000;
  for (const id of [lease.id, waiter.id, 'no-such-ticket']) assert.equal(rq.renewSuite(id, look), false, id);
  assert.equal(stored(dir, lease.id).admittedAt, at);
  assert.equal('grantedAt' in stored(dir, lease.id), false, 'only a suite keeps the time of its grant');
  assert.equal(stored(dir, waiter.id).admittedAt, null);

  // A renewal that cannot be written is an error, never a yes.
  remove(lease.id, dir);
  c.t += GRACE_MS;
  assert.equal(tryAdmit(waiter.id, opts(dir, c)).admitted, true);
  const admittedAt = c.t;
  c.t += 5000;
  blockWrite(dir, waiter.id);
  assert.throws(() => rq.renewSuite(waiter.id, look));
  assert.equal(stored(dir, waiter.id).admittedAt, admittedAt);
  // A ticket that cannot be read is no yes either.
  const file = path.join(dir, `${waiter.id}.json`);
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(rq.renewSuite(waiter.id, look), false);

  // A suite keeps its ticket at admission whatever its tool; an ordinary launch holds none.
  for (const tool of ['Agent', 'Task']) {
    const q = freshDir();
    const launch = queuedSuite(q, c, 'a', { tool }, true);
    assert.equal(view({ dir: q, now: c.now, isAlive: alive }).suite.held?.id, launch.id, tool);
    assert.equal(stored(q, launch.id).ttlMs, rq.TTL_SUITE_MS, tool);
    assert.equal(view({ dir: q, now: c.now, isAlive: alive }).reservedGb, 6, `a ${tool} suite is reserved`);
    c.t += GRACE_MS;
    const own = queued(q, c, { session: 'a', tool });
    assert.equal(tryAdmit(own.id, opts(q, c, { measure: measuredGb(10) })).why, 'memory', `${tool}: its memory is not promised twice`);
    remove(own.id, q);
    queued(q, c, { session: 'a', tool }, true);
    assert.deepEqual(ids(q), [`${launch.id}.json`], `an ordinary ${tool} keeps no ticket`);
  }
});

test('suite turn: memory: after 5 minutes a smaller job behind it is admitted, and the suite itself is as soon as memory is enough, but not while a second suite, admitted meanwhile, is held; admitted, it counts', () => {
  const dir = freshDir();
  const c = clock();
  let free = 8;
  const take = counter((needGb) => ({ ok: free >= needGb, freeGb: free }));
  const ask = (t, extra = {}) => tryAdmit(t.id, opts(dir, c, { graceMs: 0, measure: take, ...extra }));
  const suiteNow = () => view({ dir, now: c.now, isAlive: alive }).suite;
  const big = queuedSuite(dir, c, 'a', { needGb: 9 });
  const small = queued(dir, c, { session: 'b', needGb: 2 });
  const since = c.t;
  assert.equal(ask(big).why, 'memory');
  assert.equal(stored(dir, big.id).memorySince, since);
  while (c.t + 20000 < since + rq.SUITE_STEP_OVER_MS) {
    c.t += 20000;
    assert.equal(ask(big).why, 'memory');
    assert.equal(ask(small).why, 'suite');
  }
  c.t = since + rq.SUITE_STEP_OVER_MS - 1;
  assert.equal(ask(small).why, 'suite');
  c.t += 1;
  assert.equal(rq.SUITE_STEP_OVER_MS, 5 * MIN);
  assert.deepEqual(suiteNow(), { held: null, waiting: [] }, 'it stops counting');
  assert.equal(ask(small).admitted, true);
  // A suite that stopped counting does not end a kept lease of another session; one that still counts does. Its row says how long
  // it has been short of memory.
  const waitedFor = () => keepLease(small.id, ok(), { dir, now: c.now, isAlive: alive, waiterLimitMs: MIN });
  const shortFrom = (memorySince) => fs.writeFileSync(path.join(dir, `${big.id}.json`), JSON.stringify({ ...stored(dir, big.id), memorySince }));
  assert.equal(waitedFor(), null);
  shortFrom(c.t - rq.SUITE_STEP_OVER_MS + 1);
  const ended = waitedFor();
  assert.deepEqual([ended.why, ended.by?.id], ['suite', big.id]);
  shortFrom(c.t - 7 * MIN);
  assert.match(formatStatus(view({ dir, now: c.now, isAlive: alive })), /^wait 1   9 GB 5m s=a \/work Bash \(suite, short of memory 7m\): npm test$/m);
  shortFrom(since);
  assert.equal(ask(big).why, 'memory', 'it still measures');
  assert.equal(stored(dir, big.id).memorySince, since);
  const tooBig = queued(dir, c, { session: 't', needGb: 100 });
  assert.equal(ask(tooBig).position, 1, 'the head of the line is past the suite');
  remove(tooBig.id, dir);

  const second = queuedSuite(dir, c, 'c', { needGb: 2 });
  assert.deepEqual(idsOf(suiteNow().waiting), [second.id]);
  assert.equal(ask(second).admitted, true);
  free = 20;
  const measured = take.calls;
  const kept = ask(big);
  assert.deepEqual([kept.why, kept.by.id, take.calls], ['suite', second.id, measured]);
  assert.equal('memorySince' in stored(dir, big.id), false, 'a held suite ends the shortage');
  remove(second.id, dir);
  assert.equal(ask(big).admitted, true);
  assert.equal(suiteNow().held.id, big.id);
  assert.equal('memorySince' in stored(dir, big.id), false);
  assert.equal(ask(queued(dir, c, { session: 'd', needGb: 2 })).by.id, big.id);

  // A stepped over suite is held back by a held one only, not by a younger one that waits.
  const other = freshDir();
  const look = (t, take2 = ok) => tryAdmit(t.id, opts(other, c, { graceMs: 0, measure: take2 }));
  const starved = queuedSuite(other, c, 'a');
  assert.equal(look(starved, low).why, 'memory');
  fs.writeFileSync(path.join(other, `${starved.id}.json`), JSON.stringify({ ...stored(other, starved.id), memorySince: c.t - rq.SUITE_STEP_OVER_MS }));
  const younger = queuedSuite(other, c, 'b');
  assert.equal(look(starved).admitted, true);
  assert.equal(look(younger).by.id, starved.id);

  // A look with no verdict on memory keeps the shortage: a stepped over suite stays so through the grace window of each job it let by.
  const fifth = freshDir();
  const eight = (needGb) => ({ ok: 8 >= needGb, freeGb: 8 });
  const waiter = queuedSuite(fifth, c, 'a', { needGb: 9 });
  const next = (t) => tryAdmit(t.id, opts(fifth, c, { measure: eight }));
  const short = c.t;
  assert.equal(next(waiter).why, 'memory');
  while (c.t - short < rq.SUITE_STEP_OVER_MS) {
    c.t += 20000;
    assert.equal(next(waiter).why, 'memory');
  }
  for (const session of ['b', 'c']) {
    assert.equal(next(queued(fifth, c, { session, needGb: 2 })).admitted, true, `the job of ${session}`);
    c.t += 5000;
    assert.equal(next(waiter).why, 'grace');
    c.t += GRACE_MS;
    assert.equal(next(waiter).why, 'memory');
  }
  assert.equal(stored(fifth, waiter.id).memorySince, short);

  // A reading that is enough on its own, refused only by the reservation, is enough: the suite counts again until it can start.
  const ten = (needGb) => ({ ok: 10 >= needGb, freeGb: 10 });
  const reserved = () => tryAdmit(waiter.id, opts(fifth, c, { measure: ten }));
  const over = Math.max(...view({ dir: fifth, now: c.now, isAlive: alive }).held.map((t) => t.admittedAt)) + rq.RECENT_LEASE_MS;
  const refused = reserved();
  assert.deepEqual([refused.why, refused.reading.measuredOk], ['memory', true]);
  assert.equal(next(queued(fifth, c, { session: 'd', needGb: 2 })).why, 'suite', 'the suite counts again');
  assert.equal('memorySince' in stored(fifth, waiter.id), false, 'it ends the shortage');
  while (c.t + 20000 < over) {
    c.t += 20000;
    assert.equal(reserved().why, 'memory');
    assert.equal('memorySince' in stored(fifth, waiter.id), false, 'and never starts one');
  }
  c.t = over;
  assert.equal(reserved().admitted, true);

  // A deadline and a failed measurement are no verdict either. A reading that is enough ends the shortage, admitted or not.
  const third = freshDir();
  const s = queuedSuite(third, c, 'a');
  const tried = (measure, extra = {}) => tryAdmit(s.id, opts(third, c, { graceMs: 0, measure, ...extra }));
  const broken = () => { throw new Error('no reading'); };
  const slow = (reading) => () => { c.t += 2000; return reading(); };
  const began = c.t;
  tried(low);
  assert.equal(stored(third, s.id).memorySince, began);
  for (const [why, measure, deadlineIn] of [['deadline', low, 0], ['deadline', slow(low), 1000], ['measure-error', broken, 60000]]) {
    c.t += 1000;
    assert.equal(tried(measure, { deadline: c.t + deadlineIn }).why, why);
    assert.equal(stored(third, s.id).memorySince, began, `${why} keeps it`);
  }
  assert.equal(tried(slow(ok), { deadline: c.t + 1000 }).why, 'deadline');
  assert.equal('memorySince' in stored(third, s.id), false, 'a reading that is enough ends it');

  // A record that cannot be written is an error, never an answer; a failed measurement writes none.
  const again = c.t;
  tried(low);
  assert.throws(() => tried(() => { blockWrite(third, s.id); return low(); }), 'the refusal cannot be recorded');
  assert.equal(stored(third, s.id).memorySince, again);
  const fourth = freshDir();
  const u = queuedSuite(fourth, c, 'a');
  tryAdmit(u.id, opts(fourth, c, { measure: low }));
  assert.equal(tryAdmit(u.id, opts(fourth, c, { measure: () => { blockWrite(fourth, u.id); return broken(); } })).why, 'measure-error');

  // A stepped over suite measures in the grace window too: with a job always entering, a look outside it may never come. It is not
  // admitted there; the reading only ends or keeps the shortage.
  const sixth = freshDir();
  const g = queuedSuite(sixth, c, 'a', { needGb: 9 });
  assert.equal(tryAdmit(g.id, opts(sixth, c, { measure: eight })).why, 'memory');
  const shortFor = (ms) => fs.writeFileSync(path.join(sixth, `${g.id}.json`), JSON.stringify({ ...stored(sixth, g.id), memorySince: c.t - ms }));
  shortFor(rq.SUITE_STEP_OVER_MS);
  queued(sixth, c, { session: 'b', needGb: 2 }, true);
  c.t += 5000;
  const inGrace = (measure) => {
    const seen = counter(measure);
    const r = tryAdmit(g.id, opts(sixth, c, { measure: seen }));
    return [r.admitted, r.why, seen.calls];
  };
  const sinceNow = () => stored(sixth, g.id).memorySince;
  shortFor(rq.SUITE_STEP_OVER_MS - 1);
  assert.deepEqual(inGrace(ok), [false, 'grace', 0], 'a suite that counts does not measure in the window');
  shortFor(rq.SUITE_STEP_OVER_MS);
  const before = sinceNow();
  assert.deepEqual(inGrace(eight), [false, 'grace', 1]);
  assert.equal(sinceNow(), before, 'a short reading keeps the shortage');
  assert.deepEqual(inGrace(() => { throw new Error('no reading'); }), [false, 'measure-error', 1]);
  assert.equal(sinceNow(), before, 'a failed reading keeps it');
  assert.deepEqual(inGrace(ok), [false, 'grace', 1]);
  assert.equal('memorySince' in stored(sixth, g.id), false, 'an enough reading ends it');

  // Another suite admitted during the measurement ends the shortage.
  const seventh = freshDir();
  const one = queuedSuite(seventh, c, 'a', { needGb: 9 });
  const two = queuedSuite(seventh, c, 'b', { needGb: 2 });
  const lookAt = (t, measure) => tryAdmit(t.id, opts(seventh, c, { graceMs: 0, measure }));
  assert.equal(lookAt(one, low).why, 'memory');
  for (let i = 0; i < 15; i++) { c.t += 20000; lookAt(one, low); lookAt(two, low); }
  assert.ok('memorySince' in stored(seventh, one.id));
  const during = lookAt(one, () => { assert.equal(lookAt(two, ok).admitted, true); return low(); });
  assert.deepEqual([during.why, during.by.id], ['suite', two.id]);
  assert.equal('memorySince' in stored(seventh, one.id), false);
});

test('suite turn: a lease of its own session does not hold it, a pause of its session removes it, a mark that is not true changes nothing', () => {
  const dir = freshDir();
  const c = clock();
  queued(dir, c, { session: 'a', toolUseId: 'toolu_lease' }, true);
  const suite = queuedSuite(dir, c, 'a');
  c.t += GRACE_MS;
  assert.equal(tryAdmit(suite.id, opts(dir, c)).admitted, true);

  const other = freshDir();
  const paused = queuedSuite(other, c, 'a');
  const job = queued(other, c, { session: 'p' });
  writeTurns(other, [entry('a', 'pause', c.t)]);
  assert.deepEqual(view({ dir: other, now: c.now, isAlive: alive }).suite, { held: null, waiting: [] });
  assert.equal(tryAdmit(job.id, opts(other, c)).admitted, true, 'a paused suite keeps nobody out');
  assert.equal(tryAdmit(paused.id, opts(other, c)).why, 'paused');
  assert.equal(fs.existsSync(path.join(other, `${paused.id}.json`)), false);

  for (const mark of ['true', 1, false, {}]) {
    const third = freshDir();
    queued(third, c, { session: 'a', toolUseId: 'toolu_lease' }, true);
    const t = queuedSuite(third, c, 'a', { suite: mark });
    assert.equal('suite' in stored(third, t.id), false, `${JSON.stringify(mark)} is not kept`);
    // The same mark written by another program.
    fs.writeFileSync(path.join(third, `${t.id}.json`), JSON.stringify({ ...stored(third, t.id), suite: mark, memorySince: 1 }));
    c.t += GRACE_MS;
    assert.equal(tryAdmit(t.id, opts(third, c)).why, 'session', `${JSON.stringify(mark)} is held by its session`);
    assert.deepEqual(view({ dir: third, now: c.now, isAlive: alive }).suite, { held: null, waiting: [] });
    assert.equal(expiryOf({ ...stored(third, t.id), heartbeatAt: c.t + TTL_WAITING_MS }, c.t + TTL_WAITING_MS + 1, alive), 'ttl');
  }

  // A kept lease goes back to a full suite before the next job, which is new work. A suite is ended by no other ticket.
  const asks = ({ lease = {}, suite = 'b', held = false, turns = [] }) => {
    const q = freshDir();
    const mine = queued(q, c, { session: 'a', ...lease }, true);
    const full = queuedSuite(q, c, suite);
    c.t += GRACE_MS;
    if (held) assert.equal(tryAdmit(full.id, opts(q, c)).admitted, true);
    writeTurns(q, turns);
    const r = keepLease(mine.id, ok(), { dir: q, now: c.now, isAlive: alive, waiterLimitMs: 0 });
    return r && [r.why, r.by?.id === full.id];
  };
  const withTurn = () => [entry('a', 'turn', c.t)];
  assert.deepEqual({
    waiting: asks({}),
    held: asks({ held: true }),
    'own session, waiting': asks({ suite: 'a' }),
    'own session, held': asks({ suite: 'a', held: true }),
    'with the turn, waiting': asks({ turns: withTurn() }),
    'with the turn, held': asks({ held: true, turns: withTurn() }),
    'paused suite': asks({ turns: [entry('b', 'pause', c.t)] }),
    'a suite of its own': asks({ lease: { suite: true } }),
  }, {
    waiting: ['suite', true],
    held: ['suite', true],
    'own session, waiting': ['suite', true],
    'own session, held': ['suite', true],
    'with the turn, waiting': null,
    'with the turn, held': null,
    'paused suite': null,
    'a suite of its own': null,
  });
  const q = freshDir();
  const mine = queued(q, c, { session: 'a' }, true);
  const at = c.t;
  c.t += GRACE_MS;
  const full = queuedSuite(q, c, 'b', {}, true);
  c.t += 2 * MIN;
  assert.equal(keepLease(mine.id, ok(), { dir: q, now: c.now, isAlive: alive, waiterLimitMs: MIN }).by?.id, full.id);
  assert.equal(stored(q, mine.id).admittedAt, at, 'a lease that ends is not renewed');
});

test('suite turn: --status and --wait-suite, the queue that cannot be read included', async () => {
  const home = fs.mkdtempSync(path.join(root, 'suite-cli-'));
  const env = { ...process.env, KAIZEN_GUARD_HOME: home };
  const dir = path.join(home, 'ramqueue');
  const real = { dir, isAlive: alive };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, timeout: 10000 });
  const status = () => ({ text: run('--status').stdout, key: JSON.parse(run('--status', '--json').stdout).suiteTurn });

  assert.deepEqual([status().key, /^suite turn: none\r?$/m.test(status().text)], ['none', true]);
  const free = run('--wait-suite');
  assert.deepEqual([free.status, free.stdout.trim()], [0, 'suite turn free']);

  const suite = enqueue(fields({ suite: true, cwd: '/proj/suite', ownerPid: null, hookPid: null, toolUseId: null }), real);
  let seen = status();
  assert.match(seen.text, /^suite turn: waiting 6 GB \d+s s=s1 \/proj\/suite Bash: npm test\r?$/m);
  assert.match(seen.key, /^waiting 6 GB \d+s s=s1 \/proj\/suite Bash: npm test$/);
  assert.equal(tryAdmit(suite.id, { ...real, measure: ok, graceMs: 0 }).admitted, true);
  seen = status();
  assert.match(seen.text, /^suite turn: 6 GB \d+s s=s1 \/proj\/suite Bash: npm test\r?$/m);
  assert.match(seen.key, /^6 GB \d+s /);

  // It takes no lock and removes nothing: a lock held by another process and an expired ticket stay.
  fs.writeFileSync(path.join(dir, 'queue.lock'), 'someone else');
  const expired = seedTicket(dir, 'expired-ticket', { hookPid: 1, enqueuedAt: 1 });
  const child = spawn(process.execPath, [script, '--wait-suite', '--every', '0.05'], { env, timeout: 10000 });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const closed = new Promise((resolve) => child.on('close', resolve));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  await new Promise((resolve) => setTimeout(resolve, 300)); // several looks
  assert.equal(child.exitCode, null, 'it waits while the suite is held');
  remove(suite.id, dir);
  assert.equal(await closed, 0);
  assert.match(out, /^suite turn: 6 GB \d+s s=s1 \/proj\/suite Bash: npm test\r?\nsuite turn free\r?\n$/);
  assert.equal(fs.readFileSync(path.join(dir, 'queue.lock'), 'utf8'), 'someone else');
  assert.equal(fs.existsSync(path.join(dir, `${expired.id}.json`)), true);

  // Three reads in a row that fail end the wait; a read that works starts the count again.
  const held = { time: 0, suite: { held: heldSuite('h', 'own', 0), waiting: [] } };
  const steps = [null, null, held, null, null, null];
  let reads = 0;
  const said = [];
  const complained = [];
  const pauses = [];
  const code = rq.waitSuite({
    read: () => { const step = steps[reads++]; if (!step) throw new Error('queue busy'); return step; },
    pause: (ms) => pauses.push(ms), say: (s) => said.push(s), complain: (s) => complained.push(s),
  });
  assert.deepEqual([code, reads, said.length, complained.length], [1, 6, 1, 1]);
  assert.match(complained[0], /queue busy/);
  assert.deepEqual(pauses, [15000, 15000, 15000, 15000, 15000]);

  // Free takes two looks in a row: one that finds no suite, as when a ticket file is busy for a moment, is not enough.
  const none = { time: 0, suite: { held: null, waiting: [] } };
  const looks = [held, none, held, none, null, none, none];
  let look = 0;
  const waits = [];
  const heard = [];
  const ended = rq.waitSuite({
    read: () => { const step = looks[look++]; if (!step) throw new Error('queue busy'); return step; },
    pause: (ms) => waits.push(ms), say: (s) => heard.push(s), complain: () => {},
  });
  assert.deepEqual([ended, look, heard.length, heard.at(-1)], [0, 7, 2, 'suite turn free']);
  assert.deepEqual(waits, [15000, 1000, 15000, 1000, 15000, 1000]);
  const quick = [];
  rq.waitSuite({ everyMs: 200, read: () => none, pause: (ms) => quick.push(ms), say: () => {} });
  assert.deepEqual(quick, [200], 'a shorter --every is the second look too');

  const broken = fs.mkdtempSync(path.join(root, 'suite-broken-'));
  fs.writeFileSync(path.join(broken, 'ramqueue'), 'not a folder');
  const unreadable = spawnSync(process.execPath, [script, '--wait-suite', '--every', '0.05'], { encoding: 'utf8', env: { ...env, KAIZEN_GUARD_HOME: broken }, timeout: 10000 });
  assert.equal(unreadable.status, 1);
  assert.equal(unreadable.stdout, '');
  assert.match(unreadable.stderr, /ramqueue failed/);

  for (const args of [['--wait-suite', '--every'], ['--wait-suite', '--every', '0'], ['--wait-suite', '--every', 'soon'], ['--wait-suite', '--json'], ['--wait-suite', '--status']]) {
    const bad = run(...args);
    assert.equal(bad.status, 1, args.join(' '));
    assert.match(bad.stderr, /usage/, args.join(' '));
  }

  // The options of keepLease may be left out. It runs in a child: with no folder given it takes the queue of its environment.
  const bare = `import { keepLease } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(keepLease('no-such-ticket', { ok: true, freeGb: 20 })));`;
  const empty = { ...env, KAIZEN_GUARD_HOME: fs.mkdtempSync(path.join(root, 'suite-bare-')) };
  const kept = spawnSync(process.execPath, ['--input-type=module', '-e', bare], { encoding: 'utf8', env: empty, timeout: 10000 });
  assert.deepEqual([kept.status, kept.stdout.trim()], [0, '{"why":"lost"}'], kept.stderr);

  // The rows of a suite say so, an ordinary row is as it was, and the suite line is the last one, after the reservation.
  const rows = freshDir();
  const c = clock();
  queuedSuite(rows, c, 'a', {}, true);
  queued(rows, c, { session: 'p' });
  queuedSuite(rows, c, 'b');
  assert.deepEqual(formatStatus(view({ dir: rows, now: c.now, isAlive: alive })).split('\n'), [
    'RAM queue: 1 held, 2 waiting',
    'held     6 GB 0s s=a /work Bash (suite): npm test',
    'wait 1   6 GB 0s s=b /work Bash (suite): npm test',
    'wait 2   6 GB 0s s=p /work Bash: npm test',
    'reserved 6 GB for jobs admitted less than 5 min ago',
    'suite turn: 6 GB 0s s=a /work Bash: npm test',
  ]);

  // A suite that only waits is not a free turn either.
  const only = { time: 0, suite: { held: null, waiting: [S('w', 0)] } };
  const queue = [only, none, none];
  let asked = 0;
  const lines = [];
  assert.equal(rq.waitSuite({ read: () => queue[asked++], pause: () => {}, say: (s) => lines.push(s) }), 0);
  assert.deepEqual([asked, lines.length, lines.at(-1)], [3, 2, 'suite turn free']);
  assert.match(lines[0], /^suite turn: waiting /);
});
