import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sensitiveKind } from '../lib/path-policy.mjs';
import { askSession, sessionModes } from './session-rules.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-session-rules-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

// The shipped table may be empty, so the hook under test is a copy of hooks/ and tools/ whose table holds made-up rules.
// They read what is due, and the proofs, from marker files in the item folder.
const copy = path.join(scratch, 'copy');
const kept = (from) => !from.endsWith('.test.mjs') && !sensitiveKind(from);
for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(repo, folder), path.join(copy, folder), { recursive: true, filter: kept });
const copied = path.join(copy, 'hooks', 'task-close-check', 'session-rules.mjs');
fs.renameSync(copied, copied.replace(/\.mjs$/, '.shipped.mjs'));
fs.writeFileSync(copied, `import fs from 'node:fs';
import path from 'node:path';
import { RULES, sessionFacts as shipped } from './session-rules.shipped.mjs';
export * from './session-rules.shipped.mjs';
if (process.env.TEST_UNLOADABLE) throw process.env.TEST_UNLOADABLE === 'null' ? null : new Error('cannot be read');
// Every entry the collector takes is kept, so that a case can read what the loop of the hook handed over.
export const sessionFacts = (input) => process.env.TEST_EMPTY ? shipped(input) : shipped(input, (seen, entry, line) => {
  if (process.env.TEST_BAD_READER) throw new Error('bad entry');
  (seen.read ??= []).push(line + ':' + (entry.uuid ?? '-'));
});
const at = (folder, name) => path.join(folder, name);
const madeUp = (name, serves) => ({
  name, serves,
  due: (facts) => facts.items.flatMap(({ dir }) => (fs.existsSync(at(dir, name + '.due'))
    ? fs.readFileSync(at(dir, name + '.due'), 'utf8').split(' ').map((key) => ({ item: dir, key })) : [])),
  missing: ({ item, key }) => (fs.existsSync(at(item, key + '.proof')) ? null : 'the proof of ' + key),
  command: ({ key }) => 'prove ' + key,
});
RULES.splice(0, RULES.length,
  { name: 'skill-eval', serves: 'F07', missing: () => null, command: () => '', due: (facts) => {
    for (const { dir } of facts.items) {
      if (fs.existsSync(at(dir, 'broken'))) throw new Error('the rule broke');
      if (fs.existsSync(at(dir, 'seen'))) fs.writeFileSync(at(dir, 'read.json'), JSON.stringify(facts.read));
    }
    return [];
  } },
  madeUp('lesson-ladder', 'F04'),
  madeUp('handoff', 'F61'),
);
if (process.env.TEST_EMPTY) RULES.length = 0;
`);
const hook = path.join(copy, 'hooks', 'task-close-check', 'task-close-check.mjs');
const shipped = path.join(repo, 'hooks', 'task-close-check', 'session-rules.mjs');

const ALPHA = '001 - Alpha';
const row = (state) => `| T1 Export | ${state} | \`npm test\` | note | 2000-01-01 |`;
const board = (state) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', row(state), ''].join('\n');
const line = (type, content, extra = {}) => JSON.stringify({ type, message: { role: type, content }, ...extra });
const toolUse = (name, input, extra) => line('assistant', [{ type: 'tool_use', name, input }], extra);
const MODES = { 'lesson-ladder': 'enforce', handoff: 'log', archive: 'log', 'memory-fallback': 'enforce', 'skill-eval': 'enforce' };
const modesOf = (rules) => Object.fromEntries(rules.map((rule) => [rule, sessionModes().modeOf(rule)]));

// The guard home of this process, for the cases that call the module itself; the real one is never read or written.
function useHome(t, home) {
  const before = process.env.KAIZEN_GUARD_HOME;
  t.after(() => { if (before === undefined) delete process.env.KAIZEN_GUARD_HOME; else process.env.KAIZEN_GUARD_HOME = before; });
  process.env.KAIZEN_GUARD_HOME = home;
}

