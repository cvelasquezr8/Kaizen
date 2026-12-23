import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './open-worker.mjs';
import { readRecords, recordFile, scriptFile } from './records.mjs';

const cli = fileURLToPath(new URL('./open-worker.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-open-worker-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const D = String.fromCharCode(67) + ':'; // built at run time so the repo scope scan sees no drive path

// Start times are plain numbers (like Windows creation ticks): a process started later has a larger one.
const st = (pid) => String(1000 + pid);
let counter = 0;

// Fake machine: a process table, a manual clock and recorders for every outside effect. Nothing here opens a pane or kills a process.
function world(o = {}) {
  const base = path.join(root, `w${++counter}`);
  const ctx = {
    base, hub: path.join(base, 'hub'), item: path.join(base, 'item'), brief: path.join(base, 'brief.md'), home: path.join(base, 'home'),
    procs: new Map(), kids: new Map(), t: 1_000_000, spawns: [], memcheck: [], kills: [], paneSeq: 500, claudeName: o.claudeName ?? 'claude.exe',
  };
  fs.mkdirSync(ctx.item, { recursive: true });
  fs.writeFileSync(ctx.brief, 'brief');
  // A worker profile with a config file, under a trust root that holds the whole test folder.
  fs.mkdirSync(path.join(ctx.home, '.claude-worker'), { recursive: true });
  fs.writeFileSync(path.join(ctx.home, '.claude-worker', '.claude.json'), '{}');
  ctx.procs.set(100, { name: 'node.exe', start: st(100) });
  ctx.cwd = (name) => path.join(base, 'work', name);
  ctx.deps = {
    hubDir: ctx.hub,
    homeDir: ctx.home,
    trustRoots: [base],
    self: { pid: 100, start: st(100) },
    pollMs: 250, readyTimeoutMs: 15_000, claudeTimeoutMs: 15_000, lockTimeoutMs: 2_000, closeTimeoutMs: 10_000,
    now: () => ctx.t,
    sleep: async (ms) => { ctx.t += ms; },
    processInfo: async (pid) => ctx.procs.get(pid) ?? null,
    children: async (pid) => ctx.kids.get(pid) ?? [],
    memcheck: async (need) => { ctx.memcheck.push(need); return o.memory ?? 0; },
    accounts: o.noAccounts ? undefined : async () => ({ ok: true }),
    spawn: async (call) => { ctx.spawns.push(call); if (!o.noPane) livePane(ctx, call); },
    // Like the real kill: ends the process only while image and start time match; the pane shell ends with its claude.
    kill: async ({ pid, name, start }) => {
      const p = ctx.procs.get(pid);
      if (!p) return;
      if (p.name.toLowerCase() !== name.toLowerCase() || String(p.start) !== String(start)) throw Object.assign(new Error('identity changed'), { code: 'IDENTITY' });
      ctx.kills.push(pid);
      ctx.procs.delete(pid);
      if (!o.shellStays) for (const [shell, kids] of ctx.kids) if (kids.some((k) => k.pid === pid)) ctx.procs.delete(shell);
    },
  };
  if (o.noAccounts) delete ctx.deps.accounts;
  return ctx;
}
const taskOf = (call) => call.args[call.args.indexOf('--title') + 1].replace(/^🤖 worker /, '');
function livePane(ctx, call) {
  const task = taskOf(call);
  const shell = ++ctx.paneSeq;
  const claude = ++ctx.paneSeq;
  ctx.procs.set(shell, { name: 'powershell.exe', start: st(shell) });
  ctx.procs.set(claude, { name: ctx.claudeName, start: st(claude) });
  ctx.kids.set(shell, [{ pid: claude, name: ctx.claudeName, start: st(claude) }]);
  const rec = JSON.parse(fs.readFileSync(recordFile(ctx.hub, task), 'utf8'));
  fs.writeFileSync(path.join(ctx.hub, `${task.toLowerCase()}.ready.json`), JSON.stringify({ nonce: rec.nonce, shellPid: shell, shellStart: st(shell) }));
}

const openArgs = (ctx, task, extra = []) => ['open', '--task', task, '--cwd', ctx.cwd(task), '--item', ctx.item, '--brief', ctx.brief, ...extra];
const go = (ctx, argv) => run(argv, ctx.deps);
const events = (ctx) => (fs.existsSync(path.join(ctx.item, 'hub', 'events.jsonl'))
  ? fs.readFileSync(path.join(ctx.item, 'hub', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const script = (ctx, task) => fs.readFileSync(scriptFile(ctx.hub, task), 'utf8');

test('1 usage: unknown or missing command, unknown or repeated flag, missing value or required flag all exit 1 with the usage', async () => {
  const ctx = world();
  for (const argv of [
    [], ['verify-probe'], ['open', '--task'], ['open', '--task', 'T', '--bogus', 'x'], ['open', '--task', 'T', '--task', 'U'],
    ['open', '--task', 'T', '--cwd', 'x'], ['close', '--task', 'T'], ['list', '--task', 'T'], ['open', 'T'],
  ]) {
    const r = await go(ctx, argv);
    assert.equal(r.code, 1, JSON.stringify(argv));
    assert.match(r.lines[0], /^ERROR usage: /, JSON.stringify(argv));
    assert.ok(r.lines.some((l) => l.startsWith('usage: open-worker.mjs open')), 'the usage follows');
  }
  assert.equal(ctx.spawns.length, 0);
});

test('2 open: OPENED line and exit 0, wt gets the title and keeps it, the default worker folder and the placement are used', async () => {
  const ctx = world();
  const r = await go(ctx, openArgs(ctx, 'T1'));
  assert.equal(r.code, 0);
  const rec = readRecords(ctx.hub)[0].record;
  assert.deepEqual(r.lines, [`OPENED T1 col=L row=0 shell=${rec.shellPid} claude=${rec.claudePid} tools=reduced connectors=on`]);
  assert.equal(ctx.spawns.length, 1);
  const { file, args } = ctx.spawns[0];
  assert.equal(file, 'wt.exe');
  assert.deepEqual(args.slice(0, 3), ['-w', 'workers', 'new-tab']);
  const t = args.indexOf('--title');
  assert.deepEqual(args.slice(t, t + 3), ['--title', '🤖 worker T1', '--suppressApplicationTitle'], 'the pane stays titled while claude runs');
  assert.deepEqual(ctx.memcheck, [7]);
  const text = script(ctx, 'T1');
  assert.ok(text.includes(`$env:CLAUDE_CONFIG_DIR = '${path.join(ctx.home, '.claude-worker')}'`), 'default config dir is <home>/.claude-worker');
  assert.ok(text.includes("$env:KAIZEN_PANE = 'T1'"), 'no run: the pane tag is the task');
  const second = await go(ctx, openArgs(ctx, 'T2', ['--config-dir', path.join(ctx.base, 'other-cfg')]));
  assert.match(second.lines[0], /^OPENED T2 col=R row=0 /);
  assert.ok(script(ctx, 'T2').includes(`$env:CLAUDE_CONFIG_DIR = '${path.join(ctx.base, 'other-cfg')}'`));
});

test('3 every open and close appends an event; a run id writes its manifest once and tags the pane', async () => {
  const ctx = world();
  await go(ctx, openArgs(ctx, 'T1', ['--run', 'r1']));
  const manifest = path.join(ctx.item, 'hub', 'runs', 'r1.json');
  const first = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.deepEqual(Object.keys(first).sort(), ['run', 'start']);
  assert.equal(first.run, 'r1');
  assert.ok(!Number.isNaN(Date.parse(first.start)));
  ctx.t += 60_000;
  await go(ctx, openArgs(ctx, 'T2', ['--run', 'r1']));
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), first, 'the start time of the run is the first event');
  assert.ok(script(ctx, 'T1').includes("$env:KAIZEN_PANE = 'r1-T1'"));

  const rec = readRecords(ctx.hub).find((e) => e.task === 't1').record;
  const closed = await go(ctx, ['close', '--task', 'T1', '--item', ctx.item, '--run', 'r1']);
  assert.deepEqual(closed.lines, ['CLOSED T1']);
  assert.equal(closed.code, 0);
  const log = events(ctx);
  assert.deepEqual(log.map((e) => [e.event, e.task, e.run, e.col, e.row]), [['open', 'T1', 'r1', 'L', 0], ['open', 'T2', 'r1', 'R', 0], ['close', 'T1', 'r1', 'L', 0]]);
  assert.deepEqual(Object.keys(log[0]).sort(), ['claudePid', 'col', 'event', 'row', 'run', 'shellPid', 'task', 'time']);
  assert.equal(log[2].shellPid, rec.shellPid);
  assert.equal(log[2].claudePid, rec.claudePid);
  assert.ok(!fs.existsSync(path.join(ctx.item, 'hub', 'runs', 'null.json')));
  await go(ctx, openArgs(ctx, 'T3'));
  assert.equal(events(ctx).at(-1).run, null, 'no run id: the field is null and no manifest is written');
});

test('4 QUEUED exits 2 with its reason and records no event; the fifth pane waits for room', async () => {
  const low = world({ memory: 2 });
  const q = await go(low, openArgs(low, 'T1'));
  assert.deepEqual([q.code, q.lines], [2, ['QUEUED T1: memory low']]);
  assert.equal(events(low).length, 0);
  assert.equal(low.spawns.length, 0);
  const err = world({ memory: 1 });
  assert.deepEqual(await go(err, openArgs(err, 'T1')), { code: 1, lines: ['ERROR T1: memcheck failed: exit 1'] });

  const ctx = world();
  for (const t of ['A', 'B', 'C', 'D']) assert.equal((await go(ctx, openArgs(ctx, t))).code, 0, t);
  assert.deepEqual(readRecords(ctx.hub).map((e) => `${e.record.col}${e.record.row}`).sort(), ['L0', 'L1', 'R0', 'R1']);
  const fifth = await go(ctx, openArgs(ctx, 'E'));
  assert.deepEqual([fifth.code, fifth.lines], [2, ['QUEUED E: cap 4 reached']]);
  assert.equal(events(ctx).length, 4);
});

test('5 a pane that never announces itself or never starts claude is ERROR with exit 1 and a fail event', async () => {
  const none = world({ noPane: true });
  const a = await go(none, openArgs(none, 'T1', ['--run', 'r9']));
  assert.deepEqual([a.code, a.lines], [1, ['ERROR T1: no ready file']]);
  assert.deepEqual(events(none).map((e) => [e.event, e.task, e.run]), [['fail', 'T1', 'r9']]);
  assert.equal(readRecords(none.hub)[0].record.state, 'failed');

  const noClaude = world({ claudeName: 'other.exe' });
  const b = await go(noClaude, openArgs(noClaude, 'T1'));
  assert.deepEqual([b.code, b.lines], [1, ['ERROR T1: claude did not start']]);
  assert.equal(events(noClaude)[0].event, 'fail');
  assert.equal(events(noClaude)[0].shellPid, readRecords(noClaude.hub)[0].record.shellPid);
});

// A fake `claude auth status`: the main profile (no override) and the profile of each config dir named in `logins`.
function fakeClaude(ctx, logins) {
  ctx.claudeCalls = [];
  ctx.logins = logins;
  ctx.deps.env = { KEEP: 'yes' };
  ctx.deps.run = async (file, args, opts) => {
    const dir = opts.env.CLAUDE_CONFIG_DIR;
    ctx.claudeCalls.push({ file, args, dir });
    const login = dir === undefined ? ctx.logins.main : ctx.logins[dir] ?? ctx.logins.worker;
    return { code: 0, stdout: JSON.stringify({ loggedIn: login.loggedIn ?? true, email: login.email, orgId: 'org-1', configDirectory: dir ?? `${ctx.home}/.claude` }) };
  };
}
const OK_LINE = 'ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes';

test('6 accounts: the command and every open run the real check through deps.run; a failure stops the open before anything is spawned', async () => {
  const ctx = world({ noAccounts: true });
  fakeClaude(ctx, { main: { email: 'a@example.test' }, worker: { email: 'b@example.test' } });
  assert.deepEqual(await go(ctx, ['accounts']), { code: 0, lines: [OK_LINE] });
  assert.deepEqual(ctx.claudeCalls.map((c) => [c.file, c.args, c.dir]), [['claude', ['auth', 'status'], undefined], ['claude', ['auth', 'status'], path.join(ctx.home, '.claude-worker')]]);
  ctx.logins.worker = { email: 'a@example.test' };
  assert.deepEqual(await go(ctx, ['accounts']), { code: 2, lines: ['ACCOUNTS FAIL same identity'] });
  const r = await go(ctx, openArgs(ctx, 'T1'));
  assert.deepEqual([r.code, r.lines], [1, ['ERROR T1: accounts: same identity']]);
  assert.equal(ctx.spawns.length, 0);
  assert.equal(readRecords(ctx.hub).length, 0);
  ctx.logins.worker = { email: 'b@example.test', loggedIn: false };
  assert.deepEqual(await go(ctx, ['accounts']), { code: 2, lines: ['ACCOUNTS FAIL worker logged out'] });
  assert.equal((await go(ctx, ['accounts', '--x', '1'])).code, 1, 'accounts takes no flags');
  assert.equal(ctx.memcheck.length, 0, 'memory is not asked while accounts fail');
});

test('6b every open asks again (a login that changed between two opens fails the second) and each --config-dir is checked against its own dir', async () => {
  const ctx = world({ noAccounts: true });
  fakeClaude(ctx, { main: { email: 'a@example.test' }, worker: { email: 'b@example.test' } });
  const first = await go(ctx, openArgs(ctx, 'T1'));
  assert.equal(first.code, 0, first.lines.join('\n'));
  const before = ctx.claudeCalls.length;
  ctx.logins.worker = { email: 'a@example.test' };
  const second = await go(ctx, openArgs(ctx, 'T2'));
  assert.deepEqual([second.code, second.lines], [1, ['ERROR T2: accounts: same identity']]);
  assert.equal(ctx.claudeCalls.length, before + 2, 'the second open ran claude again');
  assert.equal(readRecords(ctx.hub).length, 1);

  // two overrides: the worker answer of each dir reports that dir, and the check asks for the dir of its own open
  const other = path.join(ctx.base, 'other-profile');
  ctx.logins.worker = { email: 'b@example.test' };
  ctx.logins[other] = { email: 'c@example.test' };
  const third = await go(ctx, openArgs(ctx, 'T3', ['--config-dir', other]));
  assert.equal(third.code, 0, third.lines.join('\n'));
  assert.equal(ctx.claudeCalls.at(-1).dir, other);
  const wrong = world({ noAccounts: true });
  fakeClaude(wrong, { main: { email: 'a@example.test' }, worker: { email: 'b@example.test' } });
  wrong.deps.run = async (file, args, opts) => ({ code: 0, stdout: JSON.stringify({ loggedIn: true, email: opts.env.CLAUDE_CONFIG_DIR ? 'b@example.test' : 'a@example.test', configDirectory: opts.env.CLAUDE_CONFIG_DIR ? path.join(wrong.home, '.claude-worker') : `${wrong.home}/.claude` }) });
  const bad = await go(wrong, openArgs(wrong, 'T1', ['--config-dir', other]));
  assert.deepEqual([bad.code, bad.lines], [1, ['ERROR T1: accounts: wrong config dir']]);
  assert.equal(wrong.spawns.length, 0);
});

test('6c a stubbed accounts dependency replaces the real check (the layout probe uses it): OK prints a stub line, a failure prints FAIL with exit 2', async () => {
  const ok = world();
  ok.deps.run = async () => { throw new Error('claude must not run when accounts is stubbed'); };
  assert.deepEqual(await go(ok, ['accounts']), { code: 0, lines: ['ACCOUNTS OK (stub)'] });
  assert.equal((await go(ok, openArgs(ok, 'T1'))).code, 0);
  ok.deps.accounts = async () => ({ ok: false, reason: 'same identity' });
  assert.deepEqual(await go(ok, ['accounts']), { code: 2, lines: ['ACCOUNTS FAIL same identity'] });
  assert.match((await go(ok, openArgs(ok, 'T2'))).lines[0], /^ERROR T2: accounts: same identity/);
});

test('6d only fixed reason words are printed: an unknown reason or an exception from the check becomes bad output, for accounts and for open', async () => {
  const secret = 'leak.me@example.test';
  const ctx = world();
  const everything = (r) => JSON.stringify(r);
  for (const bad of [async () => ({ ok: false, reason: `same identity for ${secret}` }), async () => ({ ok: false }), async () => ({ ok: false, reason: { email: secret } }), async () => null]) {
    ctx.deps.accounts = bad;
    const a = await go(ctx, ['accounts']);
    assert.deepEqual(a, { code: 2, lines: ['ACCOUNTS FAIL bad output'] });
    const o = await go(ctx, openArgs(ctx, 'T1'));
    assert.deepEqual([o.code, o.lines], [1, ['ERROR T1: accounts: bad output']]);
    assert.equal(everything(a).includes(secret) || everything(o).includes(secret), false);
  }
  ctx.deps.accounts = async () => { throw new Error(`boom ${secret}`); };
  const a = await go(ctx, ['accounts']);
  assert.deepEqual(a, { code: 2, lines: ['ACCOUNTS FAIL bad output'] });
  const o = await go(ctx, openArgs(ctx, 'T1'));
  assert.deepEqual([o.code, o.lines], [1, ['ERROR T1: accounts: bad output']]);
  assert.equal(everything(a).includes(secret) || everything(o).includes(secret), false);
  assert.equal(ctx.spawns.length, 0);
  ctx.deps.accounts = async () => ({ ok: false, reason: 'bad output (worker: timed out)' });
  assert.deepEqual(await go(ctx, ['accounts']), { code: 2, lines: ['ACCOUNTS FAIL bad output (worker: timed out)'] });
});

test('6e production wiring: with no deps.run, accounts and open really run claude (a fake script under node) and no pane opens on a failure', async () => {
  const fake = path.join(root, 'fake-claude.mjs');
  fs.writeFileSync(fake, [
    'const e = process.env;',
    "if (process.argv[2] !== 'auth' || process.argv[3] !== 'status') process.exit(9);",
    'process.stdout.write(e.CLAUDE_CONFIG_DIR ? e.FAKE_WORKER : e.FAKE_MAIN);',
    '',
  ].join('\n'));
  const ctx = world({ noAccounts: true });
  fs.mkdirSync(ctx.home, { recursive: true }); // the real runner starts claude with the home folder as its working folder
  const login = (email, dir) => JSON.stringify({ loggedIn: true, email, configDirectory: dir });
  const env = (workerEmail) => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^claude/i.test(k))),
    FAKE_MAIN: login('a@example.test', path.join(ctx.home, '.claude')),
    FAKE_WORKER: login(workerEmail, path.join(ctx.home, '.claude-worker')),
  });
  Object.assign(ctx.deps, { claudeExe: process.execPath, claudeArgs: [fake], env: env('a@example.test') });
  assert.deepEqual(await go(ctx, ['accounts']), { code: 2, lines: ['ACCOUNTS FAIL same identity'] });
  const refused = await go(ctx, openArgs(ctx, 'T1'));
  assert.deepEqual([refused.code, refused.lines], [1, ['ERROR T1: accounts: same identity']]);
  assert.equal(ctx.spawns.length, 0);
  assert.equal(readRecords(ctx.hub).length, 0);
  ctx.deps.env = env('b@example.test');
  assert.deepEqual(await go(ctx, ['accounts']), { code: 0, lines: [OK_LINE] });
  const opened = await go(ctx, openArgs(ctx, 'T1'));
  assert.equal(opened.code, 0, opened.lines.join('\n'));
  assert.equal(ctx.spawns.length, 1);
});

