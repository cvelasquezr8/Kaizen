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
function judge(t, sub = 'kz') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-judge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, sub);
  const env = { ...process.env, KAIZEN_JUDGE_HOME: home, HOME: dir, USERPROFILE: dir };
  // Under "node --test" this marks the process as a runner child; the "test" command starts its own runner, which must not inherit it.
  delete env.NODE_TEST_CONTEXT;
  const run = (...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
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

// A line the app appends to a subagent transcript while hooks run.
const hookLine = (type) => JSON.stringify({ parentUuid: 'p1', isSidechain: true, agentId: 'a1', type: 'attachment', attachment: { type, content: 'x', hookEvent: 'SubagentStop' }, timestamp: '2026-01-01T00:00:00.000Z' }) + '\n';
const shaOf = (data) => crypto.createHash('sha256').update(data).digest('hex');
const transcriptDigest = (file) => import('./judge.mjs').then((m) => m.transcriptDigest(file));
const A = '{"type":"assistant","text":"first"}\n';
const B = '{"type":"assistant","text":"second"}\n';

test('hook lines: with no trailing hook line the digest is the plain sha256 of the file', async (t) => {
  const j = judge(t);
  assert.equal(await transcriptDigest(j.write('a.jsonl', A + B)), shaOf(A + B));
  assert.equal(await transcriptDigest(j.write('empty.jsonl', '')), shaOf(''));
});

test('hook lines: the trailing run of hook lines is left out of the digest', async (t) => {
  const j = judge(t);
  const tr = j.write('a.jsonl', A + hookLine('hook_system_message') + hookLine('hook_success') + hookLine('hook_blocking_error'));
  assert.equal(await transcriptDigest(tr), shaOf(A));
});

test('hook lines: a hook line in the middle is kept', async (t) => {
  const j = judge(t);
  const full = A + hookLine('hook_success') + B;
  assert.equal(await transcriptDigest(j.write('a.jsonl', full)), shaOf(full));
  assert.notEqual(await transcriptDigest(j.write('b.jsonl', full)), shaOf(A + B));
});

test('hook lines: a trailing non-hook line changes the digest', async (t) => {
  const j = judge(t);
  const full = A + hookLine('hook_success') + B;
  assert.equal(await transcriptDigest(j.write('a.jsonl', full)), shaOf(full));
  assert.notEqual(await transcriptDigest(j.write('b.jsonl', full)), await transcriptDigest(j.write('c.jsonl', A + hookLine('hook_success'))));
  // A line that is JSON but not an attachment, or an attachment that is not a hook, is not a hook line.
  const other = A + JSON.stringify({ type: 'attachment', attachment: { type: 'file', content: 'x' } }) + '\n';
  assert.equal(await transcriptDigest(j.write('d.jsonl', other)), shaOf(other));
});

test('hook lines: a trailing unparsable line is kept', async (t) => {
  const j = judge(t);
  const full = A + hookLine('hook_success') + '{"type":"attachment","attachment":{"type":"hook_su\n';
  assert.equal(await transcriptDigest(j.write('a.jsonl', full)), shaOf(full));
});

test('hook lines: a trailing hook line without its final newline is kept', async (t) => {
  const j = judge(t);
  const full = A + hookLine('hook_success') + hookLine('hook_system_message').slice(0, -1);
  assert.equal(await transcriptDigest(j.write('a.jsonl', full)), shaOf(A + hookLine('hook_success') + hookLine('hook_system_message').slice(0, -1)));
  assert.notEqual(await transcriptDigest(j.write('b.jsonl', full)), shaOf(A));
});

test('hook lines: a missing file has no digest', async (t) => {
  const j = judge(t);
  assert.equal(await transcriptDigest(path.join(j.dir, 'gone.jsonl')), null);
});

test('hook lines: CRLF line endings are stripped like LF', async (t) => {
  const j = judge(t);
  const crlf = (line) => line.replace(/\n$/, '\r\n');
  const tr = j.write('a.jsonl', crlf(A) + crlf(hookLine('hook_success')) + crlf(hookLine('hook_system_message')));
  assert.equal(await transcriptDigest(tr), shaOf(crlf(A)));
});

test('hook lines: the bytes before the trailing hook lines are hashed exactly', async (t) => {
  const j = judge(t);
  const head = Buffer.concat([Buffer.from('{"type":"assistant","text":"cañón ✓ 日本"}\n'), Buffer.from([0xff, 0xfe, 0x0a])]);
  const tr = j.write('a.jsonl', Buffer.concat([head, Buffer.from(hookLine('hook_success'))]));
  assert.equal(await transcriptDigest(tr), shaOf(head));
});

test('hook lines: score accepts a verdict whose digest was taken before trailing hook lines were appended', (t) => {
  const j = judge(t);
  const tr = j.write('transcript.jsonl', 'line one\n');
  j.verdict('agent-1', 'clean', tr);
  fs.appendFileSync(tr, hookLine('hook_system_message') + hookLine('hook_success'));
  const r = j.run('score', 'feat-x', 'T1', '--run', 'agent-1', '--transcript', tr);
  assert.equal(r.code, 0, r.err);
  assert.match(fs.readFileSync(scoresFile(j, 'feat-x'), 'utf8'), /agent-1/);
});

test('hook lines: score still refuses after a trailing non-hook line, and a contaminated verdict whose digest matches', (t) => {
  const j = judge(t);
  const tr = j.write('transcript.jsonl', 'line one\n');
  j.verdict('agent-1', 'clean', tr);
  fs.appendFileSync(tr, hookLine('hook_success') + A);
  assert.equal(j.run('score', 'feat-x', 'T1', '--run', 'agent-1', '--transcript', tr).code, 1);
  const tr2 = j.write('transcript2.jsonl', 'line one\n');
  j.verdict('dirty', 'contaminated', tr2);
  fs.appendFileSync(tr2, hookLine('hook_success'));
  assert.equal(j.run('score', 'feat-x', 'T1', '--run', 'dirty', '--transcript', tr2).code, 1);
  assert.ok(!fs.existsSync(scoresFile(j, 'feat-x')));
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

// hasTest runs in this process, on the store of the case.
async function asked(t, j) {
  const { hasTest } = await import('./judge.mjs');
  const old = process.env.KAIZEN_JUDGE_HOME;
  t.after(() => { if (old === undefined) delete process.env.KAIZEN_JUDGE_HOME; else process.env.KAIZEN_JUDGE_HOME = old; });
  process.env.KAIZEN_JUDGE_HOME = j.home;
  return hasTest;
}

test('hasTest says whether a task has a hidden test, and nothing else', async (t) => {
  const j = judge(t);
  const hasTest = await asked(t, j);
  assert.equal(hasTest('123 - Test', 'T1'), false, 'no store');
  j.run('init');
  assert.equal(hasTest('123 - Test', 'T1'), false, 'an empty store');
  j.run('put', '123 - Test', 'T1', j.write('key.md', 'k'));
  assert.equal(hasTest('123 - Test', 'T1'), false, 'an answer key is no test');
  j.run('put', '123 - Test', 'T1', j.write('a.mjs', hidden('a')));
  assert.equal(hasTest('123 - Test', 'T1'), true);
  assert.equal(hasTest('123 - Test', 'T2'), false, 'another task');
  assert.equal(hasTest('124 - Other', 'T1'), false, 'another item');
  for (const name of ['..', '../123 - Test', 'T1/', '', undefined]) assert.equal(hasTest('123 - Test', name), false, `a name that cannot be put: ${name}`);
});

test('hasTest refuses a store it cannot read, with no path in its words', async (t) => {
  const j = judge(t);
  const hasTest = await asked(t, j);
  j.run('init');
  const root = j.storeRoot();
  for (const record of ['{', JSON.stringify({ root: j.dir })]) {
    fs.writeFileSync(path.join(j.home, 'judge.json'), record);
    assert.throws(() => hasTest('123 - Test', 'T1'), (e) => /the judge store cannot be read/.test(e.message) && !e.message.includes(j.dir) && !e.message.includes(path.basename(root)));
  }
});

// A hidden test file body; "name" is the test name the reporter prints, "check" the assertion inside it.
const hidden = (name, check = 'assert.equal(1, 1)') =>
  `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest(${JSON.stringify(name)}, () => { ${check}; });\n`;
const TOKEN_ANY = /KZMK-[0-9a-f]{32}/;
// Nothing the "test" command prints may name the store folder (its 32-hex name covers every separator spelling) or a token.
const assertHidden = (j, text) => {
  assert.ok(!text.includes(path.basename(j.storeRoot())), 'the store folder name leaked');
  assert.ok(!TOKEN_ANY.test(text), 'a marker token leaked');
};

test('put of a script stores it as a hidden test under <item>/<task> with a closing token comment', (t) => {
  const j = judge(t);
  j.run('init');
  const body = hidden('hidden one');
  const a = j.run('put', 'feat-x', 'T1', j.write('h.test.mjs', `${body}\n\n`));
  assert.equal(a.code, 0, a.err);
  assert.equal(a.out.trim(), 'stored feat-x/T1/h.judge.test.mjs');
  const text = fs.readFileSync(path.join(j.storeRoot(), 'feat-x', 'T1', 'h.judge.test.mjs'), 'utf8');
  const token = /\/\/ (KZMK-[0-9a-f]{32})\r\n$/.exec(text);
  assert.ok(token, 'the file must end with a token comment line');
  assert.equal(text, `${body.trimEnd()}\r\n// ${token[1]}\r\n`);
  assert.ok(fs.readFileSync(path.join(j.storeRoot(), 'markers.txt'), 'utf8').includes(token[1]));
  assert.ok(!a.out.includes(token[1]), 'put must not print the token');
  assert.ok(!fs.existsSync(path.join(j.storeRoot(), 'feat-x', 'T1.md')), 'a script must not be stored as a .md key');
});

test('put of a script with an invalid file name is a usage error and creates nothing', (t) => {
  const j = judge(t);
  j.run('init');
  assert.equal(j.run('put', 'feat-x', 'T1', j.write('con.mjs', hidden('x'))).code, 2);
  assert.deepEqual(fs.readdirSync(j.storeRoot()), []);
});

test('test runs the hidden tests of a task: exit 0, pass line shown, no root and no token printed', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', hidden('hidden passes')));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out + r.err, /hidden passes/);
  assert.match(r.out + r.err, /pass 1/);
  assertHidden(j, r.out + r.err);
});

test('test exits 1 when a hidden test fails, still without the root or a token', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', hidden('hidden fails', 'assert.equal(1, 2)')));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 1);
  assert.match(r.out + r.err, /hidden fails/);
  assertHidden(j, r.out + r.err);
});

test('test shows <store> where a hidden test prints its own file path', (t) => {
  const j = judge(t);
  j.run('init');
  const src = "import { test } from 'node:test';\nimport { fileURLToPath } from 'node:url';\ntest('at ' + fileURLToPath(import.meta.url), () => {});\n";
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', src));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out + r.err, /<store>/);
  assertHidden(j, r.out + r.err);
});

test('test is refused (exit 1) without a store, without a task folder and with a folder that has no test file', (t) => {
  const j = judge(t);
  const noStore = j.run('test', 'feat-x', 'T1');
  assert.equal(noStore.code, 1);
  assert.match(noStore.err, /run "init" first/);
  j.run('init');
  const none = j.run('test', 'feat-x', 'T1');
  assert.equal(none.code, 1);
  assert.match(none.err, /no hidden tests for feat-x\/T1/);
  fs.mkdirSync(path.join(j.storeRoot(), 'feat-x', 'T1'), { recursive: true });
  fs.writeFileSync(path.join(j.storeRoot(), 'feat-x', 'T1', 'notes.txt'), 'not a test');
  const empty = j.run('test', 'feat-x', 'T1');
  assert.equal(empty.code, 1);
  assert.match(empty.err, /no hidden tests for feat-x\/T1/);
  assertHidden(j, empty.out + empty.err);
});

test('test --into runs copies next to the worker result, then deletes only the copies', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { v } from './sibling.mjs';\ntest('sibling visible', () => { assert.equal(v, 7); });\n"));
  const into = path.join(j.dir, 'result');
  fs.mkdirSync(into);
  fs.writeFileSync(path.join(into, 'sibling.mjs'), 'export const v = 7;\n');
  const r = j.run('test', 'feat-x', 'T1', '--into', into);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out + r.err, /sibling visible/);
  assertHidden(j, r.out + r.err);
  assert.deepEqual(fs.readdirSync(into), ['sibling.mjs']);
});

