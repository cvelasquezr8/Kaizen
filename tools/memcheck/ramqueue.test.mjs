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
