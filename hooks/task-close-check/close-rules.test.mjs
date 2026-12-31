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
import { shellWord, tierOf } from '../../tools/compliance/compliance.mjs';
import { rowsWritten } from '../../tools/compliance/close-steps.mjs';
import { readLedger } from '../../tools/metrics/ledger.mjs';
import { askRules, placeOfSave, RULES, sessionFacts } from './close-rules.mjs';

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
  assert.deepEqual(Object.keys(listed), ['close-check', 'worker-report', 'approve-work', 'session-check']);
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

// The rules of the audits are those of the shipped table too: each case is about one of them.
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
const RISK_TIER = slashed(path.join(repo, 'tools', 'risk-tier', 'risk-tier.mjs'));
// A done row that names what was delivered, and more words of its Detail cell.
const shippedRow = (sha = SHA, id = 'T1', more = '') => `| ${id} Export | done | \`npm test\` | delivered: ${sha}${more} | 2000-01-01 |`;
const taskRow = (extra, task = 'T1') => ({ kind: 'task', time: STAMP, task, type: 'tool', ...extra });
const correction = (task = 'T1') => ({ kind: 'correction', time: STAMP, task, round: 2 });
const gate = (status = 'PASS', candidate = SHA, blocking = status === 'FAIL' ? 'yes' : 'no') => ['# Report', '', '```kaizen-gate', `status: ${status}`, `blocking: ${blocking}`, `blockers: ${blocking === 'yes' ? 'F1' : 'none'}`, `candidate: ${candidate}`, 'suggested_next: none', '```', ''].join('\n');
const report = (w, name, text = gate()) => put(path.join(w.dir, 'audits', name), text);
const tierPath = (w, id = 'T1') => path.join(w.dir, 'audits', `${id}-tier.txt`);
const tierLine = (what, id = 'T1') => `tier-file ${reasonOf('F33', id, `the tier file audits/${id}-tier.txt, not written: ${what}`)}`;
const NO_BASE = 'no recorded base';
const NO_FOLDER = 'no folder of the session with both commits';
const NO_TIME = 'the time was over';
const inGit = (folder) => toolUse('Bash', { command: 'git status' }, { cwd: folder });
// What a Stop of a session records that closed T1 and ran git in these folders.
const gitIn = (w, folders, ids = ['T1']) => ({ calls: [...w.closing(ids), ...folders.map(inGit)] });
const tierRefusal = (w, what, { base = '<base>', head = SHA, id = 'T1', high = '' } = {}) => `task-close-check: ${reasonOf('F33', id, `the tier file audits/${id}-tier.txt, not written: ${what}`)}: run node '${RISK_TIER}' --repo <repo> --base ${base} --head ${head}${high} and save its output in '${slashed(tierPath(w, id))}' with one more line: repo <repo> base ${base}`;

// A throwaway repository: a base commit, then one docs change, then one code change.
function repository(w, name = 'repo') {
  const folder = path.join(w.base, name);
  const config = path.join(w.base, 'gitconfig');
  fs.writeFileSync(config, '');
  const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: folder, encoding: 'utf8', env: { ...process.env, ...env } });
    ran(r);
    return r.stdout.trim();
  };
  const commit = (file) => {
    put(path.join(folder, file), `${name} ${file}\n`);
    git('add', file);
    git('commit', '--quiet', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  fs.mkdirSync(folder);
  git('init', '--quiet');
  return { folder, env, base: commit('README.md'), docs: commit('notes.md'), code: commit('export.mjs') };
}

// Records each run of the risk tier the hook starts, and each file call on a path that holds the mark. after runs when such a
// child has ended.
function spy(w, after = '') {
  const calls = path.join(w.base, 'calls.txt');
  const preload = path.join(w.base, 'spy.mjs');
  fs.writeFileSync(preload, `import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const append = fs.appendFileSync;
const spawn = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => {
  const tier = String(args?.[0]).endsWith('risk-tier.mjs');
  if (tier) append(${JSON.stringify(calls)}, 'spawn ' + args[args.indexOf('--repo') + 1] + '\\n');
  const result = spawn(command, args, options);
  if (tier) { ${after} }
  return result;
};
for (const name of ['statSync', 'lstatSync', 'existsSync', 'readdirSync', 'realpathSync']) {
  const own = fs[name];
  fs[name] = Object.assign((file, ...rest) => {
    if (String(file).includes('no-such-distro') && new Error().stack.includes('close-rules.mjs')) append(${JSON.stringify(calls)}, name + '\\n');
    return own(file, ...rest);
  }, own);
}
syncBuiltinESMExports();
`);
  return { preload, seen: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []) };
}

// Counts the computations of a tier that the hook makes itself: each one starts by asking git for the top of the repository.
function counting(w) {
  const calls = path.join(w.base, 'computed.txt');
  const preload = path.join(w.base, 'counting.mjs');
  fs.writeFileSync(preload, `import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => {
  if (command === 'git' && args.includes('--show-toplevel')) fs.appendFileSync(${JSON.stringify(calls)}, '.');
  return spawn(command, args, options);
};
syncBuiltinESMExports();
`);
  return { preload, taken: () => { const seen = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').length : 0; fs.rmSync(calls, { force: true }); return seen; } };
}

// A task T1 delivered at one commit of a throwaway repository, with its base and risk on the ledger.
function delivered(t, change = 'code', ledger = (base) => [taskRow({ base, risk: 'normal' })]) {
  const w = upkeep(t, { rows: [shippedRow('0000000')] });
  const git = repository(w);
  boardFile(w.dir, [shippedRow(git[change])]);
  fs.appendFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), ledger(git.base).map((x) => `${JSON.stringify(x)}\n`).join(''));
  return { w, git, options: { ...gitIn(w, [git.folder]), env: git.env } };
}
const folderIn = (w, name) => {
  const folder = path.join(w.base, name);
  fs.mkdirSync(folder);
  return folder;
};
// One Stop that the rule of the tier file refuses, with these lines alone.
function refused(w, lines, options) {
  const r = w.stop(options);
  ran(r, 2);
  assert.deepEqual(stderrLines(r), lines);
}
// A report that is a link to a good one; false where this account cannot link a file.
function linkedReport(w, name, text) {
  const target = path.join(w.base, `target-${name}`);
  fs.writeFileSync(target, text);
  try {
    fs.rmSync(path.join(w.dir, 'audits', name), { force: true });
    fs.symlinkSync(target, path.join(w.dir, 'audits', name), 'file');
  } catch (err) {
    if (err.code === 'EPERM') return false;
    throw err;
  }
  return true;
}