test('test --into deletes the copies also when the run fails', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', hidden('hidden fails', 'assert.equal(1, 2)')));
  const into = path.join(j.dir, 'result');
  fs.mkdirSync(into);
  const r = j.run('test', 'feat-x', 'T1', '--into', into);
  assert.equal(r.code, 1);
  assert.deepEqual(fs.readdirSync(into), []);
});

test('test --into refuses a name clash and a missing folder, copying and overwriting nothing', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', hidden('one')));
  j.run('put', 'feat-x', 'T1', j.write('b.test.mjs', hidden('two')));
  const into = path.join(j.dir, 'result');
  fs.mkdirSync(into);
  fs.writeFileSync(path.join(into, 'b.judge.test.mjs'), 'the worker file');
  const clash = j.run('test', 'feat-x', 'T1', '--into', into);
  assert.equal(clash.code, 1);
  assert.equal(fs.readFileSync(path.join(into, 'b.judge.test.mjs'), 'utf8'), 'the worker file');
  assert.deepEqual(fs.readdirSync(into), ['b.judge.test.mjs'], 'a refused run must copy nothing');
  assertHidden(j, clash.out + clash.err);
  const missing = j.run('test', 'feat-x', 'T1', '--into', path.join(j.dir, 'nowhere'));
  assert.equal(missing.code, 1);
  assertHidden(j, missing.out + missing.err);
});

