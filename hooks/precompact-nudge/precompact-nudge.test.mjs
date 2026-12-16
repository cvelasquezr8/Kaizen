import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./precompact-nudge.mjs', import.meta.url));
// The run line goes under the guard home: point it at a temp folder, never the real profile.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-precompact-nudge-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const env = { ...process.env, KAIZEN_GUARD_HOME: path.join(tmp, 'home'), GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'" };
const runsFile = path.join(tmp, 'home', 'logs', 'runs.jsonl');
const runLines = () => { try { return fs.readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

const tu = (name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name, input }] } });
const edit = (f) => tu('Edit', { file_path: f, old_string: 'a', new_string: 'b' });
const save = tu('mcp__engram__mem_save', { title: 't', content: 'c' });
const STATUS = '/w/i/STATUS.md';

let n = 0;
// Runs the hook on a transcript made of `lines` (or a raw path) and returns the result plus the one run line it appended.
function hook(event, lines, { raw, transcript } = {}) {
  let tp = transcript;
  if (!tp) { tp = path.join(tmp, `t${++n}.jsonl`); fs.writeFileSync(tp, `${lines.join('\n')}\n`); }
  const before = runLines().length;
  const input = raw ?? JSON.stringify({ session_id: 's1', transcript_path: tp, cwd: tmp, hook_event_name: event });
  const r = spawnSync(process.execPath, [script], { input, encoding: 'utf8', env });
  const added = runLines().slice(before);
  assert.equal(added.length, 1, `exactly one run line, got ${added.length}`);
  assert.doesNotMatch(r.stdout, /^\s*\{/, 'stdout never starts with {');
  if (event === 'PreCompact') assert.notEqual(r.status, 2, 'PreCompact never exits 2');
  return { ...r, line: added[0] };
}
const quiet = (r, event) => {
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
  assert.equal(r.line.event, event);
  assert.equal(r.line.unsaved, false);
};

test('S1 PreCompact with an unsaved tracked edit prints plain-text summary instructions', () => {
  const r = hook('PreCompact', [save, edit(STATUS)]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /mem_save/);
  assert.match(r.stdout, /next step/i);
  assert.match(r.stdout, /TODO\.md/);
  assert.match(r.stdout, /STATUS\.md/);
  assert.equal(r.stderr, '');
  assert.deepEqual([r.line.event, r.line.unsaved, r.line.component, r.line.session], ['PreCompact', true, 'precompact-nudge', 's1']);
  assert.equal(typeof r.line.ms, 'number');
});

test('S1 50 edited files stay under 2000 characters and list at most 10 paths', () => {
  const r = hook('PreCompact', Array.from({ length: 50 }, (_, i) => edit(`/w/i${i}/STATUS.md`)));
  assert.ok(r.stdout.length < 2000, `${r.stdout.length} chars`);
  const listed = r.stdout.match(/i\d+\/STATUS\.md/g) ?? [];
  assert.ok(listed.length >= 1 && listed.length <= 10, `${listed.length} listed`);
  assert.match(r.stdout, /and 40 more/);
});

test('S2 nothing unsaved is silent: no edits, save after edit, only reads, untracked files', () => {
  quiet(hook('PreCompact', [save]), 'PreCompact');
  quiet(hook('PreCompact', [edit(STATUS), save]), 'PreCompact');
  quiet(hook('PreCompact', [tu('Read', { file_path: STATUS })]), 'PreCompact');
  quiet(hook('PreCompact', [edit('/w/notes.md'), edit('/w/src/a.mjs')]), 'PreCompact');
  quiet(hook('SessionEnd', [edit(STATUS), save]), 'SessionEnd');
  quiet(hook('SessionEnd', []), 'SessionEnd');
});

test('S2 an edit after the save is unsaved again', () => {
  const r = hook('PreCompact', [edit(STATUS), save, edit('/w/i/TODO.md')]);
  assert.match(r.stdout, /TODO\.md/);
  assert.doesNotMatch(r.stdout, /STATUS\.md/);
});

test('S3 SessionEnd with an unsaved tracked edit exits 2 with the reminder on stderr', () => {
  const r = hook('SessionEnd', [edit(STATUS)]);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /mem_save/);
  assert.match(r.stderr, /next step/i);
  assert.match(r.stderr, /TODO\.md/);
  assert.match(r.stderr, /STATUS\.md/);
  assert.deepEqual([r.line.event, r.line.unsaved], ['SessionEnd', true]);
});