// A git that never answers, first on PATH. It ends when the case tells it to, and by itself after 30 s.
function hangingGit(w) {
  const bin = path.join(w.base, 'bin');
  fs.mkdirSync(bin);
  const end = path.join(w.base, 'end-git');
  const env = Object.fromEntries(Object.keys(process.env).filter((key) => key.toUpperCase() === 'PATH').map((key) => [key, undefined]));
  env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  if (process.platform === 'win32') {
    // Only an .exe is started by its bare name: a copy of node, which the preload holds.
    fs.copyFileSync(process.execPath, path.join(bin, 'git.exe'));
    const preload = path.join(w.base, 'hang.cjs');
    fs.writeFileSync(preload, `const fs = require('fs');
if (/^git(\\.exe)?$/i.test(require('path').basename(process.execPath))) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 300 && !fs.existsSync(${JSON.stringify(end)}); i++) Atomics.wait(pause, 0, 0, 100);
  process.exit(1);
}
`);
    env.NODE_OPTIONS = `--require "${slashed(preload)}"`;
  } else {
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ni=0\nwhile [ $i -lt 300 ] && [ ! -e '${end}' ]; do sleep 0.1; i=$((i+1)); done\nexit 1\n`, { mode: 0o755 });
  }
  return { env, stop: () => { fs.writeFileSync(end, ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); } };
}

test('audits: tier-file names a delivered task whose tier file it cannot write, says why and gives the command', (t) => {
  // No recorded base: no process is started. A task row with no base is no base either.
  const bare = upkeep(t, { rows: [shippedRow()], ledger: [taskRow()] });
  const first = spy(bare);
  assert.deepEqual(heard(bare, 'tier-file', { ...gitIn(bare, [bare.base]), preload: first.preload }), [tierLine(NO_BASE)]);
  assert.deepEqual(first.seen(), []);
  assert.equal(fs.existsSync(tierPath(bare)), false);
  refusesWith(bare, 'tier-file', [tierRefusal(bare, NO_BASE)], gitIn(bare, [bare.base]));
  const risky = upkeep(t, { rows: [shippedRow()], ledger: [taskRow({ risk: 'high' })] });
  enforce(risky, ['tier-file']);
  assert.ok(stderrLines(risky.stop(gitIn(risky, []))).includes(tierRefusal(risky, NO_BASE, { high: ' --raise high' })));

  // The session ran git in no folder that holds both commits.
  const away = upkeep(t, { rows: [shippedRow()], ledger: [taskRow({ base: OTHER })] });
  assert.deepEqual(heard(away, 'tier-file', gitIn(away, [away.base])), [tierLine(NO_FOLDER)]);
  assert.equal(fs.existsSync(tierPath(away)), false);
  refusesWith(away, 'tier-file', [tierRefusal(away, NO_FOLDER, { base: OTHER })], gitIn(away, []));

  // A WSL folder is left out before any process or file call.
  for (const share of ['//wsl.localhost/kaizen-no-such-distro/repo', '//wsl$/kaizen-no-such-distro/repo', '\\\\wsl.localhost\\kaizen-no-such-distro\\repo']) {
    const wsl = upkeep(t, { rows: [shippedRow()], ledger: [taskRow({ base: OTHER })] });
    const watched = spy(wsl);
    assert.deepEqual(heard(wsl, 'tier-file', { ...gitIn(wsl, [share]), preload: watched.preload }), [tierLine(NO_FOLDER)]);
    assert.deepEqual(watched.seen(), [], share);
  }

  // Nothing is written through an audits/ folder that is a link.
  const linked = upkeep(t, { rows: [shippedRow()] });
  const git = repository(linked);
  boardFile(linked.dir, [shippedRow(git.docs)]);
  fs.appendFileSync(path.join(linked.dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify(taskRow({ base: git.base }))}\n`);
  const elsewhere = path.join(linked.base, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.rmSync(path.join(linked.dir, 'audits'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(linked.dir, 'audits'), 'junction');
  linked.stop({ ...gitIn(linked, [git.folder]), env: git.env });
  assert.deepEqual(saidBy(linked, ['tier-file']), [tierLine('audits/ is a link')]);
  assert.deepEqual(fs.readdirSync(elsewhere), []);

  // Every folder of every task shares one limit: a git that hangs ends the first run, and no other one starts.
  const slow = upkeep(t, { rows: [shippedRow(SHA, 'T1'), shippedRow(SHA, 'T2')], ledger: [taskRow({ base: OTHER }), taskRow({ base: OTHER }, 'T2')] });
  const other = path.join(slow.base, 'two');
  const third = path.join(slow.base, 'three');
  for (const folder of [other, third]) fs.mkdirSync(folder);
  const counted = spy(slow);
  const hung = hangingGit(slow);
  enforce(slow, ['tier-file']);
  try {
    const from = Date.now();
    const r = slow.stop({ ...gitIn(slow, [other, third], ['T1', 'T2']), preload: counted.preload, env: hung.env });
    const took = Date.now() - from;
    ran(r, 2);
    assert.deepEqual(stderrLines(r), [tierRefusal(slow, NO_TIME, { base: OTHER }), tierRefusal(slow, NO_TIME, { base: OTHER, id: 'T2' })]);
    assert.deepEqual(counted.seen(), [`spawn ${slashed(other)}`]);
    assert.ok(took >= 4500 && took < 10000, `took ${took} ms`);
  } finally {
    hung.stop();
  }

  // A run that failed is not started again in the session, and the rule says the same at the next Stop.
  const twice = upkeep(t, { rows: [shippedRow()], ledger: [taskRow({ base: OTHER })] });
  const once = spy(twice);
  enforce(twice, ['tier-file']);
  for (let stop = 0; stop < 2; stop++) refused(twice, [tierRefusal(twice, NO_FOLDER, { base: OTHER })], { ...gitIn(twice, [twice.base]), preload: once.preload });
  assert.deepEqual(once.seen(), [`spawn ${slashed(twice.base)}`]);

  // One the limit ended is remembered only when it had the whole limit, not what another run left of it.
  const cut = upkeep(t, { rows: [shippedRow()], ledger: [taskRow({ base: OTHER })] });
  const [one, two] = [folderIn(cut, 'one'), folderIn(cut, 'two')];
  const late = spy(cut, `if (args.includes(${JSON.stringify(slashed(two))})) result.error = { code: 'ETIMEDOUT' };`);
  enforce(cut, ['tier-file']);
  let before = 0;
  for (const started of [[one, two], [two], []]) {
    refused(cut, [tierRefusal(cut, NO_TIME, { base: OTHER })], { ...gitIn(cut, [one, two]), preload: late.preload });
    assert.deepEqual(late.seen().slice(before), started.map((folder) => `spawn ${slashed(folder)}`));
    before = late.seen().length;
  }

  // The limit counts the time of the runs alone: a slow git of the hook itself takes nothing from the next task.
  const busy = upkeep(t, { rows: [shippedRow('0000000', 'T1'), shippedRow('0000000', 'T2')] });
  const low = repository(busy);
  boardFile(busy.dir, [shippedRow(low.docs, 'T1'), shippedRow(low.docs, 'T2')]);
  fs.appendFileSync(path.join(busy.dir, 'metrics', 'ledger.jsonl'), ['T1', 'T2'].map((id) => `${JSON.stringify(taskRow({ base: low.base, risk: 'normal' }, id))}\n`).join(''));
  for (const id of ['T1', 'T2']) report(busy, `${id}-validator.md`, gate('PASS', low.docs));
  const slowed = spy(busy, `if (!globalThis.slowed) {
    globalThis.slowed = true;
    const next = childProcess.spawnSync;
    childProcess.spawnSync = (name, ...more) => {
      if (name === 'git' && !globalThis.paused) { globalThis.paused = true; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5500); }
      return next(name, ...more);
    };
    syncBuiltinESMExports();
  }`);
  mute(busy, 'tier-file', { ...gitIn(busy, [low.folder], ['T1', 'T2']), preload: slowed.preload, env: low.env });
  for (const id of ['T1', 'T2']) assert.match(fs.readFileSync(tierPath(busy, id), 'utf8'), /^TIER low /);

  // An audits/ folder that turns into a link while the tier is computed gets nothing written through it.
  const swapped = delivered(t);
  const outside = folderIn(swapped.w, 'outside');
  const audits = JSON.stringify(path.join(swapped.w.dir, 'audits'));
  const swap = spy(swapped.w, `fs.rmSync(${audits}, { recursive: true }); fs.symlinkSync(${JSON.stringify(outside)}, ${audits}, 'junction');`);
  swapped.w.stop({ ...swapped.options, preload: swap.preload });
  assert.deepEqual(saidBy(swapped.w, ['tier-file']), [tierLine('audits/ is a link')]);
  assert.deepEqual(fs.readdirSync(outside), []);

  // A write that fails half way leaves no file, so that the next Stop writes it.
  const full = delivered(t);
  const disk = path.join(full.w.base, 'full.mjs');
  fs.writeFileSync(disk, `import fs from 'node:fs';
const open = fs.openSync;
const write = fs.writeFileSync;
const tiers = new Set();
fs.openSync = (file, ...rest) => {
  const fd = open(file, ...rest);
  if (String(file).endsWith('-tier.txt')) tiers.add(fd);
  return fd;
};
fs.writeFileSync = (file, data, options) => {
  if (!tiers.has(file) && !String(file).endsWith('-tier.txt')) return write(file, data, options);
  write(file, 'TIER medi', options);
  throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
};
`);
  const failed = full.w.stop({ ...full.options, preload: disk });
  ran(failed);
  assert.ok(stderrLines(failed).includes(`task-close-check: close rule tier-file failed for T1 in ${ALPHA}: ENOSPC: no space left on device, write`), failed.stderr);
  assert.equal(fs.existsSync(tierPath(full.w)), false);
  mute(full.w, 'tier-file', full.options);
  assert.match(fs.readFileSync(tierPath(full.w), 'utf8'), /^TIER medium /);
});

test('audits: tier-file is written by the hook from the folder of the session that holds both commits, and tierOf reads it as the tier of the change', (t) => {
  const written = (change, { risk = 'normal', mode = 'log', noAudits = false, head } = {}) => {
    const w = upkeep(t, { rows: [shippedRow('0000000')] });
    const git = repository(w);
    const stranger = repository(w, 'stranger');
    const sha = head ?? git[change];
    boardFile(w.dir, [shippedRow(sha)]);
    fs.appendFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify(taskRow({ base: git.base, risk }))}\n`);
    if (noAudits) fs.rmSync(path.join(w.dir, 'audits'), { recursive: true });
    else report(w, 'T1-validator.md', gate('PASS', git[change]));
    if (mode === 'enforce') enforce(w, ['tier-file']);
    // A folder that is not there, a file, one with no commits and a repository of another history stand before the right one.
    const folders = [path.join(w.base, 'gone'), path.join(w.base, 'gitconfig'), w.base, stranger.folder, git.folder, stranger.folder];
    // With no audits/ folder the hook also refuses for the reports, which is not this rule.
    ran(w.stop({ ...gitIn(w, folders), env: git.env }), noAudits ? 2 : 0);
    assert.deepEqual(saidBy(w, ['tier-file']), []);
    const text = fs.readFileSync(tierPath(w), 'utf8');
    const lines = text.split('\n');
    assert.equal(lines.at(-1), '');
    assert.equal(lines.at(-2), `repo ${slashed(git.folder)} base ${git.base}`);
    return { lines, read: tierOf(w.dir, 'T1', shippedRow(sha), readLedger(w.dir).rows), git };
  };
  const docs = written('docs');
  assert.equal(docs.lines[0], `TIER low candidate ${docs.git.docs}`);
  assert.deepEqual(docs.read, { tier: 'low', hasFile: true });
  const code = written('code', { mode: 'enforce' });
  assert.equal(code.lines[0], `TIER medium candidate ${code.git.code}`);
  assert.deepEqual(code.read, { tier: 'medium', hasFile: true });
  const high = written('docs', { risk: 'high', mode: 'enforce' });
  assert.equal(high.lines[0], `TIER high candidate ${high.git.docs}`);
  assert.ok(high.lines.includes('reason: raised by plan'));
  assert.deepEqual(high.read, { tier: 'high', hasFile: true });
  // The audits folder is made when it is missing.
  assert.equal(written('code', { noAudits: true }).read.tier, 'medium');

  // A low that tierOf would reject is not written, and the rule says nothing of it: no risk recorded, or recorded only in a
  // later task row than the one tierOf reads.
  for (const rows of [(base) => [taskRow({ base })], (base) => [taskRow(), taskRow({ base, risk: 'normal' })]]) {
    const { w, git, options } = delivered(t, 'docs', rows);
    report(w, 'T1-validator.md', gate('PASS', git.docs));
    mute(w, 'tier-file', options);
    assert.equal(fs.existsSync(tierPath(w)), false);
    assert.deepEqual(tierOf(w.dir, 'T1', shippedRow(git.docs), readLedger(w.dir).rows), { tier: 'medium', hasFile: false });
  }
  // A validator report that arrives later is enough, with no second run of the tool. A later Stop proves the low file once.
  const late = delivered(t, 'docs');
  const runs = spy(late.w);
  mute(late.w, 'tier-file', { ...late.options, preload: runs.preload });
  assert.equal(fs.existsSync(tierPath(late.w)), false);
  report(late.w, 'T1-validator.md', gate('PASS', late.git.docs));
  mute(late.w, 'tier-file', { ...late.options, preload: runs.preload });
  assert.match(fs.readFileSync(tierPath(late.w), 'utf8'), /^TIER low /);
  assert.equal(runs.seen().length, 1);
  const proofs = counting(late.w);
  mute(late.w, 'tier-file', { ...late.options, preload: proofs.preload });
  assert.equal(proofs.taken(), 1);

  // The base is that of the first task row of the id that has one. The child of the hook never fetches and never asks.
  const based = delivered(t, 'code', () => []);
  const rows = [taskRow({ base: OTHER }, 'T2'), taskRow(), taskRow({ base: based.git.base }), taskRow({ base: based.git.docs })];
  fs.appendFileSync(path.join(based.w.dir, 'metrics', 'ledger.jsonl'), rows.map((x) => `${JSON.stringify(x)}\n`).join(''));
  const given = path.join(based.w.base, 'given.json');
  const told = spy(based.w, `fs.writeFileSync(${JSON.stringify(given)}, JSON.stringify([options.env?.GIT_NO_LAZY_FETCH, options.env?.GIT_TERMINAL_PROMPT]));`);
  mute(based.w, 'tier-file', { ...based.options, preload: told.preload });
  assert.equal(fs.readFileSync(tierPath(based.w), 'utf8').split('\n').at(-2), `repo ${slashed(based.git.folder)} base ${based.git.base}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(given, 'utf8')), ['1', '0']);

  // A branch named like the short commit gives another commit's tier: that folder is passed over.
  const named = delivered(t, 'docs');
  const short = named.git.docs.slice(0, 7);
  const twin = path.join(named.w.base, 'twin');
  fs.cpSync(named.git.folder, twin, { recursive: true });
  ran(spawnSync('git', ['branch', short, named.git.code], { cwd: twin, encoding: 'utf8', env: { ...process.env, ...named.git.env } }));
  boardFile(named.w.dir, [shippedRow(short)]);
  report(named.w, 'T1-validator.md', gate('PASS', named.git.docs));
  mute(named.w, 'tier-file', { ...gitIn(named.w, [twin, named.git.folder]), env: named.git.env });
  const lines = fs.readFileSync(tierPath(named.w), 'utf8').split('\n');
  assert.deepEqual([lines[0], lines.at(-2)], [`TIER low candidate ${named.git.docs}`, `repo ${slashed(named.git.folder)} base ${named.git.base}`]);
});