test('the usage text lists test', (t) => {
  const j = judge(t);
  const r = j.run('nope');
  assert.equal(r.code, 2);
  assert.match(r.err, /\btest\b/);
});

test('test hides the store when its folder has a space: the file:// spelling and the folder name never show', (t) => {
  const j = judge(t, 'home dir/.kaizen');
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', hidden('hidden fails', 'assert.equal(1, 2)')));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 1);
  const all = r.out + r.err;
  assert.ok(!all.toLowerCase().includes(path.basename(j.storeRoot()).toLowerCase()), 'the store folder name leaked');
  assert.ok(!/\.kaizen[\\/]+judge/i.test(all), 'the store location leaked');
  assert.ok(!TOKEN_ANY.test(all), 'a marker token leaked');
});

test('test passes a run whose output is over 1 MiB', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', hidden('hidden is loud', "for (let i = 0; i < 20000; i++) console.log('x'.repeat(100))")));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 0, r.err.slice(0, 500));
  assert.match(r.out + r.err, /pass 1/);
  assert.ok(r.out.length + r.err.length > 1024 * 1024, 'the child output must really be over 1 MiB');
});

test('test --into runs from a folder whose name has glob characters', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', hidden('hidden in glob folder')));
  for (const name of ['br[ab]', 'br[x]']) {
    const into = path.join(j.dir, name);
    fs.mkdirSync(into);
    const r = j.run('test', 'feat-x', 'T1', '--into', into);
    assert.equal(r.code, 0, `${name}: ${r.out}${r.err}`);
    assert.match(r.out + r.err, /hidden in glob folder/, name);
    assert.match(r.out + r.err, /pass 1/, name);
    assert.deepEqual(fs.readdirSync(into), [], `${name}: the copies must be deleted`);
  }
});

