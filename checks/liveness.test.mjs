// Tests for checks/liveness.mjs: every fixture is a temp home, a tiny git repo as the Kaizen root and fixture
// transcripts and logs; never the real ~/.claude. The module is imported inside each test so a missing module
// fails each test on its own.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FUTURE } from './schedule.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'liveness.mjs');
const load = () => import('./liveness.mjs');
const DAY = 864e5;
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const hours = (h) => h * 36e5;
const days = (d) => d * DAY;
const dateOf = (msAgo) => iso(msAgo).slice(0, 10);

let root;
let n = 0;
const repos = new Map();
before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'liveness-')); });
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const jsonl = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

// A committed Kaizen tree holding exactly these components (memoized: git init is slow on Windows).
function kaizenRepo(comps, extra = []) {
  const key = JSON.stringify([comps, extra]);
  if (repos.has(key)) return repos.get(key);
  const dir = path.join(root, `k${n++}`);
  const files = [...extra];
  for (const c of comps) {
    const [kind, name] = c.split(':');
    if (kind === 'tool') files.push(`tools/${name}/${name}.mjs`);
    if (kind === 'hook') files.push(`hooks/${name}/${name}.mjs`);
    if (kind === 'check') files.push(`checks/${name}.mjs`);
    if (kind === 'skill') files.push(`skills/${name}/SKILL.md`);
    if (kind === 'mod') files.push(`skills/${name}/SKILL.md`, `skills/${name}/hooks/register.tsx`);
    if (kind === 'agent') files.push(`agents/${name}.md`);
  }
  for (const f of files) put(path.join(dir, f), 'x\n');
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'fixture');
  repos.set(key, dir);
  return dir;
}

const GUARDS = [['g1', 'Bash|PowerShell'], ['g2', 'Read']];
const KAIZEN_CMD = (home, name) => `node "${home.replace(/\\/g, '/')}/.claude/kaizen/hooks/${name}/${name}.mjs"`;
const MAP = (over = {}) => ({
  'hook:g1': { trigger: 'tool_use:settings', evidence: 'runs', maxAgeDays: 7 },
  'hook:g2': { trigger: 'tool_use:settings', evidence: 'runs', maxAgeDays: 7 },
  ...over,
});

// Builds a fixture machine and returns the options for liveness(). The first PreToolUse hook is always a
// non-Kaizen one, like rtk on the real machine, so Kaizen hook numbers start at 2.
function world({ comps = ['hook:g1', 'hook:g2'], pre = GUARDS.filter(([g]) => comps.includes(`hook:${g}`)), logs = {}, transcripts = {}, items, store, modsData, exceptions, owners, triggers = MAP(), settings } = {}) {
  const home = path.join(root, `h${n++}`);
  const others = comps.filter((c) => c.startsWith('hook:') && !GUARDS.some(([g]) => c === `hook:${g}`)).map((c) => c.slice(5));
  put(path.join(home, '.claude', 'settings.json'), settings ?? JSON.stringify({ hooks: { PreToolUse: [
    { matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook claude' }] },
    ...pre.map(([name, matcher]) => ({ matcher, hooks: [{ type: 'command', command: KAIZEN_CMD(home, name) }] })),
  ], Stop: others.map((name) => ({ hooks: [{ type: 'command', command: KAIZEN_CMD(home, name) }] })) } }));
  const logDir = path.join(home, '.claude', 'kaizen', 'logs');
  for (const [file, rows] of Object.entries({ 'guards.jsonl': logs.guards, 'runs.jsonl': logs.runs, 'runs.1.jsonl': logs.runs1, 'instructions.jsonl': logs.instructions })) if (rows) put(path.join(logDir, file), jsonl(rows));
  if (logs.tripwire) put(path.join(home, '.kaizen', 'runs', 'tripwire.jsonl'), jsonl(logs.tripwire));
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'p'), { recursive: true });
  for (const [session, lines] of Object.entries(transcripts)) put(path.join(home, '.claude', 'projects', 'p', `${session}.jsonl`), jsonl(lines));
  if (items) for (const [item, rows] of Object.entries(items)) put(path.join(home, 'items', item, 'metrics', 'ledger.jsonl'), jsonl(rows));
  for (const [file, obj] of Object.entries(store || {})) put(path.join(home, '.claude', 'plugins', 'store', file), JSON.stringify(obj));
  for (const [file, obj] of Object.entries(modsData || {})) put(path.join(home, '.claude', 'mods-data', file), JSON.stringify(obj));
  if (exceptions) put(path.join(home, '.claude', 'kaizen', 'liveness-exceptions.json'), typeof exceptions === 'string' ? exceptions : JSON.stringify(exceptions));
  if (owners) put(path.join(home, '.claude', 'kaizen', 'liveness-owners.json'), JSON.stringify(owners));
  return { home, kaizen: kaizenRepo(comps), items: items ? path.join(home, 'items') : null, triggers, now: NOW };
}
const run = async (opts) => (await load()).liveness(opts);
const lineOf = (r, id) => r.lines.find((l) => l.includes(` liveness-${id}:`));
const state = (r, id) => (lineOf(r, id) || '').split(' ')[0];
// A regular file where the projects folder should be: the path exists but cannot be scanned.
const unreadableProjects = (w) => { const p = path.join(w.home, '.claude', 'projects'); fs.rmSync(p, { recursive: true }); fs.writeFileSync(p, 'not a folder'); };

