import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./memory-fallback.mjs', import.meta.url));

// Every test gets its own memory root and its own HOME, so the real ~/.kaizen is never touched.
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function mem(t) {
  const dir = scratch(t);
  const root = path.join(dir, 'memory');
  const env = { ...process.env, KAIZEN_MEMORY_DIR: root, HOME: dir, USERPROFILE: dir };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
    return { out: r.stdout, err: r.stderr, code: r.status };
  };
  return { dir, root, env, run };
}
const wait = (ms) => { const end = Date.now() + ms; while (Date.now() < end); };
const files = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);
const dateOf = (text) => /^date: (.*)$/m.exec(text)[1].trim();

test('save then get by topic key returns the stored memory', (t) => {
  const m = mem(t);
  const s = m.run('save', '--project', 'p1', '--title', 'Plan: v1', '--type', 'decision', '--topic-key', 'odd/feat-x/tasks', '--content', 'line one\nline two');
  assert.equal(s.code, 0, s.err);
  assert.deepEqual(files(path.join(m.root, 'p1')), ['odd--feat-x--tasks.md']);
  const g = m.run('get', '--project', 'p1', '--topic-key', 'odd/feat-x/tasks');
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /^title: Plan: v1$/m);
  assert.match(g.out, /^type: decision$/m);
  assert.match(g.out, /^topic_key: odd\/feat-x\/tasks$/m);
  assert.match(g.out, /^date: \d{4}-\d{2}-\d{2}T/m);
  assert.match(g.out, /line one\r?\nline two/);
  const byId = m.run('get', '--project', 'p1', '--id', 'odd--feat-x--tasks');
  assert.equal(byId.code, 0, byId.err);
  assert.equal(byId.out, g.out);
});

test('save without a topic key creates one file per save', (t) => {
  const m = mem(t);
  assert.equal(m.run('save', '--project', 'p1', '--title', 'Same title', '--type', 'note', '--content', 'first').code, 0);
  assert.equal(m.run('save', '--project', 'p1', '--title', 'Same title', '--type', 'note', '--content', 'second').code, 0);
  assert.equal(files(path.join(m.root, 'p1')).length, 2);
});

test('a second save with the same topic key replaces the content and updates the date', (t) => {
  const m = mem(t);
  const dir = path.join(m.root, 'p1');
  const args = ['save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'harness/lesson'];
  assert.equal(m.run(...args, '--content', 'old body').code, 0);
  const file = path.join(dir, 'harness--lesson.md');
  const before = fs.readFileSync(file, 'utf8');
  wait(25);
  const r = m.run(...args, '--content', 'new body');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /updated/);
  assert.deepEqual(files(dir), ['harness--lesson.md']);
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.includes('new body') && !after.includes('old body'));
  assert.notEqual(dateOf(after), dateOf(before));
});

test('search matches title, topic key and body case-insensitively and prints file and title', (t) => {
  const m = mem(t);
  m.run('save', '--project', 'p1', '--title', 'Alpha Title', '--type', 'note', '--topic-key', 'odd/zeta/tasks', '--content', 'plain body');
  m.run('save', '--project', 'p1', '--title', 'Other', '--type', 'note', '--content', 'has a NEEDLE inside');
  const byTitle = m.run('search', '--project', 'p1', 'alpha title');
  assert.equal(byTitle.code, 0, byTitle.err);
  assert.match(byTitle.out, /odd--zeta--tasks\.md\s+Alpha Title/);
  assert.doesNotMatch(byTitle.out, /Other/);
  assert.match(m.run('search', '--project', 'p1', 'ODD/ZETA').out, /Alpha Title/);
  const byBody = m.run('search', '--project', 'p1', 'needle');
  assert.match(byBody.out, /Other/);
  assert.doesNotMatch(byBody.out, /Alpha Title/);
});

