import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findColumns } from '../lib/board-rows.mjs';
import { readiness } from '../lib/guard-report.mjs';
import { sensitiveKind } from '../lib/path-policy.mjs';
import { RULES as PLAN_RULES } from '../../tools/approve-work/plan-rules.mjs';
import { askRules, RULES } from './close-rules.mjs';

// The shipped table may be empty, so the hook under test is a copy of hooks/ and tools/ whose table holds the rules below.
// They read their proofs from marker files in the item folder.
const repo = fileURLToPath(new URL('../..', import.meta.url));
const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-rules-copy-'));
after(() => fs.rmSync(copy, { recursive: true, force: true }));
const kept = (from) => !from.endsWith('.test.mjs') && !sensitiveKind(from);
for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(repo, folder), path.join(copy, folder), { recursive: true, filter: kept });
const module = path.join(copy, 'hooks', 'task-close-check', 'close-rules.mjs');
fs.renameSync(module, module.replace(/\.mjs$/, '.shipped.mjs'));
fs.writeFileSync(module, `import fs from 'node:fs';
import path from 'node:path';
import { RULES } from './close-rules.shipped.mjs';
export * from './close-rules.shipped.mjs';
const at = (task, name) => path.join(task.dir, name);
const there = (task, name) => fs.existsSync(at(task, name));
// The table of the copy holds these rules alone, whatever the shipped one holds.
RULES.splice(0, RULES.length,
  { name: 'broken', serves: 'F02', due: (task) => { if (there(task, 'broken')) throw new Error('the rule broke'); return false; }, missing: () => '', command: () => '' },
  { name: 'proof', serves: 'F29', due: () => true, missing: (task) => !there(task, task.id + '.proof') && 'the proof file', command: (task) => 'prove ' + task.id },
  { name: 'start', serves: 'F26', scope: 'started', due: () => true, missing: (task) => !there(task, task.id + '.start') && 'the start', command: (task) => 'start ' + task.id },
  { name: 'facts', serves: 'F59', due: (task) => there(task, 'facts'), command: () => '', missing: (task) => {
    const { skillsUsed, ...session } = task.session;
    const { id, name, dir, cells, states, ledger, gaps } = task;
    fs.writeFileSync(at(task, 'facts-' + id + '.json'), JSON.stringify({ id, name, dir, cells, states, ledger, gaps, session: { ...session, skillsUsed: [...skillsUsed] } }));
    return '';
  } },
  { name: 'second', serves: 'F30', due: (task) => there(task, 'second'), missing: (task) => !there(task, task.id + '.second') && 'the second proof', command: (task) => 'second ' + task.id },
  { name: 'idle', serves: 'F31', due: () => false, missing: () => 'never asked', command: () => 'never' },
);
// Rules with coding errors and one that answers control characters, only for the case that asks for them.
if (process.env.TEST_FAULTY_RULES) {
  RULES.unshift(
    { name: 'nothing', serves: 'F02', due: () => { throw null; }, missing: () => '', command: () => '' },
    { name: 'text', serves: 'F02', due: () => true, missing: () => { throw 'a text'; }, command: () => '' },
    { name: 'scoped', serves: 'F02', scope: 'closd', due: () => true, missing: () => 'x', command: () => '' },
    { name: 'loud', serves: 'F31', due: () => true, missing: () => 'one\\r\\n\\u0007two\\u2028three', command: () => 'run\\nthis' },
  );
}
`);
const TEST_RULES = ['broken', 'proof', 'start', 'facts', 'second', 'idle'];
fs.writeFileSync(path.join(copy, 'hooks', 'lib', 'hook-rules.json'), JSON.stringify({ 'close-check': TEST_RULES, 'worker-report': ['line', 'constructor'] }));
const hook = path.join(copy, 'hooks', 'task-close-check', 'task-close-check.mjs');

