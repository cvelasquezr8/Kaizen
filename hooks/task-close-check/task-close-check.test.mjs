import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(new URL('./task-close-check.mjs', import.meta.url));
// Every spawn of the hook runs with a temp guard home and the compliance step off, so no case writes to the real home.
// The cases that exercise compliance (CP.*) set their own home and mode.
const guardHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-guard-home-'));
process.on('exit', () => fs.rmSync(guardHome, { recursive: true, force: true }));
const isolated = { KAIZEN_GUARD_HOME: guardHome, KAIZEN_COMPLIANCE: 'off' };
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

test('an `audit: n/a` row needs no reports', (t) => {
  silent(run(scenario(t, { rows: ['| T1 Docs only | done | `npm run lint` audit: n/a | clean | S1 |'] }).input));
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

test('a duplicated id is exempt only when every done row with it says `audit: n/a`', (t) => {
  const second = '| T1 Second | done | `x` | ok |';
  const s = scenario(t, { rows: ['| T1 First | done | audit: n/a | ok |', second], edited: second });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines[0], `task-close-check: ${s.status}: task T1 appears in 2 rows`);
  assert.deepEqual(lines.slice(1, 3), gapLines(s, 'T1'));
  assert.equal(lines.length, 4);
});

// The `audit: n/a` marker is read from the current row.
test('`audit: n/a` is read from the current row, not from the text the edit wrote', (t) => {
  silent(run(scenario(t, { rows: ['| T1 Docs | done | `x` audit: n/a | ok |'], edited: '| T1 Docs | done | `x` | ok |' }).input));
});

test('an exempt done row still needs a mem_save after the edit', (t) => {
  const s = scenario(t, { rows: ['| T1 Docs only | done | audit: n/a | ok |'], calls: ['edit'] });
  const r = run(s.input);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], `${s.status}: no mcp__engram__mem_save call after the last STATUS.md edit`);
  assert.match(lines[1], /^Before stopping: /);
});

// The close row: an item of this session whose board has a `done` row updated today gets its `close` ledger row.
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = localDate();
const board = (...rows) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
const row = (id, state, updated) => `| ${id} Export | ${state} | \`npm test\` | | ${updated} |`;
const ledgerFile = (dir) => path.join(dir, 'metrics', 'ledger.jsonl');
const ledgerOf = (dir) => (fs.existsSync(ledgerFile(dir)) ? fs.readFileSync(ledgerFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const closes = (dir) => ledgerOf(dir).filter((x) => x.kind === 'close');
const lines = (r) => r.stderr.split(/\r?\n/).filter(Boolean);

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
  fs.mkdirSync(stray);
  const strayRow = '| T1 Export | done | audit: n/a | | ' + today + ' |';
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

// An item with one task T1 done today and every artifact of a compliant close except the kinds in `without`.
// closed: the close row is already in the ledger (an earlier Stop recorded it).
function complianceWorld(t, { without = ['codex'], closed = false, readme = syncedReadme, checks } = {}) {
  const w = closeWorld(t);
  const dir = w.item('001 - Sample', { rows: [row('T1', 'done', today)], sessions: ['sess-1'] });
  const kinds = ['task', 'tdd', 'audit', 'codex', ...(closed ? ['close'] : [])].filter((k) => !without.includes(k));
  fs.appendFileSync(ledgerFile(dir), kinds.map((k) => JSON.stringify(ledgerRows[k]('T1'))).join('\n') + '\n');
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const f of ['T1-validator.md', 'T1-codex.md']) fs.writeFileSync(path.join(dir, 'audits', f), 'ok');
  if (readme !== null) fs.writeFileSync(path.join(dir, '00-README.md'), readme);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compliance-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { ...w, dir, home, kaizenRoot: stubRoot(t, checks), log: path.join(home, 'logs', 'compliance.jsonl') };
}
const runCompliance = (w, input, env = {}) => {
  const base = { ...process.env, KAIZEN_ITEMS_ROOT: w.root, KAIZEN_GUARD_HOME: w.home, KAIZEN_ROOT: w.kaizenRoot };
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
  for (const rel of ['hooks/lib/board-rows.mjs', 'hooks/lib/item-ledger.mjs', 'tools/metrics/ledger.mjs']) copy(rel);
  for (const rel of ['tools/compliance/compliance.mjs', 'tools/compliance/readme-status.mjs']) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), 'this is not javascript (\n');
  }
  const r = spawnSync(process.execPath, [path.join(tmp, 'hooks/task-close-check/task-close-check.mjs')], { input: JSON.stringify(w.input()), encoding: 'utf8', env: { ...process.env, KAIZEN_ITEMS_ROOT: w.root, KAIZEN_GUARD_HOME: w.home, KAIZEN_ROOT: w.kaizenRoot } });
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
  for (const f of ['T2-validator.md', 'T2-codex.md']) fs.writeFileSync(path.join(dir, 'audits', f), 'ok');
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
