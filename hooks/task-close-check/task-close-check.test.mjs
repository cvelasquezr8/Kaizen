import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findBash } from '../../tools/audit-packet/audit-packet.mjs';
import { staleMeasure } from '../../tools/compliance/compliance.mjs';
import { doneCounts } from '../../tools/metrics/baseline.mjs';
import { readLedger } from '../../tools/metrics/ledger.mjs';
import { LIMIT_MS, holds, markerFile } from './self-measure.mjs';

const script = fileURLToPath(new URL('./task-close-check.mjs', import.meta.url));
// Every spawn of the hook runs with a temp guard home and the compliance step off, so no case writes to the real home.
// The cases that exercise compliance (CP.*) set their own home and mode.
const guardHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-guard-home-'));
process.on('exit', () => fs.rmSync(guardHome, { recursive: true, force: true }));
// Every start of the hook also reads a scratch home of its own, with no Claude profile and no folder of this machine, so that
// neither the hook nor a measure it starts reads or writes outside the temp folders.
const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-scratch-home-'));
fs.mkdirSync(path.join(scratchHome, '.claude', 'projects'), { recursive: true });
process.on('exit', () => fs.rmSync(scratchHome, { recursive: true, force: true }));
// An undefined value leaves the variable out of the child.
const homed = {
  HOME: scratchHome, USERPROFILE: scratchHome, CLAUDE_CONFIG_DIR: undefined, KAIZEN_ITEMS_ROOT: undefined, KAIZEN_ROOT: undefined,
  KAIZEN_CODEX_SECOND_HOME: undefined, KAIZEN_ENGRAM_BACKUP_DIR: undefined, KAIZEN_HUB_TRUST_ROOTS: undefined,
};
const isolated = { ...homed, KAIZEN_GUARD_HOME: guardHome, KAIZEN_COMPLIANCE: 'off' };
const run = (input) => spawnSync(process.execPath, [script], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, ...isolated } });

const table = (rows) => ['# Status', '', '| Task | State | Validator | Expected |', '| --- | --- | --- | --- |', ...rows, ''].join('\n');
const toolUse = (name, input) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });

// Builds a work folder with a STATUS.md, optional audit reports and a transcript of the given tool calls.
// rows: the rows of the table in STATUS.md (or `text`, the whole file).
// edited: the text the session's edit wrote (default: every row, as a Write would). tool: Edit, MultiEdit or Write.
// calls: 'edit', 'save' or another tool name, in order. junk: a malformed transcript line before the real ones.
// edited may also be a list: the n-th 'edit' call writes the n-th text. final: STATUS.md as it is when the hook runs
// (a string replaces the file, null deletes it, undefined keeps it).
function scenario(t, { rows = [], text, edited, tool = 'Edit', reports = [], calls = ['edit', 'save'], junk = false, final }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const status = path.join(dir, 'STATUS.md');
  fs.writeFileSync(status, text ?? table(rows));
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const r of reports) fs.writeFileSync(path.join(dir, 'audits', r), 'ok');
  let n = 0;
  const edit = () => { const written = Array.isArray(edited) ? edited[n++] : edited ?? rows.join('\n'); return toolUse(tool, tool === 'Edit' ? { file_path: status, old_string: 'x', new_string: written }
    : tool === 'MultiEdit' ? { file_path: status, edits: [{ old_string: 'y', new_string: 'unrelated' }, { old_string: 'x', new_string: written }] }
      : { file_path: status, content: written }); };
  const fallback = (sub) => toolUse('Bash', { command: `node "tools/memory-fallback/memory-fallback.mjs" ${sub} --title x` });
  const lines = calls.map((c) => (c === 'edit' ? edit() : c === 'save' ? toolUse('mcp__engram__mem_save', { title: 'x' }) : c.startsWith('fallback-') ? fallback(c.slice(9)) : toolUse(c, { file_path: path.join(dir, 'other.txt') })));
  lines.unshift(JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }));
  if (junk) lines.unshift('not json at all');
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, lines.join('\n') + '\n');
  if (final === null) fs.rmSync(status);
  else if (final !== undefined) fs.writeFileSync(status, final);
  return { status, input: { hook_event_name: 'Stop', transcript_path: transcript, cwd: dir, stop_hook_active: false } };
}

const done = '| T1 Export header | done | `npm test` | 12 passed | S1 |';
const silent = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, '');
};

test('a complete close is silent: both reports and a mem_save after the edit', (t) => {
  silent(run(scenario(t, { rows: [done, '| T2 Next | pending | `x` | y | S2 |'], reports: ['T1-validator.md', 'T1-codex.md'] }).input));
});

test('a done row without its codex report exits 2 and names the file', (t) => {
  const s = scenario(t, { rows: [done], reports: ['T1-validator.md'] });
  const r = run(s.input);
  assert.equal(r.status, 2);
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], `${s.status}: task T1 is done but audits/T1-codex.md is missing`);
  assert.match(lines[1], /^Before stopping: .*mem_save.*then stop\.$/);
});

test('a done row missing both reports lists each one on its own line', (t) => {
  const r = run(scenario(t, { rows: [done] }).input);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /audits\/T1-validator\.md is missing\r?\n.*audits\/T1-codex\.md is missing/);
});

const STOP_LINE = 'Before stopping: write each missing audit report (the validator report always, the codex report unless the task\'s tier file proves the low tier), add the closing record of a Change, save the task close with mem_save, or with the memory fallback when Engram is missing, then stop.';

test('no exemption: an `audit: n/a` row still needs both reports', (t) => {
  const s = scenario(t, { rows: ['| T1 Docs only | done | `npm run lint` audit: n/a | clean | S1 |'] });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.deepEqual(r.stderr.trimEnd().split(/\r?\n/), [...gapLines(s, 'T1'), STOP_LINE]);
});

test('no exemption: a `codex: n/a` row still needs the codex report', (t) => {
  const s = scenario(t, { rows: ['| T1 Docs only | done | `npm run lint` codex: n/a | clean | S1 |'], reports: ['T1-validator.md'] });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.deepEqual(r.stderr.trimEnd().split(/\r?\n/), [gapLines(s, 'T1')[1], STOP_LINE]);
});

test('no exemption: the last stop line is exactly the one that names both reports and the closing record', (t) => {
  const r = run(scenario(t, { rows: [done] }).input);
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trimEnd().split(/\r?\n/).at(-1), STOP_LINE);
});

test('rows that are not done are ignored', (t) => {
  silent(run(scenario(t, { rows: ['| T1 A | pending | `x` | y | S1 |', '| T2 B | in progress | `x` | y | S1 |', '| T3 C | blocked | `x` | y | S1 |'] }).input));
});

test('no mem_save after the last STATUS.md edit exits 2', (t) => {
  const none = scenario(t, { rows: [done], reports: ['T1-validator.md', 'T1-codex.md'], calls: ['edit'] });
  const r = run(none.input);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.startsWith(`${none.status}: no mcp__engram__mem_save call after the last STATUS.md edit`), r.stderr);
  // A save before the edit does not count.
  const before = scenario(t, { rows: [done], reports: ['T1-validator.md', 'T1-codex.md'], calls: ['save', 'edit'] });
  assert.equal(run(before.input).status, 2);
});

test('a memory fallback save after the last edit satisfies the hook, like mem_save', (t) => {
  silent(run(scenario(t, { rows: [done], reports: ['T1-validator.md', 'T1-codex.md'], calls: ['edit', 'fallback-save'] }).input));
});

test('a memory fallback search or get is not a save', (t) => {
  for (const sub of ['search', 'get']) {
    const s = scenario(t, { rows: [done], reports: ['T1-validator.md', 'T1-codex.md'], calls: ['edit', `fallback-${sub}`] });
    const r = run(s.input);
    assert.equal(r.status, 2, sub);
    assert.ok(r.stderr.startsWith(`${s.status}: no mcp__engram__mem_save call after the last STATUS.md edit`), r.stderr);
  }
});

test('a memory fallback save before the last edit does not count', (t) => {
  const s = scenario(t, { rows: [done], reports: ['T1-validator.md', 'T1-codex.md'], calls: ['fallback-save', 'edit'] });
  assert.equal(run(s.input).status, 2);
});

test('the stderr hint names the memory fallback for when Engram is missing', (t) => {
  const r = run(scenario(t, { rows: [done], reports: ['T1-validator.md', 'T1-codex.md'], calls: ['edit'] }).input);
  assert.match(r.stderr, /with mem_save, or with the memory fallback when Engram is missing, then stop\.$/m);
});

test('stop_hook_active exits 0 even with gaps', (t) => {
  silent(run({ ...scenario(t, { rows: [done] }).input, stop_hook_active: true }));
});

test('a session that edited no STATUS.md is silent', (t) => {
  silent(run(scenario(t, { rows: [done], calls: ['Edit', 'Write'] }).input));
});

test('bad hook input or an unreadable transcript never blocks: exit 0 with a message', (t) => {
  const bad = run('not json');
  assert.equal(bad.status, 0);
  assert.match(bad.stderr, /cannot read the hook input/);
  const s = scenario(t, { rows: [done] });
  const gone = run({ ...s.input, transcript_path: path.join(path.dirname(s.status), 'missing.jsonl') });
  assert.equal(gone.status, 0);
  assert.match(gone.stderr, /cannot read the transcript/);
});

test('null or a non-object JSON is bad input: message on stderr, exit 0, no stack trace', () => {
  for (const input of ['null', '42', '"text"', '[1]']) {
    const r = run(input);
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^task-close-check: cannot read the hook input: not a JSON object\r?\n$/, input);
  }
});

// Task id extraction.
test('an id after an emoji is found: a new row with its reports is silent', (t) => {
  const row = '| \u{1F195} AT11 New export | done | `npm test` | ok | S1 |';
  silent(run(scenario(t, { rows: [row], reports: ['AT11-validator.md', 'AT11-codex.md'] }).input));
  const missing = run(scenario(t, { rows: [row] }).input);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /task AT11 is done but audits\/AT11-validator\.md is missing/);
});

test('a comma-separated Task cell is reported under its first id', (t) => {
  const r = run(scenario(t, { rows: ['| T21d-a, T21d-b Shared fix | done | `x` | y | S1 |'] }).input);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /task T21d-a is done but audits\/T21d-a-validator\.md is missing/);
  assert.doesNotMatch(r.stderr, /T21d-b/);
});

test('a row with no id-like token is skipped', (t) => {
  silent(run(scenario(t, { rows: ['| Cleanup | done | `x` | y | S1 |', '| 123 | done | `x` | y | S1 |'] }).input));
});

// Only rows edited to done this session count.
test('an old done row that this session did not touch is never reported', (t) => {
  const s = scenario(t, { rows: ['| T1 Old | done | `x` | y | S1 |', '| T2 Now | pending | `x` | y | S2 |'], edited: '| T2 Now | pending | `x` | y | S2 |' });
  silent(run(s.input));
});

test('rows edited to done are found in Edit, MultiEdit and Write inputs', (t) => {
  for (const tool of ['Edit', 'MultiEdit', 'Write']) {
    const r = run(scenario(t, { rows: ['| T1 Old | done | `x` | y | S1 |', '| T2 Now | done | `x` | y | S2 |'], edited: '| T2 Now | done | `x` | y | S2 |', tool }).input);
    assert.equal(r.status, 2, tool);
    assert.match(r.stderr, /task T2 is done but/, tool);
    assert.doesNotMatch(r.stderr, /task T1/, tool);
  }
});

test('an edit that only changed the State cell still identifies its row', (t) => {
  const r = run(scenario(t, { rows: ['| T1 Old | done | `x` | y | S1 |', '| T3 Cell edit | done | `x` | y | S3 |'], edited: '| done | `x` | y | S3 |' }).input);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /task T3 is done but/);
  assert.doesNotMatch(r.stderr, /task T1/);
});

// Table detection.
test('a fenced example table before the real one is ignored', (t) => {
  const text = [
    '# Status', '', 'Example:', '```', '| State | Task |', '| --- | --- |', '| done | Z9 Example |', '```', '',
    '~~~', '| State | Task |', '| --- | --- |', '~~~', '',
    '| Task | State | Validator |', '| --- | --- | --- |', '| T1 Real | done | `x` |', '',
  ].join('\n');
  const r = run(scenario(t, { text, edited: '| T1 Real | done | `x` |' }).input);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /task T1 is done but/);
});

test('a table without outer pipes is parsed, and a header without a delimiter row is not a table', (t) => {
  const bare = ['Task | State | Validator', '--- | :---: | ---:', 'T1 Export | done | `npm test`', ''].join('\n');
  const r = run(scenario(t, { text: bare, edited: 'T1 Export | done | `npm test`' }).input);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /task T1 is done but/);
  const noDelim = ['| Task | State |', '| T1 Export | done |', ''].join('\n');
  // Not a table, so no audit gap for T1; its row is only a stray row, which is reported on its own.
  const loose = run(scenario(t, { text: noDelim, edited: '| T1 Export | done |' }).input);
  assert.equal(loose.status, 2);
  assert.doesNotMatch(loose.stderr, /task T1 is done but/);
  assert.match(loose.stderr, /1 task row\(s\) outside the main table \(first at line 2\)/);
});

// Malformed transcript lines.
test('malformed transcript lines are reported on one stderr line and never block', (t) => {
  const r = run(scenario(t, { rows: [done], reports: ['T1-validator.md', 'T1-codex.md'], junk: true }).input);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr.trimEnd(), 'task-close-check: skipped 1 malformed transcript line(s), first at line 1');
});

test('a bare "done" edit found in several rows is never widened: old done rows stay unreported', (t) => {
  const s = scenario(t, { rows: ['| T1 Old | done | `x` | y | S1 |', '| T2 Now | done | `x` | y | S2 |'], edited: 'done' });
  silent(run(s.input));
});

// Which done rows count, and when a memory save is required.
test('a STATUS.md that was deleted is skipped with one plain stderr line and never blocks', (t) => {
  const s = scenario(t, { rows: [done], calls: ['edit'], final: null });
  const r = run(s.input);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `task-close-check: cannot read ${s.status}, skipped\n`);
  assert.doesNotMatch(r.stderr, /ENOENT/);
});

test('an edit that only touched pending rows needs no mem_save', (t) => {
  silent(run(scenario(t, { rows: ['| T1 A | pending | `x` | y | S1 |'], calls: ['edit'] }).input));
});

test('a row edited to done and later reopened to pending does not count', (t) => {
  const pending = '| T1 Export header | pending | `npm test` | 12 passed | S1 |';
  silent(run(scenario(t, { rows: [pending], edited: [done, pending], calls: ['edit', 'edit'] }).input));
});

// The current row is read only from the data rows of the real table.
const fencedThen = (example, real) => ['# Status', '', 'Example:', '```', '| Task | State | Validator |', '| --- | --- | --- |', example, '```', '', '| Task | State | Validator |', '| --- | --- | --- |', real, ''].join('\n');
const gapLines = (s, id) => [`${s.status}: task ${id} is done but audits/${id}-validator.md is missing`, `${s.status}: task ${id} is done but audits/${id}-codex.md is missing`];

test('a fenced example row with the same id does not hide a real row edited to done', (t) => {
  const real = '| T1 Real | done | `x` |';
  const s = scenario(t, { text: fencedThen('| T1 Example | pending | `x` |', real), edited: real });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.deepEqual(lines.slice(0, 2), gapLines(s, 'T1'));
  assert.equal(lines.length, 3);
  assert.match(lines[2], /^Before stopping: .*mem_save.*then stop\.$/);
});

test('a fenced example row marked `audit: n/a` does not exempt a real done row with the same id', (t) => {
  const real = '| T1 Real | done | `x` |';
  const s = scenario(t, { text: fencedThen('| T1 Example | done | audit: n/a |', real), edited: real });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.stderr.trimEnd().split(/\r?\n/).slice(0, 2), gapLines(s, 'T1'));
});

test('a fenced example row that says done does not count when the real row was reopened to pending', (t) => {
  const doneReal = '| T1 Real | done | `x` |';
  const pendingReal = '| T1 Real | pending | `x` |';
  silent(run(scenario(t, { text: fencedThen('| T1 Example | done | `x` |', pendingReal), edited: [doneReal, pendingReal], calls: ['edit', 'edit'] }).input));
});

// An id that appears in several rows of the real table.
test('a duplicated id counts when any of its rows is done and one line reports the duplicate', (t) => {
  const second = '| T1 Second | done | `x` | ok |';
  const s = scenario(t, { rows: ['| T1 First | pending | `x` | ok |', second], edited: second });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 4);
  assert.equal(lines[0], `task-close-check: ${s.status}: task T1 appears in 2 rows`);
  assert.deepEqual(lines.slice(1, 3), gapLines(s, 'T1'));
  assert.match(lines[3], /^Before stopping: /);
});

test('no exemption: a duplicated id still needs the reports when every done row with it says `audit: n/a`', (t) => {
  const first = '| T1 First | done | audit: n/a | ok |';
  const second = '| T1 Second | done | audit: n/a | ok |';
  const s = scenario(t, { rows: [first, second], edited: second });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines[0], `task-close-check: ${s.status}: task T1 appears in 2 rows`);
  assert.deepEqual(lines.slice(1, 3), gapLines(s, 'T1'));
  assert.equal(lines.length, 4);
});

// A marker in the current row, whether or not the edit wrote it, exempts nothing.
test('no exemption: a marker in the current row but not in the text the edit wrote exempts nothing', (t) => {
  const s = scenario(t, { rows: ['| T1 Docs | done | `x` audit: n/a | ok |'], edited: '| T1 Docs | done | `x` | ok |' });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.deepEqual(r.stderr.trimEnd().split(/\r?\n/), [...gapLines(s, 'T1'), STOP_LINE]);
});

test('no exemption: an `audit: n/a` row without reports gets the report gaps and the mem_save gap', (t) => {
  const s = scenario(t, { rows: ['| T1 Docs only | done | audit: n/a | ok |'], calls: ['edit'] });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.stderr.trimEnd().split(/\r?\n/), [...gapLines(s, 'T1'), `${s.status}: no mcp__engram__mem_save call after the last STATUS.md edit`, STOP_LINE]);
});

// The close row: an item of this session whose board has a `done` row updated today gets its `close` ledger row.
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = localDate();
const board = (...rows) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
// The Detail cell names what the close delivers, the token the compliance gate check binds the reports to.
const row = (id, state, updated) => `| ${id} Export | ${state} | \`npm test\` | delivered: aaaaaaa | ${updated} |`;
const ledgerFile = (dir) => path.join(dir, 'metrics', 'ledger.jsonl');
const ledgerOf = (dir) => (fs.existsSync(ledgerFile(dir)) ? fs.readFileSync(ledgerFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const closes = (dir) => ledgerOf(dir).filter((x) => x.kind === 'close');
const rawLines = (r) => r.stderr.split(/\r?\n/).filter(Boolean);
// The estimate comparison appended to a close line has its own cases (CC.o to CC.r); the other cases read the line without it.
const lines = (r) => rawLines(r).map((l) => l.replace(/; estimate vs actual .*$/, ''));

// A fresh items root with a transcript; item(name, { rows, sessions }) adds an item folder with its board and session rows.
function closeWorld(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-row-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'items');
  fs.mkdirSync(path.join(root, 'items-resolved'), { recursive: true });
  const transcript = path.join(base, 'transcript.jsonl');
  const world = {
    base,
    root,
    item(name, { rows = [], sessions = [], parent = root } = {}) {
      const dir = path.join(parent, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'STATUS.md'), board(...rows));
      if (sessions.length) {
        fs.mkdirSync(path.join(dir, 'metrics'));
        fs.writeFileSync(ledgerFile(dir), sessions.map((id) => JSON.stringify({ kind: 'session', time: new Date().toISOString(), id })).join('\n') + '\n');
      }
      return dir;
    },
    // calls: tool calls of the transcript, e.g. [toolUse('Edit', ...)].
    input(calls = [], extra = {}) {
      fs.writeFileSync(transcript, [JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }), ...calls].join('\n') + '\n');
      return { hook_event_name: 'Stop', session_id: 'sess-1', transcript_path: transcript, cwd: base, stop_hook_active: false, ...extra };
    },
  };
  return world;
}
const runIn = (input, root) => {
  const env = { ...process.env, ...isolated };
  delete env.KAIZEN_ITEMS_ROOT;
  if (root) env.KAIZEN_ITEMS_ROOT = root;
  return spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env });
};
const recorded = (id, name) => `task-close-check: recorded close ${id} in ${name}`;

test('CC.a a session item with a done row updated today and no close gets one close row', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today), row('T2', 'pending', today)], sessions: ['sess-1'] });
  const resolved = w.item('002 - Beta', { rows: [row('T9', 'done', today)], sessions: ['sess-1'], parent: path.join(w.root, 'items-resolved') });
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r).sort(), [recorded('T1', '001 - Alpha'), recorded('T9', '002 - Beta')]);
  assert.deepEqual(closes(dir).map((x) => x.task), ['T1']);
  assert.deepEqual(closes(resolved).map((x) => x.task), ['T9']);
  assert.equal(closes(dir)[0].backfilled, undefined);
});

test('CC.b a close already there -> nothing', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today)], sessions: ['sess-1'] });
  fs.appendFileSync(ledgerFile(dir), JSON.stringify({ kind: 'close', time: new Date().toISOString(), task: 'T1', backfilled: 'yes' }) + '\n');
  const before = fs.readFileSync(ledgerFile(dir), 'utf8');
  silent(runIn(w.input(), w.root));
  assert.equal(fs.readFileSync(ledgerFile(dir), 'utf8'), before);
});

test('CC.c a done row with an older Updated -> nothing', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', '2000-01-01')], sessions: ['sess-1'] });
  silent(runIn(w.input(), w.root));
  assert.deepEqual(closes(dir), []);
});

test('CC.d a today row that is not done -> nothing', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'pending', today), row('T2', 'in progress (partial)', today), row('T3', 'blocked', today), row('T4', 'dropped', today)], sessions: ['sess-1'] });
  silent(runIn(w.input(), w.root));
  assert.deepEqual(closes(dir), []);
});

test('CC.e an item without this session\'s row and whose STATUS.md was not edited -> nothing', (t) => {
  const w = closeWorld(t);
  const other = w.item('001 - Alpha', { rows: [row('T1', 'done', today)], sessions: ['sess-other'] });
  const none = w.item('002 - Beta', { rows: [row('T1', 'done', today)] });
  silent(runIn(w.input(), w.root));
  assert.deepEqual(closes(other), []);
  assert.deepEqual(closes(none), []);
});

test('CC.f a STATUS.md edited with Edit in an item without the session row -> handled', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today)] });
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const f of ['T1-validator.md', 'T1-codex.md']) fs.writeFileSync(path.join(dir, 'audits', f), 'ok');
  // A board outside the item folders is edited too: it never gets a ledger.
  const stray = path.join(w.root, 'notes');
  fs.mkdirSync(path.join(stray, 'audits'), { recursive: true });
  for (const f of ['T1-validator.md', 'T1-codex.md']) fs.writeFileSync(path.join(stray, 'audits', f), 'ok');
  const strayRow = row('T1', 'done', today);
  fs.writeFileSync(path.join(stray, 'STATUS.md'), board(strayRow));
  const edit = (file, text) => toolUse('Edit', { file_path: file, old_string: 'x', new_string: text });
  const save = toolUse('mcp__engram__mem_save', { title: 'x' });
  const r = runIn(w.input([edit(path.join(dir, 'STATUS.md'), row('T1', 'done', today)), edit(path.join(stray, 'STATUS.md'), strayRow), save]), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r), [recorded('T1', '001 - Alpha')]);
  assert.deepEqual(closes(dir).map((x) => x.task), ['T1']);
  assert.deepEqual(ledgerOf(stray), []);
});

test('CC.g KAIZEN_ITEMS_ROOT unset -> no write, exit code as before', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today)], sessions: ['sess-1'] });
  const before = fs.readFileSync(ledgerFile(dir), 'utf8');
  silent(runIn(w.input(), undefined));
  assert.equal(fs.readFileSync(ledgerFile(dir), 'utf8'), before);
});

test('CC.h a ledger that is a link out of the item -> no write, one stderr line', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today)] });
  const outside = path.join(w.base, 'elsewhere');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'ledger.jsonl'), JSON.stringify({ kind: 'session', time: new Date().toISOString(), id: 'sess-1' }) + '\n');
  fs.symlinkSync(outside, path.join(dir, 'metrics'), 'junction');
  const before = fs.readFileSync(path.join(outside, 'ledger.jsonl'), 'utf8');
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(r).length, 1, r.stderr);
  assert.match(lines(r)[0], /^task-close-check: .*outside the item folder/);
  assert.equal(fs.readFileSync(path.join(outside, 'ledger.jsonl'), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(outside), ['ledger.jsonl']);
});

test('CC.i the step never turns exit 0 into exit 2, and existing gap messages are unchanged', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today)], sessions: ['sess-1'] });
  const edit = toolUse('Edit', { file_path: path.join(dir, 'STATUS.md'), old_string: 'x', new_string: row('T1', 'done', today) });
  // Same edit, no reports and no save: the gap lines are what the hook prints without the step.
  const input = w.input([edit]);
  const base = runIn(input, undefined);
  assert.equal(base.status, 2);
  const r = runIn(input, w.root);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `${recorded('T1', '001 - Alpha')}\n${base.stderr}`);
  // A clean session stays exit 0 although the step wrote a row.
  const clean = closeWorld(t);
  clean.item('001 - Alpha', { rows: [row('T1', 'done', today)], sessions: ['sess-1'] });
  assert.equal(runIn(clean.input(), clean.root).status, 0);
});

test('CC.j stop_hook_active true still writes and exits 0', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today)], sessions: ['sess-1'] });
  const edit = toolUse('Edit', { file_path: path.join(dir, 'STATUS.md'), old_string: 'x', new_string: row('T1', 'done', today) });
  const r = runIn(w.input([edit], { stop_hook_active: true }), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r), [recorded('T1', '001 - Alpha')]);
  assert.deepEqual(closes(dir).map((x) => x.task), ['T1']);
});

test('CC.k a second Stop writes nothing new', (t) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today)], sessions: ['sess-1'] });
  assert.equal(runIn(w.input(), w.root).status, 0);
  silent(runIn(w.input(), w.root));
  assert.equal(closes(dir).length, 1);
});

test('CC.l a Read of STATUS.md alone writes nothing and does not move the memory-save check', (t) => {
  const w = closeWorld(t);
  const viewed = w.item('001 - Alpha', { rows: [row('T1', 'done', today)] });
  const read = (dir) => toolUse('Read', { file_path: path.join(dir, 'STATUS.md') });
  silent(runIn(w.input([read(viewed)]), w.root));
  assert.deepEqual(closes(viewed), []);
  // A Read after the edit and the save must not make the save look older than the last edit.
  const dir = w.item('002 - Beta', { rows: [row('T2', 'done', today)], sessions: ['sess-1'] });
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const f of ['T2-validator.md', 'T2-codex.md']) fs.writeFileSync(path.join(dir, 'audits', f), 'ok');
  const edit = toolUse('Edit', { file_path: path.join(dir, 'STATUS.md'), old_string: 'x', new_string: row('T2', 'done', today) });
  const r = runIn(w.input([edit, toolUse('mcp__engram__mem_save', { title: 'x' }), read(dir)]), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r), [recorded('T2', '002 - Beta')]);
});

test('CC.m an items-resolved junction pointing outside the root writes nothing and prints one line', (t) => {
  const w = closeWorld(t);
  const outside = path.join(w.base, 'elsewhere');
  const dir = w.item('003 - Gamma', { rows: [row('T1', 'done', today)], sessions: ['sess-1'], parent: outside });
  fs.rmSync(path.join(w.root, 'items-resolved'), { recursive: true });
  fs.symlinkSync(outside, path.join(w.root, 'items-resolved'), 'junction');
  const before = fs.readFileSync(ledgerFile(dir), 'utf8');
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(r).length, 1, r.stderr);
  assert.match(lines(r)[0], /^task-close-check: .*outside the items root/);
  assert.equal(fs.readFileSync(ledgerFile(dir), 'utf8'), before);
});

test('CC.n with every close present, each item ledger is read once', (t) => {
  const w = closeWorld(t);
  const count = path.join(w.base, 'reads.txt');
  const preload = path.join(w.base, 'count-reads.mjs');
  // Counts the reads of ledger.jsonl made through fs.readFileSync and reports the number when the hook exits.
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const read = fs.readFileSync;',
    'let n = 0;',
    "fs.readFileSync = (p, ...rest) => { if (String(p).endsWith('ledger.jsonl')) n++; return read(p, ...rest); };",
    "process.on('exit', () => fs.writeFileSync(process.env.READS_FILE, String(n)));",
  ].join('\n'));
  for (const name of ['001 - Alpha', '002 - Beta', '003 - Gamma']) {
    const ids = ['T1', 'T2', 'T3', 'T4'];
    const dir = w.item(name, { rows: ids.map((id) => row(id, 'done', today)), sessions: ['sess-1'] });
    fs.appendFileSync(ledgerFile(dir), ids.map((task) => JSON.stringify({ kind: 'close', time: new Date().toISOString(), task })).join('\n') + '\n');
  }
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script], { input: JSON.stringify(w.input()), encoding: 'utf8', env: { ...process.env, ...isolated, KAIZEN_ITEMS_ROOT: w.root, READS_FILE: count } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(fs.readFileSync(count, 'utf8'), '3');
});

// The close line also compares the task's estimate with its wall time (estimate vs actual), from the rows the hook already read.
const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
const wallEstimate = (m) => ({ activeMs: null, wallMs: m * 60000, tokens: null, costUsd: null });
function estimateWorld(t, taskRows) {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: [row('T1', 'done', today)], sessions: ['sess-1'] });
  fs.appendFileSync(ledgerFile(dir), taskRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { w, dir };
}
const estimateLine = (text) => `; estimate vs actual ${text}`;

test('CC.o the close line appends the estimate against the wall time since the first row of the task', (t) => {
  const { w, dir } = estimateWorld(t, [
    { kind: 'tag', time: minutesAgo(40), agent: 'a1', task: 'T1', round: 1 },
    { kind: 'task', time: minutesAgo(35), task: 'T1', type: 'tool', estimate: wallEstimate(60) },
  ]);
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), [recorded('T1', '001 - Alpha') + estimateLine('T1: estimate 60 min wall, actual 40 min wall, error -33%')]);
  assert.deepEqual(closes(dir).map((x) => x.task), ['T1']);
});

test('CC.p a task without a task row says there is no estimate', (t) => {
  const { w } = estimateWorld(t, [{ kind: 'tag', time: minutesAgo(40), agent: 'a1', task: 'T1', round: 1 }]);
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), [recorded('T1', '001 - Alpha') + estimateLine('T1: no estimate, actual 40 min wall')]);
});

test('CC.p0 a zero wall estimate is an estimate with error n/a', (t) => {
  const { w } = estimateWorld(t, [
    { kind: 'tag', time: minutesAgo(40), agent: 'a1', task: 'T1', round: 1 },
    { kind: 'task', time: minutesAgo(35), task: 'T1', type: 'tool', estimate: wallEstimate(0) },
  ]);
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), [recorded('T1', '001 - Alpha') + estimateLine('T1: estimate 0 min wall, actual 40 min wall, error n/a')]);
});

test('CC.q rows of the task all in the future: the close line stays as it was and the close is recorded', (t) => {
  const { w, dir } = estimateWorld(t, [{ kind: 'task', time: minutesAgo(-60), task: 'T1', type: 'tool', estimate: wallEstimate(60) }]);
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), [recorded('T1', '001 - Alpha')]);
  assert.deepEqual(closes(dir).map((x) => x.task), ['T1']);
});

test('CC.r a comparison that throws leaves the close line as it was, the close recorded and exit 0', (t) => {
  const { w, dir } = estimateWorld(t, [
    { kind: 'tag', time: minutesAgo(40), agent: 'a1', task: 'T1', round: 1 },
    { kind: 'task', time: minutesAgo(35), task: 'T1', type: 'tool', estimate: wallEstimate(60) },
  ]);
  // Makes Date.parse throw for the one caller that computes the wall time; the ledger reads are untouched.
  const preload = path.join(w.base, 'break-comparison.mjs');
  fs.writeFileSync(preload, [
    'const parse = Date.parse;',
    "Date.parse = (s) => { if (new Error().stack.includes('actualWallMs')) throw new Error('injected'); return parse(s); };",
  ].join('\n'));
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script], { input: JSON.stringify(w.input()), encoding: 'utf8', env: { ...process.env, ...isolated, KAIZEN_ITEMS_ROOT: w.root } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), [recorded('T1', '001 - Alpha')]);
  assert.deepEqual(closes(dir).map((x) => x.task), ['T1']);
});

// Stray task rows: rows of a task board that sit outside its main table.
const headLine = '| Task | State | Validator | Expected |';
const delimLine = '| --- | --- | --- | --- |';
const strayGap = (file, n, at) => `${file}: ${n} task row(s) outside the main table (first at line ${at}); move them into the table`;

test('SR.a rows above the title of an edited board exit 2 with the exact stray line', (t) => {
  const s = scenario(t, { text: ['| T8 early | done | `x` | y |', '| T9 early | pending | `x` | y |', '# Status', '', headLine, delimLine, '| T1 a | pending | `x` | y |', ''].join('\n') });
  const r = run(s.input);
  assert.equal(r.status, 2);
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], strayGap(s.status, 2, 1));
  assert.match(lines[1], /^Before stopping: /);
});

test('SR.b an edited clean board with its audits and a mem_save is silent', (t) => {
  silent(run(scenario(t, { rows: [done, '| T2 Next | pending | `x` | y | S2 |'], reports: ['T1-validator.md', 'T1-codex.md'] }).input));
});

test('SR.c strays in a board this session did not edit are not reported', (t) => {
  const s = scenario(t, { text: ['| T8 early | done | `x` | y |', '# Status', '', headLine, delimLine, ''].join('\n'), calls: ['Write'] });
  silent(run(s.input));
});

test('SR.d stop_hook_active exits 0 even with strays', (t) => {
  const s = scenario(t, { text: ['| T8 early | done | `x` | y |', '# Status', '', headLine, delimLine, ''].join('\n') });
  silent(run({ ...s.input, stop_hook_active: true }));
});

test('SR.e a legend table, a fenced example and prose with a pipe are not strays', (t) => {
  const text = ['# Status', '', headLine, delimLine, '| T1 a | pending | `x` | y |', '', '| Name | Value |', '|---|---|', '| Meaning | done |', '',
    '```', '| Task | State |', '|---|---|', '| T9 x | done |', '```', '', 'A state a | done and pending | is shown above.', ''].join('\n');
  silent(run(scenario(t, { text }).input));
});

test('SR.f a blank-line split and a second task table count together, first at the right line', (t) => {
  const text = ['# Status', '', headLine, delimLine, '| T1 a | pending | `x` | y |', '', '| T2 b | pending | `x` | y |', '', '## More', '', headLine, delimLine, '| T3 c | done | `x` | y |', '| T4 d | pending | `x` | y |', ''].join('\n');
  const s = scenario(t, { text });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trimEnd().split(/\r?\n/)[0], strayGap(s.status, 3, 7));
});

test('SR.g strays and a done row missing its audits are both listed, the audit line unchanged', (t) => {
  const text = ['| T8 early | pending | `x` | y |', '# Status', '', headLine, delimLine, done, ''].join('\n');
  const s = scenario(t, { text, edited: done });
  const r = run(s.input);
  assert.equal(r.status, 2);
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.ok(lines.includes(strayGap(s.status, 1, 1)), r.stderr);
  assert.ok(lines.includes(`${s.status}: task T1 is done but audits/T1-validator.md is missing`), r.stderr);
  assert.ok(lines.includes(`${s.status}: task T1 is done but audits/T1-codex.md is missing`), r.stderr);
  assert.match(lines.at(-1), /^Before stopping: /);
});

test('SR.h a missing board-rows library makes the hook exit 0 with one stderr line', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const copy = path.join(tmp, 'hooks', 'task-close-check', 'task-close-check.mjs');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(script, copy);
  const s = scenario(t, { text: ['| T8 early | done | `x` | y |', '# Status', '', headLine, delimLine, ''].join('\n') });
  const r = spawnSync(process.execPath, [copy], { input: JSON.stringify(s.input), encoding: 'utf8', env: { ...process.env, ...isolated } });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 1, r.stderr);
  assert.ok(lines[0].startsWith('task-close-check: '), r.stderr);
});

// Compliance step: after the close rows, the hook syncs the README status and checks each close recorded in this Stop.
const stubRoot = (t, { audit = 0, lessons = 0 } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compliance-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, code) => {
    if (code === null) return;
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), `process.exit(${code});\n`);
  };
  put('skills/table-audit/check-audit.mjs', audit);
  put('checks/check-lessons.mjs', lessons);
  return root;
};
const stamp = new Date().toISOString();
const ledgerRows = {
  task: (id) => ({ kind: 'task', time: stamp, task: id, type: 'tool', estimate: { activeMs: 1, wallMs: 2, tokens: 3, costUsd: 4 } }),
  tdd: (id) => ({ kind: 'tdd', time: stamp, task: id, red: 'yes', green: 'yes', tests_added: 1 }),
  audit: (id) => ({ kind: 'audit', time: stamp, task: id, round: 1, auditor: 'validator', reported: 1, unique: 1, confirmed: 0, refuted: 0, unproven: 0 }),
  codex: (id) => ({ kind: 'codex', time: stamp, task: id, round: 1, log: 'x.log', tokens: 1 }),
  close: (id) => ({ kind: 'close', time: stamp, task: id }),
};
const syncedReadme = `# Sample\n\nStatus: active\nUpdated: ${today}\nBoard: 1 done, 0 in progress, 0 pending, 0 other; last close T1 ${today}\n`;
const GAP_CODEX = 'task-close-check: compliance 001 - Sample T1 ledger: no codex row';
// An audit report that ends with a gate block (the fields named in over replace the defaults).
const gateText = (candidate = 'aaaaaaa', over = {}) => ['# Audit report', '', '```kaizen-gate', ...Object.entries({ status: 'PASS', blocking: 'no', blockers: 'none', candidate, suggested_next: 'close the task', ...over }).map(([k, v]) => `${k}: ${v}`), '```', ''].join('\n');