const ALPHA = '001 - Alpha';
// Before every close row the cases write as recent, and after the one they write as old.
const START = '2001-01-01T00:00:00.000Z';
const OLD_CLOSE = { kind: 'close', time: '2000-06-01T00:00:00.000Z', task: 'T1' };
const slashed = (p) => p.replaceAll('\\', '/');
// A date of long ago, so that no close row is written for it.
const row = (id, state = 'done', updated = '2000-01-01', validator = '`npm test`') => `| ${id} Export | ${state} | ${validator} | note | ${updated} |`;
const board = (rows) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
const line = (type, content, extra = {}) => JSON.stringify({ type, message: { role: type, content }, ...extra });
const toolUse = (name, input, { id, ...extra } = {}) => line('assistant', [{ type: 'tool_use', ...(id ? { id } : {}), name, input }], extra);
const toolResult = (id, isError) => line('user', [{ type: 'tool_result', tool_use_id: id, content: 'text', ...(isError ? { is_error: true } : {}) }]);
const launch = (description, name = 'Agent', extra) => toolUse(name, { description, prompt: 'work' }, extra);
// An entry a transcript holds as a copy from another session.
const COPIED = { sessionId: 'sess-9' };
const boardFile = (dir, rows) => fs.writeFileSync(path.join(dir, 'STATUS.md'), board(rows));
const SKILLS = ['verification-before-completion', 'table-tasks', 'docs'];
// The environment of a spawned run: its home is the scratch folder, so that no usage file of whoever runs the tests is read.
const isolated = (base) => {
  const env = { ...process.env, HOME: base, USERPROFILE: base };
  delete env.CLAUDE_CONFIG_DIR;
  return env;
};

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
    boardFile(dir, itemRows);
    const session = { kind: 'session', time: new Date().toISOString(), id: 'sess-1' };
    fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), [session, ...itemLedger].map((x) => `${JSON.stringify(x)}\n`).join(''));
    for (const id of ['T1', 'T2', 'T3', 'T4']) for (const kind of ['validator', 'codex']) fs.writeFileSync(path.join(dir, 'audits', `${id}-${kind}.md`), 'ok');
    return dir;
  };
  const dir = item(ALPHA, rows, ledger);
  const mark = (name, folder = dir) => fs.writeFileSync(path.join(folder, name), '');
  // The row by which the item is one of a session that edited no board.
  const joins = (session) => fs.appendFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify({ kind: 'session', time: new Date().toISOString(), id: session })}\n`);
  // The calls that set the rows of these ids to done, and the memory save every such close needs.
  const closing = (ids, folder = dir, extra = {}) => [
    ...ids.map((id) => toolUse('Edit', { file_path: path.join(folder, 'STATUS.md'), old_string: row(id, 'pending'), new_string: row(id) }, extra)),
    toolUse('mcp__engram__mem_save', { title: 'x' }),
  ];
  // copied: lines that stand before the first one of this session.
  const stop = ({ calls = closing(['T1']), session = 'sess-1', env = {}, extra = {}, preload, started, copied = [], script = hook, skills = SKILLS } = {}) => {
    const transcript = path.join(base, `${session}.jsonl`);
    const first = line('user', 'go', started ? { timestamp: started } : {});
    fs.writeFileSync(transcript, `${[...copied, first, ...skills.map((skill) => toolUse('Skill', { skill })), ...calls].join('\n')}\n`);
    const environment = { ...isolated(base), KAIZEN_ITEMS_ROOT: root, KAIZEN_GUARD_HOME: home, KAIZEN_ROOT: kaizen, KAIZEN_METRICS_GATE: `log:${START}` };
    delete environment.KAIZEN_COMPLIANCE;
    delete environment.KAIZEN_ROLE;
    const input = { hook_event_name: 'Stop', session_id: session, transcript_path: transcript, cwd: base, stop_hook_active: false, ...extra };
    const load = preload ? ['--import', pathToFileURL(preload).href] : [];
    return spawnSync(process.execPath, [...load, script], { input: JSON.stringify(input), encoding: 'utf8', env: { ...environment, ...env } });
  };
  const guards = (entry, others = {}) => fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'close-check': entry, ...others } }));
  const decisions = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  // What a case compares of each decision.
  const made = () => decisions().map((d) => `${d.verdict} ${d.rule} ${d.task}`);
  return { base, root, home, kaizen, dir, log, item, mark, joins, closing, stop, guards, decisions, made };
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
    assert.match(printed[0], /^task-close-check: close rules: decision lines of this Stop were not written, first that of T1 in 001 - Alpha: /);
    assert.equal(printed[1], refusalOf('T1'));
    // With the way free again the next Stop writes the line: nothing was left marked as written.
    for (const [at, folder] of [[path.join(bad.home, 'logs', 'guards.jsonl'), true], [path.join(bad.home, 'state'), false]]) {
      if (fs.existsSync(at) && fs.statSync(at).isDirectory() === folder) fs.rmSync(at, { recursive: true });
    }
    ran(bad.stop(), 2);
    assert.deepEqual(bad.made(), ['deny proof T1']);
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

  // Another entry has its own mode and its own list.
  w.guards({ mode: 'log' }, { 'worker-report': { mode: 'enforce', rules: { line: 'log', proof: 'log' } } });
  const report = hookRules('worker-report');
  assert.deepEqual(['line', 'proof'].map(report.modeOf), ['log', 'enforce']);
  assert.deepEqual(report.unknown, ['proof']);
  assert.deepEqual(modes(), ['log', 'log']);
  // A rule named like a property of every object takes the mode of its entry too.
  w.guards({ mode: 'log' }, { 'worker-report': { mode: 'enforce' } });
  assert.equal(hookRules('worker-report').modeOf('constructor'), 'enforce');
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

  const enforced = (rows, ledger) => {
    const x = world(t, { rows, ledger });
    x.guards({ mode: 'enforce' });
    return x;
  };
  const now = () => new Date().toISOString();
  const AFTER_START = { kind: 'close', time: '2010-01-01T00:00:00.000Z', task: 'T1' };
  // A close row older than the session, of a task inside the baseline: this session did not close it.
  const older = enforced([row('T1'), row('T2')], [AFTER_START]);
  const second = older.stop({ calls: older.closing(['T1', 'T2']), started: now() });
  ran(second, 2);
  assert.deepEqual(stderrLines(second), [refusalOf('T2')]);

  // An edit, a shell close and an older entry copied from another session are no work of this one.
  const copies = enforced([row('T1'), row('T2'), row('T3')], [{ ...AFTER_START, task: 'T3' }]);
  const copiedCalls = [
    toolUse('Edit', { file_path: path.join(copies.dir, 'STATUS.md'), old_string: row('T1', 'pending'), new_string: row('T1') }, COPIED),
    toolUse('Bash', { command: "sed -i 's/pending/done/; s/T2/T2/' STATUS.md" }, { ...COPIED, cwd: copies.dir }),
  ];
  const before = [line('user', 'old', { ...COPIED, timestamp: '2005-01-01T00:00:00.000Z' })];
  ran(copies.stop({ calls: [...copiedCalls, ...copies.closing(['T3'])], copied: before, started: now() }));
  assert.deepEqual(copies.decisions(), []);

  // A task closed, reopened and closed again by a new session: the close row of the first delivery does not count.
  const reopened = enforced([row('T1')], [AFTER_START]);
  ran(reopened.stop({ calls: [] }));
  boardFile(reopened.dir, [row('T1', 'pending')]);
  ran(reopened.stop({ calls: [] }));
  boardFile(reopened.dir, [row('T1')]);
  ran(reopened.stop({ session: 'sess-2', started: now(), calls: reopened.closing(['T1'], reopened.dir, { timestamp: now() }) }), 2);
  assert.deepEqual(reopened.made(), ['deny proof T1']);
  // A session that began after a Stop saw the task done again did not close it, whatever it writes on the row.
  const note = "sed -i 's/T1 Export | done | note/T1 Export | done | later/' STATUS.md";
  reopened.joins('sess-3');
  silent(reopened.stop({ session: 'sess-3', started: now(), calls: [toolUse('Bash', { command: note }, { cwd: reopened.dir, timestamp: now() })] }));
  assert.deepEqual(reopened.made(), ['deny proof T1']);

  // An item name with escaped blanks names that item alone. A shell call that failed still counts: it may have written.
  const escaped = enforced([row('T1')]);
  escaped.item('002 - Beta', [row('T1')]);
  const command = `cd ${slashed(escaped.root)}/001\\ -\\ Alpha && sed -i 's/pending/done/; s/T1/T1/' STATUS.md`;
  const third = escaped.stop({ calls: [toolUse('Bash', { command }, { id: 'sed', cwd: escaped.base }), toolResult('sed', true)] });
  ran(third, 2);
  assert.deepEqual(stderrLines(third), [refusalOf('T1')]);

  // A transcript that cannot be read to its end asks nothing, whatever was read before.
  const cut = enforced([row('T1')]);
  ran(cut.stop({ calls: [...cut.closing(['T1']), toolUse('Bash', { command: { toString: null } })] }));
  assert.deepEqual(cut.decisions(), []);

  // What only quotes the board in a note, or reads it with git, closes nothing; a real shell write beside it does.
  const looked = enforced(['T1', 'T2', 'T3', 'T4', 'T5'].map((id) => row(id)));
  const shellIn = (command) => toolUse('Bash', { command }, { cwd: looked.dir });
  const fourth = looked.stop({ calls: [
    shellIn("cat > HANDOFF.md <<'EOF'\n| T1 Export | done | STATUS.md\nEOF"),
    shellIn('cat <<-EOF | tee -a notes/report.md && echo ok\r\n\tSTATUS.md: T2 is done\r\n\tEOF'),
    shellIn("git diff -- STATUS.md | grep -E 'T3.*done'"),
    shellIn("git -C . --no-pager log -p STATUS.md | grep 'T3.*done'"),
    shellIn('cat > STATUS.md <<EOF\n| T4 Export | done |\nEOF'),
    shellIn("cat > HANDOFF.md <<EOF\nthe board\nEOF\nsed -i 's/pending/done/; s/T5/T5/' STATUS.md"),
  ] });
  ran(fourth, 2);
  assert.deepEqual(stderrLines(fourth), [refusalOf('T4'), refusalOf('T5')]);

  // Seen open again, a task counts only writes made after that: not the old ones of the session that closed it first.
  const past = new Date(Date.now() - 60000).toISOString();
  const again = enforced([row('T1')]);
  const sed = "sed -i 's/pending/done/; s/T1/T1/' STATUS.md";
  const early = [...again.closing(['T1'], again.dir, { timestamp: past }), toolUse('Bash', { command: sed }, { cwd: again.dir, timestamp: past })];
  ran(again.stop({ calls: early }), 2);
  boardFile(again.dir, [row('T1', 'pending')]);
  ran(again.stop({ calls: early }));
  boardFile(again.dir, [row('T1')]);
  silent(again.stop({ calls: early }));
  // A write with no time does not count either.
  again.joins('sess-4');
  silent(again.stop({ session: 'sess-4', started: past, calls: [toolUse('Bash', { command: sed }, { cwd: again.dir })] }));
  silent(again.stop({ session: 'sess-5', started: past }));
  // The session that closed it again, begun before any Stop saw it done, is asked.
  ran(again.stop({ session: 'sess-2', started: past, calls: again.closing(['T1'], again.dir, { timestamp: now() }) }), 2);
  assert.deepEqual(again.decisions().map((d) => d.session), ['sess-1', 'sess-2']);
});

test('close rules: a rule of scope started asks the session that launched the tagged worker, also with no closed task and before the baseline, and asks no other session', (t) => {
  const w = world(t, { rows: [row('T1'), ...['T2', 'T3', 'T4', 'T5', 'T6', 'T7'].map((id) => row(id, id === 'T3' ? 'in progress' : 'pending'))], ledger: [OLD_CLOSE] });
  // Two boards of the session hold T4, so its tag names no task.
  w.item('002 - Beta', [row('T4', 'pending')], []);
  const calls = [
    launch('[T1/r1] build'),
    // A launch with no result yet counts.
    launch('[T2/r2] fix', 'Task', { id: 'open' }),
    toolUse('mcp__ccd_session__start_session', { title: '[T3/r1] audit', prompt: 'work' }),
    launch('[T4/r1] build'),
    launch('[T9/r1] a task of no board'),
    // The short tag is round 1.
    launch('[T6] build'),
    // A launch that failed launched no worker.
    launch('[T7/r1] build', 'Agent', { id: 'bad' }), toolResult('bad', true),
    // A tag counts only at the start of the text, and only of a call that launches.
    launch('see [T5/r1] in the middle'),
    toolUse('Bash', { command: 'echo x', description: '[T5/r1] run' }),
  ];
  silent(w.stop({ calls }));
  assert.deepEqual(w.made(), ['would-deny start T1', 'would-deny start T2', 'would-deny start T3', 'would-deny start T6']);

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

  // An item that moves to the resolved ones in the session is the same item.
  const moved = world(t, { rows: [row('T2', 'pending')] });
  const launched = [launch('[T2/r1] build')];
  silent(moved.stop({ calls: launched }));
  fs.mkdirSync(path.join(moved.root, 'items-resolved'));
  fs.renameSync(moved.dir, path.join(moved.root, 'items-resolved', ALPHA));
  silent(moved.stop({ calls: launched }));
  assert.deepEqual(moved.made(), ['would-deny start T2']);

  // One id closed in two items, and two proofs missing on one task, are three cases.
  const two = world(t);
  const beta = two.item('002 - Beta', [row('T1')]);
  two.mark('second');
  const both = [...two.closing(['T1']), ...two.closing(['T1'], beta)];
  silent(two.stop({ calls: both }));
  silent(two.stop({ calls: both }));
  assert.deepEqual(two.decisions().map((d) => `${d.rule} ${d.item}`), [`proof ${ALPHA}`, `second ${ALPHA}`, 'proof 002 - Beta']);

  // Two sessions whose ids differ only where the name of the state file cannot tell them apart.
  const alike = world(t);
  silent(alike.stop({ session: 'work.1' }));
  silent(alike.stop({ session: 'work_1' }));
  assert.deepEqual(alike.decisions().map((d) => d.session), ['work.1', 'work_1']);

  // A repaired proof ends the refusal; lost again it comes back, with no second decision line.
  const repaired = world(t);
  repaired.guards({ mode: 'enforce' });
  ran(repaired.stop(), 2);
  repaired.mark('T1.proof');
  silent(repaired.stop());
  fs.rmSync(path.join(repaired.dir, 'T1.proof'));
  ran(repaired.stop(), 2);
  assert.deepEqual(repaired.made(), ['deny proof T1']);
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
  assert.deepEqual(Object.keys(listed), ['close-check', 'worker-report', 'session-check', 'approve-work']);
  assert.deepEqual(listed['approve-work'], PLAN_RULES.map((rule) => rule.name));

  const w = world(t);
  w.guards({ mode: 'log', rules: { 'no-such-rule': 'enforce' } });
  const r = w.stop();
  ran(r);
  assert.deepEqual(stderrLines(r), ['task-close-check: guards.json names no rule of close-check: no-such-rule; ignored']);
  assert.deepEqual(w.made(), ['would-deny proof T1']);

  // The copy under test takes no secret file and no test file of the tree.
  assert.deepEqual(['x/.env.fake', 'x/secrets/a.mjs', 'x/a.test.mjs', 'x/a.mjs'].map(kept), [false, false, false, true]);
  assert.ok(!fs.existsSync(path.join(copy, 'hooks', 'task-close-check', 'task-close-check.test.mjs')));
});

test('close rules: a rule that throws is one line, changes no exit code and stops no other rule or task', (t) => {
  for (const [mode, status, verdict] of [['log', 0, 'would-deny'], ['enforce', 2, 'deny']]) {
    const w = world(t, { rows: [row('T1'), row('T2')] });
    w.guards({ mode });
    w.mark('broken');
    const r = w.stop({ calls: w.closing(['T1', 'T2']) });
    ran(r, status);
    assert.deepEqual(stderrLines(r), [`task-close-check: close rule broken failed for T1 in ${ALPHA} and 1 other task: the rule broke`, ...(mode === 'enforce' ? [refusalOf('T1'), refusalOf('T2')] : [])]);
    assert.deepEqual(w.made(), [`${verdict} proof T1`, `${verdict} proof T2`], mode);
  }

  // A thrown value that is no error, a scope that is neither of the two and control characters in an answer.
  const w = world(t);
  w.guards({ mode: 'enforce' });
  const r = w.stop({ env: { TEST_FAULTY_RULES: '1' } });
  ran(r, 2);
  const failed = (rule, why) => `task-close-check: close rule ${rule} failed for T1 in ${ALPHA}: ${why}`;
  const loud = reasonOf('F31', 'T1', 'one two three');
  assert.deepEqual(stderrLines(r), [failed('nothing', 'null'), failed('text', 'a text'), failed('scoped', 'unknown scope closd'), `task-close-check: ${loud}: run this`, refusalOf('T1')]);
  assert.deepEqual(w.decisions().map((d) => d.reason), [loud, reasonOf('F29', 'T1', 'the proof file')]);
});

test('close rules: an unreadable guards.json refuses nobody and is one line of the close rules then one of the session rules, and a state that cannot be saved or locked writes no decision line and keeps the refusals', (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.home, 'guards.json'), '{ not json');
  const r = w.stop();
  ran(r);
  const printed = stderrLines(r);
  assert.equal(printed.length, 2, r.stderr);
  assert.match(printed[0], /^task-close-check: close rules not run: guards\.json is not valid /);
  assert.match(printed[1], /^task-close-check: session rules not run: guards\.json is not valid /);
  assert.deepEqual(w.decisions(), []);

  const unwritten = /^task-close-check: close rules: decision lines of this Stop were not written, first that of T1 in 001 - Alpha: /;
  // The state is read and cannot be saved.
  const unsaved = world(t, { rows: [row('T1'), row('T2')] });
  unsaved.guards({ mode: 'enforce' });
  const preload = path.join(unsaved.base, 'unsaved.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';\nconst real = fs.renameSync;\nfs.renameSync = (from, to) => { if (String(to).includes('guards-close-check')) throw Object.assign(new Error('EPERM: not permitted'), { code: 'EPERM' }); return real(from, to); };\n`);
  for (const attempt of [1, 2]) {
    const refused = unsaved.stop({ calls: unsaved.closing(['T1', 'T2']), preload });
    ran(refused, 2);
    const printed = stderrLines(refused);
    assert.match(printed[0], unwritten, `Stop ${attempt}`);
    assert.deepEqual(printed.slice(1), [refusalOf('T1'), refusalOf('T2')]);
    assert.deepEqual(unsaved.decisions(), []);
  }

  // A lock that nobody releases and that is not yet old enough to be broken: one wait, however many proofs are missing.
  const ids = ['T1', 'T2', 'T3', 'T4'];
  const locked = world(t, { rows: ids.map((id) => row(id)) });
  locked.guards({ mode: 'enforce' });
  fs.mkdirSync(path.join(locked.home, 'state'));
  const lock = path.join(locked.home, 'state', 'guards-close-check-sess-1.json.lock');
  fs.writeFileSync(lock, 'held');
  const ahead = new Date(Date.now() + 600000);
  fs.utimesSync(lock, ahead, ahead);
  const from = Date.now();
  const waited = locked.stop({ calls: locked.closing(ids) });
  assert.ok(Date.now() - from < 8000, `took ${Date.now() - from} ms`);
  ran(waited, 2);
  const [said, ...refusals] = stderrLines(waited);
  assert.match(said, unwritten);
  assert.deepEqual(refusals, ids.map(refusalOf));
  assert.deepEqual(locked.decisions(), []);

  // The line cannot be written and then its mark cannot be taken back: the printed line says what that costs.
  const stuck = world(t);
  stuck.guards({ mode: 'enforce' });
  const broken = path.join(stuck.base, 'stuck.mjs');
  fs.writeFileSync(broken, [
    "import fs from 'node:fs';",
    'const { appendFileSync, renameSync } = fs;',
    'let saves = 0;',
    "const fail = (code) => { throw Object.assign(new Error(code + ': broken disk'), { code }); };",
    "fs.appendFileSync = (file, ...rest) => (String(file).endsWith('guards.jsonl') ? fail('ENOSPC') : appendFileSync(file, ...rest));",
    "fs.renameSync = (from, to) => (String(to).includes('guards-close-check') && ++saves > 1 ? fail('EPERM') : renameSync(from, to));",
  ].join('\n'));
  const lost = stuck.stop({ preload: broken });
  ran(lost, 2);
  const [told, refused] = stderrLines(lost);
  assert.match(told, unwritten);
  assert.match(told, /; the mark of T1 in 001 - Alpha could not be taken back, so its decision will not be written later$/);
  assert.equal(refused, refusalOf('T1'));
  ran(stuck.stop(), 2);
  assert.deepEqual(stuck.decisions(), []);
});