test('JF.a put stores a script as <name>.judge.test.<ext>: x.test is renamed, x.judge.test is kept, any other name gets the suffix', (t) => {
  const j = judge(t);
  j.run('init');
  const cases = [['x.test.mjs', 'x.judge.test.mjs'], ['y.judge.test.mjs', 'y.judge.test.mjs'], ['z.mjs', 'z.judge.test.mjs'], ['w.cjs', 'w.judge.test.cjs']];
  for (const [from, stored] of cases) {
    const r = j.run('put', 'feat-x', 'T1', j.write(from, hidden('named')));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), `stored feat-x/T1/${stored}`);
  }
  assert.deepEqual(fs.readdirSync(path.join(j.storeRoot(), 'feat-x', 'T1')).sort(), cases.map(([, stored]) => stored).sort());
});

test('JF.b test --into runs only the hidden test when the folder already holds a visible test with the same file name', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('ledger.test.mjs', hidden('hidden ledger')));
  const into = path.join(j.dir, 'result');
  fs.mkdirSync(into);
  const visible = hidden('visible ledger');
  fs.writeFileSync(path.join(into, 'ledger.test.mjs'), visible);
  const r = j.run('test', 'feat-x', 'T1', '--into', into);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out + r.err, /hidden ledger/);
  assert.ok(!/visible ledger/.test(r.out + r.err), 'the visible test must not run');
  assert.equal(fs.readFileSync(path.join(into, 'ledger.test.mjs'), 'utf8'), visible);
  assert.deepEqual(fs.readdirSync(into), ['ledger.test.mjs'], 'no copy may be left');
  assertHidden(j, r.out + r.err);
});