test('search with no hit exits 0 and lists nothing', (t) => {
  const m = mem(t);
  m.run('save', '--project', 'p1', '--title', 'Alpha', '--type', 'note', '--content', 'body');
  const r = m.run('search', '--project', 'p1', 'nothing-like-this');
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /Alpha/);
  assert.match(r.out, /no matches/);
  const none = m.run('search', '--project', 'never-created', 'x');
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /no matches/);
});

test('get of a missing memory exits 1', (t) => {
  const m = mem(t);
  const r = m.run('get', '--project', 'p1', '--topic-key', 'odd/none/tasks');
  assert.equal(r.code, 1);
  assert.match(r.err, /not found/);
});

test('projects are scoped: project B never sees project A', (t) => {
  const m = mem(t);
  m.run('save', '--project', 'a', '--title', 'Secretless A', '--type', 'note', '--topic-key', 'k/one', '--content', 'only in a');
  assert.match(m.run('search', '--project', 'a', 'only in a').out, /Secretless A/);
  assert.doesNotMatch(m.run('search', '--project', 'b', 'only in a').out, /Secretless A/);
  assert.equal(m.run('get', '--project', 'b', '--topic-key', 'k/one').code, 1);
  assert.deepEqual(files(path.join(m.root, 'b')), []);
});

