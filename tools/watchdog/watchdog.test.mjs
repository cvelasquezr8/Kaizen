import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { watch } from './watchdog.mjs';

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