test('close rules: a rule gets the worker launches, the memory calls that answered and the folders where git ran', (t) => {
  const w = world(t);
  w.mark('facts');
  const folder = (name) => path.join(w.base, name);
  const to = (name) => slashed(folder(name));
  // A Windows drive as Git Bash writes it.
  const gitBash = (p) => p.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  const shell = (tool) => (command, from = 'start', extra = {}) => toolUse(tool, { command }, { cwd: folder(from), ...extra });
  const bash = shell('Bash');
  const pwsh = shell('PowerShell');
  const fallback = 'node "tools/memory-fallback/memory-fallback.mjs"';
  const memory = (id, extra = {}) => toolUse('mcp__engram__mem_search', { query: 'x' }, { id, ...extra });
  const launches = [launch('[T1/r1] build'), launch('[T2/r3] fix', 'Task'), toolUse('mcp__ccd_session__start_session', { title: '[T3] audit' })];
  const reads = [
    memory('search'),
    toolUse('mcp__engram__mem_context', {}, { id: 'context' }),
    bash(`${fallback} search --project p x`, 'start', { id: 'fallback' }),
    pwsh('& node "C:\\kaizen\\tools\\memory-fallback\\memory-fallback.mjs" search --project p x', 'start', { id: 'pwsh' }),
  ];
  const calls = [
    ...w.closing(['T1']),
    ...launches,
    launch('no tag'),
    toolUse('Skill', { skill: 'copied-skill' }, COPIED),
    reads[0], toolResult('search'),
    reads[1], toolResult('context'),
    memory('failed'), toolResult('failed', true),
    memory('unanswered'),
    memory('copied', COPIED), toolResult('copied'),
    reads[2], toolResult('fallback'),
    reads[3], toolResult('pwsh'),
    bash(`${fallback} search --project p x`, 'start', { id: 'broke' }), toolResult('broke', true),
    bash(`${fallback} get --project p --id search`, 'start', { id: 'get' }), toolResult('get'),
    // Printed or quoted, the command ran no search.
    bash('echo "node tools/memory-fallback/memory-fallback.mjs search --project p x"', 'start', { id: 'printed' }), toolResult('printed'),
    bash('grep "memory-fallback.mjs search" notes', 'start', { id: 'grep' }), toolResult('grep'),
    bash('git status', 'plain'),
    bash(`cd ${to('cd')} && git log`, 'from-cd'),
    bash(`(cd ${to('group')} && git log); git status`, 'from-group'),
    bash(`cd ${to('semi')} ; git log`, 'from-semi'),
    pwsh(`Set-Location ${to('set')}; git log`, 'from-set'),
    bash(`cd ${gitBash(to('drive'))} && git -C sub log`, 'from-drive'),
    bash(`git -C ${to('a')} -C b log`),
    bash('wsl -d Ubuntu --exec git -C /home/u/workspace/repo log', 'from-wsl'),
    bash('cd ~/r && git log', 'from-home'),
    bash('cd "$X" && git log', 'kept'),
    bash('git -C "$X" -C inner log', 'known'),
    bash(`pushd ${to('pushed')} && git log; popd; git log`, 'popped'),
    pwsh(`sl -Path "${to('with space')}"; git log`, 'from-sl'),
    bash(`chdir ${to('chdir')} && git log`, 'from-chdir'),
    bash(`bash -c "cd ${to('wrapped')} && git log"`, 'from-wrap'),
    bash(`rtk git -c core.pager=cat -C ${to('rtk')} status`),
    pwsh(`cd ${to('before')}; $h = (git rev-parse HEAD); cd ${to('after')}; git log`, 'from-ps'),
    // A move that may not hold, or that the parser lists out of order: the folder of the call and each named one are kept.
    bash(`if true; then cd ${to('if')}; fi; git log`, 'from-if'),
    pwsh(`if ($x) { cd ${to('psif')} }; git log`, 'from-psif'),
    pwsh(`try { cd ${to('try')} } catch { }; git log`, 'from-try'),
    bash(`case $x in a) cd ${to('case')};; esac; git log`, 'from-case'),
    pwsh(`if ($x) { cd ${to('yes')} } else { cd ${to('no')} }; git log`, 'from-else'),
    pwsh(`Set-Location -ErrorAction Stop ${to('stop')}; git log`, 'from-stop'),
    bash(`cmd /c "cd /d ${to('cmd')} && git log"`, 'from-cmd'),
    pwsh(`(cd ${to('paren')}); git log`, 'from-paren'),
    bash(`eval "cd ${to('eval')}"; git log`, 'from-eval'),
    bash(`f() { git log; }; cd ${to('function')}; f`, 'from-function'),
    bash(`cd ${to('gone')} || true; git log`, 'from-gone'),
    bash(`winpty git -C ${to('winpty')} log`),
    // No git ran in any of these, each in a folder of its own.
    bash('ls .git', 'none-1'),
    bash('cat my-git notes', 'none-2'),
    bash('echo no version control here', 'none-3'),
    bash('echo "git -C elsewhere log"', 'none-4'),
    bash('grep git notes', 'none-5'),
    bash('git log', 'copied', COPIED),
  ];
  const started = '2026-01-02T03:04:05.000Z';
  const older = line('user', 'old', { ...COPIED, timestamp: '2005-01-01T00:00:00.000Z' });
  ran(w.stop({ calls, started, copied: [older] }));
  const { id, name, dir, cells, states, ledger, session } = JSON.parse(fs.readFileSync(path.join(w.dir, 'facts-T1.json'), 'utf8'));
  assert.deepEqual({ id, name, cells: cells.slice(0, 2), states }, { id: 'T1', name: ALPHA, cells: ['T1 Export', 'done'], states: ['done'] });
  assert.equal(fs.realpathSync(dir), fs.realpathSync(w.dir));
  assert.ok(ledger.some((x) => x.kind === 'session' && x.id === 'sess-1'));
  assert.equal(session.startedAt, Date.parse(started));
  // The place of a call among all the tool calls of the transcript; the skill calls stand first.
  const uses = calls.filter((c) => c.includes('"type":"tool_use"'));
  const placeOf = (call) => SKILLS.length + 1 + uses.indexOf(call);
  assert.deepEqual(session.workerStarts, launches.map((call, i) => ({ id: `T${i + 1}`, at: placeOf(call) })));
  assert.deepEqual(session.memoryReads, ['mcp__engram__mem_search', 'mcp__engram__mem_context', 'Bash', 'PowerShell'].map((tool, i) => ({ tool, at: placeOf(reads[i]) })));
  // Line by line: the folder of the call first, when a git of the line may have run there.
  const folders = [
    ['plain'], ['from-cd', 'cd'], ['from-group', 'group'], ['from-semi', 'semi'], ['from-set', 'set'], ['from-drive/sub', 'drive/sub'], ['a/b'],
    ['from-home', slashed(path.join(w.base, 'r'))], ['kept'], ['known/inner'], ['popped', 'pushed'], ['from-sl', 'with space'],
    ['from-chdir', 'chdir'], ['from-wrap', 'wrapped'], ['rtk'], ['from-ps', 'before', 'after'], ['from-if', 'if'], ['from-psif', 'psif'],
    ['from-try', 'try'], ['from-case', 'case'], ['from-else', 'yes', 'no'], ['from-stop', 'from-stop/Stop', 'stop'], ['from-cmd', 'cmd'],
    ['from-paren', 'paren'], ['from-eval', 'eval'], ['from-function', 'function'], ['from-gone', 'gone'], ['winpty'],
  ].flat();
  assert.deepEqual(session.gitFolders, folders.map((name) => (path.isAbsolute(name) ? name : to(name))));
  assert.deepEqual(session.skillsUsed, SKILLS);
  const own = uses.map((c) => JSON.parse(c)).filter((e) => e.sessionId === undefined).map((e) => e.message.content[0].input.command).filter((c) => c !== undefined);
  assert.deepEqual(session.shellRuns.map((r) => r.command), own);
});