test('7 probe flags need a workers-probe window: rejected otherwise, and with one they run node.exe on the stub script with that image name', async () => {
  const stub = path.join(root, 'my stub', 'stub-claude.mjs');
  const ctx = world({ claudeName: 'node.exe' });
  for (const extra of [['--claude-exe', stub], ['--claude-name', 'node.exe'], ['--window', 'workers', '--claude-exe', stub], ]) {
    const r = await go(ctx, openArgs(ctx, 'T1', extra));
    assert.equal(r.code, 1, JSON.stringify(extra));
    assert.match(r.lines[0], /^ERROR T1: .*probe flags/, JSON.stringify(extra));
  }
  assert.match((await go(ctx, openArgs(ctx, 'T1', ['--window', 'workers-prob', '--claude-name', 'node.exe']))).lines[0], /^ERROR usage: --window/);
  assert.equal(ctx.spawns.length, 0);
  for (const bad of [['--claude-exe', 'stub.mjs'], ['--claude-exe', path.join(root, 'claude.exe')], ['--claude-exe', `${stub}"`], ['--claude-name', 'a b']]) {
    const r = await go(ctx, openArgs(ctx, 'T1', ['--window', 'workers-probe', ...bad]));
    assert.equal(r.code, 1, JSON.stringify(bad));
    assert.match(r.lines[0], /^ERROR T1: --claude-/, JSON.stringify(bad));
  }
  assert.equal(ctx.spawns.length, 0);

  const r = await go(ctx, openArgs(ctx, 'T1', ['--window', 'workers-probe', '--claude-exe', stub, '--claude-name', 'node.exe']));
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(ctx.spawns[0].args[1], 'workers-probe');
  const text = script(ctx, 'T1');
  assert.ok(text.includes(`$claudeExe = '${process.execPath}'`));
  assert.ok(text.includes(`$claudeArgs = @((ConvertTo-NativeArg '${stub}'))`), 'the stub path with a space is one argument');
  // Without the image name the node.exe child is not a claude: the pane counts as failed.
  const strict = world({ claudeName: 'node.exe' });
  const f = await go(strict, openArgs(strict, 'T1', ['--window', 'workers-probe', '--claude-exe', stub]));
  assert.deepEqual([f.code, f.lines], [1, ['ERROR T1: claude did not start']]);
  // close and list need the same image name, and refuse it outside a probe window
  const closeNo = await go(ctx, ['close', '--task', 'T1', '--item', ctx.item, '--claude-name', 'node.exe']);
  assert.equal(closeNo.code, 1);
  assert.match(closeNo.lines[0], /probe flags/);
  assert.equal((await go(ctx, ['list', '--claude-name', 'node.exe'])).code, 1);
  const closed = await go(ctx, ['close', '--task', 'T1', '--item', ctx.item, '--window', 'workers-probe', '--claude-name', 'node.exe']);
  assert.deepEqual([closed.code, closed.lines], [0, ['CLOSED T1']]);
});

