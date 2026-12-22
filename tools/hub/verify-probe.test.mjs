import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyProbe, pidAlive } from './verify-probe.mjs';
import { run } from './open-worker.mjs';

// Nothing here starts a pane or claude: the item folder is a scratch folder with fixture files, and the machine (processes, records,
// the identity hashes) is replaced by injected functions.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-verify-probe-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let counter = 0;

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const WORKER_HASH = sha('worker.person@example.test');
const MAIN_HASH = sha('main.person@example.test');
const T0 = Date.parse('2026-12-18T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const PLACES = [['L', 0], ['R', 0], ['L', 1], ['R', 1]];
const BANNER_FILE = 'evidence/banner.md';
const REPORT = 'audits/probe-{n}-worker-report.md';
const OK_LINE = (id) => `PROBE OK run=${id} opened=4 concurrent=4 closed=4 live=0 reports=4 identity=worker denies=4`;

const line = (o) => `${JSON.stringify(o)}\n`;
const openEvent = (runId, n, t, pids = true) => ({ time: iso(t), run: runId, event: 'open', task: String(n), col: PLACES[n - 1][0], row: PLACES[n - 1][1], shellPid: pids ? 1000 + n : null, claudePid: pids ? 2000 + n : null });
const closeEvent = (runId, n, t) => ({ time: iso(t), run: runId, event: 'close', task: String(n), col: PLACES[n - 1][0], row: PLACES[n - 1][1], shellPid: 1000 + n, claudePid: 2000 + n });

// A complete good probe of run `id` starting at `start`, written under a fresh item folder. `o` removes or breaks one part.
function fixture(o = {}) {
  const id = o.id ?? 'probe1';
  const start = o.start ?? T0;
  const base = path.join(root, `c${++counter}`);
  const item = path.join(base, 'item');
  const ctx = { id, start, base, item, guardLog: path.join(base, 'guards.jsonl'), live: new Set(), left: [], t: 0 };
  fs.mkdirSync(path.join(item, 'hub', 'runs'), { recursive: true });
  fs.mkdirSync(path.join(item, 'audits'), { recursive: true });
  fs.mkdirSync(path.join(item, 'evidence'), { recursive: true });
  if (o.banner !== false) fs.writeFileSync(path.join(item, 'evidence', 'banner.md'), '# Probe banner\nThe owner confirmed:\nBANNER OK\n');
  fs.writeFileSync(path.join(item, 'hub', 'runs', `${id}.json`), JSON.stringify({ run: o.manifestRun ?? id, start: iso(start) }));

  let events = '';
  const opens = (o.opens ?? [1, 2, 3, 4]).map((n, i) => openEvent(id, n, start + 1000 * (i + 1), o.nullPidsOf !== n));
  const closes = (o.closes ?? [1, 2, 3, 4]).map((n, i) => closeEvent(id, n, start + 60_000 + 1000 * i));
  if (o.closeBeforeLastOpen) {
    events += opens.slice(0, 3).map(line).join('') + line(closes[0]) + line(opens[3]) + closes.slice(1).map(line).join('');
  } else {
    events += opens.map(line).join('') + closes.map(line).join('');
  }
  // events of another run and a damaged line never count
  events += line(openEvent('other', 1, start + 500)) + 'not json\n';
  for (const extra of o.extraEvents ?? []) events += line({ time: iso(start + 61_000), run: id, ...extra });
  fs.writeFileSync(path.join(item, 'hub', 'events.jsonl'), events);

  for (let n = 1; n <= 4; n += 1) {
    const report = path.join(item, 'audits', `probe-${n}-worker-report.md`);
    if (o.missingReport === n) continue;
    if (o.directoryReport === n) fs.mkdirSync(report); else fs.writeFileSync(report, 'report');
    const when = o.staleReport === n ? start - 5000 : o.reportAtStart === n ? start : start + 30_000;
    fs.utimesSync(report, new Date(when), new Date(when));
    if (o.missingIdentity === n) continue;
    const hash = o.mainIdentity === n ? MAIN_HASH : o.shortIdentity === n ? 'abc' : WORKER_HASH;
    fs.writeFileSync(path.join(item, 'hub', 'runs', `${id}-${n}.identity`), o.identityText?.(hash, n) ?? `${hash}\n`);
  }
  // the identity file of a missing report is still written, so one fault never hides behind another
  if (o.missingReport !== undefined && o.missingIdentity !== o.missingReport) {
    fs.writeFileSync(path.join(item, 'hub', 'runs', `${id}-${o.missingReport}.identity`), `${WORKER_HASH}\n`);
  }

  const denyTags = o.denyTags ?? [1, 2, 3, 4].map((n) => `${id}-${n}`);
  const guard = denyTags.map((tag, i) => line({ time: iso(start + 40_000 + i), session: 's', caller: 'main', guard: 'commit-guard', rule: 'worker-role', verdict: 'deny', pane: tag }));
  if (o.guardExtra) guard.push(...o.guardExtra.map((e) => line(e)));
  fs.writeFileSync(ctx.guardLog, guard.join(''));

  for (const pid of o.livePids ?? []) ctx.live.add(pid);
  ctx.left = o.leftRecords ?? [];
  ctx.deps = {
    guardLog: ctx.guardLog,
    alive: async (pid) => ctx.live.has(pid),
    records: () => ctx.left,
    hashes: async () => ({ worker: WORKER_HASH, main: MAIN_HASH }),
  };
  return ctx;
}
const CLI = (item, runArg) => ['verify-probe', '--item', item, '--run', runArg, '--banner', BANNER_FILE, '--report', REPORT];
const verify = (ctx, runArg = ctx.id) => verifyProbe({ item: ctx.item, run: runArg, banner: BANNER_FILE, report: REPORT, deps: ctx.deps });

test('1 a good probe prints the OK line and exits 0', async () => {
  const ctx = fixture();
  const r = await verify(ctx);
  assert.deepEqual(r, { code: 0, lines: [OK_LINE('probe1')] });
});

test('2 a missing BANNER OK line fails banner first, even with other faults', async () => {
  const noFile = fixture({ banner: false, livePids: [1001] });
  assert.deepEqual(await verify(noFile), { code: 2, lines: ['PROBE FAIL banner'] });
  const noLine = fixture();
  fs.writeFileSync(path.join(noLine.item, 'evidence', 'banner.md'), 'BANNER NOT OK yet\nbanner ok\n');
  assert.deepEqual(await verify(noLine), { code: 2, lines: ['PROBE FAIL banner'] });
});

test('3 opens that are not at L0 R0 L1 R1 once each fail opened', async () => {
  const three = fixture({ opens: [1, 2, 3], closes: [1, 2, 3] });
  assert.deepEqual(await verify(three), { code: 2, lines: ['PROBE FAIL opened'] });
  const same = fixture();
  const file = path.join(same.item, 'hub', 'events.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"col":"R","row":1/g, '"col":"L","row":0'));
  assert.deepEqual(await verify(same), { code: 2, lines: ['PROBE FAIL opened'] });
});

test('4 a close before the 4th open fails concurrent (3 concurrent)', async () => {
  const ctx = fixture({ closeBeforeLastOpen: true });
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL concurrent'] });
});

test('5 fewer than 4 closes fail closed', async () => {
  const ctx = fixture({ closes: [1, 2, 3] });
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL closed'] });
});

test('6 a live PID or a record left fails live', async () => {
  const pid = fixture({ livePids: [2003] });
  assert.deepEqual(await verify(pid), { code: 2, lines: ['PROBE FAIL live'] });
  const shell = fixture({ livePids: [1004] });
  assert.deepEqual(await verify(shell), { code: 2, lines: ['PROBE FAIL live'] });
  const record = fixture({ leftRecords: [{ task: '2' }] });
  assert.deepEqual(await verify(record), { code: 2, lines: ['PROBE FAIL live'] });
  const otherTask = fixture({ leftRecords: [{ task: 'unrelated' }] });
  assert.equal((await verify(otherTask)).code, 0, 'a record of a task outside the run does not count');
});

test('7 a stale or missing report fails reports', async () => {
  assert.deepEqual(await verify(fixture({ staleReport: 3 })), { code: 2, lines: ['PROBE FAIL reports'] });
  assert.deepEqual(await verify(fixture({ missingReport: 2 })), { code: 2, lines: ['PROBE FAIL reports'] });
});

test('8 a missing, main or malformed identity file fails identity', async () => {
  assert.deepEqual(await verify(fixture({ missingIdentity: 2 })), { code: 2, lines: ['PROBE FAIL identity'] });
  assert.deepEqual(await verify(fixture({ mainIdentity: 4 })), { code: 2, lines: ['PROBE FAIL identity'] });
  assert.deepEqual(await verify(fixture({ shortIdentity: 1 })), { code: 2, lines: ['PROBE FAIL identity'] });
});

test('9 an account check that fails or throws fails identity and prints no detail', async () => {
  const ctx = fixture();
  ctx.deps.hashes = async () => { throw new Error('worker.person@example.test leaked'); };
  const r = await verify(ctx);
  assert.deepEqual(r, { code: 2, lines: ['PROBE FAIL identity'] });
  ctx.deps.hashes = async () => null;
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL identity'] });
  ctx.deps.hashes = async () => ({ worker: WORKER_HASH, main: WORKER_HASH });
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL identity'] }, 'the two accounts must differ');
});

test('10 3 denies fail denies', async () => {
  const ctx = fixture({ denyTags: ['probe1-1', 'probe1-2', 'probe1-3'] });
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL denies'] });
});

test('11 only worker-role denies of this run tags at or after the run start count', async () => {
  const ctx = fixture({
    denyTags: ['probe1-1', 'probe1-2', 'probe1-3'],
    guardExtra: [
      { time: iso(T0 + 50_000), rule: 'worker-role', verdict: 'deny', pane: 'other-4' },
      { time: iso(T0 + 50_000), rule: 'worker-role', verdict: 'info', pane: 'probe1-4' },
      { time: iso(T0 + 50_000), rule: 'main-merge', verdict: 'deny', pane: 'probe1-4' },
      { time: iso(T0 - 1), rule: 'worker-role', verdict: 'deny', pane: 'probe1-4' },
      { time: iso(T0 + 50_000), rule: 'worker-role', verdict: 'deny' },
    ],
  });
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL denies'] });
  fs.appendFileSync(ctx.guardLog, `${JSON.stringify({ time: iso(T0 + 51_000), rule: 'worker-role', verdict: 'deny', pane: 'probe1-4' })}\nnot json\n`);
  assert.equal((await verify(ctx)).code, 0);
  assert.equal(fs.existsSync(path.join(root, 'no-such-log')), false);
  ctx.deps.guardLog = path.join(root, 'no-such-log');
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL denies'] });
});

test('12 checks run in the fixed order and report the first failure only', async () => {
  const ctx = fixture({ staleReport: 1, mainIdentity: 2, denyTags: [], livePids: [1001], closes: [1, 2, 3] });
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL closed'] });
  ctx.deps.alive = async () => false;
  fs.writeFileSync(path.join(ctx.item, 'hub', 'events.jsonl'), fs.readFileSync(path.join(ctx.item, 'hub', 'events.jsonl'), 'utf8') + line(closeEvent('probe1', 4, T0 + 70_000)));
  assert.deepEqual(await verify(ctx), { code: 2, lines: ['PROBE FAIL reports'] }, 'live passes, then reports fails before identity and denies');
});

test('13 latest picks the run with the newest start, and a bad or unknown run is an error', async () => {
  const ctx = fixture({ id: 'older', start: T0 });
  // a newer run in the same item folder
  const newer = 'newer';
  fs.writeFileSync(path.join(ctx.item, 'hub', 'runs', `${newer}.json`), JSON.stringify({ run: newer, start: iso(T0 + 3_600_000) }));
  fs.writeFileSync(path.join(ctx.item, 'hub', 'runs', 'broken.json'), '{nope');
  const r = await verify(ctx, 'latest');
  assert.equal(r.code, 2, 'the newer run has no events, so it fails opened');
  assert.deepEqual(r.lines, ['PROBE FAIL opened']);
  const explicit = await verify(ctx, 'older');
  assert.deepEqual(explicit, { code: 0, lines: [OK_LINE('older')] });
  fs.rmSync(path.join(ctx.item, 'hub', 'runs', `${newer}.json`));
  assert.deepEqual(await verify(ctx, 'latest'), { code: 0, lines: [OK_LINE('older')] });
  for (const bad of ['missing', '../x', 'a b']) {
    const e = await verify(ctx, bad);
    assert.equal(e.code, 1, bad);
    assert.match(e.lines[0], /^ERROR verify-probe: /);
  }
  const empty = fixture();
  fs.rmSync(path.join(empty.item, 'hub', 'runs'), { recursive: true });
  assert.equal((await verify(empty, 'latest')).code, 1);
});

test('14 the command line: verify-probe through run() with the same exit codes, and usage errors exit 1', async () => {
  const ctx = fixture();
  const ok = await run(CLI(ctx.item, 'latest'), { verifyProbe: ctx.deps });
  assert.deepEqual(ok, { code: 0, lines: [OK_LINE('probe1')] });
  const bad = fixture({ livePids: [1001] });
  assert.deepEqual(await run(CLI(bad.item, 'probe1'), { verifyProbe: bad.deps }), { code: 2, lines: ['PROBE FAIL live'] });
  for (const argv of [['verify-probe'], ['verify-probe', '--item', ctx.item], ['verify-probe', '--run', 'latest'], [...CLI(ctx.item, 'latest'), '--window', 'workers']]) {
    const r = await run(argv, { verifyProbe: ctx.deps });
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.lines[0], /^ERROR usage: /);
  }
});

test('15 no output ever holds an email or a hash', async () => {
  const outputs = [];
  outputs.push(await verify(fixture()));
  outputs.push(await verify(fixture({ mainIdentity: 1 })));
  const throwing = fixture();
  throwing.deps.hashes = async () => { throw new Error(`${WORKER_HASH} main.person@example.test`); };
  outputs.push(await verify(throwing));
  const text = JSON.stringify(outputs);
  for (const secret of [WORKER_HASH, MAIN_HASH, 'example.test']) assert.equal(text.includes(secret), false, secret);
});

test('16 the banner file and the report pattern are required flags with a safe shape; no item or task id is hard-coded', async () => {
  const ctx = fixture();
  const base = ['verify-probe', '--item', ctx.item, '--run', 'latest'];
  const cases = [
    [[...base, '--report', REPORT], /needs .*--banner/],
    [[...base, '--banner', BANNER_FILE], /needs .*--report/],
    [[...base, '--banner', BANNER_FILE, '--report', 'audits/report.md'], /--report must contain \{n\}/],
    [[...base, '--banner', BANNER_FILE, '--report', '../x/{n}.md'], /--report must be a path inside the item/],
    [[...base, '--banner', BANNER_FILE, '--report', 'C:/x/{n}.md'], /--report must be a path inside the item/],
  ];
  for (const [argv, re] of cases) {
    const r = await run(argv, { verifyProbe: ctx.deps });
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.lines[0], /^ERROR usage: /);
    assert.match(r.lines[0], re);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  // the words are built from parts so this file holds none of them
  const banned = new RegExp([['h', 'w', '1'], ['t', '5', '-probe'], ['probe-<n>', '-worker']].map((w) => w.join('')).join('|'), 'i');
  for (const file of ['verify-probe.mjs', 'README.md']) {
    assert.doesNotMatch(fs.readFileSync(path.join(here, file), 'utf8'), banned, file);
  }
});

test('17 live covers every task and PID of the run: a failed open that left a record, or a live PID of a fail event, fails live', async () => {
  const record = fixture({ extraEvents: [{ event: 'fail', task: 'extra', col: null, row: null, shellPid: null, claudePid: null }], leftRecords: [{ task: 'extra' }] });
  assert.deepEqual(await verify(record), { code: 2, lines: ['PROBE FAIL live'] });
  const clean = fixture({ extraEvents: [{ event: 'fail', task: 'extra', col: null, row: null, shellPid: null, claudePid: null }] });
  assert.equal((await verify(clean)).code, 0, 'a failed open with its record gone is fine');
  const pid = fixture({ extraEvents: [{ event: 'fail', task: 'extra', col: null, row: null, shellPid: 777, claudePid: null }], livePids: [777] });
  assert.deepEqual(await verify(pid), { code: 2, lines: ['PROBE FAIL live'] });
  const closeOnly = fixture({ extraEvents: [{ event: 'close', task: 'extra', col: null, row: null, shellPid: null, claudePid: null }], leftRecords: [{ task: 'EXTRA' }] });
  assert.deepEqual(await verify(closeOnly), { code: 2, lines: ['PROBE FAIL closed'] }, 'a fifth close is caught earlier by closed');
});

test('18 an open event without two positive integer PIDs fails live; only a missing process counts as gone', async () => {
  assert.deepEqual(await verify(fixture({ nullPidsOf: 2 })), { code: 2, lines: ['PROBE FAIL live'] });
  const text = fixture();
  const file = path.join(text.item, 'hub', 'events.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"claudePid":2001', '"claudePid":"2001"').replace('"shellPid":1002', '"shellPid":0'));
  assert.deepEqual(await verify(text), { code: 2, lines: ['PROBE FAIL live'] });
  const kill = (error) => () => { if (error) throw Object.assign(new Error('x'), { code: error }); };
  assert.equal(await pidAlive(5, kill('ESRCH')), false);
  assert.equal(await pidAlive(5, kill('EPERM')), true);
  assert.equal(await pidAlive(5, kill('EINVAL')), true, 'any other error fails closed');
  assert.equal(await pidAlive(5, kill(undefined)), true);
  assert.equal(await pidAlive(process.pid), true);
});