test('close rules: a rule gets the compliance gaps of the task also at a Stop after the one that wrote its close row', (t) => {
  const w = world(t, { rows: [row('T1', 'done', '2026-06-15')] });
  w.mark('facts');
  // The hook runs under a clock that stands at noon of the day of the row, so that no midnight can pass inside the test.
  const clock = new Date(2026, 5, 15, 12).getTime();
  const preload = path.join(w.base, 'noon.mjs');
  fs.writeFileSync(preload, `const at = ${clock};\nconst Real = Date;\nglobalThis.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [at])); } static now() { return at; } };\n`);
  const started = new Date(clock - 60000).toISOString();
  const facts = path.join(w.dir, 'facts-T1.json');
  const gapsOfStop = () => {
    ran(w.stop({ started, preload }));
    const { gaps } = JSON.parse(fs.readFileSync(facts, 'utf8'));
    fs.rmSync(facts);
    return gaps.map((g) => `${g.check}: ${g.detail}`);
  };
  const closes = () => fs.readFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"kind":"close"')).length;
  const first = gapsOfStop();
  assert.equal(closes(), 1);
  assert.deepEqual(first, [
    'gate: no kaizen-gate block in audits/T1-validator.md',
    'gate: no kaizen-gate block in audits/T1-codex.md',
    'gate: task row names no delivered: <sha or digest>',
    'ledger: no task row',
    'ledger: no tdd row',
    'ledger: no audit row',
    'ledger: no codex row',
  ]);
  assert.deepEqual(gapsOfStop(), first);
  assert.equal(closes(), 1);
});

// The rules of the records are those of the shipped table, so their cases run the hook of the repository itself.
const shipped = path.join(repo, 'hooks', 'task-close-check', 'task-close-check.mjs');
const STAMP = '2000-01-02T00:00:00.000Z';
const lessonRow = (note, task = 'T1') => ({ kind: 'lesson', time: STAMP, task, note });
const tddRow = (task = 'T1') => ({ kind: 'tdd', time: STAMP, task, red: 'yes', green: 'yes', tests_added: 1 });
const LESSON = ['# Lesson: demo', '', '- Cue: a cue.', '- Evidence: some evidence.', '- Probe result: no difference found.', '- Control: the same task without it.', '- Decision: adopted.', ''].join('\n');
const unprobed = (text) => text.replace('no difference found.', 'unprobed.');
const deferred = unprobed(LESSON).replace('adopted.', 'deferred (unprobed).');
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

