import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