// An item with one task T1 done today and every artifact of a compliant close except the kinds in `without`.
// closed: the close row is already in the ledger (an earlier Stop recorded it). rowText: the board row of T1.
// reports: the text of each audit report (a valid gate block on aaaaaaa by default).
function complianceWorld(t, { without = ['codex'], closed = false, readme = syncedReadme, checks, rowText = row('T1', 'done', today), reports = {} } = {}) {
  const w = closeWorld(t);
  const dir = w.item('001 - Sample', { rows: [rowText], sessions: ['sess-1'] });
  const kinds = ['task', 'tdd', 'audit', 'codex', ...(closed ? ['close'] : [])].filter((k) => !without.includes(k));
  fs.appendFileSync(ledgerFile(dir), kinds.map((k) => JSON.stringify(ledgerRows[k]('T1'))).join('\n') + '\n');
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const f of ['T1-validator.md', 'T1-codex.md']) fs.writeFileSync(path.join(dir, 'audits', f), reports[f] ?? gateText());
  if (readme !== null) fs.writeFileSync(path.join(dir, '00-README.md'), readme);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compliance-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { ...w, dir, home, kaizenRoot: stubRoot(t, checks), log: path.join(home, 'logs', 'compliance.jsonl') };
}
const runCompliance = (w, input, env = {}) => {
  const base = { ...process.env, ...homed, KAIZEN_ITEMS_ROOT: w.root, KAIZEN_GUARD_HOME: w.home, KAIZEN_ROOT: w.kaizenRoot, KAIZEN_METRICS_GATE: 'off' };
  delete base.KAIZEN_COMPLIANCE;
  return spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: { ...base, ...env } });
};
const complianceLog = (w) => (fs.existsSync(w.log) ? fs.readFileSync(w.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
// The transcript of a session that edited T1 to done and saved the close.
const closeCalls = (w) => [toolUse('Edit', { file_path: path.join(w.dir, 'STATUS.md'), old_string: 'x', new_string: row('T1', 'done', today) }), toolUse('mcp__engram__mem_save', { title: 'x' })];

test('CP.a log mode: a gap of a close recorded in this Stop is one stderr line and one log line, exit unchanged', (t) => {
  const w = complianceWorld(t);
  const r = runCompliance(w, w.input());
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r), [recorded('T1', '001 - Sample'), GAP_CODEX]);
});

test('CP.b log mode writes {time, mode, item, task, check, detail} to compliance.jsonl in the guard home', (t) => {
  const w = complianceWorld(t);
  runCompliance(w, w.input());
  const [entry, ...rest] = complianceLog(w);
  assert.equal(rest.length, 0);
  assert.deepEqual({ ...entry, time: typeof entry.time }, { time: 'string', mode: 'log', item: '001 - Sample', task: 'T1', check: 'ledger', detail: 'no codex row' });
  assert.ok(!Number.isNaN(Date.parse(complianceLog(w)[0].time)));
});

test('CP.c a close recorded in an earlier Stop is not checked again: silent, no log', (t) => {
  const w = complianceWorld(t);
  assert.ok(lines(runCompliance(w, w.input())).includes(GAP_CODEX));
  const again = runCompliance(w, w.input());
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stderr, '');
  assert.equal(complianceLog(w).length, 1);
});

test('CP.d enforce: a gap of an edited done task exits 2 with the compliance line, and stop_hook_active ends it', (t) => {
  const w = complianceWorld(t, { closed: true });
  const env = { KAIZEN_COMPLIANCE: 'enforce' };
  const r = runCompliance(w, w.input(closeCalls(w)), env);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(lines(r).includes(GAP_CODEX), r.stderr);
  assert.match(lines(r).at(-1), /^Before stopping: /);
  assert.equal(complianceLog(w)[0].mode, 'enforce');
  assert.equal(runCompliance(w, w.input(closeCalls(w), { stop_hook_active: true }), env).status, 0);
});

test('CP.e enforce: a compliant close exits 0 with no output', (t) => {
  const w = complianceWorld(t, { closed: true });
  const env = { KAIZEN_COMPLIANCE: 'enforce' };
  // The same close fails while its codex row is missing and passes, silently, once the row is there.
  assert.equal(runCompliance(w, w.input(closeCalls(w)), env).status, 2);
  fs.appendFileSync(ledgerFile(w.dir), JSON.stringify(ledgerRows.codex('T1')) + '\n');
  silent(runCompliance(w, w.input(closeCalls(w)), env));
});

test('CP.f an unknown KAIZEN_COMPLIANCE value runs log mode and says so on one stderr line', (t) => {
  const w = complianceWorld(t);
  const r = runCompliance(w, w.input(), { KAIZEN_COMPLIANCE: 'maybe' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(r).filter((l) => l.includes('KAIZEN_COMPLIANCE')).length, 1, r.stderr);
  assert.ok(lines(r).includes(GAP_CODEX), r.stderr);
  assert.equal(complianceLog(w)[0].mode, 'log');
});

test('CP.g a crash of the compliance step is one stderr line and never changes the exit code', (t) => {
  const w = complianceWorld(t);
  // A copy of the hook whose compliance modules are not valid JavaScript.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const here = path.dirname(script);
  const copy = (rel) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.copyFileSync(path.join(here, '..', '..', rel), path.join(tmp, rel)); };
  copy('hooks/task-close-check/task-close-check.mjs');
  for (const rel of ['hooks/lib/board-rows.mjs', 'hooks/lib/item-ledger.mjs', 'tools/metrics/ledger.mjs', 'tools/metrics/instructions.mjs', 'hooks/lib/guard-core.mjs', 'hooks/lib/token-shapes.mjs']) copy(rel);
  for (const rel of ['tools/compliance/compliance.mjs', 'tools/compliance/readme-status.mjs']) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), 'this is not javascript (\n');
  }
  const r = spawnSync(process.execPath, [path.join(tmp, 'hooks/task-close-check/task-close-check.mjs')], { input: JSON.stringify(w.input()), encoding: 'utf8', env: { ...process.env, ...homed, KAIZEN_ITEMS_ROOT: w.root, KAIZEN_GUARD_HOME: w.home, KAIZEN_ROOT: w.kaizenRoot } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(r).filter((l) => l.startsWith('task-close-check: compliance step failed: ')).length, 1, r.stderr);
  assert.ok(lines(r).includes(recorded('T1', '001 - Sample')), r.stderr);
});

test('CP.h check scripts that are not found: one skip line, one skipped log line, no gap, exit unchanged', (t) => {
  const w = complianceWorld(t, { without: [], checks: { audit: null, lessons: null } });
  const r = runCompliance(w, w.input());
  assert.equal(r.status, 0, r.stderr);
  const skip = lines(r).filter((l) => l.startsWith('task-close-check: compliance 001 - Sample item checks skipped: '));
  assert.equal(skip.length, 1, r.stderr);
  assert.match(skip[0], /^task-close-check: compliance 001 - Sample item checks skipped: \S*check-(audit|lessons)\.mjs not found \(set KAIZEN_ROOT\)$/);
  assert.deepEqual(lines(r).filter((l) => l.includes(' ledger') || l.includes(' reports') || l.includes(' readme')), []);
  const log = complianceLog(w);
  assert.equal(log.length, 1);
  assert.equal(log[0].check, 'skipped');
  assert.equal(log[0].item, '001 - Sample');
});

test('CP.i the hook syncs a stale README and says so once; the next Stop is silent', (t) => {
  const w = complianceWorld(t, { without: [], closed: true, readme: syncedReadme.replace(`Updated: ${today}\nBoard: 1 done, 0 in progress, 0 pending, 0 other; last close T1 ${today}\n`, 'Updated: 2020-01-01\n') });
  const r = runCompliance(w, w.input());
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r), ['task-close-check: README status synced in 001 - Sample']);
  assert.equal(fs.readFileSync(path.join(w.dir, '00-README.md'), 'utf8'), syncedReadme);
  silent(runCompliance(w, w.input()));
});

test('CP.j the hook with compliance on a fixture item finishes well under 10 seconds', (t) => {
  const w = complianceWorld(t);
  const start = Date.now();
  const r = runCompliance(w, w.input());
  assert.equal(r.status, 0, r.stderr);
  assert.ok(lines(r).includes(GAP_CODEX), r.stderr);
  assert.ok(Date.now() - start < 10000, `took ${Date.now() - start} ms`);
});

test('CP.k KAIZEN_COMPLIANCE=off: no compliance line, no log file, README not written, exit unchanged', (t) => {
  const stale = syncedReadme.replace(`Updated: ${today}\nBoard: 1 done, 0 in progress, 0 pending, 0 other; last close T1 ${today}\n`, 'Updated: 2020-01-01\n');
  const w = complianceWorld(t, { readme: stale });
  const r = runCompliance(w, w.input(), { KAIZEN_COMPLIANCE: 'off' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r), [recorded('T1', '001 - Sample')]);
  assert.equal(fs.existsSync(w.log), false);
  assert.equal(fs.readFileSync(path.join(w.dir, '00-README.md'), 'utf8'), stale);
});

test('CP.l enforce with stop_hook_active true prints the collected compliance lines and still exits 0', (t) => {
  const w = complianceWorld(t);
  const r = runCompliance(w, w.input([], { stop_hook_active: true }), { KAIZEN_COMPLIANCE: 'enforce' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(lines(r).includes(GAP_CODEX), r.stderr);
});

// A second item with the same gap as the first one.
function twoItems(t) {
  const w = complianceWorld(t);
  const dir = w.item('002 - Other', { rows: [row('T2', 'done', today)], sessions: ['sess-1'] });
  fs.appendFileSync(ledgerFile(dir), ['task', 'tdd', 'audit'].map((k) => JSON.stringify(ledgerRows[k]('T2'))).join('\n') + '\n');
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const f of ['T2-validator.md', 'T2-codex.md']) fs.writeFileSync(path.join(dir, 'audits', f), gateText());
  fs.writeFileSync(path.join(dir, '00-README.md'), syncedReadme.replace('T1', 'T2'));
  return w;
}
const GAP_OTHER = 'task-close-check: compliance 002 - Other T2 ledger: no codex row';

test('CP.m a log that cannot be written is one stderr line, every gap line still prints and every item is checked', (t) => {
  const w = twoItems(t);
  fs.writeFileSync(path.join(w.home, 'logs'), 'a file where the log folder should be');
  const r = runCompliance(w, w.input());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(r).filter((l) => l.startsWith('task-close-check: compliance log write failed: ')).length, 1, r.stderr);
  assert.ok(lines(r).includes(GAP_CODEX) && lines(r).includes(GAP_OTHER), r.stderr);
  assert.equal(lines(r).filter((l) => l.includes('compliance step failed')).length, 0);
});

test('CP.n enforce keeps its gaps when the log cannot be written', (t) => {
  const w = complianceWorld(t, { closed: true });
  fs.writeFileSync(path.join(w.home, 'logs'), 'a file');
  const r = runCompliance(w, w.input(closeCalls(w)), { KAIZEN_COMPLIANCE: 'enforce' });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(lines(r).includes(GAP_CODEX), r.stderr);
});

// Closing record of a Change, checked after its last commit by the compliance step, and the gate binding of the audit reports.
const textLine = (text) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const commitLine = (command = 'git commit -q -m "feat: x"') => toolUse('Bash', { command });
const CLOSE_LINES = ['validator: node --test x.test.mjs', 'expected: 12 pass', 'result: PASS 12 passed', 'auditors: validator PASS, codex PASS', 'findings: 2 reported, 2 unique, 1 confirmed', 'commit: abc1234', 'memory: saved'];
const closeText = (lines = CLOSE_LINES) => ['Done.', '', '```kaizen-close', ...lines, '```', ''].join('\n');
const swapLine = (key, value) => CLOSE_LINES.map((l) => (l.startsWith(`${key}:`) ? `${key}: ${value}` : l));
const LANE = textLine('Kaizen: Change. Plan: fix the export, validator `npm test`.');
const RECORD_GAP = 'task-close-check: compliance change close-record: no kaizen-close block after the last commit';
const malformedGap = (error) => `task-close-check: compliance change close-record: malformed kaizen-close block: ${error}`;

// Runs the hook over a transcript made of the given lines, with no items root. mode undefined leaves KAIZEN_COMPLIANCE unset.
function recordRun(t, transcriptLines, { mode = 'log', extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, [JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }), ...transcriptLines].join('\n') + '\n');
  const home = path.join(dir, 'home');
  const env = { ...process.env, ...homed, KAIZEN_GUARD_HOME: home };
  delete env.KAIZEN_ITEMS_ROOT;
  if (mode === undefined) delete env.KAIZEN_COMPLIANCE; else env.KAIZEN_COMPLIANCE = mode;
  const start = Date.now();
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: transcript, cwd: dir, stop_hook_active: false, ...extra }), encoding: 'utf8', env });
  const logFile = path.join(home, 'logs', 'compliance.jsonl');
  return { r, ms: Date.now() - start, size: fs.statSync(transcript).size, log: fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [] };
}

test('close record: a Change whose last commit has no kaizen-close block after it is one stderr line and one log line, exit 0', (t) => {
  const { r, log } = recordRun(t, [LANE, commitLine(), textLine('All done, nothing more to add.')]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `${RECORD_GAP}\n`);
  assert.equal(log.length, 1);
  assert.deepEqual({ ...log[0], time: typeof log[0].time }, { time: 'string', mode: 'log', item: '-', task: 'change', check: 'close-record', detail: 'no kaizen-close block after the last commit' });
  assert.ok(!Number.isNaN(Date.parse(log[0].time)));
});

test('close record: with KAIZEN_COMPLIANCE unset the check runs in log mode', (t) => {
  const { r, log } = recordRun(t, [LANE, commitLine(), textLine('Done.')], { mode: undefined });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `${RECORD_GAP}\n`);
  assert.equal(log[0].mode, 'log');
});

test('close record: a valid kaizen-close block after the last commit is silent (accept)', (t) => {
  const { r, log } = recordRun(t, [LANE, commitLine(), textLine(closeText())]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(log, []);
});

test('close record: a block written before the last commit does not count, one in an earlier text after it does', (t) => {
  const before = recordRun(t, [LANE, textLine(closeText()), commitLine(), textLine('Committed.')]);
  assert.equal(before.r.stderr, `${RECORD_GAP}\n`);
  const twoCommits = recordRun(t, [LANE, commitLine(), textLine(closeText()), commitLine('git commit -q -m "fix: y"'), textLine('Amended.')]);
  assert.equal(twoCommits.r.stderr, `${RECORD_GAP}\n`);
  const earlier = recordRun(t, [LANE, commitLine(), textLine(closeText()), toolUse('Read', { file_path: 'x' }), textLine('Anything else?')]);
  assert.equal(earlier.r.stderr, '');
  assert.equal(earlier.r.status, 0);
});

test('close record: the last kaizen-close block after the commit decides', (t) => {
  const bad = closeText(CLOSE_LINES.slice(0, 6));
  const first = recordRun(t, [LANE, commitLine(), textLine(`${bad}\n${closeText()}`)]);
  assert.equal(first.r.stderr, '');
  const second = recordRun(t, [LANE, commitLine(), textLine(closeText()), textLine(bad)]);
  assert.equal(second.r.stderr, `${malformedGap('missing field memory')}\n`);
});

test('close record: a malformed block is one line with the parser error, for each rule', (t) => {
  const cases = [
    [CLOSE_LINES.slice(0, 6), 'missing field memory'],
    [CLOSE_LINES.filter((l) => !l.startsWith('expected:')), 'missing field expected'],
    [swapLine('result', 'maybe PASS'), 'bad result: maybe PASS'],
    [swapLine('result', 'PASSED'), 'bad result: PASSED'],
    [swapLine('findings', '2 reported, 2 unique'), 'bad findings: 2 reported, 2 unique'],
    [swapLine('commit', 'ABC1234'), 'bad commit: ABC1234'],
    [swapLine('commit', 'abc123'), 'bad commit: abc123'],
    [[...CLOSE_LINES, 'extra: 1'], 'unknown field extra'],
    [[...CLOSE_LINES, 'memory: again'], 'repeated field memory'],
  ];
  for (const [lines, error] of cases) {
    const { r, log } = recordRun(t, [LANE, commitLine(), textLine(closeText(lines))]);
    assert.equal(r.status, 0, error);
    assert.equal(r.stderr, `${malformedGap(error)}\n`, error);
    assert.deepEqual(log.map((x) => [x.task, x.check, x.detail]), [['change', 'close-record', `malformed kaizen-close block: ${error}`]], error);
  }
  const unclosed = recordRun(t, [LANE, commitLine(), textLine(['Done.', '```kaizen-close', ...CLOSE_LINES].join('\n'))]);
  assert.equal(unclosed.r.stderr, `${malformedGap('unclosed fence')}\n`);
});

test('close record: FAIL results, a commit of none, a short sha and trailing text are valid (accept)', (t) => {
  for (const lines of [swapLine('result', 'FAIL 2 failed'), swapLine('commit', 'none'), swapLine('commit', 'a'.repeat(40)), swapLine('findings', '0 reported, 0 unique, 0 confirmed (clean)')]) {
    assert.equal(recordRun(t, [LANE, commitLine(), textLine(closeText(lines))]).r.stderr, '', lines.join(' / '));
  }
});

test('close record: only a Change that committed is checked (accept)', (t) => {
  const silentCases = {
    answer: [textLine('Kaizen: Answer'), commitLine(), textLine('Done.')],
    item: [textLine('Kaizen: Item'), commitLine(), textLine('Done.')],
    noLane: [commitLine(), textLine('Done.')],
    switched: [LANE, commitLine(), textLine('Kaizen: Item (was Change): a second session is needed'), textLine('Done.')],
    commitBeforeLane: [commitLine(), LANE, textLine('Done.')],
    noCommit: [LANE, textLine('Done.')],
    userLine: [JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Kaizen: Change' }] } }), commitLine(), textLine('Done.')],
    notACommit: [LANE, commitLine('git status --short'), commitLine('git commit-tree abc1234'), toolUse('Read', { file_path: 'git commit' }), textLine('Done.')],
  };
  for (const [name, lines] of Object.entries(silentCases)) {
    const { r, log } = recordRun(t, lines);
    assert.equal(r.status, 0, name);
    assert.equal(r.stderr, '', name);
    assert.deepEqual(log, [], name);
  }
});

test('close record: the latest lane line decides, a later Change checks again', (t) => {
  const { r } = recordRun(t, [textLine('Kaizen: Item'), commitLine(), LANE, commitLine('git commit -q -m "fix: z"'), textLine('Done.')]);
  assert.equal(r.stderr, `${RECORD_GAP}\n`);
});

test('close record: every form of the commit call is a commit', (t) => {
  const commands = [
    'git commit -q -m "feat: x"',
    'git add -A && git commit -q -m "feat: x"',
    'git -C /work/repo commit -m x',
    'git -C "/work/some dir/repo" commit -m x',
    "git -C '/work/some dir/repo' commit -m x",
    'git commit -m "$(cat <<\'EOF\'\nfeat: x\n\nbody\nEOF\n)"',
    'cd repo; git commit --amend --no-edit',
  ];
  for (const command of commands) assert.equal(recordRun(t, [LANE, commitLine(command), textLine('Done.')]).r.stderr, `${RECORD_GAP}\n`, command);
});

test('close record: KAIZEN_COMPLIANCE=off skips the check (accept)', (t) => {
  const { r, log } = recordRun(t, [LANE, commitLine(), textLine('Done.')], { mode: 'off' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(log, []);
});

test('close record: enforce exits 2 with the gap and the stop line when no STATUS.md was edited', (t) => {
  const { r, log } = recordRun(t, [LANE, commitLine(), textLine('Done.')], { mode: 'enforce' });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.stderr.trimEnd().split(/\r?\n/), [RECORD_GAP, STOP_LINE]);
  assert.equal(log.length, 1);
  assert.equal(log[0].mode, 'enforce');
  assert.equal(log[0].check, 'close-record');
});

test('close record: enforce with a valid record is silent and exits 0 (accept)', (t) => {
  const { r } = recordRun(t, [LANE, commitLine(), textLine(closeText())], { mode: 'enforce' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
});

test('close record: enforce with stop_hook_active prints the gap and exits 0, the loop ends', (t) => {
  const { r } = recordRun(t, [LANE, commitLine(), textLine('Done.')], { mode: 'enforce', extra: { stop_hook_active: true } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `${RECORD_GAP}\n`);
});

test('close record: log mode with stop_hook_active still reports the gap and exits 0', (t) => {
  const { r, log } = recordRun(t, [LANE, commitLine(), textLine('Done.')], { extra: { stop_hook_active: true } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `${RECORD_GAP}\n`);
  assert.equal(log.length, 1);
});

test('close record: a compliance module that cannot load still exits 0 with one stderr line (accept)', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const here = path.dirname(script);
  const copy = (rel, text) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); if (text) fs.writeFileSync(path.join(tmp, rel), text); else fs.copyFileSync(path.join(here, '..', '..', rel), path.join(tmp, rel)); };
  copy('hooks/task-close-check/task-close-check.mjs');
  copy('hooks/lib/board-rows.mjs');
  for (const rel of ['tools/compliance/compliance.mjs', 'tools/compliance/readme-status.mjs']) copy(rel, 'this is not javascript (\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, [LANE, commitLine(), textLine('Done.')].join('\n') + '\n');
  const r = spawnSync(process.execPath, [path.join(tmp, 'hooks/task-close-check/task-close-check.mjs')], { input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file, cwd: dir }), encoding: 'utf8', env: { ...process.env, ...homed, KAIZEN_GUARD_HOME: path.join(dir, 'home'), KAIZEN_COMPLIANCE: 'enforce' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(r).filter((l) => l.startsWith('task-close-check: compliance step failed: ')).length, 1, r.stderr);
});

test('close record: a 5 MB transcript of 20000 lines is read in under 10 seconds, with a Change, a commit and a record at the end', (t) => {
  const filler = (i) => (i % 3 === 0 ? toolUse('Read', { file_path: `/tmp/file-${i}.txt` }) : textLine(`step ${i} `.padEnd(240, 'x')));
  const build = (lines) => {
    const out = [LANE];
    for (let i = 0; i < 19000; i++) out.push(filler(i));
    // A very long command with many near-misses of the commit pattern.
    out.push(commitLine('git -C '.repeat(20000)));
    out.push(commitLine());
    for (let i = 0; i < 990; i++) out.push(filler(i));
    out.push(textLine(closeText(lines)));
    return out;
  };
  const good = recordRun(t, build(CLOSE_LINES));
  assert.ok(good.size > 4.5e6, `transcript is ${good.size} bytes`);
  assert.equal(good.r.status, 0, good.r.stderr);
  assert.equal(good.r.stderr, '');
  assert.ok(good.ms < 10000, `took ${good.ms} ms`);
  const bad = recordRun(t, build(CLOSE_LINES.slice(0, 6)));
  assert.equal(bad.r.stderr, `${malformedGap('missing field memory')}\n`);
  assert.ok(bad.ms < 10000, `took ${bad.ms} ms`);
});

// The gate binding through the hook: the compliance step of a close recorded in this Stop reports the gate check.
const gateLine = (detail) => `task-close-check: compliance 001 - Sample T1 gate: ${detail}`;

test('no exemption: under enforce an edited old done row with a close row and an `audit: n/a` marker is judged again', (t) => {
  const w = complianceWorld(t, { without: ['audit', 'codex'], closed: true, rowText: '| T1 Export | done | `npm test` audit: n/a | delivered: aaaaaaa | ' + today + ' |' });
  const r = runCompliance(w, w.input(closeCalls(w)), { KAIZEN_COMPLIANCE: 'enforce' });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(lines(r).includes('task-close-check: compliance 001 - Sample T1 ledger: no audit row'), r.stderr);
  assert.ok(lines(r).includes('task-close-check: compliance 001 - Sample T1 ledger: no codex row'), r.stderr);
  assert.equal(lines(r).at(-1), STOP_LINE);
});

test('close record: a gate gap of a close recorded in this Stop is one stderr line and one log line', (t) => {
  const w = complianceWorld(t, { without: [], reports: { 'T1-codex.md': gateText('aaaaaaa', { status: 'FAIL' }) } });
  const r = runCompliance(w, w.input());
  assert.equal(r.status, 0, r.stderr);
  const gap = gateLine('audits/T1-codex.md gate says status FAIL, blocking no, blockers none');
  assert.deepEqual(lines(r), [recorded('T1', '001 - Sample'), gap]);
  assert.deepEqual(complianceLog(w).map((x) => [x.mode, x.item, x.task, x.check]), [['log', '001 - Sample', 'T1', 'gate']]);
});

test('close record: under enforce a gate gap exits 2, and a clean close exits 0 (accept)', (t) => {
  const clean = complianceWorld(t, { without: [], closed: true });
  silent(runCompliance(clean, clean.input(closeCalls(clean)), { KAIZEN_COMPLIANCE: 'enforce' }));
  const w = complianceWorld(t, { without: [], closed: true, reports: { 'T1-validator.md': 'ok' } });
  const r = runCompliance(w, w.input(closeCalls(w)), { KAIZEN_COMPLIANCE: 'enforce' });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(lines(r).includes(gateLine('no kaizen-gate block in audits/T1-validator.md')), r.stderr);
});

test('close record: validator and codex gates that name different candidates are a gate gap', (t) => {
  const w = complianceWorld(t, { without: [], reports: { 'T1-codex.md': gateText('bbbbbbb') } });
  const r = runCompliance(w, w.input());
  assert.deepEqual(lines(r), [recorded('T1', '001 - Sample'), gateLine('audits/T1-codex.md gate candidate bbbbbbb is not the delivered aaaaaaa'), gateLine('validator and codex gates name different candidates: aaaaaaa and bbbbbbb')]);
});

test('close record: a row with no delivered token, or with two, is a gate gap', (t) => {
  const none = complianceWorld(t, { without: [], rowText: row('T1', 'done', today).replace('delivered: aaaaaaa', 'done') });
  assert.deepEqual(lines(runCompliance(none, none.input())), [recorded('T1', '001 - Sample'), gateLine('task row names no delivered: <sha or digest>')]);
  const two = complianceWorld(t, { without: [], rowText: row('T1', 'done', today).replace('delivered: aaaaaaa', 'delivered: aaaaaaa delivered: bbbbbbb') });
  assert.deepEqual(lines(runCompliance(two, two.input())), [recorded('T1', '001 - Sample'), gateLine('task row names 2 delivered values')]);
});

test('close record: a stale reference in the row is not the delivered work', (t) => {
  const w = complianceWorld(t, { without: [], rowText: row('T1', 'done', today).replace('delivered: aaaaaaa', 'delivered: bbbbbbb; previous aaaaaaa') });
  assert.deepEqual(lines(runCompliance(w, w.input())), [recorded('T1', '001 - Sample'), gateLine('audits/T1-validator.md gate candidate aaaaaaa is not the delivered bbbbbbb'), gateLine('audits/T1-codex.md gate candidate aaaaaaa is not the delivered bbbbbbb')]);
});

test('close record: a delivered token that matches the candidates by prefix is accepted (accept)', (t) => {
  const w = complianceWorld(t, { without: [], rowText: row('T1', 'done', today).replace('delivered: aaaaaaa', 'delivered: aaaaaaa0123456789') });
  assert.deepEqual(lines(runCompliance(w, w.input())), [recorded('T1', '001 - Sample')]);
});

// Review tier: the hook asks for the codex report only below a verified low tier, and records the effective tier on the close row.
const tierTool = fileURLToPath(new URL('../../tools/risk-tier/risk-tier.mjs', import.meta.url));
const gitIn = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
function repoWith(t, steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-tier-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  gitIn(dir, 'init', '-q');
  const shas = [];
  for (const files of [{ 'README.md': 'base\n' }, ...steps]) {
    for (const [f, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), content);
    }
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', 'step');
    shas.push(gitIn(dir, 'rev-parse', 'HEAD'));
  }
  return { dir, shas };
}
const tierLine = (repo, base, head) => spawnSync(process.execPath, [tierTool, '--repo', repo, '--base', base, '--head', head], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0].trim();
const DOCS_STEPS = [{ 'docs/a.md': 'one\n' }, { 'docs/b.md': 'two\n' }];
const JS_STEPS = [{ 'docs/a.md': 'one\n' }, { 'src/x.js': 'export const x = 1;\n' }];
const HIGH_STEPS = [{ 'hooks/x.mjs': 'export const x = 1;\n' }];

// An item whose board has the tasks done today, each with its own repository, tier file, reports and approval rows.
// task: { id, steps, forge (a hand-written low line), withCodex, recorded (task row fields), raised (board Detail adds `risk high`) }.
// The close rows are left to the hook.
function tierItem(t, tasks) {
  const w = closeWorld(t);
  const made = tasks.map((k) => ({ ...k, repo: repoWith(t, k.steps ?? DOCS_STEPS) }));
  const rows = made.map((k) => `| ${k.id} Export | done | \`npm test\` | delivered: ${k.repo.shas.at(-1)}${k.raised ? '; risk high' : ''} | ${today} |`);
  const dir = w.item('001 - Sample', { rows, sessions: ['sess-1'] });
  fs.mkdirSync(path.join(dir, 'audits'));
  const ledger = [];
  for (const k of made) {
    const base = k.repo.shas[0];
    const head = k.repo.shas.at(-1);
    ledger.push({ ...ledgerRows.task(k.id), base, risk: 'normal', ...k.recorded }, ledgerRows.tdd(k.id), ledgerRows.audit(k.id));
    if (k.withCodex) ledger.push(ledgerRows.codex(k.id));
    const line1 = k.forge ? `TIER low candidate ${head}` : tierLine(k.repo.dir, base, head);
    fs.writeFileSync(path.join(dir, 'audits', `${k.id}-tier.txt`), `${line1}\nrepo ${k.repo.dir} base ${base}\n`);
    fs.writeFileSync(path.join(dir, 'audits', `${k.id}-validator.md`), gateText(head));
    if (k.withCodex) fs.writeFileSync(path.join(dir, 'audits', `${k.id}-codex.md`), gateText(head));
  }
  fs.appendFileSync(ledgerFile(dir), ledger.map((x) => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, '00-README.md'), `# Sample\n\nStatus: active\nUpdated: ${today}\nBoard: ${tasks.length} done, 0 in progress, 0 pending, 0 other; last close ${tasks.at(-1).id} ${today}\n`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compliance-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [...rows.map((text) => toolUse('Edit', { file_path: path.join(dir, 'STATUS.md'), old_string: 'x', new_string: text })), toolUse('mcp__engram__mem_save', { title: 'x' })];
  return { ...w, dir, home, kaizenRoot: stubRoot(t), calls, log: path.join(home, 'logs', 'compliance.jsonl') };
}
const tierClose = (w, id) => closes(w.dir).find((x) => x.task === id);

test('negative: hook asks codex for medium in log mode', (t) => {
  const w = tierItem(t, [{ id: 'T1', steps: JS_STEPS }]);
  const r = runCompliance(w, w.input(w.calls));
  assert.equal(r.status, 2, r.stderr);
  assert.ok(lines(r).includes('task-close-check: compliance 001 - Sample T1 reports: missing audits/T1-codex.md'), r.stderr);
  assert.ok(lines(r).includes(`${path.join(w.dir, 'STATUS.md')}: task T1 is done but audits/T1-codex.md is missing`), r.stderr);
  assert.equal(tierClose(w, 'T1').tier, 'medium');
});

test('negative: hook asks codex for medium in enforce mode', (t) => {
  const w = tierItem(t, [{ id: 'T1', steps: JS_STEPS }]);
  const r = runCompliance(w, w.input(w.calls), { KAIZEN_COMPLIANCE: 'enforce' });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(lines(r).includes('task-close-check: compliance 001 - Sample T1 reports: missing audits/T1-codex.md'), r.stderr);
  assert.ok(lines(r).includes(`${path.join(w.dir, 'STATUS.md')}: task T1 is done but audits/T1-codex.md is missing`), r.stderr);
  assert.equal(complianceLog(w)[0].mode, 'enforce');
  assert.equal(tierClose(w, 'T1').tier, 'medium');
});

test('boundary: hook skips codex for verified low', (t) => {
  for (const mode of ['log', 'enforce']) {
    const w = tierItem(t, [{ id: 'T1' }]);
    const r = runCompliance(w, w.input(w.calls), { KAIZEN_COMPLIANCE: mode });
    assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
    assert.deepEqual(lines(r), [recorded('T1', '001 - Sample')], mode);
    assert.equal(tierClose(w, 'T1').tier, 'low', mode);
  }
});

test('negative: rejected low writes the effective tier', (t) => {
  const forged = tierItem(t, [{ id: 'T1', steps: JS_STEPS, forge: true }]);
  const r = runCompliance(forged, forged.input(forged.calls));
  assert.ok(lines(r).includes('task-close-check: compliance 001 - Sample T1 tier: recorded tier low, computed medium'), r.stderr);
  assert.equal(tierClose(forged, 'T1').tier, 'medium');
  // A rejected low on a task raised to high is recorded as high.
  const raised = tierItem(t, [{ id: 'T1', raised: true }]);
  runCompliance(raised, raised.input(raised.calls));
  assert.equal(tierClose(raised, 'T1').tier, 'high');
});

test('negative: forged low on a high change writes high', (t) => {
  const w = tierItem(t, [{ id: 'T1', steps: HIGH_STEPS, forge: true }]);
  const r = runCompliance(w, w.input(w.calls));
  assert.ok(lines(r).includes('task-close-check: compliance 001 - Sample T1 tier: recorded tier low, computed high'), r.stderr);
  assert.equal(tierClose(w, 'T1').tier, 'high');
});

test('boundary: a close without a tier file records no tier', (t) => {
  const w = tierItem(t, [{ id: 'T1', withCodex: true }]);
  fs.rmSync(path.join(w.dir, 'audits', 'T1-tier.txt'));
  runCompliance(w, w.input(w.calls));
  assert.equal(Object.hasOwn(tierClose(w, 'T1'), 'tier'), false);
});

test('boundary: approval to week report counts effective tiers', async (t) => {
  const { buildWeek } = await import('../../tools/metrics/week.mjs');
  const w = tierItem(t, [{ id: 'T1' }, { id: 'T2', steps: JS_STEPS, withCodex: true }, { id: 'T3', steps: JS_STEPS, forge: true }, { id: 'T4', steps: HIGH_STEPS, withCodex: true }, { id: 'T5', raised: true, withCodex: true }]);
  runCompliance(w, w.input(w.calls));
  const now = Date.now();
  const report = await buildWeek({ from: new Date(now - 3600000).toISOString(), to: new Date(now + 3600000).toISOString(), root: w.root, claudeHome: fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-home-')), codexHomes: [fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-codex-'))] });
  const counts = Object.fromEntries(Object.entries(report.byTier).map(([k, v]) => [k, v.closes]));
  assert.deepEqual(counts, { low: 1, medium: 2, high: 2, unknown: 0 });
});

test('close record: an optional tier line is accepted, a bad one is a malformed block', (t) => {
  const tierLineOf = 'tier: TIER low candidate ' + 'a'.repeat(40);
  assert.equal(recordRun(t, [LANE, commitLine(), textLine(closeText([...CLOSE_LINES.slice(0, 6), tierLineOf, CLOSE_LINES[6]]))]).r.stderr, '');
  const bad = recordRun(t, [LANE, commitLine(), textLine(closeText([...CLOSE_LINES, 'tier: low']))]);
  assert.equal(bad.r.stderr, `${malformedGap('bad tier: low')}\n`);
});

test('negative: compliance off still requires codex for a stale low', (t) => {
  const w = tierItem(t, [{ id: 'T1', steps: JS_STEPS, forge: true }]);
  const r = runCompliance(w, w.input(w.calls), { KAIZEN_COMPLIANCE: 'off' });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(lines(r).includes(`${path.join(w.dir, 'STATUS.md')}: task T1 is done but audits/T1-codex.md is missing`), r.stderr);
});

// Close gate: an item with metrics/close-gate.json gets no close row (enforce) or a `would refuse` line (log) when the
// audit record of a done row is incomplete.
const daysFromToday = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return localDate(d); };
const SAMPLE = '001 - Sample';
const refusedLine = (id, gap) => `task-close-check: close of ${id} in ${SAMPLE} refused: ${gap}`;
const FIX_LINE = 'Fix what is named; the close row is written only when nothing is refused.';
const BOTH = { 'T1-validator.md': gateText(), 'T1-codex.md': gateText() };
const gateRow = (id, updated = today, detail = 'delivered: aaaaaaa', validator = '`npm test`') => `| ${id} Export | done | ${validator} | ${detail} | ${updated} |`;
const writeSwitch = (dir, text) => { fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true }); fs.writeFileSync(path.join(dir, 'metrics', 'close-gate.json'), text); };
const switchOf = (mode = 'enforce', since = daysFromToday(-3)) => JSON.stringify({ mode, since });

