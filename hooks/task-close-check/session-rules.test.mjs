import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sensitiveKind } from '../lib/path-policy.mjs';
import { parse } from '../lib/shell-parse.mjs';
import { askSession, sessionFacts, sessionModes } from './session-rules.mjs';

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
const realHook = path.join(repo, 'hooks', 'task-close-check', 'task-close-check.mjs');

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
  // real: the hook of this checkout with its own table, on the profile of this run, not the copy with the made-up rules.
  const stop = ({ session = 'sess-1', env = {}, extra = {}, lines = [], preload, first = {}, real = false, script = real ? realHook : hook, run = spawnSync } = {}) => {
    const transcript = path.join(base, `${session}.jsonl`);
    const written = `${[line('user', 'go', first), ...lines].join('\n')}\n`;
    if (!fs.existsSync(transcript) || fs.readFileSync(transcript, 'utf8') !== written) fs.writeFileSync(transcript, written);
    const environment = { ...process.env, HOME: base, USERPROFILE: base, KAIZEN_ITEMS_ROOT: root, KAIZEN_GUARD_HOME: home, KAIZEN_ROOT: base, KAIZEN_METRICS_GATE: 'off' };
    delete environment.KAIZEN_COMPLIANCE;
    delete environment.KAIZEN_ROLE;
    delete environment.CLAUDE_CONFIG_DIR;
    const input = { hook_event_name: 'Stop', session_id: session, transcript_path: transcript, cwd: base, stop_hook_active: false, ...extra };
    const load = preload ? ['--import', pathToFileURL(preload).href] : [];
    return run(process.execPath, [...load, script], { input: JSON.stringify(input), encoding: 'utf8', env: { ...environment, ...env } });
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

test('session rules: --modes fails on a home where a rule has a mode that is not the shipped one, and names each', (t) => {
  const w = world(t);
  const env = { ...process.env, HOME: w.base, USERPROFILE: w.base, KAIZEN_GUARD_HOME: '' };
  const modes = (name, rules) => {
    const at = path.join(w.base, name);
    fs.mkdirSync(at);
    w.guards({ mode: 'log', rules }, at);
    const r = spawnSync(process.execPath, [shipped, '--modes', at], { encoding: 'utf8', env });
    return [at, r.status, r.stdout.trimEnd().split('\n').at(-1)];
  };
  const [one, ...inLog] = modes('one', { ...MODES, 'lesson-ladder': 'log' });
  assert.deepEqual(inLog, [1, `MODES FAIL ${one}: not as shipped lesson-ladder log`]);
  const [all, ...allLog] = modes('all', Object.fromEntries(Object.keys(MODES).map((name) => [name, 'log'])));
  assert.deepEqual(allLog, [1, `MODES FAIL ${['lesson-ladder', 'memory-fallback', 'skill-eval'].map((name) => `${all}: not as shipped ${name} log`).join('; ')}`]);
  const [raised, ...enforced] = modes('raised', { ...MODES, handoff: 'enforce' });
  assert.deepEqual(enforced, [1, `MODES FAIL ${raised}: not as shipped handoff enforce`]);
  assert.deepEqual(modes('shipped', MODES).slice(1), [0, 'MODES OK 1: 3 enforce, 2 log']);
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

// The handoff rule, on the hook of this checkout: the transcript carries a time and a usage on each reply, and the usage file of
// the profile is scratch.
// A minute of a day in the past, or the time itself when one is given.
const when = (minute) => (typeof minute === 'string' ? minute : new Date(Date.UTC(2026, 0, 15, 10, minute)).toISOString());
const clock = (time) => new Date(time).toTimeString().slice(0, 5);
// One reply of the model, with its context in the three fields of its usage.
const reply = (minute, [input, created, cached], { model = 'claude-x', usage, content = [{ type: 'text', text: 'ok' }], ...extra } = {}) => JSON.stringify({
  type: 'assistant', timestamp: when(minute), ...extra,
  message: { role: 'assistant', model, content, usage: usage ?? { input_tokens: input, cache_creation_input_tokens: created, cache_read_input_tokens: cached, output_tokens: 5 } },
});
const BIG = [1, 100_000, 500_000]; // 600,001
const over = (minute) => reply(minute, BIG);
const under = (minute) => reply(minute, [1, 1, 1000]);
let calls = 0;
// A call of a tool and its result, at one time unless the result has its own.
const call = (minute, name, input, { failed = false, until = minute } = {}) => {
  const id = `toolu_${calls += 1}`;
  return [
    line('assistant', [{ type: 'tool_use', id, name, input }], { timestamp: when(minute) }),
    line('user', [{ type: 'tool_result', tool_use_id: id, content: 'done', ...(failed && { is_error: true }) }], { timestamp: when(until) }),
  ];
};
const handoff = (dir, name = 'T1-to-T2.md') => {
  fs.mkdirSync(path.join(dir, 'handoffs'), { recursive: true });
  const file = path.join(dir, 'handoffs', name);
  fs.writeFileSync(file, 'goal and state');
  // Archived already, so that only the rule handoff has something to say.
  fs.mkdirSync(path.join(dir, 'archived-sessions', 'before'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'archived-sessions', 'before', 'sess-1.jsonl'), '{}\n');
  return file;
};
const usageOf = (w) => path.join(w.base, '.claude', 'kaizen', 'state', 'usage-claude.json');
const usage = (w, windows) => {
  fs.mkdirSync(path.dirname(usageOf(w)), { recursive: true });
  fs.writeFileSync(usageOf(w), JSON.stringify({ schema: 1, windows }));
};
const fromNow = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const reading = (usedPercent, { ago = 0, resets = 60 } = {}) => ({ usedPercent, resetsAt: resets === null ? null : fromNow(resets), readAt: fromNow(-ago) });
const passed = (minute) => `the context passed 600,000 tokens at ${clock(when(minute))} and no handoff was written after it`;
const full = (label, percent, limit) => `the ${label} quota is at ${percent}% (stop at ${limit}%) and no handoff was written after it`;
const keptUsage = (w) => JSON.parse(fs.readFileSync(w.state(), 'utf8')).usage;
const onlyLine = (r, start) => {
  ran(r);
  const [only, ...others] = stderrLines(r);
  assert.ok(only?.startsWith(start), r.stderr);
  assert.deepEqual(others, []);
};
const RULE_FAILED = 'task-close-check: session rule handoff failed';

test('handoff: exactly 600,000 tokens is not over, one more is one would-deny line with its key, item and text', (t) => {
  const w = world(t);
  const exact = reply(0, [1, 99_999, 500_000]);
  silent(w.stop({ real: true, lines: [exact] }));
  assert.deepEqual(w.decisions(), []);
  assert.ok(!fs.existsSync(w.stateDir));
  silent(w.stop({ real: true, lines: [exact, over(1)] }));
  const [{ time, ...fields }, ...others] = w.decisions();
  assert.deepEqual(others, []);
  assert.deepEqual(fields, { session: 'sess-1', caller: 'main', guard: 'session-check', rule: 'handoff', verdict: 'would-deny', hatch: null, allowlist: null, reason: `F61 in ${ALPHA}: ${passed(1)}`, item: ALPHA, serves: 'F61', cause: `context ${when(1)}` });
});

test('handoff: a session compacted under the limit is asked nothing, and a second crossing is a new cause', (t) => {
  const w = world(t);
  w.guards({ mode: 'enforce' });
  const lines = [over(0), under(1)];
  silent(w.stop({ real: true, lines }));
  assert.deepEqual(w.made(), []);
  // The crossing is the first reply over the limit since the last one under it, not the latest.
  lines.push(over(2), over(3));
  ran(w.stop({ real: true, lines }), 2);
  silent(w.stop({ real: true, lines }));
  lines.push(under(4));
  silent(w.stop({ real: true, lines }));
  lines.push(over(5));
  ran(w.stop({ real: true, lines }), 2);
  assert.deepEqual(w.made(), [`deny handoff ${ALPHA} context ${when(2)}`, `deny handoff ${ALPHA} context ${when(5)}`]);
});

test('handoff: only a handoff this session wrote after the crossing is proof, by an edit tool or a shell command that did not fail', (t) => {
  // One Stop in a world of its own, with the file there: whether the handoff is asked for.
  const isAsked = (build) => {
    const w = world(t);
    const file = handoff(w.dir);
    silent(w.stop({ real: true, lines: build(file) }));
    assert.ok(w.made().length <= 1, w.made().join('\n'));
    return w.made().length === 1;
  };
  const edited = (file, minute = 2, how) => call(minute, 'Write', { file_path: file, content: 'x' }, how);
  // The file is made by now, so the call runs until after this moment.
  const shell = (command, tool = 'Bash', how) => [over(1), ...call(2, tool, { command }, { until: fromNow(1), ...how })];

  assert.ok(isAsked((file) => [...edited(file, 0), over(1)]), 'written before the crossing');
  assert.ok(!isAsked((file) => [reply(1, BIG, { content: [{ type: 'tool_use', id: 'toolu_crossing', name: 'Write', input: { file_path: file } }] })]), 'written in the reply that crosses the limit');
  assert.ok(isAsked((file) => [...call(0, 'Bash', { command: `echo x > '${file}'` }, { until: fromNow(1) }), over(1)]), 'shell write before the crossing');
  for (const [name, key] of [['Write', 'file_path'], ['Edit', 'file_path'], ['MultiEdit', 'file_path'], ['NotebookEdit', 'notebook_path']]) {
    assert.ok(!isAsked((file) => [over(1), ...call(2, name, { [key]: file })]), name);
  }
  assert.ok(!isAsked((file) => [over(1), ...edited(file.replaceAll('\\', '/').toUpperCase())]), 'either slash and any letter case');
  assert.ok(!isAsked(() => shell("cat > '/home/x/items/001 - Alpha/handoffs/T1-to-T2.md' <<'EOF'\ngoal\nEOF")), 'a heredoc into the handoff');
  assert.ok(!isAsked(() => shell('Set-Content "D:\\items\\Handoffs\\t1-TO-t2.md" x', 'PowerShell')), 'PowerShell');
  assert.ok(!isAsked(() => shell('echo x > "C:\\\\items\\\\handoffs\\\\T1-to-T2.md"')), 'doubled backslashes');

  // A command holds the name whole: not a longer file name, nor a folder whose name only ends the same.
  for (const other of ['handoffs/T1-to-T2.md.bak', 'handoffs/T1-to-T2.mdx', 'oldhandoffs/T1-to-T2.md', 'my-handoffs/T1-to-T2.md']) {
    assert.ok(isAsked(() => shell(`echo x > ${other}`)), other);
  }
  for (const end of ['; ls', ')', '"', "'", '&', '|cat', '\nls']) assert.ok(!isAsked(() => shell(`echo x > handoffs/T1-to-T2.md${end}`)), end);
  assert.ok(isAsked(() => shell('cat handoffs/old.txt > T1-to-T2.md')), 'the folder and the name apart');
  // An edit is compared from the name of the item on: its folder may have moved since.
  const elsewhere = (file) => file.replace(`${path.sep}items${path.sep}`, `${path.sep}items-resolved${path.sep}`);
  assert.ok(!isAsked((file) => [over(1), ...edited(elsewhere(file))]), 'the item moved since');
  assert.ok(isAsked((file) => [over(1), ...edited(file.replace(ALPHA, `x${ALPHA}`))]), 'an item whose name only ends the same');
  assert.ok(isAsked((file) => [over(1), ...edited(`${file}.bak`)]), 'an edit of a longer name');
  assert.ok(isAsked((file) => [over(1), ...edited(file).map((l) => JSON.stringify({ ...JSON.parse(l), isSidechain: true }))]), 'written by a subagent entry');
  assert.ok(!isAsked((file) => [over(1), ...edited(file), ...edited(file, 3, { failed: true })]), 'a later call that failed');

  assert.ok(isAsked((file) => [over(1), ...edited(file, 2, { failed: true })]), 'an edit that failed');
  assert.ok(isAsked(() => shell('echo x > handoffs/T1-to-T2.md', 'Bash', { failed: true })), 'a shell command that failed');
  assert.ok(isAsked((file) => { fs.rmSync(file); return [over(1), ...edited(file)]; }), 'the file is gone');
  assert.ok(isAsked((file) => [over(1), ...edited(path.join(path.dirname(file), 'old', path.basename(file)))]), 'a folder under handoffs');
  assert.ok(isAsked((file) => { fs.mkdirSync(path.join(path.dirname(file), 'old')); return shell('mkdir -p handoffs/old'); }), 'a folder is no handoff');
  assert.ok(isAsked(() => shell("cat >> notes.md <<'EOF'\nnext: handoffs/T1-to-T2.md\nEOF")), 'a note that only names it');

  // close-rules.mjs, whose writingText a shell command goes through, may not load: only such a command is then unjudged.
  const bare = path.join(scratch, 'bare');
  for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(repo, folder), path.join(bare, folder), { recursive: true, filter: (from) => kept(from) && path.basename(from) !== 'close-rules.mjs' });
  const script = path.join(bare, 'hooks', 'task-close-check', 'task-close-check.mjs');
  const without = world(t);
  handoff(without.dir);
  silent(without.stop({ script, lines: [over(1)] }));
  assert.deepEqual(without.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`]);
  onlyLine(without.stop({ script, lines: shell('echo x > handoffs/T1-to-T2.md') }), 'task-close-check: session rules not asked: transcript line 3 cannot be taken: ');

  const w = world(t);
  fs.writeFileSync(path.join(w.dir, 'handoffs'), '');
  onlyLine(w.stop({ real: true, lines: [over(1)] }), `${RULE_FAILED} in ${ALPHA}: `);
  assert.deepEqual(w.decisions(), []);
});

test('handoff: a handoff of another session in the same item does not count, nor one in another item', (t) => {
  const w = world(t);
  const own = handoff(w.dir);
  const other = handoff(w.item('002 - Beta'));
  // The call of another session, kept in this transcript as a copy.
  const copied = call(2, 'Write', { file_path: own }).map((l) => JSON.stringify({ ...JSON.parse(l), sessionId: 'sess-other' }));
  silent(w.stop({ real: true, lines: [over(1), ...copied, ...call(3, 'Write', { file_path: other })] }));
  assert.deepEqual(w.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`]);
});

test('handoff: usage at the limit in a reading that counts is due from the first Stop that read it, and a handoff after that Stop is proof', (t) => {
  const w = world(t);
  w.guards({ mode: 'enforce' });
  const stop = () => w.stop({ real: true });
  silent(stop());
  for (const five of [null, reading(99, { ago: 16 }), reading(99, { resets: -1 }), reading(89)]) {
    usage(w, { five_hour: five, seven_day: null });
    silent(stop());
  }
  assert.ok(!fs.existsSync(w.state()));

  const at = reading(90);
  usage(w, { five_hour: at, seven_day: reading(95) });
  const before = new Date().toISOString();
  const first = stop();
  ran(first, 2);
  const [only, ...others] = stderrLines(first);
  assert.deepEqual(others, []);
  assert.ok(only.startsWith(`task-close-check: F61 in ${ALPHA}: ${full('5-hour', 90, 90)}: run the task-rollover skill, `), only);
  const crossed = keptUsage(w).five_hour;
  assert.equal(crossed.reset, at.resetsAt);
  assert.ok(crossed.at >= before && crossed.at <= new Date().toISOString(), crossed.at);
  assert.deepEqual(w.made(), [`deny handoff ${ALPHA} five_hour ${at.resetsAt}`]);
  silent(stop());
  // A reading that is old or missing changes nothing, and one under the limit forgets the crossing.
  for (const five of [reading(99, { ago: 16 }), null]) {
    usage(w, { five_hour: five });
    silent(stop());
    assert.deepEqual(keptUsage(w), { five_hour: crossed });
  }
  usage(w, { five_hour: reading(89) });
  silent(stop());
  assert.deepEqual(keptUsage(w), {});
  // With no reset time the key holds the time of the crossing.
  usage(w, { seven_day: reading(96, { resets: null }) });
  const weekly = stop();
  ran(weekly, 2);
  assert.ok(weekly.stderr.startsWith(`task-close-check: F61 in ${ALPHA}: ${full('weekly', 96, 96)}: `), weekly.stderr);
  assert.equal(w.made().at(-1), `deny handoff ${ALPHA} seven_day ${keptUsage(w).seven_day.at}`);
  assert.equal(keptUsage(w).seven_day.reset, null);

  // A window that reset is a new crossing. The first Stop runs on a clock two hours back, so that its window is over by now.
  const again = world(t);
  again.guards({ mode: 'enforce' });
  const old = reading(95, { ago: 120, resets: -60 });
  usage(again, { five_hour: old });
  ran(again.stop({ real: true, preload: again.preload('const real = Date.now;\nDate.now = () => real() - 7_200_000;') }), 2);
  const next = reading(92);
  usage(again, { five_hour: next });
  // Written after the old crossing and before the new one.
  const between = call(fromNow(-90), 'Write', { file_path: handoff(again.dir) });
  const restarted = new Date().toISOString();
  ran(again.stop({ real: true, lines: between }), 2);
  assert.deepEqual(again.made(), [old, next].map(({ resetsAt }) => `deny handoff ${ALPHA} five_hour ${resetsAt}`));
  assert.equal(keptUsage(again).five_hour.reset, next.resetsAt);
  assert.ok(keptUsage(again).five_hour.at >= restarted);

  // A reset time typed by hand may differ by minutes: the crossing is the same one.
  const typed = world(t);
  typed.guards({ mode: 'enforce' });
  const one = reading(95);
  usage(typed, { five_hour: one });
  ran(typed.stop({ real: true }), 2);
  const held = keptUsage(typed);
  usage(typed, { five_hour: reading(97, { resets: 55 }) });
  silent(typed.stop({ real: true }));
  assert.deepEqual(keptUsage(typed), held);
  assert.deepEqual(typed.made(), [`deny handoff ${ALPHA} five_hour ${one.resetsAt}`]);
  assert.equal(held.five_hour.reset, one.resetsAt);

  // Nor is it another one when a later reading names a reset time and the kept crossing has none.
  const unnamed = world(t);
  unnamed.guards({ mode: 'enforce' });
  usage(unnamed, { seven_day: reading(96, { resets: null }) });
  ran(unnamed.stop({ real: true }), 2);
  const first7 = keptUsage(unnamed);
  usage(unnamed, { seven_day: reading(96) });
  silent(unnamed.stop({ real: true }));
  assert.deepEqual(keptUsage(unnamed), first7);

  // A kept value of any other shape counts as none: the crossing is the one of this Stop.
  for (const value of [fromNow(-60), { at: fromNow(-60) }, { at: 'soon', reset: null }, { at: fromNow(-60), reset: 'soon' }]) {
    const odd = world(t);
    odd.guards({ mode: 'enforce' });
    fs.mkdirSync(odd.stateDir, { recursive: true });
    fs.writeFileSync(odd.state(), JSON.stringify({ usage: { five_hour: value } }));
    const counted = reading(93);
    usage(odd, { five_hour: counted });
    const started = new Date().toISOString();
    ran(odd.stop({ real: true }), 2);
    const { at, reset } = keptUsage(odd).five_hour;
    assert.ok(Date.parse(at) >= Date.parse(started), JSON.stringify(value));
    assert.equal(reset, counted.resetsAt, JSON.stringify(value));
  }

  // The first Stop cannot look for the handoff and asks nothing yet: the crossing it read is the one the next Stop judges by.
  for (const [offset, asked] of [[-1000, 1], [0, 0]]) {
    const later = world(t);
    usage(later, { five_hour: reading(91) });
    const folder = path.join(later.dir, 'handoffs');
    fs.writeFileSync(folder, '');
    onlyLine(later.stop({ real: true }), `${RULE_FAILED} in ${ALPHA}: `);
    const read = keptUsage(later).five_hour.at;
    fs.rmSync(folder);
    const written = call(new Date(Date.parse(read) + offset).toISOString(), 'Write', { file_path: handoff(later.dir) });
    silent(later.stop({ real: true, lines: written }));
    assert.equal(later.made().length, asked, `${offset}`);
    assert.equal(keptUsage(later).five_hour.at, read);
  }

  const broken = world(t);
  fs.mkdirSync(usageOf(broken), { recursive: true });
  onlyLine(broken.stop({ real: true, lines: [over(1)] }), `${RULE_FAILED}: `);
  assert.deepEqual(broken.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`]);

  // Two windows at once after a context refusal: one cause each, and what was said stays said.
  const two = world(t);
  two.guards({ mode: 'enforce' });
  ran(two.stop({ real: true, lines: [over(1)] }), 2);
  usage(two, { five_hour: reading(90), seven_day: reading(96) });
  const added = two.stop({ real: true, lines: [over(1)] });
  ran(added, 2);
  assert.equal(stderrLines(added).length, 2, added.stderr);

  // A world whose state file already holds this crossing of the 5-hour window.
  const holding = (value) => {
    const held = world(t);
    fs.mkdirSync(held.stateDir, { recursive: true });
    fs.writeFileSync(held.state(), JSON.stringify({ usage: { five_hour: value } }));
    return held;
  };
  // With no reset time a crossing ends with the length of its window, or at once when a reading names a reset beyond that.
  // One whose reset time has passed is kept for a reading taken before that time.
  const ago = (minutes) => fromNow(-minutes);
  for (const [name, value, counted, renewed] of [
    ['its length has passed', { at: ago(301), reset: null }, reading(95, { resets: null }), true],
    ['a reset beyond its length', { at: ago(120), reset: null }, reading(95, { resets: 240 }), true],
    ['a reset within its length', { at: ago(120), reset: null }, reading(95, { resets: 100 }), false],
    ['a reading from before the reset', { at: ago(30), reset: ago(1) }, reading(95, { ago: 5, resets: 3 }), false],
  ]) {
    const held = holding(value);
    usage(held, { five_hour: counted });
    silent(held.stop({ real: true }));
    assert.equal(keptUsage(held).five_hour.at !== value.at, renewed, name);
  }
  // The key holds the reset time in one form, never its text.
  const written = '2099-01-01 (any text)';
  const free = holding({ at: ago(1), reset: written });
  usage(free, { five_hour: reading(95) });
  silent(free.stop({ real: true }));
  assert.deepEqual(free.made(), [`would-deny handoff ${ALPHA} five_hour ${new Date(written).toISOString()}`]);
  // A reset time that is no date is none.
  const undated = world(t);
  usage(undated, { five_hour: { ...reading(95), resetsAt: 'soon' } });
  silent(undated.stop({ real: true }));
  assert.equal(keptUsage(undated).five_hour.reset, null);
});

test('handoff: in enforce mode the line names both commands for an item whose name holds a blank and a $, and the Stop after it is silent', (t) => {
  const w = world(t);
  const session = 'abcdef12-3456-7890';
  const dir = w.item('002 - Be$ta', session);
  w.guards({ mode: 'enforce' });
  const lines = [over(1)];
  const line = (name, id, folder, slug, root) => `task-close-check: F61 in ${name}: ${passed(1)}: run the task-rollover skill, then node ${root}/tools/session-archive/session-archive.mjs --session ${id} ${folder} --slug ${slug} --title ${name.startsWith("'") ? name : `'${name}'`} --what "<what was done>" --outputs "<files or commits>"`;
  const r = w.stop({ real: true, session, lines, env: { KAIZEN_ROOT: 'C:/Kaizen' } });
  ran(r, 2);
  // A name a shell would act on is written as data, in the sentence and in the command.
  assert.deepEqual(stderrLines(r), [line("'002 - Be\\x24ta'", session, `'${dir.replace('$', '\\x24')}'`, '002-be-ta-abcdef12', 'C:/Kaizen')]);
  silent(w.stop({ real: true, session, lines, env: { KAIZEN_ROOT: 'C:/Kaizen' } }));
  // With no KAIZEN_ROOT its name stays, and a folder with a blank is one quoted word.
  const plain = w.stop({ real: true, lines, env: { KAIZEN_ROOT: '' } });
  ran(plain, 2);
  assert.deepEqual(stderrLines(plain), [line(ALPHA, 'sess-1', `'${w.dir}'`, '001-alpha-sess-1', '<KAIZEN_ROOT>')]);
  // Each item of the session has its line; a date is left out of the slug, and a root with a blank is one quoted word.
  const dated = w.item('003 - Gamma 2026-01-15', 'sess-3');
  w.item('004 - Delta', 'sess-3');
  const several = w.stop({ real: true, session: 'sess-3', lines, env: { KAIZEN_ROOT: 'C:/My Kaizen' } });
  ran(several, 2);
  assert.equal(stderrLines(several).length, 2, several.stderr);
  assert.ok(several.stderr.includes(`node 'C:/My Kaizen/tools/session-archive/session-archive.mjs' --session sess-3 '${dated}' --slug 003-gamma-sess-3 `), several.stderr);
});

test('handoff: a subagent entry, a synthetic one and a usage with no number are not read', (t) => {
  const w = world(t);
  const unread = (minute, tokens) => [
    reply(minute, tokens, { isSidechain: true }),
    reply(minute, tokens, { model: '<synthetic>' }),
    reply(minute, tokens, { usage: { input_tokens: String(tokens[0]), cache_creation_input_tokens: tokens[1], cache_read_input_tokens: tokens[2] } }),
    reply(minute, tokens, { usage: { input_tokens: tokens[0] + tokens[1], cache_read_input_tokens: tokens[2] } }),
    reply(minute, tokens, { usage: { input_tokens: null, cache_creation_input_tokens: tokens[1], cache_read_input_tokens: tokens[2] } }),
    JSON.stringify({ type: 'assistant', timestamp: when(minute), message: { role: 'assistant', content: [] } }),
    reply(minute, tokens, { type: 'user' }),
    reply('no time', tokens),
    'null',
  ];
  silent(w.stop({ real: true, lines: unread(1, BIG) }));
  assert.deepEqual(w.decisions(), []);
  // Nor does one of them under the limit forget a crossing.
  silent(w.stop({ real: true, lines: [over(1), ...unread(2, [1, 1, 1])] }));
  assert.deepEqual(w.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`]);
});

