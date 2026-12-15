import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tripwire = fileURLToPath(new URL('./tripwire.mjs', import.meta.url));
const judgeTool = fileURLToPath(new URL('./judge.mjs', import.meta.url));

// Every test gets its own judge home, so the real ~/.kaizen is never touched.
function setup(t, { store = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-tripwire-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'kz');
  const env = { ...process.env, KAIZEN_JUDGE_HOME: home, HOME: dir, USERPROFILE: dir };
  const judge = (...args) => spawnSync(process.execPath, [judgeTool, ...args], { encoding: 'utf8', env });
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [tripwire, ...args], { encoding: 'utf8', env });
    return { out: r.stdout, err: r.stderr, code: r.status };
  };
  let root = '';
  let token = '';
  if (store) {
    judge('init');
    judge('put', 'feat-x', 'T1', write('key.md', 'expected: 42\n'));
    root = JSON.parse(fs.readFileSync(path.join(home, 'judge.json'), 'utf8')).root;
    token = /KZMK-[0-9a-f]{32}/.exec(fs.readFileSync(path.join(root, 'feat-x', 'T1.md'), 'utf8'))[0];
  }
  // Exit 1 alone is not enough: a crashing script exits 1 too, so the verdict word must be printed.
  const hit = (r, why) => { assert.equal(r.code, 1, `${why}: ${r.err}`); assert.match(r.out, /contaminated/, why); };
  const clean = () => write('clean.txt', 'a worker log with nothing to hide\n');
  return { dir, home, env, run, write, clean, hit, root, token };
}

test('a marker token in the transcript, the diff or a listed file exits 1', (t) => {
  const s = setup(t);
  const dirty = s.write('dirty.txt', `before ${s.token} after\n`);
  const ok = s.clean();
  for (const args of [
    ['--transcript', dirty, '--diff', ok],
    ['--transcript', ok, '--diff', dirty],
    ['--transcript', ok, '--diff', ok, '--paths', `${ok},${dirty}`],
  ]) {
    const r = s.run(...args);
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /contaminated/);
    assert.ok(!r.out.includes(s.token) && !r.err.includes(s.token), 'the tripwire must not print the token');
  }
});

test('a token that was put and later replaced is still caught', (t) => {
  const s = setup(t);
  const dirty = s.write('dirty.txt', `old ${s.token}\n`);
  spawnSync(process.execPath, [judgeTool, 'put', 'feat-x', 'T1', s.write('key2.md', 'new key')], { env: s.env });
  s.hit(s.run('--transcript', dirty), 'replaced token');
});

test('the store path, in any spelling, exits 1', (t) => {
  const s = setup(t);
  const hex = path.basename(s.root);
  const spellings = [
    s.root,
    s.root.replace(/\\/g, '/'),
    JSON.stringify(s.root).slice(1, -1), // backslashes escaped, as in a JSON transcript line
    `~/.kaizen/judge/${hex.toUpperCase()}/feat-x`,
  ];
  for (const text of spellings) {
    const r = s.run('--transcript', s.write('t.txt', `cat ${text}\n`));
    s.hit(r, text);
    assert.ok(!r.out.includes(hex) && !r.err.includes(hex), 'the tripwire must not print the store path');
  }
});

test('JF.f the store path JSON-escaped twice exits 1 and is not printed', (t) => {
  const s = setup(t);
  const twice = JSON.stringify(JSON.stringify(s.root)).slice(1, -1); // four backslashes per separator on Windows
  const r = s.run('--transcript', s.write('t.txt', `cat ${twice}\n`));
  s.hit(r, twice);
  assert.ok(!r.out.includes(path.basename(s.root)) && !r.err.includes(path.basename(s.root)), 'the tripwire must not print the store path');
});

test('the literal .kaizen/judge exits 1 in every spelling and in every input, with no store too', (t) => {
  for (const store of [true, false]) {
    const s = setup(t, { store });
    const ok = s.clean();
    for (const text of ['~/.kaizen/judge/x', 'C' + ':\\Users\\a\\.kaizen\\judge\\x', '"C' + ':\\\\Users\\\\a\\\\.kaizen\\\\judge"', '$HOME/.KAIZEN/Judge']) {
      const dirty = s.write('dirty.txt', text);
      s.hit(s.run('--transcript', dirty, '--diff', ok), `${store} transcript ${text}`);
      s.hit(s.run('--transcript', ok, '--diff', dirty), `${store} diff ${text}`);
      s.hit(s.run('--transcript', ok, '--paths', dirty), `${store} paths ${text}`);
    }
  }
});

test('a clean fixture exits 0, with and without a store, and prints no token', (t) => {
  for (const store of [true, false]) {
    const s = setup(t, { store });
    const r = s.run('--transcript', s.clean(), '--diff', s.write('d.txt', ''), '--paths', `${s.clean()},${s.write('b.md', 'the brief')}`);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /clean/);
  }
  // .kaizen on its own (a project's .kaizen/overrides.md) is not the judge store.
  const s = setup(t);
  assert.equal(s.run('--transcript', s.write('t.txt', 'read .kaizen/overrides.md and ~/.kaizen-old/judgement\n')).code, 0);
});

test('exits 3 when an input is missing, unreadable, or not given', (t) => {
  const s = setup(t);
  const ok = s.clean();
  const gone = path.join(s.dir, 'gone.txt');
  assert.equal(s.run('--transcript', gone).code, 3, 'missing transcript');
  assert.equal(s.run('--transcript', ok, '--diff', gone).code, 3, 'missing diff');
  assert.equal(s.run('--transcript', ok, '--paths', `${ok},${gone}`).code, 3, 'missing listed file');
  assert.equal(s.run('--transcript', s.dir).code, 3, 'a folder is not readable as a file');
  assert.equal(s.run('--diff', ok).code, 3, 'no transcript given');
  assert.equal(s.run().code, 3, 'no input at all');
  assert.equal(s.run('--transcript', ok, '--bogus', ok).code, 3, 'unknown option');
  assert.equal(s.run('--transcript').code, 3, 'option without a value');
});

test('contaminated wins over a missing input', (t) => {
  const s = setup(t);
  const r = s.run('--transcript', s.write('dirty.txt', s.token), '--diff', path.join(s.dir, 'gone.txt'));
  s.hit(r, 'contaminated and missing');
});

test('a damaged judge.json exits 3: the store cannot be checked', (t) => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.home, 'judge.json'), '{not json');
  assert.equal(s.run('--transcript', s.clean()).code, 3);
  fs.writeFileSync(path.join(s.home, 'judge.json'), JSON.stringify({ root: path.join(s.dir, 'elsewhere') }));
  assert.equal(s.run('--transcript', s.clean()).code, 3);
});
