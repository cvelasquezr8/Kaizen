// Tests for the scratch ledger: what a session records (temp folders, scratch worktrees, background processes) and the
// sweep that removes only what belongs to a dead session.
//
// Safety: every test works in its own mkdtemp folder under the temp dir (sweep root, guard home and outside folder
// are all inside it) and passes that root explicitly; nothing outside it is read for acting, killed or deleted. Fake
// owners and recorded processes are node processes this file spawns and kills itself; the only daemons are the ones
// the daemon tests start in their own repos and stop in `finally`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('./scratch-ledger.mjs', import.meta.url));
// Loaded inside each test so a missing module fails that test, not the whole file.
const load = () => import('./scratch-ledger.mjs');
const WIN = process.platform === 'win32';
const wtest = (name, fn) => test(name, { skip: WIN ? false : 'needs Windows' }, fn);
const GITENV = { ...process.env, GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'" };
const LIVE_LINE = /^(would .+|skip .+: .+|busy pipe .+|nothing to sweep)$/;

// ---------- fixtures ----------
const bases = [];
const kids = new Set();
const daemons = new Set();

after(() => {
  for (const k of kids) { try { k.kill(); } catch { /* already gone */ } }
  for (const d of daemons) stopDaemon(d);
  for (const b of bases) fs.rmSync(b, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const mk = (...parts) => { const p = path.join(...parts); fs.mkdirSync(p, { recursive: true }); return p; };

// One case = one private base folder: `root` is the sweep root, `guard` the guard home, `outside` a folder next to the root.
function newCase() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kz-scratch-test-')));
  bases.push(base);
  const guard = mk(base, 'guard');
  return {
    base, guard, root: mk(base, 'root'), outside: mk(base, 'outside'),
    ledger: path.join(guard, 'state', 'scratch-ledger.jsonl'), lock: path.join(guard, 'state', 'scratch-ledger.lock'),
  };
}

const sleeper = () => {
  const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)'], { stdio: 'ignore', windowsHide: true });
  kids.add(c);
  return c;
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitGone(pid, ms = 8000) {
  for (let t = 0; t < ms && alive(pid); t += 100) await sleep(100);
  return !alive(pid);
}

// Creation time of each pid in the form the ledger stores: CIM ticks read straight from Windows, elsewhere the `ps lstart` text.
function startsOf(...pids) {
  if (!WIN) {
    return pids.map((p) => {
      const s = execFileSync('ps', ['-o', 'lstart=', '-p', String(p)], { encoding: 'utf8' }).trim();
      assert.match(s, /^\w{3} \w{3}\s+\d+ \d{2}:\d{2}:\d{2} \d{4}$/, 'setup: no creation time for a spawned process');
      return s;
    });
  }
  const script = pids.map((p) => `(Get-CimInstance Win32_Process -Filter 'ProcessId=${p}').CreationDate.Ticks`).join(';');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim().split(/\r?\n/);
  assert.equal(out.length, pids.length);
  for (const s of out) assert.match(s, /^\d+$/, 'setup: no creation time for a spawned process');
  return out;
}

let shared;
// One live fake owner for the whole file: tests that only need "some live session" reuse it.
const liveOwner = () => shared ??= (() => { const c = sleeper(); return { pid: c.pid, start: startsOf(c.pid)[0] }; })();
// A process that existed and is gone: its pid and start identify a dead session.
async function deadOwner() {
  const c = sleeper();
  const start = startsOf(c.pid)[0];
  c.kill();
  assert.ok(await waitGone(c.pid), 'setup: fake owner did not exit');
  return { pid: c.pid, start };
}

const ledgerText = (c) => (fs.existsSync(c.ledger) ? fs.readFileSync(c.ledger, 'utf8') : null);
const ledgerLines = (c) => (ledgerText(c) ?? '').split(/\r?\n/).filter(Boolean);
const writeLedger = (c, lines) => {
  fs.mkdirSync(path.dirname(c.ledger), { recursive: true });
  fs.writeFileSync(c.ledger, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
};
const ent = (kind, props, owner) => ({ time: '2026-01-01T00:00:00.000Z', kind, ...props, owner });
const dirEnt = (p, owner) => ent('dir', { path: p }, owner);
const procEnt = (pid, start, owner, name = 'node.exe') => ent('process', { pid, start, name }, owner);

const norm = (code, out, err) => ({ code, out, err, lines: out.split(/\r?\n/).filter(Boolean), all: out + err });
// The real command line, as a separate process, with a private guard home.
function cli(c, args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...GITENV, KAIZEN_GUARD_HOME: c.guard, ...env }, timeout: 90000 });
  if (/ERR_MODULE_NOT_FOUND|Cannot find module/.test(r.stderr)) throw new Error(`module missing: ${r.stderr.split(/\r?\n/)[0]}`);
  return norm(r.status, r.stdout, r.stderr);
}
function cliAsync(c, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...GITENV, KAIZEN_GUARD_HOME: c.guard }, windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      if (/ERR_MODULE_NOT_FOUND|Cannot find module/.test(err)) reject(new Error(`module missing: ${err.split(/\r?\n/)[0]}`));
      else resolve(norm(code, out, err));
    });
  });
}
// The exported entry point with fake dependencies (table, pipes, kill, selfPid), same private guard home.
async function inproc(c, argv, deps) {
  const mod = await load();
  const prev = process.env.KAIZEN_GUARD_HOME;
  process.env.KAIZEN_GUARD_HOME = c.guard;
  try {
    const r = await mod.run(argv, deps);
    return norm(r.code, r.stdout ?? '', r.stderr ?? '');
  } finally {
    if (prev === undefined) delete process.env.KAIZEN_GUARD_HOME; else process.env.KAIZEN_GUARD_HOME = prev;
  }
}