// A world whose Kaizen root holds these files and a lessons/ folder. note: the lesson row of T1, before the rows of ledger.
function records(t, { note, files = {}, rows, ledger = [tddRow()] } = {}) {
  const w = world(t, { rows, ledger: [...(note === undefined ? [] : [lessonRow(note)]), ...ledger] });
  fs.mkdirSync(path.join(w.kaizen, 'lessons'));
  for (const [name, text] of Object.entries(files)) put(path.join(w.kaizen, name), text);
  return { ...w, stop: (options) => w.stop({ script: shipped, ...options }) };
}
// The other rules of the shipped table may speak in the same Stop: a case reads the decision lines of its own rules, and
// enforces those alone.
const saidBy = (w, rules) => w.decisions().filter((d) => rules.includes(d.rule)).map((d) => `${d.rule} ${d.reason}`);
const enforce = (w, rules) => w.guards({ mode: 'log', rules: Object.fromEntries(rules.map((rule) => [rule, 'enforce'])) });
const RECORDS = ['lesson-file', 'lesson-probe', 'tdd-row'];
// What one Stop in log mode records, each as the rule and its reason.
function said(w, options) {
  silent(w.stop(options));
  return saidBy(w, RECORDS);
}
const named = (rule, serves, what) => [`${rule} ${reasonOf(serves, 'T1', what)}`];
// In enforce mode, so that a rule that should ask nothing cannot pass by only recording.
function asksNothing(w, options) {
  enforce(w, RECORDS);
  silent(w.stop(options));
  assert.deepEqual(saidBy(w, RECORDS), []);
}
function refuses(w, line, options) {
  enforce(w, RECORDS);
  const r = w.stop(options);
  ran(r, 2);
  assert.deepEqual(stderrLines(r), [line]);
}

test('records: lesson-file names a lesson file of the latest lesson row that is missing or lacks a line', (t) => {
  const file = (what) => named('lesson-file', 'F02', what);
  assert.deepEqual(said(records(t, { note: 'kaizen:gone.md' })), file('the lesson file lessons/gone.md'));
  const bare = records(t, { note: 'kaizen:bare.md', files: { 'lessons/bare.md': '- Probe result: none.\n' } });
  assert.deepEqual(said(bare), file('lessons/bare.md lacks - Cue:, - Evidence:'));

  // A later row replaces the one that named a good file.
  const later = records(t, { note: 'kaizen:good.md', files: { 'lessons/good.md': LESSON }, ledger: [tddRow(), lessonRow('kaizen:gone.md')] });
  assert.deepEqual(said(later), file('the lesson file lessons/gone.md'));

  // A path that leaves lessons/, written out or through a link, is no lesson file, whatever it holds.
  assert.deepEqual(said(records(t, { note: 'kaizen:../CORE.md', files: { 'CORE.md': LESSON } })), file('the lesson file lessons/../CORE.md'));
  const linked = records(t, { note: 'kaizen:linked/x.md', files: { 'outside/x.md': LESSON } });
  fs.symlinkSync(path.join(linked.kaizen, 'outside'), path.join(linked.kaizen, 'lessons', 'linked'), 'junction');
  assert.deepEqual(said(linked), file('the lesson file lessons/linked/x.md'));

  // The refusal of such a path asks for another row, never for work on that file, and the name is judged before any file is
  // touched.
  const another = (name) => `task-close-check: ${reasonOf('F02', 'T1', `the lesson file ${name}`)}: record its lesson row again with a file that is inside lessons/`;
  refuses(linked, another('lessons/linked/x.md'));
  const leaving = records(t, { note: 'kaizen:../outside.md', files: { 'outside.md': LESSON } });
  const touched = path.join(leaving.base, 'touched.txt');
  const spy = path.join(leaving.base, 'spy.mjs');
  fs.writeFileSync(spy, `import fs from 'node:fs';
for (const name of ['realpathSync', 'statSync', 'readFileSync']) {
  const own = fs[name];
  fs[name] = Object.assign((file, ...rest) => {
    if (String(file).endsWith('outside.md')) fs.appendFileSync(${JSON.stringify(touched)}, name + ' ');
    return own(file, ...rest);
  }, own);
}
`);
  refuses(leaving, another('lessons/../outside.md'), { preload: spy });
  assert.equal(fs.existsSync(touched), false);

  // A file that is there and cannot be read is one line with the cause: no decision, no refusal and no word of its probe.
  const locked = records(t, { note: 'kaizen:good.md', files: { 'lessons/good.md': unprobed(LESSON) } });
  enforce(locked, RECORDS);
  const busy = path.join(locked.base, 'busy.mjs');
  fs.writeFileSync(busy, `import fs from 'node:fs';
const own = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  if (String(file).endsWith('good.md')) throw Object.assign(new Error('EBUSY: resource busy or locked, read'), { code: 'EBUSY' });
  return own(file, ...rest);
};
`);
  const unread = locked.stop({ preload: busy });
  ran(unread);
  assert.deepEqual(stderrLines(unread), [`task-close-check: close rule lesson-file failed for T1 in ${ALPHA}: EBUSY: resource busy or locked, read`]);
  assert.deepEqual(saidBy(locked, RECORDS), []);

  // With no KAIZEN_ROOT the lessons of the checkout the hook runs from are looked in.
  assert.deepEqual(said(records(t, { note: 'kaizen:none-such.md' }), { env: { KAIZEN_ROOT: undefined } }), file('the lesson file lessons/none-such.md'));
  // A long name is cut.
  assert.deepEqual(said(records(t, { note: `kaizen:${'a'.repeat(300)}` })), file(`the lesson file lessons/${'a'.repeat(112)}...`));

  // A name with what a shell reads is printed as quoted data.
  assert.deepEqual(said(records(t, { note: 'kaizen:a$b.md' })), file("the lesson file 'lessons/a\\x24b.md'"));

  refuses(records(t, { note: 'kaizen:gone.md' }), `task-close-check: ${reasonOf('F02', 'T1', 'the lesson file lessons/gone.md')}: complete lessons/gone.md as lessons/README.md says`);

  // With no lessons/ folder there is one line, no decision and no second line from the rule of the probe.
  const bareRoot = records(t, { note: 'kaizen:gone.md' });
  fs.rmdirSync(path.join(bareRoot.kaizen, 'lessons'));
  const r = bareRoot.stop();
  ran(r);
  assert.deepEqual(stderrLines(r), [`task-close-check: close rule lesson-file failed for T1 in ${ALPHA}: no lessons/ folder under the Kaizen root: set KAIZEN_ROOT to the Kaizen checkout`]);
  assert.deepEqual(saidBy(bareRoot, RECORDS), []);
});

test('records: lesson-file asks nothing of a lesson file that is there', (t) => {
  const windows = `\uFEFF${LESSON.replace(/\n/g, '\r\n')}`;
  // A byte order mark right before a needed line, and a value written below its key.
  const marked = '\uFEFF- Cue: a.\r\n- Evidence: b.\r\n- Probe result: c.\r\n';
  const listed = LESSON.replace(' no difference found.', '\n  - before: three.');
  for (const [note, text] of [['kaizen:good.md', LESSON], ['kaizen:lessons/good.md', LESSON], ['kaizen: good.md', windows], ['kaizen:good.md', marked], ['kaizen:good.md', listed]]) {
    asksNothing(records(t, { note, files: { 'lessons/good.md': text } }));
  }
  // A file name may begin with two dots.
  asksNothing(records(t, { note: 'kaizen:..good.md', files: { 'lessons/..good.md': LESSON } }));
  // A later row replaces the one that named no file.
  asksNothing(records(t, { note: 'kaizen:gone.md', files: { 'lessons/good.md': LESSON }, ledger: [tddRow(), lessonRow('kaizen:good.md')] }));
  // The same file under another name than the row gives is not there.
  assert.equal(said(records(t, { note: 'kaizen:other.md', files: { 'lessons/good.md': LESSON } })).length, 1);
});

test('records: lesson-file is quiet for a lesson of none, project or dropped', (t) => {
  for (const note of ['none', 'project:notes/rules.md', 'dropped:already written', undefined]) asksNothing(records(t, { note }));
  // Only the row of this task counts.
  asksNothing(records(t, { note: 'none', ledger: [tddRow(), lessonRow('kaizen:gone.md', 'T2')] }));
  assert.equal(said(records(t, { note: 'kaizen:notes/rules.md' })).length, 1);
});