test('files are written with CRLF and an LF input file is accepted', (t) => {
  const m = mem(t);
  const input = path.join(m.dir, 'in.md');
  fs.writeFileSync(input, 'one\ntwo\nthree\n');
  const r = m.run('save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'a/b', '--content-file', input);
  assert.equal(r.code, 0, r.err);
  const text = fs.readFileSync(path.join(m.root, 'p1', 'a--b.md'), 'utf8');
  assert.ok(text.includes('\r\n'));
  assert.ok(!/(^|[^\r])\n/.test(text), 'bare LF found');
  assert.match(text, /one\r\ntwo\r\nthree/);
  // A CRLF input file is accepted too and is not doubled.
  fs.writeFileSync(input, 'x\r\ny\r\n');
  assert.equal(m.run('save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'a/b', '--content-file', input).code, 0);
  const again = fs.readFileSync(path.join(m.root, 'p1', 'a--b.md'), 'utf8');
  assert.ok(!/(^|[^\r])\n/.test(again) && !again.includes('\r\r'));
  assert.match(again, /x\r\ny/);
});

test('a file edited by hand with LF line endings is still read', (t) => {
  const m = mem(t);
  fs.mkdirSync(path.join(m.root, 'p1'), { recursive: true });
  fs.writeFileSync(path.join(m.root, 'p1', 'hand--made.md'), '---\ntitle: By hand\ntype: note\ntopic_key: hand/made\ndate: 2026-01-01T00:00:00.000Z\n---\n\nneedle in lf\n');
  assert.match(m.run('search', '--project', 'p1', 'needle').out, /hand--made\.md\s+By hand/);
  assert.match(m.run('get', '--project', 'p1', '--topic-key', 'hand/made').out, /needle in lf/);
});

// Secret-shaped samples are built at run time so this file holds no secret-shaped literal.
const SECRETS = {
  'private key block': '-----' + 'BEGIN RSA PRIVATE KEY-----\nMIIB\n-----' + 'END RSA PRIVATE KEY-----',
  'secret-key token': 's' + 'k-' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
  'GitHub token': 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4',
  'Slack token': 'xo' + 'xb-' + '1234567890-abcdefghij',
  'credential assignment': 'pass' + 'word=' + 'hunter22secret',
  'api key assignment': 'api_' + 'key=' + 'abcd1234efgh',
  'AWS key id': 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
};
for (const [kind, sample] of Object.entries(SECRETS)) {
  test(`secret-shaped content is refused and nothing is written: ${kind}`, (t) => {
    const m = mem(t);
    const r = m.run('save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'a/b', '--content', `before ${sample} after`);
    assert.equal(r.code, 2);
    assert.match(r.err, /secret/i);
    assert.ok(r.err.includes(kind.split(' ')[0]), r.err);
    assert.ok(!r.err.includes(sample) && !r.out.includes(sample), 'the secret must not be echoed');
    assert.ok(!fs.existsSync(m.root) || files(m.root).length === 0, 'nothing may be written');
  });
}

test('a secret in the title is refused too', (t) => {
  const m = mem(t);
  const r = m.run('save', '--project', 'p1', '--title', SECRETS['GitHub token'], '--type', 'note', '--content', 'x');
  assert.equal(r.code, 2);
  assert.ok(!fs.existsSync(m.root));
});

test('a refused upsert leaves the stored memory unchanged', (t) => {
  const m = mem(t);
  const args = ['save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'a/b'];
  m.run(...args, '--content', 'safe body');
  const file = path.join(m.root, 'p1', 'a--b.md');
  const before = fs.readFileSync(file);
  assert.equal(m.run(...args, '--content', SECRETS['AWS key id']).code, 2);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('plain prose that mentions passwords is stored', (t) => {
  const m = mem(t);
  const r = m.run('save', '--project', 'p1', '--title', 'Rules', '--type', 'note', '--content', 'Never store a password or an api key here; use the vault.');
  assert.equal(r.code, 0, r.err);
});

const BAD_PROJECTS = ['..', 'a/b', 'a\\b', '/abs', 'C' + ':\\x', 'a..b', '', '.hidden', 'a b'];
for (const p of BAD_PROJECTS) {
  test(`invalid project is rejected with exit 2: ${JSON.stringify(p)}`, (t) => {
    const m = mem(t);
    for (const cmd of [['save', '--title', 'T', '--type', 'note', '--content', 'x'], ['search', 'x'], ['get', '--id', 'x']]) {
      const r = m.run(cmd[0], '--project', p, ...cmd.slice(1));
      assert.equal(r.code, 2, `${cmd[0]}: ${r.err}`);
    }
    assert.ok(!fs.existsSync(m.root));
  });
}

const BAD_KEYS = ['../x', 'a/../b', '/abs/key', 'Upper/Case', 'has space', 'a\\b', 'a//b', 'a--b', 'bad:char', 'trailing/', ''];
for (const k of BAD_KEYS) {
  test(`invalid topic key is rejected with exit 2: ${JSON.stringify(k)}`, (t) => {
    const m = mem(t);
    const r = m.run('save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', k, '--content', 'x');
    assert.equal(r.code, 2, r.err);
    assert.ok(!fs.existsSync(m.root));
    assert.equal(m.run('get', '--project', 'p1', '--topic-key', k).code, 2);
  });
}

test('invalid id is rejected with exit 2', (t) => {
  const m = mem(t);
  for (const id of ['../x', 'a/b', '']) assert.equal(m.run('get', '--project', 'p1', '--id', id).code, 2, id);
});

test('usage errors exit 2: unknown command, missing content, both contents, missing title', (t) => {
  const m = mem(t);
  assert.equal(m.run('bogus').code, 2);
  assert.equal(m.run().code, 2);
  assert.equal(m.run('save', '--project', 'p1', '--title', 'T', '--type', 'note').code, 2);
  assert.equal(m.run('save', '--project', 'p1', '--title', 'T', '--type', 'note', '--content', 'x', '--content-file', 'y').code, 2);
  assert.equal(m.run('save', '--project', 'p1', '--type', 'note', '--content', 'x').code, 2);
  assert.equal(m.run('save', '--project', 'p1', '--title', 'a\nb', '--type', 'note', '--content', 'x').code, 2);
  assert.equal(m.run('get', '--project', 'p1').code, 2);
  assert.equal(m.run('search', '--project', 'p1').code, 2);
  assert.ok(!fs.existsSync(m.root));
});

test('without KAIZEN_MEMORY_DIR the root is <home>/.kaizen/memory', (t) => {
  const m = mem(t);
  const env = { ...m.env };
  delete env.KAIZEN_MEMORY_DIR;
  const r = spawnSync(process.execPath, [script, 'save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'a/b', '--content', 'x'], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(m.dir, '.kaizen', 'memory', 'p1', 'a--b.md')));
});
