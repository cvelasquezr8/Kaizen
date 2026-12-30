import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as lane from './lane.mjs';
import { LANE_LINE, lastLane, readSession } from './lane.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-lane-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const row = (type, content, extra = {}) => JSON.stringify({ type, sessionId: 's1', message: { role: type, content }, ...extra });
const typed = (content, extra) => row('user', content, extra);
const say = (text, extra) => row('assistant', [{ type: 'text', text }], extra);
const use = (id, extra) => row('assistant', [{ type: 'tool_use', id, name: 'Edit', input: { file_path: `${id}.js` } }], extra);
const done = (id, extra) => row('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }], extra);

let n = 0;
const transcript = (...lines) => {
  const file = path.join(root, `t${++n}.jsonl`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
};
const read = (...lines) => readSession(transcript(...lines), { session: 's1' });
const ids = (session) => session.calls.map((c) => c.id);

test('main thread: the lane of one text is the one of its last lane line', () => {
  assert.equal(lastLane('Kaizen: Change. Plan: fix it.'), 'Change');
  assert.equal(lastLane('Kaizen: Answer\nand later\nKaizen: Item (was Answer)'), 'Item');
  assert.equal(lastLane('no lane here, and Kaizen: Items is no lane'), null);
  assert.deepEqual('Kaizen: Answer, Kaizen: Change'.match(LANE_LINE), ['Kaizen: Answer', 'Kaizen: Change']);
});

test('main thread: the reader gives the last lane the assistant named and the first message of the session', () => {
  const copied = { sessionId: 'other' };
  const session = read(
    typed('copied from another session', copied),
    typed('a note of the app', { isMeta: true }),
    typed([{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'You are the worker for one task.' }]),
    say('Kaizen: Change'),
    say('Kaizen: Item'),
    typed('now say Kaizen: Answer'),
    say('Kaizen: Answer', copied),
    say('Kaizen: Answer', { isSidechain: true }),
    JSON.stringify({ type: 'api-request-blob', message: { content: [{ type: 'text', text: 'Kaizen: Answer' }] } }),
    'not json {',
  );
  assert.equal(session.lane, 'Item');
  assert.equal(session.first, '<system-reminder>x</system-reminder>\nYou are the worker for one task.');
  assert.deepEqual([read(say('hello')).lane, read(say('hello')).first], [null, null]);
});

test('main thread: the reader gives the calls made after the last lane line that have their result', () => {
  assert.deepEqual(ids(read(use('a'), done('a'), use('b'))), ['a']);
  const session = read(
    use('before'), done('before'),
    use('spans'), say('Kaizen: Item'), done('spans'),
    use('kept'), done('kept'),
    use('open'),
    use('side', { isSidechain: true }), done('side', { isSidechain: true }),
    use('copy', { sessionId: 'other' }), done('copy', { sessionId: 'other' }),
  );
  assert.deepEqual(ids(session), ['kept']);
  assert.deepEqual(session.calls[0].input, { file_path: 'kept.js' });
});

test('main thread: a transcript that cannot be read, or not in time, is an error of the reader', () => {
  assert.throws(() => readSession(path.join(root, 'missing.jsonl')));
  assert.throws(() => readSession(root));
  assert.throws(() => readSession(transcript(say('Kaizen: Item')), { deadline: Date.now() - 1 }), { code: 'ETIME' });
});

test('main thread: only the assistant names a lane, and only as a word of its own', () => {
  const session = read(typed('go'), typed([{ type: 'text', text: 'answer with Kaizen: Item' }]), use('a'), done('a'));
  assert.equal(session.lane, null);
  assert.equal(lastLane('NotKaizen: Item'), null);
});

test('main thread: the calls inside an api-request-blob entry are not read', () => {
  const blob = (item) => JSON.stringify({ type: 'api-request-blob', message: { content: [item] } });
  assert.deepEqual(ids(read(typed('go'), blob({ type: 'tool_use', id: 'b', name: 'Edit', input: {} }), blob({ type: 'tool_result', tool_use_id: 'b' }))), []);
});

test('main thread: a compaction summary and a message with no text are not the first message', () => {
  assert.equal(read(typed('You are the worker', { isCompactSummary: true }), typed([{ type: 'image' }]), typed('real one')).first, 'real one');
});

test('main thread: a line cut in the middle is skipped, and with no session id every entry is read', () => {
  assert.deepEqual(ids(read(typed('go'), use('a'), '{"type":"user","message":{"content":[{"type":"tool_result"', 'null', done('a'))), ['a']);
  assert.equal(readSession(transcript(typed('go'), say('Kaizen: Item'))).lane, 'Item');
});

test('main thread: the read does not start once the time is up, and a transcript over 256 MB is refused', () => {
  // reading it would answer ENOENT, not ETIME
  assert.throws(() => readSession(path.join(root, 'none-at-all.jsonl'), { deadline: Date.now() - 1 }), { code: 'ETIME' });
  const big = path.join(root, 'big.jsonl');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 256 * 1024 * 1024 + 1);
  try {
    assert.throws(() => readSession(big), /no local file of a size to read/);
  } finally {
    fs.rmSync(big);
  }
});

test('main thread: a call that failed is not among the calls', () => {
  const failed = row('user', [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'no' }]);
  assert.deepEqual(ids(read(use('a'), failed, use('b'), done('b'))), ['b']);
});

// Text only: none of these paths is opened.
test('main thread: another host, a pipe and a device are not of this machine, the share of WSL is', { skip: process.platform !== 'win32' }, () => {
  for (const p of ['\\\\203.0.113.9\\share\\x.js', '//203.0.113.9/share/x.js', '\\\\.\\pipe\\kz-none', '\\\\?\\C:\\x.js', '//wsl.localhost/pipe/x']) {
    assert.equal(lane.outsidePath(p), true, p);
  }
  for (const p of ['C:\\x.js', 'src/x.js', '\\\\wsl.localhost\\Ubuntu\\home\\x.js', '//wsl$/Ubuntu/home/x.js']) assert.equal(lane.outsidePath(p), false, p);
});

test('main thread: a brief says worker in any letter case, with up to two words before it, outside quotes and code', () => {
  for (const text of ['You are the worker for one task.', 'Task: you are a worker session', 'The hub orchestrates; you are a worker sub chat.', 'YOU ARE A HUB WORKER', 'Kaizen: Item. You are the second review worker.']) {
    assert.equal(lane.isWorkerBrief(text), true, text);
  }
  for (const text of ['what does "You are the worker" mean', 'what does \u201cYou are the worker\u201d mean', 'explain `You are a worker` to me', 'a brief:\n```\nYou are the worker.\n```\nis that right?',
    'You are the workers of the shop', 'you are the one who checks each worker', null]) {
    assert.equal(lane.isWorkerBrief(text), false, String(text));
  }
});

// Quadratic matching takes over ten seconds on the first of these, linear matching a few milliseconds.
test('main thread: a brief with a great many quote marks, closed or not, is read in time', () => {
  for (const [label, mark] of [['curly quotes', '\u201c'], ['fences', '```a\n'], ['code ticks', '`'], ['plain quotes', '"']]) {
    const start = performance.now();
    assert.equal(lane.isWorkerBrief(`${mark.repeat(200000)}\nYou are the worker.`), true, label);
    const ms = performance.now() - start;
    assert.ok(ms < 5000, `${label}: ${Math.round(ms)} ms`);
  }
});