// One items root and one guard home of its own, and nothing else: every run of the hook reads and writes here.
function world(t) {
  const base = fs.mkdtempSync(path.join(scratch, 'w-'));
  const root = path.join(base, 'items');
  const home = path.join(base, 'home');
  for (const folder of [root, home]) fs.mkdirSync(folder);
  const item = (name, session = 'sess-1') => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'audits'));
    fs.writeFileSync(path.join(dir, 'STATUS.md'), board('pending'));
    fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify({ kind: 'session', time: new Date().toISOString(), id: session })}\n`);
    for (const kind of ['validator', 'codex']) fs.writeFileSync(path.join(dir, 'audits', `T1-${kind}.md`), 'ok');
    return dir;
  };
  const dir = item(ALPHA);
  const due = (rule, keys, folder = dir) => fs.writeFileSync(path.join(folder, `${rule}.due`), keys);
  const mark = (name, folder = dir) => fs.writeFileSync(path.join(folder, name), '');
  const stop = ({ session = 'sess-1', env = {}, extra = {}, lines = [], preload, first = {} } = {}) => {
    const transcript = path.join(base, `${session}.jsonl`);
    fs.writeFileSync(transcript, `${[line('user', 'go', first), ...lines].join('\n')}\n`);
    const environment = { ...process.env, HOME: base, USERPROFILE: base, KAIZEN_ITEMS_ROOT: root, KAIZEN_GUARD_HOME: home, KAIZEN_ROOT: base, KAIZEN_METRICS_GATE: 'off' };
    delete environment.KAIZEN_COMPLIANCE;
    delete environment.KAIZEN_ROLE;
    const input = { hook_event_name: 'Stop', session_id: session, transcript_path: transcript, cwd: base, stop_hook_active: false, ...extra };
    const load = preload ? ['--import', pathToFileURL(preload).href] : [];
    return spawnSync(process.execPath, [...load, hook], { input: JSON.stringify(input), encoding: 'utf8', env: { ...environment, ...env } });
  };
  // A preload that changes what the hook reads or writes.
  const preload = (code) => {
    const file = path.join(base, 'preload.mjs');
    fs.writeFileSync(file, `import fs from 'node:fs';\n${code}\n`);
    return file;
  };
  const guards = (entry, at = home) => fs.writeFileSync(path.join(at, 'guards.json'), JSON.stringify({ guards: entry ? { 'session-check': entry } : {} }));
  const log = path.join(home, 'logs', 'guards.jsonl');
  const decisions = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  // What a case compares of each decision.
  const made = () => decisions().map((d) => `${d.verdict} ${d.rule} ${d.item} ${d.cause}`);
  const stateDir = path.join(home, 'state', 'session-check');
  const state = (session = 'sess-1') => path.join(stateDir, `${session}.json`);
  return { base, root, home, dir, item, due, mark, stop, preload, guards, decisions, made, stateDir, state };
}
const ran = (r, status = 0) => assert.equal(r.status, status, r.stderr);
const silent = (r) => {
  ran(r);
  assert.equal(r.stdout + r.stderr, '');
};
const stderrLines = (r) => r.stderr.split(/\r?\n/).filter(Boolean);
const refusal = (serves, key, item = ALPHA) => `task-close-check: ${serves} in ${item}: the proof of ${key}: prove ${key}`;
const NOT_KEPT = 'task-close-check: session rules: nothing asked, the state of the session cannot be kept: ';
// A rule passed to the module itself, always due for the item it is given.
const asked = { name: 'lesson-ladder', serves: 'F04', due: ({ items }) => items.map(({ dir }) => ({ item: dir, key: 'k1' })), missing: () => 'the proof of k1', command: () => 'prove k1' };

test('session rules: a missing proof in log mode is one would-deny line with its fields, and nothing is printed', (t) => {
  const w = world(t);
  w.due('handoff', 'k1');
  silent(w.stop());
  const [decision, ...others] = w.decisions();
  assert.deepEqual(others, []);
  assert.deepEqual(Object.keys(decision), ['time', 'session', 'caller', 'guard', 'rule', 'verdict', 'hatch', 'allowlist', 'reason', 'item', 'serves', 'cause']);
  const { time, ...fields } = decision;
  assert.equal(new Date(time).toISOString(), time);
  assert.deepEqual(fields, { session: 'sess-1', caller: 'main', guard: 'session-check', rule: 'handoff', verdict: 'would-deny', hatch: null, allowlist: null, reason: `F61 in ${ALPHA}: the proof of k1`, item: ALPHA, serves: 'F61', cause: 'k1' });
  const { said } = JSON.parse(fs.readFileSync(w.state(), 'utf8'));
  assert.deepEqual(Object.keys(said), [`handoff ${ALPHA} k1`]);
  assert.equal(new Date(said[`handoff ${ALPHA} k1`]).toISOString(), said[`handoff ${ALPHA} k1`]);
});

test('session rules: in enforce mode a missing proof is the exact refusal line, one deny line and exit 2', (t) => {
  const w = world(t);
  w.due('lesson-ladder', 'k1');
  const r = w.stop();
  ran(r, 2);
  assert.equal(r.stdout, '');
  assert.deepEqual(stderrLines(r), [refusal('F04', 'k1')]);
  assert.deepEqual(w.made(), [`deny lesson-ladder ${ALPHA} k1`]);
  assert.equal(w.decisions()[0].reason, `F04 in ${ALPHA}: the proof of k1`);
  useHome(t, w.home);
  const broken = { ...asked, missing: () => 'a\nb', command: () => 'c\u2028d\u001be' };
  const told = askSession({ rules: [broken], facts: { items: [{ dir: w.dir }] }, session: 'sess-2' });
  assert.deepEqual(told, { refusals: [`task-close-check: F04 in ${ALPHA}: a b: c d e`], lines: [] });
  assert.equal(w.decisions()[1].reason, `F04 in ${ALPHA}: a b`);

  // A name a shell reads is written as data, and a decision line that cannot be written keeps the refusal.
  w.due('lesson-ladder', 'k2 k3', w.item('002 - Be$ta'));
  fs.rmSync(path.join(w.home, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(w.home, 'logs'), '');
  const unlogged = w.stop();
  ran(unlogged, 2);
  const [notice, ...refusals] = stderrLines(unlogged);
  assert.ok(notice.startsWith('task-close-check: session rules: decision lines of this Stop were not written: cannot write the guard log: '), unlogged.stderr);
  assert.deepEqual(refusals, ['k2', 'k3'].map((key) => refusal('F04', key, "'002 - Be\\x24ta'")));
  assert.ok(notice.endsWith(`: ${['k2', 'k3'].map((key) => `lesson-ladder in '002 - Be\\x24ta' (${key})`).join(', ')}`), notice);

  // The notice names each decision line that was lost, and only those.
  const lossy = world(t);
  lossy.due('lesson-ladder', 'k1');
  lossy.due('handoff', 'k1');
  const once = lossy.preload("const append = fs.appendFileSync;\nlet failed = false;\nfs.appendFileSync = (file, data, ...rest) => { if (!failed && String(data).includes('\"session-check\"')) { failed = true; throw new Error('full'); } return append(file, data, ...rest); };");
  const partly = lossy.stop({ preload: once });
  ran(partly, 2);
  assert.deepEqual(stderrLines(partly), [`task-close-check: session rules: decision lines of this Stop were not written: cannot write the guard log: full: lesson-ladder in ${ALPHA} (k1)`, refusal('F04', 'k1')]);
  assert.deepEqual(lossy.made(), [`would-deny handoff ${ALPHA} k1`]);
});

test('session rules: the same cause at a later Stop is silent in both modes, and another cause, item or session is told', (t) => {
  const w = world(t);
  w.due('lesson-ladder', 'k1');
  w.due('handoff', 'k1');
  ran(w.stop(), 2);
  silent(w.stop());
  assert.deepEqual(w.made(), [`deny lesson-ladder ${ALPHA} k1`, `would-deny handoff ${ALPHA} k1`]);

  // A key of the file that is not said stays.
  const state = JSON.parse(fs.readFileSync(w.state(), 'utf8'));
  fs.writeFileSync(w.state(), JSON.stringify({ ...state, since: 'kept' }));
  w.due('lesson-ladder', 'k1 k2 k2');
  const cause = w.stop();
  ran(cause, 2);
  assert.deepEqual(stderrLines(cause), [refusal('F04', 'k2')]);
  const after = JSON.parse(fs.readFileSync(w.state(), 'utf8'));
  assert.equal(after.since, 'kept');
  assert.deepEqual(Object.keys(after.said), [`lesson-ladder ${ALPHA} k1`, `handoff ${ALPHA} k1`, `lesson-ladder ${ALPHA} k2`]);

  w.due('handoff', 'k1', w.item('002 - Beta'));
  silent(w.stop());
  assert.deepEqual(w.made().slice(3), ['would-deny handoff 002 - Beta k1']);

  // Another session is told on its own, in a file named after its sanitized id.
  fs.appendFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify({ kind: 'session', time: new Date().toISOString(), id: '../s 2' })}\n`);
  const odd = w.stop({ extra: { session_id: '../s 2' } });
  ran(odd, 2);
  assert.ok(fs.existsSync(w.state('___s_2')), fs.readdirSync(w.stateDir).join(', '));
  useHome(t, w.home);
  const keeps = { ...asked, name: 'archive', due: (facts) => {
    fs.writeFileSync(w.state(), JSON.stringify({ ...after, since: 'new' }));
    return asked.due(facts);
  } };
  askSession({ rules: [keeps], facts: { items: [{ dir: w.dir }] }, session: 'sess-1' });
  const both = JSON.parse(fs.readFileSync(w.state(), 'utf8'));
  assert.deepEqual([both.since, Object.keys(both.said).at(-1)], ['new', `archive ${ALPHA} k1`]);
  askSession({ rules: [asked], facts: { items: [{ dir: w.dir }] } });
  assert.ok(fs.existsSync(w.state('unknown')));

  // Causes whose item and key read the same in one line have their own keys; a plain key keeps its form.
  const causes = [[w.dir, 'Beta k1'], [path.join(w.root, `${ALPHA} Beta`), 'k1'], [w.dir, 'Beta%20k1']];
  const pairs = { ...asked, due: () => causes.map(([item, key]) => ({ item, key })) };
  assert.equal(askSession({ rules: [pairs], facts: { items: [{ dir: w.dir }] }, session: 'sess-3' }).refusals.length, 3);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(w.state('sess-3'), 'utf8')).said),
    [`lesson-ladder ${ALPHA} Beta%20k1`, `lesson-ladder ${ALPHA} Beta k1`, `lesson-ladder ${ALPHA} Beta%2520k1`]);
});

