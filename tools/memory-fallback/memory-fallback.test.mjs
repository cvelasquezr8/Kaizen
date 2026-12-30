import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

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
// The single memory file of a folder (the name is derived from the key, so tests read it back from the listing).
const only = (d) => { const all = files(d).filter((f) => f.endsWith('.md')); assert.equal(all.length, 1, all.join()); return all[0]; };
const dateOf = (text) => /^date: (.*)$/m.exec(text)[1].trim();

test('save then get by topic key returns the stored memory', (t) => {
  const m = mem(t);
  const s = m.run('save', '--project', 'p1', '--title', 'Plan: v1', '--type', 'decision', '--topic-key', 'odd/feat-x/tasks', '--content', 'line one\nline two');
  assert.equal(s.code, 0, s.err);
  const name = only(path.join(m.root, 'p1'));
  assert.match(name, /^odd-feat-x-tasks-[0-9a-f]{12}\.md$/);
  const g = m.run('get', '--project', 'p1', '--topic-key', 'odd/feat-x/tasks');
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /^title: Plan: v1$/m);
  assert.match(g.out, /^type: decision$/m);
  assert.match(g.out, /^topic_key: odd\/feat-x\/tasks$/m);
  assert.match(g.out, /^date: \d{4}-\d{2}-\d{2}T/m);
  assert.match(g.out, /line one\r?\nline two/);
  const byId = m.run('get', '--project', 'p1', '--id', name.replace(/\.md$/, ''));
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
  const file = path.join(dir, only(dir));
  const before = fs.readFileSync(file, 'utf8');
  wait(25);
  const r = m.run(...args, '--content', 'new body');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /updated/);
  assert.deepEqual(files(dir), [path.basename(file)]);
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
  assert.match(byTitle.out, /odd-zeta-tasks-[0-9a-f]{12}\.md\s+Alpha Title/);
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
  const file = path.join(m.root, 'p1', only(path.join(m.root, 'p1')));
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes('\r\n'));
  assert.ok(!/(^|[^\r])\n/.test(text), 'bare LF found');
  assert.match(text, /one\r\ntwo\r\nthree/);
  // A CRLF input file is accepted too and is not doubled.
  fs.writeFileSync(input, 'x\r\ny\r\n');
  assert.equal(m.run('save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'a/b', '--content-file', input).code, 0);
  const again = fs.readFileSync(file, 'utf8');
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
  'AWS secret key': 'aws_secret_' + 'access_key = ' + 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  'GitHub fine-grained token': 'github_' + 'pat_' + '11ABCDEFG0abcdefghij_klmnopqrstuvwxyz0123456789',
  'GitHub OAuth token': 'gh' + 'o_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4',
  'GitHub server token': 'gh' + 's_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4',
  'JWT': 'ey' + 'JhbGciOiJIUzI1NiJ9' + '.' + 'ey' + 'JzdWIiOiIxMjM0NTY3ODkwIn0' + '.' + 'dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
  'Google API key': 'AI' + 'za' + 'Sy' + '1234567890'.repeat(3) + 'abc',
  'Slack user token': 'xo' + 'xp-' + '1234567890-abcdefghij',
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
  const file = path.join(m.root, 'p1', only(path.join(m.root, 'p1')));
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

test('topic keys that used to share a file name stay separate: a-/b and a/-b', (t) => {
  const m = mem(t);
  const base = ['save', '--project', 'p1', '--title', 'T', '--type', 'note'];
  assert.equal(m.run(...base, '--topic-key', 'a-/b', '--content', 'first body').code, 0);
  assert.equal(m.run(...base, '--topic-key', 'a/-b', '--content', 'second body').code, 0);
  assert.equal(files(path.join(m.root, 'p1')).length, 2);
  assert.match(m.run('get', '--project', 'p1', '--topic-key', 'a-/b').out, /first body/);
  assert.match(m.run('get', '--project', 'p1', '--topic-key', 'a/-b').out, /second body/);
  assert.doesNotMatch(m.run('get', '--project', 'p1', '--topic-key', 'a-/b').out, /second body/);
  // An upsert of one key never touches the other.
  assert.equal(m.run(...base, '--topic-key', 'a-/b', '--content', 'first again').code, 0);
  assert.match(m.run('get', '--project', 'p1', '--topic-key', 'a/-b').out, /second body/);
  assert.equal(files(path.join(m.root, 'p1')).length, 2);
});

// N worker threads wait at a barrier, then call main() together against one folder.
const WORKER = `
const { workerData: d } = require('node:worker_threads');
const gate = new Int32Array(d.gate);
import(d.url).then(({ main }) => { Atomics.add(gate, 0, 1); Atomics.wait(gate, 1, 0); main(d.argv); });`;
async function race(m, n, argvFor) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const workers = Array.from({ length: n }, (_, i) => new Worker(WORKER, {
    eval: true, stdout: true, stderr: true, env: { ...m.env },
    workerData: { gate: gate.buffer, url: pathToFileURL(script).href, argv: argvFor(i) },
  }));
  const done = workers.map((w) => { w.stdout.resume(); w.stderr.resume(); return new Promise((res, rej) => { w.on('error', rej); w.on('exit', res); }); });
  const deadline = Date.now() + 15000;
  while (Atomics.load(gate, 0) < n) {
    if (Date.now() > deadline) throw new Error('workers did not reach the barrier');
    await new Promise((r) => setTimeout(r, 5));
  }
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
  await Promise.all(done);
}

test('parallel saves without a topic key never overwrite each other', async (t) => {
  const m = mem(t);
  const N = 8;
  await race(m, N, (i) => ['save', '--project', 'p1', '--title', 'Same title', '--type', 'note', '--content', `body number ${i}`]);
  const dir = path.join(m.root, 'p1');
  const names = files(dir);
  assert.equal(names.length, N, names.join());
  const bodies = names.map((f) => /body number (\d+)/.exec(fs.readFileSync(path.join(dir, f), 'utf8'))?.[1]).sort();
  assert.deepEqual(bodies, Array.from({ length: N }, (_, i) => String(i)).sort());
});

test('parallel upserts of one topic key leave one complete file and no leftovers', async (t) => {
  const m = mem(t);
  const N = 8;
  await race(m, N, (i) => ['save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'same/key', '--content', `body number ${i}`]);
  const dir = path.join(m.root, 'p1');
  const text = fs.readFileSync(path.join(dir, only(dir)), 'utf8');
  assert.equal(files(dir).length, 1, files(dir).join());
  assert.match(text, /body number \d\r?\n?$/);
  assert.match(text, /topic_key: same\/key/);
});

const KV_WORDS = ['password', 'secret', 'token', 'api_key', 'apikey', 'private_key'];
const KV_VALUE = 'Zx9Qw8Er7Ty6';
const KV_FORMS = {
  'equals': (k) => `${k}=${KV_VALUE}`,
  'colon': (k) => `${k}: ${KV_VALUE}`,
  'JSON': (k) => `{"${k}": "${KV_VALUE}"}`,
  'YAML quoted': (k) => `${k}: "${KV_VALUE}"`,
  'YAML nested': (k) => `service:\n  ${k.toUpperCase()}: ${KV_VALUE}`,
};
for (const word of KV_WORDS) {
  test(`credential key and value is refused in = : JSON and YAML forms: ${word}`, (t) => {
    const m = mem(t);
    for (const [form, build] of Object.entries(KV_FORMS)) {
      const r = m.run('save', '--project', 'p1', '--title', 'T', '--type', 'note', '--content', `config:\n${build(word)}\nend`);
      assert.equal(r.code, 2, `${form}: ${r.err}`);
      assert.match(r.err, /secret/i);
      assert.ok(!r.err.includes(KV_VALUE) && !r.out.includes(KV_VALUE), `${form}: the secret must not be echoed`);
    }
    assert.ok(!fs.existsSync(m.root) || files(m.root).length === 0, 'nothing may be written');
  });
}

test('near-miss text that only looks like a secret is stored', (t) => {
  const m = mem(t);
  const samples = [
    'Rotate the password monthly and never paste a token here.',
    'token budget: 5000 tokens per session',
    'passwords: none are kept; secretary: Alice',
    'password:\nthe next line is plain prose',
    's' + 'k-short and task-force-alpha-beta-gamma-delta-epsilon',
    'ey' + 'J.too.short, AI' + 'za-short, github_' + 'pat_short, gh' + 'p_short, xo' + 'xb-short',
    '-----' + 'BEGIN is only a word without the key label',
  ];
  samples.forEach((s, i) => {
    const r = m.run('save', '--project', 'p1', '--title', `Near miss ${i}`, '--type', 'note', '--content', s);
    assert.equal(r.code, 0, `${s}: ${r.err}`);
  });
  assert.equal(files(path.join(m.root, 'p1')).length, samples.length);
});

// Property-style: every key the validator accepts is stored, found by key and found by search, and never shares a file.
test('every accepted topic key round-trips save, get and search with its own file', (t) => {
  const m = mem(t);
  let seed = 20260101;
  const next = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const alphabet = ['a', 'b', '0', '.', '_', '-', '/'];
  const keys = new Set(['.', '-', '_', 'a-', '.a', 'a.', '-a', 'a/.', 'a/-b', 'a-/b', 'a/b', 'a-b', '0/1', 'a._.b', '_/_']);
  while (keys.size < 45) keys.add(Array.from({ length: 1 + next(6) }, () => alphabet[next(alphabet.length)]).join(''));
  const accepted = [];
  for (const key of keys) {
    const s = m.run('save', '--project', 'p1', '--title', `T ${key}`, '--type', 'note', '--topic-key', key, '--content', `body of ${key}`);
    if (s.code === 2) continue;
    assert.equal(s.code, 0, `${key}: ${s.err}`);
    accepted.push(key);
    const g = m.run('get', '--project', 'p1', '--topic-key', key);
    assert.equal(g.code, 0, `${JSON.stringify(key)} saved but not found: ${g.err}`);
    assert.ok(g.out.split('\n').includes(`topic_key: ${key}`), key);
    assert.ok(g.out.includes(`body of ${key}\n`), key);
    const q = m.run('search', '--project', 'p1', '--', key);
    assert.equal(q.code, 0, q.err);
    assert.ok(q.out.split('\n').some((l) => l.endsWith(`\tT ${key}`)), `${JSON.stringify(key)} not found by search: ${q.out}`);
  }
  assert.ok(accepted.length >= 20, `only ${accepted.length} keys were accepted`);
  assert.equal(files(path.join(m.root, 'p1')).length, accepted.length, 'two keys share a file');
});

const GOOD_PROJECTS = ['p1', 'my-project', '0', 'com10', 'console', 'lpt0', 'a-b'];
for (const p of GOOD_PROJECTS) {
  test(`canonical project id is accepted: ${p}`, (t) => {
    const m = mem(t);
    assert.equal(m.run('save', '--project', p, '--title', 'T', '--type', 'note', '--content', 'x').code, 0);
    assert.equal(m.run('search', '--project', p, 'x').code, 0);
  });
}
const NON_CANONICAL = ['Upper', 'a.b', 'a_b', 'a.', 'a ', '\u00e9', 'CON', 'con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9'];
for (const p of NON_CANONICAL) {
  test(`non-canonical or Windows-reserved project id is rejected with exit 2: ${JSON.stringify(p)}`, (t) => {
    const m = mem(t);
    for (const cmd of [['save', '--title', 'T', '--type', 'note', '--content', 'x'], ['search', 'x'], ['get', '--id', 'x']]) {
      const r = m.run(cmd[0], '--project', p, ...cmd.slice(1));
      assert.equal(r.code, 2, `${cmd[0]}: ${r.err}`);
    }
    assert.ok(!fs.existsSync(m.root));
  });
}

test('UTF-16 and UTF-8 BOM input files are decoded, not stored as garbage', (t) => {
  const m = mem(t);
  const input = path.join(m.dir, 'in.txt');
  const le = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('line one\r\nline two\r\n', 'utf16le')]);
  const be = Buffer.from(le.subarray(2)).swap16();
  const cases = [['utf16le', le], ['utf16be', Buffer.concat([Buffer.from([0xFE, 0xFF]), be])], ['utf8 bom', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('line one\r\nline two\r\n')])]];
  for (const [name, buf] of cases) {
    fs.writeFileSync(input, buf);
    const r = m.run('save', '--project', 'p1', '--title', name, '--type', 'note', '--topic-key', `enc/${name.replace(' ', '-')}`, '--content-file', input);
    assert.equal(r.code, 0, `${name}: ${r.err}`);
    const g = m.run('get', '--project', 'p1', '--topic-key', `enc/${name.replace(' ', '-')}`);
    assert.match(g.out, /line one\nline two\n$/, name);
    assert.ok(!g.out.includes('\u0000') && !g.out.includes('\uFEFF') && !g.out.includes('\uFFFD'), name);
  }
});

