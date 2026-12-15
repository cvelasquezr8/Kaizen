import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dog from './watchdog.mjs';

const { watch } = dog;

const script = fileURLToPath(new URL('./watchdog.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-watchdog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const makeOld = (file) => fs.utimesSync(file, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));

test('a finished worker exits 0 silently, even with a stale transcript', (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'agent-a1.jsonl');
  fs.writeFileSync(file, '{"n":1}\n');
  makeOld(file);
  fs.writeFileSync(path.join(dir, 'agent-a1.meta.json'), '{"finished":true}');
  const r = run(file, '--stall', '1', '--every', '0.2');
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('a quiet transcript exits 2 with the stall line (full path) and its last two lines', (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'agent-a2.jsonl');
  const long = 'x'.repeat(400);
  fs.writeFileSync(file, `{"n":1}\r\n{"n":2}\r\n{"long":"${long}"}\r\n`);
  makeOld(file);
  fs.writeFileSync(path.join(dir, 'agent-a2.meta.json'), '{"finished":false}');
  const r = run(file, '--stall', '1', '--every', '0.2');
  assert.equal(r.status, 2);
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines[0], `STALLED: no write in 1 s under ${file}`);
  assert.equal(lines.length, 3);
  assert.equal(lines[1], '{"n":2}');
  assert.equal(lines[2].length, 300);
});

test('writes under an extra folder keep it alive until they stop', async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'agent-a3.jsonl');
  fs.writeFileSync(file, '{"n":1}\n');
  makeOld(file);
  const out = path.join(dir, 'out', 'nested');
  fs.mkdirSync(out, { recursive: true });
  const log = path.join(out, 'run.log');
  fs.writeFileSync(log, 'start');
  const writer = setInterval(() => fs.writeFileSync(log, String(Date.now())), 150);
  setTimeout(() => clearInterval(writer), 2000);
  const started = Date.now();
  const r = await watch(file, { stallSec: 1, everySec: 0.2, extra: [path.join(dir, 'out')] });
  clearInterval(writer);
  assert.equal(r.status, 'stalled');
  assert.ok(Date.now() - started >= 2000, 'stalled while the extra folder was still being written');
  assert.ok(r.message.startsWith(`STALLED: no write in 1 s under ${file} and `), r.message);
});

test('a missing transcript exits 4 after the wait', (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'nope.jsonl');
  const r = run(file, '--wait', '1');
  assert.equal(r.status, 4);
  assert.equal(r.stderr.trim(), `MISSING ${file}`);
});

test('a worker that finishes before its transcript appears exits 0 silently', (t) => {
  const dir = scratch(t);
  fs.writeFileSync(path.join(dir, 'agent-a5.meta.json'), '{"finished":true}');
  const r = run(path.join(dir, 'agent-a5.jsonl'), '--wait', '5');
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('the stall output shows the start of each of the last two complete lines, however long', (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'agent-a4.jsonl');
  const line = (tag, n) => tag + '-'.repeat(n - tag.length);
  // 1500 and 700 characters: a fixed 600-byte tail would cut both; 10000 forces more than one read chunk.
  for (const [a, b] of [[1500, 700], [10000, 9000]]) {
    fs.writeFileSync(file, ['{"n":0}', line('first-start', a), line('second-start', b)].join('\n') + '\n');
    makeOld(file);
    const r = run(file, '--stall', '1', '--every', '0.2');
    assert.equal(r.status, 2);
    const lines = r.stderr.trimEnd().split(/\r?\n/);
    assert.equal(lines.length, 3);
    assert.equal(lines[1], line('first-start', a).slice(0, 300));
    assert.equal(lines[2], line('second-start', b).slice(0, 300));
  }
});

test('bad arguments exit 1 with usage', () => {
  for (const args of [[], ['f.jsonl', '--stall', 'x'], ['f.jsonl', '--stall', '0'], ['f.jsonl', '--bogus']]) {
    const r = run(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /usage: node watchdog\.mjs/);
  }
});

// Fake session: <root>/<session>.jsonl (parent) and <root>/<session>/subagents/agent-<id>.jsonl, the parent holding
// real JSONL lines. `parent: null` leaves the parent missing; `transcript: false` leaves the agent transcript missing.
const toLine = (l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n';
function fakeSession(t, { parent = [], transcript = true, stale = true, id = 'a9' } = {}) {
  const root = scratch(t);
  const sub = path.join(root, 's1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(sub, `agent-${id}.jsonl`);
  const parentFile = path.join(root, 's1.jsonl');
  if (transcript) {
    fs.writeFileSync(file, '{"n":1}\n');
    if (stale) makeOld(file);
  }
  if (parent) fs.writeFileSync(parentFile, parent.map(toLine).join(''));
  return { root, file, parentFile };
}
const append = (s, ...lines) => fs.appendFileSync(s.parentFile, lines.map(toLine).join(''));

const toolUse = (name, input, useId = 'toolu_x') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: useId, name, input }] } });
const stopCall = (id, useId = 'toolu_x') => toolUse('TaskStop', { task_id: id }, useId);
const stopText = (id) => JSON.stringify({ message: `Successfully stopped task: ${id} (desc)`, task_id: id, task_type: 'local_agent' });
const toolResult = (content, useId = 'toolu_x', extra = {}) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: useId, content, ...extra }] } });
const stopResult = (id, useId = 'toolu_x') => toolResult(stopText(id), useId);
const resumeCall = (to) => toolUse('SendMessage', { to, message: 'go on' }, 'toolu_z');
const notifyText = (id, status) => `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_y</tool-use-id>\n<status>${status}</status>\n<summary>Agent "desc" was stopped</summary>\n</task-notification>`;
const notify = (id, status = 'killed') => ({ type: 'queue-operation', operation: 'enqueue', content: notifyText(id, status) });

