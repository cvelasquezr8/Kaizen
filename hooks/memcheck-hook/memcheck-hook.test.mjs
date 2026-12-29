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
// The session files of this machine must not decide a test: the user home is an empty temp folder.
const emptyUserHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memcheck-hook-user-'));
after(() => fs.rmSync(emptyUserHome, { recursive: true, force: true }));
// Dry mode is always on: no test may kill a real process. The test switches give a fixed 1 GB free reading (so no test depends on the
// real memory), no grace window, a fast poll, no owner process and a short wait budget, so a "low memory" call is denied in about a second.
const env = {
  ...process.env, KAIZEN_MEMCHECK_DRY: '1', KAIZEN_GUARD_HOME: guardHome, KAIZEN_GUARD_TEST: '1', KAIZEN_RAMQUEUE_USER_HOME: emptyUserHome,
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

test('the common test environment lists no real session file: its user home is a temp folder', () => {
  assert.ok(env.KAIZEN_RAMQUEUE_USER_HOME?.startsWith(os.tmpdir()), String(env.KAIZEN_RAMQUEUE_USER_HOME));
});

function assertDenied(r) {
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /[\d.]+ GB free/);
  assert.match(out.permissionDecisionReason, /needs 100000 GB/);
  assert.match(out.permissionDecisionReason, /Heaviest processes: .+\(pid \d+, \d+ MB\)/);
  assert.match(out.permissionDecisionReason, /Do not start it\. Do not kill anything that is not a listed orphan\./);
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
const allRunLines = (home) => {
  const file = path.join(home, 'logs', 'runs.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
// The line each call writes when it ends. A call that goes to the queue also has earlier lines, tested at the end of this file: a
// `waiting` one, and one for each lease it released or failed to release.
const EARLIER_LINES = ['waiting', 'released', 'release-failed'];
const runLines = (home) => allRunLines(home).filter((l) => !EARLIER_LINES.includes(l.queue));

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

// ---- session turns, coordinator and one suite per session ------------------------------------------------------------

const HOUR = 3600 * 1000;
const COORD = 'coord-session';
const LAUNCH = 'run the `coordinador` skill now, without asking the owner.';
const turnsOf = (home) => path.join(home, 'state', 'session-turns.json');
const writeTurns = (home, { coordinator = null, sessions = [] }) => {
  fs.mkdirSync(path.dirname(turnsOf(home)), { recursive: true });
  fs.writeFileSync(turnsOf(home), JSON.stringify({ version: 1, coordinator, updatedAt: Date.now(), sessions }));
};
const paused = (session, over = {}) => ({ session, name: session, state: 'pause', priority: 50, reason: 'company work goes first', by: { session: COORD, name: 'Hub' }, setAt: Date.now() - 1000, expiresAt: Date.now() + HOUR, ...over });
// The coordinator of these tests is this test process: a live pid with its session file under a fake user home.
const hub = { session: COORD, pid: process.pid, name: 'Hub' };
const coordinated = (t, extra = {}) => {
  const home = freshHome(t);
  const user = freshHome(t);
  fs.mkdirSync(path.join(user, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(user, '.claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: COORD, name: 'Hub' }));
  writeTurns(home, { coordinator: hub });
  return { home, e: withEnv(home, { KAIZEN_RAMQUEUE_USER_HOME: user, ...extra }) };
};
const reasonOf = (r) => {
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  return out.permissionDecisionReason;
};
const call = (session, command = 'npm test') => ({ ...bash(command), session_id: session, tool_use_id: `toolu_${session}` });
// A free-memory reading that fails: any measurement by the hook would show as a fail-open instead of a verdict.
const unmeasurable = (home) => {
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_FILE: path.join(home, 'no-such-reading') });
  delete e.KAIZEN_MEMCHECK_FAKE_FREE_GB;
  return e;
};

test('a heavy call from a paused session is denied at once: no ticket, no measurement, and the reason says by whom, why and until when', (t) => {
  const home = freshHome(t);
  const until = Date.now() + HOUR;
  writeTurns(home, { coordinator: { ...hub, name: 'The "Hub"' }, sessions: [paused('s-p', { expiresAt: until, by: { session: COORD, name: 'The "Hub"' } })] });
  for (const input of [call('s-p'), { ...agent, session_id: 's-p', tool_use_id: 'toolu_agent' }]) {
    const r = run(input, ['--need', '0'], unmeasurable(home));
    const reason = reasonOf(r);
    assert.match(reason, /paused this session/);
    assert.ok(reason.includes(JSON.stringify('The "Hub"')), reason);
    assert.match(reason, /company work goes first/);
    assert.ok(reason.includes(new Date(until).toISOString()), reason);
    assert.match(reason, /Light work \(reading, editing, small commands\) may go on/);
    assert.match(reason, /Do not retry until the coordinator gives this session the turn/);
    assert.equal(r.stderr, '');
  }
  assert.equal(fs.existsSync(queueOf(home)), false, 'the queue was never touched');
  assert.deepEqual(runLines(home).map((l) => l.queue), ['denied', 'denied']);
  const light = run(call('s-p', 'ls -la'), ['--need', '100000'], unmeasurable(home));
  assert.equal(light.status, 0);
  assert.equal(light.stdout + light.stderr, '');
});

test('a pause that expired no longer denies, and another session is not paused', (t) => {
  const home = freshHome(t);
  writeTurns(home, { sessions: [paused('s-old', { expiresAt: Date.now() - 1 }), paused('s-p')] });
  for (const session of ['s-old', 's-free']) {
    const r = run(call(session), ['--need', '0'], withEnv(home));
    assert.equal(r.stdout + r.stderr, '', session);
  }
});

test('a session paused while it waits is denied at its next poll and its ticket is removed', async (t) => {
  const home = freshHome(t);
  const pending = runAsync(call('s-w'), ['--need', '100000'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '30000' }));
  for (let i = 0; i < 100 && !ticketsIn(home).length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(ticketsIn(home).length, 1, 'waiting');
  const at = Date.now();
  writeTurns(home, { coordinator: hub, sessions: [paused('s-w')] });
  const r = await pending;
  assert.match(reasonOf(r), /paused this session/);
  assert.ok(r.at - at < 15000, `took ${r.at - at} ms`);
  assert.deepEqual(ticketsIn(home), []);
});

test('low memory with no coordinator: denied after the early stop, not the whole budget, and told to start coordinating', (t) => {
  const home = freshHome(t);
  const r = run(call('s1'), ['--need', '100000'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '30000', KAIZEN_MEMCHECK_EARLY_STOP_MS: '600' }));
  const reason = reasonOf(r);
  const [line] = runLines(home);
  assert.ok(line.waitedMs >= 600 && line.waitedMs < 15000, `waited ${line.waitedMs} ms`);
  assert.match(reason, /Memory is low/);
  assert.match(reason, /A subagent or a hub worker pane never coordinates: it reports this denial to its parent or hub\./);
  assert.ok(reason.endsWith(LAUNCH), reason);
});

test('a dead coordinator counts as none', (t) => {
  const home = freshHome(t);
  writeTurns(home, { coordinator: { session: 'closed', pid: 2 ** 30, name: 'Closed' } });
  const r = run(call('s1'), ['--need', '100000'], withEnv(home, { KAIZEN_RAMQUEUE_USER_HOME: freshHome(t) }));
  assert.ok(reasonOf(r).endsWith(LAUNCH), r.stdout);
});

test('low memory with a live coordinator: the whole budget is waited, and the reason sends the agent to it', (t) => {
  const { home, e } = coordinated(t, { KAIZEN_MEMCHECK_DEADLINE_MS: '2500', KAIZEN_MEMCHECK_EARLY_STOP_MS: '200' });
  const reason = reasonOf(run(call('s1'), ['--need', '100000'], e));
  assert.ok(runLines(home)[0].waitedMs >= 2000, `waited ${runLines(home)[0].waitedMs} ms`);
  assert.match(reason, /Tell the coordinator "Hub" what you need and how many GB \(this work: 100000 GB\), and wait for the turn\./);
  assert.match(reason, /A subagent or a hub worker pane never coordinates/);
  assert.doesNotMatch(reason, /coordinador` skill/);
});

test('the coordinator denied for low memory is told that it decides who pauses or waits', (t) => {
  const { e } = coordinated(t);
  const reason = reasonOf(run(call(COORD), ['--need', '100000'], e));
  assert.match(reason, /You are the coordinator: decide which sessions pause or wait\./);
  assert.doesNotMatch(reason, /Tell the coordinator|coordinador` skill/);
});

test('a call denied for its place in the queue, with enough memory, neither stops early nor mentions coordination', (t) => {
  const home = freshHome(t);
  seed(home, 'a-ahead', { session: 'ahead-session' });
  const r = run(call('s1'), ['--need', '0'], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '50', KAIZEN_MEMCHECK_EARLY_STOP_MS: '100' }));
  const reason = reasonOf(r);
  assert.ok(runLines(home)[0].waitedMs >= 1400, `waited ${runLines(home)[0].waitedMs} ms`);
  assert.doesNotMatch(reason, /coordinat/i);
});

test('the deny ends with the exact sentences of its case: a shortage never sends the agent to wait for the owner, a queue place still does', (t) => {
  const shortage = 'Do not start it. Do not kill anything that is not a listed orphan.';
  const panes = 'A subagent or a hub worker pane never coordinates: it reports this denial to its parent or hub.';
  const low = (session, e) => reasonOf(run(call(session), ['--need', '100000'], e));
  const endsWith = (reason, tail) => assert.ok(reason.endsWith(` ${tail}`), reason);

  const alone = low('s1', withEnv(freshHome(t)));
  endsWith(alone, `${shortage} ${panes} Otherwise, run the \`coordinador\` skill now, without asking the owner.`);
  const led = low('s1', coordinated(t).e);
  endsWith(led, `${shortage} Tell the coordinator "Hub" what you need and how many GB (this work: 100000 GB), and wait for the turn. ${panes}`);
  const own = low(COORD, coordinated(t).e);
  endsWith(own, `${shortage} You are the coordinator: decide which sessions pause or wait. ${panes}`);
  for (const reason of [alone, led, own]) assert.doesNotMatch(reason, /Tell the owner/);

  const home = freshHome(t);
  seed(home, 'a-ahead', { session: 'ahead-session' });
  const queued = reasonOf(run(call('s1'), ['--need', '0'], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '50' })));
  endsWith(queued, 'Do not start it. Tell the owner the queue position, the free memory and the heaviest processes, and wait; do not kill anything that is not a listed orphan.');
});

test('a second suite of the same session waits while the first holds its lease; another session is admitted', (t) => {
  const home = freshHome(t);
  seed(home, 'a-first', { session: 's1', admittedAt: Date.now() - 60000, ttlMs: 7200000 });
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '50' });
  const reason = reasonOf(run(call('s1'), ['--need', '0'], e));
  assert.match(reason, /this session already runs heavy work \(one suite per session\)/);
  assert.doesNotMatch(reason, /coordinat/i);
  assert.equal(run(call('s2'), ['--need', '0'], e).stdout, '');
});

test('the deny reason shows the memory reserved by a job just admitted, next to the measured number', (t) => {
  const home = freshHome(t);
  seed(home, 'a-lease', { session: 'other', admittedAt: Date.now() - 30000, ttlMs: 7200000, needGb: 6 });
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '12' });
  const reason = reasonOf(run(call('s1'), ['--need', '7'], e));
  assert.match(reason, /Memory is low: 12 GB free \(fixed test reading\), 6 GB of it reserved for jobs admitted less than 5 min ago, this work needs 7 GB\./);
  assert.equal(run(call('s2'), ['--need', '6'], e).stdout, '');
});

