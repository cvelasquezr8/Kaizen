import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./memcheck-hook.mjs', import.meta.url));
// Dry mode is always on: no test may kill a real process.
const env = { ...process.env, KAIZEN_MEMCHECK_DRY: '1' };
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
  const budget = 300;
  const started = Date.now();
  const r = run(agent, ['--need', '100000'], { ...env, KAIZEN_MEMCHECK_DEADLINE_MS: String(budget) });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^memcheck-hook: (measurement failed, not blocking: measurement error: .*|out of time for a second measurement, not blocking)/);
  // Budget plus node start-up and process teardown; a command allowed its full 10 s would take far longer.
  assert.ok(elapsed < budget + 3000, `took ${elapsed} ms`);
});