test('session rules: a session with no item is asked nothing', (t) => {
  const w = world(t);
  w.due('lesson-ladder', 'k1');
  silent(w.stop({ session: 'sess-9' }));
  assert.deepEqual(w.decisions(), []);
  assert.ok(!fs.existsSync(w.stateDir));
  // Nor is it told of a collector that fails: nothing would have been asked.
  silent(w.stop({ session: 'sess-9', env: { TEST_BAD_READER: '1' } }));
  useHome(t, w.home);
  const throwing = { ...asked, due: () => { throw new Error('asked'); } };
  assert.deepEqual(askSession({ rules: [throwing], facts: { items: [] }, home: w.home, session: 'sess-9' }), { refusals: [], lines: [] });
  ran(w.stop(), 2);
});

test('session rules: with the proof there nothing is said in either mode', (t) => {
  const w = world(t);
  w.due('lesson-ladder', 'k1');
  w.due('handoff', 'k1');
  w.mark('k1.proof');
  silent(w.stop());
  assert.deepEqual(w.decisions(), []);
  assert.ok(!fs.existsSync(w.stateDir));
  fs.rmSync(path.join(w.dir, 'k1.proof'));
  ran(w.stop(), 2);
  assert.equal(w.decisions().length, 2);
});

test('session rules: a worker pane, the compliance step off, stop_hook_active and an unread transcript ask nothing', (t) => {
  const w = world(t);
  w.due('lesson-ladder', 'k1');
  w.due('handoff', 'k1');
  // Not even a module that cannot be loaded is told there.
  for (const env of [{ KAIZEN_ROLE: 'worker' }, { KAIZEN_COMPLIANCE: 'off' }]) {
    silent(w.stop({ env }));
    silent(w.stop({ env: { ...env, TEST_UNLOADABLE: '1' } }));
  }
  silent(w.stop({ extra: { stop_hook_active: true }, env: { TEST_UNLOADABLE: '1' } }));
  silent(w.stop({ extra: { stop_hook_active: true }, env: { TEST_BAD_READER: '1' } }));
  const unread = w.stop({ extra: { transcript_path: w.base } });
  ran(unread);
  assert.deepEqual(stderrLines(unread).map((l) => l.startsWith('task-close-check: cannot read the transcript: ')), [true], unread.stderr);
  assert.deepEqual(w.decisions(), []);
  assert.ok(!fs.existsSync(w.stateDir));
  ran(w.stop(), 2);
});