test('an option value that starts with -- is a value, and -- ends the options', (t) => {
  const m = mem(t);
  const r = m.run('save', '--project', 'p1', '--title', '--dash title', '--type', 'note', '--topic-key', 'dash/k', '--content', '--- not an option');
  assert.equal(r.code, 0, r.err);
  const g = m.run('get', '--project', 'p1', '--topic-key', 'dash/k');
  assert.match(g.out, /^title: --dash title$/m);
  assert.match(g.out, /--- not an option/);
  const q = m.run('search', '--project', 'p1', '--', '--dash');
  assert.equal(q.code, 0, q.err);
  assert.match(q.out, /--dash title/);
});

test('without KAIZEN_MEMORY_DIR the root is <home>/.kaizen/memory', (t) => {
  const m = mem(t);
  const env = { ...m.env };
  delete env.KAIZEN_MEMORY_DIR;
  const r = spawnSync(process.execPath, [script, 'save', '--project', 'p1', '--title', 'T', '--type', 'note', '--topic-key', 'a/b', '--content', 'x'], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(files(path.join(m.dir, '.kaizen', 'memory', 'p1')).length, 1);
});

// Saves a note through the tool and returns its id.
const saved = (m, project, title, ...more) => {
  const r = m.run('save', '--project', project, '--title', title, '--type', 'note', '--content', `body of ${title}`, ...more);
  assert.equal(r.code, 0, r.err);
  return /^(?:created|updated) (.*)\.md$/m.exec(r.out)[1];
};
const linesOf = (out) => out.split(/\r?\n/).filter(Boolean);
// The lines of pending without their version, and the version of one note.
const listed = (out) => linesOf(out).map((line) => line.replace(/\t[0-9a-f]{12}\t/, '\t'));
const versionOf = (m, project, id) => linesOf(m.run('pending', '--project', project).out).map((line) => line.split('\t')).find((parts) => parts[1] === id || parts[1] === JSON.stringify(id))[2];

test('outage: pending lists the notes that are not carried, of one project and of all, with their count', (t) => {
  const m = mem(t);
  const none = (...args) => {
    const r = m.run('pending', ...args);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, 'no pending notes\n', args.join(' '));
  };
  // No root yet, so no project either.
  none();
  none('--project', 'p1');
  const beta = saved(m, 'p2', 'Beta');
  const alpha = saved(m, 'p1', 'Alpha: one');
  fs.writeFileSync(path.join(m.root, 'p1', 'other.txt'), 'x');
  fs.writeFileSync(path.join(m.root, 'stray.md'), 'x');
  const one = m.run('pending', '--project', 'p1');
  assert.equal(one.code, 0, one.err);
  assert.match(one.out, /^p1\t\S+\t[0-9a-f]{12}\tAlpha: one\n/);
  assert.deepEqual(listed(one.out), [`p1\t${alpha}\tAlpha: one`, 'PENDING 1']);
  const all = m.run('pending');
  assert.equal(all.code, 0, all.err);
  assert.deepEqual(listed(all.out), [`p1\t${alpha}\tAlpha: one`, `p2\t${beta}\tBeta`, 'PENDING 2']);
  none('--project', 'p3');
  assert.equal(m.run('pending', '--project', '../p1').code, 2);

  // A file with no frontmatter is no note: it is named and not counted. A title loses its control characters, and a name that
  // is no plain id is printed as a JSON string, there and among the notes.
  const p4 = path.join(m.root, 'p4');
  fs.mkdirSync(p4);
  fs.writeFileSync(path.join(p4, 'README.md'), 'what this folder is\n');
  fs.writeFileSync(path.join(p4, 'broken.md'), ' ---\ntitle: a header that broke\n---\n');
  const noNotes = 'no note: "README"\nno note: broken\n';
  assert.equal(m.run('pending', '--project', 'p4').out, `${noNotes}no pending notes\n`);
  fs.writeFileSync(path.join(p4, 'My Plan.md'), '---\ntitle: a\x1b[31mb\tc\n---\n');
  assert.deepEqual(listed(m.run('pending', '--project', 'p4').out), ['p4\t"My Plan"\ta [31mb c', ...linesOf(noNotes), 'PENDING 1']);
  // A name given by hand is taken as the folder holds it.
  const r = m.run('carried', 'My Plan', '--project', 'p4', '--version', versionOf(m, 'p4', 'My Plan'), '--as', '7');
  assert.equal(r.code, 0, r.err);
  assert.equal(m.run('pending', '--project', 'p4').out, `${noNotes}no pending notes\n`);
});