test('audits: tier-file of a range that moves a submodule runs no command of the repository', (t) => {
  const w = upkeep(t, { rows: [shippedRow('0000000')] });
  const git = repository(w);
  const at = (folder, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: folder, encoding: 'utf8', env: { ...process.env, ...git.env } });
    ran(r);
    return r.stdout.trim();
  };
  const sm = path.join(git.folder, 'sm');
  fs.mkdirSync(sm);
  at(sm, 'init', '--quiet');
  const move = (text) => {
    put(path.join(sm, 'a.txt'), text);
    at(sm, 'add', 'a.txt');
    at(sm, 'commit', '--quiet', '-m', text);
    at(git.folder, 'add', 'sm');
    at(git.folder, 'commit', '--quiet', '-m', text);
    return at(git.folder, 'rev-parse', 'HEAD');
  };
  const base = move('one');
  const sha = move('two');
  boardFile(w.dir, [shippedRow(sha)]);
  fs.appendFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify(taskRow({ base, risk: 'normal' }))}\n`);
  report(w, 'T1-validator.md', gate('PASS', sha));
  const mark = path.join(w.base, 'monitor.ran');
  at(git.folder, 'config', 'core.fsmonitor', `echo ran >> '${slashed(mark)}'`);
  ran(w.stop({ ...gitIn(w, [git.folder]), env: git.env }), 0);
  assert.match(fs.readFileSync(tierPath(w), 'utf8'), /^TIER \w+ candidate /);
  assert.ok(!fs.existsSync(mark), 'the repository ran its own command');
  at(git.folder, 'status', '--porcelain');
  assert.ok(fs.existsSync(mark), 'the control: git alone runs it');
});

test('audits: tier-file is quiet for a task whose row names no single delivered commit', (t) => {
  for (const cell of ['note', `delivered: ${SHA}${SHA.slice(0, 24)}`, `delivered: ${SHA}, delivered: ${OTHER}`, 'delivered: 0123456 and delivered: 0123456', 'delivered: abc123']) {
    const w = upkeep(t, { rows: [`| T1 Export | done | \`npm test\` | ${cell} | 2000-01-01 |`], ledger: [taskRow({ base: OTHER })] });
    const watched = spy(w);
    mute(w, 'tier-file', { ...gitIn(w, [w.base]), preload: watched.preload });
    assert.deepEqual(watched.seen(), [], cell);
    assert.equal(fs.existsSync(tierPath(w)), false);
  }
});