// One item whose session edited nothing: the board was written by a script, only the session row names the item.
// reports: file name in audits/ -> text (null makes a folder of that name, which cannot be read).
function gateWorld(t, { rows = [gateRow('T1')], reports = BOTH, switchText = switchOf() } = {}) {
  const w = closeWorld(t);
  const dir = w.item(SAMPLE, { rows, sessions: ['sess-1'] });
  if (switchText !== null) writeSwitch(dir, switchText);
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const [name, text] of Object.entries(reports)) {
    if (text === null) fs.mkdirSync(path.join(dir, 'audits', name));
    else fs.writeFileSync(path.join(dir, 'audits', name), text);
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-gate-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { ...w, dir, home, kaizenRoot: stubRoot(t), log: path.join(home, 'logs', 'compliance.jsonl') };
}
const runGate = (w, { input = w.input(), env = {}, hook = script, preload } = {}) => {
  const base = { ...process.env, ...homed, KAIZEN_ITEMS_ROOT: w.root, KAIZEN_GUARD_HOME: w.home, KAIZEN_ROOT: w.kaizenRoot, KAIZEN_METRICS_GATE: 'off' };
  delete base.KAIZEN_COMPLIANCE;
  delete base.KAIZEN_ROLE;
  const load = preload ? ['--import', pathToFileURL(preload).href] : [];
  return spawnSync(process.execPath, [...load, hook], { input: JSON.stringify(input), encoding: 'utf8', env: { ...base, ...env } });
};
// Every line but those of the older compliance step.
const gateOnly = (r) => lines(r).filter((l) => !l.startsWith('task-close-check: compliance '));
const closedIds = (w) => closes(w.dir).map((x) => x.task);
// The exact refusal of T1 in enforce mode: exit 2, the gaps in order, the last line, and no close row.
function assertRefused(t, options, gaps) {
  const w = gateWorld(t, options);
  const r = runGate(w);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(gateOnly(r), [...gaps.map((g) => refusedLine('T1', g)), FIX_LINE]);
  assert.deepEqual(closedIds(w), []);
}
const assertClosed = (t, options) => {
  const w = gateWorld(t, options);
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(gateOnly(r), [recorded('T1', SAMPLE)]);
  assert.deepEqual(closedIds(w), ['T1']);
};
const failGate = (blockers = 'F1', candidate = 'aaaaaaa') => gateText(candidate, { status: 'FAIL', blocking: 'yes', blockers });
const saysFail = (report, blockers = 'F1') => `${report} says FAIL (blockers ${blockers}) and no later recheck clears it`;

test('CG.a enforce: a done row with no gate block writes no close row and is refused again at the next stop', (t) => {
  const w = gateWorld(t, { reports: { 'T1-validator.md': 'ok', 'T1-codex.md': 'ok' } });
  const expected = [refusedLine('T1', 'no kaizen-gate block in audits/T1-validator.md'), refusedLine('T1', 'no kaizen-gate block in audits/T1-codex.md'), FIX_LINE];
  for (const stop of ['first', 'next']) {
    const r = runGate(w);
    assert.equal(r.status, 2, `${stop}: ${r.stderr}`);
    assert.deepEqual(gateOnly(r), expected, stop);
    assert.deepEqual(closedIds(w), [], stop);
  }
  const again = runGate(w, { input: w.input([], { stop_hook_active: true }) });
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(gateOnly(again), expected);
  assert.deepEqual(closedIds(w), []);
  // Fixed reports: the next stop writes the close row.
  for (const [name, text] of Object.entries(BOTH)) fs.writeFileSync(path.join(w.dir, 'audits', name), text);
  const fixed = runGate(w);
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.deepEqual(gateOnly(fixed), [recorded('T1', SAMPLE)]);
  assert.deepEqual(closedIds(w), ['T1']);
});

test('CG.b enforce: a complete record closes, and no task, tdd or codex ledger row is needed to close', (t) => {
  assertClosed(t, {});
});

test('CG.c the gate takes every done row updated on or after `since`, edited by any tool, and no other', (t) => {
  const rows = [gateRow('T1', daysFromToday(-2)), gateRow('T2', daysFromToday(-5)), gateRow('T3', 'soon'), gateRow('T4', daysFromToday(-3))];
  const reports = Object.fromEntries(['T1', 'T2', 'T3', 'T4'].flatMap((id) => [[`${id}-validator.md`, gateText()], [`${id}-codex.md`, gateText()]]));
  const w = gateWorld(t, { rows, reports });
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(closedIds(w), ['T1', 'T4']);
});

test('CG.d a row updated today before a later `since` is not gated and closes as without the switch', (t) => {
  assertClosed(t, { switchText: switchOf('enforce', daysFromToday(2)), reports: {} });
});

test('CG.e the messages: missing reports, a FAIL, delivered and candidate problems, malformed blocks', (t) => {
  assertRefused(t, { reports: {} }, ['missing audits/T1-validator.md', 'missing audits/T1-codex.md']);
  assertRefused(t, { reports: { ...BOTH, 'T1-codex.md': failGate('F1, F2') } }, [saysFail('audits/T1-codex.md', 'F1, F2')]);
  assertRefused(t, { rows: [gateRow('T1', today, 'landed')] }, ['the row names no delivered: <sha or digest>']);
  // Only the Detail cell names the delivered work.
  assertRefused(t, { rows: [gateRow('T1', today, 'landed', '`npm test` delivered: aaaaaaa')] }, ['the row names no delivered: <sha or digest>']);
  assertRefused(t, { rows: [gateRow('T1', today, 'delivered: aaaaaaa; delivered: bbbbbbb')] }, ['the row names 2 delivered: values']);
  assertRefused(t, { reports: { ...BOTH, 'T1-validator.md': gateText('bbbbbbb') } }, ['audits/T1-validator.md candidate bbbbbbb is not the delivered aaaaaaa']);
  assertRefused(t, { reports: { ...BOTH, 'T1-codex.md': gateText('aaaaaaa', { status: 'MAYBE' }) } }, ['malformed kaizen-gate block in audits/T1-codex.md: bad status: MAYBE']);
  assertRefused(t, { reports: { ...BOTH, 'T1-codex.md': gateText('aaaaaaa', { blockers: 'F1' }) } }, ['malformed kaizen-gate block in audits/T1-codex.md: bad blockers: F1']);
  assertRefused(t, { reports: { ...BOTH, 'T1-codex.md': gateText('aaaaaaa', { blocking: 'yes', blockers: 'F1' }) } }, ['malformed kaizen-gate block in audits/T1-codex.md: status PASS with blocking yes']);
});

test('CG.f every first-round report that holds a gate block is read; a panel or critic report is never required', (t) => {
  for (const name of ['T1-critic.md', 'T1-panel.md', 'T1-panel-correctness.md', 'T1-panel-security.md', 'T1-panel-tests.md']) {
    assertRefused(t, { reports: { ...BOTH, [name]: failGate() } }, [saysFail(`audits/${name}`)]);
  }
  assertRefused(t, { reports: { ...BOTH, 'T1-panel.md': gateText('bbbbbbb') } }, ['audits/T1-panel.md candidate bbbbbbb is not the delivered aaaaaaa']);
  // No block: not read. Another task's report, a later round and a verdicts file: not first-round reports of T1.
  assertClosed(t, { reports: { ...BOTH, 'T1-panel-tests.md': 'notes only', 'T1-a-panel.md': failGate(), 'T1-panel-security-r2.md': failGate(), 'T1-verdicts-r1.md': `${failGate()}\n\`\`\`kaizen-findings\nnone\n\`\`\`\n` } });
});

test('CG.g the latest recheck supersedes the first-round gates', (t) => {
  const failed = { 'T1-validator.md': failGate('F1', 'bbbbbbb'), 'T1-codex.md': failGate('F2', 'bbbbbbb'), 'T1-panel.md': failGate('F3', 'bbbbbbb') };
  assertClosed(t, { reports: { ...failed, 'T1-recheck.md': gateText() } });
  // The highest round wins, by number.
  assertClosed(t, { reports: { ...failed, 'T1-recheck.md': failGate(), 'T1-recheck-r2.md': failGate(), 'T1-recheck-r10.md': gateText() } });
  assertRefused(t, { reports: { ...failed, 'T1-recheck.md': gateText(), 'T1-recheck-r2.md': failGate('F1') } }, [saysFail('audits/T1-recheck-r2.md')]);
  assertRefused(t, { reports: { ...failed, 'T1-recheck.md': gateText(), 'T1-recheck-r2.md': 'ok' } }, ['no kaizen-gate block in audits/T1-recheck-r2.md']);
  assertRefused(t, { reports: { ...failed, 'T1-recheck.md': gateText('bbbbbbb') } }, ['audits/T1-recheck.md candidate bbbbbbb is not the delivered aaaaaaa']);
  // A recheck replaces gates, not the required reports.
  assertRefused(t, { reports: { 'T1-validator.md': gateText(), 'T1-recheck.md': gateText() } }, ['missing audits/T1-codex.md']);
});

test('CG.h a proven low tier closes on the validator report alone; an unproven one only asks for the codex report', (t) => {
  // Not a worker pane, whatever the environment of the test run says: the gate does nothing there.
  const hubPane = { KAIZEN_ROLE: '' };
  const proven = tierItem(t, [{ id: 'T1' }]);
  writeSwitch(proven.dir, switchOf());
  const ok = runCompliance(proven, proven.input(proven.calls), hubPane);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(gateOnly(ok), [recorded('T1', SAMPLE)]);
  assert.equal(tierClose(proven, 'T1').tier, 'low');
  const forged = tierItem(t, [{ id: 'T1', steps: JS_STEPS, forge: true }]);
  writeSwitch(forged.dir, switchOf());
  const r = runCompliance(forged, forged.input(forged.calls), hubPane);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(gateOnly(r).filter((l) => l.includes(' refused: ')), [refusedLine('T1', 'missing audits/T1-codex.md')]);
  assert.deepEqual(closedIds(forged), []);
});

test('CG.i log mode: the close row is written as today and each gap is one `would refuse` line and log row', (t) => {
  const w = gateWorld(t, { switchText: switchOf('log'), rows: [gateRow('T1', daysFromToday(-1), 'landed')], reports: { 'T1-validator.md': gateText() } });
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  const messages = [refusedLine('T1', 'missing audits/T1-codex.md'), refusedLine('T1', 'the row names no delivered: <sha or digest>')];
  assert.deepEqual(gateOnly(r), [...messages.map((m) => `would refuse: ${m}`), recorded('T1', SAMPLE)]);
  assert.deepEqual(closedIds(w), ['T1']);
  const entries = complianceLog(w).filter((x) => x.check === 'would refuse');
  assert.deepEqual(entries.map((x) => ({ ...x, time: typeof x.time })), messages.map((detail) => ({ time: 'string', mode: 'log', item: SAMPLE, task: 'T1', check: 'would refuse', detail })));
  const next = runGate(w);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stderr, '');
});

test('CG.j a switch file that cannot be used is one line and today\'s behaviour', (t) => {
  const bad = ['{nope', 'null', '[]', JSON.stringify({ mode: 'warn', since: today }), JSON.stringify({ mode: 'enforce' }), JSON.stringify({ mode: 'enforce', since: '2026-02-30' }), JSON.stringify({ mode: 'enforce', since: 'yesterday' })];
  for (const switchText of bad) {
    const w = gateWorld(t, { switchText, rows: [gateRow('T1'), gateRow('T2', daysFromToday(-1))], reports: {} });
    const r = runGate(w);
    assert.equal(r.status, 0, `${switchText}: ${r.stderr}`);
    assert.equal(lines(r).filter((l) => l.startsWith(`task-close-check: close gate of ${SAMPLE} ignored: `)).length, 1, `${switchText}: ${r.stderr}`);
    assert.ok(!r.stderr.includes('refuse'), `${switchText}: ${r.stderr}`);
    assert.deepEqual(closedIds(w), ['T1'], switchText);
  }
});

test('CG.k a switch file written with a byte order mark applies', (t) => {
  assertRefused(t, { switchText: `﻿${switchOf()}\r\n`, reports: {} }, ['missing audits/T1-validator.md', 'missing audits/T1-codex.md']);
});

test('CG.l without a switch file the gate is silent and an older done row gets no close row', (t) => {
  const w = gateWorld(t, { switchText: null, rows: [gateRow('T1'), gateRow('T2', daysFromToday(-1))], reports: {} });
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(gateOnly(r), [recorded('T1', SAMPLE)]);
  assert.deepEqual(closedIds(w), ['T1']);
});

test('CG.m KAIZEN_COMPLIANCE=off wins over the switch file', (t) => {
  const w = gateWorld(t, { rows: [gateRow('T1'), gateRow('T2', daysFromToday(-1))], reports: {} });
  const r = runGate(w, { env: { KAIZEN_COMPLIANCE: 'off' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r), [recorded('T1', SAMPLE)]);
});

test('CG.n a worker pane writes no close row for a gated item and refuses nothing', (t) => {
  for (const mode of ['enforce', 'log']) {
    const w = gateWorld(t, { switchText: switchOf(mode), rows: [gateRow('T1'), gateRow('T2', daysFromToday(-1))], reports: {} });
    const r = runGate(w, { env: { KAIZEN_ROLE: 'worker' } });
    assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
    assert.ok(!r.stderr.includes('refuse'), `${mode}: ${r.stderr}`);
    assert.deepEqual(closedIds(w), [], mode);
  }
});

const gateFailed = (r) => lines(r).filter((l) => l.startsWith(`task-close-check: close gate of T1 in ${SAMPLE} failed: `));

test('CG.o a report that cannot be read is the gate\'s own failure: enforce writes no close row and never blocks, log closes', (t) => {
  const reports = { ...BOTH, 'T1-validator.md': null };
  const w = gateWorld(t, { reports });
  for (const stop of ['first', 'next']) {
    const r = runGate(w);
    assert.equal(r.status, 0, `${stop}: ${r.stderr}`);
    assert.equal(gateFailed(r).length, 1, `${stop}: ${r.stderr}`);
    assert.deepEqual(closedIds(w), [], stop);
  }
  const logged = gateWorld(t, { switchText: switchOf('log'), reports });
  const r = runGate(logged);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(gateFailed(r).length, 1, r.stderr);
  assert.deepEqual(closedIds(logged), ['T1']);
});

test('CG.p a compliance module that does not load is the gate\'s own failure too', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const here = path.dirname(script);
  for (const rel of ['hooks/task-close-check/task-close-check.mjs', 'hooks/lib/board-rows.mjs', 'hooks/lib/item-ledger.mjs', 'tools/metrics/ledger.mjs', 'tools/metrics/instructions.mjs', 'hooks/lib/guard-core.mjs', 'hooks/lib/token-shapes.mjs']) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.copyFileSync(path.join(here, '..', '..', rel), path.join(tmp, rel));
  }
  fs.mkdirSync(path.join(tmp, 'tools', 'compliance'), { recursive: true });
  for (const name of ['compliance.mjs', 'readme-status.mjs']) fs.writeFileSync(path.join(tmp, 'tools', 'compliance', name), 'this is not javascript (\n');
  const hook = path.join(tmp, 'hooks/task-close-check/task-close-check.mjs');
  for (const [mode, expected] of [['enforce', []], ['log', ['T1']]]) {
    const w = gateWorld(t, { switchText: switchOf(mode) });
    const r = runGate(w, { hook });
    assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
    assert.equal(gateFailed(r).length, 1, `${mode}: ${r.stderr}`);
    assert.deepEqual(closedIds(w), expected, mode);
  }
});

test('CG.q on a gated item the older compliance step only prints, and drops its reports and gate lines', (t) => {
  const stepLines = (r) => lines(r).filter((l) => l.startsWith('task-close-check: compliance 001 - Sample T1 '));
  // A close the gate accepts: the step still names the missing ledger rows, and exits 0 even under enforce.
  const clean = gateWorld(t);
  const ok = runGate(clean, { env: { KAIZEN_COMPLIANCE: 'enforce' } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(stepLines(ok).includes('task-close-check: compliance 001 - Sample T1 ledger: no task row'), ok.stderr);
  // The second pass of enforce, over the rows the session edited, is print only too: a passing recheck is not contradicted.
  const w = gateWorld(t, { reports: { 'T1-validator.md': failGate(), 'T1-codex.md': failGate(), 'T1-recheck.md': gateText() } });
  const calls = [toolUse('Edit', { file_path: path.join(w.dir, 'STATUS.md'), old_string: 'x', new_string: gateRow('T1') }), toolUse('mcp__engram__mem_save', { title: 'x' })];
  const r = runGate(w, { input: w.input(calls), env: { KAIZEN_COMPLIANCE: 'enforce' } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!stepLines(r).some((l) => / T1 (gate|reports): /.test(l)), r.stderr);
  // Log mode of the gate: the step adds no reports or gate line either.
  const logged = gateWorld(t, { switchText: switchOf('log'), reports: { 'T1-validator.md': 'ok' } });
  const l = runGate(logged);
  assert.ok(!stepLines(l).some((x) => / T1 (gate|reports): /.test(x)), l.stderr);
  assert.ok(l.stderr.includes('would refuse: '), l.stderr);
});

test('CG.r enforce: a refusal stands when the transcript cannot be read, and follows the report nudge of an edited row', (t) => {
  const w = gateWorld(t, { reports: {} });
  const unreadable = runGate(w, { input: { ...w.input(), transcript_path: path.join(w.dir, 'absent.jsonl') } });
  assert.equal(unreadable.status, 2, unreadable.stderr);
  assert.ok(lines(unreadable).includes(refusedLine('T1', 'missing audits/T1-validator.md')), unreadable.stderr);
  const status = path.join(w.dir, 'STATUS.md');
  const calls = [toolUse('Edit', { file_path: status, old_string: 'x', new_string: gateRow('T1') }), toolUse('mcp__engram__mem_save', { title: 'x' })];
  const both = runGate(w, { input: w.input(calls) });
  assert.equal(both.status, 2, both.stderr);
  assert.deepEqual(gateOnly(both), [`${status}: task T1 is done but audits/T1-validator.md is missing`, `${status}: task T1 is done but audits/T1-codex.md is missing`, STOP_LINE,
    refusedLine('T1', 'missing audits/T1-validator.md'), refusedLine('T1', 'missing audits/T1-codex.md'), FIX_LINE]);
});

test('CG.s every done row of a repeated id is checked, and their delivered values must be the same work', (t) => {
  const second = (detail) => gateRow('T1', today, detail);
  assertRefused(t, { rows: [gateRow('T1'), second('landed')] }, ['the row names no delivered: <sha or digest>']);
  const differ = 'the board holds 2 done rows for T1 with different delivered values';
  const other = ['audits/T1-validator.md candidate aaaaaaa is not the delivered bbbbbbb', 'audits/T1-codex.md candidate aaaaaaa is not the delivered bbbbbbb'];
  assertRefused(t, { rows: [gateRow('T1'), second('delivered: bbbbbbb')] }, [...other, differ]);
  assertRefused(t, { rows: [second('delivered: bbbbbbb'), gateRow('T1')] }, [...other, differ]);
  // Two longer names that each match the reports and not each other.
  assertRefused(t, { rows: [second('delivered: aaaaaaa1'), second('delivered: aaaaaaa2')] }, [differ]);
  // A gap both rows share is one line.
  assertRefused(t, { rows: [gateRow('T1'), gateRow('T1')], reports: {} }, ['missing audits/T1-validator.md', 'missing audits/T1-codex.md']);
  // Short and full name of one commit, and a row the gate does not take, do not differ.
  assertClosed(t, { rows: [gateRow('T1'), second('delivered: aaaaaaa0123')] });
  assertClosed(t, { rows: [gateRow('T1'), gateRow('T1', daysFromToday(-5), 'delivered: bbbbbbb')] });
});

const notRead = (why) => `task-close-check: close gate of ${SAMPLE} not read: metrics/close-gate.json (${why}); no close row is written at this stop`;
const rowsOf = (w, check) => complianceLog(w).filter((x) => x.check === check).map((x) => ({ ...x, time: typeof x.time }));
const logged = (mode, task, check, detail) => ({ time: 'string', mode, item: SAMPLE, task, check, detail });
const switchFile = (w) => path.join(w.dir, 'metrics', 'close-gate.json');

test('CG.t a switch file that exists and cannot be read writes no close row at all, and the next stop tries again', (t) => {
  // T1 is done today, which an absent switch would close; T2 is one the gate takes.
  const w = gateWorld(t, { switchText: null, rows: [gateRow('T1'), gateRow('T2', daysFromToday(-1))], reports: { ...BOTH, 'T2-validator.md': gateText(), 'T2-codex.md': gateText() } });
  fs.mkdirSync(switchFile(w), { recursive: true });
  for (const stop of ['first', 'next']) {
    const r = runGate(w);
    assert.equal(r.status, 0, `${stop}: ${r.stderr}`);
    assert.deepEqual(gateOnly(r), [notRead('EISDIR')], stop);
    assert.deepEqual(closedIds(w), [], stop);
  }
  assert.deepEqual(rowsOf(w, 'switch'), [logged('unknown', '-', 'switch', notRead('EISDIR')), logged('unknown', '-', 'switch', notRead('EISDIR'))]);
  // The older step stays print only on such an item: it never blocks the stop.
  const calls = [toolUse('Edit', { file_path: path.join(w.dir, 'STATUS.md'), old_string: 'x', new_string: gateRow('T1') }), toolUse('mcp__engram__mem_save', { title: 'x' })];
  const enforced = runGate(w, { input: w.input(calls), env: { KAIZEN_COMPLIANCE: 'enforce' } });
  assert.equal(enforced.status, 0, enforced.stderr);
  assert.deepEqual(closedIds(w), []);
  // A worker pane prints the line and writes nothing.
  const before = fs.readFileSync(w.log, 'utf8');
  const worker = runGate(w, { env: { KAIZEN_ROLE: 'worker' } });
  assert.equal(worker.status, 0, worker.stderr);
  assert.deepEqual(gateOnly(worker), [notRead('EISDIR')]);
  assert.deepEqual(closedIds(w), []);
  assert.equal(fs.readFileSync(w.log, 'utf8'), before);
  // Readable again: the next stop checks the rows.
  fs.rmSync(switchFile(w), { recursive: true });
  writeSwitch(w.dir, switchOf());
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(closedIds(w), ['T1', 'T2']);
});

test('CG.u a switch file that is a link, or lies outside the item, counts as one that cannot be read', (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-gate-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  // The whole metrics folder, ledger included, is a junction out of the item.
  const moved = gateWorld(t, { reports: {} });
  const metrics = path.join(moved.dir, 'metrics');
  fs.cpSync(metrics, path.join(outside, 'metrics'), { recursive: true });
  fs.rmSync(metrics, { recursive: true });
  fs.symlinkSync(path.join(outside, 'metrics'), metrics, 'junction');
  const before = fs.readFileSync(path.join(outside, 'metrics', 'ledger.jsonl'), 'utf8');
  const r = runGate(moved);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(gateOnly(r), [notRead('is a link')]);
  assert.equal(fs.readFileSync(path.join(outside, 'metrics', 'ledger.jsonl'), 'utf8'), before);
  // The file alone is a link.
  const linked = gateWorld(t, { switchText: null, reports: {} });
  fs.writeFileSync(path.join(outside, 'switch.json'), switchOf('log'));
  try { fs.symlinkSync(path.join(outside, 'switch.json'), switchFile(linked), 'file'); } catch (e) { if (e.code === 'EPERM') return t.skip('no right to create a file link'); throw e; }
  const l = runGate(linked);
  assert.equal(l.status, 0, l.stderr);
  assert.deepEqual(gateOnly(l), [notRead('is a link')]);
  assert.deepEqual(closedIds(linked), []);
});

test('CG.v an unusable switch file and a failed gate each add one row to the compliance log', (t) => {
  const bad = gateWorld(t, { switchText: '{nope' });
  const r = runGate(bad);
  const ignored = lines(r).filter((l) => l.startsWith(`task-close-check: close gate of ${SAMPLE} ignored: `));
  assert.equal(ignored.length, 1, r.stderr);
  assert.deepEqual(rowsOf(bad, 'switch'), [logged('unknown', '-', 'switch', ignored[0])]);
  for (const mode of ['enforce', 'log']) {
    const w = gateWorld(t, { switchText: switchOf(mode), reports: { ...BOTH, 'T1-recheck.md': gateText(), 'T1-codex.md': null } });
    const failed = runGate(w);
    assert.equal(failed.status, 0, `${mode}: ${failed.stderr}`);
    const line = `task-close-check: close gate of T1 in ${SAMPLE} failed: audits/T1-codex.md cannot be read: not a regular file`;
    assert.deepEqual(gateFailed(failed), [line], mode);
    assert.deepEqual(closedIds(w), mode === 'log' ? ['T1'] : [], mode);
    assert.deepEqual(rowsOf(w, 'gate failed'), [logged(mode, 'T1', 'gate failed', line)], mode);
  }
});

test('CG.w the same refusal of a task is logged once a day and printed at every stop', (t) => {
  const w = gateWorld(t, { reports: {} });
  const messages = [refusedLine('T1', 'missing audits/T1-validator.md'), refusedLine('T1', 'missing audits/T1-codex.md')];
  const expected = messages.map((m) => logged('enforce', 'T1', 'refused', m));
  for (const input of [w.input(), w.input(), w.input([], { stop_hook_active: true })]) {
    const r = runGate(w, { input });
    assert.deepEqual(gateOnly(r), [...messages, FIX_LINE]);
  }
  assert.deepEqual(rowsOf(w, 'refused'), expected);
  // A row of an earlier day does not stand for today, and a damaged line is passed over.
  const earlier = new Date(Date.now() - 3 * 86400000).toISOString();
  fs.writeFileSync(w.log, `not json\nnull\n${complianceLog(w).map((x) => JSON.stringify({ ...x, time: earlier })).join('\n')}\n`);
  runGate(w);
  runGate(w);
  const rows = fs.readFileSync(w.log, 'utf8').split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).filter((x) => x.check === 'refused');
  assert.deepEqual(rows.map((x) => x.detail), [...messages, ...messages]);
});

test('CG.x a proven low tier still reads the second auditor report: a FAIL in it refuses the close', (t) => {
  const w = tierItem(t, [{ id: 'T1' }]);
  writeSwitch(w.dir, switchOf());
  const sha = /candidate: ([0-9a-f]+)/.exec(fs.readFileSync(path.join(w.dir, 'audits', 'T1-validator.md'), 'utf8'))[1];
  fs.writeFileSync(path.join(w.dir, 'audits', 'T1-codex.md'), failGate('F1', sha));
  const r = runCompliance(w, w.input(w.calls), { KAIZEN_ROLE: '' });
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(gateOnly(r).filter((l) => l.includes(' refused: ')), [refusedLine('T1', saysFail('audits/T1-codex.md'))]);
  assert.deepEqual(closedIds(w), []);
});

test('CG.y a board without a Detail column names no delivered work, whatever its other cells say', (t) => {
  const w = gateWorld(t);
  fs.writeFileSync(path.join(w.dir, 'STATUS.md'), ['# Board', '', '| Task | State | Validator | Updated |', '| --- | --- | --- | --- |', `| T1 Export | done | \`npm test\` delivered: aaaaaaa | ${today} |`, ''].join('\n'));
  const r = runGate(w);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(gateOnly(r), [refusedLine('T1', 'the row names no delivered: <sha or digest>'), FIX_LINE]);
  assert.deepEqual(closedIds(w), []);
});

// Findings block: with the switch, the verdicts files of a closing task become its finding and audit rows.
const verdicts = (...lines) => ['# Verdicts', '', '```kaizen-findings', ...lines, '```', ''].join('\n');
const VERDICTS = { ...BOTH, 'T1-verdicts-r1.md': verdicts('U1 CONFIRMED validator:F2') };
// Every ledger row the hook wrote, in order, without its time.
const writtenRows = (w) => ledgerOf(w.dir).filter((x) => x.kind !== 'session').map(({ time, instructions, ...x }) => x);
const findingRow = (over = {}) => ({ kind: 'finding', task: 'T1', round: 1, id: 'U1', sources: 'validator:F2', verdict: 'CONFIRMED', ...over });
const auditRow = (auditor, n, over = {}) => ({ kind: 'audit', task: 'T1', round: 1, auditor, reported: n, unique: n, confirmed: n, refuted: 0, unproven: 0, ...(auditor === 'verifier' ? {} : { found_confirmed: n }), ...over });
const closeRow = { kind: 'close', task: 'T1' };
// The same rows as the hook writes them: each finding and audit row carries the mark of the close.
const hooked = (...rows) => rows.map((x) => ({ ...x, by: 'close' }));
const ALL_ROWS = [...hooked(findingRow(), auditRow('validator', 1), auditRow('verifier', 1), auditRow('codex', 0)), closeRow];
const appendLedger = (w, ...rows) => fs.appendFileSync(ledgerFile(w.dir), rows.map((x) => `${JSON.stringify({ time: new Date().toISOString(), ...x })}\n`).join(''));
const DIFFERENT = 'the ledger already holds different rows for round 1';
// The line of a failure to read or write the rows: no close row, so the next stop tries again.
const RETRY = '; the close row is not written, the next stop tries again';
const unwritten = (why) => `task-close-check: close gate of T1 in ${SAMPLE} failed: ${why}${RETRY}`;

test('CF.a a verdicts file with a kaizen-findings block writes finding, audit and close rows', (t) => {
  for (const mode of ['enforce', 'log']) {
    const w = gateWorld(t, { switchText: switchOf(mode), reports: VERDICTS });
    const r = runGate(w);
    assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
    assert.deepEqual(gateOnly(r), [recorded('T1', SAMPLE)], mode);
    assert.deepEqual(writtenRows(w), ALL_ROWS, mode);
  }
});

test('CF.b a second stop writes nothing new, and rows already there are completed, not repeated', (t) => {
  const w = gateWorld(t, { reports: VERDICTS });
  runGate(w);
  const bytes = fs.readFileSync(ledgerFile(w.dir), 'utf8');
  const again = runGate(w);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(fs.readFileSync(ledgerFile(w.dir), 'utf8'), bytes);
  // Rows recorded by hand or left by a cut-off run: only the missing ones are appended.
  const half = gateWorld(t, { reports: VERDICTS });
  const byHand = [findingRow({ outcome: 'RESOLVED', where: 'a.mjs:1' }), auditRow('validator', 1), auditRow('panel', 0)];
  appendLedger(half, ...byHand);
  const r = runGate(half);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(writtenRows(half), [...byHand, ...hooked(auditRow('verifier', 1), auditRow('codex', 0)), closeRow]);
});

test('CF.c a bad line writes no row: enforce refuses, log prints it and closes', (t) => {
  const reports = { ...BOTH, 'T1-verdicts-r1.md': verdicts('U1 CONFIRMED validator:F2', 'U2 MAYBE codex:F1') };
  const gap = 'audits/T1-verdicts-r1.md: bad kaizen-findings line 5: bad value: verdict must be one of CONFIRMED, REFUTED, UNPROVEN, UNVERIFIED';
  const w = gateWorld(t, { reports });
  const r = runGate(w);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(gateOnly(r), [refusedLine('T1', gap), FIX_LINE]);
  assert.deepEqual(writtenRows(w), []);
  const logging = gateWorld(t, { switchText: switchOf('log'), reports });
  const l = runGate(logging);
  assert.equal(l.status, 0, l.stderr);
  assert.deepEqual(gateOnly(l), [`would refuse: ${refusedLine('T1', gap)}`, recorded('T1', SAMPLE)]);
  assert.deepEqual(writtenRows(logging), [closeRow]);
  assert.deepEqual(rowsOf(logging, 'would refuse').map((x) => x.detail), [refusedLine('T1', gap)]);
});

test('CF.d a verdicts file with no block or no round number is a gap', (t) => {
  assertRefused(t, { reports: { ...BOTH, 'T1-verdicts-r1.md': 'notes only' } }, ['no kaizen-findings block in audits/T1-verdicts-r1.md']);
  assertRefused(t, { reports: { ...BOTH, 'T1-verdicts.md': verdicts('none') } }, ['audits/T1-verdicts.md is not a verdicts file name, name it T1-verdicts-r<n>.md']);
});

test('CF.e rows that differ are never overwritten: the round is named and left alone', (t) => {
  const held = findingRow({ verdict: 'REFUTED' });
  const w = gateWorld(t, { reports: VERDICTS });
  appendLedger(w, held);
  const r = runGate(w);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(gateOnly(r), [refusedLine('T1', DIFFERENT), FIX_LINE]);
  assert.deepEqual(writtenRows(w), [held]);
  // Log mode writes the other rounds and the close row.
  const two = { ...VERDICTS, 'T1-recheck.md': gateText(), 'T1-verdicts-r2.md': verdicts('none') };
  const logging = gateWorld(t, { switchText: switchOf('log'), reports: two });
  appendLedger(logging, held);
  const l = runGate(logging);
  assert.equal(l.status, 0, l.stderr);
  assert.deepEqual(gateOnly(l), [`would refuse: ${refusedLine('T1', DIFFERENT)}`, recorded('T1', SAMPLE)]);
  assert.deepEqual(writtenRows(logging), [held, ...hooked(auditRow('recheck', 0, { round: 2 })), closeRow]);
});

test('CF.f a gap of the gate: enforce writes no row at all, log writes the rows', (t) => {
  const reports = { 'T1-validator.md': gateText(), 'T1-verdicts-r1.md': VERDICTS['T1-verdicts-r1.md'] };
  const w = gateWorld(t, { reports });
  const r = runGate(w);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(gateOnly(r), [refusedLine('T1', 'missing audits/T1-codex.md'), FIX_LINE]);
  assert.deepEqual(writtenRows(w), []);
  const logging = gateWorld(t, { switchText: switchOf('log'), reports });
  assert.equal(runGate(logging).status, 0);
  assert.deepEqual(writtenRows(logging), [...hooked(findingRow(), auditRow('validator', 1), auditRow('verifier', 1)), closeRow]);
});

test('CF.g without a switch file, or in a worker pane, a verdicts file writes no finding or audit row', (t) => {
  const off = gateWorld(t, { switchText: null, reports: VERDICTS });
  const r = runGate(off);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(writtenRows(off), [closeRow]);
  const worker = gateWorld(t, { reports: VERDICTS });
  assert.equal(runGate(worker, { env: { KAIZEN_ROLE: 'worker' } }).status, 0);
  assert.deepEqual(writtenRows(worker), []);
});

test('CF.h a ledger with a bad line takes no rows and no close row, in either mode, and the next stop completes', (t) => {
  const line = unwritten('ledger has 1 error line(s), fix them first');
  const w = gateWorld(t, { reports: VERDICTS });
  const before = fs.readFileSync(ledgerFile(w.dir), 'utf8');
  fs.appendFileSync(ledgerFile(w.dir), 'not json\n');
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(gateFailed(r), [line]);
  assert.equal(fs.readFileSync(ledgerFile(w.dir), 'utf8'), `${before}not json\n`);
  fs.writeFileSync(ledgerFile(w.dir), before);
  assert.equal(runGate(w).status, 0);
  assert.deepEqual(writtenRows(w), ALL_ROWS);
  const logging = gateWorld(t, { switchText: switchOf('log'), reports: VERDICTS });
  const sound = fs.readFileSync(ledgerFile(logging.dir), 'utf8');
  fs.appendFileSync(ledgerFile(logging.dir), 'not json\n');
  const l = runGate(logging);
  assert.equal(l.status, 0, l.stderr);
  assert.deepEqual(gateOnly(l), [line]);
  assert.equal(fs.readFileSync(ledgerFile(logging.dir), 'utf8'), `${sound}not json\n`);
  fs.writeFileSync(ledgerFile(logging.dir), sound);
  assert.equal(runGate(logging).status, 0);
  assert.deepEqual(writtenRows(logging), ALL_ROWS);
});

// Runs the hook with a module loaded first that changes node:fs, to act at one exact point of the run.
function runPatched(t, w, patch, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-gate-patch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const preload = path.join(dir, 'patch.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';\nimport { spawnSync } from 'node:child_process';\n${patch}\n`);
  return runGate(w, { ...options, preload });
}
// Runs `code` once, after the hook has read the ledger and just before it first takes the ledger lock.
const beforeLock = (code) => `const open = fs.openSync;
let done = false;
fs.openSync = (file, flag, ...rest) => {
  if (!done && flag === 'wx' && String(file).endsWith('ledger.lock')) {
    done = true;
    ${code}
  }
  return open(file, flag, ...rest);
};`;
// Every write of a row of that kind fails; the other writes work.
const failWrite = (kind) => `const append = fs.appendFileSync;
fs.appendFileSync = (file, data, ...rest) => {
  if (String(data).includes('"kind":"${kind}"')) throw new Error('disk full');
  return append(file, data, ...rest);
};`;
const SEALED = 'the ledger already holds audit rows for round 1 without finding U1';

test('CF.i a failed write of the finding or audit rows writes no close row, in log mode too, and the next stop completes', (t) => {
  const line = unwritten('disk full');
  for (const mode of ['log', 'enforce']) {
    for (const kind of ['finding', 'audit']) {
      const w = gateWorld(t, { switchText: switchOf(mode), reports: VERDICTS });
      const r = runPatched(t, w, failWrite(kind));
      assert.equal(r.status, 0, `${mode} ${kind}: ${r.stderr}`);
      assert.deepEqual(gateOnly(r), [line], `${mode} ${kind}`);
      assert.deepEqual(writtenRows(w), kind === 'audit' ? hooked(findingRow()) : [], `${mode} ${kind}`);
      assert.equal(runGate(w).status, 0);
      assert.deepEqual(writtenRows(w), ALL_ROWS, `${mode} ${kind}`);
    }
  }
});

test('CF.j a round with an audit row and a finding missing is a gap, and nothing is appended to it', (t) => {
  for (const held of [auditRow('codex', 0), auditRow('panel', 0)]) {
    const w = gateWorld(t, { reports: VERDICTS });
    appendLedger(w, held);
    const r = runGate(w);
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual(gateOnly(r), [refusedLine('T1', SEALED), FIX_LINE], held.auditor);
    assert.deepEqual(writtenRows(w), [held], held.auditor);
    const logging = gateWorld(t, { switchText: switchOf('log'), reports: VERDICTS });
    appendLedger(logging, held);
    const l = runGate(logging);
    assert.equal(l.status, 0, l.stderr);
    assert.deepEqual(gateOnly(l), [`would refuse: ${refusedLine('T1', SEALED)}`, recorded('T1', SAMPLE)], held.auditor);
    assert.deepEqual(writtenRows(logging), [held, closeRow], held.auditor);
  }
});

test('CF.k a near-miss file name, text after the block and an unknown auditor are refused and write no row', (t) => {
  for (const [reports, gap] of [
    [{ 'T1-verdicts-r01.md': verdicts('none') }, 'audits/T1-verdicts-r01.md is not a verdicts file name, name it T1-verdicts-r<n>.md'],
    [{ 'T1-verdicts-r1.md': `${verdicts('U1 CONFIRMED validator:F2')}Withdrawn.\n` }, 'audits/T1-verdicts-r1.md: bad kaizen-findings block: text after the block at line 6'],
    [{ 'T1-verdicts-r1.md': verdicts('U1 CONFIRMED review-validator:F2') }, 'audits/T1-verdicts-r1.md: bad kaizen-findings line 4: unknown auditor review-validator'],
  ]) {
    const w = gateWorld(t, { reports: { ...BOTH, ...reports } });
    const r = runGate(w);
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual(gateOnly(r), [refusedLine('T1', gap), FIX_LINE]);
    assert.deepEqual(writtenRows(w), []);
  }
});

test('CF.l the rows the hook writes start no wall time, and a cut-off run is completed with the close row alone', (t) => {
  const w = gateWorld(t, { reports: VERDICTS });
  const closeLines = (r) => rawLines(r).filter((l) => l.includes('recorded close'));
  // The task has no other row, so it has no start and the line holds no comparison.
  assert.deepEqual(closeLines(runGate(w)), [recorded('T1', SAMPLE)]);
  fs.writeFileSync(ledgerFile(w.dir), fs.readFileSync(ledgerFile(w.dir), 'utf8').split('\n').filter((l) => !l.includes('"kind":"close"')).join('\n'));
  assert.deepEqual(closeLines(runGate(w)), [recorded('T1', SAMPLE)]);
  assert.deepEqual(writtenRows(w), ALL_ROWS);
});

test('CF.m two stops at once write each row once: the ledger is read again under the lock', (t) => {
  const w = gateWorld(t, { reports: VERDICTS });
  // A whole second stop runs between this one's read and its first write.
  const second = `spawnSync(process.execPath, [${JSON.stringify(script)}], { input: ${JSON.stringify(JSON.stringify(w.input()))}, env: process.env });`;
  const r = runPatched(t, w, beforeLock(second));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(gateOnly(r), []);
  assert.deepEqual(writtenRows(w), ALL_ROWS);
});

test('CF.n a row written between the read and the lock that differs or seals the round stops the write and the close', (t) => {
  const line = unwritten('the ledger changed while its rows were written');
  for (const [mode, held, gap] of [['enforce', findingRow({ verdict: 'REFUTED' }), DIFFERENT], ['log', auditRow('panel', 0), SEALED]]) {
    const w = gateWorld(t, { switchText: switchOf(mode), reports: VERDICTS });
    const row = `${JSON.stringify({ time: new Date().toISOString(), ...held })}\n`;
    const r = runPatched(t, w, beforeLock(`fs.appendFileSync(${JSON.stringify(ledgerFile(w.dir))}, ${JSON.stringify(row)});`));
    assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
    assert.deepEqual(gateOnly(r), [line], mode);
    assert.deepEqual(writtenRows(w), [held], mode);
    // The next stop names what the ledger holds.
    const next = runGate(w);
    if (mode === 'enforce') assert.deepEqual(gateOnly(next), [refusedLine('T1', gap), FIX_LINE]);
    else assert.deepEqual(gateOnly(next), [`would refuse: ${refusedLine('T1', gap)}`, recorded('T1', SAMPLE)]);
  }
});

test('CF.o a ledger that is a file link takes no finding or audit row through it', (t) => {
  const w = gateWorld(t, { reports: VERDICTS });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-gate-ledger-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const target = path.join(outside, 'ledger.jsonl');
  fs.renameSync(ledgerFile(w.dir), target);
  try { fs.symlinkSync(target, ledgerFile(w.dir), 'file'); } catch (e) { if (e.code === 'EPERM') return t.skip('no right to create a file link'); throw e; }
  const before = fs.readFileSync(target, 'utf8');
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(gateOnly(r), [unwritten('metrics/ledger.jsonl is a link')]);
  assert.equal(fs.readFileSync(target, 'utf8'), before);
});

// Every read of the ledger fails, as for a file that is there and cannot be opened.
const failLedgerReads = `const read = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  if (String(file).endsWith('ledger.jsonl')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  return read(file, ...rest);
};`;
// The session row cannot be read then, so the session must have edited the board.
const editedBoard = (w) => w.input([toolUse('Edit', { file_path: path.join(w.dir, 'STATUS.md'), old_string: 'x', new_string: gateRow('T1') }), toolUse('mcp__engram__mem_save', { title: 'x' })]);

test('CF.p a verdicts file or a ledger that cannot be read writes no close row, in either mode, and the next stop completes', (t) => {
  for (const mode of ['log', 'enforce']) {
    const w = gateWorld(t, { switchText: switchOf(mode), reports: { ...BOTH, 'T1-verdicts-r1.md': null } });
    const r = runGate(w);
    assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
    assert.deepEqual(gateOnly(r), [unwritten('audits/T1-verdicts-r1.md cannot be read: not a regular file')], mode);
    assert.deepEqual(writtenRows(w), [], mode);
    fs.rmdirSync(path.join(w.dir, 'audits', 'T1-verdicts-r1.md'));
    fs.writeFileSync(path.join(w.dir, 'audits', 'T1-verdicts-r1.md'), VERDICTS['T1-verdicts-r1.md']);
    assert.equal(runGate(w).status, 0);
    assert.deepEqual(writtenRows(w), ALL_ROWS, mode);
    // Without a verdicts file too: what the ledger already holds is not known.
    for (const [reports, rows] of [[VERDICTS, ALL_ROWS], [BOTH, [closeRow]]]) {
      const locked = gateWorld(t, { switchText: switchOf(mode), reports });
      const l = runPatched(t, locked, failLedgerReads, { input: editedBoard(locked) });
      assert.equal(l.status, 0, `${mode}: ${l.stderr}`);
      assert.deepEqual(gateOnly(l), [unwritten('ledger unreadable: EACCES: permission denied')], mode);
      assert.deepEqual(writtenRows(locked), [], mode);
      assert.equal(runGate(locked).status, 0);
      assert.deepEqual(writtenRows(locked), rows, mode);
    }
  }
});

test('CF.q in log mode a report that cannot be read still leaves the findings rows ahead of the close row', (t) => {
  const reports = { ...VERDICTS, 'T1-validator.md': null };
  const unread = `task-close-check: close gate of T1 in ${SAMPLE} failed: audits/T1-validator.md cannot be read: not a regular file`;
  const w = gateWorld(t, { switchText: switchOf('log'), reports });
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(gateOnly(r), [unread, recorded('T1', SAMPLE)]);
  assert.deepEqual(writtenRows(w), ALL_ROWS);
  // When the rows cannot be written either, there is no close row.
  const full = gateWorld(t, { switchText: switchOf('log'), reports });
  const l = runPatched(t, full, failWrite('finding'));
  assert.equal(l.status, 0, l.stderr);
  assert.deepEqual(gateOnly(l), [unread, unwritten('disk full')]);
  assert.deepEqual(writtenRows(full), []);
});

test('CF.r a compliance module that does not load writes no close row while a verdicts file may be there', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const here = path.dirname(script);
  for (const rel of ['hooks/task-close-check/task-close-check.mjs', 'hooks/lib/board-rows.mjs', 'hooks/lib/item-ledger.mjs', 'tools/metrics/ledger.mjs', 'tools/metrics/instructions.mjs', 'hooks/lib/guard-core.mjs', 'hooks/lib/token-shapes.mjs']) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.copyFileSync(path.join(here, '..', '..', rel), path.join(tmp, rel));
  }
  fs.mkdirSync(path.join(tmp, 'tools', 'compliance'), { recursive: true });
  for (const name of ['compliance.mjs', 'readme-status.mjs']) fs.writeFileSync(path.join(tmp, 'tools', 'compliance', name), 'this is not javascript (\n');
  const hook = path.join(tmp, 'hooks/task-close-check/task-close-check.mjs');
  const w = gateWorld(t, { switchText: switchOf('log'), reports: VERDICTS });
  const r = runGate(w, { hook });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(gateFailed(r).length, 1, r.stderr);
  assert.ok(gateFailed(r)[0].endsWith(RETRY), r.stderr);
  assert.deepEqual(writtenRows(w), []);
  assert.equal(runGate(w).status, 0);
  assert.deepEqual(writtenRows(w), ALL_ROWS);
  // An audits folder that cannot be listed may hold one.
  const blind = gateWorld(t, { switchText: switchOf('log') });
  const list = `const readdir = fs.readdirSync;
fs.readdirSync = (dir, ...rest) => {
  if (String(dir).endsWith('audits')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  return readdir(dir, ...rest);
};`;
  const l = runPatched(t, blind, list, { hook });
  assert.equal(l.status, 0, l.stderr);
  assert.ok(gateFailed(l)[0].endsWith(RETRY), l.stderr);
  assert.deepEqual(writtenRows(blind), []);
});

test('CF.s a panel row recorded by hand does not stop the close when the findings name a critic or a lens report', (t) => {
  for (const source of ['critic:F1', 'panel-security:F1']) {
    const w = gateWorld(t, { reports: { ...BOTH, 'T1-verdicts-r1.md': verdicts(`U1 CONFIRMED ${source}`) } });
    appendLedger(w, findingRow({ sources: source }), auditRow('verifier', 1), auditRow('panel', 1));
    const r = runGate(w);
    assert.equal(r.status, 0, `${source}: ${r.stderr}`);
    assert.deepEqual(closedIds(w), ['T1'], source);
  }
});

// Metrics rule: a done row without its estimate and audit rows in the item ledger sends back the session that worked on it.
const ALPHA = '001 - Alpha';
const slashed = (p) => p.replaceAll('\\', '/');
const METRICS_TOOL = slashed(fileURLToPath(new URL('../../tools/metrics/metrics.mjs', import.meta.url)));
const METRICS_LAST = 'Record the rows named above with the commands given, then stop.';
const gapOf = (w, id, what, rest) => `task-close-check: metrics of ${id} in ${ALPHA} missing: ${what}: run node '${METRICS_TOOL}' record '${slashed(w.dir)}' ${rest}`;
const noEstimate = (w, id = 'T1') => gapOf(w, id, 'no estimate in minutes', `task task='${id}' 'type=<type>' backfilled=yes 'minutes=<minutes>'`);
const UNMADE = '(if nobody audited the task, have it audited now; never record an audit that was not made)';
const noAudit = (w, id = 'T1') => gapOf(w, id, `no audit row ${UNMADE}`, `audit task='${id}' round=1 auditor=validator reported=<n> unique=<n> confirmed=<n> refuted=<n> unproven=<n> backfilled=yes`);
const noCodex = (w, id = 'T1') => gapOf(w, id, 'no codex row', `codex task='${id}' round=<n> log=<file>`);
const bothGaps = (w, id = 'T1') => [noEstimate(w, id), noAudit(w, id), METRICS_LAST];
// A reopened task is a new delivery: the lesson and the measure of the first one no longer count.
// The text of a missing row of a reopened task: it names the time the baseline holds.
// The audit command of a reopened task also leaves its row unmarked.
const sinceReopened = (w, line, id = 'T1') => line.replace(' backfilled=yes', '').replace(': run ', ` since the task was reopened at ${baselineRows(w).at(-1).reopened[id]}: run `);
const reopenedGaps = (w, id = 'T1') => [noEstimate(w, id), ...[noAudit, noLesson, noMeasure].map((gap) => sinceReopened(w, gap(w, id), id))];

// An old Updated date: no close row is written, and the metrics rule never reads that cell.
const mrow = (id, state, detail = 'first note') => `| ${id} Export | ${state} | \`npm test\` | ${detail} | 2000-01-01 |`;
const ledgerRow = (kind, id, fields = {}) => ({ kind, time: stamp, task: id, ...fields });
const taskEntry = (id = 'T1', wallMs = 60000, extra = {}) => ledgerRow('task', id, { type: 'tool', estimate: { activeMs: null, wallMs, tokens: null, costUsd: null }, ...extra });
const auditEntry = (id = 'T1', auditor = 'validator') => ledgerRow('audit', id, { round: 1, auditor, reported: 0, unique: 0, confirmed: 0, refuted: 0, unproven: 0 });
const codexEntry = (id = 'T1') => ledgerRow('codex', id, { round: 1, log: 'x.log', tokens: 1 });
const measureEntry = (id = 'T1', fields = {}) => ledgerRow('measure', id, {
  wallMs: 1, activeMs: 1, tokens: 1, costUsd: 1, validatorTokens: 1, validatorCostUsd: 1, codexTokens: 1, rounds: 1, reported: 0, confirmed: 0,
  sessions: 1, missingSessions: 0, doneRows: 1, reasons: {}, ...fields,
});

// An item of the session (its ledger holds the session row) with both audit reports of T1 and T2, so only the metrics
// rule can refuse. Each task of the rows already has its lesson, dated long before any start, so that a case shows only the
// rows it leaves out; lessons: false leaves them out too. Each also has its measure, unless measures is false: dated long
// ago for a task whose rows are all from before the start, so that it stays done before it, and far ahead for any other, so
// that no row a case records makes it stale.
function metricsWorld(t, { rows = [mrow('T1', 'done')], ledger = [], name = ALPHA, lessons = true, measures = true } = {}) {
  const w = closeWorld(t);
  const dir = w.item(name, { rows, sessions: ['sess-1'] });
  const ids = [...new Set(rows.map((r) => /^\| (T\d+|GRD-PUSH) /.exec(r)?.[1]).filter(Boolean))];
  const measuredAt = (id) => {
    const mine = ledger.filter((r) => r.task === id);
    return mine.length && mine.every((r) => r.time < START) ? '2000-01-01T00:00:00.000Z' : '2999-01-01T00:00:00.000Z';
  };
  const seeded = [
    ...(lessons ? ids : []).map((id) => at('2000-01-01T00:00:00.000Z', ledgerRow('lesson', id, { note: 'none' }))),
    ...ledger,
    ...(measures ? ids : []).map((id) => at(measuredAt(id), measureEntry(id, { doneRows: 99 }))),
  ];
  if (seeded.length) fs.appendFileSync(ledgerFile(dir), seeded.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const f of ['T1-validator.md', 'T1-codex.md', 'T2-validator.md', 'T2-codex.md']) fs.writeFileSync(path.join(dir, 'audits', f), 'ok');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-metrics-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { ...w, dir, home, status: path.join(dir, 'STATUS.md'), kaizenRoot: stubRoot(t), log: path.join(home, 'logs', 'compliance.jsonl') };
}
// A shell call that may write and names the id and one of the three files the rule looks for.
const named = (id, file = 'STATUS.md') => toolUse('Bash', { command: `node board.mjs ${file} "${id}" pending` });
const saved = toolUse('mcp__engram__mem_save', { title: 'x' });
const editOf = (w, old, text) => toolUse('Edit', { file_path: w.status, old_string: old, new_string: text });
// The same edit with its result entry, which holds the changed lines.
const patchedEdit = (w, old, text, changed) => [
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'edit-1', name: 'Edit', input: { file_path: w.status, old_string: old, new_string: text } }] } }),
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'ok' }] }, toolUseResult: { filePath: w.status, structuredPatch: [{ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1, lines: changed }] } }),
];
// gate: the KAIZEN_METRICS_GATE value, null for unset.
// traced: the transcript also calls the three skills, so that the close steps add no line to a case about another rule.
const TRACED = ['verification-before-completion', 'table-tasks', 'docs'].map((skill) => toolUse('Skill', { skill }));
function runMetrics(w, calls = [named('T1')], { gate = 'enforce', env = {}, hook = script, preload, extra = {}, input, traced = true, cwd } = {}) {
  const base = { ...process.env, ...homed, KAIZEN_ITEMS_ROOT: w.root, KAIZEN_GUARD_HOME: w.home, KAIZEN_ROOT: w.kaizenRoot, KAIZEN_METRICS_GATE: gate };
  delete base.KAIZEN_COMPLIANCE;
  delete base.KAIZEN_ROLE;
  if (gate === null) delete base.KAIZEN_METRICS_GATE;
  const load = preload ? ['--import', pathToFileURL(preload).href] : [];
  return spawnSync(process.execPath, [...load, hook], { input: JSON.stringify(input ?? w.input(traced ? [...TRACED, ...calls] : calls, extra)), encoding: 'utf8', cwd, env: { ...base, ...env } });
}
const metricsLog = (w) => complianceLog(w).filter((x) => x.check === 'metrics').map(({ time, ...rest }) => rest);
// refused: whether that Stop refused the session for the row; a row of no task refuses nobody.
const metricsRow = (mode, detail, id = 'T1', refused = mode !== 'log', owned = refused || mode === 'log' ? 'named' : 'none') => ({ mode, item: ALPHA, task: id, check: 'metrics', detail, session: 'sess-1', refused, ...(id === '-' ? {} : { owned }) });
const refusedWith = (r, lines) => {
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual(rawLines(r), lines);
};