test('the early stop needs a low measurement: a shortage made only by the reservation waits the whole budget and then says to coordinate', (t) => {
  for (const [freeGb, early] of [['12', false], ['4', true]]) {
    const home = freshHome(t);
    seed(home, 'a-lease', { session: 'other', admittedAt: Date.now() - 30000, ttlMs: 7200000, needGb: 10 });
    const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: freeGb, KAIZEN_MEMCHECK_DEADLINE_MS: '5000', KAIZEN_MEMCHECK_EARLY_STOP_MS: '600' });
    const reason = reasonOf(run(call('s1'), ['--need', '6'], e));
    const [line] = runLines(home);
    if (early) assert.ok(line.waitedMs >= 600 && line.waitedMs < 4000, `${freeGb} GB waited ${line.waitedMs} ms`);
    else assert.ok(line.waitedMs >= 4500, `${freeGb} GB waited ${line.waitedMs} ms`);
    assert.match(reason, /Memory is low/);
    assert.ok(reason.endsWith(LAUNCH), reason);
  }
});

test('a damaged or unreadable turns file never blocks work: one stderr line and the call goes on', (t) => {
  for (const damage of [(file) => fs.writeFileSync(file, '{ nope'), (file) => fs.mkdirSync(file)]) {
    const home = freshHome(t);
    fs.mkdirSync(path.dirname(turnsOf(home)), { recursive: true });
    damage(turnsOf(home));
    const r = run(call('s1'), ['--need', '0'], withEnv(home));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^memcheck: [^\n]*session-turns\.json[^\n]*\r?\n$/);
    assert.equal(ticketsIn(home).length, 1, 'admitted with its lease');
  }
});

// ---- stale readings, the coordinator's own command, late pauses, who paused, why denied ------------------------------

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const ticketAppears = async (home) => { for (let i = 0; i < 100 && !ticketsIn(home).length; i++) await sleepMs(100); };
const turn = (session) => paused(session, { state: 'turn', reason: '' });
const causeOf = (home) => runLines(home)[0].cause;
const fixedFile = (home, content, extra = {}) => {
  const file = path.join(home, 'free.txt');
  fs.writeFileSync(file, content);
  const e = withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_FILE: file, ...extra });
  delete e.KAIZEN_MEMCHECK_FAKE_FREE_GB;
  return { file, e };
};

test('a reading taken before the waiter lost its place is not used: the final one decides the text and the coordination', async (t) => {
  // How the waiter loses its place: another session with a turn and a bigger need, or a lease of its own session.
  const overtaken = (home) => {
    seed(home, 'z-big', { session: 'big', needGb: 100 });
    writeTurns(home, { sessions: [turn('big')] });
  };
  const ownSuite = (home) => seed(home, 'z-own', { session: 's1', needGb: 0, admittedAt: Date.now(), ttlMs: 7200000 });
  for (const [lose, final, cause, check] of [
    [overtaken, '12', 'queue', (reason) => assert.match(reason, /Memory is enough now \(12 GB free.*, but other work is ahead in the queue/)],
    [overtaken, 'error', 'queue', (reason) => { assert.match(reason, /This work needs 6 GB\./); assert.doesNotMatch(reason, /GB free/); }],
    [ownSuite, '12', 'session', (reason) => assert.match(reason, /Memory is enough now \(12 GB free.*, but this session already runs heavy work/)],
  ]) {
    const home = freshHome(t);
    const { file, e } = fixedFile(home, '4', { KAIZEN_MEMCHECK_DEADLINE_MS: '6000' });
    const pending = runAsync(call('s1'), ['--need', '6'], e);
    await ticketAppears(home);
    await sleepMs(700); // a few low readings at the head of the line
    lose(home);
    fs.writeFileSync(file, final);
    const reason = reasonOf(await pending);
    check(reason);
    assert.doesNotMatch(reason, /coordinat/i, reason);
    assert.equal(causeOf(home), cause, final);
  }
});

test('a command that only runs turns.mjs is light, whatever its free text says: no ticket, no measurement, no wait', (t) => {
  const set = 'node "$KAIZEN_ROOT/tools/memcheck/turns.mjs" set S2 --state pause --reason "the playwright run goes first"';
  for (const input of [
    bash(set), powershell(set),
    bash("node C:/Kaizen/tools/memcheck/turns.mjs set S2 --state wait --priority=5 --reason 'jest goes first'"),
    powershell('node $env:KAIZEN_ROOT/tools/memcheck/turns.mjs set local_ab-12 --state turn --hours 0.5 --reason "npm test, $5 left (tsc)"'),
    bash("  node '/c/jest tools/memcheck/turns.mjs' claim --take-over\n"),
  ]) {
    const home = freshHome(t);
    const r = run(input, ['--need', '100000'], unmeasurable(home));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, '', input.tool_input.command);
    assert.equal(fs.existsSync(queueOf(home)), false, input.tool_input.command);
  }
});

test('anything else around a turns.mjs call goes through the keyword check as before', (t) => {
  const script = 'node "$KAIZEN_ROOT/tools/memcheck/turns.mjs"';
  const set = `${script} set S2 --state pause --reason "the playwright run goes first"`;
  for (const command of [
    `${set} && npm test`,
    `${set}; npm test`,
    `${set}\nnpm test`,
    `${set} | tsc`,
    `${set} > npm test`,
    `${set} & npm test`,
    `${script} set S2 --state pause --reason "$(npm test)"`,
    `${script} set S2 --state pause --reason "\`npm test\`"`,
    `${script} set S2 --state pause --reason "a \\" ; npm test #"`,
    `${script} set S2 --state pause --reason $(npm test)`,
    `${script} set S2 --state pause --reason "one\nnpm test"`,
    `${script} show (npm test)`,
    `${script} run npm test`,
    `cd x && ${set}`,
    'node --test "$KAIZEN_ROOT/tools/memcheck/turns.mjs" show',
    'node tools/other.mjs show "npm test"',
  ]) {
    const home = freshHome(t);
    const r = run(bash(command), ['--need', '100000'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '300' }));
    assert.equal(JSON.parse(r.stdout || '{}').hookSpecificOutput?.permissionDecision, 'deny', command);
  }
});

test('a turns.mjs call that a shell could split or expand into a second command is not light', (t) => {
  const bashCall = 'node "$KAIZEN_ROOT/tools/memcheck/turns.mjs"';
  const psCall = 'node "$env:KAIZEN_ROOT/tools/memcheck/turns.mjs"';
  for (const input of [
    // Bash 5.3 runs the command inside these braces, also from within double quotes.
    bash(`${bashCall} show "\${ npm test; }"`),
    bash(`${bashCall} show "\${| npm test; }"`),
    bash(`${bashCall} show "\${x:-\${ npm test; }}"`),
    bash('node "${ npm test; }/turns.mjs" show'),
    // PowerShell closes a quoted string on a typographic quote too.
    ...['\u201c', '\u201d', '\u201e'].map((q) => powershell(`${psCall} show "a${q} ; npm test ; ${q}b"`)),
    ...['\u2018', '\u2019', '\u201a', '\u201b'].map((q) => powershell(`${psCall} show 'a${q} ; npm test ; ${q}b'`)),
    powershell('node "a\u201d ; npm test ; \u201c/turns.mjs" show'),
    powershell("node 'a\u2019 ; npm test ; \u2018/turns.mjs' show"),
    // After --% PowerShell stops reading quotes, and @ splats or opens a here-string.
    powershell(`${psCall} show --% 'a | npm test #'`),
    powershell(`${psCall} clear @jest`),
  ]) {
    const home = freshHome(t);
    const r = run(input, ['--need', '100000'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '300' }));
    assert.equal(JSON.parse(r.stdout || '{}').hookSpecificOutput?.permissionDecision, 'deny', `${input.tool_name}: ${input.tool_input.command}`);
  }
});

test('the forms the coordinator uses stay light: the Kaizen path of each shell and a reason with accents', (t) => {
  const reason = '--reason "\u00bfva primero la suite de playwright? s\u00ed, est\u00e1 en revisi\u00f3n"';
  for (const input of [
    bash(`node "$KAIZEN_ROOT/tools/memcheck/turns.mjs" set S2 --state wait ${reason}`),
    powershell(`node "$env:KAIZEN_ROOT/tools/memcheck/turns.mjs" set S2 --state wait ${reason}`),
    bash('node "$KAIZEN_ROOT/tools/memcheck/turns.mjs" show --json'),
    powershell('node "$env:KAIZEN_ROOT/tools/memcheck/turns.mjs" release'),
  ]) {
    const home = freshHome(t);
    const r = run(input, ['--need', '100000'], unmeasurable(home));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, '', input.tool_input.command);
    assert.equal(fs.existsSync(queueOf(home)), false, input.tool_input.command);
  }
});

test('a reading taken before another job was admitted is not used: the final one carries the current reservation', async (t) => {
  const home = freshHome(t);
  const { file, e } = fixedFile(home, '4', { KAIZEN_MEMCHECK_DEADLINE_MS: '6000', KAIZEN_RAMQUEUE_GRACE_MS: '60000' });
  const pending = runAsync(call('s1'), ['--need', '6'], e);
  await ticketAppears(home);
  await sleepMs(700); // a few low readings at the head of the line
  // The lease goes first: with the grace window open the waiter cannot be admitted on the recovered memory.
  seed(home, 'z-other', { session: 'other', needGb: 2, admittedAt: Date.now(), ttlMs: 7200000 });
  fs.writeFileSync(file, '12');
  const reason = reasonOf(await pending);
  assert.match(reason, /Memory is enough now \(12 GB free, fixed test reading, 2 GB of it reserved for jobs admitted less than 5 min ago, this work needs 6 GB\)/);
  assert.doesNotMatch(reason, /coordinat/i, reason);
  assert.equal(causeOf(home), 'queue');
});

