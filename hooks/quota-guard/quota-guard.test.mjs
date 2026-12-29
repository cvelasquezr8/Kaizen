import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { usageFile } from '../../tools/usage/usage-file.mjs';

const hook = fileURLToPath(new URL('./quota-guard.mjs', import.meta.url));
const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-quota-guard-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// The hook runs with a fixed clock, so an age of exactly 15 minutes stays exactly that however long node takes to start.
const NOW = Date.parse('2030-06-15T12:00:00.000Z');
const CLOCK = `data:text/javascript,${encodeURIComponent(
  `const Real = Date; globalThis.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [${NOW}])); } static now() { return ${NOW}; } };`,
)}`;
// On top of the fixed clock: the time jumps forward by `ms` once the hook reads the usage file, as in a run that slow.
const slowRead = (ms) => `data:text/javascript,${encodeURIComponent(
  `import fs from 'node:fs'; const read = fs.readFileSync; const now = Date.now; let gone = 0; Date.now = () => now() + gone;
   fs.readFileSync = (file, ...rest) => { if (String(file).endsWith('usage-claude.json')) gone = ${ms}; return read(file, ...rest); };`,
)}`;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const iso = (ms) => new Date(ms).toISOString();
const RESET = iso(NOW + 180 * MINUTE);
const RECORD = 'node <KAIZEN_ROOT>/tools/usage/record.mjs set --home <config folder> --five-hour <percent> <reset time> --seven-day <percent> <reset time>';

const reading = (usedPercent, { age = MINUTE, readAt = iso(NOW - age), resetsAt = RESET } = {}) => ({ usedPercent, resetsAt, readAt });
const usageOf = (fiveHour, sevenDay) => ({ schema: 1, windows: { five_hour: fiveHour, seven_day: sevenDay } });
const LOW = reading(10);

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};

let cases = 0;
// One agent launch in its own guard home, user home and config folder. usage and homeUsage are the usage files of the folder
// CLAUDE_CONFIG_DIR names and of the ~/.claude of the user; setDir false leaves the variable unset. home and session let
// several launches share one guard home and one session; late makes the run take that many milliseconds.
function launch({ usage, homeUsage, setDir = true, mode = 'enforce', guards, tool = 'Agent', agent, raw, env = {}, prepare, home, session, late } = {}) {
  const dir = path.join(root, `case-${++cases}`);
  const guardHome = home ?? path.join(dir, 'guard');
  const userHome = path.join(dir, 'user');
  const config = path.join(dir, 'config');
  const homeConfig = path.join(userHome, '.claude');
  for (const d of [dir, guardHome, config, homeConfig]) fs.mkdirSync(d, { recursive: true });
  const shipped = guards ?? (mode ? { guards: { 'quota-guard': { mode } } } : undefined);
  if (shipped !== undefined) write(path.join(guardHome, 'guards.json'), shipped);
  if (usage !== undefined) write(usageFile(config), usage);
  if (homeUsage !== undefined) write(usageFile(homeConfig), homeUsage);
  prepare?.({ guardHome, config });

  const childEnv = { ...process.env, HOME: userHome, USERPROFILE: userHome, KAIZEN_GUARD_HOME: guardHome };
  delete childEnv.CLAUDE_CONFIG_DIR;
  delete childEnv.KAIZEN_GUARD_FORCE_FAIL;
  if (setDir) childEnv.CLAUDE_CONFIG_DIR = config;
  const input = raw ?? {
    hook_event_name: 'PreToolUse', session_id: session ?? `s${cases}`, cwd: dir, tool_name: tool,
    tool_input: { description: 'a task', prompt: 'do it', subagent_type: 'worker' },
    ...(agent ? { agent_id: 'a1', agent_type: agent } : {}),
  };
  const r = spawnSync(process.execPath, ['--import', CLOCK, ...(late ? ['--import', slowRead(late)] : []), hook], {
    encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify(input), env: { ...childEnv, ...env },
  });
  const logFile = path.join(guardHome, 'logs', 'guards.jsonl');
  const log = fs.existsSync(logFile) && fs.statSync(logFile).isFile()
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  // JSON.parse refuses two objects written one after the other: every run answers with one object or with nothing
  const out = r.stdout ? JSON.parse(r.stdout) : null;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out, log };
}

const rows = (r) => r.log.map((l) => [l.guard, l.rule, l.verdict]);
const row = (verdict) => ['quota-guard', 'quota-stop', verdict];