test('audits: an existing tier file is never rewritten, whatever it says', (t) => {
  const run = (make, after) => {
    const w = upkeep(t, { rows: [shippedRow('0000000')] });
    const git = repository(w);
    boardFile(w.dir, [shippedRow(git.code)]);
    fs.appendFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify(taskRow({ base: git.base }))}\n`);
    make(w);
    const watched = spy(w, after?.(w));
    mute(w, 'tier-file', { ...gitIn(w, [git.folder]), preload: watched.preload, env: git.env });
    return { w, seen: watched.seen(), git };
  };
  const texts = ['', 'nonsense', `TIER low candidate ${SHA}\nrepo /nowhere base ${SHA}\n`, `TIER high candidate ${OTHER}\n`];
  for (const text of texts) {
    const { w, seen } = run((one) => fs.writeFileSync(tierPath(one), text));
    assert.equal(fs.readFileSync(tierPath(w), 'utf8'), text);
    assert.deepEqual(seen, []);
  }
  const linked = run((w) => {
    const target = path.join(w.base, 'target');
    fs.mkdirSync(target);
    fs.symlinkSync(target, tierPath(w), 'junction');
  });
  assert.equal(fs.lstatSync(tierPath(linked.w)).isSymbolicLink(), true);
  assert.deepEqual(linked.seen, []);
  assert.deepEqual(fs.readdirSync(path.join(linked.w.base, 'target')), []);
  const folder = run((w) => fs.mkdirSync(tierPath(w)));
  assert.deepEqual(folder.seen, []);
  // One written meanwhile, by another session, counts as there.
  const raced = run(() => {}, (w) => `fs.writeFileSync(${JSON.stringify(tierPath(w))}, 'theirs');`);
  assert.equal(raced.seen.length, 1);
  assert.equal(fs.readFileSync(tierPath(raced.w), 'utf8'), 'theirs');
});

test('audits: a tier that cannot be computed is never low, and nothing is written for it', (t) => {
  const stopped = ({ risk, head, base }) => {
    const w = upkeep(t, { rows: [shippedRow('0000000')] });
    const git = repository(w);
    const sha = head(git);
    boardFile(w.dir, [shippedRow(sha)]);
    fs.appendFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify(taskRow({ base: base?.(git), risk }))}\n`);
    // Folders that do not hold the change stand around the one that does: what it says wins.
    silent(w.stop({ ...gitIn(w, [w.base, git.folder, w.home]), env: git.env }));
    assert.equal(fs.existsSync(tierPath(w)), false);
    return { tier: tierOf(w.dir, 'T1', shippedRow(sha), readLedger(w.dir).rows), said: saidBy(w, ['tier-file', 'panel']) };
  };
  const panel = `panel ${reasonOf('F36', 'T1', 'a panel report with a gate block: audits/T1-panel.md, or three audits/T1-panel-<lens>.md')}`;
  // A commit that is not there, a base that is not before the head and a change with nothing to judge.
  const cases = [
    [{ head: () => SHA, base: (git) => git.base }, NO_FOLDER],
    [{ head: (git) => git.docs, base: (git) => git.code }, 'the risk tier says base is not an ancestor of head'],
    [{ head: (git) => git.base, base: (git) => git.base }, 'the risk tier says nothing to judge'],
  ];
  for (const [options, why] of cases) {
    const medium = stopped({ risk: 'normal', ...options });
    assert.deepEqual(medium.tier, { tier: 'medium', hasFile: false });
    assert.deepEqual(medium.said, [tierLine(why)]);
    const high = stopped({ risk: 'high', ...options });
    assert.deepEqual(high.tier, { tier: 'high', hasFile: false });
    assert.deepEqual(high.said, [tierLine(why), panel]);
  }
  const unbased = stopped({ risk: 'high', head: (git) => git.docs });
  assert.deepEqual(unbased.tier, { tier: 'high', hasFile: false });
  assert.deepEqual(unbased.said, [tierLine(NO_BASE), panel]);

  // Of a longer error, the first line alone is told, cut short and as data when a shell would read it.
  const loud = delivered(t);
  const error = `git diff failed: $(x) ${'y'.repeat(200)}`;
  const speaking = spy(loud.w, `result.status = 1; result.stderr = ${JSON.stringify(`${error}\nsecond line\n`)};`);
  assert.deepEqual(heard(loud.w, 'tier-file', { ...loud.options, preload: speaking.preload }), [tierLine(`the risk tier says ${shellWord(error.slice(0, 120))}`)]);

  // A low file whose repository cannot be proven is computed once in a Stop, the failure too.
  const unproven = delivered(t, 'docs');
  fs.writeFileSync(tierPath(unproven.w), `TIER low candidate ${unproven.git.docs}\nrepo ${slashed(unproven.w.base)} base ${unproven.git.base}\n`);
  report(unproven.w, 'T1-validator.md', gate('PASS', unproven.git.docs));
  const proofs = counting(unproven.w);
  for (let stop = 0; stop < 2; stop++) {
    unproven.w.stop({ ...unproven.options, preload: proofs.preload });
    assert.equal(proofs.taken(), 1);
  }
});

const PANEL = 'a panel report with a gate block: audits/T1-panel.md, or three audits/T1-panel-<lens>.md';
const panelLine = [`panel ${reasonOf('F36', 'T1', PANEL)}`];
const panelRefusal = `task-close-check: ${reasonOf('F36', 'T1', PANEL)}: run the risk panel with the critic agent, as the skill requesting-code-review says, and save its report as audits/T1-panel.md`;
const highTask = (t, options) => upkeep(t, { ledger: [taskRow({ risk: 'high' })], ...options });
const lenses = (w, names = ['correctness', 'security', 'tests']) => names.forEach((lens) => report(w, `T1-panel-${lens}.md`));

test('audits: panel names a task at tier high with no panel report that has a gate block', (t) => {
  const said = (make, options) => {
    const w = highTask(t, options);
    make(w);
    return heard(w, 'panel');
  };
  assert.deepEqual(said(() => {}), panelLine);
  assert.deepEqual(said(() => {}, { rows: [row('T1', 'done', '2000-01-01', '`npm test`; risk high')], ledger: [] }), panelLine);
  // The tier file the hook or the hub wrote says high.
  assert.deepEqual(said((w) => fs.writeFileSync(tierPath(w), `TIER high candidate ${SHA}\n`), { ledger: [] }), panelLine);
  assert.deepEqual(said((w) => report(w, 'T1-panel.md', 'no block')), panelLine);
  assert.deepEqual(said((w) => report(w, 'T1-panel.md', gate('PASS', 'short'))), panelLine);
  assert.deepEqual(said((w) => fs.mkdirSync(path.join(w.dir, 'audits', 'T1-panel.md'))), panelLine);
  // Two lenses, a third one with no block and a later round of a lens are not three.
  assert.deepEqual(said((w) => {
    lenses(w, ['correctness', 'security']);
    report(w, 'T1-panel-tests.md', 'no block');
    report(w, 'T1-panel-security-r2.md');
  }), panelLine);
  // A linked report does not count, also through a linked audits folder, where the hook refuses for the other reports too.
  const linked = highTask(t);
  const elsewhere = path.join(linked.base, 'elsewhere');
  put(path.join(elsewhere, 'T1-panel.md'), gate());
  fs.rmSync(path.join(linked.dir, 'audits'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(linked.dir, 'audits'), 'junction');
  linked.stop();
  assert.deepEqual(saidBy(linked, ['panel']), panelLine);
  refusesWith(highTask(t), 'panel', [panelRefusal]);
  // A block that says PASS and blocks is malformed, so it proves nothing.
  assert.deepEqual(said((w) => report(w, 'T1-panel.md', gate('PASS', SHA, 'yes'))), panelLine);
  assert.deepEqual(said((w) => {
    lenses(w, ['correctness', 'security']);
    report(w, 'T1-panel-tests.md', gate('PASS', SHA, 'yes'));
  }), panelLine);
  // Nor does a single report that is a link.
  const one = highTask(t);
  if (linkedReport(one, 'T1-panel.md', gate())) {
    one.stop();
    assert.deepEqual(saidBy(one, ['panel']), panelLine);
  }
  // A tier that the hook computes as high asks for the panel at the same Stop.
  const hooks = upkeep(t, { rows: [shippedRow('0000000')] });
  const git = repository(hooks);
  put(path.join(git.folder, 'hooks', 'guard.mjs'), 'guard\n');
  const run = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: git.folder, encoding: 'utf8', env: { ...process.env, ...git.env } });
    ran(r);
    return r.stdout.trim();
  };
  run('add', '.');
  run('commit', '--quiet', '-m', 'guard');
  boardFile(hooks.dir, [shippedRow(run('rev-parse', 'HEAD'))]);
  fs.appendFileSync(path.join(hooks.dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify(taskRow({ base: git.base, risk: 'normal' }))}\n`);
  assert.deepEqual(heard(hooks, 'panel', { ...gitIn(hooks, [git.folder]), env: git.env }), panelLine);
  assert.match(fs.readFileSync(tierPath(hooks), 'utf8'), /^TIER high /);
  // The reports of one item are not those of another item with the same id.
  const items = highTask(t);
  const second = items.item('002 - Beta', [row('T1')], [taskRow({ risk: 'high' })]);
  put(path.join(second, 'audits', 'T1-panel.md'), gate());
  silent(items.stop({ calls: [...items.closing(['T1']), ...items.closing(['T1'], second)] }));
  assert.deepEqual(items.decisions().filter((d) => d.rule === 'panel').map((d) => d.item), [ALPHA]);
});

test('audits: panel asks nothing when the panel report or three lens reports have a gate block', (t) => {
  const one = highTask(t);
  report(one, 'T1-panel.md', gate('FAIL'));
  mute(one, 'panel');
  const three = highTask(t);
  lenses(three);
  mute(three, 'panel');
  // FAIL with blocking no is a well-formed block.
  const open = highTask(t);
  report(open, 'T1-panel.md', gate('FAIL', SHA, 'no'));
  mute(open, 'panel');
});

test('audits: panel is quiet for a medium task and for a proven low one', (t) => {
  mute(upkeep(t, { ledger: [taskRow({ risk: 'normal' })] }), 'panel');
  const w = upkeep(t, { rows: [shippedRow('0000000')] });
  const git = repository(w);
  boardFile(w.dir, [shippedRow(git.docs)]);
  fs.appendFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify(taskRow({ base: git.base, risk: 'normal' }))}\n`);
  report(w, 'T1-validator.md', gate('PASS', git.docs));
  mute(w, 'panel', { ...gitIn(w, [git.folder]), env: git.env });
  assert.match(fs.readFileSync(tierPath(w), 'utf8'), /^TIER low /);
});

const VERDICTS = 'a verdicts file with a findings block: audits/T1-verdicts-r<n>.md';
const verdictsLine = [`verdicts ${reasonOf('F37', 'T1', VERDICTS)}`];
const findings = (lines) => ['# Verdicts', '', '```kaizen-findings', ...lines, '```', ''].join('\n');