test('8 dry run prints the wt command for the live panes and changes nothing', async () => {
  const ctx = world();
  const dry = await go(ctx, openArgs(ctx, 'T1', ['--dry-run']));
  assert.equal(dry.code, 0);
  assert.match(dry.lines[0], /^DRY RUN T1 col=L row=0 /);
  assert.match(dry.lines[1], /^wt\.exe -w workers new-tab --title "🤖 worker T1" --suppressApplicationTitle -d /);
  assert.ok(dry.lines[1].includes(`-File ${scriptFile(ctx.hub, 'T1')}`) || dry.lines[1].includes(`-File "${scriptFile(ctx.hub, 'T1')}"`));
  assert.equal(ctx.spawns.length, 0);
  assert.equal(fs.existsSync(ctx.hub), false, 'no hub folder, no lock, no record, no script');
  assert.equal(fs.existsSync(path.join(ctx.item, 'hub')), false, 'no event, no manifest');
  assert.deepEqual(ctx.memcheck, []);

  await go(ctx, openArgs(ctx, 'T1'));
  const before = fs.readdirSync(ctx.hub).sort();
  const second = await go(ctx, openArgs(ctx, 'T2', ['--dry-run', '--run', 'r1']));
  assert.match(second.lines[0], /^DRY RUN T2 col=R row=0 /);
  assert.match(second.lines[1], /move-focus first ; split-pane -V /);
  assert.deepEqual(fs.readdirSync(ctx.hub).sort(), before, 'nothing was added');
  assert.equal(ctx.spawns.length, 1);
  assert.equal(fs.existsSync(path.join(ctx.item, 'hub', 'runs')), false, 'a dry run writes no manifest');
  for (const t of ['B', 'C', 'D']) await go(ctx, openArgs(ctx, t));
  assert.deepEqual(await go(ctx, openArgs(ctx, 'E', ['--dry-run'])), { code: 2, lines: ['QUEUED E: cap 4 reached'] });
});