test('S4 every save form counts: mem_save, mem_session_summary, memory-fallback save', () => {
  quiet(hook('PreCompact', [edit(STATUS), tu('mcp__engram__mem_session_summary', { content: 'c' })]), 'PreCompact');
  quiet(hook('PreCompact', [edit(STATUS), tu('Bash', { command: 'node tools/memory-fallback/memory-fallback.mjs save --title t' })]), 'PreCompact');
});

test('S4 a memory-fallback search is not a save', () => {
  const r = hook('PreCompact', [edit(STATUS), tu('Bash', { command: 'node tools/memory-fallback/memory-fallback.mjs search x' })]);
  assert.match(r.stdout, /STATUS\.md/);
  assert.equal(r.line.unsaved, true);
});

test('S4 a fallback save counts with a quoted script path; a search that mentions save later does not', () => {
  quiet(hook('PreCompact', [edit(STATUS), tu('Bash', { command: 'node "tools/memory-fallback/memory-fallback.mjs" save --project p' })]), 'PreCompact');
  const cmd = 'node tools/memory-fallback/memory-fallback.mjs search --project kaizen save';
  const pre = hook('PreCompact', [edit(STATUS), tu('Bash', { command: cmd })]);
  assert.match(pre.stdout, /STATUS\.md/);
  assert.equal(pre.line.unsaved, true);
  const end = hook('SessionEnd', [edit(STATUS), tu('Bash', { command: cmd })]);
  assert.equal(end.status, 2);
});

test('S4 every tracked form counts: AUDIT.md, TODO.md, X-PLAN.md, odd/tasks md under both slashes', () => {
  for (const f of ['/w/i/AUDIT.md', '/w/i/TODO.md', '/w/i/r/x-PLAN.md', '/w/p/odd/tasks/feat.md', 'w\\p\\odd\\tasks\\feat2.md']) {
    const r = hook('PreCompact', [edit(f)]);
    assert.match(r.stdout, new RegExp(f.split(/[\\/]/).pop().replace('.', '\\.')), f);
    assert.equal(r.line.unsaved, true, f);
  }
});

test('S4 Write and MultiEdit are edit tools; notes.md and a non-md odd/tasks file are not tracked', () => {
  assert.match(hook('PreCompact', [tu('Write', { file_path: STATUS, content: 'x' })]).stdout, /STATUS\.md/);
  assert.match(hook('PreCompact', [tu('MultiEdit', { file_path: STATUS, edits: [{ old_string: 'a', new_string: 'b' }] })]).stdout, /STATUS\.md/);
  quiet(hook('PreCompact', [edit('/w/notes.md'), edit('/w/odd/tasks/x.json')]), 'PreCompact');
});

test('S5 bad input exits 0 with no stdout and logs event null, unsaved null', () => {
  for (const raw of ['{nope', 'null', '[]']) {
    const r = hook('PreCompact', [], { raw });
    assert.equal(r.status, 0, raw);
    assert.equal(r.stdout, '');
    assert.notEqual(r.stderr, '');
    assert.deepEqual([r.line.event, r.line.unsaved], [null, null]);
  }
});

test('S5 a missing transcript or a folder exits 0, no stdout, unsaved null', () => {
  for (const event of ['PreCompact', 'SessionEnd']) {
    for (const transcript of [path.join(tmp, 'nope.jsonl'), tmp]) {
      const r = hook(event, [], { transcript });
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
      assert.notEqual(r.stderr, '');
      assert.deepEqual([r.line.event, r.line.unsaved], [event, null]);
    }
  }
});

test('S5 malformed lines are skipped and the valid edit still counts', () => {
  const r = hook('PreCompact', ['{broken', 'not json "tool_use"', edit(STATUS)]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /STATUS\.md/);
});

test('S5 an unknown event is not scanned: exit 0, no output, unsaved null', () => {
  const r = hook('Stop', [edit(STATUS)]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
  assert.deepEqual([r.line.event, r.line.unsaved], ['Stop', null]);
});

test('S6 each invocation appends exactly one run line with its own values', () => {
  const before = runLines().length;
  hook('PreCompact', [edit(STATUS)]);
  hook('SessionEnd', [edit(STATUS), save]);
  const added = runLines().slice(before);
  assert.deepEqual(added.map((l) => [l.component, l.event, l.unsaved]), [['precompact-nudge', 'PreCompact', true], ['precompact-nudge', 'SessionEnd', false]]);
});
