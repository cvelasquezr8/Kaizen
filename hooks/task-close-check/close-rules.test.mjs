import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readiness } from '../lib/guard-report.mjs';
import { RULES } from './close-rules.mjs';

// The shipped table may be empty, so the hook under test is a copy of hooks/ and tools/ whose table also holds the rules below.
// They read their proofs from marker files in the item folder.
const repo = fileURLToPath(new URL('../..', import.meta.url));
const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-rules-copy-'));
after(() => fs.rmSync(copy, { recursive: true, force: true }));
for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(repo, folder), path.join(copy, folder), { recursive: true });
const module = path.join(copy, 'hooks', 'task-close-check', 'close-rules.mjs');
fs.renameSync(module, module.replace(/\.mjs$/, '.shipped.mjs'));
fs.writeFileSync(module, `import fs from 'node:fs';
import path from 'node:path';
import { RULES } from './close-rules.shipped.mjs';
export * from './close-rules.shipped.mjs';
const at = (task, name) => path.join(task.dir, name);
const there = (task, name) => fs.existsSync(at(task, name));
RULES.push(
  { name: 'broken', serves: 'F02', due: (task) => { if (there(task, 'broken')) throw new Error('the rule broke'); return false; }, missing: () => '', command: () => '' },
  { name: 'proof', serves: 'F29', due: () => true, missing: (task) => !there(task, task.id + '.proof') && 'the proof file', command: (task) => 'prove ' + task.id },
  { name: 'start', serves: 'F26', scope: 'started', due: () => true, missing: (task) => !there(task, task.id + '.start') && 'the start', command: (task) => 'start ' + task.id },
  { name: 'facts', serves: 'F59', due: (task) => there(task, 'facts'), command: () => '', missing: (task) => {
    const { skillsUsed, ...session } = task.session;
    const { id, name, dir, cells, states, gaps } = task;
    fs.writeFileSync(at(task, 'facts-' + id + '.json'), JSON.stringify({ id, name, dir, cells, states, gaps, session: { ...session, skillsUsed: [...skillsUsed] } }));
    return '';
  } },
);
`);
const TEST_RULES = ['broken', 'proof', 'start', 'facts'];
fs.writeFileSync(path.join(copy, 'hooks', 'lib', 'hook-rules.json'), JSON.stringify({ 'close-check': TEST_RULES, 'worker-report': [] }));
const hook = path.join(copy, 'hooks', 'task-close-check', 'task-close-check.mjs');

const ALPHA = '001 - Alpha';
// Before every close row the cases write as recent, and after the one they write as old.
const START = '2001-01-01T00:00:00.000Z';
const OLD_CLOSE = { kind: 'close', time: '2000-06-01T00:00:00.000Z', task: 'T1' };
const slashed = (p) => p.replaceAll('\\', '/');
// A date of long ago, so that no close row is written for it.
const row = (id, state = 'done', updated = '2000-01-01') => `| ${id} Export | ${state} | \`npm test\` | note | ${updated} |`;
const board = (rows) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
const line = (type, content, extra = {}) => JSON.stringify({ type, message: { role: type, content }, ...extra });
const toolUse = (name, input, { id, ...extra } = {}) => line('assistant', [{ type: 'tool_use', ...(id ? { id } : {}), name, input }], extra);
const toolResult = (id, isError) => line('user', [{ type: 'tool_result', tool_use_id: id, content: 'text', ...(isError ? { is_error: true } : {}) }]);
const launch = (description, name = 'Agent') => toolUse(name, { description, prompt: 'work' });
const SKILLS = ['verification-before-completion', 'table-tasks', 'docs'];