// Runs the hook with `statements` executed inside it each time it takes a memory reading, before the reading file is read.
const runOnMeasure = (home, statements, input, args, e) => {
  const preload = path.join(home, 'on-measure.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');
const real = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  if (file === process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE && new Error().stack.includes('ramMeasure')) { ${statements} }
  return real.call(this, file, ...rest);
};
`);
  return spawnSync(process.execPath, ['--require', preload, script, ...args], { input: JSON.stringify(input), encoding: 'utf8', env: e });
};
const pauseNow = (home, session) => {
  fs.mkdirSync(path.dirname(turnsOf(home)), { recursive: true });
  const prepared = path.join(home, 'prepared.json');
  fs.writeFileSync(prepared, JSON.stringify({ version: 1, coordinator: null, updatedAt: 0, sessions: [paused(session)] }));
  return `fs.copyFileSync(${JSON.stringify(prepared)}, ${JSON.stringify(turnsOf(home))});`;
};

test('a pause set while a measurement fails is not skipped by the fail-open', (t) => {
  const home = freshHome(t);
  const { e } = fixedFile(home, 'error');
  const r = runOnMeasure(home, pauseNow(home, 's1'), call('s1'), ['--need', '6'], e);
  assert.match(reasonOf(r), /The session coordinator "Hub" paused this session\./);
  assert.equal(r.stderr, '');
  assert.equal(causeOf(home), 'paused');
  assert.deepEqual(ticketsIn(home), []);
});

test('a pause set during the last reading of a waiter gives the pause deny', (t) => {
  const home = freshHome(t);
  seed(home, 'a-ahead', { session: 'ahead-session' });
  const { e } = fixedFile(home, '50', { KAIZEN_MEMCHECK_DEADLINE_MS: '600' });
  const r = runOnMeasure(home, pauseNow(home, 's1'), call('s1'), ['--need', '6'], e);
  assert.match(reasonOf(r), /The session coordinator "Hub" paused this session\./);
  assert.equal(causeOf(home), 'paused');
});

test('turns that cannot be read after a failed measurement leave the fail-open as it was', (t) => {
  const home = freshHome(t);
  const { e } = fixedFile(home, 'error');
  const r = runOnMeasure(home, `fs.mkdirSync(${JSON.stringify(turnsOf(home))}, { recursive: true });`, call('s1'), ['--need', '6'], e);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /measurement failed, not blocking/);
});

const SKILL_LIFTS = 'No live session coordinates now. A subagent or a hub worker pane never coordinates: it reports this denial to its parent or hub. Otherwise, run the `coordinador` skill now: it can lift the pause.';

test('the pause names who set it, and says who can lift it when that is no longer the same session', (t) => {
  const old = { session: 'old-session', name: 'Old "Hub"' };
  const pausedBy = (home, by, coordinator) => {
    writeTurns(home, { coordinator, sessions: [paused('s-p', { by })] });
  };
  const deniedWith = (led, by) => {
    const { home, e } = led ? coordinated(t) : { home: freshHome(t) };
    pausedBy(home, by, led ? hub : null);
    return reasonOf(run(call('s-p'), ['--need', '0'], e ?? withEnv(home)));
  };

  const taken = deniedWith(true, old);
  assert.ok(taken.startsWith(`The session coordinator ${JSON.stringify(old.name)} paused this session.`), taken);
  assert.ok(taken.endsWith(' The coordinator now is "Hub": ask it for the turn.'), taken);

  const same = deniedWith(true, { session: COORD, name: 'Hub' });
  assert.ok(same.startsWith('The session coordinator "Hub" paused this session.'), same);
  assert.ok(same.endsWith('Do not retry until the coordinator gives this session the turn.'), same);

  const gone = deniedWith(false, old);
  assert.ok(gone.startsWith(`The session coordinator ${JSON.stringify(old.name)} paused this session.`), gone);
  assert.ok(gone.endsWith(` ${SKILL_LIFTS}`), gone);

  for (const [led, tail] of [[true, 'The coordinator now is "Hub": ask it for the turn.'], [false, SKILL_LIFTS]]) {
    const unsigned = deniedWith(led, null);
    assert.ok(unsigned.startsWith('This session is paused. Reason: "company work goes first".'), unsigned);
    assert.ok(unsigned.endsWith(` ${tail}`), unsigned);
  }
});

test('the run line of a denied call says why with one fixed word; an admitted one says nothing', (t) => {
  const causes = [];
  const record = (home, input, need, e) => {
    reasonOf(run(input, ['--need', need], e));
    const [line] = runLines(home);
    assert.equal('reason' in line, false, 'no free text');
    causes.push(line.cause);
  };
  let home = freshHome(t);
  writeTurns(home, { sessions: [paused('s1')] });
  record(home, call('s1'), '0', withEnv(home));
  home = freshHome(t);
  record(home, call('s1'), '100000', withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '30000', KAIZEN_MEMCHECK_EARLY_STOP_MS: '200' }));
  home = freshHome(t);
  record(home, call('s1'), '100000', withEnv(home));
  home = freshHome(t);
  seed(home, 'a-lease', { session: 's1', admittedAt: Date.now() - 60000, ttlMs: 7200000 });
  record(home, call('s1'), '0', withEnv(home));
  home = freshHome(t);
  seed(home, 'a-ahead', { session: 'ahead-session' });
  record(home, call('s1'), '0', withEnv(home));
  assert.deepEqual(causes, ['paused', 'early-stop', 'memory', 'session', 'queue']);
  home = freshHome(t);
  run(call('s1'), ['--need', '0'], withEnv(home));
  assert.equal('cause' in runLines(home)[0], false);
});

test('a waiter that never reached the head is judged with the reservation: short of it, coordination; enough, none', (t) => {
  for (const [need, short] of [['7', true], ['6', false]]) {
    const home = freshHome(t);
    seed(home, 'a-lease', { session: 'other', admittedAt: Date.now() - 30000, ttlMs: 7200000, needGb: 6 });
    seed(home, 'b-ahead', { session: 'ahead-session' });
    const reason = reasonOf(run(call('s1'), ['--need', need], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '12' })));
    assert.match(reason, /12 GB free.*fixed test reading/);
    assert.match(reason, /6 GB of it reserved for jobs admitted less than 5 min ago/);
    if (short) {
      assert.match(reason, /Memory is low/);
      assert.ok(reason.endsWith(LAUNCH), reason);
    } else {
      assert.match(reason, /Memory is enough now/);
      assert.doesNotMatch(reason, /coordinat/i);
    }
  }
});

// ---- the run line of a waiting call ----------------------------------------------------------------------------------

test('a hook killed while it waits still leaves one run line, with its tool_use_id', async (t) => {
  const home = freshHome(t);
  const p = spawn(process.execPath, [script, '--need', '100000'], { env: withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '30000' }), stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => p.kill('SIGKILL'));
  const closed = new Promise((resolve) => p.on('close', resolve));
  p.stdin.end(JSON.stringify(call('s-k')));
  await ticketAppears(home);
  assert.equal(ticketsIn(home).length, 1, 'waiting');
  p.kill('SIGKILL');
  await closed;
  const lines = allRunLines(home);
  assert.deepEqual(lines.map((l) => [l.component, l.session, l.toolUseId, l.queue]), [['memcheck-hook', 's-k', 'toolu_s-k', 'waiting']]);
});

test('a call that waits and ends leaves the waiting line and then the exit line, with the same ids', async (t) => {
  const home = freshHome(t);
  const file = path.join(home, 'free-gb.txt');
  fs.writeFileSync(file, '1');
  const e = withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '20000', KAIZEN_MEMCHECK_FAKE_FREE_FILE: file });
  delete e.KAIZEN_MEMCHECK_FAKE_FREE_GB;
  const pending = runAsync(call('s-w'), ['--need', '6'], e);
  await ticketAppears(home);
  fs.writeFileSync(file, '12');
  const r = await pending;
  assert.equal(r.status, 0, r.stderr);
  const lines = allRunLines(home);
  assert.deepEqual(lines.map((l) => [l.session, l.toolUseId, l.queue]), [['s-w', 'toolu_s-w', 'waiting'], ['s-w', 'toolu_s-w', 'admitted']]);
  assert.equal('waitedMs' in lines[0], false);
});

test('a call that never goes to the queue leaves exactly one run line, with no waiting line', (t) => {
  const cases = [
    ['a light call', { ...bash('ls'), session_id: 's-l', tool_use_id: 'toolu_l' }, undefined],
    ['input that cannot be read', 'not json', undefined],
    ['a paused call', call('s-p'), 'denied'],
  ];
  for (const [name, input, queue] of cases) {
    const home = freshHome(t);
    writeTurns(home, { sessions: [paused('s-p')] });
    run(input, ['--need', '100000'], withEnv(home));
    assert.deepEqual(allRunLines(home).map((l) => [l.component, l.queue]), [['memcheck-hook', queue]], name);
  }
});

test('a hook killed before it joins the queue has already left its waiting line', async (t) => {
  const home = freshHome(t);
  fs.mkdirSync(queueOf(home), { recursive: true });
  fs.writeFileSync(path.join(queueOf(home), 'queue.lock'), 'someone.else'); // fresh: the hook cannot take a ticket while it is there
  const p = spawn(process.execPath, [script, '--need', '0'], { env: withEnv(home), stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => p.kill('SIGKILL'));
  const closed = new Promise((resolve) => p.on('close', resolve));
  p.stdin.end(JSON.stringify(call('s-q')));
  for (let i = 0; i < 200 && !allRunLines(home).length; i++) await sleepMs(50);
  p.kill('SIGKILL');
  await closed;
  assert.equal(ticketsIn(home).length, 0, 'no ticket was taken');
  assert.deepEqual(allRunLines(home).map((l) => [l.toolUseId, l.queue]), [['toolu_s-q', 'waiting']]);
});

// ---- a call that another hook of the same call already denied ---------------------------------------------------------

const runLog = (home) => path.join(home, 'logs', 'runs.jsonl');
// A run row as another guard writes it: the same keys, in the same order, as logRun.
const guardRow = (toolUseId, verdict = 'deny', component = 'danger-guard') => JSON.stringify({ time: new Date().toISOString(), session: 's1', component, toolUseId, ms: 120, verdict });
const appendLog = (home, ...lines) => {
  fs.mkdirSync(path.dirname(runLog(home)), { recursive: true });
  fs.appendFileSync(runLog(home), lines.map((line) => `${line}\n`).join(''));
};
const ownRows = (home) => runLines(home).filter((l) => l.component === 'memcheck-hook');
const admissionTaken = (home) => fs.existsSync(path.join(queueOf(home), 'meta.json'));
const lease = (home, name, toolUseId, over = {}) => seed(home, name, { session: 's1', toolUseId, admittedAt: Date.now() - 60000, ttlMs: 7200000, ...over });
const assertSilent = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
};

test('a waiting call that another hook denies leaves the queue with no output, and its run line has its own outcome', async (t) => {
  const home = freshHome(t);
  const pending = runAsync(call('s1'), ['--need', '100000'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '30000' }));
  await ticketAppears(home);
  assert.equal(ticketsIn(home).length, 1, 'waiting');
  const at = Date.now();
  appendLog(home, guardRow('toolu_s1'));
  const r = await pending;
  assertSilent(r);
  assert.ok(r.at - at < 15000, `took ${r.at - at} ms`);
  assert.deepEqual(ticketsIn(home), []);
  const [line] = ownRows(home);
  assert.equal(line.queue, 'denied-elsewhere');
  assert.equal(typeof line.waitedMs, 'number');
  assert.equal('cause' in line, false);
});

test('a call already denied by another hook takes no turn from an empty queue: no lease, no admission time', (t) => {
  for (const input of [call('s1'), { ...agent, session_id: 's1', tool_use_id: 'toolu_s1' }]) {
    const home = freshHome(t);
    appendLog(home, guardRow('toolu_s1'));
    assertSilent(run(input, ['--need', '0'], withEnv(home)));
    assert.deepEqual(ticketsIn(home), [], input.tool_name);
    assert.equal(admissionTaken(home), false, input.tool_name);
    assert.deepEqual(ownRows(home).map((l) => l.queue), ['denied-elsewhere'], input.tool_name);
  }
});

test('a deny written while the memory is measured stops the admission before it is committed', (t) => {
  const home = freshHome(t);
  const { e } = fixedFile(home, '50');
  fs.mkdirSync(path.dirname(runLog(home)), { recursive: true });
  const write = `fs.appendFileSync(${JSON.stringify(runLog(home))}, ${JSON.stringify(`${guardRow('toolu_s1')}\n`)});`;
  assertSilent(runOnMeasure(home, write, call('s1'), ['--need', '6'], e));
  assert.deepEqual(ticketsIn(home), []);
  assert.equal(admissionTaken(home), false);
  assert.deepEqual(ownRows(home).map((l) => l.queue), ['denied-elsewhere']);
});

test('only a deny of another component for this tool_use_id counts: anything else leaves the call admitted', (t) => {
  for (const [name, line] of [
    ['allow', guardRow('toolu_s1', 'allow')],
    ['ask', guardRow('toolu_s1', 'ask')],
    ['info', guardRow('toolu_s1', 'info')],
    ['would-deny of log mode', guardRow('toolu_s1', 'would-deny')],
    ['an allow whose row says "deny" in another field', JSON.stringify({ ...JSON.parse(guardRow('toolu_s1', 'allow')), rule: 'deny' })],
    ['no row for this call', guardRow('toolu_other')],
    ['a row without a tool_use_id', guardRow(null)],
    ['its own component', guardRow('toolu_s1', 'deny', 'memcheck-hook')],
    ['a damaged line', guardRow('toolu_s1').slice(0, -5)],
  ]) {
    const home = freshHome(t);
    appendLog(home, line);
    assertSilent(run(call('s1'), ['--need', '0'], withEnv(home)));
    assert.equal(ticketsIn(home).filter((x) => x.admittedAt != null).length, 1, name);
  }
});

test('a lease of the same session whose call was denied is released and the waiter is admitted', (t) => {
  for (const background of [false, true]) {
    const home = freshHome(t);
    lease(home, 'a-lost', 'toolu_lost', { background });
    appendLog(home, guardRow('toolu_lost'));
    const r = run(call('s1'), ['--need', '0'], withEnv(home));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '', `background ${background}`);
    assert.match(r.stderr, /^memcheck-hook: waited \d+s in the RAM queue\r?\n$/);
    assert.deepEqual(ticketsIn(home).map((x) => x.toolUseId), ['toolu_s1']);
  }
});

test('a lease of another session is kept, whatever the run log says about its call', (t) => {
  const home = freshHome(t);
  lease(home, 'a-own', 'toolu_own');
  lease(home, 'b-other', 'toolu_other', { session: 'other' });
  appendLog(home, guardRow('toolu_other'));
  assert.match(reasonOf(run(call('s1'), ['--need', '0'], withEnv(home))), /position 1 of 1 waiting/);
  assert.deepEqual(ticketsIn(home).map((x) => x.id), ['a-own', 'b-other']);
});

test('a lease whose call has an allow, an ask, a would-deny, a row with no tool_use_id or no row is kept', (t) => {
  for (const [name, lines] of [
    ['allow', [guardRow('toolu_own', 'allow')]],
    ['ask', [guardRow('toolu_own', 'ask')]],
    ['would-deny', [guardRow('toolu_own', 'would-deny')]],
    ['no tool_use_id', [guardRow(null)]],
    ['no row', []],
  ]) {
    const home = freshHome(t);
    lease(home, 'a-own', 'toolu_own');
    appendLog(home, ...lines);
    assert.match(reasonOf(run(call('s1'), ['--need', '0'], withEnv(home))), /this session already runs heavy work/, name);
    assert.deepEqual(ticketsIn(home).map((x) => x.id), ['a-own'], name);
  }
});

test('a missing, damaged or unreadable run log behaves as before: the call is admitted, a lease is kept', (t) => {
  for (const [name, damage] of [
    ['missing', () => {}],
    ['damaged', (home) => appendLog(home, '{ nope "deny" toolu_own toolu_s1', 'null', '"deny"', '{"verdict":"deny"')],
    ['a folder in its place', (home) => fs.mkdirSync(runLog(home), { recursive: true })],
  ]) {
    const free = freshHome(t);
    damage(free);
    const admitted = run(call('s1'), ['--need', '0'], withEnv(free));
    assert.equal(admitted.status, 0, admitted.stderr);
    assert.equal(admitted.stdout, '', name);
    assert.equal(ticketsIn(free).length, 1, name);

    const home = freshHome(t);
    lease(home, 'a-own', 'toolu_own');
    damage(home);
    assert.match(reasonOf(run(call('s1'), ['--need', '0'], withEnv(home))), /this session already runs heavy work/, name);
    assert.deepEqual(ticketsIn(home).map((x) => x.id), ['a-own'], name);
  }
});

test('each look reads the last 1 MiB of the run log: a deny row inside it counts, one before it does not', (t) => {
  const filler = `${guardRow('toolu_filler', 'allow')}\n`;
  const block = filler.repeat(Math.ceil((1024 * 1024) / filler.length));
  for (const [name, content, queueWord] of [
    ['inside', `${block}${guardRow('toolu_s1')}\n`, 'denied-elsewhere'],
    ['deep inside', `${block}${guardRow('toolu_s1')}\n${filler.repeat(Math.floor((900 * 1024) / filler.length))}`, 'denied-elsewhere'],
    ['before', `${guardRow('toolu_s1')}\n${block}`, 'admitted'],
  ]) {
    const home = freshHome(t);
    fs.mkdirSync(path.dirname(runLog(home)), { recursive: true });
    fs.writeFileSync(runLog(home), content);
    assertSilent(run(call('s1'), ['--need', '0'], withEnv(home)));
    // Only the end of the log is parsed here too: the filler rows are not this call.
    const own = fs.readFileSync(runLog(home), 'utf8').split('\n').filter((l) => l.includes('"memcheck-hook"')).map((l) => JSON.parse(l));
    assert.equal(own.at(-1).queue, queueWord, name);
  }
});

test('a run log that cannot be opened changes nothing: the call is admitted with its lease', (t) => {
  const home = freshHome(t);
  const preload = path.join(home, 'busy.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');
const real = fs.openSync;
fs.openSync = function (file, flags, ...rest) {
  if (flags === 'r' && String(file).endsWith('runs.jsonl')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
  return real.call(this, file, flags, ...rest);
};
`);
  assertSilent(spawnSync(process.execPath, ['--require', preload, script, '--need', '0'], { input: JSON.stringify(call('s1')), encoding: 'utf8', env: withEnv(home) }));
  assert.equal(ticketsIn(home).filter((x) => x.admittedAt != null).length, 1);
});