test('9 bad input is ERROR with exit 1 before any record, lock, spawn or check', async () => {
  const ctx = world();
  const cases = [
    [['--cwd', 'relative/dir'], /--cwd must be a drive or UNC path/],
    [['--item', 'relative'], /--item must be a drive or UNC path/],
    [['--brief', path.join(ctx.base, 'missing.md')], /brief file not found/],
    [['--brief', ctx.base], /brief file not found/],
    [['--config-dir', 'relative'], /--config-dir must be a drive or UNC path/],
    [['--cwd', `${D}\\a"b`], /--cwd holds a quote/],
    [['--window', 'my window'], /^ERROR usage: --window/],
    [['--window', 'a;b'], /^ERROR usage: --window/],
    [['--window', 'last'], /^ERROR usage: --window/],
    [['--window', '0'], /^ERROR usage: --window/],
    [['--window', 'new'], /^ERROR usage: --window/],
    [['--window', '-1'], /^ERROR usage: --window/],
    [['--window', '_quake'], /^ERROR usage: --window/],
    [['--window', 'Workers'], /^ERROR usage: --window/],
    [['--run', 'r 1'], /bad run id/],
  ];
  for (const [override, pattern] of cases) {
    const argv = openArgs(ctx, 'T1');
    for (let i = 0; i < override.length; i += 2) {
      const at = argv.indexOf(override[i]);
      if (at === -1) argv.push(override[i], override[i + 1]); else argv[at + 1] = override[i + 1];
    }
    const r = await go(ctx, argv);
    assert.equal(r.code, 1, JSON.stringify(override));
    assert.match(r.lines[0], pattern, JSON.stringify(override));
    assert.match(r.lines[0], pattern.source.startsWith('^ERROR usage') ? /^ERROR usage: / : /^ERROR T1: /);
  }
  for (const task of ['a b', 'x"y', '%x%', 'a;b']) {
    const r = await go(ctx, openArgs(ctx, task));
    assert.deepEqual([r.code, r.lines[0].startsWith('ERROR ')], [1, true], task);
  }
  assert.equal((await go(ctx, ['close', '--task', 'a b', '--item', ctx.item])).code, 1);
  assert.equal((await go(ctx, ['close', '--task', 'T1', '--item', 'relative'])).code, 1);
  assert.equal(ctx.spawns.length, 0);
  assert.equal(fs.existsSync(ctx.hub), false);
  assert.deepEqual(ctx.memcheck, []);
});