// Nothing the model or the log gets may hold a real path: not the config folder, the guard home or the repository.
function noPaths(r) {
  const said = `${r.stdout}${JSON.stringify(r.log)}`;
  for (const part of [path.basename(root), path.basename(repo)]) assert.ok(!said.includes(part), `a real path in: ${said}`);
}

function silent(r, why = '') {
  assert.deepEqual([r.status, r.stdout, rows(r)], [0, '', []], `${why} ${r.stderr}`);
}

// The launch goes on, one info row is logged and the model gets one line with no permission decision.
function noted(r, why = '') {
  assert.equal(r.status, 0, `${why} ${r.stderr}`);
  assert.ok(r.out, `${why}: expected a note, got nothing`);
  assert.deepEqual(Object.keys(r.out), ['hookSpecificOutput'], why);
  assert.deepEqual(Object.keys(r.out.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName'], why);
  assert.equal(r.out.hookSpecificOutput.hookEventName, 'PreToolUse', why);
  assert.deepEqual(rows(r), [row('info')], why);
  const text = r.out.hookSpecificOutput.additionalContext;
  assert.doesNotMatch(text, /[\r\n]/, why);
  assert.ok(text.includes(RECORD), `${why}: no command to record a reading in: ${text}`);
  noPaths(r);
  return text;
}

function denied(r, why = '') {
  assert.equal(r.status, 0, `${why} ${r.stderr}`);
  assert.equal(r.out?.hookSpecificOutput.permissionDecision, 'deny', `${why}: expected deny, got ${r.stdout || 'nothing'}`);
  assert.equal(r.out.hookSpecificOutput.additionalContext, undefined, why);
  assert.deepEqual(rows(r), [row('deny')], why);
  const text = r.out.hookSpecificOutput.permissionDecisionReason;
  assert.match(text, /launch no more workers; write the handoff/i, why);
  noPaths(r);
  return text;
}

test('the 5-hour window stops a launch at 90 and over, not under', () => {
  for (const percent of [0, 89, 89.99]) silent(launch({ usage: usageOf(reading(percent), LOW) }), `${percent}`);
  for (const percent of [90, 90.01, 100]) {
    const text = denied(launch({ usage: usageOf(reading(percent), LOW) }), `${percent}`);
    assert.match(text, /5-hour/);
    assert.ok(text.includes(`${percent}%`), text);
    assert.ok(text.includes(RESET), text);
    assert.doesNotMatch(text, /weekly/i);
  }
});

test('the weekly window stops a launch at 96 and over, not under', () => {
  for (const percent of [90, 95, 95.99]) silent(launch({ usage: usageOf(LOW, reading(percent)) }), `${percent}`);
  for (const percent of [96, 96.01, 100]) {
    const resetsAt = iso(NOW + 3 * 24 * 60 * MINUTE);
    const text = denied(launch({ usage: usageOf(LOW, reading(percent, { resetsAt })) }), `${percent}`);
    assert.match(text, /weekly/i);
    assert.ok(text.includes(`${percent}%`), text);
    assert.ok(text.includes(resetsAt), text);
    assert.doesNotMatch(text, /5-hour/);
  }
});

test('both windows over their limits are both named in one answer', () => {
  const text = denied(launch({ usage: usageOf(reading(91), reading(97)) }));
  assert.match(text, /5-hour/);
  assert.match(text, /weekly/i);
});

test('a reading exactly 15 minutes old counts', () => {
  const old = { age: 15 * MINUTE };
  denied(launch({ usage: usageOf(reading(90, old), reading(10, old)) }));
  silent(launch({ usage: usageOf(reading(10, old), reading(10, old)) }));
});

test('a reading one second over 15 minutes old does not count', () => {
  const old = { age: 15 * MINUTE + SECOND };
  const five = noted(launch({ usage: usageOf(reading(99, old), LOW) }), '5-hour');
  assert.match(five, /5-hour/);
  assert.doesNotMatch(five, /weekly/i);
  const week = noted(launch({ usage: usageOf(LOW, reading(99, old)) }), 'weekly');
  assert.match(week, /weekly/i);
  assert.doesNotMatch(week, /5-hour/);
});

test('the note says how old an old reading is', () => {
  assert.match(noted(launch({ usage: usageOf(reading(10, { age: 20 * MINUTE }), LOW) })), /\b20 min/);
});

test('a reading taken in the future, or with no readable time, does not count', () => {
  for (const readAt of [iso(NOW + SECOND), iso(NOW + 60 * MINUTE), 'yesterday', null, undefined]) {
    const usage = usageOf({ usedPercent: 99, resetsAt: RESET, readAt }, LOW);
    assert.match(noted(launch({ usage }), `${readAt}`), /5-hour/);
  }
});

test('a reading whose window has reset does not count', () => {
  const usage = usageOf(reading(99, { resetsAt: iso(NOW - SECOND) }), LOW);
  assert.match(noted(launch({ usage })), /5-hour/);
});

test('a reading with no reset time, or one that cannot be read, still counts and the reset is unknown', () => {
  for (const resetsAt of [null, 'soon']) {
    const text = denied(launch({ usage: usageOf(reading(95, { resetsAt }), LOW) }), `${resetsAt}`);
    assert.match(text, /unknown/i);
    assert.doesNotMatch(text, /soon|null|undefined|NaN|Invalid Date/);
    silent(launch({ usage: usageOf(reading(10, { resetsAt }), LOW) }), `${resetsAt}`);
  }
});

test('no usage file, broken JSON or another form count as missing readings', () => {
  const forms = [
    undefined, '', '{ not json', 'null', '[]', '"text"', '5', {}, { schema: 1 }, { schema: 1, windows: null },
    { schema: 1, windows: [] }, { schema: 1, windows: 'none' }, usageOf(null, null), usageOf(5, 'x'),
  ];
  for (const usage of forms) {
    const text = noted(launch({ usage }), JSON.stringify(usage));
    assert.match(text, /5-hour/);
    assert.match(text, /weekly/i);
    assert.match(text, /missing/i);
  }
});

test('a percent that is not a number is a missing reading', () => {
  for (const percent of ['99', null, undefined, true, [99]]) {
    const usage = usageOf({ usedPercent: percent, resetsAt: RESET, readAt: iso(NOW - MINUTE) }, LOW);
    const text = noted(launch({ usage }), JSON.stringify(percent));
    assert.match(text, /5-hour/);
    assert.doesNotMatch(text, /weekly/i);
  }
});

test('no open 5-hour window beside a weekly reading that counts is silent', () => {
  silent(launch({ usage: usageOf(null, LOW) }));
});

test('no 5-hour window beside an old weekly reading says so', () => {
  const text = noted(launch({ usage: usageOf(null, reading(10, { age: 60 * MINUTE })) }));
  assert.match(text, /5-hour/);
  assert.match(text, /weekly/i);
});

test('no 5-hour window beside a weekly reading at its limit is stopped', () => {
  assert.match(denied(launch({ usage: usageOf(null, reading(97)) })), /weekly/i);
});

test('a missing weekly reading beside a 5-hour one that counts says so', () => {
  const text = noted(launch({ usage: usageOf(LOW, null) }));
  assert.match(text, /weekly/i);
  assert.doesNotMatch(text, /5-hour/);
});

test('a limit reached in one window with the other old is only a deny', () => {
  const old = { age: 60 * MINUTE };
  assert.match(denied(launch({ usage: usageOf(reading(95), reading(10, old)) })), /5-hour/);
  assert.match(denied(launch({ usage: usageOf(reading(10, old), reading(98)) })), /weekly/i);
});

test('log mode records would-deny and prints nothing', () => {
  for (const mode of ['log', null]) { // null: no guards.json at all
    for (const usage of [usageOf(reading(95), LOW), usageOf(reading(95), reading(10, { age: 60 * MINUTE })), usageOf(null, reading(99))]) {
      const r = launch({ usage, mode });
      assert.deepEqual([r.status, r.stdout, rows(r)], [0, '', [row('would-deny')]], `${mode} ${r.stderr}`);
      noPaths(r);
    }
  }
});

test('log mode still gives the note about a missing reading', () => {
  assert.match(noted(launch({ mode: 'log' })), /missing/i);
});

test('the rule set to enforce in guards.json denies', () => {
  const guards = { guards: { 'quota-guard': { mode: 'log', rules: { 'quota-stop': 'enforce' } } } };
  denied(launch({ usage: usageOf(reading(95), LOW), guards }));
});

test('a subagent that launches is stopped and noted like the main thread', () => {
  const r = launch({ usage: usageOf(reading(95), LOW), agent: 'worker' });
  denied(r);
  assert.equal(r.log[0].caller, 'worker:a1');
  noted(launch({ agent: 'worker' }));
});

test('a launch through the Task tool is judged the same way', () => {
  denied(launch({ usage: usageOf(reading(95), LOW), tool: 'Task' }));
});

test('the usage file is the one of CLAUDE_CONFIG_DIR, else of the .claude folder of the user', () => {
  const full = usageOf(reading(95), LOW);
  const free = usageOf(LOW, LOW);
  silent(launch({ usage: free, homeUsage: full }), 'set');
  denied(launch({ usage: full, homeUsage: free }), 'set');
  denied(launch({ usage: free, homeUsage: full, setDir: false }), 'not set');
  silent(launch({ usage: full, homeUsage: free, setDir: false }), 'not set');
});

// A failing hook exits with a status other than 2 and no answer, so the launch goes on.
function failedOpen(r, message) {
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, message);
}

test('a hook that fails lets the launch go on', () => {
  const usage = usageOf(reading(95), LOW);
  failedOpen(launch({ usage, guards: '{ not json' }), /^quota-guard: guards\.json/);
  failedOpen(launch({ usage, raw: 'not json' }), /^quota-guard: cannot read the hook input/);
  failedOpen(launch({ usage, env: { KAIZEN_GUARD_FORCE_FAIL: 'quota-guard' } }), /^quota-guard: forced failure/);
  const blockedLog = ({ guardHome }) => write(path.join(guardHome, 'logs'), 'a file where the log folder goes');
  failedOpen(launch({ usage, prepare: blockedLog }), /^quota-guard: cannot write the guard log/);
  failedOpen(launch({ prepare: blockedLog }), /^quota-guard: cannot write the guard log/);
});

test('a usage file that cannot be read does not stop the launch', () => {
  const r = launch({ prepare: ({ config }) => fs.mkdirSync(usageFile(config), { recursive: true }) });
  assert.notEqual(r.status, 2, r.stderr);
  assert.doesNotMatch(r.stderr, /Cannot find module/);
  assert.equal(r.out?.hookSpecificOutput.permissionDecision, undefined);
});

test('every stopped launch of a session names the window, the percent, the reset time and the handoff, also at the retry cap', () => {
  const home = path.join(root, 'capped-guard');
  const usage = usageOf(reading(95), LOW);
  for (let i = 1; i <= 4; i++) {
    const r = launch({ usage, home, session: 'capped' });
    assert.equal(r.out?.hookSpecificOutput.permissionDecision, 'deny', `launch ${i}: ${r.stderr}`);
    const text = r.out.hookSpecificOutput.permissionDecisionReason;
    for (const part of ['5-hour', '95%', RESET, 'launch no more workers; write the handoff']) assert.ok(text.includes(part), `launch ${i} lacks ${part}: ${text}`);
    assert.equal(/3 or more times/.test(text), i >= 3, `launch ${i}: ${text}`);
    noPaths(r);
  }
});

// The core answers a budget overrun with a deny, so this guard's budget must outlast the hook timeout: a run that slow is
// ended by the timeout, which has no onFailure.
test('a run as long as the hook timeout is not stopped by the budget of the guard', () => {
  const snippet = JSON.parse(fs.readFileSync(path.join(repo, 'hooks', 'settings.snippet.json'), 'utf8'));
  const wired = Object.values(snippet.hooks).flat().flatMap((g) => g.hooks).find((h) => h.command.includes('/quota-guard.mjs'));
  const late = wired.timeout * SECOND;
  silent(launch({ usage: usageOf(LOW, LOW), late }), 'under the limits');
  noted(launch({ late }), 'no reading');
});

test('a 5-hour key that is absent, not null, is a missing reading', () => {
  assert.match(noted(launch({ usage: { schema: 1, windows: { seven_day: LOW } } })), /5-hour/);
});

test('a reading taken now counts, and a window that resets now does not', () => {
  denied(launch({ usage: usageOf(reading(95, { age: 0 }), LOW) }));
  noted(launch({ usage: usageOf(reading(95, { resetsAt: iso(NOW) }), LOW) }));
});

test('an age just over the limit is rounded up', () => {
  assert.match(noted(launch({ usage: usageOf(reading(10, { age: 15 * MINUTE + SECOND }), LOW) })), /\b16 minutes/);
});

test('an unreadable usage file is a failed hook, not a missing reading', () => {
  const r = launch({ prepare: ({ config }) => fs.mkdirSync(usageFile(config), { recursive: true }) });
  assert.equal(r.status, 1);
});