// One items root and one guard home of its own, and nothing else: every run of the hook reads and writes here.
function world(t, { rows = [row('T1')], ledger = [] } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-rules-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'items');
  const home = path.join(base, 'home');
  const kaizen = path.join(base, 'kaizen');
  for (const folder of [root, home, kaizen]) fs.mkdirSync(folder, { recursive: true });
  const log = path.join(home, 'logs', 'guards.jsonl');
  const item = (name, itemRows, itemLedger = []) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'audits'));
    fs.writeFileSync(path.join(dir, 'STATUS.md'), board(itemRows));
    const session = { kind: 'session', time: new Date().toISOString(), id: 'sess-1' };
    fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), [session, ...itemLedger].map((x) => `${JSON.stringify(x)}\n`).join(''));
    for (const id of ['T1', 'T2', 'T3', 'T4']) for (const kind of ['validator', 'codex']) fs.writeFileSync(path.join(dir, 'audits', `${id}-${kind}.md`), 'ok');
    return dir;
  };
  const dir = item(ALPHA, rows, ledger);
  const mark = (name, folder = dir) => fs.writeFileSync(path.join(folder, name), '');
  // The calls that set the rows of these ids to done, and the memory save every such close needs.
  const closing = (ids, folder = dir) => [
    ...ids.map((id) => toolUse('Edit', { file_path: path.join(folder, 'STATUS.md'), old_string: row(id, 'pending'), new_string: row(id) })),
    toolUse('mcp__engram__mem_save', { title: 'x' }),
  ];
  const stop = ({ calls = closing(['T1']), session = 'sess-1', env = {}, extra = {}, preload, started } = {}) => {
    const transcript = path.join(base, `${session}.jsonl`);
    const first = line('user', 'go', started ? { timestamp: started } : {});
    fs.writeFileSync(transcript, `${[first, ...SKILLS.map((skill) => toolUse('Skill', { skill })), ...calls].join('\n')}\n`);
    const environment = { ...process.env, KAIZEN_ITEMS_ROOT: root, KAIZEN_GUARD_HOME: home, KAIZEN_ROOT: kaizen, KAIZEN_METRICS_GATE: `log:${START}` };
    delete environment.KAIZEN_COMPLIANCE;
    delete environment.KAIZEN_ROLE;
    const input = { hook_event_name: 'Stop', session_id: session, transcript_path: transcript, cwd: base, stop_hook_active: false, ...extra };
    const load = preload ? ['--import', pathToFileURL(preload).href] : [];
    return spawnSync(process.execPath, [...load, hook], { input: JSON.stringify(input), encoding: 'utf8', env: { ...environment, ...env } });
  };
  const guards = (entry) => fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'close-check': entry } }));
  const decisions = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  // What a case compares of each decision.
  const made = () => decisions().map((d) => `${d.verdict} ${d.rule} ${d.task}`);
  return { base, root, home, dir, log, item, mark, closing, stop, guards, decisions, made };
}
const ran = (r, status = 0) => assert.equal(r.status, status, r.stderr);
const silent = (r) => {
  ran(r);
  assert.equal(r.stdout + r.stderr, '');
};
const stderrLines = (r) => r.stderr.split(/\r?\n/).filter(Boolean);
const reasonOf = (serves, id, what) => `${serves} of ${id} in ${ALPHA} missing: ${what}`;
const refusalOf = (id) => `task-close-check: ${reasonOf('F29', id, 'the proof file')}: prove ${id}`;

test('close rules: a missing proof in log mode is one would-deny line with the fields of a guard line, and nothing is printed', async (t) => {
  const w = world(t);
  silent(w.stop());
  const [decision, ...others] = w.decisions();
  assert.deepEqual(others, []);
  assert.deepEqual(Object.keys(decision), ['time', 'session', 'caller', 'guard', 'rule', 'verdict', 'hatch', 'allowlist', 'reason', 'item', 'task', 'serves']);
  const { time, ...fields } = decision;
  assert.equal(new Date(time).toISOString(), time);
  assert.deepEqual(fields, { session: 'sess-1', caller: 'main', guard: 'close-check', rule: 'proof', verdict: 'would-deny', hatch: null, allowlist: null, reason: reasonOf('F29', 'T1', 'the proof file'), item: ALPHA, task: 'T1', serves: 'F29' });

  // A field of the line is never replaced by an extra one.
  const { logDecision } = await import(pathToFileURL(path.join(copy, 'hooks', 'lib', 'guard-core.mjs')).href);
  const before = process.env.KAIZEN_GUARD_HOME;
  t.after(() => { if (before === undefined) delete process.env.KAIZEN_GUARD_HOME; else process.env.KAIZEN_GUARD_HOME = before; });
  process.env.KAIZEN_GUARD_HOME = w.home;
  logDecision({ guard: 'g', rule: 'r', verdict: 'deny', reason: 'why', session: 's', time: 'other', hatch: 'other', allowlist: 'other', extra: 1 });
  const { time: second, ...last } = w.decisions().at(-1);
  assert.notEqual(second, 'other');
  assert.deepEqual(last, { session: 's', caller: 'main', guard: 'g', rule: 'r', verdict: 'deny', hatch: null, allowlist: null, reason: 'why', extra: 1 });
});