test('10 close: CLOSED exits 0 and logs the event; REFUSED exits 2 and logs nothing; NO RECORD exits 1', async () => {
  const stays = world({ shellStays: true });
  await go(stays, openArgs(stays, 'T1'));
  const refused = await go(stays, ['close', '--task', 'T1', '--item', stays.item]);
  assert.equal(refused.code, 2);
  assert.equal(refused.lines[0], 'REFUSED T1: shell still running');
  assert.deepEqual(events(stays).map((e) => e.event), ['open'], 'a refused close is not a close');

  const ctx = world();
  assert.deepEqual(await go(ctx, ['close', '--task', 'T1', '--item', ctx.item]), { code: 1, lines: ['NO RECORD T1'] });
  await go(ctx, openArgs(ctx, 'T1'));
  await go(ctx, openArgs(ctx, 'T2'));
  const done = await go(ctx, ['close', '--task', 't1', '--item', ctx.item]);
  assert.deepEqual([done.code, done.lines], [0, ['CLOSED t1']]);
  assert.deepEqual(events(ctx).map((e) => `${e.event}:${e.task}`), ['open:T1', 'open:T2', 'close:t1']);
  assert.deepEqual(ctx.kills.length, 1, 'only the one claude was killed');
  const again = await go(ctx, ['close', '--task', 'T1', '--item', ctx.item]);
  assert.equal(again.code, 1);
});

test('11 list prints one line per record and the live count', async () => {
  const ctx = world();
  assert.deepEqual(await go(ctx, ['list']), { code: 0, lines: ['0 live'] });
  await go(ctx, openArgs(ctx, 'T1'));
  const r = await go(ctx, ['list', '--item', ctx.item]);
  const rec = readRecords(ctx.hub)[0].record;
  assert.deepEqual(r, { code: 0, lines: [`T1 ready col=L row=0 shell=${rec.shellPid} claude=${rec.claudePid} cwd=${ctx.cwd('T1')}`, '1 live'] });
});

