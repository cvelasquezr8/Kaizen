import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./memcheck-hook.mjs', import.meta.url));
// The hook saves its orphan listing and its RAM queue under the guard home: point it at a temp folder, never the real profile.
const guardHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memcheck-hook-guard-'));
after(() => fs.rmSync(guardHome, { recursive: true, force: true }));
// Dry mode is always on: no test may kill a real process. The test switches give a fixed 1 GB free reading (so no test depends on the
// real memory), no grace window, a fast poll, no owner process and a short wait budget, so a "low memory" call is denied in about a second.
const env = {
  ...process.env, KAIZEN_MEMCHECK_DRY: '1', KAIZEN_GUARD_HOME: guardHome, KAIZEN_GUARD_TEST: '1',
  KAIZEN_MEMCHECK_FAKE_FREE_GB: '1', KAIZEN_RAMQUEUE_GRACE_MS: '0', KAIZEN_RAMQUEUE_POLL_MS: '100', KAIZEN_RAMQUEUE_OWNER_PID: 'none', KAIZEN_MEMCHECK_DEADLINE_MS: '1500',
};
// The same, with the real memory measurement.
const realMeasure = (e) => { const x = { ...e }; delete x.KAIZEN_MEMCHECK_FAKE_FREE_GB; return x; };
const run = (input, args = [], extraEnv = env) => spawnSync(process.execPath, [script, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: extraEnv });
const runAsync = (input, args = [], extraEnv = env) => new Promise((resolve) => {
  const p = spawn(process.execPath, [script, ...args], { env: extraEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  p.on('close', (status) => resolve({ status, stdout, stderr, at: Date.now() }));
  p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
});
const bash = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const agent = { tool_name: 'Agent', tool_input: {} };

function assertDenied(r) {
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /[\d.]+ GB free/);
  assert.match(out.permissionDecisionReason, /needs 100000 GB/);
  assert.match(out.permissionDecisionReason, /Heaviest processes: .+\(pid \d+, \d+ MB\)/);
  assert.match(out.permissionDecisionReason, /Do not start it\. Tell the owner/);
}

test('plain Bash passes with no output and no measurement, even when memory is "low"', () => {
  const r = run(bash('ls -la'), ['--need', '100000']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('an Agent launch passes with no output when memory is enough', () => {
  const r = run(agent, ['--need', '0']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('an Agent launch is denied when memory is low', () => {
  assertDenied(run(agent, ['--need', '100000']));
});

test('a Task launch is denied when memory is low', () => {
  assertDenied(run({ tool_name: 'Task', tool_input: {} }, ['--need', '100000']));
});

test('heavy Bash commands are denied when memory is low', () => {
  for (const command of ['npm test', 'npm run build', 'pnpm test', 'npx jest src', 'tsc --noEmit', 'node --test tools']) {
    assertDenied(run(bash(command), ['--need', '100000']));
  }
});

test('bad input never blocks: message on stderr, exit 0', () => {
  const r = run('not json', ['--need', '100000']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /cannot read the hook input/);
  const bad = run({ tool_name: 'Agent' }, ['--need', 'abc']);
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /usage/);
});

test('null or a non-object JSON is bad input: message on stderr, exit 0, no stack trace', () => {
  for (const input of ['null', '42', '"text"', '[1]']) {
    const r = run(input, ['--need', '100000']);
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^memcheck-hook: cannot read the hook input: not a JSON object\r?\n$/, input);
  }
});

// On Windows memcheck falls back to the SystemRoot copy of PowerShell, so an empty PATH no longer causes a measurement error.
test('a measurement error never denies: diagnostic on stderr, exit 0', { skip: process.platform === 'win32' && 'PowerShell is found through SystemRoot; the tiny-deadline test below covers fail-open on Windows' }, (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-empty-path-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const noTools = { ...Object.fromEntries(Object.entries(realMeasure(env)).filter(([k]) => !/^path$/i.test(k))), PATH: empty };
  const r = run(agent, ['--need', '100000'], noTools);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^memcheck-hook: measurement failed, not blocking: measurement error: /);
});

test('the whole run is one budget: with too little time left for a measurement the call is denied at once, never let through silently', () => {
  const budget = process.platform === 'win32' ? 300 : 0;
  const started = Date.now();
  const r = run(agent, ['--need', '100000'], { ...realMeasure(env), KAIZEN_MEMCHECK_DEADLINE_MS: String(budget) });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /Waited \d+ s in the RAM queue/);
  assert.match(out.permissionDecisionReason, /needs 100000 GB/);
  assert.doesNotMatch(r.stderr, /measurement failed/);
  // Budget plus node start-up, one capped reading for the reason and process teardown.
  assert.ok(elapsed < budget + 12000, `took ${elapsed} ms`);
});

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// On Linux a detached orphan can be re-parented to a subreaper (a user systemd, a WSL session init) instead of pid 1; memcheck
// lists only pid-1 orphans, so the test cannot see that one. The parent pid when it is not 1, else null (always null elsewhere).
const subreaperOf = (pid) => {
  if (process.platform !== 'linux') return null;
  const parent = Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
  return parent === 1 || !parent ? null : parent;
};

test('the hook never kills: it lists orphans with name, PID and MB, writes the listing, and leaves them running', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memcheck-hook-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // A node process whose parent already exited: a real orphan candidate, held by PID and removed when the test ends.
  const marker = 'kaizen-cmdline-marker-77c1';
  const inner = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', '" + marker + "'], { detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid);";
  const pid = Number(spawnSync(process.execPath, ['-e', inner], { encoding: 'utf8' }).stdout.trim());
  assert.ok(pid > 0);
  t.after(() => { try { process.kill(pid); } catch { /* already gone */ } });
  const parent = subreaperOf(pid);
  if (parent !== null) return t.skip(`this system re-parents orphans to a subreaper (pid ${parent}); memcheck lists only pid-1 orphans`);

  const live = { ...realMeasure(env), KAIZEN_GUARD_HOME: home, KAIZEN_MEMCHECK_DEADLINE_MS: '12000' };
  delete live.KAIZEN_MEMCHECK_DRY; // the hook has no kill path, so dry mode must not be what protects the orphan
  const r = run(agent, ['--need', '100000'], live);
  assert.equal(r.status, 0, r.stderr);
  const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /Orphan candidates[^:]*: /);
  assert.match(reason.slice(reason.indexOf('Orphan candidates')), new RegExp(`node(\\.exe)? \\(pid ${pid}, \\d+ MB\\)`));
  assert.match(reason, /memcheck\.mjs --kill <pid>,<pid>/);
  assert.doesNotMatch(reason, new RegExp(marker));
  assert.equal(isAlive(pid), true, 'the orphan is still running');
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'state', 'memcheck-listing.json'), 'utf8'));
  assert.ok(saved.orphans.some((o) => o.pid === pid && o.start), 'the listing has the orphan with its start time');
});