test('metrics gate: a done row with only a session row exits 2 with the estimate and audit gaps, in order, and the last line', (t) => {
  const w = metricsWorld(t);
  refusedWith(runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done')), saved]), bothGaps(w));
  assert.deepEqual(metricsLog(w), [metricsRow('enforce', noEstimate(w), 'T1', true, 'edit'), metricsRow('enforce', noAudit(w), 'T1', true, 'edit')]);
});

test('metrics gate: a close row recorded by hand does not hide the gaps', (t) => {
  const w = metricsWorld(t, { ledger: [ledgerRow('close', 'T1')] });
  refusedWith(runMetrics(w), bothGaps(w));
});

test('metrics gate: a board written with no edit tool, named in a Bash call, is refused', (t) => {
  const commands = [
    "cat <<'EOF' >> STATUS.md\nT1 done\nEOF",
    'node tools/metrics/metrics.mjs record . tdd task=T1 red=yes green=yes tests_added=1',
    'grep -c T1. metrics/ledger.jsonl > count.txt',
  ];
  for (const command of commands) {
    const w = metricsWorld(t);
    refusedWith(runMetrics(w, [toolUse('Bash', { command })]), bothGaps(w));
  }
});

test('metrics gate: an Edit that changed only the State cell is refused, with and without the changed lines in the transcript', (t) => {
  const cells = (state) => `| ${state} | \`npm test\` |`;
  const plainEdit = metricsWorld(t);
  refusedWith(runMetrics(plainEdit, [editOf(plainEdit, cells('pending'), cells('done')), saved]), bothGaps(plainEdit));
  // A bare `done` found in two rows names no row: only the changed lines do.
  const two = () => metricsWorld(t, { rows: [mrow('T1', 'done'), mrow('T2', 'done')], ledger: [taskEntry('T2'), auditEntry('T2')] });
  const w = two();
  refusedWith(runMetrics(w, [...patchedEdit(w, 'pending', 'done', [`-${mrow('T1', 'pending')}`, `+${mrow('T1', 'done')}`]), saved]), bothGaps(w));
  // A row that was done before the edit did not change to done, in either form.
  const kept = metricsWorld(t, { rows: [mrow('T1', 'done', 'second note')] });
  silent(runMetrics(kept, [editOf(kept, 'first note', 'second note'), saved]));
  const lines = metricsWorld(t, { rows: [mrow('T1', 'done', 'second note')] });
  silent(runMetrics(lines, [...patchedEdit(lines, 'first note', 'second note', [`-${mrow('T1', 'done')}`, `+${mrow('T1', 'done', 'second note')}`]), saved]));
});

test('metrics gate: complete rows exit 0 with no metrics line', (t) => {
  const w = metricsWorld(t, { ledger: [taskEntry(), auditEntry()] });
  silent(runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done')), saved, named('T1')]));
  assert.deepEqual(metricsLog(w), []);
});

test('metrics gate: an audit row by codex without a codex row is a gap, and a missing tdd row never is', (t) => {
  const w = metricsWorld(t, { ledger: [taskEntry(), auditEntry('T1', 'codex')] });
  refusedWith(runMetrics(w), [noCodex(w), METRICS_LAST]);
  silent(runMetrics(metricsWorld(t, { ledger: [taskEntry(), auditEntry('T1', 'codex'), codexEntry()] })));
  silent(runMetrics(metricsWorld(t, { ledger: [taskEntry(), auditEntry()] })));
});

test('metrics gate: an estimate of 0 counts; a backfilled task row without minutes does not', (t) => {
  silent(runMetrics(metricsWorld(t, { ledger: [taskEntry('T1', 0), auditEntry()] })));
  for (const entry of [ledgerRow('task', 'T1', { type: 'tool', backfilled: 'yes' }), taskEntry('T1', null, { backfilled: 'yes' })]) {
    const w = metricsWorld(t, { ledger: [entry, auditEntry()] });
    refusedWith(runMetrics(w), [noEstimate(w), METRICS_LAST]);
  }
});

test('metrics gate: a session that never named the task exits 0 and logs one metrics row; T1a and T1-b do not name T1', (t) => {
  const sessions = [
    [],
    [named('T1a'), named('T1-b'), named('AT1'), named('T1.2')],
    // The id without one of the three files, and one of the files without the id.
    [toolUse('Bash', { command: 'echo T1 done' }), toolUse('Read', { file_path: '/items/STATUS.md' })],
  ];
  for (const calls of sessions) {
    const w = metricsWorld(t, { ledger: [taskEntry()] });
    silent(runMetrics(w, calls));
    assert.deepEqual(metricsLog(w), [metricsRow('enforce', noAudit(w), 'T1', false)]);
  }
});

test('metrics gate: an id without digits after letters is refused under that id', (t) => {
  const w = metricsWorld(t, { rows: [mrow('GRD-PUSH', 'done')] });
  refusedWith(runMetrics(w, [named('GRD-PUSH')]), bothGaps(w, 'GRD-PUSH'));
});

test('metrics gate: log mode exits 0, prints nothing and logs the gap', (t) => {
  const w = metricsWorld(t);
  silent(runMetrics(w, [named('T1')], { gate: 'log' }));
  assert.deepEqual(metricsLog(w), [metricsRow('log', noEstimate(w)), metricsRow('log', noAudit(w))]);
});

test('metrics gate: off, KAIZEN_COMPLIANCE=off and a worker pane are silent; a bad value is one line and the shipped constants', (t) => {
  for (const options of [{ gate: 'off' }, { env: { KAIZEN_COMPLIANCE: 'off' } }, { env: { KAIZEN_ROLE: 'worker' } }]) {
    const w = metricsWorld(t);
    silent(runMetrics(w, [named('T1')], options));
    assert.deepEqual(metricsLog(w), [], JSON.stringify(options));
  }
  const w = metricsWorld(t);
  const unset = runMetrics(w, [named('T1')], { gate: null });
  for (const value of ['on', 'enforce:2026-12-01', 'enforce:yesterday']) {
    const r = runMetrics(w, [named('T1')], { gate: value });
    assert.equal(r.status, unset.status, r.stderr);
    assert.deepEqual(rawLines(r), [`task-close-check: unknown KAIZEN_METRICS_GATE value "${value}", using the shipped settings`, ...rawLines(unset)], value);
  }
  const timed = metricsWorld(t);
  refusedWith(runMetrics(timed, [named('T1')], { gate: 'enforce:2026-12-01T00:00:00-05:00' }), bothGaps(timed));
});

test('metrics gate: a missing items root, an unreadable ledger, an unreadable transcript and a module that does not load exit 0', (t) => {
  const rootless = metricsWorld(t);
  silent(runMetrics(rootless, [named('T1')], { env: { KAIZEN_ITEMS_ROOT: path.join(rootless.base, 'nowhere') } }));

  // A folder where the ledger should be cannot be read; the edit makes the item part of the session.
  const locked = metricsWorld(t);
  fs.rmSync(ledgerFile(locked.dir));
  fs.mkdirSync(ledgerFile(locked.dir));
  const unread = runMetrics(locked, [editOf(locked, mrow('T1', 'pending'), mrow('T1', 'done')), saved]);
  assert.equal(unread.status, 0, unread.stderr);
  assert.equal(rawLines(unread).length, 1, unread.stderr);
  assert.ok(rawLines(unread)[0].startsWith(`task-close-check: metrics of ${ALPHA} not checked: ledger unreadable: `), unread.stderr);

  const mute = metricsWorld(t);
  const gone = runMetrics(mute, [], { input: { ...mute.input(), transcript_path: path.join(mute.base, 'gone.jsonl') } });
  assert.equal(gone.status, 0, gone.stderr);
  assert.equal(rawLines(gone).length, 1, gone.stderr);
  assert.ok(rawLines(gone)[0].startsWith('task-close-check: cannot read the transcript: '), gone.stderr);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-metrics-module-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const here = path.dirname(script);
  for (const rel of ['hooks/task-close-check/task-close-check.mjs', 'hooks/lib/board-rows.mjs', 'hooks/lib/item-ledger.mjs', 'tools/metrics/ledger.mjs', 'tools/metrics/instructions.mjs', 'tools/metrics/board-check.mjs', 'hooks/lib/guard-core.mjs', 'hooks/lib/token-shapes.mjs']) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.copyFileSync(path.join(here, '..', '..', rel), path.join(tmp, rel));
  }
  fs.mkdirSync(path.join(tmp, 'tools', 'compliance'), { recursive: true });
  for (const name of ['compliance.mjs', 'readme-status.mjs']) fs.writeFileSync(path.join(tmp, 'tools', 'compliance', name), 'this is not javascript (\n');
  const broken = metricsWorld(t);
  const r = runMetrics(broken, [named('T1')], { hook: path.join(tmp, 'hooks/task-close-check/task-close-check.mjs') });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(rawLines(r).filter((l) => l.startsWith('task-close-check: metrics rule failed: ')).length, 1, r.stderr);
  assert.ok(!rawLines(r).includes(METRICS_LAST), r.stderr);
});

test('metrics gate: stop_hook_active prints and exits 0; the next Stop refuses again', (t) => {
  const w = metricsWorld(t);
  const r = runMetrics(w, [named('T1')], { extra: { stop_hook_active: true } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), bothGaps(w));
  refusedWith(runMetrics(w), bothGaps(w));
});

test('metrics gate: a refusal beside another item\'s file error exits 2 and stderr holds no missing-file phrase', (t) => {
  const w = metricsWorld(t);
  w.item('002 - Beta', { rows: [mrow('T9', 'done')], sessions: ['sess-1'] });
  // The exit code of a refusal is discarded when stderr reads like a script that could not be opened.
  const preload = path.join(w.base, 'file-error.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const read = fs.readFileSync;',
    "fs.readFileSync = (p, ...rest) => {",
    "  if (String(p).includes('002 - Beta') && String(p).endsWith('STATUS.md')) throw Object.assign(new Error(\"ENOENT: No Such File or directory, open 'x' (Can't Open)\"), { code: 'EIO' });",
    '  return read(p, ...rest);',
    '};',
  ].join('\n'));
  const r = runMetrics(w, [named('T1')], { preload });
  assert.equal(r.status, 2, r.stderr);
  for (const line of bothGaps(w)) assert.ok(rawLines(r).includes(line), r.stderr);
  assert.match(r.stderr, /missing file or directory, open 'x' \(cannot open\)/);
  assert.doesNotMatch(r.stderr, /no such file|can't open/i);
});

// A printed line may be pasted into a POSIX shell or into PowerShell: a value from a board cell or a folder name that a
// shell would act on gets no command, and is named as data with those characters written as codes.
const BAD_ID = 'no task id the ledger accepts: fix the id in its Task cell first';
const emptyDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-metrics-shell-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const runShell = (line, cwd) => spawnSync(findBash(), ['-c', line], { cwd, encoding: 'utf8' });

test('metrics gate: an id the ledger refuses gets no command, and its printed line runs nothing', (t) => {
  const touch = '\\x24\\x28touch\\x24\\x7bIFS\\x7dPWNED\\x29';
  const cases = [
    ['fix$(touch${IFS}PWNED)it', `'fix${touch}it'`],
    ['a\\$(touch${IFS}PWNED)b', `'a\\${touch}b'`],
    ['say"$(touch${IFS}PWNED)"x', `'say"${touch}"x'`],
    ['X;>PWNED', "'X\\x3b\\x3ePWNED'"],
    ['a\u2019;b', "'a\\u2019\\x3bb'"],
    ['A\u001bB', "'A\\x1bB'"],
    ['Preparación', 'Preparación'],
  ];
  for (const [id, shown] of cases) {
    const w = metricsWorld(t, { rows: [mrow(id, 'done')] });
    const r = runMetrics(w, [named(id)]);
    refusedWith(r, [`task-close-check: metrics of ${shown} in ${ALPHA} missing: ${BAD_ID}`, METRICS_LAST]);
    const cwd = emptyDir(t);
    for (const line of rawLines(r)) runShell(line, cwd);
    assert.deepEqual(fs.readdirSync(cwd), [], id);
  }
});

test('metrics gate: a folder name a shell would act on gets no command, only its name as data', (t) => {
  const code = (name) => name.replace(/['\u2019$`;&|<>(){}%]/g, (c) => (c === '\u2019' ? '\\u2019' : `\\x${c.charCodeAt(0).toString(16)}`));
  const names = ['001 - De$(touch PWNED)mo', '001 - a;touch PWNED', '001 - b`touch PWNED`c', "001 - it's", '001 - it\u2019s', '001 - a&b', '001 - {a}', '001 - 100%'];
  for (const name of names) {
    const w = metricsWorld(t, { name, ledger: [taskEntry()] });
    const r = runMetrics(w);
    refusedWith(r, [`task-close-check: metrics of T1 in '${code(name)}' missing: no audit row ${UNMADE}: no command is printed, first fix the folder name in '${code(slashed(w.dir))}', which holds a character a shell reads`, METRICS_LAST]);
    const cwd = emptyDir(t);
    for (const line of rawLines(r)) runShell(line, cwd);
    assert.deepEqual(fs.readdirSync(cwd), [], name);
  }
});

test('metrics gate: an ordinary item path with spaces gets a single-quoted command that records the row', async (t) => {
  const w = metricsWorld(t, { name: '000 - Kaizen', ledger: [taskEntry()] });
  const line = `task-close-check: metrics of T1 in 000 - Kaizen missing: no audit row ${UNMADE}: run node '${METRICS_TOOL}' record '${slashed(w.dir)}' audit task='T1' round=1 auditor=validator reported=<n> unique=<n> confirmed=<n> refuted=<n> unproven=<n> backfilled=yes`;
  refusedWith(runMetrics(w), [line, METRICS_LAST]);
  const ran = runShell(line.slice(line.indexOf(': run ') + ': run '.length).replaceAll('<n>', '0'), emptyDir(t));
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(ledgerOf(w.dir).some((x) => x.kind === 'audit'));
  // A drive path and a network share path, both with spaces.
  const { metricsGaps } = await import('../../tools/compliance/compliance.mjs');
  const tool = 'C:/Users/A B/kaizen/tools/metrics/metrics.mjs';
  const share = '//wsl.localhost/Ubuntu/home/a/items/000 - Kaizen';
  const [gap] = metricsGaps(share, 'T1', { ledger: [], tool });
  assert.ok(gap.startsWith(`no estimate in minutes: run node '${tool}' record '${share}' task task='T1' 'type=<type>' `), gap);
});

test('metrics gate: a tool input nested thousands of levels deep leaves the report check standing', (t) => {
  const deep = `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","input":{"command":"ls","extra":${'['.repeat(5000)}${']'.repeat(5000)}}}]}}`;
  for (const gate of [null, 'off', 'enforce']) {
    const w = metricsWorld(t, { ledger: [taskEntry(), auditEntry()] });
    fs.rmSync(path.join(w.dir, 'audits'), { recursive: true });
    const r = runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done')), deep], { gate });
    refusedWith(r, [...gapLines(w, 'T1'), `${w.status}: no mcp__engram__mem_save call after the last STATUS.md edit`, STOP_LINE]);
  }
});

test('metrics gate: an edit that failed did not change the row to done', (t) => {
  const cells = (state) => `| ${state} | \`npm test\` |`;
  const answered = (w, isError) => [
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'edit-1', name: 'Edit', input: { file_path: w.status, old_string: cells('pending'), new_string: cells('done') } }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'x', is_error: isError }] } }),
    saved,
  ];
  const failed = metricsWorld(t);
  silent(runMetrics(failed, answered(failed, true)));
  assert.deepEqual(metricsLog(failed), [metricsRow('enforce', noEstimate(failed), 'T1', false), metricsRow('enforce', noAudit(failed), 'T1', false)]);
  const made = metricsWorld(t);
  refusedWith(runMetrics(made, answered(made, false)), bothGaps(made));
});

test('metrics gate: a repeated id is refused when one more of its rows turns done', (t) => {
  const rows = [mrow('T1', 'done'), mrow('T1', 'done', 'second note')];
  const both = [`-${mrow('T1', 'done')}`, `-${mrow('T1', 'pending', 'second note')}`, `+${mrow('T1', 'done')}`, `+${mrow('T1', 'done', 'second note')}`];
  const w = metricsWorld(t, { rows });
  refusedWith(runMetrics(w, [...patchedEdit(w, 'pending', 'done', both), saved]), bothGaps(w));
  const kept = metricsWorld(t, { rows });
  const same = runMetrics(kept, [...patchedEdit(kept, 'old note', 'first note', [`-${mrow('T1', 'done', 'old note')}`, `+${mrow('T1', 'done')}`]), saved]);
  assert.equal(same.status, 0, same.stderr);
  // The report check names a repeated id; the metrics rule refuses nothing.
  assert.deepEqual(rawLines(same), [`task-close-check: ${kept.status}: task T1 appears in 2 rows`]);
});

test('metrics gate: a start time on a day that does not exist is a bad value', (t) => {
  const w = metricsWorld(t);
  const unset = runMetrics(w, [named('T1')], { gate: null });
  for (const value of ['enforce:2026-02-29T12:00:00-05:00', 'enforce:2026-02-30T00:00:00Z', 'enforce:2026-04-31T00:00:00+01:00']) {
    const r = runMetrics(w, [named('T1')], { gate: value });
    assert.equal(r.status, unset.status, r.stderr);
    assert.deepEqual(rawLines(r), [`task-close-check: unknown KAIZEN_METRICS_GATE value "${value}", using the shipped settings`, ...rawLines(unset)], value);
  }
  const leap = metricsWorld(t);
  refusedWith(runMetrics(leap, [named('T1')], { gate: 'enforce:2028-02-29T00:00:00Z' }), bothGaps(leap));
});

test('metrics gate: a look-alike file name is not the board, the ledger or the tool', (t) => {
  for (const command of ['node other-metrics.mjs --task T1', 'grep T1 mySTATUS.md.bak > found.txt', 'grep T1 old-ledger.jsonl > found.txt', 'grep T1 STATUS.md.orig > found.txt', 'grep T1 board.STATUS.md > found.txt', 'node metrics.mjs2 T1']) {
    const w = metricsWorld(t);
    silent(runMetrics(w, [toolUse('Bash', { command })]));
  }
  for (const command of ['grep T1 items/x/STATUS.md > found.txt', 'findstr T1 items\\x\\metrics\\ledger.jsonl', 'node "tools/metrics/metrics.mjs" T1', 'grep T1 in STATUS.md. > found.txt']) {
    const w = metricsWorld(t);
    refusedWith(runMetrics(w, [toolUse('Bash', { command })]), bothGaps(w));
  }
});

test('metrics gate: a row that is pending, in progress, partial or dropped is not reported', (t) => {
  for (const state of ['pending', 'in progress', 'partial', 'dropped']) {
    const w = metricsWorld(t, { rows: [mrow('T1', state)] });
    silent(runMetrics(w));
    assert.deepEqual(metricsLog(w), [], state);
  }
});

// The baseline of the metrics rule: what an item had done before the rule started is not asked for rows.
const START = '2026-12-20T12:00:00Z';
const BEFORE = '2026-12-20T11:59:00.000Z';
const AFTER = '2026-12-20T12:01:00.000Z';
const at = (time, entry) => ({ ...entry, time });
const closedBefore = (id = 'T1') => at(BEFORE, ledgerRow('close', id));
const tddAt = (time, id = 'T1') => at(time, ledgerRow('tdd', id, { red: 'yes', green: 'yes', tests_added: 1 }));
const baselineIn = (dir) => path.join(dir, 'metrics', 'gate-baseline.json');
const baselineText = (w) => fs.readFileSync(baselineIn(w.dir), 'utf8');
const baselineOf = (w) => JSON.parse(baselineText(w));
const writeBoard = (w, ...rows) => fs.writeFileSync(w.status, board(...rows));
const stopAt = (w, calls = [named('T1')], options = {}) => runMetrics(w, calls, { gate: `enforce:${START}`, ...options });
// A Stop that writes a close row also prints the lines of the older checks.
const noMetrics = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /metrics of/);
};

test('gate baseline: a task done before the start is exempt', (t) => {
  // T2 was updated today, so this Stop writes its close row: the baseline reads the ledger as it was before that.
  const w = metricsWorld(t, { rows: [mrow('T1', 'done'), row('T2', 'done', today)], ledger: [closedBefore('T1'), closedBefore('T2')] });
  const calls = [named('T1'), named('T2')];
  const first = stopAt(w, calls);
  noMetrics(first);
  assert.deepEqual(baselineOf(w), { since: START, done: { T1: 1, T2: 1 }, open: {}, reopened: {} });
  noMetrics(stopAt(w, calls));
  assert.deepEqual(metricsLog(w), []);
});

