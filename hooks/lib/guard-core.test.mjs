import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseHatch, withState } from './guard-core.mjs';
import { tokenClass } from './token-shapes.mjs';
import * as guardCore from './guard-core.mjs';

const core = pathToFileURL(fileURLToPath(new URL('./guard-core.mjs', import.meta.url))).href;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-guard-core-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// A small guard built on the core. The command text picks which rule fires.
const fixture = path.join(root, 'fixture-guard.mjs');
fs.writeFileSync(fixture, `import { runGuard } from ${JSON.stringify(core)};
import * as guardCore from ${JSON.stringify(core)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (c, word) => String(c.input.tool_input?.command ?? '').includes(word);
runGuard({
  name: 'fixture-guard',
  budgetMs: process.env.FIXTURE_BUDGET_MS ? Number(process.env.FIXTURE_BUDGET_MS) : undefined,
  rules: [
    { name: 'recorder', recordsFirst: true, check: (c) => has(c, 'RECORD') && { verdict: has(c, 'as-question') ? 'ask' : 'deny', reason: 'recorded finding', subject: 'docs/record.txt', once: /once:(\\S+)/.exec(c.input.tool_input.command)?.[1] } },
    { name: 'second-recorder', recordsFirst: true, check: (c) => has(c, 'SECOND') && { verdict: 'deny', reason: 'second recorded finding', once: 'alpha' } },
    { name: 'counted', check: (c) => has(c, 'COUNTED') && { verdict: 'deny', reason: 'counted finding', once: 'alpha' } },
    { name: 'bad-thing', check: (c) => has(c, 'BAD') && { verdict: 'deny', reason: 'bad thing found', recover: 'use the safe form' } },
    { name: 'no-recover', check: (c) => has(c, 'NORECOVER') && { verdict: 'deny', reason: 'denied without advice' } },
    { name: 'unknown-wrapper', check: (c) => has(c, 'ASK') && { verdict: 'ask', reason: 'cannot tell what this runs', recover: 'run the plain command' } },
    { name: 'judge-rule', judge: true, check: (c) => has(c, 'JUDGE') && { verdict: 'deny', reason: 'the store is off limits' } },
    { name: 'enforced-rule', enforce: true, check: (c) => has(c, 'ENFORCED') && { verdict: 'deny', reason: 'enforced finding' } },
    { name: 'critical-rule', critical: true, check: (c) => has(c, 'CRIT') && { verdict: 'deny', reason: 'critical finding' } },
    { name: 'explodes', check: (c) => { if (has(c, 'THROW')) throw new Error('boom'); } },
    { name: 'slow', check: async (c) => { if (has(c, 'SLOW')) await sleep(2000); } },
    { name: 'laggy', check: async (c) => { if (has(c, 'LAGGY')) await sleep(3500); } },
    { name: 'run-slow', check: async (c) => { if (has(c, 'RUNSLOW')) await sleep(2100); } },
    { name: 'busy', check: (c) => { if (has(c, 'BUSY')) while (Date.now() < c.deadline); } },
    { name: 'throws-late', check: (c) => { if (has(c, 'LATE')) { while (Date.now() < c.deadline); throw new Error('late boom'); } } },
    { name: 'secret-seen', check: (c) => has(c, 'SECRET') && { verdict: 'deny', reason: 'a token was found', tokenClass: 'github-token' } },
    { name: 'paned', check: (c) => has(c, 'PANED') && { verdict: 'deny', reason: 'pane finding', pane: 'run7-2', trigger: 'config-dir', class: 'read-only', head: 'log' } },
    { name: 'push', hatchValid: (reason) => reason.includes('"'), check: (c) => has(c, 'PUSH') && { verdict: 'deny', reason: 'push needs the owner' } },
    { name: 'owner-kill', hatchValid: (reason) => reason.includes('"'), ownerOverCap: true, check: (c) => has(c, 'OKILL') && { verdict: 'deny', reason: 'kill needs the owner' } },
    { name: 'loose-cap', ownerOverCap: true, check: (c) => has(c, 'LOOSE') && { verdict: 'deny', reason: 'no owner words demanded' } },
    { name: 'allowable', check: (c) => has(c, 'ALLOWME') && { verdict: 'deny', reason: 'would be denied', subject: 'docs/readme.txt' } },
    { name: 'stated', check: (c) => (has(c, 'STATEBAD') ? { verdict: 'deny', reason: 'state check refused', state: '/private/folder' } : has(c, 'STATE') && { verdict: 'deny', reason: 'state check refused', state: 'git-error' }) },
    { name: 'noted', check: (c) => has(c, 'INFO') && { verdict: 'info', reason: 'worth a note' } },
    { name: 'refuses', check: (c) => { if (has(c, 'REFUSE')) throw new guardCore.GuardRefusal('the call cannot be inspected', 'cannot inspect /private/folder', has(c, 'PLAIN') ? undefined : 'name the folder.', has(c, 'FOUND') ? new Map([['bad-thing', { verdict: 'deny', reason: 'bad thing found' }]]) : undefined); } },
  ],
});
`);

const newHome = () => path.join(fs.mkdtempSync(path.join(root, 'case-')), 'kaizen-home');
const call = (command, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: root, tool_name: 'Bash', tool_input: { command }, ...extra });
const worker = (id, extra = {}) => ({ agent_id: id, agent_type: 'worker', ...extra });
const spawnEnv = (home, env) => ({ ...process.env, KAIZEN_GUARD_HOME: home, ...env });
const run = (home, input, env = {}) => spawnSync(process.execPath, [fixture], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: spawnEnv(home, env) });
const runAsync = (home, input) => new Promise((resolve) => {
  const p = spawn(process.execPath, [fixture], { env: spawnEnv(home, {}) });
  p.stdin.end(JSON.stringify(input));
  p.on('close', (status) => resolve(status));
});
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
const config = (home, value) => writeJson(path.join(home, 'guards.json'), value);
const enforce = (home, extra = {}) => config(home, { guards: { 'fixture-guard': { mode: 'enforce' } }, ...extra });
const logLines = (home) => {
  const file = path.join(home, 'logs', 'guards.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const statePath = (home, session = 's1') => path.join(home, 'state', `guards-${session}.json`);
const newHomeEnforced = () => {
  const home = newHome();
  enforce(home);
  return home;
};
const decision = (r) => JSON.parse(r.stdout).hookSpecificOutput;
const silent = (r) => { assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, ''); };

test('malformed stdin exits 1 with a reason on stderr and no output', () => {
  for (const bad of ['', 'not json', '[]', 'null', '"text"']) {
    const r = run(newHome(), bad);
    assert.equal(r.status, 1, `input ${JSON.stringify(bad)}`);
    assert.match(r.stderr, /fixture-guard: /);
    assert.equal(r.stdout, '');
  }
});

test('a rule that throws exits 1', () => {
  const r = run(newHome(), call('THROW'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /boom/);
});

// The budget counts from process start and an overrun is answered, never exit 1: the call is denied and a guard-budget row says why.
const BUDGET_MS = 300;
const timed = (home, input, env = {}) => { const t = performance.now(); const r = run(home, input, { FIXTURE_BUDGET_MS: String(BUDGET_MS), ...env }); return { r, ms: performance.now() - t }; };
const budgetDenied = (home, { r, ms }) => {
  assert.equal(r.status, 0, r.stderr);
  const d = decision(r);
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, new RegExp(`fixture-guard could not finish in ${BUDGET_MS} ms; retry the call, and tell the orchestrator if it repeats`));
  const rows = logLines(home);
  assert.deepEqual(rows.map((l) => [l.guard, l.rule, l.verdict]), [['fixture-guard', 'guard-budget', 'deny']]);
  assert.equal(rows[0].session, 's1');
  assert.ok(ms < BUDGET_MS + 1000, `took ${ms} ms`);
  assert.equal(fs.existsSync(statePath(home)), false, 'a budget deny never touches the counters');
};

test('an async rule that sleeps past the budget: deny with a guard-budget row, exit 0, within budget + 1 s', () => {
  const home = newHome();
  budgetDenied(home, timed(home, call('SLOW')));
});

test('a synchronous busy rule that waits for ctx.deadline: deny with a guard-budget row, exit 0, within budget + 1 s', () => {
  const home = newHome();
  budgetDenied(home, timed(home, call('BUSY')));
});

test('a deny finding behind a held state lock: the lock wait stops at the deadline and answers a guard-budget deny', () => {
  const home = newHomeEnforced();
  writeJson(`${statePath(home)}.lock`, 'held by another hook');
  budgetDenied(home, timed(home, call('BAD')));
});

// At the shipped budget the lock wait cap (3 s) ends before the deadline: that is still an overrun, never exit 1.
test('a deny finding behind a held state lock at the default budget: guard-budget deny, exit 0, before the hook timeout', () => {
  const home = newHomeEnforced();
  writeJson(`${statePath(home)}.lock`, 'held by another hook');
  const t = performance.now();
  const r = run(home, call('BAD'));
  const ms = performance.now() - t;
  assert.equal(r.status, 0, r.stderr);
  const d = decision(r);
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /^fixture-guard could not finish in 14000 ms; retry the call, and tell the orchestrator if it repeats/);
  assert.deepEqual(logLines(home).map((l) => [l.guard, l.rule, l.verdict]), [['fixture-guard', 'guard-budget', 'deny']]);
  assert.ok(ms < 15000, `took ${ms} ms`);
  assert.equal(fs.existsSync(statePath(home)), false, 'a budget deny never touches the counters');
});

// A refusal is a decision the guard takes on purpose (it cannot inspect the call): a deny answer, never a hook failure.
test('a refusal is a deny in log and enforce mode: exit 0, a guard-refusal row with the fixed reason, one run line, no counter', () => {
  for (const home of [newHome(), newHomeEnforced()]) {
    const r = run(home, call('REFUSE', { tool_use_id: 'toolu_refused' }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.equal(decision(r).permissionDecision, 'deny');
    assert.equal(decision(r).permissionDecisionReason, 'cannot inspect /private/folder. Recover: name the folder.');
    assert.deepEqual(logLines(home).map(({ time, ...row }) => row), [{ session: 's1', caller: 'main', guard: 'fixture-guard', rule: 'guard-refusal', verdict: 'deny', hatch: null, allowlist: null, reason: 'the call cannot be inspected' }]);
    assert.deepEqual(runLines(home).map((l) => [l.component, l.toolUseId, l.verdict]), [['fixture-guard', 'toolu_refused', 'deny']]);
    assert.equal(fs.existsSync(statePath(home)), false);
  }
});

test('a refusal comes before the allowlist and the hatch, settles no finding and is not counted however often it repeats', () => {
  const home = newHome();
  enforce(home, { allow: [{ guard: 'fixture-guard', rule: 'guard-refusal', match: '.*', reason: 'never consulted' }] });
  for (let i = 0; i < 3; i++) {
    const r = run(home, call('# kaizen-allow refuses: the owner said "go"\nBAD REFUSE', worker('a1')));
    assert.equal(decision(r).permissionDecision, 'deny');
    assert.doesNotMatch(decision(r).permissionDecisionReason, /stop and ask/);
  }
  const main = run(home, call('# kaizen-allow refuses: the owner said "go"\nREFUSE'));
  assert.equal(decision(main).permissionDecision, 'deny');
  assert.deepEqual(logLines(home).map((l) => [l.rule, l.verdict, l.hatch]), Array(4).fill(['guard-refusal', 'deny', null]));
  assert.equal(fs.existsSync(statePath(home)), false);
});

// A rule may have found something before it had to refuse: those findings are settled as in any run, so retries stay counted.
test('a refusal that carries findings settles them as usual and then answers with its own deny, which nothing lifts', () => {
  const REFUSAL = 'cannot inspect /private/folder. Recover: name the folder.';
  const key = 'fixture-guard|main|bad-thing';
  for (const [home, verdict] of [[newHome(), 'would-deny'], [newHomeEnforced(), 'deny']]) {
    const r = run(home, call('REFUSE FOUND'));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([decision(r).permissionDecision, decision(r).permissionDecisionReason], ['deny', REFUSAL]);
    assert.deepEqual(logLines(home).map((l) => [l.rule, l.verdict]), [['bad-thing', verdict], ['guard-refusal', 'deny']]);
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath(home), 'utf8')), { denies: 1, hits: { [key]: 1 } });
    assert.deepEqual(runLines(home).map((l) => l.verdict), ['deny']);
  }
  const home = newHomeEnforced();
  const hatched = run(home, call('# kaizen-allow bad-thing: owner asked for it\nREFUSE FOUND'));
  assert.equal(decision(hatched).permissionDecisionReason, REFUSAL);
  assert.deepEqual(logLines(home).map((l) => [l.rule, l.verdict]), [['bad-thing', 'allow'], ['guard-refusal', 'deny']]);
  const allowed = newHome();
  enforce(allowed, { allow: [{ guard: 'fixture-guard', rule: 'guard-refusal', match: '.*', reason: 'never consulted' }] });
  assert.equal(decision(run(allowed, call('REFUSE FOUND'))).permissionDecisionReason, REFUSAL);
  const repeated = newHomeEnforced();
  for (let i = 0; i < 3; i++) assert.equal(decision(run(repeated, call('REFUSE FOUND'))).permissionDecisionReason, REFUSAL);
  assert.deepEqual(logLines(repeated).filter((l) => l.rule === 'bad-thing').map((l) => l.verdict), ['deny', 'deny', 'deny']);
  assert.match(decision(run(repeated, call('BAD'))).permissionDecisionReason, /3 or more times/);
});

