import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./watchdog-auto-start.mjs', import.meta.url));
const watchdogTool = fileURLToPath(new URL('../../tools/watchdog/watchdog.mjs', import.meta.url));
// The hook writes its run line under the guard home: point it at a temp folder, never the real profile.
const guardHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-watchdog-hook-guard-'));
after(() => fs.rmSync(guardHome, { recursive: true, force: true }));
const env = { ...process.env, KAIZEN_WATCHDOG_STALL: '1', KAIZEN_WATCHDOG_EVERY: '0.2', KAIZEN_WATCHDOG_WAIT: '1', KAIZEN_GUARD_HOME: guardHome };
const run = (input) => spawnSync(process.execPath, [script], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env });

// A fake session: <dir>/<session>.jsonl, with the subagent transcript under <dir>/<session>/subagents/.
// `transcript: false` leaves the subagent transcript missing; `lines` (objects or strings) are appended to it.
function session(t, { finished, stale, transcript = true, lines = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-watchdog-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sub = path.join(dir, 's1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(sub, 'agent-a9.jsonl');
  if (transcript) {
    fs.writeFileSync(file, '{"type":"assistant","n":1}\n{"type":"assistant","n":2}\n' + lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''));
    if (stale) fs.utimesSync(file, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
  }
  fs.writeFileSync(path.join(sub, 'agent-a9.meta.json'), JSON.stringify({ finished }));
  return { transcript_path: path.join(dir, 's1.jsonl'), session_id: 's1', file, dir };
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
  assert.equal(r.stdout, '');
  assert.ok(r.stderr.startsWith(`STALLED: no write in 1 s under ${s.file}\n`) || r.stderr.startsWith(`STALLED: no write in 1 s under ${s.file}\r\n`), r.stderr);
  assert.match(r.stderr, /"n":2/);
  assert.ok(r.stderr.includes(`agent a9 (${s.file}) looks stalled. Do one status check; if it advanced, start the watchdog again as a background job: node "${watchdogTool}" "${s.file}"; if it did not advance, stop the agent and relaunch it telling it to resume from files already written.`), r.stderr);
});

test('a transcript that never appears is "monitoring unavailable", never STALLED, and exits 2', (t) => {
  const s = session(t, { finished: false, transcript: false });
  const r = run(launched(s, asyncResponse));
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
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

// Background commands of a finished agent: a launch result with no completion notification is still pending.
const toolResult = (content) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] } });
const autoBg = (id, out) => toolResult(`Command did not complete within its 120s timeout and was moved to the background (ID: ${id}). Output is being written to: ${out}. You will be notified when it completes.`);
const explicitBg = (id, out) => toolResult([{ type: 'text', text: `Command running in background with ID: ${id}. Output is being written to: ${out}. You will be notified when it completes.` }]);
const notified = (id) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` } });
// Real output paths live in the parent session's task folder: <...>/<session id>/tasks/<id>.output.
const absent = (id) => path.join(os.tmpdir(), 'kaizen-watchdog-absent', 's1', 'tasks', `${id}.output`);
const runFinished = (s) => run(launched(s, asyncResponse));
const guidance = 'The agent will not be woken when they end. Check each output file; if a command is hung or its work is not done, resume the agent telling it to rerun the command in the foreground (with an explicit timeout), or stop it and relaunch.';
// Every observable effect of a pending report: exit 2, nothing on stdout, the header and the instruction sentence.
const assertPending = (r, s) => {
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.ok(r.stderr.includes(`agent a9 (${s.file}) finished with background command(s) still pending`), r.stderr);
  assert.ok(r.stderr.includes('The agent will not be woken when they end.'), r.stderr);
};
const assertSilent = (r) => {
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
};

test('a finished agent with an auto-backgrounded command that never reported exits 2 naming the id, the output path and that it is missing', (t) => {
  const out = absent('b3puif7xr');
  const s = session(t, { finished: true, lines: [autoBg('b3puif7xr', out)] });
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`b3puif7xr: ${out} (missing)`), r.stderr);
  assert.ok(r.stderr.includes(guidance), r.stderr);
});

test('the pending report prints the size in bytes of an output file that exists', (t) => {
  const s = session(t, { finished: true });
  const out = path.join(s.dir, 's1', 'tasks', 'b3puif7xr.output');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, 'hello');
  fs.appendFileSync(s.file, JSON.stringify(autoBg('b3puif7xr', out)) + '\n');
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`b3puif7xr: ${out} (5 bytes)`), r.stderr);
});

test('a launch followed by its completion notification exits 0 silently', (t) => {
  const s = session(t, { finished: true, lines: [autoBg('b3puif7xr', absent('b3puif7xr')), notified('b3puif7xr')] });
  assertSilent(runFinished(s));
});

test('an explicit background launch (content as text items) that never reported exits 2 naming the id', (t) => {
  const out = absent('bn12sroyo');
  const s = session(t, { finished: true, lines: [explicitBg('bn12sroyo', out)] });
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`bn12sroyo: ${out} (missing)`), r.stderr);
});

test('text that only quotes the background phrase is not a launch', (t) => {
  const s = session(t, { finished: true, lines: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'it was moved to the background (ID: zz9)' }] } }, 'not json'] });
  assertSilent(runFinished(s));
});

test('with two launches and one completion only the pending one is named', (t) => {
  const s = session(t, { finished: true, lines: [autoBg('aaa111', absent('aaa111')), explicitBg('bbb222', absent('bbb222')), notified('aaa111')] });
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`bbb222: ${absent('bbb222')} (missing)`), r.stderr);
  assert.doesNotMatch(r.stderr, /aaa111/);
});

// Regression tests for the transcript scan.
const toolUse = (name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name, input }] } });
const stopResult = (id) => JSON.stringify({ message: `Successfully stopped task: ${id} (sleep 999)`, task_id: id, task_type: 'local_bash', command: 'sleep 999' });

test('a command the agent stopped with TaskStop is not pending, whatever the result shape', (t) => {
  for (const content of [stopResult('x1'), [{ type: 'text', text: stopResult('x1') }]]) {
    const s = session(t, { finished: true, lines: [autoBg('x1', absent('x1')), toolUse('TaskStop', { task_id: 'x1' }), toolResult(content)] });
    assertSilent(runFinished(s));
  }
});

test('stopping a task whose id merely starts with the pending id does not close it', (t) => {
  const s = session(t, { finished: true, lines: [autoBg('abc', absent('abc')), toolResult(stopResult('abc1'))] });
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`- abc: ${absent('abc')}`), r.stderr);
});

test('output that only quotes an announcement of another session or another id is not a launch', (t) => {
  const other = path.join(os.tmpdir(), 'kaizen-watchdog-absent', 'other', 'tasks', 'q1.output');
  const wrongId = path.join(os.tmpdir(), 'kaizen-watchdog-absent', 's1', 'tasks', 'other.output');
  const s = session(t, { finished: true, lines: [
    toolResult(`const text = 'Command running in background with ID: q1. Output is being written to: ${other}.'`),
    toolResult(`Command running in background with ID: q2. Output is being written to: ${wrongId}.`),
  ] });
  assertSilent(runFinished(s));
});

test('an auto-background notice appended after partial stdout is a launch', (t) => {
  const s = session(t, { finished: true, lines: [toolResult(`EXIT=0 Command was moved to the background (ID: x) after running for 180s. Output is being written to: ${absent('x')}.`)] });
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`- x: ${absent('x')} (missing)`), r.stderr);
});

test('a UNC output path is reported as pending but never statted', (t) => {
  const unc = '\\\\host\\share\\s1\\tasks\\u1.output';
  const s = session(t, { finished: true, lines: [explicitBg('u1', unc)] });
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`- u1: ${unc} (not checked)`), r.stderr);
});

test('a path with ".output" earlier in it is printed whole', (t) => {
  const out = path.join(os.tmpdir(), 'a.output-cache', 's1', 'tasks', 'p1.output');
  const s = session(t, { finished: true, lines: [explicitBg('p1', out)] });
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`- p1: ${out} (missing)`), r.stderr);
});

test('a path that continues after "<id>.output" is not a launch', (t) => {
  for (const tail of ['.bak', '/subfile']) {
    const s = session(t, { finished: true, lines: [explicitBg('x', `${absent('x')}${tail}`)] });
    assertSilent(runFinished(s));
  }
});

test('an id with a dash is kept whole and closed by its own notification', (t) => {
  const pending = session(t, { finished: true, lines: [explicitBg('abc-def', absent('abc-def'))] });
  const r = runFinished(pending);
  assertPending(r, pending);
  assert.ok(r.stderr.includes(`- abc-def: ${absent('abc-def')}`), r.stderr);
  const done = session(t, { finished: true, lines: [explicitBg('abc-def', absent('abc-def')), notified('abc-def')] });
  assertSilent(runFinished(done));
});

test('CRLF-terminated lines are read and a notification only closes its own id', (t) => {
  const crlf = (o) => JSON.stringify(o) + '\r';
  const s = session(t, { finished: true, lines: [crlf(explicitBg('abc', absent('abc'))), crlf(explicitBg('abc1', absent('abc1'))), crlf(notified('abc1'))] });
  const r = runFinished(s);
  assertPending(r, s);
  assert.ok(r.stderr.includes(`- abc: ${absent('abc')}`), r.stderr);
  assert.doesNotMatch(r.stderr, /- abc1:/);
});

test('a transcript that cannot be read fails open: exit 0 with one stderr line', (t) => {
  const s = session(t, { finished: true, transcript: false });
  fs.mkdirSync(s.file);
  const r = runFinished(s);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^watchdog-auto-start: cannot scan .* for pending background commands: .+\r?\n$/);
});

test('an agent stopped by a confirmed TaskStop in the parent transcript exits 0 silently', (t) => {
  const s = session(t, { finished: false, stale: true });
  const stopped = [
    toolUse('TaskStop', { task_id: 'a9' }),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: JSON.stringify({ message: 'Successfully stopped task: a9 (desc)', task_id: 'a9', task_type: 'local_agent' }) }] } },
  ];
  fs.writeFileSync(path.join(s.dir, 's1.jsonl'), stopped.map((l) => JSON.stringify(l) + '\n').join(''));
  assertSilent(runFinished(s));
});

// Run line: one line per handled launch in <guard home>/logs/runs.jsonl, written when the hook ends, with its exit code.
const runLines = () => {
  const file = path.join(guardHome, 'logs', 'runs.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const linesFor = (id) => runLines().filter((l) => l.toolUseId === id);
const startLines = (id) => linesFor(id).filter((l) => l.phase === 'start');

test('a handled launch leaves one exit run line with its tool_use_id, agent and exit code', (t) => {
  const stalled = session(t, { finished: false, stale: true });
  const finished = session(t, { finished: true, stale: true });
  const missing = session(t, { finished: false, transcript: false });
  const cases = [
    ['stalled', 'toolu_w1', launched(stalled, asyncResponse), 2, 'a9'],
    ['finished', 'toolu_w2', launched(finished, asyncResponse), 0, 'a9'],
    ['monitoring unavailable', 'toolu_w3', launched(missing, asyncResponse), 2, 'a9'],
    ['not a background launch', 'toolu_w4', launched(finished, { status: 'completed', agentId: 'a9' }), 0, null],
    ['unusable agent id', 'toolu_w5', launched(finished, { status: 'async_launched', agentId: '../x' }), 0, null],
  ];
  for (const [name, id, input, exit, agentId] of cases) {
    const r = run({ ...input, tool_use_id: id });
    assert.equal(r.status, exit, name);
    const lines = linesFor(id).filter((l) => l.phase === undefined);
    assert.equal(lines.length, 1, name);
    assert.equal(lines[0].component, 'watchdog-auto-start', name);
    assert.equal(lines[0].session, 's1', name);
    assert.equal(lines[0].exit, exit, name);
    assert.equal(lines[0].agent, agentId, name);
    assert.equal(typeof lines[0].ms, 'number', name);
  }
});

test('input that cannot be read leaves no run line: there is no launch to record', () => {
  const before = runLines().length;
  assert.equal(run('not json').status, 0);
  assert.equal(runLines().length, before);
});

test('a run line that cannot be written leaves the exit code and the message unchanged', (t) => {
  const s = session(t, { finished: false, stale: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-watchdog-hook-runs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'logs', 'runs.jsonl'), { recursive: true });
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify({ ...launched(s, asyncResponse), tool_use_id: 'toolu_w6' }), encoding: 'utf8', env: { ...env, KAIZEN_GUARD_HOME: home } });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  // The start line fails first, so a note precedes the stall message; the exit line adds a second one after it.
  assert.ok(r.stderr.includes(`STALLED: no write in 1 s under ${s.file}`), r.stderr);
  assert.equal(r.stderr.split('watchdog-auto-start: cannot write the run log').length - 1, 2, r.stderr);
});

test('start line: a background launch writes it while the watch is still running, before any exit line', async (t) => {
  const s = session(t, { finished: false });
  const child = spawn(process.execPath, [script], { env: { ...env, KAIZEN_WATCHDOG_STALL: '60' }, stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => child.kill());
  child.stdin.end(JSON.stringify({ ...launched(s, asyncResponse), tool_use_id: 'toolu_w7' }));
  const deadline = Date.now() + 5000;
  while (!startLines('toolu_w7').length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(child.exitCode, null, 'the hook must still be watching');
  const lines = linesFor('toolu_w7');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].component, 'watchdog-auto-start');
  assert.equal(lines[0].session, 's1');
  assert.equal(lines[0].agent, 'a9');
  assert.equal(lines[0].phase, 'start');
  assert.equal(typeof lines[0].ms, 'number');
  assert.equal(lines[0].exit, undefined);
});

test('start line: a launch that is not a background one or has an unusable agent id writes none', (t) => {
  const s = session(t, { finished: true, stale: true });
  run({ ...launched(s, { status: 'completed', agentId: 'a9' }), tool_use_id: 'toolu_w8' });
  run({ ...launched(s, { status: 'async_launched', agentId: '../x' }), tool_use_id: 'toolu_w9' });
  assert.equal(startLines('toolu_w8').length, 0);
  assert.equal(startLines('toolu_w9').length, 0);
  assert.equal(linesFor('toolu_w8').length, 1);
  assert.equal(linesFor('toolu_w9').length, 1);
});