test('gate baseline: a task done after the start is refused', (t) => {
  for (const ledger of [[tddAt(AFTER)], [tddAt(BEFORE), tddAt(AFTER)]]) {
    const w = metricsWorld(t, { ledger });
    refusedWith(stopAt(w), bothGaps(w));
    assert.deepEqual(baselineOf(w).done, { T1: 0 });
    refusedWith(stopAt(w), bothGaps(w));
  }
});

test('gate baseline: the same day, a task closed one minute before the start is exempt and one minute after is not', (t) => {
  const w = metricsWorld(t, { rows: [mrow('T1', 'done'), mrow('T2', 'done')], ledger: [closedBefore('T1'), at(AFTER, ledgerRow('close', 'T2'))] });
  refusedWith(stopAt(w, [named('T1'), named('T2')]), bothGaps(w, 'T2'));
  assert.deepEqual(baselineOf(w).done, { T1: 1, T2: 0 });
});

test('gate baseline: a new item with no baseline refuses its first task, finished by a shell edit and with no ledger row', (t) => {
  const w = metricsWorld(t);
  assert.ok(!fs.existsSync(baselineIn(w.dir)));
  refusedWith(stopAt(w, [toolUse('Bash', { command: "sed -i '/T1/s/pending/done/' STATUS.md" })]), bothGaps(w));
  assert.deepEqual(baselineOf(w), { since: START, done: { T1: 0 }, open: {}, reopened: {} });
});

test('gate baseline: an open task with an old close row is refused when it turns done', (t) => {
  const w = metricsWorld(t, { rows: [mrow('T1', 'pending')], ledger: [closedBefore()] });
  silent(stopAt(w));
  assert.deepEqual(baselineOf(w), { since: START, done: {}, open: { T1: 1 }, reopened: { T1: START } });
  writeBoard(w, mrow('T1', 'done'));
  refusedWith(stopAt(w), [...reopenedGaps(w), METRICS_LAST]);
});

test('gate baseline: a repeated id is refused when one more of its rows is done, not when an open row changes state or another is open', (t) => {
  const w = metricsWorld(t, { rows: [mrow('T1', 'done'), mrow('T1', 'pending', 'second')], ledger: [closedBefore()] });
  silent(stopAt(w));
  assert.deepEqual(baselineOf(w), { since: START, done: { T1: 1 }, open: { T1: 1 }, reopened: { T1: START } });
  const written = baselineText(w);
  writeBoard(w, mrow('T1', 'done'), mrow('T1', 'in progress', 'second'));
  silent(stopAt(w));
  assert.equal(baselineText(w), written);
  // One more row is done, but a third is still open.
  writeBoard(w, mrow('T1', 'done'), mrow('T1', 'done', 'second'), mrow('T1', 'blocked', 'third'));
  silent(stopAt(w));
  writeBoard(w, mrow('T1', 'done'), mrow('T1', 'done', 'second'));
  refusedWith(stopAt(w), [...reopenedGaps(w), METRICS_LAST]);
});

test('gate baseline: a reopened task lowers the count, gets its reopened time once and is refused when done again', (t) => {
  const w = metricsWorld(t, { rows: [mrow('T1', 'done'), mrow('T2', 'done')], ledger: [closedBefore('T1'), closedBefore('T2')] });
  const calls = [named('T1'), named('T2')];
  silent(stopAt(w, calls));
  const began = Date.now();
  // No row of T2 is left to say it is not done, so its count stays.
  writeBoard(w, mrow('T1', 'pending'));
  silent(stopAt(w, calls));
  const { done, open, reopened } = baselineOf(w);
  assert.deepEqual([done, open, Object.keys(reopened)], [{ T1: 0, T2: 1 }, { T1: 1 }, ['T1']]);
  assert.ok(Date.parse(reopened.T1) >= began, reopened.T1);
  writeBoard(w, mrow('T1', 'in progress'));
  silent(stopAt(w, calls));
  assert.deepEqual(baselineOf(w).reopened, reopened);
  writeBoard(w, mrow('T1', 'done'), mrow('T2', 'done'));
  refusedWith(stopAt(w, calls), [...reopenedGaps(w), METRICS_LAST]);
  // A done row that is dropped lowers the count too, and gets no reopened time.
  writeBoard(w, mrow('T1', 'done'), mrow('T2', 'dropped'));
  refusedWith(stopAt(w, calls), [...reopenedGaps(w), METRICS_LAST]);
  assert.deepEqual([baselineOf(w).done, baselineOf(w).reopened], [{ T1: 0, T2: 0 }, reopened]);
  writeBoard(w, mrow('T1', 'done'), mrow('T2', 'done'));
  refusedWith(stopAt(w, calls), [...reopenedGaps(w), ...bothGaps(w, 'T2')]);
});

test('gate baseline: an audit or correction row after the start puts an old task in scope, an owner-correction row does not', async (t) => {
  const cases = [[auditEntry(), (w) => [noEstimate(w), measureGap(w, 'the measure row is older than the last audit row'), METRICS_LAST]], [ledgerRow('correction', 'T1', { round: 2 }), (w) => [...bothGaps(w).slice(0, 2), emptyLesson(w, 'correction'), measureGap(w, 'the measure row is older than the last correction row'), METRICS_LAST]]];
  for (const [entry, gaps] of cases) {
    const w = metricsWorld(t, { ledger: [closedBefore()] });
    silent(stopAt(w));
    fs.appendFileSync(ledgerFile(w.dir), `${JSON.stringify(at(AFTER, entry))}\n`);
    refusedWith(stopAt(w), gaps(w));
  }
  // The rule itself, asked directly, one kind at a time.
  const { inScope } = await import('../../tools/metrics/baseline.mjs');
  const baseline = { since: START, done: { T1: 1 }, open: {}, reopened: {} };
  const asked = (ledger, state = baseline) => inScope('T1', { count: 1, baseline: state, ledger });
  // Recording what the owner corrected is no rework of its own: that row alone opens no old task.
  assert.equal(asked([{ kind: 'owner-correction', task: 'T1', time: AFTER }]), false);
  for (const kind of ['audit', 'correction']) {
    assert.equal(asked([{ kind, task: 'T1', time: AFTER }]), true, kind);
    assert.equal(asked([{ kind, task: 'T1', time: BEFORE }, { kind, task: 'T2', time: AFTER }]), false, kind);
    assert.equal(asked([{ kind, task: 'T1', time: AFTER }], { ...baseline, open: { T1: 1 } }), false, kind);
  }
  assert.equal(asked([{ kind: 'close', task: 'T1', time: AFTER }]), false);
});

test('gate baseline: a changed Detail or Updated cell does not put an old task in scope', (t) => {
  const w = metricsWorld(t, { ledger: [closedBefore()] });
  silent(stopAt(w));
  writeBoard(w, row('T1', 'done', today));
  const calls = [editOf(w, 'first note', 'delivered: aaaaaaa'), saved, named('T1')];
  noMetrics(stopAt(w, calls));
  noMetrics(stopAt(w, calls));
  assert.deepEqual(metricsLog(w), []);
});

test('gate baseline: a baseline that cannot be read is named, and the task is judged for the rows it lacks', async (t) => {
  const line = (why) => `task-close-check: metrics of ${ALPHA}: baseline ignored: baseline unreadable: ${why}`;
  const shaped = (fields) => JSON.stringify({ since: START, done: {}, open: {}, reopened: {}, ...fields });
  const cases = [['{ "since": ', 'not JSON'], ['null', 'wrong shape'], [shaped({ since: 'yesterday' }), 'wrong shape'], [shaped({ done: { T1: '1' } }), 'wrong shape'], [shaped({ open: [] }), 'wrong shape'], [shaped({ reopened: { T1: 1 } }), 'wrong shape']];
  for (const [text, why] of cases) {
    const w = metricsWorld(t);
    fs.writeFileSync(baselineIn(w.dir), text);
    refusedWith(stopAt(w), [line(why), ...bothGaps(w)]);
    assert.equal(baselineText(w), text);
  }
  const folder = metricsWorld(t);
  fs.mkdirSync(baselineIn(folder.dir));
  refusedWith(stopAt(folder), [line('EISDIR'), ...bothGaps(folder)]);
  // A byte order mark is what Windows PowerShell writes.
  const marked = metricsWorld(t);
  const { writeBaseline } = await import('../../tools/metrics/baseline.mjs');
  writeBaseline(marked.dir, JSON.parse(shaped({ done: { T1: 1 } })));
  fs.writeFileSync(baselineIn(marked.dir), `\uFEFF${baselineText(marked)}`);
  silent(stopAt(marked));
});

test('gate baseline: enforce:<ISO> sets the mode and the start', (t) => {
  const ledger = [closedBefore()];
  const exempt = metricsWorld(t, { ledger });
  silent(stopAt(exempt));
  assert.equal(baselineOf(exempt).since, START);
  // Once written, the start of an item is the one in its file.
  silent(stopAt(exempt, [named('T1')], { gate: 'enforce:2026-12-20T11:00:00Z' }));
  assert.equal(baselineOf(exempt).since, START);
  const earlier = metricsWorld(t, { ledger });
  refusedWith(stopAt(earlier, [named('T1')], { gate: 'enforce:2026-12-20T06:00:00-05:00' }), bothGaps(earlier));
  assert.equal(baselineOf(earlier).since, '2026-12-20T06:00:00-05:00');
  const logged = metricsWorld(t, { ledger });
  silent(stopAt(logged, [named('T1')], { gate: 'log:2026-12-20T11:00:00Z' }));
  assert.deepEqual(metricsLog(logged), [metricsRow('log', noEstimate(logged)), metricsRow('log', noAudit(logged))]);
});

test('gate baseline: metrics baseline writes every item, keeps an existing file and refuses a link', async (t) => {
  const w = closeWorld(t);
  const alpha = w.item(ALPHA, { rows: [mrow('T1', 'done'), mrow('T2', 'pending'), mrow('T3', 'dropped')], sessions: ['sess-1'] });
  fs.appendFileSync(ledgerFile(alpha), `${JSON.stringify(ledgerRow('close', 'T2'))}\n`);
  const old = w.item('002 - Old', { rows: [mrow('T1', 'done'), mrow('T1', 'done', 'second')], parent: path.join(w.root, 'items-resolved') });
  const kept = w.item('003 - Kept', { rows: [mrow('T1', 'done')] });
  const { writeBaseline } = await import('../../tools/metrics/baseline.mjs');
  writeBaseline(kept, { since: '2026-12-01T00:00:00Z', done: {}, open: {}, reopened: {} });
  const own = fs.readFileSync(baselineIn(kept), 'utf8');
  // Neither has a board.
  fs.mkdirSync(path.join(w.root, '004 - Empty'));
  fs.writeFileSync(path.join(w.item('007 - Notes'), 'STATUS.md'), '# Notes\n');
  const outside = path.join(w.base, 'outside');
  fs.mkdirSync(outside);
  const linked = w.item('005 - Linked', { rows: [mrow('T1', 'done')] });
  fs.symlinkSync(outside, path.join(linked, 'metrics'), 'junction');
  const split = w.item('006 - Split', { rows: [mrow('T1', 'done'), '', mrow('T2', 'done')] });
  const command = (...args) => spawnSync(process.execPath, [METRICS_TOOL, 'baseline', ...args], { encoding: 'utf8', env: { ...process.env, KAIZEN_ROLE: '' } });

  for (const args of [[w.root], [w.root, '--since'], [w.root, '--since', '2026-12-20'], [w.root, '--since', '2026-02-30T00:00:00Z'], [w.root, '--since', START, '--force'], [path.join(w.base, 'nowhere'), '--since', START]]) {
    const r = command(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
    assert.ok(!fs.existsSync(baselineIn(alpha)), args.join(' '));
  }
  const first = command(w.root, '--since', START);
  assert.equal(first.status, 1, first.stderr);
  assert.equal(first.stdout, 'BASELINES 3 of 5\n');
  assert.deepEqual(rawLines(first).sort(), ['baseline: 005 - Linked not written: metrics/gate-baseline.json is a link', 'baseline: 006 - Split not written: task rows outside the main table, fix the board first']);
  assert.deepEqual(JSON.parse(fs.readFileSync(baselineIn(alpha), 'utf8')), { since: START, done: { T1: 1 }, open: { T2: 1 }, reopened: { T2: START } });
  assert.deepEqual(JSON.parse(fs.readFileSync(baselineIn(old), 'utf8')), { since: START, done: { T1: 2 }, open: {}, reopened: {} });
  assert.equal(fs.readFileSync(baselineIn(kept), 'utf8'), own);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.ok(!fs.existsSync(baselineIn(split)));
  assert.deepEqual(fs.readdirSync(path.join(alpha, 'metrics')).sort(), ['gate-baseline.json', 'ledger.jsonl']);

  for (const dir of [linked, split]) fs.rmSync(dir, { recursive: true, force: true });
  const written = fs.readFileSync(baselineIn(alpha), 'utf8');
  const again = command(w.root, '--since', AFTER);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout + again.stderr, 'BASELINES 3 of 3\n');
  assert.equal(fs.readFileSync(baselineIn(alpha), 'utf8'), written);
});

test('gate baseline: a worker pane writes none', (t) => {
  const w = metricsWorld(t, { ledger: [closedBefore()] });
  for (const options of [{ env: { KAIZEN_ROLE: 'worker' } }, { gate: 'off' }]) {
    silent(stopAt(w, [named('T1')], options));
    assert.ok(!fs.existsSync(baselineIn(w.dir)), JSON.stringify(options));
  }
});

test('gate baseline: a blank line inside the table lowers no count and sets no time', (t) => {
  const w = metricsWorld(t, { rows: [mrow('T1', 'done'), mrow('T2', 'done')], ledger: [closedBefore('T1'), closedBefore('T2')] });
  const calls = [named('T1'), named('T2')];
  // A broken table is no ground for a first baseline either.
  writeBoard(w, mrow('T1', 'done'), '', mrow('T2', 'done'));
  silent(stopAt(w, calls));
  assert.ok(!fs.existsSync(baselineIn(w.dir)));
  writeBoard(w, mrow('T1', 'done'), mrow('T2', 'done'));
  silent(stopAt(w, calls));
  const written = baselineText(w);
  writeBoard(w, mrow('T2', 'pending'), '', mrow('T1', 'done'));
  silent(stopAt(w, calls));
  assert.equal(baselineText(w), written);
  writeBoard(w, mrow('T1', 'done'), mrow('T2', 'done'));
  silent(stopAt(w, calls));
  assert.equal(baselineText(w), written);
});

test('gate dropped row: a second row of an id that ends dropped asks nothing of its finished first delivery', (t) => {
  // The first delivery done before the start, then done after it with its rows.
  for (const ledger of [[closedBefore()], [taskEntry(), auditEntry()]]) {
    const w = metricsWorld(t, { ledger });
    silent(stopAt(w));
    writeBoard(w, mrow('T1', 'done'), mrow('T1', 'pending', 'second'));
    silent(stopAt(w));
    writeBoard(w, mrow('T1', 'done'), mrow('T1', 'dropped', 'second'));
    silent(stopAt(w));
    assert.deepEqual(metricsLog(w), []);
  }
});

test('metrics gate: a file error that names an unsafe path prints the path as data', (t) => {
  const code = (text) => text.replace(/['$()]/g, (c) => `\\x${c.charCodeAt(0).toString(16)}`);
  for (const [name, unsafe] of [["001 - it's $(touch PWNED)'x", true], ['001 - Plain name', false]]) {
    const w = metricsWorld(t, { name });
    const preload = path.join(w.base, 'denied.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      'const read = fs.readFileSync;',
      'fs.readFileSync = (p, ...rest) => {',
      "  if (String(p).endsWith('ledger.jsonl')) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' });",
      '  return read(p, ...rest);',
      '};',
    ].join('\n'));
    const r = runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done')), saved], { preload });
    assert.equal(r.status, 0, r.stderr);
    const file = ledgerFile(w.dir);
    const unchecked = rawLines(r).filter((l) => l.includes(' not checked: '));
    assert.deepEqual(unchecked, [`task-close-check: metrics of ${unsafe ? `'${code(name)}'` : name} not checked: ledger unreadable: EACCES: permission denied, open '${unsafe ? code(file) : file}'`], name);
    const cwd = emptyDir(t);
    for (const l of unchecked) runShell(l, cwd);
    assert.deepEqual(fs.readdirSync(cwd), [], name);
  }
});

// The agent whose work the gate checks can edit any file of the item and run the baseline command: no rule rests on the
// baseline file being as it was left.
const baselineRows = (w) => ledgerOf(w.dir).filter((x) => x.kind === 'baseline');
const ignoredLine = (why) => `task-close-check: metrics of ${ALPHA}: baseline ignored: ${why}`;
const logRow = (detail, mode = 'enforce') => metricsRow(mode, detail, '-', false);

test('gate baseline: a board row named like a property of every object breaks nothing at the second Stop', (t) => {
  const w = metricsWorld(t, { rows: [mrow('T1', 'done'), mrow('toString', 'pending'), mrow('constructor', 'pending'), mrow('valueOf', 'pending')] });
  refusedWith(stopAt(w), bothGaps(w));
  refusedWith(stopAt(w), bothGaps(w));
});

test('gate baseline: a blank line in a table without outer pipes lowers no exemption', (t) => {
  const w = metricsWorld(t, { ledger: [closedBefore()] });
  const set = (...rows) => fs.writeFileSync(w.status, ['# Board', '', 'Task | State | Updated', '--- | --- | ---', ...rows, ''].join('\n'));
  set('T1 | done | 2000-01-01');
  silent(stopAt(w));
  const written = baselineText(w);
  set('T1 | pending | 2000-01-01', '', 'T1 | done | 2000-01-01');
  silent(stopAt(w));
  assert.equal(baselineText(w), written);
  set('T1 | done | 2000-01-01');
  silent(stopAt(w));
});

test('gate baseline: the ledger lock is held from the read of the board to the write of the file', (t) => {
  const w = metricsWorld(t, { ledger: [closedBefore()] });
  const seen = path.join(w.base, 'locked.json');
  const preload = path.join(w.base, 'watch.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    `const lock = ${JSON.stringify(path.join(w.dir, 'metrics', 'ledger.lock'))};`,
    'const read = fs.readFileSync;',
    'const rename = fs.renameSync;',
    'let atRead = false;',
    "fs.readFileSync = (p, ...rest) => { if (path.basename(String(p)) === 'STATUS.md') atRead = fs.existsSync(lock); return read(p, ...rest); };",
    `fs.renameSync = (from, to) => { if (String(to).endsWith('gate-baseline.json')) fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ read: atRead, rename: fs.existsSync(lock) })); return rename(from, to); };`,
  ].join('\n'));
  silent(stopAt(w, [named('T1')], { preload }));
  assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { read: true, rename: true });
});

test('gate baseline: each write is also one ledger row with the start and the counts', (t) => {
  const w = metricsWorld(t, { rows: [mrow('T1', 'pending')] });
  silent(stopAt(w));
  silent(stopAt(w));
  assert.equal(baselineRows(w).length, 1);
  const held = ({ kind, time, ...values }) => values;
  assert.deepEqual(held(baselineRows(w)[0]), baselineOf(w));
  writeBoard(w, mrow('T1', 'done'));
  refusedWith(stopAt(w), bothGaps(w));
  assert.equal(baselineRows(w).length, 2);
  assert.deepEqual(held(baselineRows(w)[1]), baselineOf(w));
  assert.deepEqual(baselineRows(w)[1].done, { T1: 0 });
});

test('gate baseline: a file edited, removed or never recorded is ignored for the Stop, and the difference is logged', (t) => {
  const edits = [
    [(w) => fs.writeFileSync(baselineIn(w.dir), baselineText(w).replace('"done":{"T1":0}', '"done":{"T1":1}')), 'the file differs from its ledger row'],
    [(w) => fs.writeFileSync(baselineIn(w.dir), baselineText(w).replace(START, '2099-01-01T00:00:00Z')), 'the file differs from its ledger row'],
    [(w) => fs.rmSync(baselineIn(w.dir)), 'the file is missing'],
  ];
  for (const [edit, why] of edits) {
    const w = metricsWorld(t);
    refusedWith(stopAt(w), bothGaps(w));
    edit(w);
    const left = fs.existsSync(baselineIn(w.dir)) ? baselineText(w) : null;
    refusedWith(stopAt(w), [ignoredLine(why), ...bothGaps(w)]);
    assert.equal(fs.existsSync(baselineIn(w.dir)) ? baselineText(w) : null, left, why);
    assert.equal(baselineRows(w).length, 1, why);
    assert.deepEqual(metricsLog(w).filter((x) => x.task === '-'), [logRow(ignoredLine(why))], why);
  }
  // A file written by hand for an item that has no baseline row.
  const forged = metricsWorld(t);
  fs.writeFileSync(baselineIn(forged.dir), JSON.stringify({ since: START, done: { T1: 1 }, open: {}, reopened: {} }));
  refusedWith(stopAt(forged), [ignoredLine('no ledger row records the file'), ...bothGaps(forged)]);
  // With the file gone, the recorded start holds, not the start of this Stop.
  const moved = metricsWorld(t, { rows: [mrow('T1', 'pending')] });
  silent(stopAt(moved));
  fs.rmSync(baselineIn(moved.dir));
  fs.appendFileSync(ledgerFile(moved.dir), `${JSON.stringify(at(AFTER, ledgerRow('close', 'T1')))}\n`);
  writeBoard(moved, mrow('T1', 'done'));
  refusedWith(stopAt(moved, [named('T1')], { gate: 'enforce:2026-12-22T00:00:00Z' }), [ignoredLine('the file is missing'), ...bothGaps(moved)]);
  // The recorded values move on in the ledger; the file is not made again.
  assert.deepEqual(baselineRows(moved).map((x) => [x.since, x.done]), [[START, {}], [START, { T1: 0 }]]);
  assert.ok(!fs.existsSync(baselineIn(moved.dir)));
});

test('gate baseline: with no baseline only a close row written before the start proves a task done before it', (t) => {
  const estimate = at(BEFORE, taskEntry());
  for (const [ledger, gaps] of [[[tddAt(BEFORE)], bothGaps], [[estimate], (w) => [noAudit(w), METRICS_LAST]], [[closedBefore(), tddAt(AFTER)], bothGaps]]) {
    const w = metricsWorld(t, { ledger });
    refusedWith(stopAt(w), gaps(w));
    assert.deepEqual(baselineOf(w).done, { T1: 0 }, JSON.stringify(ledger));
  }
});

test('gate baseline: a damaged or linked baseline also leaves one row in the compliance log', (t) => {
  const damaged = metricsWorld(t);
  fs.writeFileSync(baselineIn(damaged.dir), '{');
  const named = ignoredLine('baseline unreadable: not JSON');
  for (let stop = 0; stop < 2; stop++) refusedWith(stopAt(damaged), [named, ...bothGaps(damaged)]);
  assert.deepEqual(metricsLog(damaged), [logRow(named), metricsRow('enforce', noEstimate(damaged)), metricsRow('enforce', noAudit(damaged))]);
  const linked = metricsWorld(t, { rows: [mrow('T1', 'done')] });
  const away = path.join(linked.base, 'away');
  fs.renameSync(path.join(linked.dir, 'metrics'), away);
  fs.symlinkSync(away, path.join(linked.dir, 'metrics'), 'junction');
  const unsaved = unsavedLine('metrics/gate-baseline.json is a link');
  refusedWith(stopAt(linked), [unsaved, ...bothGaps(linked)]);
  assert.deepEqual(metricsLog(linked), [logRow(unsaved), metricsRow('enforce', noEstimate(linked)), metricsRow('enforce', noAudit(linked))]);
  assert.deepEqual(fs.readdirSync(away), ['ledger.jsonl']);
});

test('gate baseline: a task done after the start and closed gets a reopened time when it opens again', (t) => {
  const w = metricsWorld(t, { ledger: [at(AFTER, ledgerRow('close', 'T1')), taskEntry(), auditEntry()] });
  silent(stopAt(w));
  assert.deepEqual([baselineOf(w).done, baselineOf(w).reopened], [{ T1: 0 }, {}]);
  writeBoard(w, mrow('T1', 'pending'));
  silent(stopAt(w));
  assert.deepEqual(Object.keys(baselineOf(w).reopened), ['T1']);
});

test('gate baseline: on a split table an open row still keeps its finished sibling out of scope', (t) => {
  const w = metricsWorld(t, { ledger: [closedBefore()] });
  silent(stopAt(w));
  const written = baselineText(w);
  writeBoard(w, mrow('T1', 'done'), mrow('T1', 'done', 'second'), mrow('T1', 'pending', 'third'), '', mrow('T2', 'done'));
  silent(stopAt(w));
  assert.equal(baselineText(w), written);
});

test('gate baseline: a row written exactly at the start is neither before nor after it', async (t) => {
  const w = metricsWorld(t, { ledger: [at(START, ledgerRow('close', 'T1'))] });
  refusedWith(stopAt(w), bothGaps(w));
  const { inScope } = await import('../../tools/metrics/baseline.mjs');
  const baseline = { since: START, done: { T1: 1 }, open: {}, reopened: {} };
  assert.equal(inScope('T1', { count: 1, baseline, ledger: [{ kind: 'audit', task: 'T1', time: START }] }), false);
});

test('metrics gate: the close rows line and the cannot read line print an unsafe name or path as data', (t) => {
  const code = (text) => text.replace(/['$()]/g, (c) => `\\x${c.charCodeAt(0).toString(16)}`);
  const name = "001 - it's $(touch PWNED)'x";
  const quiet = (r, part) => {
    const printed = rawLines(r).filter((l) => l.includes(part));
    const cwd = emptyDir(t);
    for (const l of printed) runShell(l, cwd);
    assert.deepEqual(fs.readdirSync(cwd), [], r.stderr);
    return printed;
  };
  const w = metricsWorld(t, { name });
  const preload = path.join(w.base, 'denied.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const read = fs.readFileSync;',
    'fs.readFileSync = (p, ...rest) => {',
    "  if (String(p).endsWith('STATUS.md')) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' });",
    '  return read(p, ...rest);',
    '};',
  ].join('\n'));
  const r = runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done')), saved], { preload });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(quiet(r, 'close rows of'), [`task-close-check: close rows of '${code(name)}': EACCES: permission denied, open '${code(w.status)}'`]);
  assert.deepEqual(quiet(r, 'cannot read'), [`task-close-check: cannot read '${code(w.status)}', skipped`]);
});

test('gate baseline: an old task reopened and finished again is refused whatever was done to the baseline file', (t) => {
  const spoils = [
    [(w) => fs.writeFileSync(baselineIn(w.dir), baselineText(w).replace(/"done":\{[^}]*\}/, '"done":{"T1":9}')), 'the file differs from its ledger row'],
    [(w) => fs.writeFileSync(baselineIn(w.dir), '{'), 'baseline unreadable: not JSON'],
    [(w) => fs.rmSync(baselineIn(w.dir)), 'the file is missing'],
  ];
  for (const [spoil, why] of spoils) {
    for (const before of [true, false]) {
      const w = metricsWorld(t, { ledger: [closedBefore()] });
      silent(stopAt(w));
      if (before) spoil(w);
      writeBoard(w, mrow('T1', 'pending'));
      const reopened = stopAt(w);
      assert.equal(reopened.status, 0, reopened.stderr);
      assert.deepEqual(rawLines(reopened), before ? [ignoredLine(why)] : []);
      if (!before) spoil(w);
      writeBoard(w, mrow('T1', 'done'));
      refusedWith(stopAt(w), [ignoredLine(why), ...reopenedGaps(w), METRICS_LAST]);
    }
  }
});

test('gate baseline: a damaged baseline row is printed and logged, and the item is judged by the last good one', (t) => {
  const w = metricsWorld(t);
  refusedWith(stopAt(w), bothGaps(w));
  fs.appendFileSync(ledgerFile(w.dir), `${JSON.stringify({ kind: 'baseline', time: AFTER, since: START, done: { T1: 1.5 }, open: {}, reopened: {} })}\n`);
  const line = `task-close-check: metrics of ${ALPHA}: baseline row damaged at ledger line 5`;
  refusedWith(stopAt(w), [line, ...bothGaps(w)]);
  refusedWith(stopAt(w), [line, ...bothGaps(w)]);
  assert.deepEqual(metricsLog(w).filter((x) => x.task === '-'), [logRow(line)]);
});

const unsavedLine = (why) => `task-close-check: metrics of ${ALPHA}: baseline not saved: ${why}`;
// What a Stop that cannot save says and logs: the reason, then the gaps as without a baseline to write.
function judgedUnsaved(w, why, mode, calls) {
  const r = stopAt(w, calls, { gate: `${mode}:${START}` });
  if (mode === 'enforce') refusedWith(r, [unsavedLine(why), ...bothGaps(w)]);
  else {
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(rawLines(r), [unsavedLine(why)]);
  }
  assert.deepEqual(metricsLog(w), [logRow(unsavedLine(why), mode), metricsRow(mode, noEstimate(w)), metricsRow(mode, noAudit(w))]);
}

test('gate baseline: a read-only baseline file does not switch the check off', (t) => {
  for (const mode of ['enforce', 'log']) {
    const w = metricsWorld(t, { rows: [mrow('T1', 'pending')] });
    silent(stopAt(w, [named('T1')], { gate: `${mode}:${START}` }));
    const file = baselineIn(w.dir);
    const written = baselineText(w);
    writeBoard(w, mrow('T1', 'done'));
    // A read-only file refuses the rename on Windows; elsewhere the rename is made to fail the same way.
    const preload = path.join(w.base, 'read-only.mjs');
    fs.writeFileSync(preload, process.platform === 'win32' ? '' : [
      "import fs from 'node:fs';",
      'const rename = fs.renameSync;',
      "fs.renameSync = (from, to) => { if (String(to).endsWith('gate-baseline.json')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); return rename(from, to); };",
    ].join('\n'));
    fs.chmodSync(file, 0o444);
    t.after(() => { try { fs.chmodSync(file, 0o666); } catch { /* already removed */ } });
    const r = runMetrics(w, [named('T1')], { gate: `${mode}:${START}`, preload });
    const unsaved = unsavedLine('EPERM');
    if (mode === 'enforce') refusedWith(r, [unsaved, ...bothGaps(w)]);
    else {
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(rawLines(r), [unsaved]);
    }
    assert.deepEqual(metricsLog(w), [logRow(unsaved, mode), metricsRow(mode, noEstimate(w)), metricsRow(mode, noAudit(w))]);
    assert.equal(baselineText(w), written);
  }
});

test('gate baseline: a folder where the ledger lock should be does not switch the check off', (t) => {
  const busy = 'ledger is busy, try again';
  for (const mode of ['enforce', 'log']) {
    // Recorded before the folder was there, then never recorded at all.
    const recorded = metricsWorld(t, { rows: [mrow('T1', 'pending')] });
    silent(stopAt(recorded, [named('T1')], { gate: `${mode}:${START}` }));
    writeBoard(recorded, mrow('T1', 'done'));
    fs.mkdirSync(path.join(recorded.dir, 'metrics', 'ledger.lock'));
    judgedUnsaved(recorded, busy, mode);
    const fresh = metricsWorld(t);
    fs.mkdirSync(path.join(fresh.dir, 'metrics', 'ledger.lock'));
    judgedUnsaved(fresh, busy, mode);
    assert.ok(!fs.existsSync(baselineIn(fresh.dir)));
  }
  // What a close row proves stays exempt when nothing can be written, and a healthy item says nothing of saving.
  const exempt = metricsWorld(t, { ledger: [closedBefore()] });
  fs.mkdirSync(path.join(exempt.dir, 'metrics', 'ledger.lock'));
  const r = stopAt(exempt);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), [unsavedLine(busy)]);
  const healthy = metricsWorld(t);
  refusedWith(stopAt(healthy), bothGaps(healthy));
});

test('gate baseline: a baseline row cut short is named as damaged', (t) => {
  const w = metricsWorld(t, { ledger: [closedBefore()] });
  silent(stopAt(w));
  const older = baselineText(w);
  writeBoard(w, mrow('T1', 'pending'));
  silent(stopAt(w));
  // The last row is cut short and the older file put back, which then matches the row before it.
  const rows = fs.readFileSync(ledgerFile(w.dir), 'utf8').trimEnd().split('\n');
  fs.writeFileSync(ledgerFile(w.dir), [...rows.slice(0, -1), rows.at(-1).slice(0, 60), ''].join('\n'));
  fs.writeFileSync(baselineIn(w.dir), older);
  writeBoard(w, mrow('T1', 'done'));
  const line = `task-close-check: metrics of ${ALPHA}: baseline row damaged at ledger line ${rows.length}`;
  const r = stopAt(w);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), [line]);
  assert.deepEqual(metricsLog(w), [logRow(line)]);
});

test('gate baseline: with no baseline row, a file that cannot be read does not switch the check off', (t) => {
  const shapes = [
    [(w) => fs.writeFileSync(baselineIn(w.dir), '{'), 'not JSON'],
    [(w) => fs.writeFileSync(baselineIn(w.dir), '{}'), 'wrong shape'],
    [(w) => fs.mkdirSync(baselineIn(w.dir)), 'EISDIR'],
    // A junction needs no privilege on Windows; elsewhere it is an ordinary link.
    [(w) => fs.symlinkSync(w.base, baselineIn(w.dir), 'junction'), 'is a link'],
  ];
  for (const [spoil, why] of shapes) {
    const line = ignoredLine(`baseline unreadable: ${why}`);
    for (const mode of ['enforce', 'log']) {
      const w = metricsWorld(t);
      spoil(w);
      const r = stopAt(w, [named('T1')], { gate: `${mode}:${START}` });
      if (mode === 'enforce') refusedWith(r, [line, ...bothGaps(w)]);
      else {
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(rawLines(r), [line], why);
      }
      assert.deepEqual(metricsLog(w), [logRow(line, mode), metricsRow(mode, noEstimate(w)), metricsRow(mode, noAudit(w))], why);
      assert.equal(baselineRows(w).length, 0, why);
    }
    // The file is never by itself the reason: a task a close row proves done before the start is not refused.
    const proven = metricsWorld(t, { ledger: [closedBefore()] });
    spoil(proven);
    const r = stopAt(proven);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(rawLines(r), [line], why);
  }
});

const noLesson = (w, id = 'T1') => gapOf(w, id, 'no lesson row', `lesson task='${id}' 'note=<none, kaizen:FILE, project:FILE or dropped:REASON>'`);

test('lesson gate: a task with everything but the lesson is refused with that one gap, and the printed command clears it', (t) => {
  const w = metricsWorld(t, { lessons: false, ledger: [taskEntry(), auditEntry('T1', 'codex'), codexEntry(), ledgerRow('close', 'T1')] });
  refusedWith(runMetrics(w), [noLesson(w), METRICS_LAST]);
  assert.deepEqual(metricsLog(w), [metricsRow('enforce', noLesson(w))]);
  const command = noLesson(w).split(': run ')[1].replace(/<none[^>]*>/, 'none');
  const ran = runShell(command, emptyDir(t));
  assert.equal(ran.status, 0, ran.stderr);
  silent(runMetrics(w));
});