test('a refusal with no recover text gets the default one; one that cannot be logged exits 1 and prints no decision', () => {
  assert.equal(decision(run(newHome(), call('REFUSE PLAIN'))).permissionDecisionReason, 'cannot inspect /private/folder. Recover: stop and ask the orchestrator.');
  const home = newHome();
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'logs'), 'a file where the log folder should be');
  const r = run(home, call('REFUSE'));
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /log/);
});

// (a rule that throws well inside the budget still exits 1: see "a rule that throws exits 1")
test('a rule that throws after the deadline is a budget deny', () => {
  const home = newHome();
  budgetDenied(home, timed(home, call('LATE')));
});

test('a budget deny that cannot be logged still exits 1 and prints no decision', () => {
  const home = newHome();
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'logs'), 'a file where the log folder should be');
  const r = run(home, call('SLOW'), { FIXTURE_BUDGET_MS: String(BUDGET_MS) });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
});

test('budget denies are not counted: three in a row from one caller never reach the retry cap', () => {
  const home = newHomeEnforced();
  for (let i = 0; i < 3; i++) {
    const d = decision(timed(home, call('BUSY', worker('a1'))).r);
    assert.doesNotMatch(d.permissionDecisionReason, /stop and ask/);
  }
  assert.equal(fs.existsSync(statePath(home)), false);
});

test('the default budget is wide enough that rules taking 3.5 s still pass', () => {
  silent(run(newHome(), call('LAGGY')));
});

