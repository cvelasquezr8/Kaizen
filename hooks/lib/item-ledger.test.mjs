import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordInItem } from './item-ledger.mjs';

const world = (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'item-ledger-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const item = path.join(base, '001 - Alpha');
  fs.mkdirSync(item);
  return { base, item };
};
const rows = (item) => fs.readFileSync(path.join(item, 'metrics', 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('writes the row, and a repeat of the same key writes nothing and returns null', async (t) => {
  const { item } = world(t);
  const first = await recordInItem(item, 'close', { task: 'T1' }, 'task');
  assert.equal(first.kind, 'close');
  assert.equal(await recordInItem(item, 'close', { task: 'T1' }, 'task'), null);
  assert.deepEqual(rows(item).map((x) => x.task), ['T1']);
  assert.equal((await recordInItem(item, 'close', { task: 'T2' }, 'task')).task, 'T2');
});

test('a metrics folder that is a link out of the item is refused and nothing is written', async (t) => {
  const { base, item } = world(t);
  const outside = path.join(base, 'elsewhere');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(item, 'metrics'), 'junction');
  await assert.rejects(recordInItem(item, 'close', { task: 'T1' }, 'task'), /ledger path outside the item folder/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a row the ledger schema refuses is thrown, not swallowed', async (t) => {
  const { item } = world(t);
  await assert.rejects(recordInItem(item, 'close', { task: 'bad id' }, 'task'), /bad task/);
});