// Run line: one line per call in <guard home>/logs/runs.jsonl, so a hook that stays silent still shows it ran.
const freshHome = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memcheck-hook-runs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
const runLines = (home) => {
  const file = path.join(home, 'logs', 'runs.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test('every call leaves one run line with its session and tool_use_id, whatever the verdict', (t) => {
  const cases = [
    ['a denied launch', { ...agent, session_id: 's1', tool_use_id: 'toolu_a' }, '100000'],
    ['an allowed launch', { ...agent, session_id: 's1', tool_use_id: 'toolu_b' }, '0'],
    ['a plain Bash call', { ...bash('ls'), session_id: 's1', tool_use_id: 'toolu_c' }, '100000'],
  ];
  for (const [name, input, need] of cases) {
    const home = freshHome(t);
    const r = run(input, ['--need', need], { ...env, KAIZEN_GUARD_HOME: home });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const lines = runLines(home);
    assert.equal(lines.length, 1, name);
    assert.equal(lines[0].component, 'memcheck-hook', name);
    assert.equal(lines[0].session, 's1', name);
    assert.equal(lines[0].toolUseId, input.tool_use_id, name);
    assert.equal(typeof lines[0].ms, 'number', name);
    assert.ok(Number.isFinite(Date.parse(lines[0].time)), name);
  }
});