// Tests only: a guard that sets no budget of its own takes KAIZEN_GUARD_BUDGET_MS, and only under KAIZEN_GUARD_TEST=1.
test('KAIZEN_GUARD_BUDGET_MS sets the budget under KAIZEN_GUARD_TEST=1', () => {
  const home = newHome();
  const r = run(home, call('SLOW'), { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_BUDGET_MS: '300' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(decision(r).permissionDecisionReason, /^fixture-guard could not finish in 300 ms;/);
  // Not a positive number: the default 14000 stays (a held lock makes the deny name the budget).
  for (const bad of ['abc', '0', '-5']) {
    const held = newHomeEnforced();
    writeJson(`${statePath(held)}.lock`, 'held by another hook');
    const d = decision(run(held, call('BAD'), { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_BUDGET_MS: bad }));
    assert.match(d.permissionDecisionReason, /^fixture-guard could not finish in 14000 ms;/, `value ${bad}`);
  }
});

test('KAIZEN_GUARD_BUDGET_MS is ignored without KAIZEN_GUARD_TEST=1', () => {
  silent(run(newHome(), call('SLOW'), { KAIZEN_GUARD_TEST: '', KAIZEN_GUARD_BUDGET_MS: '300' }));
});

test('a failed log write exits 1 and prints no decision', () => {
  const home = newHome();
  enforce(home);
  fs.writeFileSync(path.join(home, 'logs'), 'a file where the log folder should be');
  const r = run(home, call('BAD'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /log/);
  assert.equal(r.stdout, '');
});

// Run log: every answered run leaves one line in logs/runs.jsonl, whatever the verdict, so a guard that never flags anything still shows it ran.
const RUN_LOG_MAX = 96 * 1024 * 1024;
const runLines = (home) => {
  const file = path.join(home, 'logs', 'runs.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test('two calls in one session leave two run lines with their two tool_use_id values', () => {
  const home = newHome();
  silent(run(home, call('ls', { tool_use_id: 'toolu_one' })));
  silent(run(home, call('ls -la', { tool_use_id: 'toolu_two' })));
  const lines = runLines(home);
  assert.deepEqual(lines.map((l) => l.toolUseId), ['toolu_one', 'toolu_two']);
  for (const l of lines) {
    assert.equal(l.component, 'fixture-guard');
    assert.equal(l.session, 's1');
    assert.equal(l.verdict, 'allow');
    assert.ok(Number.isFinite(l.ms) && l.ms >= 0 && l.ms < 2000, `ms ${l.ms}`);
    assert.ok(!Number.isNaN(Date.parse(l.time)));
    assert.equal('slow' in l, false);
  }
});

test('a call without tool_use_id logs toolUseId null, and a run line never carries the command or a reason', () => {
  const home = newHomeEnforced();
  const r = run(home, call('BAD SECRETWORD'));
  assert.equal(decision(r).permissionDecision, 'deny');
  const [line, ...more] = runLines(home);
  assert.equal(more.length, 0);
  assert.equal(line.toolUseId, null);
  assert.deepEqual(Object.keys(line).sort(), ['component', 'ms', 'session', 'time', 'toolUseId', 'verdict']);
  assert.doesNotMatch(JSON.stringify(line), /SECRETWORD|bad thing found/);
});

test('allow, ask, deny, would-deny and a budget deny each leave exactly one run line with the answered verdict', () => {
  const cases = [
    ['ls', {}, 'allow', true],
    ['ASK', {}, 'ask', true],
    ['BAD', {}, 'deny', true],
    ['BAD', {}, 'allow', false], // log mode: the finding is only logged, the call is allowed
    ['BUSY', { FIXTURE_BUDGET_MS: String(BUDGET_MS) }, 'deny', true],
  ];
  for (const [command, env, verdict, enforced] of cases) {
    const home = enforced ? newHomeEnforced() : newHome();
    const r = run(home, call(command, { tool_use_id: 'toolu_x' }), env);
    assert.equal(r.status, 0, r.stderr);
    const lines = runLines(home);
    assert.equal(lines.length, 1, `${command} ${verdict}`);
    assert.equal(lines[0].verdict, verdict, `${command} ${verdict}`);
    assert.equal(lines[0].toolUseId, 'toolu_x');
  }
});

test('an infrastructure failure writes no run line', () => {
  const home = newHome();
  assert.equal(run(home, 'not json').status, 1);
  assert.equal(run(home, call('ls'), { KAIZEN_GUARD_FORCE_FAIL: 'fixture-guard' }).status, 1);
  assert.deepEqual(runLines(home), []);
});

test('a run line that cannot be written is noted on stderr and the guard still answers', () => {
  const home = newHomeEnforced();
  fs.mkdirSync(path.join(home, 'logs', 'runs.jsonl'), { recursive: true });
  const r = run(home, call('BAD'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(decision(r).permissionDecision, 'deny');
  assert.match(r.stderr, /fixture-guard: cannot write the run log/);
  assert.equal(logLines(home).length, 1, 'the decision log is unaffected');
});

test('a run log over 96 MB is renamed to runs.1.jsonl before the append, replacing an older one', () => {
  const home = newHome();
  const logs = path.join(home, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'runs.jsonl'), Buffer.alloc(RUN_LOG_MAX + 1, 'x'));
  fs.writeFileSync(path.join(logs, 'runs.1.jsonl'), 'older generation\n');
  silent(run(home, call('ls', { tool_use_id: 'toolu_after' })));
  assert.equal(fs.statSync(path.join(logs, 'runs.1.jsonl')).size, RUN_LOG_MAX + 1);
  assert.deepEqual(runLines(home).map((l) => l.toolUseId), ['toolu_after']);
});

test('a run log at or under 96 MB is appended to without rotation', () => {
  const home = newHome();
  const logs = path.join(home, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'runs.jsonl'), `${'x'.repeat(RUN_LOG_MAX - 1)}\n`);
  silent(run(home, call('ls')));
  assert.equal(fs.existsSync(path.join(logs, 'runs.1.jsonl')), false);
  assert.ok(fs.statSync(path.join(logs, 'runs.jsonl')).size > RUN_LOG_MAX);
});

// Measured on a busy machine: 62,208 run lines (10.9 MB, 183 bytes a line) in the busiest day.
const LINES_PER_DAY = 62208;
const DAY_MS = 864e5;

test('one run log generation holds 7 days of run lines at the measured rate, with headroom', () => {
  const home = newHome();
  const file = path.join(home, 'logs', 'runs.jsonl');
  const guards = ['sensitive-path-guard', 'danger-guard', 'install-gate', 'codex-guard', 'commit-guard', 'publish-guard', 'memcheck-hook'];
  const fields = { session: '00000000-0000-4000-8000-000000000001', toolUseId: `toolu_${'0'.repeat(24)}`, ms: 42, verdict: 'allow' };
  process.env.KAIZEN_GUARD_HOME = home;
  try {
    // The shape of a line comes from logRun itself, so a new field shows up in the size below.
    for (const g of guards) guardCore.logRun(g, fields);
    const shapes = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const start = Date.now() - 7 * DAY_MS;
    fs.writeFileSync(file, '');
    for (let day = 0; day < 7; day++) {
      const lines = Array.from({ length: LINES_PER_DAY }, (_, i) => shapes[i % shapes.length].replace(/"time":"[^"]+"/, `"time":"${new Date(start + day * DAY_MS + Math.floor((i * DAY_MS) / LINES_PER_DAY)).toISOString()}"`));
      fs.appendFileSync(file, `${lines.join('\n')}\n`);
    }
    const week = fs.statSync(file).size;
    assert.ok(week / (7 * LINES_PER_DAY) >= 180, `a line of ${week / (7 * LINES_PER_DAY)} bytes is shorter than the real ones`);
    assert.ok(week * 1.2 <= RUN_LOG_MAX, `7 days take ${week} bytes, over the limit of ${RUN_LOG_MAX} less 20% headroom`);
    guardCore.logRun('other-hook', fields);
    assert.equal(fs.existsSync(path.join(home, 'logs', 'runs.1.jsonl')), false, 'the week rotated away');
    const head = Buffer.alloc(60);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
    assert.ok(head.toString().startsWith(`{"time":"${new Date(start).toISOString()}"`), head.toString());
  } finally {
    delete process.env.KAIZEN_GUARD_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a run over 2000 ms gets slow: true on its run line and adds no row to the decision log', () => {
  const home = newHome();
  silent(run(home, call('RUNSLOW'), { FIXTURE_BUDGET_MS: '8000' }));
  const [line] = runLines(home);
  assert.equal(line.slow, true);
  assert.ok(line.ms > 2000, `ms ${line.ms}`);
  assert.deepEqual(logLines(home), []);
});

test('logRun is usable without runGuard: it appends a run line and returns true, or returns false instead of throwing', () => {
  const home = newHome();
  process.env.KAIZEN_GUARD_HOME = home;
  try {
    assert.equal(guardCore.logRun('other-hook', { session: 's9', toolUseId: 'toolu_y', ms: 12 }), true);
    assert.equal(guardCore.logRun('other-hook', { ms: 3000 }), true);
    fs.rmSync(path.join(home, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(home, 'logs'), 'a file where the log folder should be');
    assert.equal(guardCore.logRun('other-hook', { ms: 1 }), false);
  } finally {
    delete process.env.KAIZEN_GUARD_HOME;
  }
});

test('logRun writes component, session, toolUseId, ms and slow on one line', () => {
  const home = newHome();
  process.env.KAIZEN_GUARD_HOME = home;
  try {
    guardCore.logRun('other-hook', { session: 's9', toolUseId: 'toolu_y', ms: 12 });
    guardCore.logRun('other-hook', { ms: 3000 });
  } finally {
    delete process.env.KAIZEN_GUARD_HOME;
  }
  const [a, b] = runLines(home);
  assert.deepEqual({ ...a, time: 'T' }, { time: 'T', session: 's9', component: 'other-hook', toolUseId: 'toolu_y', ms: 12 });
  assert.deepEqual({ ...b, time: 'T' }, { time: 'T', session: '', component: 'other-hook', toolUseId: null, ms: 3000, slow: true });
});

test('an invalid guards.json exits 1', () => {
  const cases = [
    'not json',
    '[]',
    { guards: { 'fixture-guard': { mode: 'loud' } } },
    { guards: [] },
    { allow: {} },
    { allow: [{ guard: 'fixture-guard', rule: 'bad-thing', match: '(', reason: 'broken regex' }] },
    { allow: [{ guard: 'fixture-guard', rule: 'bad-thing', match: 'x' }] },
  ];
  for (const bad of cases) {
    const home = newHome();
    config(home, bad);
    const r = run(home, call('ls'));
    assert.equal(r.status, 1, JSON.stringify(bad));
    assert.match(r.stderr, /guards\.json/);
  }
});

test('a missing guards.json means log mode: nothing on stdout, a would-deny line in the log', () => {
  const home = newHome();
  const r = run(home, call('BAD'));
  silent(r);
  const [line, ...rest] = logLines(home);
  assert.equal(rest.length, 0);
  assert.deepEqual(Object.keys(line).sort(), ['allowlist', 'caller', 'guard', 'hatch', 'reason', 'rule', 'session', 'time', 'verdict']);
  assert.equal(line.verdict, 'would-deny');
  assert.equal(line.guard, 'fixture-guard');
  assert.equal(line.rule, 'bad-thing');
  assert.equal(line.caller, 'main');
  assert.equal(line.session, 's1');
  assert.equal(line.hatch, null);
  assert.ok(!Number.isNaN(Date.parse(line.time)));
});

test('a clean call writes no decision row and no counter state, only its run line', () => {
  const home = newHome();
  silent(run(home, call('ls -la')));
  assert.deepEqual(logLines(home), []);
  assert.equal(fs.existsSync(path.join(home, 'state')), false);
  assert.equal(runLines(home).length, 1);
});

test('enforce mode denies with JSON that carries a Recover line', () => {
  const home = newHome();
  enforce(home);
  const r = run(home, call('BAD'));
  assert.equal(r.status, 0, r.stderr);
  const d = decision(r);
  assert.equal(d.hookEventName, 'PreToolUse');
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /bad thing found/);
  assert.match(d.permissionDecisionReason, /Recover: use the safe form/);
  assert.equal(logLines(home)[0].verdict, 'deny');
});

test('a deny without advice still gets a Recover line', () => {
  const home = newHome();
  enforce(home);
  assert.match(decision(run(home, call('NORECOVER'))).permissionDecisionReason, /Recover: \S/);
});

test('an unknown wrapper is answered ask in enforce and logged would-ask in log mode', () => {
  const home = newHome();
  enforce(home);
  const d = decision(run(home, call('ASK')));
  assert.equal(d.permissionDecision, 'ask');
  assert.match(d.permissionDecisionReason, /Recover: run the plain command/);
  const logHome = newHome();
  silent(run(logHome, call('ASK')));
  assert.equal(logLines(logHome)[0].verdict, 'would-ask');
});

test('an info finding is logged and allowed in every mode', () => {
  const home = newHome();
  enforce(home);
  silent(run(home, call('INFO')));
  assert.equal(logLines(home)[0].verdict, 'info');
});

test('hatch on line 1 is accepted for main and logged; refused for a worker, on line 2 and with an empty reason', () => {
  const home = newHome();
  enforce(home);
  silent(run(home, call('# kaizen-allow bad-thing: owner asked for it\nBAD')));
  const [line] = logLines(home);
  assert.equal(line.verdict, 'allow');
  assert.equal(line.rule, 'bad-thing');
  assert.equal(line.hatch, 'owner asked for it');
  assert.equal(run(home, call('# kaizen-allow bad-thing: owner asked for it\r\nBAD')).stdout, '', 'CRLF first line');

  const refused = [
    call('# kaizen-allow bad-thing: reason\nBAD', worker('w1')),
    call('# kaizen-allow bad-thing: reason\nBAD', { agent_id: 'w1', agent_type: 'main' }),
    call('echo hi\n# kaizen-allow bad-thing: reason\nBAD'),
    call('# kaizen-allow bad-thing:\nBAD'),
    call('# kaizen-allow bad-thing:   \nBAD'),
    call('# kaizen-allow other-rule: reason\nBAD'),
    call('\n# kaizen-allow bad-thing: reason\nBAD'),
  ];
  refused.forEach((input, i) => assert.equal(decision(run(newHomeEnforced(), input)).permissionDecision, 'deny', `case ${i}`));
});

test('a hatch reason that holds a token is logged as [redacted:<class>], never verbatim', () => {
  const home = newHomeEnforced();
  const token = `${'gh'}p_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
  assert.equal(tokenClass(token), 'github-token');
  silent(run(home, call(`# kaizen-allow bad-thing: owner pasted ${token} here\nBAD`)));
  assert.ok(!fs.readFileSync(path.join(home, 'logs', 'guards.jsonl'), 'utf8').includes(token));
  const [line] = logLines(home);
  assert.equal(line.verdict, 'allow');
  assert.equal(line.hatch, '[redacted:github-token]');
});

test('a hatch only counts when the rule accepts its reason (a push hatch must quote the owner)', () => {
  const home = newHomeEnforced();
  assert.equal(decision(run(home, call('# kaizen-allow push: because\nPUSH'))).permissionDecision, 'deny');
  silent(run(home, call('# kaizen-allow push: owner said "push it"\nPUSH')));
});

test('parseHatch reads only the first line', () => {
  assert.deepEqual(parseHatch('# kaizen-allow rm-outside: cleaning\nrm x'), { rule: 'rm-outside', reason: 'cleaning' });
  assert.equal(parseHatch('rm x\n# kaizen-allow rm-outside: cleaning'), null);
  assert.equal(parseHatch('# kaizen-allow rm-outside: '), null);
  assert.equal(parseHatch('# something else'), null);
  assert.equal(parseHatch(undefined), null);
});

test('a finding state from the fixed set is logged, anything else (a path, a url) is not', () => {
  const home = newHome();
  enforce(home);
  run(home, call('STATE'));
  run(home, call('STATEBAD'));
  const lines = logLines(home);
  assert.equal(lines.find((l) => l.rule === 'stated' && l.state)?.state, 'git-error');
  assert.equal(lines.filter((l) => l.rule === 'stated' && 'state' in l).length, 1);
  assert.ok(!JSON.stringify(lines).includes('private'));
});

test('an allowlist entry allows a matching subject, is logged, and never matches another subject', () => {
  const home = newHome();
  enforce(home, { allow: [{ guard: 'fixture-guard', rule: 'allowable', match: '^docs/', reason: 'owner reviewed docs' }] });
  silent(run(home, call('ALLOWME')));
  const [line] = logLines(home);
  assert.equal(line.verdict, 'allow');
  assert.equal(line.allowlist, 'owner reviewed docs');
  assert.equal(line.allowEntry, `0:${crypto.createHash('sha256').update('^docs/').digest('hex').slice(0, 12)}`);
  assert.ok(!JSON.stringify(line).includes('docs/'), 'the match text is never logged');

  const other = newHome();
  enforce(other, { allow: [{ guard: 'fixture-guard', rule: 'allowable', match: '^src/', reason: 'elsewhere' }] });
  assert.equal(decision(run(other, call('ALLOWME'))).permissionDecision, 'deny');
  const wrongGuard = newHome();
  enforce(wrongGuard, { allow: [{ guard: 'other-guard', rule: 'allowable', match: '.', reason: 'wrong guard' }] });
  assert.equal(decision(run(wrongGuard, call('ALLOWME'))).permissionDecision, 'deny');
});

test('judge and critical rules deny in log mode, with no hatch and no allowlist', () => {
  const home = newHome();
  config(home, { allow: [{ guard: 'fixture-guard', rule: 'judge-rule', match: '.', reason: 'x' }, { guard: 'fixture-guard', rule: 'critical-rule', match: '.', reason: 'x' }] });
  for (const word of ['JUDGE', 'CRIT']) {
    const r = run(home, call(`# kaizen-allow ${word === 'JUDGE' ? 'judge-rule' : 'critical-rule'}: please\n${word}`));
    assert.equal(r.status, 0, r.stderr);
    const d = decision(r);
    assert.equal(d.permissionDecision, 'deny');
    assert.match(d.permissionDecisionReason, /Recover: \S/);
  }
  assert.deepEqual(logLines(home).map((l) => l.verdict), ['deny', 'deny']);
});

test('two workers with different agent_id have separate counters', () => {
  const home = newHome();
  for (let i = 0; i < 2; i++) {
    silent(run(home, call('BAD', worker('a1'))));
    silent(run(home, call('BAD', worker('b2'))));
  }
  assert.deepEqual(logLines(home).map((l) => `${l.caller}/${l.verdict}`), Array(2).fill(['worker:a1/would-deny', 'worker:b2/would-deny']).flat());
  const state = JSON.parse(fs.readFileSync(statePath(home), 'utf8'));
  assert.deepEqual(state.hits, { 'fixture-guard|worker:a1|bad-thing': 2, 'fixture-guard|worker:b2|bad-thing': 2 });
});

test('in enforce mode the 3rd repeat of the same rule by the same caller is denied and says to stop and ask', () => {
  const home = newHomeEnforced();
  for (let i = 0; i < 2; i++) {
    const first = decision(run(home, call('BAD', worker('a1'))));
    assert.doesNotMatch(first.permissionDecisionReason, /stop retrying/);
  }
  const r = run(home, call('BAD', worker('a1')));
  assert.equal(r.status, 0, r.stderr);
  const d = decision(r);
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /stop and ask the orchestrator/);
  assert.match(d.permissionDecisionReason, /Recover: /);
  assert.equal(logLines(home).at(-1).verdict, 'deny');
  // another caller, or another session, starts at zero
  for (const other of [call('BAD', worker('c3')), call('BAD', worker('a1', { session_id: 's2' }))]) {
    assert.doesNotMatch(decision(run(home, other)).permissionDecisionReason, /stop retrying/);
  }
});

test('in enforce mode after 20 denies in a session the 21st flagged call is answered ask; a judge deny stays deny', () => {
  const home = newHomeEnforced();
  for (let i = 0; i < 20; i++) assert.equal(decision(run(home, call('BAD', worker(`w${i}`)))).permissionDecision, 'deny');
  const d = decision(run(home, call('BAD', worker('w99'))));
  assert.equal(d.permissionDecision, 'ask');
  assert.match(d.permissionDecisionReason, /20 denies/);
  assert.equal(decision(run(home, call('JUDGE', worker('w100')))).permissionDecision, 'deny');
  // other sessions are not affected
  assert.equal(decision(run(home, call('BAD', worker('w0', { session_id: 's2' })))).permissionDecision, 'deny');
});

test('in log mode 25 repeats never block: the cap and the ceiling only log would-deny and would-ask', () => {
  const home = newHome();
  for (let i = 0; i < 25; i++) silent(run(home, call('BAD', worker('a1'))));
  assert.deepEqual(new Set(logLines(home).map((l) => l.verdict)), new Set(['would-deny']));
  assert.equal(logLines(home).length, 25);
  const other = newHome();
  for (let i = 0; i < 25; i++) silent(run(other, call('BAD', worker(`w${i}`))));
  const verdicts = logLines(other).map((l) => l.verdict);
  assert.deepEqual([...new Set(verdicts.slice(0, 20))], ['would-deny']);
  assert.deepEqual([...new Set(verdicts.slice(20))], ['would-ask']);
});

test('the judge deny beats the ceiling, the allowlist and the hatch', () => {
  const home = newHome();
  writeJson(statePath(home), { denies: 20, hits: {} });
  config(home, { allow: [{ guard: 'fixture-guard', rule: 'judge-rule', match: '.', reason: 'x' }] });
  assert.equal(decision(run(home, call('# kaizen-allow judge-rule: please\nJUDGE'))).permissionDecision, 'deny');
});

test('the retry cap and the ceiling beat the hatch, never an allowlist entry', () => {
  const home = newHomeEnforced();
  writeJson(statePath(home), { denies: 3, hits: { 'fixture-guard|main|bad-thing': 2 } });
  assert.match(decision(run(home, call('# kaizen-allow bad-thing: please\nBAD'))).permissionDecisionReason, /stop and ask the orchestrator/);
  const full = newHomeEnforced();
  writeJson(statePath(full), { denies: 20, hits: {} });
  assert.equal(decision(run(full, call('# kaizen-allow bad-thing: please\nBAD'))).permissionDecision, 'ask');
});

test('an owner hatch (ownerOverCap and a hatchValid that demands the owner words) is honoured at the retry cap and at the ceiling; any other hatch stays braked', () => {
  const capped = (rule) => ({ denies: 3, hits: { [`fixture-guard|main|${rule}`]: 2 } });
  for (const [state, braked] of [[capped, 'deny'], [() => ({ denies: 20, hits: {} }), 'ask']]) {
    const at = (rule, command) => { const home = newHomeEnforced(); writeJson(statePath(home), state(rule)); return [home, run(home, call(command))]; };
    const [owner, ok] = at('owner-kill', '# kaizen-allow owner-kill: owner said "stop it"\nOKILL');
    silent(ok);
    assert.deepEqual([logLines(owner).at(-1).verdict, logLines(owner).at(-1).hatch], ['allow', 'owner said "stop it"']);
    assert.equal(decision(at('owner-kill', '# kaizen-allow owner-kill: because\nOKILL')[1]).permissionDecision, braked, 'no owner words');
    assert.equal(decision(at('push', '# kaizen-allow push: owner said "push it"\nPUSH')[1]).permissionDecision, braked, 'a rule without ownerOverCap');
    assert.equal(decision(at('loose-cap', '# kaizen-allow loose-cap: owner said "go"\nLOOSE')[1]).permissionDecision, braked, 'ownerOverCap without a hatchValid');
  }
});

test('ownerQuote: a complete quoted text of three or more whole characters, with a letter or a digit, that is no placeholder', () => {
  const taken = [
    'the owner said "yes"',
    'the owner said \u201cyes\u201d',
    '"Go ahead and push it, that is fine."',
    'the owner said "don\'t wait, do it"',
    'the owner said "s\u00ed, ambas"',
    'the owner said "\u53ef\u4ee5\u63a8\u9001"', // Chinese: go ahead and push
    'the owner said "\u{2000B}\u{2000B}\u{2000B}"',
    'the owner said "123"',
    'after the review the owner wrote "push it" in the chat',
    'the owner said "ok" and later "go on"',
    'the owner said "<b> is the one"',
    'the owner said "push it\u201d',
    'the owner said \u201cpush it"',
  ];
  const refused = [
    'the owner said yes',
    'the owner said "ok"',
    'the owner said "ok" and "no"',
    'the owner said \u201cok\u201d and \u201cno\u201d',
    'the owner said "ok" and \u201cno\u201d',
    'the owner said "   "',
    'the owner said "  ok  "',
    'the owner said "\u{2000B}\u{2000B}"', // two characters, four code units
    'the owner said "..."',
    'the owner said "<owner words>"',
    'the owner said \u201c<owner words>\u201d',
    'the owner said " <reason> "',
    'the owner said "yes',
    'the owner said \u201dyes\u201c',
  ];
  assert.deepEqual(taken.filter((r) => !guardCore.ownerQuote(r)), [], 'refused, and it should be taken');
  assert.deepEqual(refused.filter((r) => guardCore.ownerQuote(r)), [], 'taken, and it should be refused');
  const started = performance.now();
  for (const mark of ['"', '\u201c', '\u201d', '<', ' ']) assert.equal(guardCore.ownerQuote(mark.repeat(100_000)), false);
  assert.ok(performance.now() - started < 1000, 'a long line is read in linear time');
});

test('an allowlist match is allowed at the cap and at the ceiling and counts toward neither', () => {
  const allow = [{ guard: 'fixture-guard', rule: 'allowable', match: '^docs/', reason: 'owner reviewed docs' }];
  const home = perRuleHome('enforce', undefined, { allow });
  writeJson(statePath(home), { denies: 20, hits: { 'fixture-guard|main|allowable': 9 } });
  for (let i = 0; i < 5; i++) silent(run(home, call('ALLOWME')));
  assert.deepEqual(logLines(home).map((l) => l.verdict), Array(5).fill('allow'));
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath(home), 'utf8')), { denies: 20, hits: { 'fixture-guard|main|allowable': 9 } });
});

test('a counter state that cannot be read or is not valid exits 1; a missing one is the first use', () => {
  for (const make of [
    (file) => writeJson(file, 'not json'),
    (file) => writeJson(file, '{}'),
    (file) => writeJson(file, { denies: 'many', hits: {} }),
    (file) => fs.mkdirSync(file, { recursive: true }),
  ]) {
    const home = newHomeEnforced();
    make(statePath(home));
    const r = run(home, call('BAD'));
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /guard state/);
    assert.equal(r.stdout, '');
  }
  silent(run(newHome(), call('BAD')));
});

