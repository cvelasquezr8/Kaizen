import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { instructionHash } from './instructions.mjs';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-instructions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const put = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const HEX = /^[0-9a-f]{64}$/;

// A claude home and a Kaizen root under `dir`; the manifest lists `files` plus any `extraKeys`.
function build(dir, { claude = 'core\nKAIZEN_ROOT=/a/b\n', files = { 'skills/s/SKILL.md': 'skill\n', 'agents/a.md': 'agent\n' }, method = { 'one.md': 'm1\n', 'two.md': 'm2\n' }, extraKeys = [] } = {}) {
  const claudeHome = path.join(dir, 'home');
  const kaizenRoot = path.join(dir, 'root');
  if (claude !== null) put(path.join(claudeHome, 'CLAUDE.md'), claude);
  for (const [k, v] of Object.entries(files)) put(path.join(claudeHome, k), v);
  put(path.join(claudeHome, 'kaizen', 'manifest.json'), JSON.stringify({ files: Object.fromEntries([...Object.keys(files), ...extraKeys].map((k) => [k, '0'])) }));
  fs.mkdirSync(path.join(kaizenRoot, 'method'), { recursive: true });
  for (const [k, v] of Object.entries(method)) put(path.join(kaizenRoot, 'method', k), v);
  return { claudeHome, kaizenRoot };
}
const hash = (env, extra = {}) => instructionHash({ ...env, ...extra });

test('hash: same files give the same hash', (t) => {
  const env = build(scratch(t));
  assert.match(hash(env), HEX);
  assert.equal(hash(env), hash(env));
});

test('hash: CRLF and LF content give the same hash', (t) => {
  const crlf = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.replace(/\n/g, '\r\n')]));
  const files = { 'skills/s/SKILL.md': 'a\nb\n', 'agents/a.md': 'x\ny' };
  const method = { 'one.md': 'm\nn\n' };
  const lf = build(scratch(t), { claude: 'c\nd\n', files, method });
  const cr = build(scratch(t), { claude: 'c\r\nd\r\n', files: crlf(files), method: crlf(method) });
  assert.equal(hash(lf), hash(cr));
});

test('hash: a changed skill byte changes the hash', (t) => {
  const env = build(scratch(t));
  const before = hash(env);
  put(path.join(env.claudeHome, 'skills/s/SKILL.md'), 'skilL\n');
  assert.notEqual(hash(env), before);
});

test('hash: a changed CLAUDE.md byte changes the hash', (t) => {
  const env = build(scratch(t));
  const before = hash(env);
  put(path.join(env.claudeHome, 'CLAUDE.md'), 'Core\nKAIZEN_ROOT=/a/b\n');
  assert.notEqual(hash(env), before);
});

test('hash: a changed method file changes the hash', (t) => {
  const env = build(scratch(t));
  const before = hash(env);
  put(path.join(env.kaizenRoot, 'method', 'two.md'), 'm3\n');
  assert.notEqual(hash(env), before);
});

test('hash: a deleted manifest-listed file changes the hash', (t) => {
  const env = build(scratch(t));
  const before = hash(env);
  fs.rmSync(path.join(env.claudeHome, 'agents/a.md'));
  assert.match(hash(env), HEX);
  assert.notEqual(hash(env), before);
});

test('hash: kaizen/ manifest keys are ignored', (t) => {
  const plain = build(scratch(t));
  const env = build(scratch(t), { extraKeys: ['kaizen/hooks/h.mjs'] });
  put(path.join(env.claudeHome, 'kaizen/hooks/h.mjs'), 'code');
  const before = hash(env);
  assert.equal(before, hash(plain));
  put(path.join(env.claudeHome, 'kaizen/hooks/h.mjs'), 'other code');
  assert.equal(hash(env), before);
  fs.rmSync(path.join(env.claudeHome, 'kaizen/hooks/h.mjs'));
  assert.equal(hash(env), before);
});

test('hash: files the manifest does not list are ignored', (t) => {
  const env = build(scratch(t));
  const before = hash(env);
  put(path.join(env.claudeHome, 'skills/unlisted/SKILL.md'), 'not installed by the kit');
  put(path.join(env.kaizenRoot, 'method', 'notes.txt'), 'not a method doc');
  assert.equal(hash(env), before);
});

test('hash: two root folder names give the same hash', (t) => {
  const a = build(path.join(scratch(t), 'first-name'));
  const b = build(path.join(scratch(t), 'a very different folder'));
  assert.equal(hash(a), hash(b));
});

test('hash: a different KAIZEN_ROOT line gives the same hash', (t) => {
  const a = build(scratch(t), { claude: 'core\nKAIZEN_ROOT=/one/Kaizen\nend\n' });
  const b = build(scratch(t), { claude: 'core\r\nKAIZEN_ROOT=/elsewhere/clone\r\nend\r\n' });
  assert.equal(hash(a), hash(b));
  const C = 'C' + ':'; // built from pieces so this source holds no drive-letter path
  const d = build(scratch(t), { claude: `core\nKAIZEN_ROOT=${C}/one/Kaizen\nend\n` });
  assert.equal(hash(d), hash(b));
  const c = build(scratch(t), { claude: 'core\nKAIZEN_ROOT=/x\nEND\n' });
  assert.notEqual(hash(a), hash(c));
});

