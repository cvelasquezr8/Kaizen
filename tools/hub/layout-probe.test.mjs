import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProbe } from './layout-probe.mjs';
import { run } from './open-worker.mjs';
import { readRecords, recordFile } from './records.mjs';

const probe = fileURLToPath(new URL('./layout-probe.mjs', import.meta.url));
const stubScript = fileURLToPath(new URL('./fixtures/stub-claude.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-probe-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const st = (pid) => String(1000 + pid);
let counter = 0;

// A fake machine under the real open-worker command line: the probe runs against the real open and close code, with processes
// and the terminal replaced by a table. A pane shows up at once, with a `node.exe` child like the real stub has.
function world(o = {}) {
  const base = path.join(root, `p${++counter}`);
  const ctx = { base, hub: path.join(base, 'hub'), procs: new Map(), kids: new Map(), t: 1_000_000, seq: 500, spawns: [], sleeps: 0, log: [] };
  fs.mkdirSync(base, { recursive: true });
  ctx.procs.set(100, { name: 'node.exe', start: st(100) });
  ctx.deps = {
    hubDir: ctx.hub, homeDir: base, self: { pid: 100, start: st(100) },
    pollMs: 250, readyTimeoutMs: 15_000, claudeTimeoutMs: 15_000, lockTimeoutMs: 2_000, closeTimeoutMs: 10_000,
    now: () => ctx.t,
    sleep: async (ms) => { ctx.t += ms; },
    processInfo: async (pid) => ctx.procs.get(pid) ?? null,
    children: async (pid) => ctx.kids.get(pid) ?? [],
    memcheck: async () => o.memory ?? 0,
    accounts: async () => ({ ok: true }),
    spawn: async (call) => {
      ctx.spawns.push(call);
      const task = call.args[call.args.indexOf('--title') + 1].replace(/^🤖 worker /, '');
      const shell = ++ctx.seq;
      const claude = ++ctx.seq;
      ctx.procs.set(shell, { name: 'powershell.exe', start: st(shell) });
      // node.exe on a script that does not exist ends at once and leaves the pane at its prompt
      if (!fs.readFileSync(path.join(ctx.hub, `${task.toLowerCase()}.pane.ps1`), 'utf8').includes(`${path.sep}gone${path.sep}`)) {
        ctx.procs.set(claude, { name: 'node.exe', start: st(claude) });
        ctx.kids.set(shell, [{ pid: claude, name: 'node.exe', start: st(claude) }]);
      }
      const rec = JSON.parse(fs.readFileSync(recordFile(ctx.hub, task), 'utf8'));
      fs.writeFileSync(path.join(ctx.hub, `${task.toLowerCase()}.ready.json`), JSON.stringify({ nonce: rec.nonce, shellPid: shell, shellStart: st(shell) }));
    },
    kill: async ({ pid, name, start }) => {
      const p = ctx.procs.get(pid);
      if (!p) return;
      if (p.name.toLowerCase() !== name.toLowerCase() || String(p.start) !== String(start)) throw Object.assign(new Error('identity changed'), { code: 'IDENTITY' });
      ctx.procs.delete(pid);
      for (const [shell, kids] of ctx.kids) if (kids.some((k) => k.pid === pid)) ctx.procs.delete(shell);
    },
  };
  ctx.item = path.join(base, 'item');
  fs.mkdirSync(ctx.item, { recursive: true });
  ctx.brief = path.join(base, 'brief.md');
  fs.writeFileSync(ctx.brief, 'x');
  ctx.params = {
    window: 'workers-probe', run: 'probe-1', item: ctx.item, brief: ctx.brief, stubPath: stubScript, missingStub: path.join(base, 'gone', 'stub-claude.mjs'),
    cwdFor: (task) => path.join(base, 'work', task),
    cli: (argv) => run(argv, ctx.deps),
    records: () => readRecords(ctx.hub).map((e) => e.record).filter(Boolean),
    // The owner presses Enter in the failed pane after a few polls: its shell ends (the real pane exits 0 after the prompt).
    alive: async ({ pid, start }) => { const p = ctx.procs.get(pid); return Boolean(p) && String(p.start) === String(start); },
    sleep: async (ms) => {
      ctx.t += ms;
      ctx.sleeps += 1;
      if (o.handClose !== false && ctx.sleeps >= 3) for (const [pid, p] of ctx.procs) if (p.name === 'powershell.exe' && !ctx.kids.get(pid)?.some((k) => ctx.procs.has(k.pid))) ctx.procs.delete(pid);
    },
    log: (line) => ctx.log.push(line),
    handWaitMs: 60_000, pollMs: 2_000,
  };
  return ctx;
}

test('1 the probe opens in the places L0 R0 L1 R1, reuses L1, closes by PID and reports the task-table line', async () => {
  const ctx = world();
  const result = await runProbe(ctx.params);
  assert.deepEqual(result, { ok: true, line: 'LAYOUT OK opened=6 failed=1 closed=6 live=0' }, ctx.log.join('\n'));
  const opens = ctx.log.filter((l) => l.startsWith('OPENED ')).map((l) => l.match(/^OPENED (\S+) col=(\w) row=(\d)/).slice(1).join(''));
  assert.deepEqual(opens, ['p1L0', 'p2R0', 'p3L1', 'p4R1', 'p5L1', 'p6L0']);
  assert.equal(readRecords(ctx.hub).length, 0, 'no record is left');
  assert.equal(ctx.spawns.length, 7, 'six panes and the forced failure');
  // every open and close went through the real command line with the probe flags and the probe window
  for (const call of ctx.spawns) assert.equal(call.args[1], 'workers-probe');
  const events = fs.readFileSync(path.join(ctx.item, 'hub', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(events.filter((e) => e.event === 'open').length, 6);
  assert.deepEqual(events.filter((e) => e.event === 'fail').length, 1);
  assert.equal(events.filter((e) => e.event === 'close').length, 7, 'six closes plus the pane closed by hand');
  assert.ok(events.every((e) => e.run === 'probe-1'));
  assert.ok(ctx.log.some((l) => /^ACTION /.test(l)), 'the owner is told which pane to close by hand');
  assert.ok(ctx.log.includes('ACTION close the pane titled "🤖 worker p7" by hand now (press Enter in it)'), 'the pane is named by its title');
});

test('2 the forced failure uses a missing stub and an image name nothing matches; a pane nobody closes by hand fails the probe and is reported', async () => {
  const ctx = world({ handClose: false });
  ctx.params.handWaitMs = 10_000;
  const result = await runProbe(ctx.params);
  assert.equal(result.ok, false);
  assert.match(result.line, /^LAYOUT FAIL p7: .*not closed by hand/);
  const failing = ctx.spawns.at(-1);
  assert.ok(failing, 'the forced failure was attempted');
});

test('3 a process that is still alive after the closes is LAYOUT FAIL, found by PID and not through the records', async () => {
  const ctx = world();
  ctx.params.alive = async () => true;
  const result = await runProbe(ctx.params);
  assert.equal(result.ok, false);
  assert.match(result.line, /^LAYOUT FAIL .*still running/);
});

test('4 a queued open (memory low) is LAYOUT FAIL and leaves nothing open', async () => {
  const ctx = world({ memory: 2 });
  const result = await runProbe(ctx.params);
  assert.deepEqual(result, { ok: false, line: 'LAYOUT FAIL p1: QUEUED p1: memory low' });
  assert.equal(ctx.spawns.length, 0);
});

test('5 the probe refuses a window that is not a probe window and works on nothing', async () => {
  const ctx = world();
  const result = await runProbe({ ...ctx.params, window: 'workers' });
  assert.deepEqual(result, { ok: false, line: 'LAYOUT FAIL window must start with workers-probe' });
  assert.equal(ctx.spawns.length, 0);
});

test('6 the stub waits until it is killed and the script refuses a normal window', async () => {
  const child = spawn(process.execPath, [stubScript, '--model', 'sonnet', '--name', 'worker x'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(child.exitCode, null, 'still running after the claude flags');
  child.kill();
  await new Promise((r) => child.once('exit', r));
  const bad = spawnSync(process.execPath, [probe, '--window', 'workers'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout.trim(), 'LAYOUT FAIL window must start with workers-probe');
  const none = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(none.status, 1);
  assert.match(none.stdout.trim(), /^LAYOUT FAIL window must start with workers-probe/);
});

// Wraps the command line of a world: `rewrite(argv, answer)` may change an answer, `seen` records every call.
const wrapCli = (ctx, rewrite) => {
  const inner = ctx.params.cli;
  const calls = [];
  ctx.params.cli = async (argv) => {
    calls.push(argv);
    const answer = await inner(argv);
    return rewrite?.(argv, answer, calls) ?? answer;
  };
  return calls;
};
const isClose = (argv, task) => argv[0] === 'close' && argv[2] === task;

test('7 before the first open the probe prints how to recover, and before p7 how to wait', async () => {
  const ctx = world();
  ctx.params.hub = ctx.hub;
  const result = await runProbe(ctx.params);
  assert.equal(result.ok, true, ctx.log.join('\n'));
  const firstOpen = ctx.log.findIndex((l) => l.startsWith('OPENED '));
  const recover = ctx.log.slice(0, firstOpen).filter((l) => l.startsWith('RECOVER '));
  assert.deepEqual(recover, [
    `RECOVER node tools/hub/open-worker.mjs list --hub "${ctx.hub}" --window workers-probe --claude-name node.exe`,
    `RECOVER node tools/hub/open-worker.mjs close --task <task> --item "${ctx.item}" --hub "${ctx.hub}" --window workers-probe --claude-name node.exe`,
  ]);
  const wait = ctx.log.indexOf('WAIT do not press Enter in pane p7 until the ACTION line');
  const failed = ctx.log.indexOf('ERROR p7: claude did not start');
  const action = ctx.log.findIndex((l) => l.startsWith('ACTION '));
  assert.ok(wait > ctx.log.findIndex((l) => l.startsWith('OPENED p6')) && wait < failed && failed < action, ctx.log.join('\n'));
});

test('8 the final check needs the exact identities: six shells, six stubs and the p7 shell; none found is a FAIL', async () => {
  const ctx = world();
  ctx.params.hub = ctx.hub;
  ctx.params.records = () => [];
  const result = await runProbe(ctx.params);
  assert.deepEqual(result, { ok: false, line: 'LAYOUT FAIL missing identity p1' });
  // one identity short (no stub recorded for p4): named
  const short = world();
  short.params.hub = short.hub;
  const real = short.params.records;
  short.params.records = () => real().map((r) => (r.task === 'p4' ? { ...r, claudePid: undefined, claudeStart: undefined } : r));
  assert.deepEqual(await runProbe(short.params), { ok: false, line: 'LAYOUT FAIL missing identity p4' });
});

test('9 a wrong place, a leftover record, a p7 that did not stay open and a close answer other than CLOSED each fail the probe', async () => {
  const wrongPlace = world();
  wrongPlace.params.hub = wrongPlace.hub;
  wrapCli(wrongPlace, (argv, a) => (argv[0] === 'open' && argv[2] === 'p2' ? { ...a, lines: [a.lines[0].replace(/col=R row=0/, 'col=L row=1')] } : null));
  assert.deepEqual(await runProbe(wrongPlace.params), { ok: false, line: 'LAYOUT FAIL p2: expected place R0, got L1' });

  const leftover = world();
  leftover.params.hub = leftover.hub;
  wrapCli(leftover, (argv, a) => (argv[0] === 'list' ? { code: 0, lines: ['p9 ready col=L row=0 shell=1 claude=2 cwd=x', '1 live'] } : null));
  assert.deepEqual(await runProbe(leftover.params), { ok: false, line: 'LAYOUT FAIL records left: 1 live' });

  const stayed = world();
  stayed.params.hub = stayed.hub;
  wrapCli(stayed, (argv, a, calls) => (isClose(argv, 'p7') && calls.filter((c) => isClose(c, 'p7')).length === 1 ? { code: 0, lines: ['CLOSED p7'] } : null));
  const s = await runProbe(stayed.params);
  assert.deepEqual(s, { ok: false, line: 'LAYOUT FAIL p7: the failed pane did not stay open (CLOSED p7)' });

  const other = world();
  other.params.hub = other.hub;
  wrapCli(other, (argv, a) => (isClose(argv, 'p3') ? { code: 0, lines: ['NOT LIVE p3'] } : null));
  assert.deepEqual(await runProbe(other.params), { ok: false, line: 'LAYOUT FAIL p3: NOT LIVE p3' });

  const noOpen = world();
  noOpen.params.hub = noOpen.hub;
  wrapCli(noOpen, (argv, a) => (argv[0] === 'open' && argv[2] === 'p4' ? { code: 1, lines: ['ERROR p4: no ready file'] } : null));
  assert.deepEqual(await runProbe(noOpen.params), { ok: false, line: 'LAYOUT FAIL p4: ERROR p4: no ready file' });
});

test('10 on failure the probe closes what it opened, prints each answer, lists, names every process still alive with LEFT, and prints RECOVER again', async () => {
  const ctx = world();
  ctx.params.hub = ctx.hub;
  const calls = wrapCli(ctx, (argv, a) => (argv[0] === 'open' && argv[2] === 'p3' ? { ...a, lines: [a.lines[0].replace(/col=L row=1/, 'col=R row=1')] } : null));
  // p2's stub refuses to die: its process stays alive after every close
  let stuck = null;
  const alive = ctx.params.alive;
  ctx.params.alive = async (id) => (stuck !== null && id.pid === stuck) || alive(id);
  const records = ctx.params.records;
  ctx.params.cli = ((inner) => async (argv) => {
    const answer = await inner(argv);
    if (argv[0] === 'open' && argv[2] === 'p2') stuck = records().find((r) => r.task === 'p2').claudePid;
    return answer;
  })(ctx.params.cli);
  const result = await runProbe(ctx.params);
  assert.deepEqual(result, { ok: false, line: 'LAYOUT FAIL p3: expected place L1, got R1' });
  const after = calls.slice(calls.findIndex((c) => c[0] === 'open' && c[2] === 'p3') + 1);
  assert.deepEqual(after.map((c) => `${c[0]}${c[0] === 'close' ? ` ${c[2]}` : ''}`), ['close p1', 'close p2', 'close p3', 'list']);
  const tail = ctx.log.slice(ctx.log.indexOf('CLOSED p1'));
  assert.ok(tail.includes('CLOSED p1') && tail.includes('CLOSED p2') && tail.includes('CLOSED p3'), 'each clean-up answer is printed');
  assert.ok(tail.includes('0 live'), 'the list is printed');
  const left = tail.filter((l) => l.startsWith('LEFT '));
  assert.equal(left.length, 1);
  assert.match(left[0], new RegExp(`^LEFT p2 shell=- claude=${stuck}$`));
  const lastRecover = ctx.log.map((l, i) => (l.startsWith('RECOVER ') ? i : -1)).filter((i) => i >= 0).at(-1);
  assert.ok(lastRecover > ctx.log.findIndex((l) => l.startsWith('LEFT ')), 'the RECOVER lines come after the LEFT lines');
});
