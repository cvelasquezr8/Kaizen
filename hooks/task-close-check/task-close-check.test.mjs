import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./task-close-check.mjs', import.meta.url));
const run = (input) => spawnSync(process.execPath, [script], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });

const table = (rows) => ['# Status', '', '| Task | State | Validator | Expected |', '| --- | --- | --- | --- |', ...rows, ''].join('\n');
const toolUse = (name, input) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });

// Builds a work folder with a STATUS.md, optional audit reports and a transcript of the given tool calls.
// rows: the rows of the table in STATUS.md (or `text`, the whole file).
// edited: the text the session's edit wrote (default: every row, as a Write would). tool: Edit, MultiEdit or Write.
// calls: 'edit', 'save' or another tool name, in order. junk: a malformed transcript line before the real ones.
function scenario(t, { rows = [], text, edited, tool = 'Edit', reports = [], calls = ['edit', 'save'], junk = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-close-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const status = path.join(dir, 'STATUS.md');
  fs.writeFileSync(status, text ?? table(rows));
  fs.mkdirSync(path.join(dir, 'audits'));
  for (const r of reports) fs.writeFileSync(path.join(dir, 'audits', r), 'ok');
  const written = edited ?? rows.join('\n');
  const edit = () => toolUse(tool, tool === 'Edit' ? { file_path: status, old_string: 'x', new_string: written }
    : tool === 'MultiEdit' ? { file_path: status, edits: [{ old_string: 'y', new_string: 'unrelated' }, { old_string: 'x', new_string: written }] }
      : { file_path: status, content: written });
  const lines = calls.map((c) => (c === 'edit' ? edit() : c === 'save' ? toolUse('mcp__engram__mem_save', { title: 'x' }) : toolUse(c, { file_path: path.join(dir, 'other.txt') })));
  lines.unshift(JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }));
  if (junk) lines.unshift('not json at all');
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, lines.join('\n') + '\n');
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
  silent(run(scenario(t, { text: noDelim, edited: '| T1 Export | done |' }).input));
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