test('two calls leave two run lines with their two tool_use_id values', (t) => {
  const home = freshHome(t);
  for (const id of ['toolu_1', 'toolu_2']) run({ ...bash('ls'), session_id: 's1', tool_use_id: id }, [], { ...env, KAIZEN_GUARD_HOME: home });
  assert.deepEqual(runLines(home).map((l) => l.toolUseId), ['toolu_1', 'toolu_2']);
});

test('input that cannot be read still leaves a run line, with null ids', (t) => {
  const home = freshHome(t);
  const r = run('not json', [], { ...env, KAIZEN_GUARD_HOME: home });
  assert.equal(r.status, 0);
  const [line, ...rest] = runLines(home);
  assert.equal(rest.length, 0);
  assert.equal(line.component, 'memcheck-hook');
  assert.equal(line.toolUseId, null);
});

test('a run line that cannot be written changes neither the verdict nor the exit code', (t) => {
  const home = freshHome(t);
  fs.mkdirSync(path.join(home, 'logs', 'runs.jsonl'), { recursive: true });
  const denied = run({ ...agent, session_id: 's1', tool_use_id: 'toolu_d' }, ['--need', '100000'], { ...env, KAIZEN_GUARD_HOME: home });
  assertDenied(denied);
  assert.match(denied.stderr, /memcheck-hook: cannot write the run log/);
  const allowed = run({ ...bash('ls'), session_id: 's1', tool_use_id: 'toolu_e' }, [], { ...env, KAIZEN_GUARD_HOME: home });
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stdout, '');
});

// ---- RAM queue -----------------------------------------------------------------------------------------------------

const queueOf = (home) => path.join(home, 'ramqueue');
const ticketsIn = (home) => {
  const dir = queueOf(home);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'meta.json').map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))).sort((a, b) => a.enqueuedAt - b.enqueuedAt) : [];
};
const seed = (home, name, ticket) => {
  fs.mkdirSync(queueOf(home), { recursive: true });
  const t = { id: name, session: 'seeded', cwd: '/seeded', toolUseId: null, tool: 'Bash', command: 'npm test', needGb: 6, ownerPid: null, hookPid: process.pid, background: false, enqueuedAt: Date.now() - 1000, admittedAt: null, ttlMs: 900000, ...ticket, id: name };
  fs.writeFileSync(path.join(queueOf(home), `${name}.json`), JSON.stringify(t));
  return t;
};
const powershell = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command } });
const withEnv = (home, extra = {}) => ({ ...env, KAIZEN_GUARD_HOME: home, ...extra });

test('a heavy PowerShell command is detected like a heavy Bash one: denied when memory is low, silent when it is enough', (t) => {
  for (const command of ['npm test', 'npx jest src', 'tsc --noEmit', 'node --test tools', 'pnpm run build']) {
    assertDenied(run(powershell(command), ['--need', '100000'], withEnv(freshHome(t))));
  }
  const ok = run({ ...powershell('npm test'), session_id: 's1', tool_use_id: 'toolu_ps' }, ['--need', '0'], withEnv(freshHome(t)));
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout + ok.stderr, '');
  const plain = run(powershell('Get-ChildItem'), ['--need', '100000'], withEnv(freshHome(t)));
  assert.equal(plain.stdout + plain.stderr, '');
});

test('an admitted heavy call holds a lease until the release hook runs: the ticket carries who, where, what and how much', (t) => {
  const home = freshHome(t);
  const r = run({ ...bash('npm test -- --coverage'), session_id: 's-lease', cwd: '/some/project', tool_use_id: 'toolu_fg' }, ['--need', '0'], withEnv(home));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, '');
  const [ticket, ...rest] = ticketsIn(home);
  assert.equal(rest.length, 0);
  assert.equal(ticket.session, 's-lease');
  assert.equal(ticket.cwd, '/some/project');
  assert.equal(ticket.toolUseId, 'toolu_fg');
  assert.equal(ticket.tool, 'Bash');
  assert.equal(ticket.command, 'npm test', 'only the matched keyword is kept, never the command line');
  assert.equal(ticket.needGb, 0);
  assert.equal(ticket.background, false);
  assert.equal(ticket.ownerPid, null);
  assert.ok(Number.isFinite(ticket.admittedAt));
  assert.equal(ticket.ttlMs, 2 * 3600 * 1000);
});