test('records: lesson-probe names an adopted lesson with no probe result or no control run', (t) => {
  const probed = (text) => said(records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': text } }));
  const unmet = (what) => named('lesson-probe', 'F03', `lessons/x.md is adopted without ${what}`);
  const result = (value) => LESSON.replace(' no difference found.', value);
  const control = (line) => LESSON.replace('- Control: the same task without it.', line);
  assert.deepEqual(probed(unprobed(LESSON)), unmet('a probe result'));
  assert.deepEqual(probed(result('')), unmet('a probe result'));
  assert.deepEqual(probed(control('')), unmet('a control run'));
  assert.deepEqual(probed(control('- Control:')), unmet('a control run'));
  assert.deepEqual(probed(control('- Control: Not run.')), unmet('a control run'));
  assert.deepEqual(probed(unprobed(control(''))), unmet('a probe result and a control run'));
  // No letter case counts, and the last line of each key decides.
  const last = `${deferred}- decision: ADOPTED.\n`;
  assert.deepEqual(probed(last.replace('unprobed.', 'Unprobed.')), unmet('a probe result'));
  assert.deepEqual(probed(`\uFEFF${`${LESSON}- Probe result: unprobed.\n`.replace(/\n/g, '\r\n')}`), unmet('a probe result'));

  // The file is read once for each task, so that a save during the Stop cannot have both rules name it.
  const saved = records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': LESSON.replace('- Cue:', 'Cue:') } });
  const save = path.join(saved.base, 'save.mjs');
  fs.writeFileSync(save, `import fs from 'node:fs';
const own = fs.readFileSync;
let reads = 0;
fs.readFileSync = (file, ...rest) => {
  const text = own(file, ...rest);
  if (String(file).endsWith('x.md') && ++reads === 1) fs.writeFileSync(file, ${JSON.stringify(unprobed(LESSON))});
  return text;
};
`);
  assert.deepEqual(said(saved, { preload: save }), named('lesson-file', 'F02', 'lessons/x.md lacks - Cue:'));

  const open = records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': control('') } });
  refuses(open, `task-close-check: ${reasonOf('F03', 'T1', 'lessons/x.md is adopted without a control run')}: run its probe and control, then complete lessons/x.md as lessons/README.md says`);
});

test('records: lesson-probe asks nothing of a probed or a deferred lesson or of one with no probe line, and alone names an unprobed one that also lacks a line', (t) => {
  const answered = `${unprobed(LESSON)}- Probe result: found two more.\n`;
  for (const text of [LESSON, answered]) asksNothing(records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': text } }));
  assert.equal(said(records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': `${answered}- Control: not run.\n` } })).length, 1);

  const replaced = `${unprobed(LESSON)}- Decision: deferred (unprobed).\n`;
  for (const text of [deferred, replaced]) asksNothing(records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': text } }));
  const lacking = records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': unprobed(LESSON).replace('- Cue:', 'Cue:') } });
  assert.deepEqual(said(lacking), named('lesson-probe', 'F03', 'lessons/x.md is adopted without a probe result'));
  const unlisted = records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': LESSON.replace('- Probe result:', 'Probe result:') } });
  assert.deepEqual(said(unlisted), named('lesson-file', 'F02', 'lessons/x.md lacks - Probe result:'));
  assert.equal(said(records(t, { note: 'kaizen:x.md', files: { 'lessons/x.md': `${deferred}- Decision: adopted.\n` } })).length, 1);
});

test('records: tdd-row names a closed task with no tdd row and gives the command that records it', (t) => {
  const w = records(t, { ledger: [] });
  assert.deepEqual(said(w), named('tdd-row', 'F29', 'the tdd row'));
  const metrics = slashed(path.join(repo, 'tools', 'metrics', 'metrics.mjs'));
  const missing = reasonOf('F29', 'T1', 'the tdd row');
  refuses(w, `task-close-check: ${missing}: run node '${metrics}' record '${slashed(w.dir)}' tdd task='T1' red=<yes|no> green=<yes|no> tests_added=<n>`);
  // The command, filled in, records the row the rule looks for.
  const recorded = spawnSync(process.execPath, [metrics, 'record', w.dir, 'tdd', 'task=T1', 'red=yes', 'green=yes', 'tests_added=1'], { encoding: 'utf8', env: { ...isolated(w.base), KAIZEN_GUARD_HOME: w.home } });
  ran(recorded);
  silent(w.stop());

  // A folder name a shell acts on gets the name to fix, and no command.
  const unsafe = records(t, { ledger: [] });
  const beta = unsafe.item('002 - Be$ta', [row('T1')]);
  enforce(unsafe, RECORDS);
  const r = unsafe.stop({ calls: unsafe.closing(['T1'], beta) });
  ran(r, 2);
  const [line, ...others] = stderrLines(r);
  assert.deepEqual(others, []);
  assert.match(line, /^task-close-check: F29 of T1 in '002 - Be\\x24ta' missing: the tdd row: no command is printed, first fix the folder name in '.*002 - Be\\x24ta', which holds a character a shell reads$/);

  // So does a checkout in such a folder.
  const moved = records(t, { ledger: [] });
  const checkout = path.join(moved.base, 'Kaizen (2)');
  for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(repo, folder), path.join(checkout, folder), { recursive: true, filter: kept });
  moved.guards({ mode: 'enforce' });
  const there = moved.stop({ script: path.join(checkout, 'hooks', 'task-close-check', 'task-close-check.mjs') });
  ran(there, 2);
  assert.match(there.stderr, /missing: the tdd row: no command is printed, first fix the folder name in '.*Kaizen \\x282\\x29\/tools\/metrics\/metrics\.mjs', which holds a character a shell reads/);

  // So does an id that no row can be written under.
  const odd = records(t, { rows: [row("a'b")], ledger: [] });
  refuses(odd, `task-close-check: F29 of 'a\\x27b' in ${ALPHA} missing: the tdd row: no task id the ledger accepts: fix the id in its Task cell first`, { calls: odd.closing(["a'b"]) });
});

test('records: tdd-row asks nothing of a task with its tdd row', (t) => {
  asksNothing(records(t));
  assert.equal(said(records(t, { ledger: [tddRow('T2')] })).length, 1);
});

test('records: tdd-row is quiet for a task of type doc/method and for tdd: n/a in the Validator cell', (t) => {
  const typed = (type) => ({ kind: 'task', time: STAMP, task: 'T1', type });
  asksNothing(records(t, { ledger: [typed('doc/method')] }));
  const marked = (state) => row('T1', state, '2000-01-01', `\`npm test\`; tdd: n/a`);
  const excused = records(t, { rows: [marked('done')], ledger: [] });
  asksNothing(excused, { calls: [toolUse('Edit', { file_path: path.join(excused.dir, 'STATUS.md'), old_string: marked('pending'), new_string: marked('done') }), toolUse('mcp__engram__mem_save', { title: 'x' })] });
  assert.equal(said(records(t, { ledger: [typed('tool')] })).length, 1);
});

// The rules of board, memory and docs are those of the shipped table too: each case is about one of them.
const upkeep = (t, options) => {
  const w = world(t, options);
  return { ...w, stop: (stopOptions) => w.stop({ script: shipped, ...stopOptions }) };
};
// What one Stop in log mode records for the rule.
function heard(w, rule, options) {
  silent(w.stop(options));
  return saidBy(w, [rule]);
}
// In enforce mode, so that the rule cannot pass by only recording.
function mute(w, rule, options) {
  enforce(w, [rule]);
  silent(w.stop(options));
  assert.deepEqual(saidBy(w, [rule]), []);
}
function refusesWith(w, rule, lines, options) {
  enforce(w, [rule]);
  const r = w.stop(options);
  ran(r, 2);
  assert.deepEqual(stderrLines(r), lines);
}
// A call that the transcript shows as answered, or as ended in an error.
const answered = (name, input, { id = 'call', failed } = {}) => [toolUse(name, input, { id }), toolResult(id, failed)];

const PENDING = [row('T1', 'pending')];
const tagged = (subagent, name = 'Agent', extra) => toolUse(name, { description: '[T1] build the export', prompt: 'work', ...(subagent ? { subagent_type: subagent } : {}) }, extra);
const startLine = `task-close-check: ${reasonOf('F26', 'T1', 'the row in progress')}: set its row to in progress, with the skill table-tasks`;

test('upkeep: board-start names a task whose row still says pending after the session launched a worker for it', (t) => {
  const missing = named('board-start', 'F26', 'the row in progress');
  // An agent of a type that writes, or of none, and a new session, whatever its type: the tag stands in its title.
  const session = (input) => toolUse('mcp__ccd_session_mgmt__start_session', input);
  const launches = [tagged(), tagged('worker'), tagged('general-purpose', 'Task'), session({ title: '[T1] export' }), session({ title: '[T1] export', subagent_type: 'Explore' })];
  for (const call of launches) assert.deepEqual(heard(upkeep(t, { rows: PENDING }), 'board-start', { calls: [call] }), missing, call);
  // The state is read without its marks, signs and letter case.
  assert.deepEqual(heard(upkeep(t, { rows: [row('T1', '**Pending** ⏳')] }), 'board-start', { calls: [tagged()] }), missing);

  refusesWith(upkeep(t, { rows: PENDING }), 'board-start', [startLine], { calls: [tagged()] });
});

test('upkeep: board-start asks nothing once the row has left pending', (t) => {
  for (const state of ['in progress', '🔄 In progress', 'pending validation', 'done', 'blocked', 'partial']) {
    mute(upkeep(t, { rows: [row('T1', state)] }), 'board-start', { calls: [tagged('worker')] });
  }
});

test('upkeep: board-start is quiet for a launch that only reads, one of another session, and a tag in the prompt alone', (t) => {
  for (const type of ['Explore', 'Plan', 'local-docs-explorer', 'web-researcher', 'web-fetch']) {
    for (const name of ['Agent', 'Task']) mute(upkeep(t, { rows: PENDING }), 'board-start', { calls: [tagged(type, name)] });
  }
  mute(upkeep(t, { rows: PENDING }), 'board-start', { calls: [tagged('worker', 'Agent', COPIED)] });
  mute(upkeep(t, { rows: PENDING }), 'board-start', { calls: [toolUse('Agent', { description: 'build the export', prompt: '[T1] work' })] });
  mute(upkeep(t, { rows: [row('T1', 'in progress')] }), 'board-start', { calls: [tagged()] });
});

const SEARCH_COMMAND = 'call mem_search or mem_context for the item, or run the search command of tools/memory-fallback when the memory server is missing';
const searchLine = `task-close-check: ${reasonOf('F59', 'T1', 'a memory search')}: ${SEARCH_COMMAND}`;
// Calls the tool accepts.
const FALLBACK = 'node tools/memory-fallback/memory-fallback.mjs';
const SEARCH = `${FALLBACK} search --project demo export`;
const SAVE = `${FALLBACK} save --project demo --title export --type decision --content "the export"`;
const shellRun = (command, tool = 'Bash') => answered(tool, { command });

test('upkeep: memory-search names a task closed by a session with no memory search that answered', (t) => {
  const missing = named('memory-search', 'F59', 'a memory search');
  // A save is no search, and neither is a search that ended in an error, one of another session or one that a shell only runs
  // when the command before it fails.
  const others = [
    [],
    answered('mcp__engram__mem_search', { query: 'export' }, { failed: true }),
    answered('mcp__engram__mem_context', {}, { failed: true }),
    shellRun(SAVE),
    shellRun(`true || ${SEARCH}`),
    shellRun(`true || (${SEARCH})`),
    [toolUse('mcp__engram__mem_search', { query: 'export' }, { id: 'copy', ...COPIED }), toolResult('copy')],
  ];
  for (const calls of others) {
    const w = upkeep(t);
    assert.deepEqual(heard(w, 'memory-search', { calls: [...calls, ...w.closing(['T1'])] }), missing, calls.join());
  }
  refusesWith(upkeep(t), 'memory-search', [searchLine]);
});

test('upkeep: memory-search asks nothing after a search, a context call or a search of the memory fallback that answered', (t) => {
  const calls = [
    answered('mcp__engram__mem_search', { query: 'export' }),
    answered('mcp__engram__mem_context', {}),
    shellRun(SEARCH),
    shellRun(SEARCH, 'PowerShell'),
    shellRun(`cd . && ${SEARCH}`),
    shellRun(`${SEARCH} || true`),
    shellRun(`${SEARCH} | head -5`),
  ];
  for (const search of calls) {
    const w = upkeep(t);
    mute(w, 'memory-search', { calls: [...search, ...w.closing(['T1'])] });
  }
});

test('upkeep: memory-search is quiet for a session that closed nothing', (t) => {
  mute(upkeep(t), 'memory-search', { calls: [] });
  mute(upkeep(t, { rows: [row('T1', 'in progress')] }), 'memory-search', { calls: [toolUse('mcp__engram__mem_save', { title: 'x' })] });
});

const delivery = (task = 'T1', time = '2020-06-01T00:00:00.000Z', type = 'product feature') => ({ kind: 'task', time, task, type });
const toolTask = (task, time) => delivery(task, time, 'tool');
// A row written at the end of a task: its time says nothing of the start.
const late = (task, time) => ({ ...delivery(task, time), backfilled: 'yes' });
const closeRow = (task, time, extra) => ({ kind: 'close', time, task, ...extra });
const BEFORE = new Date('2019-06-01T00:00:00.000Z');
const BETWEEN = new Date('2020-01-01T00:00:00.000Z');
const AFTER = new Date('2021-01-01T00:00:00.000Z');
const NO_PAIR = 'a technical.md with its business.md under docs/, changed since the task started';
const oldPair = (pair, start = delivery().time) => `${NO_PAIR} at ${start}: the latest pair is of ${pair.toISOString()}`;
const asked = (what = NO_PAIR, task = 'T1') => [`docs-pair ${reasonOf('F65', task, what)}`];
const docsRefusal = (what = NO_PAIR, task = 'T1') => `task-close-check: ${reasonOf('F65', task, what)}: use the skill docs`;
const docsStep = (ids) => `close steps: ${ids}: docs: use the skill docs to write the technical and the business document of the topic.`;
const WITHOUT_DOCS = SKILLS.filter((skill) => skill !== 'docs');
// The documents of one folder of an item, each last changed at the time given.
function papers(dir, folder, changed = AFTER, names = ['technical.md', 'business.md']) {
  for (const name of names) {
    const file = path.join(dir, folder, name);
    put(file, 'text');
    fs.utimesSync(file, changed, changed);
  }
}

test('upkeep: docs-pair names a delivery and the last open task with no current pair, and leaves out the step docs only for a task it refuses', async (t) => {
  // In log mode the step is printed.
  const logged = upkeep(t, { rows: [row('T1'), row('T2')], ledger: [delivery(), delivery('T2', '2019-01-01T00:00:00.000Z', 'migration')] });
  papers(logged.dir, 'docs/auto/acme', BETWEEN);
  const both = logged.closing(['T1', 'T2']);
  const r = logged.stop({ calls: both, skills: WITHOUT_DOCS });
  ran(r);
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(r.stdout).hookSpecificOutput.additionalContext.split('\n'), [docsStep('T1, T2')]);
  assert.deepEqual(saidBy(logged, ['docs-pair']), asked(oldPair(BETWEEN)));

  // In enforce mode the refusal stands for the step of its task, and T2, whose pair is there, keeps its step.
  refusesWith(logged, 'docs-pair', [docsRefusal(oldPair(BETWEEN)), docsStep('T2')], { calls: both, skills: WITHOUT_DOCS });

  // The same id on the board of another item is another task, with its own step.
  const two = upkeep(t, { ledger: [delivery()] });
  const beta = two.item('002 - Beta', [row('T1')], [delivery()]);
  papers(beta, 'docs');
  refusesWith(two, 'docs-pair', [docsRefusal(), docsStep('T1')], { calls: [...two.closing(['T1']), ...two.closing(['T1'], beta)], skills: WITHOUT_DOCS });

  // The refusal of another rule leaves the step.
  refusesWith(upkeep(t, { ledger: [delivery()] }), 'memory-search', [searchLine, docsStep('T1')], { skills: WITHOUT_DOCS });

  // A migration is a delivery too, also while another row is open, and so is a type that a later row corrected.
  assert.deepEqual(heard(upkeep(t, { ledger: [delivery('T1', undefined, 'migration')] }), 'docs-pair'), asked());
  assert.deepEqual(heard(upkeep(t, { rows: [row('T1'), row('T2', 'pending')], ledger: [delivery()] }), 'docs-pair'), asked());
  assert.deepEqual(heard(upkeep(t, { rows: [row('T1'), row('T2', 'pending')], ledger: [toolTask('T1'), late('T1', '2021-01-01T00:00:00.000Z')] }), 'docs-pair'), asked());

  // So is the last open row of a board that has delivered one.
  assert.deepEqual(heard(upkeep(t, { rows: [row('T1'), row('T2', 'dropped')], ledger: [toolTask('T1'), delivery('T2')] }), 'docs-pair'), asked());

  // Of several tasks closed, the latest close row names that one. A row written afterwards says nothing of when it closed.
  const three = () => [row('T1'), row('T2'), row('T3')];
  const closes = [closeRow('T2', '2020-08-01T00:00:00.000Z'), closeRow('T1', '2020-07-01T00:00:00.000Z'), closeRow('T3', '2020-09-01T00:00:00.000Z', { backfilled: 'yes' })];
  const rows = upkeep(t, { rows: three(), ledger: [toolTask('T1'), toolTask('T2'), delivery('T3'), ...closes] });
  assert.deepEqual(heard(rows, 'docs-pair', { calls: rows.closing(['T1', 'T2']) }), asked(NO_PAIR, 'T2'));

  // With no close row the Stops tell it: each one saves which rows it saw open.
  const stops = upkeep(t, { rows: [row('T1'), row('T2', 'pending')], ledger: [toolTask('T1'), toolTask('T2'), delivery('T3')] });
  mute(stops, 'docs-pair');
  boardFile(stops.dir, [row('T1'), row('T2')]);
  const ended = { calls: stops.closing(['T1', 'T2']) };
  refusesWith(stops, 'docs-pair', [docsRefusal(NO_PAIR, 'T2')], ended);
  // The next Stop reads the row of the one before, which saw nothing open.
  refusesWith(stops, 'docs-pair', [docsRefusal(NO_PAIR, 'T2')], ended);

  // The refusals are told apart from their lines, also on a Stop that cannot refuse.
  const w = upkeep(t, { ledger: [delivery()] });
  const item = { dir: w.dir, name: ALPHA, cols: findColumns(board([row('T1')])), ledger: [delivery()], closed: ['T1'] };
  const { refused } = askRules({ rules: RULES.filter((rule) => rule.name === 'docs-pair'), items: [item], session: { workerStarts: [] }, refusing: false, modes: { modeOf: () => 'enforce', unknown: [] } });
  assert.deepEqual(refused, [{ dir: w.dir, id: 'T1', rule: 'docs-pair' }]);
});

test('upkeep: docs-pair asks nothing when a pair is as new as the start of the task, or when that start is not known and a pair exists', (t) => {
  const made = (write, options) => {
    const w = upkeep(t, { ledger: [delivery()], ...options });
    write(w.dir, w);
    return w;
  };
  // Right under docs/, two folders down, changed at the very start, and beside an old pair.
  for (const folder of ['docs', 'docs/auto/acme']) mute(made((dir) => papers(dir, folder)), 'docs-pair');
  mute(made((dir) => papers(dir, 'docs/auto', new Date(delivery().time))), 'docs-pair');
  mute(made((dir) => { papers(dir, 'docs/auto', BEFORE); papers(dir, 'docs/home'); }), 'docs-pair');

  const missing = (write, what, options) => assert.deepEqual(heard(made(write, options), 'docs-pair'), asked(what), String(write));
  missing((dir) => papers(dir, 'docs/auto', BEFORE), oldPair(BEFORE));
  missing((dir) => { papers(dir, 'docs/auto', AFTER, ['technical.md']); papers(dir, 'docs/auto', BEFORE, ['business.md']); }, oldPair(BEFORE));
  // The time told is that of the latest pair, and a pair is as old as the older of its two files.
  missing((dir) => {
    papers(dir, 'docs/auto', AFTER, ['technical.md']);
    papers(dir, 'docs/auto', BEFORE, ['business.md']);
    papers(dir, 'docs/home', BETWEEN);
  }, oldPair(BETWEEN));
  missing((dir) => { papers(dir, 'docs/auto', AFTER, ['technical.md']); papers(dir, 'docs/home', AFTER, ['business.md']); });
  missing((dir) => papers(dir, 'docs', AFTER, ['technical.md']));
  // The names are those the skill docs writes, and both are files in docs/ of the item.
  missing((dir) => papers(dir, 'docs', AFTER, ['Technical.md', 'Business.md']));
  missing((dir) => { papers(dir, 'docs', AFTER, ['technical.md']); fs.mkdirSync(path.join(dir, 'docs', 'business.md')); });
  missing((dir) => papers(dir, 'notes/auto'));
  // No link is followed, neither one under docs/ nor docs/ itself.
  missing((dir) => { papers(dir, 'elsewhere'); fs.mkdirSync(path.join(dir, 'docs')); fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, 'docs', 'linked'), 'junction'); });
  missing((dir) => { papers(dir, 'elsewhere'); fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, 'docs'), 'junction'); });

  // The start of a task is that of its first task row written before its end.
  const again = { ledger: [delivery('T1', '2019-01-01T00:00:00.000Z'), delivery('T1', '2020-06-01T00:00:00.000Z')] };
  mute(made((dir) => papers(dir, 'docs', BETWEEN), again), 'docs-pair');
  const corrected = { ledger: [toolTask('T1', '2019-01-01T00:00:00.000Z'), late('T1', '2021-01-01T00:00:00.000Z')] };
  mute(made((dir) => papers(dir, 'docs', BETWEEN), corrected), 'docs-pair');
  mute(made((dir) => papers(dir, 'docs', BEFORE), { ledger: [late('T1', '2021-01-01T00:00:00.000Z')] }), 'docs-pair');
  missing(() => {}, NO_PAIR, { ledger: [late('T1', '2021-01-01T00:00:00.000Z')] });

  // The last open row has its own start, also when it is no delivery: those of the deliveries say nothing of it.
  const lastRow = (...own) => ({ rows: [row('T1'), row('T2'), row('T3')], ledger: [...own, delivery('T2', '2018-01-01T00:00:00.000Z'), delivery('T3', '2019-01-01T00:00:00.000Z')] });
  missing((dir) => papers(dir, 'docs', BETWEEN), oldPair(BETWEEN), lastRow(toolTask('T1')));
  const later = { rows: [row('T1'), row('T2')], ledger: [toolTask('T1', '2019-01-01T00:00:00.000Z'), delivery('T2')] };
  mute(made((dir) => papers(dir, 'docs', BETWEEN), later), 'docs-pair');
  mute(made((dir) => papers(dir, 'docs', BEFORE), lastRow()), 'docs-pair');
  missing(() => {}, NO_PAIR, lastRow());

  // One walk of docs/ serves every task of an item, and each item has its own.
  const w = made((dir) => papers(dir, 'docs/auto', BEFORE), { rows: [row('T1'), row('T2')], ledger: [delivery(), delivery('T2')] });
  const beta = w.item('002 - Beta', [row('T1')], [delivery()]);
  papers(beta, 'docs');
  const walks = path.join(w.base, 'walks.txt');
  const spy = path.join(w.base, 'spy.mjs');
  fs.writeFileSync(spy, `import fs from 'node:fs';
const own = fs.readdirSync;
fs.readdirSync = (folder, ...rest) => {
  if (String(folder).endsWith('docs') && new Error().stack.includes('close-rules.mjs')) fs.appendFileSync(${JSON.stringify(walks)}, 'walk ');
  return own(folder, ...rest);
};
`);
  silent(w.stop({ calls: [...w.closing(['T1', 'T2']), ...w.closing(['T1'], beta)], preload: spy }));
  assert.deepEqual(saidBy(w, ['docs-pair']), [...asked(oldPair(BEFORE)), ...asked(oldPair(BEFORE), 'T2')]);
  assert.equal(fs.readFileSync(walks, 'utf8'), 'walk walk ');
});