test('session rules: a rule, a collector or a module that fails is one line, changes no exit code and stops nothing else', (t) => {
  const w = world(t);
  w.mark('broken');
  w.due('handoff', 'k1');
  const failed = 'task-close-check: session rule skill-eval failed: the rule broke';
  const logged = w.stop();
  ran(logged);
  assert.deepEqual(stderrLines(logged), [failed]);
  assert.deepEqual(w.made(), [`would-deny handoff ${ALPHA} k1`]);
  w.due('lesson-ladder', 'k1');
  const refused = w.stop();
  ran(refused, 2);
  assert.deepEqual(stderrLines(refused), [failed, refusal('F04', 'k1')]);
  for (const [thrown, text] of [[null, 'null'], ['plain', 'plain'], [new Error('bad\u001b[31m\nline'), 'bad [31m line'], [Object.create(null), 'a value that cannot be printed']]) {
    const rules = [{ ...asked, due: () => { throw thrown; } }];
    const told = askSession({ rules, facts: { items: [{ dir: w.dir }] }, modes: { modeOf: () => 'enforce', unknown: [] }, home: w.home });
    assert.deepEqual(told, { refusals: [], lines: [`task-close-check: session rule lesson-ladder failed: ${text}`] });
  }

  fs.rmSync(w.state());
  const unloaded = w.stop({ env: { TEST_UNLOADABLE: '1' } });
  ran(unloaded);
  assert.deepEqual(stderrLines(unloaded), ['task-close-check: session rules not loaded: cannot be read']);
  silent(w.stop({ session: 'sess-9', env: { TEST_UNLOADABLE: '1' } }));

  // The loop goes on: the close with no memory save, which stands after the entry that failed, is still a gap.
  const edit = toolUse('Edit', { file_path: path.join(w.dir, 'STATUS.md'), old_string: row('pending'), new_string: row('done') });
  fs.writeFileSync(path.join(w.dir, 'STATUS.md'), board('done'));
  const unread = w.stop({ env: { TEST_BAD_READER: '1' }, lines: [edit] });
  ran(unread, 2);
  const [first, gap] = stderrLines(unread);
  assert.equal(first, 'task-close-check: session rules not asked: transcript line 1 cannot be taken: bad entry');
  assert.ok(gap.endsWith('no mcp__engram__mem_save call after the last STATUS.md edit'), unread.stderr);
  assert.ok(!unread.stderr.includes('prove k1'), unread.stderr);
  assert.equal(w.decisions().length, 2);

  // A module that throws a value with no message is told too, and the other refusal of the Stop stays.
  const nulled = w.stop({ env: { TEST_UNLOADABLE: 'null' }, lines: [edit] });
  ran(nulled, 2);
  // Node may print a trace of its own for a thrown value that is no Error, so the two lines are looked up.
  const both = stderrLines(nulled);
  assert.ok(both.includes('task-close-check: session rules not loaded: no reason given'), nulled.stderr);
  assert.ok(both.some((l) => l.endsWith('no mcp__engram__mem_save call after the last STATUS.md edit')), nulled.stderr);

  useHome(t, w.home);
  const ask = (rule, dirs = [w.dir], mode = 'enforce') => askSession({ rules: [rule], facts: { items: dirs.map((dir) => ({ dir })) }, modes: { modeOf: () => mode, unknown: [] }, home: w.home, session: 'sess-2' });
  // A cause that throws leaves the later causes of its rule asked, and the rule has one line.
  const [beta, gamma] = ['002 - Beta', '003 - Gamma'].map((name) => path.join(w.root, name));
  const half = { ...asked, missing: ({ item }) => { if (item === beta) return 'the proof of k1'; throw new Error('locked'); } };
  const alpha = 'task-close-check: session rule lesson-ladder failed in 001 - Alpha: locked';
  assert.deepEqual(ask(half, [w.dir, beta]), { refusals: [refusal('F04', 'k1', '002 - Beta')], lines: [alpha] });
  assert.deepEqual(ask(half, [w.dir, beta, gamma]), { refusals: [], lines: [`${alpha}, and 1 more`] });

  // A command that throws, or gives no text, fails its cause in both modes: told, not logged and not kept as said.
  const count = w.decisions().length;
  const commands = [[() => { throw new Error('locked'); }, 'locked'], [() => undefined, 'it gives no command'], [() => '', 'it gives no command']];
  for (const mode of ['log', 'enforce']) {
    for (const [command, reason] of commands) {
      assert.deepEqual(ask({ ...asked, name: 'handoff', command }, [w.dir], mode), { refusals: [], lines: [`task-close-check: session rule handoff failed in ${ALPHA}: ${reason}`] });
    }
  }
  assert.equal(w.decisions().length, count);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(w.state('sess-2'), 'utf8')).said), ['lesson-ladder 002 - Beta k1']);
});