test('close rules: two tasks at one Stop are two cases of the readiness count, also under a clock that stands still', (t) => {
  const w = world(t, { rows: [row('T1'), row('T2')] });
  const preload = path.join(w.base, 'still.mjs');
  fs.writeFileSync(preload, 'const at = Date.now();\nDate.now = () => at;\n');
  ran(w.stop({ calls: w.closing(['T1', 'T2']), preload }));
  assert.deepEqual(w.made(), ['would-deny proof T1', 'would-deny proof T2']);
  const [first, second] = w.decisions().map((d) => Date.parse(d.time));
  assert.equal(second, first + 1);
  assert.equal(readiness(w.home, 'close-check', 'proof').lines.filter((l) => l.startsWith('  ')).length, 2);
});

test('close rules: in enforce mode a missing proof is the exact refusal line and exit 2, also when its decision line cannot be written', (t) => {
  const w = world(t);
  w.guards({ mode: 'enforce' });
  const r = w.stop();
  ran(r, 2);
  assert.equal(r.stdout, '');
  assert.deepEqual(stderrLines(r), [refusalOf('T1')]);
  assert.deepEqual(w.made(), ['deny proof T1']);
  assert.equal(w.decisions()[0].reason, reasonOf('F29', 'T1', 'the proof file'));

  // The decision log that cannot be appended to, and then the state of what was written.
  for (const block of [(home) => fs.mkdirSync(path.join(home, 'logs', 'guards.jsonl'), { recursive: true }), (home) => fs.writeFileSync(path.join(home, 'state'), '')]) {
    const bad = world(t);
    bad.guards({ mode: 'enforce' });
    block(bad.home);
    const refused = bad.stop();
    ran(refused, 2);
    const printed = stderrLines(refused);
    assert.equal(printed.length, 2, refused.stderr);
    assert.match(printed[0], /^task-close-check: close rules: a decision line was not written: /);
    assert.equal(printed[1], refusalOf('T1'));
  }
});

test('close rules: the mode of the rule wins over the mode of the entry, and with no entry it is log', async (t) => {
  const w = world(t);
  const { hookRules } = await import(pathToFileURL(path.join(copy, 'hooks', 'lib', 'guard-core.mjs')).href);
  const before = process.env.KAIZEN_GUARD_HOME;
  t.after(() => { if (before === undefined) delete process.env.KAIZEN_GUARD_HOME; else process.env.KAIZEN_GUARD_HOME = before; });
  process.env.KAIZEN_GUARD_HOME = w.home;
  const modes = () => ['proof', 'start'].map(hookRules('close-check').modeOf);
  assert.deepEqual(modes(), ['log', 'log']);
  w.guards({ mode: 'enforce', rules: { proof: 'log' } });
  assert.deepEqual(modes(), ['log', 'enforce']);
  w.guards({ mode: 'log', rules: { proof: 'enforce' } });
  assert.deepEqual(modes(), ['enforce', 'log']);
  w.guards({ mode: 'log', rules: { other: 'enforce' } });
  assert.deepEqual(hookRules('close-check').unknown, ['other']);
  assert.equal(hookRules('close-check').modeOf('other'), 'log');
});

test('close rules: a proof that is there leaves no line in either mode', (t) => {
  for (const [mode, status, verdict] of [['log', 0, 'would-deny'], ['enforce', 2, 'deny']]) {
    // T1 has its proof and T2, closed at the same Stop, does not.
    const w = world(t, { rows: [row('T1'), row('T2')] });
    w.guards({ mode });
    w.mark('T1.proof');
    const r = w.stop({ calls: w.closing(['T1', 'T2']) });
    ran(r, status);
    assert.deepEqual(stderrLines(r), mode === 'enforce' ? [refusalOf('T2')] : []);
    assert.deepEqual(w.made(), [`${verdict} proof T2`], mode);
  }
});

test('close rules: a task closed by another session, or finished before the baseline, is asked nothing', (t) => {
  // T1 was closed before the rule started, T2 is closed by this session and T3 by another one.
  const w = world(t, { rows: [row('T1'), row('T2'), row('T3')], ledger: [OLD_CLOSE] });
  w.guards({ mode: 'enforce' });
  const r = w.stop({ calls: w.closing(['T1', 'T2']) });
  ran(r, 2);
  assert.deepEqual(stderrLines(r), [refusalOf('T2')]);
  assert.deepEqual(w.made(), ['deny proof T2']);
});

