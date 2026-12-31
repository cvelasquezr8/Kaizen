import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sessionStateFile, sessionItems } from './session-items.mjs';

// os.tmpdir() reads these at each call, so the state files of these tests live in a folder of their own.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-session-items-'));
Object.assign(process.env, { TEMP: root, TMP: root, TMPDIR: root });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const LIMIT = 64 * 1024;
const put = (session, text) => {
  fs.mkdirSync(path.dirname(sessionStateFile(session)), { recursive: true });
  fs.writeFileSync(sessionStateFile(session), text);
};
// A JSON object of exactly `size` bytes, with two keys.
const sized = (size) => {
  const bare = JSON.stringify({ '001': '', '002': '' });
  return JSON.stringify({ '001': 'x'.repeat(size - bare.length), '002': '' });
};

test('the state file of a session is in the temp folder, named by its cleaned id', () => {
  assert.equal(sessionStateFile('a1-b2_c3'), path.join(os.tmpdir(), 'claude-item-context', 'a1-b2_c3.json'));
  assert.equal(sessionStateFile('../a b.c'), path.join(os.tmpdir(), 'claude-item-context', '___a_b_c.json'));
  assert.equal(sessionStateFile(12), path.join(os.tmpdir(), 'claude-item-context', '12.json'));
});

test('a regular file that holds a JSON object gives its keys', () => {
  put('two', '{"001":"h1","002":"h2"}');
  assert.deepEqual(sessionItems('two'), ['001', '002']);
  put('none', '{}');
  assert.deepEqual(sessionItems('none'), []);
});

test('anything else gives an empty list and does not throw', () => {
  assert.deepEqual(sessionItems('missing'), []);
  fs.mkdirSync(sessionStateFile('folder'), { recursive: true });
  assert.deepEqual(sessionItems('folder'), []);
  for (const [session, text] of [['empty', ''], ['broken', '{"001":'], ['list', '["001"]'], ['string', '"001"'], ['number', '1'], ['null', 'null']]) {
    put(session, text);
    assert.deepEqual(sessionItems(session), [], session);
  }
});

test('a file of 64 KB is read and one byte more is not', () => {
  put('at-limit', sized(LIMIT));
  assert.equal(fs.statSync(sessionStateFile('at-limit')).size, LIMIT);
  assert.deepEqual(sessionItems('at-limit'), ['001', '002']);
  put('over-limit', sized(LIMIT + 1));
  assert.deepEqual(sessionItems('over-limit'), []);
});

test('no session id gives an empty list, whatever file the folder holds', () => {
  for (const name of ['', 'undefined', 'null']) put(name, '{"001":"h"}');
  for (const session of ['', undefined, null]) assert.deepEqual(sessionItems(session), [], String(session));
});

test('title of an item: only keys of three digits are items, as the item hook writes them', () => {
  put('keys', '{"001":"h","12":"h","1234":"h","abc":"h","01a":"h","042":"h"}');
  assert.deepEqual(sessionItems('keys'), ['001', '042']);
  put('no-ids', '{"abc":"h","7":"h"}');
  assert.deepEqual(sessionItems('no-ids'), []);
});

test('title of an item: a state file that is a link is no item', (t) => {
  put('target', '{"001":"h"}');
  try { fs.symlinkSync(sessionStateFile('target'), sessionStateFile('linked'), 'file'); } catch (e) {
    if (e.code === 'EPERM') return t.skip('links need a privilege here');
    throw e;
  }
  assert.deepEqual(sessionItems('linked'), []);
});