test('a stale lock is broken, the count is kept and no lock or stale file stays behind', () => {
  const home = newHome();
  silent(run(home, call('BAD')));
  const lock = `${statePath(home)}.lock`;
  fs.writeFileSync(lock, 'left by a crashed hook');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  silent(run(home, call('BAD')));
  assert.equal(JSON.parse(fs.readFileSync(statePath(home), 'utf8')).denies, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(statePath(home))), ['guards-s1.json']);
});

test('hooks that find the same stale lock lose no count', async () => {
  for (let round = 0; round < 4; round++) {
    const home = newHome();
    const lock = `${statePath(home)}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, 'left by a crashed hook');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    const codes = await Promise.all(Array.from({ length: 10 }, (_, i) => runAsync(home, call('BAD', worker(`s${i}`)))));
    assert.deepEqual(codes, Array(10).fill(0));
    assert.equal(JSON.parse(fs.readFileSync(statePath(home), 'utf8')).denies, 10, `round ${round}`);
    assert.deepEqual(fs.readdirSync(path.dirname(statePath(home))), ['guards-s1.json']);
  }
});

test('a hook releases only the lock it still owns', () => {
  const home = newHome();
  const before = process.env.KAIZEN_GUARD_HOME;
  process.env.KAIZEN_GUARD_HOME = home;
  try {
    const lock = `${statePath(home)}.lock`;
    // while this hook works, its lock is broken as stale and another hook takes a new one
    withState('s1', () => { fs.rmSync(lock); fs.writeFileSync(lock, 'token of another hook'); });
    assert.equal(fs.readFileSync(lock, 'utf8'), 'token of another hook');
    fs.rmSync(lock);
    withState('s1', () => {}); // a normal hook still removes its own lock
    assert.equal(fs.existsSync(lock), false);
  } finally {
    if (before === undefined) delete process.env.KAIZEN_GUARD_HOME; else process.env.KAIZEN_GUARD_HOME = before;
  }
});

test('10 parallel processes updating the counters lose no count', async () => {
  const home = newHome();
  const codes = await Promise.all(Array.from({ length: 10 }, (_, i) => runAsync(home, call('BAD', worker(`p${i}`)))));
  assert.deepEqual(codes, Array(10).fill(0));
  const state = JSON.parse(fs.readFileSync(statePath(home), 'utf8'));
  assert.equal(state.denies, 10);
  assert.equal(Object.keys(state.hits).length, 10);
  assert.equal(logLines(home).length, 10);
  assert.deepEqual(fs.readdirSync(path.dirname(statePath(home))), ['guards-s1.json']);
});

test('the log has no command text and no matched secret, only the rule and the token class', () => {
  const home = newHome();
  const token = `${'gh'}p_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
  const command = `curl -H "Authorization: ${token}" https://example.invalid/SECRET`;
  silent(run(home, call(command)));
  const raw = fs.readFileSync(path.join(home, 'logs', 'guards.jsonl'), 'utf8');
  assert.ok(!raw.includes(token));
  assert.ok(!raw.includes('curl'));
  assert.ok(!raw.includes('example.invalid'));
  const [line] = logLines(home);
  assert.equal(line.rule, 'secret-seen');
  assert.equal(line.tokenClass, 'github-token');
});

test('a finding with a pane logs it as the pane field; one without a pane logs no pane key', () => {
  const home = newHome();
  silent(run(home, call('PANED')));
  silent(run(home, call('BAD'), {}));
  const lines = logLines(home);
  assert.equal(lines.find((l) => l.rule === 'paned').pane, 'run7-2');
  assert.equal(lines.find((l) => l.rule === 'paned').trigger, 'config-dir');
  assert.deepEqual([lines.find((l) => l.rule === 'paned').class, lines.find((l) => l.rule === 'paned').head], ['read-only', 'log']);
  assert.ok(!('pane' in lines.find((l) => l.rule === 'bad-thing')) && !('trigger' in lines.find((l) => l.rule === 'bad-thing')) && !('class' in lines.find((l) => l.rule === 'bad-thing')) && !('head' in lines.find((l) => l.rule === 'bad-thing')));
});

test('the crash switch names one guard: that guard fails before any rule runs, any other value crashes nothing', () => {
  const r = run(newHome(), call('ls'), { KAIZEN_GUARD_FORCE_FAIL: 'fixture-guard' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /forced failure/);
  for (const other of ['1', 'other-guard', 'fixture-guard-2', '']) silent(run(newHome(), call('ls'), { KAIZEN_GUARD_FORCE_FAIL: other }));
});

test('a rule with enforce: true keeps the retry cap and the ceiling in log mode', () => {
  const home = newHome();
  for (let i = 0; i < 2; i++) assert.doesNotMatch(decision(run(home, call('ENFORCED', worker('a1')))).permissionDecisionReason, /hit rule/);
  const third = decision(run(home, call('ENFORCED', worker('a1'))));
  assert.equal(third.permissionDecision, 'deny');
  assert.match(third.permissionDecisionReason, /hit rule enforced-rule 3 or more times/);
  const full = newHome();
  writeJson(statePath(full), { denies: 20, hits: {} });
  assert.equal(decision(run(full, call('ENFORCED', worker('a1')))).permissionDecision, 'ask');
});

test('an enforce: true deny is not hidden by an ask from an earlier rule on the same command', () => {
  const home = newHomeEnforced();
  const r = run(home, call('ASK ENFORCED'));
  assert.equal(decision(r).permissionDecision, 'deny');
  assert.deepEqual(logLines(home).map((l) => [l.rule, l.verdict]), [['enforced-rule', 'deny']]);
});

test('a rule with enforce: true denies in log mode; the hatch still unlocks it and the other rules stay in log mode', () => {
  const home = newHome();
  const r = run(home, call('ENFORCED'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(decision(r).permissionDecision, 'deny');
  assert.deepEqual(logLines(home).map((l) => l.verdict), ['deny']);
  const hatched = run(home, call('# kaizen-allow enforced-rule: because\nENFORCED'));
  silent(hatched);
  assert.equal(logLines(home).at(-1).verdict, 'allow');
  silent(run(home, call('BAD')));
  assert.equal(logLines(home).at(-1).verdict, 'would-deny');
});

// Per-rule mode: guards.<guard>.rules = { "<rule>": "log" | "enforce" } overrides the guard mode for that rule.
const ruleMode = (home, mode, rules, extra = {}) => config(home, { guards: { 'fixture-guard': { mode, rules } }, ...extra });
const perRuleHome = (mode, rules, extra) => { const home = newHome(); ruleMode(home, mode, rules, extra); return home; };

test('per-rule mode: a rule set to enforce under a log guard denies while another rule of the guard stays would-deny', () => {
  const home = perRuleHome('log', { 'bad-thing': 'enforce' });
  const r = run(home, call('BAD'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(decision(r).permissionDecision, 'deny');
  silent(run(home, call('NORECOVER')));
  assert.deepEqual(logLines(home).map((l) => [l.rule, l.verdict]), [['bad-thing', 'deny'], ['no-recover', 'would-deny']]);
});

test('per-rule mode: a rule set to log under an enforce guard logs would-deny and answers nothing; the other rules still deny', () => {
  const home = perRuleHome('enforce', { 'bad-thing': 'log' });
  silent(run(home, call('BAD')));
  assert.equal(logLines(home)[0].verdict, 'would-deny');
  assert.equal(decision(run(home, call('NORECOVER'))).permissionDecision, 'deny');
});

test('per-rule mode: a config log never weakens a rule with enforce: true', () => {
  for (const guardMode of ['log', 'enforce']) {
    const home = perRuleHome(guardMode, { 'enforced-rule': 'log' });
    assert.equal(decision(run(home, call('ENFORCED'))).permissionDecision, 'deny', guardMode);
    assert.equal(logLines(home)[0].verdict, 'deny');
  }
});

test('per-rule mode: judge and critical rules still deny when the config says log', () => {
  const home = perRuleHome('log', { 'judge-rule': 'log', 'critical-rule': 'log' });
  for (const word of ['JUDGE', 'CRIT']) assert.equal(decision(run(home, call(word))).permissionDecision, 'deny', word);
  assert.deepEqual(logLines(home).map((l) => l.verdict), ['deny', 'deny']);
});

test('per-rule mode: an enforce rule is ranked before the ask of a log rule on the same command', () => {
  const home = perRuleHome('log', { allowable: 'enforce' }); // declared after the ask rule, so only the rank puts it first
  assert.equal(decision(run(home, call('ASK ALLOWME'))).permissionDecision, 'deny');
  assert.deepEqual(logLines(home).map((l) => [l.rule, l.verdict]), [['allowable', 'deny']]);
});

test('per-rule mode: the hatch and the allowlist still allow a per-rule enforce finding', () => {
  const home = perRuleHome('log', { 'bad-thing': 'enforce', allowable: 'enforce' }, { allow: [{ guard: 'fixture-guard', rule: 'allowable', match: '^docs/', reason: 'owner reviewed docs' }] });
  silent(run(home, call('# kaizen-allow bad-thing: owner asked for it\nBAD')));
  silent(run(home, call('ALLOWME')));
  assert.deepEqual(logLines(home).map((l) => [l.rule, l.verdict]), [['bad-thing', 'allow'], ['allowable', 'allow']]);
});

test('per-rule mode: the 3rd hit of the same caller on a per-rule enforce rule is denied as a repeat', () => {
  const home = perRuleHome('log', { 'bad-thing': 'enforce' });
  for (let i = 0; i < 2; i++) assert.doesNotMatch(decision(run(home, call('BAD', worker('a1')))).permissionDecisionReason, /hit rule/);
  const third = decision(run(home, call('BAD', worker('a1'))));
  assert.equal(third.permissionDecision, 'deny');
  assert.match(third.permissionDecisionReason, /hit rule bad-thing 3 or more times/);
});

test('per-rule mode: after 20 log-mode would-denies in a session a per-rule enforce finding answers ask', () => {
  const home = perRuleHome('log', { 'bad-thing': 'enforce' });
  for (let i = 0; i < 20; i++) silent(run(home, call('NORECOVER', worker(`w${i}`))));
  assert.deepEqual([...new Set(logLines(home).map((l) => l.verdict))], ['would-deny']);
  const d = decision(run(home, call('BAD', worker('w99'))));
  assert.equal(d.permissionDecision, 'ask');
  assert.match(d.permissionDecisionReason, /20 denies/);
});

test('per-rule mode: at the retry cap and at the ceiling a hatch does not get a per-rule enforce finding through, an allowlist entry does', () => {
  const allow = [{ guard: 'fixture-guard', rule: 'allowable', match: '^docs/', reason: 'owner reviewed docs' }];
  const capped = { denies: 3, hits: { 'fixture-guard|main|bad-thing': 2, 'fixture-guard|main|allowable': 2 } };
  const full = { denies: 20, hits: {} };
  for (const [state, verdict] of [[capped, 'deny'], [full, 'ask']]) {
    const hatched = perRuleHome('log', { 'bad-thing': 'enforce' });
    writeJson(statePath(hatched), state);
    assert.equal(decision(run(hatched, call('# kaizen-allow bad-thing: please\nBAD'))).permissionDecision, verdict);
    assert.equal(logLines(hatched).at(-1).verdict, verdict);
    const listed = perRuleHome('log', { allowable: 'enforce' }, { allow });
    writeJson(statePath(listed), state);
    silent(run(listed, call('ALLOWME')));
    assert.equal(logLines(listed).at(-1).verdict, 'allow');
  }
});

test('per-rule mode: a bad value, a rules entry that is not an object and an unknown rule name each exit 1 and name guards.json', () => {
  const cases = [
    [{ 'bad-thing': 'loud' }, /bad-thing/],
    [{ 'bad-thing': true }, /bad-thing/],
    [['bad-thing'], /rules/],
    ['enforce', /rules/],
    [null, /rules/],
    [{ 'no-such-rule': 'enforce' }, /no-such-rule/],
    [{ 'bad-thing': 'enforce', 'no-such-rule': 'log' }, /no-such-rule/],
  ];
  for (const [rules, why] of cases) {
    const home = perRuleHome('log', rules);
    const r = run(home, call('ls'));
    assert.equal(r.status, 1, JSON.stringify(rules));
    assert.match(r.stderr, /guards\.json/);
    assert.match(r.stderr, why);
    assert.match(r.stderr, /fixture-guard/);
    assert.equal(r.stdout, '');
  }
});

test('per-rule mode: a guard without rules, or with an empty rules object, keeps the guard mode for every rule', () => {
  for (const rules of [undefined, {}]) {
    const home = perRuleHome('log', rules);
    silent(run(home, call('BAD')));
    assert.equal(logLines(home)[0].verdict, 'would-deny');
    const strict = perRuleHome('enforce', rules);
    assert.equal(decision(run(strict, call('BAD'))).permissionDecision, 'deny');
  }
});

test('the shipped default config is log mode per guard plus the rules with no recorded false block, set to enforce', () => {
  const shipped = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../guards.default.json', import.meta.url)), 'utf8'));
  const enforced = (...names) => Object.fromEntries(names.map((n) => [n, 'enforce']));
  assert.deepEqual(shipped, {
    guards: {
      'danger-guard': { mode: 'log', rules: enforced('reset-hard', 'protected-branch-delete', 'stdin-wait', 'force-push', 'git-clean', 'no-verify') },
      'sensitive-path-guard': { mode: 'log' },
      'commit-guard': { mode: 'log', rules: enforced('workflow-phrase', 'secret-token', 'diff-secret-token', 'ai-attribution') },
      'install-gate': { mode: 'log', rules: enforced('install-unscanned', 'install-no-inventory', 'install-no-review', 'install-warn') },
      'codex-guard': { mode: 'enforce' },
      'publish-guard': { mode: 'enforce', rules: { 'local-merge': 'log', suite: 'log' } },
      'quota-guard': { mode: 'log' },
      'session-check': { mode: 'log', rules: { ...enforced('lesson-ladder', 'memory-fallback', 'skill-eval'), handoff: 'log', archive: 'log' } },
    },
    allow: [],
  });
});

test('rotation keeps exactly one older generation', () => {
  const home = newHome();
  const logs = path.join(home, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'runs.1.jsonl'), 'older generation\n');
  fs.writeFileSync(path.join(logs, 'runs.jsonl'), Buffer.alloc(RUN_LOG_MAX + 1, 'x'));
  process.env.KAIZEN_GUARD_HOME = home;
  try { assert.equal(guardCore.logRun('other-hook', { session: 's1', toolUseId: 'toolu_after', ms: 1 }), true); } finally { delete process.env.KAIZEN_GUARD_HOME; }
  assert.deepEqual(fs.readdirSync(logs).filter((f) => f.startsWith('runs')).sort(), ['runs.1.jsonl', 'runs.jsonl']);
  assert.equal(fs.statSync(path.join(logs, 'runs.1.jsonl')).size, RUN_LOG_MAX + 1);
  fs.rmSync(home, { recursive: true, force: true });
});

// Rotation races. The limit is shrunk through the test-only override, so the generations stay small.
const SMALL_MAX = 4096;
const OLD_GENERATION = `${'x'.repeat(SMALL_MAX)}\n`;
const smallEnv = (home) => ({ KAIZEN_GUARD_HOME: home, KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_RUN_LOG_MAX: String(SMALL_MAX) });
const inEnv = (env, fn) => {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};
const logFile = (home, name) => path.join(home, 'logs', name);
const fullHome = () => {
  const home = newHome();
  fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
  fs.writeFileSync(logFile(home, 'runs.jsonl'), OLD_GENERATION);
  return home;
};
const runFiles = (home) => fs.readdirSync(path.join(home, 'logs')).filter((f) => f.startsWith('runs')).sort();
const componentsIn = (home, name) => (fs.existsSync(logFile(home, name)) ? [...fs.readFileSync(logFile(home, name), 'utf8').matchAll(/"component":"([^"]+)"/g)].map((m) => m[1]) : []);
const logAs = (home, component) => inEnv(smallEnv(home), () => guardCore.logRun(component));
const inChild = (home, script) => spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, ...smallEnv(home) } });
// Replaces one fs function for the length of fn: guard-core reads the same default fs object.
const patched = (name, make, fn) => {
  const real = fs[name];
  fs[name] = make(real);
  try { return fn(); } finally { fs[name] = real; }
};

test('processes that reach the limit together rotate once and lose no line', async () => {
  const PROCESSES = 8;
  const ROUNDS = 250;
  const STEP_MS = 15;
  const homes = Array.from({ length: ROUNDS }, () => {
    const home = fullHome();
    fs.writeFileSync(logFile(home, 'runs.1.jsonl'), 'older generation\n'); // the usual case: the rename replaces one
    return home;
  });
  const list = path.join(root, 'racer-homes.json');
  writeJson(list, homes);
  const racer = path.join(root, 'racer.mjs');
  fs.writeFileSync(racer, `import fs from 'node:fs';
import { logRun } from ${JSON.stringify(core)};
const [start, id, list] = process.argv.slice(2);
const failed = [];
JSON.parse(fs.readFileSync(list, 'utf8')).forEach((home, round) => {
  while (Date.now() < Number(start) + round * ${STEP_MS});
  // a random offset under 2 ms: some racers arrive while another is between its size check and its rename
  for (const until = performance.now() + Math.random() * 2; performance.now() < until;);
  process.env.KAIZEN_GUARD_HOME = home;
  if (!logRun(id)) failed.push(round);
});
process.stdout.write(JSON.stringify(failed));
`);
  const start = Date.now() + 1500; // every racer is loaded before the first round starts
  const ids = Array.from({ length: PROCESSES }, (_, i) => `racer-${i}`);
  const results = await Promise.all(ids.map((id) => new Promise((resolve) => {
    const p = spawn(process.execPath, [racer, String(start), id, list], { env: { ...process.env, ...smallEnv(homes[0]) } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (status) => resolve([status, out, err]));
  })));
  for (const r of results) assert.deepEqual(r, [0, '[]', '']);
  homes.forEach((home, round) => {
    const old = fs.existsSync(logFile(home, 'runs.1.jsonl')) ? fs.readFileSync(logFile(home, 'runs.1.jsonl'), 'utf8') : '';
    assert.ok(old.startsWith(OLD_GENERATION), `round ${round}: the old generation is gone from runs.1.jsonl`);
    assert.deepEqual([...componentsIn(home, 'runs.1.jsonl'), ...componentsIn(home, 'runs.jsonl')].sort(), ids, `round ${round}`);
    assert.deepEqual(runFiles(home), ['runs.1.jsonl', 'runs.jsonl'], `round ${round}`);
  });
});

test('a hook that saw the old size does not rotate again after another one rotated', () => {
  const home = fullHome();
  let other;
  // the other process rotates between this call's size check and its next step
  patched('statSync', (real) => (p, ...rest) => {
    const stat = real(p, ...rest);
    if (!other && String(p).endsWith('runs.jsonl')) other = inChild(home, `import { logRun } from ${JSON.stringify(core)}; process.exit(logRun('other') ? 0 : 1);`);
    return stat;
  }, () => assert.equal(logAs(home, 'mine'), true));
  assert.equal(other.status, 0, other.stderr);
  assert.equal(fs.readFileSync(logFile(home, 'runs.1.jsonl'), 'utf8'), OLD_GENERATION);
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['other', 'mine']);
  assert.deepEqual(runFiles(home), ['runs.1.jsonl', 'runs.jsonl']);
});

test('a rotation that fails keeps the line, returns true and is retried by the next call', () => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    const home = fullHome();
    patched('renameSync', () => () => { throw Object.assign(new Error(code), { code }); }, () => assert.equal(logAs(home, 'blocked'), true, code));
    assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['blocked'], code);
    assert.deepEqual(runFiles(home), ['runs.jsonl'], code);
    assert.equal(logAs(home, 'next'), true);
    assert.deepEqual(componentsIn(home, 'runs.1.jsonl'), ['blocked'], code);
    assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['next'], code);
  }
});