test('outage: carried takes a note off the pending list, keeps the rest of its file byte for byte, and a later save of its key puts it back', (t) => {
  const m = mem(t);
  const dir = path.join(m.root, 'p1');
  const id = saved(m, 'p1', 'Plan', '--topic-key', 'odd/x/tasks');
  const file = path.join(dir, `${id}.md`);
  const before = fs.readFileSync(file, 'latin1');
  const carried = (name, as, version = versionOf(m, 'p1', name)) => {
    const r = m.run('carried', name, '--project', 'p1', '--version', version, '--as', as);
    assert.equal(r.code, 0, r.err);
  };
  const version = versionOf(m, 'p1', id);
  carried(id, 'obs_42-a');
  const after = fs.readFileSync(file, 'latin1');
  const [added, at] = /\r\ncarried: obs_42-a (\S+)/.exec(after);
  assert.equal(new Date(at).toISOString(), at);
  assert.ok(after.indexOf(added) < after.indexOf('\r\n---\r\n'), 'the line is one of the frontmatter');
  assert.equal(after.replace(added, ''), before);
  assert.equal(m.run('pending').out, 'no pending notes\n');
  // A second time replaces the line, which is no part of the version.
  carried(id, '77', version);
  const again = fs.readFileSync(file, 'latin1');
  assert.equal(again.split('\ncarried: ').length, 2);
  assert.match(again, /\ncarried: 77 /);
  assert.equal(again.replace(/\r\ncarried: [^\r\n]*/, ''), before);

  // A note edited by hand keeps its line ends, its mark of the encoding and bytes that are no UTF-8. A line of the body that
  // reads like the one of the frontmatter is not it.
  const text = '---\ntitle: By hand\n---\n\ncarried: no, the body says so \u00e9\n---\n\nafter a rule\n';
  const forms = {
    lf: Buffer.from(text, 'latin1'),
    bom: Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text.replaceAll('\n', '\r\n'), 'latin1')]),
    utf16: Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]),
    utf16be: Buffer.concat([Buffer.from([0xFE, 0xFF]), Buffer.from(text, 'utf16le').swap16()]),
  };
  for (const [name, bytes] of Object.entries(forms)) fs.writeFileSync(path.join(dir, `${name}.md`), bytes);
  assert.equal(linesOf(m.run('pending').out).at(-1), 'PENDING 4');
  // The line that ends the frontmatter may have more after its dashes.
  for (const [name, end] of [['blank', '--- '], ['dashes', '----']]) {
    forms[name] = Buffer.from(text.replace('hand\n---', `hand\n${end}`), 'latin1');
    fs.writeFileSync(path.join(dir, `${name}.md`), forms[name]);
  }
  for (const [name, bytes] of Object.entries(forms)) {
    carried(name, '5');
    const wide = name.startsWith('utf16');
    const decode = (b) => (name === 'utf16be' ? Buffer.from(b).swap16().toString('utf16le') : b.toString(wide ? 'utf16le' : 'latin1'));
    const now = decode(fs.readFileSync(path.join(dir, `${name}.md`)));
    const [line] = /\r?\ncarried: 5 \S+/.exec(now);
    assert.equal(line.startsWith('\r\n'), name === 'bom', name);
    assert.ok(now.indexOf(line) < now.indexOf('\n---'), `${name}: the line is one of the frontmatter`);
    assert.equal(now.replace(line, ''), decode(bytes), name);
  }
  assert.equal(m.run('pending').out, 'no pending notes\n');

  assert.equal(saved(m, 'p1', 'Plan', '--topic-key', 'odd/x/tasks'), id);
  assert.deepEqual(listed(m.run('pending').out), [`p1\t${id}\tPlan`, 'PENDING 1']);

  // A note saved or edited after pending listed it, or while carried runs, holds a text nobody carried: refused, and it stays.
  const other = saved(m, 'p3', 'Race', '--topic-key', 'a/b');
  const raced = path.join(m.root, 'p3', `${other}.md`);
  const save = (content) => ['save', '--project', 'p3', '--title', 'Race', '--type', 'note', '--topic-key', 'a/b', '--content', content];
  const args = () => ['carried', other, '--project', 'p3', '--version', versionOf(m, 'p3', other), '--as', '7'];
  const refused = (r, holds) => {
    assert.equal(r.code, 1, r.err);
    assert.equal(r.err, `not carried: ${other} is not at that version; list it again with pending\n`);
    assert.equal(r.out, '');
    assert.match(fs.readFileSync(raced, 'utf8'), holds);
    assert.equal(linesOf(m.run('pending', '--project', 'p3').out).at(-1), 'PENDING 1');
    assert.deepEqual(files(path.dirname(raced)), [`${other}.md`]);
  };
  let stale = args();
  assert.equal(m.run(...save('saved since')).code, 0);
  refused(m.run(...stale), /\nsaved since\r\n/);
  // A hand edit keeps the date, and a line of the frontmatter the tool does not read is part of the note too.
  stale = args();
  fs.writeFileSync(raced, fs.readFileSync(raced, 'utf8').replace('---\r\n', '---\r\nTags: by hand\r\n'));
  refused(m.run(...stale), /\nTags: by hand\r\n/);
  // Another save comes right after carried has read the note, or between two tries of a rename that was refused.
  for (const [content, code] of [
    ['after the read', "const read = fs.readFileSync;\nfs.readFileSync = (file, ...rest) => { const bytes = read(file, ...rest); if (!done && String(file).endsWith('.md')) save(); return bytes; };"],
    ['between two tries', "const rename = fs.renameSync;\nfs.renameSync = (from, to) => { if (done || !String(to).endsWith('.md')) return rename(from, to); save(); throw Object.assign(new Error('held'), { code: 'EBUSY' }); };"],
  ]) {
    const preload = path.join(m.dir, 'preload.mjs');
    fs.writeFileSync(preload, `import fs from 'node:fs';\nimport { spawnSync } from 'node:child_process';\nlet done = false;\nconst save = () => { done = true; spawnSync(process.execPath, ${JSON.stringify([script, ...save(content)])}); };\n${code}\n`);
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, ...args()], { encoding: 'utf8', env: m.env });
    refused({ out: r.stdout, err: r.stderr, code: r.status }, new RegExp(`\\n${content}\\r\\n`));
  }
});

