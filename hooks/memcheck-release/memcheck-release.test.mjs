import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueue, tryAdmit } from '../../tools/memcheck/ramqueue.mjs';

const script = fileURLToPath(new URL('./memcheck-release.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memcheck-release-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const freshHome = () => fs.mkdtempSync(path.join(root, 'home-'));
const run = (home, input) => spawnSync(process.execPath, [script], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: home } });
const post = (toolUseId, over = {}) => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', session_id: 's1', tool_use_id: toolUseId, tool_input: { command: 'npm test' }, ...over });

// A held lease for one tool call, made with the queue itself (no grace wait, memory always enough).
let step = 0;
function lease(home, toolUseId, over = {}) {
  const dir = path.join(home, 'ramqueue');
  const t = enqueue({ session: 's1', cwd: '/w', toolUseId, tool: 'Bash', command: 'npm test', needGb: 1, ownerPid: null, hookPid: null, background: false, ...over }, { dir });
  const r = tryAdmit(t.id, { dir, graceMs: 0, measure: () => ({ ok: true }), now: () => Date.now() + step++ });
  assert.equal(r.admitted, true);
  return t;
}
const left = (home) => {
  const dir = path.join(home, 'ramqueue');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'meta.json').map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).toolUseId).sort() : [];
};
const runLines = (home) => fs.readFileSync(path.join(home, 'logs', 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('releases the lease of the tool_use_id and no other, silently', () => {
  const home = freshHome();
  lease(home, 'toolu_a');
  lease(home, 'toolu_b', { session: 's2' });
  const r = run(home, post('toolu_a'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, '');
  assert.deepEqual(left(home), ['toolu_b']);
});

test('PostToolUseFailure releases the lease too', () => {
  const home = freshHome();
  lease(home, 'toolu_f');
  const r = run(home, post('toolu_f', { hook_event_name: 'PostToolUseFailure', error: 'Command exited with non-zero status code 1' }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
  assert.deepEqual(left(home), []);
});

test('works for PowerShell and for a subagent call (which holds nothing)', () => {
  const home = freshHome();
  lease(home, 'toolu_ps', { tool: 'PowerShell' });
  assert.equal(run(home, post('toolu_ps', { tool_name: 'PowerShell' })).status, 0);
  assert.deepEqual(left(home), []);
  const r = run(home, post('toolu_agent', { tool_name: 'Agent', tool_input: {} }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('a background ticket survives the release hook, by its own flag and by the input flag', () => {
  const home = freshHome();
  lease(home, 'toolu_bg', { background: true });
  assert.equal(run(home, post('toolu_bg')).status, 0, 'the ticket says background');
  assert.deepEqual(left(home), ['toolu_bg']);
  lease(home, 'toolu_fg', { session: 's2' });
  assert.equal(run(home, post('toolu_fg', { tool_input: { command: 'npm test', run_in_background: true } })).status, 0, 'the input says background');
  assert.deepEqual(left(home), ['toolu_bg', 'toolu_fg']);
});

test('an unknown tool_use_id, a missing one or an empty queue release nothing and say nothing', () => {
  const home = freshHome();
  lease(home, 'toolu_keep');
  for (const input of [post('toolu_other'), { tool_name: 'Bash' }, post('')]) {
    const r = run(home, input);
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
  }
  assert.deepEqual(left(home), ['toolu_keep']);
  const empty = run(freshHome(), post('toolu_x'));
  assert.equal(empty.status, 0);
  assert.equal(empty.stdout + empty.stderr, '');
});

test('bad input never blocks: one stderr line, exit 0', () => {
  for (const input of ['not json', 'null', '[1]', '42']) {
    const r = run(freshHome(), input);
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^memcheck-release: cannot read the hook input: [^\n]+\r?\n$/, input);
  }
});

test('fail open: a corrupt ticket file is cleaned up, and an unusable queue folder is one stderr line with exit 0', () => {
  const home = freshHome();
  lease(home, 'toolu_ok');
  fs.writeFileSync(path.join(home, 'ramqueue', 'junk.json'), '{ nope');
  const r = run(home, post('toolu_ok'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, '');
  assert.deepEqual(left(home), []);

  const broken = freshHome();
  fs.writeFileSync(path.join(broken, 'ramqueue'), 'a file where the queue folder should be');
  const b = run(broken, post('toolu_x'));
  assert.equal(b.status, 0);
  assert.equal(b.stdout, '');
  assert.match(b.stderr, /^memcheck-release: RAM queue unavailable, nothing released: [^\n]+\r?\n$/);
});

test('every call leaves one run line with its ids and the number of tickets released', () => {
  const home = freshHome();
  lease(home, 'toolu_r1');
  run(home, post('toolu_r1'));
  run(home, post('toolu_none'));
  run(home, 'not json');
  const lines = runLines(home);
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => l.component === 'memcheck-release' && Number.isFinite(Date.parse(l.time))));
  assert.deepEqual(lines.map((l) => [l.toolUseId, l.released]), [['toolu_r1', 1], ['toolu_none', 0], [null, 0]]);
  assert.equal(lines[0].session, 's1');
});