// Windows refuses to rename over a file that a reader holds open; elsewhere the rotation just happens.
test('a reader that holds runs.1.jsonl costs no run line', () => {
  const home = fullHome();
  fs.writeFileSync(logFile(home, 'runs.1.jsonl'), 'older generation\n');
  const fd = fs.openSync(logFile(home, 'runs.1.jsonl'), 'r');
  try { assert.equal(logAs(home, 'while-held'), true); } finally { fs.closeSync(fd); }
  assert.deepEqual([...componentsIn(home, 'runs.1.jsonl'), ...componentsIn(home, 'runs.jsonl')], ['while-held']);
  if (process.platform !== 'win32') return;
  assert.equal(fs.readFileSync(logFile(home, 'runs.1.jsonl'), 'utf8'), 'older generation\n');
  assert.equal(logAs(home, 'after'), true);
  assert.deepEqual(componentsIn(home, 'runs.1.jsonl'), ['while-held']);
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['after']);
});

const backdate = (file) => { const old = new Date(Date.now() - 60000); fs.utimesSync(file, old, old); };

test('the lock a crashed rotation leaves behind is not waited for while fresh and is broken once stale', () => {
  const home = fullHome();
  // the process dies between taking the rotation lock and the rename, as a killed hook would
  const crashed = inChild(home, `import fs from 'node:fs';
import { logRun } from ${JSON.stringify(core)};
fs.renameSync = () => process.exit(7);
logRun('crashed');`);
  assert.equal(crashed.status, 7, crashed.stderr);
  assert.deepEqual(runFiles(home), ['runs.jsonl', 'runs.jsonl.lock']);
  const t = performance.now();
  assert.equal(logAs(home, 'busy'), true);
  assert.ok(performance.now() - t < 1000, 'a held lock is not waited for');
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['busy']);
  assert.equal(fs.existsSync(logFile(home, 'runs.1.jsonl')), false);
  backdate(logFile(home, 'runs.jsonl.lock'));
  assert.equal(logAs(home, 'breaks'), true);
  assert.equal(logAs(home, 'rotates'), true);
  assert.deepEqual(componentsIn(home, 'runs.1.jsonl'), ['busy', 'breaks']);
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['rotates']);
  assert.deepEqual(runFiles(home), ['runs.1.jsonl', 'runs.jsonl']);
});

