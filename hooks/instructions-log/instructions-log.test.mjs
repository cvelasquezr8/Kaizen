import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./instructions-log.mjs', import.meta.url));

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-instructions-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const run = (dir, input) => spawnSync(process.execPath, [script], {
  input: typeof input === 'string' ? input : JSON.stringify(input),
  encoding: 'utf8',
  env: { ...process.env, KAIZEN_GUARD_HOME: dir },
});
const logFile = (dir) => path.join(dir, 'logs', 'instructions.jsonl');
const records = (dir) => fs.readFileSync(logFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const load = (extra = {}) => ({
  session_id: 's-1', transcript_path: '/t.jsonl', cwd: '/work', hook_event_name: 'InstructionsLoaded',
  file_path: '/home/me/.claude/CLAUDE.md', memory_type: 'User', load_reason: 'session_start', ...extra,
});

test('a load appends one JSONL record with time, session, file, memoryType and loadReason, and stays silent', (t) => {
  const dir = home(t);
  const r = run(dir, load());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  const [rec, ...rest] = records(dir);
  assert.equal(rest.length, 0);
  assert.deepEqual(Object.keys(rec).sort(), ['file', 'loadReason', 'memoryType', 'session', 'time']);
  assert.equal(rec.session, 's-1');
  assert.equal(rec.file, '/home/me/.claude/CLAUDE.md');
  assert.equal(rec.memoryType, 'User');
  assert.equal(rec.loadReason, 'session_start');
  assert.ok(!Number.isNaN(Date.parse(rec.time)));
});

test('records append in order and an include keeps its parent file', (t) => {
  const dir = home(t);
  run(dir, load());
  run(dir, load({ file_path: '/home/me/.claude/RTK.md', load_reason: 'include', parent_file_path: '/home/me/.claude/CLAUDE.md' }));
  const [a, b] = records(dir);
  assert.equal(a.file, '/home/me/.claude/CLAUDE.md');
  assert.ok(!('parent' in a));
  assert.equal(b.file, '/home/me/.claude/RTK.md');
  assert.equal(b.loadReason, 'include');
  assert.equal(b.parent, '/home/me/.claude/CLAUDE.md');
});

test('only the named fields are logged: contents, globs and the prompt path never are', (t) => {
  const dir = home(t);
  const r = run(dir, load({ content: 'SECRET-BODY', globs: ['src/**'], trigger_file_path: '/x/y.ts', agent_id: 'a1' }));
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(logFile(dir), 'utf8');
  for (const leak of ['SECRET-BODY', 'src/**', '/x/y.ts', '/t.jsonl', '/work', 'a1']) assert.ok(!text.includes(leak), leak);
});

test('the log is bounded: past the size cap only the newest lines are kept', (t) => {
  const dir = home(t);
  fs.mkdirSync(path.dirname(logFile(dir)), { recursive: true });
  const pad = 'x'.repeat(500);
  fs.writeFileSync(logFile(dir), Array.from({ length: 400 }, (_, i) => JSON.stringify({ session: `old-${i}`, file: pad })).join('\n') + '\n');
  assert.ok(fs.statSync(logFile(dir)).size > 131072);
  const r = run(dir, load({ session_id: 'newest' }));
  assert.equal(r.status, 0, r.stderr);
  const recs = records(dir);
  assert.ok(recs.length <= 201, `${recs.length} records kept`);
  assert.equal(recs.at(-1).session, 'newest');
  assert.equal(recs.at(-2).session, 'old-399');
  assert.ok(fs.statSync(logFile(dir)).size < 131072);
});

test('30 hooks running at once over a full log keep the log valid and lose at most a few lines', async (t) => {
  const dir = home(t);
  fs.mkdirSync(path.dirname(logFile(dir)), { recursive: true });
  const pad = 'x'.repeat(2000); // still over the size cap after a trim, so every hook trims at the same time
  fs.writeFileSync(logFile(dir), Array.from({ length: 400 }, (_, i) => JSON.stringify({ session: `old-${i}`, file: pad })).join('\n') + '\n');
  await Promise.all(Array.from({ length: 30 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, KAIZEN_GUARD_HOME: dir }, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.on('close', resolve);
    child.stdin.end(JSON.stringify(load({ session_id: `c-${i}` })));
  })));
  const recs = records(dir);
  assert.ok(recs.length > 150, `${recs.length} records kept`);
  const fresh = new Set(recs.filter((r) => String(r.session).startsWith('c-')).map((r) => r.session));
  assert.ok(fresh.size >= 28, `${fresh.size} of 30 new records kept`); // a few appends landing between a hook's read and its rename may be lost
  assert.deepEqual(fs.readdirSync(path.dirname(logFile(dir))), ['instructions.jsonl']);
});

test('30 hooks over a 1100-line log keep every new record and leave no temp, lock or path-bearing stderr behind', async (t) => {
  const dir = home(t);
  fs.mkdirSync(path.dirname(logFile(dir)), { recursive: true });
  const line = (i) => JSON.stringify({ time: new Date().toISOString(), session: `old-${i}`, file: '/home/me/.claude/CLAUDE.md', memoryType: 'User', loadReason: 'session_start', pad: 'x'.repeat(40) });
  fs.writeFileSync(logFile(dir), Array.from({ length: 1100 }, (_, i) => line(i)).join('\n') + '\n');
  assert.ok(fs.statSync(logFile(dir)).size > 131072);
  const errors = [];
  await Promise.all(Array.from({ length: 30 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, KAIZEN_GUARD_HOME: dir }, stdio: ['pipe', 'ignore', 'pipe'] });
    child.stderr.on('data', (d) => errors.push(String(d)));
    child.on('error', reject);
    child.on('close', resolve);
    child.stdin.end(JSON.stringify(load({ session_id: `n-${i}` })));
  })));
  const recs = records(dir);
  assert.ok(recs.length > 150, `${recs.length} records kept`);
  const fresh = new Set(recs.filter((r) => String(r.session).startsWith('n-')).map((r) => r.session));
  assert.equal(fresh.size, 30, `${fresh.size} of 30 new records kept`);
  assert.deepEqual(fs.readdirSync(path.dirname(logFile(dir))), ['instructions.jsonl']);
  assert.ok(!errors.some((e) => /[\\/]/.test(e)), `stderr carries a path: ${errors.join('')}`);
});

test('bad input fails open:one stderr line, exit 0, nothing logged', (t) => {
  for (const bad of ['not json', 'null', '[]', JSON.stringify({ session_id: 's-1' }), JSON.stringify(load({ file_path: 7 }))]) {
    const dir = home(t);
    const r = run(dir, bad);
    assert.equal(r.status, 0, bad);
    assert.equal(r.stderr.trim().split('\n').length, 1, `${bad}: ${r.stderr}`);
    assert.match(r.stderr, /^instructions-log: /);
    assert.ok(!r.stderr.includes('not json'), `stderr echoes the input: ${r.stderr}`);
    assert.ok(!fs.existsSync(logFile(dir)), bad);
  }
});

test('an unwritable log fails open too', (t) => {
  const dir = home(t);
  fs.writeFileSync(path.join(dir, 'logs'), 'a file where the folder should be');
  const r = run(dir, load());
  assert.equal(r.status, 0);
  assert.match(r.stderr, /^instructions-log: .*\n$/);
});
