// Live check of the pane layout through the real open and close commands. The hub runs it with the owner watching:
//   node tools/hub/layout-probe.mjs --window workers-probe [--item <folder>]
// It opens stub panes (fixtures/stub-claude.mjs run by node.exe) in a window named `workers-probe`, in a temporary hub folder so
// real panes never count against it, and prints `LAYOUT OK opened=6 failed=1 closed=6 live=0` or `LAYOUT FAIL <reason>`.
// Sequence: open four (places L0, R0, L1, R1), close the L1 pane, open one (L1 again), close all, open one (L0) and close it, then
// one forced failure (a missing stub, so claude never starts): the pane stays open at its error and `close` refuses it until the
// person watching closes it by hand. Every shell and stub process is then checked by PID, apart from the records.
// `runProbe` takes everything that touches the machine as parameters so tests drive it without a terminal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paneTitle } from './launch.mjs';
import { run } from './open-worker.mjs';
import { readRecords, withDefaults } from './records.mjs';

const PROBE_WINDOW = 'workers-probe';
const STUB_IMAGE = 'node.exe';
// An image name no process has, so a pane whose stub never starts is not mistaken for a claude child.
const NO_SUCH_IMAGE = 'probe-no-such-image.exe';
const OPENED = /^OPENED (\S+) col=([LR]) row=([01]) shell=\d+ claude=\d+ tools=(?:reduced|full) connectors=(?:on|off)$/;

class ProbeFail extends Error {}
const stop = (reason) => { throw new ProbeFail(reason); };

/**
 * Runs the sequence and returns `{ ok, line }`. Parameters: `window` (must start with `workers-probe`), `run` (run id), `item`,
 * `brief` (a file), `stubPath` (the stub script), `missingStub` (a path that does not exist), `cwdFor(task)` (a working folder),
 * `hub` (the probe's temporary hub folder, named in the RECOVER lines), `cli(argv)` -> `{ code, lines }` (the open-worker command line), `records()` (the hub's valid records), `alive({ pid, start })` ->
 * boolean, `sleep(ms)`, `log(line)`, `handWaitMs` (how long the failed pane may stay open) and `pollMs`.
 */