// Only the holder of the break claim removes a stale lock, or a late hook could remove the fresh lock that replaced it.
test('a stale lock is left alone while another hook breaks it, and a claim left by a crash is cleared', () => {
  const home = fullHome();
  const lock = logFile(home, 'runs.jsonl.lock');
  const claim = `${lock}.break`;
  fs.writeFileSync(lock, '');
  backdate(lock);
  fs.writeFileSync(claim, '');
  assert.equal(logAs(home, 'one'), true);
  assert.deepEqual(runFiles(home), ['runs.jsonl', 'runs.jsonl.lock', 'runs.jsonl.lock.break']);
  backdate(claim);
  for (const id of ['two', 'three', 'four']) assert.equal(logAs(home, id), true);
  assert.deepEqual(componentsIn(home, 'runs.1.jsonl'), ['one', 'two', 'three']);
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['four']);
  assert.deepEqual(runFiles(home), ['runs.1.jsonl', 'runs.jsonl']);
});

test('the run log limit override works only under KAIZEN_GUARD_TEST=1 with a positive number', () => {
  for (const [flag, value] of [['', String(SMALL_MAX)], ['1', 'abc'], ['1', '0'], ['1', '-5'], ['1', '']]) {
    const home = fullHome();
    inEnv({ ...smallEnv(home), KAIZEN_GUARD_TEST: flag, KAIZEN_GUARD_RUN_LOG_MAX: value }, () => guardCore.logRun('kept'));
    assert.deepEqual(runFiles(home), ['runs.jsonl'], `flag "${flag}" value "${value}"`);
  }
});

// the age is read again under the break claim
test('a hook that saw a stale lock does not remove the fresh lock that replaced it', () => {
  const home = fullHome();
  const lock = logFile(home, 'runs.jsonl.lock');
  fs.writeFileSync(lock, '');
  backdate(lock);
  let replaced = false;
  // another hook breaks the stale lock and takes a new one right after this call read the old age
  patched('statSync', (real) => (p, ...rest) => {
    const stat = real(p, ...rest);
    if (!replaced && String(p) === lock) { replaced = true; fs.rmSync(lock); fs.writeFileSync(lock, ''); }
    return stat;
  }, () => assert.equal(logAs(home, 'late'), true));
  assert.ok(replaced);
  assert.deepEqual(runFiles(home), ['runs.jsonl', 'runs.jsonl.lock']);
});

// no extra work below the limit
test('below the limit a call does one stat and opens no lock', () => {
  const home = newHome();
  assert.equal(logAs(home, 'first'), true);
  const stats = [];
  const locks = [];
  patched('statSync', (real) => (p, ...rest) => { stats.push(path.basename(String(p))); return real(p, ...rest); }, () => {
    patched('openSync', (real) => (p, ...rest) => { if (String(p).includes('.lock')) locks.push(String(p)); return real(p, ...rest); }, () => assert.equal(logAs(home, 'second'), true));
  });
  assert.deepEqual(stats, ['runs.jsonl']);
  assert.deepEqual(locks, []);
});

// no wait over about 100 ms
test('a taken rotation lock costs a call no wait', () => {
  const home = fullHome();
  fs.writeFileSync(logFile(home, 'runs.jsonl.lock'), '');
  // the fastest of five calls: a busy machine slows some calls, a wait in the code slows every call
  const times = Array.from({ length: 5 }, () => { const t = performance.now(); assert.equal(logAs(home, 'busy'), true); return performance.now() - t; });
  assert.ok(Math.min(...times) < 100, `fastest call took ${Math.min(...times)} ms`);
});

// crash recovery boundary
test('a rotation lock is stale after 10 s, not before', () => {
  for (const [ageMs, left] of [[5000, true], [15000, false]]) {
    const home = fullHome();
    const lock = logFile(home, 'runs.jsonl.lock');
    fs.writeFileSync(lock, '');
    const then = new Date(Date.now() - ageMs);
    fs.utimesSync(lock, then, then);
    assert.equal(logAs(home, 'one'), true);
    assert.equal(fs.existsSync(lock), left, `${ageMs} ms`);
  }
});

// deterministic version of the race
test('a hook that arrives while another one is renaming only appends', () => {
  const home = fullHome();
  let other;
  patched('renameSync', (real) => (...args) => {
    other ??= inChild(home, `import { logRun } from ${JSON.stringify(core)}; process.exit(logRun('other') ? 0 : 1);`);
    return real(...args);
  }, () => assert.equal(logAs(home, 'mine'), true));
  assert.equal(other.status, 0, other.stderr);
  assert.ok(fs.readFileSync(logFile(home, 'runs.1.jsonl'), 'utf8').startsWith(OLD_GENERATION));
  assert.deepEqual(componentsIn(home, 'runs.1.jsonl'), ['other']);
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['mine']);
});

test('a rotation whose rename fails is noted once on stderr and keeps the line', () => {
  const home = fullHome();
  fs.mkdirSync(logFile(home, 'runs.1.jsonl')); // a folder in the way makes the rename itself fail
  const r = inChild(home, `import { logRun } from ${JSON.stringify(core)}; process.exit(logRun('noted') ? 0 : 1);`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^noted: cannot rotate the run log now: .*rename.*\n$/);
  assert.equal(r.stdout, '');
  assert.ok(fs.readFileSync(logFile(home, 'runs.jsonl'), 'utf8').startsWith(OLD_GENERATION));
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['noted']);
  // a note that cannot be written costs nothing
  patched('writeSync', (real) => (fd, ...rest) => { if (fd === 2) throw new Error('stderr is closed'); return real(fd, ...rest); }, () => assert.equal(logAs(home, 'mute'), true));
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['noted', 'mute']);
});

test('a taken rotation lock or a file already renamed away is not noted', () => {
  const taken = fullHome();
  fs.writeFileSync(logFile(taken, 'runs.jsonl.lock'), '');
  const gone = fullHome();
  for (const [home, setup] of [
    [taken, ''],
    [gone, `import fs from 'node:fs'; fs.renameSync = () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); };`],
  ]) {
    const r = inChild(home, `${setup}
import { logRun } from ${JSON.stringify(core)}; process.exit(logRun('quiet') ? 0 : 1);`);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
    assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['quiet']);
  }
});

test('a hook removes the rotation lock only while it is still its own', () => {
  const home = fullHome();
  const lock = logFile(home, 'runs.jsonl.lock');
  // while this hook renames, another one breaks its lock as stale and takes a new one
  patched('renameSync', (real) => (...args) => {
    fs.rmSync(lock);
    fs.writeFileSync(lock, 'another-hook');
    return real(...args);
  }, () => assert.equal(logAs(home, 'slow-holder'), true));
  assert.equal(fs.readFileSync(lock, 'utf8'), 'another-hook');
  assert.equal(fs.readFileSync(logFile(home, 'runs.1.jsonl'), 'utf8'), OLD_GENERATION);
  assert.deepEqual(componentsIn(home, 'runs.jsonl'), ['slow-holder']);
});