test('close rules: a rule of scope started asks the session that launched the tagged worker, also with no closed task and before the baseline, and asks no other session', (t) => {
  const w = world(t, { rows: [row('T1'), row('T2', 'pending'), row('T3', 'in progress'), row('T4', 'pending')], ledger: [OLD_CLOSE] });
  // Two boards of the session hold T4, so its tag names no task.
  w.item('002 - Beta', [row('T4', 'pending')], []);
  const calls = [
    launch('[T1/r1] build'),
    launch('[T2/r2] fix', 'Task'),
    toolUse('mcp__ccd_session__start_session', { title: '[T3/r1] audit', prompt: 'work' }),
    launch('[T4/r1] build'),
    launch('[T9/r1] a task of no board'),
    launch('see [T4/r1] in the middle'),
  ];
  silent(w.stop({ calls }));
  assert.deepEqual(w.made(), ['would-deny start T1', 'would-deny start T2', 'would-deny start T3']);

  const other = world(t, { rows: [row('T2', 'pending')] });
  silent(other.stop({ calls: [toolUse('Read', { file_path: path.join(other.dir, 'STATUS.md') })] }));
  assert.deepEqual(other.decisions(), []);
  // A launch copied from another session is not a launch of this one.
  silent(other.stop({ calls: [toolUse('Agent', { description: '[T2/r1] build' }, { sessionId: 'sess-9' })] }));
  assert.deepEqual(other.decisions(), []);
});

test('close rules: a later Stop writes no second decision line in either mode, enforce refuses again, and another session gets its own line', (t) => {
  for (const [mode, verdict, status] of [['log', 'would-deny', 0], ['enforce', 'deny', 2]]) {
    const w = world(t);
    w.guards({ mode });
    const first = w.stop();
    const again = w.stop();
    ran(first, status);
    ran(again, status);
    assert.equal(again.stderr, first.stderr, mode);
    assert.deepEqual(stderrLines(again), mode === 'enforce' ? [refusalOf('T1')] : []);
    assert.deepEqual(w.made(), [`${verdict} proof T1`], mode);
    ran(w.stop({ session: 'sess-2' }), status);
    assert.deepEqual(w.decisions().map((d) => `${d.verdict} ${d.session}`), [`${verdict} sess-1`, `${verdict} sess-2`], mode);
  }
});

test('close rules: with the compliance step off, in a worker pane and with stop_hook_active nobody is refused', (t) => {
  const stopped = (options) => {
    const w = world(t);
    w.guards({ mode: 'enforce' });
    return { w, r: w.stop(options) };
  };
  ran(stopped().r, 2);
  for (const env of [{ KAIZEN_COMPLIANCE: 'off' }, { KAIZEN_ROLE: 'worker' }]) {
    const { w, r } = stopped({ env });
    silent(r);
    assert.deepEqual(w.decisions(), []);
  }
  const { w, r } = stopped({ extra: { stop_hook_active: true } });
  ran(r);
  assert.deepEqual(stderrLines(r), [refusalOf('T1')]);
  assert.deepEqual(w.decisions(), []);
  // The decision is still to be written by the Stop that can refuse.
  ran(w.stop(), 2);
  assert.deepEqual(w.made(), ['deny proof T1']);

  const logged = world(t);
  silent(logged.stop({ extra: { stop_hook_active: true } }));
  assert.deepEqual(logged.made(), ['would-deny proof T1']);
});

test('close rules: an unknown rule name is ignored and named, and the list of close-check equals the names of the table', (t) => {
  const listed = JSON.parse(fs.readFileSync(path.join(repo, 'hooks', 'lib', 'hook-rules.json'), 'utf8'));
  assert.deepEqual(listed['close-check'], RULES.map((rule) => rule.name));
  assert.deepEqual(Object.keys(listed), ['close-check', 'worker-report']);

  const w = world(t);
  w.guards({ mode: 'log', rules: { 'no-such-rule': 'enforce' } });
  const r = w.stop();
  ran(r);
  assert.deepEqual(stderrLines(r), ['task-close-check: guards.json names no rule of close-check: no-such-rule; ignored']);
  assert.deepEqual(w.made(), ['would-deny proof T1']);
});

test('close rules: a rule that throws is one line, changes no exit code and stops no other rule or task', (t) => {
  for (const [mode, status, verdict] of [['log', 0, 'would-deny'], ['enforce', 2, 'deny']]) {
    const w = world(t, { rows: [row('T1'), row('T2')] });
    w.guards({ mode });
    w.mark('broken');
    const r = w.stop({ calls: w.closing(['T1', 'T2']) });
    ran(r, status);
    assert.deepEqual(stderrLines(r), ['task-close-check: close rule broken failed: the rule broke', ...(mode === 'enforce' ? [refusalOf('T1'), refusalOf('T2')] : [])]);
    assert.deepEqual(w.made(), [`${verdict} proof T1`, `${verdict} proof T2`], mode);
  }
});