test('19 closed needs exactly one close per opened task and exactly 4 close events', async () => {
  assert.deepEqual(await verify(fixture({ closes: [1, 2, 3, 4, 4] })), { code: 2, lines: ['PROBE FAIL closed'] });
  assert.deepEqual(await verify(fixture({ closes: [1, 2, 3, 3] })), { code: 2, lines: ['PROBE FAIL closed'] });
  assert.deepEqual(await verify(fixture({ extraEvents: [{ event: 'close', task: 'extra', col: null, row: null, shellPid: null, claudePid: null }] })), { code: 2, lines: ['PROBE FAIL closed'] });
});

test('20 a manifest must name the run it is called: an explicit id must match both, latest skips a mismatched manifest', async () => {
  const bad = fixture({ manifestRun: 'other' });
  assert.deepEqual(await verify(bad), { code: 1, lines: ['ERROR verify-probe: run probe1 manifest does not match'] });
  const ctx = fixture({ id: 'real', start: T0 });
  fs.writeFileSync(path.join(ctx.item, 'hub', 'runs', 'decoy.json'), JSON.stringify({ run: 'real', start: iso(T0 + 7_200_000) }));
  fs.writeFileSync(path.join(ctx.item, 'hub', 'runs', 'nameless.json'), JSON.stringify({ start: iso(T0 + 7_200_000) }));
  assert.deepEqual(await verify(ctx, 'latest'), { code: 0, lines: [OK_LINE('real')] }, 'the decoy with a later start is not chosen');
  assert.deepEqual(await verify(ctx, 'decoy'), { code: 1, lines: ['ERROR verify-probe: run decoy manifest does not match'] });
});