test('audits: verdicts names a task with a failing or blocking first report and no verdicts file with a findings block', (t) => {
  const failing = (name, text = gate('FAIL'), make) => {
    const w = upkeep(t);
    if (name.startsWith('audits-')) fs.writeFileSync(path.join(w.dir, name), text);
    else report(w, name, text);
    make?.(w);
    return heard(w, 'verdicts');
  };
  for (const name of ['T1-validator.md', 'T1-codex.md', 'T1-critic.md', 'T1-panel.md', 'T1-panel-tests.md', 'audits-T1-validator.md', 'audits-T1-T2-codex.md']) assert.deepEqual(failing(name), verdictsLine, name);
  assert.deepEqual(failing('T1-codex.md', gate('PASS', SHA, 'yes')), verdictsLine);
  assert.deepEqual(failing('T1-validator.md', gate('FAIL', SHA, 'no')), verdictsLine);
  const through = upkeep(t);
  report(through, 'T1-validator.md', gate('FAIL'));
  if (linkedReport(through, 'T1-verdicts-r1.md', findings(['none']))) {
    through.stop();
    assert.deepEqual(saidBy(through, ['verdicts']), verdictsLine);
  }
  // A file with no block, with a bad one, under another name or through a link is no verdicts file.
  for (const [name, text] of [['T1-verdicts-r1.md', 'none'], ['T1-verdicts-r1.md', findings(['U1 MAYBE validator:F1'])], ['T1-verdicts.md', findings(['none'])], ['T2-verdicts-r1.md', findings(['none'])]]) {
    assert.deepEqual(failing('T1-validator.md', gate('FAIL'), (w) => report(w, name, text)), verdictsLine, `${name} ${text}`);
  }
  const w = upkeep(t);
  report(w, 'T1-validator.md', gate('FAIL'));
  refusesWith(w, 'verdicts', [`task-close-check: ${reasonOf('F37', 'T1', VERDICTS)}: send the findings to the finding-verifier agent, as the skill requesting-code-review says, and write audits/T1-verdicts-r<n>.md with its findings block`]);
});

test('audits: verdicts asks nothing once a verdicts file has its findings block', (t) => {
  for (const [name, lines] of [['T1-verdicts-r1.md', ['none']], ['T1-verdicts-r2.md', ['U1 CONFIRMED validator:F1,codex:F2']]]) {
    const w = upkeep(t);
    report(w, 'T1-validator.md', gate('FAIL'));
    report(w, name, findings(lines));
    mute(w, 'verdicts');
  }
});

test('audits: verdicts is quiet for a round in which every report passes', (t) => {
  const w = upkeep(t);
  for (const name of ['T1-validator.md', 'T1-codex.md', 'T1-panel.md']) report(w, name);
  // A block that is not well formed, a later round and a recheck are no first report.
  report(w, 'T1-critic.md', gate('FAIL', 'short'));
  for (const name of ['T1-validator-r2.md', 'T1-panel-tests-r2.md', 'T1-recheck.md', 'T2-validator.md']) report(w, name, gate('FAIL'));
  // Nor is the old report of another task, at the root of the item.
  fs.writeFileSync(path.join(w.dir, 'audits-T2-validator.md'), gate('FAIL'));
  mute(w, 'verdicts');
});

const recheckOf = (what) => `a recheck report ${what}: audits/T1-recheck.md`;
const recheckLine = (what = `of the delivered ${SHA}`) => [`recheck ${reasonOf('F38', 'T1', recheckOf(what))}`];
const corrected = (t, rows = [shippedRow()], ledger = [correction()]) => upkeep(t, { rows, ledger });

test('audits: recheck names a corrected task with no recheck report of what was delivered', (t) => {
  const said = (make) => {
    const w = corrected(t);
    make?.(w);
    return heard(w, 'recheck');
  };
  assert.deepEqual(said(), recheckLine());
  assert.deepEqual(said((w) => report(w, 'T1-recheck.md', gate('PASS', OTHER))), recheckLine());
  assert.deepEqual(said((w) => report(w, 'T1-recheck-r2.md', gate('PASS', OTHER))), recheckLine());
  assert.deepEqual(said((w) => report(w, 'T1-recheck.md', 'no block')), recheckLine());
  assert.deepEqual(said((w) => report(w, 'T1-rechecked.md')), recheckLine());
  assert.deepEqual(said((w) => report(w, 'T2-recheck.md')), recheckLine());
  assert.deepEqual(said((w) => report(w, 'T1-recheck.md', gate('PASS', SHA, 'yes'))), recheckLine());
  const through = corrected(t);
  if (linkedReport(through, 'T1-recheck.md', gate())) {
    through.stop();
    assert.deepEqual(saidBy(through, ['recheck']), recheckLine());
  }
  refusesWith(corrected(t), 'recheck', [`task-close-check: ${reasonOf('F38', 'T1', recheckOf(`of the delivered ${SHA}`))}: have the correction checked by the review-validator agent, as the skill requesting-code-review says, and save its report as audits/T1-recheck.md`]);
  assert.deepEqual(heard(corrected(t, [row('T1')]), 'recheck'), recheckLine('with a gate block'));
});

test('audits: recheck asks nothing once a recheck report names the delivered work, whatever its status', (t) => {
  const quiet = (name, text, rows) => {
    const w = corrected(t, rows);
    report(w, name, text);
    mute(w, 'recheck');
  };
  quiet('T1-recheck.md', gate('FAIL', SHA.slice(0, 7)));
  quiet('T1-recheck.md', gate('FAIL', SHA, 'no'));
  quiet('T1-recheck-r2.md', gate('PASS'), [shippedRow(SHA.slice(0, 12))]);
  quiet('T1-recheck.md', gate('PASS', OTHER), [shippedRow(SHA, 'T1', ` and delivered: ${OTHER}`)]);
  quiet('T1-recheck-r3.md', gate('PASS', OTHER), [row('T1')]);
});

test('audits: recheck is quiet for a task with no correction row', (t) => {
  mute(corrected(t, [shippedRow()], [correction('T2')]), 'recheck');
  mute(corrected(t, [row('T1')], []), 'recheck');
});

// The rules of a task closed through the shell, of the shipped table too.
const CLOSE_RULES = ['reports', 'memory-save'];
const BUDGET_LINE = 'task-close-check: close rules reports and memory-save: the reading budget of this Stop was spent, so no close is claimed from what was left unread';
const SAVED = toolUse('mcp__engram__mem_save', { title: 'x' });
const writeDone = (id = 'T1') => `node board.mjs STATUS.md ${id} done`;
const byShell = (w, command = writeDone(), { tool = 'Bash', ...extra } = {}) => toolUse(tool, { command }, { cwd: w.dir, timestamp: new Date().toISOString(), ...extra });
const reportsLine = (kinds = ['validator', 'codex'], id = 'T1') => `task-close-check: ${reasonOf('F41', id, `the audit reports ${kinds.map((kind) => `audits/${id}-${kind}.md`).join(' and ')}`)}: run the audits of its risk tier with the skill requesting-code-review and save each report under that name`;
const saveLine = (id = 'T1') => `task-close-check: ${reasonOf('F59', id, 'a memory save after the call that closed it')}: call mem_save, or the save of tools/memory-fallback when the memory server is missing`;
const unreport = (w, kinds = ['validator', 'codex'], id = 'T1') => kinds.forEach((kind) => fs.rmSync(path.join(w.dir, 'audits', `${id}-${kind}.md`)));
const said2 = (w) => saidBy(w, CLOSE_RULES).map((l) => l.split(' ')[0]);
// In enforce mode, so that a case that should ask nothing cannot pass by only recording.
function asksNeither(w, options) {
  enforce(w, CLOSE_RULES);
  silent(w.stop(options));
  assert.deepEqual(saidBy(w, CLOSE_RULES), []);
}
const refusesClose = (w, lines, options) => {
  enforce(w, CLOSE_RULES);
  const r = w.stop(options);
  ran(r, 2);
  assert.deepEqual(stderrLines(r), lines);
};
// A delivery has its close row. The hook writes it for a row dated today, and these rows are dated long ago.
const deliveredNow = (task) => ({ kind: 'close', task, time: new Date().toISOString() });
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
// The session starts before the close row: each call has its time, and a close row older than all of them is not its own.
const shelled = (t, { ledger = [deliveredNow('T1'), deliveredNow('T2')], ...options } = {}) => {
  const w = upkeep(t, { ...options, ledger });
  return { ...w, stop: (stopOptions) => w.stop({ started: minutesAgo(60), ...stopOptions }) };
};

test('shell: a done row with no close row is asked for neither, while the other rules still take it for closed', (t) => {
  // The same calls, with the close row, are asked for both.
  const closed = shelled(t);
  unreport(closed, ['validator']);
  refusesClose(closed, [reportsLine(['validator']), saveLine()], { calls: [byShell(closed)] });
  const none = upkeep(t);
  unreport(none);
  asksNeither(none, { calls: [byShell(none)] });
  assert.ok(none.made().includes('would-deny memory-search T1'));
});