test('close rules: an unreadable guards.json refuses nobody and is one line', (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.home, 'guards.json'), '{ not json');
  const r = w.stop();
  ran(r);
  const printed = stderrLines(r);
  assert.equal(printed.length, 1, r.stderr);
  assert.match(printed[0], /^task-close-check: close rules not run: guards\.json is not valid /);
  assert.deepEqual(w.decisions(), []);
});

test('close rules: a rule gets the worker launches, the memory calls that answered and the folders where git ran', (t) => {
  const w = world(t);
  w.mark('facts');
  const repoDir = path.join(w.base, 'repo');
  const other = path.join(w.base, 'with space');
  const bash = (command, id, name = 'Bash') => toolUse(name, { command }, { id, cwd: repoDir });
  const calls = [
    ...w.closing(['T1']),
    launch('[T1/r1] build'),
    launch('[T2/r3] fix', 'Task'),
    toolUse('mcp__ccd_session__start_session', { title: '[T3/r1] audit' }),
    launch('no tag'),
    toolUse('mcp__engram__mem_search', { query: 'x' }, { id: 'search' }), toolResult('search'),
    toolUse('mcp__engram__mem_context', {}, { id: 'context' }), toolResult('context'),
    toolUse('mcp__engram__mem_search', { query: 'x' }, { id: 'failed' }), toolResult('failed', true),
    toolUse('mcp__engram__mem_search', { query: 'x' }, { id: 'unanswered' }),
    bash('node "tools/memory-fallback/memory-fallback.mjs" search --project p x', 'fallback'), toolResult('fallback'),
    bash('node tools/memory-fallback/memory-fallback.mjs search --project p x', 'broke'), toolResult('broke', true),
    bash('node tools/memory-fallback/memory-fallback.mjs get --project p --id search', 'get'), toolResult('get'),
    bash('git status'),
    bash(`cd elsewhere && git -C "${slashed(other)}" log --oneline`),
    bash('git -c core.pager=cat -C sub diff', undefined, 'PowerShell'),
    bash('git log && echo done'),
    bash('ls .git && cat my-git notes'),
    toolUse('Bash', { command: 'echo no version control here' }, { cwd: path.join(w.base, 'quiet') }),
  ];
  ran(w.stop({ calls }));
  const { id, name, dir, cells, states, session } = JSON.parse(fs.readFileSync(path.join(w.dir, 'facts-T1.json'), 'utf8'));
  assert.deepEqual({ id, name, cells: cells.slice(0, 2), states }, { id: 'T1', name: ALPHA, cells: ['T1 Export', 'done'], states: ['done'] });
  assert.equal(fs.realpathSync(dir), fs.realpathSync(w.dir));
  assert.deepEqual(session.workerStarts.map((s) => s.id), ['T1', 'T2', 'T3']);
  const positions = session.workerStarts.map((s) => s.at);
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.deepEqual(session.memoryReads.map((m) => m.tool), ['mcp__engram__mem_search', 'mcp__engram__mem_context', 'Bash']);
  assert.deepEqual(session.gitFolders, [repoDir, other, path.join(repoDir, 'sub')].map(slashed));
  assert.deepEqual(session.skillsUsed, SKILLS);
  assert.equal(session.shellRuns.length, 9);
});

test('close rules: a rule gets the compliance gaps of the task also at a Stop after the one that wrote its close row', (t) => {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const w = world(t, { rows: [row('T1', 'done', today)] });
  w.mark('facts');
  const started = new Date(Date.now() - 60000).toISOString();
  const facts = path.join(w.dir, 'facts-T1.json');
  const gapsOfStop = () => {
    ran(w.stop({ started }));
    const { gaps } = JSON.parse(fs.readFileSync(facts, 'utf8'));
    fs.rmSync(facts);
    return gaps.filter((g) => g.check === 'ledger').map((g) => g.detail);
  };
  const closes = () => fs.readFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"kind":"close"')).length;
  const first = gapsOfStop();
  assert.equal(closes(), 1);
  assert.deepEqual(first, ['no task row', 'no tdd row', 'no audit row', 'no codex row']);
  assert.deepEqual(gapsOfStop(), first);
  assert.equal(closes(), 1);
});