test('21 a report counts only as a regular file modified strictly after the run start', async () => {
  assert.deepEqual(await verify(fixture({ reportAtStart: 2 })), { code: 2, lines: ['PROBE FAIL reports'] });
  assert.deepEqual(await verify(fixture({ directoryReport: 4 })), { code: 2, lines: ['PROBE FAIL reports'] });
});

test('22 the README no longer says verify-probe is not a command and says reports must be modified after the run start', () => {
  const readme = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /verify-probe`? is not a command/);
  assert.match(readme, /--banner <file> --report <pattern>/);
  assert.match(readme, /modified after the run start/);
  assert.match(readme, /lowercase SHA-256 hex of the trimmed, lowercased email/);
});

test('23 the identity value is trimmed and lowercased before the comparison', async () => {
  const ctx = fixture({ identityText: (hash) => `  ${hash.toUpperCase()}  \r\n` });
  assert.deepEqual(await verify(ctx), { code: 0, lines: [OK_LINE('probe1')] });
  const wrong = fixture({ identityText: () => `${WORKER_HASH}x\n` });
  assert.deepEqual(await verify(wrong), { code: 2, lines: ['PROBE FAIL identity'] });
});

test('24 a run id that is a prefix of another run id is verified on its own events, manifest and tags', async () => {
  const ctx = fixture({ id: 'r', start: T0 });
  // a second run whose id starts with the first id and whose panes are tagged like tasks of the first
  const other = 'r-1';
  fs.writeFileSync(path.join(ctx.item, 'hub', 'runs', `${other}.json`), JSON.stringify({ run: other, start: iso(T0 + 3_600_000) }));
  fs.appendFileSync(path.join(ctx.item, 'hub', 'events.jsonl'), [1, 2, 3, 4].map((n) => line(openEvent(other, n, T0 + 3_600_000 + n))).join(''));
  assert.deepEqual(await verify(ctx, 'r'), { code: 0, lines: [OK_LINE('r')] });
  assert.deepEqual(await verify(ctx, 'latest'), { code: 2, lines: ['PROBE FAIL closed'] }, 'latest is the newer run, which has no closes');
  // denies tagged for the longer run id do not count for the shorter one
  const wrongTags = fixture({ id: 'r', denyTags: ['r-1-1', 'r-1-2', 'r-1-3', 'r-1-4'] });
  assert.deepEqual(await verify(wrongTags), { code: 2, lines: ['PROBE FAIL denies'] });
});

// Adds a second complete run `id` to the item and the guard log of `ctx`: manifest, events, reports, identity files and denies.
function addRun(ctx, id, start) {
  fs.writeFileSync(path.join(ctx.item, 'hub', 'runs', `${id}.json`), JSON.stringify({ run: id, start: iso(start) }));
  const events = [1, 2, 3, 4].map((n, i) => line(openEvent(id, n, start + 1000 * (i + 1)))).join('') + [1, 2, 3, 4].map((n, i) => line(closeEvent(id, n, start + 60_000 + i))).join('');
  fs.appendFileSync(path.join(ctx.item, 'hub', 'events.jsonl'), events);
  for (let n = 1; n <= 4; n += 1) fs.writeFileSync(path.join(ctx.item, 'hub', 'runs', `${id}-${n}.identity`), `${WORKER_HASH}\n`);
  const denies = [1, 2, 3, 4].map((n, i) => line({ time: iso(start + 40_000 + i), rule: 'worker-role', verdict: 'deny', pane: `${id}-${n}` })).join('');
  fs.appendFileSync(ctx.guardLog, denies);
}

test('25 runs a and a-1 in the same records and logs are each verified on their own panes, identity files and denies', async () => {
  const ctx = fixture({ id: 'a', start: T0 });
  addRun(ctx, 'a-1', T0 - 3_600_000);
  assert.deepEqual(await verify(ctx, 'a'), { code: 0, lines: [OK_LINE('a')] });
  assert.deepEqual(await verify(ctx, 'a-1'), { code: 0, lines: [OK_LINE('a-1')] });
  // the denies of a-1 (tags a-1-1 .. a-1-4) never stand in for the denies of a, and the other way round
  const onlyLonger = fixture({ id: 'a', start: T0, denyTags: [] });
  addRun(onlyLonger, 'a-1', T0 - 3_600_000);
  assert.deepEqual(await verify(onlyLonger, 'a'), { code: 2, lines: ['PROBE FAIL denies'] });
  assert.deepEqual(await verify(onlyLonger, 'a-1'), { code: 0, lines: [OK_LINE('a-1')] });
  const onlyShorter = fixture({ id: 'a', start: T0 });
  addRun(onlyShorter, 'a-1', T0 - 3_600_000);
  const log = fs.readFileSync(onlyShorter.guardLog, 'utf8').split('\n').filter((l) => !l.includes('"pane":"a-1-')).join('\n');
  fs.writeFileSync(onlyShorter.guardLog, log);
  assert.deepEqual(await verify(onlyShorter, 'a'), { code: 0, lines: [OK_LINE('a')] });
  assert.deepEqual(await verify(onlyShorter, 'a-1'), { code: 2, lines: ['PROBE FAIL denies'] });
});

test('26 a task id with a dash cannot borrow the tag, identity file or deny of another run', async () => {
  // run a with a task `1-1` would share the tag a-1-1 and the identity file a-1-1.identity with task 1 of run a-1; the denies of
  // run a-1 fall after the start of run a, so only the shared name is in question
  const ctx = fixture({ id: 'a', start: T0 });
  addRun(ctx, 'a-1', T0 + 5_000);
  renameTask(ctx, 'a', '1', '1-1');
  writeReport(ctx, '1-1');
  assert.deepEqual(await verify(ctx, 'a'), { code: 2, lines: ['PROBE FAIL opened'] });
  assert.deepEqual(await verify(ctx, 'a-1'), { code: 2, lines: ['PROBE FAIL opened'] });
});

// Rewrites the open and close events of `runId` so its task `from` becomes `to`.
function renameTask(ctx, runId, from, to) {
  const file = path.join(ctx.item, 'hub', 'events.jsonl');
  const text = fs.readFileSync(file, 'utf8').split('\n').map((l) => (l.includes(`"run":"${runId}"`) ? l.replace(`"task":"${from}"`, `"task":"${to}"`) : l)).join('\n');
  fs.writeFileSync(file, text);
}

// A report of task `task`, modified after the start of a run that starts at T0.
function writeReport(ctx, task) {
  const report = path.join(ctx.item, 'audits', `probe-${task}-worker-report.md`);
  fs.writeFileSync(report, 'report');
  fs.utimesSync(report, new Date(T0 + 30_000), new Date(T0 + 30_000));
}

test('27 a dashed task of run a cannot pass on the identity file and deny that a later run a-1 wrote', async () => {
  const ctx = fixture({ id: 'a', start: T0, denyTags: ['a-2', 'a-3', 'a-4'] });
  addRun(ctx, 'a-1', T0 + 5_000);
  renameTask(ctx, 'a', '1', '1-1');
  fs.rmSync(path.join(ctx.item, 'hub', 'runs', 'a-1.identity'));
  writeReport(ctx, '1-1');
  assert.deepEqual(await verify(ctx, 'a'), { code: 2, lines: ['PROBE FAIL opened'] });
});

test('28 run a-1 cannot pass on the identity file and deny that a dashed task of another run a wrote', async () => {
  const ctx = fixture({ id: 'a-1', start: T0, denyTags: ['a-1-2', 'a-1-3', 'a-1-4'] });
  fs.rmSync(path.join(ctx.item, 'hub', 'runs', 'a-1-1.identity'));
  addRun(ctx, 'a', T0 + 5_000);
  renameTask(ctx, 'a', '1', '1-1');
  fs.writeFileSync(path.join(ctx.item, 'hub', 'runs', 'a-1-1.identity'), `${WORKER_HASH}\n`);
  fs.appendFileSync(ctx.guardLog, line({ time: iso(T0 + 45_000), rule: 'worker-role', verdict: 'deny', pane: 'a-1-1' }));
  assert.deepEqual(await verify(ctx, 'a-1'), { code: 2, lines: ['PROBE FAIL opened'] });
});

test('29 runs a and a-1 each read their own identity files: a missing or wrong one fails that run and no other', async () => {
  const damages = [(file) => fs.rmSync(file), (file) => fs.writeFileSync(file, `${MAIN_HASH}\n`)];
  for (const [damaged, intact] of [['a', 'a-1'], ['a-1', 'a']]) {
    for (const damage of damages) {
      const ctx = fixture({ id: 'a', start: T0 });
      addRun(ctx, 'a-1', T0 + 5_000);
      damage(path.join(ctx.item, 'hub', 'runs', `${damaged}-2.identity`));
      assert.deepEqual(await verify(ctx, damaged), { code: 2, lines: ['PROBE FAIL identity'] }, damaged);
      assert.deepEqual(await verify(ctx, intact), { code: 0, lines: [OK_LINE(intact)] }, intact);
    }
  }
});