test('session rules: an unreadable guards.json refuses nobody, is one line and runs no rule', (t) => {
  const w = world(t);
  w.mark('broken');
  w.due('lesson-ladder', 'k1');
  fs.writeFileSync(path.join(w.home, 'guards.json'), '{');
  const r = w.stop();
  ran(r);
  const [only, ...others] = stderrLines(r);
  assert.ok(only.startsWith('task-close-check: session rules not run: guards.json is not valid'), r.stderr);
  assert.deepEqual(others, []);
  assert.deepEqual(w.decisions(), []);
  assert.ok(!fs.existsSync(w.stateDir));
  silent(w.stop({ env: { TEST_EMPTY: '1' } }));
});

test('session rules: a state file that cannot be read or written asks nothing and is one line', (t) => {
  const w = world(t);
  w.due('lesson-ladder', 'k1');
  w.due('handoff', 'k1');
  const askedNothing = (r) => {
    ran(r);
    const [only, ...others] = stderrLines(r);
    assert.ok(only.startsWith(NOT_KEPT), r.stderr);
    assert.deepEqual(others, []);
    assert.deepEqual(w.decisions(), []);
  };
  fs.mkdirSync(w.stateDir, { recursive: true });
  for (const damaged of ['{', '[]', '{"said":[]}']) {
    fs.writeFileSync(w.state(), damaged);
    askedNothing(w.stop());
    assert.equal(fs.readFileSync(w.state(), 'utf8'), damaged);
  }
  fs.writeFileSync(w.state(), '{"said":{},"since":"kept"}');
  const busy = w.preload("const read = fs.readFileSync;\nfs.readFileSync = (file, ...rest) => { if (/session-check.sess-1\\.json$/.test(String(file))) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return read(file, ...rest); };");
  askedNothing(w.stop({ preload: busy }));
  assert.equal(fs.readFileSync(w.state(), 'utf8'), '{"said":{},"since":"kept"}');
  fs.rmSync(w.state());
  const noRename = w.preload("const rename = fs.renameSync;\nfs.renameSync = (from, to) => { if (String(to).includes('session-check')) throw new Error('no rename'); return rename(from, to); };");
  askedNothing(w.stop({ preload: noRename }));
  assert.deepEqual(fs.readdirSync(w.stateDir), []);
  fs.rmSync(w.stateDir, { recursive: true });
  fs.writeFileSync(w.stateDir, '');
  askedNothing(w.stop());
  fs.rmSync(w.stateDir);
  ran(w.stop(), 2);
});

