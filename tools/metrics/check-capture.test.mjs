import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-capture.mjs', import.meta.url));
const ID = '24147afd-0cbd-47fc-b766-1ceedfa56282';

function item(t, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-capture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (lines) {
    fs.mkdirSync(path.join(dir, 'metrics'));
    fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), lines.join('\n') + '\n');
  }
  return dir;
}
const row = (kind, fields) => JSON.stringify({ kind, time: '2026-12-11T10:00:00.000Z', ...fields });
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

test('one session row for the id passes', (t) => {
  const r = run(item(t, [row('session', { id: ID })]), ID);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), `capture OK: 1 session row for ${ID}`);
});

test('no session row for the id fails', (t) => {
  const r = run(item(t, [row('close', { task: 'T1' })]), ID);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), `capture FAIL: 0 session rows for ${ID}`);
});

test('two session rows for the id fail', (t) => {
  const r = run(item(t, [row('session', { id: ID }), row('session', { id: ID, note: 'again' })]), ID);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), `capture FAIL: 2 session rows for ${ID}`);
});

test('other kinds and other ids are ignored', (t) => {
  const r = run(item(t, [row('session', { id: 'other' }), row('tag', { agent: ID, task: 'T1', round: 1 }), row('session', { id: ID })]), ID);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /1 session row for/);
});

test('a torn line is skipped and the rest still counts', (t) => {
  const r = run(item(t, ['{"kind":"session","id":"' + ID.slice(0, 8), row('session', { id: ID })]), ID);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), `capture OK: 1 session row for ${ID}`);
  assert.match(r.stderr, /1 unreadable line/);
});

test('missing id or item folder is a usage error', (t) => {
  const dir = item(t, [row('session', { id: ID })]);
  for (const args of [[dir], []]) {
    const r = run(...args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage:/);
  }
});

test('missing ledger fails with 0 rows', (t) => {
  const r = run(item(t), ID);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), `capture FAIL: 0 session rows for ${ID}`);
});

const raw = (...objs) => objs.map((o) => JSON.stringify(o));

test('a session row without time still counts', (t) => {
  const r = run(item(t, raw({ kind: 'session', id: ID })), ID);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), `capture OK: 1 session row for ${ID}`);
});

test('a row with an extra field still counts', (t) => {
  const r = run(item(t, raw({ kind: 'session', id: ID, time: 'x', extra: true })), ID);
  assert.equal(r.status, 0);
});

test('a numeric id matches its string form', (t) => {
  const r = run(item(t, raw({ kind: 'session', id: 123 })), '123');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'capture OK: 1 session row for 123');
});

test('two matching rows, one schema-invalid, give FAIL 2', (t) => {
  const r = run(item(t, [row('session', { id: ID }), ...raw({ kind: 'session', id: ID, time: 'not a date' })]), ID);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), `capture FAIL: 2 session rows for ${ID}`);
});

test('an id that is only a prefix does not match', (t) => {
  const r = run(item(t, [row('session', { id: ID })]), ID.slice(0, 8));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /0 session rows/);
});

test('a BOM and CRLF line endings still count', (t) => {
  const dir = item(t, []);
  fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), '\uFEFF' + row('session', { id: ID }) + '\r\n\r\n' + row('close', { task: 'T1' }) + '\r\n');
  const r = run(dir, ID);
  assert.equal(r.status, 0);
});
