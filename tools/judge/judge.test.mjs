import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./judge.mjs', import.meta.url));

// Every test gets its own store home and its own HOME, so the real ~/.kaizen is never touched.
function judge(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-judge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'kz');
  const env = { ...process.env, KAIZEN_JUDGE_HOME: home, HOME: dir, USERPROFILE: dir };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
    return { out: r.stdout, err: r.stderr, code: r.status };
  };
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  const storeRoot = () => JSON.parse(fs.readFileSync(path.join(home, 'judge.json'), 'utf8')).root;
  // A run verdict file as the tripwire writes it, bound to the sha256 of the transcript it checked.
  const verdict = (id, v, transcript) => {
    fs.mkdirSync(path.join(home, 'runs'), { recursive: true });
    const digest = crypto.createHash('sha256').update(fs.readFileSync(transcript)).digest('hex');
    fs.writeFileSync(path.join(home, 'runs', `${id}.json`), JSON.stringify({ verdict: v, digest }));
  };
  return { dir, home, env, run, write, storeRoot, verdict };
}
const scoresFile = (j, item) => path.join(j.home, 'scores', `${item}.md`);

test('init creates a random 128-bit store once and records it only in judge.json', (t) => {
  const j = judge(t);
  const r = j.run('init');
  assert.equal(r.code, 0, r.err);
  const root = j.storeRoot();
  assert.equal(path.dirname(root), path.join(j.home, 'judge'));
  assert.match(path.basename(root), /^[0-9a-f]{32}$/);
  assert.ok(fs.statSync(root).isDirectory());
  assert.ok(!r.out.includes(path.basename(root)) && !r.err.includes(path.basename(root)), 'the store path must not be printed');
  // A second init changes nothing: still one store, same root.
  const again = j.run('init');
  assert.equal(again.code, 0, again.err);
  assert.equal(j.storeRoot(), root);
  assert.deepEqual(fs.readdirSync(path.join(j.home, 'judge')), [path.basename(root)]);
});

test('put stores the key under the store and adds a random marker token', (t) => {
  const j = judge(t);
  j.run('init');
  const src = j.write('key.md', 'expected: 42\n');
  const a = j.run('put', 'feat-x', 'T1', src);
  assert.equal(a.code, 0, a.err);
  const stored = path.join(j.storeRoot(), 'feat-x', 'T1.md');
  const text = fs.readFileSync(stored, 'utf8');
  assert.ok(text.startsWith('expected: 42'));
  const token = /KZMK-[0-9a-f]{32}/.exec(text);
  assert.ok(token, 'marker token missing from the key file');
  assert.ok(!a.out.includes(j.storeRoot()) && !a.out.includes(token[0]), 'put must not print the path or the token');
  // A second key gets a different token; the source file is left alone.
  j.run('put', 'feat-x', 'T2', src);
  const other = /KZMK-[0-9a-f]{32}/.exec(fs.readFileSync(path.join(j.storeRoot(), 'feat-x', 'T2.md'), 'utf8'));
  assert.notEqual(other[0], token[0]);
  assert.equal(fs.readFileSync(src, 'utf8'), 'expected: 42\n');
});

test('put before init, with a missing file or a directory is refused', (t) => {
  const j = judge(t);
  const src = j.write('key.md', 'k');
  assert.equal(j.run('put', 'feat-x', 'T1', src).code, 1);
  j.run('init');
  assert.equal(j.run('put', 'feat-x', 'T1', path.join(j.dir, 'nope.md')).code, 1);
  assert.equal(j.run('put', 'feat-x', 'T1', j.dir).code, 1);
});

test('score appends to scores/<item>.md only when the run is clean for the current transcript', (t) => {
  const j = judge(t);
  const tr = j.write('transcript.jsonl', 'line one\n');
  j.verdict('agent-1', 'clean', tr);
  const r = j.run('score', 'feat-x', 'T1', '--run', 'agent-1', '--transcript', tr, '--value', '9/10');
  assert.equal(r.code, 0, r.err);
  const text = fs.readFileSync(scoresFile(j, 'feat-x'), 'utf8');
  assert.match(text, /T1/);
  assert.match(text, /agent-1/);
  assert.match(text, /9\/10/);
  // A second score appends; it does not replace the first.
  j.run('score', 'feat-x', 'T2', '--run', 'agent-1', '--transcript', tr);
  const both = fs.readFileSync(scoresFile(j, 'feat-x'), 'utf8');
  assert.match(both, /T1/);
  assert.match(both, /T2/);
});

test('score is refused (exit 1, nothing written) for a missing, contaminated or could-not-check verdict', (t) => {
  const j = judge(t);
  const tr = j.write('transcript.jsonl', 'line one\n');
  const args = (id) => ['score', 'feat-x', 'T1', '--run', id, '--transcript', tr];
  assert.equal(j.run(...args('ghost')).code, 1, 'missing verdict file');
  j.verdict('dirty', 'contaminated', tr);
  assert.equal(j.run(...args('dirty')).code, 1, 'contaminated');
  j.verdict('unsure', 'could-not-check', tr);
  assert.equal(j.run(...args('unsure')).code, 1, 'could-not-check');
  fs.writeFileSync(path.join(j.home, 'runs', 'broken.json'), '{not json');
  assert.equal(j.run(...args('broken')).code, 1, 'unreadable verdict file');
  fs.writeFileSync(path.join(j.home, 'runs', 'bare.json'), JSON.stringify({ verdict: 'clean' }));
  assert.equal(j.run(...args('bare')).code, 1, 'clean without a digest');
  assert.ok(!fs.existsSync(scoresFile(j, 'feat-x')), 'a refused score must not create the scores file');
});