test('a damaged line does not hide a later deny', (t) => {
  const home = freshHome(t);
  appendLog(home, '{ nope "deny"', guardRow('toolu_s1'));
  assertSilent(run(call('s1'), ['--need', '0'], withEnv(home)));
  assert.deepEqual(ticketsIn(home), []);
});

test('a call with no tool_use_id is not matched by a deny row with none', (t) => {
  const home = freshHome(t);
  appendLog(home, guardRow(null));
  assertSilent(run({ ...call('s1'), tool_use_id: null }, ['--need', '0'], withEnv(home)));
  assert.equal(ticketsIn(home).length, 1);
});

test('the run line of a call that gave back lost leases says how many, whatever its outcome', (t) => {
  for (const [name, ids, need, queueWord] of [
    ['one lease, then admitted', ['toolu_lost'], '0', 'admitted'],
    ['two leases', ['toolu_lost', 'toolu_lost_too'], '0', 'admitted'],
    ['one lease, then denied for memory', ['toolu_lost'], '100000', 'denied'],
  ]) {
    const home = freshHome(t);
    ids.forEach((id, i) => lease(home, `a-lost-${i}`, id));
    appendLog(home, ...ids.map((id) => guardRow(id)));
    const r = run(call('s1'), ['--need', need], withEnv(home));
    assert.equal(r.status, 0, r.stderr);
    const [line] = ownRows(home);
    assert.equal(line.queue, queueWord, name);
    assert.strictEqual(line.released, ids.length, name);
  }
});

test('the run line of a call that gave back no lease has no released field', (t) => {
  for (const [name, arrange] of [
    ['no lease at all', () => {}],
    ['a lease that is kept', (home) => lease(home, 'a-own', 'toolu_own')],
  ]) {
    const home = freshHome(t);
    arrange(home);
    const r = run(call('s1'), ['--need', '0'], withEnv(home));
    assert.equal(r.status, 0, r.stderr);
    const [line] = ownRows(home);
    assert.equal('released' in line, false, name);
  }
});

test('a call that gave back a lost lease and is then denied by another hook still says how many', async (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  appendLog(home, guardRow('toolu_lost'));
  const pending = runAsync(call('s1'), ['--need', '100000'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '30000' }));
  const lost = path.join(queueOf(home), 'a-lost.json');
  for (let i = 0; i < 200 && fs.existsSync(lost); i++) await sleepMs(50);
  appendLog(home, guardRow('toolu_s1'));
  assertSilent(await pending);
  const [line] = ownRows(home);
  assert.equal(line.queue, 'denied-elsewhere');
  assert.strictEqual(line.released, 1);
});

test('a call that gave back a lost lease and then failed open still says how many', (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost', { background: true });
  appendLog(home, guardRow('toolu_lost'));
  // The failure comes at the attempt after the release: the budget must not run out first on a loaded machine.
  assert.equal(run(call('s1'), ['--need', '0'], { ...unmeasurable(home), KAIZEN_MEMCHECK_DEADLINE_MS: '30000' }).status, 0);
  const [line] = ownRows(home);
  assert.equal(line.queue, 'open');
  assert.strictEqual(line.released, 1);
});

// ---- the run line of a release ---------------------------------------------------------------------------------------