test('lesson gate: none passes on a task with no signal', async (t) => {
  const w = metricsWorld(t, { lessons: false, ledger: [taskEntry(), auditEntry()] });
  const { record } = await import('../../tools/metrics/ledger.mjs');
  record(w.dir, 'lesson', { task: 'T1', note: 'none' });
  silent(runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done')), saved, named('T1')]));
  assert.deepEqual(metricsLog(w), []);
});

// A task with a signal keeps what it taught: `none` is no answer for it.
const emptyLesson = (w, signals, id = 'T1') => gapOf(w, id, `the lesson is none but the task has a signal (${signals})`, `lesson task='${id}' 'note=<kaizen:FILE, project:FILE or dropped:REASON>'`);
const findingEntry = (verdict = 'CONFIRMED') => ledgerRow('finding', 'T1', { round: 1, id: 'U1', sources: 'validator:F2', verdict });
// Every row is there and the seeded lesson is `none`, so only a signal can leave a gap.
const signalWorld = (t, ...rows) => metricsWorld(t, { ledger: [taskEntry(), auditEntry(), ...rows] });
const refusedForNone = (w, signals) => {
  refusedWith(runMetrics(w), [emptyLesson(w, signals), METRICS_LAST]);
  assert.deepEqual(metricsLog(w), [metricsRow('enforce', emptyLesson(w, signals))]);
};

test('signal gate: none is refused with a CONFIRMED finding row', (t) => {
  refusedForNone(signalWorld(t, findingEntry()), 'finding');
});

test('signal gate: none is refused with an audit row of confirmed 1', (t) => {
  refusedForNone(signalWorld(t, { ...auditEntry(), reported: 1, unique: 1, confirmed: 1 }), 'finding');
});

test('signal gate: none is refused with a correction row', (t) => {
  refusedForNone(signalWorld(t, ledgerRow('correction', 'T1', { round: 2 })), 'correction');
});

test('signal gate: none is refused with an owner-correction row', async (t) => {
  const w = signalWorld(t);
  const { record } = await import('../../tools/metrics/ledger.mjs');
  record(w.dir, 'owner-correction', { task: 'T1', note: 'the export must keep the old header' });
  refusedForNone(w, 'owner-correction');
});

test('signal gate: a dropped lesson with its reason passes with a signal, recorded by the printed command', async (t) => {
  const w = signalWorld(t, findingEntry(), ledgerRow('correction', 'T1', { round: 2 }));
  refusedWith(runMetrics(w), [emptyLesson(w, 'finding, correction'), METRICS_LAST]);
  const command = emptyLesson(w, 'finding, correction').split(': run ')[1].replace(/<kaizen[^>]*>/, 'dropped:a one-off slip');
  const ran = runShell(command, emptyDir(t));
  assert.equal(ran.status, 0, ran.stderr);
  silent(runMetrics(w));
  // The latest lesson is the one that counts.
  const { record } = await import('../../tools/metrics/ledger.mjs');
  record(w.dir, 'lesson', { task: 'T1', note: 'none' });
  refusedWith(runMetrics(w), [emptyLesson(w, 'finding, correction'), METRICS_LAST]);
});

test('signal gate: a REFUTED finding is no signal', (t) => {
  const w = signalWorld(t, findingEntry('REFUTED'));
  silent(runMetrics(w));
  assert.deepEqual(metricsLog(w), []);
  // The same finding, judged again and confirmed, is one.
  appendLedger(w, findingEntry());
  refusedWith(runMetrics(w), [emptyLesson(w, 'finding'), METRICS_LAST]);
});

test('metrics gate: the printed estimate command, filled in, clears the gap, with no task row and after a row without minutes', (t) => {
  for (const first of [[], [ledgerRow('task', 'T1', { type: 'tool' })]]) {
    const w = metricsWorld(t, { ledger: [...first, auditEntry()] });
    const r = runMetrics(w);
    refusedWith(r, [noEstimate(w), METRICS_LAST]);
    const command = rawLines(r)[0].split(': run ')[1].replace('<type>', 'product feature').replace('<minutes>', '0');
    const ran = runShell(command, emptyDir(t));
    assert.equal(ran.status, 0, ran.stderr);
    silent(runMetrics(w));
  }
});

// The measure row: every other row of the task is there, dated after the start of the rule, so only the measure can be wrong.
const measureGap = (w, what, id = 'T1') => `task-close-check: metrics of ${id} in ${ALPHA} missing: ${what}: run node '${METRICS_TOOL}' measure '${slashed(w.dir)}' --task '${id}'`;
const noMeasure = (w, id = 'T1') => measureGap(w, 'no measure row', id);
// The fixture rows are stamped now, so the times of these tests count from there.
const later = (minutes) => new Date(Date.parse(stamp) + minutes * 60000).toISOString();
const fullRows = () => [taskEntry(), auditEntry(), at(AFTER, ledgerRow('lesson', 'T1', { note: 'dropped:a one-off slip' }))];
const measureWorld = (t, rows = [], options = {}) => metricsWorld(t, { lessons: false, measures: false, ledger: [...fullRows(), ...rows], ...options });
// The marker of the measure the hook would take for the stale row of a task.
function markerOf(w, id = 'T1') {
  const doneRows = doneCounts(fs.readFileSync(w.status, 'utf8'))[id];
  return markerFile(w.home, w.dir, id, staleMeasure(id, { ledger: readLedger(w.dir).rows, doneRows }));
}
// A measure of the stale row started more than 5 minutes ago. The hook takes no second one, so it refuses the gap with its
// command, as it did before it measured by itself.
function spentMeasure(w) {
  const marker = markerOf(w);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, `${JSON.stringify({ started: minutesAgo(6) })}\n`);
}

// Runs a printed line with a fixture Claude home that holds no transcript.
function runWithNoTranscript(t, line) {
  const home = emptyDir(t);
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  return spawnSync(findBash(), ['-c', line], { cwd: emptyDir(t), encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
}

test('measure gate: a task with every row but the measure is refused with the command that measures it', (t) => {
  const w = measureWorld(t, [ledgerRow('close', 'T1')]);
  // A Codex report with no codex row would make the measure command ask for that row.
  fs.rmSync(path.join(w.dir, 'audits', 'T1-codex.md'));
  spentMeasure(w);
  refusedWith(runMetrics(w, [named('T1')], { gate: `enforce:${START}` }), [noMeasure(w), METRICS_LAST]);
  assert.deepEqual(metricsLog(w), [metricsRow('enforce', noMeasure(w))]);
  // The printed line clears the gap. Its home is a fixture with no transcript, so the row holds that as its reason.
  const ran = runWithNoTranscript(t, noMeasure(w).split(': run ')[1]);
  assert.equal(ran.status, 0, ran.stderr);
  silent(runMetrics(w));
});

test('late rows: with a Codex report and no codex row the printed measure command asks for that row, or for a reason', (t) => {
  const w = measureWorld(t, [ledgerRow('close', 'T1')]);
  spentMeasure(w);
  refusedWith(runMetrics(w, [named('T1')], { gate: `enforce:${START}` }), [noMeasure(w), METRICS_LAST]);
  const command = noMeasure(w).split(': run ')[1];
  const before = fs.readFileSync(ledgerFile(w.dir), 'utf8');
  const refused = runWithNoTranscript(t, command);
  assert.equal(refused.status, 2, refused.stderr);
  assert.ok(rawLines(refused).includes(`node '${METRICS_TOOL}' record '${slashed(w.dir)}' codex task='T1' 'round=<n>' 'log=<file>'`), refused.stderr);
  assert.equal(fs.readFileSync(ledgerFile(w.dir), 'utf8'), before);
  // A report another model wrote under that name needs a reason, not a row.
  const ran = runWithNoTranscript(t, `${command} --reason 'codexTokens=another model wrote the report'`);
  assert.equal(ran.status, 0, ran.stderr);
  silent(runMetrics(w));
});

test('measure gate: a measure older than an audit, correction or owner-correction row is refused and names the latest kind', (t) => {
  const reworked = { audit: auditEntry(), correction: ledgerRow('correction', 'T1', { round: 2 }), 'owner-correction': ledgerRow('owner-correction', 'T1', { note: 'keep the old header' }) };
  for (const [kind, row] of Object.entries(reworked)) {
    const w = measureWorld(t, [at(later(1), measureEntry()), at(later(2), row)]);
    spentMeasure(w);
    refusedWith(runMetrics(w), [measureGap(w, `the measure row is older than the last ${kind} row`), METRICS_LAST]);
  }
  // Of two later rows the latest one is named, wherever it stands.
  const two = measureWorld(t, [at(later(1), measureEntry()), at(later(3), reworked.correction), at(later(2), reworked.audit)]);
  spentMeasure(two);
  refusedWith(runMetrics(two), [measureGap(two, 'the measure row is older than the last correction row'), METRICS_LAST]);
  // At equal times the place in the ledger tells which came first.
  const after = measureWorld(t, [at(later(1), measureEntry()), at(later(1), reworked.audit)]);
  spentMeasure(after);
  refusedWith(runMetrics(after), [measureGap(after, 'the measure row is older than the last audit row'), METRICS_LAST]);
  silent(runMetrics(measureWorld(t, [at(later(1), reworked.audit), at(later(1), measureEntry())])));
  // A new measure clears the gap.
  appendLedger(two, at(later(4), measureEntry()));
  silent(runMetrics(two));
});

test('measure gate: a measure taken with fewer done rows than the board has is refused', (t) => {
  const rows = [mrow('T1', 'done'), mrow('T1', 'done', 'second')];
  const w = measureWorld(t, [at(later(1), measureEntry('T1', { doneRows: 1 }))], { rows });
  spentMeasure(w);
  refusedWith(runMetrics(w), [measureGap(w, 'the measure row was taken before the row was done'), METRICS_LAST]);
  silent(runMetrics(measureWorld(t, [at(later(1), measureEntry('T1', { doneRows: 2 }))], { rows })));
});

test('measure gate: a null with no reason is a bad line that counts as no row, and the gap names the field', async (t) => {
  const w = measureWorld(t, [at(later(1), measureEntry('T1', { tokens: null }))]);
  spentMeasure(w);
  refusedWith(runMetrics(w), [`task-close-check: metrics of ${ALPHA}: measure row damaged at ledger line 5`, noMeasure(w), METRICS_LAST]);
  const { readLedger } = await import('../../tools/metrics/ledger.mjs');
  assert.deepEqual(readLedger(w.dir).errors.map((e) => e.message), ['bad value: null tokens needs a reason']);
  // The reader drops such a row, so the text for it is asked of the rule itself.
  const { metricsGaps } = await import('../../tools/compliance/compliance.mjs');
  const gaps = metricsGaps(w.dir, 'T1', { ledger: [...fullRows(), at(later(1), measureEntry('T1', { tokens: null }))], tool: METRICS_TOOL, doneRows: 1 });
  assert.deepEqual(gaps, [`the measure row has no reason for null tokens: run node '${METRICS_TOOL}' measure '${slashed(w.dir)}' --task 'T1'`]);
});

test('measure gate: a null with a reason passes', (t) => {
  const reasons = { tokens: 'transcripts gone: 1 of 1', doneRows: 'not counted' };
  const w = measureWorld(t, [at(later(1), measureEntry('T1', { tokens: null, doneRows: null, reasons }))]);
  silent(runMetrics(w));
  assert.deepEqual(metricsLog(w), []);
});

test('measure gate: a close row written after the measure does not make it stale', (t) => {
  const w = measureWorld(t, [at(later(1), measureEntry()), at(later(2), ledgerRow('close', 'T1'))]);
  silent(runMetrics(w));
  assert.deepEqual(metricsLog(w), []);
});

test('measure gate: a reopened task is asked again for its audit, lesson and measure, not for its estimate', (t) => {
  // The first delivery's measure is dated before the reopening, like every other row of it.
  const w = measureWorld(t, [measureEntry()]);
  silent(stopAt(w));
  writeBoard(w, mrow('T1', 'pending'));
  silent(stopAt(w));
  writeBoard(w, mrow('T1', 'done'));
  const lesson = gapOf(w, 'T1', 'no lesson row', `lesson task='T1' 'note=<none, kaizen:FILE, project:FILE or dropped:REASON>'`);
  const stopped = stopAt(w);
  // The first delivery was audited in round 1.
  refusedWith(stopped, [...[noAudit(w).replace('round=1', 'round=2'), lesson, noMeasure(w)].map((line) => sinceReopened(w, line)), METRICS_LAST]);
  // Rows written after the reopening count.
  appendLedger(w, { ...auditEntry(), time: new Date().toISOString() }, { ...ledgerRow('lesson', 'T1', { note: 'none' }), time: new Date().toISOString() }, { ...measureEntry(), time: new Date().toISOString() });
  silent(stopAt(w));
});

test('measure gate: with a signal and no lesson row the suggested command does not offer none', (t) => {
  const w = metricsWorld(t, { lessons: false, ledger: [taskEntry(), auditEntry(), ledgerRow('owner-correction', 'T1', { note: 'keep the old header' })] });
  refusedWith(runMetrics(w), [gapOf(w, 'T1', 'no lesson row', `lesson task='T1' 'note=<kaizen:FILE, project:FILE or dropped:REASON>'`), METRICS_LAST]);
});

test('measure gate: a second row that ends dropped clears the reopened time', (t) => {
  const w = measureWorld(t, [measureEntry()]);
  silent(stopAt(w));
  writeBoard(w, mrow('T1', 'done'), mrow('T1', 'pending', 'second'));
  silent(stopAt(w));
  assert.deepEqual(Object.keys(baselineOf(w).reopened), ['T1']);
  writeBoard(w, mrow('T1', 'done'), mrow('T1', 'dropped', 'second'));
  silent(stopAt(w));
  assert.deepEqual(baselineOf(w).reopened, {});
});

test('measure gate: an id that is also the name of an object member has no reopened time of its own', (t) => {
  const id = 'constructor';
  const lesson = ledgerRow('lesson', id, { note: 'none' });
  const w = metricsWorld(t, { rows: [mrow(id, 'done')], ledger: [taskEntry(id), auditEntry(id), lesson, at(later(1), measureEntry(id))] });
  silent(stopAt(w, [named(id)]));
  assert.deepEqual(metricsLog(w), []);
});

test('measure gate: a measure row that does not read back is one line per Stop naming its ledger line, and an earlier valid one counts', (t) => {
  const bare = at(later(2), measureEntry('T1', { tokens: null }));
  const w = measureWorld(t, [at(later(1), measureEntry()), bare]);
  // A second one, cut short: only the first is named.
  fs.appendFileSync(ledgerFile(w.dir), `${JSON.stringify(bare).slice(0, 60)}\n`);
  const line = `task-close-check: metrics of ${ALPHA}: measure row damaged at ledger line 6`;
  for (let stop = 0; stop < 2; stop++) {
    const r = runMetrics(w);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(rawLines(r), [line]);
  }
  // The log keeps one row for a line it already holds.
  assert.deepEqual(metricsLog(w), [logRow(line)]);
  // With no valid measure row the gap is refused too.
  const alone = measureWorld(t, [bare]);
  spentMeasure(alone);
  const only = `task-close-check: metrics of ${ALPHA}: measure row damaged at ledger line 5`;
  refusedWith(runMetrics(alone), [only, noMeasure(alone), METRICS_LAST]);
  assert.deepEqual(metricsLog(alone), [logRow(only), metricsRow('enforce', noMeasure(alone))]);
});

test('measure gate: a row that goes done, pending, dropped and done again keeps its reopened time and needs its own rows', (t) => {
  const w = measureWorld(t, [measureEntry()]);
  silent(stopAt(w));
  for (const state of ['pending', 'dropped']) {
    writeBoard(w, mrow('T1', state));
    silent(stopAt(w));
  }
  writeBoard(w, mrow('T1', 'done'));
  const lesson = gapOf(w, 'T1', 'no lesson row', `lesson task='T1' 'note=<none, kaizen:FILE, project:FILE or dropped:REASON>'`);
  const stopped = stopAt(w);
  // The first delivery was audited in round 1.
  refusedWith(stopped, [...[noAudit(w).replace('round=1', 'round=2'), lesson, noMeasure(w)].map((line) => sinceReopened(w, line)), METRICS_LAST]);
});

// A copy of the hook and its tools without the metrics baseline module, as a partial install would leave them.
test('CG.z the close gate and the report check do not need the metrics baseline module', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(path.dirname(script), '..', '..');
  const filter = (from) => !from.endsWith('.test.mjs') && path.basename(from) !== 'baseline.mjs';
  for (const part of ['hooks', 'tools']) fs.cpSync(path.join(repo, part), path.join(tmp, part), { recursive: true, filter });
  const hook = path.join(tmp, 'hooks', 'task-close-check', 'task-close-check.mjs');

  const w = gateWorld(t, { reports: {} });
  const refused = runGate(w, { hook });
  assert.equal(refused.status, 2, refused.stderr);
  assert.deepEqual(gateOnly(refused), [refusedLine('T1', 'missing audits/T1-validator.md'), refusedLine('T1', 'missing audits/T1-codex.md'), FIX_LINE]);
  assert.deepEqual(closedIds(w), []);

  const low = tierItem(t, [{ id: 'T1' }]);
  writeSwitch(low.dir, switchOf());
  const passed = runGate(low, { hook, input: low.input(low.calls) });
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(lines(passed), [recorded('T1', SAMPLE)]);
  assert.equal(tierClose(low, 'T1').tier, 'low');
});

test('measure gate: the log tells a task reopened after its rows from one that never had them', (t) => {
  const w = metricsWorld(t, { lessons: false, measures: false, ledger: [taskEntry()] });
  const lesson = gapOf(w, 'T1', 'no lesson row', `lesson task='T1' 'note=<none, kaizen:FILE, project:FILE or dropped:REASON>'`);
  const never = [noAudit(w), lesson, noMeasure(w)];
  refusedWith(stopAt(w), [...never, METRICS_LAST]);
  appendLedger(w, auditEntry(), ledgerRow('lesson', 'T1', { note: 'none' }), measureEntry());
  silent(stopAt(w));
  writeBoard(w, mrow('T1', 'pending'));
  silent(stopAt(w));
  writeBoard(w, mrow('T1', 'done'));
  const stopped = stopAt(w);
  const again = never.map((line) => sinceReopened(w, line).replace('round=1', 'round=2'));
  refusedWith(stopped, [...again, METRICS_LAST]);
  assert.deepEqual(metricsLog(w), [...never, ...again].map((line) => metricsRow('enforce', line)));
});

test('measure gate: the printed audit command of a reopened task leaves the first round as it was', async (t) => {
  const { firstPassYield, taskScores } = await import('../../tools/metrics/score.mjs');
  const { readLedger } = await import('../../tools/metrics/ledger.mjs');
  const weights = { start: 100, per_confirmed: 10, per_extra_round: 5, per_escaped: 20, floor: 0 };
  // A verifier row wins over the other rows of its round, so a finding added to that round would be lost.
  for (const auditor of ['validator', 'verifier']) {
    const w = measureWorld(t, [measureEntry()], { ledger: [taskEntry(), auditEntry('T1', auditor), ledgerRow('lesson', 'T1', { note: 'none' }), measureEntry()] });
    silent(stopAt(w));
    writeBoard(w, mrow('T1', 'pending'));
    silent(stopAt(w));
    writeBoard(w, mrow('T1', 'done'));
    const printed = rawLines(stopAt(w)).find((line) => line.includes(' audit task='));
    const command = printed.split(': run ')[1].replace('reported=<n> unique=<n> confirmed=<n> refuted=<n> unproven=<n>', 'reported=1 unique=1 confirmed=1 refuted=0 unproven=0');
    const ran = runShell(command, emptyDir(t));
    assert.equal(ran.status, 0, ran.stderr);
    const { rows } = readLedger(w.dir);
    assert.equal(firstPassYield(rows), 1, auditor);
    assert.equal(taskScores(rows.filter((r) => r.kind === 'audit' && r.round === 1), weights)[0].confirmed, 0, auditor);
    const [score] = taskScores(rows, weights);
    assert.deepEqual([score.confirmed, score.rounds], [1, 2], auditor);
  }
});

test('true end: the close row is written for a done row whose Updated cell starts with today, alone or followed by text', (t) => {
  const w = closeWorld(t);
  const updated = {
    T1: `${today} 16:20: DONE, merged`, T2: today, T3: `**${today}**: DONE`, T4: `${today}. Done`,
    T5: `2000-01-01 done, checked again ${today}`, T6: `DONE ${today}`, T7: `${today}-2000`, T8: `${today}0`, T9: `${today}a`,
  };
  const dir = w.item('001 - Alpha', { rows: Object.entries(updated).map(([id, cell]) => row(id, 'done', cell)), sessions: ['sess-1'] });
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(closes(dir).map((x) => x.task), ['T1', 'T2', 'T3', 'T4']);
  // Never a second one.
  silent(runIn(w.input(), w.root));
  assert.equal(closes(dir).length, 4);
});

test('true end: the close gate reads an Updated cell with text after its date as the close row step does', (t) => {
  const rows = (updated) => [gateRow('T1', updated)];
  const reports = { 'T1-validator.md': failGate(), 'T1-codex.md': gateText() };
  assertRefused(t, { rows: rows(`${daysFromToday(-1)} 16:20: DONE`), reports }, [saysFail('audits/T1-validator.md')]);
  // A complete row of a day before today, on or after the start of the gate, gets its close row from the gate.
  assertClosed(t, { rows: rows(`${daysFromToday(-1)}: DONE`) });
  // The leading date is before the start of the gate: not gated, and not of today.
  const old = gateWorld(t, { rows: rows(`2000-01-01 done, checked again ${today}`), reports });
  const r = runGate(old);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(gateOnly(r), []);
  assert.deepEqual(closedIds(old), []);
});

// Times for the cells of the cases below. A cell names a minute a little before now, never before its day began.
const MINUTE = 60000;
const minutesBack = (n) => {
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const minute = new Date(Math.max(now.getTime() - n * MINUTE, start.getTime()));
  minute.setSeconds(0, 0);
  return minute;
};
const two = (n) => String(n).padStart(2, '0');
const clockOf = (d) => `${two(d.getHours())}:${two(d.getMinutes())}`;
const zoneOf = (d) => {
  const east = -d.getTimezoneOffset();
  return `${east < 0 ? '-' : '+'}${two(Math.floor(Math.abs(east) / 60))}:${two(Math.abs(east) % 60)}`;
};
// Runs a case with the local day its cells name. A run that midnight passed through, or that began in the last minute of a
// day, when 23:59:59 may no longer be a time to come, is made again: no case depends on the hour.
function onOneDay(run) {
  for (;;) {
    const started = new Date();
    const out = run(localDate(started));
    if (localDate() === localDate(started) && !(started.getHours() === 23 && started.getMinutes() === 59)) return out;
  }
}
// One item of the session with the given cells, after one Stop.
const stopOn = (t, cells, prepare = () => {}) => {
  const w = closeWorld(t);
  const dir = w.item('001 - Alpha', { rows: Object.entries(cells).map(([id, cell]) => row(id, 'done', cell)), sessions: ['sess-1'] });
  prepare(dir);
  const before = Date.now();
  const r = runIn(w.input(), w.root);
  assert.equal(r.status, 0, r.stderr);
  return { dir, r, before, after: Date.now(), byId: Object.fromEntries(closes(dir).map((x) => [x.task, x])) };
};

test('true end: a clock time in the Updated cell is the time of the close row, which keeps its tier and comparison', (t) => {
  const { out, spaced, iso, zoned } = onOneDay((day) => {
    const spaced = minutesBack(3);
    const iso = minutesBack(2);
    const zoned = minutesBack(1);
    const out = stopOn(t, {
      T1: `${day} ${clockOf(spaced)}: DONE`, T2: `${day}T${clockOf(iso)}`, T3: `**${day}T${clockOf(zoned)}:00${zoneOf(zoned)}** DONE`,
    }, (dir) => {
      fs.appendFileSync(ledgerFile(dir), JSON.stringify({ kind: 'task', time: new Date(spaced.getTime() - 60 * MINUTE).toISOString(), task: 'T1', type: 'tool', estimate: { activeMs: null, wallMs: MINUTE, tokens: null, costUsd: null } }) + '\n');
      fs.mkdirSync(path.join(dir, 'audits'));
      fs.writeFileSync(path.join(dir, 'audits', 'T1-tier.txt'), 'TIER low candidate abc');
    });
    return { out, spaced, iso, zoned };
  });
  assert.deepEqual(['T1', 'T2', 'T3'].map((id) => out.byId[id]?.time), [spaced, iso, zoned].map((d) => d.toISOString()));
  assert.deepEqual(['T1', 'T2', 'T3'].map((id) => out.byId[id].backfilled), [undefined, undefined, undefined]);
  assert.equal(out.byId.T1.tier, 'medium');
  assert.ok(rawLines(out.r).includes(`${recorded('T1', '001 - Alpha')}; estimate vs actual T1: estimate 1 min wall, actual 60 min wall, error 5900%`), out.r.stderr);
});

test('true end: a bare date ends the task now; other text or a time still to come claims no end', (t) => {
  const claimsNone = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9'];
  const out = onOneDay((day) => stopOn(t, {
    T1: `**${day}**`, T2: `${day} 23:59:59: DONE`, T3: `${day}T23:59:59`, T4: `${day}: DONE`, T5: `${day} 25:00`,
    T6: `${day} 0:00 pm`, T7: `${day} 00:00 UTC`, T8: `${day} 00:00-00:01`, T9: `${day}, checked at 00:00`,
  }));
  const now = Date.parse(out.byId.T1.time);
  assert.ok(now >= out.before && now <= out.after, out.byId.T1.time);
  assert.equal(out.byId.T1.backfilled, undefined);
  assert.deepEqual(claimsNone.map((id) => out.byId[id]?.backfilled), claimsNone.map(() => 'yes'));
  // A row that claims no end has no comparison on its line.
  assert.ok(rawLines(out.r).includes(recorded('T2', '001 - Alpha')), out.r.stderr);
});

test('true end: the done rows of one id that give different ends claim none', (t) => {
  const w = onOneDay((day) => {
    const world = closeWorld(t);
    const at = minutesBack(2);
    const rows = [row('T1', 'done', `${day} ${clockOf(at)}`), row('T1', 'done', `${day}: DONE`), row('T2', 'done', `${day} ${clockOf(at)}`), row('T2', 'done', `${day}T${clockOf(at)}`)];
    const dir = world.item('001 - Alpha', { rows, sessions: ['sess-1'] });
    runIn(world.input(), world.root);
    return { dir, at };
  });
  assert.deepEqual(closes(w.dir).map((x) => [x.task, x.backfilled, x.backfilled ? undefined : x.time]), [['T1', 'yes', undefined], ['T2', undefined, w.at.toISOString()]]);
});

// A row finished before, and annotated today, would otherwise end at the time of the note.
test('true end: an id an earlier Stop saw finished gets no real end, whatever its cell says now', (t) => {
  for (const cell of ['00:00: rows written; before: 2000-01-01 19:50: DONE', '00:00', '']) {
    const w = onOneDay((day) => {
      const world = metricsWorld(t, { ledger: [taskEntry()] });
      runMetrics(world, [named('T1')], { gate: `log:${START}` });
      assert.deepEqual(closes(world.dir), []);
      writeBoard(world, row('T1', 'done', `${day} ${cell}`.trim()));
      runMetrics(world, [named('T1')], { gate: `log:${START}` });
      return world;
    });
    assert.deepEqual(closes(w.dir).map((x) => [x.task, x.backfilled]), [['T1', 'yes']], cell);
  }
});

test('true end: a gated row of an earlier day still ends at the Stop that lets it close', (t) => {
  const w = gateWorld(t, { rows: [gateRow('T1', `${daysFromToday(-1)} 16:20: DONE`)] });
  const before = Date.now();
  const r = runGate(w);
  assert.equal(r.status, 0, r.stderr);
  const [close] = closes(w.dir);
  assert.equal(close.backfilled, undefined);
  assert.ok(Date.parse(close.time) >= before, close.time);
});

test('true end: a codex row of a child without a board row answers the codex gap of the metrics rule', (t) => {
  const ledger = [taskEntry(), auditEntry('T1', 'codex'), codexEntry('T1-a1')];
  silent(runMetrics(metricsWorld(t, { ledger })));
  const boarded = metricsWorld(t, { ledger, rows: [mrow('T1', 'done'), mrow('T1-a1', 'pending')] });
  refusedWith(runMetrics(boarded), [noCodex(boarded), METRICS_LAST]);
});

// Close steps: what a task closed by this session still lacks, named after the metrics rule.
const SESSION_AT = '2026-12-22T12:00:00.000Z';
// After the start of the metrics rule in these cases, and before the session began.
const EARLIER = '2026-12-21T12:00:00.000Z';
const LATER = '2026-12-23T12:00:00.000Z';
const RUN_TOOL = slashed(fileURLToPath(new URL('../../tools/run-validator/run-validator.mjs', import.meta.url)));
const opened = JSON.stringify({ type: 'user', timestamp: SESSION_AT, message: { role: 'user', content: 'go' } });
const planOf = (id) => `# Plan\n\n## Tasks\n| Task | State | Validator | Expected |\n| --- | --- | --- | --- |\n| ${id} Export | pending | \`npm test\` | \`ok\` |\n`;
// A metrics world whose tasks have one plan each, with no record of a run yet.
function stepsWorld(t, { plan = true, ...options } = {}) {
  const w = metricsWorld(t, { rows: [mrow('T1', 'done'), mrow('T2', 'pending')], ...options });
  if (plan) for (const id of ['T1', 'T2']) fs.writeFileSync(path.join(w.dir, `${id}-plan.md`), planOf(id));
  return w;
}
const runRecord = (w, row, verdict, { plan = 'T1-plan', output = '' } = {}) => {
  fs.mkdirSync(path.join(w.dir, 'validator-runs'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'validator-runs', `${plan}.${row}.txt`), `run-validator: ${plan}.md ${row}\nexit: 0\nverdict: ${verdict}\n--- output\n${output}`);
};
const closedBy = (w, id = 'T1') => editOf(w, mrow(id, 'pending'), mrow(id, 'done'));
const closer = (w) => [opened, closedBy(w), saved];
const shellCall = (command, name = 'Bash') => toolUse(name, { command });
const skillCall = (skill) => toolUse('Skill', { skill });
const runSteps = (w, calls = closer(w), options = {}) => runMetrics(w, calls, { gate: `log:${START}`, traced: false, ...options });
// The lines the Stop gives as context, none when it prints nothing.
const context = (r) => {
  assert.equal(r.status, 0, r.stderr);
  if (!r.stdout) return [];
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(out.hookSpecificOutput), ['hookEventName', 'additionalContext']);
  assert.equal(out.hookSpecificOutput.hookEventName, 'Stop');
  return out.hookSpecificOutput.additionalContext.split('\n');
};
const runLine = (w, id = 'T1') => `close steps: ${id}: run-validator: its validator is not recorded as passed, so run node '${RUN_TOOL}' '${slashed(w.dir)}' '${id}'`;
const verifyLine = (ids = 'T1') => `close steps: ${ids}: verification-before-completion: use the skill verification-before-completion before you call the work done.`;
const tableLine = (ids = 'T1') => `close steps: ${ids}: table-tasks: use the skill table-tasks to show the task table of the item.`;
const docsLine = (ids = 'T1') => `close steps: ${ids}: docs: use the skill docs to write the technical and the business document of the topic.`;
const openSteps = (w) => [runLine(w), verifyLine(), tableLine()];
// The two forms in which a transcript keeps the text of a Stop hook.
const keptAsContext = (lines) => JSON.stringify({ type: 'attachment', timestamp: LATER, attachment: { type: 'hook_additional_context', content: [lines.join('\n')], hookName: 'Stop', hookEvent: 'Stop' } });
const keptAsRefusal = (stderr) => JSON.stringify({ type: 'user', timestamp: LATER, isMeta: true, message: { role: 'user', content: `Stop hook feedback:\n[node ${slashed(script)}]: ${stderr}` } });
// The folders the hook listed, and its result.
function listed(t, w, calls) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-steps-walk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'listed.log');
  const preload = path.join(dir, 'patch.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst real = fs.readdirSync;\nfs.readdirSync = (p, o) => { fs.appendFileSync(${JSON.stringify(log)}, String(p) + '\\n'); return real(p, o); };\nsyncBuiltinESMExports();\n`);
  const r = runSteps(w, calls, { preload });
  const all = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').map(slashed) : [];
  return { r, all, walked: all.filter((p) => p.endsWith('/notes/deep') || p.endsWith('/validator-runs')) };
}

test('close steps: a task closed by an edit of the board is named with each step it lacks, as context with exit 0', (t) => {
  const w = stepsWorld(t);
  const r = runSteps(w);
  assert.deepEqual(context(r), openSteps(w));
  assert.equal(r.stderr, '');
  // A close row that this Stop writes does not count as an earlier close.
  const dated = stepsWorld(t, { rows: [row('T1', 'done', today), mrow('T2', 'pending')] });
  assert.deepEqual(context(runSteps(dated)), openSteps(dated));
});

test('close steps: a shell call that writes the board and holds the id within reach of done closes the task', (t) => {
  const writes = [
    ['node board.mjs STATUS.md T1 done', 'Bash'],
    ["sed -i 's/| T1 Export | pending/| T1 Export | done/' STATUS.md", 'Bash'],
    ["(Get-Content STATUS.md) -replace 'T1 Export . pending', 'T1 Export | done' | Set-Content STATUS.md", 'PowerShell'],
  ];
  for (const [command, name] of writes) {
    const w = stepsWorld(t);
    assert.deepEqual(context(runSteps(w, [opened, shellCall(command, name)])), openSteps(w), command);
  }
  const others = ['node metrics.mjs record metrics/ledger.jsonl T1 done', 'node board.mjs STATUS.md T1a done', `node board.mjs STATUS.md T1 ${'x'.repeat(200)} done`, 'node board.mjs STATUS.md T1 pending'];
  for (const command of others) assert.deepEqual(context(runSteps(stepsWorld(t), [opened, shellCall(command)])), [], command);
  // No other tool counts.
  assert.deepEqual(context(runSteps(stepsWorld(t), [opened, toolUse('mcp__shell__run', { command: 'node board.mjs STATUS.md T1 done' })])), []);
});

test('close steps: a launch prompt that holds the id and done names nothing and walks no folder', (t) => {
  const world = (rows = [mrow('T1', 'done'), mrow('T2', 'pending')]) => {
    const w = stepsWorld(t, { rows: [...rows, mrow('T3', 'pending')] });
    fs.mkdirSync(path.join(w.dir, 'notes', 'deep'), { recursive: true });
    return w;
  };
  const w = world();
  const prompt = 'Read STATUS.md and set T1 done';
  const { r, walked } = listed(t, w, [opened, toolUse('Agent', { prompt }), toolUse('mcp__ccd_session__start_session', { prompt }), toolUse('Read', { file_path: w.status })]);
  assert.deepEqual(context(r), []);
  assert.deepEqual(walked, []);
  // The same probe sees the closed tasks: one walk of the item folder for both, which lists the records folder too, and one read of that folder for each.
  const open = world([mrow('T1', 'done'), mrow('T2', 'done')]);
  runRecord(open, 'T1', 'FAIL');
  const seen = listed(t, open, [...closer(open), closedBy(open, 'T2'), saved]);
  assert.deepEqual(context(seen.r), [runLine(open), runLine(open, 'T2'), verifyLine('T1, T2'), tableLine('T1, T2')]);
  assert.equal(seen.walked.filter((p) => p.endsWith('/notes/deep')).length, 1, seen.all.join('\n'));
  assert.equal(seen.walked.filter((p) => p.endsWith('/validator-runs')).length, 3, seen.all.join('\n'));
});

test('the plan lookup: a later Stop with no new closing walks nothing, and the other steps are still named', (t) => {
  const stopped = JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', timestamp: LATER, hookCount: 1 });
  const world = () => {
    const w = stepsWorld(t, { rows: [mrow('T1', 'done'), mrow('T2', 'done'), mrow('T3', 'pending')] });
    fs.mkdirSync(path.join(w.dir, 'notes', 'deep'), { recursive: true });
    return w;
  };
  // Neither an edit nor a shell command from before the last Stop starts the lookup.
  for (const call of [closedBy, () => shellCall('node board.mjs STATUS.md T1 done')]) {
    const w = world();
    const { r, walked } = listed(t, w, [opened, call(w), saved, stopped]);
    assert.deepEqual(context(r), [verifyLine(), tableLine()]);
    assert.deepEqual(walked, []);
  }
  // A task closed after it is looked up, and only that one gets its validator line.
  const w = world();
  const { r, walked } = listed(t, w, [...closer(w), stopped, closedBy(w, 'T2'), saved]);
  assert.deepEqual(context(r), [runLine(w, 'T2'), verifyLine('T1, T2'), tableLine('T1, T2')]);
  assert.equal(walked.filter((p) => p.endsWith('/notes/deep')).length, 1);
});

test('close steps: a task closed before the session began, or only read with grep, names nothing', (t) => {
  const earlier = stepsWorld(t, { ledger: [at(EARLIER, ledgerRow('close', 'T1'))] });
  assert.deepEqual(context(runSteps(earlier)), []);
  const during = stepsWorld(t, { ledger: [at(LATER, ledgerRow('close', 'T1'))] });
  assert.deepEqual(context(runSteps(during)), openSteps(during));
  const reads = ['grep -n "T1.*done" STATUS.md', "grep -E 'T1|done' STATUS.md | sed -n 1,5p", 'cat STATUS.md | grep T1 | grep done | head -3', "rg 'T1 .* done' STATUS.md | wc -l"];
  for (const command of reads) assert.deepEqual(context(runSteps(stepsWorld(t), [opened, shellCall(command)])), [], command);
});

test('close steps: a row the metrics baseline exempts names nothing, and neither does any row with the metrics rule off', (t) => {
  const exempt = { kind: 'baseline', time: EARLIER, since: START, done: { T1: 1 }, open: { T2: 1 }, reopened: {} };
  const w = stepsWorld(t, { ledger: [exempt] });
  fs.writeFileSync(baselineIn(w.dir), JSON.stringify({ since: START, done: { T1: 1 }, open: { T2: 1 }, reopened: {} }));
  assert.deepEqual(context(runSteps(w)), []);
  const kept = stepsWorld(t);
  assert.deepEqual(context(runSteps(kept)), openSteps(kept));
  const off = stepsWorld(t);
  assert.deepEqual(context(runSteps(off, closer(off), { gate: 'off' })), []);
});

test('close steps: each of the four steps is named while its trace is missing and silent with it', (t) => {
  const world = () => stepsWorld(t, { rows: [mrow('T1', 'done')] });
  const none = world();
  assert.deepEqual(context(runSteps(none)), [runLine(none), verifyLine(), tableLine(), docsLine()]);
  // A records folder with no record is no trace.
  fs.mkdirSync(path.join(none.dir, 'validator-runs'));
  assert.equal(context(runSteps(none)).length, 4);
  for (const [skill, line] of [['verification-before-completion', verifyLine()], ['table-tasks', tableLine()], ['docs', docsLine()]]) {
    const w = world();
    const lines = context(runSteps(w, [...closer(w), skillCall(skill)]));
    assert.deepEqual(lines, [runLine(w), verifyLine(), tableLine(), docsLine()].filter((l) => l !== line), skill);
  }
  const passing = world();
  runRecord(passing, 'T1', 'PASS');
  assert.deepEqual(context(runSteps(passing)), [verifyLine(), tableLine(), docsLine()]);
  const all = runSteps(passing, [...closer(passing), skillCall('verification-before-completion'), skillCall('table-tasks'), skillCall('docs')]);
  assert.deepEqual(context(all), []);
  assert.equal(all.stdout + all.stderr, '');
  // Without exactly one plan for the id there is no validator to run.
  const unplanned = stepsWorld(t, { plan: false });
  assert.deepEqual(context(runSteps(unplanned)), [verifyLine(), tableLine()]);
  const twice = stepsWorld(t);
  fs.writeFileSync(path.join(twice.dir, 'T1-second.md'), planOf('T1'));
  assert.deepEqual(context(runSteps(twice)), [verifyLine(), tableLine()]);
});

