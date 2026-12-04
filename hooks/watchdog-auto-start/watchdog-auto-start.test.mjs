import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./watchdog-auto-start.mjs', import.meta.url));
const watchdogTool = fileURLToPath(new URL('../../tools/watchdog/watchdog.mjs', import.meta.url));
const env = { ...process.env, KAIZEN_WATCHDOG_STALL: '1', KAIZEN_WATCHDOG_EVERY: '0.2', KAIZEN_WATCHDOG_WAIT: '1' };
const run = (input) => spawnSync(process.execPath, [script], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env });

// A fake session: <dir>/<session>.jsonl, with the subagent transcript under <dir>/<session>/subagents/.
// `transcript: false` leaves the subagent transcript missing.
function session(t, { finished, stale, transcript = true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-watchdog-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sub = path.join(dir, 's1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(sub, 'agent-a9.jsonl');
  if (transcript) {
    fs.writeFileSync(file, '{"type":"assistant","n":1}\n{"type":"assistant","n":2}\n');
    if (stale) fs.utimesSync(file, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
  }
  fs.writeFileSync(path.join(sub, 'agent-a9.meta.json'), JSON.stringify({ finished }));
  return { transcript_path: path.join(dir, 's1.jsonl'), session_id: 's1', file };
}
const launched = (s, response) => ({ hook_event_name: 'PostToolUse', tool_name: 'Agent', transcript_path: s.transcript_path, session_id: s.session_id, tool_response: response });
const asyncResponse = { isAsync: true, status: 'async_launched', agentId: 'a9' };

test('a launch that is not async exits 0 at once', (t) => {
  const s = session(t, { finished: false, stale: true });
  const r = run(launched(s, { status: 'completed', agentId: 'a9' }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('a finished agent exits 0, with the response as an object or a JSON string', (t) => {
  const s = session(t, { finished: true, stale: true });
  for (const response of [asyncResponse, JSON.stringify(asyncResponse)]) {
    const r = run(launched(s, response));
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
  }
});

test('a silent agent exits 2 naming the agent, the full path, the restart command and what to do', (t) => {
  const s = session(t, { finished: false, stale: true });
  const r = run(launched(s, asyncResponse));
  assert.equal(r.status, 2);
  assert.ok(r.stderr.startsWith(`STALLED: no write in 1 s under ${s.file}\n`) || r.stderr.startsWith(`STALLED: no write in 1 s under ${s.file}\r\n`), r.stderr);
  assert.match(r.stderr, /"n":2/);
  assert.ok(r.stderr.includes(`agent a9 (${s.file}) looks stalled. Do one status check; if it advanced, start the watchdog again as a background job: node "${watchdogTool}" "${s.file}"; if it did not advance, stop the agent and relaunch it telling it to resume from files already written.`), r.stderr);
});

test('a transcript that never appears is "monitoring unavailable", never STALLED, and exits 2', (t) => {
  const s = session(t, { finished: false, transcript: false });
  const r = run(launched(s, asyncResponse));
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stderr, /STALLED/);
  assert.ok(r.stderr.includes(`monitoring unavailable for agent a9: ${s.file} not found.`), r.stderr);
  assert.ok(r.stderr.includes(`node "${watchdogTool}" "${s.file}"`), r.stderr);
  assert.match(r.stderr, /, or do one status check\./);
});

test('a missing transcript of an agent that already finished exits 0 silently', (t) => {
  const s = session(t, { finished: true, transcript: false });
  const r = run(launched(s, asyncResponse));
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('bad input or an unsafe agent id never blocks: exit 0 with a message', (t) => {
  const s = session(t, { finished: false, stale: true });
  const bad = run('not json');
  assert.equal(bad.status, 0);
  assert.match(bad.stderr, /cannot read the hook input/);
  const unsafe = run(launched(s, { status: 'async_launched', agentId: '../x' }));
  assert.equal(unsafe.status, 0);
  assert.match(unsafe.stderr, /no usable agent id/);
});

test('null or a non-object JSON is bad input: message on stderr, exit 0, no stack trace', () => {
  for (const input of ['null', '42', '"text"', '[1]']) {
    const r = run(input);
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^watchdog-auto-start: cannot read the hook input: not a JSON object\r?\n$/, input);
  }
});