test('a background heavy call gets a background lease with the 30 min ttl', (t) => {
  const home = freshHome(t);
  const input = { ...bash('npm run build'), session_id: 's1', tool_use_id: 'toolu_bg' };
  input.tool_input.run_in_background = true;
  assert.equal(run(input, ['--need', '0'], withEnv(home)).status, 0);
  const [ticket] = ticketsIn(home);
  assert.equal(ticket.background, true);
  assert.equal(ticket.ttlMs, 30 * 60 * 1000);
});

test('an Agent launch is admitted and leaves no lease behind', (t) => {
  const home = freshHome(t);
  const r = run({ ...agent, session_id: 's1', tool_use_id: 'toolu_ag' }, ['--need', '0'], withEnv(home));
  assert.equal(r.stdout + r.stderr, '');
  assert.deepEqual(ticketsIn(home), []);
  assert.ok(JSON.parse(fs.readFileSync(path.join(queueOf(home), 'meta.json'), 'utf8')).lastAdmittedAt > 0, 'its admission still starts the grace window');
});

test('a call waits while memory is low and is admitted when memory frees up, saying how long it waited', async (t) => {
  const home = freshHome(t);
  const file = path.join(home, 'free-gb.txt');
  fs.writeFileSync(file, '1');
  const e = withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '20000', KAIZEN_MEMCHECK_FAKE_FREE_FILE: file });
  delete e.KAIZEN_MEMCHECK_FAKE_FREE_GB;
  const pending = runAsync({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_w' }, ['--need', '6'], e);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(ticketsIn(home).map((x) => x.admittedAt), [null], 'still waiting with its ticket in the queue');
  fs.writeFileSync(file, '12');
  const r = await pending;
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^memcheck-hook: waited \d+s in the RAM queue\r?\n$/);
  assert.ok(Number.isFinite(ticketsIn(home)[0].admittedAt));
});