test('upkeep: docs-pair is quiet for a task that is no delivery and did not end the board, and no rule of these asks an item with no board', (t) => {
  const open = (state, ledger = [toolTask('T1'), delivery('T2')]) => upkeep(t, { rows: [row('T1'), row('T2', state)], ledger });
  for (const state of ['pending', 'pending validation', 'blocked', 'partial']) mute(open(state), 'docs-pair');
  mute(upkeep(t, { rows: [row('T1'), row('T2', 'dropped')], ledger: [toolTask('T1')] }), 'docs-pair');
  mute(upkeep(t, { ledger: [delivery()] }), 'docs-pair', { calls: [] });

  // A type corrected away from a delivery no longer counts, for the task or for the board.
  const corrected = [delivery(), toolTask('T1', '2020-07-01T00:00:00.000Z')];
  mute(open('pending', corrected), 'docs-pair');
  mute(open('done', [toolTask('T1'), delivery('T2'), toolTask('T2', '2020-07-01T00:00:00.000Z')]), 'docs-pair');

  // A task closed before the last one of the board did not end it.
  const earlier = [toolTask('T1'), delivery('T3'), closeRow('T1', '2020-07-01T00:00:00.000Z'), closeRow('T2', '2020-08-01T00:00:00.000Z')];
  mute(open('done', earlier), 'docs-pair');

  // A Change has no board: alone, and beside an item that has one.
  const rules = ['board-start', 'memory-search', 'docs-pair'];
  const alone = upkeep(t, { ledger: [delivery()] });
  fs.rmSync(path.join(alone.dir, 'STATUS.md'));
  enforce(alone, rules);
  silent(alone.stop({ calls: [tagged()] }));
  assert.deepEqual(saidBy(alone, rules), []);

  const beside = upkeep(t, { rows: [row('T1'), row('T2', 'pending')], ledger: [delivery()] });
  const change = beside.item('002 - Beta', [row('T1')], [delivery()]);
  fs.rmSync(path.join(change, 'STATUS.md'));
  enforce(beside, rules);
  const r = beside.stop({ calls: [...beside.closing(['T1']), launch('[T2] build the import')] });
  ran(r, 2);
  assert.deepEqual(stderrLines(r), [searchLine, docsRefusal(), `task-close-check: ${reasonOf('F26', 'T2', 'the row in progress')}: set its row to in progress, with the skill table-tasks`]);
});