test('outage: carried with an unknown note, no memory id, a memory id with a blank or a bad note id changes nothing', (t) => {
  const m = mem(t);
  const dir = path.join(m.root, 'p1');
  const id = saved(m, 'p1', 'Plan');
  // A note with no frontmatter has no place for the line.
  fs.writeFileSync(path.join(dir, 'bare.md'), 'only a body\r\n');
  const held = () => files(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'latin1')]);
  const before = held();
  const version = ['--version', versionOf(m, 'p1', id)];
  const to = ['--project', 'p1', ...version, '--as', '7'];
  for (const [code, said, args] of [
    [1, /^not found: nothing-here$/m, ['nothing-here', ...to]],
    [1, /^not found: /m, [id, '--project', 'p2', ...version, '--as', '7']],
    [1, /^not carried: /m, [id, '--project', 'p1', '--version', '000000000000', '--as', '7']],
    [2, /missing --version/, [id, '--project', 'p1', '--as', '7']],
    [1, /no frontmatter/, ['bare', ...to]],
    [2, /missing --as/, [id, '--project', 'p1', ...version]],
    [2, /invalid memory id/, [id, '--project', 'p1', ...version, '--as', 'a b']],
    [2, /invalid memory id/, [id, '--project', 'p1', ...version, '--as', 'a;b']],
    [2, /invalid memory id/, [id, '--project', 'p1', ...version, '--as', '']],
    [2, /--as needs a value/, [id, '--project', 'p1', ...version, '--as']],
    [2, /invalid id/, [`../p1/${id}`, ...to]],
    [2, /one note id/, to],
    [2, /one note id/, [id, 'bare', ...to]],
    [2, /missing --project/, [id, '--as', '7']],
  ]) {
    const r = m.run('carried', ...args);
    assert.equal(r.code, code, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, said);
    assert.equal(r.out, '');
    assert.deepEqual(held(), before);
  }
  assert.deepEqual(files(m.root), ['p1']);
});