test('close steps: docs is named for a feature, a migration or a finished board, never for a bugfix with rows open', (t) => {
  const typed = (type, rows) => stepsWorld(t, { plan: false, ledger: [ledgerRow('task', 'T1', { type })], ...(rows && { rows }) });
  assert.deepEqual(context(runSteps(typed('bugfix'))), [verifyLine(), tableLine()]);
  for (const type of ['product feature', 'migration']) assert.deepEqual(context(runSteps(typed(type))), [verifyLine(), tableLine(), docsLine()], type);
  assert.deepEqual(context(runSteps(typed('bugfix', [mrow('T1', 'done'), mrow('T2', 'dropped')]))), [verifyLine(), tableLine(), docsLine()]);
});

test('close steps: a record with verdict FAIL is no trace of a passed validator', (t) => {
  const bad = [
    (w) => { runRecord(w, 'T1', 'PASS'); runRecord(w, 'T1a', 'FAIL'); },
    (w) => runRecord(w, 'T1', 'COULD NOT RUN (bash not found)'),
    (w) => runRecord(w, 'T1', 'FAIL', { output: 'verdict: PASS\n' }),
    (w) => runRecord(w, 'T2', 'PASS', { plan: 'T2-plan' }),
  ];
  for (const records of bad) {
    const w = stepsWorld(t);
    records(w);
    assert.deepEqual(context(runSteps(w)), openSteps(w));
  }
});

test('close steps: after an exit 0 a later Stop names nothing again, and a second task gets only its own line', (t) => {
  const rows = [mrow('T1', 'done'), mrow('T2', 'done'), mrow('T3', 'pending')];
  const w = stepsWorld(t, { rows });
  const first = context(runSteps(w));
  assert.deepEqual(first, openSteps(w));
  assert.deepEqual(context(runSteps(w, [...closer(w), keptAsContext(first)])), []);
  assert.deepEqual(context(runSteps(w, closer(w), { extra: { stop_hook_active: true } })), []);
  assert.deepEqual(context(runSteps(w, [...closer(w), keptAsContext(first), closedBy(w, 'T2'), saved])), [runLine(w, 'T2')]);
  const both = context(runSteps(w, [...closer(w), closedBy(w, 'T2'), saved]));
  assert.deepEqual(both, [runLine(w), runLine(w, 'T2'), verifyLine('T1, T2'), tableLine('T1, T2')]);
});

test('close steps: with a refusal the lines follow it on stderr with exit 2, and a later Stop names nothing again', (t) => {
  const w = stepsWorld(t);
  const enforce = { gate: `enforce:${START}` };
  const refused = runSteps(w, closer(w), enforce);
  refusedWith(refused, [...bothGaps(w), ...openSteps(w)]);
  refusedWith(runSteps(w, [...closer(w), keptAsRefusal(refused.stderr)], enforce), bothGaps(w));
  const active = runSteps(w, closer(w), { ...enforce, extra: { stop_hook_active: true } });
  assert.equal(active.status, 0, active.stderr);
  assert.equal(active.stdout, '');
  assert.deepEqual(rawLines(active), bothGaps(w));
});

test('close steps: a worker pane, the off switch and an unreadable transcript name nothing', (t) => {
  const w = stepsWorld(t);
  for (const env of [{ KAIZEN_ROLE: 'worker' }, { KAIZEN_COMPLIANCE: 'off' }]) assert.deepEqual(context(runSteps(w, closer(w), { env })), [], JSON.stringify(env));
  const input = { ...w.input(closer(w)), transcript_path: path.join(w.base, 'missing.jsonl') };
  assert.deepEqual(context(runSteps(w, [], { input })), []);
  assert.deepEqual(context(runSteps(w)), openSteps(w));
});

test('close steps: a broken validator-runs folder is one stderr line and leaves the exit code as it was', (t) => {
  const w = stepsWorld(t);
  fs.writeFileSync(path.join(w.dir, 'validator-runs'), 'not a folder');
  const quiet = runSteps(w);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, '');
  assert.match(rawLines(quiet).join('\n'), /^task-close-check: the close steps were not checked: .+$/);
  assert.equal(rawLines(quiet).length, 1);
  const refused = runSteps(w, closer(w), { gate: `enforce:${START}` });
  assert.equal(refused.status, 2, refused.stderr);
  assert.equal(refused.stdout, '');
  assert.deepEqual(rawLines(refused).filter((l) => !l.startsWith('task-close-check: the close steps were not checked: ')), bothGaps(w));
  assert.equal(rawLines(refused).length, bothGaps(w).length + 1);
});

// The approval of a plan: a session that recorded its estimate without the words of the owner is told how to record them.
const APPROVE_TOOL = slashed(fileURLToPath(new URL('../../tools/approve-work/approve-work.mjs', import.meta.url)));
const approvalLine = (plan) => `close steps: ${plan}: approve-work: the approval of this plan is not recorded; for a plan that commits to a repository run node '${APPROVE_TOOL}' add --repo '<folder that takes the commits>' --plan '${plan}' --quote '<the words of the owner>'; a plan that commits to no repository needs none.`;
const ESTIMATE = 'node tools/metrics/metrics.mjs estimate plan.md --record items --task T1 --type tool';
const planWorld = (t) => {
  const w = stepsWorld(t, { rows: [mrow('T1', 'pending')] });
  return { ...w, plan: `${slashed(w.base)}/plan.md` };
};
const listOf = (w) => path.join(w.home, 'state', 'approved-work.json');
const approvedList = (w, content) => {
  fs.mkdirSync(path.dirname(listOf(w)), { recursive: true });
  fs.writeFileSync(listOf(w), typeof content === 'string' ? content : JSON.stringify(content));
};
const entryOf = (plan, until = '2999-01-01T00:00:00.000Z') => ({ repo: '/repo', branch: 'feat/x', plan, until, quote: 'go', added: EARLIER });
const planSteps = (w, commands, options) => runSteps(w, [opened, ...commands.map((c) => shellCall(c))], options);

test('approval: a session that recorded an estimate without --quote is told to record the approval', (t) => {
  const w = planWorld(t);
  for (const [command, name] of [[ESTIMATE, 'Bash'], [`& node "${slashed(w.base)}/metrics.mjs" estimate .\\plan.md --record items`, 'PowerShell']]) {
    const r = runSteps(w, [opened, shellCall(command, name)]);
    assert.deepEqual(context(r), [approvalLine(w.plan)], command);
    assert.equal(r.stderr, '');
  }
  // A relative plan is read from the folder the transcript keeps for the call, and no items root is needed.
  const elsewhere = JSON.stringify({ type: 'assistant', cwd: path.join(w.base, 'sub'), message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: ESTIMATE } }] } });
  assert.deepEqual(context(runSteps(w, [opened, elsewhere], { env: { KAIZEN_ITEMS_ROOT: '' } })), [approvalLine(`${slashed(w.base)}/sub/plan.md`)]);
  // Two rows of one plan are one line, and a later Stop says nothing again.
  const first = context(planSteps(w, [ESTIMATE, ESTIMATE.replace('T1', 'T2')]));
  assert.deepEqual(first, [approvalLine(w.plan)]);
  assert.deepEqual(context(planSteps(w, [ESTIMATE], {})), first);
  assert.deepEqual(context(runSteps(w, [opened, shellCall(ESTIMATE), keptAsContext(first)])), []);
  assert.deepEqual(context(runSteps(w, [opened, shellCall(ESTIMATE), keptAsRefusal(first.join('\n'))])), []);
  // A path with a variable is named as written.
  const [named] = context(planSteps(w, ['node metrics.mjs estimate "$ITEM/plan.md" --record items']));
  assert.ok(named.startsWith('close steps: $ITEM/plan.md: approve-work: '), named);
  // It follows the steps of a closed task, after a refusal too.
  const closed = stepsWorld(t);
  const calls = [...closer(closed), shellCall(ESTIMATE)];
  const line = approvalLine(`${slashed(closed.base)}/plan.md`);
  assert.deepEqual(context(runSteps(closed, calls)), [...openSteps(closed), line]);
  refusedWith(runSteps(closed, calls, { gate: `enforce:${START}` }), [...bothGaps(closed), ...openSteps(closed), line]);
});

test('approval: a run with --quote, or an approve-work add of the session, names nothing', (t) => {
  const w = planWorld(t);
  const silentRuns = [
    [`${ESTIMATE} --quote "go ahead"`],
    [ESTIMATE, "node '/k/tools/approve-work/approve-work.mjs' add --repo . --plan plan.md --quote 'go ahead'"],
    ['node metrics.mjs estimate plan.md', 'grep -n "node metrics.mjs estimate plan.md --record items" notes.md'],
  ];
  for (const commands of silentRuns) assert.deepEqual(context(planSteps(w, commands)), [], commands.join('; '));
  // Listing the approvals records none.
  assert.deepEqual(context(planSteps(w, [ESTIMATE, 'node approve-work.mjs list'])), [approvalLine(w.plan)]);
});

test('approval: a live entry of the plan, written by an earlier session, names nothing', (t) => {
  const w = planWorld(t);
  const plans = [w.plan, 'plan.md', w.plan.replaceAll('/', path.sep)];
  if (process.platform === 'win32') plans.push(w.plan.toUpperCase());
  for (const plan of plans) {
    approvedList(w, [entryOf('other.md'), entryOf(plan)]);
    const r = planSteps(w, [ESTIMATE]);
    assert.deepEqual(context(r), [], plan);
    assert.equal(r.stderr, '');
  }
  for (const list of [[], [entryOf('other.md')], [entryOf(w.plan, '2000-01-01T00:00:00.000Z')]]) {
    approvedList(w, list);
    assert.deepEqual(context(planSteps(w, [ESTIMATE])), [approvalLine(w.plan)], JSON.stringify(list));
  }
});

test('plan step: a list that cannot be read names no plan, is one stderr line and leaves the rest as it was', (t) => {
  const w = stepsWorld(t);
  approvedList(w, '{');
  const calls = [...closer(w), shellCall(ESTIMATE)];
  const quiet = runSteps(w, calls);
  assert.deepEqual(context(quiet), openSteps(w));
  assert.equal(rawLines(quiet).length, 1, quiet.stderr);
  assert.ok(rawLines(quiet)[0].startsWith('task-close-check: the approval of a plan was not checked: the approved-work list cannot be read as a list'), quiet.stderr);
  assert.equal(fs.readFileSync(listOf(w), 'utf8'), '{');
  const refused = runSteps(w, calls, { gate: `enforce:${START}` });
  assert.equal(refused.status, 2, refused.stderr);
  // The list is read only for a run that has something to name.
  const unused = runSteps(w, closer(w));
  assert.equal(unused.stderr, '');
});

test('plan step: a worker pane, the off switches, stop_hook_active and an unreadable transcript name no plan', (t) => {
  const w = planWorld(t);
  for (const env of [{ KAIZEN_ROLE: 'worker' }, { KAIZEN_COMPLIANCE: 'off' }]) assert.deepEqual(context(planSteps(w, [ESTIMATE], { env })), [], JSON.stringify(env));
  assert.deepEqual(context(planSteps(w, [ESTIMATE], { gate: 'off' })), []);
  assert.deepEqual(context(planSteps(w, [ESTIMATE], { extra: { stop_hook_active: true } })), []);
  const input = { ...w.input([shellCall(ESTIMATE)]), transcript_path: path.join(w.base, 'missing.jsonl') };
  assert.deepEqual(context(runSteps(w, [], { input })), []);
  assert.deepEqual(context(planSteps(w, [ESTIMATE])), [approvalLine(w.plan)]);
});

// The mode that stops only the session that closed the task, by the rule the close steps use.
const closerRun = (w, calls, options = {}) => runMetrics(w, calls, { gate: `closer:${START}`, ...options });
const closerRows = (w, refused = true) => [noEstimate(w), noAudit(w)].map((gap) => metricsRow('closer', gap, 'T1', refused, refused ? 'closed' : 'none'));
const shellClose = () => shellCall('node board.mjs STATUS.md T1 done');

test('closer mode: a session that closed the task by a shell call is refused', (t) => {
  const w = metricsWorld(t);
  refusedWith(closerRun(w, [opened, shellClose()]), bothGaps(w));
  assert.deepEqual(metricsLog(w), closerRows(w));
});

test('closer mode: a session that closed the task by an edit of the board is refused', (t) => {
  const w = metricsWorld(t);
  refusedWith(closerRun(w, closer(w)), bothGaps(w));
  assert.deepEqual(metricsLog(w), closerRows(w));
});

test('closer mode: a session that only names the task in another call is not refused, and the gap is one log line', (t) => {
  const calls = [named('T1'), shellCall("grep -n 'T1.*done' STATUS.md"), shellCall('node metrics.mjs record . tdd task=T1 red=yes'), toolUse('Agent', { prompt: 'Read STATUS.md and set T1 done' })];
  for (const call of calls) {
    const w = metricsWorld(t);
    silent(closerRun(w, [opened, call]));
    assert.deepEqual(metricsLog(w), closerRows(w, false), call);
  }
});

test('closer mode: a session that opened after the task was closed is not refused', (t) => {
  const old = () => metricsWorld(t, { ledger: [at(EARLIER, ledgerRow('close', 'T1'))] });
  const shell = old();
  silent(closerRun(shell, [opened, shellClose()]));
  assert.deepEqual(metricsLog(shell), closerRows(shell, false));
  const edit = old();
  silent(closerRun(edit, closer(edit)));
  // Without a start time in the transcript, the write alone counts.
  const timeless = old();
  refusedWith(closerRun(timeless, [closedBy(timeless), saved]), bothGaps(timeless));
  // A close row written after the session began stands for this session.
  const during = metricsWorld(t, { ledger: [at(LATER, ledgerRow('close', 'T1'))] });
  refusedWith(closerRun(during, closer(during)), bothGaps(during));
});

test('closer mode: closer:<start> sets the start of an item that has no baseline, and a bad value is one line', (t) => {
  const w = metricsWorld(t);
  silent(closerRun(w, [named('T1')]));
  assert.equal(baselineOf(w).since, START);
  const bare = metricsWorld(t);
  refusedWith(runMetrics(bare, closer(bare), { gate: 'closer' }), bothGaps(bare));
  const bad = metricsWorld(t);
  // The shipped settings enforce, so a session that only names the task is refused as well.
  refusedWith(runMetrics(bad, [named('T1')], { gate: 'closer:yesterday' }), ['task-close-check: unknown KAIZEN_METRICS_GATE value "closer:yesterday", using the shipped settings', ...bothGaps(bad)]);
});

test('closer mode: the shipped constant may hold closer', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-closer-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(path.dirname(script), '..', '..');
  for (const part of ['hooks', 'tools']) fs.cpSync(path.join(repo, part), path.join(tmp, part), { recursive: true, filter: (from) => !from.endsWith('.test.mjs') });
  const hook = path.join(tmp, 'hooks', 'task-close-check', 'task-close-check.mjs');
  const text = fs.readFileSync(hook, 'utf8');
  const swapped = text.replace("const METRICS_GATE = { mode: 'enforce',", "const METRICS_GATE = { mode: 'closer',");
  assert.notEqual(swapped, text);
  fs.writeFileSync(hook, swapped);
  const w = metricsWorld(t);
  const r = runMetrics(w, closer(w), { gate: null, hook });
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(metricsLog(w).map((x) => x.mode), ['closer', 'closer']);
  // As with the env value, a session that only names the task is not refused.
  const other = metricsWorld(t);
  silent(runMetrics(other, [opened, named('T1')], { gate: null, hook }));
  assert.deepEqual(metricsLog(other).map((x) => x.mode), ['closer', 'closer']);
});

test('closer mode: a worker pane is exempt', (t) => {
  const w = metricsWorld(t);
  silent(closerRun(w, closer(w), { env: { KAIZEN_ROLE: 'worker' } }));
  assert.deepEqual(metricsLog(w), []);
});

// The fixed word of a correction of the owner: a session on an item does not end its turn without the row that records it.
// Every text a person typed carries SECRET, so that each case also shows that the words are never printed or logged.
const SECRET = 'zebra-wording';
const typedAt = (minute, second = 0) => new Date(Date.UTC(2000, 0, 1, 12, minute, second)).toISOString();
const typedClock = (iso) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const correction = (mark = ':') => `corrección${mark} ${SECRET}`;
const userSays = (content, minute = 0, { origin = 'human', second = 0 } = {}) => JSON.stringify({
  type: 'user', timestamp: typedAt(minute, second), ...(origin ? { origin: { kind: origin } } : {}), message: { role: 'user', content },
});
// A message typed while the agent works.
const queuedSays = (prompt, minute = 0, { origin = 'human', second = 0 } = {}) => JSON.stringify({
  type: 'attachment', timestamp: typedAt(minute, second), attachment: { type: 'queued_command', ...(origin ? { origin: { kind: origin } } : {}), prompt },
});
const callOf = (id, name = 'Bash', command = 'node metrics.mjs record . owner-correction') => JSON.stringify({
  type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: name === 'Read' ? { file_path: command } : { command } }] },
});
const resultOf = (id, content, error) => JSON.stringify({
  type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(error === undefined ? {} : { is_error: error }) }] },
});
const shellRun = (id, content = 'recorded owner-correction', { name, error, command } = {}) => [callOf(id, name, command), resultOf(id, content, error)];

// An item of the session with no task, so that only this rule speaks.
const correctionWorld = (t) => metricsWorld(t, { rows: [] });
const correctionLine = (w, minute, item = slashed(w.dir)) => `task-close-check: owner correction of ${typedClock(typedAt(minute))} not recorded: run node '${METRICS_TOOL}' record '${item}' owner-correction task='<id>' 'note=<what was wrong and what is right>'`;
const GENERAL = "Use task='general' when it belongs to no task.";
const correctionLog = (w) => complianceLog(w).filter((x) => x.check === 'correction').map(({ time, ...rest }) => rest);
const unspoken = (w, r) => assert.doesNotMatch(`${r.stdout}${r.stderr}${fs.existsSync(w.log) ? fs.readFileSync(w.log, 'utf8') : ''}`, /zebra/);
// The Stop is refused with one line for each correction of those minutes, in that order.
const asksFor = (w, r, minutes, item) => {
  refusedWith(r, [...minutes.map((m) => correctionLine(w, m, item)), GENERAL, METRICS_LAST]);
  unspoken(w, r);
};
const asksNothing = (w, r) => {
  silent(r);
  unspoken(w, r);
  assert.deepEqual(correctionLog(w), []);
};

test('owner correction: the word followed by each mark, or ending its line, asks for its row', (t) => {
  const w = correctionWorld(t);
  const texts = [...[':', ',', '.', ';', '!', '-', '–', '—'].map((mark) => correction(mark)), `corrección\n${SECRET}`, `Corrección  - la tabla ${SECRET}`, 'corrección'];
  asksFor(w, runMetrics(w, texts.map((text, i) => userSays(text, i))), texts.map((_, i) => i));
});

test('owner correction: without the accent and in any letter case', (t) => {
  const w = correctionWorld(t);
  const texts = [`correccion: ${SECRET}`, `CORRECCIÓN: ${SECRET}`, `Correccion, ${SECRET}`, `cOrReCcIóN. ${SECRET}`];
  asksFor(w, runMetrics(w, texts.map((text, i) => userSays(text, i))), [0, 1, 2, 3]);
});

test('owner correction: a word right after, or a word before, asks for nothing', (t) => {
  const w = correctionWorld(t);
  const texts = [`Corrección de la tabla ${SECRET}`, `correcciones: ${SECRET}`, `la corrección: ${SECRET}`, `una corrección. ${SECRET}`, `correction: ${SECRET}`];
  asksNothing(w, runMetrics(w, texts.map((text, i) => userSays(text, i))));
});

test('owner correction: a message typed while the agent works asks for its row', (t) => {
  const w = correctionWorld(t);
  const calls = [queuedSays(correction(), 1), queuedSays([{ type: 'text', text: correction() + ' again' }, { type: 'image' }], 2)];
  asksFor(w, runMetrics(w, calls), [1, 2]);
});

test('owner correction: the same message in both places counts once when they are less than two minutes apart', (t) => {
  const near = correctionWorld(t);
  asksFor(near, runMetrics(near, [queuedSays(correction(), 1), userSays(`<system-reminder>\nnote\n</system-reminder>\n${correction()}`, 2, { second: 59 })]), [1]);
  const far = correctionWorld(t);
  asksFor(far, runMetrics(far, [queuedSays(correction(), 1), userSays(correction(), 3)]), [1, 3]);
  // Twice in one place is twice typed.
  const twice = correctionWorld(t);
  asksFor(twice, runMetrics(twice, [userSays(correction(), 1), userSays(correction(), 1, { second: 30 })]), [1, 1]);
});

test('owner correction: leading reminder and pasted blocks are skipped whole', (t) => {
  const reminder = `<system-reminder>\ncorrección: ${SECRET}\n</system-reminder>`;
  const pasted = `<pasted_content id="a0c6">\ncorrección: ${SECRET}\n</pasted_content id="a0c6">`;
  const w = correctionWorld(t);
  const blocks = [reminder, pasted, correction()].map((text) => ({ type: 'text', text }));
  asksFor(w, runMetrics(w, [userSays(`${reminder}\n\n${pasted}\n${correction()}`, 1), userSays(blocks, 5)]), [1, 5]);
  const none = correctionWorld(t);
  asksNothing(none, runMetrics(none, [
    userSays(`${pasted}\nread this ${SECRET}`, 1),
    userSays(`<pasted_content id="a0c6">\n${correction()}`, 2),
    userSays(`<pasted_content id="a0c6">\nx\n</pasted_content id="b1">\n${correction()}`, 3),
    userSays(reminder, 4),
  ]));
});

test('owner correction: a message of another session, a task notice or a skill text asks for nothing', (t) => {
  const w = correctionWorld(t);
  asksNothing(w, runMetrics(w, [
    userSays(correction(), 1, { origin: 'peer' }),
    userSays(correction(), 2, { origin: 'task-notification' }),
    userSays(correction(), 3, { origin: null }),
    queuedSays(correction(), 4, { origin: 'peer' }),
    queuedSays(correction(), 5, { origin: null }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: correction() }] } }),
    ...shellRun('c1', correction()),
  ]));
});

test('owner correction: two corrections and one row leave the newer one open', (t) => {
  const w = correctionWorld(t);
  asksFor(w, runMetrics(w, [userSays(correction(), 1), userSays(correction('.'), 2), ...shellRun('r1')]), [2]);
  const later = correctionWorld(t);
  asksFor(later, runMetrics(later, [userSays(correction(), 1), ...shellRun('r1'), userSays(correction('.'), 2)]), [2]);
  const both = correctionWorld(t);
  asksNothing(both, runMetrics(both, [userSays(correction(), 1), userSays(correction('.'), 2), ...shellRun('r1', 'recorded owner-correction\nrecorded owner-correction')]));
});

test('owner correction: a row recorded before it does not answer it', (t) => {
  const before = correctionWorld(t);
  asksFor(before, runMetrics(before, [...shellRun('r1'), userSays(correction(), 1)]), [1]);
  // The call was made before the message, its result arrived after it.
  const running = correctionWorld(t);
  asksFor(running, runMetrics(running, [callOf('r1'), queuedSays(correction(), 1), resultOf('r1', 'recorded owner-correction')]), [1]);
});

test('owner correction: a search that only names the words does not answer it', (t) => {
  const w = correctionWorld(t);
  const found = 'tools/metrics/ledger.mjs:458:    console.log(`recorded owner-correction`);\n12:recorded owner-correction\nrecorded owner-correction rows: 0';
  asksFor(w, runMetrics(w, [userSays(correction(), 1), ...shellRun('s1', found, { command: 'grep -rn "recorded owner-correction" .' }), ...shellRun('s2', 'recorded owner-correction', { name: 'Read', command: '/items/notes.txt' })]), [1]);
});

test('owner correction: a row that another session wrote answers nothing here', (t) => {
  const w = correctionWorld(t);
  fs.appendFileSync(ledgerFile(w.dir), `${JSON.stringify(ledgerRow('owner-correction', 'T1', { note: SECRET }))}\n`);
  asksFor(w, runMetrics(w, [userSays(correction(), 1)]), [1]);
});

test('owner correction: with every correction recorded after it the hook is silent', (t) => {
  const w = correctionWorld(t);
  asksNothing(w, runMetrics(w, [
    userSays(correction(), 1),
    ...shellRun('r1', 'recorded owner-correction\r\n', { error: false }),
    queuedSays(correction('.'), 2),
    ...shellRun('r2', [{ type: 'text', text: 'ok\nrecorded owner-correction' }], { name: 'PowerShell' }),
  ]));
});

test('owner correction: log mode writes one line for each correction and day, and off does nothing', (t) => {
  const calls = [userSays(correction(), 1), userSays(correction('.'), 1, { second: 20 }), userSays(correction(), 7)];
  onOneDay(() => {
    const w = correctionWorld(t);
    // The line of the transcript: after the first one and the three skill calls.
    const row = (iso, minute, line) => ({ mode: 'log', item: ALPHA, task: '-', check: 'correction', detail: `${correctionLine(w, minute)} (typed ${iso}, line ${line})`, session: 'sess-1', refused: false });
    const want = [row(typedAt(1), 1, 5), row(typedAt(1, 20), 1, 6), row(typedAt(7), 7, 7)];
    for (let stop = 0; stop < 2; stop++) {
      const r = runMetrics(w, calls, { gate: 'log' });
      silent(r);
      unspoken(w, r);
      assert.deepEqual(correctionLog(w), want);
    }
  });
  for (const options of [{ gate: 'off' }, { env: { KAIZEN_COMPLIANCE: 'off' } }]) {
    const off = correctionWorld(t);
    asksNothing(off, runMetrics(off, calls, options));
  }
});

test('owner correction: closer mode refuses the session, with the metrics rows and one closing line', (t) => {
  const w = metricsWorld(t);
  const r = runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done')), saved, userSays(correction(), 1)], { gate: 'closer' });
  refusedWith(r, [noEstimate(w), noAudit(w), correctionLine(w, 1), GENERAL, METRICS_LAST]);
  unspoken(w, r);
  const alone = correctionWorld(t);
  asksFor(alone, runMetrics(alone, [userSays(correction(), 1)], { gate: 'closer' }), [1]);
});

test('owner correction: several items leave the folder to fill in, and no item only logs', (t) => {
  const two = correctionWorld(t);
  two.item('002 - Beta', { sessions: ['sess-1'] });
  asksFor(two, runMetrics(two, [userSays(correction(), 1)]), [1], '<item folder>');
  const none = correctionWorld(t);
  const r = runMetrics(none, [userSays(correction(), 1)], { extra: { session_id: 'sess-9' } });
  silent(r);
  unspoken(none, r);
  assert.deepEqual(correctionLog(none), [{ mode: 'enforce', item: '-', task: '-', check: 'correction', detail: `${correctionLine(none, 1, '<item folder>')} (typed ${typedAt(1)}, line 5)`, session: 'sess-9', refused: false }]);
});

test('owner correction: a worker pane is exempt, a second stop only prints and an unreadable transcript refuses nothing', (t) => {
  const worker = correctionWorld(t);
  asksNothing(worker, runMetrics(worker, [userSays(correction(), 1)], { env: { KAIZEN_ROLE: 'worker' } }));
  const again = correctionWorld(t);
  const second = runMetrics(again, [userSays(correction(), 1)], { extra: { stop_hook_active: true } });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(rawLines(second), [correctionLine(again, 1), GENERAL, METRICS_LAST]);
  unspoken(again, second);
  const gone = correctionWorld(t);
  const r = runMetrics(gone, [], { extra: { transcript_path: path.join(gone.base, 'missing.jsonl') } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /cannot read the transcript/);
  assert.doesNotMatch(r.stderr, /owner correction/);
});

test('owner correction: the row it records does not open an exempt task, with a baseline and without', (t) => {
  const rowAfter = at(AFTER, ledgerRow('owner-correction', 'T1', { note: SECRET }));
  const calls = [named('T1'), userSays(correction(), 1), ...shellRun('r1')];
  const kept = metricsWorld(t, { ledger: [closedBefore()] });
  silent(stopAt(kept));
  fs.appendFileSync(ledgerFile(kept.dir), `${JSON.stringify(rowAfter)}\n`);
  asksNothing(kept, stopAt(kept, calls));
  // No measure row: the world would date one after the start, and any such row is work on the task.
  const first = metricsWorld(t, { ledger: [closedBefore(), rowAfter], measures: false });
  asksNothing(first, stopAt(first, calls));
  assert.deepEqual(baselineOf(first).done, { T1: 1 });
  assert.deepEqual([...metricsLog(kept), ...metricsLog(first)], []);
});

// A second item of the session, and a shell call with the folder it ran in.
const BETA = '002 - Beta';
const betaWith = (w, ...ids) => {
  const dir = w.item(BETA, { rows: ids.map((id) => mrow(id, 'done')), sessions: ['sess-1'] });
  for (const id of ids) fs.writeFileSync(path.join(dir, `${id}-plan.md`), planOf(id));
  return dir;
};
const shellIn = (cwd, command) => JSON.stringify({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });

test('closing call: a shell close in one item closes no task of another, for the close steps and for closer mode', (t) => {
  const byName = 'node board.mjs "001 - Alpha/STATUS.md" T1 T7 done';
  const plain = 'node board.mjs STATUS.md T1 T7 done';
  const world = () => {
    const w = stepsWorld(t, { rows: [mrow('T1', 'done')] });
    return { ...w, beta: betaWith(w, 'T7') };
  };
  for (const call of [(w) => shellCall(byName), (w) => shellIn(w.beta, byName), (w) => shellIn(w.dir, plain)]) {
    const w = world();
    assert.deepEqual(context(runSteps(w, [opened, call(w)])), [runLine(w), verifyLine(), tableLine(), docsLine()]);
    const refused = closerRun(world(), [opened, shellCall(byName)]);
    assert.equal(refused.status, 2, refused.stderr);
    assert.doesNotMatch(refused.stderr, / in 002 - Beta missing/);
    assert.match(refused.stderr, / metrics of T1 in 001 - Alpha missing/);
  }
  // Run in the folder of the other item, the call is of that item alone.
  const w = world();
  const refused = closerRun(w, [opened, shellIn(w.beta, plain)]);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, / metrics of T7 in 002 - Beta missing/);
  assert.doesNotMatch(refused.stderr, / in 001 - Alpha missing/);
});

test('closing call: two items closed in one session get a validator line each and share the skill lines', (t) => {
  const w = stepsWorld(t, { rows: [mrow('T1', 'done')] });
  const beta = betaWith(w, 'T7');
  const lines = context(runSteps(w, [opened, shellCall('node board.mjs "001 - Alpha/STATUS.md" T1 done; node board.mjs "002 - Beta/STATUS.md" T7 done')]));
  const betaLine = `close steps: T7: run-validator: its validator is not recorded as passed, so run node '${RUN_TOOL}' '${slashed(beta)}' 'T7'`;
  assert.deepEqual(lines, [runLine(w), betaLine, verifyLine('T1, T7'), tableLine('T1, T7'), docsLine('T1, T7')]);
});

test('closing call: a read behind cd, a loop or a discarded stream refuses nobody in closer mode', (t) => {
  for (const command of ['cd items && grep "T1.*done" STATUS.md', 'grep "T1 .*done" STATUS.md 2>/dev/null', 'for t in T1 T2; do grep "$t " STATUS.md; done', 'grep -E "T1.*git.*done" STATUS.md']) {
    const w = metricsWorld(t);
    silent(closerRun(w, [opened, shellCall(command)]));
  }
});

test('closing call: the session began at the first time of its transcript, not at a later one', (t) => {
  const between = '2026-12-22T12:30:00.000Z';
  const w = stepsWorld(t, { ledger: [at(between, ledgerRow('close', 'T1'))] });
  const later = JSON.stringify({ type: 'user', timestamp: LATER, message: { role: 'user', content: 'on' } });
  assert.deepEqual(context(runSteps(w, [opened, later, closedBy(w), saved])), openSteps(w));
});

test('closing call: a skill called with the prefix of its plugin is its trace', (t) => {
  const w = stepsWorld(t, { rows: [mrow('T1', 'done')] });
  runRecord(w, 'T1', 'PASS');
  const skills = ['superpowers:verification-before-completion', 'kaizen:table-tasks', 'kaizen:docs'].map((s) => skillCall(s));
  assert.deepEqual(context(runSteps(w, [...closer(w), ...skills])), []);
});

test('closing call: a file of the records folder that is not .txt is no record', (t) => {
  const passing = stepsWorld(t);
  runRecord(passing, 'T1', 'PASS');
  const folder = path.join(passing.dir, 'validator-runs');
  fs.copyFileSync(path.join(folder, 'T1-plan.T1.txt'), path.join(folder, 'T1-plan.T1.txt.77.tmp'));
  fs.writeFileSync(path.join(folder, 'T1-plan.T2.bak'), 'run-validator: T1-plan.md T2\nverdict: FAIL\n');
  assert.deepEqual(context(runSteps(passing)), [verifyLine(), tableLine()]);
  const none = stepsWorld(t);
  runRecord(none, 'T1', 'PASS');
  fs.renameSync(path.join(none.dir, 'validator-runs', 'T1-plan.T1.txt'), path.join(none.dir, 'validator-runs', 'T1-plan.T1.md'));
  assert.deepEqual(context(runSteps(none)), openSteps(none));
});

test('closing call: a record of another plan whose name starts the same is no trace', (t) => {
  const stale = stepsWorld(t);
  runRecord(stale, 'T1', 'PASS', { plan: 'T1-plan.old' });
  assert.deepEqual(context(runSteps(stale)), openSteps(stale));
  // An old FAIL beside the PASS of the plan itself names nothing, and the line holds the path of the plan in a real record.
  const own = stepsWorld(t);
  runRecord(own, 'T1', 'FAIL', { plan: 'T1-plan.old' });
  fs.writeFileSync(path.join(own.dir, 'validator-runs', 'T1-plan.T1.txt'), `run-validator: ${path.join(own.dir, 'T1-plan.md')} T1\r\nexit: 0\r\nverdict: PASS\r\n--- output\r\n`);
  assert.deepEqual(context(runSteps(own)), [verifyLine(), tableLine()]);
});

test('closing call: only the text of a Stop hook counts as already said', (t) => {
  const quoted = (hookEvent) => JSON.stringify({ type: 'attachment', timestamp: LATER, attachment: { type: 'hook_additional_context', hookEvent, content: [tableLine('T9')] } });
  const w = stepsWorld(t);
  for (const event of ['UserPromptSubmit', 'SessionStart', 'SubagentStop']) assert.deepEqual(context(runSteps(w, [opened, quoted(event), closedBy(w), saved])), openSteps(w), event);
  for (const event of ['Stop', undefined]) assert.deepEqual(context(runSteps(w, [opened, quoted(event), closedBy(w), saved])), [runLine(w), verifyLine()], String(event));
});

test('after the audit: a recorder line answers a correction also when its call ended in an error', (t) => {
  const w = correctionWorld(t);
  asksNothing(w, runMetrics(w, [userSays(correction(), 1), ...shellRun('r1', 'Exit code 3\nrecorded owner-correction', { error: true })]));
});

test('after the audit: the output of the real recorder answers a correction', (t) => {
  const w = correctionWorld(t);
  const recorder = spawnSync(process.execPath, [METRICS_TOOL, 'record', w.dir, 'owner-correction', 'task=T1', 'note=wrong and right'], { encoding: 'utf8' });
  assert.equal(recorder.status, 0, recorder.stderr);
  asksNothing(w, runMetrics(w, [userSays(correction(), 1), ...shellRun('r1', recorder.stdout)]));
});

const ofSession = (sessionId, line) => JSON.stringify({ ...JSON.parse(line), sessionId });

test('after the audit: a message, a call and a result of another session are not read for a correction', (t) => {
  const message = correctionWorld(t);
  asksNothing(message, runMetrics(message, [ofSession('other', userSays(correction(), 1)), ofSession('other', queuedSays(correction('.'), 2))]));
  const own = correctionWorld(t);
  asksFor(own, runMetrics(own, [ofSession('sess-1', userSays(correction(), 1))]), [1]);
  const [call, result] = shellRun('r1');
  for (const lines of [[ofSession('other', call), result], [call, ofSession('other', result)]]) {
    const w = correctionWorld(t);
    asksFor(w, runMetrics(w, [userSays(correction(), 1), ...lines]), [1]);
  }
});

const loggedAs = (w, check) => complianceLog(w).filter((x) => x.check === check).map((x) => [x.session, x.refused]);

test('after the audit: the log rows of the metrics rule tell the session and whether it was refused', (t) => {
  const w = metricsWorld(t, { ledger: [{ kind: 'session', time: stamp, id: 'sess-2' }] });
  const other = { extra: { session_id: 'sess-2' } };
  silent(closerRun(w, [named('T1')]));
  assert.deepEqual(loggedAs(w, 'metrics'), [['sess-1', false], ['sess-1', false]]);
  // A second session, refused for the same gaps, gets rows of its own, once.
  for (let stop = 0; stop < 2; stop++) assert.equal(closerRun(w, closer(w), other).status, 2);
  assert.deepEqual(loggedAs(w, 'metrics').slice(2), [['sess-2', true], ['sess-2', true]]);
  // With stop_hook_active nothing is refused, and log mode refuses nobody.
  const again = metricsWorld(t);
  closerRun(again, closer(again), { extra: { stop_hook_active: true } });
  assert.deepEqual(loggedAs(again, 'metrics'), [['sess-1', false], ['sess-1', false]]);
  const logged = metricsWorld(t);
  runMetrics(logged, closer(logged), { gate: 'log' });
  assert.deepEqual(loggedAs(logged, 'metrics'), [['sess-1', false], ['sess-1', false]]);
});

test('after the audit: the log row of a correction tells the session and whether it was refused', (t) => {
  for (const [gate, extra, refused] of [['closer', {}, true], ['enforce', {}, true], ['log', {}, false], ['closer', { stop_hook_active: true }, false]]) {
    const w = correctionWorld(t);
    runMetrics(w, [userSays(correction(), 1)], { gate, extra });
    assert.deepEqual(loggedAs(w, 'correction'), [['sess-1', refused]], gate);
  }
});