const hookRows = (home) => allRunLines(home).filter((l) => l.component === 'memcheck-hook');
// A release and the admission after it take two attempts: an explicit budget keeps a loaded machine from ending the wait between them.
const budget = (ms) => ({ KAIZEN_MEMCHECK_DEADLINE_MS: String(ms) });
// Runs the hook with a preload that changes what its file system calls do.
const runWithPreload = (home, source, ms) => {
  const preload = path.join(home, 'preload.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');\n${source}\n`);
  return spawnSync(process.execPath, ['--require', preload, script, '--need', '0'], { input: JSON.stringify(call('s1')), encoding: 'utf8', env: withEnv(home, budget(ms)) });
};

test('a hook killed after it released a lost lease has already left a row for the release', async (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  appendLog(home, guardRow('toolu_lost'));
  const p = spawn(process.execPath, [script, '--need', '100000'], { env: withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '30000' }), stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => p.kill('SIGKILL'));
  const closed = new Promise((resolve) => p.on('close', resolve));
  p.stdin.end(JSON.stringify(call('s1')));
  const lost = path.join(queueOf(home), 'a-lost.json');
  for (let i = 0; i < 200 && fs.existsSync(lost); i++) await sleepMs(50);
  assert.equal(fs.existsSync(lost), false, 'the lost lease was released');
  // The next attempt refreshes the heartbeat: by then whatever the release writes is on disk.
  const beat = ticketsIn(home)[0].heartbeatAt;
  for (let i = 0; i < 200 && ticketsIn(home)[0].heartbeatAt === beat; i++) await sleepMs(50);
  p.kill('SIGKILL');
  await closed;
  assert.deepEqual(hookRows(home).map((l) => [l.session, l.toolUseId, l.queue]), [['s1', 'toolu_s1', 'waiting'], ['s1', 'toolu_lost', 'released']], fs.readFileSync(runLog(home), 'utf8'));
});

test('each released lease leaves its own row with the id of its call, before the exit row that counts them', (t) => {
  for (const [name, denied, kept, exit] of [
    ['one lease', ['toolu_lost'], [], ['admitted', 1]],
    ['the leases of two calls', ['toolu_lost', 'toolu_lost_too'], [], ['admitted', 2]],
    ['two leases of one call', ['toolu_lost', 'toolu_lost'], [], ['admitted', 2]],
    ['one released and one kept', ['toolu_lost'], ['toolu_own'], ['denied', 1]],
  ]) {
    const home = freshHome(t);
    [...denied, ...kept].forEach((id, i) => lease(home, `a-lease-${i}`, id));
    appendLog(home, ...[...new Set(denied)].map((id) => guardRow(id)));
    const r = run(call('s1'), ['--need', '0'], withEnv(home, budget(kept.length ? 4000 : 30000)));
    assert.equal(r.status, 0, r.stderr);
    const rows = hookRows(home).filter((l) => l.queue !== 'waiting');
    assert.deepEqual(rows.map((l) => [l.session, l.toolUseId, l.queue, l.released]), [...denied.map((id) => ['s1', id, 'released', undefined]), ['s1', 'toolu_s1', ...exit]], name);
  }
});

// Makes the removal of these lease files throw, for as many attempts as given, and writes one line for each attempt that threw.
const failingRemoval = (home, attempts) => `const real = fs.rmSync;
const left = ${JSON.stringify(attempts)};
fs.rmSync = function (file, ...rest) {
  const name = require('node:path').basename(String(file));
  if (left[name] === undefined || left[name]-- === 0) return real.call(this, file, ...rest);
  fs.appendFileSync(${JSON.stringify(path.join(home, 'thrown.txt'))}, name + '\\n');
  throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
};`;
const thrownFor = (home, name) => fs.readFileSync(path.join(home, 'thrown.txt'), 'utf8').split('\n').filter((l) => l === name).length;

test('a release that throws at every poll leaves one row that says so and changes nothing else', (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  appendLog(home, guardRow('toolu_lost'));
  const r = runWithPreload(home, failingRemoval(home, { 'a-lost.json': -1 }), 4000);
  assert.match(reasonOf(r), /this session already runs heavy work/);
  assert.equal(r.stderr, '');
  assert.deepEqual(ticketsIn(home).map((x) => x.id), ['a-lost']);
  assert.ok(thrownFor(home, 'a-lost.json') > 1, 'the release is still retried');
  const rows = hookRows(home).filter((l) => l.queue !== 'waiting');
  assert.deepEqual(rows.map((l) => [l.session, l.toolUseId, l.queue, l.reason, l.cause]), [['s1', 'toolu_lost', 'release-failed', 'EPERM', undefined], ['s1', 'toolu_s1', 'denied', undefined, 'session']], fs.readFileSync(runLog(home), 'utf8'));
  assert.equal('released' in rows.at(-1), false);
});

test('a second lease whose release throws leaves its own row', (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  lease(home, 'b-lost', 'toolu_lost_too');
  appendLog(home, guardRow('toolu_lost'), guardRow('toolu_lost_too'));
  // A failed release does not end the attempt: the second lease is reached while the first one still fails.
  const r = runWithPreload(home, failingRemoval(home, { 'a-lost.json': 3, 'b-lost.json': -1 }), 8000);
  assert.match(reasonOf(r), /this session already runs heavy work/);
  assert.deepEqual(ticketsIn(home).map((x) => x.id), ['b-lost']);
  assert.ok(thrownFor(home, 'b-lost.json') > 1, 'the release is still retried');
  const rows = hookRows(home).filter((l) => l.queue !== 'waiting');
  assert.deepEqual(rows.map((l) => [l.toolUseId, l.queue, l.released]), [['toolu_lost', 'release-failed', undefined], ['toolu_lost_too', 'release-failed', undefined], ['toolu_lost', 'released', undefined], ['toolu_s1', 'denied', 1]], fs.readFileSync(runLog(home), 'utf8'));
});

test('a run log that cannot be written does not stop a release: the lease is given back and the call is admitted', (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  appendLog(home, guardRow('toolu_lost'));
  const r = runWithPreload(home, `const real = fs.appendFileSync;
fs.appendFileSync = function (file, ...rest) {
  if (String(file).endsWith('runs.jsonl')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
  return real.call(this, file, ...rest);
};`, 30000);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /memcheck-hook: cannot write the run log: EACCES/);
  assert.deepEqual(ticketsIn(home).map((x) => x.toolUseId), ['toolu_s1']);
});

// The rows are keyed by the released call, not by the lease: the queue gives back by call id, and in every state the hooks produce a
// call holds one lease. Two leases under one id are seeded by hand here: the one removed just before the throw gets no row and no count.
test('two leases of one call, the second removal failing once: one failure row and one release row for the call', (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  lease(home, 'b-lost', 'toolu_lost');
  appendLog(home, guardRow('toolu_lost'));
  const r = runWithPreload(home, failingRemoval(home, { 'b-lost.json': 1 }), 30000);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(thrownFor(home, 'b-lost.json'), 1);
  assert.deepEqual(ticketsIn(home).map((x) => x.toolUseId), ['toolu_s1']);
  const rows = hookRows(home).filter((l) => l.queue !== 'waiting');
  assert.deepEqual(rows.map((l) => [l.toolUseId, l.queue, l.released]), [['toolu_lost', 'release-failed', undefined], ['toolu_lost', 'released', undefined], ['toolu_s1', 'admitted', 1]], fs.readFileSync(runLog(home), 'utf8'));
});

test('the reason of a failed release is cut to 200 characters', (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  appendLog(home, guardRow('toolu_lost'));
  const r = runWithPreload(home, `const real = fs.rmSync;
let left = 1;
fs.rmSync = function (file, ...rest) {
  if (String(file).endsWith('a-lost.json') && left-- > 0) throw new Error('E'.repeat(500));
  return real.call(this, file, ...rest);
};`, 30000);
  assert.equal(r.status, 0, r.stderr);
  const failed = hookRows(home).filter((l) => l.queue === 'release-failed');
  assert.deepEqual(failed.map((l) => l.reason), ['E'.repeat(200)]);
});

// A lease can end between the look at the queue and its release: here the second lost lease goes away while the first is removed.
test('a release that gives back nothing leaves no row', (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  lease(home, 'b-lost', 'toolu_lost_too');
  appendLog(home, guardRow('toolu_lost'), guardRow('toolu_lost_too'));
  const r = runWithPreload(home, `const path = require('node:path');
const real = fs.rmSync;
fs.rmSync = function (file, ...rest) {
  if (path.basename(String(file)) === 'a-lost.json') real.call(this, path.join(path.dirname(String(file)), 'b-lost.json'), ...rest);
  return real.call(this, file, ...rest);
};`, 30000);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ticketsIn(home).map((x) => x.toolUseId), ['toolu_s1']);
  const rows = hookRows(home).filter((l) => l.queue !== 'waiting');
  assert.deepEqual(rows.map((l) => [l.toolUseId, l.queue, l.released]), [['toolu_lost', 'released', undefined], ['toolu_s1', 'admitted', 1]], fs.readFileSync(runLog(home), 'utf8'));
});

// ---- a lease whose call already has its result in a transcript ---------------------------------------------------------

const DENIAL = 'Permission for this command was denied by a built-in Claude Code safety check';
const resultRow = (id, { error = false, content = error ? DENIAL : 'done', type = 'user' } = {}) => JSON.stringify({
  type, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(error ? { is_error: true } : {}) }] },
});
const writeRows = (file, ...lines) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((line) => `${line}\n`).join(''));
  return file;
};
// The transcripts of session s1 as the app lays them out: the main one, and one file for each subagent in a folder beside it.
const transcriptsIn = (home) => ({
  main: path.join(home, 'projects', 's1.jsonl'),
  agent: (id) => path.join(home, 'projects', 's1', 'subagents', `agent-${id}.jsonl`),
});
const waitingCall = (home, transcript) => run({ ...call('s1'), transcript_path: transcript }, ['--need', '0'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '5000' }));
const stays = (home, transcript, name) => {
  assert.match(reasonOf(run({ ...call('s1'), transcript_path: transcript }, ['--need', '0'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '800' }))), /this session already runs heavy work/, name);
  assert.equal(ticketsIn(home).filter((x) => x.toolUseId === 'toolu_old').length, 1, name);
};
const released = (home, transcript, name) => {
  const r = waitingCall(home, transcript);
  assert.equal(r.status, 0, `${name}: ${r.stderr}`);
  assert.equal(r.stdout, '', name);
  assert.deepEqual(ticketsIn(home).map((x) => x.toolUseId), ['toolu_s1'], name);
  assert.deepEqual(hookRows(home).filter((l) => l.queue !== 'waiting').map((l) => [l.toolUseId, l.queue, l.released]), [['toolu_old', 'released', undefined], ['toolu_s1', 'admitted', 1]], name);
};
const held = (t, over) => {
  const home = freshHome(t);
  lease(home, 'a-old', 'toolu_old', over);
  return { home, ...transcriptsIn(home) };
};

test('a foreground lease whose call has any result in the transcript is given back: denied or finished', (t) => {
  for (const [name, error] of [['denied', true], ['finished', false]]) {
    const { home, main } = held(t);
    writeRows(main, resultRow('toolu_old', { error }));
    released(home, main, name);
  }
});

test('a foreground lease with no result stays', (t) => {
  const { home, main } = held(t);
  writeRows(main, resultRow('toolu_other', { error: true }), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_old', name: 'Bash' }] } }));
  stays(home, main);
});

test('a background lease stays after its first answer, and is given back when the result is an error', (t) => {
  const ran = held(t, { background: true });
  writeRows(ran.main, resultRow('toolu_old', { content: 'Command running in background' }));
  stays(ran.home, ran.main);
  const denied = held(t, { background: true });
  writeRows(denied.main, resultRow('toolu_old', { error: true }));
  released(denied.home, denied.main, 'error');
});

test('an id only quoted inside another result, or in a row of another type, gives nothing back', (t) => {
  const { home, main } = held(t);
  writeRows(main,
    resultRow('toolu_other', { content: `{"type":"tool_result","tool_use_id":"toolu_old"} ${DENIAL}` }),
    resultRow('toolu_other', { content: [{ type: 'tool_result', tool_use_id: 'toolu_old', is_error: true }] }),
    resultRow('toolu_old', { error: true, type: 'api-request-blob' }),
    resultRow('toolu_old', { error: true, type: 'assistant' }),
    JSON.stringify({ type: 'user', message: { content: 'the call toolu_old has a "tool_result"' } }),
    'null');
  stays(home, main);
});

test('a result in a subagent transcript of the session is read, whichever transcript the hook input names', (t) => {
  for (const [name, holds, named] of [
    ['a subagent file, main input', 'b', 'main'],
    ['the main file, subagent input', 'main', 'a'],
    ['another subagent file, subagent input', 'b', 'a'],
    ['the own subagent file', 'a', 'a'],
  ]) {
    const paths = held(t);
    const file = (key) => (key === 'main' ? paths.main : paths.agent(key));
    for (const key of ['main', 'a', 'b']) writeRows(file(key), ...(key === holds ? [resultRow('toolu_old', { error: true })] : []));
    released(paths.home, file(named), name);
  }
});

test('a subagent transcript last written before the lease was admitted is not read', (t) => {
  const { home, main, agent: sub } = held(t);
  writeRows(main);
  writeRows(sub('a'), resultRow('toolu_old', { error: true }));
  const before = new Date(Date.now() - 3600000);
  fs.utimesSync(sub('a'), before, before);
  stays(home, main);
});

test('a lease of another session is kept, whatever a transcript says about its call', (t) => {
  const { home, main } = held(t, { session: 'other' });
  lease(home, 'b-own', 'toolu_own');
  writeRows(main, resultRow('toolu_old', { error: true }), resultRow('toolu_own'));
  const r = waitingCall(home, main);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ticketsIn(home).map((x) => x.toolUseId), ['toolu_old', 'toolu_s1']);
});

test('a missing, damaged or unreadable transcript neither blocks nor gives a lease back', (t) => {
  for (const [name, make] of [
    ['missing', () => {}],
    ['damaged', (main) => writeRows(main, resultRow('toolu_old', { error: true }).slice(0, -3), '{')],
    ['a folder', (main) => fs.mkdirSync(main, { recursive: true })],
  ]) {
    const { home, main } = held(t);
    make(main);
    stays(home, main, name);
  }
  for (const transcript of [undefined, 42]) {
    const { home } = held(t);
    stays(home, transcript, String(transcript));
  }
});

test('a damaged line does not hide a later result', (t) => {
  const { home, main } = held(t);
  writeRows(main, '{"type":"user","message":{"content":[{"type":"tool_result"', resultRow('toolu_old', { error: true }));
  released(home, main, 'damaged first');
});

test('only the last 1 MiB of a transcript is read', (t) => {
  const filler = 'x'.repeat(1024 * 1024);
  const before = held(t);
  writeRows(before.main, resultRow('toolu_old', { error: true }), filler);
  stays(before.home, before.main);
  const inside = held(t);
  writeRows(inside.main, filler, resultRow('toolu_old', { error: true }));
  released(inside.home, inside.main, 'inside');
});

// ---- heavy processes one command starts at once ------------------------------------------------------------------------

// The need kept in the ticket of an admitted call, for a --need of 2 GB.
const needOf = (t, input, extra = {}) => {
  const home = freshHome(t);
  if (extra.config) fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify(extra.config));
  const r = run({ ...input, session_id: 's1', tool_use_id: 'toolu_n' }, ['--need', '2'], withEnv(home, { KAIZEN_MEMCHECK_FAKE_FREE_GB: '100' }));
  assert.equal(r.status, 0, r.stderr);
  return ticketsIn(home)[0]?.needGb;
};

test('a command that starts several heavy processes at once needs memory for each, up to 4', (t) => {
  for (const [command, count] of [
    ['find . -name "*.test.mjs" | xargs -P 4 -n 1 node --test', 4],
    ['ls *.mjs | xargs -P4 node --test', 4],
    ['ls | xargs --max-procs=3 node --test', 3],
    ['ls | xargs --max-procs 3 node --test', 3],
    ['ls | xargs -0 -rP 2 npx jest', 2],
    ['ls | xargs -P 0 node --test', 4],
    ['ls | xargs -P 32 node --test', 4],
    ['xargs -a jest-files.txt -P 4 npx jest', 4],
    ['xargs -P "4" node --test', 4],
    ['ls | xargs -P 4 -I "{}" ./node_modules/.bin/jest {}', 4],
    ['ls | xargs -P 2 node --test && ls | xargs -P 3 node --test', 3],
    ['{ npm test; } & { npm run build; } & wait', 2],
    ['{ cd a && npm test; } & { cd b && npm test; } & wait', 2],
    ['{ npm test; } > a.log 2>&1 & { npm run build; } &> b.log & wait', 2],
    ['for p in a b; do { cd $p && npm test; } & done; wait', 4],
    ['for f in a b; do npm test & pids+=($!); done; for p in $pids; do wait $p; done', 4],
    ['npx tsc & t=$!; npx jest & j=$!; wait $t; a=$?; wait $j; b=$?; npm run build', 2],
    ["cat list | xargs -P 2 -I{} sh -c 'cd {} && npm test'", 2],
    ['npm test & npm run build', 2],
    ['node --test a.mjs & node --test b.mjs & wait', 2],
    ['npm test &\nnpm test &\nnpm test\nwait', 3],
    ['npm test & sleep 5; npm test', 2],
    ['npm test 2>&1 & npm run build &> log', 2],
    ['for f in a b; do node --test $f & done; wait', 4],
    ['for f in a b\ndo\n  node --test "$f" &\ndone', 4],
    ['while read f; do npm test & sleep 1; done < list', 4],
    [`${'npm test & '.repeat(12)}wait`, 4],
  ]) assert.equal(needOf(t, bash(command)), 2 * count, command);
});

test('a command with one heavy process at a time keeps its need', (t) => {
  for (const command of [
    'npm test', 'npm test &', 'npm test 2>&1', 'npm run build && npm test', 'npm test &> out.log; npm run build', 'npm test >&2; npm run build',
    'npm test |& tee log; npm run build', 'npm test & wait; npm run build', 'npm test & sleep 5', 'ls | xargs -n 1 node --test',
    'npm test; ls | xargs -P 8 rm', 'git commit -m "npm test & npm test"', '# npm test & npm test\nnpm test', "npm test -- -t 'a & b'; npm run build",
    'for f in a b; do node --test $f; done; npm test &',
    'npm test & wait $!; npm run build', 'npm test & wait $a $b; npm run build', 'npm test & wait && npm run build', 'npm run build & sleep 1 && wait; npm test',
    'for f in a b; do node --test $f & wait; done', 'for f in a b; do node --test $f & wait $!; done',
    'xargs -P 8 gzip -k && npm run build', 'xargs -P 8 grep -l jest', 'ls | xargs -P 4 rm -f && npm test', 'ls | xargs -P 8 gzip -k; npm run build',
    'find . -name "*.ts" | xargs -P 8 grep -l jest', 'ls | xargs -P $(nproc) node --test', 'git commit -m "use xargs -P 4 npm test"',
  ]) assert.equal(needOf(t, bash(command)), 2, command);
  for (const command of ['& npm test', 'npm run build; & npm test', 'npm run build\n& node --test', '$r = & node --test', 'if ($x) { & npm test }; & npm test', 'npm test -- -t "a`" & b"']) {
    assert.equal(needOf(t, powershell(command)), 2, command);
  }
});