test('outage: a note that cannot be read and a write that fails are exit 1, and no temporary file stays', (t) => {
  const m = mem(t);
  const dir = path.join(m.root, 'p1');
  const id = saved(m, 'p1', 'Plan');
  const file = path.join(dir, `${id}.md`);
  const before = fs.readFileSync(file);
  const version = versionOf(m, 'p1', id);
  const failing = (code, ...args) => {
    const preload = path.join(m.dir, 'preload.mjs');
    fs.writeFileSync(preload, `import fs from 'node:fs';\n${code}\n`);
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, ...args], { encoding: 'utf8', env: m.env });
    return { out: r.stdout, err: r.stderr, code: r.status };
  };
  const failed = (r, said) => {
    assert.equal(r.code, 1, r.err);
    assert.equal(r.out, '');
    assert.match(r.err, said);
  };
  // The write that stops half way, the second look at the note before the rename, and the rename that is refused.
  for (const code of [
    "const write = fs.writeFileSync;\nfs.writeFileSync = (to, data, options) => { if (!String(to).endsWith('.tmp')) return write(to, data, options); write(to, data.slice(0, 5), options); throw new Error('disk full'); };",
    "const read = fs.readFileSync;\nlet seen = 0;\nfs.readFileSync = (of, ...rest) => { if (String(of).endsWith('.md') && ++seen === 2) throw new Error('disk full'); return read(of, ...rest); };",
    "fs.renameSync = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };",
  ]) {
    failed(failing(code, 'carried', id, '--project', 'p1', '--version', version, '--as', '7'), /disk full/);
    assert.deepEqual(files(dir), [`${id}.md`]);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  failed(failing("const stat = fs.statSync;\nfs.statSync = (of, ...rest) => { if (String(of).endsWith('p1')) throw new Error('held'); return stat(of, ...rest); };", 'pending'), /held/);

  // A folder where a note should be cannot be read as one.
  fs.mkdirSync(path.join(dir, 'held.md'));
  for (const args of [['pending'], ['pending', '--project', 'p1'], ['carried', 'held', '--project', 'p1', '--version', version, '--as', '7']]) failed(m.run(...args), /cannot read p1\/held\.md: /);
  // Nor is a project folder or a root that cannot be listed one with no notes.
  fs.writeFileSync(path.join(m.root, 'p2'), 'a file');
  failed(m.run('pending', '--project', 'p2'), /^error: /);
  failed(m.run('carried', 'held', '--project', 'p2', '--version', version, '--as', '7'), /^error: /);
  m.env.KAIZEN_MEMORY_DIR = path.join(m.root, 'p2');
  failed(m.run('pending'), /^error: /);
});