test('shell: memory-save takes a session summary and the save of the Engram command, and nothing that only speaks of a save', (t) => {
  const summary = shelled(t);
  asksNeither(summary, { calls: [byShell(summary), toolUse('mcp__engram__mem_session_summary', { content: 'x' })] });
  const command = shelled(t);
  asksNeither(command, { calls: [byShell(command), byShell(command, 'cd /k && engram save "export" "the export"')] });
  // Nothing saved after the close: a save made before it, a search, a line that only names the command and saves that failed.
  const none = shelled(t);
  refusesClose(none, [saveLine()], { calls: [
    byShell(none, 'engram save "before" "x"'),
    toolUse('mcp__engram__mem_session_summary', { content: 'x' }),
    byShell(none),
    byShell(none, 'engram search export'),
    byShell(none, 'echo "engram save" >> notes.md'),
    ...answered('mcp__engram__mem_session_summary', { content: 'x' }, { id: 'summary', failed: true }),
    ...answered('Bash', { command: 'engram save "a" "b"' }, { id: 'run', failed: true }),
  ] });
});

test('shell: reports names a task closed through the shell with no validator report, refused in enforce and recorded in log', (t) => {
  const w = shelled(t);
  unreport(w, ['validator']);
  refusesClose(w, [reportsLine(['validator'])], { calls: [byShell(w), SAVED] });
  assert.deepEqual(w.made().filter((m) => m.includes('reports')), ['deny reports T1']);
  // A home with no entry records and refuses nothing.
  const quiet = shelled(t);
  unreport(quiet);
  silent(quiet.stop({ calls: [byShell(quiet), SAVED] }));
  assert.deepEqual(saidBy(quiet, CLOSE_RULES), [`reports ${reasonOf('F41', 'T1', 'the audit reports audits/T1-validator.md and audits/T1-codex.md')}`]);
  assert.ok(quiet.made().includes('would-deny reports T1'));
});

test('shell: reports asks a medium task for its second report', (t) => {
  const w = shelled(t);
  unreport(w, ['codex']);
  refusesClose(w, [reportsLine(['codex'])], { calls: [byShell(w), SAVED] });
});

test('shell: reports asks a proven low task for no second report, also when the tier file is written at that Stop', (t) => {
  const { w, git } = delivered(t, 'docs', (base) => [taskRow({ base, risk: 'normal' }), deliveredNow('T1')]);
  unreport(w, ['codex']);
  report(w, 'T1-validator.md', gate('PASS', git.docs));
  asksNeither(w, { started: minutesAgo(60), calls: [byShell(w), SAVED, inGit(git.folder)], env: git.env });
  assert.equal(fs.existsSync(tierPath(w)), true);
});

test('shell: memory-save asks for a save after the last call that closed the task, by its place in the transcript', (t) => {
  const none = shelled(t);
  refusesClose(none, [saveLine()], { calls: [SAVED, byShell(none)] });
  const after = shelled(t);
  asksNeither(after, { calls: [byShell(after), SAVED] });
  // A later write of the board for something else asks for nothing.
  const other = shelled(t, { rows: [row('T1'), row('T2', 'pending')] });
  asksNeither(other, { calls: [byShell(other), SAVED, byShell(other, 'node board.mjs STATUS.md T2 "in progress"')] });
  const fallback = shelled(t);
  asksNeither(fallback, { calls: [byShell(fallback), byShell(fallback, 'node /k/tools/memory-fallback/memory-fallback.mjs save --title x')] });
  // A save that failed saved nothing, and a save copied from another session is not one of this session.
  const failed = shelled(t);
  refusesClose(failed, [saveLine()], { calls: [byShell(failed), ...answered('mcp__engram__mem_save', { title: 'x' }, { failed: true })] });
  const copied = shelled(t);
  refusesClose(copied, [saveLine()], { calls: [byShell(copied), toolUse('mcp__engram__mem_save', { title: 'x' }, COPIED)] });
});

test('shell: a task with its reports and a save after the close is asked nothing, in either mode', (t) => {
  for (const mode of ['log', 'enforce']) {
    const w = shelled(t);
    w.guards({ mode: 'log', rules: Object.fromEntries(CLOSE_RULES.map((rule) => [rule, mode])) });
    silent(w.stop({ calls: [byShell(w), SAVED] }));
    assert.deepEqual(saidBy(w, CLOSE_RULES), [], mode);
  }
});

test('shell: each form a board is written in is seen', (t) => {
  const forms = [
    ["sed -i '/^| T1 /s/in progress/done/' STATUS.md"],
    ["node -e \"const fs=require('fs');fs.writeFileSync('STATUS.md',fs.readFileSync('STATUS.md','utf8').replace('| T1 Export | pending |','| T1 Export | done |'))\""],
    ['cat > "$T/close.mjs" <<\'EOF\'\nimport fs from \'fs\';\nfs.writeFileSync(process.argv[2], \'| T1 Export | done |\');\nEOF\nnode "$T/close.mjs" STATUS.md'],
    ['node scratch/board.mjs STATUS.md T1 done'],
    ["wsl -d Ubuntu --exec sed -i '/| T1 /s/pending/done/' STATUS.md"],
    ["(Get-Content STATUS.md) -replace 'T1 Export . pending', 'T1 Export | done' | Set-Content STATUS.md", 'PowerShell'],
  ];
  for (const [command, tool] of forms) {
    const w = shelled(t);
    unreport(w, ['validator']);
    enforce(w, CLOSE_RULES);
    const r = w.stop({ calls: [byShell(w, command, { tool }), SAVED] });
    assert.deepEqual(stderrLines(r), [reportsLine(['validator'])], command);
  }
});

test('shell: a board only read, another task, another item and an old done row are asked nothing', (t) => {
  const read = shelled(t);
  unreport(read);
  asksNeither(read, { calls: [byShell(read, 'grep -n "T1.*done" STATUS.md'), byShell(read, "node -e \"console.log(require('fs').readFileSync('STATUS.md','utf8').includes('| T1 Export | done |'))\"")] });
  const task = shelled(t, { rows: [row('T1'), row('T2')] });
  unreport(task);
  asksNeither(task, { calls: [byShell(task, writeDone('T2')), SAVED] });
  const item = shelled(t);
  unreport(item);
  item.item('002 - Beta', [row('T1')]);
  asksNeither(item, { calls: [byShell(item, 'node board.mjs "002 - Beta/STATUS.md" T9 done'), SAVED] });
  const old = shelled(t);
  unreport(old);
  asksNeither(old, { calls: [SAVED] });
});

test('shell: a task another session closed is not claimed by one that names it, before or after its close row', (t) => {
  const mentions = (w) => [
    byShell(w, 'echo "- T1 done, see STATUS.md" >> TODO.md'),
    byShell(w, 'git add STATUS.md && git commit -m "board: T1 done"'),
    byShell(w, "node -e \"require('fs').appendFileSync('TODO.md','T1 done in STATUS.md')\""),
    byShell(w, 'node show.mjs STATUS.md | grep "T1.*done"'),
  ];
  const started = new Date(Date.now() - 3600000).toISOString();
  const closedAt = (minutes) => ({ kind: 'close', task: 'T1', time: new Date(Date.now() - minutes * 60000).toISOString() });
  // Closed before the session began, and while it ran.
  for (const minutes of [120, 30]) {
    const w = shelled(t, { ledger: [closedAt(minutes)] });
    unreport(w);
    asksNeither(w, { started, calls: mentions(w) });
  }
  // A write of the row long after the close row speaks of a task that was closed already.
  const late = shelled(t, { ledger: [closedAt(30)] });
  unreport(late);
  asksNeither(late, { started, calls: [byShell(late, writeDone(), { timestamp: new Date().toISOString() })] });
  const soon = shelled(t, { ledger: [closedAt(5)] });
  unreport(soon, ['validator']);
  refusesClose(soon, [reportsLine(['validator']), saveLine()], { started, calls: [byShell(soon, writeDone(), { timestamp: new Date().toISOString() })] });
  // A write this session holds as a copy of another one: two possible owners.
  const two = shelled(t);
  unreport(two);
  asksNeither(two, { calls: [byShell(two, writeDone(), COPIED), byShell(two)] });
});

test('shell: a task reopened and closed again is asked of the session that closed it again, from its second Stop on', (t) => {
  const past = new Date(Date.now() - 60000).toISOString();
  const w = shelled(t, { ledger: [{ kind: 'close', time: '2010-01-01T00:00:00.000Z', task: 'T1' }] });
  unreport(w, ['validator']);
  enforce(w, CLOSE_RULES);
  silent(w.stop({ calls: [] }));
  boardFile(w.dir, [row('T1', 'pending')]);
  silent(w.stop({ calls: [] }));
  boardFile(w.dir, [row('T1')]);
  // A session with no edit of the board is one of the item by its row in the ledger.
  w.joins('sess-2');
  const again = { session: 'sess-2', started: past, calls: [byShell(w, writeDone(), { timestamp: new Date().toISOString() }), SAVED] };
  // The task keeps the close row of its first delivery and gets no second one. What stands for the new one is the record a
  // Stop leaves of the rows it saw open, read from the next Stop on: the first claims nothing.
  silent(w.stop(again));
  const r = w.stop(again);
  ran(r, 2);
  assert.deepEqual(stderrLines(r), [reportsLine(['validator'])]);
});