test('after the audit: corrections typed at the same time or with no time are a log line each, told by their place', (t) => {
  const timeless = userSays(correction(), 1).replace(/"timestamp":"[^"]*",/, '');
  for (const calls of [[userSays(correction(), 1), userSays(correction('.'), 1)], [timeless, timeless]]) {
    const w = correctionWorld(t);
    runMetrics(w, calls, { gate: 'log', traced: false });
    const places = complianceLog(w).filter((x) => x.check === 'correction').map((x) => /[( ]line (\d+)\)$/.exec(x.detail)?.[1]);
    assert.deepEqual(places, ['2', '3']);
    unspoken(w, runMetrics(w, calls, { gate: 'log', traced: false }));
    assert.equal(complianceLog(w).length, 2);
  }
});

test('after the audit: a failure of the correction step is one line with no words of the message', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-correction-fail-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(path.dirname(script), '..', '..');
  for (const part of ['hooks', 'tools']) fs.cpSync(path.join(repo, part), path.join(tmp, part), { recursive: true, filter: (from) => !from.endsWith('.test.mjs') });
  fs.writeFileSync(path.join(tmp, 'tools', 'compliance', 'corrections.mjs'), `export const openCorrections = (typed) => { throw Object.assign(new Error(String(typed[0].content)), { code: 'EBOOM' }); };\n`);
  const w = correctionWorld(t);
  const r = runMetrics(w, [userSays(correction(), 1)], { hook: path.join(tmp, 'hooks', 'task-close-check', 'task-close-check.mjs') });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rawLines(r), ['task-close-check: the owner corrections were not checked: EBOOM']);
  unspoken(w, r);
});

test('closing call: one plan file that names two closed tasks is the plan of both', (t) => {
  const w = stepsWorld(t, { plan: false, rows: [mrow('T1', 'done'), mrow('T2', 'done'), mrow('T3', 'pending')] });
  fs.writeFileSync(path.join(w.dir, 'T1 and T2 plan.md'), planOf('T1'));
  assert.deepEqual(context(runSteps(w, [...closer(w), closedBy(w, 'T2'), saved])), [runLine(w), runLine(w, 'T2'), verifyLine('T1, T2'), tableLine('T1, T2')]);
});

// With no variable set, the constant in the hook file says how the metrics rule ships: its mode and its start time, which an
// item with no baseline gets. The times of these cases are fixed, one minute on each side of that start.
const SHIPPED_SINCE = '2026-12-29T00:00:00-05:00';
const closedAt = (time) => at(time, ledgerRow('close', 'T1'));
// The session turned the row of T1 to done, so it worked on it.
const shippedRun = (w, options = {}) => runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done')), saved], { gate: null, ...options });

test('shipped gate: with no variable set, an owned incomplete task done after the start exits 2', (t) => {
  const w = metricsWorld(t, { ledger: [closedAt('2026-12-29T00:01:00-05:00')] });
  refusedWith(shippedRun(w), bothGaps(w));
  assert.deepEqual(metricsLog(w), [metricsRow('enforce', noEstimate(w), 'T1', true, 'edit'), metricsRow('enforce', noAudit(w), 'T1', true, 'edit')]);
  assert.equal(baselineOf(w).since, SHIPPED_SINCE);
});

test('shipped gate: with no variable set, a task the baseline exempts exits 0', (t) => {
  // Closed before the start and no later row: nothing was recorded then, and nothing is asked for now.
  const w = metricsWorld(t, { ledger: [closedAt('2026-12-28T23:59:00-05:00')], measures: false });
  silent(shippedRun(w));
  assert.deepEqual(metricsLog(w), []);
  assert.deepEqual(baselineOf(w), { since: SHIPPED_SINCE, done: { T1: 1 }, open: {}, reopened: {} });
});

test('shipped gate: KAIZEN_METRICS_GATE=off exits 0', (t) => {
  const w = metricsWorld(t, { ledger: [closedAt('2026-12-29T00:01:00-05:00')] });
  silent(shippedRun(w, { gate: 'off' }));
  assert.deepEqual(metricsLog(w), []);
});

// A transcript also keeps what was sent to the model, as `api-request-blob` entries: earlier calls and results again, on a later
// line and with no working folder. The hook reads none of them.
const copyOf = (entry) => JSON.stringify({ type: 'api-request-blob', sessionId: 'sess-1', hash: 'h', message: JSON.parse(entry).message });

test('after the audit: a call run in the folder of another item, with its copy, closes nothing here in closer mode', (t) => {
  const w = stepsWorld(t, { rows: [mrow('T1', 'done')] });
  const call = shellIn(betaWith(w, 'T7'), 'node board.mjs STATUS.md T1 T7 done');
  const refused = closerRun(w, [opened, call, copyOf(call)]);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, / metrics of T7 in 002 - Beta missing/);
  assert.doesNotMatch(refused.stderr, / in 001 - Alpha missing/);
});

test('after the audit: two corrections and one recorder line with its copy: the second is still asked for', (t) => {
  const w = correctionWorld(t);
  const [call, result] = shellRun('c1');
  asksFor(w, runMetrics(w, [userSays(correction(), 1), userSays(correction(), 2), call, result, copyOf(call), copyOf(result)]), [2]);
});

test('after the audit: a correction, its record and a second correction, then the copies: the second is asked for', (t) => {
  const w = correctionWorld(t);
  const [call, result] = shellRun('c1');
  asksFor(w, runMetrics(w, [userSays(correction(), 1), call, result, userSays(correction(), 2), copyOf(call), copyOf(result)]), [2]);
});

test('after the audit: a relative plan approved in the folder of its call, with a copy of the call, is not named', (t) => {
  const w = planWorld(t);
  approvedList(w, [entryOf(`${slashed(w.base)}/sub/plan.md`)]);
  const call = shellIn(path.join(w.base, 'sub'), ESTIMATE);
  assert.deepEqual(context(runSteps(w, [opened, call, copyOf(call)])), []);
});

// Two items may hold a task of the same id: a call is work on the items it names, or else on the item whose folder it ran in.
const sameIdWorld = (t) => { const w = metricsWorld(t); return { ...w, beta: betaWith(w, 'T1') }; };
const agentBrief = (prompt) => toolUse('Agent', { description: 'work', prompt });
const calledIn = (cwd, name, input) => JSON.stringify({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });
// The items the Stop refused, and how the session owns the row of each item, as the log tells it.
const refusedItems = (r) => [...new Set([...r.stderr.matchAll(/ metrics of \S+ in (.+?) missing:/g)].map((m) => m[1]))].sort();
const ownedBy = (w, item = ALPHA) => [...new Set(metricsLog(w).filter((x) => x.item === item).map((x) => `${x.owned} ${x.refused}`))];

test('own item: a shell call, an Agent brief and an edit for one item refuse nothing in the other with the same id', (t) => {
  const calls = [
    ['named', () => shellCall('node board.mjs "001 - Alpha/STATUS.md" T1 pending')],
    ['named', (w) => agentBrief(`Set T1 in ${w.status}`)],
    ['named', (w) => toolUse('Write', { file_path: path.join(w.dir, 'notes.md'), content: 'T1: see STATUS.md' })],
    ['edit', (w) => editOf(w, mrow('T1', 'pending'), mrow('T1', 'done'))],
  ];
  for (const [owned, call] of calls) {
    const w = sameIdWorld(t);
    refusedWith(runMetrics(w, [call(w), saved]), bothGaps(w));
    assert.deepEqual(ownedBy(w), [`${owned} true`]);
    assert.deepEqual(ownedBy(w, BETA), ['none false']);
  }
});

test('own item: a call that names no item counts for the item whose folder it ran in, and one that names an item for that one', (t) => {
  const write = 'node board.mjs STATUS.md T1 pending';
  const cases = [
    [BETA, (w) => shellIn(w.beta, write)],
    [BETA, (w) => calledIn(path.join(w.beta, 'audits'), 'Agent', { prompt: 'Set T1 pending in STATUS.md' })],
    [ALPHA, (w) => shellIn(w.dir, write)],
    [BETA, (w) => shellIn(w.dir, `node board.mjs "${BETA}/STATUS.md" T1 pending`)],
  ];
  for (const [item, call] of cases) {
    const w = sameIdWorld(t);
    const r = runMetrics(w, [call(w)]);
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual(refusedItems(r), [item]);
  }
  // A call that names both items, or names none and ran in no item, counts for each.
  for (const call of [(w) => shellIn(w.beta, `grep -l T1 "${ALPHA}/STATUS.md" "${BETA}/STATUS.md" > found.txt`), (w) => shellIn(w.base, write), () => shellCall(write)]) {
    const w = sameIdWorld(t);
    assert.deepEqual(refusedItems(runMetrics(w, [call(w)])), [ALPHA, BETA]);
  }
});

test('own item: a call run in the folder of an item outside the session counts for that item alone, in every mode', (t) => {
  for (const parent of ['', 'items-resolved']) {
    const w = stepsWorld(t, { rows: [mrow('T1', 'done')] });
    const gamma = w.item('003 - Gamma', { rows: [mrow('T1', 'done')], parent: path.join(w.root, parent) });
    const call = shellIn(gamma, 'node board.mjs STATUS.md T1 done');
    for (const gate of ['enforce', `closer:${START}`]) {
      silent(runMetrics(w, [opened, call], { gate }));
    }
    assert.deepEqual(ownedBy(w), ['none false'], parent);
    assert.deepEqual(context(runSteps(w, [opened, call])), [], parent);
  }
});

test('own item: a read of the board is no work, and an Agent brief that names the task and the board still is', (t) => {
  const reads = [
    shellCall('grep -n "T1" STATUS.md'),
    shellCall('cat STATUS.md | grep T1 2>/dev/null'),
    shellCall('Get-Content STATUS.md | Select-String T1', 'PowerShell'),
    toolUse('Read', { file_path: '/items/T1/STATUS.md' }),
    toolUse('Grep', { pattern: 'T1', path: 'STATUS.md' }),
    toolUse('Glob', { pattern: 'T1/STATUS.md' }),
  ];
  for (const call of reads) {
    const w = metricsWorld(t);
    silent(runMetrics(w, [call]));
    assert.deepEqual(ownedBy(w), ['none false'], call);
  }
  for (const call of [agentBrief('Read STATUS.md and report on T1'), shellCall('grep -n T1 STATUS.md; node board.mjs STATUS.md T1 pending')]) {
    const w = metricsWorld(t);
    refusedWith(runMetrics(w, [...reads, call]), bothGaps(w));
    assert.deepEqual(ownedBy(w), ['named true'], call);
  }
});

test('own item: the log row of a gap says how the session owns the task', (t) => {
  const edit = (w) => editOf(w, mrow('T1', 'pending'), mrow('T1', 'done'));
  const brief = () => agentBrief('Read STATUS.md and report on T1');
  const cases = [
    ['edit true', (w) => [edit(w), brief()], 'enforce'],
    ['edit false', (w) => [edit(w)], 'log'],
    ['named false', () => [brief()], 'log'],
    ['closed true', (w) => [opened, edit(w)], `closer:${START}`],
    ['none false', () => [opened, brief()], `closer:${START}`],
  ];
  for (const [owned, calls, gate] of cases) {
    const w = metricsWorld(t);
    runMetrics(w, calls(w), { gate });
    assert.deepEqual(ownedBy(w), [owned], gate);
  }
  const lost = metricsWorld(t);
  runMetrics(lost, [], { input: { ...lost.input(), transcript_path: path.join(lost.base, 'gone.jsonl') } });
  assert.deepEqual(ownedBy(lost), ['unknown false']);
});

test('own item: how the session owns the task is no part of the once-a-day key of a log row', (t) => {
  const w = metricsWorld(t);
  runMetrics(w, [agentBrief('Read STATUS.md and report on T1')], { gate: 'log' });
  runMetrics(w, [editOf(w, mrow('T1', 'pending'), mrow('T1', 'done'))], { gate: 'log' });
  assert.deepEqual(metricsLog(w).map((x) => x.owned), ['named', 'named']);
});

// A copy of what was sent to the model holds an edit of the board or a memory save again, on a later line.
const stopWithCopy = (t, calls, copied) => {
  const s = scenario(t, { rows: [done], reports: ['T1-validator.md', 'T1-codex.md'], calls });
  const lines = fs.readFileSync(s.input.transcript_path, 'utf8').split('\n').filter(Boolean);
  // The first line is the message of the user, so the n-th call stands at line n.
  fs.appendFileSync(s.input.transcript_path, `${copyOf(lines[copied])}\n`);
  return { s, r: run(s.input) };
};

test('own item: a copy of the board edit after the memory save asks for no second save', (t) => {
  silent(stopWithCopy(t, ['edit', 'save'], 1).r);
});

test('own item: a copy of a memory save older than the board edit is no save of that edit', (t) => {
  const { s, r } = stopWithCopy(t, ['save', 'edit'], 1);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(rawLines(r).includes(`${s.status}: no mcp__engram__mem_save call after the last STATUS.md edit`), r.stderr);
});

test('own item: the id of a sealed finding is shown by the rule for a report value', (t) => {
  const id = `U${'1'.repeat(70)}`;
  const w = gateWorld(t, { reports: { ...BOTH, 'T1-verdicts-r1.md': verdicts(`${id} CONFIRMED validator:F2`) } });
  appendLedger(w, auditRow('validator', 1));
  const r = runGate(w);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(gateOnly(r).includes(refusedLine('T1', `the ledger already holds audit rows for round 1 without finding '${id.slice(0, 40)}'`)), r.stderr);
});

test('main thread: with no lane reader the close hook says so in one line and goes on', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const here = path.dirname(script);
  fs.cpSync(path.join(here, '..'), path.join(tmp, 'hooks'), { recursive: true });
  fs.cpSync(path.join(here, '..', '..', 'tools'), path.join(tmp, 'tools'), { recursive: true });
  fs.rmSync(path.join(tmp, 'hooks', 'lib', 'lane.mjs'));
  const file = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(file, [LANE, commitLine(), textLine('Done.')].join('\n') + '\n');
  const env = { ...process.env, ...homed, KAIZEN_GUARD_HOME: path.join(tmp, 'home'), KAIZEN_COMPLIANCE: 'enforce' };
  delete env.KAIZEN_ITEMS_ROOT;
  const r = spawnSync(process.execPath, [path.join(tmp, 'hooks', 'task-close-check', 'task-close-check.mjs')], { input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file, cwd: tmp }), encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(r).filter((l) => l.startsWith('task-close-check: cannot load the lane reader: ')).length, 1, r.stderr);
  assert.equal(lines(r).length, 1, r.stderr);
});

// The measure the hook starts by itself, a process that outlives the Stop: each case waits for it to end before its folders go.
const SELF = fileURLToPath(new URL('./self-measure.mjs', import.meta.url));
// Loaded in every node process of such a case. In a run of the measure alone it notes the start, the end and the process that
// asked for it, and holds the run while the gate file is not there.
const WATCH = `import fs from 'node:fs';
if (process.argv[2] === 'measure') {
  const note = (what) => fs.appendFileSync(process.env.SELF_RUNS, JSON.stringify({ what, task: process.argv[5], pid: process.pid, parent: process.ppid }) + '\\n');
  note('start');
  process.on('exit', () => note('end'));
  const limit = Date.now() + 60000;
  while (!fs.existsSync(process.env.SELF_GATE) && Date.now() < limit) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor(check, what) {
  const limit = Date.now() + 60000;
  while (!check()) {
    assert.ok(Date.now() < limit, `waited a minute for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const jsonLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const markerDir = (w) => path.join(w.home, 'state', 'self-measure');
const markerNames = (w) => (fs.statSync(markerDir(w), { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(markerDir(w)) : []);
// How each marker says its measure ended; a line read while it is written says nothing yet.
const endsOf = (w) => markerNames(w).map((n) => { try { return jsonLines(path.join(markerDir(w), n)).at(-1)?.end; } catch { return undefined; } });
const measuresOf = (w) => ledgerOf(w.dir).filter((x) => x.kind === 'measure');
const selfFailures = (file) => jsonLines(file).filter((x) => x.check === 'self-measure').map(({ time, ...rest }) => rest);

// A world whose done tasks lack their measure alone: every other row, the close row of their end and no Codex report, which
// would make the measure ask for a codex row. held: a measure waits until finished() lets it go.
function selfWorld(t, { ids = ['T1'], ledger = [], codex = false, held = false, closed = true } = {}) {
  let finished;
  // Registered before the folders of the world, so that it runs while they are still there.
  t.after(() => finished?.());
  const all = ids.flatMap((id) => [taskEntry(id), auditEntry(id), at(AFTER, ledgerRow('lesson', id, { note: 'dropped:a one-off slip' })), ...(closed ? [ledgerRow('close', id)] : [])]);
  const w = metricsWorld(t, { rows: ids.map((id) => mrow(id, 'done')), lessons: false, measures: false, ledger: [...all, ...ledger] });
  if (!codex) for (const id of ['T1', 'T2']) fs.rmSync(path.join(w.dir, 'audits', `${id}-codex.md`));
  const runs = path.join(w.base, 'runs.jsonl');
  const gate = path.join(w.base, 'go');
  const watch = path.join(w.base, 'watch.mjs');
  fs.writeFileSync(watch, WATCH);
  if (!held) fs.writeFileSync(gate, '');
  const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(watch).href}`, SELF_RUNS: runs, SELF_GATE: gate };
  const seen = () => jsonLines(runs);
  const stop = (calls = ids.map((id) => named(id)), options = {}) => runMetrics(w, calls, { ...options, env: { ...env, ...options.env } });
  // Every measure started has ended, and the processes that ran it are gone.
  finished = async () => {
    fs.writeFileSync(gate, '');
    await waitFor(() => endsOf(w).every(Boolean), 'the end of each measure');
    await waitFor(() => seen().every((r) => !alive(r.pid) && !alive(r.parent)), 'the measure processes to end');
  };
  return { ...w, env, seen, stop, finished: () => finished() };
}

// The script run by itself, on a tool that stands for the metrics tool.
function measureRun(t, toolText, { ids = ['T1'], limitMs, log, started = minutesAgo(0), preload } = {}) {
  const dir = emptyDir(t);
  const tool = path.join(dir, 'tool.mjs');
  fs.writeFileSync(tool, toolText);
  const tasks = ids.map((id) => ({ item: ALPHA, dir, id, marker: path.join(dir, `${id}.marker`) }));
  for (const task of tasks) fs.writeFileSync(task.marker, `${JSON.stringify({ started })}\n`);
  const job = { log: log ?? path.join(dir, 'compliance.jsonl'), mode: 'log', tool, limitMs, tasks };
  const load = preload ? ['--import', pathToFileURL(preload).href] : [];
  const r = spawnSync(process.execPath, [...load, SELF, JSON.stringify(job)], { cwd: dir, encoding: 'utf8', timeout: 60000, env: { ...process.env, ...isolated } });
  return { r, dir, log: job.log, ends: tasks.map((task) => jsonLines(task.marker).at(-1).end) };
}

// A preload for the script run by itself: no process runs, and each run notes its time limit, takes a moment and gets the next
// of these answers.
function stubbedRuns(t, answers) {
  const dir = emptyDir(t);
  const [limits, preload] = ['limits', 'stub.mjs'].map((n) => path.join(dir, n));
  fs.writeFileSync(preload, `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const answers = ${JSON.stringify(answers)};
cp.spawnSync = (program, args, options) => {
  fs.appendFileSync(${JSON.stringify(limits)}, options.timeout + '\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  return answers.shift() ?? { status: 0 };
};
syncBuiltinESMExports();
`);
  return { preload, limits: () => fs.readFileSync(limits, 'utf8').split('\n').filter(Boolean).map(Number) };
}
const CHANGED_ANSWER = { status: 2, stderr: 'measure: the ledger changed while measuring T1: run the command again\n' };
// Loaded in a run of the measure alone: just before it takes the ledger lock another session adds its row, the first time or
// every time.
const otherSession = (w, { always }) => {
  const file = path.join(w.base, `other-session-${always}.mjs`);
  fs.writeFileSync(file, `import fs from 'node:fs';
import path from 'node:path';
if (process.argv[2] === 'measure') {
  const open = fs.openSync;
  fs.openSync = (file, flag, ...rest) => {
    if (flag === 'wx' && String(file).endsWith('ledger.lock') && (${always} || !fs.existsSync(${JSON.stringify(`${file}.done`)}))) {
      fs.writeFileSync(${JSON.stringify(`${file}.done`)}, '');
      fs.appendFileSync(path.join(path.dirname(file), 'ledger.jsonl'), JSON.stringify({ kind: 'session', time: new Date().toISOString(), id: 'sess-2' }) + '\\n');
    }
    return open(file, flag, ...rest);
  };
}
`);
  return { NODE_OPTIONS: `${w.env.NODE_OPTIONS} --import ${pathToFileURL(file).href}` };
};

test('self measure: a closed task that lacks only its measure is not refused, nothing is printed, and its measure row appears after the Stop', async (t) => {
  // In enforce and in log mode, and also at the Stop that follows a refusal.
  for (const options of [{}, { gate: 'log' }, { extra: { stop_hook_active: true } }]) {
    const w = selfWorld(t, { held: true });
    silent(w.stop(undefined, options));
    // The measure is still held: the hook did not wait for it.
    assert.deepEqual(measuresOf(w), []);
    assert.deepEqual(metricsLog(w), [metricsRow(options.gate ?? 'enforce', noMeasure(w), 'T1', false, 'named')]);
    await w.finished();
    assert.equal(measuresOf(w).length, 1, JSON.stringify(options));
    assert.deepEqual(endsOf(w), ['done']);
    assert.deepEqual(selfFailures(w.log), []);
    silent(w.stop());
  }

  // A row this session itself turned done, which the closer mode asks for too.
  for (const gate of ['enforce', 'closer']) {
    const w = selfWorld(t, { codex: true, ledger: [codexEntry()] });
    silent(w.stop([closedBy(w), saved], { gate }));
    await w.finished();
    assert.equal(measuresOf(w).length, 1, gate);
  }

  // Both folders given relative to where the hook runs. The hook is a copy in a folder of the world, so that a path read
  // from the folder of the copy stays among the temp folders.
  const w = selfWorld(t);
  const copy = path.join(w.base, 'tree');
  const repo = path.join(path.dirname(script), '..', '..');
  for (const part of ['hooks', 'tools']) fs.cpSync(path.join(repo, part), path.join(copy, part), { recursive: true, filter: (from) => !from.endsWith('.test.mjs') });
  const env = { KAIZEN_ITEMS_ROOT: path.basename(w.root), KAIZEN_GUARD_HOME: path.relative(w.base, w.home) };
  silent(w.stop(undefined, { env, cwd: w.base, hook: path.join(copy, 'hooks', 'task-close-check', 'task-close-check.mjs') }));
  await w.finished();
  assert.equal(measuresOf(w).length, 1);
  assert.deepEqual(endsOf(w), ['done']);
});

test('self measure: a measure older than the last audit row is taken again, and a second Stop meanwhile starts no second one', async (t) => {
  const w = selfWorld(t, { held: true, ledger: [at(AFTER, measureEntry())] });
  silent(w.stop());
  await waitFor(() => w.seen().length === 1, 'the measure to start');
  silent(w.stop());
  assert.deepEqual(metricsLog(w), [metricsRow('enforce', measureGap(w, 'the measure row is older than the last audit row'), 'T1', false, 'named')]);
  await w.finished();
  assert.deepEqual(w.seen().map((r) => r.what), ['start', 'end']);
  assert.equal(measuresOf(w).length, 2);
  silent(w.stop());
  // A later rework row makes another stale row, which is measured in its turn.
  appendLedger(w, { ...auditEntry(), time: new Date().toISOString() });
  silent(w.stop());
  await w.finished();
  assert.equal(measuresOf(w).length, 3);
  assert.equal(markerNames(w).length, 2);
  // So does a second done row under the same id, as the latest measure was taken before it.
  writeBoard(w, mrow('T1', 'done'), mrow('T1', 'done', 'second'));
  silent(w.stop());
  await w.finished();
  assert.equal(measuresOf(w).length, 4);
  assert.equal(markerNames(w).length, 3);
  // The name of a marker is of one item: the same folder reached through a link, and no other folder.
  const [link, other] = ['link', '002 - Beta'].map((name) => path.join(w.base, name));
  fs.symlinkSync(w.dir, link, 'junction');
  fs.mkdirSync(other);
  assert.equal(markerFile(w.home, link, 'T1', []), markerFile(w.home, w.dir, 'T1', []));
  assert.notEqual(markerFile(w.home, other, 'T1', []), markerFile(w.home, w.dir, 'T1', []));
});

test('self measure: a task that lacks another row too is refused with both lines and starts nothing', async (t) => {
  const w = metricsWorld(t, { lessons: false, measures: false, ledger: [taskEntry(), at(AFTER, ledgerRow('lesson', 'T1', { note: 'dropped:a one-off slip' }))] });
  refusedWith(runMetrics(w), [noAudit(w), noMeasure(w), METRICS_LAST]);
  // A marker is made before a measure starts, so with none there is no process.
  assert.deepEqual(markerNames(w), []);

  // With no close row the measure is not all the task lacks: it cannot be taken before that row is there.
  const open = selfWorld(t, { closed: false });
  refusedWith(open.stop(), [noMeasure(open), METRICS_LAST]);
  assert.deepEqual(markerNames(open), []);
  appendLedger(open, ledgerRow('close', 'T1'));
  silent(open.stop());
  await open.finished();
  assert.equal(measuresOf(open).length, 1);
});

test('self measure: a marker younger than 5 minutes holds the refusal, an older one brings it back with the command', (t) => {
  const w = selfWorld(t);
  const marker = markerOf(w);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  const write = (...entries) => fs.writeFileSync(marker, entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const refused = () => refusedWith(w.stop(), [noMeasure(w), METRICS_LAST]);
  const young = { started: minutesAgo(4) };
  write(young);
  silent(w.stop());
  write({ started: minutesAgo(6) });
  refused();
  // Once it names an end, that counts and its age does not.
  write(young, { end: 'failed', ended: minutesAgo(3) });
  refused();
  write(young, { end: 'done', ended: minutesAgo(3) });
  refused();
  // Ended after the ledger was read, so the row may be there now.
  write({ started: minutesAgo(6) }, { end: 'done', ended: later(60) });
  silent(w.stop());
  fs.writeFileSync(marker, 'half a li');
  refused();
  // Made a moment ago by another Stop and not written yet.
  fs.writeFileSync(marker, '');
  silent(w.stop());
  // Empty for too long, it was never written.
  fs.utimesSync(marker, new Date(minutesAgo(6)), new Date(minutesAgo(6)));
  refused();
  // A start ahead of the clock, as after a clock set back, holds no further than one behind it.
  write({ started: minutesAgo(-4) });
  silent(w.stop());
  write({ started: minutesAgo(-6) });
  refused();
  // An id the ledger does not accept has no measure to take.
  for (const id of ['untagged', 'T 1']) assert.equal(staleMeasure(id, { ledger: [], doneRows: 1 }), undefined, id);
  // No marker is taken a second time: nothing ran and no other one was made.
  assert.deepEqual(w.seen(), []);
  assert.deepEqual(markerNames(w), [path.basename(marker)]);
  fs.rmSync(marker);
});

test('self measure: a measure that fails leaves its error in the compliance log and the next Stop asks for the command at once', async (t) => {
  // A Codex report with no codex row: the measure refuses and asks for that row.
  const w = selfWorld(t, { codex: true });
  silent(w.stop());
  await w.finished();
  assert.deepEqual(endsOf(w), ['failed']);
  assert.deepEqual(selfFailures(w.log), [{ mode: 'enforce', item: ALPHA, task: 'T1', check: 'self-measure', detail: 'measure: no reason for null codexTokens: give --reason <field>=<text> for each' }]);
  refusedWith(w.stop(), [noMeasure(w), METRICS_LAST]);
  assert.equal(w.seen().filter((r) => r.what === 'start').length, 1);
  // A warning printed before the error does not take its place.
  const warned = selfWorld(t, { codex: true });
  fs.appendFileSync(ledgerFile(warned.dir), '{"kind":"tdd","ti\n');
  silent(warned.stop());
  await warned.finished();
  assert.deepEqual(selfFailures(warned.log).map((x) => x.detail), ['measure: no reason for null codexTokens: give --reason <field>=<text> for each']);
  const crash = (...printed) => `for (const line of ${JSON.stringify(printed)}) console.error(line);\nprocess.exit(1);\n`;
  for (const error of ['TypeError: boom', 'Error [ERR_MODULE_NOT_FOUND]: Cannot find a module']) {
    const run = measureRun(t, crash('measure: 1 damaged ledger line(s), not counted', 'node:internal/x:1', '  throw err;', error, '    at main'));
    assert.deepEqual(selfFailures(run.log).map((x) => x.detail), [error]);
  }

  // Another session that writes a row while the real tool measures: it measures once more, and tells the second failure.
  const once = selfWorld(t);
  silent(once.stop(undefined, { env: otherSession(once, { always: false }) }));
  await once.finished();
  assert.deepEqual([endsOf(once), measuresOf(once).length, selfFailures(once.log)], [['done'], 1, []]);
  assert.equal(once.seen().filter((r) => r.what === 'start').length, 2);
  const busy = selfWorld(t);
  silent(busy.stop(undefined, { env: otherSession(busy, { always: true }) }));
  await busy.finished();
  assert.deepEqual([endsOf(busy), measuresOf(busy).length], [['failed'], 0]);
  assert.deepEqual(selfFailures(busy.log).map((x) => x.detail), ['measure: the ledger changed while measuring T1: run the command again']);
  assert.equal(busy.seen().filter((r) => r.what === 'start').length, 2);

  // A long first line is cut and the lines after it are left out.
  const loud = "console.error('x'.repeat(500)); console.error('second line'); process.exit(1);\n";
  const cut = measureRun(t, loud);
  assert.equal(cut.r.status, 0, cut.r.stderr);
  assert.deepEqual(selfFailures(cut.log).map((x) => x.detail), ['x'.repeat(300)]);
  // A log that cannot be written changes nothing: here it is a folder.
  const unwritten = measureRun(t, loud, { log: emptyDir(t) });
  assert.deepEqual([unwritten.r.status, unwritten.r.stdout + unwritten.r.stderr, unwritten.ends], [0, '', ['failed']]);
});

test('self measure: a measure that hangs is ended at the limit and leaves no process', (t) => {
  const hang = "import fs from 'node:fs';\nfs.writeFileSync(`${process.argv[3]}/pid-${process.argv[5]}`, String(process.pid));\nsetInterval(() => {}, 1000);\n";
  const run = measureRun(t, hang, { ids: ['T1', 'T2'], limitMs: 10000 });
  assert.equal(run.r.status, 0, run.r.stderr);
  assert.deepEqual(run.ends, ['failed', 'failed']);
  for (const id of ['T1', 'T2']) assert.equal(alive(Number(fs.readFileSync(path.join(run.dir, `pid-${id}`), 'utf8'))), false, id);
  assert.deepEqual(selfFailures(run.log), ['T1', 'T2'].map((task) => ({ mode: 'log', item: ALPHA, task, check: 'self-measure', detail: 'ran over the limit of 10 s and was ended' })));
  // No file is left beside those of the case, the markers and the log.
  assert.deepEqual(fs.readdirSync(run.dir).sort(), ['T1.marker', 'T2.marker', 'compliance.jsonl', 'pid-T1', 'pid-T2', 'tool.mjs']);
  // A job it cannot read ends it at once.
  for (const job of [[], ['not json'], ['null'], [JSON.stringify({ tasks: 'T1' })]]) {
    const r = spawnSync(process.execPath, [SELF, ...job], { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...isolated } });
    assert.deepEqual([r.status, r.stdout + r.stderr], [0, ''], String(job));
  }
  assert.equal(LIMIT_MS, 5 * 60 * 1000);
  // A job with no limit gets it, and a second run only what the first one left of it.
  const stub = stubbedRuns(t, [CHANGED_ANSWER, { status: 2, stderr: 'measure: the second failure\n' }]);
  const twice = measureRun(t, '', { preload: stub.preload });
  const [first, second, ...more] = stub.limits();
  assert.deepEqual([first, more], [LIMIT_MS, []]);
  assert.ok(second > 0 && second < LIMIT_MS, String(second));
  assert.deepEqual(selfFailures(twice.log).map((x) => x.detail), ['measure: the second failure']);
  // With nothing left there is no second run.
  const spent = stubbedRuns(t, [CHANGED_ANSWER]);
  const only = measureRun(t, '', { preload: spent.preload, limitMs: 50 });
  assert.deepEqual([spent.limits(), only.ends], [[50], ['failed']]);
});

test('self measure: two tasks of one Stop are measured in turn by one process, and two Stops at the same time start one measure of a task', async (t) => {
  const two = selfWorld(t, { ids: ['T1', 'T2'] });
  silent(two.stop());
  await two.finished();
  const runs = two.seen();
  assert.deepEqual(runs.map((r) => `${r.what} ${r.task}`), ['start T1', 'end T1', 'start T2', 'end T2']);
  assert.equal(new Set(runs.map((r) => r.parent)).size, 1);
  assert.equal(measuresOf(two).length, 2);

  // A queued task counts its limit from the start of its own measure, not from the Stop that took its marker.
  const keep = "import fs from 'node:fs';\nfs.copyFileSync(`${process.argv[3]}/${process.argv[5]}.marker`, `${process.argv[3]}/during-${process.argv[5]}`);\n";
  const queued = measureRun(t, keep, { ids: ['T1', 'T2'], started: minutesAgo(10) });
  const during = (id) => path.join(queued.dir, `during-${id}`);
  assert.deepEqual(['T1', 'T2'].map((id) => holds(during(id), Date.now())), [true, true]);
  assert.ok(Date.parse(jsonLines(during('T2')).at(-1).started) >= Date.parse(jsonLines(path.join(queued.dir, 'T1.marker')).at(-1).ended));

  // A whole second Stop runs after this one found the gap and before it takes the marker.
  const w = selfWorld(t, { held: true });
  const input = w.input([...TRACED, named('T1')]);
  const said = path.join(w.base, 'second.json');
  const preload = path.join(w.base, 'second.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const write = fs.writeFileSync;
let ran = false;
fs.writeFileSync = (file, data, options) => {
  if (!ran && options?.flag === 'wx' && String(file).includes('self-measure')) {
    ran = true;
    const r = spawnSync(process.execPath, [${JSON.stringify(script)}], { input: ${JSON.stringify(JSON.stringify(input))}, encoding: 'utf8', env: process.env });
    write(${JSON.stringify(said)}, JSON.stringify([r.status, r.stdout + r.stderr]));
  }
  return write(file, data, options);
};
`);
  silent(runMetrics(w, undefined, { input, preload, env: w.env }));
  assert.deepEqual(JSON.parse(fs.readFileSync(said, 'utf8')), [0, '']);
  await w.finished();
  assert.deepEqual(w.seen().map((r) => r.what), ['start', 'end']);
  assert.equal(markerNames(w).length, 1);
});

test('self measure: a session that did not work on the row, a worker pane, the rule off and KAIZEN_COMPLIANCE=off start nothing, and a marker folder that cannot be made is one line and the refusal of today', (t) => {
  const quiet = [[[saved], {}], [undefined, { env: { KAIZEN_ROLE: 'worker' } }], [undefined, { gate: 'off' }], [undefined, { env: { KAIZEN_COMPLIANCE: 'off' } }]];
  for (const [calls, options] of quiet) {
    const w = selfWorld(t);
    silent(w.stop(calls, options));
    assert.deepEqual([markerNames(w), w.seen()], [[], []], JSON.stringify(options));
  }

  const blocked = selfWorld(t);
  fs.mkdirSync(path.dirname(markerDir(blocked)), { recursive: true });
  fs.writeFileSync(markerDir(blocked), 'a file where the folder goes');
  refusedWith(blocked.stop(), ['task-close-check: self measure not started, no marker could be made (EEXIST)', noMeasure(blocked), METRICS_LAST]);
  assert.deepEqual(metricsLog(blocked), [metricsRow('enforce', noMeasure(blocked), 'T1', true, 'named')]);
  assert.deepEqual(blocked.seen(), []);

  // A process that does not start is refused at once and the log says why; its marker keeps the next Stop from waiting. The
  // system says so by an exception or by an event right after the call.
  const stubs = {
    ENAMETOOLONG: "cp.spawn = () => { throw Object.assign(new Error('too long'), { code: 'ENAMETOOLONG' }); };",
    EAGAIN: "cp.spawn = () => {\n  const child = new EventEmitter();\n  child.unref = () => {};\n  process.nextTick(() => child.emit('error', Object.assign(new Error('no resources'), { code: 'EAGAIN' })));\n  return child;\n};",
  };
  for (const [code, stub] of Object.entries(stubs)) {
    const stuck = selfWorld(t);
    const preload = path.join(stuck.base, 'no-process.mjs');
    fs.writeFileSync(preload, `import cp from 'node:child_process';\nimport { EventEmitter } from 'node:events';\nimport { syncBuiltinESMExports } from 'node:module';\n${stub}\nsyncBuiltinESMExports();\n`);
    refusedWith(runMetrics(stuck, undefined, { preload, env: stuck.env }), [noMeasure(stuck), METRICS_LAST]);
    assert.deepEqual(endsOf(stuck), ['failed'], code);
    assert.deepEqual(selfFailures(stuck.log), [{ mode: 'enforce', item: ALPHA, task: 'T1', check: 'self-measure', detail: `the process did not start: ${code}` }]);
    refusedWith(stuck.stop(), [noMeasure(stuck), METRICS_LAST]);
    assert.deepEqual(stuck.seen(), []);
  }
});