test('null options write the same run log line as no options', () => {
  const home = newHome();
  inEnv(smallEnv(home), () => {
    assert.equal(guardCore.logRun('bare'), true);
    assert.equal(guardCore.logRun('bare', null), true);
  });
  const [none, nulled] = fs.readFileSync(logFile(home, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => ({ ...JSON.parse(l), time: 'any' }));
  assert.deepEqual(nulled, none);
});

// An enforced deny wins over an enforced ask and over a ceiling ask. The fixture's PANED rule is declared after its ask rule.
const ledger = (home) => logLines(home).map((l) => [l.rule, l.verdict]);
const counters = (home) => (fs.existsSync(statePath(home)) ? JSON.parse(fs.readFileSync(statePath(home), 'utf8')) : null);
const hit = (rule) => `fixture-guard|main|${rule}`;

test('an enforced deny from a later rule wins over an enforced ask; both rows are logged and the deny is not counted', () => {
  const home = newHomeEnforced();
  const d = decision(run(home, call('ASK PANED')));
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /pane finding/);
  assert.deepEqual(ledger(home), [['unknown-wrapper', 'ask'], ['paned', 'deny']]);
  assert.equal(counters(home), null);
  assert.equal(runLines(home).at(-1).verdict, 'deny');
});

// Counting the winning deny would bring the ceiling one call closer and answer a later deny with an ask.
test('the deny that wins over an ask leaves the counters alone, so the next deny of the session is still a deny', () => {
  const home = newHomeEnforced();
  writeJson(statePath(home), { denies: 19, hits: {} });
  assert.equal(decision(run(home, call('ASK PANED'))).permissionDecision, 'deny');
  const afterFirst = counters(home);
  assert.equal(decision(run(home, call('BAD'))).permissionDecision, 'deny');
  assert.deepEqual(afterFirst, { denies: 19, hits: {} });
  assert.deepEqual(counters(home), { denies: 20, hits: { [hit('bad-thing')]: 1 } });
});

test('the deny also wins when the ask rule outranks it because guards.json names it', () => {
  const home = perRuleHome('enforce', { 'unknown-wrapper': 'enforce' });
  assert.equal(decision(run(home, call('ASK PANED'))).permissionDecision, 'deny');
});

test('with no enforced deny behind it the ask stays, and nothing past it is logged or counted', () => {
  const allow = [{ guard: 'fixture-guard', rule: 'allowable', match: '^docs/', reason: 'owner reviewed docs' }];
  const home = perRuleHome('enforce', { paned: 'log' }, { allow });
  const d = decision(run(home, call('# kaizen-allow bad-thing: owner asked for it\nASK BAD PANED ALLOWME INFO')));
  assert.equal(d.permissionDecision, 'ask');
  assert.match(d.permissionDecisionReason, /cannot tell what this runs/);
  // bad-thing is declared before the ask rule, so its hatch allow is settled and logged first
  assert.deepEqual(ledger(home), [['bad-thing', 'allow'], ['unknown-wrapper', 'ask']]);
  assert.equal(counters(home), null);
});

test('a later rule at its retry cap turns an enforced ask into its repeat deny', () => {
  const home = newHomeEnforced();
  writeJson(statePath(home), { denies: 3, hits: { [hit('paned')]: 2 } });
  const d = decision(run(home, call('ASK PANED')));
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /hit rule paned 3 or more times/);
  assert.deepEqual(ledger(home), [['unknown-wrapper', 'ask'], ['paned', 'deny']]);
  assert.deepEqual(counters(home), { denies: 3, hits: { [hit('paned')]: 2 } });
});

test('past the ceiling a later rule under its retry cap leaves the ask as it is and is not counted', () => {
  const home = newHomeEnforced();
  writeJson(statePath(home), { denies: 20, hits: {} });
  assert.equal(decision(run(home, call('ASK PANED'))).permissionDecision, 'ask');
  assert.deepEqual(ledger(home), [['unknown-wrapper', 'ask']]);
  assert.deepEqual(counters(home), { denies: 20, hits: {} });
});

test('a ceiling ask stays when the other findings are under their cap; only the first deny rule is counted', () => {
  const home = newHomeEnforced();
  writeJson(statePath(home), { denies: 20, hits: {} });
  const d = decision(run(home, call('BAD ASK PANED')));
  assert.equal(d.permissionDecision, 'ask');
  assert.match(d.permissionDecisionReason, /20 denies/);
  assert.deepEqual(ledger(home), [['bad-thing', 'ask']]);
  assert.deepEqual(counters(home), { denies: 21, hits: { [hit('bad-thing')]: 1 } });
});

test('past the ceiling a later rule at its retry cap wins over the ceiling ask', () => {
  const home = newHomeEnforced();
  writeJson(statePath(home), { denies: 20, hits: { [hit('paned')]: 2 } });
  const d = decision(run(home, call('BAD PANED')));
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /hit rule paned 3 or more times/);
  assert.deepEqual(ledger(home), [['bad-thing', 'ask'], ['paned', 'deny']]);
  assert.deepEqual(counters(home), { denies: 21, hits: { [hit('bad-thing')]: 1, [hit('paned')]: 2 } });
});

// The winning deny still needs the counters (is its rule at the retry cap?). When they cannot be had the call is blocked,
// and the log must say why: the ask row is already written and would read as if the call had been asked.
const STATE_ROW = /the guard state could not be read or was locked/;

test('an ask followed by an enforced deny fails closed on a damaged counter state and logs why, while an ask alone still asks', () => {
  const both = newHomeEnforced();
  writeJson(statePath(both), '{bad');
  const r = run(both, call('ASK PANED'));
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /cannot read the guard state/);
  assert.equal(fs.readFileSync(statePath(both), 'utf8'), '{bad');
  assert.deepEqual(ledger(both), [['unknown-wrapper', 'ask'], ['paned', 'deny']]);
  assert.match(logLines(both)[1].reason, STATE_ROW);
  const alone = newHomeEnforced();
  writeJson(statePath(alone), '{bad');
  assert.equal(decision(run(alone, call('ASK'))).permissionDecision, 'ask');
  assert.deepEqual(ledger(alone), [['unknown-wrapper', 'ask']]);
});

test('an ask followed by an enforced deny behind a held state lock is a budget deny that logs why, not the ask', () => {
  const home = newHomeEnforced();
  writeJson(`${statePath(home)}.lock`, 'someone');
  assert.equal(decision(run(home, call('ASK PANED'))).permissionDecision, 'deny');
  assert.deepEqual(ledger(home), [['unknown-wrapper', 'ask'], ['paned', 'deny'], ['guard-budget', 'deny']]);
  assert.match(logLines(home)[1].reason, STATE_ROW);
});

test('a hatched or allowlisted deny behind an ask leaves the ask; a hatched deny at its retry cap does not', () => {
  const hatch = '# kaizen-allow paned: reason\nASK PANED';
  assert.equal(decision(run(newHomeEnforced(), call(hatch))).permissionDecision, 'ask');
  const listed = newHome();
  enforce(listed, { allow: [{ guard: 'fixture-guard', rule: 'allowable', match: '^docs/', reason: 'owner reviewed docs' }] });
  assert.equal(decision(run(listed, call('ASK ALLOWME'))).permissionDecision, 'ask');
  const capped = newHomeEnforced();
  writeJson(statePath(capped), { denies: 2, hits: { [hit('paned')]: 2 } });
  assert.equal(decision(run(capped, call(hatch))).permissionDecision, 'deny');
  assert.deepEqual(counters(capped), { denies: 2, hits: { [hit('paned')]: 2 } });
});

test('in log mode an ask and a deny on one call still allow it and record would-ask and would-deny', () => {
  const home = newHome();
  silent(run(home, call('ASK PANED')));
  assert.deepEqual(ledger(home), [['unknown-wrapper', 'would-ask'], ['paned', 'would-deny']]);
});

// The same precedence with the shipped guards: each command raises an ask, and in the second call a deny rule matches too.
// The guards read KAIZEN_ROLE and CLAUDE_CONFIG_DIR; both are emptied so the machine running the test changes nothing.
const workDir = fs.mkdtempSync(path.join(root, 'work-'));
fs.writeFileSync(path.join(workDir, 'crlf.txt'), 'a\r\nb\r\n');
const realDecision = (guard, command, settings, state) => {
  const home = newHome();
  config(home, settings);
  if (state) writeJson(statePath(home), state);
  const script = fileURLToPath(new URL(`../${guard}/${guard}.mjs`, import.meta.url));
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify(call(command, { cwd: workDir })), encoding: 'utf8', env: spawnEnv(home, { KAIZEN_ROLE: '', CLAUDE_CONFIG_DIR: '' }) });
  assert.equal(r.status, 0, r.stderr);
  return decision(r).permissionDecision;
};
const dangerEnforced = { guards: { 'danger-guard': { mode: 'enforce' } } };
const shipped = () => JSON.parse(fs.readFileSync(fileURLToPath(new URL('../guards.default.json', import.meta.url)), 'utf8'));

test('danger-guard: the unknown-command ask gives way to a deny, and stays without one', () => {
  assert.equal(realDecision('danger-guard', 'eval "$X"', dangerEnforced), 'ask');
  assert.equal(realDecision('danger-guard', 'eval "$X"; git reset --hard', dangerEnforced), 'deny');
});

test('danger-guard in enforce: the sed -i ask gives way to a deny, and stays without one', () => {
  const sed = 'powershell -Command "sed -i s/a/b/ crlf.txt"';
  assert.equal(realDecision('danger-guard', sed, dangerEnforced), 'ask');
  assert.equal(realDecision('danger-guard', `cat; ${sed}`, dangerEnforced), 'deny');
});

test('shipped config at the session ceiling: a rule at its retry cap denies, otherwise the call is asked', () => {
  const full = (...capped) => ({ denies: 20, hits: Object.fromEntries(capped.map((k) => [k, 2])) });
  const push = 'git push origin x; git push --force origin y';
  assert.equal(realDecision('publish-guard', push, shipped(), full()), 'ask');
  assert.equal(realDecision('publish-guard', push, shipped(), full('publish-guard|main|force-push')), 'deny');
  const reset = 'git reset --hard; cat';
  assert.equal(realDecision('danger-guard', reset, shipped(), full()), 'ask');
  assert.equal(realDecision('danger-guard', reset, shipped(), full('danger-guard|main|stdin-wait')), 'deny');
});

// A new rule of a guard that blocks records what it would stop until an entry of its own switches it.
const RECORDED = ['recorder', 'would-deny'];
const rows = (home) => logLines(home).map((l) => [l.rule, l.verdict]);
const stateOf = (home, session) => JSON.parse(fs.readFileSync(statePath(home, session), 'utf8'));
const counts = (home, session) => { const { denies, hits } = stateOf(home, session); return { denies, hits }; };
const recorderEntry = (rule, guard = 'enforce') => ({ guards: { 'fixture-guard': { mode: guard, rules: { recorder: rule } } } });
const holdLock = (home) => { // dated ahead, so a slow run never finds it stale
  const lock = `${statePath(home)}.lock`;
  const ahead = new Date(Date.now() + 3600000);
  writeJson(lock, 'held by another hook');
  fs.utimesSync(lock, ahead, ahead);
};
const tinyGuard = (name, rules) => {
  const script = path.join(fs.mkdtempSync(path.join(root, 'tiny-')), `${name}.mjs`);
  fs.writeFileSync(script, `import { runGuard } from ${JSON.stringify(core)};\nrunGuard({ name: '${name}', rules: [${rules}] });\n`);
  return (home, input, env = {}) => spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: spawnEnv(home, env) });
};