test('session rules: with no entry each rule has its default, a rule an entry leaves out takes the entry mode, an unknown name is told', (t) => {
  const w = world(t);
  useHome(t, w.home);
  const names = Object.keys(MODES);
  assert.deepEqual(modesOf(names), MODES);
  w.guards(undefined);
  assert.equal(sessionModes().modeOf('no-such-rule'), 'log');
  assert.deepEqual(modesOf(names), MODES);
  w.guards({ mode: 'log', rules: { handoff: 'enforce' } });
  assert.deepEqual(modesOf(names), { ...Object.fromEntries(names.map((name) => [name, 'log'])), handoff: 'enforce' });
  w.guards({ mode: 'enforce' });
  assert.deepEqual(modesOf(names), Object.fromEntries(names.map((name) => [name, 'enforce'])));

  w.due('lesson-ladder', 'k1');
  w.guards({ mode: 'log', rules: { 'no-such-rule': 'enforce', 'a$b': 'log' } });
  const r = w.stop();
  ran(r);
  assert.deepEqual(stderrLines(r), ["task-close-check: guards.json names no rule of session-check: no-such-rule, 'a\\x24b'; ignored"]);
  assert.deepEqual(w.made(), [`would-deny lesson-ladder ${ALPHA} k1`]);
});

test('session rules: --modes prints the mode of each rule of each home, and MODES OK only when every entry names all five', (t) => {
  const w = world(t);
  // The user home of every run is scratch, and its default guard home names all five: what an empty home would fall back to.
  const env = { ...process.env, HOME: w.base, USERPROFILE: w.base, KAIZEN_GUARD_HOME: '' };
  const fallback = path.join(w.base, '.claude', 'kaizen');
  fs.mkdirSync(fallback, { recursive: true });
  fs.copyFileSync(path.join(repo, 'hooks', 'guards.default.json'), path.join(fallback, 'guards.json'));
  const modes = (...args) => spawnSync(process.execPath, [shipped, ...args], { encoding: 'utf8', env });
  const home = (name, entry) => {
    const at = path.join(w.base, name);
    fs.mkdirSync(at);
    if (entry !== undefined) w.guards(entry, at);
    return at;
  };
  const DEFAULT_LINE = 'lesson-ladder enforce, handoff log, archive log, memory-fallback enforce, skill-eval enforce';
  const own = home('own');
  const worker = home('worker');
  for (const at of [own, worker]) fs.copyFileSync(path.join(repo, 'hooks', 'guards.default.json'), path.join(at, 'guards.json'));
  const ok = modes('--modes', own, worker);
  ran(ok);
  assert.deepEqual(ok.stdout.trimEnd().split('\n'), [`${own}: ${DEFAULT_LINE}`, `${worker}: ${DEFAULT_LINE}`, 'MODES OK 2: 6 enforce, 4 log']);
  const linked = path.join(w.base, 'linked');
  fs.symlinkSync(path.dirname(copied), linked, 'junction');
  const through = spawnSync(process.execPath, [path.join(linked, 'session-rules.shipped.mjs'), '--modes', own, worker], { encoding: 'utf8', env });
  assert.deepEqual([through.status, through.stdout], [0, ok.stdout], through.stderr);
  const listed = JSON.parse(fs.readFileSync(path.join(repo, 'hooks', 'lib', 'hook-rules.json'), 'utf8'))['session-check'];
  assert.deepEqual(listed, Object.keys(MODES));

  const verdict = (r) => [r.status, r.stdout.trimEnd().split('\n').at(-1)];
  const none = home('none', undefined);
  assert.deepEqual(verdict(modes('--modes', own, none)), [1, `MODES FAIL ${none}: no session-check entry`]);
  const short = home('short', { mode: 'log', rules: { ...MODES, archive: undefined } });
  assert.deepEqual(verdict(modes('--modes', short)), [1, `MODES FAIL ${short}: leaves out archive`]);
  const extra = home('extra', { mode: 'log', rules: { ...MODES, 'no-such-rule': 'log' } });
  assert.deepEqual(verdict(modes('--modes', extra)), [1, `MODES FAIL ${extra}: unknown no-such-rule`]);
  const broken = home('broken');
  fs.mkdirSync(path.join(broken, 'guards.json'));
  const unread = modes('--modes', broken, short);
  assert.equal(unread.status, 1);
  assert.ok(verdict(unread)[1].startsWith(`MODES FAIL ${broken}: cannot read guards.json: `), unread.stdout);
  assert.ok(verdict(unread)[1].endsWith(`; ${short}: leaves out archive`), unread.stdout);
  for (const args of [['--modes'], [own], [], ['--modes', own, '']]) {
    const usage = modes(...args);
    assert.deepEqual([usage.status, usage.stdout, usage.stderr], [1, '', 'usage: node session-rules.mjs --modes <guard home>...\n'], args.join(' '));
  }
});