// Transcript line builders.
const S = 's1';
const use = (id, name, input, ago, session = S) => ({ type: 'assistant', sessionId: session, timestamp: iso(ago), uuid: `u-${id}-${session}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const res = (id, text, ago, { error = false, extra = {}, session = S } = {}) => ({ type: 'user', sessionId: session, timestamp: iso(ago), uuid: `r-${id}-${session}`, ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(error ? { is_error: true } : {}) }] } });
const bash = (id, ago, session = S) => [use(id, 'Bash', { command: 'ls' }, ago, session), res(id, 'ok', ago - 1000, { session })];
const run1 = (component, toolUseId, ago, session = S) => ({ time: iso(ago), session, component, toolUseId, ms: 5 });
const DENY = 'PreToolUse:Bash hook error: Memory is low';

test('a hook failed result makes the hook BROKEN with the quoted failure', async () => {
  const r = await run(world({
    logs: { runs: [run1('g1', 't1', hours(2)), run1('g2', 'zz', hours(2))] },
    transcripts: { [S]: [use('t1', 'Bash', { command: 'ls' }, hours(2)), res('t1', 'PreToolUse:Bash hook error: [command hook 2]: failed; blocking because onFailure is "block"', hours(2) - 1000, { error: true })] },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^BROKEN liveness-hook:g1: .*\[command hook 2\]: failed/);
  assert.equal(state(r, 'hook:g2'), 'OK');
  assert.equal(r.ok, false);
  assert.equal(r.counts.broken, 1);
});

test('a guard-budget deny row makes that guard BROKEN; a guard-slow row is info only', async () => {
  const r = await run(world({
    logs: {
      runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))],
      guards: [
        { time: iso(hours(1)), session: S, caller: 'main', guard: 'g1', rule: 'guard-budget', verdict: 'deny', reason: 'g1 could not finish in 4000 ms' },
        { time: iso(hours(1)), session: S, caller: 'main', guard: 'g2', rule: 'guard-slow', verdict: 'info', ms: 2500 },
      ],
    },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^BROKEN liveness-hook:g1: .*g1 could not finish in 4000 ms/);
  assert.equal(state(r, 'hook:g2'), 'OK');
});

test('two trigger events with one run line is DORMANT and names the trigger without a run', async () => {
  const r = await run(world({
    logs: { runs: [run1('g1', 't1', hours(3)), run1('g2', 't1', hours(3)), run1('g2', 't2', hours(2))] },
    transcripts: { [S]: [...bash('t1', hours(3)), ...bash('t2', hours(2))] },
  }));
  assert.match(lineOf(r, 'hook:g1'), new RegExp(`^DORMANT liveness-hook:g1: trigger t2 at ${dateOf(hours(2))} has no run`));
});

const SESSION_ORDER = { 'hook:g1': { trigger: 'agent_launch:any', evidence: 'runs-session', maxAgeDays: 7 } };
const launch = (id, ago, session = S) => [use(id, 'Agent', { subagent_type: 'worker' }, ago, session), res(id, 'done', ago - 1000, { session })];

test('a run before its trigger event is DORMANT; a run after it on the same session is LIVE', async () => {
  const before_ = await run(world({ comps: ['hook:g1'], triggers: SESSION_ORDER, logs: { runs: [run1('g1', 'x', hours(3))] }, transcripts: { [S]: launch('a1', hours(2)) } }));
  assert.match(lineOf(before_, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger a1/);
  const after_ = await run(world({ comps: ['hook:g1'], triggers: SESSION_ORDER, logs: { runs: [run1('g1', 'x', hours(1))] }, transcripts: { [S]: launch('a1', hours(2)) } }));
  assert.match(lineOf(after_, 'hook:g1'), /^OK liveness-hook:g1: live/);
  assert.equal(after_.ok, true);
});

test('a session-order run that comes after the next trigger event does not cover the earlier event', async () => {
  const r = await run(world({
    comps: ['hook:g1'], triggers: SESSION_ORDER,
    logs: { runs: [run1('g1', 'x', hours(1)), run1('g2', 'older', hours(4))] }, // the log reaches back past a1, so its run is not just rotated away
    transcripts: { [S]: [...launch('a1', hours(3)), ...launch('a2', hours(2))] },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger a1 /);
});

test('a hook failure number the settings order cannot map is UNKNOWN for the Kaizen PreToolUse hooks', async () => {
  const r = await run(world({
    logs: { runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] },
    transcripts: { [S]: [use('t1', 'Bash', { command: 'ls' }, hours(2)), res('t1', 'PreToolUse:Bash hook error: [command hook 9]: timed out; blocking because onFailure is "block"', hours(2) - 1000, { error: true })] },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: .*\[command hook 9\]/);
  assert.equal(state(r, 'hook:g2'), 'UNKNOWN');
});

// A call made `ago` ms before now and the harness result of its failed hook, taken 30 s after the call. g1 is command hook 2.
const failedHook = (id, { ago = hours(2), outcome = 'timed out', session = S, callSession = session } = {}) => [
  use(id, 'Bash', { command: 'ls' }, ago, callSession),
  res(id, `PreToolUse:Bash hook error: [command hook 2]: ${outcome}; blocking because onFailure is "block"`, ago - 30000, { error: true, session }),
];
// The run line a hook wrote `after` ms after that call. Its duration is 5 ms unless `fields` says otherwise.
const answer = (after, { component = 'g1', id = 't1', session = S, ago = hours(2), ...fields } = {}) => ({ ...run1(component, id, ago - after, session), ...fields });
// g2 has a run of its own, so only g1 is in question.
const timedOut = (lines, { transcript = failedHook('t1'), guards, runs1, ...extra } = {}) => run(world({ logs: { runs: [run1('g2', 'zz', hours(2)), ...lines], runs1, guards }, transcripts: { [S]: transcript }, ...extra }));
const ONE_LATE = '1 time-out answered in time, counted late by the harness';
const onThe = (ago) => dateOf(ago - 30000); // a failure is dated by its result
const stillTimedOut = (ago = hours(2)) => `BROKEN liveness-hook:g1: "[command hook 2]: timed out" on ${onThe(ago)} (owner: none)`;
// The time-out is no failure of g1: it is live, and the call is counted in its line and in the summary.
const assertLate = (r, after) => {
  assert.equal(lineOf(r, 'hook:g1'), `OK liveness-hook:g1: live (last ${dateOf(hours(2) - after)}); ${ONE_LATE}`);
  assert.match(r.summary, /, 1 time-out answered in time, counted late by the harness \(\d+ ms\)$/);
  assert.equal(r.counts.broken, 0);
  assert.equal(r.ok, true);
};
const assertBroken = (r, line = stillTimedOut()) => {
  assert.equal(lineOf(r, 'hook:g1'), line);
  assert.doesNotMatch(r.summary, /counted late/);
  assert.equal(r.ok, false);
};
// The same with memcheck-hook as the hook that the error names: its run lines carry what became of the call in the queue.
const memcheckLine = (after, queue) => answer(after, { component: 'memcheck-hook', queue });
const timedOutMemcheck = (lines) => timedOut(lines, { comps: ['hook:memcheck-hook', 'hook:g2'], pre: [['memcheck-hook', 'Bash'], ['g2', 'Read']], triggers: MAP({ 'hook:memcheck-hook': MAP()['hook:g1'] }) });

test('late result: a time-out the hook had answered is no failure and is counted in the line and the summary', async () => {
  assertLate(await timedOut([answer(3000)]), 3000);
  // One result number names another hook under each profile's settings: the call counts once for each of the two.
  const w = world({ logs: { runs: [run1('g2', 'zz', hours(2)), answer(3000)] }, transcripts: { [S]: failedHook('t1') } });
  const worker = path.join(w.home, '.claude-worker');
  const command = (name) => ({ type: 'command', command: KAIZEN_CMD(w.home, name) });
  put(path.join(worker, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook claude' }] }, { matcher: 'Read', hooks: [command('g2')] }, { matcher: 'Bash|PowerShell', hooks: [command('g1')] }] } }));
  put(path.join(worker, 'projects', 'p', `${S}.jsonl`), jsonl(failedHook('t1')));
  put(path.join(worker, 'kaizen', 'logs', 'runs.jsonl'), jsonl([answer(4000, { component: 'g2' })]));
  const both = await run(w);
  for (const id of ['hook:g1', 'hook:g2']) assert.match(lineOf(both, id), new RegExp(`^OK liveness-${id}: live \\(last [\\d-]+\\); ${ONE_LATE}$`));
  assert.match(both.summary, /, 2 time-outs answered in time, counted late by the harness, 2 profiles read \(\d+ ms\)$/);
});

test('late result: a run line at the call or exactly 15.0 s after it counts', async () => {
  assertLate(await timedOut([answer(0)]), 0);
  assertLate(await timedOut([answer(15000)]), 15000);
  // Every hook of the call has one line, each at most 15.0 s after it with a duration of at most 15 s.
  assertLate(await timedOut([answer(15000, { ms: 15000 }), answer(0, { component: 'g2', ms: 15000 })]), 15000);
});

test('late result: a run line 15.1 s after the call, or before it, does not count', async () => {
  assertLate(await timedOut([answer(15000)]), 15000);
  for (const after of [15100, 15001, -1]) assertBroken(await timedOut([answer(after)]));
});

test('late result: a run line of another guard does not count', async () => {
  assertLate(await timedOut([answer(3000)]), 3000);
  assertBroken(await timedOut([answer(3000, { component: 'g2' })]));
});

test('late result: a run line of another call or of another session does not count', async () => {
  assertLate(await timedOut([answer(3000)]), 3000);
  assertBroken(await timedOut([answer(3000, { id: 't0' })]));
  assertBroken(await timedOut([answer(3000, { session: 's2' })]));
});

test('late result: with no run line, no call in the transcript or no readable run log the time-out stays a failure', async () => {
  assertLate(await timedOut([answer(3000)]), 3000);
  assertBroken(await timedOut([]));
  // The result belongs to this session and its call to another, so when this session's call was made is not known.
  assertBroken(await timedOut([answer(3000)], { transcript: failedHook('t1', { callSession: 's0' }) }));
  // A torn run log proves no answer. The class keeps the failure in sight: without it the line is UNKNOWN.
  const torn = [answer(3000), '{not json'];
  assertBroken(await timedOut(torn, { triggers: MAP({ 'hook:g1': { trigger: 'tool_use:settings', evidence: 'runs', maxAgeDays: 7, class: 'idle-by-design', reason: 'needed only here' } }) }));
  const plain = await timedOut(torn);
  assert.match(lineOf(plain, 'hook:g1'), /^UNKNOWN liveness-hook:g1: .*runs\.jsonl line 3 is malformed/);
  assert.doesNotMatch([...plain.lines, plain.summary].join('\n'), /counted late/);
  // memcheck-hook writes a line before it waits its turn. Its line with the outcome of the call is an answer.
  for (const queue of ['admitted', 'denied', 'denied-elsewhere', 'open']) {
    const r = await timedOutMemcheck([memcheckLine(100, 'waiting'), memcheckLine(3000, queue)]);
    assert.match(lineOf(r, 'hook:memcheck-hook'), new RegExp(`^OK liveness-hook:memcheck-hook: live \\(last [\\d-]+\\); ${ONE_LATE}$`), queue);
    assert.equal(r.ok, true);
  }
  // A line that is no answer neither counts as a second line of its hook nor makes the call late.
  assertLate(await timedOut([answer(3000), memcheckLine(20000, 'released')]), 3000);
});

test('late result: a guard-budget deny of the answered call keeps the guard BROKEN', async () => {
  assertLate(await timedOut([answer(12000)]), 12000);
  const deny = { time: iso(hours(2) - 12000), session: S, caller: 'main', guard: 'g1', rule: 'guard-budget', verdict: 'deny', reason: 'g1 could not finish in 12000 ms' };
  const r = await timedOut([answer(12000)], { guards: [deny] });
  assert.equal(lineOf(r, 'hook:g1'), `BROKEN liveness-hook:g1: guard-budget deny: "${deny.reason}" on ${dateOf(hours(2) - 12000)}; ${ONE_LATE} (owner: none)`);
});

test('late result: a hook that failed instead of timing out stays a failure', async () => {
  assertLate(await timedOut([answer(3000)]), 3000);
  assertBroken(await timedOut([answer(3000)], { transcript: failedHook('t1', { outcome: 'failed' }) }), `BROKEN liveness-hook:g1: "[command hook 2]: failed" on ${onThe(hours(2))} (owner: none)`);
});

test('late result: beside a real time-out the line names the real one and the late one is only counted apart', async () => {
  // The late call is the newer of the two, so a line that counted it would name its day and add "+1 more".
  const transcript = [...failedHook('t2', { ago: days(2) }), ...failedHook('t1')];
  const r = await timedOut([answer(3000)], { transcript });
  assert.equal(lineOf(r, 'hook:g1'), `BROKEN liveness-hook:g1: "[command hook 2]: timed out" on ${onThe(days(2))}; ${ONE_LATE} (owner: none)`);
  assert.match(r.summary, /, 1 broken, .*, 1 time-out answered in time, counted late by the harness \(\d+ ms\)$/);
  // An exception hides the failure, never the count.
  const excepted = await timedOut([answer(3000)], { transcript, exceptions: [{ component: 'hook:g1', owner: 'The owner wrote "fine for now"', expires: dateOf(-days(2)) }] });
  assert.equal(lineOf(excepted, 'hook:g1'), `EXCEPTION liveness-hook:g1: until ${dateOf(-days(2))}, "fine for now"; ${ONE_LATE} (owner: none)`);
});

test('late result: every hook of the call must have answered in time, else the time-out stays a failure', async () => {
  // The number is read with the settings of today. After a change of the hook order it can name g1 while the hook that hung
  // was g2, whose line then shows that it ran past the limit.
  assertBroken(await timedOut([answer(3000), answer(20000, { component: 'g2', ms: 20000 })]));
  // So does a line written too late by any other hook of the call, whatever its duration says and in either run log.
  assertBroken(await timedOut([answer(3000), answer(20000, { component: 'memcheck-hook', queue: 'admitted' })]));
  assertBroken(await timedOut([answer(3000)], { runs1: [answer(20000, { component: 'g2' })] }));
  // After a clock set back a line written far past the limit can look early, but its duration comes from a clock that a
  // change of the date does not move. With no usable duration the line proves nothing.
  for (const ms of [18000, 15001, undefined, null, -1, '5']) assertBroken(await timedOut([answer(3000, { ms })]));
  // A call with no id cannot be told from another.
  for (const id of [null, '']) assertBroken(await timedOut([answer(3000, { id })], { transcript: failedHook(id) }));
  // The hooks can run twice for one call, and the lines of one run say nothing of the other.
  assertBroken(await timedOut([answer(3000), answer(4000)]));
  assertBroken(await timedOut([answer(3000), answer(2000, { component: 'g2' }), answer(4000, { component: 'g2' })]));
  // memcheck-hook writes a line before it waits its turn, and lines for the leases it gives back: none of them is an answer.
  for (const queue of ['waiting', 'released', 'release-failed']) {
    const r = await timedOutMemcheck([memcheckLine(100, queue)]);
    assert.match(lineOf(r, 'hook:memcheck-hook'), /^BROKEN liveness-hook:memcheck-hook: "\[command hook 2\]: timed out" on /, queue);
    assert.doesNotMatch(r.summary, /counted late/);
  }
  // A line older than the window is skipped unread, but not one of a timed-out call: a clock set back can date the line of
  // the hung hook before a call that is still inside the window.
  const ago = days(7) - 60000;
  const transcript = failedHook('t1', { ago });
  const lines = [run1('g2', 'ancient', days(8)), answer(3000, { ago })];
  const without = await timedOut(lines, { transcript });
  assert.equal(lineOf(without, 'hook:g1'), `OK liveness-hook:g1: live (last ${dateOf(ago - 3000)}); ${ONE_LATE}`);
  assertBroken(await timedOut([...lines, answer(-120000, { component: 'g2', ago })], { transcript }), stillTimedOut(ago));
});

test('unreadable settings.json makes the settings-matched guards UNKNOWN', async () => {
  const r = await run(world({ settings: '{not json', logs: { runs: [run1('g1', 'a', hours(2))] } }));
  assert.equal(state(r, 'hook:g1'), 'UNKNOWN');
});

test('a malformed evidence line makes the component UNKNOWN', async () => {
  const r = await run(world({ logs: { runs: [run1('g1', 'a', hours(2)), '{not json', run1('g2', 'b', hours(2))] } }));
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: .*runs\.jsonl/);
  assert.equal(r.counts.unknown, 2);
});

test('a component missing from the trigger map is UNKNOWN', async () => {
  const r = await run(world({ comps: ['hook:g1', 'hook:g2', 'tool:newcomer'], logs: { runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } }));
  assert.match(lineOf(r, 'tool:newcomer'), /^UNKNOWN liveness-tool:newcomer: .*trigger map/);
  assert.equal(r.ok, false);
});

test('a component both BROKEN and DORMANT is BROKEN', async () => {
  const r = await run(world({ logs: { guards: [{ time: iso(hours(1)), session: S, guard: 'g1', rule: 'guard-budget', verdict: 'deny', reason: 'slow' }] } }));
  assert.equal(state(r, 'hook:g1'), 'BROKEN');
});

test('a component both UNKNOWN and BROKEN is UNKNOWN', async () => {
  const r = await run(world({ logs: { runs: ['{bad'], guards: [{ time: iso(hours(1)), session: S, guard: 'g1', rule: 'guard-budget', verdict: 'deny', reason: 'slow' }] } }));
  assert.equal(state(r, 'hook:g1'), 'UNKNOWN');
});

const dormantG1 = (extra) => world({ logs: { runs: [run1('g2', 'b', hours(2))] }, ...extra });
test('an expired exception and an unquoted exception are each counted as no exception', async () => {
  const expired = await run(dormantG1({ exceptions: [{ component: 'hook:g1', owner: 'The owner wrote "fine for now"', expires: dateOf(days(1)) }] }));
  assert.equal(state(expired, 'hook:g1'), 'DORMANT');
  const unquoted = await run(dormantG1({ exceptions: [{ component: 'hook:g1', owner: 'The owner said it is fine', expires: dateOf(-days(2)) }] }));
  assert.equal(state(unquoted, 'hook:g1'), 'DORMANT');
  const tooShort = await run(dormantG1({ exceptions: [{ component: 'hook:g1', owner: 'The owner wrote "ok"', expires: dateOf(-days(2)) }] }));
  assert.equal(state(tooShort, 'hook:g1'), 'DORMANT');
  const badFile = await run(dormantG1({ exceptions: '{not json' }));
  assert.equal(state(badFile, 'hook:g1'), 'DORMANT');
});

test('a valid exception (quoted words, expiry today) prints an EXCEPTION line and does not fail', async () => {
  const r = await run(dormantG1({ exceptions: [{ component: 'hook:g1', owner: 'The owner wrote \u201cwaiting for the install\u201d', expires: dateOf(0) }] }));
  assert.match(lineOf(r, 'hook:g1'), /^EXCEPTION liveness-hook:g1: until \d{4}-\d{2}-\d{2}, "waiting for the install"/);
  assert.equal(r.ok, true);
  assert.equal(r.counts.dormant, 0);
});

test('a run from another session or with another toolUseId does not cover the trigger', async () => {
  const otherSession = await run(world({ logs: { runs: [run1('g1', 't1', hours(2), 'other'), run1('g2', 't1', hours(2))] }, transcripts: { [S]: bash('t1', hours(2)) } }));
  assert.match(lineOf(otherSession, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
  const otherId = await run(world({ logs: { runs: [run1('g1', 'wrong', hours(2)), run1('g2', 't1', hours(2))] }, transcripts: { [S]: bash('t1', hours(2)) } }));
  assert.match(lineOf(otherId, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
});

test('one run line cannot cover two triggers that carry the same tool_use id', async () => {
  const r = await run(world({
    // Two sessions that share a call id are two calls. A copy of one session's call counts once and is covered by its own tests.
    logs: { runs: [run1('g1', 'dup', hours(2), 'sa'), run1('g2', 'x', hours(2), 'sa'), run1('g2', 'x', hours(2), 'sb')] },
    transcripts: { sa: bash('dup', hours(2), 'sa'), sb: bash('dup', hours(2), 'sb') },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger dup /);
});

test('a hook-denied Bash call with no run line is DORMANT for the guards whose matcher covers Bash only', async () => {
  const r = await run(world({
    logs: { runs: [run1('g2', 'old', hours(5))] },
    transcripts: { [S]: [use('t1', 'Bash', { command: 'rm x' }, hours(2)), res('t1', DENY, hours(2) - 1000, { error: true })] },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
  assert.equal(state(r, 'hook:g2'), 'OK');
});

test('a call the harness refused before any hook ran (tool_use_error) is no trigger for the guards', async () => {
  const r = await run(world({
    logs: { runs: [run1('g1', 'old', hours(5)), run1('g2', 'old2', hours(5))] },
    transcripts: { [S]: [use('t1', 'Bash', { command: 'echo $null' }, hours(2)), res('t1', '<tool_use_error>Not run: bad command</tool_use_error>', hours(2) - 1000, { error: true })] },
  }));
  assert.equal(state(r, 'hook:g1'), 'OK');
});

const WATCHDOG = { 'hook:watchdog-auto-start': { trigger: 'agent_launch:background', evidence: 'runs', maxAgeDays: 7 } };
const agentCall = (id, ago, background) => [
  use(id, 'Agent', { subagent_type: 'worker' }, ago),
  res(id, 'launched', ago - 1000, background ? { extra: { toolUseResult: { status: 'async_launched' } } } : {}),
];
test('a background launch without a watchdog-auto-start run line is DORMANT; a foreground one has no obligation', async () => {
  const comps = ['hook:watchdog-auto-start'];
  const bg = await run(world({ comps, triggers: WATCHDOG, logs: { runs: [run1('watchdog-auto-start', 'old', hours(30))] }, transcripts: { [S]: agentCall('a1', hours(2), true) } }));
  assert.match(lineOf(bg, 'hook:watchdog-auto-start'), /^DORMANT liveness-hook:watchdog-auto-start: trigger a1 /);
  const fg = await run(world({ comps, triggers: WATCHDOG, logs: { runs: [run1('watchdog-auto-start', 'old', hours(30))] }, transcripts: { [S]: agentCall('a2', hours(2), false) } }));
  assert.match(lineOf(fg, 'hook:watchdog-auto-start'), /^OK liveness-hook:watchdog-auto-start: live/);
  const covered = await run(world({ comps, triggers: WATCHDOG, logs: { runs: [run1('watchdog-auto-start', 'a3', hours(2))] }, transcripts: { [S]: agentCall('a3', hours(2), true) } }));
  assert.equal(state(covered, 'hook:watchdog-auto-start'), 'OK');
});

test('boundary: a run at exactly maxAgeDays is LIVE and one day older is DORMANT', async () => {
  const comps = ['hook:instructions-log'];
  const triggers = { 'hook:instructions-log': { trigger: 'none', evidence: 'instructions', maxAgeDays: 3 } };
  const live = await run(world({ comps, triggers, logs: { instructions: [{ time: iso(days(3)), session: S, file: 'f' }] } }));
  assert.match(lineOf(live, 'hook:instructions-log'), new RegExp(`^OK liveness-hook:instructions-log: live \\(last ${dateOf(days(3))}\\)`));
  const old = await run(world({ comps, triggers, logs: { instructions: [{ time: iso(days(4)), session: S, file: 'f' }] } }));
  assert.match(lineOf(old, 'hook:instructions-log'), /^DORMANT liveness-hook:instructions-log: /);
});

test('mod heartbeat: each session with a prompt needs its own heartbeat key', async () => {
  const comps = ['mod:item-tasks'];
  const triggers = { 'mod:item-tasks': { trigger: 'session', evidence: 'mod-heartbeat', maxAgeDays: 7 } };
  const prompt = (session, ago) => ({ type: 'user', sessionId: session, timestamp: iso(ago), uuid: `p-${session}`, message: { role: 'user', content: 'hello' } });
  const transcripts = { sa: [prompt('sa', hours(3))], sb: [prompt('sb', hours(2))] };
  const one = await run(world({ comps, triggers, transcripts, store: { 'item-tasks_inline-abc.json': { 'heartbeat:sa': { time: iso(hours(3)) }, root: 'x' } } }));
  assert.match(lineOf(one, 'mod:item-tasks'), /^DORMANT liveness-mod:item-tasks: trigger sb /);
  const both = await run(world({ comps, triggers, transcripts, store: { 'item-tasks_inline-abc.json': { 'heartbeat:sa': { time: iso(hours(3)) } }, 'item-tasks_skills-dir-def.json': { 'heartbeat:sb': { time: iso(hours(2)) } } } }));
  assert.equal(state(both, 'mod:item-tasks'), 'OK');
});

test('mod data: a store file with a recent updatedAt is LIVE', async () => {
  const comps = ['mod:edit-collision'];
  const triggers = { 'mod:edit-collision': { trigger: 'none', evidence: 'mod-data', maxAgeDays: 7 } };
  const r = await run(world({ comps, triggers, modsData: { 'edit-collision/s1.json': { id: 's1', updatedAt: NOW - hours(5) } } }));
  assert.equal(state(r, 'mod:edit-collision'), 'OK');
});

test('ledger evidence: a close row is LIVE; no items root is UNKNOWN', async () => {
  const comps = ['hook:task-close-check'];
  const triggers = { 'hook:task-close-check': { trigger: 'none', evidence: 'ledger:close', maxAgeDays: 7 } };
  const live = await run(world({ comps, triggers, items: { 'item-a': [{ kind: 'close', time: iso(hours(4)), task: 'x' }] } }));
  assert.equal(state(live, 'hook:task-close-check'), 'OK');
  const none = await run(world({ comps, triggers }));
  assert.match(lineOf(none, 'hook:task-close-check'), /^UNKNOWN liveness-hook:task-close-check: .*items root/);
});

test('tripwire evidence: a no-verdict is superseded by a later clean or contaminated line of the same agent, otherwise BROKEN', async () => {
  const comps = ['hook:judge-tripwire'];
  const triggers = { 'hook:judge-tripwire': { trigger: 'none', evidence: 'tripwire', maxAgeDays: 7 } };
  const row = (ago, agent, verdict, reason = 'x') => ({ time: iso(ago), session: S, agent, role: 'worker', verdict, reason });
  const nv = row(hours(3), 'a1', 'no-verdict', 'the transcript changed while it was checked');
  for (const later of ['clean', 'contaminated']) {
    const r = await run(world({ comps, triggers, logs: { tripwire: [nv, row(hours(2), 'a1', later)] } }));
    assert.equal(state(r, 'hook:judge-tripwire'), 'OK', later);
  }
  const otherAgent = await run(world({ comps, triggers, logs: { tripwire: [nv, row(hours(2), 'a2', 'clean')] } }));
  assert.match(lineOf(otherAgent, 'hook:judge-tripwire'), /^BROKEN .*no-verdict: the transcript changed/);
  const earlier = await run(world({ comps, triggers, logs: { tripwire: [row(hours(4), 'a1', 'clean'), nv] } }));
  assert.match(lineOf(earlier, 'hook:judge-tripwire'), /^BROKEN .*no-verdict/);
  const stillBad = await run(world({ comps, triggers, logs: { tripwire: [nv, row(hours(2), 'a1', 'no-verdict')] } }));
  assert.match(lineOf(stillBad, 'hook:judge-tripwire'), /^BROKEN .*no-verdict/);
});

test('tripwire evidence: a no-verdict with no agent id is never superseded', async () => {
  const comps = ['hook:judge-tripwire'];
  const triggers = { 'hook:judge-tripwire': { trigger: 'none', evidence: 'tripwire', maxAgeDays: 7 } };
  for (const agent of [undefined, null, '']) {
    const row = (ago, verdict) => ({ time: iso(ago), session: S, ...(agent === undefined ? {} : { agent }), role: 'worker', verdict, reason: 'r' });
    const r = await run(world({ comps, triggers, logs: { tripwire: [row(hours(3), 'no-verdict'), row(hours(2), 'clean')] } }));
    assert.match(lineOf(r, 'hook:judge-tripwire'), /^BROKEN .*no-verdict/, String(agent));
  }
});

test('tripwire evidence: "later" is the line order of the file, not the timestamp', async () => {
  const comps = ['hook:judge-tripwire'];
  const triggers = { 'hook:judge-tripwire': { trigger: 'none', evidence: 'tripwire', maxAgeDays: 7 } };
  const row = (ago, verdict) => ({ time: iso(ago), session: S, agent: 'a1', role: 'worker', verdict, reason: 'r' });
  const cleanFirst = await run(world({ comps, triggers, logs: { tripwire: [row(hours(2), 'clean'), row(hours(3), 'no-verdict')] } }));
  assert.match(lineOf(cleanFirst, 'hook:judge-tripwire'), /^BROKEN .*no-verdict/);
  const sameTime = await run(world({ comps, triggers, logs: { tripwire: [row(hours(2), 'no-verdict'), row(hours(2), 'clean')] } }));
  assert.equal(state(sameTime, 'hook:judge-tripwire'), 'OK');
});

test('tripwire evidence: could-not-check followed by a clean line of the same agent stays BROKEN', async () => {
  const comps = ['hook:judge-tripwire'];
  const triggers = { 'hook:judge-tripwire': { trigger: 'none', evidence: 'tripwire', maxAgeDays: 7 } };
  const row = (ago, verdict) => ({ time: iso(ago), session: S, agent: 'a1', role: 'worker', verdict, reason: 'r' });
  const r = await run(world({ comps, triggers, logs: { tripwire: [row(hours(3), 'could-not-check'), row(hours(2), 'clean')] } }));
  assert.match(lineOf(r, 'hook:judge-tripwire'), /^BROKEN .*could-not-check/);
});

test('a hook-denied call whose reason quotes tool_use_error stays a trigger', async () => {
  const r = await run(world({
    logs: { runs: [run1('g2', 'old', hours(5))] },
    transcripts: { [S]: [use('t1', 'Bash', { command: 'rm x' }, hours(2)), res('t1', 'PreToolUse:Bash hook error: [command hook 3]: blocked <tool_use_error> text', hours(2) - 1000, { error: true })] },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
});

test('a refused call does not hide a real missing run of another call', async () => {
  const r = await run(world({
    logs: { runs: [run1('g1', 'old', hours(5)), run1('g2', 'old', hours(5))] },
    transcripts: { [S]: [
      use('t1', 'Bash', { command: 'echo $null' }, hours(3)), res('t1', '<tool_use_error>Not run: bad</tool_use_error>', hours(3) - 1000, { error: true }),
      use('t2', 'Bash', { command: 'ls' }, hours(2)), res('t2', 'ok', hours(2) - 1000),
    ] },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t2 /);
});

test('tripwire evidence: could-not-check is BROKEN, a clean verdict is LIVE', async () => {
  const comps = ['hook:judge-tripwire'];
  const triggers = { 'hook:judge-tripwire': { trigger: 'none', evidence: 'tripwire', maxAgeDays: 7 } };
  const row = (verdict, reason) => ({ time: iso(hours(2)), session: S, agent: 'a1', role: 'worker', verdict, reason });
  const bad = await run(world({ comps, triggers, logs: { tripwire: [row('clean', 'ok'), row('could-not-check', 'too many untracked files')] } }));
  assert.match(lineOf(bad, 'hook:judge-tripwire'), /^BROKEN liveness-hook:judge-tripwire: .*could-not-check: too many untracked files/);
  const good = await run(world({ comps, triggers, logs: { tripwire: [row('clean', 'ok'), row('skipped', 'no transcript')] } }));
  assert.equal(state(good, 'hook:judge-tripwire'), 'OK');
});

const OUTSIDE = 'the cwd is not in a git repo';
const tripRow = (ago, verdict, reason = 'x', agent = 'a1') => ({ time: iso(ago), session: S, agent, role: 'worker', verdict, reason });
const tripRun = (rows, { comps = [], triggers = {}, ...over } = {}) => run(world({ comps: ['hook:judge-tripwire', ...comps], triggers: { 'hook:judge-tripwire': { trigger: 'none', evidence: 'tripwire', maxAgeDays: 7 }, ...triggers }, logs: { tripwire: rows }, ...over }));
const tripLine = (ago, note = '') => `OK liveness-hook:judge-tripwire: live (last ${dateOf(ago)}${note})`;

test('tripwire evidence: could-not-check for a cwd outside a git repository is not a failure, and the line and summary count it', async () => {
  const r = await tripRun([tripRow(days(8), 'could-not-check', OUTSIDE), ...[4, 3, 2].map((h) => tripRow(hours(h), 'could-not-check', OUTSIDE))]);
  assert.equal(lineOf(r, 'hook:judge-tripwire'), tripLine(hours(2), '; 3 runs started outside a git repository'));
  assert.match(r.summary, /, 3 runs started outside a git repository \(\d+ ms\)$/);
  assert.equal(r.counts.broken, 0);
  assert.equal(r.ok, true);
});

test('tripwire evidence: the hook line says "1 run started" and "2 runs started", the summary keeps the style of its other counts', async () => {
  for (const [hoursAgo, words] of [[[2], '1 run started'], [[3, 2], '2 runs started']]) {
    const r = await tripRun(hoursAgo.map((h) => tripRow(hours(h), 'could-not-check', OUTSIDE)));
    assert.equal(lineOf(r, 'hook:judge-tripwire'), tripLine(hours(2), `; ${words} outside a git repository`));
    assert.match(r.summary, new RegExp(`, ${hoursAgo.length} runs started outside a git repository \\(\\d+ ms\\)$`));
  }
});

test('tripwire evidence: a contaminated run is a run like any other, with no note', async () => {
  const r = await tripRun([tripRow(hours(2), 'contaminated', 'contaminated: transcript: marker')]);
  assert.equal(lineOf(r, 'hook:judge-tripwire'), tripLine(hours(2)));
  assert.doesNotMatch(r.summary, /git repository/);
});

test('tripwire evidence: a later run of the same agent from outside a git repository settles its no-verdict, a real failure after it still counts', async () => {
  const noVerdict = (ago) => tripRow(ago, 'no-verdict', 'the transcript changed while it was checked');
  const settled = await tripRun([noVerdict(hours(3)), tripRow(hours(2), 'could-not-check', OUTSIDE)]);
  assert.equal(lineOf(settled, 'hook:judge-tripwire'), tripLine(hours(2), '; 1 run started outside a git repository'));
  const broken = (ago) => `BROKEN liveness-hook:judge-tripwire: "no-verdict: the transcript changed while it was checked" on ${dateOf(ago)} (owner: none)`;
  const after = await tripRun([tripRow(hours(3), 'could-not-check', OUTSIDE), noVerdict(hours(2))]);
  assert.equal(lineOf(after, 'hook:judge-tripwire'), broken(hours(2)));
  const otherAgent = await tripRun([noVerdict(hours(3)), tripRow(hours(2), 'could-not-check', OUTSIDE, 'a2')]);
  assert.equal(lineOf(otherAgent, 'hook:judge-tripwire'), broken(hours(3)));
});

test('tripwire evidence: real failures beside runs from outside a git repository stay BROKEN and only they are counted as failures', async () => {
  const r = await tripRun([
    tripRow(hours(6), 'could-not-check', OUTSIDE),
    tripRow(hours(5), 'could-not-check', 'too many untracked files'),
    tripRow(hours(4), 'no-verdict', 'the transcript changed while it was checked', 'a2'),
    tripRow(hours(3), 'could-not-check', OUTSIDE),
  ]);
  assert.equal(lineOf(r, 'hook:judge-tripwire'), `BROKEN liveness-hook:judge-tripwire: "no-verdict: the transcript changed while it was checked" on ${dateOf(hours(4))} (+1 more) (owner: none)`);
  assert.match(r.summary, /, 2 runs started outside a git repository \(\d+ ms\)$/);
});

test('tripwire evidence: only a could-not-check with exactly the outside-a-repository reason is excused', async () => {
  for (const [verdict, reason] of [['could-not-check', `${OUTSIDE} here`], ['could-not-check', 'git repo discovery failed'], ['no-verdict', OUTSIDE]]) {
    const r = await tripRun([tripRow(hours(2), verdict, reason)]);
    assert.match(lineOf(r, 'hook:judge-tripwire'), /^BROKEN /, `${verdict}: ${reason}`);
    assert.doesNotMatch(r.summary, /git repository/, `${verdict}: ${reason}`);
  }
});

test('tripwire evidence: with no run from outside a git repository the line and the summary do not mention one', async () => {
  const r = await tripRun([tripRow(hours(2), 'clean')]);
  assert.equal(lineOf(r, 'hook:judge-tripwire'), tripLine(hours(2)));
  assert.match(r.summary, /^liveness: 1\/1 live, 0 dormant, 0 broken, 0 unknown \(\d+ ms\)$/);
});

test('tripwire evidence: the note stays on the tripwire line, another live component shows none', async () => {
  const r = await tripRun([tripRow(hours(2), 'could-not-check', OUTSIDE)], {
    comps: ['mod:edit-collision'],
    triggers: { 'mod:edit-collision': { trigger: 'none', evidence: 'mod-data', maxAgeDays: 7 } },
    modsData: { 'edit-collision/s1.json': { id: 's1', updatedAt: NOW - hours(5) } },
  });
  assert.equal(lineOf(r, 'hook:judge-tripwire'), tripLine(hours(2), '; 1 run started outside a git repository'));
  assert.equal(lineOf(r, 'mod:edit-collision'), `OK liveness-mod:edit-collision: live (last ${dateOf(hours(5))})`);
});

test('scan evidence: a tool run, a skill and an agent from transcripts are LIVE; unused ones are DORMANT', async () => {
  const comps = ['tool:foo', 'check:bar', 'skill:docs', 'agent:worker', 'skill:unused'];
  const triggers = Object.fromEntries(comps.map((c) => [c, { trigger: 'none', evidence: `scan:${c.startsWith('agent') ? 'agent' : c.startsWith('skill') ? 'skill' : 'run'}`, maxAgeDays: 7 }]));
  const transcripts = { [S]: [
    use('b1', 'Bash', { command: 'cd x && node D:/K/tools/foo/foo.mjs go' }, hours(5)), res('b1', 'ok', hours(5) - 1000),
    use('b2', 'Bash', { command: 'node checks/bar.mjs' }, hours(5)), res('b2', 'ok', hours(5) - 1000),
    use('k1', 'Skill', { skill: 'docs' }, hours(4)), res('k1', 'ok', hours(4) - 1000),
    use('a1', 'Agent', { subagent_type: 'worker' }, hours(4)), res('a1', 'ok', hours(4) - 1000),
  ] };
  const r = await run(world({ comps, triggers, transcripts }));
  for (const c of comps.slice(0, 4)) assert.equal(state(r, c), 'OK', c);
  assert.equal(state(r, 'skill:unused'), 'DORMANT');
});

test('an unreadable transcript folder makes the scan-based components UNKNOWN', async () => {
  const w = world({ logs: { runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } });
  unreadableProjects(w);
  const r = await run(w);
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: .*transcript scan/);
});

test('a missing projects folder reads as no transcripts yet: components with run evidence stay LIVE', async () => {
  const w = world({ logs: { runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } });
  fs.rmSync(path.join(w.home, '.claude', 'projects'), { recursive: true });
  const r = await run(w);
  assert.match(lineOf(r, 'hook:g1'), /^OK liveness-hook:g1/);
  assert.ok(!r.lines.some((l) => l.includes('transcript scan failed')), r.lines.join('\n'));
  assert.match(r.summary, /\(no transcripts yet\)$/);
});

test('a dangling projects link is not a missing folder: UNKNOWN, no suffix', async () => {
  const w = world({ logs: { runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } });
  const p = path.join(w.home, '.claude', 'projects');
  const target = path.join(w.home, 'gone');
  fs.mkdirSync(target);
  fs.rmSync(p, { recursive: true });
  fs.symlinkSync(target, p, 'junction');
  fs.rmdirSync(target);
  const r = await run(w);
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: .*transcript scan/);
  assert.doesNotMatch(r.summary, /no transcripts yet/);
});

test('an existing empty projects folder gives no no-transcripts suffix', async () => {
  const w = world({ logs: { runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } });
  const r = await run(w);
  assert.doesNotMatch(r.summary, /no transcripts yet/);
});

test('owner tasks are appended from the owners file, else owner: none; OK lines have no owner', async () => {
  const r = await run(world({ logs: { runs: [run1('g2', 'b', hours(2))] }, owners: { 'hook:g1': 'T-owner' }, comps: ['hook:g1', 'hook:g2', 'hook:g3'], triggers: MAP({ 'hook:g3': { trigger: 'none', evidence: 'runs', maxAgeDays: 7 } }) }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT .* \(owner: T-owner\)$/);
  assert.match(lineOf(r, 'hook:g3'), /^DORMANT .* \(owner: none\)$/);
  assert.doesNotMatch(lineOf(r, 'hook:g2'), /owner/);
});

test('runs.1.jsonl (the rotated file) counts as evidence', async () => {
  const r = await run(world({ logs: { runs: [run1('g2', 'b', hours(2))], runs1: [run1('g1', 'a', hours(2))] } }));
  assert.equal(state(r, 'hook:g1'), 'OK');
});

test('enumerate: tools, hooks without lib, checks without tests, skills, mods, agents and wired Kaizen hooks', async () => {
  const { enumerate } = await load();
  const kaizen = kaizenRepo(['tool:t', 'hook:h', 'check:c', 'skill:s', 'mod:m', 'agent:a'], ['hooks/lib/guard-core.mjs', 'checks/c.test.mjs', 'tools/t/t.test.mjs']);
  const settings = { hooks: { Stop: [{ hooks: [{ command: 'node "/h/.claude/kaizen/hooks/wired-only/wired-only.mjs"' }] }] } };
  assert.deepEqual(enumerate(kaizen, settings).sort(), ['agent:a', 'check:c', 'hook:h', 'hook:wired-only', 'mod:m', 'skill:s', 'tool:t']);
  assert.throws(() => enumerate(path.join(root, 'no-such-root'), settings));
});

test('a Kaizen hook that is not wired in settings.json is BROKEN, whatever its evidence says', async () => {
  const guard = await run(world({ pre: [GUARDS[1]], logs: { runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } }));
  assert.match(lineOf(guard, 'hook:g1'), /^BROKEN liveness-hook:g1: not wired in settings\.json \(owner: none\)$/);
  assert.equal(state(guard, 'hook:g2'), 'OK');
  const plain = await run(world({ pre: [GUARDS[1]], triggers: MAP({ 'hook:g1': { trigger: 'none', evidence: 'runs', maxAgeDays: 7 } }), logs: { runs: [run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } }));
  assert.match(lineOf(plain, 'hook:g1'), /^BROKEN liveness-hook:g1: not wired in settings\.json/);
});

// A close row is a trigger event with id = its task; the tool that answers it must leave its own evidence.
const CLOSE = (task, ago) => ({ kind: 'close', time: iso(ago), task });
const judgeRun = (id, ago) => [use(id, 'Bash', { command: 'node D:/K/tools/judge/judge.mjs go' }, ago), res(id, 'ok', ago - 1000)];
const JUDGE = { 'tool:judge': { trigger: 'ledger:close', evidence: 'scan:run', maxAgeDays: 7 } };
const judgeWorld = (closes, runs) => world({ comps: ['tool:judge'], triggers: JUDGE, items: { 'item-a': closes }, transcripts: { [S]: runs } });

test('ledger:close with scan:run: every close needs its own later run, consumed once', async () => {
  const closes = [CLOSE('x', hours(5)), CLOSE('y', hours(2))];
  const one = await run(judgeWorld(closes, judgeRun('j1', hours(4))));
  assert.match(lineOf(one, 'tool:judge'), new RegExp(`^DORMANT liveness-tool:judge: trigger y at ${dateOf(hours(2))} has no run`));
  const both = await run(judgeWorld(closes, [...judgeRun('j1', hours(4)), ...judgeRun('j2', hours(1))]));
  assert.equal(state(both, 'tool:judge'), 'OK');
  const early = await run(judgeWorld([CLOSE('x', hours(2))], judgeRun('j1', hours(4))));
  assert.match(lineOf(early, 'tool:judge'), /^DORMANT liveness-tool:judge: trigger x /);
});

test('ledger:close with ledger:audit: each closed task needs an audit row with its task id, in any time order', async () => {
  const comps = ['tool:metrics'];
  const triggers = { 'tool:metrics': { trigger: 'ledger:close', evidence: 'ledger:audit', maxAgeDays: 7 } };
  const audit = (task, ago) => ({ kind: 'audit', time: iso(ago), task });
  const ok = await run(world({ comps, triggers, items: { 'item-a': [CLOSE('x', hours(3)), CLOSE('y', hours(2)), audit('y', hours(4)), audit('x', hours(1))] } }));
  assert.equal(state(ok, 'tool:metrics'), 'OK');
  const missing = await run(world({ comps, triggers, items: { 'item-a': [CLOSE('x', hours(3)), CLOSE('y', hours(2)), audit('x', hours(1))] } }));
  assert.match(lineOf(missing, 'tool:metrics'), new RegExp(`^DORMANT liveness-tool:metrics: trigger y at ${dateOf(hours(2))} has no run`));
});

// Task ids repeat from one item to the next, so a close is answered only by an audit row of its own item.
const AUDIT = (task, ago) => ({ kind: 'audit', time: iso(ago), task });
const paired = async (items) => lineOf(await run(world({ comps: ['tool:metrics'], triggers: { 'tool:metrics': { trigger: 'ledger:close', evidence: 'ledger:audit', maxAgeDays: 7 } }, items })), 'tool:metrics');
const pairedLive = (ago) => `OK liveness-tool:metrics: live (last ${dateOf(ago)})`;
const unpaired = (ago, item) => `DORMANT liveness-tool:metrics: trigger x at ${dateOf(ago)} has no run (item ${item}) (owner: none)`;

test('ledger pairing: the same id closed in two items, each with its audit row, is live', async () => {
  const line = await paired({ 'item-a': [CLOSE('x', days(3)), AUDIT('x', days(3))], 'item-b': [CLOSE('x', days(1)), AUDIT('x', days(1))] });
  assert.equal(line, pairedLive(days(1)));
});

test('ledger pairing: only the item that closed last has its audit row, the other close is named', async () => {
  const line = await paired({ 'item-a': [CLOSE('x', days(3))], 'item-b': [CLOSE('x', days(1)), AUDIT('x', days(1))] });
  assert.equal(line, unpaired(days(3), 'item-a'));
});

test('ledger pairing: only the item that closed first has its audit row, the last close is named', async () => {
  const line = await paired({ 'item-a': [CLOSE('x', days(3)), AUDIT('x', days(3))], 'item-b': [CLOSE('x', days(1))] });
  assert.equal(line, unpaired(days(1), 'item-b'));
});

test('ledger pairing: an audit row older than the window covers a close inside it', async () => {
  const line = await paired({ 'item-a': [AUDIT('x', days(10)), CLOSE('x', days(1))] });
  assert.equal(line, pairedLive(days(10)));
});

test('ledger pairing: an audit row of another item, older than the window, covers nothing', async () => {
  const line = await paired({ 'item-a': [CLOSE('x', days(1))], 'item-b': [AUDIT('x', days(10))] });
  assert.equal(line, unpaired(days(1), 'item-a'));
});

test('a failed transcript scan makes the self-evidence components UNKNOWN, not live', async () => {
  const w = world({ comps: ['check:liveness-scan'], triggers: { 'check:liveness-scan': { trigger: 'none', evidence: 'self', maxAgeDays: 7 } } });
  assert.equal(state(await run(w), 'check:liveness-scan'), 'OK');
  unreadableProjects(w);
  assert.match(lineOf(await run(w), 'check:liveness-scan'), /^UNKNOWN liveness-check:liveness-scan: .*transcript scan failed/);
});

const CLI = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, KAIZEN_ITEMS_ROOT: '', ...env } });
test('CLI: prints one line per component and the summary; exit 0 when live, 1 on UNKNOWN, 2 on bad usage', async () => {
  const live = world({ comps: ['check:liveness-scan'] });
  const ok = CLI(['--home', live.home, '--kaizen', live.kaizen]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const out = ok.stdout.trim().split('\n');
  assert.match(out[0], /^OK liveness-check:liveness-scan: live/);
  assert.match(out.at(-1), /^liveness: 1\/1 live, 0 dormant, 0 broken, 0 unknown \(\d+ ms\)$/);
  const bad = world({ comps: ['tool:not-in-the-map'], owners: { 'tool:not-in-the-map': 'T-9' } });
  const fail = CLI(['--home', bad.home, '--kaizen', bad.kaizen]);
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /^UNKNOWN liveness-tool:not-in-the-map: .* \(owner: T-9\)$/m);
  assert.match(fail.stdout, /liveness: 0\/1 live, 0 dormant, 0 broken, 1 unknown/);
  for (const args of [['--bogus'], ['--since', 'yesterday'], ['--home']]) {
    const r = CLI(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /usage/i);
  }
});

test('the shipped trigger map uses only supported kinds', () => {
  const map = JSON.parse(fs.readFileSync(path.join(HERE, 'liveness-triggers.json'), 'utf8'));
  const T = /^(none|session|prompt|ledger:close|request:.+|tool_use:.+|agent_launch:(any|background|foreground))$/;
  const E = /^(runs(:[\w-]+)?|runs-session|instructions|tripwire|ledger:\w+|mod-heartbeat|mod-data|scan:(run|skill|agent)|self)$/;
  for (const [id, s] of Object.entries(map)) {
    assert.match(id, /^(tool|hook|check|skill|mod|agent):[\w.-]+$/);
    assert.match(s.trigger, T, id);
    assert.match(s.evidence, E, id);
    assert.ok(Number.isInteger(s.maxAgeDays) && s.maxAgeDays > 0, id);
  }
  for (const id of ['hook:commit-guard', 'hook:watchdog-auto-start', 'mod:item-tasks', 'check:liveness', 'check:liveness-scan']) assert.ok(map[id], id);
  for (const [id, s] of Object.entries(map)) if (s.evidenceSince !== undefined) assert.ok(Number.isFinite(Date.parse(s.evidenceSince)), id);
});

// An agent added without a map entry shows up as UNKNOWN and fails the whole check, so the shipped map must name every agent.
test('the shipped trigger map has an agent:<name> entry for every agents/*.md file', () => {
  const map = JSON.parse(fs.readFileSync(path.join(HERE, 'liveness-triggers.json'), 'utf8'));
  const agents = fs.readdirSync(path.join(HERE, '..', 'agents')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));
  assert.ok(agents.length > 0);
  for (const name of agents) assert.ok(map[`agent:${name}`], `agent:${name} has no entry in liveness-triggers.json`);
});

// evidenceSince: the install or wiring time after which the evidence can exist; earlier triggers are dropped.
const SINCE_G1 = (extra = {}) => ({ 'hook:g1': { trigger: 'tool_use:settings', evidence: 'runs', maxAgeDays: 7, evidenceSince: iso(hours(5)), ...extra } });
const g1World = (o) => world({ comps: ['hook:g1'], ...o });

test('R1a: a trigger before evidenceSince is dropped', async () => {
  const r = await run(g1World({ triggers: SINCE_G1(), logs: { runs: [run1('g1', 'x', hours(1))] }, transcripts: { [S]: bash('t1', hours(6)) } }));
  assert.match(lineOf(r, 'hook:g1'), /^OK liveness-hook:g1: live/);
});

test('R1a: a miss after evidenceSince is still DORMANT', async () => {
  const r = await run(g1World({ triggers: SINCE_G1(), logs: { runs: [run1('g1', 'x', hours(1)), run1('g2', 'y', hours(4))] }, transcripts: { [S]: [...bash('t1', hours(6)), ...bash('t2', hours(3))] } }));
  assert.match(lineOf(r, 'hook:g1'), new RegExp(`^DORMANT liveness-hook:g1: trigger t2 at ${dateOf(hours(3))} has no run`));
});

const prompt = (session, ago, uuid) => ({ type: 'user', sessionId: session, timestamp: iso(ago), uuid, message: { role: 'user', content: 'hello' } });
const ITEM_TASKS = { 'mod:item-tasks': { trigger: 'session', evidence: 'mod-heartbeat', maxAgeDays: 7, evidenceSince: iso(hours(5)) } };
const beat = (session, ago) => ({ [`heartbeat:${session}`]: { time: iso(ago) } });
const SA = [prompt('sa', hours(6), 'p1'), prompt('sa', hours(4), 'p2')]; // started before the cut, still prompting after it

test('R1a: a session that started before evidenceSince is not a trigger, whatever it does after the cut', async () => {
  const r = await run(world({ comps: ['mod:item-tasks'], triggers: ITEM_TASKS, transcripts: { sa: SA }, store: { 'item-tasks_x.json': beat('sz', hours(2)) } }));
  assert.match(lineOf(r, 'mod:item-tasks'), /^OK liveness-mod:item-tasks: live/);
});

test('R1a: a session that started after evidenceSince without a heartbeat is still DORMANT', async () => {
  const r = await run(world({ comps: ['mod:item-tasks'], triggers: ITEM_TASKS, transcripts: { sa: SA, sb: [prompt('sb', hours(3), 'p3')] }, store: { 'item-tasks_x.json': beat('sz', hours(2)) } }));
  assert.match(lineOf(r, 'mod:item-tasks'), /^DORMANT liveness-mod:item-tasks: trigger sb /);
});

test('R1a: an evidence row older than evidenceSince, inside the window or not, makes the component UNKNOWN', async () => {
  for (const old of [hours(8), days(8)]) {
    const r = await run(g1World({ triggers: SINCE_G1(), logs: { runs: [run1('g1', 'a', old), run1('g1', 'b', hours(1))] } }));
    assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: evidenceSince \S+ is later than its first evidence row \S+/);
  }
});

test('R1a: an evidenceSince that is not a valid time makes the component UNKNOWN', async () => {
  const r = await run(g1World({ triggers: SINCE_G1({ evidenceSince: 'soon' }), logs: { runs: [run1('g1', 'x', hours(1))] } }));
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: evidenceSince is not a valid time/);
});

test('R1a: the shipped map sets evidenceSince only on the census components', () => {
  const map = JSON.parse(fs.readFileSync(path.join(HERE, 'liveness-triggers.json'), 'utf8'));
  const WAVE = '2026-12-16T16:24:00Z';
  const expected = Object.fromEntries([
    ...['codex-guard', 'commit-guard', 'danger-guard', 'install-gate', 'memcheck-hook', 'publish-guard', 'sensitive-path-guard', 'watchdog-auto-start'].map((h) => [`hook:${h}`, WAVE]),
    ['tool:watchdog', WAVE], ['mod:item-tasks', '2026-12-16T16:23:14Z'],['hook:surface-guard', '2026-12-16T23:29:10Z'], ['hook:quota-guard', '2026-12-29T03:30:00Z'],
  ]);
  assert.deepEqual(Object.fromEntries(Object.entries(map).filter(([, s]) => s.evidenceSince !== undefined).map(([id, s]) => [id, s.evidenceSince])), expected);
});

// A call the user interrupted never reaches the hooks: it is the only call without a run line that is not a miss.
const REJECTED = "The user doesn't want to proceed with this tool use. The tool use was rejected";
const rejectedCall = (id, ago) => [use(id, 'Bash', { command: 'ls' }, ago), res(id, REJECTED, ago - 1000, { error: true })];
const TWO_BASH_GUARDS = { comps: ['hook:g1', 'hook:g3'], pre: [['g1', 'Bash'], ['g3', 'Bash']], triggers: MAP({ 'hook:g3': { trigger: 'tool_use:settings', evidence: 'runs', maxAgeDays: 7 } }) };

test('R1c: a rejected call no component logged is dropped, and the summary counts it once', async () => {
  const r = await run(world({ ...TWO_BASH_GUARDS, logs: { runs: [run1('g1', 'x', hours(1)), run1('g3', 'x', hours(1))] }, transcripts: { [S]: rejectedCall('t1', hours(3)) } }));
  assert.equal(state(r, 'hook:g1'), 'OK');
  assert.equal(state(r, 'hook:g3'), 'OK');
  assert.match(r.summary, /, 1 calls reached no hook \(\d+ ms\)$/);
});

test('R1c: an executed, denied or unanswered call with no run line stays a trigger and is not counted', async () => {
  const calls = {
    executed: bash('t1', hours(3)),
    denied: [use('t1', 'Bash', { command: 'rm x' }, hours(3)), res('t1', DENY, hours(3) - 1000, { error: true })],
    unanswered: [use('t1', 'Bash', { command: 'ls' }, hours(3))],
  };
  for (const [what, lines] of Object.entries(calls)) {
    const r = await run(world({ ...TWO_BASH_GUARDS, logs: { runs: [run1('g1', 'x', hours(5)), run1('g3', 'x', hours(1))] }, transcripts: { [S]: lines } }));
    assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /, what);
    assert.doesNotMatch(r.summary, /reached no hook/, what);
  }
});

test('R1c: a rejected call that has a run line is matched normally', async () => {
  const mine = await run(world({ ...TWO_BASH_GUARDS, logs: { runs: [run1('g1', 't1', hours(3)), run1('g3', 't1', hours(3))] }, transcripts: { [S]: rejectedCall('t1', hours(3)) } }));
  assert.equal(state(mine, 'hook:g1'), 'OK');
  assert.doesNotMatch(mine.summary, /reached no hook/);
  const other = await run(world({ ...TWO_BASH_GUARDS, logs: { runs: [run1('g1', 'x', hours(1)), run1('g3', 't1', hours(3))] }, transcripts: { [S]: rejectedCall('t1', hours(3)) } }));
  assert.match(lineOf(other, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
  assert.doesNotMatch(other.summary, /reached no hook/);
});

test('R1d: a backfilled close is not a trigger event', async () => {
  const r = await run(judgeWorld([{ ...CLOSE('x', hours(5)), backfilled: 'yes' }], judgeRun('j1', hours(6))));
  assert.match(lineOf(r, 'tool:judge'), /^OK liveness-tool:judge: live/);
});

test('R1d: a plain close, or one with a falsy backfilled, is still a trigger event', async () => {
  for (const extra of [{}, { backfilled: false }]) {
    const r = await run(judgeWorld([{ ...CLOSE('x', hours(5)), ...extra }], judgeRun('j1', hours(6))));
    assert.match(lineOf(r, 'tool:judge'), /^DORMANT liveness-tool:judge: trigger x /);
  }
});

const G1_PLAIN = { 'hook:g1': { trigger: 'tool_use:settings', evidence: 'runs', maxAgeDays: 7 } };
test('D4: a trigger older than the oldest kept run line makes the component STALE-TRIGGER', async () => {
  const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [run1('g2', 'b', hours(5))] }, transcripts: { [S]: bash('t1', hours(30)) } }));
  assert.match(lineOf(r, 'hook:g1'), new RegExp(`^STALE-TRIGGER liveness-hook:g1: trigger older than the log window \\(t1 at ${dateOf(hours(30))}, the log starts ${dateOf(hours(5))}\\)$`));
});

test('D4: no run log, a trigger after the oldest line, or an oldest line outside the window give no such UNKNOWN', async () => {
  const none = await run(g1World({ triggers: G1_PLAIN, transcripts: { [S]: bash('t1', hours(30)) } }));
  assert.match(lineOf(none, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
  const newer = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [run1('g2', 'b', hours(5))] }, transcripts: { [S]: bash('t1', hours(3)) } }));
  assert.match(lineOf(newer, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
  const rotated = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [run1('g2', 'b', hours(5))], runs1: [run1('g2', 'a', days(8))] }, transcripts: { [S]: bash('t1', hours(30)) } }));
  assert.match(lineOf(rotated, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
});

test('R1e: two run lines with one session and id still cover only one trigger event', async () => {
  const r = await run(g1World({
    triggers: G1_PLAIN,
    // Two sessions that share a call id are two calls. A copy of one session's call counts once and is covered by its own tests.
    logs: { runs: [run1('g1', 'dup', hours(2), 'sa'), run1('g1', 'dup', hours(2) - 500, 'sa'), run1('g2', 'x', hours(2), 'sb')] },
    transcripts: { sa: bash('dup', hours(2), 'sa'), sb: bash('dup', hours(2), 'sb') },
  }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger dup /);
});

test('R1e: the start line and the exit line of one launch cover that launch', async () => {
  const lines = [{ ...run1('watchdog-auto-start', 'a1', hours(2)), phase: 'start' }, run1('watchdog-auto-start', 'a1', hours(2) - 60000)];
  const r = await run(world({ comps: ['hook:watchdog-auto-start'], triggers: WATCHDOG, logs: { runs: lines }, transcripts: { [S]: agentCall('a1', hours(2), true) } }));
  assert.match(lineOf(r, 'hook:watchdog-auto-start'), /^OK liveness-hook:watchdog-auto-start: live/);
});

// request: the owner asking for an on-request component is the trigger; the run must come in that session after the prompt.
const DUAL = { 'skill:judgment-day': { trigger: 'request:\\bdual review\\b', evidence: 'scan:skill', maxAgeDays: 7 } };
const ask = (session, ago, uuid, text = 'please run a dual review') => ({ type: 'user', sessionId: session, timestamp: iso(ago), uuid, message: { role: 'user', content: text } });
const skillCall = (id, ago, session = S) => [use(id, 'Skill', { skill: 'judgment-day' }, ago, session), res(id, 'ok', ago - 1000, { session })];
const dualWorld = (o) => world({ comps: ['skill:judgment-day'], triggers: DUAL, ...o });

test('request: a run in another session, or before the request in the same session, does not cover it', async () => {
  const other = await run(dualWorld({ transcripts: { [S]: [ask(S, hours(3), 'q1')], s2: skillCall('k1', hours(2), 's2') } }));
  assert.match(lineOf(other, 'skill:judgment-day'), new RegExp(`^DORMANT liveness-skill:judgment-day: request q1 at ${dateOf(hours(3))} has no run`));
  assert.equal(other.ok, false);
  const early = await run(dualWorld({ transcripts: { [S]: [...skillCall('k1', hours(4)), ask(S, hours(3), 'q1')] } }));
  assert.match(lineOf(early, 'skill:judgment-day'), /^DORMANT liveness-skill:judgment-day: request q1 /);
});

test('request: a run after the request in the same session covers it', async () => {
  const r = await run(dualWorld({ transcripts: { [S]: [ask(S, hours(3), 'q1'), ...skillCall('k1', hours(2))] } }));
  assert.match(lineOf(r, 'skill:judgment-day'), /^OK liveness-skill:judgment-day: live/);
  assert.equal(r.ok, true);
});

test('request: two requests in one session with one run between them leave the second DORMANT', async () => {
  const r = await run(dualWorld({ transcripts: { [S]: [ask(S, hours(5), 'q1'), ...skillCall('k1', hours(4)), ask(S, hours(3), 'q2')] } }));
  assert.match(lineOf(r, 'skill:judgment-day'), new RegExp(`^DORMANT liveness-skill:judgment-day: request q2 at ${dateOf(hours(3))} has no run`));
});

test('request: a run with no request is LIVE', async () => {
  const r = await run(dualWorld({ transcripts: { [S]: skillCall('k1', hours(2)) } }));
  assert.match(lineOf(r, 'skill:judgment-day'), /^OK liveness-skill:judgment-day: live/);
});

test('request: a prompt that starts with < is not a request, and a non-matching prompt is not either', async () => {
  const r = await run(dualWorld({ transcripts: { [S]: [ask(S, hours(3), 'q1', '<cross-session-message>dual review</cross-session-message>'), ask(S, hours(2), 'q2', 'hello')] } }));
  assert.match(lineOf(r, 'skill:judgment-day'), /^IDLE liveness-skill:judgment-day: /);
});

test('request: a pattern that is not a valid regex makes the component UNKNOWN', async () => {
  const r = await run(dualWorld({ triggers: { 'skill:judgment-day': { ...DUAL['skill:judgment-day'], trigger: 'request:(unclosed' } } }));
  assert.match(lineOf(r, 'skill:judgment-day'), /^UNKNOWN liveness-skill:judgment-day: .*request pattern/);
});

test('request: each shipped pattern matches its own phrases, any case, and not the other components', () => {
  const map = JSON.parse(fs.readFileSync(path.join(HERE, 'liveness-triggers.json'), 'utf8'));
  const phrases = {
    'skill:backend-check': ['Backend Review please', 'run a backend check', 'hazme la revisi\u00f3n del backend', 'revision de backend'],
    'skill:frontend-check': ['a Frontend Review', 'run a frontend check', 'revisi\u00f3n del frontend', 'review my UI'],
    'skill:chained-pr': ['use chained PRs', 'a stacked PR', 'PRs encadenados', 'pr encadenado'],
    'skill:judgment-day': ['judgment day', 'a dual review'],
    'agent:qa-runner': ['QA en vivo', 'live QA'],
  };
  const res = Object.fromEntries(Object.keys(phrases).map((id) => [id, new RegExp(map[id].trigger.replace(/^request:/, ''), 'i')]));
  for (const [id, list] of Object.entries(phrases)) {
    assert.match(map[id].trigger, /^request:/, id);
    for (const p of list) assert.ok(res[id].test(p), `${id} should match "${p}"`);
    for (const [other, otherList] of Object.entries(phrases)) if (other !== id) for (const p of otherList) assert.ok(!res[id].test(p), `${id} should not match "${p}"`);
  }
  for (const p of ['I will go to the store', 'google it', 'the backend is slow', 'a pr was merged', 'backend-check', 'frontend-check', 'chained-pr', 'go-testing', 'judgment-day', 'qa-runner']) for (const id of Object.keys(phrases)) assert.ok(!res[id].test(p), `${id} should not match "${p}"`);
});

// IDLE: nobody asked and nothing ran. It is shown on its own, counted apart, and never passes for live.
test('IDLE: no request and no run is IDLE, does not fail the check, and the summary names it', async () => {
  const r = await run(dualWorld({}));
  assert.match(lineOf(r, 'skill:judgment-day'), /^IDLE liveness-skill:judgment-day: not requested in the last 7 days \(last run: none\)$/);
  assert.equal(r.ok, true);
  assert.equal(r.counts.idle, 1);
  assert.equal(r.counts.dormant, 0);
  assert.match(r.summary, /^liveness: 0\/1 live, 0 dormant, 0 broken, 0 unknown, 1 idle \(skill:judgment-day\) \(\d+ ms\)/);
});

test('IDLE: a run older than maxAgeDays with no request is IDLE and names its date', async () => {
  const w = dualWorld({ transcripts: { [S]: skillCall('k1', days(10)) } });
  const r = await run({ ...w, since: NOW - days(20) });
  assert.match(lineOf(r, 'skill:judgment-day'), new RegExp(`^IDLE liveness-skill:judgment-day: not requested in the last 7 days \\(last run: ${dateOf(days(10))}\\)$`));
});

test('IDLE: idle components never count as live, are listed in order, and an exception does not hide them', async () => {
  const both = { ...DUAL, 'skill:other': { ...DUAL['skill:judgment-day'], trigger: 'request:\\bother thing\\b' } };
  const exceptions = [{ component: 'skill:other', owner: 'The owner wrote "not now"', expires: dateOf(-days(2)) }];
  const r = await run(world({ comps: ['skill:judgment-day', 'skill:other'], triggers: both, exceptions }));
  assert.equal(r.counts.live, 0);
  assert.equal(r.counts.excepted, 0);
  assert.equal(r.counts.idle, 2);
  assert.match(r.summary, /^liveness: 0\/2 live, 0 dormant, 0 broken, 0 unknown, 2 idle \(skill:judgment-day, skill:other\) \(\d+ ms\)/);
  assert.equal(state(r, 'skill:other'), 'IDLE');
});

test('request: a compaction summary that quotes a covered request leaves the component LIVE', async () => {
  const summary = { ...ask(S, hours(1), 'q2', 'This session is being continued from a previous conversation. The user asked: please run a dual review'), isCompactSummary: true };
  const r = await run(dualWorld({ transcripts: { [S]: [ask(S, hours(3), 'q1'), ...skillCall('k1', hours(2)), summary] } }));
  assert.match(lineOf(r, 'skill:judgment-day'), /^OK liveness-skill:judgment-day: live/);
});

test('request: a request in a later text block, after a <system-reminder> block, is DORMANT without a run', async () => {
  const blocks = [{ type: 'text', text: '<system-reminder>context</system-reminder>' }, { type: 'text', text: 'please run a dual review' }];
  const r = await run(dualWorld({ transcripts: { [S]: [{ ...ask(S, hours(3), 'q1'), message: { role: 'user', content: blocks } }] } }));
  assert.match(lineOf(r, 'skill:judgment-day'), /^DORMANT liveness-skill:judgment-day: request q1 /);
});

// The run logs can hold a week of guard lines, tens of megabytes: the check reads them in pieces and keeps little of each.
const RUN_PARTS = ['g1', 'g2', 'commit-guard', 'publish-guard', 'danger-guard', 'codex-guard', 'install-gate'];
const guardLine = (msAgo, component, call) => JSON.stringify({ time: iso(msAgo), session: '00000000-0000-4000-8000-000000000001', component, toolUseId: `toolu_${String(call).padStart(24, '0')}`, ms: 42, verdict: 'allow' });
const logDirOf = (w) => path.join(w.home, '.claude', 'kaizen', 'logs');
// About `bytes` of guard lines, oldest first, spread from `from` to `to` milliseconds ago; one tool call leaves a line per guard.
function bigLog(file, bytes, from, to, firstCall) {
  const count = Math.round(bytes / (guardLine(from, 'danger-guard', 0).length + 1));
  const fd = fs.openSync(file, 'w');
  try {
    for (let i = 0; i < count; i += 1000) {
      const chunk = [];
      for (let j = i; j < Math.min(i + 1000, count); j++) chunk.push(guardLine(from - Math.floor(((from - to) * j) / count), RUN_PARTS[j % RUN_PARTS.length], firstCall + Math.floor(j / RUN_PARTS.length)));
      fs.writeSync(fd, `${chunk.join('\n')}\n`);
    }
  } finally { fs.closeSync(fd); }
}
// Runs liveness in its own process with a capped heap, and fails it if a run log is ever read as one string or in a
// piece over 1 MB.
const CAPPED_CHILD = `
import fs from 'node:fs';
const read = fs.readFileSync;
fs.readFileSync = (file, ...rest) => { if (typeof file === 'number' || /runs(\\.1)?\\.jsonl$/.test(String(file))) throw new Error('a run log was read as one string'); return read(file, ...rest); };
const readPiece = fs.readSync;
fs.readSync = (fd, buffer, offset, length, ...rest) => { const n = typeof offset === 'object' && offset ? offset.length ?? buffer.length : length ?? buffer.length; if (n > (1 << 20)) throw new Error('a run log was read in a piece over 1 MB'); return readPiece(fd, buffer, offset, length, ...rest); };
const { liveness } = await import(${JSON.stringify(new URL('./liveness.mjs', import.meta.url).href)});
console.log((await liveness(JSON.parse(process.argv[1]))).lines.join('\\n'));
`;

test('a 50 MB run log inside the window is read in bounded memory, never as one string', () => {
  const w = world({ transcripts: { [S]: bash('t1', hours(1)) } });
  try {
    fs.mkdirSync(logDirOf(w), { recursive: true });
    bigLog(path.join(logDirOf(w), 'runs.1.jsonl'), 25 << 20, days(6), days(3), 0);
    bigLog(path.join(logDirOf(w), 'runs.jsonl'), 25 << 20, days(3), hours(2), 100000);
    fs.appendFileSync(path.join(logDirOf(w), 'runs.jsonl'), jsonl([run1('g1', 't1', hours(1)), run1('g2', 't1', hours(1))]));
    const size = ['runs.jsonl', 'runs.1.jsonl'].reduce((sum, f) => sum + fs.statSync(path.join(logDirOf(w), f)).size, 0);
    assert.ok(size >= 50e6, `fixture size ${size}`);
    const r = spawnSync(process.execPath, ['--max-old-space-size=32', '--input-type=module', '-e', CAPPED_CHILD, JSON.stringify(w)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr.slice(-800));
    assert.match(r.stdout, /^OK liveness-hook:g1: live/m);
    assert.match(r.stdout, /^OK liveness-hook:g2: live/m);
  } finally {
    fs.rmSync(w.home, { recursive: true, force: true });
  }
});

test('run lines older than the window are not parsed, only the first one of a component is', async () => {
  const old = Array.from({ length: 50 }, (_, i) => run1('g1', `old${i}`, days(9) - i * 1000));
  const w = world({ logs: { runs: [...old, run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } });
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = (text, ...rest) => { if (String(text).includes('"toolUseId":"old')) parsed++; return parse(text, ...rest); };
  let r;
  try { r = await run(w); } finally { JSON.parse = parse; }
  assert.equal(state(r, 'hook:g1'), 'OK');
  assert.equal(parsed, 1);
});

test('a malformed run line older than the window is still UNKNOWN and names its line', async () => {
  const torn = JSON.stringify(run1('g1', 'x', days(9))).slice(0, -1);
  const r = await run(world({ logs: { runs: [run1('g1', 'w', days(9)), torn, run1('g1', 'a', hours(2)), run1('g2', 'b', hours(2))] } }));
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: runs\.jsonl line 2 is malformed/);
});

test('R1c: a rejected call whose run line is older than the window still counts as logged', async () => {
  const r = await run(world({ ...TWO_BASH_GUARDS, logs: { runs: [run1('g1', 'older', days(9)), run1('g1', 't1', days(8)), run1('g3', 'x', hours(1))] }, transcripts: { [S]: rejectedCall('t1', hours(3)) } }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
  assert.match(lineOf(r, 'hook:g3'), /^DORMANT liveness-hook:g3: trigger t1 /);
  assert.doesNotMatch(r.summary, /reached no hook/);
});

test('run lines split across reads, with multibyte text, CRLF ends and no final newline, all count', async () => {
  const calls = Array.from({ length: 300 }, (_, i) => `${'\u00e9\u20ac'.repeat(60)}-${i}`);
  const w = world({ comps: ['hook:g1'], transcripts: { [S]: calls.flatMap((id) => bash(id, hours(2))) } });
  put(path.join(logDirOf(w), 'runs.jsonl'), calls.map((id) => JSON.stringify(run1('g1', id, hours(2)))).join('\r\n'));
  const r = await run(w);
  assert.match(lineOf(r, 'hook:g1'), /^OK liveness-hook:g1: live/);
});

test('a character split between two 64 KB reads still counts its run line', async () => {
  const id = '\u20ac'.repeat(40);
  const w = world({ comps: ['hook:g1'], transcripts: { [S]: bash(id, hours(2)) } });
  const line = JSON.stringify(run1('g1', id, hours(2)));
  const at = Buffer.byteLength(line.slice(0, line.indexOf('\u20ac'))) + 1; // the second byte of the first euro sign
  const pad = (note) => JSON.stringify({ ...run1('g1', 'pad', hours(2)), note });
  const fill = 65536 - at - Buffer.byteLength(pad('')) - 1;
  const text = `${pad('x'.repeat(fill))}\n${line}\n`;
  assert.equal(Buffer.from(text)[65536] & 0xc0, 0x80, 'the read boundary falls inside a character');
  put(path.join(logDirOf(w), 'runs.jsonl'), text);
  const r = await run(w);
  assert.match(lineOf(r, 'hook:g1'), /^OK liveness-hook:g1: live/);
});

// A run line with more text before its closing brace.
const withTail = (row, tail) => `${JSON.stringify(row).slice(0, -1)}${tail}}`;
const oneGuard = (runs) => world({ comps: ['hook:g1'], transcripts: { [S]: bash('a', hours(2)) }, logs: { runs } });

test('a run line that repeats a key reads as its last value, also when the key is written with an escape', async () => {
  const first = run1('g1', 'w', days(9)); // makes the next old line one the check could skip
  const old = run1('g1', 'a', days(8));
  for (const key of ['"time"', '"\\u0074ime"']) {
    const bad = await run(oneGuard([first, withTail(old, `,${key}:"bad"`)]));
    assert.match(lineOf(bad, 'hook:g1'), /^UNKNOWN liveness-hook:g1: runs\.jsonl line 2 is malformed/, key);
    const recent = await run(oneGuard([first, withTail(old, `,${key}:"${iso(hours(2))}"`)]));
    assert.match(lineOf(recent, 'hook:g1'), /^OK liveness-hook:g1: live/, key);
  }
});

test('R1c: a rejected call named by the last toolUseId of an old run line counts as logged', async () => {
  const runs = [run1('g1', 'older', days(9)), withTail(run1('g1', 'zz', days(8)), ',"toolUseId":"t1"'), run1('g3', 'x', hours(1))];
  const r = await run(world({ ...TWO_BASH_GUARDS, logs: { runs }, transcripts: { [S]: rejectedCall('t1', hours(3)) } }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
  assert.doesNotMatch(r.summary, /reached no hook/);
});

test('a run line with millions of extra fields reads like any other, and a torn one names its file and line', async () => {
  const long = withTail(run1('g1', 'a', hours(2)), ',"x":1'.repeat(3e6));
  const w = oneGuard([long]);
  try {
    assert.match(lineOf(await run(w), 'hook:g1'), /^OK liveness-hook:g1: live/);
    put(path.join(logDirOf(w), 'runs.jsonl'), `${long.slice(0, -1)}\n`);
    assert.match(lineOf(await run(w), 'hook:g1'), /^UNKNOWN liveness-hook:g1: runs\.jsonl line 1 is malformed/);
  } finally {
    fs.rmSync(w.home, { recursive: true, force: true });
  }
});

test('a run line the quick match fails on is still read by the full parse', async () => {
  const w = oneGuard([run1('g1', 'a', hours(2))]);
  const exec = RegExp.prototype.exec;
  let failed = 0;
  RegExp.prototype.exec = function (text) {
    if (this.source.includes('toolUseId') && String(text).startsWith('{"time":')) { failed++; throw new RangeError('Maximum call stack size exceeded'); }
    return exec.call(this, text);
  };
  let r;
  try { r = await run(w); } finally { RegExp.prototype.exec = exec; }
  assert.ok(failed > 0, 'the failure was not injected');
  assert.match(lineOf(r, 'hook:g1'), /^OK liveness-hook:g1: live/);
});

test('a 50 MB run log with no newline is read in linear time and names its file and line', async () => {
  const w = oneGuard();
  try {
    put(path.join(logDirOf(w), 'runs.jsonl'), Buffer.alloc(50 << 20, 'x'));
    const started = Date.now();
    const r = await run(w);
    const ms = Date.now() - started;
    assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: runs\.jsonl line 1 is malformed/);
    assert.ok(ms < 5000, `${ms} ms`);
  } finally {
    fs.rmSync(w.home, { recursive: true, force: true });
  }
});

// Runs liveness while closing a run log fails, after the file is really closed.
async function runWithFailingClose(opts) {
  const { openSync, closeSync } = fs;
  const logFds = new Set();
  fs.openSync = (file, ...rest) => { const fd = openSync(file, ...rest); if (/runs(\.1)?\.jsonl$/.test(String(file))) logFds.add(fd); return fd; };
  fs.closeSync = (fd) => { closeSync(fd); if (logFds.delete(fd)) throw new Error('EIO: i/o error, close'); };
  try { return await run(opts); } finally { Object.assign(fs, { openSync, closeSync }); }
}

test('a failing close of a run log never hides a malformed line', async () => {
  const torn = JSON.stringify(run1('g1', 'x', hours(2))).slice(0, -1);
  const r = await runWithFailingClose(oneGuard([run1('g1', 'a', hours(2)), torn]));
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: runs\.jsonl line 2 is malformed/);
});

test('a failing close of a run log is reported with its file name', async () => {
  const r = await runWithFailingClose(oneGuard([run1('g1', 'a', hours(2))]));
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: runs\.jsonl: EIO: i\/o error, close/);
});

// Triggers older than the kept run log cannot be judged: their run line may have rotated away.
const LOG = [run1('g2', 'b', hours(5))]; // the kept log starts 5 hours ago
const lapsed = { 'hook:g1': { ...G1_PLAIN['hook:g1'], maxAgeDays: 1 } };

test('stale-trigger: it does not fail the check, has its own count and is not hidden by an exception', async () => {
  const exceptions = [{ component: 'hook:g1', owner: 'The owner wrote "not now"', expires: dateOf(-days(2)) }];
  const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: LOG }, transcripts: { [S]: bash('t1', hours(30)) }, exceptions }));
  assert.equal(state(r, 'hook:g1'), 'STALE-TRIGGER');
  assert.equal(r.ok, true);
  assert.equal(r.counts['stale-trigger'], 1);
  assert.equal(r.counts.excepted, 0);
  assert.match(r.summary, /^liveness: 0\/1 live, 0 dormant, 0 broken, 0 unknown, 1 stale-trigger \(\d+ ms\)/);
});

test('stale-trigger: a run within maxAgeDays drops the old trigger; an older run does not', async () => {
  const recent = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [run1('g1', 'other', hours(2)), ...LOG] }, transcripts: { [S]: bash('t1', hours(30)) } }));
  assert.match(lineOf(recent, 'hook:g1'), /^OK liveness-hook:g1: live/);
  const old = await run(g1World({ triggers: lapsed, logs: { runs: [run1('g1', 'other', days(3))] }, transcripts: { [S]: bash('t1', days(4)) } }));
  assert.equal(state(old, 'hook:g1'), 'STALE-TRIGGER');
});

test('stale-trigger: an unreadable run log stays UNKNOWN', async () => {
  const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [...LOG, '{torn'] }, transcripts: { [S]: bash('t1', hours(30)) } }));
  assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: runs\.jsonl line 2 is malformed/);
});

test('a missed trigger inside the log is DORMANT and names the newest one, whatever older triggers there are', async () => {
  const transcripts = { [S]: [...bash('t1', hours(30)), ...bash('t2', hours(3)), ...bash('t3', hours(2))] };
  for (const runs of [LOG, [run1('g1', 'other', hours(1)), ...LOG]]) {
    const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs }, transcripts }));
    assert.match(lineOf(r, 'hook:g1'), new RegExp(`^DORMANT liveness-hook:g1: trigger t3 at ${dateOf(hours(2))} has no run`));
    assert.equal(r.ok, false);
  }
});

test('a missed trigger of evidence without a run log also names the newest one', async () => {
  const r = await run(judgeWorld([CLOSE('x', hours(5)), CLOSE('y', hours(2))], []));
  assert.match(lineOf(r, 'tool:judge'), /^DORMANT liveness-tool:judge: trigger y /);
});

test('a recorded failure wins over stale-trigger', async () => {
  const guards = [{ time: iso(hours(1)), session: S, guard: 'g1', rule: 'guard-budget', verdict: 'deny', reason: 'slow' }];
  const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: LOG, guards }, transcripts: { [S]: bash('t1', hours(30)) } }));
  assert.equal(state(r, 'hook:g1'), 'BROKEN');
});

// A component classified as idle by design: no use is expected of it, a failure still counts.
const BY_DESIGN = (extra = {}) => ({ 'hook:g1': { ...G1_PLAIN['hook:g1'], class: 'idle-by-design', reason: 'runs only on demand', ...extra } });
const DENY_ROW = { time: iso(hours(1)), session: S, guard: 'g1', rule: 'guard-budget', verdict: 'deny', reason: 'slow' };

test('idle-by-design: no recorded use is IDLE-BY-DESIGN with its reason, never DORMANT, UNKNOWN or stale', async () => {
  const cases = {
    'never ran': {},
    'missed trigger': { logs: { runs: LOG }, transcripts: { [S]: bash('t1', hours(2)) } },
    'old trigger': { logs: { runs: LOG }, transcripts: { [S]: bash('t1', hours(30)) } },
    'unreadable log': { logs: { runs: ['{torn'] } },
    'use outside the window': { logs: { runs: [run1('g1', 'a', days(9))] } },
  };
  for (const [what, o] of Object.entries(cases)) {
    const r = await run(g1World({ triggers: BY_DESIGN(), ...o }));
    assert.equal(lineOf(r, 'hook:g1'), 'IDLE-BY-DESIGN liveness-hook:g1: runs only on demand', what);
    assert.equal(r.ok, true, what);
    assert.equal(r.counts['idle-by-design'], 1, what);
    assert.match(r.summary, /^liveness: 0\/1 live, 0 dormant, 0 broken, 0 unknown, 1 idle-by-design \(\d+ ms\)/, what);
  }
});

test('idle-by-design: an owner exception does not hide it', async () => {
  const exceptions = [{ component: 'hook:g1', owner: 'The owner wrote "not now"', expires: dateOf(-days(2)) }];
  const r = await run(g1World({ triggers: BY_DESIGN(), exceptions }));
  assert.equal(state(r, 'hook:g1'), 'IDLE-BY-DESIGN');
  assert.equal(r.counts.excepted, 0);
});

test('idle-by-design: recorded use in the window is live, even with a missed trigger', async () => {
  const r = await run(g1World({ triggers: BY_DESIGN(), logs: { runs: [run1('g1', 'other', hours(3))] }, transcripts: { [S]: bash('t1', hours(2)) } }));
  assert.match(lineOf(r, 'hook:g1'), /^OK liveness-hook:g1: live/);
});

test('idle-by-design: a broken component stays BROKEN', async () => {
  const failed = await run(g1World({ triggers: BY_DESIGN(), logs: { runs: [run1('g1', 'a', hours(2))], guards: [DENY_ROW] } }));
  assert.equal(state(failed, 'hook:g1'), 'BROKEN');
  assert.equal(failed.ok, false);
  const unwired = await run(g1World({ pre: [], triggers: BY_DESIGN() }));
  assert.match(lineOf(unwired, 'hook:g1'), /^BROKEN liveness-hook:g1: not wired in settings\.json/);
  const w = g1World({ triggers: BY_DESIGN(), logs: { guards: [DENY_ROW] } });
  unreadableProjects(w);
  assert.equal(state(await run(w), 'hook:g1'), 'BROKEN', 'a failed scan does not lose a recorded failure');
});

test('idle-by-design: a class without a reason or an unknown class fails the check and names the entry', async () => {
  for (const over of [{ reason: undefined }, { reason: '' }, { reason: '  ' }, { reason: 5 }]) {
    await assert.rejects(run(g1World({ triggers: BY_DESIGN(over) })), /hook:g1 has a class without a reason/, JSON.stringify(over));
  }
  for (const value of ['sleeping-secret', null]) {
    await assert.rejects(run(g1World({ triggers: BY_DESIGN({ class: value }) })), (e) => /hook:g1 has an unknown class/.test(e.message) && !e.message.includes('secret'), String(value));
  }
});

// The class excuses the absence of use only: a recorded failure is kept, whatever else in its sources cannot be read.
const FAILED = (id, n, ago) => [use(id, 'Bash', { command: 'ls' }, ago), res(id, `PreToolUse:Bash hook error: [command hook ${n}]: failed; blocking because onFailure is "block"`, ago - 1000, { error: true })];
const OWN = 2; // the number of g1: the non-Kaizen hook is 1
const GONE = 9; // no hook has this number any more

test('idle-by-design: a hook failure is kept whatever the order of one no hook number maps to', async () => {
  for (const [a, b] of [[OWN, GONE], [GONE, OWN]]) {
    for (const runs of [undefined, [run1('g1', 'other', hours(2))]]) {
      const transcripts = { [S]: [...FAILED('fa', a, hours(4)), ...FAILED('fb', b, hours(3))] };
      const r = await run(g1World({ triggers: BY_DESIGN(), logs: { runs }, transcripts }));
      assert.match(lineOf(r, 'hook:g1'), /^BROKEN liveness-hook:g1: "\[command hook 2\]: failed"/, `hook ${a} then ${b}`);
      assert.equal(r.ok, false);
    }
  }
});

test('idle-by-design: a guard-budget deny is kept beside a torn line of its log', async () => {
  for (const guards of [[DENY_ROW, '{torn'], ['{torn', DENY_ROW]]) {
    const r = await run(g1World({ triggers: BY_DESIGN(), logs: { guards } }));
    assert.match(lineOf(r, 'hook:g1'), /^BROKEN liveness-hook:g1: guard-budget deny: "slow"/);
  }
});

test('idle-by-design: a hook failure is kept when the guard log is torn or cannot be opened', async () => {
  const transcripts = { [S]: FAILED('fa', OWN, hours(3)) };
  const torn = await run(g1World({ triggers: BY_DESIGN(), logs: { guards: ['{torn'] }, transcripts }));
  assert.match(lineOf(torn, 'hook:g1'), /^BROKEN liveness-hook:g1: "\[command hook 2\]: failed"/);
  const w = g1World({ triggers: BY_DESIGN(), transcripts });
  fs.mkdirSync(path.join(w.home, '.claude', 'kaizen', 'logs', 'guards.jsonl'), { recursive: true });
  assert.match(lineOf(await run(w), 'hook:g1'), /^BROKEN liveness-hook:g1: "\[command hook 2\]: failed"/);
});

const TRIPWIRE_HOOK = 'hook:judge-tripwire';
const tripwireWorld = (tripwire) => world({ comps: [TRIPWIRE_HOOK], triggers: { [TRIPWIRE_HOOK]: { trigger: 'none', evidence: 'tripwire', maxAgeDays: 7, class: 'idle-by-design', reason: 'runs only on demand' } }, logs: { tripwire } });
const verdict = (v, reason) => ({ time: iso(hours(3)), session: S, verdict: v, reason });

test('idle-by-design: a could-not-check is kept beside a torn line of the verdict log; without one the component is UNKNOWN', async () => {
  const bad = verdict('could-not-check', 'transcript missing');
  for (const rows of [[bad, '{torn'], ['{torn', bad]]) {
    const r = await run(tripwireWorld(rows));
    assert.match(lineOf(r, TRIPWIRE_HOOK), /^BROKEN liveness-hook:judge-tripwire: "could-not-check: transcript missing"/);
  }
  const clean = await run(tripwireWorld([verdict('clean', 'ok'), '{torn']));
  assert.match(lineOf(clean, TRIPWIRE_HOOK), /^UNKNOWN liveness-hook:judge-tripwire: tripwire\.jsonl line 2 is malformed/);
  assert.equal(clean.ok, false);
});

test('idle-by-design: a failure source that cannot be fully read, with no failure kept, is UNKNOWN', async () => {
  const unscanned = g1World({ triggers: BY_DESIGN() });
  unreadableProjects(unscanned);
  const cases = {
    'unmappable hook number': [g1World({ triggers: BY_DESIGN(), transcripts: { [S]: FAILED('fa', GONE, hours(3)) } }), /\[command hook 9\]/],
    'torn guard log': [g1World({ triggers: BY_DESIGN(), logs: { guards: ['{torn'] } }), /guards\.jsonl line 1 is malformed/],
    'torn guard log beside a use': [g1World({ triggers: BY_DESIGN(), logs: { runs: [run1('g1', 'a', hours(2))], guards: ['{torn'] } }), /guards\.jsonl line 1 is malformed/],
    'failed transcript scan': [unscanned, /transcript scan failed/],
  };
  for (const [what, [w, cause]] of Object.entries(cases)) {
    const r = await run(w);
    assert.equal(state(r, 'hook:g1'), 'UNKNOWN', what);
    assert.match(lineOf(r, 'hook:g1'), cause, what);
    assert.equal(r.ok, false, what);
    assert.equal(r.counts['idle-by-design'], 0, what);
  }
});

test('idle-by-design: an invalid evidence or trigger setting reads as it does without the class', async () => {
  const wrong = [{ evidence: 'rnus:g1' }, { trigger: 'tool_us:settings' }, { trigger: 'request:[' }, { trigger: 'tool_use:(' }];
  const logs = { 'not used': {}, used: { runs: [run1('g1', 'a', hours(2))] }, denied: { guards: [DENY_ROW] } };
  for (const over of wrong) {
    for (const [what, l] of Object.entries(logs)) {
      const at = `${JSON.stringify(over)} ${what}`;
      const classed = await run(g1World({ triggers: BY_DESIGN(over), logs: l }));
      const plain = await run(g1World({ triggers: { 'hook:g1': { ...G1_PLAIN['hook:g1'], ...over } }, logs: l }));
      assert.match(lineOf(classed, 'hook:g1'), /^UNKNOWN liveness-hook:g1: /, at);
      assert.equal(lineOf(classed, 'hook:g1'), lineOf(plain, 'hook:g1'), at);
      assert.equal(classed.ok, false, at);
    }
  }
});

test('idle-by-design: a settings.json that cannot be read never reads as an unwired hook', async () => {
  const r = await run(g1World({ settings: '{not json', triggers: BY_DESIGN() }));
  assert.doesNotMatch(lineOf(r, 'hook:g1'), /^BROKEN|not wired/);
});

test('idle-by-design: with a settings.json that cannot be read a hook reads as it does without the class', async () => {
  const cases = {
    'not used': {},
    used: { logs: { runs: [run1('g1', 'a', hours(2))] } },
    'guard deny': { logs: { guards: [DENY_ROW] } },
    'hook failure': { transcripts: { [S]: FAILED('fa', OWN, hours(3)) } },
  };
  for (const [what, o] of Object.entries(cases)) {
    const classed = await run(g1World({ settings: '{not json', triggers: BY_DESIGN(), ...o }));
    const plain = await run(g1World({ settings: '{not json', triggers: G1_PLAIN, ...o }));
    assert.match(lineOf(classed, 'hook:g1'), /^UNKNOWN liveness-hook:g1: settings\.json: /, what);
    assert.equal(lineOf(classed, 'hook:g1'), lineOf(plain, 'hook:g1'), what);
    assert.equal(classed.ok, false, what);
  }
});

// Inputs with no decline or skip text, no young unanswered call, no skill-file read and no second profile: their state
// and text stay exactly as they are.
test('unchanged states: every state reads as before for inputs without the new evidence', async () => {
  const G1 = 'hook:g1';
  const g1 = (o = {}) => g1World({ triggers: G1_PLAIN, ...o });
  const on = dateOf(hours(2));
  const ran = { runs: [run1('g1', 't1', hours(2))] };
  const call = { [S]: bash('t1', hours(2)) };
  const answered = (text) => ({ [S]: [use('t1', 'Bash', { command: 'ls' }, hours(2)), res('t1', text, hours(2), { error: true })] });
  const failed = answered('PreToolUse:Bash hook error: [command hook 2]: failed; blocking because onFailure is "block"');
  const skill = (o) => world({ comps: ['skill:tdd'], triggers: { 'skill:tdd': { trigger: 'none', evidence: 'scan:skill', maxAgeDays: 7 } }, ...o });
  const exceptions = [{ component: G1, owner: 'The owner wrote "not now"', expires: dateOf(-days(2)) }];
  const missed = `DORMANT liveness-hook:g1: trigger t1 at ${on} has no run (owner: none)`;
  const ok = `OK liveness-hook:g1: live (last ${on})`;
  const cases = [
    ['a trigger with its run', g1({ logs: ran, transcripts: call }), G1, ok],
    ['a recent run and no trigger', g1({ logs: ran }), G1, ok],
    ['a user rejection no hook saw', g1({ logs: { runs: [run1('g1', 'x', hours(2))] }, transcripts: answered("The user doesn't want to proceed with this tool use. The tool use was rejected") }), G1, ok],
    ['a missed trigger', g1({ logs: { runs: [run1('g2', 't1', hours(2))] }, transcripts: call }), G1, missed],
    ['an old unanswered call', g1({ transcripts: { [S]: [use('t1', 'Bash', { command: 'ls' }, hours(2))] } }), G1, missed],
    ['an errored call', g1({ transcripts: answered('Exit code 1') }), G1, missed],
    ['no trigger and no run', g1(), G1, 'DORMANT liveness-hook:g1: trigger not yet met and no run in the last 7 days (last: none) (owner: none)'],
    ['a run older than the window', g1({ logs: { runs: [run1('g1', 'a', days(9))] } }), G1, 'DORMANT liveness-hook:g1: trigger not yet met and no run in the last 7 days (last: none) (owner: none)'],
    ['a hook failure', g1({ logs: ran, transcripts: failed }), G1, `BROKEN liveness-hook:g1: "[command hook 2]: failed" on ${on} (owner: none)`],
    ['a guard-budget deny', g1({ logs: { ...ran, guards: [DENY_ROW] } }), G1, `BROKEN liveness-hook:g1: guard-budget deny: "slow" on ${dateOf(hours(1))} (owner: none)`],
    ['an unwired hook', g1({ pre: [], logs: ran }), G1, 'BROKEN liveness-hook:g1: not wired in settings.json (owner: none)'],
    ['a verdict that could not be checked', tripwireWorld([verdict('could-not-check', 'transcript missing')]), TRIPWIRE_HOOK, `BROKEN liveness-hook:judge-tripwire: "could-not-check: transcript missing" on ${dateOf(hours(3))} (owner: none)`],
    ['no map entry', world({ comps: ['tool:x'] }), 'tool:x', 'UNKNOWN liveness-tool:x: no entry in the trigger map (checks/liveness-triggers.json) (owner: none)'],
    ['an incomplete entry', g1({ triggers: { [G1]: { trigger: 'none' } } }), G1, 'UNKNOWN liveness-hook:g1: the trigger map entry is incomplete (trigger, evidence, maxAgeDays) (owner: none)'],
    ['a torn run log', g1({ logs: { runs: ['{torn'] } }), G1, 'UNKNOWN liveness-hook:g1: runs.jsonl line 1 is malformed (not a JSON object with a valid time) (owner: none)'],
    ['an unreadable settings.json', g1({ settings: '{not json' }), G1, /^UNKNOWN liveness-hook:g1: settings\.json: /],
    ['an owner exception', g1({ exceptions }), G1, `EXCEPTION liveness-hook:g1: until ${dateOf(-days(2))}, "not now" (owner: none)`],
    ['a request nobody made', dualWorld(), 'skill:judgment-day', 'IDLE liveness-skill:judgment-day: not requested in the last 7 days (last run: none)'],
    ['a request with its run', dualWorld({ transcripts: { [S]: [ask(S, hours(3), 'p1'), ...skillCall('k1', hours(2))] } }), 'skill:judgment-day', `OK liveness-skill:judgment-day: live (last ${on})`],
    ['a request without a run', dualWorld({ transcripts: { [S]: [ask(S, hours(2), 'p1')] } }), 'skill:judgment-day', `DORMANT liveness-skill:judgment-day: request p1 at ${on} has no run (owner: none)`],
    ['idle by design', g1World({ triggers: BY_DESIGN() }), G1, 'IDLE-BY-DESIGN liveness-hook:g1: runs only on demand'],
    ['a trigger older than the log', g1({ logs: { runs: LOG }, transcripts: { [S]: bash('t1', hours(30)) } }), G1, `STALE-TRIGGER liveness-hook:g1: trigger older than the log window (t1 at ${dateOf(hours(30))}, the log starts ${dateOf(hours(5))})`],
    ['a called skill', skill({ transcripts: { [S]: [use('k1', 'Skill', { skill: 'tdd' }, hours(2)), res('k1', 'ok', hours(2))] } }), 'skill:tdd', `OK liveness-skill:tdd: live (last ${on})`],
    ['an unused skill', skill(), 'skill:tdd', 'DORMANT liveness-skill:tdd: trigger not yet met and no run in the last 7 days (last: none) (owner: none)'],
    ['a ledger close with its evidence', judgeWorld([CLOSE('x', hours(5))], judgeRun('r1', hours(2))), 'tool:judge', `OK liveness-tool:judge: live (last ${on})`],
  ];
  for (const [what, w, id, expected] of cases) {
    const r = await run(w);
    if (expected instanceof RegExp) assert.match(lineOf(r, id), expected, what); else assert.equal(lineOf(r, id), expected, what);
    assert.doesNotMatch(r.summary, /profiles read/, what);
  }
});

// A call with no result may still be waiting for its hooks.
const asked = (id, ago) => ({ [S]: [use(id, 'Bash', { command: 'ls' }, ago)] });
const OTHER = run1('g1', 'other', hours(1));

test('an unanswered call with no run line is no trigger while it is younger than 600 s', async () => {
  for (const age of [30e3, 599e3]) {
    const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [OTHER] }, transcripts: asked('t1', age) }));
    assert.equal(lineOf(r, 'hook:g1'), `OK liveness-hook:g1: live (last ${dateOf(hours(1))})`, `${age}`);
    assert.doesNotMatch(r.summary, /reached no hook/);
  }
  for (const age of [600e3, 660e3]) {
    const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [OTHER] }, transcripts: asked('t1', age) }));
    assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /, `${age}`);
  }
});

test('a young unanswered call that another guard logged stays a trigger', async () => {
  const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [OTHER, run1('g2', 't1', 20e3)] }, transcripts: asked('t1', 30e3) }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
});

// Skill use by reading the skill's own file.
const readSkill = (id, name, ago) => [use(id, 'Read', { file_path: `D:/K/skills/${name}/SKILL.md` }, ago), res(id, 'text', ago - 1000)];
const calledTdd = (id, ago) => [use(id, 'Skill', { skill: 'tdd' }, ago), res(id, 'ok', ago - 1000)];
const tddWorld = (lines) => world({ comps: ['skill:tdd'], triggers: { 'skill:tdd': { trigger: 'none', evidence: 'scan:skill', maxAgeDays: 7 } }, transcripts: { [S]: lines } });

const UNUSED = 'trigger not yet met and no run in the last 7 days (last: none) (owner: none)';

test('a skill that was only read is not live: the newest read is noted after its state', async () => {
  const r = await run(tddWorld([...readSkill('r1', 'tdd', days(2)), ...readSkill('r2', 'tdd', hours(2))]));
  assert.equal(lineOf(r, 'skill:tdd'), `DORMANT liveness-skill:tdd: ${UNUSED} (read ${dateOf(hours(2))})`);
  assert.equal(r.ok, false);
  assert.equal(r.counts.live, 0);
  assert.equal(r.counts.dormant, 1);
});

test('a called skill is dated by its call and notes a read apart', async () => {
  const r = await run(tddWorld([...calledTdd('k1', days(3)), ...readSkill('r1', 'tdd', hours(2))]));
  assert.equal(lineOf(r, 'skill:tdd'), `OK liveness-skill:tdd: live (last ${dateOf(days(3))}) (read ${dateOf(hours(2))})`);
});

test('a read does not cover a request', async () => {
  const r = await run(dualWorld({ transcripts: { [S]: [ask(S, hours(3), 'p1'), ...readSkill('r1', 'judgment-day', hours(2))] } }));
  assert.equal(lineOf(r, 'skill:judgment-day'), `DORMANT liveness-skill:judgment-day: request p1 at ${dateOf(hours(3))} has no run (owner: none) (read ${dateOf(hours(2))})`);
});

test('a read changes no state: the line without it only gains the note, and the counts stay', async () => {
  const entry = { trigger: 'none', evidence: 'scan:skill', maxAgeDays: 7 };
  const tdd = (over, o = {}) => (lines) => world({ comps: ['skill:tdd'], triggers: { 'skill:tdd': { ...entry, ...over } }, transcripts: { [S]: lines }, ...o });
  const cases = {
    'not requested': [(lines) => dualWorld({ transcripts: { [S]: lines } }), 'judgment-day', 'IDLE'],
    'idle by design': [tdd({ class: 'idle-by-design', reason: 'runs only on demand' }), 'tdd', 'IDLE-BY-DESIGN'],
    'a cut date later than the read': [tdd({ evidenceSince: iso(hours(1)) }), 'tdd', 'DORMANT'],
    'an owner exception': [tdd({}, { exceptions: [{ component: 'skill:tdd', owner: 'The owner wrote "not now"', expires: dateOf(-days(2)) }] }), 'tdd', 'EXCEPTION'],
  };
  for (const [what, [make, name, expected]] of Object.entries(cases)) {
    const plain = await run(make([]));
    const r = await run(make(readSkill('r1', name, hours(2))));
    assert.equal(state(r, `skill:${name}`), expected, what);
    assert.equal(lineOf(r, `skill:${name}`), `${lineOf(plain, `skill:${name}`)} (read ${dateOf(hours(2))})`, what);
    assert.deepEqual(r.counts, plain.counts, what);
  }
});

test('a read in a transcript that edits a skill counts for nothing', async () => {
  const edit = [use('e1', 'Edit', { file_path: 'D:/K/skills/docs/SKILL.md' }, hours(1)), res('e1', 'ok', hours(1) - 1000)];
  const r = await run(tddWorld([...readSkill('r1', 'tdd', hours(2)), ...edit]));
  assert.equal(state(r, 'skill:tdd'), 'DORMANT');
  assert.equal(lineOf(r, 'skill:tdd'), `DORMANT liveness-skill:tdd: ${UNUSED}`);
});

// The worker profile beside the default one. Its settings have their own hook order: no non-Kaizen hook comes first.
const W = 'w1';
function addWorker(w, { pre = GUARDS, settings, logs = {}, transcripts = {}, store, modsData, exceptions, owners } = {}) {
  const dir = path.join(w.home, '.claude-worker');
  put(path.join(dir, 'settings.json'), settings ?? JSON.stringify({ hooks: { PreToolUse: pre.map(([name, matcher]) => ({ matcher, hooks: [{ type: 'command', command: KAIZEN_CMD(w.home, name) }] })) } }));
  for (const [file, rows] of Object.entries({ 'guards.jsonl': logs.guards, 'runs.jsonl': logs.runs, 'instructions.jsonl': logs.instructions })) if (rows) put(path.join(dir, 'kaizen', 'logs', file), jsonl(rows));
  for (const [session, lines] of Object.entries(transcripts)) put(path.join(dir, 'projects', 'p', `${session}.jsonl`), jsonl(lines));
  for (const [file, obj] of Object.entries(store || {})) put(path.join(dir, 'plugins', 'store', file), JSON.stringify(obj));
  for (const [file, obj] of Object.entries(modsData || {})) put(path.join(dir, 'mods-data', file), JSON.stringify(obj));
  if (exceptions) put(path.join(dir, 'kaizen', 'liveness-exceptions.json'), JSON.stringify(exceptions));
  if (owners) put(path.join(dir, 'kaizen', 'liveness-owners.json'), JSON.stringify(owners));
  return w;
}
const plainWorld = (o) => g1World({ triggers: G1_PLAIN, ...o });
const failedAs = (id, n, ago, session) => [use(id, 'Bash', { command: 'ls' }, ago, session), res(id, `PreToolUse:Bash hook error: [command hook ${n}]: failed; blocking because onFailure is "block"`, ago - 1000, { error: true, session })];

test('profiles: a worker call is covered by the worker run log, and the summary says two profiles were read', async () => {
  const r = await run(addWorker(plainWorld(), { logs: { runs: [run1('g1', 't1', hours(2), W)] }, transcripts: { [W]: bash('t1', hours(2), W) } }));
  assert.equal(lineOf(r, 'hook:g1'), `OK liveness-hook:g1: live (last ${dateOf(hours(2))})`);
  assert.match(r.summary, /^liveness: 1\/1 live, 0 dormant, 0 broken, 0 unknown, 2 profiles read \(\d+ ms\)$/);
});

test('profiles: a worker call with no run line in either log is DORMANT', async () => {
  const r = await run(addWorker(plainWorld({ logs: { runs: [run1('g1', 'other', hours(3))] } }), { transcripts: { [W]: bash('t1', hours(2), W) } }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
});

test('profiles: a guard-budget deny in the worker log is BROKEN', async () => {
  const r = await run(addWorker(plainWorld({ logs: { runs: [OTHER] } }), { logs: { guards: [DENY_ROW] } }));
  assert.match(lineOf(r, 'hook:g1'), /^BROKEN liveness-hook:g1: guard-budget deny: "slow"/);
});

test('profiles: a hook failure is numbered by the settings of the profile whose transcript produced it', async () => {
  const both = { runs: [run1('g1', 'f1', hours(2), W), run1('g2', 'f1', hours(2), W)] };
  const failing = async (number, inWorker) => {
    const transcripts = { [W]: failedAs('f1', number, hours(2), W) };
    const w = world(inWorker ? { logs: { runs: [OTHER] } } : { logs: both, transcripts });
    const r = await run(addWorker(w, inWorker ? { logs: both, transcripts } : {}));
    return ['hook:g1', 'hook:g2'].filter((id) => state(r, id) === 'BROKEN');
  };
  assert.deepEqual(await failing(1, true), ['hook:g1']);
  assert.deepEqual(await failing(2, true), ['hook:g2']);
  assert.deepEqual(await failing(2, false), ['hook:g1']);
});

test('profiles: the settings matcher of the producing profile decides which of its calls trigger a hook', async () => {
  const w = world({ logs: { runs: [run1('g1', 'other', hours(4)), run1('g2', 'other', hours(4))] } });
  const transcripts = { [W]: [use('w-read', 'Read', { file_path: 'a' }, hours(3), W), res('w-read', 'ok', hours(3), { session: W }), ...bash('w-bash', hours(2), W)] };
  const r = await run(addWorker(w, { pre: [['g1', 'Read']], transcripts }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger w-read /);
  assert.equal(state(r, 'hook:g2'), 'OK', 'a hook the worker profile does not wire has no trigger there');
});

test('profiles: each one has its own log start for a trigger older than the log', async () => {
  const worker = { logs: { runs: [run1('g2', 'b', hours(5), W)] }, transcripts: { [W]: bash('t1', hours(30), W) } };
  const lapsedLog = { runs: [run1('g2', 'old', days(5))] };
  const stale = await run(addWorker(g1World({ triggers: lapsed, logs: lapsedLog }), worker));
  assert.equal(lineOf(stale, 'hook:g1'), `STALE-TRIGGER liveness-hook:g1: trigger older than the log window (t1 at ${dateOf(hours(30))}, the log starts ${dateOf(hours(5))})`);
  const missed = await run(addWorker(g1World({ triggers: lapsed, logs: lapsedLog, transcripts: { [S]: bash('t2', hours(30)) } }), worker));
  assert.match(lineOf(missed, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t2 /);
});

test('profiles: run logs, instruction lines, heartbeats and mod data of the worker profile are evidence', async () => {
  const map = {
    'hook:instructions-log': { trigger: 'none', evidence: 'instructions', maxAgeDays: 7 },
    'mod:item-tasks': { trigger: 'none', evidence: 'mod-heartbeat', maxAgeDays: 7 },
    'mod:edit-collision': { trigger: 'none', evidence: 'mod-data', maxAgeDays: 7 },
    'hook:g1': { trigger: 'none', evidence: 'runs', maxAgeDays: 7 },
  };
  const w = addWorker(world({ comps: Object.keys(map), triggers: map }), {
    logs: { runs: [run1('g1', 'a', hours(2), W)], instructions: [{ time: iso(hours(2)), session: W }] },
    store: { 'item-tasks_1.json': { [`heartbeat:${W}`]: { time: iso(hours(2)) } } },
    modsData: { 'edit-collision/w.json': { id: W, updatedAt: NOW - hours(2) } },
  });
  const r = await run(w);
  for (const id of Object.keys(map)) assert.equal(state(r, id), 'OK', `${id}: ${lineOf(r, id)}`);
});

test('profiles: an unreadable source of the worker profile is UNKNOWN', async () => {
  const ran = () => plainWorld({ logs: { runs: [OTHER] } });
  const torn = await run(addWorker(ran(), { logs: { runs: ['{torn'] } }));
  assert.match(lineOf(torn, 'hook:g1'), /^UNKNOWN liveness-hook:g1: .*runs\.jsonl line 1 is malformed/);
  const call = { settings: '{not json', transcripts: { [W]: bash('t1', hours(2), W) } };
  for (const triggers of [G1_PLAIN, BY_DESIGN()]) {
    const r = await run(addWorker(g1World({ triggers, logs: { runs: [OTHER] } }), call));
    assert.match(lineOf(r, 'hook:g1'), /^UNKNOWN liveness-hook:g1: .*settings\.json: /, JSON.stringify(triggers));
  }
  const scanned = addWorker(world({ comps: ['check:liveness-scan'], triggers: { 'check:liveness-scan': { trigger: 'none', evidence: 'self', maxAgeDays: 7 } } }), {});
  put(path.join(scanned.home, '.claude-worker', 'projects'), 'not a folder');
  assert.match(lineOf(await run(scanned), 'check:liveness-scan'), /^UNKNOWN liveness-check:liveness-scan: .*transcript scan failed/);
});

test('profiles: a transcript present in both counts once, so one run covers it', async () => {
  const copy = bash('t1', hours(2), W);
  const r = await run(addWorker(plainWorld({ logs: { runs: [run1('g1', 't1', hours(2), W)] }, transcripts: { [W]: copy } }), { transcripts: { [W]: copy } }));
  assert.equal(state(r, 'hook:g1'), 'OK');
});

test('profiles: one folder given twice is one home', async () => {
  const w = plainWorld({ logs: { runs: [OTHER] } });
  fs.symlinkSync(path.join(w.home, '.claude'), path.join(w.home, '.claude-worker'), 'junction');
  const r = await run(w);
  assert.equal(state(r, 'hook:g1'), 'OK');
  assert.doesNotMatch(r.summary, /profiles read/);
});

test('profiles: which hooks exist and are wired, exceptions and owners come from the default profile only', async () => {
  const exceptions = [{ component: 'hook:g1', owner: 'The owner wrote "not now"', expires: dateOf(-days(2)) }];
  const w = addWorker(plainWorld({ transcripts: { [S]: bash('t1', hours(2)) } }), { pre: [...GUARDS, ['g9', 'Bash']], exceptions, owners: { 'hook:g1': 'T-9' } });
  const r = await run(w);
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 .*\(owner: none\)$/);
  assert.equal(lineOf(r, 'hook:g9'), undefined);
});

test('profiles: a worker folder with logs and no transcripts is read, and the check still sees transcripts', async () => {
  const r = await run(addWorker(plainWorld(), { logs: { runs: [run1('g1', 'a', hours(2), W)] } }));
  assert.equal(state(r, 'hook:g1'), 'OK');
  assert.match(r.summary, /2 profiles read/);
  assert.doesNotMatch(r.summary, /no transcripts yet/);
});

test('profiles: a call id another session also has does not hide the call that never ran a hook', async () => {
  const w = plainWorld({ logs: { runs: [run1('g1', 't1', hours(2))] }, transcripts: { [S]: bash('t1', hours(2)) } });
  const r = await run(addWorker(w, { logs: { runs: [run1('g1', 'other', hours(3), W)] }, transcripts: { [W]: bash('t1', hours(2), W) } }));
  assert.match(lineOf(r, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger t1 /);
});

test('profiles: a copied prompt without an id is one request, so the used skill stays live', async () => {
  const { uuid, ...prompt } = ask(S, hours(3), 'p1');
  const lines = [prompt, ...skillCall('k1', hours(2))];
  const r = await run(addWorker(dualWorld({ transcripts: { [S]: lines } }), { transcripts: { [S]: lines } }));
  assert.equal(lineOf(r, 'skill:judgment-day'), `OK liveness-skill:judgment-day: live (last ${dateOf(hours(2))})`);
});

// A transcript present in both profiles does not say which settings ran its hooks: both are applied, the stricter wins.
const inBoth = (lines, { world: base = {}, worker = {} } = {}) => addWorker(plainWorld({ transcripts: { [W]: lines }, ...base }), { transcripts: { [W]: lines }, ...worker });
const bothRan = { runs: [run1('g1', 'f1', hours(2), W), run1('g2', 'f1', hours(2), W)] };
const brokenAs = (id, n) => `BROKEN liveness-${id}: "[command hook ${n}]: failed" on ${dateOf(hours(2))}, profile ambiguous (owner: none)`;

test('profiles: a failure in a transcript of both profiles breaks every hook either numbering names', async () => {
  // Default: the non-Kaizen hook is 1, g1 is 2, g2 is 3. Worker: g1 is 1, g2 is 2.
  const failing = (n) => run(inBoth(failedAs('f1', n, hours(2), W), { world: { comps: ['hook:g1', 'hook:g2'], triggers: MAP(), logs: bothRan } }));
  const first = await failing(1);
  assert.equal(lineOf(first, 'hook:g1'), brokenAs('hook:g1', 1));
  assert.equal(state(first, 'hook:g2'), 'OK');
  assert.equal(first.ok, false);
  const second = await failing(2);
  assert.equal(lineOf(second, 'hook:g1'), brokenAs('hook:g1', 2));
  assert.equal(lineOf(second, 'hook:g2'), brokenAs('hook:g2', 2));
  const third = await failing(3);
  assert.equal(lineOf(third, 'hook:g2'), brokenAs('hook:g2', 3), 'beyond the worker hooks, named by the default ones');
  assert.match(lineOf(third, 'hook:g1'), /^UNKNOWN liveness-hook:g1: .*\[command hook 3\]" is beyond the 2 PreToolUse hooks/);
});

test('profiles: a failure in a transcript of one profile is not marked ambiguous', async () => {
  const r = await run(addWorker(world({ logs: bothRan }), { transcripts: { [W]: failedAs('f1', 1, hours(2), W) } }));
  assert.equal(lineOf(r, 'hook:g1'), `BROKEN liveness-hook:g1: "[command hook 1]: failed" on ${dateOf(hours(2))} (owner: none)`);
});

test('profiles: a call in a transcript of both profiles is a trigger when either matcher gives it', async () => {
  const log = { runs: [run1('g1', 'other', hours(3))] };
  for (const [main, worker] of [['Read', 'Bash'], ['Bash', 'Read']]) {
    const w = inBoth(bash('t1', hours(2), W), { world: { pre: [['g1', main]], logs: log }, worker: { pre: [['g1', worker]] } });
    assert.equal(lineOf(await run(w), 'hook:g1'), `DORMANT liveness-hook:g1: trigger t1 at ${dateOf(hours(2))} has no run, profile ambiguous (owner: none)`, `default ${main}, worker ${worker}`);
  }
  const unread = inBoth(bash('t1', hours(2), W), { world: { logs: { runs: [run1('g1', 't1', hours(2), W)] } }, worker: { settings: '{not json' } });
  assert.match(lineOf(await run(unread), 'hook:g1'), /^UNKNOWN liveness-hook:g1: \.claude-worker settings\.json: /);
  const old = inBoth(bash('t1', hours(30), W), { world: { triggers: lapsed, logs: { runs: LOG } }, worker: { logs: { runs: LOG } } });
  assert.equal(lineOf(await run(old), 'hook:g1'), `STALE-TRIGGER liveness-hook:g1: trigger older than the log window (t1 at ${dateOf(hours(30))}, the log starts ${dateOf(hours(5))}), profile ambiguous`);
});

test('profiles: an error about an unreadable log of the worker profile names that profile', async () => {
  const unknownAs = async (w, id, message) => assert.match(lineOf(await run(w), id), new RegExp(`^UNKNOWN liveness-${id}: \\.claude-worker: ${message}`));
  const ran = () => plainWorld({ logs: { runs: [OTHER] } });
  await unknownAs(addWorker(ran(), { logs: { guards: ['{torn'] } }), 'hook:g1', 'guards\\.jsonl line 1 is malformed');
  const closed = addWorker(ran(), {});
  fs.mkdirSync(path.join(closed.home, '.claude-worker', 'kaizen', 'logs', 'guards.jsonl'), { recursive: true });
  await unknownAs(closed, 'hook:g1', 'guards\\.jsonl: ');
  const map = {
    'hook:instructions-log': { trigger: 'none', evidence: 'instructions', maxAgeDays: 7 },
    'mod:item-tasks': { trigger: 'none', evidence: 'mod-heartbeat', maxAgeDays: 7 },
    'mod:edit-collision': { trigger: 'none', evidence: 'mod-data', maxAgeDays: 7 },
  };
  const w = addWorker(world({ comps: Object.keys(map), triggers: map }), { logs: { instructions: ['{torn'] }, store: { 'item-tasks_1.json': { [`heartbeat:${W}`]: { time: 'never' } } } });
  put(path.join(w.home, '.claude-worker', 'mods-data', 'edit-collision', 'w.json'), '{torn');
  await unknownAs(w, 'hook:instructions-log', 'instructions\\.jsonl line 1 is malformed');
  await unknownAs(w, 'mod:item-tasks', 'item-tasks_1\\.json: ');
  await unknownAs(w, 'mod:edit-collision', 'w\\.json: ');
});

test('profiles: a trigger of a session in both is never OK where one profile alone reads DORMANT or STALE-TRIGGER', async () => {
  const other = (component, ago) => run1(component, 'other', ago);
  const both = (mainRuns, workerRuns, over = {}) => inBoth(bash('t1', hours(30), W), { world: { triggers: { 'hook:g1': { ...lapsed['hook:g1'], ...over } }, logs: { runs: mainRuns } }, worker: { logs: { runs: workerRuns } } });
  const recent = [other('g1', hours(5))]; // a log that starts after the call and holds a recent run
  const long = [other('g2', hours(48)), other('g1', hours(3))]; // a log that reaches back past the call
  const stale = [other('g2', hours(5))]; // a log that starts after the call and holds no run of g1
  const dormant = `DORMANT liveness-hook:g1: trigger t1 at ${dateOf(hours(30))} has no run, profile ambiguous (owner: none)`;
  const staleLine = `STALE-TRIGGER liveness-hook:g1: trigger older than the log window (t1 at ${dateOf(hours(30))}, the log starts ${dateOf(hours(5))}), profile ambiguous`;
  for (const over of [{}, { trigger: 'tool_use:Bash' }]) {
    const lineFor = async (main, worker) => lineOf(await run(both(main, worker, over)), 'hook:g1');
    assert.equal(await lineFor(recent, long), dormant, 'the worker log can judge it');
    assert.equal(await lineFor(long, recent), dormant, 'the default log can judge it');
    assert.equal(await lineFor(recent, undefined), dormant, 'a profile without a run log judges every trigger');
    assert.equal(await lineFor(recent, stale), staleLine, 'no recent run in the worker log');
    assert.equal(await lineFor(stale, recent), staleLine, 'no recent run in the default log');
    assert.match(await lineFor(recent, recent), /^OK liveness-hook:g1: live/, 'both logs drop it');
  }
});

test('profiles: copies of a call that disagree on its outcome keep the one that leaves it a trigger, in either order', async () => {
  const answer = (text, error, ago) => [use('t1', 'Bash', { command: 'ls' }, ago, W), res('t1', text, ago - 1000, { error, session: W })];
  const variants = {
    skipped: ['[Tool call skipped: your task was stopped before this call ran. Run it only if a later message tells you to continue.]', hours(2)],
    declined: ["The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.", hours(2)],
    invalid: ['<tool_use_error>not run</tool_use_error>', hours(2)],
    young: [null, 30e3],
  };
  const lines = {};
  const expected = {};
  const judge = async (main, worker) => {
    const w = addWorker(plainWorld({ transcripts: { [W]: main }, logs: { runs: [run1('g1', 'other', hours(3))] } }), { transcripts: { [W]: worker } });
    const r = await run(w);
    return `${lineOf(r, 'hook:g1')}${/reached no hook/.test(r.summary) ? ' + counted as reaching no hook' : ''}`;
  };
  for (const [what, [text, ago]] of Object.entries(variants)) {
    const ran = answer('ok', false, ago);
    const not = text === null ? ran.slice(0, 1) : answer(text, true, ago);
    const dormant = `DORMANT liveness-hook:g1: trigger t1 at ${dateOf(ago)} has no run, profile ambiguous (owner: none)`;
    lines[`${what}, then ran`] = await judge(not, ran);
    lines[`ran, then ${what}`] = await judge(ran, not);
    expected[`${what}, then ran`] = expected[`ran, then ${what}`] = dormant;
  }
  const open = answer('ok', false, hours(2)).slice(0, 1); // unanswered and old: still a trigger
  const skip = answer(variants.skipped[0], true, hours(2));
  lines['skipped, then unanswered'] = await judge(skip, open);
  expected['skipped, then unanswered'] = `DORMANT liveness-hook:g1: trigger t1 at ${dateOf(hours(2))} has no run, profile ambiguous (owner: none)`;
  assert.deepEqual(lines, expected);
  assert.match(await judge(skip, skip), /^OK liveness-hook:g1: live \(last \S+\) \+ counted as reaching no hook$/, 'copies that agree stay as they are');
});

const shipped = () => JSON.parse(fs.readFileSync(path.join(HERE, 'liveness-triggers.json'), 'utf8'));

// A copy of a session inside one profile is the same call: one trigger to cover and one failure to report.
test('a call copied into a second transcript of one profile counts one trigger and one failure', async () => {
  const lines = bash('dup', hours(2), 'sa');
  const covered = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [run1('g1', 'dup', hours(2), 'sa')] }, transcripts: { sa: lines, 'sa-copy': lines } }));
  assert.equal(lineOf(covered, 'hook:g1'), `OK liveness-hook:g1: live (last ${dateOf(hours(2))})`);
  const failed = FAILED('fa', OWN, hours(3));
  const broken = await run(g1World({ triggers: G1_PLAIN, transcripts: { [S]: failed, 's1-copy': failed } }));
  assert.equal(lineOf(broken, 'hook:g1'), `BROKEN liveness-hook:g1: "[command hook 2]: failed" on ${dateOf(hours(3))} (owner: none)`);
});

// A session with no line from any Kaizen hook ran without them (another engine, a scratch profile): it owes no run.
const HOOKED = [run1('g2', 'start', hours(5))]; // the run log reaches back 5 hours, and session s1 has Kaizen lines
const HOOKLESS_NOTE = /, 1 sessions ran no Kaizen hook \(\d+ ms\)$/;
const probe = bash('p1', hours(2), 'probe');

test('a session with no line from any Kaizen hook gives no triggers and is counted in the summary', async () => {
  const logs = { runs: [...HOOKED, run1('g1', 't1', hours(3))] };
  const r = await run(g1World({ triggers: G1_PLAIN, logs, transcripts: { [S]: bash('t1', hours(3)), probe } }));
  assert.equal(lineOf(r, 'hook:g1'), `OK liveness-hook:g1: live (last ${dateOf(hours(3))})`);
  assert.match(r.summary, HOOKLESS_NOTE);
  assert.equal(r.ok, true);
});

test('a hookless session owes nothing to a request or a session trigger either', async () => {
  const asked = await run(dualWorld({ logs: { runs: HOOKED }, transcripts: { probe: [ask('probe', hours(2), 'q1')] } }));
  assert.equal(state(asked, 'skill:judgment-day'), 'IDLE');
  assert.match(asked.summary, HOOKLESS_NOTE);
  const triggers = { 'mod:item-tasks': { trigger: 'session', evidence: 'mod-heartbeat', maxAgeDays: 7 } };
  const mod = await run(world({ comps: ['mod:item-tasks'], triggers, logs: { runs: HOOKED }, transcripts: { probe: [prompt('probe', hours(2), 'p1')] }, store: { 'item-tasks_x.json': beat(S, hours(2)) } }));
  assert.equal(state(mod, 'mod:item-tasks'), 'OK');
  assert.match(mod.summary, HOOKLESS_NOTE);
});

test('a session with a line from any Kaizen hook, in any of its logs, still owes every run', async () => {
  const row = { time: iso(hours(2)), session: 'probe' };
  const cases = {
    'another hook run': { runs: [...HOOKED, run1('g2', 'p1', hours(2), 'probe')] },
    'a run older than the window': { runs: [run1('g2', 'first', days(10), 'other'), run1('g2', 'old', days(9), 'probe'), ...HOOKED] },
    'a guard line': { runs: HOOKED, guards: [{ ...row, guard: 'g2', rule: 'guard-slow', verdict: 'info' }] },
    'an instructions line': { runs: HOOKED, instructions: [{ ...row, file: 'f' }] },
    'a tripwire line': { runs: HOOKED, tripwire: [{ ...row, agent: 'a1', verdict: 'clean', reason: 'ok' }] },
  };
  for (const [what, logs] of Object.entries(cases)) {
    const r = await run(g1World({ triggers: G1_PLAIN, logs, transcripts: { probe } }));
    assert.equal(lineOf(r, 'hook:g1'), `DORMANT liveness-hook:g1: trigger p1 at ${dateOf(hours(2))} has no run (owner: none)`, what);
    assert.doesNotMatch(r.summary, /ran no Kaizen hook/, what);
  }
});

test('a session is not left out when its lines could have rotated away or a hook log cannot be read', async () => {
  const older = await run(g1World({ triggers: G1_PLAIN, logs: { runs: HOOKED }, transcripts: { probe: bash('p1', hours(30), 'probe') } }));
  assert.equal(state(older, 'hook:g1'), 'STALE-TRIGGER');
  assert.doesNotMatch(older.summary, /ran no Kaizen hook/);
  const torn = await run(g1World({ triggers: G1_PLAIN, logs: { runs: HOOKED, instructions: ['{torn'] }, transcripts: { probe } }));
  assert.equal(state(torn, 'hook:g1'), 'DORMANT');
  assert.doesNotMatch(torn.summary, /ran no Kaizen hook/);
});

test('profiles: a session is hookless by the logs of both profiles and the log start of its own', async () => {
  const workerRuns = { runs: [run1('g2', 'w0', hours(5), W)] };
  const gone = await run(addWorker(plainWorld({ logs: { runs: HOOKED } }), { logs: workerRuns, transcripts: { probe } }));
  assert.equal(state(gone, 'hook:g1'), 'DORMANT', 'no trigger is left, so it is judged by its own last run');
  assert.doesNotMatch(lineOf(gone, 'hook:g1'), /trigger p1/);
  assert.match(gone.summary, /, 1 sessions ran no Kaizen hook, 2 profiles read \(\d+ ms\)$/);
  const elsewhere = await run(addWorker(plainWorld({ logs: { runs: [...HOOKED, run1('g2', 'p1', hours(2), 'probe')] } }), { logs: workerRuns, transcripts: { probe } }));
  assert.match(lineOf(elsewhere, 'hook:g1'), /^DORMANT liveness-hook:g1: trigger p1 /, 'a line in the other profile counts');
});

test('a failure in a session with no Kaizen line still counts', async () => {
  const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: HOOKED }, transcripts: { probe: failedAs('f1', OWN, hours(2), 'probe') } }));
  assert.equal(lineOf(r, 'hook:g1'), `BROKEN liveness-hook:g1: "[command hook 2]: failed" on ${dateOf(hours(2))} (owner: none)`);
  assert.match(r.summary, HOOKLESS_NOTE);
});

// Any session can run the turns command with no hook at all, so its line says nothing about the hooks.
test('a line of the turns command does not make a session one that ran with the hooks', async () => {
  const short = run1('turns', null, hours(2), 'probe'); // scalar fields only: read by the quick pattern
  const written = { ...short, command: 'claim', result: 'failed', entries: [], sessions: 0 }; // as the command writes it: parsed
  for (const [path_, turns] of [['quick', short], ['parsed', written]]) {
    const r = await run(g1World({ triggers: G1_PLAIN, logs: { runs: [...HOOKED, run1('g1', 't1', hours(3)), turns] }, transcripts: { [S]: bash('t1', hours(3)), probe } }));
    assert.equal(lineOf(r, 'hook:g1'), `OK liveness-hook:g1: live (last ${dateOf(hours(3))})`, path_);
    assert.match(r.summary, HOOKLESS_NOTE, path_);
    // It still counts as a run of its own component.
    const own = await run(world({ comps: ['tool:turns'], triggers: { 'tool:turns': { trigger: 'session', evidence: 'runs', maxAgeDays: 7 } }, logs: { runs: [turns] }, transcripts: { probe: [prompt('probe', hours(2), 'p1')] } }));
    assert.equal(state(own, 'tool:turns'), 'OK', path_);
  }
});

// memcheck-release is a PostToolUse hook: no PreToolUse matcher says which calls it answers, so only its runs show it is live.
test('the shipped memcheck-release entry is judged by its runs', async () => {
  const id = 'hook:memcheck-release';
  const settings = JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: KAIZEN_CMD('/h', 'memcheck-release') }] }] } });
  const release = (logs) => run(world({ comps: [id], settings, triggers: { [id]: shipped()[id] }, logs, transcripts: { [S]: bash('t1', hours(2)) } }));
  assert.equal(lineOf(await release({ runs: [run1('memcheck-release', 't1', hours(2))] }), id), `OK liveness-${id}: live (last ${dateOf(hours(2))})`);
  assert.equal(state(await release({ runs: [run1('memcheck-release', 'old', days(9))] }), id), 'DORMANT');
});

// Weeks pass between two evaluations of a skill, so the tool that runs one is needed only then.
test('the shipped skill-eval entry is idle by design until the tool runs', async () => {
  const id = 'tool:skill-eval';
  const evaluation = (transcripts) => run(world({ comps: [id], triggers: { [id]: shipped()[id] }, transcripts }));
  const unused = await evaluation({ [S]: bash('t1', days(20)) });
  assert.equal(lineOf(unused, id), `IDLE-BY-DESIGN liveness-${id}: ${shipped()[id].reason}`);
  assert.equal(unused.ok, true);
  const used = [use('t2', 'Bash', { command: 'node tools/skill-eval/skill-eval.mjs cost demo' }, hours(2)), res('t2', 'ok', hours(2) - 1000)];
  assert.equal(state(await evaluation({ [S]: used }), id), 'OK');
});

const EARLIER_ON_DEMAND = ['agent:qa-runner', 'skill:backend-check', 'skill:chained-pr', 'skill:coordinador', 'skill:decision-challenge', 'skill:frontend-check', 'skill:judgment-day', 'tool:brain-impact', 'tool:factory-report', 'tool:judge', 'tool:memory-fallback', 'tool:skill-eval'];
// Their occasion is rare (a hub mode that is ordered, a view of hub panes, a Codex account to look at, a skill from
// outside), so a week without one says nothing about whether they work.
const RARE_OCCASION = ['skill:hub-orquestador', 'skill:hub-paralelo', 'tool:codex-account', 'tool:hub-viewer', 'tool:skill-scan'];
const ON_DEMAND = [...EARLIER_ON_DEMAND, ...RARE_OCCASION].sort();
test('the shipped map marks exactly the on-demand components idle by design, each with a one-line reason', () => {
  const classed = Object.entries(shipped()).filter(([, s]) => s.class !== undefined);
  assert.deepEqual(classed.map(([id]) => id).sort(), ON_DEMAND);
  for (const [id, s] of classed) {
    assert.equal(s.class, 'idle-by-design', id);
    assert.match(s.reason ?? '', /^needed only [^\r\n]+$/, id);
  }
});

// The check reads failures of hooks and of tripwire evidence only, so the texts say that a failure of any other classed
// part is not seen. An entry whose failures are read is named here, and then those texts need it too.
const CLASSED_WITH_FAILURE_SOURCE = [];
test('the shipped map classes idle by design only parts with no failure source, or the test names them', () => {
  const read = Object.entries(shipped()).filter(([id, s]) => s.class !== undefined && (id.startsWith('hook:') || s.evidence === 'tripwire'));
  assert.deepEqual(read.map(([id]) => id).sort(), CLASSED_WITH_FAILURE_SOURCE);
});

// A session writes its heartbeat when it starts and can be prompted days later, so the window can leave the prompt inside
// and the heartbeat of the same session just outside.
const BEAT_COMPS = ['mod:item-tasks'];
const BEAT_MAP = { 'mod:item-tasks': { trigger: 'session', evidence: 'mod-heartbeat', maxAgeDays: 7 } };
const JUST_OUTSIDE = days(7) + hours(5);
const beatAsked = (session, ago = hours(3)) => [{ type: 'user', sessionId: session, timestamp: iso(ago), uuid: `p-${session}`, message: { role: 'user', content: 'hello' } }];
const beats = (entries) => ({ 'item-tasks_inline-abc.json': Object.fromEntries(entries.map(([session, ago]) => [`heartbeat:${session}`, { time: iso(ago) }])) });
const beatWorld = (transcripts, entries) => world({ comps: BEAT_COMPS, triggers: BEAT_MAP, transcripts, store: beats(entries) });
const beatRun = (transcripts, entries) => run(beatWorld(transcripts, entries));
const beatLive = (ago) => `OK liveness-mod:item-tasks: live (last ${dateOf(ago)})`;
const beatMissing = (session) => `DORMANT liveness-mod:item-tasks: trigger ${session} at ${dateOf(hours(3))} has no run (owner: none)`;
// The control of the negative cases: the same kind of heartbeat does cover its own session.
const assertOwnCovers = async () => {
  const r = await beatRun({ sa: beatAsked('sa') }, [['sa', JUST_OUTSIDE]]);
  assert.equal(lineOf(r, 'mod:item-tasks'), beatLive(JUST_OUTSIDE));
  assert.equal(r.ok, true);
};

test('own heartbeat: one older than the window covers a prompt of the same session inside it', async () => {
  await assertOwnCovers();
  const old = await beatRun({ sa: beatAsked('sa') }, [['sa', days(30)]]);
  assert.equal(lineOf(old, 'mod:item-tasks'), beatLive(days(30)));
  // With a heartbeat in the window, that one is still the last run.
  const both = await beatRun({ sa: beatAsked('sa'), sb: beatAsked('sb') }, [['sa', JUST_OUTSIDE], ['sb', hours(3)]]);
  assert.equal(lineOf(both, 'mod:item-tasks'), beatLive(hours(3)));
});

test('own heartbeat: that of another session covers nothing, old or new, and the session is named', async () => {
  await assertOwnCovers();
  for (const ago of [JUST_OUTSIDE, hours(3)]) {
    const r = await beatRun({ sb: beatAsked('sb') }, [['sa', ago]]);
    assert.equal(lineOf(r, 'mod:item-tasks'), beatMissing('sb'));
    assert.equal(r.ok, false);
  }
  const beside = await beatRun({ sa: beatAsked('sa'), sb: beatAsked('sb') }, [['sa', JUST_OUTSIDE]]);
  assert.equal(lineOf(beside, 'mod:item-tasks'), beatMissing('sb'));
});

test('own heartbeat: a prompted session with none at all is DORMANT and named', async () => {
  await assertOwnCovers();
  const r = await beatRun({ sa: beatAsked('sa') }, []);
  assert.equal(lineOf(r, 'mod:item-tasks'), beatMissing('sa'));
  assert.equal(r.counts.dormant, 1);
});

test('own heartbeat: with no prompt in the window an older one is no trigger and makes nothing live', async () => {
  await assertOwnCovers();
  for (const transcripts of [{}, { sa: beatAsked('sa', JUST_OUTSIDE) }]) {
    const r = await beatRun(transcripts, [['sa', JUST_OUTSIDE]]);
    assert.equal(lineOf(r, 'mod:item-tasks'), 'DORMANT liveness-mod:item-tasks: trigger not yet met and no run in the last 7 days (last: none) (owner: none)');
  }
});

test('own heartbeat: a session of the worker profile is covered by its own older heartbeat there', async () => {
  const both = (entries) => {
    const w = beatWorld({ sa: beatAsked('sa') }, [['sa', JUST_OUTSIDE]]);
    const worker = path.join(w.home, '.claude-worker');
    put(path.join(worker, 'projects', 'p', 'sw.jsonl'), jsonl(beatAsked('sw')));
    for (const [file, obj] of Object.entries(beats(entries))) put(path.join(worker, 'plugins', 'store', file), JSON.stringify(obj));
    return run(w);
  };
  const covered = await both([['sw', JUST_OUTSIDE]]);
  assert.equal(lineOf(covered, 'mod:item-tasks'), beatLive(JUST_OUTSIDE));
  assert.match(covered.summary, /, 2 profiles read /);
  assert.equal(lineOf(await both([]), 'mod:item-tasks'), beatMissing('sw'));
});

// The daily runner starts some components itself, so no session ever types that run: the runner's line in the run log
// names each job it ran and how the job ended.
const JOB_COMPS = ['check:doctor', 'tool:engram-backup'];
const JOB_MAP = (doctor = {}) => ({
  'check:doctor': { trigger: 'none', evidence: 'scan:run', maxAgeDays: 7, jobs: ['F67'], ...doctor },
  'tool:engram-backup': { trigger: 'none', evidence: 'scan:run', maxAgeDays: 7, jobs: ['F63'] },
});
const daily = (ago, jobs) => ({ time: iso(ago), session: '', component: 'daily', toolUseId: null, ms: 40, verdict: 'ok', ...(jobs && { jobs: jobs.map(([id, status]) => ({ id, status, ms: 30 })) }) });
const doctorTyped = (ago) => ({ [S]: [use('d1', 'Bash', { command: 'node D:/K/checks/doctor.mjs' }, ago), res('d1', 'ok', ago - 1000)] });
const jobWorld = ({ runs = [], transcripts = {}, triggers = JOB_MAP() } = {}) => world({ comps: JOB_COMPS, triggers, logs: { runs }, transcripts });
const jobRun = (o) => run(jobWorld(o));
const liveAt = (id, ago) => `OK liveness-${id}: live (last ${dateOf(ago)})`;
const neverRan = (id) => `DORMANT liveness-${id}: trigger not yet met and no run in the last 7 days (last: none) (owner: none)`;
const assertNeverRan = (r) => { for (const id of JOB_COMPS) assert.equal(lineOf(r, id), neverRan(id)); };
// The control of the cases that must count nothing: a job that ended is a run.
const assertJobCounts = async () => {
  const r = await jobRun({ runs: [daily(days(2), [['F63', 'ok'], ['F67', 'ok']])] });
  for (const id of JOB_COMPS) assert.equal(lineOf(r, id), liveAt(id, days(2)));
  assert.equal(r.ok, true);
};

test('daily job: an ended job counts, ok and found, and the newest of job and typed run is the last run', async () => {
  await assertJobCounts();
  const found = await jobRun({ runs: [daily(days(2), [['F63', 'found'], ['F67', 'found']])] });
  for (const id of JOB_COMPS) assert.equal(lineOf(found, id), liveAt(id, days(2)));
  const jobNewer = await jobRun({ runs: [daily(days(1), [['F67', 'ok']])], transcripts: doctorTyped(days(3)) });
  assert.equal(lineOf(jobNewer, 'check:doctor'), liveAt('check:doctor', days(1)));
  const typedNewer = await jobRun({ runs: [daily(days(3), [['F67', 'ok']])], transcripts: doctorTyped(days(1)) });
  assert.equal(lineOf(typedNewer, 'check:doctor'), liveAt('check:doctor', days(1)));
  const worker = await run(addWorker(jobWorld(), { logs: { runs: [daily(days(2), [['F67', 'ok']])] } }));
  assert.equal(lineOf(worker, 'check:doctor'), liveAt('check:doctor', days(2)));
});

test('daily job: a run typed in a session still counts beside the named job', async () => {
  await assertJobCounts();
  const r = await jobRun({ runs: [daily(days(1), [['F67', 'failed']])], transcripts: doctorTyped(days(2)) });
  assert.equal(lineOf(r, 'check:doctor'), liveAt('check:doctor', days(2)));
});

test('daily job: a failed job, another job, a line with no jobs and a job older than the window are no run', async () => {
  await assertJobCounts();
  assertNeverRan(await jobRun({ runs: [daily(days(1), [['F63', 'failed'], ['F67', 'failed']])] }));
  assertNeverRan(await jobRun({ runs: [daily(days(1), [['F68', 'ok']]), daily(days(1), []), daily(days(1))] }));
  assertNeverRan(await jobRun({ runs: [{ ...daily(days(1), [['F63', 'ok'], ['F67', 'ok']]), component: 'turns' }] }));
  assertNeverRan(await jobRun({ runs: [daily(days(10), [['F63', 'ok'], ['F67', 'ok']])] }));
  const other = await jobRun({ runs: [daily(days(1), [['F63', 'ok']])] });
  assert.equal(lineOf(other, 'check:doctor'), neverRan('check:doctor'));
});

test('daily job: a result an install wrote, with no job in the run log, is no run', async () => {
  await assertJobCounts();
  const w = jobWorld();
  for (const id of ['F63', 'F67']) put(path.join(w.home, '.claude', 'kaizen', 'state', 'schedule', `${id}.json`), JSON.stringify({ schema: 1, id, status: 'ok', at: iso(hours(2)), summary: 'installed', named: [], artifact: null }));
  assertNeverRan(await run(w));
});

test('daily job: an unknown job name or a value that is no list of names is UNKNOWN, and the shipped names exist', async () => {
  await assertJobCounts();
  const runs = [daily(days(2), [['F67', 'ok']])];
  for (const jobs of [['F67', 'F999'], 'F67', [67], { F67: true }, null]) {
    const r = await jobRun({ runs, triggers: JOB_MAP({ jobs }) });
    assert.equal(state(r, 'check:doctor'), 'UNKNOWN', JSON.stringify(jobs));
    assert.equal(r.ok, false);
  }
  const unknown = await jobRun({ runs, triggers: JOB_MAP({ jobs: ['F999'] }) });
  assert.match(lineOf(unknown, 'check:doctor'), /F999.*checks\/schedule\.json/);
  const table = JSON.parse(fs.readFileSync(path.join(HERE, 'schedule.json'), 'utf8'));
  const named = Object.entries(shipped()).filter(([, s]) => s.jobs !== undefined);
  assert.deepEqual(named.map(([id, s]) => [id, s.jobs]), [['check:doctor', ['F67']], ['tool:engram-backup', ['F63']]]);
  for (const [, s] of named) for (const job of s.jobs) assert.ok(Object.hasOwn(table, job), job);
});

// A time further ahead than the scheduler allows for was not written by a clock that can be compared with this one.
const AHEAD = -days(1);

test('daily job: a job line dated in the future is no run, one within the clock allowance is', async () => {
  await assertJobCounts();
  assertNeverRan(await jobRun({ runs: [daily(AHEAD, [['F63', 'ok'], ['F67', 'ok']])] }));
  assertNeverRan(await jobRun({ runs: [daily(-FUTURE - 1000, [['F63', 'ok'], ['F67', 'ok']])] }));
  const beside = await jobRun({ runs: [daily(days(2), [['F67', 'ok']]), daily(AHEAD, [['F67', 'ok']])] });
  assert.equal(lineOf(beside, 'check:doctor'), liveAt('check:doctor', days(2)));
  const skewed = await jobRun({ runs: [daily(-FUTURE, [['F67', 'ok']])] });
  assert.equal(lineOf(skewed, 'check:doctor'), liveAt('check:doctor', -FUTURE));
});

test('own heartbeat: a prompt dated in the future wakes no expired heartbeat and loses no fresh one', async () => {
  await assertOwnCovers();
  const ahead = { sa: beatAsked('sa', AHEAD) };
  const expired = await beatRun(ahead, [['sa', days(30)]]);
  assert.equal(lineOf(expired, 'mod:item-tasks'), `DORMANT liveness-mod:item-tasks: trigger sa at ${dateOf(AHEAD)} has no run (owner: none)`);
  const fresh = await beatRun(ahead, [['sa', hours(3)]]);
  assert.equal(lineOf(fresh, 'mod:item-tasks'), beatLive(hours(3)));
  const skewed = await beatRun({ sa: beatAsked('sa', -FUTURE) }, [['sa', days(30)]]);
  assert.equal(lineOf(skewed, 'mod:item-tasks'), beatLive(days(30)));
});

test('daily job: a read failure does not hide a wrong job name of an idle-by-design entry', async () => {
  await assertJobCounts();
  const doctorLine = async (jobs) => {
    const w = jobWorld({ triggers: JOB_MAP({ class: 'idle-by-design', reason: 'only when asked', jobs }) });
    unreadableProjects(w);
    return lineOf(await run(w), 'check:doctor');
  };
  assert.equal(await doctorLine(['F67']), 'IDLE-BY-DESIGN liveness-check:doctor: only when asked');
  assert.match(await doctorLine(['F999']), /^UNKNOWN liveness-check:doctor: job "F999" is not in checks\/schedule\.json/);
});

test('daily job: a line break in a job name is escaped, so the report line stays one line', async () => {
  await assertJobCounts();
  const r = await jobRun({ triggers: JOB_MAP({ jobs: ['F9\r\n9'] }) });
  assert.equal(lineOf(r, 'check:doctor'), 'UNKNOWN liveness-check:doctor: job "F9\\r\\n9" is not in checks/schedule.json (owner: none)');
});

test('daily job: an ended job does not hide a recorded failure of a hook', async () => {
  const triggers = MAP({ 'hook:g1': { trigger: 'none', evidence: 'runs', maxAgeDays: 7, jobs: ['F67'] } });
  const hookLine = async (logs) => lineOf(await run(world({ comps: ['hook:g1'], triggers, logs: { runs: [daily(days(2), [['F67', 'ok']])], ...logs } })), 'hook:g1');
  assert.equal(await hookLine({}), liveAt('hook:g1', days(2)));
  const deny = { time: iso(hours(2)), session: S, guard: 'g1', rule: 'guard-budget', verdict: 'deny', reason: 'over budget' };
  assert.equal(await hookLine({ guards: [deny] }), `BROKEN liveness-hook:g1: guard-budget deny: "over budget" on ${dateOf(hours(2))} (owner: none)`);
});

// The command run from a copy with its own map, its schedule module whole, removed or left with a syntax error.
function copyWith(how, triggers) {
  const dir = path.join(root, `c${n++}`);
  for (const f of ['liveness.mjs', 'liveness-scan.mjs', 'schedule.mjs', 'schedule.json']) put(path.join(dir, f), fs.readFileSync(path.join(HERE, f), 'utf8'));
  put(path.join(dir, 'liveness-triggers.json'), JSON.stringify(triggers));
  if (how === 'missing') fs.rmSync(path.join(dir, 'schedule.mjs'));
  if (how === 'syntax error') put(path.join(dir, 'schedule.mjs'), 'export const {;\n');
  if (how === 'two-line error') put(path.join(dir, 'schedule.mjs'), "throw new Error('first line\\nsecond line');\n");
  return path.join(dir, 'liveness.mjs');
}

test('daily job: with the schedule module missing or broken the command reports, and only an entry with jobs is UNKNOWN', () => {
  const triggers = { ...BEAT_MAP, 'check:doctor': JOB_MAP()['check:doctor'] };
  const logs = { runs: [daily(days(2), [['F67', 'ok']]), run1('g2', 'zz', hours(2), 'sa')] };
  const w = world({ comps: ['check:doctor', ...BEAT_COMPS], triggers, logs, transcripts: { sa: beatAsked('sa') }, store: beats([['sa', JUST_OUTSIDE]]) });
  const report = (how) => spawnSync(process.execPath, [copyWith(how, triggers), '--home', w.home, '--kaizen', w.kaizen], { encoding: 'utf8', env: { ...process.env, KAIZEN_ITEMS_ROOT: '' } });
  const whole = report('whole');
  assert.equal(whole.status, 0, whole.stdout + whole.stderr);
  const [doctor, mod] = whole.stdout.split('\n');
  assert.deepEqual([doctor, mod], [liveAt('check:doctor', days(2)), beatLive(JUST_OUTSIDE)]);
  for (const [how, cause] of [['two-line error', 'first line \\(owner: none\\)$'], ['missing', 'Cannot find module .*schedule\\.mjs'], ['syntax error', 'Unexpected token']]) {
    const r = report(how);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const out = r.stdout.trim().split('\n');
    assert.match(out[0], new RegExp(`^UNKNOWN liveness-check:doctor: checks/schedule\\.mjs cannot be loaded: ${cause}`), how);
    assert.equal(out[1], mod, how);
    assert.match(out[2], /^liveness: 1\/2 live, 0 dormant, 0 broken, 1 unknown \(\d+ ms\)$/, how);
  }
});

for (const [how, cause] of [['missing', 'Cannot find module .*schedule\\.mjs.*'], ['syntax error', 'Unexpected token.*']]) {
  test(`daily job: idle-by-design does not excuse a schedule module that cannot be loaded (${how})`, () => {
    const triggers = { 'check:doctor': JOB_MAP({ class: 'idle-by-design', reason: 'only when asked' })['check:doctor'] };
    const w = world({ comps: ['check:doctor'], triggers });
    const report = (form) => spawnSync(process.execPath, [copyWith(form, triggers), '--home', w.home, '--kaizen', w.kaizen], { encoding: 'utf8', env: { ...process.env, KAIZEN_ITEMS_ROOT: '' } });
    const whole = report('whole');
    assert.equal(whole.status, 0, whole.stdout + whole.stderr);
    assert.equal(whole.stdout.split('\n')[0], 'IDLE-BY-DESIGN liveness-check:doctor: only when asked');
    const r = report(how);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const out = r.stdout.trim().split('\n');
    assert.match(out[0], new RegExp(`^UNKNOWN liveness-check:doctor: checks/schedule\\.mjs cannot be loaded: ${cause} \\(owner: none\\)$`));
    assert.equal(out.length, 2, r.stdout);
  });
}

// One real use of each, as a session records it.
const RARE_USES = {
  'skill:hub-orquestador': ['Skill', { skill: 'hub-orquestador' }],
  'skill:hub-paralelo': ['Skill', { skill: 'hub-paralelo' }],
  'tool:codex-account': ['Bash', { command: 'node tools/codex-account/codex-account.mjs read --home h' }],
  'tool:hub-viewer': ['Bash', { command: 'node tools/hub-viewer/home.mjs --root items' }],
  'tool:skill-scan': ['Bash', { command: 'node tools/skill-scan/skill-scan.mjs scan folder' }],
};
// The five alone, with their shipped entries, on a machine whose only use of each was `ago` ms before now.
const rareWorld = (ago) => world({
  comps: RARE_OCCASION,
  triggers: Object.fromEntries(RARE_OCCASION.map((id) => [id, shipped()[id]])),
  transcripts: { [S]: RARE_OCCASION.flatMap((id, i) => [use(`k${i}`, ...RARE_USES[id], ago), res(`k${i}`, 'ok', ago - 1000)]) },
});

test('on demand: with no use in the window each reads idle by design with its reason and none counts as dormant', async () => {
  const r = await run(rareWorld(days(20)));
  for (const id of RARE_OCCASION) assert.equal(lineOf(r, id), `IDLE-BY-DESIGN liveness-${id}: ${shipped()[id].reason}`);
  assert.equal(r.counts['idle-by-design'], RARE_OCCASION.length);
  assert.equal(r.counts.dormant, 0);
  assert.equal(r.ok, true);
});

test('on demand: with a use in the window each reads live', async () => {
  const r = await run(rareWorld(hours(2)));
  for (const id of RARE_OCCASION) {
    assert.equal(shipped()[id].class, 'idle-by-design', id);
    assert.equal(lineOf(r, id), `OK liveness-${id}: live (last ${dateOf(hours(2))})`);
  }
  assert.equal(r.counts.live, RARE_OCCASION.length);
});

// No skill or tool has a failure source of its own (guard denies and hook failures name hooks, verdicts the judge
// tripwire), so none of these five can read BROKEN. The rule their class relies on is proven on a hook that carries one
// of their entries unchanged.
test('on demand: a failure under one of these entries reads BROKEN, and the class grows by these five only', async () => {
  const entry = shipped()['tool:skill-scan'];
  assert.equal(entry.class, 'idle-by-design');
  const r = await run(g1World({ triggers: { 'hook:g1': entry }, transcripts: { [S]: failedHook('t1', { outcome: 'failed' }) } }));
  assert.equal(lineOf(r, 'hook:g1'), `BROKEN liveness-hook:g1: "[command hook 2]: failed" on ${onThe(hours(2))} (owner: none)`);
  assert.equal(r.ok, false);
  const added = Object.entries(shipped()).filter(([id, s]) => s.class !== undefined && !EARLIER_ON_DEMAND.includes(id));
  assert.deepEqual(added.map(([id]) => id).sort(), RARE_OCCASION);
});