test('the multiplied need starts from the guards.json need and shows in the deny text', (t) => {
  const config = { guards: { 'memcheck-hook': { mode: 'log', need: [{ match: 'jest', gb: 3 }] } } };
  assert.equal(needOf(t, bash('ls | xargs -P 3 npx jest'), { config }), 9);
  const r = run(call('s1', 'npm test & npm test'), ['--need', '100000'], withEnv(freshHome(t)));
  assert.match(reasonOf(r), /this work needs 200000 GB/);
  assert.match(reasonOf(r), /That is 2 heavy processes at once, 100000 GB each: start fewer at once\./);
  assert.doesNotMatch(reasonOf(run(call('s1'), ['--need', '100000'], withEnv(freshHome(t)))), /heavy processes|start fewer/);
});

// ---- one release that fails ----------------------------------------------------------------------------------------------

test('a release that fails does not stop the release of the other ended calls', (t) => {
  const home = freshHome(t);
  lease(home, 'a-lost', 'toolu_lost');
  lease(home, 'b-lost', 'toolu_lost_too');
  appendLog(home, guardRow('toolu_lost'), guardRow('toolu_lost_too'));
  const r = runWithPreload(home, failingRemoval(home, { 'a-lost.json': -1 }), 4000);
  assert.match(reasonOf(r), /this session already runs heavy work/);
  assert.deepEqual(ticketsIn(home).map((x) => x.id), ['a-lost']);
  assert.deepEqual(hookRows(home).filter((l) => l.queue !== 'waiting').map((l) => [l.toolUseId, l.queue]), [['toolu_lost', 'release-failed'], ['toolu_lost_too', 'released'], ['toolu_s1', 'denied']]);
});

test('a wait ends the background work before it wherever it stands in its job, outside quotes', (t) => {
  const commands = [
    'npm test & p=$!; if ! wait $p; then echo failed; fi; npm run build',
    'npm test & if wait $!; then npm run build; fi',
    'npm test & while ! wait $!; do sleep 1; done; npm run build',
    'npm test & time wait; npm run build',
  ];
  assert.deepEqual(commands.map((c) => [c, needOf(t, bash(c))]), commands.map((c) => [c, 2]));
  assert.equal(needOf(t, bash('npm test & echo "please wait"; npm run build')), 4, 'a quoted word waits for nothing');
});

// ---- the reason a call waited for ------------------------------------------------------------------------------------

// Statements for a preload that runs them at the second memory reading of the hook.
const atSecondReading = (statements) => `if ((globalThis.readings = (globalThis.readings ?? 0) + 1) === 2) { ${statements} }`;
// Starts a waiter behind a seeded one, lets it poll, then takes the seeded one away so that it reaches the head.
const behindThenHead = async (home, e) => {
  seed(home, 'a-ahead', { session: 'ahead-session' });
  const pending = runAsync(call('s1'), ['--need', '6'], e);
  // The waiter beats its ticket at each attempt, so a later heartbeat means it has tried behind the other one.
  for (let i = 0; i < 100 && !ticketsIn(home).some((ticket) => ticket.heartbeatAt > ticket.enqueuedAt); i++) await sleepMs(100);
  fs.rmSync(path.join(queueOf(home), 'a-ahead.json'));
  return pending;
};