test('session rules: its refusal and one of the metrics rule come out together, from one reading of the transcript', (t) => {
  const w = world(t);
  w.due('lesson-ladder', 'k1');
  w.mark('seen');
  fs.writeFileSync(path.join(w.dir, 'STATUS.md'), board('done'));
  const reads = path.join(w.base, 'reads');
  const counter = w.preload(`const read = fs.readFileSync;
const open = fs.openSync;
let count = 0;
const seen = (file) => { if (String(file).endsWith('sess-1.jsonl')) count += 1; };
fs.readFileSync = (file, ...rest) => { seen(file); return read(file, ...rest); };
fs.openSync = (file, ...rest) => { seen(file); return open(file, ...rest); };
process.on('exit', () => fs.writeFileSync(${JSON.stringify(reads)}, String(count)));`);
  const lines = [
    line('user', 'copied', { sessionId: 'sess-9', uuid: 'c' }),
    JSON.stringify({ type: 'api-request-blob', uuid: 'd' }),
    toolUse('Edit', { file_path: path.join(w.dir, 'STATUS.md'), old_string: row('pending'), new_string: row('done') }, { uuid: 'b', sessionId: 'sess-1' }),
    toolUse('mcp__engram__mem_save', { title: 'x' }),
  ];
  const r = w.stop({ lines, first: { uuid: 'a' }, preload: counter, env: { KAIZEN_METRICS_GATE: 'enforce:2001-01-01T00:00:00.000Z' } });
  ran(r, 2);
  const told = stderrLines(r);
  assert.ok(told.some((l) => l.startsWith(`task-close-check: metrics of T1 in ${ALPHA} missing: `)), r.stderr);
  assert.ok(told.includes(refusal('F04', 'k1')), r.stderr);
  assert.equal(fs.readFileSync(reads, 'utf8'), '1');
  // Each entry of this session once, with its line number: no copy of another session and no api-request-blob.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.dir, 'read.json'), 'utf8')), ['1:a', '4:b', '5:-']);
});