test('hash: empty manifest files and empty method folder still hash', (t) => {
  const env = build(scratch(t), { files: {}, method: {} });
  assert.match(hash(env), HEX);
});

test('hash: a missing CLAUDE.md hashes as missing, not null', (t) => {
  const env = build(scratch(t));
  const withFile = hash(env);
  fs.rmSync(path.join(env.claudeHome, 'CLAUDE.md'));
  const without = hash(env);
  assert.match(without, HEX);
  assert.notEqual(without, withFile);
});

test('hash: returns only a 64 hex digest', (t) => {
  const dir = scratch(t);
  const env = build(dir);
  const h = hash(env);
  assert.equal(typeof h, 'string');
  assert.match(h, HEX);
  assert.ok(!h.includes(path.basename(dir)));
});

test('unknown: missing manifest gives null', (t) => {
  const env = build(scratch(t));
  fs.rmSync(path.join(env.claudeHome, 'kaizen', 'manifest.json'));
  assert.equal(hash(env), null);
});

test('unknown: manifest that is not JSON gives null', (t) => {
  const env = build(scratch(t));
  put(path.join(env.claudeHome, 'kaizen', 'manifest.json'), '{ not json');
  assert.equal(hash(env), null);
});

test('unknown: manifest files not an object gives null', (t) => {
  const env = build(scratch(t));
  const manifest = path.join(env.claudeHome, 'kaizen', 'manifest.json');
  for (const body of ['{"files":[]}', '{"files":"x"}', '{"files":null}', '{}', 'null', '[]']) {
    put(manifest, body);
    assert.equal(hash(env), null, body);
  }
});

test('unknown: KAIZEN_ROOT unset gives null', (t) => {
  const env = build(scratch(t));
  const saved = process.env.KAIZEN_ROOT;
  delete process.env.KAIZEN_ROOT;
  t.after(() => { if (saved !== undefined) process.env.KAIZEN_ROOT = saved; });
  assert.equal(instructionHash({ claudeHome: env.claudeHome }), null);
});

test('unknown: missing method folder gives null', (t) => {
  const env = build(scratch(t));
  fs.rmSync(path.join(env.kaizenRoot, 'method'), { recursive: true });
  assert.equal(hash(env), null);
});

test('unknown: a null options argument gives null', (t) => {
  const saved = process.env.KAIZEN_ROOT;
  delete process.env.KAIZEN_ROOT;
  t.after(() => { if (saved !== undefined) process.env.KAIZEN_ROOT = saved; });
  assert.equal(instructionHash(null), null);
});

test('unknown: budget 0 gives null', (t) => {
  const env = build(scratch(t));
  let clock = 0;
  assert.equal(hash(env, { budgetMs: 0, now: () => ++clock }), null);
});

test('unknown: a slow clock stops after the budget', (t) => {
  const env = build(scratch(t));
  // Members: CLAUDE.md, two manifest files, two method files; the clock moves 100 per call.
  let calls = 0;
  assert.equal(hash(env, { budgetMs: 150, now: () => (calls++) * 100 }), null);
  assert.equal(calls, 3, 'start plus two checks, then no further file is read');
  // A clock that is fine until its last call, made after the last file: still null.
  let total = 0;
  assert.match(hash(env, { now: () => (total++, 0) }), HEX);
  let n = 0;
  assert.equal(hash(env, { budgetMs: 150, now: () => (++n === total ? 1000 : 0) }), null);
});

test('hash: matches the golden vector', (t) => {
  const dir = scratch(t);
  const claudeHome = path.join(dir, 'home');
  const kaizenRoot = path.join(dir, 'kaizen-root');
  put(path.join(claudeHome, 'CLAUDE.md'), 'a\r\nKAIZEN_ROOT=/somewhere/Kaizen\r\nb\r\n');
  put(path.join(claudeHome, 'skills/s/SKILL.md'), 'skill\n');
  put(path.join(claudeHome, 'agents/a.md'), 'agent');
  put(path.join(claudeHome, 'kaizen/hooks/h.mjs'), 'code');
  put(path.join(claudeHome, 'kaizen/manifest.json'), JSON.stringify({ files: {
    'agents/a.md': '0', 'agents/gone.md': '0', 'kaizen/hooks/h.mjs': '0', 'skills/s/SKILL.md': '0',
  } }));
  put(path.join(kaizenRoot, 'method/one.md'), 'm1\r\n');
  put(path.join(kaizenRoot, 'method/two.txt'), 'not a method file');
  assert.equal(instructionHash({ claudeHome, kaizenRoot }), 'ace83b33d39a50677b5bbb1955b1da2a6cdbd66b778e7d867adf9565024021a2');
});