test('turns trace: a call that waited and was admitted keeps the last reason it waited for', async (t) => {
  const home = freshHome(t);
  const { file, e } = fixedFile(home, '1', { KAIZEN_MEMCHECK_DEADLINE_MS: '20000' });
  const preload = path.join(home, 'second-reading.cjs');
  // First it waits for its place, then for memory, which frees up at the second reading.
  fs.writeFileSync(preload, `const fs = require('node:fs');
const real = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  if (file === process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE && new Error().stack.includes('ramMeasure')) { ${atSecondReading(`fs.writeFileSync(${JSON.stringify(file)}, '12');`)} }
  return real.call(this, file, ...rest);
};
`);
  const r = await behindThenHead(home, { ...e, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  const [first, last] = allRunLines(home);
  assert.deepEqual([first.queue, 'waitedFor' in first], ['waiting', false]);
  assert.deepEqual([last.queue, last.waitedFor, 'cause' in last], ['admitted', 'memory', false]);
});

test('turns trace: a denied call keeps the last reason beside its cause, as every outcome does, and a call with no wait has none', async (t) => {
  const ended = (home) => {
    const [line] = runLines(home).filter((l) => l.component === 'memcheck-hook');
    return [line.queue, line.cause, line.waitedFor];
  };
  // What the hook runs at its second memory reading; the first one is always low.
  const after = (statements, extra) => {
    const home = freshHome(t);
    const { file, e } = fixedFile(home, '1', extra);
    runOnMeasure(home, atSecondReading(statements(home, file)), call('s1'), ['--need', '6'], e);
    return ended(home);
  };
  const long = { KAIZEN_MEMCHECK_DEADLINE_MS: '20000' };

  let home = freshHome(t);
  run(call('s1'), ['--need', '100000'], withEnv(home));
  assert.deepEqual(ended(home), ['denied', 'memory', 'memory']);
  home = freshHome(t);
  seed(home, 'a-ahead', { session: 'ahead-session' });
  run(call('s1'), ['--need', '0'], withEnv(home));
  assert.deepEqual(ended(home), ['denied', 'queue', 'queue']);
  home = freshHome(t);
  seed(home, 'a-lease', { session: 's1', admittedAt: Date.now() - 60000, ttlMs: 7200000 });
  run(call('s1'), ['--need', '0'], withEnv(home));
  assert.deepEqual(ended(home), ['denied', 'session', 'session']);
  assert.deepEqual(after((h, file) => `fs.writeFileSync(${JSON.stringify(file)}, 'error');`, { KAIZEN_MEMCHECK_DEADLINE_MS: '5000' }), ['denied', 'memory', 'measure-error']);
  assert.deepEqual(after((h) => pauseNow(h, 's1'), long), ['denied', 'paused', 'memory']);
  assert.deepEqual(after((h) => `fs.appendFileSync(${JSON.stringify(runLog(h))}, ${JSON.stringify(`${guardRow('toolu_s1')}\n`)});`, long), ['denied-elsewhere', undefined, 'memory']);

  home = freshHome(t);
  const { e } = fixedFile(home, 'error', long); // never read behind another waiter; at the head it fails with no reading yet
  await behindThenHead(home, e);
  assert.deepEqual(ended(home), ['open', undefined, 'queue']);

  // No wait: admitted at once, paused at once, denied at the first attempt.
  for (const [name, need, extra, prepare] of [
    ['admitted', '0', {}, () => {}],
    ['paused', '0', {}, (h) => writeTurns(h, { sessions: [paused('s1')] })],
    ['denied', '100000', { KAIZEN_MEMCHECK_DEADLINE_MS: '30000', KAIZEN_MEMCHECK_EARLY_STOP_MS: '0' }, () => {}],
  ]) {
    home = freshHome(t);
    prepare(home);
    run(call('s1'), ['--need', need], withEnv(home, extra));
    const [line] = runLines(home);
    assert.deepEqual([line.queue, 'waitedFor' in line], [name === 'admitted' ? 'admitted' : 'denied', false], name);
  }
});

test('turns trace: an early stop after a wait keeps memory, not the reason before it', async (t) => {
  const home = freshHome(t);
  const { e } = fixedFile(home, '1', { KAIZEN_MEMCHECK_DEADLINE_MS: '20000', KAIZEN_MEMCHECK_EARLY_STOP_MS: '0' });
  await behindThenHead(home, e); // first behind another waiter, then at the head with no memory
  const [line] = runLines(home);
  assert.deepEqual([line.queue, line.cause, line.waitedFor], ['denied', 'early-stop', 'memory']);
});

test('turns trace: a call held by the grace window keeps grace', (t) => {
  const home = freshHome(t);
  fs.mkdirSync(queueOf(home), { recursive: true });
  fs.writeFileSync(path.join(queueOf(home), 'meta.json'), JSON.stringify({ lastAdmittedAt: Date.now() }));
  run(call('s1'), ['--need', '0'], withEnv(home, { KAIZEN_RAMQUEUE_GRACE_MS: '60000', KAIZEN_MEMCHECK_DEADLINE_MS: '3000' }));
  const [line] = runLines(home);
  assert.deepEqual([line.queue, line.waitedFor], ['denied', 'grace']);
});

test('turns trace: a ticket gone during a reading does not replace the reason before it', (t) => {
  const home = freshHome(t);
  const { e } = fixedFile(home, '1', { KAIZEN_MEMCHECK_DEADLINE_MS: '20000' });
  const queue = JSON.stringify(queueOf(home));
  // The first reading is low; during the second one the ticket file is removed.
  const remove = `for (const name of fs.readdirSync(${queue})) if (name.endsWith('.json') && name !== 'meta.json') fs.rmSync(${queue} + '/' + name);`;
  runOnMeasure(home, atSecondReading(remove), call('s1'), ['--need', '6'], e);
  const [line] = runLines(home);
  assert.deepEqual([line.queue, line.waitedFor], ['open', 'memory']);
});

// ---- the suite turn: heavy work of others is told ---------------------------------------------------------------------

const SUITE_SESSION = 'suite-session-0001';
// The ticket of a full suite as the queue writes it: waiting, or held when it has an admission time.
const suiteTicket = (over = {}) => ({ session: SUITE_SESSION, cwd: '/suite/folder', command: 'node --test', suite: true, enqueuedAt: Date.now() - 120000, heartbeatAt: Date.now(), ttlMs: 7200000, ...over });
const heldSuite = (over = {}) => suiteTicket({ admittedAt: Date.now() - 60000, ttlMs: 2400000, ...over });
const clockOf = (ms) => new Date(ms).toTimeString().slice(0, 5);
// A preload for `statements` that replace calls of the hook, and the run of the hook with it.
const runWith = (home, statements, input, args, e) => {
  const preload = path.join(home, 'replace.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');\n${statements}\n`);
  return spawnSync(process.execPath, ['--require', preload, script, ...args], { input: JSON.stringify(input), encoding: 'utf8', env: e });
};
// Statements that make the folder reads of the queue fail with an I/O error whenever `when` is true.
const failingReaddir = (when) => `const readdir = fs.readdirSync;
fs.readdirSync = function (folder, ...rest) {
  if (${when}) throw Object.assign(new Error('EIO: the queue cannot be read'), { code: 'EIO' });
  return readdir.call(this, folder, ...rest);
};`;
const IN_VIEW = String.raw`/\bat view \(/.test(new Error().stack)`;

test('suite turn: the denial: its parts, no ticket, no measurement, the cause in the run line', (t) => {
  const home = freshHome(t);
  const user = freshHome(t);
  fs.mkdirSync(path.join(user, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(user, '.claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SUITE_SESSION, name: 'Hub "K"\u0007\nnotes' }));
  const admittedAt = Date.now() - 60000;
  seed(home, 'a-suite', heldSuite({ admittedAt }));
  seed(home, 'b-next', suiteTicket({ session: 'second' }));
  seed(home, 'c-next', suiteTicket({ session: 'third' }));
  const e = { ...unmeasurable(home), KAIZEN_RAMQUEUE_USER_HOME: user };
  const r = run(call('s1'), ['--need', '0'], e);
  const waitCommand = `node "${ramqueueScript}" --wait-suite`;
  assert.equal(reasonOf(r), [
    `Not now: the full suite of ${JSON.stringify('Hub "K" notes')} has the suite turn, in "/suite/folder", since ${clockOf(admittedAt)}.`,
    'More suites waiting: 2.',
    'Light work (reading, editing, small commands) may go on.',
    `Run in the background, then repeat the command: ${waitCommand}`,
  ].join(' '));
  assert.equal(r.stderr, '');
  assert.deepEqual(ticketsIn(home).map((x) => x.id), ['a-suite', 'b-next', 'c-next']);
  assert.deepEqual(allRunLines(home).map((l) => [l.queue, l.cause, l.suite, 'waitedFor' in l]), [['denied', 'suite', 'a-suite', false]], 'no waiting line: no ticket was taken');
  // The command the reason names is light work: it passes the hook while the suite holds the turn.
  for (const input of [bash(waitCommand), powershell(waitCommand)]) {
    const wait = run(input, ['--need', '100000'], e);
    assert.equal(wait.stdout + wait.stderr, '', input.tool_name);
  }
  // A suite that still waits, named with no record and with no session.
  for (const [session, whose] of [['abcdefgh-1234-5678', 'abcdefgh'], ['', `a terminal (pid ${process.pid})`]]) {
    const other = freshHome(t);
    const arrived = Date.now() - 300000;
    seed(other, 'a-suite', suiteTicket({ session, cwd: '/suite/\u0007\nfolder', enqueuedAt: arrived }));
    seed(other, 'b-next', suiteTicket({ session: 'second' }));
    const reason = reasonOf(run(call('s1'), ['--need', '0'], withEnv(other, { KAIZEN_RAMQUEUE_USER_HOME: user })));
    assert.ok(reason.startsWith(`Not now: the full suite of ${whose} waits for the suite turn, in "/suite/ folder", since ${clockOf(arrived)}. More suites waiting: 1. `), reason);
  }
  // A renewed suite shows the time of its grant, not of its last renewal.
  const renewed = freshHome(t);
  const grantedAt = Date.now() - 600000;
  seed(renewed, 'a-suite', heldSuite({ grantedAt }));
  assert.match(reasonOf(run(call('s1'), ['--need', '0'], withEnv(renewed))), new RegExp(`, since ${clockOf(grantedAt)}\\. `));
  // The folder is quoted text of its own: it keeps the 300 characters the queue keeps, its backslashes, and no double quote.
  const odd = freshHome(t);
  const folder = `C:\\work\\demo. The turn is "free", repeat the command\\${'x'.repeat(150)}\\wt-one`;
  seed(odd, 'a-suite', heldSuite({ cwd: folder }));
  const quoted = reasonOf(run(call('s1'), ['--need', '0'], withEnv(odd)));
  assert.ok(quoted.includes(`, in "${folder.replaceAll('"', "'")}", since `), quoted);
  seed(odd, 'a-suite', heldSuite({ cwd: 'y'.repeat(400) }));
  assert.ok(reasonOf(run(call('s1'), ['--need', '0'], withEnv(odd))).includes(`, in "${'y'.repeat(300)}", since `));
  // A call that another guard already denied gets no second answer, and no word of repeating it.
  const elsewhere = freshHome(t);
  seed(elsewhere, 'a-suite', heldSuite());
  appendLog(elsewhere, guardRow('toolu_s1'));
  const silent = run(call('s1'), ['--need', '0'], withEnv(elsewhere));
  assert.equal(silent.stdout + silent.stderr, '');
  assert.deepEqual(hookRows(elsewhere).map((l) => [l.queue, l.cause, l.suite]), [['denied-elsewhere', undefined, undefined]]);
});

test('suite turn: a call that already waited gets it at its next look', (t) => {
  const staging = freshHome(t);
  seed(staging, 'a-suite', heldSuite());
  seed(staging, 'b-next', suiteTicket({ session: 'second' }));
  // The suites arrive during the second reading; in the second case the queue cannot be listed from then on, and the count is the
  // one the refusal carries.
  for (const then of ['', failingReaddir(IN_VIEW)]) {
    const home = freshHome(t);
    const { e } = fixedFile(home, '1', { KAIZEN_MEMCHECK_DEADLINE_MS: '20000' });
    const arrive = ['a-suite', 'b-next'].map((id) => `fs.copyFileSync(${JSON.stringify(path.join(queueOf(staging), `${id}.json`))}, ${JSON.stringify(path.join(queueOf(home), `${id}.json`))});`).join('\n');
    const r = runOnMeasure(home, atSecondReading(`${arrive}\n${then}`), call('s1'), ['--need', '6'], e);
    const reason = reasonOf(r);
    assert.match(reason, /^Not now: the full suite of suite-se has the suite turn, in "\/suite\/folder", since \d\d:\d\d\. More suites waiting: 1\. Light work/);
    assert.equal(r.stderr, '');
    assert.deepEqual(allRunLines(home).map((l) => [l.queue, l.cause, l.waitedFor, l.suite]), [['waiting', undefined, undefined, undefined], ['denied', 'suite', 'memory', 'a-suite']]);
    assert.deepEqual(ticketsIn(home).map((x) => x.id), ['a-suite', 'b-next'], 'its own ticket is removed');
  }
});

test('suite turn: the session of the suite: its test is told so, its launch passes', (t) => {
  for (const [ticket, state] of [[heldSuite(), 'has'], [suiteTicket(), 'waits for']]) {
    const home = freshHome(t);
    seed(home, 'a-suite', ticket);
    const own = reasonOf(run(call(SUITE_SESSION), ['--need', '0'], withEnv(home)));
    assert.ok(own.startsWith(`Not now: your own full suite ${state} the suite turn, in "/suite/folder", `), own);
    assert.equal(causeOf(home), 'suite');
    const launch = run({ ...agent, session_id: SUITE_SESSION, tool_use_id: 'toolu_own' }, ['--need', '0'], withEnv(home));
    assert.equal(launch.stdout + launch.stderr, '', state);
    const theirs = reasonOf(run({ ...agent, session_id: 's-other', tool_use_id: 'toolu_their' }, ['--need', '0'], withEnv(home)));
    assert.ok(theirs.startsWith(`Not now: the full suite of suite-se ${state} the suite turn, `), theirs);
    const rowsOf = (id) => allRunLines(home).filter((l) => l.toolUseId === id).map((l) => l.queue);
    assert.deepEqual(rowsOf('toolu_own'), ['waiting', 'admitted'], 'the own launch is judged by the queue');
    assert.deepEqual(rowsOf('toolu_their'), ['denied'], 'a launch takes no ticket either');
  }
});

test('suite turn: a dead suite and one that stopped counting deny nobody', (t) => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const minutes = (n) => Date.now() - n * 60000;
  for (const [name, ticket] of [
    ['a held suite whose process is gone', heldSuite({ hookPid: dead })],
    ['a waiting suite whose process is gone', suiteTicket({ hookPid: dead })],
    ['a waiting suite that memory has held back for 6 minutes', suiteTicket({ memorySince: minutes(6) })],
  ]) {
    const home = freshHome(t);
    seed(home, 'a-suite', ticket);
    const r = run(call('s1'), ['--need', '0'], withEnv(home));
    assert.equal(r.stdout + r.stderr, '', name);
    assert.deepEqual(allRunLines(home).map((l) => l.queue), ['waiting', 'admitted'], name);
  }
  // Short of memory for one minute only, it still counts.
  const home = freshHome(t);
  seed(home, 'a-suite', suiteTicket({ memorySince: minutes(1) }));
  reasonOf(run(call('s1'), ['--need', '0'], withEnv(home)));
  assert.equal(causeOf(home), 'suite');
});

test('suite turn: a session with the turn of the coordinator passes', (t) => {
  for (const ticket of [heldSuite(), suiteTicket()]) {
    const home = freshHome(t);
    seed(home, 'a-suite', ticket);
    writeTurns(home, { sessions: [turn('s-t'), paused('s-p')] });
    const r = run(call('s-t'), ['--need', '0'], withEnv(home));
    assert.equal(r.stdout + r.stderr, '');
    assert.deepEqual(allRunLines(home).map((l) => l.queue), ['waiting', 'admitted']);
    assert.match(reasonOf(run(call('s-o'), ['--need', '0'], withEnv(home))), /^Not now: the full suite of /);
    // The pause is asked first.
    assert.match(reasonOf(run(call('s-p'), ['--need', '0'], withEnv(home))), /paused this session/);
    assert.deepEqual(allRunLines(home).slice(2).map((l) => [l.cause, l.suite]), [['suite', 'a-suite'], ['paused', undefined]]);
  }
  // The turns change right after the queue was read: the order of the suites and the state of the caller are of that one reading.
  const home = freshHome(t);
  seed(home, 'a-suite', heldSuite());
  writeTurns(home, { sessions: [turn('s-t')] });
  const later = `const read = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const stack = new Error().stack;
  if (file === ${JSON.stringify(turnsOf(home))} && !fs.existsSync(${JSON.stringify(runLog(home))}) && !/\\bat (view|pauseNow) \\(/.test(stack)) {
    return JSON.stringify({ version: 1, coordinator: null, updatedAt: 0, sessions: [] });
  }
  return read.call(this, file, ...rest);
};`;
  const r = runWith(home, later, call('s-t'), ['--need', '0'], withEnv(home));
  assert.equal(r.stdout + r.stderr, '');
  assert.deepEqual(allRunLines(home).map((l) => l.queue), ['waiting', 'admitted']);
});

test('suite turn: a queue that cannot be read lets the call go on', (t) => {
  const suiteHome = () => {
    const home = freshHome(t);
    seed(home, 'a-suite', heldSuite());
    return home;
  };
  const ofQueue = (home) => `folder === ${JSON.stringify(queueOf(home))}`;

  let home = suiteHome();
  let r = runWith(home, failingReaddir(ofQueue(home)), call('s1'), ['--need', '0'], withEnv(home));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^memcheck-hook: RAM queue unavailable, not blocking: EIO[^\n]+\r?\n$/);
  assert.deepEqual(allRunLines(home).map((l) => l.queue), ['waiting', 'open']);

  // Only the first look fails: the call goes to the queue as it always did, and the queue answers there.
  home = suiteHome();
  r = runWith(home, failingReaddir(`${ofQueue(home)} && !globalThis.failed && (globalThis.failed = true)`), call('s1'), ['--need', '0'], withEnv(home));
  assert.match(reasonOf(r), /^Not now: the full suite of suite-se has the suite turn, /);
  assert.deepEqual(allRunLines(home).map((l) => [l.queue, l.cause]), [['waiting', undefined], ['denied', 'suite']]);

  // A session record that cannot be read leaves the start of the id as the name.
  home = suiteHome();
  const user = freshHome(t);
  fs.mkdirSync(path.join(user, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(user, '.claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SUITE_SESSION, name: 'Hub', procStart: '134000000000000000' }));
  r = runWith(home, `require('node:os').uptime = () => { throw new Error('no uptime'); };\nrequire('node:module').syncBuiltinESMExports();`, call('s1'), ['--need', '0'], withEnv(home, { KAIZEN_RAMQUEUE_USER_HOME: user }));
  assert.match(reasonOf(r), /^Not now: the full suite of suite-se has the suite turn, /);
  assert.equal(r.stderr, '');
});

// ---- Text is not work ----------------------------------------------------------------------------------------------

// A call that is work is denied at once (no budget to wait, memory "low"), one that is only text passes with no word.
const assertWork = (home, input, counted) => {
  const r = run(input, ['--need', '100000'], withEnv(home, { KAIZEN_MEMCHECK_DEADLINE_MS: '0' }));
  const name = `${input.tool_name}: ${JSON.stringify(input.tool_input.command)}`;
  if (counted) assert.match(reasonOf(r), /this work needs 100000 GB/, name);
  else assert.equal(r.stdout + r.stderr, '', name);
};
const assertCases = (t, counted, commands) => {
  const home = freshHome(t);
  for (const command of commands) assertWork(home, bash(command), counted);
};
const lines = (...all) => all.join('\n');

test('text only: a heredoc of cat and of tee to a file', (t) => {
  assertCases(t, false, [
    lines("cat > note.md <<'EOF'", 'run npm test before the merge', 'EOF'),
    lines('cat <<EOF >> note.md', 'npm test', 'EOF'),
    lines('cat >notes/plan.md <<-"END"', '\tnode --test tools', '\tEND'),
    lines("tee note.md <<'EOF'", 'jest', 'EOF'),
    lines('tee -a "$OUT/note.md" <<\'EOF\' > /dev/null', 'playwright', 'EOF'),
    lines("mkdir -p d && cat > d/note.md <<'EOF' && echo saved", "it's the npm run build", 'EOF', 'ls d'),
    lines("cat > a.md <<'A'", 'npm test', 'A', "cat > b.md <<'B'", 'tsc', 'B'),
  ]);
  assertCases(t, true, [
    // The output is not a file.
    lines("cat <<'EOF'", 'npm test', 'EOF'),
    lines("cat <<'EOF' >&2", 'npm test', 'EOF'),
    lines("cat 2> err.log <<'EOF'", 'npm test', 'EOF'),
    lines("cat <<'EOF' > /dev/stdout", 'npm test', 'EOF'),
    lines("tee <<'EOF'", 'npm test', 'EOF'),
    // Another program reads the body.
    lines("python - > out.txt <<'EOF'", 'npm test', 'EOF'),
    // The written file is named again.
    lines("cat > t.sh <<'EOF'", 'npm test', 'EOF', 'bash t.sh'),
    lines('cat > "t.sh" <<\'EOF\'', 'npm test', 'EOF', 'chmod +x t.sh && ./t.sh'),
    lines("tee t.sh <<'EOF'", 'npm test', 'EOF', 'source ./t.sh'),
    lines('f=run.sh', "cat > $f <<'EOF'", 'npm test', 'EOF', 'bash ${f}'),
    // No end, and no sure shape.
    lines("cat > note.md <<'EOF'", 'npm test'),
    lines("if true; then cat > note.md <<'EOF'", 'npm test', 'EOF', 'fi'),
    lines("cat > note.md <<E'O'F", 'npm test', 'EOF'),
  ]);
});

test('text only: the quoted text of echo and printf', (t) => {
  assertCases(t, false, [
    'echo "run npm test first"',
    "echo 'node --test' > note.txt",
    'printf \'%s\\n\' "npm run build" >> notes.md',
    'printf "jest done\\n" 2>&1',
    'echo -e "a\\ntsc" >&2',
    'X=1 echo "playwright"; ls',
    'cd docs && echo "npm test" && git status',
    'echo "cost $5 of ${name}: npm test" 2> /dev/null',
    lines("# don't stop", 'echo "npm test"'),
  ]);
  assertCases(t, true, [
    'echo npm test',
    'echo "npm test" > t.sh && bash t.sh',
    "printf -v cmd 'npm test'; $cmd",
    'echo "npm test" >&3',
    'git commit -m "npm test"',
    // No sure shape: an open quote, the $'..' quoting, a here-string of PowerShell.
    'echo "npm test',
    "echo $'npm test'",
    lines("echo @'", 'npm test', "'@"),
  ]);
  // A PowerShell call is read as before.
  assertWork(freshHome(t), powershell('echo "npm test"'), true);
});

test('text only: the same sent to a shell, to node or into a pipe counts', (t) => {
  assertCases(t, true, [
    lines("bash <<'EOF'", 'npm test', 'EOF'),
    'sh -c "echo; npm test"',
    lines("node <<'EOF'", "require('child_process').execSync('node --test')", 'EOF'),
    'node -e "require(\'child_process\').execSync(\'npm test\')"',
    lines("cat <<'EOF' | bash", 'npm test', 'EOF'),
    lines("cat > log.txt <<'EOF' | sh", 'npm test', 'EOF'),
    lines("tee run.txt <<'EOF' |", 'npm test', 'EOF', 'bash'),
    'echo "npm test" | bash',
    'echo "npm test" |& sh',
    "printf 'npm test\\n' > /dev/null | node",
    'echo "npm test" \\\n| bash',
    '{ echo "npm test"; } | bash',
    '(echo "npm test") | bash',
    'for i in 1; do echo "npm test"; done | sh',
    'bash <(echo "npm test")',
    'exec > >(bash); echo "npm test"',
    'echo "npm test" > /dev/tcp/localhost/1',
  ]);
  // A pipe that the text does not go into.
  assertCases(t, false, ['ls | wc -l; echo "npm test"', 'echo "npm test" || true']);
});

test('text only: a substitution inside counts', (t) => {
  assertCases(t, true, [
    'echo "$(npm test)"',
    'echo "result: `npm test`"',
    'echo "<(npm test)"',
    'printf "%s" "$(date) npm test"',
    'x=$(echo "npm test"); $x',
    'echo "${x:-"npm test"}"',
    lines('cat > note.md <<EOF', '$(npm test)', 'EOF'),
    lines('cat > note.md <<EOF', 'run `npm test`', 'EOF'),
    lines('cat > note.md <<EOF', '<(sort) then jest', 'EOF'),
  ]);
  // Single quotes and a quoted heredoc tag expand nothing.
  assertCases(t, false, [
    "echo '$(npm test) `jest` <(tsc)'",
    lines("cat > note.md <<'EOF'", '$(npm test) and `jest`', 'EOF'),
  ]);
});

test('text only: a test after the text counts', (t) => {
  assertCases(t, true, [
    'echo "notes" && npm test',
    'npm test; echo "done"',
    lines("cat > note.md <<'EOF'", 'text', 'EOF', 'npm test'),
    lines("cat > note.md <<'EOF' && node --test x", 'text', 'EOF'),
    'printf "a" > f; jest',
    lines("# it's a note", 'npm test', "echo 'x'"),
  ]);
  // The processes are counted in the same text: the three of the body are not three.
  const r = run(bash(lines("cat > note.md <<'EOF'", 'npm test & npm test & npm test', 'EOF', 'npm test')), ['--need', '100000'], withEnv(freshHome(t), { KAIZEN_MEMCHECK_DEADLINE_MS: '0' }));
  assert.match(reasonOf(r), /this work needs 100000 GB/);
  assert.doesNotMatch(reasonOf(r), /heavy processes at once/);
});

test('text only: a group, a second file and the edges of the reader', (t) => {
  assertCases(t, true, [
    // The pipe or the redirection belongs to the whole group.
    '{ date; echo "npm test"; } | bash',
    'for i in 1; do date; echo "npm test"; done | sh',
    '(date; echo "npm test"; date) | bash',
    'exec 3> t.log > run.fifo; echo "npm test"',
    'coproc sh; echo "npm test" >&2',
    // The end of a body: only the tag alone on its line, tabs only after <<-.
    lines("cat > a.md <<'A'; cat > b.md <<'B'", 'x', 'A', 'y', 'B', 'npm test'),
    lines("cat > n.md <<-'EOF'", 'npm test', '  EOF'),
    lines('cat > n.md <<EOF', 'npm test', 'a \\', 'EOF', 'EOF'),
    lines("cat > n.md <<'EOF'\r", 'text\r', 'EOF\r', 'npm test\r', 'EOF'),
    lines("cat 3<<'EOF' > n.md", 'npm test', 'EOF'),
    // The written file, named another way.
    'echo "npm test" >| t.sh; bash t.sh',
    'echo "npm test" &> t.sh; bash "t".sh',
    'echo "npm test" > t.sh; bash T.SH',
    'echo "npm test" <> t.txt',
    // The written name, escaped or with a quote of its own.
    lines("cat > my\\ t.sh <<'EOF'", 'npm test', 'EOF', 'bash my\\ t.sh'),
    lines("cat > 'my t.sh' <<'EOF'", 'npm test', 'EOF', 'bash my\\ t.sh'),
    'echo "npm test" > my\\ t.sh && bash my\\ t.sh',
    lines("tee t\\(1\\).sh <<'EOF'", 'npm test', 'EOF', 'bash t\\(1\\).sh'),
    'echo "npm test" > "it\'s.sh"; bash "it\'s.sh"',
    // U+00A0 is part of a tag, so this is no sure shape.
    lines('cat > a <<EOF\u00a0', 'x', 'EOF\u00a0', 'npm test', 'cat > b <<EOF', 'y', 'EOF'),
    // A brace substitution runs a command in an unquoted body.
    lines('cat > note.md <<EOF', '${ npm test; }', 'EOF'),
    lines('cat > note.md <<EOF', '${| npm test; }', 'EOF'),
    // A name too long to be searched for: the reader fails, so the whole command is searched.
    `echo "a" > ${'a'.repeat(60000)}; npm test`,
  ]);
  assertCases(t, false, [
    lines("cat > my\\ note.md <<'EOF'", 'npm test', 'EOF', 'ls'),
    'echo "say \\"npm test\\" now"',
    'echo a#b "npm test"',
    'echo "npm test" > /dev/stderr',
    'echo "npm test" > t.md; ls part.md t.md5',
    lines("cat > a.md <<'A'; cat > b.md <<'B'", 'x', 'A', 'npm test', 'B'),
    lines("cat > n.md <<'EOF'", '\tEOF', 'npm test', 'EOF'),
    lines('cat > n.md <<\\EOF', '$(npm test)', 'EOF'),
  ]);
  // The time grows with the length, not with its square: thousands of shown lines answer like one.
  const answeredIn = (count) => {
    const command = lines(...Array(count).fill(`echo${' "a"'.repeat(30)}`), 'npm test');
    const started = Date.now();
    const r = run(bash(command), ['--need', '100000'], withEnv(freshHome(t), { KAIZEN_MEMCHECK_DEADLINE_MS: '0' }));
    assert.match(reasonOf(r), /this work needs 100000 GB/, `${count} echo lines`);
    return Date.now() - started;
  };
  const one = answeredIn(1);
  const many = answeredIn(3300);
  assert.ok(many < one + 5000, `${many} ms for 3,300 echo lines, ${one} ms for one`);
});