test('shell: a task the last block asks for, turned by an edit of this session, is not asked twice', (t) => {
  const w = shelled(t, { rows: [row('T1'), row('T2')] });
  unreport(w, ['codex']);
  unreport(w, ['codex'], 'T2');
  enforce(w, CLOSE_RULES);
  const [edit] = w.closing(['T1']);
  const r = w.stop({ calls: [edit, byShell(w), byShell(w, writeDone('T2')), SAVED] });
  ran(r, 2);
  const lines = stderrLines(r);
  // Not the bare id: a line holds the path of the scratch folder, whose random name may hold those letters.
  const of = (id) => lines.filter((l) => l.includes(`task ${id} `) || l.includes(` of ${id} `));
  assert.deepEqual(of('T1'), [`${path.join(w.dir, 'STATUS.md')}: task T1 is done but audits/T1-codex.md is missing`]);
  assert.deepEqual(of('T2'), [reportsLine(['codex'], 'T2')]);
  assert.deepEqual(said2(w), ['reports']);
});

test('shell: with stop_hook_active nobody is refused, and a worker pane, the compliance step or the metrics rule off ask nothing', (t) => {
  const again = shelled(t);
  unreport(again, ['validator']);
  enforce(again, CLOSE_RULES);
  const r = again.stop({ calls: [byShell(again), SAVED], extra: { stop_hook_active: true } });
  ran(r);
  assert.deepEqual(stderrLines(r), [reportsLine(['validator'])]);
  assert.deepEqual(saidBy(again, CLOSE_RULES), []);
  for (const env of [{ KAIZEN_ROLE: 'worker' }, { KAIZEN_COMPLIANCE: 'off' }, { KAIZEN_METRICS_GATE: 'off' }]) {
    const w = shelled(t);
    unreport(w);
    enforce(w, CLOSE_RULES);
    silent(w.stop({ calls: [byShell(w)], env }));
    assert.deepEqual(w.decisions(), [], JSON.stringify(env));
  }
});

const closeAgo = (minutes, task = 'T1') => ({ kind: 'close', task, time: minutesAgo(minutes) });

test('shell: a save is told in each form one is written in, and what only speaks of one is none', () => {
  const found = (command, tool = 'Bash') => placeOfSave({ pos: 4, command, tool }) > 4;
  for (const command of [
    'engram save "a" "b"',
    '"C:/bin/engram.exe" save a b',
    'C:/bin/engram.exe save a b',
    'C:/bin/Engram.exe save a b',
    '/usr/bin/engram save a b',
    'ENGRAM_PROJECT=x engram save a b',
    '(engram save a b)',
    'if true; then engram save a b; fi',
    'rtk engram save a b',
    'bash -lc "engram save a b"',
    'node /k/tools/memory-fallback/memory-fallback.mjs save --title x',
    'F="/k/memory-fallback.mjs"; node "$F" save --title x',
    'cd /k && engram save "x" "y"',
    // An option before the verb, with its value apart or joined to it.
    'engram --project x save a b',
    'engram --project=x save a b',
    'engram -v save a b',
    'node /k/memory-fallback.mjs --dir /k/notes save --title x',
  ]) assert.equal(found(command), true, command);
  for (const command of [
    'node C:/k/memory-fallback.mjs save --title x',
    '& "C:/bin/engram.exe" save a b',
    // A variable that keeps what the save answers.
    '$r = engram save a b',
    '$r=engram save a b',
    '$r= engram --project x save a b',
    '[string]$r = & "C:/bin/engram.exe" save a b',
    '$script:r += node C:/k/memory-fallback.mjs save --title x',
  ]) assert.equal(found(command, 'PowerShell'), true, command);
  for (const command of ['$r = engram search export', '$r = "engram save"', '$r = echo engram save']) assert.equal(found(command, 'PowerShell'), false, command);
  for (const command of [
    'engram --project x search save-notes',
    'engram search export',
    'echo "engram save" >> notes.md',
    'echo "run memory-fallback.mjs save later"',
    "cat > n.md <<'EOF'\nengram save a b\nEOF",
    'grep -rn "engram save" docs',
  ]) assert.equal(found(command), false, command);
  // A save by the memory tool is the whole call.
  assert.equal(placeOfSave({ pos: 4 }), 4);
  assert.equal(placeOfSave({ pos: 4, failed: true }), -1);
});

test('shell: a save in the call that wrote the row counts when it stands after the write and may have run', () => {
  const write = 'node board.mjs STATUS.md T1 done';
  const after = (command, failed) => placeOfSave({ pos: 4, command, tool: 'Bash', failed }) >= 4 + rowsWritten({ command, tool: 'Bash' }).get('T1');
  for (const command of [
    `${write} && engram save a b`,
    `${write}; engram save a b || node /k/memory-fallback.mjs save --title x`,
    `${write}; grep -q y f || engram save a b`,
  ]) assert.equal(after(command), true, command);
  for (const command of [
    `engram save a b && ${write}`,
    `${write} || engram save a b`,
    `${write}; echo 'example: x; engram save a b'`,
    `${write}\ncat > n.md <<'EOF'\nengram save a b\nEOF`,
    `${write} && engram save a b && ${write}`,
  ]) assert.equal(after(command), false, command);
  // Of a call that failed only the last command is known to have failed.
  assert.equal(after(`${write} && engram save a b; grep -q zz f`, true), true);
  assert.equal(after(`${write} && engram save a b`, true), false);
});

test('shell: the place of the close is that of its last write, and a save in that same call is enough', (t) => {
  const twice = shelled(t);
  refusesClose(twice, [saveLine()], { calls: [byShell(twice), SAVED, byShell(twice)] });
  const same = shelled(t);
  asksNeither(same, { calls: [byShell(same, `${writeDone()} && engram save "a" "b"`)] });
  // The program is named in any letter case where the file system takes any.
  const cased = shelled(t);
  asksNeither(cased, { calls: [byShell(cased), byShell(cased, 'C:/bin/Engram.exe save "a" "b"')] });
});

test('shell: a call that names two items, or none from outside them, is asked nothing', (t) => {
  const w = shelled(t);
  unreport(w);
  w.item('002 - Beta', [row('T1')], [closeAgo(0)]);
  asksNeither(w, { calls: [
    byShell(w, "cat '001 - Alpha/STATUS.md'; sed -i '/T1/s/pending/done/' '002 - Beta/STATUS.md'", { cwd: w.root }),
    byShell(w, "sed -i '/T1/s/pending/done/' STATUS.md", { cwd: w.root }),
  ] });
});

test('shell: the same id written in another item is asked there and nothing here', (t) => {
  const w = shelled(t);
  unreport(w);
  w.item('002 - Beta', [row('T1')], [closeAgo(0)]);
  enforce(w, CLOSE_RULES);
  const r = w.stop({ calls: [byShell(w, 'node board.mjs "002 - Beta/STATUS.md" T1 done')] });
  assert.doesNotMatch(r.stderr, /in 001 - Alpha/);
  assert.match(r.stderr, /F59 of T1 in 002 - Beta/);
});

test('shell: a write more than ten minutes before the close row is asked nothing', (t) => {
  const w = shelled(t, { ledger: [closeAgo(1)] });
  unreport(w);
  asksNeither(w, { started: minutesAgo(60), calls: [byShell(w, writeDone(), { timestamp: minutesAgo(13) })] });
});

test('shell: a write with no time is in no window', (t) => {
  const w = shelled(t, { ledger: [closeAgo(30)] });
  unreport(w);
  asksNeither(w, { started: minutesAgo(60), calls: [byShell(w, writeDone(), { timestamp: undefined })] });
});

test('shell: an edit that failed does not turn memory-save off', (t) => {
  const w = shelled(t);
  const failed = answered('Edit', { file_path: path.join(w.dir, 'STATUS.md'), old_string: row('T1', 'pending'), new_string: row('T1') }, { id: 'edit', failed: true });
  refusesClose(w, [saveLine()], { calls: [...failed, SAVED, byShell(w)] });
});

test('shell: the decision line names the transcript line of the write and its minutes after the close row, never the command', (t) => {
  const w = shelled(t, { ledger: [closeAgo(8)] });
  unreport(w);
  silent(w.stop({ started: minutesAgo(60), calls: [byShell(w, 'node board.mjs STATUS.md T1 done secret-note', { timestamp: minutesAgo(2) })] }));
  const lines = w.decisions().filter((d) => CLOSE_RULES.includes(d.rule));
  // The call is the fifth line of the transcript: the first message and three skill calls stand before it.
  assert.deepEqual(lines.map((d) => [d.rule, d.line, d.minutes]), [['reports', 5, 6], ['memory-save', 5, 6]]);
  assert.ok(w.decisions().every((d) => CLOSE_RULES.includes(d.rule) || (!('line' in d) && !('minutes' in d))));
  assert.doesNotMatch(JSON.stringify(w.decisions()), /secret-note|board\.mjs/);
});