test('JF.c a task folder that holds only a legacy test name is refused like an empty one', (t) => {
  const j = judge(t);
  j.run('init');
  const dir = path.join(j.storeRoot(), 'feat-x', 'T1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'old.test.mjs'), hidden('legacy name'));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 1);
  assert.match(r.err, /no hidden tests for feat-x\/T1/);
  assert.ok(!/legacy name/.test(r.out + r.err), 'the legacy file must not run');
  assertHidden(j, r.out + r.err);
});

test('JF.d test exits 1 when the hidden files run no passing test: a file without a test, and a file whose only test is skipped', (t) => {
  const j = judge(t);
  j.run('init');
  j.run('put', 'feat-x', 'T1', j.write('none.test.mjs', 'export {};\n'));
  j.run('put', 'feat-x', 'T2', j.write('skipped.test.mjs', "import { test } from 'node:test';\ntest('s', { skip: true }, () => {});\n"));
  for (const task of ['T1', 'T2']) {
    const r = j.run('test', 'feat-x', task);
    assert.equal(r.code, 1, `${task}: ${r.out}${r.err}`);
    assert.match(r.err, new RegExp(`the hidden tests of feat-x/${task} ran no passing test`));
    assertHidden(j, r.out + r.err);
  }
});

test('JF.e test hides the store path a hidden test prints JSON-escaped twice', (t) => {
  const j = judge(t, '.kaizen');
  j.run('init');
  const src = "import { test } from 'node:test';\nimport path from 'node:path';\nimport { fileURLToPath } from 'node:url';\n"
    + "test('prints its folder', () => { console.log(JSON.stringify(JSON.stringify(path.dirname(fileURLToPath(import.meta.url))))); });\n";
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', src));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 0, r.out + r.err);
  const all = r.out + r.err;
  assert.match(all, /<store>/);
  assert.ok(!/\.kaizen[\\/]+judge/i.test(all), 'the store location leaked');
  assertHidden(j, all);
});

test('JF.g test hides a marker token a hidden test prints in upper case', (t) => {
  const j = judge(t);
  j.run('init');
  const src = "import { test } from 'node:test';\nimport fs from 'node:fs';\nimport { fileURLToPath } from 'node:url';\n"
    + "test('prints its token', () => { const m = /KZMK-[0-9a-f]{32}/.exec(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8')); console.log(m[0].toUpperCase()); });\n";
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', src));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out + r.err, /KZMK-hidden/, 'the test must have printed its token');
  assert.ok(!/KZMK-[0-9a-f]{32}/i.test(r.out + r.err), 'a marker token leaked');
});

test('JF.h test hides the store when the home path has a "#" and a hidden test prints its folder plain and as JSON', (t) => {
  const j = judge(t, 'w#1/.kaizen');
  j.run('init');
  const src = "import { test } from 'node:test';\nimport path from 'node:path';\nimport { fileURLToPath } from 'node:url';\n"
    + "test('prints its folder', () => { const d = path.dirname(fileURLToPath(import.meta.url)); console.log(d); console.log(JSON.stringify(d)); });\n";
  j.run('put', 'feat-x', 'T1', j.write('a.test.mjs', src));
  const r = j.run('test', 'feat-x', 'T1');
  assert.equal(r.code, 0, r.out + r.err);
  const all = r.out + r.err;
  assert.ok(!all.toLowerCase().includes(path.basename(j.storeRoot()).toLowerCase()), 'the store folder name leaked');
  assert.ok(!/\.kaizen[\\/]+judge/i.test(all), 'the store location leaked');
  assert.ok(!/KZMK-[0-9a-f]{32}/i.test(all), 'a marker token leaked');
});