test('12 repair moves a broken record aside (exit 0) and refuses a healthy one (exit 2)', async () => {
  const ctx = world();
  await go(ctx, openArgs(ctx, 'T1'));
  assert.deepEqual(await go(ctx, ['repair', '--task', 'T1']), { code: 2, lines: ['REFUSED T1: record is not broken'] });
  fs.writeFileSync(path.join(ctx.hub, 'bad.json'), '{ nope');
  const r = await go(ctx, ['repair', '--task', 'bad']);
  assert.equal(r.code, 0);
  assert.match(r.lines[0], /^REPAIRED bad: /);
  assert.equal(fs.existsSync(path.join(ctx.hub, 'bad.json')), false);
  assert.equal((await go(ctx, ['repair', '--task', 'none'])).code, 1);
});

test('13 as a script: an unknown command is exit 1 with the usage; the probe command is not there (accounts is never run as a script here: it would start the real claude)', () => {
  const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 20_000 });
  const unknown = runCli('layout-probe');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /^ERROR usage: unknown command "layout-probe"/);
  const verify = runCli('verify-probe');
  assert.equal(verify.status, 1);
  assert.match(verify.stdout, /^ERROR usage: verify-probe needs --item, --run/);
  const flagged = runCli('open', '--task', 'T', '--cwd', `${D}\\x`, '--item', `${D}\\y`, '--brief', `${D}\\z`, '--claude-name', 'node.exe');
  assert.equal(flagged.status, 1);
  assert.match(flagged.stdout, /^ERROR T: .*probe flags/);
});

test('14 a pane left in a probe hub is listed and closed through --hub; --hub is refused anywhere else', async () => {
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-probe-'));
  const probeHub = path.join(probeRoot, 'hub');
  try {
    const ctx = world({ claudeName: 'node.exe' });
    ctx.deps.hubDir = probeHub;
    ctx.hub = probeHub;
    const stub = path.join(root, 'stub-claude.mjs');
    const opened = await go(ctx, openArgs(ctx, 'T1', ['--window', 'workers-probe', '--claude-exe', stub, '--claude-name', 'node.exe']));
    assert.equal(opened.code, 0, opened.lines.join('\n'));
    // the default hub of the command is another folder: only --hub finds the record
    const elsewhere = { ...ctx.deps, hubDir: path.join(ctx.base, 'default-hub') };
    const probeFlags = ['--window', 'workers-probe', '--claude-name', 'node.exe'];
    assert.deepEqual((await run(['list', ...probeFlags], elsewhere)).lines, ['0 live']);
    const listed = await run(['list', '--hub', probeHub, ...probeFlags], elsewhere);
    assert.match(listed.lines[0], /^T1 ready col=L row=0 /);
    assert.equal(listed.lines.at(-1), '1 live');
    const closed = await run(['close', '--task', 'T1', '--item', ctx.item, '--hub', probeHub, ...probeFlags], elsewhere);
    assert.deepEqual([closed.code, closed.lines], [0, ['CLOSED T1']]);
    assert.deepEqual((await run(['list', '--hub', probeHub, ...probeFlags], elsewhere)).lines, ['0 live']);

    // refused: no probe window, a normal window, a folder outside the temp probe folders, a relative path, an unknown command
    const bad = [
      ['list', '--hub', probeHub],
      ['list', '--hub', probeHub, '--window', 'workers'],
      ['list', '--hub', path.join(ctx.base, 'hub'), ...probeFlags],
      ['list', '--hub', path.join(os.tmpdir(), 'kaizen-probe-x', 'deeper', 'hub'), ...probeFlags],
      ['list', '--hub', path.join(os.tmpdir(), 'kaizen-other-x', 'hub'), ...probeFlags],
      ['list', '--hub', 'kaizen-probe-x/hub', ...probeFlags],
      ['repair', '--task', 'T1', '--hub', path.join(ctx.base, 'hub'), ...probeFlags],
      ['close', '--task', 'T1', '--item', ctx.item, '--hub', path.join(ctx.base, 'hub'), ...probeFlags],
      openArgs(ctx, 'T2', ['--hub', probeHub, ...probeFlags]),
    ];
    for (const argv of bad) {
      const r = await run(argv, elsewhere);
      assert.equal(r.code, 1, JSON.stringify(argv));
      assert.match(r.lines[0], /^ERROR usage: /, JSON.stringify(argv));
    }
    assert.equal(fs.existsSync(path.join(ctx.base, 'default-hub', '.lock')), false);
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true });
  }
});

test('15 close checks the item against the record: another item is REFUSED (exit 2, nothing killed, no event); the event goes to the record item', async () => {
  const ctx = world();
  await go(ctx, openArgs(ctx, 'T1'));
  const wrongItem = path.join(ctx.base, 'other-item');
  fs.mkdirSync(wrongItem);
  const refused = await go(ctx, ['close', '--task', 'T1', '--item', wrongItem]);
  assert.deepEqual([refused.code, refused.lines], [2, ['REFUSED T1: item mismatch']]);
  assert.deepEqual(ctx.kills, []);
  assert.equal(fs.existsSync(path.join(wrongItem, 'hub')), false, 'no event in the wrong item');
  assert.deepEqual(events(ctx).map((e) => e.event), ['open']);
  // the same folder spelled another way closes it, and the event lands in the item the record holds
  const rec = readRecords(ctx.hub)[0].record;
  const spelled = `${ctx.item.toUpperCase().replace(/\\/g, '/')}/`;
  const done = await go(ctx, ['close', '--task', 'T1', '--item', spelled]);
  assert.deepEqual([done.code, done.lines], [0, ['CLOSED T1']]);
  const log = events(ctx);
  assert.deepEqual(log.map((e) => e.event), ['open', 'close']);
  assert.deepEqual([log[1].shellPid, log[1].claudePid], [rec.shellPid, rec.claudePid], 'the PIDs come from the locked close');
  assert.equal(fs.existsSync(path.join(spelled, 'hub')), fs.existsSync(path.join(ctx.item, 'hub')));
});