// Commands that run or name one written file many times, and rows that stand for thousands of keys.
const crafted = () => {
  const heredoc = (name, text) => `cat > ${name} <<'EOF'\n${text}\nEOF\n`;
  const repeated = (unit, length) => unit.repeat(Math.floor(length / unit.length));
  const upTo64K = (head, unit, tail = '') => head + repeated(unit, 64 * 1024 - head.length - tail.length) + tail;
  const fifty = (each) => Array.from({ length: 50 }, (_, i) => each(i)).join('');
  const data = heredoc('d', repeated('| T1 | done |\n', 32000));
  const keys = Array.from({ length: 6900 }, (_, i) => `a${i}`).join();
  return [
    upTo64K(heredoc('x', `${fifty((i) => `writeFileSync(t${i},1);`)}// STATUS.md\n${repeated("a1='STATUS.md';", 30000)}`), 'node x\n'),
    upTo64K(heredoc('x', `${fifty((i) => `writeFileSync(t${i},1);(t${i})=>1;`)}${repeated('f(a)+', 30000)}`), 'node x\n', '# STATUS.md'),
    upTo64K(`${heredoc('x.mjs', "fs.writeFileSync('STATUS.md', t)")}${data}node x.mjs STATUS.md`, ' d'),
    upTo64K(`${data}node board.mjs STATUS.md`, ' d'),
    ...Array.from({ length: 100 }, (_, nth) => upTo64K(`cat > STATUS.md <<'EOF'\n{${keys},${nth},\n`, '|${|done|\n', 'EOF')),
  ];
};

test('shell: crafted commands cost the Stop no refusal of the other rules, and the spent reading budget is said once', (t) => {
  const w = shelled(t);
  enforce(w, ['memory-search']);
  const [edit] = w.closing(['T1']);
  const calls = [edit, ...crafted().map((command) => byShell(w, command))];
  const from = performance.now();
  const r = w.stop({ calls });
  const took = Math.round(performance.now() - from);
  ran(r, 2);
  const lines = stderrLines(r);
  assert.ok(lines.includes(`${path.join(w.dir, 'STATUS.md')}: no mcp__engram__mem_save call after the last STATUS.md edit`), r.stderr.slice(0, 2000));
  assert.ok(lines.includes(searchLine), r.stderr.slice(0, 2000));
  assert.deepEqual(lines.filter((l) => l.includes('reading budget')), [BUDGET_LINE]);
  assert.ok(took < 5000, `${took} ms`);
});

// A command of exactly that many characters.
const sized = (head, length) => head + 'x'.repeat(length - head.length);

test('shell: a save command over 64 KB is not parsed and counts as a save that may have run', () => {
  for (const tool of ['Bash', 'PowerShell']) {
    const place = (command, failed) => placeOfSave({ pos: 4, command, tool, failed });
    // At the limit it is still parsed: a save stands at its own command, and a search is none.
    assert.equal(place(sized('engram save a ', 64 * 1024)), 4.5, tool);
    assert.equal(place(sized('engram search ', 64 * 1024)), -1, tool);
    assert.equal(place(sized('engram search ', 64 * 1024 + 1)), 5, tool);
    assert.equal(place(sized('engram search ', 64 * 1024 + 1), true), -1, tool);
  }
});

test('shell: a line over 64 KB counts as a memory search that may have run, and claims no git folder', () => {
  const cwd = slashed(path.resolve('repo'));
  const facts = (command) => sessionFacts({ skillsUsed: [], launches: [], cwd, shellRuns: [{ command, cwd, tool: 'Bash' }], memoryAnswers: [{ tool: 'Bash', at: 1, command }] });
  for (const [length, read] of [[64 * 1024, true], [64 * 1024 + 1, false]]) {
    // Parsed at the limit, so a line that only gets an entry is no search there.
    assert.deepEqual(facts(sized('node /k/memory-fallback.mjs search ', length)).memoryReads, [{ tool: 'Bash', at: 1 }], `${length}`);
    assert.deepEqual(facts(sized('node /k/memory-fallback.mjs get ', length)).memoryReads, read ? [] : [{ tool: 'Bash', at: 1 }], `${length}`);
    assert.deepEqual(facts(sized('git log ', length)).gitFolders, read ? [cwd] : [], `${length}`);
  }
});

test('shell: a save command of megabytes leaves an older refusal in time, in both shells', (t) => {
  for (const tool of ['Bash', 'PowerShell']) {
    for (const [unit, length] of [['A=1 ', 1024 * 1024], [';a', 5 * 1024 * 1024]]) {
      const w = shelled(t);
      const [edit] = w.closing(['T1']);
      const command = `engram save x; ${unit.repeat(length / unit.length)}`;
      const from = performance.now();
      const r = w.stop({ calls: [edit, byShell(w, command, { tool })] });
      const took = Math.round(performance.now() - from);
      const what = `${tool} ${JSON.stringify(unit)}: ${took} ms`;
      ran(r, 2);
      assert.ok(stderrLines(r).includes(`${path.join(w.dir, 'STATUS.md')}: no mcp__engram__mem_save call after the last STATUS.md edit`), what);
      assert.ok(took < 3000, what);
    }
  }
});

test('shell: a reader that fails claims nothing and takes no other rule with it', (t) => {
  const w = shelled(t);
  unreport(w);
  enforce(w, [...CLOSE_RULES, 'memory-search']);
  // The clock of the reading budget is the first thing the two readers ask for.
  const preload = path.join(w.base, 'no-clock.mjs');
  fs.writeFileSync(preload, "performance.now = () => { throw new RangeError('no clock'); };\n");
  const r = w.stop({ calls: [byShell(w)], preload });
  ran(r, 2);
  assert.deepEqual(stderrLines(r), ['task-close-check: close rules reports and memory-save not run: RangeError', searchLine]);
});

test('shell: a copied edit counts from ten minutes before the close row to ten minutes after it', (t) => {
  // The copy turned the row only in what its result says it changed: the text it wrote names no row of the board.
  const copiedEdit = (w, timestamp) => [
    toolUse('Edit', { file_path: path.join(w.dir, 'STATUS.md'), old_string: 'pending', new_string: 'done' }, { id: 'copy', timestamp, ...COPIED }),
    line('user', [{ type: 'tool_result', tool_use_id: 'copy', content: 'ok' }], { ...COPIED, toolUseResult: { structuredPatch: [{ lines: [`-${row('T1', 'pending')}`, `+${row('T1')}`] }] } }),
  ];
  // The close row is half an hour old: the window is from 40 to 20 minutes ago.
  for (const [minutes, counts] of [[45, false], [35, true], [25, true], [15, false]]) {
    const w = shelled(t, { rows: [row('T1'), row('T2')], ledger: [closeAgo(30)] });
    unreport(w);
    enforce(w, CLOSE_RULES);
    const calls = [byShell(w, writeDone(), { timestamp: minutesAgo(30) }), ...copiedEdit(w, minutesAgo(minutes))];
    const r = w.stop({ started: minutesAgo(60), calls });
    assert.equal(stderrLines(r).includes(reportsLine()), !counts, `${minutes} minutes ago: ${r.stderr}`);
  }
});

// The close steps, the other rules and the closer mode take a close as before: however long after or before its close row,
// and in every form the reader of the two rules above may or may not see.
test('shell: the older users of a close still take each of these forms for one', (t) => {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const forms = [
    "sed -i '/^| T1 /s,pending,done,' STATUS.md",
    "sed -i '/T1/s@pending@done@' STATUS.md",
    "sed -i -E 's/^(\\| T1 .*\\|) pending (\\|)/\\1 done \\2/' STATUS.md",
    './board.mjs STATUS.md T1 done',
    "sed -i '/^| T1 /s/pending/done/' STATUS.md",
    "git commit -m a && node - <<'EOF'\nrequire('fs').writeFileSync('STATUS.md','| T1 | done |')\nEOF",
  ];
  for (const command of forms) {
    for (const minutes of [1, 15]) {
      for (const mode of ['log', 'closer']) {
        const w = upkeep(t, { rows: [row('T1', 'done', today)] });
        const calls = [byShell(w, command, { timestamp: minutesAgo(minutes) }), toolUse('mcp__engram__mem_save', { title: 'x' }, { timestamp: minutesAgo(minutes - 0.5) })];
        const r = w.stop({ started: minutesAgo(60), calls, skills: [], env: { KAIZEN_METRICS_GATE: `${mode}:${START}` } });
        const what = `${command} ${minutes} ${mode}`;
        ran(r, mode === 'closer' ? 2 : 0);
        assert.equal(stderrLines(r).some((l) => l.includes('metrics of T1')), mode === 'closer', what);
        assert.match(r.stdout + r.stderr, /close steps: T1: /, what);
        assert.ok(w.made().includes('would-deny memory-search T1'), what);
      }
    }
  }
});