test('handoff: a state that cannot be kept asks nothing, of the quota and of the context', async (t) => {
  const w = world(t);
  w.guards({ mode: 'enforce' });
  usage(w, { five_hour: reading(95) });
  const askedNothing = (preload) => {
    onlyLine(w.stop({ real: true, lines: [over(1)], preload }), NOT_KEPT);
    assert.deepEqual(w.decisions(), []);
  };
  fs.mkdirSync(w.stateDir, { recursive: true });
  fs.writeFileSync(w.state(), '{');
  askedNothing();
  assert.equal(fs.readFileSync(w.state(), 'utf8'), '{');
  fs.rmSync(w.state());
  // Only the write of the crossing fails: the one of what was said would go through.
  askedNothing(w.preload("const rename = fs.renameSync;\nlet failed = false;\nfs.renameSync = (from, to) => { if (!failed && String(to).includes('session-check')) { failed = true; throw new Error('no rename'); } return rename(from, to); };"));
  assert.deepEqual(fs.readdirSync(w.stateDir), []);
  const kept = w.stop({ real: true, lines: [over(1)] });
  ran(kept, 2);
  assert.equal(stderrLines(kept).length, 2);

  // A rename refused because another Stop reads the file is tried again, and one that stays refused asks nothing.
  const renames = (when) => `const rename = fs.renameSync;\nlet calls = 0;\nfs.renameSync = (from, to) => { if (String(to).includes('session-check') && ${when}) throw Object.assign(new Error('EPERM: held'), { code: 'EPERM' }); return rename(from, to); };`;
  const once = world(t);
  once.guards({ mode: 'enforce' });
  const retried = once.stop({ real: true, lines: [over(1)], preload: once.preload(renames('!calls++')) });
  ran(retried, 2);
  assert.equal(stderrLines(retried).length, 1, retried.stderr);
  assert.deepEqual(once.made(), [`deny handoff ${ALPHA} context ${when(1)}`]);
  const never = world(t);
  onlyLine(never.stop({ real: true, lines: [over(1)], preload: never.preload(renames('true')) }), NOT_KEPT);
  assert.deepEqual(never.decisions(), []);
  assert.deepEqual(fs.readdirSync(never.stateDir), []);

  // While another holds the lock of the session nothing is written: a Stop with something to write says so and asks nothing,
  // one with nothing to write does not wait for it. The next free Stop asks. So for the context and for a usage crossing.
  for (const [windows, lines] of [[undefined, [over(1)]], [{ five_hour: reading(95) }, []]]) {
    const held = world(t);
    held.guards({ mode: 'enforce' });
    if (windows) usage(held, windows);
    const lock = path.join(held.home, 'state', 'guards-session-check-sess-1.json.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const hold = () => {
      fs.writeFileSync(lock, 'held');
      const ahead = new Date(Date.now() + 600_000);
      fs.utimesSync(lock, ahead, ahead);
    };
    hold();
    const from = Date.now();
    onlyLine(held.stop({ real: true, lines }), NOT_KEPT);
    assert.ok(Date.now() - from < 10_000, `took ${Date.now() - from} ms`);
    assert.deepEqual(held.decisions(), []);
    assert.ok(!fs.existsSync(held.state()));
    fs.rmSync(lock);
    ran(held.stop({ real: true, lines }), 2);
    hold();
    silent(held.stop({ real: true, lines }));
  }

  // Two Stops of one session at once ask a cause once. Each waits, after its first read of the state, until both have read it.
  const beside = (file, args, { input, ...options }) => new Promise((resolve) => {
    const child = execFile(file, args, options, (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
    child.stdin.end(input);
  });
  // With no reset time the two readers of a usage crossing would each name it after their own clock.
  for (const [windows, lines] of [[undefined, [over(1)]], [{ five_hour: reading(95, { resets: null }) }, []]]) {
    const pair = world(t);
    pair.guards({ mode: 'enforce' });
    if (windows) usage(pair, windows);
    const arrived = path.join(pair.base, 'arrived');
    fs.mkdirSync(arrived);
    const barrier = pair.preload(`const read = fs.readFileSync;
let waited = false;
fs.readFileSync = (file, ...rest) => {
  if (waited || String(file) !== ${JSON.stringify(pair.state())}) return read(file, ...rest);
  waited = true;
  try {
    return read(file, ...rest);
  } finally {
    fs.writeFileSync(${JSON.stringify(arrived)} + '/' + process.pid, '');
    for (let left = 1000; left && fs.readdirSync(${JSON.stringify(arrived)}).length < 2; left -= 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
};`);
    const both = await Promise.all([1, 2].map(() => pair.stop({ real: true, lines, preload: barrier, run: beside })));
    assert.equal(fs.readdirSync(arrived).length, 2);
    assert.deepEqual(both.map((r) => r.status).sort(), [0, 2], both.map((r) => r.stderr).join(''));
    assert.equal(pair.made().length, 1, pair.made().join('\n'));
  }
});

// The archive rule, on the hook of this checkout: a session that wrote a handoff owes the item its transcript.
const unarchived = 'a handoff was written and this session is not archived in the item';
// A handoff file alone: these cases say what the item holds in archived-sessions themselves.
const note = (dir) => {
  fs.mkdirSync(path.join(dir, 'handoffs'), { recursive: true });
  const file = path.join(dir, 'handoffs', 'T2-to-T3.md');
  fs.writeFileSync(file, 'goal and state');
  return file;
};
const wrote = (dir, minute = 2) => call(minute, 'Write', { file_path: note(dir) });
const shelved = (dir, ...file) => {
  const full = path.join(dir, 'archived-sessions', ...file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, '{}\n');
};
const ARCHIVE_LINE = `would-deny archive ${ALPHA} handoff-written`;

test('from session: the archive is due after a handoff of this session, and a folder of the item that holds its transcript proves it', (t) => {
  // One Stop in a world of its own, after what build put there: the decisions it made.
  const stopped = (build) => {
    const w = world(t);
    const lines = build(w);
    silent(w.stop({ real: true, lines }));
    return w;
  };
  const [{ time, ...fields }, ...others] = stopped((w) => wrote(w.dir)).decisions();
  assert.deepEqual(others, []);
  assert.deepEqual(fields, { session: 'sess-1', caller: 'main', guard: 'session-check', rule: 'archive', verdict: 'would-deny', hatch: null, allowlist: null, reason: `F62 in ${ALPHA}: ${unarchived}`, item: ALPHA, serves: 'F62', cause: 'handoff-written' });

  const byTool = stopped((w) => {
    const config = path.join(w.base, 'profile');
    fs.mkdirSync(path.join(config, 'projects', 'C--work-repo'), { recursive: true });
    fs.writeFileSync(path.join(config, 'projects', 'C--work-repo', 'sess-1.jsonl'), '{}\n');
    const tmp = path.join(w.base, 'tmp');
    fs.mkdirSync(tmp);
    const tool = path.join(repo, 'tools', 'session-archive', 'session-archive.mjs');
    const run = spawnSync(process.execPath, [tool, '--session', 'sess-1', w.dir, '--slug', 's1', '--title', 'T', '--what', 'did', '--outputs', 'o'],
      { encoding: 'utf8', env: { ...process.env, HOME: w.base, USERPROFILE: w.base, CLAUDE_CONFIG_DIR: config, TEMP: tmp, TMP: tmp, TMPDIR: tmp } });
    ran(run);
    return wrote(w.dir);
  });
  assert.deepEqual(byTool.made(), []);
  // As an export leaves it: more than the transcript, under a name of its own.
  assert.deepEqual(stopped((w) => {
    shelved(w.dir, '2026-01-15-export', 'sess-1.jsonl');
    shelved(w.dir, '2026-01-15-export', 'audit.jsonl');
    return wrote(w.dir);
  }).made(), []);

  for (const [label, file] of [
    ['the archive of another session', ['2026-01-15-other', 'sess-2.jsonl']],
    ['a transcript with no folder', ['sess-1.jsonl']],
    ['a transcript a folder deeper', ['2026-01-15-deep', 'sess-1', 'sess-1.jsonl']],
    ['a folder of that name', ['2026-01-15-folder', 'sess-1.jsonl', 'inside']],
  ]) {
    assert.deepEqual(stopped((w) => { shelved(w.dir, ...file); return wrote(w.dir); }).made(), [ARCHIVE_LINE], label);
  }
  // Any time of the session counts, and only the item of the handoff is asked.
  assert.deepEqual(stopped((w) => { w.item('002 - Beta'); return [...wrote(w.dir, 0), under(5)]; }).made(), [ARCHIVE_LINE]);

  for (const [label, build] of [
    ['no handoff written', (w) => { note(w.dir); return [under(1)]; }],
    ['the handoff is gone', (w) => { const file = note(w.dir); fs.rmSync(file); return call(2, 'Write', { file_path: file }); }],
    ['a call that failed', (w) => call(2, 'Write', { file_path: note(w.dir) }, { failed: true })],
    // With nothing written the handoffs of an item are not even read.
    ['handoffs that cannot be read and nothing written', (w) => { fs.writeFileSync(path.join(w.dir, 'handoffs'), ''); return [under(1)]; }],
  ]) {
    assert.deepEqual(stopped(build).made(), [], label);
  }

  // Each item is judged on its own handoff and on all the folders of its archive.
  const beta = 'would-deny archive 002 - Beta handoff-written';
  assert.deepEqual(stopped((w) => { shelved(w.dir, '2026-01-15-a', 'sess-1.jsonl'); return wrote(w.item('002 - Beta')); }).made(), [beta]);
  assert.deepEqual(stopped((w) => [...wrote(w.dir), ...wrote(w.item('002 - Beta'), 3)]).made(), [ARCHIVE_LINE, beta]);
  assert.deepEqual(stopped((w) => { shelved(w.dir, '2026-01-14-a', 'sess-2.jsonl'); shelved(w.dir, '2026-01-15-b', 'sess-1.jsonl'); return wrote(w.dir); }).made(), []);
  // A link with the name of the transcript is no proof.
  const canLink = (() => { try { fs.symlinkSync('x', path.join(scratch, 'probe-link'), 'file'); return true; } catch { return false; } })();
  if (canLink) assert.deepEqual(stopped((w) => {
    shelved(w.dir, '2026-01-15-a', 'sess-2.jsonl');
    fs.writeFileSync(path.join(w.base, 'live.jsonl'), '{}\n');
    fs.symlinkSync(path.join(w.base, 'live.jsonl'), path.join(w.dir, 'archived-sessions', '2026-01-15-a', 'sess-1.jsonl'), 'file');
    return wrote(w.dir);
  }).made(), [ARCHIVE_LINE]);

  // A shell command counts for the handoff it changed, not for one it only read. The files are made now, so a call of ten
  // minutes from now changed none of them.
  const later = fromNow(10);
  const shell = (at, command, tool = 'Bash', until = at) => call(at, tool, { command }, { until });
  assert.deepEqual(stopped((w) => shell(2, `echo x > '${note(w.dir)}'`, 'Bash', later)).made(), [ARCHIVE_LINE]);
  assert.deepEqual(stopped((w) => [over(1), ...shell(2, `echo x > '${handoff(w.dir)}'`, 'Bash', later)]).made(), []);
  for (const [command, tool] of [['cat'], ['git add'], ['Get-Content', 'PowerShell']]) {
    assert.deepEqual(stopped((w) => shell(later, `${command} '${note(w.dir)}'`, tool)).made(), [], command);
    assert.deepEqual(stopped((w) => [over(later), ...shell(later, `${command} '${handoff(w.dir)}'`, tool)]).made(), [`would-deny handoff ${ALPHA} context ${later}`], `${command} after the crossing`);
  }
  // An edit tool counts by its call.
  assert.deepEqual(stopped((w) => call(later, 'Write', { file_path: note(w.dir) })).made(), [ARCHIVE_LINE]);
  // A file moved to its place keeps the time of its text, and counts by the time of the move.
  const moment = fromNow(-1);
  assert.deepEqual(stopped((w) => {
    const from = path.join(w.base, 'draft.md');
    const at = note(w.dir);
    fs.renameSync(at, from);
    fs.utimesSync(from, new Date('2025-01-01'), new Date('2025-01-01'));
    fs.renameSync(from, at);
    return shell(moment, `mv draft.md '${at}'`, 'Bash', later);
  }).made(), [ARCHIVE_LINE]);

  // The times as each case says them: the later of the two counts, with 2 seconds for two clocks that differ.
  // times: part of a path -> [ctime, creation time] in ms.
  const dated = (times, build) => {
    const w = world(t);
    const lines = build(w);
    const preload = w.preload(`const stat = fs.statSync;
fs.statSync = (file, ...rest) => {
  const found = stat(file, ...rest);
  for (const [part, [changed, created]] of Object.entries(${JSON.stringify(times)})) if (found && String(file).includes(part)) Object.assign(found, { ctimeMs: changed, birthtimeMs: created });
  return found;
};`);
    silent(w.stop({ real: true, lines, preload }));
    return w.made();
  };
  const at = Date.parse(when(2));
  const crossing = Date.parse(when(1));
  for (const [label, changed, created, counts] of [
    ['2 seconds before', -2000, -2000, true],
    ['more than 2 seconds before', -2001, -2001, false],
    ['only the ctime is new', 0, -600_000, true],
    ['only the creation time is new', -600_000, 0, true],
  ]) {
    assert.deepEqual(dated({ 'T2-to-T3.md': [at + changed, at + created] }, (w) => shell(2, `echo x > '${note(w.dir)}'`)), counts ? [ARCHIVE_LINE] : [], label);
    assert.deepEqual(dated({ 'T1-to-T2.md': [crossing + changed, crossing + created] }, (w) => [over(1), ...shell(1, `echo x > '${handoff(w.dir)}'`)]), counts ? [] : [`would-deny handoff ${ALPHA} context ${when(1)}`], `${label}, after the crossing`);
  }
  // Two items with a handoff of one name: only the one of Alpha changed since the call.
  assert.deepEqual(dated({ [path.join(ALPHA, 'handoffs')]: [at, at], [path.join('002 - Beta', 'handoffs')]: [at - 600_000, at - 600_000] }, (w) => {
    note(w.item('002 - Beta'));
    return shell(2, `echo x > '${note(w.dir)}'`);
  }), [ARCHIVE_LINE]);
});

test('from session: in enforce mode the archive is one line with the command of the handoff, and one that cannot be read refuses nobody', (t) => {
  const env = { KAIZEN_ROOT: 'C:/Kaizen' };
  const session = 'abcdef12-3456-7890';
  const command = (dir) => `node C:/Kaizen/tools/session-archive/session-archive.mjs --session ${session} '${dir.replace('$', '\\x24')}' --slug 002-be-ta-abcdef12 --title '002 - Be\\x24ta' --what "<what was done>" --outputs "<files or commits>"`;
  const named = "'002 - Be\\x24ta'";
  const w = world(t);
  const dir = w.item('002 - Be$ta', session);
  w.guards({ mode: 'enforce' });
  const stop = (lines, extra) => w.stop({ real: true, session, lines, env, extra });

  // A crossing with no handoff: one line that names both commands, and the Stop after it is silent.
  const crossed = [over(1)];
  const first = stop(crossed);
  ran(first, 2);
  assert.deepEqual(stderrLines(first), [`task-close-check: F61 in ${named}: ${passed(1)}: run the task-rollover skill, then ${command(dir)}`]);
  silent(stop(crossed));
  const lines = [...crossed, ...wrote(dir)];
  silent(stop(lines, { stop_hook_active: true }));
  // At a later Stop the handoff is there and the archive is not.
  const later = stop(lines);
  ran(later, 2);
  assert.deepEqual(stderrLines(later), [`task-close-check: F62 in ${named}: ${unarchived}: ${command(dir)}`]);
  silent(stop(lines));
  assert.deepEqual(w.made(), [`deny handoff 002 - Be$ta context ${when(1)}`, 'deny archive 002 - Be$ta handoff-written']);

  const failed = 'task-close-check: session rule archive failed';
  const unread = (label, build, start) => {
    const bad = world(t);
    bad.guards({ mode: 'enforce' });
    const preload = build(bad);
    const r = bad.stop({ real: true, lines: wrote(bad.dir), preload });
    onlyLine(r, start);
    assert.deepEqual(bad.decisions(), [], label);
  };
  unread('archived-sessions that is a file', (bad) => { fs.writeFileSync(path.join(bad.dir, 'archived-sessions'), ''); }, `${failed} in ${ALPHA}: `);
  unread('a transcript that cannot be looked at', (bad) => {
    shelved(bad.dir, '2026-01-15-held', 'sess-1.jsonl');
    return bad.preload("const stat = fs.lstatSync;\nfs.lstatSync = (file, ...rest) => { if (String(file).includes('2026-01-15-held')) throw Object.assign(new Error('EACCES: held'), { code: 'EACCES' }); return stat(file, ...rest); };");
  }, `${failed} in ${ALPHA}: `);
  // The handoffs cannot be listed after the handoff was written.
  unread('handoffs that cannot be read', (bad) => bad.preload("const list = fs.readdirSync;\nfs.readdirSync = (folder, ...rest) => { if (String(folder).endsWith('handoffs')) throw Object.assign(new Error('EACCES: held'), { code: 'EACCES' }); return list(folder, ...rest); };"), `${failed}: `);
  // The time of a handoff that a shell command names cannot be read.
  const unseen = world(t);
  unseen.guards({ mode: 'enforce' });
  const held = unseen.preload("const stat = fs.statSync;\nfs.statSync = (file, ...rest) => { if (String(file).endsWith('T2-to-T3.md')) throw Object.assign(new Error('EACCES: held'), { code: 'EACCES' }); return stat(file, ...rest); };");
  onlyLine(unseen.stop({ real: true, lines: call(2, 'Bash', { command: `echo x > '${note(unseen.dir)}'` }), preload: held }), `${failed}: `);
  assert.deepEqual(unseen.decisions(), []);

  // An older handoff with no archive and a new crossing are one line, which holds the command of the archive; both are
  // logged. An item that is only asked for its archive keeps its line.
  const two = world(t);
  two.guards({ mode: 'enforce' });
  const gamma = two.item('002 - Gamma');
  const both = [...wrote(two.dir, 0), over(1), ...wrote(gamma, 2)];
  const told = two.stop({ real: true, lines: both });
  ran(told, 2);
  const printed = stderrLines(told);
  assert.equal(printed.length, 2, told.stderr);
  assert.ok(printed[0].startsWith(`task-close-check: F61 in ${ALPHA}: `) && printed[0].includes(' --session sess-1 '), told.stderr);
  assert.ok(printed[1].startsWith(`task-close-check: F62 in 002 - Gamma: ${unarchived}: `), told.stderr);
  assert.deepEqual(two.made(), [`deny handoff ${ALPHA} context ${when(1)}`, `deny archive ${ALPHA} handoff-written`, 'deny archive 002 - Gamma handoff-written']);
  silent(two.stop({ real: true, lines: both }));
  // With the line of the handoff not printed, in log mode, the archive is told.
  const alone = world(t);
  alone.guards({ mode: 'enforce', rules: { handoff: 'log' } });
  const archive = alone.stop({ real: true, lines: [...wrote(alone.dir, 0), over(1)] });
  ran(archive, 2);
  assert.equal(stderrLines(archive).length, 1, archive.stderr);
  assert.ok(archive.stderr.startsWith(`task-close-check: F62 in ${ALPHA}: `), archive.stderr);
});

// What one shell command on a handoff makes each rule decide: the archive, in an item that holds none of the session, and the
// rule handoff, after a crossing. The result of the call comes at until, and with until null there is none.
const bothRules = (t, command, { from, until, crossed, tool = 'Bash', preload }) => {
  const decided = (file, before) => {
    const w = world(t);
    const lines = call(from, tool, { command: command(file(w.dir)) }, { until: until ?? from });
    silent(w.stop({ real: true, lines: [...before, ...(until === null ? lines.slice(0, 1) : lines)], preload: preload?.(w) }));
    return w.made();
  };
  return { archive: decided(note, []), handoff: decided(handoff, [over(crossed)]) };
};
const OWN = { archive: [ARCHIVE_LINE], handoff: [] };
const notOwn = (crossed) => ({ archive: [], handoff: [`would-deny handoff ${ALPHA} context ${when(crossed)}`] });
// A preload under which every file of a handoffs folder was last changed at that time.
const changedAtTime = (time) => (w) => w.preload(`const stat = fs.statSync;
fs.statSync = (file, ...rest) => {
  const found = stat(file, ...rest);
  if (found && String(file).includes('handoffs')) Object.assign(found, { ctimeMs: ${time}, birthtimeMs: ${time} });
  return found;
};`);
// A call that ran some minutes ago, on a file made now: what another session does when it changes the file later.
const ranBefore = () => ({ from: fromNow(-10), until: fromNow(-9), crossed: fromNow(-11) });

test('own handoff: a command that only read a handoff another session changed afterwards is taken by neither rule', (t) => {
  const times = ranBefore();
  assert.deepEqual(bothRules(t, (file) => `cat "${file}" | wc -c`, times), notOwn(times.crossed));
  assert.deepEqual(bothRules(t, (file) => `Get-Content '${file}'`, { ...times, tool: 'PowerShell' }), notOwn(times.crossed));
});

test('own handoff: a command that names the file only in a text it hands to a program, changed later, is taken by neither rule', (t) => {
  const times = ranBefore();
  assert.deepEqual(bothRules(t, (file) => `node log.mjs "see handoffs/${path.basename(file)}"`, times), notOwn(times.crossed));
});

test('own handoff: a command that wrote it within the call counts for both rules, also 2 seconds outside each end of the call', (t) => {
  const times = { from: when(2), until: when(5), crossed: when(1) };
  const [start, end] = [times.from, times.until].map(Date.parse);
  const redirect = (file) => `echo x > '${file}'`;
  for (const command of [redirect, (file) => `cp draft.md '${file}'`, (file) => `node write.mjs '${file}'`]) {
    assert.deepEqual(bothRules(t, command, { ...times, preload: changedAtTime(start + 60_000) }), OWN);
  }
  for (const [label, time, own] of [
    ['2 seconds before the call', start - 2000, true],
    ['more than 2 seconds before the call', start - 2001, false],
    ['2 seconds after the result', end + 2000, true],
    ['more than 2 seconds after the result', end + 2001, false],
  ]) {
    assert.deepEqual(bothRules(t, redirect, { ...times, preload: changedAtTime(time) }), own ? OWN : notOwn(times.crossed), label);
  }
});

test('own handoff: a call with no result yet counts for 10 minutes, and one whose result has no time does not count', (t) => {
  const times = { from: when(2), until: null, crossed: when(1) };
  const start = Date.parse(times.from);
  const redirect = (file) => `echo x > '${file}'`;
  for (const [label, time, own] of [
    ['2 seconds before the call', start - 2000, true],
    ['more than 2 seconds before the call', start - 2001, false],
    ['10 minutes and 2 seconds after the call', start + 602_000, true],
    ['later than that', start + 602_001, false],
  ]) {
    assert.deepEqual(bothRules(t, redirect, { ...times, preload: changedAtTime(time) }), own ? OWN : notOwn(times.crossed), label);
  }
  // The end of such a call cannot be read, so nothing shows that the file changed while it ran.
  assert.deepEqual(bothRules(t, redirect, { ...times, until: 'no time', preload: changedAtTime(start) }), notOwn(times.crossed));
});

// What several calls on one handoff make each rule decide, the crossing of the rule handoff at minute 1. build gives the lines
// of the calls on that file, and the files of the handoffs were last changed at the given minute.
const severalCalls = (t, build, minute) => {
  const decided = (file, before) => {
    const w = world(t);
    const at = file(w.dir);
    silent(w.stop({ real: true, lines: [...before, ...build(at)], preload: changedAtTime(Date.parse(when(minute)))(w) }));
    return w.made();
  };
  return { archive: decided(note, []), handoff: decided(handoff, [over(1)]) };
};
const bash = (minute, command, how) => call(minute, 'Bash', { command }, how);
const inFolder = (file, command) => `cd '${path.dirname(file)}' && ${command}`;

test('own handoff: one this session wrote still counts after its own later command changed it, failed or from inside the folder', (t) => {
  const wroteThen = (last, how) => severalCalls(t, (file) => [...bash(2, `echo x > '${file}'`), ...bash(5, last(file), how)], 5);
  assert.deepEqual([
    wroteThen((file) => `echo y >> '${file}'; grep -c TODO '${file}'`, { failed: true }),
    wroteThen((file) => inFolder(file, `sed -i s/a/b/ ${path.basename(file)}`)),
  ], [OWN, OWN]);
});

test('own handoff: a first write that ends in a check that fails counts with a later command that works and names the file', (t) => {
  const then = (later) => severalCalls(t, (file) => [...bash(2, `echo x > '${file}'; grep -c TODO '${file}'`, { failed: true }), ...bash(5, later(file))], 2);
  assert.deepEqual([then((file) => `cat '${file}'`), then((file) => `git add '${file}'`)], [OWN, OWN]);
});

test('own handoff: a command that failed counts for nothing alone, and for a crossing not with one that worked before it', (t) => {
  const write = (file) => bash(2, `echo x > '${file}'`, { failed: true });
  assert.deepEqual(severalCalls(t, write, 2), { archive: [], handoff: notOwn(1).handoff });
  assert.deepEqual(severalCalls(t, (file) => [...bash(0, `cat '${file}'`), ...write(file)], 2), { archive: [ARCHIVE_LINE], handoff: notOwn(1).handoff });
});

test('own handoff: reads by the full name and by the bare name, changed later by another session, are taken by neither rule', (t) => {
  const read = (file) => [...bash(2, `cat '${file}'`), ...bash(5, inFolder(file, `cat ${path.basename(file)}`)), ...bash(8, `grep -c TODO '${file}'`, { failed: true })];
  assert.deepEqual(severalCalls(t, read, 30), notOwn(1));
});

test('own handoff: a later sed -i on a pattern is not counted, the limit that the header names', (t) => {
  assert.deepEqual(severalCalls(t, (file) => [...bash(2, `echo x > '${file}'`), ...bash(5, inFolder(file, 'sed -i s/a/b/ *.md'))], 5), notOwn(1));
});

test('own handoff: of several calls on one handoff each is judged by its own time and result', (t) => {
  const read = (file, minute, how) => bash(minute, `cat '${file}'`, how);
  const write = (file, minute) => bash(minute, `echo x > '${file}'`);
  assert.deepEqual(severalCalls(t, (file) => [...read(file, 2), ...write(file, 5)], 5), OWN, 'read, then written');
  assert.deepEqual(severalCalls(t, (file) => [...write(file, 5), ...read(file, 8)], 5), OWN, 'written, then read');
  // Two calls of one reply: the read ends first, and the file changes while the other one still runs.
  assert.deepEqual(severalCalls(t, (file) => {
    const [first, ended] = read(file, 2, { until: 3 });
    const [second, last] = bash(2, 'npm run handoffs/build', { until: 9 });
    return [first, second, ended, last];
  }, 6), notOwn(1), 'changed after the read ended');
});

test('own handoff: the decision line of archive names the time of the call, that of the change and whether the call had a result', (t) => {
  const decisionOf = (lines) => {
    const w = world(t);
    silent(w.stop({ real: true, lines: lines(note(w.dir)), preload: changedAtTime(Date.parse(when(3)))(w) }));
    const [{ time, ...fields }, ...others] = w.decisions();
    assert.deepEqual(others, []);
    return fields;
  };
  const write = (file) => bash(2, `echo x > '${file}'`, { until: 4 });
  const fields = { session: 'sess-1', caller: 'main', guard: 'session-check', rule: 'archive', verdict: 'would-deny', hatch: null, allowlist: null, reason: `F62 in ${ALPHA}: ${unarchived}`, item: ALPHA, serves: 'F62', cause: 'handoff-written', called: when(2), changed: when(3) };
  assert.deepEqual(decisionOf(write), { ...fields, ended: 'result' });
  assert.deepEqual(decisionOf((file) => write(file).slice(0, 1)), { ...fields, ended: 'no-result' });
});

// The rule of the memory server, on the hook of this checkout: the transcript carries the calls of the server and the lists of
// the servers that failed, and the profile and the fallback folder are scratch.
const FALLBACK = 'C:/Kaizen/tools/memory-fallback/memory-fallback.mjs';
const NOT_SAVED = 'the memory server did not answer and nothing was saved after it';
const NO_SERVER = 'this profile has no memory server and nothing was saved';
const outageLine = (what = NOT_SAVED) => `task-close-check: F64 in ${ALPHA}: ${what}: node ${FALLBACK} save --project <project> --title "<title>" --type <type> --content "<what was decided and done>"`;
// A call and its result, as the transcript keeps them.
const answered = (name, input, content, isError) => {
  const id = `toolu_${calls += 1}`;
  return [
    line('assistant', [{ type: 'tool_use', id, name, input }]),
    line('user', [{ type: 'tool_result', tool_use_id: id, content, ...(isError && { is_error: true }) }]),
  ];
};
const blocks = (text) => [{ type: 'text', text }];
const memSave = (project = 'workspace') => answered('mcp__engram__mem_save', { title: 'x' }, blocks(JSON.stringify({ id: 7, project, result: 'Memory saved: "x"' })));
const memFail = (why, name = 'mcp__engram__mem_save') => answered(name, { title: 'x' }, why, true);
const lost = () => memFail('MCP error -32000: Connection closed');
const SUMMARY = 'mcp__engram__mem_session_summary';
const NOT_CONNECTED = 'MCP server "engram" is not connected';
const NO_TOOL = '<tool_use_error>Error: No such tool available: mcp__engram__mem_save</tool_use_error>';
const REFUSED = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
const fallbackSave = (command = `node "${FALLBACK}" save --project workspace --title t --type note --content c`, { failed, tool = 'Bash', shown = 'created t.md' } = {}) => answered(tool, { command }, failed ? 'Exit code 2' : shown, failed);
// A change of the deferred tools: the names it adds, the servers still connecting and the list of those that failed when it
// has one.
const toolList = ({ failed, added = ['mcp__other__read'], connecting } = {}) => JSON.stringify({
  type: 'attachment',
  attachment: { type: 'deferred_tools_delta', addedNames: added, ...(connecting && { pendingMcpServers: connecting }), ...(failed && { failedMcpServers: failed.map((name) => ({ name, errorCode: 'ENOENT', error: 'spawn failed' })) }) },
});
const DOWN = () => toolList({ failed: ['engram'] });

// A world whose profile has the memory server unless told otherwise. No transcript here carries a usage or a handoff, so the
// other rules have nothing to say. asks and quiet are one Stop each, in a world of their own.
function memoryWorlds(t) {
  const make = ({ server = true } = {}) => {
    const w = world(t);
    const memory = path.join(w.base, 'memory');
    const profile = path.join(w.base, '.claude.json');
    const servers = (names, file = profile) => fs.writeFileSync(file, JSON.stringify({ mcpServers: Object.fromEntries(names.map((name) => [name, { command: name }])) }));
    if (server) servers(['engram']);
    const stop = (lines, { env = {}, ...options } = {}) => w.stop({ real: true, lines, env: { KAIZEN_ROOT: 'C:/Kaizen', KAIZEN_MEMORY_DIR: memory, ...env }, ...options });
    // A note of the fallback, saved by the tool; returns its id.
    const note = (project, title) => {
      const tool = path.join(repo, 'tools', 'memory-fallback', 'memory-fallback.mjs');
      const r = spawnSync(process.execPath, [tool, 'save', '--project', project, '--title', title, '--type', 'note', '--content', 'body'], { encoding: 'utf8', env: { ...process.env, KAIZEN_MEMORY_DIR: memory } });
      ran(r);
      return /^created (.*)\.md$/m.exec(r.stdout)[1];
    };
    return { ...w, memory, profile, servers, note, stop };
  };
  const quiet = (label, lines, options) => {
    const w = make(options);
    silent(w.stop(lines));
    assert.deepEqual(w.decisions(), [], label);
  };
  const asks = (label, lines, { what, ...options } = {}) => {
    const r = make(options).stop(lines);
    assert.equal(r.status, 2, `${label}: ${r.stderr}`);
    assert.deepEqual(stderrLines(r), [outageLine(what)], label);
  };
  return { make, quiet, asks };
}

test('outage: a save that failed with an outage text asks for a fallback note with the exact line and exit 2, and the Stop after it is silent', (t) => {
  const { make } = memoryWorlds(t);
  const w = make();
  const lines = lost();
  const r = w.stop(lines);
  ran(r, 2);
  assert.equal(r.stdout, '');
  assert.deepEqual(stderrLines(r), [outageLine()]);
  assert.deepEqual(w.made(), [`deny memory-fallback ${ALPHA} outage`]);
  assert.equal(w.decisions()[0].serves, 'F64');
  silent(w.stop(lines));
  // One line for each item of the session.
  const two = make();
  two.item('002 - Beta');
  const both = two.stop(lines);
  ran(both, 2);
  assert.deepEqual(stderrLines(both), [outageLine(), outageLine().replace(ALPHA, '002 - Beta')]);
  // With no KAIZEN_ROOT the line says where the tool is in Kaizen. The text of a result may be the content itself.
  const unset = make().stop(memFail('Connection closed'), { env: { KAIZEN_ROOT: '' } });
  ran(unset, 2);
  assert.deepEqual(stderrLines(unset), [outageLine().replace(FALLBACK, '<KAIZEN_ROOT>/tools/memory-fallback/memory-fallback.mjs')]);
});

test('outage: a failed save followed by one that answered or by a fallback save asks nothing, and a fallback save that failed is no proof', (t) => {
  const { quiet, asks } = memoryWorlds(t);
  quiet('a save that answered', [...lost(), ...memSave()]);
  quiet('a fallback save', [...lost(), ...fallbackSave()]);
  quiet('by PowerShell', [...lost(), ...fallbackSave(`node '${FALLBACK}' save --project workspace --title t --type note --content c`, { tool: 'PowerShell' })]);
  quiet('over two lines', [...lost(), ...fallbackSave(`node ${FALLBACK} \\\n  save --project workspace --title t --type note --content c`)]);
  quiet('one that wrote over a note, among other output', [...lost(), ...fallbackSave(undefined, { shown: 'x\r\nupdated my-plan.md\r\ndone' })]);
  // The proof is the line the tool prints, not the command that names it.
  asks('the command printed', [...lost(), ...fallbackSave(`echo "node ${FALLBACK} save --project workspace"`, { shown: `node ${FALLBACK} save --project workspace` })]);
  asks('the command searched', [...lost(), ...fallbackSave('grep -rn "memory-fallback.mjs save" docs', { shown: 'docs/a.md:3: node memory-fallback.mjs save' })]);
  asks('a refusal hidden by a pipe', [...lost(), ...fallbackSave(undefined, { shown: 'missing --type' })]);
  // A summary saves too, on both sides.
  quiet('a summary that answered', [...lost(), ...answered(SUMMARY, { content: 'x' }, blocks('{"project":"workspace"}'))]);
  asks('a summary that failed', memFail('Connection closed', SUMMARY));
  // Only a save with no error clears a lost one: a retry that no server answered, or that was refused, saved nothing, and nor
  // did a search. A fallback save after it is still the proof.
  for (const why of [NOT_CONNECTED, NO_TOOL, REFUSED]) {
    asks(`a retry: ${why}`, [...lost(), ...memFail(why)]);
    quiet(`a retry, then a fallback save: ${why}`, [...lost(), ...memFail(why), ...fallbackSave()]);
  }
  quiet('a tool that is gone after the fallback save', [...lost(), ...fallbackSave(), ...memFail(NO_TOOL)]);
  asks('a search that answered', [...lost(), ...answered('mcp__engram__mem_search', { query: 'x' }, blocks('[]'))]);
  asks('one that failed', [...lost(), ...fallbackSave(undefined, { failed: true })]);
  asks('one with no result', [...lost(), fallbackSave()[0]]);
  asks('one before the failed save', [...fallbackSave(), ...lost()]);
  asks('a save that failed after one', [...lost(), ...fallbackSave(), ...lost()]);
  asks('a search of the tool', [...lost(), ...fallbackSave(`node ${FALLBACK} search --project workspace save`)]);
});

test('outage: the server in the last failed list asks, and not one gone from it, answered by a later call or of another name', (t) => {
  const { quiet, asks } = memoryWorlds(t);
  asks('listed', [DOWN()]);
  asks('an entry with no list says nothing', [toolList({ failed: ['other', 'engram'] }), toolList()]);
  asks('a save that answered before the list', [...memSave(), DOWN()]);
  asks('a call that no server answered', [DOWN(), ...memFail(NO_TOOL)]);
  for (const why of ['Connection closed', NOT_CONNECTED]) asks(`a later call: ${why}`, [DOWN(), ...memFail(why, 'mcp__engram__mem_search')]);
  asks('down again after it came back', [DOWN(), ...fallbackSave(), toolList({ failed: [] }), DOWN()]);
  quiet('a server whose name only starts the same', [toolList({ failed: ['engram-cloud'] })]);
  asks('a fallback save before the list', [...fallbackSave(), DOWN()]);
  quiet('gone from the last list', [DOWN(), toolList({ failed: [] })]);
  quiet('gone, and another one there', [DOWN(), toolList({ failed: ['other'] })]);
  quiet('a call that answered later', [DOWN(), ...answered('mcp__engram__mem_search', { query: 'x' }, blocks('[]'))]);
  quiet('a call the server refused later', [DOWN(), ...memFail('ambiguous_project: choose one')]);
  quiet('another server that failed', [toolList({ failed: ['other'] })]);
  quiet('a fallback save after the list', [DOWN(), ...fallbackSave()]);
  // A later list repeats a server that is still down: it is the same outage, already saved.
  quiet('the list again after a fallback save', [DOWN(), ...fallbackSave(), DOWN()]);
  quiet('the list after a failed save and its fallback save', [...lost(), ...fallbackSave(), DOWN()]);
});

test('outage: no Engram call and a profile with no server asks, not with the server, its tools or a fallback save, and a profile that cannot be read is one line', (t) => {
  const { make, quiet, asks } = memoryWorlds(t);
  const none = { server: false, what: NO_SERVER };
  asks('no profile file', [toolList()], none);
  const other = make({ server: false });
  other.servers(['other']);
  const r = other.stop([toolList()]);
  ran(r, 2);
  assert.deepEqual(stderrLines(r), [outageLine(NO_SERVER)]);
  silent(other.stop([toolList()]));
  // The server that fails later is the same cause.
  silent(other.stop([toolList(), DOWN()]));
  const empty = make({ server: false });
  fs.writeFileSync(empty.profile, '{}');
  const bare = empty.stop([toolList()]);
  ran(bare, 2);
  assert.deepEqual(stderrLines(bare), [outageLine(NO_SERVER)]);
  // A call of a tool that is not there was sent to no server.
  asks('a call of a tool that is not there', [toolList(), ...memFail(NO_TOOL)], none);
  // A server of the project or of a plugin may still be connecting; the last list says so.
  for (const name of ['engram', 'plugin:engram:engram']) quiet(`${name} is connecting`, [toolList({ connecting: [name] })], none);
  asks('no longer connecting', [toolList({ connecting: ['engram'] }), toolList({ connecting: [] })], none);
  asks('another one is connecting', [toolList({ connecting: ['other'] })], none);
  quiet('the profile has the server', [toolList()]);
  // With no list of the tools it is not known that none of the server was added.
  quiet('no list of the tools', [under(0)], none);
  quiet('its tools were added', [toolList({ added: ['mcp__engram__mem_save'] })], none);
  quiet('its tools were added under the name of a plugin', [toolList({ added: ['mcp__plugin_memory_engram__mem_save'] })], none);
  quiet('a fallback save', [toolList(), ...fallbackSave()], none);
  quiet('a list named it as failed', [DOWN(), toolList({ failed: [] })], none);
  quiet('a call was made', [toolList(), ...memFail('content is required')], none);

  // The profile is the one of CLAUDE_CONFIG_DIR when that is set.
  for (const [inHome, inConfig] of [[false, true], [true, false]]) {
    const w = make({ server: inHome });
    const config = path.join(w.base, 'config');
    fs.mkdirSync(config);
    w.servers(inConfig ? ['engram'] : [], path.join(config, '.claude.json'));
    const stopped = w.stop([toolList()], { env: { CLAUDE_CONFIG_DIR: config } });
    if (inConfig) silent(stopped);
    else ran(stopped, 2);
  }

  for (const build of [(file) => fs.writeFileSync(file, '{ "env": sentinel'), (file) => fs.mkdirSync(file), (file) => fs.writeFileSync(file, 'null')]) {
    const bad = make({ server: false });
    build(bad.profile);
    const failed = bad.stop([toolList()]);
    onlyLine(failed, 'task-close-check: session rule memory-fallback failed: ');
    // The content of a profile may hold secrets: none of it is printed.
    assert.ok(!failed.stderr.includes('sentinel'), failed.stderr);
    assert.deepEqual(bad.decisions(), []);
  }
});

test('outage: an error of the caller is no outage: unknown project, missing text, a tool that does not exist', (t) => {
  const { quiet, asks } = memoryWorlds(t);
  asks('the same call with the text of an outage', lost());
  for (const why of ['ambiguous_project: choose one', 'project_transition_conflict', 'unknown project: x', 'content is required', NO_TOOL]) {
    quiet(why, memFail(why));
    quiet(`${why}, with no server in the profile`, memFail(why), { server: false });
  }
  // The text of an outage counts only at the start: an error of the server may quote any text.
  for (const why of ['Connection closed', NOT_CONNECTED]) quiet('an error that quotes the text of an outage', memFail(`unknown project: ${why}`));
  // It saved nothing, so the outage before it stays.
  asks('an error of the caller after an outage', [...lost(), ...memFail('content is required')]);
  quiet('the text in a result that is no error', answered('mcp__engram__mem_save', { title: 'x' }, blocks('saved: Connection closed')));
  quiet('another call of the server', memFail('Connection closed', 'mcp__engram__mem_search'));
});

test('outage: pending notes of the project of the last answered save ask with the count and both commands, not carried ones, those of another project or a result with no project', (t) => {
  const { make } = memoryWorlds(t);
  const carry = (project) => `node ${FALLBACK} pending --project ${project}, save each one with mem_save, then node ${FALLBACK} carried <id> --project ${project} --version <version> --as <memory id>`;
  const asked = (w, lines, what, project) => {
    const r = w.stop(lines);
    ran(r, 2);
    assert.deepEqual(stderrLines(r), [`task-close-check: F64 in ${ALPHA}: ${what} not in the memory server (project ${project}): ${carry(project)}`]);
    assert.deepEqual(w.made(), [`deny memory-fallback ${ALPHA} pending ${project}`]);
    silent(w.stop(lines));
  };
  const one = make();
  one.note('workspace', 'a');
  asked(one, memSave(), '1 note of the fallback is', 'workspace');
  // The name of the result is made canonical.
  const two = make();
  two.note('my-work-space', 'a');
  two.note('my-work-space', 'b');
  asked(two, memSave('_My_Work.Space_'), '2 notes of the fallback are', 'my-work-space');
  // The project is the field of the answer itself, not one of a record inside it.
  const inner = make();
  inner.note('workspace', 'a');
  asked(inner, answered('mcp__engram__mem_save', { title: 'x' }, blocks('{"previous":{"project":"other"},"project":"workspace"}')), '1 note of the fallback is', 'workspace');

  const quietWith = (label, build, lines) => {
    const w = make();
    build(w);
    silent(w.stop(lines));
    assert.deepEqual(w.decisions(), [], label);
  };
  quietWith('no note', () => {}, memSave());
  quietWith('carried', (w) => {
    const id = w.note('workspace', 'a');
    const tool = path.join(repo, 'tools', 'memory-fallback', 'memory-fallback.mjs');
    const run = (...args) => {
      const r = spawnSync(process.execPath, [tool, ...args, '--project', 'workspace'], { encoding: 'utf8', env: { ...process.env, KAIZEN_MEMORY_DIR: w.memory } });
      ran(r);
      return r.stdout;
    };
    run('carried', id, '--version', run('pending').split('\t')[2], '--as', '7');
  }, memSave());
  quietWith('a file that is no note', (w) => {
    fs.mkdirSync(path.join(w.memory, 'workspace'), { recursive: true });
    fs.writeFileSync(path.join(w.memory, 'workspace', 'README.md'), 'what this folder is\n');
  }, memSave());
  quietWith('another project', (w) => w.note('other', 'a'), memSave());
  quietWith('the project of an earlier save', (w) => w.note('other', 'a'), [...memSave('other'), ...memSave()]);
  quietWith('a result with no project', (w) => w.note('workspace', 'a'), answered('mcp__engram__mem_save', { title: 'x' }, blocks('Memory saved')));
  quietWith('the last save did not answer', (w) => w.note('workspace', 'a'), [...memSave(), ...memFail('content is required')]);
  quietWith('no save', (w) => w.note('workspace', 'a'), answered('mcp__engram__mem_search', { query: 'x' }, blocks('{"project":"workspace"}')));
});

test('outage: a call of a subagent and one copied from another session count for nothing', (t) => {
  const { quiet, asks } = memoryWorlds(t);
  const marked = (lines, extra) => lines.map((text) => JSON.stringify({ ...JSON.parse(text), ...extra }));
  for (const mark of [{ isSidechain: true }, { sessionId: 'sess-other' }]) {
    quiet('a save that failed', marked(lost(), mark));
    quiet('a failed list', marked([DOWN()], mark));
    asks('no proof by a fallback save', [...lost(), ...marked(fallbackSave(), mark)]);
    asks('no proof by a save', [...lost(), ...marked(memSave(), mark)]);
    asks('no call and no tool of its own', [toolList(), ...marked([...memSave(), toolList({ added: ['mcp__engram__mem_save'] })], mark)], { server: false, what: NO_SERVER });
  }

  // Nor does a value of another shape, and what the other rules read stays.
  const { make } = memoryWorlds(t);
  const odd = { toString: 1, valueOf: 1 };
  for (const lines of [memFail(odd), memFail([{ type: 'text', text: odd }, null]), [toolList({ added: [odd], connecting: [odd], failed: [odd] })]]) {
    const w = make();
    silent(w.stop([over(1), ...lines]));
    assert.deepEqual(w.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`]);
  }
  // A call of an odd shape, on the collector alone, as the hook itself takes a command as text.
  const collector = sessionFacts({});
  collector.entry({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: odd }, { type: 'tool_use', id: 'b', name: 'Bash', input: { command: odd } }] } }, 1);
  assert.ok(collector.facts({}), 'the facts of the session are told');
});

test('outage: with an outage due the pending notes are not asked, and a fallback folder that cannot be read is one line and no refusal', (t) => {
  const { make } = memoryWorlds(t);
  const w = make();
  w.note('workspace', 'a');
  const down = [...memSave(), DOWN()];
  const first = w.stop(down);
  ran(first, 2);
  assert.deepEqual(stderrLines(first), [outageLine()]);
  // Still down after the fallback save: nothing can be carried yet. Once a save answers, the notes are asked.
  silent(w.stop([...down, ...fallbackSave()]));
  const back = w.stop([...down, ...fallbackSave(), ...memSave()]);
  ran(back, 2);
  assert.ok(back.stderr.includes('1 note of the fallback is not in the memory server'), back.stderr);

  for (const build of [(folder) => fs.writeFileSync(folder, 'a file'), (folder) => fs.mkdirSync(path.join(folder, 'held.md'), { recursive: true })]) {
    const bad = make();
    fs.mkdirSync(bad.memory);
    build(path.join(bad.memory, 'workspace'));
    onlyLine(bad.stop(memSave()), 'task-close-check: session rule memory-fallback failed');
    assert.deepEqual(bad.decisions(), []);
    // With an outage due the folder is not read.
    const r = bad.stop([...memSave(), DOWN()]);
    ran(r, 2);
    assert.deepEqual(stderrLines(r), [outageLine()]);
  }
});

// The rule of the skill evaluation, on the hook of this checkout: the commits of a scratch repository, made at the times each
// case says, and the calls of git commit of the transcript. The state file of the decisions is under the scratch home.
const SKILL = '# demo\n';
const shaOf = (text) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
const unit = (name, text) => `${name} ${shaOf(text).slice(0, 12)}`;
const casesOf = (name) => ({ [`evals/skills/${name}/one/prompt.md`]: 'do it\n' });
const DEMO_SKILL = { 'skills/demo/SKILL.md': SKILL, ...casesOf('demo') };
const changed = (name, item = ALPHA) => `task-close-check: F07 in ${item}: the skill ${name} changed and nobody decided about its evaluation: ask the owner whether to run its evaluation (cost ${name}: unknown), then node C:/Kaizen/tools/skill-eval/skill-eval.mjs decide ${name} --answer no --quote "<owner words>", or --answer run --result <scored-result.json> after the run`;
const caseless = (name, item = ALPHA) => `task-close-check: F07 in ${item}: the skill ${name} changed and has no cases: nothing to decide`;

// A world with a repository of its own, whose git reads no configuration of this machine. commit writes the files, null to
// delete one, and commits them at that minute. stop runs the real hook.
function skillWorld(t) {
  const w = world(t);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    HOME: w.base, USERPROFILE: w.base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(w.base, 'gitconfig'),
    GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.invalid',
  };
  const repository = (name) => {
    const dir = path.join(w.base, name);
    fs.mkdirSync(dir);
    const git = (args, date, written = date) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...env, ...(date && { GIT_AUTHOR_DATE: written, GIT_COMMITTER_DATE: date }) } });
      ran(r);
      return r.stdout;
    };
    const write = (files) => {
      for (const [file, text] of Object.entries(files)) {
        const full = path.join(dir, file);
        if (text === null) { fs.rmSync(full); continue; }
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
      }
    };
    const commit = (minute, files) => {
      write(files);
      git(['add', '-A']);
      git(['commit', '-q', '--allow-empty', '-m', 'c'], new Date(when(minute)).toISOString());
    };
    git(['init', '-q', '-b', 'main']);
    git(['config', 'core.autocrlf', 'false']);
    return { dir, git, write, commit };
  };
  const repo = repository('checkout');
  const stop = (lines, { env: extra, ...options } = {}) => w.stop({ real: true, lines, env: { KAIZEN_ROOT: 'C:/Kaizen', ...extra }, ...options });
  const decided = (entry) => {
    const file = path.join(w.base, '.claude', 'kaizen', 'state', 'skill-eval.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${typeof entry === 'string' ? entry : JSON.stringify({ schema: 1, at: '2026-01-10T12:00:00.000Z', skill: 'demo', answer: 'no', quote: 'x', verdict: 'keep', ...entry })}\n`);
    return file;
  };
  return { ...w, ...repo, repository, decided, stop };
}
// A shell call of git commit and its result: made at minute `at`, answered at `end`.
const committed = (cwd, { at = 1, end = 3, command = 'git commit -qm c', tool = 'Bash', failed, background, moved, content = 'done', answered = true, extra = {} } = {}) => {
  const id = `toolu_${calls += 1}`;
  return [
    line('assistant', [{ type: 'tool_use', id, name: tool, input: { command, ...(background && { run_in_background: true }) } }], { timestamp: when(at), cwd, ...extra }),
    ...(answered ? [line('user', [{ type: 'tool_result', tool_use_id: id, content, ...(failed && { is_error: true }) }], { timestamp: when(end), cwd, ...(moved && { toolUseResult: { backgroundTaskId: 'b1' } }), ...extra })] : []),
  ];
};
// One Stop that asks nothing at all.
const nothing = (w, r, label) => {
  assert.deepEqual([r.status, r.stderr, r.stdout], [0, '', ''], label);
  assert.deepEqual(w.decisions(), [], label);
};
const refused = (r, lines, label) => {
  assert.equal(r.status, 2, `${label}: ${r.stderr}`);
  assert.deepEqual(stderrLines(r), lines, label);
};

test('decide: a commit of a skill with cases asks with the exact line and the cost, and the Stop after it is silent', (t) => {
  const w = skillWorld(t);
  w.commit(2, DEMO_SKILL);
  // A run of an older text gives the cost and is no proof.
  w.decided({ sha256: shaOf('older'), answer: 'run', usdPerRun: 0.1, quote: undefined });
  const lines = committed(w.dir);
  const r = w.stop(lines);
  refused(r, [changed('demo').replace('cost demo: unknown', 'cost demo: about 3.00 USD (30 runs, 0.100 USD a run, from 2026-01-10)')]);
  assert.equal(r.stdout, '');
  assert.deepEqual(w.made(), [`deny skill-eval ${ALPHA} ${unit('demo', SKILL)}`]);
  assert.equal(w.decisions()[0].serves, 'F07');
  assert.equal(w.decisions()[0].reason, `F07 in ${ALPHA}: the skill demo changed and nobody decided about its evaluation`);
  silent(w.stop(lines));

  // One line for each skill and item; a name with a blank is one quoted word of the command, one a shell reads gets no command.
  const several = skillWorld(t);
  several.item('002 - Beta');
  several.commit(2, { 'skills/my demo/SKILL.md': SKILL, ...casesOf('my demo'), 'skills/de$mo/SKILL.md': SKILL, ...casesOf('de$mo') });
  const both = several.stop(committed(several.dir));
  assert.equal(both.status, 2, both.stderr);
  const printed = stderrLines(both);
  assert.equal(printed.length, 4, both.stderr);
  for (const item of [ALPHA, '002 - Beta']) {
    assert.ok(printed.includes(changed('my demo', item).replace('decide my demo ', "decide 'my demo' ")), both.stderr);
    assert.ok(printed.includes(changed("'de\\x24mo'", item).replace(/node C:.*$/, () => "record the answer with tools/skill-eval; no command is printed, first fix the folder name in 'de\\x24mo', which holds a character a shell reads")), both.stderr);
  }
  // So does a checkout whose own tool lies behind such a name.
  const odd = skillWorld(t);
  const paid = odd.repository('a$b');
  paid.commit(2, { ...DEMO_SKILL, 'tools/skill-eval/skill-eval.mjs': '' });
  const noCommand = odd.stop(committed(paid.dir));
  assert.equal(noCommand.status, 2, noCommand.stderr);
  assert.match(noCommand.stderr, /, then record the answer with tools\/skill-eval; no command is printed, first fix the folder name in '[^']*a\\x24b\/tools\/skill-eval\/skill-eval\.mjs', which holds a character a shell reads\r?\n$/);
  const rooted = skillWorld(t);
  rooted.commit(2, DEMO_SKILL);
  refused(rooted.stop(committed(rooted.dir), { env: { KAIZEN_ROOT: 'C:/a(b)' } }), [changed('demo').replace(/node C:.*$/, "record the answer with tools/skill-eval; no command is printed, first fix the folder name in 'C:/a\\x28b\\x29/tools/skill-eval/skill-eval.mjs', which holds a character a shell reads")], 'a root a shell reads');

  // With no KAIZEN_ROOT its name stays.
  const unset = skillWorld(t);
  unset.commit(2, DEMO_SKILL);
  refused(unset.stop(committed(unset.dir), { env: { KAIZEN_ROOT: '' } }), [changed('demo').replace('C:/Kaizen', '<KAIZEN_ROOT>')]);

  // A commit in a linked worktree, whose text the main checkout does not have yet: the line names the tool of that worktree,
  // and the command as printed records the text that was committed.
  const main = skillWorld(t);
  for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(repo, folder), path.join(main.dir, folder), { recursive: true, filter: kept });
  main.commit(-60, DEMO_SKILL);
  const linked = path.join(main.base, 'linked tree');
  main.git(['worktree', 'add', '-q', '-b', 'side', linked]);
  fs.writeFileSync(path.join(linked, 'skills', 'demo', 'SKILL.md'), 'changed in the worktree\n');
  main.git(['-C', linked, 'commit', '-q', '-a', '-m', 'c'], new Date(when(2)).toISOString());
  const inWorktree = committed(linked);
  const env = { KAIZEN_ROOT: main.dir };
  const asked = main.stop(inWorktree, { env });
  assert.equal(asked.status, 2, asked.stderr);
  const [printedLine, ...more] = stderrLines(asked);
  assert.deepEqual(more, [], asked.stderr);
  const command = /, then (node .*), or --answer run --result /.exec(printedLine)[1].replace('<owner words>', 'not now');
  const [{ argv }] = parse(command, 'sh').commands;
  const answered = spawnSync(process.execPath, argv.slice(1), { cwd: main.base, encoding: 'utf8', env: { ...process.env, HOME: main.base, USERPROFILE: main.base } });
  ran(answered);
  fs.appendFileSync(path.join(main.root, ALPHA, 'metrics', 'ledger.jsonl'), `${JSON.stringify({ kind: 'session', time: new Date().toISOString(), id: 'sess-2' })}\n`);
  silent(main.stop(inWorktree, { env, session: 'sess-2' }));
  assert.match(printedLine, /, then node '[^']*\/linked tree\/tools\/skill-eval\/skill-eval\.mjs' decide demo --answer no --quote "<owner words>", or --answer run --result <scored-result\.json> after the run$/);
});

test('decide: a skill with no cases is one info line, and another file, a merge, a commit of nobody or of another session ask nothing', (t) => {
  const bare = skillWorld(t);
  bare.commit(2, { 'skills/bare/SKILL.md': SKILL, 'evals/skills/bare/one/notes.md': 'no prompt\n' });
  const lines = committed(bare.dir);
  const told = bare.stop(lines);
  assert.deepEqual([told.status, told.stdout], [0, ''], told.stderr);
  assert.deepEqual(stderrLines(told), [caseless('bare')]);
  assert.deepEqual(bare.decisions(), []);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(bare.state(), 'utf8')).said), [`skill-eval ${ALPHA} ${unit('bare', SKILL).replace(' ', '%20')} info`]);
  silent(bare.stop(lines));
  // Cases added later in the session: the question of that text is still owed.
  bare.commit(12, casesOf('bare'));
  refused(bare.stop([...lines, ...committed(bare.dir, { at: 11, end: 13 })]), [changed('bare')], 'cases added');
  // In log mode the line is printed too, and a name a shell reads is data.
  const logged = skillWorld(t);
  logged.guards({ mode: 'log' });
  logged.commit(2, { 'skills/a$b/SKILL.md': SKILL });
  const info = logged.stop(committed(logged.dir));
  assert.deepEqual([info.status, stderrLines(info)], [0, [caseless("'a\\x24b'")]], info.stderr);
  assert.deepEqual(logged.decisions(), []);
  // What was said is kept before it is said: a state that cannot be written says nothing.
  const unkept = skillWorld(t);
  unkept.commit(2, { 'skills/bare/SKILL.md': SKILL });
  fs.mkdirSync(unkept.stateDir, { recursive: true });
  fs.writeFileSync(unkept.state(), '{');
  onlyLine(unkept.stop(committed(unkept.dir)), NOT_KEPT);

  const quiet = (label, build) => {
    const w = skillWorld(t);
    w.commit(-60, DEMO_SKILL);
    nothing(w, w.stop(build(w)), label);
  };
  quiet('a commit of another file', (w) => {
    w.commit(2, { 'skills/demo/notes.md': 'x\n', 'SKILL.md': 'x\n', 'skills/deep/er/SKILL.md': 'x\n', 'other.txt': 'x\n' });
    return committed(w.dir);
  });
  quiet('a merge that brings the change', (w) => {
    w.git(['checkout', '-q', '-b', 'side']);
    w.commit(-30, { 'skills/demo/SKILL.md': 'side\n' });
    w.git(['checkout', '-q', 'main']);
    w.commit(-20, { 'other.txt': 'x\n' });
    w.git(['merge', '-q', '--no-ff', '-m', 'm', 'side'], new Date(when(2)).toISOString());
    return committed(w.dir);
  });
  quiet('a commit made before the session', (w) => committed(w.dir));
  quiet('a commit of nobody', (w) => { w.commit(30, { 'skills/demo/SKILL.md': 'x\n' }); return committed(w.dir); });
  quiet('a skill the last commit deleted', (w) => {
    w.commit(2, { 'skills/demo/SKILL.md': 'x\n' });
    w.commit(2, { 'skills/demo/SKILL.md': null });
    return committed(w.dir);
  });
  for (const extra of [{ isSidechain: true }, { sessionId: 'sess-other' }]) {
    quiet(JSON.stringify(extra), (w) => { w.commit(2, { 'skills/demo/SKILL.md': 'x\n' }); return committed(w.dir, { extra }); });
  }
  // A text that only names git commit is no call of it, and a folder that only a shell knows is not guessed.
  for (const command of ['git log --grep "git commit"', 'echo git commit', 'grep -rn "git commit" .', 'cd "$REPO" && git commit -qm c', 'git -C "$REPO" commit -qm c', 'git --git-dir=.git commit -qm c', 'wsl -d Ubuntu --exec git commit -qm c']) {
    quiet(command, (w) => { w.commit(2, { 'skills/demo/SKILL.md': 'x\n' }); return committed(w.dir, { command }); });
  }
  // Git is not asked when the session has no commit call.
  const none = skillWorld(t);
  none.commit(2, DEMO_SKILL);
  const counted = none.preload("import cp from 'node:child_process';\nimport { syncBuiltinESMExports } from 'node:module';\ncp.spawnSync = () => { throw new Error('a child was started'); };\nsyncBuiltinESMExports();");
  nothing(none, none.stop(call(2, 'Bash', { command: 'git status && git log' }), { preload: counted }), 'no commit call');

  // A value of another shape asks nothing, and what the other rules read stays.
  const odd = skillWorld(t);
  odd.commit(2, DEMO_SKILL);
  const shaped = (change) => committed(odd.dir).map((text) => {
    const entry = JSON.parse(text);
    change(entry);
    return JSON.stringify(entry);
  });
  const oddLines = [
    ...shaped((entry) => { entry.timestamp = 7; }),
    ...shaped((entry) => { entry.cwd = 7; }),
    ...shaped((entry) => { if (entry.message.content[0].input) entry.message.content[0].input.command = ['git commit']; }),
    ...shaped((entry) => { if (entry.message.content[0].input) entry.message.content[0].input = null; }),
    ...shaped((entry) => { if (entry.type === 'user') entry.timestamp = 'soon'; }),
  ];
  silent(odd.stop([over(1), ...oddLines]));
  assert.deepEqual(odd.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`]);
  // Values the hook itself takes as text only, on the collector alone.
  const value = { toString: 1, valueOf: 1 };
  const collector = sessionFacts({});
  const use = (content, extra) => collector.entry({ type: 'assistant', timestamp: when(1), cwd: odd.dir, message: { content }, ...extra }, 1);
  const bash = (command) => [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command } }];
  use(bash('git commit -m c'), { type: 'user', timestamp: value });
  use(bash(value));
  use(bash('git commit -m c'), { cwd: value });
  use([{ type: 'tool_result', tool_use_id: value }, { type: 'tool_use', id: 'b', name: value, input: value }]);
  assert.equal(collector.facts({}).commits, undefined);
});

test('decide: a decision for that text is the proof, and a second commit asks only when it gives a new text', (t) => {
  const w = skillWorld(t);
  w.commit(2, DEMO_SKILL);
  for (const answer of ['no', 'run']) {
    const proved = skillWorld(t);
    proved.commit(2, DEMO_SKILL);
    proved.decided({ sha256: shaOf(SKILL), answer });
    nothing(proved, proved.stop(committed(proved.dir)), answer);
  }
  w.decided({ sha256: shaOf('older') });
  w.decided({ sha256: shaOf(SKILL), skill: 'other' });
  const lines = committed(w.dir);
  refused(w.stop(lines), [changed('demo')], 'a decision for an older text');
  // The same text again, after another one and with CRLF: the same cause.
  w.commit(12, { 'skills/demo/SKILL.md': 'between\n' });
  w.commit(12, { 'skills/demo/SKILL.md': SKILL.replaceAll('\n', '\r\n') });
  lines.push(...committed(w.dir, { at: 11, end: 13 }));
  silent(w.stop(lines));
  w.commit(22, { 'skills/demo/SKILL.md': 'new\n' });
  lines.push(...committed(w.dir, { at: 21, end: 23 }));
  refused(w.stop(lines), [changed('demo')], 'a new text');
  assert.deepEqual(w.made(), [SKILL, 'new\n'].map((text) => `deny skill-eval ${ALPHA} ${unit('demo', text)}`));

  // The bytes of the text make the hash, whatever they spell, in a skill of any name, renamed or not.
  const accents = '# diseño, mañana, 1 €\n';
  const named = skillWorld(t);
  named.commit(-60, { 'skills/antes/SKILL.md': accents, ...casesOf('diseño') });
  named.commit(2, { 'skills/antes/SKILL.md': null, 'skills/diseño/SKILL.md': accents });
  refused(named.stop(committed(named.dir)), [changed('diseño').replace('decide diseño ', "decide 'diseño' ")], 'renamed, with accents');
  named.decided({ sha256: shaOf(accents), skill: 'diseño' });
  fs.rmSync(named.state());
  silent(named.stop(committed(named.dir)));

  // A line for that text that holds no answer, or one with no proof, is no decision and is told; a decision after it counts.
  for (const entry of [{ answer: undefined }, { answer: 'maybe' }, { quote: ' ' }, { answer: 'run', verdict: undefined }]) {
    const unproved = skillWorld(t);
    unproved.commit(2, DEMO_SKILL);
    unproved.decided({ sha256: shaOf(SKILL), ...entry });
    const told = unproved.stop(committed(unproved.dir));
    ran(told);
    assert.match(told.stderr, /^task-close-check: session rule skill-eval failed in 001 - Alpha: [^\n]*skill-eval\.jsonl line 1 holds no decision\r?\n$/, JSON.stringify(entry));
    unproved.decided({ sha256: shaOf(SKILL) });
    silent(unproved.stop(committed(unproved.dir)));
  }

  // The text of the commit of this session, not the one HEAD has by then.
  const later = skillWorld(t);
  later.commit(2, DEMO_SKILL);
  later.commit(30, { 'skills/demo/SKILL.md': 'of another session\n' });
  refused(later.stop(committed(later.dir)), [changed('demo')], 'a later commit of another session');
  assert.deepEqual(later.made(), [`deny skill-eval ${ALPHA} ${unit('demo', SKILL)}`]);

  // Of two checkouts the text of the latest commit is the one asked.
  const two = skillWorld(t);
  const other = two.repository('other');
  two.commit(12, DEMO_SKILL);
  other.commit(2, { 'skills/demo/SKILL.md': 'other\n', ...casesOf('demo') });
  refused(two.stop([...committed(other.dir), ...committed(two.dir, { at: 11, end: 13 })]), [changed('demo')], 'two checkouts');
  assert.deepEqual(two.made(), [`deny skill-eval ${ALPHA} ${unit('demo', SKILL)}`]);
  // A later one of a checkout that has no cases does not hide it.
  const bare = two.repository('bare');
  bare.commit(22, { 'skills/demo/SKILL.md': 'bare\n' });
  fs.rmSync(two.state());
  refused(two.stop([...committed(two.dir, { at: 11, end: 13 }), ...committed(bare.dir, { at: 21, end: 23 })]), [changed('demo')], 'a later one with no cases');
  bare.commit(32, { 'skills/demo/SKILL.md': null });
  fs.rmSync(two.state());
  silent(two.stop([...committed(two.dir, { at: 11, end: 13 }), ...committed(bare.dir, { at: 31, end: 33 })]));
});

test('decide: git -C, a moved folder and a commit whose result failed are read, within 2 seconds of the call and its result', (t) => {
  const asked = (label, options, { minute = 2, env, quiet = false } = {}) => {
    const w = skillWorld(t);
    w.commit(minute, DEMO_SKILL);
    // Away from the checkout: only the command names it.
    const { cwd = w.dir, ...call } = options(w);
    const r = w.stop(committed(cwd, call), { env });
    if (quiet) nothing(w, r, label);
    else refused(r, [changed('demo')], label);
  };
  const away = (command, tool) => (w) => ({ cwd: w.base, tool, command: command(w.dir) });
  asked('git -C', away((dir) => `git -C "${dir}" commit -qm c`));
  asked('git -C relative', away(() => 'git -C checkout commit -qm c'));
  asked('cd', away((dir) => `cd "${dir}" && git add -A && git commit -qm c`));
  asked('cd in a subshell and its commit', away(() => '(cd checkout && git commit -qm c)'));
  asked('a shell in the shell', away(() => 'bash -c "cd checkout && git commit -qm c"'));
  asked('rtk', () => ({ command: 'rtk git commit -qm c' }));
  asked('a subfolder', (w) => ({ cwd: path.join(w.dir, 'skills') }));
  asked('a subshell does not move the shell', () => ({ command: '(cd .. && ls); git commit -qm c' }));
  asked('PowerShell', away((dir) => `cd '${dir}'; git commit -qm c`, 'PowerShell'));
  asked('the folder left', (w) => ({ command: 'cd .. && git commit -qm c' }), { quiet: true });
  // A call that failed: only a commit its result shows is of this session.
  const push = { command: 'git commit -m c && git push', failed: true };
  const head = (w, ...args) => w.git(['rev-parse', ...args, 'HEAD']).trim();
  asked('a result that failed', (w) => ({ ...push, content: `Exit code 1\n[main ${head(w, '--short=7')}] c\n 1 file changed` }));
  asked('a result that failed, in blocks', (w) => ({ ...push, content: [{ type: 'text', text: `ok ${head(w)}` }] }));
  asked('a failed call and the commit of another session', () => ({ ...push, content: 'nothing to commit, working tree clean' }), { quiet: true });
  asked('a failed call that shows another commit', () => ({ ...push, content: '[main 1234567] c' }), { quiet: true });
  const unshown = skillWorld(t);
  unshown.commit(2, DEMO_SKILL);
  const noChild = unshown.preload("import cp from 'node:child_process';\nimport { syncBuiltinESMExports } from 'node:module';\ncp.spawnSync = () => { throw new Error('a child was started'); };\nsyncBuiltinESMExports();");
  nothing(unshown, unshown.stop(committed(unshown.dir, { ...push, content: 'nothing to commit' }), { preload: noChild }), 'no hash, no git');
  // A move inside ( ), $( ) or a wrapper ends with it.
  const elsewhere = (command) => (w) => { fs.mkdirSync(path.join(w.dir, 'x')); return { command }; };
  for (const command of ['(cd .. && ls) && git commit -qm c 2>&1 | tail -3', '(cd "$X" && ls) && git commit -qm c | tail -1', 'H=$(cd .. && pwd); git commit -qm c | tail -1',
    '(cd .. && ls); (git commit -qm c)', '(cd x && H=$(cd ../.. && pwd) && git commit -qm c)', '(cd x && bash -c "git commit -qm c")']) asked(command, elsewhere(command));
  asked('the group of a commit elsewhere', () => ({ command: '(cd .. && git commit -qm c) | tail -1' }), { quiet: true });
  // The forms a folder is written in.
  const slashes = (dir) => dir.split(path.sep).join('/');
  asked('two -C', away(() => 'git -C items -C ../checkout commit -qm c'));
  asked('the home folder', away(() => 'cd ~/checkout && git commit -qm c'));
  asked('a bare cd', (w) => ({ cwd: w.root, command: 'cd && git -C checkout commit -qm c' }));
  asked('timeout', () => ({ command: 'timeout 60 git commit -qm c' }));
  asked('winpty', () => ({ command: 'winpty git commit -qm c' }));
  for (const command of [(dir) => `Set-Location -Path:${dir} -ErrorAction Stop; git commit -qm c`, (dir) => `(cd ${dir}); git commit -qm c`, (dir) => `sl ${dir} -EA 0; git commit -qm c`,
    (dir) => `Push-Location -StackName s ${dir} -WarningAction Ignore; git commit -qm c`]) asked(`PowerShell ${command('x')}`, away(command, 'PowerShell'));
  if (process.platform === 'win32') {
    asked('a drive of Git Bash', away((dir) => `cd ${slashes(dir).replace(/^([A-Za-z]):/, '/$1')} && git commit -qm c`));
    asked('cmd', away((dir) => `cmd /c "cd /d ${dir} && git commit -qm c"`));
  }
  asked('after a popd', away(() => 'pushd checkout && popd && git commit -qm c'), { quiet: true });
  for (const command of ['GIT_DIR=../other/.git git commit -qm c', 'git --work-tree=.. commit -qm c']) asked(command, () => ({ command }), { quiet: true });
  // The rule of the lessons reads folders the same way: a lesson written after a finished ( ).
  const lesson = ladderWorld(t);
  lesson.put(SECOND, cueLesson('k'));
  refused(lesson.stop(committed(lesson.co, { command: `(cd checks && ls) && echo x >> ${SECOND} | cat` })), [ladderLine(lesson.co)], 'a lesson after a ( )');
  // The variables of git of the caller point somewhere else.
  asked('variables of git', () => ({}), { env: { GIT_DIR: 'nowhere', GIT_WORK_TREE: 'nowhere', GIT_INDEX_FILE: 'nowhere' } });

  // 2 seconds to each side of the call and its result, and 10 minutes after the call when there is none.
  const at = (minute, seconds) => new Date(Date.parse(when(minute)) + seconds * 1000).toISOString();
  for (const [label, minute, options, quiet] of [
    ['2 seconds before the call', at(1, -2), {}, false],
    ['3 seconds before the call', at(1, -3), {}, true],
    ['2 seconds after the result', at(3, 2), {}, false],
    ['3 seconds after the result', at(3, 3), {}, true],
    ['a call in the background', 8, { background: true }, false],
    ['10 minutes and 2 seconds after it', at(11, 2), { background: true }, false],
    ['later than that', at(11, 3), { background: true }, true],
    ['a call moved to the background', 8, { moved: true }, false],
    ['later than 10 minutes, moved', at(11, 3), { moved: true }, true],
    ['a call with no result', 8, { answered: false }, false],
    ['later with no result', 12, { answered: false }, true],
  ]) asked(label, () => options, { minute, quiet });
  // A commit of nobody between two calls, and an old one that this session amended: its author date is the old one.
  const between = skillWorld(t);
  between.commit(20, DEMO_SKILL);
  nothing(between, between.stop([...committed(between.dir), ...committed(between.dir, { at: 40, end: 42 })]), 'between two calls');
  const amended = skillWorld(t);
  amended.commit(-60, DEMO_SKILL);
  amended.git(['commit', '-q', '--amend', '--allow-empty', '-m', 'c'], new Date(when(2)).toISOString(), new Date(when(-60)).toISOString());
  refused(amended.stop(committed(amended.dir)), [changed('demo')], 'an amend');
});

test('decide: a git that fails and a broken state file are one line and no refusal', (t) => {
  // git is replaced for the sub-command that fails; what it was started with is kept.
  const fakeGit = (w, fail) => w.preload(`import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawnSync;
cp.spawnSync = (program, args, options) => {
  if (program !== 'git') return spawn(program, args, options);
  fs.appendFileSync(${JSON.stringify(path.join(w.base, 'git-calls'))}, JSON.stringify({ args, timeout: options.timeout, variables: Object.keys(options.env ?? process.env).filter((key) => /^GIT_/i.test(key)) }) + '\\n');
  const failed = (${fail})(args, options);
  return failed ?? spawn(program, args, options);
};
syncBuiltinESMExports();`);
  const FAILED = 'task-close-check: session rule skill-eval failed';
  const oneLine = (w, r, end, label) => {
    ran(r);
    const [only, ...others] = stderrLines(r);
    assert.deepEqual(others, [], label);
    assert.ok(only?.startsWith(FAILED) && only.endsWith(end), `${label}: ${r.stderr}`);
    assert.deepEqual(w.decisions(), [], label);
  };
  const world2 = () => {
    const w = skillWorld(t);
    w.commit(2, DEMO_SKILL);
    return w;
  };
  for (const [sub, result, end] of [
    ['log', '{ status: 128, stdout: "", stderr: "fatal: bad" }', '(exit 128)'],
    ['cat-file', '{ status: 1, stdout: "", stderr: "" }', '(exit 1)'],
    ['log', '{ status: null, error: Object.assign(new Error("late"), { code: "ETIMEDOUT" }) }', '(ETIMEDOUT)'],
    ['rev-parse', '{ status: 128, stdout: "", stderr: "fatal: bad" }', '(exit 128)'],
    ['rev-parse', '{ status: null, error: Object.assign(new Error("none"), { code: "ENOENT" }) }', '(ENOENT)'],
  ]) {
    const w = world2();
    const preload = fakeGit(w, `(args) => (args.includes(${JSON.stringify(sub)}) ? ${result} : undefined)`);
    oneLine(w, w.stop(committed(w.dir), { preload }), end, sub);
  }

  // What git is started with: a time limit, no variable of git of the caller and nothing a checkout configures.
  const seen = world2();
  refused(seen.stop(committed(seen.dir), { preload: fakeGit(seen, '() => undefined'), env: { GIT_DIR: 'nowhere', GIT_EXTERNAL_DIFF: 'x', git_pager: 'x' } }), [changed('demo')], 'as git answers');
  const started = fs.readFileSync(path.join(seen.base, 'git-calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(started.map((c) => c.args.find((a) => ['rev-parse', 'log', 'cat-file'].includes(a))), ['rev-parse', 'log', 'cat-file']);
  for (const c of started) {
    assert.ok(c.timeout > 4900 && c.timeout <= 5000, `${c.timeout}`);
    assert.deepEqual(c.variables, ['GIT_NO_LAZY_FETCH']);
    assert.ok(c.args.includes('core.fsmonitor=false'), c.args.join(' '));
  }
  // rev-parse runs no hook and no pager; the two that read the history are told so.
  for (const c of started.slice(1)) assert.ok(c.args.filter((a) => a.startsWith('core.hooksPath=')).join() === `core.hooksPath=${process.platform === 'win32' ? '//./NUL' : '/dev/null'}` && c.args.includes('--no-pager'), c.args.join(' '));
  for (const flag of ['--no-ext-diff', '--no-textconv', '--no-show-signature', '--no-merges']) assert.ok(started[1].args.includes(flag), flag);

  // All the children of one Stop share 10 seconds: the clock of the hook is moved on by each of them.
  const slow = skillWorld(t);
  const checkouts = ['a', 'b', 'c', 'd', 'e'].map((name) => { const each = slow.repository(name); each.commit(2, { [`skills/${name}/SKILL.md`]: SKILL, ...casesOf(name) }); return each; });
  const late = slow.stop(checkouts.flatMap(({ dir }) => committed(dir)), { preload: fakeGit(slow, `() => { const now = Date.now; Date.now = () => now() + 1700; }`) });
  ran(late);
  assert.match(late.stderr, /^task-close-check: session rule skill-eval failed: git took all of its 10 seconds, and not every commit was read\r?\n$/);
  const limits = fs.readFileSync(path.join(slow.base, 'git-calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).timeout);
  assert.equal(limits.length, 6);
  assert.ok(limits[0] > 4900 && limits[0] <= 5000, `${limits}`);
  assert.ok(limits.at(-1) > 0 && limits.at(-1) < 1700, `${limits}`);

  // A folder on a share is not looked at, nor is git started for it, and one whose top is on a share is not read. Every fs
  // call and every child is recorded; one that names the share is not run, so that no share is ever asked.
  if (process.platform === 'win32') {
    const shared = world2();
    const linked = shared.repository('linked');
    const touched = path.join(shared.base, 'touched');
    const watched = shared.preload(`import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const append = fs.appendFileSync;
const note = (text) => append(${JSON.stringify(touched)}, text + '\\n');
const onShare = (value) => /Kaizen-Test/i.test(String(value));
for (const name of Object.keys(fs).filter((key) => key.endsWith('Sync') && typeof fs[key] === 'function')) {
  const real = fs[name];
  fs[name] = Object.assign((first, ...rest) => {
    if ((typeof first === 'string' || Buffer.isBuffer(first)) && onShare(first) && !/appendFile|writeFile/.test(name)) { note('fs.' + name); throw new Error('a share was read'); }
    return real(first, ...rest);
  }, real);
}
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const real = cp[name];
  cp[name] = (...args) => {
    const text = JSON.stringify([args[0], args[1], (args[2] ?? args[1])?.cwd]);
    note('child ' + text);
    if (onShare(text)) return { status: 1, stdout: '', stderr: '' };
    if (args[2]?.cwd?.endsWith('linked') && args[1].includes('rev-parse')) return { status: 0, stdout: '//wsl.localhost/Kaizen-Test/y\\n', stderr: '' };
    return real(...args);
  };
}
syncBuiltinESMExports();`);
    const share = '//wsl.localhost/Kaizen-Test/x';
    const lines = [...committed(share), ...committed(shared.base, { command: `git -C ${share} commit -qm c` }), ...committed(linked.dir), ...committed(shared.dir)];
    refused(shared.stop(lines, { preload: watched }), [changed('demo')], 'shares');
    const records = fs.readFileSync(touched, 'utf8').split('\n').filter(Boolean);
    assert.ok(records.some((record) => record.startsWith('child ') && record.includes('rev-parse')), 'the children are recorded');
    assert.deepEqual(records.filter((record) => record.startsWith('fs.') || /Kaizen-Test/i.test(record)), []);
  }

  // A git that hangs: all the children of one Stop share 10 seconds, so each gets the time that is left. The clock of the hook
  // is moved 8 seconds on by the first child, so that 2 seconds are left to wait for.
  const hung = skillWorld(t);
  const stuck = ['a', 'b', 'c'].map((name) => { const each = hung.repository(name); each.commit(2, { [`skills/${name}/SKILL.md`]: SKILL, ...casesOf(name) }); return each; });
  const hangs = fakeGit(hung, `(args, options) => {
    if (args.includes('rev-parse') && !globalThis.moved) { globalThis.moved = true; const now = Date.now; Date.now = () => now() + 8000; }
    return args.includes('log') ? spawn(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)'], options) : undefined;
  }`);
  const started10 = Date.now();
  const stopped = hung.stop(stuck.flatMap(({ dir }) => committed(dir)), { preload: hangs });
  const took = Date.now() - started10;
  ran(stopped);
  assert.match(stopped.stderr, /^task-close-check: session rule skill-eval failed: git log failed in [^\n]*a \(ETIMEDOUT\)\r?\n$/);
  // With no deadline for all of them, the three hung children take 5 seconds each, so the Stop takes 15 at least.
  assert.ok(took < 15_000, `${took} ms`);
  const waits = fs.readFileSync(path.join(hung.base, 'git-calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(waits.filter((c) => c.args.includes('log')).every((c) => c.timeout > 0 && c.timeout <= 2000), JSON.stringify(waits.map((c) => c.timeout)));

  // A folder that is gone or is no repository holds no commit; one that fails leaves the others asked.
  const gone = world2();
  nothing(gone, gone.stop([...committed(path.join(gone.base, 'gone')), ...committed(gone.base)]), 'no repository');
  const mixed = world2();
  const broken = mixed.repository('broken');
  fs.writeFileSync(path.join(broken.dir, '.git', 'HEAD'), 'not a ref');
  const partly = mixed.stop([...committed(broken.dir), ...committed(mixed.dir)]);
  assert.equal(partly.status, 2, partly.stderr);
  const [first, ...rest] = stderrLines(partly);
  assert.ok(first.startsWith(`${FAILED}: `) && first.includes('broken'), partly.stderr);
  assert.deepEqual(rest, [changed('demo')], partly.stderr);
  // A commit of a repository that holds none yet: the call failed and there is nothing to read.
  const unborn = skillWorld(t);
  nothing(unborn, unborn.stop(committed(unborn.dir, { failed: true })), 'no commit yet');

  // A folder that cannot be looked at, and cases that cannot be listed.
  const held = world2();
  const locked = held.preload(`const stat = fs.statSync;
fs.statSync = (file, ...rest) => { if (String(file).endsWith('checkout')) throw Object.assign(new Error('EACCES: held'), { code: 'EACCES' }); return stat(file, ...rest); };`);
  oneLine(held, held.stop(committed(held.dir), { preload: locked }), 'EACCES: held', 'stat');
  const unlisted = skillWorld(t);
  unlisted.commit(2, { 'skills/demo/SKILL.md': SKILL, 'evals/skills/demo': 'a file\n' });
  const listing = unlisted.stop(committed(unlisted.dir));
  ran(listing);
  assert.ok(listing.stderr.startsWith(`${FAILED}: ENOTDIR`), listing.stderr);
  assert.equal(stderrLines(listing).length, 1, listing.stderr);
  assert.deepEqual(unlisted.decisions(), []);

  // A state file that has a broken line, or cannot be read.
  for (const [label, build] of [
    ['a broken line', (w) => w.decided('x{')],
    ['a folder in its place', (w) => { const file = w.decided({ sha256: 'x' }); fs.rmSync(file); fs.mkdirSync(file); }],
  ]) {
    const w = world2();
    build(w);
    const r = w.stop([over(1), ...committed(w.dir)]);
    ran(r);
    const [only, ...others] = stderrLines(r);
    assert.deepEqual(others, [], label);
    assert.ok(only?.startsWith(`${FAILED} in ${ALPHA}: `) && /skill-eval\.jsonl(?: line 1 cannot be read|: EISDIR)$/.test(only), `${label}: ${r.stderr}`);
    // The other rules are still asked.
    assert.deepEqual(w.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`], label);
  }
});