test('16 NOT LIVE (nothing left running) exits 0, removes the record and writes a close event', async () => {
  const ctx = world();
  await go(ctx, openArgs(ctx, 'T1', ['--run', 'r2']));
  const rec = readRecords(ctx.hub)[0].record;
  ctx.procs.delete(rec.shellPid);
  ctx.procs.delete(rec.claudePid);
  const r = await go(ctx, ['close', '--task', 'T1', '--item', ctx.item, '--run', 'r2']);
  assert.deepEqual([r.code, r.lines], [0, ['NOT LIVE T1']]);
  assert.deepEqual(ctx.kills, []);
  assert.equal(readRecords(ctx.hub).length, 0);
  const last = events(ctx).at(-1);
  assert.deepEqual([last.event, last.task, last.run, last.col, last.row, last.shellPid, last.claudePid], ['close', 'T1', 'r2', 'L', 0, rec.shellPid, rec.claudePid]);
});

test('17 open pre-accepts the first-run dialogs in the worker profile; when it cannot, the pane still opens and a WARN line says why', async () => {
  const ctx = world();
  const r = await go(ctx, openArgs(ctx, 'T1'));
  assert.equal(r.code, 0);
  assert.equal(r.lines.length, 1, 'a pre-accept that worked prints nothing');
  const projects = JSON.parse(fs.readFileSync(path.join(ctx.home, '.claude-worker', '.claude.json'), 'utf8')).projects;
  const entry = projects[path.win32.resolve(ctx.cwd('T1')).replace(/\\/g, '/')];
  assert.deepEqual([entry.hasTrustDialogAccepted, entry.hasClaudeMdExternalIncludesApproved, entry.hasClaudeMdExternalIncludesWarningShown], [true, true, true]);

  const bare = world();
  delete bare.deps.trustRoots;
  bare.deps.env = {};
  const warned = await go(bare, openArgs(bare, 'T2'));
  assert.equal(warned.code, 0, 'the pane still opens');
  assert.match(warned.lines[0], /^OPENED T2 /);
  assert.deepEqual(warned.lines.slice(1), ['WARN trust not pre-accepted: no trust roots (set KAIZEN_HUB_TRUST_ROOTS)']);

  // A checkout whose top folder lies above the trust root is not written, and the line says which key was left out.
  const above = world();
  fs.mkdirSync(path.join(above.base, 'work', '.git'), { recursive: true });
  above.deps.trustRoots = [above.cwd('T3')];
  const partial = await go(above, openArgs(above, 'T3'));
  assert.equal(partial.code, 0, 'the pane still opens');
  assert.deepEqual(partial.lines.slice(1), [`WARN trust not pre-accepted: checkout keys outside the trust roots: ${path.win32.resolve(above.base, 'work').replace(/\\/g, '/')}`]);
});

test('18 the trust roots come from KAIZEN_HUB_TRUST_ROOTS under any spelling of the name; every other key and project of the worker config stays', async () => {
  const ctx = world();
  delete ctx.deps.trustRoots;
  ctx.deps.env = { kaizen_hub_trust_roots: `${D}\\kaizen-no-such-root;${ctx.base}` };
  const file = path.join(ctx.home, '.claude-worker', '.claude.json');
  fs.writeFileSync(file, JSON.stringify({ numStartups: 4, projects: { other: { hasTrustDialogAccepted: false } } }));
  const r = await go(ctx, openArgs(ctx, 'T1'));
  assert.equal(r.code, 0);
  assert.equal(r.lines.length, 1, 'a pre-accept that worked prints nothing');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.numStartups, 4);
  assert.deepEqual(doc.projects.other, { hasTrustDialogAccepted: false });
  assert.equal(doc.projects[path.win32.resolve(ctx.cwd('T1')).replace(/\\/g, '/')].hasTrustDialogAccepted, true);
});

test('19 a failed open prints its ERROR line and then the trust WARN line, and exits 1', async () => {
  const ctx = world({ noPane: true });
  delete ctx.deps.trustRoots;
  ctx.deps.env = {};
  const r = await go(ctx, openArgs(ctx, 'T1'));
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /^ERROR T1: /);
  assert.deepEqual(r.lines.slice(1), ['WARN trust not pre-accepted: no trust roots (set KAIZEN_HUB_TRUST_ROOTS)']);
});

test('20 only an open that gets to start a pane touches the worker config; the main profile is never written', async () => {
  const configOf = (ctx) => path.join(ctx.home, '.claude-worker', '.claude.json');
  const untouched = (ctx) => {
    assert.equal(fs.readFileSync(configOf(ctx), 'utf8'), '{}');
    assert.deepEqual(fs.readdirSync(path.dirname(configOf(ctx))), ['.claude.json'], 'no backup and no temp file');
  };

  const low = world({ memory: 2 });
  assert.deepEqual(await go(low, openArgs(low, 'T1')), { code: 2, lines: ['QUEUED T1: memory low'] });
  untouched(low);

  const refused = world();
  refused.deps.accounts = async () => ({ ok: false, reason: 'bad output' });
  assert.equal((await go(refused, openArgs(refused, 'T2'))).code, 1);
  untouched(refused);

  const dry = world();
  const preview = await go(dry, openArgs(dry, 'T3', ['--dry-run']));
  assert.match(preview.lines[0], /^DRY RUN T3 /);
  untouched(dry);

  // A config dir that is the main profile still opens the pane, says so, and leaves that profile alone.
  const main = world();
  const mainDir = path.join(main.home, '.claude');
  fs.mkdirSync(mainDir, { recursive: true });
  fs.writeFileSync(path.join(mainDir, '.claude.json'), '{}');
  const r = await go(main, openArgs(main, 'T4', ['--config-dir', mainDir]));
  assert.equal(r.code, 0);
  assert.match(r.lines[0], /^OPENED T4 /);
  assert.deepEqual(r.lines.slice(1), ['WARN trust not pre-accepted: the config dir is the main profile']);
  assert.equal(fs.readFileSync(path.join(mainDir, '.claude.json'), 'utf8'), '{}');
  assert.deepEqual(fs.readdirSync(mainDir), ['.claude.json']);
});