export async function runProbe(p) {
  if (!String(p.window ?? '').startsWith(PROBE_WINDOW)) return { ok: false, line: `LAYOUT FAIL window must start with ${PROBE_WINDOW}` };
  const count = { opened: 0, failed: 0, closed: 0 };
  const stillOpen = new Set(); // tasks whose pane may still be there, for the clean-up
  const seen = [];
  const shared = ['--window', p.window, '--run', p.run, '--claude-name', STUB_IMAGE];

  const remember = (task) => {
    const r = p.records().find((x) => x.task === task);
    if (r && r.shellPid !== undefined) seen.push({ task, pid: r.shellPid, start: r.shellStart, what: 'shell' });
    if (r && r.claudePid !== undefined) seen.push({ task, pid: r.claudePid, start: r.claudeStart, what: 'stub' });
  };
  const openArgv = (task, stub, image) => [
    'open', '--task', task, '--cwd', p.cwdFor(task), '--item', p.item, '--brief', p.brief, ...shared.slice(0, 4),
    '--claude-exe', stub, '--claude-name', image,
  ];
  const say = (lines) => lines.forEach((l) => p.log(l));
  // How to find and close what a probe that stopped half way left behind (the probe's hub is a temporary folder).
  const recoverLines = () => [
    `RECOVER node tools/hub/open-worker.mjs list --hub "${p.hub}" --window ${p.window} --claude-name ${STUB_IMAGE}`,
    `RECOVER node tools/hub/open-worker.mjs close --task <task> --item "${p.item}" --hub "${p.hub}" --window ${p.window} --claude-name ${STUB_IMAGE}`,
  ];

  const open = async (task, place) => {
    stillOpen.add(task);
    const r = await p.cli(openArgv(task, p.stubPath, STUB_IMAGE));
    say(r.lines);
    const m = r.code === 0 ? OPENED.exec(r.lines[0]) : null;
    if (!m) stop(`${task}: ${r.lines[0]}`);
    remember(task);
    if (`${m[2]}${m[3]}` !== place) stop(`${task}: expected place ${place}, got ${m[2]}${m[3]}`);
    count.opened += 1;
  };
  const closeTask = (task) => p.cli(['close', '--task', task, '--item', p.item, ...shared]);
  const close = async (task) => {
    const r = await closeTask(task);
    say(r.lines);
    if (r.lines[0] !== `CLOSED ${task}`) stop(`${task}: ${r.lines[0]}`);
    count.closed += 1;
    stillOpen.delete(task);
  };

  // Failure path: close what is still open and print every answer, list, name each process still alive (by PID, apart from the
  // records), then repeat how to recover.
  const cleanUp = async () => {
    for (const task of stillOpen) {
      try { say((await closeTask(task)).lines); } catch (e) { p.log(`clean-up ${task}: ${e.message}`); }
    }
    try { say((await p.cli(['list', '--window', p.window, '--claude-name', STUB_IMAGE])).lines); } catch (e) { p.log(`list: ${e.message}`); }
    const left = new Map();
    for (const s of seen) {
      try { if (await p.alive({ pid: s.pid, start: s.start })) left.set(s.task, { ...left.get(s.task), [s.what]: s.pid }); } catch { /* unknown counts as not named */ }
    }
    for (const [task, w] of left) p.log(`LEFT ${task} shell=${w.shell ?? '-'} claude=${w.stub ?? '-'}`);
    say(recoverLines());
  };

  say(recoverLines());
  try {
    for (const [task, place] of [['p1', 'L0'], ['p2', 'R0'], ['p3', 'L1'], ['p4', 'R1']]) await open(task, place);
    await close('p3'); // the L1 pane: live panes never move, so the next one takes L1 again
    await open('p5', 'L1');
    for (const task of ['p1', 'p2', 'p4', 'p5']) await close(task);
    await open('p6', 'L0');
    await close('p6');

    // The forced failure: claude cannot start, the open reports it and the pane stays open at its error.
    stillOpen.add('p7');
    p.log('WAIT do not press Enter in pane p7 until the ACTION line');
    const failed = await p.cli(openArgv('p7', p.missingStub, NO_SUCH_IMAGE));
    say(failed.lines);
    if (failed.code !== 1 || failed.lines[0] !== 'ERROR p7: claude did not start') stop(`p7: expected ERROR p7: claude did not start, got ${failed.lines[0]}`);
    count.failed += 1;
    remember('p7');
    const first = await closeTask('p7');
    say(first.lines);
    if (!/^REFUSED p7: pane open, close it by hand$/.test(first.lines[0])) stop(`p7: the failed pane did not stay open (${first.lines[0]})`);
    p.log(`ACTION close the pane titled "${paneTitle('p7')}" by hand now (press Enter in it)`);
    for (let waited = 0; ; waited += p.pollMs) {
      const again = await closeTask('p7');
      if (/^(CLOSED|NOT LIVE) p7/.test(again.lines[0])) { say(again.lines); stillOpen.delete('p7'); break; }
      if (waited >= p.handWaitMs) stop(`p7: pane not closed by hand within ${Math.round(p.handWaitMs / 1000)} s (${again.lines[0]})`);
      await p.sleep(p.pollMs);
    }

    const listed = await p.cli(['list', '--window', p.window, '--claude-name', STUB_IMAGE]);
    say(listed.lines);
    if (listed.lines.at(-1) !== '0 live') stop(`records left: ${listed.lines.at(-1)}`);
    // Exactly the identities of what was opened: a shell and a stub for each of the six panes, the shell of the failed one.
    const want = [...['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].flatMap((t) => [[t, 'shell'], [t, 'stub']]), ['p7', 'shell']];
    for (const [task, what] of want) if (!seen.some((s) => s.task === task && s.what === what)) stop(`missing identity ${task}`);
    if (seen.length !== want.length) stop(`identity count ${seen.length}, expected ${want.length}`);
    for (const s of seen) if (await p.alive({ pid: s.pid, start: s.start })) stop(`${s.task}: ${s.what} process ${s.pid} still running`);
    return { ok: true, line: `LAYOUT OK opened=${count.opened} failed=${count.failed} closed=${count.closed} live=0` };
  } catch (e) {
    await cleanUp();
    return { ok: false, line: `LAYOUT FAIL ${e instanceof ProbeFail ? e.message : `unexpected error: ${e.message}`}` };
  }
}

async function main(argv) {
  let window;
  let item;
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--window') window = argv[i + 1];
    else if (argv[i] === '--item') item = argv[i + 1];
    else return { ok: false, line: `LAYOUT FAIL unknown argument ${JSON.stringify(argv[i])}` };
  }
  if (!String(window ?? '').startsWith(PROBE_WINDOW)) return { ok: false, line: `LAYOUT FAIL window must start with ${PROBE_WINDOW}` };

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-probe-'));
  const hubDir = path.join(base, 'hub');
  const brief = path.join(base, 'brief.md');
  fs.writeFileSync(brief, 'Layout probe stand-in brief.\n');
  const items = item ?? path.join(base, 'item');
  fs.mkdirSync(items, { recursive: true });
  const deps = { hubDir, accounts: async () => ({ ok: true }) }; // the accounts check is stubbed here by design
  const machine = withDefaults({});
  console.log(`PROBE FILES ${base}`);
  return runProbe({
    window, run: `probe-${Date.now()}`, item: items, brief,
    stubPath: fileURLToPath(new URL('./fixtures/stub-claude.mjs', import.meta.url)),
    missingStub: path.join(base, 'missing', 'stub-claude.mjs'),
    cwdFor: (task) => { const dir = path.join(base, 'work', task); fs.mkdirSync(dir, { recursive: true }); return dir; },
    hub: hubDir,
    cli: (argv2) => run(argv2, deps),
    records: () => readRecords(hubDir).map((e) => e.record).filter(Boolean),
    alive: async ({ pid, start }) => { const info = await machine.processInfo(pid); return Boolean(info) && String(info.start) === String(start); },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
    handWaitMs: 180_000, pollMs: 2_000,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const result = await main(process.argv.slice(2));
  console.log(result.line);
  process.exitCode = result.ok ? 0 : 1;
}