// The rule of the lesson ladder, on the hook of this checkout: a scratch Kaizen checkout, whose name holds a blank, and its
// library. The transcript carries the calls that wrote a lesson.
const cueLesson = (key, step) => `# Lesson\n\n- Date: 2026-01-01\n- Cue key: ${key}\n${step === undefined ? '' : `- Next step: ${step}\n`}`;
const FIRST = 'lessons/2026-01-01-first.md';
const SECOND_NAME = '2026-01-02-second.md';
const SECOND = `lessons/${SECOND_NAME}`;
const NEEDS_STEP = 'is lesson 2 of the key k and lacks - Next step: script:, hook: or none: with a path, "to build" or a reason';
const BAD_STEP = 'has a next step that is not script:, hook: or none: with a text';
const slash = (file) => file.split(path.sep).join('/');
// The Kaizen root of these cases: this checkout, whose check judges the library of any other.
const KAIZEN = slash(path.resolve(repo));
const quoted = (file) => (/[^\w./:-]/.test(file) ? `'${file}'` : file);
const ladderLine = (checkout, problem = NEEDS_STEP, file = SECOND) => {
  const check = `node ${quoted(`${KAIZEN}/checks/check-lessons.mjs`)}`;
  return `task-close-check: F04 in ${ALPHA}: ${file} ${problem}: see the keys in use with ${check} --keys --kaizen-root '${slash(checkout)}', correct the lesson, then run ${check} --library --kaizen-root '${slash(checkout)}'`;
};
// The library holds a first lesson of the key k; a case puts the others.
function ladderWorld(t) {
  const w = world(t);
  const put = (file, text, at = co) => {
    const full = path.join(at, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    return full;
  };
  const checkout = (name, files = ['CORE.md', 'checks/check-lessons.mjs']) => {
    const dir = path.join(w.base, name);
    for (const file of files) put(file, '', dir);
    put(FIRST, cueLesson('k'), dir);
    return dir;
  };
  const co = checkout('kaizen copy');
  const stop = (lines, { env, ...options } = {}) => w.stop({ real: true, lines, env: { KAIZEN_ROOT: KAIZEN, ...env }, ...options });
  return { ...w, co, checkout, put, stop };
}
// A call of an edit tool, from an entry of that folder.
const edited = (file, { name = 'Write', key = 'file_path', cwd, at = 1 } = {}) => {
  const id = `toolu_${calls += 1}`;
  return [
    line('assistant', [{ type: 'tool_use', id, name, input: { [key]: file } }], { timestamp: when(at), cwd }),
    line('user', [{ type: 'tool_result', tool_use_id: id, content: 'done' }], { timestamp: when(at), cwd }),
  ];
};
const marked = (lines, extra) => lines.map((l) => JSON.stringify({ ...JSON.parse(l), ...extra }));
// The time of a call that is made that long after the file was last changed.
const sinceChange = (file, ms) => {
  const stat = fs.statSync(file);
  return new Date(Math.floor(Math.max(stat.ctimeMs, stat.birthtimeMs)) + ms).toISOString();
};

test('ladder: a session that wrote a second lesson with no next step is asked the exact line with exit 2, and the Stop after it is silent', (t) => {
  const w = ladderWorld(t);
  // The check of the checkout itself, which may be older or of a stranger, is never the one to run.
  w.put('checks/check-lessons.mjs', 'process.exit(7);');
  const lines = edited(w.put(SECOND, cueLesson('k')));
  const r = w.stop(lines);
  refused(r, [ladderLine(w.co)], 'the second lesson');
  assert.equal(r.stdout, '');
  assert.deepEqual(w.made(), [`deny lesson-ladder ${ALPHA} ${unit(SECOND_NAME, cueLesson('k'))}`]);
  assert.deepEqual([w.decisions()[0].serves, w.decisions()[0].reason], ['F04', `F04 in ${ALPHA}: ${SECOND} ${NEEDS_STEP}`]);
  silent(w.stop(lines));

  const commands = stderrLines(r)[0].split(': see the keys in use with ')[1].split(', correct the lesson, then run ');
  const [keys, library] = commands.map((command) => {
    const [{ argv }] = parse(command, 'sh').commands;
    return spawnSync(process.execPath, argv.slice(1), { cwd: w.base, encoding: 'utf8' });
  });
  assert.deepEqual([keys.status, keys.stdout], [0, `k 2: 2026-01-01-first.md, ${SECOND_NAME}\n`], keys.stderr);
  assert.deepEqual([library.status, library.stdout], [1, `FAIL ${SECOND} | ${NEEDS_STEP}\nLIBRARY FAIL 1/2\n`], library.stderr);

  // A folder name a shell would act on is told in place of a command that names another folder.
  const odd = ladderWorld(t);
  const named = odd.checkout('kaizen (copy)');
  const unnamed = stderrLines(odd.stop(edited(odd.put(SECOND, cueLesson('k'), named))));
  assert.deepEqual(unnamed, [`task-close-check: F04 in ${ALPHA}: ${SECOND} ${NEEDS_STEP}: no command is printed, first fix the folder name in '${slash(named).replace('(', '\\x28').replace(')', '\\x29')}', which holds a character a shell reads`]);
  // So is that of Kaizen; with none, the command says where it goes.
  const root = ladderWorld(t);
  const told = stderrLines(root.stop(edited(root.put(SECOND, cueLesson('k'))), { env: { KAIZEN_ROOT: 'C:/kaizen (copy)' } }));
  assert.deepEqual(told, [`task-close-check: F04 in ${ALPHA}: ${SECOND} ${NEEDS_STEP}: no command is printed, first fix the folder name in 'C:/kaizen \\x28copy\\x29', which holds a character a shell reads`]);
  const unset = ladderWorld(t);
  const [placeholder] = stderrLines(unset.stop(edited(unset.put(SECOND, cueLesson('k'))), { env: { KAIZEN_ROOT: '' } }));
  assert.ok(placeholder.includes(`then run node <KAIZEN_ROOT>/checks/check-lessons.mjs --library --kaizen-root '${slash(unset.co)}'`), placeholder);

  // Two lessons of one session are both told, and a name is printed as data.
  const two = ladderWorld(t);
  const THIRD = 'lessons/2026-01-03-$i.md';
  refused(two.stop([...edited(two.put(SECOND, cueLesson('k'))), ...edited(two.put(THIRD, cueLesson('k')))]),
    [ladderLine(two.co), ladderLine(two.co, NEEDS_STEP.replace('lesson 2', 'lesson 3'), "'lessons/2026-01-03-\\x24i.md'")], 'two lessons');

  // One cause for each item of the session, and log mode records it with nothing printed.
  const logged = ladderWorld(t);
  logged.guards({ mode: 'log' });
  logged.item('002 - Beta');
  silent(logged.stop(edited(logged.put(SECOND, cueLesson('k')))));
  assert.deepEqual(logged.made(), [ALPHA, '002 - Beta'].map((item) => `would-deny lesson-ladder ${item} ${unit(SECOND_NAME, cueLesson('k'))}`));
});

test('ladder: no lesson written, a good lesson beside a bad one of others, and a command that only read the bad one are asked nothing', (t) => {
  const w = ladderWorld(t);
  const bad = w.put(SECOND, cueLesson('k'));
  nothing(w, w.stop(call(1, 'Bash', { command: 'git status && git log -- lessons' })), 'no lesson');
  nothing(w, w.stop(edited(w.put('lessons/2026-01-03-good.md', cueLesson('other')))), 'a good one');
  nothing(w, w.stop(edited(bad, { name: 'Read' })), 'the Read tool');
  // A command that only reads it asks nothing, whenever the file changed: here it changed after the call, as a checkout or a merge
  // of the session changes it.
  for (const command of [`cat ${SECOND}`, `git merge -q other && git diff HEAD~1 -- ${SECOND}`, `sed -n 1,5p ${SECOND}`, `wc -l < ${SECOND}`, `cat ${SECOND} > ../o.txt`,
    `(git checkout -q other; grep -n Cue ${SECOND} 2>/dev/null | head)`, `git commit -qF - <<'EOF'\nabout ${SECOND}\nEOF`, `git checkout -q other -- ${SECOND}`]) {
    nothing(w, w.stop(committed(w.co, { command })), command);
  }
  nothing(w, w.stop(committed(w.co, { tool: 'PowerShell', command: `(Get-Content lessons\\${SECOND_NAME})[0]; Select-String Cue lessons\\${SECOND_NAME}` })), 'PowerShell');
  const named = [`head -1 ${SECOND}`, `tail -1 ${SECOND}`, `less ${SECOND}`, `more ${SECOND}`, `rg Cue ${SECOND}`, `diff ${SECOND} ${FIRST}`, `ls ${SECOND}`, `stat ${SECOND}`,
    `test -f ${SECOND}`, `[ -f ${SECOND} ]`, `echo ${SECOND}`, `printf %s ${SECOND}`].join('; ');
  nothing(w, w.stop(committed(w.co, { command: named })), 'the readers of a shell');
  for (const command of [`rtk cat ${SECOND}`, `rtk read ${SECOND}`, `rtk proxy grep -n Cue ${SECOND}`, `rtk -v ls ${SECOND}`, `rtk git diff -- ${SECOND}`, `node x.mjs < ${SECOND}`]) {
    nothing(w, w.stop(committed(w.co, { command })), command);
  }
  const lessonPs = `lessons\\${SECOND_NAME}`;
  for (const command of [`gc ${lessonPs}; type ${lessonPs}; sls Cue ${lessonPs}; Get-ChildItem ${lessonPs}; gci ${lessonPs}; Get-Item ${lessonPs}; Test-Path ${lessonPs}`,
    `$t = Get-Content ${lessonPs}`, `$t = (Get-Content -Raw ${lessonPs})`, `(git show HEAD:${SECOND})`]) {
    nothing(w, w.stop(committed(w.co, { tool: 'PowerShell', command })), command);
  }
  // One that may write it asks nothing when it left the file as it was.
  const at = sinceChange(bad, 60_000);
  for (const command of [`echo x >> ${SECOND}`, `node -e 0 ${SECOND}`, `cat '${slash(bad)}'`, `cat ${SECOND}`, `grep -n Cue ${SECOND} | head`, `git diff -- ${SECOND}`, `git add ${SECOND} && git commit -qm c`]) {
    nothing(w, w.stop(committed(w.co, { at, end: at, command })), command);
  }
  const close = sinceChange(bad, 1);
  nothing(w, w.stop(committed(w.co, { at: close, end: close, command: `echo x >> ${SECOND}` })), 'right after the change');
});

test('ladder: by an edit tool, by a shell command with an absolute path and with one relative to the folder of its entry; a failed call, a subagent, a copy of another session, a folder that is no Kaizen checkout and lessons/README.md ask nothing', (t) => {
  // One Stop in a world of its own, with the bad lesson there.
  const made = (build) => {
    const w = ladderWorld(t);
    const file = w.put(SECOND, cueLesson('k'));
    return { w, r: w.stop(build(w, file)) };
  };
  const asked = (label, build) => {
    const { w, r } = made(build);
    refused(r, [ladderLine(w.co)], label);
  };
  const quiet = (label, build) => {
    const { w, r } = made(build);
    nothing(w, r, label);
  };
  // A shell call whose entry is in the folder away from the checkout, unless given.
  const shell = (command, { cwd, tool, ...rest } = {}) => (w, file) => committed(cwd?.(w) ?? w.base, { command: command(w, file), tool, ...rest });
  const inside = { cwd: (w) => w.co };

  for (const [name, key] of [['Write', 'file_path'], ['Edit', 'file_path'], ['MultiEdit', 'file_path'], ['NotebookEdit', 'notebook_path']]) {
    asked(name, (w, file) => edited(file, { name, key }));
  }
  asked('a relative path of an edit tool', (w) => edited(SECOND, { cwd: w.co }));
  asked('an absolute path', shell((w, file) => `echo x >> '${slash(file)}'`));
  asked('the path of the system', shell((w, file) => `echo x >> "${file}"`));
  asked('a relative path', shell(() => `echo x >> ${SECOND}`, inside));
  asked('from a subfolder', shell(() => `echo x >> ../${SECOND}`, { cwd: (w) => path.join(w.co, 'checks') }));
  asked('a moved folder', shell((w) => `cd '${slash(w.co)}' && sed -i s/a/b/ ${SECOND}`));
  asked('into lessons', shell(() => `cd lessons && echo x >> ${SECOND_NAME}`, inside));
  asked('the home folder', shell(() => `echo x >> ~/"kaizen copy"/${SECOND}`));
  asked('a heredoc', shell(() => `cat > ${SECOND} <<'EOF'\ntext\nEOF`, inside));
  asked('a script that names it', shell(() => `node -e "require('fs').appendFileSync('${SECOND}', '')"`, inside));
  asked('a script from a heredoc', shell(() => `python - <<'PY'\nopen('${SECOND}', 'a')\nPY`, inside));
  asked('PowerShell', shell(() => `Set-Content -Path:lessons\\${SECOND_NAME} x`, { ...inside, tool: 'PowerShell' }));
  asked('a variable of PowerShell that takes the path', shell(() => `$f = "lessons\\${SECOND_NAME}"; Add-Content $f x`, { ...inside, tool: 'PowerShell' }));
  if (process.platform === 'win32') asked('a drive as Git Bash writes it', shell((w, file) => `echo x >> '${slash(file).replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)}'`));
  asked('at the time of the change', (w, file) => {
    const at = sinceChange(file, 0);
    return committed(w.co, { at, end: at, command: `echo x >> ${SECOND}` });
  });
  // An edit is the write itself: its time says nothing, nor does its lack.
  asked('an edit with a later time', (w, file) => edited(file, { at: sinceChange(file, 60_000) }));
  asked('an edit with no time', (w, file) => marked(edited(file), { timestamp: undefined }));
  if (process.platform === 'win32') for (const name of ['2026-01-02-SECOND.md', '2026-01-02-second.MD']) asked(name, (w) => edited(path.join(w.co, 'lessons', name)));
  // The moves of a command.
  asked('a move in a group', shell((w) => `(cd '${slash(w.co)}' && echo x >> ${SECOND})`));
  asked('a move that stays in its group', shell(() => `(cd checks && ls); echo x >> ${SECOND}`, inside));
  asked('two moves', shell(() => `cd lessons && cd .. && echo x >> ${SECOND}`, inside));
  // The places of a command that may name the file.
  asked('a value set before a command', shell(() => `F=${SECOND} sh -c 'echo x >> $F'`, inside));
  asked('an operand with a name', shell(() => `dd of=${SECOND}`, inside));
  asked('a method of PowerShell', shell(() => `[IO.File]::AppendAllText("lessons\\${SECOND_NAME}", "x")`, { ...inside, tool: 'PowerShell' }));
  asked('a script that is run after it', shell(() => `cat > ../fix.py <<'PY'\nopen('${SECOND}', 'a')\nPY\npython ../fix.py`, inside));
  asked('sed in place', shell(() => `sed -n -Ei.bak s/a/b/p ${SECOND}`, inside));
  asked('a heredoc piped into a script', shell(() => `cat <<'PY' | python -\nopen('${SECOND}', 'a')\nPY`, inside));
  asked('a here-string', shell(() => `python - <<< "open('${SECOND}', 'a')"`, inside));
  // The folder and the file named apart.
  for (const command of [`cp drafts/${SECOND_NAME} lessons/`, `git mv drafts/${SECOND_NAME} lessons`, `cp -t lessons drafts/${SECOND_NAME}`, `cd lessons && cp ../drafts/${SECOND_NAME} .`, `node -e "w(p.join('lessons', '${SECOND_NAME}'))"`, `mv drafts/${SECOND_NAME} lessons`]) asked(command, shell(() => command, inside));
  asked('an absolute target', shell((w) => `cp drafts/${SECOND_NAME} "${slash(w.co)}/lessons/"`, inside));
  for (const command of [`Copy-Item drafts\\${SECOND_NAME} -Destination:lessons`, `Rename-Item lessons\\old.md ${SECOND_NAME}`,
    `Copy-Item drafts\\${SECOND_NAME} lessons`, `Set-Content (Join-Path 'lessons' '${SECOND_NAME}') x`]) asked(command, shell(() => command, { ...inside, tool: 'PowerShell' }));
  // A command may write the lesson and fail on the check of it.
  const failing = (w, file, end) => committed(w.co, { at: sinceChange(file, 0), end: sinceChange(file, end), command: `echo x >> ${SECOND}; exit 1`, failed: true });
  asked('a command that failed after it wrote', (w, file) => failing(w, file, 1));
  asked('a later call that failed', (w, file) => [...edited(file), ...committed(w.co, { command: `echo x >> ${SECOND}`, failed: true })]);
  // A very long word, and very many dates on one line, cost no time that grows with their square. A command over 64 KB is not
  // parsed, so the lesson it writes is not asked for.
  const long = ladderWorld(t);
  long.put(SECOND, cueLesson('k'));
  const heavy = `echo ${'a'.repeat(300_000)} '${'2026-01-01-x '.repeat(100_000)}' >> ${SECOND}`;
  nothing(long, long.stop(committed(long.co, { command: heavy }), { run: (program, args, options) => spawnSync(program, args, { ...options, timeout: 30_000 }) }), 'a long command');

  quiet('an edit that failed', (w, file) => committed(w.base, { tool: 'Write', failed: true }).map((l) => l.replace('"command":"git commit -qm c"', `"file_path":${JSON.stringify(file)}`)));
  quiet('a command that failed before the change', shell(() => `echo x >> ${SECOND}`, { ...inside, failed: true }));
  quiet('a heredoc into another note', shell(() => `cat > notes.md <<'EOF'\nsee ${SECOND}\nEOF`, inside));
  quiet('a lessons folder of no checkout', shell(() => `cp drafts/${SECOND_NAME} docs/lessons/`, inside));
  quiet('a failed command whose result has no time', (w, file) => failing(w, file, 1).map((l, i) => (i ? JSON.stringify({ ...JSON.parse(l), timestamp: undefined }) : l)));
  quiet('a subagent', (w, file) => marked(edited(file), { isSidechain: true }));
  quiet('another session', (w, file) => marked(edited(file), { sessionId: 'sess-other' }));
  for (const [label, files] of [['no CORE.md', ['checks/check-lessons.mjs']], ['no lesson check', ['CORE.md']]]) {
    quiet(label, (w) => edited(w.put(SECOND, cueLesson('k'), w.checkout(label, files))));
  }
  quiet('README.md of lessons and a file with no date', (w) => [...edited(w.put('lessons/README.md', 'x')), ...edited(w.put('lessons/notes.md', 'x'))]);
  quiet('a dated file that is not directly in lessons/', (w) => [...edited(w.put(`lessons/old/${SECOND_NAME}`, 'x')), ...edited(w.put(`docs/lessons-${SECOND_NAME}`, 'x'))]);
  quiet('a second checkout where that file is the first of its key', (w) => {
    const other = w.checkout('other');
    fs.rmSync(path.join(other, FIRST));
    return edited(w.put(SECOND, cueLesson('k'), other));
  });
  for (const command of [`echo x >> "$ROOT/${SECOND}"`, `echo x >> \${ROOT}/${SECOND}`, `echo x >> $(pwd)/${SECOND}`, `cd "$ROOT" && echo x >> ${SECOND}`, `echo x >> "$ROOT/../${SECOND}"`]) {
    quiet(command, shell(() => command, inside));
  }
  quiet('a variable of PowerShell', shell(() => `Set-Content $env:ROOT\\lessons\\${SECOND_NAME} x`, { ...inside, tool: 'PowerShell' }));

  // A path on a share or a device is never touched: a host that does not answer blocks the hook.
  const far = ladderWorld(t);
  const touched = path.join(far.base, 'touched');
  const spy = far.preload(`const append = fs.appendFileSync;
for (const name of Object.keys(fs).filter((key) => key.endsWith('Sync') && typeof fs[key] === 'function')) {
  const real = fs[name];
  fs[name] = Object.assign((first, ...rest) => {
    if ((typeof first === 'string' || Buffer.isBuffer(first)) && String(first).includes('192.0.2.1')) { append(${JSON.stringify(touched)}, name + ' ' + first + '\\n'); throw new Error('a share was touched'); }
    return real(first, ...rest);
  }, real);
}`);
  const host = '//192.0.2.1/x';
  nothing(far, far.stop([
    ...edited(`${host}/${SECOND}`), ...edited(SECOND, { cwd: host }), ...edited(`//?/UNC/192.0.2.1/x/${SECOND}`),
    ...committed(far.co, { command: `git commit -qm "see ${host}/${SECOND}"; node x.mjs ${host}/${SECOND}; cd ${host} && echo x >> ${SECOND}` }),
  ], { preload: spy }), 'a share');
  assert.ok(!fs.existsSync(touched), 'a share was touched');

  // A value of another shape, or a missing one, asks nothing, and what the other rules read stays.
  const w = ladderWorld(t);
  const file = w.put(SECOND, cueLesson('k'));
  const shaped = (change) => committed(w.co, { command: `echo x >> ${SECOND}` }).map((text) => {
    const entry = JSON.parse(text);
    change(entry, entry.message.content[0].input);
    return JSON.stringify(entry);
  });
  nothing(w, w.stop(shaped((entry) => { delete entry.cwd; })), 'no folder');
  silent(w.stop([
    over(1),
    ...shaped((entry) => { entry.cwd = 7; }),
    ...shaped((entry) => { entry.timestamp = 7; }),
    ...shaped((entry) => { delete entry.timestamp; }),
    ...shaped((entry, input) => { if (input) input.command = [`cat ${file}`]; }),
    ...shaped((entry, input) => { if (input) entry.message.content[0].input = null; }),
    ...edited({ path: file }),
  ]));
  assert.deepEqual(w.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`]);
});

test('decide, ladder: a command over 64 KB is not parsed, so it claims no commit and no written lesson', (t) => {
  // A command of exactly that many characters.
  const sized = (head, length, tail = '') => head + 'x'.repeat(length - head.length - tail.length) + tail;
  for (const [length, read] of [[64 * 1024, true], [64 * 1024 + 1, false]]) {
    const commit = skillWorld(t);
    commit.commit(2, DEMO_SKILL);
    const asked = commit.stop(committed(commit.dir, { command: sized('git commit -qm ', length) }));
    if (read) refused(asked, [changed('demo')], `${length}`);
    else nothing(commit, asked, `${length}`);
    const lesson = ladderWorld(t);
    lesson.put(SECOND, cueLesson('k'));
    const written = lesson.stop(committed(lesson.co, { command: sized('echo ', length, ` >> ${SECOND}`) }));
    if (read) refused(written, [ladderLine(lesson.co)], `${length}`);
    else nothing(lesson, written, `${length}`);
  }
});

test('ladder: the lesson corrected asks nothing, changed again and wrong in another text asks again, and deleted asks nothing', (t) => {
  const w = ladderWorld(t);
  const file = w.put(SECOND, cueLesson('k'));
  const lines = edited(file);
  refused(w.stop(lines), [ladderLine(w.co)], 'wrong');
  w.put(SECOND, cueLesson('k', 'script: tools/x.mjs'));
  silent(w.stop(lines));
  // The same text again, with CRLF: the same cause.
  w.put(SECOND, cueLesson('k').replaceAll('\n', '\r\n'));
  silent(w.stop(lines));
  w.put(SECOND, cueLesson('k', 'later'));
  refused(w.stop(lines), [ladderLine(w.co, BAD_STEP)], 'another text');
  fs.rmSync(file);
  silent(w.stop(lines));
  assert.deepEqual(w.made(), [cueLesson('k'), cueLesson('k', 'later')].map((text) => `deny lesson-ladder ${ALPHA} ${unit(SECOND_NAME, text)}`));

  // Corrected or deleted before the first Stop.
  for (const change of [(it) => it.put(SECOND, cueLesson('k', 'none: it is gone')), (it) => fs.rmSync(path.join(it.co, SECOND))]) {
    const clean = ladderWorld(t);
    const written = edited(clean.put(SECOND, cueLesson('k')));
    change(clean);
    nothing(clean, clean.stop(written), String(change));
  }
});

test('ladder: a library that cannot be read is one line and no refusal', (t) => {
  const FAILED = 'task-close-check: session rule lesson-ladder failed: ';
  const written = () => {
    const w = ladderWorld(t);
    return { ...w, file: w.put(SECOND, cueLesson('k')) };
  };
  const oneLine = (w, r, part, label) => {
    ran(r);
    const [only, ...others] = stderrLines(r);
    assert.deepEqual(others, [], label);
    assert.ok(only?.startsWith(FAILED) && only.includes(part), `${label}: ${r.stderr}`);
    assert.deepEqual(w.decisions().filter((d) => d.rule === 'lesson-ladder'), [], label);
  };
  // A folder with the name of a lesson cannot be read as one. The other rules are still asked.
  const held = written();
  fs.mkdirSync(path.join(held.co, 'lessons', '2026-01-03-held.md'));
  oneLine(held, held.stop([over(1), ...edited(held.file)]), `${path.join(held.co, 'lessons', '2026-01-03-held.md')}: EISDIR`, 'a file of the library');
  assert.deepEqual(held.made(), [`would-deny handoff ${ALPHA} context ${when(1)}`]);

  const broken = (call, end) => `const real = fs.${call};
fs.${call} = (file, ...rest) => { if (String(file).endsWith(${JSON.stringify(end)})) throw Object.assign(new Error('EACCES: ${call} held'), { code: 'EACCES' }); return real(file, ...rest); };`;
  for (const [call, end] of [['readdirSync', 'lessons'], ['readFileSync', '2026-01-01-first.md'], ['statSync', SECOND_NAME]]) {
    const w = written();
    oneLine(w, w.stop(edited(w.file), { preload: w.preload(broken(call, end)) }), `EACCES: ${call} held`, call);
  }

  // A checkout that cannot be read leaves the others asked.
  const two = written();
  const other = two.checkout('other');
  fs.mkdirSync(path.join(other, 'lessons', '2026-01-03-held.md'));
  const r = two.stop([...edited(two.put(SECOND, cueLesson('k'), other)), ...edited(two.file)]);
  assert.equal(r.status, 2, r.stderr);
  const [first, ...rest] = stderrLines(r);
  assert.ok(first.startsWith(FAILED) && first.includes('EISDIR'), r.stderr);
  assert.deepEqual(rest, [ladderLine(two.co)], r.stderr);

  // Without the module that reads what a shell command wrote, only such a command cannot be judged.
  const bare = path.join(scratch, 'bare-ladder');
  for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(repo, folder), path.join(bare, folder), { recursive: true, filter: (from) => kept(from) && path.basename(from) !== 'close-rules.mjs' });
  const script = path.join(bare, 'hooks', 'task-close-check', 'task-close-check.mjs');
  const without = written();
  oneLine(without, without.stop(committed(without.co, { command: `echo x >> ${SECOND}` }), { script }), 'close-rules', 'no module');
  refused(without.stop(edited(without.file), { script }), [ladderLine(without.co)], 'an edit tool');
});