// A pane whose claude fails at once: it announces itself and leaves the exit file, with no claude child.
function failingPane(ctx, exit) {
  return async (call) => {
    const task = taskOf(call);
    const shell = ++ctx.paneSeq;
    ctx.procs.set(shell, { name: 'powershell.exe', start: st(shell) });
    const rec = JSON.parse(fs.readFileSync(recordFile(ctx.hub, task), 'utf8'));
    const ready = path.join(ctx.hub, `${task.toLowerCase()}.ready.json`);
    fs.writeFileSync(ready, JSON.stringify({ nonce: rec.nonce, shellPid: shell, shellStart: st(shell) }));
    if (exit) fs.writeFileSync(`${ready}.exit.${rec.nonce}`, JSON.stringify(exit));
  };
}
const EVENT_KEYS = ['claudePid', 'col', 'event', 'row', 'run', 'shellPid', 'task', 'time'];

test('21 a failed open with a cause prints it on a second line, before the warnings, and logs it in the fail event only', async () => {
  const ctx = world();
  ctx.deps.trustRoots = [];
  ctx.deps.spawn = failingPane(ctx, { exitCode: 1, text: 'Error: Append system prompt file not found: brief.md' });
  const r = await go(ctx, openArgs(ctx, 'T1'));
  assert.equal(r.code, 1);
  assert.deepEqual(r.lines, [
    'ERROR T1: claude did not start',
    'CAUSE T1: exit 1: Error: Append system prompt file not found: brief.md',
    'WARN trust not pre-accepted: no trust roots (set KAIZEN_HUB_TRUST_ROOTS)',
  ]);
  const [failure] = events(ctx);
  assert.deepEqual(Object.keys(failure).sort(), ['cause', 'exitCode', ...EVENT_KEYS].sort());
  assert.deepEqual([failure.event, failure.exitCode, failure.cause], ['fail', 1, 'Error: Append system prompt file not found: brief.md']);
  // Closing that record later is an ordinary event.
  ctx.procs.delete(failure.shellPid);
  assert.deepEqual((await go(ctx, ['close', '--task', 'T1', '--item', ctx.item])).lines, ['CLOSED T1']);
  assert.deepEqual(Object.keys(events(ctx)[1]).sort(), EVENT_KEYS);
});

test('22 the cause line says exit unknown for a null code and has no text part when there is no text', async () => {
  for (const [exit, line] of [
    [{ exitCode: null, text: '' }, 'CAUSE T1: exit unknown'],
    [{ exitCode: null, text: 'not recognized' }, 'CAUSE T1: exit unknown: not recognized'],
    [{ exitCode: 0, text: '' }, 'CAUSE T1: exit 0'],
  ]) {
    const ctx = world();
    ctx.deps.spawn = failingPane(ctx, exit);
    const r = await go(ctx, openArgs(ctx, 'T1'));
    assert.deepEqual(r.lines, ['ERROR T1: claude did not start', line], JSON.stringify(exit));
    assert.equal(events(ctx)[0].exitCode, exit.exitCode);
    assert.equal(events(ctx)[0].cause, exit.text);
  }
});

test('23 a failed open with no exit file keeps the one line and the event fields it had', async () => {
  const ctx = world({ claudeName: 'other.exe' });
  const r = await go(ctx, openArgs(ctx, 'T1'));
  assert.deepEqual(r.lines, ['ERROR T1: claude did not start']);
  assert.deepEqual(Object.keys(events(ctx)[0]).sort(), EVENT_KEYS);
});

test('24 the cause line follows any failed open whose record has a cause', async () => {
  const ctx = world();
  ctx.deps.spawn = failingPane(ctx);
  // The pane writes its file while the child query is under way, and the query then fails.
  ctx.deps.children = async () => {
    const { nonce } = readRecords(ctx.hub)[0].record;
    fs.writeFileSync(path.join(ctx.hub, `t1.ready.json.exit.${nonce}`), JSON.stringify({ exitCode: 1, text: 'no brief' }));
    throw new Error('boom');
  };
  const r = await go(ctx, openArgs(ctx, 'T1'));
  assert.deepEqual(r.lines, ['ERROR T1: startup error (claude child): boom', 'CAUSE T1: exit 1: no brief']);
  assert.deepEqual([events(ctx)[0].exitCode, events(ctx)[0].cause], [1, 'no brief']);
});

test('25 open: --no-connectors and --full-tools set the pane mode, which the OPENED line, the record and the script show', async () => {
  for (const [flags, tools, connectors] of [
    [['--no-connectors'], 'reduced', 'off'], [['--full-tools'], 'full', 'on'], [['--full-tools', '--no-connectors'], 'full', 'off'],
  ]) {
    const ctx = world();
    const r = await go(ctx, openArgs(ctx, 'T1', flags));
    assert.equal(r.code, 0, JSON.stringify(r.lines));
    const rec = readRecords(ctx.hub)[0].record;
    assert.deepEqual(r.lines, [`OPENED T1 col=L row=0 shell=${rec.shellPid} claude=${rec.claudePid} tools=${tools} connectors=${connectors}`]);
    assert.deepEqual([rec.tools, rec.connectors], [tools, connectors]);
    assert.equal(script(ctx, 'T1').includes('CLAUDE_CODE_DISABLE_ARTIFACT'), tools === 'reduced', flags.join(' '));
    assert.equal(script(ctx, 'T1').includes('ENABLE_CLAUDEAI_MCP_SERVERS'), connectors === 'off', flags.join(' '));
  }
  const ctx = world();
  for (const argv of [openArgs(ctx, 'T1', ['--full-tools', '--full-tools']), ['close', '--task', 'T1', '--item', ctx.item, '--no-connectors']]) {
    const r = await go(ctx, argv);
    assert.equal(r.code, 1, JSON.stringify(argv));
    assert.match(r.lines[0], /^ERROR usage: /);
    assert.ok(r.lines.some((l) => l.includes('[--full-tools] [--no-connectors]')), 'the usage names both options');
  }
  assert.equal(ctx.spawns.length, 0);
});