test('records first: a rule with no entry of its own is log, also in a guard set to enforce', () => {
  for (const settings of [{ guards: { 'fixture-guard': { mode: 'enforce' } } }, recorderEntry('log'), { guards: {} }]) {
    const home = newHome();
    config(home, settings);
    silent(run(home, call('RECORD')));
    assert.deepEqual(rows(home), [RECORDED]);
    assert.deepEqual(runLines(home).map((l) => l.verdict), ['allow']);
    silent(run(home, call('RECORD as-question')));
    assert.deepEqual(rows(home), [RECORDED, ['recorder', 'would-ask']]);
    assert.equal(fs.existsSync(statePath(home)), false);
  }
});

test('records first: a logged finding adds nothing to the session, and with once it is one line per session, rule and text', () => {
  const home = newHomeEnforced();
  for (let i = 0; i < 25; i++) silent(run(home, call('RECORD')));
  assert.deepEqual(rows(home), Array(25).fill(RECORDED));
  assert.equal(fs.existsSync(statePath(home)), false, 'with no once the state is not touched');
  const denied = decision(run(home, call('BAD')));
  assert.deepEqual([denied.permissionDecision, denied.permissionDecisionReason], ['deny', 'bad thing found Recover: use the safe form']);
  assert.deepEqual(counts(home), { denies: 1, hits: { 'fixture-guard|main|bad-thing': 1 } });

  const full = newHomeEnforced();
  const before = { denies: 20, hits: { 'fixture-guard|main|recorder': 2 } };
  writeJson(statePath(full), before);
  silent(run(full, call('RECORD')));
  assert.deepEqual(rows(full), [RECORDED]);
  assert.deepEqual(stateOf(full), before);

  const excused = newHome();
  enforce(excused, { allow: [{ guard: 'fixture-guard', rule: 'recorder', match: 'record', reason: 'owner approved' }] });
  silent(run(excused, call('RECORD')));
  const hatched = newHomeEnforced();
  silent(run(hatched, call('# kaizen-allow recorder: a test\nRECORD')));
  assert.deepEqual([excused, hatched].flatMap((h) => logLines(h).map((l) => [l.rule, l.verdict, l.allowlist, l.hatch])), [['recorder', 'allow', 'owner approved', null], ['recorder', 'allow', null, 'a test']]);
  assert.deepEqual([excused, hatched].map((h) => fs.existsSync(statePath(h))), [false, false]);

  // what a hatch or an allowlist entry lets through is logged every time, and neither reads nor sets the mark
  const spared = newHomeEnforced();
  const hatch = '# kaizen-allow recorder: a test\nRECORD once:alpha';
  for (const command of [hatch, hatch, 'RECORD once:alpha', hatch, 'RECORD once:alpha']) silent(run(spared, call(command)));
  assert.deepEqual(rows(spared), [['recorder', 'allow'], ['recorder', 'allow'], RECORDED, ['recorder', 'allow']]);
  const listed = newHome();
  enforce(listed, { allow: [{ guard: 'fixture-guard', rule: 'recorder', match: 'record', reason: 'owner approved' }] });
  for (let i = 0; i < 2; i++) silent(run(listed, call('RECORD once:alpha')));
  assert.equal(fs.existsSync(statePath(listed)), false);
  enforce(listed);
  silent(run(listed, call('RECORD once:alpha')));
  assert.deepEqual(rows(listed), [['recorder', 'allow'], ['recorder', 'allow'], RECORDED]);

  const once = newHomeEnforced();
  const seeded = { denies: 3, hits: { 'fixture-guard|main|bad-thing': 1 } };
  writeJson(statePath(once), seeded);
  for (const input of [call('RECORD once:alpha'), call('RECORD once:alpha'), call('RECORD once:alpha', worker('a1')), call('RECORD once:beta'), call('SECOND'), call('SECOND'), call('RECORD once:alpha', { session_id: 's2' })]) silent(run(once, input));
  assert.deepEqual(logLines(once).map((l) => [l.session, l.rule, l.verdict, 'once' in l]), [['s1', 'recorder', 'would-deny', false], ['s1', 'recorder', 'would-deny', false], ['s1', 'second-recorder', 'would-deny', false], ['s2', 'recorder', 'would-deny', false]]);
  assert.deepEqual(counts(once), seeded);
  assert.deepEqual(counts(once, 's2'), { denies: 0, hits: {} });
  const other = tinyGuard('other-guard', "{ name: 'recorder', recordsFirst: true, check: () => ({ verdict: 'deny', reason: 'recorded finding', once: 'alpha' }) }");
  silent(other(once, call('x')));
  assert.equal(logLines(once).filter((l) => l.guard === 'other-guard').length, 1, 'the same rule and text of another guard is its own line');

  const damaged = newHomeEnforced();
  writeJson(statePath(damaged), 'not json');
  const noFolder = newHomeEnforced();
  fs.writeFileSync(path.join(noFolder, 'state'), 'a file where the state folder should be');
  const locked = newHomeEnforced();
  holdLock(locked);
  for (const blocked of [damaged, noFolder, locked]) {
    for (let i = 0; i < 2; i++) silent(run(blocked, call('RECORD once:alpha')));
    assert.deepEqual(rows(blocked), [RECORDED, RECORDED]);
  }
});

test('records first: an entry enforce of its own blocks, counts and meets the cap and the ceiling', () => {
  for (const guard of ['enforce', 'log']) {
    const home = newHome();
    config(home, recorderEntry('enforce', guard));
    const answers = [1, 2, 3].map(() => decision(run(home, call('RECORD once:alpha'))));
    assert.deepEqual(answers.map((d) => d.permissionDecision), ['deny', 'deny', 'deny']);
    assert.match(answers[0].permissionDecisionReason, /^recorded finding /);
    assert.match(answers[2].permissionDecisionReason, /3 or more times/);
    assert.deepEqual(rows(home), Array(3).fill(['recorder', 'deny']));
    assert.deepEqual(stateOf(home), { denies: 3, hits: { 'fixture-guard|main|recorder': 3 } });
    writeJson(statePath(home), { denies: 20, hits: {} });
    assert.equal(decision(run(home, call('RECORD'))).permissionDecision, 'ask');
  }
});

test('records first: a rule without the property behaves as before in the same guard', () => {
  const home = newHomeEnforced();
  const d = decision(run(home, call('BAD RECORD')));
  assert.deepEqual([d.permissionDecision, d.permissionDecisionReason], ['deny', 'bad thing found Recover: use the safe form']);
  assert.deepEqual(rows(home), [RECORDED, ['bad-thing', 'deny']]);
  assert.deepEqual(counts(home), { denies: 1, hits: { 'fixture-guard|main|bad-thing': 1 } });
  const logged = newHome();
  for (let i = 0; i < 2; i++) silent(run(logged, call('COUNTED')));
  assert.deepEqual(rows(logged), Array(2).fill(['counted', 'would-deny']), 'once means nothing without the property');
  assert.deepEqual(stateOf(logged), { denies: 2, hits: { 'fixture-guard|main|counted': 2 } });
});

test('records first: the property together with enforce, judge or critical fails the guard before it judges', () => {
  for (const flag of ['enforce', 'judge', 'critical']) {
    const guard = tinyGuard('mixed-guard', `{ name: 'first', judge: true, check: () => { throw new Error('a rule ran'); } }, { name: 'both', recordsFirst: true, ${flag}: true, check: () => {} }`);
    const home = newHome();
    const r = guard(home, call('x'));
    assert.equal(r.status, 1, flag);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /mixed-guard: rule both is not valid: recordsFirst/);
    assert.deepEqual([logLines(home), runLines(home), fs.existsSync(statePath(home))], [[], [], false]);
  }
});

test('records first: a finding that is only recorded does not stand in for the budget deny of a rule that came back late', () => {
  const allow = [{ guard: 'fixture-guard', rule: 'recorder', match: 'record', reason: 'owner approved' }];
  const cases = [['RECORD BUSY'], ['RECORD once:alpha BUSY'], ['RECORD as-question BUSY'], ['# kaizen-allow recorder: a test\nRECORD BUSY'], ['RECORD BUSY', allow]];
  for (const [command, entries] of cases) {
    for (const rules of [{}, { recorder: 'log' }]) {
      const home = newHome();
      config(home, { guards: { 'fixture-guard': { mode: 'enforce', rules } }, allow: entries });
      budgetDenied(home, timed(home, call(command)));
    }
  }
  // a finding that does answer still stands: of the same rule once it is switched, and of a rule without the property
  for (const [command, reason] of [['RECORD BUSY', /^recorded finding /], ['BAD BUSY', /^bad thing found /]]) {
    const home = newHome();
    config(home, recorderEntry('enforce'));
    assert.match(decision(timed(home, call(command)).r).permissionDecisionReason, reason);
  }
});

test('records first: a repeat that writes no line leaves the later rules of the same call to answer', () => {
  const home = newHomeEnforced();
  silent(run(home, call('RECORD once:alpha')));
  assert.equal(decision(run(home, call('RECORD once:alpha BAD'))).permissionDecision, 'deny');
  assert.deepEqual(rows(home), [RECORDED, ['bad-thing', 'deny']]);
  assert.deepEqual(counts(home), { denies: 1, hits: { 'fixture-guard|main|bad-thing': 1 } });
});

test('records first: a once that is not text is ignored', () => {
  const guard = tinyGuard('number-guard', "{ name: 'recorder', recordsFirst: true, check: () => ({ verdict: 'deny', reason: 'recorded finding', once: 7 }) }");
  const home = newHome();
  for (let i = 0; i < 2; i++) silent(guard(home, call('x')));
  assert.deepEqual(rows(home), [RECORDED, RECORDED]);
  assert.equal(fs.existsSync(statePath(home)), false);
});

test('records first: a held lock is waited for a short moment, and not past the deadline', () => {
  // The recorder times itself from its finding to the exit of the process, so the start of node does not count. The command
  // 'late' keeps it busy past the deadline; the question of the second rule then keeps that call from being a budget deny.
  const guard = tinyGuard('held-guard', `{ name: 'recorder', recordsFirst: true, check: (c) => {
    while (c.input.tool_input.command === 'late' && Date.now() <= c.deadline);
    const found = performance.now();
    process.on('exit', () => process.stderr.write(String(performance.now() - found)));
    return { verdict: 'deny', reason: 'recorded finding', once: 'alpha' };
  } }, { name: 'asks', check: () => ({ verdict: 'ask', reason: 'a question' }) }`);
  const short = { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_BUDGET_MS: '500' };
  for (const [command, least, most, env] of [['held', 300, 900, {}], ['late', 0, 250, short]]) {
    const home = newHome();
    holdLock(home);
    const waits = [1, 2, 3].map(() => { const r = guard(home, call(command), env); silent(r); return Number(r.stderr); });
    assert.deepEqual(rows(home), Array(3).fill([RECORDED, ['asks', 'would-ask']]).flat());
    const waited = Math.min(...waits); // the fastest of three: a busy machine only adds time
    assert.ok(waited >= least && waited < most, `${command}: waited ${waits} ms`);
  }
});

test('records first: its row is written before the deny of a rule that enforces by name, which is still the one answer and the one count', () => {
  for (const [command, rule, reason, settings] of [
    ['BAD RECORD', 'bad-thing', 'bad thing found Recover: use the safe form', { mode: 'log', rules: { 'bad-thing': 'enforce' } }],
    ['ENFORCED RECORD', 'enforced-rule', /^enforced finding /, { mode: 'log' }],
  ]) {
    const home = newHome();
    config(home, { guards: { 'fixture-guard': settings } });
    const d = decision(run(home, call(command)));
    assert.equal(d.permissionDecision, 'deny');
    if (typeof reason === 'string') assert.equal(d.permissionDecisionReason, reason);
    else assert.match(d.permissionDecisionReason, reason);
    assert.deepEqual(rows(home), [RECORDED, [rule, 'deny']]);
    assert.deepEqual(counts(home), { denies: 1, hits: { [`fixture-guard|main|${rule}`]: 1 } });
  }
});