test('a waiter behind another is not admitted even when memory is enough; the timeout deny names its queue position and who holds leases', (t) => {
  const home = freshHome(t);
  seed(home, 'a-lease', { admittedAt: Date.now() - 60000, ttlMs: 7200000, session: 'holder-session', cwd: '/holder/dir', command: 'npm run build' });
  seed(home, 'b-ahead', { session: 'ahead-session' });
  const r = run({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_q' }, ['--need', '0'], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '50' }));
  assert.equal(r.status, 0, r.stderr);
  const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(reason, /position 2 of 2 waiting/);
  assert.match(reason, /holder-s/);
  assert.match(reason, /\/holder\/dir/);
  assert.match(reason, /Do not start it\. Tell the owner/);
  assert.deepEqual(ticketsIn(home).map((x) => x.id), ['a-lease', 'b-ahead'], 'its own ticket is removed after the deny');
});

test('the deny on low memory after the wait budget names the queue position, the last reading and the need', (t) => {
  const home = freshHome(t);
  const r = run({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_low' }, ['--need', '100000'], withEnv(home));
  assertDenied(r);
  const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /position 1 of 1 waiting/);
  assert.match(reason, /Waited \d+ s in the RAM queue/);
  assert.deepEqual(ticketsIn(home), []);
});

test('with real memory, a call that needs far more than the machine has waits its budget and is then denied', (t) => {
  const r = run(agent, ['--need', '100000'], { ...realMeasure(withEnv(freshHome(t))), KAIZEN_MEMCHECK_DEADLINE_MS: '12000' });
  assertDenied(r);
});

test('the run line records the queue outcome and the time waited', (t) => {
  const home = freshHome(t);
  run({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_a' }, ['--need', '0'], withEnv(home));
  run({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_b' }, ['--need', '100000'], withEnv(home));
  const [admitted, denied] = runLines(home);
  assert.equal(admitted.queue, 'admitted');
  assert.equal(denied.queue, 'denied');
  assert.equal(typeof denied.waitedMs, 'number');
  assert.ok(denied.waitedMs >= 1000);
});

test('fail open: a corrupt ticket in the queue is removed and the call goes through', (t) => {
  const home = freshHome(t);
  fs.mkdirSync(queueOf(home), { recursive: true });
  fs.writeFileSync(path.join(queueOf(home), 'broken.json'), '{ nope');
  fs.writeFileSync(path.join(queueOf(home), 'meta.json'), 'not json either');
  const r = run({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_c' }, ['--need', '0'], withEnv(home));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, '');
  assert.ok(!fs.existsSync(path.join(queueOf(home), 'broken.json')));
});

test('fail open: a queue folder that cannot be used gives no lease, exit 0 and one stderr line', (t) => {
  const home = freshHome(t);
  fs.writeFileSync(queueOf(home), 'a file where the queue folder should be');
  const r = run({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_u' }, ['--need', '100000'], withEnv(home));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^memcheck-hook: RAM queue unavailable, not blocking: [^\n]+\r?\n$/);
});

test('fail open: a stale lock file left by a crashed process does not block the call forever', (t) => {
  const home = freshHome(t);
  fs.mkdirSync(queueOf(home), { recursive: true });
  const lock = path.join(queueOf(home), 'queue.lock');
  fs.writeFileSync(lock, 'dead.owner');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const r = run({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_s' }, ['--need', '0'], withEnv(home));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, '');
});

const writeGuards = (home, memcheck) => fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'memcheck-hook': { mode: 'log', ...memcheck } }, allow: [] }));

test('guards.json need overrides: the first matching entry sets the need, the rest use the default', (t) => {
  const home = freshHome(t);
  writeGuards(home, { need: [{ match: '^npm test', gb: 100000 }, { match: 'npm', gb: 0 }, { match: 'playwright', gb: 12 }] });
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '8' });
  const denied = run(bash('npm test'), [], e);
  assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /needs 100000 GB/, 'the first match wins over the later npm entry');
  assert.equal(run(bash('npm run build'), [], e).stdout, '', 'a second entry (0 GB) matches npm run build');
  assert.match(JSON.parse(run(bash('npx playwright test'), [], e).stdout).hookSpecificOutput.permissionDecisionReason, /needs 12 GB/);
  assert.equal(run(bash('tsc --noEmit'), [], e).stdout, '', 'no entry matches: the default 6 GB is below the 8 GB free');
  assert.equal(run(bash('tsc --noEmit'), [], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '4' })).stdout.includes('needs 6 GB'), true, 'the default stays 6');
});

test('guards.json need overrides: --need is the default for commands no entry matches', (t) => {
  const home = freshHome(t);
  writeGuards(home, { need: [{ match: 'playwright', gb: 0 }] });
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '8' });
  assert.match(JSON.parse(run(bash('tsc'), ['--need', '9'], e).stdout).hookSpecificOutput.permissionDecisionReason, /needs 9 GB/);
  assert.equal(run(bash('npx playwright test'), ['--need', '9'], e).stdout, '');
});

test('guards.json need overrides: invalid entries are ignored with one stderr line, the valid ones still apply', (t) => {
  const home = freshHome(t);
  writeGuards(home, { need: [{ match: '(', gb: 1 }, { match: 'jest', gb: 'many' }, null, { gb: 3 }, { match: 'tsc', gb: 100000 }] });
  const r = run(bash('tsc'), [], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '8' }));
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /needs 100000 GB/);
  assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  assert.match(r.stderr, /^memcheck-hook: ignored 4 invalid need entries in guards\.json\r?\n$/);
  const notList = (h) => writeGuards(h, { need: 'six' });
  notList(home);
  const r2 = run(bash('tsc'), [], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '8' }));
  assert.equal(r2.stdout, '', 'the default 6 GB is below the 8 GB free');
  assert.match(r2.stderr, /^memcheck-hook: ignored the need overrides in guards\.json: /);
});

test('guards.json that cannot be read: overrides are ignored with one stderr line and the call is still gated', (t) => {
  const home = freshHome(t);
  fs.writeFileSync(path.join(home, 'guards.json'), '{ not json');
  const r = run(bash('tsc'), [], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '8' }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^memcheck-hook: ignored the need overrides in guards\.json: [^\n]+\r?\n$/);
});