test('score is refused when the transcript changed after the clean verdict or cannot be read', (t) => {
  const j = judge(t);
  const tr = j.write('transcript.jsonl', 'line one\n');
  j.verdict('agent-1', 'clean', tr);
  fs.appendFileSync(tr, 'the agent was resumed\n');
  assert.equal(j.run('score', 'feat-x', 'T1', '--run', 'agent-1', '--transcript', tr).code, 1);
  assert.equal(j.run('score', 'feat-x', 'T1', '--run', 'agent-1', '--transcript', path.join(j.dir, 'gone.jsonl')).code, 1);
  assert.ok(!fs.existsSync(scoresFile(j, 'feat-x')));
  // Without --transcript the digest cannot be checked: usage error, nothing written.
  assert.equal(j.run('score', 'feat-x', 'T1', '--run', 'agent-1').code, 2);
});

test('rotate moves the keys and their markers to a new random root', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('key.md', 'secret answer'));
  const before = j.storeRoot();
  const keyBefore = fs.readFileSync(path.join(before, 'feat-x', 'T1.md'), 'utf8');
  const r = j.run('rotate');
  assert.equal(r.code, 0, r.err);
  const after = j.storeRoot();
  assert.notEqual(after, before);
  assert.match(path.basename(after), /^[0-9a-f]{32}$/);
  assert.equal(path.dirname(after), path.join(j.home, 'judge'));
  assert.equal(fs.readFileSync(path.join(after, 'feat-x', 'T1.md'), 'utf8'), keyBefore);
  assert.ok(!fs.existsSync(before), 'the old root must be gone');
  assert.ok(!r.out.includes(path.basename(after)) && !r.out.includes(path.basename(before)), 'rotate must not print the paths');
});

test('rotate without a store is refused', (t) => {
  const j = judge(t);
  assert.equal(j.run('rotate').code, 1);
});

test('item, task and agent names with a separator or ".." are refused', (t) => {
  const j = judge(t);
  j.run('init');
  const src = j.write('key.md', 'k');
  const tr = j.write('transcript.jsonl', 't');
  j.verdict('agent-1', 'clean', tr);
  for (const bad of ['a/b', 'a\\b', '..', 'a..b', '../x', '', 'C:evil', 'con', 'trail.']) {
    assert.equal(j.run('put', bad, 'T1', src).code, 2, `put item ${JSON.stringify(bad)}`);
    assert.equal(j.run('put', 'feat-x', bad, src).code, 2, `put task ${JSON.stringify(bad)}`);
    assert.equal(j.run('score', bad, 'T1', '--run', 'agent-1', '--transcript', tr).code, 2, `score item ${JSON.stringify(bad)}`);
    assert.equal(j.run('score', 'feat-x', bad, '--run', 'agent-1', '--transcript', tr).code, 2, `score task ${JSON.stringify(bad)}`);
  }
  for (const bad of ['a/b', 'a\\b', '..', '../agent-1']) {
    assert.equal(j.run('score', 'feat-x', 'T1', '--run', bad, '--transcript', tr).code, 2, `agent ${JSON.stringify(bad)}`);
  }
  assert.ok(!fs.existsSync(scoresFile(j, 'feat-x')));
  assert.deepEqual(fs.readdirSync(j.storeRoot()), [], 'a refused name must not create anything in the store');
});

test('KAIZEN_JUDGE_HOME moves everything; without it the home is <HOME>/.kaizen', (t) => {
  const j = judge(t);
  j.run('init');
  assert.ok(fs.existsSync(path.join(j.home, 'judge.json')));
  const env = { ...j.env };
  delete env.KAIZEN_JUDGE_HOME;
  const r = spawnSync(process.execPath, [script, 'init'], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(fs.readFileSync(path.join(j.dir, '.kaizen', 'judge.json'), 'utf8'));
  assert.equal(path.dirname(rec.root), path.join(j.dir, '.kaizen', 'judge'));
});

test('a judge.json that points outside the judge folder is refused', (t) => {
  const j = judge(t);
  j.run('init');
  const outside = path.join(j.dir, 'elsewhere');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(j.home, 'judge.json'), JSON.stringify({ root: outside }));
  const src = j.write('key.md', 'k');
  assert.equal(j.run('put', 'feat-x', 'T1', src).code, 1);
  assert.equal(j.run('rotate').code, 1);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('unknown command and no command are usage errors', (t) => {
  const j = judge(t);
  assert.equal(j.run('nope').code, 2);
  assert.equal(j.run().code, 2);
});

test('storeInfo gives the tripwire the root and every marker token put, and null without a store', async (t) => {
  const j = judge(t);
  const { storeInfo } = await import('./judge.mjs');
  const old = process.env.KAIZEN_JUDGE_HOME;
  t.after(() => { if (old === undefined) delete process.env.KAIZEN_JUDGE_HOME; else process.env.KAIZEN_JUDGE_HOME = old; });
  process.env.KAIZEN_JUDGE_HOME = j.home;
  assert.equal(storeInfo(), null);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('key.md', 'k'));
  j.run('put', 'feat-x', 'T1', j.write('key.md', 'k'));
  const info = storeInfo();
  assert.equal(info.root, j.storeRoot());
  assert.equal(info.markers.length, 2);
  assert.ok(info.markers.every((m) => /^KZMK-[0-9a-f]{32}$/.test(m)));
});