// Fake process tables: ticks as strings, T(n) = n seconds after a fixed origin.
const T = (n) => String(134000000000000000n + BigInt(n) * 10000000n);
const proc = (pid, ppid, name, start, hasType = false) => ({ pid, ppid, name, start, hasType });
const session = (pid, sec) => proc(pid, 1, 'claude.exe', T(sec));
const gitProc = (pid, sec) => proc(pid, 1, 'git.exe', T(sec));
const owner = (pid, sec) => ({ pid, start: T(sec) });
const DEAD = owner(555, 1);
const LIVE = owner(600, 2);
const LIVE_PROC = session(600, 2);
const pipeName = (gitdir) => `\\\\.\\pipe\\${gitdir.replace(':', '_').replace(/\//g, '\\')}\\fsmonitor--daemon.ipc`;
const pipe = (server, gitdir) => ({ server, name: pipeName(gitdir) });
let selfRec;
// The test process itself, with its real start: the in-process runs take their lock as this process.
const withSelf = (...procs) => [selfRec ??= proc(process.pid, 9001, 'node.exe', startsOf(process.pid)[0]), proc(9001, 1, 'bash.exe', T(0)), ...procs];

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GITENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
// A linked worktree of a private main repo that lives in the case's base folder, outside the sweep root.
function worktree(c, dest, branch) {
  const main = path.join(c.base, 'main');
  if (!fs.existsSync(main)) {
    mk(main);
    git(main, 'init', '-q');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  git(main, 'worktree', 'add', '-q', '-b', branch, dest);
  return dest;
}

// Daemon helpers: the repo is created with fsmonitor off, then the daemon is started explicitly.
const plainEnv = () => process.env;
function startDaemon(dir) {
  mk(dir);
  git(dir, 'init', '-q');
  const r = spawnSync('git', ['fsmonitor--daemon', 'start'], { cwd: dir, encoding: 'utf8', env: plainEnv() });
  assert.equal(r.status, 0, `setup: daemon did not start: ${r.stderr}`);
  daemons.add(dir);
  assert.ok(daemonUp(dir), 'setup: daemon is not watching');
}
const daemonUp = (dir) => fs.existsSync(dir) && spawnSync('git', ['fsmonitor--daemon', 'status'], { cwd: dir, env: plainEnv() }).status === 0;
function stopDaemon(dir) {
  try { if (fs.existsSync(dir)) spawnSync('git', ['fsmonitor--daemon', 'stop'], { cwd: dir, env: plainEnv(), timeout: 20000 }); } catch { /* best effort */ }
}
const pipesOf = (c) => fs.readdirSync('\\\\.\\pipe\\').filter((n) => n.includes(path.basename(c.base)));

// ---------- add: what a session records ----------
wtest('add --dir records a folder inside the root with the owner pid and start', () => {
  const c = newCase(), o = liveOwner();
  const dir = mk(c.root, 'work');
  const r = cli(c, ['add', '--dir', dir, '--owner', String(o.pid), '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  const lines = ledgerLines(c);
  assert.equal(lines.length, 1);
  const e = JSON.parse(lines[0]);
  assert.equal(e.kind, 'dir');
  assert.equal(e.path.toLowerCase(), dir.toLowerCase());
  assert.deepEqual(e.owner, { pid: o.pid, start: o.start });
  assert.ok(!Number.isNaN(Date.parse(e.time)));
  assert.ok(!fs.existsSync(c.lock), 'the lock is released after the write');
});

wtest('add --worktree records a linked worktree inside the root', () => {
  const c = newCase(), o = liveOwner();
  const wt = worktree(c, path.join(c.root, 'wt'), 'b1');
  const r = cli(c, ['add', '--worktree', wt, '--owner', String(o.pid), '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  const e = JSON.parse(ledgerLines(c)[0]);
  assert.equal(e.kind, 'worktree');
  assert.equal(e.path.toLowerCase(), wt.toLowerCase());
  assert.deepEqual(e.owner, o);
});

wtest('add --pid records the name and start of a running process', () => {
  const c = newCase(), o = liveOwner();
  const p = sleeper();
  const [start] = startsOf(p.pid);
  const r = cli(c, ['add', '--pid', String(p.pid), '--owner', String(o.pid), '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  const e = JSON.parse(ledgerLines(c)[0]);
  assert.equal(e.kind, 'process');
  assert.equal(e.pid, p.pid);
  assert.equal(e.start, start);
  assert.match(e.name, /node/i);
  assert.deepEqual(e.owner, o);
});

wtest('add without --owner records the nearest claude ancestor as the owner', async () => {
  const c = newCase();
  const fake = path.join(c.base, 'claude.exe');
  fs.copyFileSync(process.execPath, fake);
  const dir = mk(c.root, 'w');
  // The fake session runs the real node to call the tool, prints its own pid, then stays alive so its start can be read.
  const inner = `const r=require('child_process').spawnSync(${JSON.stringify(process.execPath)},[${JSON.stringify(CLI)},'add','--dir',${JSON.stringify(dir)},'--root',${JSON.stringify(c.root)}],{encoding:'utf8'});console.log(JSON.stringify(r.stderr));console.log('done '+process.pid+' '+r.status);setInterval(()=>{},1e3)`;
  const p = spawn(fake, ['-e', inner], { env: { ...GITENV, KAIZEN_GUARD_HOME: c.guard }, windowsHide: true });
  kids.add(p);
  const said = await new Promise((resolve, reject) => {
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d;
      if (/ERR_MODULE_NOT_FOUND|Cannot find module/.test(buf)) reject(new Error(`module missing: ${buf.split(/\r?\n/)[0]}`));
      else if (/done \d+ \d+/.test(buf)) resolve(buf.match(/done (\d+) (\d+)/));
    });
    p.on('exit', () => reject(new Error(`fake session ended early: ${buf}`)));
    setTimeout(() => reject(new Error('fake session timed out')), 60000);
  });
  assert.equal(said[2], '0');
  const e = JSON.parse(ledgerLines(c)[0]);
  assert.deepEqual(e.owner, { pid: p.pid, start: startsOf(p.pid)[0] });
});

test('the nearest ancestor named claude is the owner, walking past other processes', async () => {
  const { nearestClaudeAncestor } = await load();
  const table = [
    proc(10, 1, 'claude.exe', T(1)), proc(20, 10, 'bash.exe', T(2)), proc(30, 20, 'node.exe', T(3)),
    proc(40, 30, 'claude.exe', T(4)), proc(50, 40, 'node.exe', T(5)),
  ];
  assert.equal(nearestClaudeAncestor(table, 30).pid, 10);
  assert.equal(nearestClaudeAncestor(table, 50).pid, 40);
});

test('the owner lookup is case-insensitive and also knows the plain claude name', async () => {
  const { nearestClaudeAncestor } = await load();
  assert.equal(nearestClaudeAncestor([proc(10, 1, 'Claude.EXE', T(1)), proc(20, 10, 'node.exe', T(2))], 20).pid, 10);
  assert.equal(nearestClaudeAncestor([proc(10, 1, 'claude', T(1)), proc(20, 10, 'node', T(2))], 20).pid, 10);
});

test('there is no owner when no ancestor is named claude', async () => {
  const { nearestClaudeAncestor } = await load();
  assert.equal(nearestClaudeAncestor([proc(10, 1, 'explorer.exe', T(1)), proc(20, 10, 'node.exe', T(2))], 20), null);
});

test('add is refused with exit 2 and writes nothing when no owner is found', async () => {
  const c = newCase();
  const dir = mk(c.root, 'w');
  const r = await inproc(c, ['add', '--dir', dir, '--root', c.root], { table: () => withSelf(), selfPid: process.pid });
  assert.equal(r.code, 2, r.all);
  assert.equal(ledgerText(c), null);
});

wtest('add is refused with exit 2 for an owner pid that is not running', () => {
  const c = newCase();
  const dir = mk(c.root, 'w');
  const r = cli(c, ['add', '--dir', dir, '--owner', '999999', '--root', c.root]);
  assert.equal(r.code, 2, r.all);
  assert.equal(ledgerText(c), null);
});

const refusals = {
  'a folder outside the root': (c) => ['--dir', mk(c.outside, 'x')],
  'a sibling whose name starts with the root name': (c) => ['--dir', mk(`${c.root}x`)],
  'the root itself': (c) => ['--dir', c.root],
  'a path that does not exist': (c) => ['--dir', path.join(c.root, 'missing')],
  'a file': (c) => { const f = path.join(c.root, 'f.txt'); fs.writeFileSync(f, 'x'); return ['--dir', f]; },
  'a pid that is not running': () => ['--pid', '999999'],
  'a worktree outside the root': (c) => ['--worktree', worktree(c, path.join(c.outside, 'wt'), 'out')],
  'a plain folder given as a worktree': (c) => ['--worktree', mk(c.root, 'plain')],
};
for (const [what, args] of Object.entries(refusals)) {
  wtest(`add is refused with exit 2 and writes nothing for ${what}`, () => {
    const c = newCase(), o = liveOwner();
    const r = cli(c, ['add', ...args(c), '--owner', String(o.pid), '--root', c.root]);
    assert.equal(r.code, 2, r.all);
    assert.equal(ledgerText(c), null);
  });
}

// ---------- sweep: dry run ----------
wtest('a dry run prints only plan lines and changes nothing', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const dirA = mk(c.root, 'dirA');
  fs.writeFileSync(path.join(dirA, 'f.txt'), 'x');
  const repo = path.join(c.root, 'repo');
  const rec = sleeper();
  const [recStart] = startsOf(rec.pid);
  try {
    startDaemon(repo);
    writeLedger(c, [dirEnt(dirA, dead), dirEnt(repo, dead), procEnt(rec.pid, recStart, dead)]);
    const before = fs.readFileSync(c.ledger);
    const r = cli(c, ['sweep', '--root', c.root]);
    assert.equal(r.code, 0, r.all);
    for (const l of r.lines) assert.match(l, LIVE_LINE);
    assert.ok(r.lines.some((l) => l.startsWith('would ') && l.includes(dirA)), 'plans the folder removal');
    assert.ok(r.lines.some((l) => l.startsWith('would ') && l.includes(String(rec.pid))), 'plans the process kill');
    assert.ok(r.lines.filter((l) => l.startsWith('would ') && l.includes(repo)).length >= 2, 'plans the daemon kill and the repo removal');
    assert.ok(fs.existsSync(dirA) && fs.existsSync(repo));
    assert.ok(alive(rec.pid));
    assert.ok(daemonUp(repo));
    assert.ok(fs.readFileSync(c.ledger).equals(before), 'the ledger is byte-identical');
    assert.ok(!fs.existsSync(c.lock));
  } finally {
    stopDaemon(repo);
  }
});

wtest('a dry run with no ledger says nothing to sweep and creates no ledger', () => {
  const c = newCase();
  const r = cli(c, ['sweep', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(r.lines.filter((l) => !l.startsWith('busy pipe ')), ['nothing to sweep']);
  assert.equal(ledgerText(c), null);
  assert.ok(!fs.existsSync(c.lock));
});

// ---------- sweep --apply: dead and live owners ----------
wtest('apply removes a dead owner folder, kills its recorded process and drops both entries', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const dir = mk(c.root, 'a', 'sub');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
  const rec = sleeper();
  const [recStart] = startsOf(rec.pid);
  writeLedger(c, [dirEnt(path.join(c.root, 'a'), dead), procEnt(rec.pid, recStart, dead)]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.ok(!fs.existsSync(path.join(c.root, 'a')));
  assert.ok(await waitGone(rec.pid), 'the recorded process is gone');
  assert.deepEqual(ledgerLines(c), []);
});

wtest('apply leaves a live owner folder, process and entries alone while sweeping a dead owner', async () => {
  const c = newCase(), live = liveOwner();
  const dead = await deadOwner();
  const liveDir = mk(c.root, 'live'), deadDir = mk(c.root, 'dead');
  const liveRec = sleeper();
  const [liveStart] = startsOf(liveRec.pid);
  const liveLines = [JSON.stringify(dirEnt(liveDir, live)), JSON.stringify(procEnt(liveRec.pid, liveStart, live))];
  writeLedger(c, [liveLines[0], dirEnt(deadDir, dead), liveLines[1]]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.ok(fs.existsSync(liveDir));
  assert.ok(alive(liveRec.pid));
  assert.ok(!fs.existsSync(deadDir));
  assert.deepEqual(ledgerLines(c), liveLines);
});

wtest('apply treats an owner pid held by a process with another start as dead', async () => {
  const c = newCase(), live = liveOwner();
  const dir = mk(c.root, 'reused');
  writeLedger(c, [dirEnt(dir, { pid: live.pid, start: String(BigInt(live.start) + 10000000n) })]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.ok(!fs.existsSync(dir));
});

wtest('apply does not kill a recorded process whose start no longer matches, reports it and exits 1', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const rec = sleeper();
  const [recStart] = startsOf(rec.pid);
  const wrong = String(BigInt(recStart) + 10000000n);
  const line = JSON.stringify(procEnt(rec.pid, wrong, dead));
  writeLedger(c, [line]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 1, r.all);
  await sleep(500);
  assert.ok(alive(rec.pid), 'the process stays alive');
  assert.ok(r.lines.includes(`skip ${rec.pid}: start-mismatch`), r.all);
  assert.deepEqual(ledgerLines(c), [line]);
});

wtest('apply drops an entry whose folder or process is already gone', async () => {
  const c = newCase();
  const dead = await deadOwner(), gone = await deadOwner();
  writeLedger(c, [dirEnt(path.join(c.root, 'missing'), dead), procEnt(gone.pid, gone.start, dead)]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(ledgerLines(c), []);
});

wtest('apply removes a junction inside a dead owner folder without touching its target outside the root', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const target = mk(c.outside, 'target');
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  const dir = mk(c.root, 'withlink');
  fs.symlinkSync(target, path.join(dir, 'link'), 'junction');
  writeLedger(c, [dirEnt(dir, dead)]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.ok(!fs.existsSync(dir));
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep');
});

test('a process recorded by a dead and a live owner with the same pid and start is never killed', async () => {
  const { planSweep } = await load();
  const entries = [procEnt(500, T(5), DEAD), procEnt(500, T(5), LIVE)];
  const plan = planSweep(entries, [LIVE_PROC, proc(500, 1, 'node.exe', T(5))], [], os.tmpdir());
  assert.ok(!plan.actions.some((a) => a.kind === 'kill'));
  assert.ok(!plan.actions.some((a) => a.kind === 'drop'), 'both entries are kept');
  assert.ok(plan.skips.some((s) => s.subject.includes('500') && s.reason === 'live'));
});

test('an owner pid held by a process with another start is dead, the same start is live', async () => {
  const { planSweep } = await load();
  const c = newCase();
  const dir = mk(c.root, 'd');
  const entries = [dirEnt(dir, LIVE)];
  const reused = planSweep(entries, [proc(600, 1, 'claude.exe', T(99))], [], c.root);
  assert.ok(reused.actions.some((a) => a.kind === 'remove-dir' && a.path === dir));
  const same = planSweep(entries, [LIVE_PROC], [], c.root);
  assert.ok(!same.actions.some((a) => a.kind === 'remove-dir'));
});

// ---------- sweep: fsmonitor daemons ----------
wtest('apply kills a real daemon in a dead owner repo and removes the folder in one run', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const repo = path.join(c.root, 'repoDead');
  try {
    startDaemon(repo);
    assert.ok(pipesOf(c).length >= 1, 'setup: the daemon pipe exists');
    writeLedger(c, [dirEnt(repo, dead)]);
    const r = cli(c, ['sweep', '--apply', '--root', c.root]);
    assert.equal(r.code, 0, r.all);
    assert.ok(!fs.existsSync(repo));
    assert.deepEqual(pipesOf(c), [], 'no daemon pipe is left');
  } finally {
    stopDaemon(repo);
  }
});

wtest('apply leaves a real daemon in a live owner repo untouched', async () => {
  const c = newCase(), live = liveOwner();
  const dead = await deadOwner();
  const repo = path.join(c.root, 'repoLive'), deadDir = mk(c.root, 'dead');
  try {
    startDaemon(repo);
    writeLedger(c, [dirEnt(repo, live), dirEnt(deadDir, dead)]);
    const r = cli(c, ['sweep', '--apply', '--root', c.root]);
    assert.equal(r.code, 0, r.all);
    assert.ok(daemonUp(repo));
    assert.ok(fs.existsSync(repo));
    assert.ok(!fs.existsSync(deadDir));
  } finally {
    stopDaemon(repo);
  }
});

// The fsmonitor daemon pipes it builds (\\.\pipe\<drive>_...) exist only on Windows; elsewhere readPipes returns nothing.
wtest('a daemon inside a folder being removed is killed before the folder is removed', async () => {
  const { planSweep } = await load();
  const c = newCase();
  const dir = mk(c.root, 'dead');
  const plan = planSweep([dirEnt(dir, DEAD)], [gitProc(910, 5)], [pipe(910, path.join(dir, '.git'))], c.root);
  const kill = plan.actions.findIndex((a) => a.kind === 'kill' && a.pid === 910);
  const remove = plan.actions.findIndex((a) => a.kind === 'remove-dir' && a.path === dir);
  assert.ok(kill >= 0 && remove >= 0 && kill < remove);
});

test('a pipe served by a process that is not git is never killed', async () => {
  const { planSweep } = await load();
  const c = newCase();
  const dir = mk(c.root, 'dead');
  const plan = planSweep([dirEnt(dir, DEAD)], [proc(911, 1, 'node.exe', T(5))], [pipe(911, path.join(dir, '.git'))], c.root);
  assert.ok(!plan.actions.some((a) => a.kind === 'kill' && a.pid === 911));
});

// Unrecorded daemons: fake table and pipes. Session A (pid 600) started at T(100): the oldest live session.
const unrecorded = async (daemonSec, { gitdir, flag = true, sessions = [session(600, 100), session(601, 200)], pid = 900, entries = [], extra = [] } = {}) => {
  const { planSweep } = await load();
  const c = newCase();
  const gd = gitdir ? gitdir(c) : path.join(c.root, 'old', '.git');
  return planSweep(entries, [...sessions, gitProc(pid, daemonSec), ...extra], [pipe(pid, gd)], c.root, { unrecordedDaemons: flag });
};
const killed = (plan, pid = 900) => plan.actions.some((a) => a.kind === 'kill' && a.pid === pid);
const skippedWith = (plan, text, reason) => plan.skips.some((s) => s.subject.includes(text) && s.reason === reason);

wtest('unrecorded daemons are kept and listed without the flag, even when older than every live session', async () => {
  const plan = await unrecorded(10, { flag: false });
  assert.ok(!killed(plan));
  assert.ok(skippedWith(plan, '900', 'unrecorded'));
});

wtest('with the flag an unrecorded daemon inside the root older than the oldest live session is killed', async () => {
  const plan = await unrecorded(10);
  assert.ok(killed(plan));
});

wtest('with the flag an unrecorded daemon newer than the oldest live session is kept', async () => {
  const plan = await unrecorded(150);
  assert.ok(!killed(plan));
});

wtest('with the flag an unrecorded daemon whose git dir is outside the root is kept', async () => {
  const plan = await unrecorded(10, { gitdir: (c) => path.join(c.outside, 'repo', '.git') });
  assert.ok(!killed(plan));
});

wtest('with the flag and no live session process nothing unrecorded is killed', async () => {
  const plan = await unrecorded(10, { sessions: [] });
  assert.ok(!killed(plan));
});

wtest('with the flag a daemon that a live owner recorded as a process is kept', async () => {
  const plan = await unrecorded(10, { entries: [procEnt(900, T(10), owner(600, 100))] });
  assert.ok(!killed(plan));
  assert.ok(skippedWith(plan, '900', 'live'));
});

wtest('with the flag a daemon inside a live owner folder is kept', async () => {
  const c0 = newCase();
  const live = mk(c0.root, 'old');
  const { planSweep } = await load();
  const plan = planSweep([dirEnt(live, owner(600, 100))], [session(600, 100), gitProc(900, 10)], [pipe(900, path.join(live, '.git'))], c0.root, { unrecordedDaemons: true });
  assert.ok(!killed(plan));
});

wtest('a busy pipe is reported and never acted on, with or without the flag', async () => {
  const { planSweep } = await load();
  const c = newCase();
  const p = { server: -231, name: pipeName(path.join(c.root, 'old', '.git')) };
  for (const flag of [false, true]) {
    const plan = planSweep([], [session(600, 100), gitProc(900, 10)], [p], c.root, { unrecordedDaemons: flag });
    assert.ok(plan.busy.includes(p.name));
    assert.ok(!plan.actions.some((a) => a.kind === 'kill'));
  }
});

wtest('an Electron helper process does not count as a live session', async () => {
  const helper = proc(11, 10, 'claude.exe', T(20), true);
  const plan = await unrecorded(10, { sessions: [helper] });
  assert.ok(!killed(plan), 'no real session, so nothing is old enough to kill');
});

wtest('the parent of an Electron helper does not set the age floor', async () => {
  // The Electron main (T(5)) and its helper are ignored: the floor is the real session at T(100), so a daemon at T(50) goes.
  const plan = await unrecorded(50, { sessions: [proc(10, 1, 'claude.exe', T(5)), proc(11, 10, 'claude.exe', T(6), true), session(600, 100)] });
  assert.ok(killed(plan));
});

// ---------- sweep: worktrees ----------
wtest('apply removes a clean scratch worktree of a dead owner and drops its entry', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const wt = worktree(c, path.join(c.root, 'wt'), 'clean');
  writeLedger(c, [ent('worktree', { path: wt }, dead)]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.ok(!fs.existsSync(wt));
  assert.doesNotMatch(git(path.join(c.base, 'main'), 'worktree', 'list', '--porcelain'), /root[\\/]wt/i, 'git no longer lists it');
  assert.deepEqual(ledgerLines(c), []);
});

wtest('apply keeps a dirty worktree, reports git refusal and exits 1', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const wt = worktree(c, path.join(c.root, 'wt'), 'dirty');
  fs.writeFileSync(path.join(wt, 'untracked.txt'), 'x');
  const line = JSON.stringify(ent('worktree', { path: wt }, dead));
  writeLedger(c, [line]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 1, r.all);
  assert.ok(fs.existsSync(path.join(wt, 'untracked.txt')));
  assert.match(r.all, /modified or untracked/);
  assert.deepEqual(ledgerLines(c), [line]);
});

wtest('apply skips and never removes a worktree entry outside the root', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const wt = worktree(c, path.join(c.outside, 'wt'), 'outside');
  const line = JSON.stringify(ent('worktree', { path: wt }, dead));
  writeLedger(c, [line]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 1, r.all);
  assert.ok(fs.existsSync(wt));
  assert.ok(r.lines.some((l) => l.startsWith('skip ') && l.includes(wt)), r.all);
  assert.deepEqual(ledgerLines(c), [line], 'the line is kept');
  assert.match(git(path.join(c.base, 'main'), 'worktree', 'list', '--porcelain'), /outside/);
});

// ---------- sweep: overlap with live owners ----------
const overlap = async (deadPath, livePath) => {
  const { planSweep } = await load();
  const c = newCase();
  const d = mk(c.root, ...deadPath), l = mk(c.root, ...livePath);
  const plan = planSweep([dirEnt(d, DEAD), dirEnt(l, LIVE)], [LIVE_PROC], [], c.root);
  assert.ok(!plan.actions.some((a) => a.kind === 'remove-dir' && a.path === d), 'the dead owner folder is kept');
  assert.ok(plan.skips.some((s) => s.subject.includes(d) && s.reason === 'live'));
};
test('a dead owner folder equal to a live owner folder is skipped as live', () => overlap(['shared'], ['shared']));
test('a dead owner folder that contains a live owner folder is skipped as live', () => overlap(['shared'], ['shared', 'inner']));
test('a dead owner folder inside a live owner folder is skipped as live', () => overlap(['shared', 'inner'], ['shared']));

wtest('apply keeps a dead owner folder that a live owner also records', async () => {
  const c = newCase(), live = liveOwner();
  const dead = await deadOwner();
  const dir = mk(c.root, 'shared');
  writeLedger(c, [dirEnt(dir, dead), dirEnt(dir, live)]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.ok(fs.existsSync(dir));
  assert.ok(r.lines.some((l) => l.startsWith('skip ') && l.includes(dir) && l.endsWith('live')), r.all);
  assert.equal(ledgerLines(c).length, 2);
});

// ---------- ledger safety ----------
wtest('twelve parallel adds leave twelve well-formed lines', async () => {
  const c = newCase(), o = liveOwner();
  const dirs = Array.from({ length: 12 }, (_, i) => mk(c.root, `p${i}`));
  const results = await Promise.all(dirs.map((d) => cliAsync(c, ['add', '--dir', d, '--owner', String(o.pid), '--root', c.root])));
  for (const r of results) assert.equal(r.code, 0, r.all);
  const lines = ledgerLines(c);
  assert.equal(lines.length, 12);
  const paths = lines.map((l) => JSON.parse(l).path.toLowerCase()).sort();
  assert.deepEqual(paths, dirs.map((d) => d.toLowerCase()).sort());
  assert.ok(!fs.existsSync(c.lock));
});

const writeLock = (c, who) => { fs.mkdirSync(path.dirname(c.lock), { recursive: true }); fs.writeFileSync(c.lock, JSON.stringify(who)); };

wtest('a lock left by a dead writer is taken over', async () => {
  const c = newCase(), o = liveOwner();
  writeLock(c, await deadOwner());
  const dir = mk(c.root, 'w');
  const r = cli(c, ['add', '--dir', dir, '--owner', String(o.pid), '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.equal(ledgerLines(c).length, 1);
  assert.ok(!fs.existsSync(c.lock));
});

wtest('add fails with exit 1 and writes nothing while a live process holds the lock', () => {
  const c = newCase(), o = liveOwner();
  writeLock(c, o);
  const dir = mk(c.root, 'w');
  const t0 = Date.now();
  const r = cli(c, ['add', '--dir', dir, '--owner', String(o.pid), '--root', c.root]);
  assert.equal(r.code, 1, r.all);
  assert.ok(Date.now() - t0 < 30000, 'gives up in bounded time');
  assert.equal(ledgerText(c), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.lock, 'utf8')), o, 'the live holder keeps its lock');
});

wtest('apply exits 1 and removes and kills nothing while a live process holds the lock', async () => {
  const c = newCase(), o = liveOwner();
  const dead = await deadOwner();
  const dir = mk(c.root, 'a');
  const rec = sleeper();
  const [recStart] = startsOf(rec.pid);
  writeLedger(c, [dirEnt(dir, dead), procEnt(rec.pid, recStart, dead)]);
  const before = fs.readFileSync(c.ledger);
  writeLock(c, o);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 1, r.all);
  assert.ok(fs.existsSync(dir));
  assert.ok(alive(rec.pid));
  assert.ok(fs.readFileSync(c.ledger).equals(before));
});

wtest('a dry run takes no lock, so a live lock holder does not stop it', async () => {
  const c = newCase(), o = liveOwner();
  const dead = await deadOwner();
  const dir = mk(c.root, 'a');
  writeLedger(c, [dirEnt(dir, dead)]);
  writeLock(c, o);
  const r = cli(c, ['sweep', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.ok(r.lines.some((l) => l.startsWith('would ') && l.includes(dir)));
});

wtest('an add started while an apply holds the lock waits, then lands in the final ledger', async () => {
  const c = newCase(), o = liveOwner();
  const dir = mk(c.root, 'old'), late = mk(c.root, 'late');
  writeLedger(c, [dirEnt(dir, DEAD)]);
  let child, exited = false, exitedDuring = null, result;
  // The callback runs after the plan and before the actions, with the lock held: start a real add and wait up to 7 s
  // for it to finish. An add that is not blocked finishes within a few seconds (a table read and one write); one
  // blocked by the lock is still waiting when this wait ends.
  const afterPlan = async () => {
    child = cliAsync(c, ['add', '--dir', late, '--owner', String(o.pid), '--root', c.root]).then((r) => { exited = true; return r; });
    for (let t = 0; t < 7000 && !exited; t += 100) await sleep(100);
    exitedDuring = exited;
  };
  const r = await inproc(c, ['sweep', '--apply', '--root', c.root], { table: () => withSelf(), pipes: () => [], afterPlan });
  assert.equal(r.code, 0, r.all);
  assert.ok(!fs.existsSync(dir), 'the dead owner folder is removed');
  assert.equal(exitedDuring, false, 'the add is still waiting for the lock while the apply holds it');
  result = await child;
  assert.equal(result.code, 0, result.all);
  assert.ok(fs.existsSync(late));
  const lines = ledgerLines(c);
  assert.equal(lines.length, 1, 'only the late add is left');
  assert.equal(JSON.parse(lines[0]).path.toLowerCase(), late.toLowerCase());
});

wtest('a malformed ledger line survives an apply and is reported', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const dir = mk(c.root, 'a');
  const bad = 'this is {not json';
  writeLedger(c, [bad, dirEnt(dir, dead)]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 1, r.all);
  assert.ok(!fs.existsSync(dir), 'the valid entry is still swept');
  assert.deepEqual(ledgerLines(c), [bad]);
  assert.ok(r.lines.some((l) => /^skip .+: malformed$/.test(l)), r.all);
});

wtest('a dry run reports a malformed ledger line the same way and exits 0', () => {
  const c = newCase();
  writeLedger(c, ['this is {not json']);
  const r = cli(c, ['sweep', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.ok(r.lines.some((l) => /^skip .+: malformed$/.test(l)), r.all);
  for (const l of r.lines) assert.match(l, LIVE_LINE);
});

// ---------- identity-bound kill ----------
wtest('the kill refuses a pid whose creation time differs by one microsecond', async () => {
  const { killProcesses } = await load();
  const p = sleeper();
  const [start] = startsOf(p.pid);
  const [res] = killProcesses([{ pid: p.pid, start: String(BigInt(start) + 10n) }]);
  assert.equal(res.pid, p.pid);
  assert.match(res.result, /^start-mismatch/);
  await sleep(500);
  assert.ok(alive(p.pid));
});

test('the kill refuses a pid whose recorded start text differs', { skip: WIN && 'Windows covers this with the microsecond test' }, async () => {
  const { killProcesses } = await load();
  const p = sleeper();
  const [start] = startsOf(p.pid);
  const [res] = killProcesses([{ pid: p.pid, start: `${start}x` }]);
  assert.match(res.result, /^start-mismatch/);
  await sleep(500);
  assert.ok(alive(p.pid));
});

test('the kill ends a process whose creation time matches exactly', async () => {
  const { killProcesses } = await load();
  const p = sleeper();
  const [start] = startsOf(p.pid);
  const [res] = killProcesses([{ pid: p.pid, start }]);
  assert.equal(res.result, 'killed');
  assert.ok(await waitGone(p.pid));
});

wtest('a protected system pid with a wrong start is denied, never gone', async () => {
  const { killProcesses } = await load();
  const [res] = killProcesses([{ pid: 4, start: '1' }]);
  assert.match(res.result, /^denied/);
});

test('a pid that does not exist is gone', async () => {
  const { killProcesses } = await load();
  const [res] = killProcesses([{ pid: 999999, start: '1' }]);
  assert.equal(res.result, 'gone');
});

// A recorded process of a dead owner in a fake table, with an injected kill answer.
async function applyWithKill(answer) {
  const c = newCase();
  const line = JSON.stringify(procEnt(777001, T(5), DEAD));
  writeLedger(c, [line]);
  const asked = [];
  const kill = (list) => { asked.push(...list); return list.map((x) => ({ pid: x.pid, result: answer })); };
  const r = await inproc(c, ['sweep', '--apply', '--root', c.root], { table: () => withSelf(proc(777001, 1, 'node.exe', T(5))), pipes: () => [], kill });
  return { r, c, line, asked };
}
test('an apply whose kill is denied keeps the entry and exits 1', async () => {
  const { r, c, line, asked } = await applyWithKill('denied 5');
  assert.equal(r.code, 1, r.all);
  assert.ok(r.lines.includes('skip 777001: denied 5'), r.all);
  assert.deepEqual(asked.map((a) => a.pid), [777001]);
  assert.deepEqual(ledgerLines(c), [line]);
});

test('an apply whose kill answers gone drops the entry and exits 0', async () => {
  const { r, c } = await applyWithKill('gone');
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(ledgerLines(c), []);
});

// ---------- lock takeover, lock creation, containment at action time, start tokens, root, per-identity kills ----------
const OWN = () => [proc(4242, 1, 'claude.exe', T(2)), proc(process.pid, 4242, 'node.exe', T(3))];
const addArgs = (c, dir) => ['add', '--dir', dir, '--owner', '4242', '--root', c.root];

test('taking over a dead writer lock goes through a guard, so a writer that won the race keeps its lock', async () => {
  const c = newCase();
  const dir = mk(c.root, 'x');
  const guard = `${c.lock}.takeover`;
  const aText = JSON.stringify({ pid: 4242, start: T(2) });
  fs.mkdirSync(path.dirname(c.lock), { recursive: true });
  fs.writeFileSync(c.lock, JSON.stringify({ pid: 999991, start: '1' }));
  const realUnlink = fs.unlinkSync, realAppend = fs.appendFileSync;
  let aWon = false, guardSeen = false, violated = false;
  // At the moment this writer removes the dead lock, a competing taker would win if nothing blocked it: with the
  // takeover guard in place the competitor cannot get in, so it is only counted as blocked.
  fs.unlinkSync = (p, ...r) => {
    if (!aWon && path.resolve(String(p)) === path.resolve(c.lock)) {
      if (fs.existsSync(guard)) guardSeen = true;
      else { aWon = true; realUnlink(p); fs.writeFileSync(c.lock, aText); }
    }
    return realUnlink(p, ...r);
  };
  fs.appendFileSync = (p, ...r) => {
    if (String(p).endsWith('.jsonl') && aWon && !(fs.existsSync(c.lock) && fs.readFileSync(c.lock, 'utf8') === aText)) violated = true;
    return realAppend(p, ...r);
  };
  let r;
  try { r = await inproc(c, addArgs(c, dir), { table: OWN, selfPid: process.pid }); } finally { fs.unlinkSync = realUnlink; fs.appendFileSync = realAppend; }
  assert.equal(r.code, 0, r.all);
  assert.ok(guardSeen, 'the lock is removed only while the takeover guard is held');
  assert.equal(violated, false, 'a writer that won the race still holds its lock when the ledger is written');
  assert.equal(ledgerLines(c).length, 1);
  assert.ok(!fs.existsSync(guard), 'the guard is removed afterwards');
  assert.ok(!fs.existsSync(c.lock));
});

test('a takeover guard older than 30 seconds is abandoned and removed', async () => {
  const c = newCase();
  const dir = mk(c.root, 'x');
  const guard = `${c.lock}.takeover`;
  fs.mkdirSync(path.dirname(c.lock), { recursive: true });
  fs.writeFileSync(c.lock, JSON.stringify({ pid: 999991, start: '1' }));
  fs.writeFileSync(guard, '');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(guard, old, old);
  const r = await inproc(c, addArgs(c, dir), { table: OWN, selfPid: process.pid });
  assert.equal(r.code, 0, r.all);
  assert.ok(!fs.existsSync(guard));
  assert.equal(ledgerLines(c).length, 1);
});

test('a live holder keeps its lock even when the caller table, read earlier, shows another start for its pid', async () => {
  const c = newCase();
  const dir = mk(c.root, 'x');
  const kid = sleeper();
  const text = JSON.stringify({ pid: kid.pid, start: T(5) });
  fs.mkdirSync(path.dirname(c.lock), { recursive: true });
  fs.writeFileSync(c.lock, text);
  let calls = 0;
  // The first table read (the caller's) is stale for that pid; every later read shows the real start.
  const table = () => { calls++; return [...OWN(), proc(kid.pid, 1, 'node.exe', calls === 1 ? T(4) : T(5))]; };
  const r = await inproc(c, addArgs(c, dir), { table, selfPid: process.pid });
  assert.equal(r.code, 1, r.all);
  assert.equal(ledgerText(c), null);
  assert.equal(fs.readFileSync(c.lock, 'utf8'), text, 'the live holder keeps its lock');
});

test('the lock is created whole through a link, never as an empty file that is filled later', async () => {
  const c = newCase();
  const dir = mk(c.root, 'x');
  const realOpen = fs.openSync, realLink = fs.linkSync;
  const opened = [], linked = [];
  fs.openSync = (p, ...r) => { opened.push(path.resolve(String(p))); return realOpen(p, ...r); };
  fs.linkSync = (a, b) => { linked.push({ to: path.resolve(String(b)), text: fs.readFileSync(a, 'utf8') }); return realLink(a, b); };
  let r;
  try { r = await inproc(c, addArgs(c, dir), { table: OWN, selfPid: process.pid }); } finally { fs.openSync = realOpen; fs.linkSync = realLink; }
  assert.equal(r.code, 0, r.all);
  assert.ok(!opened.includes(path.resolve(c.lock)), 'the lock path is never opened for writing');
  const made = linked.filter((l) => l.to === path.resolve(c.lock));
  assert.equal(made.length, 1);
  assert.deepEqual(JSON.parse(made[0].text), { pid: process.pid, start: T(3) });
});

for (const [what, content] of [['an empty lock file', ''], ['a partial lock file', '{"pid":12']]) {
  test(`${what} left by an older version is taken over at once`, async () => {
    const c = newCase();
    const dir = mk(c.root, 'x');
    fs.mkdirSync(path.dirname(c.lock), { recursive: true });
    fs.writeFileSync(c.lock, content);
    const t0 = Date.now();
    const r = await inproc(c, addArgs(c, dir), { table: OWN, selfPid: process.pid });
    assert.equal(r.code, 0, r.all);
    assert.ok(Date.now() - t0 < 5000, 'no wait for the lock timeout');
    assert.equal(ledgerLines(c).length, 1);
  });
}

wtest('apply does not delete through an ancestor swapped for a junction after the plan', async () => {
  const c = newCase();
  const target = mk(c.root, 'anc', 't');
  fs.writeFileSync(path.join(target, 'f'), 'scratch');
  const canary = path.join(mk(c.outside, 't'), 'canary');
  fs.writeFileSync(canary, 'outside data');
  const line = JSON.stringify(dirEnt(target, DEAD));
  writeLedger(c, [line]);
  const afterPlan = () => {
    fs.renameSync(path.join(c.root, 'anc'), path.join(c.root, 'anc_moved'));
    fs.symlinkSync(c.outside, path.join(c.root, 'anc'), 'junction');
  };
  const r = await inproc(c, ['sweep', '--apply', '--root', c.root], { table: () => withSelf(), pipes: () => [], afterPlan });
  assert.equal(r.code, 1, r.all);
  assert.ok(fs.existsSync(canary), 'the folder outside the root is intact');
  assert.ok(r.lines.some((l) => l.startsWith('skip ') && l.endsWith(': changed since the plan')), r.all);
  assert.deepEqual(ledgerLines(c), [line]);
});

wtest('an owner start that is not a start time makes the line malformed and its folder survives', () => {
  const c = newCase(), live = liveOwner();
  const dir = mk(c.root, 'x');
  const line = JSON.stringify(dirEnt(dir, { pid: live.pid, start: 'not-a-start-time' }));
  writeLedger(c, [line]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 1, r.all);
  assert.ok(fs.existsSync(dir));
  assert.ok(r.lines.some((l) => /^skip .+: malformed$/.test(l)), r.all);
  assert.deepEqual(ledgerLines(c), [line]);
});

test('a process start that is not a start time makes the line malformed', async () => {
  const c = newCase();
  const line = JSON.stringify(procEnt(777001, 'soon', DEAD));
  writeLedger(c, [line]);
  const r = await inproc(c, ['sweep', '--apply', '--root', c.root], { table: () => withSelf(proc(777001, 1, 'node.exe', T(5))), pipes: () => [], kill: () => { throw new Error('must not kill'); } });
  assert.equal(r.code, 1, r.all);
  assert.ok(r.lines.some((l) => /^skip .+: malformed$/.test(l)), r.all);
  assert.deepEqual(ledgerLines(c), [line]);
});

wtest('add refuses a root that is not the OS temp folder or inside it', () => {
  const c = newCase(), o = liveOwner();
  const dir = mk(c.outside, 'item-work');
  // The OS temp folder is the case root; the wider parent is not allowed as --root.
  const r = cli(c, ['add', '--dir', dir, '--owner', String(o.pid), '--root', c.base], { TEMP: c.root, TMP: c.root, TMPDIR: c.root });
  assert.equal(r.code, 2, r.all);
  assert.equal(ledgerText(c), null);
});

wtest('sweep refuses a root that is not the OS temp folder or inside it and removes nothing', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const dir = mk(c.outside, 'item-work');
  const line = JSON.stringify(dirEnt(dir, dead));
  writeLedger(c, [line]);
  const r = cli(c, ['sweep', '--apply', '--root', c.base], { TEMP: c.root, TMP: c.root, TMPDIR: c.root });
  assert.equal(r.code, 2, r.all);
  assert.ok(fs.existsSync(dir));
  assert.deepEqual(ledgerLines(c), [line]);
});

for (const order of ['matching entry first', 'matching entry last']) {
  test(`two dead-owner entries with the same pid and different starts each get their own kill result (${order})`, async () => {
    const c = newCase();
    const P = 777777;
    const good = JSON.stringify(procEnt(P, T(7), owner(555, 1))), bad = JSON.stringify(procEnt(P, T(6), owner(554, 1)));
    writeLedger(c, order === 'matching entry first' ? [good, bad] : [bad, good]);
    const asked = [];
    const kill = (list) => { asked.push(...list); return list.map(({ pid, start }) => ({ pid, result: start === T(7) ? 'killed' : 'start-mismatch 1' })); };
    const r = await inproc(c, ['sweep', '--apply', '--root', c.root], { table: () => withSelf(proc(P, 1, 'node.exe', T(7))), pipes: () => [], kill });
    assert.deepEqual(asked.map((a) => a.start).sort(), [T(6), T(7)].sort(), 'each identity is asked about');
    assert.equal(r.code, 1, r.all);
    assert.deepEqual(ledgerLines(c), [bad], 'only the matching identity is dropped');
    assert.ok(r.lines.includes(`skip ${P}: start-mismatch`), r.all);
  });
}

wtest('the kill answers each listed identity separately when a pid is listed twice', async () => {
  const { killProcesses } = await load();
  const p = sleeper();
  const [start] = startsOf(p.pid);
  const res = killProcesses([{ pid: p.pid, start: String(BigInt(start) + 10n) }, { pid: p.pid, start }]);
  assert.match(res[0].result, /^start-mismatch/);
  assert.equal(res[1].result, 'killed');
  assert.ok(await waitGone(p.pid));
});

// ---------- removal that no swapped ancestor can redirect ----------
// A folder with a stable target plus an outside folder holding canary files of the same names.
function swapCase(count) {
  const c = newCase();
  const target = mk(c.root, 'anc', 't');
  const canaries = mk(c.outside, 't');
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(target, `f${i}`), 'scratch');
    fs.writeFileSync(path.join(canaries, `f${i}`), 'outside');
  }
  const line = JSON.stringify(dirEnt(target, DEAD));
  writeLedger(c, [line]);
  return { c, target, canaries, line };
}

wtest('an ancestor swapped for a junction while the folder is being removed cannot redirect the removal outside the root', async () => {
  const { c, target, canaries } = swapCase(300);
  const anc = path.join(c.root, 'anc');
  const realRm = fs.rmSync, realRename = fs.renameSync;
  let swapped = false;
  const swap = () => {
    if (swapped) return;
    swapped = true;
    realRename(anc, path.join(c.root, 'anc_moved'));
    fs.symlinkSync(c.outside, anc, 'junction');
  };
  // The swap happens at the first step of the removal, whichever way the tool removes: when it starts removing the
  // folder in place, or right after it moves the folder out of its path.
  fs.rmSync = (p, ...r) => { if (path.resolve(String(p)).toLowerCase() === target.toLowerCase()) swap(); return realRm(p, ...r); };
  fs.renameSync = (a, b) => { const res = realRename(a, b); if (path.resolve(String(a)).toLowerCase() === target.toLowerCase()) swap(); return res; };
  let r;
  try { r = await inproc(c, ['sweep', '--apply', '--root', c.root], { table: () => withSelf(), pipes: () => [] }); } finally { fs.rmSync = realRm; fs.renameSync = realRename; }
  assert.ok(swapped, 'setup: the swap ran');
  assert.equal(fs.readdirSync(canaries).length, 300, 'every file outside the root survives');
  assert.ok(r.code === 0 || r.lines.some((l) => l.startsWith('skip ')), r.all);
});

wtest('a rename failure keeps the entry, reports the error code and exits 1', async () => {
  const { c, target, line } = swapCase(3);
  const realRename = fs.renameSync;
  fs.renameSync = (a, b) => {
    if (path.resolve(String(a)).toLowerCase() === target.toLowerCase()) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return realRename(a, b);
  };
  let r;
  try { r = await inproc(c, ['sweep', '--apply', '--root', c.root], { table: () => withSelf(), pipes: () => [] }); } finally { fs.renameSync = realRename; }
  assert.equal(r.code, 1, r.all);
  assert.ok(r.lines.includes(`skip ${target}: EBUSY`), r.all);
  assert.ok(fs.existsSync(path.join(target, 'f0')), 'the folder is untouched');
  assert.deepEqual(ledgerLines(c), [line]);
});

wtest('a junction nested inside the folder is unlinked without touching its target or anything inside it', async () => {
  const c = newCase();
  const dead = await deadOwner();
  const outside = mk(c.outside, 'keep');
  fs.writeFileSync(path.join(outside, 'a.txt'), 'a');
  fs.writeFileSync(path.join(mk(outside, 'deep'), 'b.txt'), 'b');
  const dir = mk(c.root, 'withlinks', 'sub', 'sub2');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
  fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
  writeLedger(c, [dirEnt(path.join(c.root, 'withlinks'), dead)]);
  const r = cli(c, ['sweep', '--apply', '--root', c.root]);
  assert.equal(r.code, 0, r.all);
  assert.ok(!fs.existsSync(path.join(c.root, 'withlinks')));
  assert.equal(fs.readFileSync(path.join(outside, 'a.txt'), 'utf8'), 'a');
  assert.equal(fs.readFileSync(path.join(outside, 'deep', 'b.txt'), 'utf8'), 'b');
  assert.deepEqual(fs.readdirSync(c.root).filter((n) => n.startsWith('.scratch-sweep-')), [], 'no staged folder is left behind');
});

// ---------- file id: the folder a sweep removes is the folder that was recorded ----------
const lstatReal = fs.lstatSync;
const idOf = (p) => { const s = lstatReal(p, { bigint: true }); return `${s.dev}:${s.ino}`; };
const stagedIn = (root) => fs.readdirSync(root).filter((n) => n.startsWith('.scratch-sweep-'));
const isPath = (p, q) => path.resolve(String(p)).toLowerCase() === q.toLowerCase();
const denied = (code) => Object.assign(new Error(code), { code });
const sweepRun = (c) => inproc(c, ['sweep', '--apply', '--root', c.root], { table: () => withSelf(), pipes: () => [] });

// Wraps fs.renameSync: swap(realRename) runs right before the first rename out of target; when backErr is given, a
// rename into target after the swap fails with that code. restore() puts the real function back.
function hookRename(target, swap, backErr) {
  const real = fs.renameSync;
  const h = { swapped: false, restore: () => { fs.renameSync = real; } };
  fs.renameSync = (a, b) => {
    if (!h.swapped && isPath(a, target)) { h.swapped = true; swap(real); }
    else if (backErr && h.swapped && isPath(b, target)) throw denied(backErr);
    return real(a, b);
  };
  return h;
}
// Wraps fs.lstatSync: the file id read of target (the call with { bigint: true }) answers through make(realResult).
function hookIdRead(target, make) {
  fs.lstatSync = (p, o) => { const s = lstatReal(p, o); return o?.bigint && isPath(p, target) ? make(s) : s; };
  return () => { fs.lstatSync = lstatReal; };
}
const swapAncestor = (c) => (real) => { real(path.join(c.root, 'anc'), path.join(c.root, 'anc_moved')); fs.symlinkSync(c.outside, path.join(c.root, 'anc'), 'junction'); };

wtest('file id: a folder whose ancestor is swapped just before the rename is renamed back and refused', async () => {
  const { c, target, canaries, line } = swapCase(50);
  const hook = hookRename(target, swapAncestor(c));
  let r;
  try { r = await sweepRun(c); } finally { hook.restore(); }
  assert.ok(hook.swapped, 'setup: the swap ran');
  assert.equal(fs.readdirSync(canaries).length, 50, 'the folder outside the root is back at its place');
  assert.equal(r.code, 1, r.all);
  assert.ok(r.lines.includes(`skip ${target}: changed since the plan`), r.all);
  assert.deepEqual(ledgerLines(c), [line]);
  assert.deepEqual(stagedIn(c.root), []);
});

wtest('file id: a folder replaced by a junction just before the rename is renamed back and refused', async () => {
  const { c, target, canaries, line } = swapCase(50);
  const moved = path.join(c.root, 'anc', 't_moved');
  const hook = hookRename(target, (real) => { real(target, moved); fs.symlinkSync(canaries, target, 'junction'); });
  let r;
  try { r = await sweepRun(c); } finally { hook.restore(); }
  assert.ok(hook.swapped, 'setup: the swap ran');
  assert.ok(fs.lstatSync(target).isSymbolicLink(), 'the junction is back at the target path');
  assert.equal(fs.readdirSync(canaries).length, 50, 'the folder the junction points to keeps its files');
  assert.equal(fs.readdirSync(moved).length, 50, 'the original folder keeps its files');
  assert.equal(r.code, 1, r.all);
  assert.ok(r.lines.includes(`skip ${target}: changed since the plan`), r.all);
  assert.deepEqual(ledgerLines(c), [line]);
  assert.deepEqual(stagedIn(c.root), []);
});

wtest('file id: the staged folder is kept and never recorded when the rename back fails', async () => {
  const { c, target, line } = swapCase(50);
  const hook = hookRename(target, swapAncestor(c), 'EBUSY');
  let r;
  try { r = await sweepRun(c); } finally { hook.restore(); }
  assert.ok(hook.swapped, 'setup: the swap ran');
  const staged = stagedIn(c.root);
  assert.equal(staged.length, 1);
  const folder = path.join(c.root, staged[0]);
  assert.equal(fs.readdirSync(folder).length, 50, 'the foreign folder is kept whole');
  assert.ok(r.err.includes(`foreign folder left at ${folder}: move it back to ${target}`), r.all);
  assert.ok(r.lines.includes(`skip ${target}: EBUSY`), r.all);
  assert.equal(r.code, 1, r.all);
  assert.deepEqual(ledgerLines(c), [line]);
});

wtest('file id: a staged folder left after the rename is recorded in the ledger and removed by the next sweep', async () => {
  const c = newCase();
  const recorded = mk(c.root, 'a'), plain = mk(c.root, 'b');
  for (const d of [recorded, plain]) fs.writeFileSync(path.join(d, 'f'), 'scratch');
  const old = [{ ...dirEnt(recorded, DEAD), id: idOf(recorded) }, dirEnt(plain, DEAD)];
  writeLedger(c, old);
  const realRmdir = fs.rmdirSync;
  fs.rmdirSync = (p, ...rest) => {
    if (path.resolve(String(p)).toLowerCase().includes(`${path.sep}.scratch-sweep-`)) throw denied('EACCES');
    return realRmdir(p, ...rest);
  };
  let r;
  try { r = await sweepRun(c); } finally { fs.rmdirSync = realRmdir; }
  assert.equal(r.code, 1, r.all);
  for (const p of [recorded, plain]) assert.ok(r.lines.includes(`skip ${p}: EACCES`), r.all);
  const lines = ledgerLines(c).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  lines.forEach((got, i) => {
    assert.equal(path.dirname(got.path), c.root);
    assert.ok(path.basename(got.path).startsWith('.scratch-sweep-'));
    assert.deepEqual(got, { ...old[i], path: got.path, id: idOf(got.path) });
  });
  assert.equal(lines[0].id, old[0].id, 'a recorded id is kept');
  const r2 = await sweepRun(c);
  assert.equal(r2.code, 0, r2.all);
  assert.deepEqual(stagedIn(c.root), []);
  assert.deepEqual(ledgerLines(c), []);
});

for (const [what, make] of [
  ['reads as 0', (s) => ({ ...s, ino: 0n })],
  ['cannot be read', () => { throw denied('EACCES'); }],
]) {
  wtest(`file id: a folder whose id ${what} is not moved`, async () => {
    const { c, target, line } = swapCase(3);
    const restore = hookIdRead(target, make);
    let r;
    try { r = await sweepRun(c); } finally { restore(); }
    assert.equal(r.code, 1, r.all);
    assert.ok(r.lines.includes(`skip ${target}: no file id`), r.all);
    assert.ok(fs.existsSync(path.join(target, 'f0')), 'the folder is untouched');
    assert.deepEqual(ledgerLines(c), [line]);
  });
}

wtest('file id: add records the folder file id', () => {
  const c = newCase(), o = liveOwner();
  const dir = mk(c.root, 'work');
  const wt = worktree(c, path.join(c.root, 'wt'), 'b2');
  for (const args of [['--dir', dir], ['--worktree', wt]]) {
    const r = cli(c, ['add', ...args, '--owner', String(o.pid), '--root', c.root]);
    assert.equal(r.code, 0, r.all);
  }
  const lines = ledgerLines(c).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, idOf(dir));
  assert.equal(lines[1].id, idOf(wt));
});

wtest('file id: a folder recreated at its recorded path is not moved', async () => {
  const c = newCase();
  const dir = mk(c.root, 'w');
  const entry = { ...dirEnt(dir, DEAD), id: idOf(dir) };
  writeLedger(c, [entry]);
  // The old folder is kept (moved away) so the new one cannot get its id back.
  fs.renameSync(dir, path.join(c.outside, 'w_old'));
  fs.writeFileSync(path.join(mk(dir), 'new'), 'x');
  const r = await sweepRun(c);
  assert.equal(r.code, 1, r.all);
  assert.ok(r.lines.includes(`skip ${dir}: changed since it was recorded`), r.all);
  assert.ok(fs.existsSync(path.join(dir, 'new')), 'the new folder is intact');
  assert.deepEqual(ledgerLines(c), [JSON.stringify(entry)]);
});

wtest('file id: add refuses a folder whose id cannot be read', async () => {
  const c = newCase();
  const dir = mk(c.root, 'x');
  const restore = hookIdRead(dir, () => { throw denied('EACCES'); });
  let r;
  try { r = await inproc(c, addArgs(c, dir), { table: OWN, selfPid: process.pid }); } finally { restore(); }
  assert.equal(r.code, 2, r.all);
  assert.ok(r.err.includes('no file id'), r.all);
  assert.equal(ledgerText(c), null);
});