test('admissions are one at a time in arrival order, at least the grace window apart', async (t) => {
  const home = freshHome(t);
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '50', KAIZEN_RAMQUEUE_GRACE_MS: '1200', KAIZEN_MEMCHECK_DEADLINE_MS: '30000' });
  const calls = [];
  for (const id of ['toolu_1', 'toolu_2', 'toolu_3']) {
    calls.push(runAsync({ ...bash('npm test'), session_id: id, tool_use_id: id }, ['--need', '1'], e));
    await new Promise((r) => setTimeout(r, 400)); // arrival order
  }
  for (const r of await Promise.all(calls)) assert.equal(r.status, 0, r.stderr);
  const tickets = ticketsIn(home);
  assert.deepEqual(tickets.map((x) => x.toolUseId), ['toolu_1', 'toolu_2', 'toolu_3']);
  const at = tickets.map((x) => x.admittedAt);
  assert.ok(at[1] - at[0] >= 1200 && at[2] - at[1] >= 1200, `admitted at ${at.map((x) => x - at[0])}`);
});

// ---- correction batch ------------------------------------------------------------------------------------------------

import * as queue from '../../tools/memcheck/ramqueue.mjs';
import { MEASURE_TIMEOUT_MS } from '../../tools/memcheck/memcheck.mjs';

const ramqueueScript = fileURLToPath(new URL('../../tools/memcheck/ramqueue.mjs', import.meta.url));

test('heavy commands are recognised whatever the case, and with .cmd or .exe after the program', (t) => {
  const quick = (home) => withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '500' });
  for (const [tool, command] of [['Bash', 'npm.cmd test'], ['PowerShell', 'pnpm.cmd run build'], ['PowerShell', 'node.exe --test tools'], ['Bash', 'NPM test'], ['PowerShell', 'YARN.CMD build'], ['Bash', 'NODE --TEST x'], ['PowerShell', 'npx.cmd playwright test'], ['Bash', 'TSC --noEmit']]) {
    const r = run({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } }, ['--need', '100000'], quick(freshHome(t)));
    assert.equal(JSON.parse(r.stdout || '{}').hookSpecificOutput?.permissionDecision, 'deny', `${tool}: ${command}`);
  }
  const plain = run(bash('npm install left-pad'), ['--need', '100000'], quick(freshHome(t)));
  assert.equal(plain.stdout + plain.stderr, '');
});

test('nothing of the command line reaches disk or a message: only the matched keyword and the tool name are kept', (t) => {
  const home = freshHome(t);
  // Built from pieces so this file holds no literal credential shape.
  const words = { pw: ['PASS', 'WORD'], pwValue: 'hunter' + '2', url: ['user:pass', '@', 'host.test'], bearer: ['Bear', 'er'], bearerValue: 'abc123' + 'xyz', flag: '--tok' + 'en', ghp: ['gh', 'p_'] };
  const secret = ['npm test', `${words.pw.join('')}=${words.pwValue}`, `https://${words.url.join('')}/x`, `Authorization: ${words.bearer.join('')} ${words.bearerValue}`, words.flag, words.ghp.join('') + 'a'.repeat(36)].join(' ');
  const first = run({ ...bash(secret), session_id: 's-a', cwd: '/some/project', tool_use_id: 'toolu_secret' }, ['--need', '0'], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '50' }));
  assert.equal(first.status, 0, first.stderr);
  const files = fs.readdirSync(queueOf(home)).map((n) => fs.readFileSync(path.join(queueOf(home), n), 'utf8'));
  const status = spawnSync(process.execPath, [ramqueueScript, '--status'], { encoding: 'utf8', env: withEnv(home) }).stdout;
  const status2 = spawnSync(process.execPath, [ramqueueScript, '--status', '--json'], { encoding: 'utf8', env: withEnv(home) }).stdout;
  const second = run({ ...bash('npm test'), session_id: 's-b', tool_use_id: 'toolu_other' }, ['--need', '100000'], withEnv(home));
  const reason = JSON.parse(second.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /Leases held by: .*npm test/, 'the lease holder is still named by keyword');
  const runs = fs.readFileSync(path.join(home, 'logs', 'runs.jsonl'), 'utf8');
  for (const [name, text] of [['ticket files', files.join('\n')], ['--status', status], ['--status --json', status2], ['deny reason', reason], ['run lines', runs], ['stderr', first.stderr + second.stderr]]) {
    for (const bad of [words.pw.join(''), words.pwValue, words.url[0], words.bearer.join(''), words.bearerValue, words.ghp.join(''), words.flag]) assert.ok(!text.includes(bad), `${name} holds "${bad}"`);
  }
  assert.match(status, /Bash: npm test/);
});