const quick = { stallSec: 1, everySec: 0.2, waitSec: 1 };
const assertFinished = async (s) => assert.deepEqual(await watch(s.file, quick), { status: 'finished', message: '' });
const assertStalled = async (s) => assert.equal((await watch(s.file, quick)).status, 'stalled');

test('a confirmed TaskStop makes a stale agent finished', async (t) => {
  await assertFinished(fakeSession(t, { parent: [stopCall('a9'), stopResult('a9')] }));
});

test('a confirmed TaskStop whose result is given as text items makes the agent finished', async (t) => {
  const result = toolResult([{ type: 'text', text: stopText('a9') }]);
  await assertFinished(fakeSession(t, { parent: [stopCall('a9'), result] }));
});

test('a killed notification alone makes a stale agent finished', async (t) => {
  await assertFinished(fakeSession(t, { parent: [notify('a9')] }));
});

test('a stopped agent exits 0 silently from the command line', (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9'), stopResult('a9')] });
  const r = run(s.file, '--stall', '1', '--every', '0.2');
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('a stop that exists before the transcript does finishes the agent without the wait', async (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9'), stopResult('a9')], transcript: false });
  const started = Date.now();
  assert.deepEqual(await watch(s.file, { ...quick, waitSec: 5 }), { status: 'finished', message: '' });
  assert.ok(Date.now() - started < 3000);
});

test('a stop appended after watching started finishes the agent', async (t) => {
  const s = fakeSession(t, { stale: false });
  setTimeout(() => append(s, stopCall('a9'), stopResult('a9')), 400);
  const started = Date.now();
  assert.equal((await watch(s.file, { stallSec: 2, everySec: 0.2 })).status, 'finished');
  assert.ok(Date.now() - started < 1800, 'finished before the stall window ran out');
});

const quoted = `${notifyText('a9', 'killed')}\n${stopText('a9')}`;
const stopBoundaries = {
  'a stop for another id': [stopCall('b1', 'toolu_b'), stopResult('b1', 'toolu_b'), notify('b1')],
  'a stop for a longer id that starts with this id': [stopCall('a90'), stopResult('a90'), notify('a90')],
  'an error result (no task found)': [stopCall('a9'), toolResult('No task found with ID: a9', 'toolu_x', { is_error: true })],
  'a call with no result yet': [stopCall('a9')],
  'a success-shaped result returned to another tool': [toolUse('Bash', { command: 'echo' }, 'toolu_b'), stopResult('a9', 'toolu_b')],
  'a success-shaped result with no matching call': [stopResult('a9', 'toolu_none')],
  'the text inside an assistant message': [{ type: 'assistant', message: { content: [{ type: 'text', text: quoted }] } }],
  'the text inside an attachment': [{ type: 'attachment', attachment: { type: 'queued_command', prompt: quoted } }],
  'the text inside a queue-operation remove line': [{ type: 'queue-operation', operation: 'remove', content: notifyText('a9', 'killed') }],
  'the text inside an api-request-blob line': [{ type: 'api-request-blob', blob: quoted }],
  'a missing parent': null,
};
for (const [name, parent] of Object.entries(stopBoundaries)) {
  test(`stop boundary: ${name} leaves the agent STALLED`, async (t) => {
    await assertStalled(fakeSession(t, { parent }));
  });
}

test('stop boundary: a transcript path outside the subagents shape leaves the agent STALLED', async (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9'), stopResult('a9')], transcript: false });
  const file = path.join(s.root, 's1', 'other', 'agent-a9.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"n":1}\n');
  makeOld(file);
  assert.equal((await watch(file, quick)).status, 'stalled');
});

test('resume: a SendMessage to the id after the stop leaves the agent STALLED', async (t) => {
  await assertStalled(fakeSession(t, { parent: [stopCall('a9'), stopResult('a9'), resumeCall('a9')] }));
});

test('resume: a stop and its resume appended between two checks leave the agent STALLED', async (t) => {
  const s = fakeSession(t, { stale: false });
  setTimeout(() => append(s, stopCall('a9'), stopResult('a9'), resumeCall('a9')), 400);
  assert.equal((await watch(s.file, { stallSec: 1.5, everySec: 0.2 })).status, 'stalled');
});

test('resume: stop, resume, stop finishes the agent', async (t) => {
  await assertFinished(fakeSession(t, { parent: [stopCall('a9'), stopResult('a9'), resumeCall('a9'), notify('a9')] }));
});

test('resume: a killed notification followed by a completed one leaves the agent STALLED', async (t) => {
  await assertStalled(fakeSession(t, { parent: [notify('a9'), notify('a9', 'completed')] }));
});

// Counts the bytes the reader takes from the file through the injected io.
function countingIo() {
  const io = { bytes: 0, openSync: fs.openSync, fstatSync: fs.fstatSync, closeSync: fs.closeSync };
  io.readSync = (...a) => { const n = fs.readSync(...a); io.bytes += n; return n; };
  return io;
}
const sizeOf = (f) => fs.statSync(f).size;

test('reader reads the whole file once, then 0 bytes while unchanged, then only the appended bytes', (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9'), stopResult('a9')] });
  const io = countingIo();
  const reader = dog.stopReader(s.file, io);
  assert.equal(reader.stopped(), true);
  assert.equal(io.bytes, sizeOf(s.parentFile));
  assert.equal(reader.offset, sizeOf(s.parentFile));
  assert.equal(reader.stopped(), true);
  assert.equal(io.bytes, sizeOf(s.parentFile));
  const before = io.bytes;
  append(s, { type: 'assistant', n: 3 });
  assert.equal(reader.stopped(), true);
  assert.equal(io.bytes - before, JSON.stringify({ type: 'assistant', n: 3 }).length + 1);
  assert.equal(reader.offset, sizeOf(s.parentFile));
});

test('reader counts a half-written notification only once its newline arrives', (t) => {
  const s = fakeSession(t, { parent: [] });
  const io = countingIo();
  const reader = dog.stopReader(s.file, io);
  const line = JSON.stringify(notify('a9'));
  fs.appendFileSync(s.parentFile, line);
  assert.equal(reader.stopped(), false);
  assert.equal(reader.offset, line.length);
  fs.appendFileSync(s.parentFile, '\n');
  assert.equal(reader.stopped(), true);
  assert.equal(io.bytes, line.length + 1);
});

test('reader keeps a UTF-8 character split across two reads (id with an accent)', (t) => {
  const s = fakeSession(t, { parent: [], id: 'é9' });
  const reader = dog.stopReader(s.file, countingIo());
  const bytes = Buffer.from(toLine(notify('é9')));
  const cut = bytes.indexOf(0xc3) + 1;
  fs.appendFileSync(s.parentFile, bytes.subarray(0, cut));
  assert.equal(reader.stopped(), false);
  fs.appendFileSync(s.parentFile, bytes.subarray(cut));
  assert.equal(reader.stopped(), true);
});

test('reader matches a TaskStop result that arrives in a later read than its call', (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9')] });
  const reader = dog.stopReader(s.file, countingIo());
  assert.equal(reader.stopped(), false);
  append(s, stopResult('a9'));
  assert.equal(reader.stopped(), true);
});

test('reader rereads a shrunk file from 0 and drops the old state', (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9'), stopResult('a9'), { type: 'assistant', pad: 'x'.repeat(200) }] });
  const io = countingIo();
  const reader = dog.stopReader(s.file, io);
  assert.equal(reader.stopped(), true);
  const first = io.bytes;
  fs.writeFileSync(s.parentFile, toLine({ type: 'assistant', n: 1 }));
  assert.equal(reader.stopped(), false);
  assert.equal(io.bytes - first, sizeOf(s.parentFile));
  assert.equal(reader.offset, sizeOf(s.parentFile));
});

test('reader keeps its last state and never throws when the parent goes missing or becomes a directory', (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9'), stopResult('a9')] });
  const reader = dog.stopReader(s.file, countingIo());
  assert.equal(reader.stopped(), true);
  fs.rmSync(s.parentFile);
  assert.equal(reader.stopped(), true);
  fs.mkdirSync(s.parentFile);
  assert.equal(reader.stopped(), true);
  const never = dog.stopReader(s.file, countingIo());
  assert.equal(never.stopped(), false);
});

test('reader returns false without any read for a path outside the subagents shape', (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9'), stopResult('a9')] });
  const io = countingIo();
  const reader = dog.stopReader(path.join(s.root, 's1', 'other', 'agent-a9.jsonl'), io);
  assert.equal(reader.stopped(), false);
  assert.equal(io.bytes, 0);
});

// Heartbeat: the sibling <transcript without .jsonl>.heartbeat is one more activity source.
test('a fresh heartbeat keeps a stale transcript alive until its writes end', async (t) => {
  const s = fakeSession(t);
  const beat = s.file.replace(/\.jsonl$/, '.heartbeat');
  fs.writeFileSync(beat, 'start');
  const writer = setInterval(() => fs.writeFileSync(beat, String(Date.now())), 150);
  setTimeout(() => clearInterval(writer), 2000);
  const started = Date.now();
  const r = await watch(s.file, { stallSec: 1, everySec: 0.2 });
  clearInterval(writer);
  assert.equal(r.status, 'stalled');
  assert.ok(Date.now() - started >= 2000, 'stalled while the heartbeat was still being written');
  assert.ok(r.message.startsWith(`STALLED: no write in 1 s under ${s.file}\n`), r.message);
});

test('a missing or old heartbeat changes nothing: the stale transcript stalls at once', async (t) => {
  const s = fakeSession(t);
  const started = Date.now();
  assert.equal((await watch(s.file, { stallSec: 1, everySec: 0.2 })).status, 'stalled');
  const beat = s.file.replace(/\.jsonl$/, '.heartbeat');
  fs.writeFileSync(beat, 'old');
  makeOld(beat);
  assert.equal((await watch(s.file, { stallSec: 1, everySec: 0.2 })).status, 'stalled');
  assert.ok(Date.now() - started < 1000);
});

test('resume: a SendMessage issued before the TaskStop result arrives cancels that stop', (t) => {
  const s = fakeSession(t, { parent: [stopCall('a9'), resumeCall('a9'), stopResult('a9')] });
  assert.equal(dog.stopReader(s.file, countingIo()).stopped(), false);
  const r = run(s.file, '--stall', '1', '--every', '0.2');
  assert.equal(r.status, 2);
});

test('reader: a malformed result item does not hide later events', (t) => {
  const malformed = toolResult([{ type: 'text', text: { toString: null } }], 't2');
  const s = fakeSession(t, { parent: [stopCall('a9', 't1'), stopResult('a9', 't1'), stopCall('a9', 't2'), malformed, resumeCall('a9')] });
  assert.equal(dog.stopReader(s.file, countingIo()).stopped(), false);
});
