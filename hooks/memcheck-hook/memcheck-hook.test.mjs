import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./memcheck-hook.mjs', import.meta.url));
// The hook saves its orphan listing under the guard home: point it at a temp folder, never the real profile.
const guardHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memcheck-hook-guard-'));
after(() => fs.rmSync(guardHome, { recursive: true, force: true }));
// Dry mode is always on: no test may kill a real process.
const env = { ...process.env, KAIZEN_MEMCHECK_DRY: '1', KAIZEN_GUARD_HOME: guardHome };
const run = (input, args = [], extraEnv = env) => spawnSync(process.execPath, [script, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: extraEnv });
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
  const noTools = { ...Object.fromEntries(Object.entries(env).filter(([k]) => !/^path$/i.test(k))), PATH: empty };
  const r = run(agent, ['--need', '100000'], noTools);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^memcheck-hook: measurement failed, not blocking: measurement error: /);
});

test('the whole run is one budget: a tiny deadline fails open within it instead of denying', () => {
  // Windows (PowerShell) outlasts 300 ms; Linux measures in well under 300 ms, so only 0 leaves no time for the ps call.
  const budget = process.platform === 'win32' ? 300 : 0;
  const started = Date.now();
  const r = run(agent, ['--need', '100000'], { ...env, KAIZEN_MEMCHECK_DEADLINE_MS: String(budget) });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^memcheck-hook: measurement failed, not blocking: measurement error: /);
  // Budget plus node start-up and process teardown; a command allowed its full 10 s would take far longer.
  assert.ok(elapsed < budget + 3000, `took ${elapsed} ms`);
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

  const live = { ...env, KAIZEN_GUARD_HOME: home };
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