test('a queue failure with no ticket still leaves its outcome and reason in the run line: a fresh foreign lock', (t) => {
  const home = freshHome(t);
  fs.mkdirSync(queueOf(home), { recursive: true });
  fs.writeFileSync(path.join(queueOf(home), 'queue.lock'), 'someone.else'); // fresh: not stale for 10 s
  const keep = setInterval(() => { try { const n = new Date(); fs.utimesSync(path.join(queueOf(home), 'queue.lock'), n, n); } catch { /* gone */ } }, 500);
  t.after(() => clearInterval(keep));
  return runAsync({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_lock' }, ['--need', '0'], withEnv(home)).then((r) => {
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^memcheck-hook: RAM queue unavailable, not blocking: cannot lock the RAM queue/);
    const [line] = runLines(home);
    assert.equal(line.queue, 'open');
    assert.match(line.reason, /cannot lock the RAM queue/);
    assert.equal(typeof line.waitedMs, 'number');
  });
});

test('a failed measurement with no reading is a fail-open with its reason in the run line', (t) => {
  const home = freshHome(t);
  const file = path.join(home, 'free.txt');
  fs.writeFileSync(file, 'error');
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_FILE: file });
  delete e.KAIZEN_MEMCHECK_FAKE_FREE_GB;
  const r = run({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_f' }, ['--need', '6'], e);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /measurement failed, not blocking/);
  const [line] = runLines(home);
  assert.equal(line.queue, 'open');
  assert.match(line.reason, /measurement error/);
});

test('a measurement error after a reading keeps the call waiting and ends in a deny, not a pass', async (t) => {
  const home = freshHome(t);
  const file = path.join(home, 'free.txt');
  fs.writeFileSync(file, '1');
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_FILE: file, KAIZEN_MEMCHECK_DEADLINE_MS: '2500' });
  delete e.KAIZEN_MEMCHECK_FAKE_FREE_GB;
  const pending = runAsync({ ...bash('npm test'), session_id: 's1', tool_use_id: 'toolu_e' }, ['--need', '6'], e);
  await new Promise((r) => setTimeout(r, 700));
  fs.writeFileSync(file, 'error');
  const r = await pending;
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /1 GB free/, 'the last good reading is the one reported');
  assert.doesNotMatch(r.stderr, /measurement failed/);
  assert.deepEqual(ticketsIn(home), []);
});

test('with real measurements and no time for one, two hooks are both denied: the second is never let through silently', async (t) => {
  const home = freshHome(t);
  const e = realMeasure(withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '4000' }));
  const a = runAsync({ ...bash('npm test'), session_id: 'sa', tool_use_id: 'toolu_a' }, ['--need', '100000'], e);
  await new Promise((r) => setTimeout(r, 300));
  const b = runAsync({ ...bash('npm test'), session_id: 'sb', tool_use_id: 'toolu_b' }, ['--need', '100000'], e);
  for (const r of await Promise.all([a, b])) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny', r.stdout + r.stderr);
  }
  assert.deepEqual(ticketsIn(home), []);
});

test('the wait budget fits inside the hook timeout: 540 s budget, 600 s timeout, and budget + one measurement + lock wait < 600 s', () => {
  const snippet = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../settings.snippet.json', import.meta.url)), 'utf8'));
  const entries = Object.values(snippet.hooks).flat().flatMap((g) => g.hooks).filter((h) => /memcheck-hook\.mjs/.test(h.command));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].timeout, 600);
  assert.equal(queue.WAIT_BUDGET_MS, 540000);
  assert.ok(queue.WAIT_BUDGET_MS + MEASURE_TIMEOUT_MS + queue.LOCK_WAIT_MS < entries[0].timeout * 1000, 'the final reading and a lock wait still fit');
  const registered = snippet.hooks.PreToolUse.find((g) => g.hooks.some((h) => /memcheck-hook\.mjs/.test(h.command)));
  assert.equal(registered.matcher, 'Agent|Task|Bash|PowerShell');
});
