import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { redactCount } from './redact.mjs';
import { escapes, verifyClean } from './session-archive.mjs';

const script = fileURLToPath(new URL('./session-archive.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

// Fake secrets are assembled at runtime: the repo scope scan forbids secret-shaped literals under tools/.
const ANT = 's' + 'k-ant-' + 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7';
const GHP = 'gh' + 'p_' + 'Ab1Cd2Ef3G'.repeat(4);
const MAIL = 'someone' + '@' + 'gmail' + '.com';

const WIN_TAR = `${process.env.SystemRoot ?? process.env.windir}/System32/tar.exe`;
function zipWriter() {
  if (process.platform === 'win32') return fs.existsSync(WIN_TAR) ? (src, zip) => spawnSync(WIN_TAR, ['-a', '-cf', zip, '-C', src, '.']) : null;
  return spawnSync('zip', ['-v'], { stdio: 'ignore' }).status === 0 ? (src, zip) => spawnSync('zip', ['-r', '-q', zip, '.'], { cwd: src }) : null;
}
const writeZip = zipWriter();
const needZip = { skip: writeZip ? false : 'no zip writer: needs System32 tar.exe on Windows or zip elsewhere' };

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-session-archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// files: { 'relative/name': string | Buffer } -> path of a zip holding them.
function makeZip(dir, files, name = 'session.zip') {
  const src = path.join(dir, `src-${name}`);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), body);
  }
  const zip = path.join(dir, name);
  const r = writeZip(src, zip);
  assert.equal(r.status, 0, 'fixture zip must build');
  return zip;
}

function makeItem(dir) {
  const item = path.join(dir, '004 - Sample item');
  fs.mkdirSync(item);
  return item;
}

const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((p) => {
  const s = fs.statSync(path.join(dir, p));
  return `${p}:${s.isFile() ? s.size : 'dir'}`;
});

const base = (zip, item, extra = []) => [zip, item, '--slug', 's1', '--title', 'T1 - Title', '--id', 'sess-1', '--what', 'did work', '--outputs', 'out.md', '--date', '2026-12-14', ...extra];

test('SA.a happy path: extracts, redacts files and index cells, appends the index row', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const zip = makeZip(dir, {
    'notes/chat.md': `key ${ANT}\nmail ${MAIL}\nhttps://host/x?agent_id=abc123&access_code=xyz\n`,
    'plain.txt': 'nothing secret here\n',
  });
  const r = run(zip, item, '--slug', 's1', '--title', 'T1 - Title', '--id', 'sess-1', '--what', `did a | b with ${GHP}`, '--outputs', 'out.md', '--date', '2026-12-14');
  assert.equal(r.status, 0, r.stderr);
  const folder = path.join(item, 'archived-sessions', '2026-12-14-s1');
  assert.equal(r.stdout.trim(), `archived ${folder}: 2 files, 5 redactions, 0 binary skipped, index row added`);
  const chat = fs.readFileSync(path.join(folder, 'notes', 'chat.md'), 'utf8');
  assert.ok(!chat.includes(ANT) && !chat.includes(MAIL));
  for (const want of ['s' + 'k-ant-[REDACTED]', '[REDACTED-EMAIL]', 'agent_id=[REDACTED]', 'access_code=[REDACTED]']) assert.ok(chat.includes(want), want);
  assert.equal(fs.readFileSync(path.join(folder, 'plain.txt'), 'utf8'), 'nothing secret here\n');
  const index = fs.readFileSync(path.join(item, 'archived-sessions', 'INDEX.md'), 'utf8');
  const row = index.split(/\r?\n/).find((l) => l.startsWith('| 2026-12-14 |'));
  assert.equal(row, '| 2026-12-14 | T1 - Title | sess-1 | did a \\| b with gh' + 'p_[REDACTED] | out.md; `2026-12-14-s1/` |');
});

test('SA.b a missing INDEX.md is created with its header and CRLF; the date defaults to today', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const r = run(zip, item, '--slug', 's1', '--title', 'T', '--id', 'i1', '--what', 'w\nline two', '--outputs', 'o');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /archived .*\d{4}-\d{2}-\d{2}-s1: 1 files, 0 redactions, 0 binary skipped, index row added/);
  const index = fs.readFileSync(path.join(item, 'archived-sessions', 'INDEX.md'), 'utf8');
  assert.ok(!/(^|[^\r])\n/.test(index), 'every line ends in CRLF');
  const lines = index.split('\r\n');
  assert.equal(lines[0], '# Archived sessions - 004 - Sample item');
  assert.ok(lines.includes('| Date | Session title | Session id | What it did | Main outputs |'));
  assert.ok(lines.includes('| --- | --- | --- | --- | --- |'));
  assert.match(lines.find((l) => l.startsWith('| 20')), /\| T \| i1 \| w line two \| o; `\d{4}-\d{2}-\d{2}-s1\/` \|$/);
});

test('SA.c an existing target folder is refused with exit 2 and nothing changes', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const target = path.join(item, 'archived-sessions', '2026-12-14-s1');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'keep.txt'), 'old\n');
  const before = snapshot(dir);
  const r = run(...base(zip, item));
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trim().split(/\r?\n/).length, 1);
  assert.deepEqual(snapshot(dir), before);
});

test('SA.d every usage refusal exits 2 with one stderr line and writes nothing', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const notAFolder = path.join(dir, 'file.txt');
  fs.writeFileSync(notAFolder, 'x');
  const flags = ['--slug', 's1', '--title', 'T', '--id', 'i1', '--what', 'w', '--outputs', 'o'];
  const swap = (flag, value) => { const a = [...flags]; a[a.indexOf(flag) + 1] = value; return a; };
  const cases = {
    'missing positional': [zip, ...flags],
    'missing required flag': [zip, item, ...flags.slice(0, -2)],
    'unknown flag': [zip, item, ...flags, '--bogus', 'x'],
    'flag without value (last)': [zip, item, ...flags.slice(0, -1)],
    'flag without value (next is a flag)': [zip, item, '--slug', '--title', 'T', '--id', 'i1', '--what', 'w', '--outputs', 'o'],
    'empty value': [zip, item, ...swap('--title', '')],
    'repeated flag': [zip, item, ...flags, '--slug', 's2'],
    'bad slug': [zip, item, ...swap('--slug', 'Bad_Slug')],
    'bad id': [zip, item, ...swap('--id', 'bad id')],
    'bad date format': [zip, item, ...flags, '--date', '2026-1-1'],
    'bad date value': [zip, item, ...flags, '--date', '2026-13-40'],
    'zip not a file': [dir, item, ...flags],
    'zip missing': [path.join(dir, 'nope.zip'), item, ...flags],
    'item dir not a folder': [zip, notAFolder, ...flags],
  };
  const before = snapshot(dir);
  for (const [label, args] of Object.entries(cases)) {
    const r = run(...args);
    assert.equal(r.status, 2, `${label}: exit ${r.status}`);
    assert.equal(r.stderr.trimEnd().split(/\r?\n/).length, 1, `${label}: ${r.stderr}`);
    assert.equal(r.stdout, '', label);
    assert.deepEqual(snapshot(dir), before, `${label}: wrote something`);
  }
});

test('SA.e a file that is not a zip exits 1, removes the folder and leaves the index alone', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const bad = path.join(dir, 'not.zip');
  fs.writeFileSync(bad, 'this is not a zip archive\n');
  const archived = path.join(item, 'archived-sessions');
  fs.mkdirSync(archived);
  fs.writeFileSync(path.join(archived, 'INDEX.md'), '# Archived sessions\n');
  const before = snapshot(item);
  const r = run(...base(bad, item));
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trimEnd().split(/\r?\n/).length, 1);
  assert.ok(!fs.existsSync(path.join(archived, '2026-12-14-s1')));
  assert.deepEqual(snapshot(item), before);
});

test('SA.f a binary entry is skipped, counted and left untouched', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const blob = Buffer.concat([Buffer.from([0, 1, 2, 3]), Buffer.from(`leftover ${ANT}`)]);
  const zip = makeZip(dir, { 'image.bin': blob, 'a.txt': 'x\n' });
  const r = run(...base(zip, item));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /: 2 files, 0 redactions, 1 binary skipped, index row added/);
  assert.match(r.stdout, /image\.bin/);
  assert.ok(fs.readFileSync(path.join(item, 'archived-sessions', '2026-12-14-s1', 'image.bin')).equals(blob));
});

test('SA.g redacting twice counts 0', () => {
  const text = [`k ${ANT}`, `t ${GHP}`, `m ${MAIL} and ${MAIL.toUpperCase()}`, 'q?agent_id=abc123&access_code=xyz', 'PASSWORD=hunter22'].join('\n');
  const first = redactCount(text);
  assert.ok(first.count >= 6, `first pass counts ${first.count}`);
  assert.ok(!first.text.includes(ANT) && !first.text.includes('abc123') && !first.text.includes('hunter22'));
  const second = redactCount(first.text);
  assert.equal(second.count, 0);
  assert.equal(second.text, first.text);
});

test('SA.g a token right after an escape of a JSON text or after a colour code is redacted, and the line stays JSON', () => {
  const a = 'Ab1Cd2Ef3G';
  const secrets = [ANT, 's' + 'k-' + a.repeat(3), GHP, 'github' + '_pat_' + a.repeat(4), 'AK' + 'IA' + 'ABCD1234EFGH5678', 'xo' + 'xb-' + a.repeat(2), 'AI' + 'za' + a.repeat(3) + 'abcde', ['ey' + 'J' + a, a, a].join('.'), MAIL];
  // A text at its start, after escapes of JSON and after colour codes; the first seven end right after an escape or nothing.
  const places = (s) => [s, `one\n${s}`, `one\t${s}`, `one\r\n${s}`, `one\f${s}`, `one\b${s}`, `\u001b${s}`, `\u001b[31m${s}\u001b[0m`, `\u001b[1;38;5;208m${s}`];
  for (const secret of secrets) {
    const texts = places(secret);
    // One line that holds them as they are, in a JSON text inside it and in one inside that.
    const line = JSON.stringify({ texts, inner: JSON.stringify({ texts }), deeper: JSON.stringify({ t: JSON.stringify({ texts }) }) });
    const first = redactCount(line);
    assert.equal(first.count, texts.length * 3, secret.slice(0, 4));
    const got = JSON.parse(first.text);
    const inner = JSON.parse(got.inner).texts;
    const deeper = JSON.parse(JSON.parse(got.deeper).t).texts;
    for (const found of [got.texts, inner, deeper]) {
      assert.equal(found.length, texts.length);
      found.forEach((text, i) => {
        assert.ok(!text.includes(secret), JSON.stringify([i, text]));
        // What stands before it stays: the escape is not masked with it.
        if (i < 7) assert.ok(text.startsWith(texts[i].slice(0, -secret.length)), JSON.stringify([i, text]));
      });
    }
    assert.equal(redactCount(first.text).count, 0);
    // The text as a tool result holds it, with no JSON around.
    for (const text of texts) {
      const raw = redactCount(text);
      assert.equal(raw.count, 1, JSON.stringify(text.slice(0, 16)));
      assert.ok(!raw.text.includes(secret));
    }
  }
  const long = 'a-long-name-with-more-than-20-chars';
  const base64 = Buffer.from('ordinary text, long enough for every shape of the rules '.repeat(4)).toString('base64');
  for (const text of [`task-${long}`, `disk-${long}`, `risk-${long}`, `C:\\tasks\\task-${long}`, `C:\\new\\risk-${long}`, `/home/x/desk-${long}`, base64]) {
    for (const made of [...places(text), JSON.stringify(places(text))]) assert.deepEqual(redactCount(made), { text: made, count: 0 });
  }
  // A domain with no name before it, at the start of a line, is no address.
  const domain = JSON.stringify(`one\n${'@' + 'gmail' + '.com'}`);
  assert.deepEqual(redactCount(domain), { text: domain, count: 0 });
});

test('SA.h an existing LF INDEX keeps LF', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const archived = path.join(item, 'archived-sessions');
  fs.mkdirSync(archived);
  const seed = '# Archived sessions\n\n| Date | Session title | Session id | What it did | Main outputs |\n| --- | --- | --- | --- | --- |\n| 2026-01-01 | old | o1 | w | o |';
  fs.writeFileSync(path.join(archived, 'INDEX.md'), seed);
  const r = run(...base(zip, item));
  assert.equal(r.status, 0, r.stderr);
  const index = fs.readFileSync(path.join(archived, 'INDEX.md'), 'utf8');
  assert.ok(!index.includes('\r'), 'no CR added');
  assert.ok(index.startsWith(`${seed}\n| 2026-12-14 | T1 - Title | sess-1 | did work | out.md; \`2026-12-14-s1/\` |\n`));
});

test('SA.i verifyClean lists a file holding a planted secret and nothing for a clean folder', (t) => {
  const dir = scratch(t);
  const clean = path.join(dir, 'clean');
  const dirty = path.join(dir, 'dirty', 'deep');
  fs.mkdirSync(clean);
  fs.mkdirSync(dirty, { recursive: true });
  fs.writeFileSync(path.join(clean, 'a.txt'), 'nothing here\n');
  fs.writeFileSync(path.join(dirty, 'a.txt'), 'nothing here\n');
  fs.writeFileSync(path.join(dirty, 'b.txt'), `token ${ANT}\n`);
  fs.writeFileSync(path.join(dirty, 'c.bin'), Buffer.concat([Buffer.from([0]), Buffer.from(ANT)]));
  assert.deepEqual(verifyClean(clean), []);
  assert.deepEqual(verifyClean(path.join(dir, 'dirty')), [path.join(dirty, 'b.txt')]);
});

test('SA.k escapes lists a junction or symlink that points outside the folder', (t) => {
  const dir = scratch(t);
  const inside = path.join(dir, 'inside');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(inside);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  fs.writeFileSync(path.join(inside, 'a.txt'), 'x');
  assert.deepEqual(escapes(inside), []);
  const link = path.join(inside, 'link');
  fs.symlinkSync(outside, link, 'junction');
  assert.deepEqual(escapes(inside), [link]);
});

const stderrLines = (r) => r.stderr.trimEnd().split(/\r?\n/).length;

test('SA.l the dated folder is created without recursion: one that appears first is refused, kept and untouched', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const target = path.join(item, 'archived-sessions', '2026-12-14-s1');
  // Simulates another process creating the folder between the check and the mkdir.
  const preload = path.join(dir, 'race.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const real = fs.mkdirSync;',
    'let raced = false;',
    'fs.mkdirSync = (p, o) => {',
    "  if (!raced && String(p) === process.env.RACE_TARGET) { raced = true; real(p, { recursive: true }); fs.writeFileSync(p + '/keep.txt', 'old'); }",
    '  return real(p, o);',
    '};',
  ].join('\n'));
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, ...base(zip, item)], { encoding: 'utf8', env: { ...process.env, RACE_TARGET: target } });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(stderrLines(r), 1);
  assert.match(r.stderr, /already exists/);
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(target), ['keep.txt']);
});

test('SA.m an archived-sessions folder that is a junction or link is refused with exit 2', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(item, 'archived-sessions'), 'junction');
  const r = run(...base(zip, item));
  assert.equal(r.status, 2, r.stderr);
  assert.equal(stderrLines(r), 1);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('SA.m an INDEX.md that is a symbolic link is refused with exit 2', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const archived = path.join(item, 'archived-sessions');
  fs.mkdirSync(archived);
  const elsewhere = path.join(dir, 'elsewhere.md');
  fs.writeFileSync(elsewhere, 'untouched\n');
  try {
    fs.symlinkSync(elsewhere, path.join(archived, 'INDEX.md'), 'file');
  } catch (e) {
    if (e.code === 'EPERM') return t.skip('creating a file symlink needs a privilege here');
    throw e;
  }
  const r = run(...base(zip, item));
  assert.equal(r.status, 2, r.stderr);
  assert.equal(stderrLines(r), 1);
  assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'untouched\n');
  assert.deepEqual(fs.readdirSync(archived), ['INDEX.md']);
});

test('SA.n every text written to INDEX is redacted: the id and the item folder name too', needZip, (t) => {
  const dir = scratch(t);
  const item = path.join(dir, `item ${MAIL}`);
  fs.mkdirSync(item);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const r = run(zip, item, '--slug', 's1', '--title', 'T', '--id', GHP, '--what', 'w', '--outputs', 'o', '--date', '2026-12-14');
  assert.equal(r.status, 0, r.stderr);
  const index = fs.readFileSync(path.join(item, 'archived-sessions', 'INDEX.md'), 'utf8');
  assert.ok(!index.includes(MAIL) && !index.includes(GHP));
  assert.ok(index.includes('[REDACTED-EMAIL]') && index.includes('gh' + 'p_[REDACTED]'));
});

// A stored (uncompressed) zip with the given entries: { name, data, mode } (mode is the unix st_mode).
function storedZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data = '', mode = 0o100644 } of entries) {
    const nm = Buffer.from(name);
    const body = Buffer.from(data);
    const crc = zlib.crc32(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nm.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE((3 << 8) | 20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(body.length, 24);
    entry.writeUInt16LE(nm.length, 28);
    entry.writeUInt32LE(mode * 0x10000, 38);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, nm, body);
    central.push(entry, nm);
    offset += local.length + nm.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}

test('SA.o a zip entry that is a symlink or leaves the folder is refused before extraction', (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  fs.mkdirSync(path.join(item, 'archived-sessions'));
  const cases = {
    symlink: [{ name: 'link', data: '../outside', mode: 0o120777 }],
    'dot-dot': [{ name: 'ok.txt', data: 'x' }, { name: '../x', data: 'x' }],
    'dot-dot backslash': [{ name: 'a\\..\\x', data: 'x' }],
    absolute: [{ name: '/abs.txt', data: 'x' }],
    'absolute backslash': [{ name: '\\abs.txt', data: 'x' }],
    'drive letter': [{ name: 'C' + ':/x', data: 'x' }],
  };
  const zips = Object.entries(cases).map(([label, entries]) => {
    const zip = path.join(dir, `${label.replace(/\W/g, '-')}.zip`);
    fs.writeFileSync(zip, storedZip(entries));
    return [label, zip];
  });
  const before = snapshot(dir);
  for (const [label, zip] of zips) {
    const r = run(...base(zip, item));
    assert.equal(r.status, 1, `${label}: ${r.stderr}`);
    assert.equal(stderrLines(r), 1, label);
    assert.match(r.stderr, /zip entry/, label);
    assert.deepEqual(snapshot(dir), before, `${label}: wrote something`);
  }
});

test('SA.p a failed run removes the archived-sessions folder it created when it is empty', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const bad = path.join(dir, 'not.zip');
  fs.writeFileSync(bad, 'this is not a zip archive\n');
  const r = run(...base(bad, item));
  assert.equal(r.status, 1);
  assert.deepEqual(fs.readdirSync(item), []);
});

test('SA.q redaction runs to a fixed point: a match created by a replacement is redacted too', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  // The glued JWT has no word boundary before it until the address is replaced.
  const jwt = 'ey' + 'J' + 'a'.repeat(12) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12);
  const zip = makeZip(dir, { 'a.txt': `${MAIL}${jwt}\n` });
  const r = run(...base(zip, item));
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(path.join(item, 'archived-sessions', '2026-12-14-s1', 'a.txt'), 'utf8');
  assert.ok(!text.includes(jwt) && !text.includes(MAIL), text);
});

// Lock injection through a preload that patches fs.<fn> on the node:fs default export (the same seam as SA.l).
// LOCK_PLAN is a JSON list of rules: fn ('a|b'), match (substring of the first path argument), code (error code),
// times (default: every call), when ('after': throw once the real call took effect), nonEmpty (only when the folder
// holds entries), endsWith (the path must end with it), retake (after the real call, create the folder again with a marker
// file in it, as another run taking a lock would; a string is a regex removed from the path first), action ('noop' skips the real call, 'remove' deletes the path first, 'partial' writes half of the data and throws, 'spawn' first runs
// a second CLI run with LOCK_SPAWN_ARGS and records its result in LOCK_SPAWN_OUT, 'exit' ends the process with 9 as a kill
// would, with when 'after' once the real call took effect), skip (that many matching calls go through first).
const LOCK_PRELOAD = `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const plan = JSON.parse(process.env.LOCK_PLAN || '[]');
const left = plan.map((r) => r.times ?? Infinity);
const realWrite = fs.writeFileSync;
const realAppend = fs.appendFileSync;
const realMkdir = fs.mkdirSync;
const realRm = fs.rmSync;
const realList = fs.readdirSync;
for (const name of new Set(plan.flatMap((r) => r.fn.split('|')))) {
  const real = fs[name];
  fs[name] = (...args) => {
    const target = String(args[0]);
    let late = null;
    let retake = null;
    for (const [i, r] of plan.entries()) {
      if (!r.fn.split('|').includes(name) || !target.includes(r.match) || left[i] <= 0) continue;
      if (r.endsWith && !target.endsWith(r.endsWith)) continue;
      if (r.nonEmpty && !(fs.existsSync(target) && realList(target).length)) continue;
      if (r.skip > 0) { r.skip--; continue; }
      left[i]--;
      if (process.env.LOCK_LOG) realAppend(process.env.LOCK_LOG, i + '\\n');
      const err = Object.assign(new Error(r.code + ' injected'), { code: r.code });
      if (r.action === 'noop') return undefined;
      if (r.action === 'exit') { if (r.when === 'after') real(...args); process.exit(9); }
      if (r.action === 'spawn') {
        const b = spawnSync(process.execPath, [process.env.LOCK_SCRIPT, ...JSON.parse(process.env.LOCK_SPAWN_ARGS)], { encoding: 'utf8' });
        realWrite(process.env.LOCK_SPAWN_OUT, JSON.stringify({ status: b.status, stdout: b.stdout, stderr: b.stderr }));
        continue;
      }
      if (r.action === 'partial') { real(args[0], String(args[1]).slice(0, Math.floor(String(args[1]).length / 2))); throw err; }
      if (r.when === 'after') { late = err; if (r.retake) retake = r.retake === true ? target : target.replace(new RegExp(r.retake), ''); continue; }
      if (r.action === 'remove') { realRm(args[0], { recursive: true, force: true }); continue; }
      throw err;
    }
    const out = real(...args);
    if (retake) { realMkdir(retake); realWrite(retake + '/marker', 'another run'); }
    if (late) throw late;
    return out;
  };
}
`;

// The staging root (TEMP, TMP, TMPDIR) is a folder of the test's scratch; call(plan, args, env) runs the CLI with the plan.
function locked(dir) {
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const preload = path.join(dir, 'lock.mjs');
  fs.writeFileSync(preload, LOCK_PRELOAD);
  const log = path.join(dir, 'fired.log');
  // Git Bash tar takes seconds to refuse a zip before unzip runs; System32 tar.exe reads it at once (the extractor is not under test here).
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const fast = process.platform === 'win32' ? { [pathKey]: `${process.env.SystemRoot}\\System32${path.delimiter}${process.env[pathKey]}` } : {};
  const call = (plan, args, env = {}) => {
    fs.rmSync(log, { force: true });
    return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...fast, TEMP: tmp, TMP: tmp, TMPDIR: tmp, LOCK_PLAN: JSON.stringify(plan), LOCK_SCRIPT: script, LOCK_SPAWN_OUT: path.join(dir, 'spawn.json'), LOCK_LOG: log, ...env },
    });
  };
  // Index in the plan of every rule that fired in the last call, one entry per firing.
  const fired = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  return { tmp, call, fired, staged: path.join(tmp, 'session-archive-'), stagingLeft: () => fs.readdirSync(tmp).filter((n) => n.startsWith('session-archive-')) };
}

const SEED_INDEX = '# Archived sessions\r\n\r\n| Date | Session title | Session id | What it did | Main outputs |\r\n| --- | --- | --- | --- | --- |\r\n| 2026-01-01 | old | o1 | w | o |\r\n';
const DATED = path.join('archived-sessions', '2026-12-14-s1');
const ROW_A = '| 2026-12-14 | T1 - Title | sess-1 | did work | out.md; `2026-12-14-s1/` |';
const ROW_B = '| 2026-12-14 | T2 - Other | sess-2 | other work | o2.md; `2026-12-14-s2/` |';
const argsB = (zip, item) => [zip, item, '--slug', 's2', '--title', 'T2 - Other', '--id', 'sess-2', '--what', 'other work', '--outputs', 'o2.md', '--date', '2026-12-14'];
const rowCount = (text, row) => text.split(/\r?\n/).filter((l) => l === row).length;
const filesUnder = (dir) => fs.readdirSync(dir, { recursive: true }).filter((p) => fs.statSync(path.join(dir, p)).isFile());
const treeOf = (dir) => Object.fromEntries(filesUnder(dir).sort().map((p) => [p, fs.readFileSync(path.join(dir, p)).toString('base64')]));
const holds = (dir, secret) => filesUnder(dir).filter((p) => fs.readFileSync(path.join(dir, p)).includes(secret));
const indexOf = (item) => path.join(item, 'archived-sessions', 'INDEX.md');

function freshItem(dir, name, seeded = false) {
  const sub = path.join(dir, name);
  fs.mkdirSync(sub);
  const item = makeItem(sub);
  if (seeded) {
    fs.mkdirSync(path.join(item, 'archived-sessions'));
    fs.writeFileSync(indexOf(item), SEED_INDEX);
  }
  return item;
}

test('SA.r a transient lock (EBUSY, EPERM, EACCES) is retried and leaves the same end state; ENOSPC is not retried and a lasting lock fails the run', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const zip = makeZip(dir, { 'notes/chat.md': `key ${ANT}\nmail ${MAIL}\n`, 'plain.txt': 'nothing secret here\n' });
  const state = (item) => ({ tree: treeOf(path.join(item, DATED)), index: fs.readFileSync(indexOf(item)) });
  const reference = (name, seeded) => {
    const item = freshItem(dir, name, seeded);
    const r = L.call([], base(zip, item));
    assert.equal(r.status, 0, r.stderr);
    return state(item);
  };
  const ref = { plain: reference('ref-plain', false), seeded: reference('ref-seeded', true) };
  const cases = [
    ['EBUSY on the redaction write', false, [{ fn: 'writeFileSync', match: 'chat.md', code: 'EBUSY', times: 2 }]],
    ['EPERM on the copy', false, [{ fn: 'cpSync', match: L.staged, code: 'EPERM', times: 2 }]],
    ['EACCES on the staging removal', false, [{ fn: 'rmSync', match: L.staged, code: 'EACCES', times: 2 }]],
    ['error after the redaction write took effect', false, [{ fn: 'writeFileSync', match: 'chat.md', code: 'EBUSY', times: 1, when: 'after' }]],
    ['error after the copy took effect', false, [{ fn: 'cpSync', match: L.staged, code: 'EBUSY', times: 1, when: 'after' }]],
    ['error after the INDEX publish took effect (INDEX.md present)', true, [{ fn: 'renameSync', match: 'INDEX.md.tmp', code: 'EBUSY', times: 1, when: 'after' }]],
    ['error after the INDEX publish took effect (INDEX.md absent)', false, [{ fn: 'renameSync', match: 'INDEX.md.tmp', code: 'EBUSY', times: 1, when: 'after' }]],
  ];
  cases.forEach(([label, seeded, plan], i) => {
    const item = freshItem(dir, `case${i}`, seeded);
    const folder = path.join(item, DATED);
    const r = L.call(plan, base(zip, item));
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.equal(r.stderr, '', label);
    assert.deepEqual(L.fired().sort((a, b) => a - b), plan.flatMap((rule, k) => Array(rule.times).fill(k)), `${label}: every injected lock fired`);
    assert.equal(r.stdout.trim(), `archived ${folder}: 2 files, 2 redactions, 0 binary skipped, index row added`, label);
    const want = seeded ? ref.seeded : ref.plain;
    const got = state(item);
    assert.deepEqual(got.tree, want.tree, `${label}: archived files differ from an unlocked run`);
    assert.ok(got.index.equals(want.index), `${label}: INDEX.md differs from an unlocked run`);
    const text = got.index.toString('utf8');
    assert.equal(rowCount(text, ROW_A), 1, label);
    if (seeded) assert.ok(text.startsWith(SEED_INDEX), `${label}: old lines changed`);
    assert.deepEqual(holds(item, ANT), [], label);
    assert.deepEqual(L.stagingLeft(), [], `${label}: staging folder left`);
  });
  for (const [label, plan, code, tries] of [
    ['ENOSPC is not retried', [{ fn: 'writeFileSync', match: 'chat.md', code: 'ENOSPC' }], 'ENOSPC', 1],
    ['a lasting EACCES fails the run after 6 attempts', [{ fn: 'writeFileSync', match: 'chat.md', code: 'EACCES' }], 'EACCES', 6],
  ]) {
    const item = freshItem(dir, label.replace(/\W+/g, '-'));
    const r = L.call(plan, base(zip, item));
    assert.equal(r.status, 1, `${label}: ${r.stderr}`);
    assert.equal(r.stdout, '', label);
    assert.equal(stderrLines(r), 1, label);
    assert.match(r.stderr, new RegExp(code), label);
    assert.equal(L.fired().length, tries, `${label}: attempts`);
    assert.doesNotMatch(r.stderr, /LEFTOVER/, label);
    assert.deepEqual(fs.readdirSync(item), [], `${label}: the item changed`);
    assert.deepEqual(L.stagingLeft(), [], `${label}: staging folder left`);
  }
});

test('SA.s a lasting lock on the redaction write leaves no unredacted file in the item and names the staging folder', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const item = freshItem(dir, 'item', true);
  const zip = makeZip(dir, { 'notes/chat.md': `key ${ANT}\n` });
  const before = snapshot(item);
  const r = L.call([
    { fn: 'writeFileSync', match: 'chat.md', code: 'EBUSY' },
    { fn: 'rmSync', match: DATED, code: 'EBUSY', nonEmpty: true },
    { fn: 'rmSync', match: L.staged, code: 'EBUSY', nonEmpty: true },
  ], base(zip, item));
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(holds(item, ANT), [], 'a file holding the raw secret stays in the item');
  assert.equal(L.fired().filter((k) => k === 0).length, 6, 'the redaction write was tried 6 times');
  assert.equal(r.stdout, '');
  assert.equal(stderrLines(r), 1);
  const left = L.stagingLeft();
  assert.equal(left.length, 1, 'the locked staging folder is still there');
  assert.ok(r.stderr.includes(`LEFTOVER ${path.join(L.tmp, left[0])}`), r.stderr);
  assert.match(r.stderr, /before any commit/);
  assert.ok(!r.stderr.includes(path.join(item, DATED)), 'the dated folder was removed, so it is not named');
  assert.deepEqual(snapshot(item), before);
  assert.equal(fs.readFileSync(indexOf(item), 'utf8'), SEED_INDEX);
});

test('SA.t a copy that fails after writing and a locked dated folder exit 1 naming that folder; the leftover holds only redacted files', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const item = freshItem(dir, 'item', true);
  const zip = makeZip(dir, { 'notes/chat.md': `key ${ANT}\nmail ${MAIL}\n` });
  const folder = path.join(item, DATED);
  const r = L.call([
    { fn: 'cpSync', match: L.staged, code: 'EBUSY', when: 'after' },
    { fn: 'rmSync', match: DATED, code: 'EBUSY' },
  ], base(zip, item));
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(stderrLines(r), 1);
  assert.deepEqual([0, 1].map((k) => L.fired().filter((x) => x === k).length), [6, 6], 'the copy and the removal were tried 6 times each');
  assert.ok(r.stderr.includes(`LEFTOVER ${folder}`), r.stderr);
  assert.match(r.stderr, /before any commit/);
  assert.equal(fs.readFileSync(indexOf(item), 'utf8'), SEED_INDEX);
  assert.ok(fs.existsSync(path.join(folder, 'notes', 'chat.md')), 'the locked folder is still there');
  assert.deepEqual(holds(item, ANT), []);
  assert.deepEqual(holds(item, MAIL), []);
  assert.deepEqual(L.stagingLeft(), [], 'the staging folder was removed');
});

test('SA.u a secret that survives redaction exits 1, keeps and names the staging folder, and leaves the item untouched', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const item = freshItem(dir, 'item', true);
  const zip = makeZip(dir, { 'notes/chat.md': `key ${ANT}\n` });
  const before = snapshot(item);
  const r = L.call([{ fn: 'writeFileSync', match: 'chat.md', action: 'noop' }], base(zip, item));
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(stderrLines(r), 1);
  const left = L.stagingLeft();
  assert.equal(left.length, 1, 'the staging folder is kept');
  assert.ok(r.stderr.includes(path.join(L.tmp, left[0])), r.stderr);
  assert.match(r.stderr, /staging folder kept/);
  assert.deepEqual(snapshot(item), before);
  assert.equal(fs.readFileSync(indexOf(item), 'utf8'), SEED_INDEX);
  assert.deepEqual(holds(item, ANT), []);
});

test('SA.v after success no staging folder stays; when its removal stays locked the run still exits 0 with one warning', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const zip = makeZip(dir, { 'notes/chat.md': `key ${ANT}\n` });
  const okLine = (item) => `archived ${path.join(item, DATED)}: 1 files, 1 redactions, 0 binary skipped, index row added`;
  const a = freshItem(dir, 'a');
  const ra = L.call([], base(zip, a));
  assert.equal(ra.status, 0, ra.stderr);
  assert.equal(ra.stdout.trim(), okLine(a));
  assert.equal(ra.stderr, '');
  assert.deepEqual(L.stagingLeft(), []);
  const b = freshItem(dir, 'b');
  const rb = L.call([{ fn: 'rmSync', match: L.staged, code: 'EBUSY' }], base(zip, b));
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(L.fired().length, 6, 'the staging removal was tried 6 times');
  assert.equal(rb.stdout.trim(), okLine(b));
  const left = L.stagingLeft();
  assert.equal(left.length, 1);
  assert.equal(stderrLines(rb), 1);
  assert.ok(rb.stderr.startsWith('session-archive: warning:'), rb.stderr);
  assert.ok(rb.stderr.includes(path.join(L.tmp, left[0])), rb.stderr);
  assert.deepEqual(holds(b, ANT), []);
  assert.equal(rowCount(fs.readFileSync(indexOf(b), 'utf8'), ROW_A), 1);
});

test('SA.w staging inside the item is refused; a failed INDEX publish rolls back; overlapping runs keep every row', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const lockDir = (item) => path.join(item, 'archived-sessions', '.index.lock');

  // (a) a temp root that is the item or lies inside it
  const inner = freshItem(dir, 'inner');
  fs.mkdirSync(path.join(inner, 'work'));
  const innerBefore = snapshot(inner);
  for (const root of [inner, path.join(inner, 'work')]) {
    const r = L.call([], base(zip, inner), { TEMP: root, TMP: root, TMPDIR: root });
    assert.equal(r.status, 2, `${root}: ${r.stderr}`);
    assert.equal(r.stdout, '');
    assert.equal(stderrLines(r), 1);
    assert.deepEqual(snapshot(inner), innerBefore, `${root}: wrote something`);
  }

  // (c3) the publish stays locked: INDEX.md is byte-equal to what it was (or still absent), the dated folder, the lock and the temp file are gone
  const seeded = freshItem(dir, 'locked-seeded', true);
  const rs = L.call([{ fn: 'renameSync', match: 'INDEX.md.tmp', code: 'EBUSY' }], base(zip, seeded));
  assert.equal(rs.status, 1, rs.stderr);
  assert.equal(rs.stdout, '');
  assert.equal(stderrLines(rs), 1);
  assert.equal(L.fired().length, 6, 'the publish was tried 6 times');
  assert.equal(fs.readFileSync(indexOf(seeded), 'utf8'), SEED_INDEX);
  assert.deepEqual(fs.readdirSync(path.join(seeded, 'archived-sessions')), ['INDEX.md']);
  const bare = freshItem(dir, 'locked-bare');
  const rb = L.call([{ fn: 'renameSync', match: 'INDEX.md.tmp', code: 'EBUSY' }], base(zip, bare));
  assert.equal(rb.status, 1, rb.stderr);
  assert.equal(stderrLines(rb), 1);
  assert.deepEqual(fs.readdirSync(bare), [], 'no INDEX.md, no folder, no lock and no temp file were left');
  assert.deepEqual(L.stagingLeft(), []);

  // overlap: a real second run (another slug, same item) runs to completion inside a hook of run A
  const overlap = (item, plan, extra = []) => {
    fs.rmSync(path.join(dir, 'spawn.json'), { force: true });
    const r = L.call([{ ...plan, action: 'spawn', times: 1 }, ...extra], base(zip, item), { LOCK_SPAWN_ARGS: JSON.stringify(argsB(zip, item)) });
    return { r, b: JSON.parse(fs.readFileSync(path.join(dir, 'spawn.json'), 'utf8')) };
  };

  // (c1) B runs just before A takes the lock: both publish
  for (const seed of [false, true]) {
    const item = freshItem(dir, `overlap-${seed}`, seed);
    const { r, b } = overlap(item, { fn: 'mkdirSync', match: '.index.lock' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(r.stdout.trim(), `archived ${path.join(item, DATED)}: 1 files, 0 redactions, 0 binary skipped, index row added`);
    const text = fs.readFileSync(indexOf(item), 'utf8');
    assert.equal(rowCount(text, ROW_A), 1, `seed ${seed}`);
    assert.equal(rowCount(text, ROW_B), 1, `seed ${seed}`);
    assert.equal(rowCount(text, '# Archived sessions - 004 - Sample item'), seed ? 0 : 1, `seed ${seed}`);
    if (seed) assert.ok(text.startsWith(SEED_INDEX), 'old lines changed');
    assert.ok(!fs.existsSync(lockDir(item)));
  }

  // (c2) B starts while A holds the lock: B fails cleanly on the lock and removes its folder; A's row is intact
  const held = freshItem(dir, 'overlap-held', true);
  const h = overlap(held, { fn: 'writeFileSync', match: 'INDEX.md.tmp' });
  assert.equal(h.r.status, 0, h.r.stderr);
  assert.equal(h.r.stderr, '');
  assert.equal(h.b.status, 1, h.b.stdout);
  assert.equal(h.b.stderr.trimEnd().split(/\r?\n/).length, 1);
  assert.ok(h.b.stderr.includes('.index.lock'), h.b.stderr);
  const heldText = fs.readFileSync(indexOf(held), 'utf8');
  assert.equal(rowCount(heldText, ROW_A), 1);
  assert.equal(rowCount(heldText, ROW_B), 0);
  assert.equal(heldText, `${SEED_INDEX}${ROW_A}\r\n`);
  assert.deepEqual(fs.readdirSync(path.join(held, 'archived-sessions')).sort(), ['2026-12-14-s1', 'INDEX.md']);

  // A fails after B published: B's row stays once, A's row is absent
  const failing = freshItem(dir, 'overlap-fails', true);
  const { r, b } = overlap(failing, { fn: 'mkdirSync', match: '.index.lock' }, [{ fn: 'renameSync', match: 'INDEX.md.tmp', code: 'EBUSY' }]);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(stderrLines(r), 1);
  const text = fs.readFileSync(indexOf(failing), 'utf8');
  assert.equal(rowCount(text, ROW_B), 1);
  assert.equal(rowCount(text, ROW_A), 0);
  assert.ok(text.startsWith(SEED_INDEX));
  assert.deepEqual(fs.readdirSync(path.join(failing, 'archived-sessions')).sort(), ['2026-12-14-s2', 'INDEX.md']);
  assert.deepEqual(L.stagingLeft(), []);
});

const HEADER_INDEX = '# Archived sessions - 004 - Sample item\r\n\r\nOne row per archived session of this item.\r\n\r\n| Date | Session title | Session id | What it did | Main outputs |\r\n| --- | --- | --- | --- | --- |\r\n';

test('SA.x a partial write of the temp INDEX never reaches INDEX.md: a lasting lock leaves it as it was, a retry publishes the exact row', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const partial = (times) => [{ fn: 'writeFileSync', match: 'INDEX.md.tmp', code: 'EBUSY', action: 'partial', times }];
  const okLine = (item) => `archived ${path.join(item, DATED)}: 1 files, 0 redactions, 0 binary skipped, index row added`;
  const leftovers = (item) => fs.readdirSync(path.join(item, 'archived-sessions')).filter((n) => n.startsWith('.index'));

  const a = freshItem(dir, 'a', true);
  const ra = L.call([{ fn: 'writeFileSync', match: 'INDEX.md.tmp', code: 'EBUSY', action: 'partial' }], base(zip, a));
  assert.equal(ra.status, 1, ra.stderr);
  assert.equal(ra.stdout, '');
  assert.equal(stderrLines(ra), 1);
  assert.equal(L.fired().length, 6);
  assert.ok(fs.readFileSync(indexOf(a)).equals(Buffer.from(SEED_INDEX)), 'INDEX.md changed');
  assert.deepEqual(fs.readdirSync(path.join(a, 'archived-sessions')), ['INDEX.md']);

  const b = freshItem(dir, 'b', true);
  const rb = L.call(partial(1), base(zip, b));
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(rb.stderr, '');
  assert.equal(rb.stdout.trim(), okLine(b));
  assert.deepEqual(L.fired(), [0]);
  assert.ok(fs.readFileSync(indexOf(b)).equals(Buffer.from(`${SEED_INDEX}${ROW_A}\r\n`)), 'INDEX.md is not the original plus exactly the row');
  assert.deepEqual(leftovers(b), []);

  const c = freshItem(dir, 'c');
  const rc = L.call(partial(1), base(zip, c));
  assert.equal(rc.status, 0, rc.stderr);
  assert.equal(rc.stdout.trim(), okLine(c));
  assert.ok(fs.readFileSync(indexOf(c)).equals(Buffer.from(`${HEADER_INDEX}${ROW_A}\r\n`)), 'INDEX.md is not the header plus exactly the row');
  assert.deepEqual(leftovers(c), []);
});

test('SA.y a surviving row is not added twice; a publish that took effect is not repeated; a stale lock fails the run; a stuck lock release only warns', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const okLine = (item) => `archived ${path.join(item, DATED)}: 1 files, 0 redactions, 0 binary skipped, index row added`;

  // (a) a rerun after a run that left its row behind
  const a = freshItem(dir, 'a');
  fs.mkdirSync(path.join(a, 'archived-sessions'));
  fs.writeFileSync(indexOf(a), `${SEED_INDEX}${ROW_A}\r\n`);
  const ra = L.call([], base(zip, a));
  assert.equal(ra.status, 0, ra.stderr);
  assert.equal(ra.stderr, '');
  assert.equal(ra.stdout.trim(), okLine(a));
  assert.equal(fs.readFileSync(indexOf(a), 'utf8'), `${SEED_INDEX}${ROW_A}\r\n`);
  assert.ok(fs.existsSync(path.join(a, DATED, 'a.txt')));

  // (b) the publish took effect and then reported EBUSY
  const b = freshItem(dir, 'b', true);
  const rb = L.call([{ fn: 'renameSync', match: 'INDEX.md.tmp', code: 'EBUSY', times: 1, when: 'after' }], base(zip, b));
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(rb.stderr, '');
  assert.equal(rb.stdout.trim(), okLine(b));
  assert.deepEqual(L.fired(), [0]);
  assert.equal(fs.readFileSync(indexOf(b), 'utf8'), `${SEED_INDEX}${ROW_A}\r\n`);

  // (c) a lock this run did not take is never removed
  const c = freshItem(dir, 'c', true);
  const stale = path.join(c, 'archived-sessions', '.index.lock');
  fs.mkdirSync(stale);
  const rc = L.call([], base(zip, c));
  assert.equal(rc.status, 1, rc.stderr);
  assert.equal(rc.stdout, '');
  assert.equal(stderrLines(rc), 1);
  assert.ok(rc.stderr.includes(stale), rc.stderr);
  assert.ok(fs.existsSync(stale), 'the stale lock was removed');
  assert.equal(fs.readFileSync(indexOf(c), 'utf8'), SEED_INDEX);
  assert.deepEqual(fs.readdirSync(path.join(c, 'archived-sessions')).sort(), ['.index.lock', 'INDEX.md']);

  // (d) the archive is complete when only the lock folder cannot be removed
  const d = freshItem(dir, 'd', true);
  const rd = L.call([{ fn: 'rmSync', match: '.index.lock', code: 'EBUSY' }], base(zip, d));
  assert.equal(rd.status, 0, rd.stderr);
  assert.equal(rd.stdout.trim(), okLine(d));
  assert.equal(L.fired().length, 6);
  assert.equal(stderrLines(rd), 1);
  assert.ok(rd.stderr.startsWith('session-archive: warning:'), rd.stderr);
  assert.ok(rd.stderr.includes(path.join(d, 'archived-sessions', '.index.lock')), rd.stderr);
  assert.equal(fs.readFileSync(indexOf(d), 'utf8'), `${SEED_INDEX}${ROW_A}\r\n`);

  // (e) another row that only mentions this run's folder in its text is not this run's row
  const e = freshItem(dir, 'e');
  const mention = '| 2026-12-13 | Earlier | sess-0 | planned | next goes to `2026-12-14-s1/`; `2026-12-13-s0/` |\r\n';
  fs.mkdirSync(path.join(e, 'archived-sessions'));
  fs.writeFileSync(indexOf(e), `${SEED_INDEX}${mention}`);
  const re = L.call([], base(zip, e));
  assert.equal(re.status, 0, re.stderr);
  assert.equal(re.stdout.trim(), okLine(e));
  const textE = fs.readFileSync(indexOf(e), 'utf8');
  assert.equal(rowCount(textE, ROW_A), 1);
  assert.equal(textE, `${SEED_INDEX}${mention}${ROW_A}\r\n`);

  // (f) a slug that redaction would change is refused, so the folder name and the INDEX row always agree
  const f = freshItem(dir, 'f');
  const slug = 's' + 'k-' + 'a'.repeat(20);
  const rf = L.call([], [zip, f, '--slug', slug, '--title', 'T', '--id', 'i1', '--what', 'w', '--outputs', 'o', '--date', '2026-12-14']);
  assert.equal(rf.status, 2, rf.stderr);
  assert.equal(rf.stdout, '');
  assert.equal(stderrLines(rf), 1);
  assert.deepEqual(fs.readdirSync(f), []);

  // (g) the lock release took effect and reported EBUSY, and another run took the lock meanwhile: its lock stays
  const g = freshItem(dir, 'g', true);
  const rg = L.call([{ fn: 'renameSync', match: '.index.lock', endsWith: '.index.lock', code: 'EBUSY', times: 1, when: 'after', retake: true }], base(zip, g));
  assert.equal(rg.status, 0, rg.stderr);
  assert.equal(rg.stderr, '');
  assert.equal(rg.stdout.trim(), okLine(g));
  assert.deepEqual(L.fired(), [0]);
  const other = path.join(g, 'archived-sessions', '.index.lock');
  assert.equal(fs.readFileSync(path.join(other, 'marker'), 'utf8'), 'another run', 'the other run lock was removed');
  assert.deepEqual(fs.readdirSync(path.join(g, 'archived-sessions')).sort(), ['.index.lock', '2026-12-14-s1', 'INDEX.md']);
  assert.equal(fs.readFileSync(indexOf(g), 'utf8'), `${SEED_INDEX}${ROW_A}\r\n`);
});

test('SA.y a trash removal that took effect and reported EBUSY never touches a lock another run took meanwhile', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const item = freshItem(dir, 'item', true);
  const r = L.call([{ fn: 'rmSync', match: '.index.lock.', code: 'EBUSY', times: 1, when: 'after', retake: '\\.\\d+\\.\\d+$' }], base(zip, item));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim(), `archived ${path.join(item, DATED)}: 1 files, 0 redactions, 0 binary skipped, index row added`);
  assert.deepEqual(L.fired(), [0]);
  assert.equal(fs.readFileSync(path.join(item, 'archived-sessions', '.index.lock', 'marker'), 'utf8'), 'another run', 'the other run lock was moved or removed');
  assert.deepEqual(fs.readdirSync(path.join(item, 'archived-sessions')).sort(), ['.index.lock', '2026-12-14-s1', 'INDEX.md']);
  assert.equal(fs.readFileSync(indexOf(item), 'utf8'), `${SEED_INDEX}${ROW_A}\r\n`);
});

test('SA.y a lock that someone else removed just before the release is not an error', needZip, (t) => {
  const dir = scratch(t);
  const L = locked(dir);
  const zip = makeZip(dir, { 'a.txt': 'x\n' });
  const item = freshItem(dir, 'item', true);
  const r = L.call([{ fn: 'renameSync', match: '.index.lock', endsWith: '.index.lock', action: 'remove', times: 1 }], base(zip, item));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim(), `archived ${path.join(item, DATED)}: 1 files, 0 redactions, 0 binary skipped, index row added`);
  assert.deepEqual(L.fired(), [0]);
  assert.deepEqual(fs.readdirSync(path.join(item, 'archived-sessions')).sort(), ['2026-12-14-s1', 'INDEX.md']);
});

// ---- one transcript per archived session ----

const SID = '0f8a2b3c-1111-4222-8333-944455556666';
const MAIN = `${SID}.jsonl`;
const COPY = 'transcript.jsonl';
const sha = (body) => createHash('sha256').update(body).digest('hex');

function session(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

// Every file (with its bytes and write time) and folder under dir, to prove what a run wrote.
const state = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((p) => {
  const s = fs.lstatSync(path.join(dir, p));
  return s.isFile() ? `${p}:${s.mtimeMs}:${sha(fs.readFileSync(path.join(dir, p)))}` : p;
});

// Runs the script with a preload that patches fs, to stand in for failures the file system will not give on demand.
const preloaded = (dir, lines, args, env = {}) => {
  const preload = path.join(dir, 'preload.mjs');
  fs.writeFileSync(preload, ["import fs from 'node:fs';", "import path from 'node:path';", ...lines].join('\n'));
  return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
};

const lineOf = (r, folder) => r.stdout.split(/\r?\n/).find((l) => l.startsWith(`${folder}: `)) ?? '';

test('SD.a an archive keeps one transcript: the copy that equals <session id>.jsonl is left out', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const body = `{"type":"user","message":"key ${ANT}"}\n`;
  const zip = makeZip(dir, { [MAIN]: body, [COPY]: body, [`${SID}/subagents/agent-a1.jsonl`]: 'sub\n', 'metadata.json': '{}\n' });
  const r = run(...base(zip, item));
  assert.equal(r.status, 0, r.stderr);
  const folder = path.join(item, DATED);
  assert.deepEqual(fs.readdirSync(folder).sort(), [SID, MAIN, 'metadata.json'].sort());
  assert.ok(fs.readFileSync(path.join(folder, MAIN), 'utf8').includes('s' + 'k-ant-[REDACTED]'));
  assert.equal(fs.readFileSync(path.join(folder, SID, 'subagents', 'agent-a1.jsonl'), 'utf8'), 'sub\n');
  assert.equal(r.stdout.trim(), `archived ${folder}: 3 files, 2 redactions, 0 binary skipped, index row added`);
});

test('SD.b an archive drops nothing when the two differ, when a name is alone, ambiguous or below the top folder', needZip, (t) => {
  const dir = scratch(t);
  const cases = {
    unequal: { [MAIN]: 'one\n', [COPY]: 'two\n' },
    'copy-only': { [COPY]: 'one\n' },
    'main-only': { [MAIN]: 'one\n' },
    'two-others': { [MAIN]: 'one\n', 'other.jsonl': 'one\n', [COPY]: 'one\n' },
    nested: { [`deep/${MAIN}`]: 'one\n', [`deep/${COPY}`]: 'one\n' },
  };
  for (const [label, files] of Object.entries(cases)) {
    const item = freshItem(dir, label);
    const r = run(...base(makeZip(dir, files, `${label}.zip`), item));
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.deepEqual(filesUnder(path.join(item, DATED)).map((p) => p.replaceAll('\\', '/')).sort(), Object.keys(files).sort(), label);
  }
});

test('SD.c dedupe without --apply lists both files with size and SHA-256, sums the bytes and writes nothing', (t) => {
  const root = path.join(scratch(t), 'archived-sessions');
  const body = 'same transcript\n';
  session(root, '2026-12-01-equal', { [MAIN]: body, [COPY]: body, 'metadata.json': '{}' });
  session(root, '2026-12-02-unequal', { [MAIN]: 'aaaa\n', [COPY]: 'bbbb\n' });
  session(root, '2026-12-03-single', { [MAIN]: body });
  session(root, '2026-12-04-none', { 'metadata.json': '{}' });
  session(root, '2026-12-05-many', { [MAIN]: body, 'other.jsonl': body, [COPY]: body });
  session(root, '.index.lock', {});
  fs.writeFileSync(path.join(root, 'INDEX.md'), '# Archived sessions\n');
  const before = state(root);
  const r = run('dedupe', root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(state(root), before);
  assert.equal(lineOf(r, '2026-12-01-equal'), '2026-12-01-equal: equal');
  for (const name of [MAIN, COPY]) assert.ok(r.stdout.includes(`  ${name}  ${body.length} bytes  sha256 ${sha(body)}`), name);
  assert.equal(lineOf(r, '2026-12-02-unequal'), '2026-12-02-unequal: not equal, left untouched');
  assert.ok(r.stdout.includes(sha('aaaa\n')) && r.stdout.includes(sha('bbbb\n')));
  assert.equal(lineOf(r, '2026-12-03-single'), `2026-12-03-single: left untouched: only one transcript file (${MAIN})`);
  assert.equal(lineOf(r, '2026-12-04-none'), '2026-12-04-none: left untouched: no transcript file');
  assert.equal(lineOf(r, '2026-12-05-many'), `2026-12-05-many: left untouched: more than one other .jsonl file (${MAIN}, other.jsonl)`);
  assert.ok(!r.stdout.includes('.index.lock'));
  assert.equal(r.stdout.trimEnd().split(/\r?\n/).at(-1), `5 session folders, 1 with an equal pair, ${body.length} bytes would be freed`);
});

test('SD.d dedupe --apply deletes only transcript.jsonl of an equal pair and leaves every other file', (t) => {
  const root = path.join(scratch(t), 'archived-sessions');
  const body = 'same transcript\n';
  const equal = session(root, '2026-12-01-equal', { [MAIN]: body, [COPY]: body, 'metadata.json': '{}', [`${SID}/subagents/agent-a1.jsonl`]: body, [`${SID}/subagents/${COPY}`]: body });
  session(root, '2026-12-02-unequal', { [MAIN]: 'aaaa\n', [COPY]: 'bbbb\n' });
  session(root, '2026-12-03-single', { [COPY]: body });
  fs.writeFileSync(path.join(root, 'INDEX.md'), '# Archived sessions\n');
  const gone = path.join('2026-12-01-equal', COPY);
  const expected = state(root).filter((l) => !l.startsWith(`${gone}:`));
  const r = run('dedupe', root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(state(root), expected);
  assert.ok(!fs.existsSync(path.join(equal, COPY)));
  assert.equal(lineOf(r, '2026-12-01-equal'), `2026-12-01-equal: equal, deleted ${COPY}`);
  assert.equal(r.stdout.trimEnd().split(/\r?\n/).at(-1), `3 session folders, 1 deleted, ${body.length} bytes freed`);
  const again = run('dedupe', root, '--apply');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /3 session folders, 0 deleted, 0 bytes freed/);
});

test('SD.e a file that cannot be read leaves its folder untouched with the reason', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  session(root, '2026-12-01-locked', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  session(root, '2026-12-02-fine', { [MAIN]: 'y\n', [COPY]: 'y\n' });
  const r = preloaded(dir, [
    'const real = fs.createReadStream;',
    'fs.createReadStream = (p, o) => {',
    "  if (String(p).includes('2026-12-01-locked') && String(p).endsWith('transcript.jsonl')) throw Object.assign(new Error('denied'), { code: 'EACCES' });",
    '  return real(p, o);',
    '};',
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lineOf(r, '2026-12-01-locked'), `2026-12-01-locked: left untouched: cannot read ${COPY} (EACCES)`);
  assert.deepEqual(fs.readdirSync(path.join(root, '2026-12-01-locked')).sort(), [MAIN, COPY].sort());
  assert.deepEqual(fs.readdirSync(path.join(root, '2026-12-02-fine')), [MAIN]);
});

test('SD.f dedupe never follows a link: a linked session folder, a linked file and a linked root are left alone', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const outside = session(dir, 'outside', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  fs.mkdirSync(root);
  fs.symlinkSync(outside, path.join(root, '2026-12-01-linked'), 'junction');
  const inside = session(root, '2026-12-02-linkedfile', { [MAIN]: 'x\n' });
  // A junction needs no privilege on Windows; on other systems this is a symbolic link to a folder.
  fs.symlinkSync(outside, path.join(inside, COPY), 'junction');
  const before = state(outside);
  const r = run('dedupe', root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(state(outside), before);
  assert.equal(lineOf(r, '2026-12-01-linked'), '2026-12-01-linked: left untouched: a link, not followed');
  assert.equal(lineOf(r, '2026-12-02-linkedfile'), `2026-12-02-linkedfile: left untouched: ${COPY} is a link or not a file`);
  assert.ok(fs.lstatSync(path.join(inside, COPY)).isSymbolicLink());

  const alias = path.join(dir, 'alias');
  fs.symlinkSync(root, alias, 'junction');
  const refused = run('dedupe', alias, '--apply');
  assert.equal(refused.status, 2, refused.stdout);
  assert.equal(stderrLines(refused), 1);
  assert.match(refused.stderr, /is a link/);
});

test('SD.g large files are hashed through a stream, over the whole file', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const big = Buffer.alloc(300_000, 'a');
  const lastByte = Buffer.from(big);
  lastByte[lastByte.length - 1] = 0x62;
  session(root, '2026-12-01-equal', { [MAIN]: big, [COPY]: big });
  session(root, '2026-12-02-lastbyte', { [MAIN]: big, [COPY]: lastByte });
  const log = path.join(dir, 'chunks.log');
  // Counts the chunks of every stream and refuses a whole-file read of a transcript.
  const r = preloaded(dir, [
    'const real = fs.createReadStream;',
    'const whole = fs.readFileSync;',
    "fs.readFileSync = (p, o) => { if (String(p).endsWith('.jsonl')) throw new Error('whole-file read of a transcript'); return whole(p, o); };",
    'fs.createReadStream = (p, o) => {',
    '  const s = real(p, o);',
    '  const emit = s.emit.bind(s);',
    '  let chunks = 0;',
    "  s.emit = (name, ...a) => { if (name === 'data') chunks++; if (name === 'end') fs.appendFileSync(process.env.CHUNK_LOG, `${chunks}\\n`); return emit(name, ...a); };",
    '  return s;',
    '};',
  ], ['dedupe', root], { CHUNK_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lineOf(r, '2026-12-01-equal'), '2026-12-01-equal: equal');
  assert.equal(lineOf(r, '2026-12-02-lastbyte'), '2026-12-02-lastbyte: not equal, left untouched');
  assert.ok(r.stdout.includes(`300000 bytes  sha256 ${sha(big)}`) && r.stdout.includes(sha(lastByte)));
  const chunks = fs.readFileSync(log, 'utf8').trim().split('\n').map(Number);
  assert.equal(chunks.length, 4);
  assert.ok(chunks.every((n) => n > 1), `chunks per file: ${chunks}`);
});

test('SD.h --apply hashes again right before the delete and keeps a pair that changed', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const folder = session(root, '2026-12-01-changing', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  // The second read of the copy is the one before the delete: the file changes just before it.
  const r = preloaded(dir, [
    'const real = fs.createReadStream;',
    'let reads = 0;',
    'fs.createReadStream = (p, o) => {',
    "  if (path.basename(String(p)) === 'transcript.jsonl' && ++reads === 2) fs.appendFileSync(p, 'late line\\n');",
    '  return real(p, o);',
    '};',
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(folder, COPY), 'utf8'), 'x\nlate line\n');
  assert.equal(fs.readFileSync(path.join(folder, MAIN), 'utf8'), 'x\n');
  assert.equal(lineOf(r, '2026-12-01-changing'), '2026-12-01-changing: left untouched: changed before the delete');
  assert.match(r.stdout, /1 session folders, 0 deleted, 0 bytes freed/);
});

test('SD.i a failed delete is reported, the run continues and exits 1', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  session(root, '2026-12-01-stuck', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  session(root, '2026-12-02-fine', { [MAIN]: 'y\n', [COPY]: 'y\n' });
  const r = preloaded(dir, [
    'const real = fs.unlinkSync;',
    "fs.unlinkSync = (p) => { if (String(p).includes('2026-12-01-stuck')) throw Object.assign(new Error('io'), { code: 'EIO' }); return real(p); };",
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(lineOf(r, '2026-12-01-stuck'), '2026-12-01-stuck: equal, delete failed (EIO)');
  assert.equal(lineOf(r, '2026-12-02-fine'), `2026-12-02-fine: equal, deleted ${COPY}`);
  assert.ok(fs.existsSync(path.join(root, '2026-12-01-stuck', COPY)));
  assert.match(r.stdout, /2 session folders, 1 deleted, 2 bytes freed/);
});

test('SD.j dedupe usage errors exit 2 with one stderr line and write nothing', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  session(root, '2026-12-01-equal', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  const before = state(dir);
  const cases = {
    'no folder': ['dedupe'],
    'two folders': ['dedupe', root, root],
    'unknown flag': ['dedupe', root, '--force'],
    'repeated flag': ['dedupe', root, '--apply', '--apply'],
    'missing folder': ['dedupe', path.join(dir, 'nope')],
    'a file': ['dedupe', path.join(root, '2026-12-01-equal', MAIN), '--apply'],
  };
  for (const [label, args] of Object.entries(cases)) {
    const r = run(...args);
    assert.equal(r.status, 2, `${label}: ${r.status} ${r.stderr}`);
    assert.equal(stderrLines(r), 1, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /dedupe <archived-sessions folder>/, label);
    assert.equal(r.stdout, '', label);
    assert.deepEqual(state(dir), before, label);
  }
});

const REPLACED = 'the folder is a link or was replaced after it was listed';
// A link to a file needs a privilege on Windows that not every account has.
const needFileLink = { skip: canLinkFiles() ? false : 'no right to create a link to a file' };
function canLinkFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-session-archive-'));
  try {
    fs.symlinkSync('target', path.join(dir, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('SD.k --apply keeps both files when the kept one is rewritten while the copy is hashed again', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const folder = session(root, '2026-12-01-rewritten', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  // The kept file is already hashed for the second time when the second stream of the copy opens.
  const r = preloaded(dir, [
    'const real = fs.createReadStream;',
    'let reads = 0;',
    'fs.createReadStream = (p, o) => {',
    `  if (path.basename(String(p)) === 'transcript.jsonl' && ++reads === 2) fs.writeFileSync(path.join(path.dirname(String(p)), '${MAIN}'), 'rewritten\\n');`,
    '  return real(p, o);',
    '};',
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(folder, COPY), 'utf8'), 'x\n');
  assert.equal(lineOf(r, '2026-12-01-rewritten'), '2026-12-01-rewritten: left untouched: changed while checking');
  assert.match(r.stdout, /1 session folders, 0 deleted, 0 bytes freed/);
});

test('SD.l a delete that is retried after a lock checks the pair again: a copy that changed meanwhile is kept', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const folder = session(root, '2026-12-01-busy', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  const r = preloaded(dir, [
    'const real = fs.unlinkSync;',
    'let tries = 0;',
    'fs.unlinkSync = (p) => {',
    "  if (++tries === 1) { fs.appendFileSync(p, 'late line\\n'); throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }",
    '  return real(p);',
    '};',
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(folder, COPY), 'utf8'), 'x\nlate line\n');
  assert.equal(lineOf(r, '2026-12-01-busy'), '2026-12-01-busy: left untouched: changed before the delete');
});

test('SD.m a session folder replaced by a link during the run is not followed', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  session(root, 'a', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  const second = session(root, 'b', { [MAIN]: 'y\n', [COPY]: 'y\n' });
  const outside = session(dir, 'outside', { [MAIN]: 'z\n', [COPY]: 'z\n' });
  const r = preloaded(dir, [
    'const real = fs.createReadStream;',
    'let done = false;',
    'fs.createReadStream = (p, o) => {',
    `  if (!done) { done = true; fs.renameSync(${JSON.stringify(second)}, ${JSON.stringify(path.join(dir, 'moved'))}); fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(second)}, 'junction'); }`,
    '  return real(p, o);',
    '};',
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(outside).sort(), [MAIN, COPY].sort());
  assert.equal(lineOf(r, 'b'), `b: left untouched: ${REPLACED}`);
  assert.ok(!r.stdout.includes(sha('z\n')), 'nothing outside the root is read');
});

test('SD.n an empty folder argument is a usage error, not the current folder', (t) => {
  const root = path.join(scratch(t), 'archived-sessions');
  const folder = session(root, '2026-12-01-equal', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  for (const empty of ['', '  ']) {
    const r = spawnSync(process.execPath, [script, 'dedupe', empty, '--apply'], { encoding: 'utf8', cwd: root });
    assert.equal(r.status, 2, r.stdout);
    assert.equal(stderrLines(r), 1, r.stderr);
    assert.match(r.stderr, /dedupe <archived-sessions folder>/);
    assert.equal(r.stdout, '');
    assert.ok(fs.existsSync(path.join(folder, COPY)));
  }
});

test('SD.o a session folder swapped for another folder between two delete tries is left alone', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const folder = session(root, '2026-12-01-swapped', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  const other = session(dir, 'other', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  const r = preloaded(dir, [
    'const real = fs.unlinkSync;',
    'let tries = 0;',
    'fs.unlinkSync = (p) => {',
    '  if (++tries === 1) {',
    `    fs.renameSync(${JSON.stringify(folder)}, ${JSON.stringify(path.join(dir, 'moved'))});`,
    `    fs.renameSync(${JSON.stringify(other)}, ${JSON.stringify(folder)});`,
    "    throw Object.assign(new Error('busy'), { code: 'EBUSY' });",
    '  }',
    '  return real(p);',
    '};',
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(folder).sort(), [MAIN, COPY].sort());
  assert.equal(lineOf(r, '2026-12-01-swapped'), `2026-12-01-swapped: left untouched: ${REPLACED}`);
});

test('SD.p a kept file that becomes a link to the copy while the pair is checked again costs nothing', needFileLink, (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const folder = session(root, '2026-12-01-relinked', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  const main = JSON.stringify(path.join(folder, MAIN));
  const r = preloaded(dir, [
    'const real = fs.createReadStream;',
    'let reads = 0;',
    'fs.createReadStream = (p, o) => {',
    `  if (path.basename(String(p)) === 'transcript.jsonl' && ++reads === 2) { fs.rmSync(${main}); fs.symlinkSync('transcript.jsonl', ${main}, 'file'); }`,
    '  return real(p, o);',
    '};',
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(folder, COPY), 'utf8'), 'x\n');
  assert.equal(lineOf(r, '2026-12-01-relinked'), `2026-12-01-relinked: left untouched: ${MAIN} is a link or not a file`);
});

test('SD.q a file link between the two names is never followed: the only real file survives', needFileLink, (t) => {
  const root = path.join(scratch(t), 'archived-sessions');
  const cases = { 'main-is-link': [MAIN, COPY], 'copy-is-link': [COPY, MAIN] };
  for (const [label, [link, only]] of Object.entries(cases)) {
    const folder = session(root, label, { [only]: 'x\n' });
    fs.symlinkSync(only, path.join(folder, link), 'file');
  }
  const r = run('dedupe', root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  for (const [label, [link, only]] of Object.entries(cases)) {
    assert.equal(fs.readFileSync(path.join(root, label, only), 'utf8'), 'x\n', label);
    assert.ok(fs.lstatSync(path.join(root, label, link)).isSymbolicLink(), label);
    assert.equal(lineOf(r, label), `${label}: left untouched: ${link} is a link or not a file`);
  }
});

test('SD.r a delete that is locked once is tried again and succeeds', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const folder = session(root, '2026-12-01-busy', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  const r = preloaded(dir, [
    'const real = fs.unlinkSync;',
    'let tries = 0;',
    "fs.unlinkSync = (p) => { if (++tries === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(p); };",
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(folder), [MAIN]);
  assert.equal(lineOf(r, '2026-12-01-busy'), `2026-12-01-busy: equal, deleted ${COPY}`);
});

test('SD.s a pair that is one file under two names is reported as such and frees 0 bytes', (t) => {
  const root = path.join(scratch(t), 'archived-sessions');
  const folder = session(root, '2026-12-01-hard', { [MAIN]: 'same\n' });
  fs.linkSync(path.join(folder, MAIN), path.join(folder, COPY));
  const listed = run('dedupe', root);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(lineOf(listed, '2026-12-01-hard'), '2026-12-01-hard: equal, one file under two names');
  assert.match(listed.stdout, /1 session folders, 1 with an equal pair, 0 bytes would be freed/);
  const r = run('dedupe', root, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lineOf(r, '2026-12-01-hard'), `2026-12-01-hard: equal, one file under two names, deleted ${COPY}`);
  assert.match(r.stdout, /1 session folders, 1 deleted, 0 bytes freed/);
  assert.deepEqual(fs.readdirSync(folder), [MAIN]);
  assert.equal(fs.readFileSync(path.join(folder, MAIN), 'utf8'), 'same\n');
});

test('SD.t the archive step compares the two copies through streams', needZip, (t) => {
  const dir = scratch(t);
  const item = makeItem(dir);
  const log = path.join(dir, 'streams.log');
  const r = preloaded(dir, [
    'const real = fs.createReadStream;',
    'fs.createReadStream = (p, o) => { fs.appendFileSync(process.env.STREAM_LOG, `${path.basename(String(p))}\\n`); return real(p, o); };',
  ], base(makeZip(dir, { [MAIN]: 'x\n', [COPY]: 'x\n' }), item), { STREAM_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(path.join(item, DATED)), [MAIN]);
  const streamed = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n') : [];
  for (const name of [MAIN, COPY]) assert.ok(streamed.includes(name), `${name} is read as a stream`);
});

test('SD.u where the file system gives no file identity nothing is deleted', (t) => {
  const dir = scratch(t);
  const root = path.join(dir, 'archived-sessions');
  const folder = session(root, '2026-12-01-anonymous', { [MAIN]: 'x\n', [COPY]: 'x\n' });
  const r = preloaded(dir, [
    'const real = fs.lstatSync;',
    'fs.lstatSync = (p, o) => { const s = real(p, o); if (s) s.ino = o?.bigint ? 0n : 0; return s; };',
  ], ['dedupe', root, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(folder).sort(), [MAIN, COPY].sort());
  assert.equal(lineOf(r, '2026-12-01-anonymous'), '2026-12-01-anonymous: left untouched: no file identity, the folder cannot be checked');
});

// The second source: the transcript of a session of the running profile, with no export. Every run has a scratch profile and
// a staging root of its own.
const PROJECT = 'C--work-repo';
const SIDE = path.join(SID, 'subagents', 'agent-a1.jsonl');
const RESULT = path.join(SID, 'tool-results', 'toolu_1.txt');
const turn = (text) => `${JSON.stringify({ type: 'user', sessionId: SID, message: { role: 'user', content: text } })}\n`;
const sessionArgs = (item) => ['--session', SID, item, '--slug', 's1', '--title', 'T1 - Title', '--what', 'did work', '--outputs', 'out.md', '--date', '2026-12-14'];
const SESSION_ROW = `| 2026-12-14 | T1 - Title | ${SID} | did work | out.md; \`2026-12-14-s1/\` |`;

// files: { 'path under one project folder of the profile': string | Buffer }.
function projectFiles(config, files, project = PROJECT) {
  const folder = path.join(config, 'projects', project);
  fs.mkdirSync(folder, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, rel)), { recursive: true });
    fs.writeFileSync(path.join(folder, rel), body);
  }
  return folder;
}

// One scratch world: a profile, an item with an INDEX, and call(args, plan) that runs the tool on them.
function sessionWorld(t) {
  const dir = scratch(t);
  const L = locked(dir);
  const config = path.join(dir, 'profile');
  fs.mkdirSync(config);
  const item = freshItem(dir, 'work', true);
  const call = (args = sessionArgs(item), plan = []) => L.call(plan, args, { CLAUDE_CONFIG_DIR: config, HOME: dir, USERPROFILE: dir });
  return { dir, L, config, item, call, folder: path.join(item, DATED) };
}

// Nothing of this run stays: the item is as it was before, and no staging folder is left.
function nothingWritten(w, before, label) {
  assert.deepEqual(snapshot(w.item), before, label);
  assert.equal(fs.readFileSync(indexOf(w.item), 'utf8'), SEED_INDEX, label);
  assert.deepEqual(w.L.stagingLeft(), [], `${label}: staging folder left`);
}

function refusedWith(r, status, label) {
  assert.equal(r.status, status, `${label}: ${r.stderr}`);
  assert.equal(r.stdout, '', label);
  assert.equal(stderrLines(r), 1, `${label}: ${r.stderr}`);
}

test('from session: the transcript, its subagents and its tool results land in the dated folder, with the row and the counts; the source is unchanged', (t) => {
  const w = sessionWorld(t);
  const files = {
    [MAIN]: turn('hello') + turn('again'),
    [SIDE]: turn(`mail ${MAIL}`),
    [path.join(SID, 'subagents', 'agent-a1.meta.json')]: '{"agentType":"worker"}',
    [RESULT]: 'ok\n',
    [path.join(SID, 'tool-results', 'shot.png')]: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
  };
  projectFiles(w.config, files);
  projectFiles(w.config, { 'another-session.jsonl': turn('not this one') });
  projectFiles(w.config, { 'another-session.jsonl': turn('nor this one') }, 'C--work-other');
  const source = treeOf(w.config);
  const r = w.call();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim(), `skipped binary: ${path.join(SID, 'tool-results', 'shot.png')}\narchived ${w.folder}: 5 files, 1 redactions, 1 binary skipped, index row added`);
  const stored = treeOf(w.folder);
  assert.deepEqual(Object.keys(stored), Object.keys(files).sort());
  for (const [rel, body] of Object.entries(files)) {
    if (rel !== SIDE) assert.equal(stored[rel], Buffer.from(body).toString('base64'), rel);
  }
  assert.equal(fs.readFileSync(path.join(w.folder, SIDE), 'utf8'), turn('mail [REDACTED-EMAIL]'));
  assert.equal(fs.readFileSync(indexOf(w.item), 'utf8'), `${SEED_INDEX}${SESSION_ROW}\r\n`);
  assert.deepEqual(treeOf(w.config), source, 'the source changed');
  assert.deepEqual(w.L.stagingLeft(), []);
});

test('from session: a secret in the transcript, in a subagent file, in the title and in --what is redacted and is nowhere in the item', (t) => {
  const w = sessionWorld(t);
  projectFiles(w.config, { [MAIN]: turn(`key ${ANT}`), [SIDE]: turn(`token ${GHP}`) });
  const source = treeOf(w.config);
  const r = w.call(['--session', SID, w.item, '--slug', 's1', '--title', `T1 ${MAIL}`, '--what', `used ${ANT}`, '--outputs', 'out.md', '--date', '2026-12-14']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `archived ${w.folder}: 2 files, 4 redactions, 0 binary skipped, index row added`);
  for (const secret of [ANT, GHP, MAIL]) assert.deepEqual(holds(w.item, secret), [], secret);
  assert.ok(fs.readFileSync(indexOf(w.item), 'utf8').includes(`| T1 [REDACTED-EMAIL] | ${SID} | used ${'s' + 'k-ant-[REDACTED]'} |`));
  assert.deepEqual(treeOf(w.config), source, 'the source changed');

  // A read-only file, whose copy is read-only too, is redacted like any other.
  const locked = sessionWorld(t);
  const kept = path.join(projectFiles(locked.config, { [MAIN]: turn('x'), [RESULT]: `token ${GHP}\n` }), RESULT);
  fs.chmodSync(kept, 0o444);
  const read = locked.call();
  assert.equal(read.status, 0, read.stderr);
  assert.deepEqual(holds(locked.item, GHP), []);

  // A secret in the name of a file or folder is redacted as in the text that names it, so the path still leads to the file.
  const named = sessionWorld(t);
  const renamed = 'gh' + 'p_[REDACTED].txt';
  const session = projectFiles(named.config, {
    [MAIN]: turn(`saved to C:\\p\\${SID}\\tool-results\\${GHP}.txt`),
    [path.join(SID, 'tool-results', `${GHP}.txt`)]: 'ok\n',
    [path.join(SID, 'tool-results', MAIL, 'a.txt')]: 'ok\n',
  });
  // A folder that holds no file is renamed as well.
  fs.mkdirSync(path.join(session, SID, `empty ${MAIL}`));
  const before = treeOf(named.config);
  const r2 = named.call();
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /: 3 files, 4 redactions, /);
  const names = fs.readdirSync(named.folder, { recursive: true }).join('\n');
  for (const secret of [GHP, MAIL]) assert.ok(!names.includes(secret) && !r2.stdout.includes(secret), names);
  assert.ok(fs.existsSync(path.join(named.folder, SID, 'tool-results', renamed)), names);
  assert.ok(fs.readFileSync(path.join(named.folder, MAIN), 'utf8').includes(`tool-results\\\\${renamed}`));
  assert.deepEqual(treeOf(named.config), before, 'the source changed');
  // The zip of an export gets it too.
  if (writeZip) {
    const item = freshItem(named.dir, 'zipped');
    const zip = makeZip(named.dir, { [`notes/${GHP}.txt`]: 'ok\n', [`${MAIL}/a.txt`]: 'ok\n' });
    const zipped = named.L.call([], base(zip, item));
    assert.equal(zipped.status, 0, zipped.stderr);
    assert.match(zipped.stdout, /: 2 files, 2 redactions, /);
    const found = fs.readdirSync(path.join(item, DATED), { recursive: true }).sort();
    assert.deepEqual(found, ['[REDACTED-EMAIL]', path.join('[REDACTED-EMAIL]', 'a.txt'), 'notes', path.join('notes', renamed)]);
  }
});

test('from session: no transcript, two transcripts and no projects folder exit 2 with the count in the line, and the item is unchanged', (t) => {
  for (const [label, count, build] of [
    ['no transcript', 0, (config) => projectFiles(config, { 'another-session.jsonl': turn('x'), [path.join('nested', MAIN)]: turn('x') })],
    ['two transcripts', 2, (config) => { projectFiles(config, { [MAIN]: turn('x') }); projectFiles(config, { [MAIN]: turn('y') }, 'C--work-other'); }],
    ['no projects folder', 0, () => {}],
    ['a folder of that name', 0, (config) => projectFiles(config, { [path.join(MAIN, 'inside')]: turn('x') })],
  ]) {
    const w = sessionWorld(t);
    build(w.config);
    const before = snapshot(w.item);
    const r = w.call();
    refusedWith(r, 2, label);
    assert.ok(r.stderr.startsWith(`session-archive: found ${count} transcripts ${MAIN} in the folders of ${path.join(w.config, 'projects')}, expected 1 (usage: `), `${label}: ${r.stderr}`);
    nothingWritten(w, before, label);
  }
});

test('from session: --id, two positionals, an id with a slash or dots and a repeated --session exit 2 and leave the item unchanged', (t) => {
  const w = sessionWorld(t);
  projectFiles(w.config, { [MAIN]: turn('x') });
  const before = snapshot(w.item);
  const usage = ' (usage: node session-archive.mjs --session <session id> <item-dir> --slug <slug> --title <title> --what <text> --outputs <text> [--date YYYY-MM-DD])';
  const rest = sessionArgs(w.item).slice(3);
  for (const [args, message] of [
    [[...sessionArgs(w.item), '--id', SID], '--id is not taken with --session'],
    [[...sessionArgs(w.item), 'export.zip'], 'expected <item-dir>'],
    [['--session', SID, ...rest], 'expected <item-dir>'],
    [['--session', `../${SID}`, w.item, ...rest], '--session must match ^[A-Za-z0-9_-]+$'],
    [['--session', `a\\${SID}`, w.item, ...rest], '--session must match ^[A-Za-z0-9_-]+$'],
    [['--session', '..', w.item, ...rest], '--session must match ^[A-Za-z0-9_-]+$'],
    [[...sessionArgs(w.item), '--session', SID], '--session is repeated'],
  ]) {
    const r = w.call(args);
    refusedWith(r, 2, message);
    assert.equal(r.stderr.trimEnd(), `session-archive: ${message}${usage}`);
    nothingWritten(w, before, message);
  }

  // The source is only read: an item inside the projects of the profile is refused before anything is made, by its real path.
  for (const [label, at, linked] of [
    ['the session folder', [PROJECT, SID]],
    ['a folder inside it', [PROJECT, SID, 'nested']],
    ['a project folder', [PROJECT]],
    ['projects itself', []],
    ['a link into the session folder', [PROJECT, SID], true],
  ]) {
    const inside = sessionWorld(t);
    projectFiles(inside.config, { [MAIN]: turn('x'), [RESULT]: 'ok\n' });
    let item = path.join(inside.config, 'projects', ...at);
    fs.mkdirSync(item, { recursive: true });
    if (linked) {
      fs.symlinkSync(item, path.join(inside.dir, 'linked-item'), 'junction');
      item = path.join(inside.dir, 'linked-item');
    }
    const source = snapshot(inside.config);
    const r = inside.call(sessionArgs(item));
    refusedWith(r, 2, label);
    assert.ok(r.stderr.includes('is inside the projects folder of the profile'), `${label}: ${r.stderr}`);
    assert.deepEqual(snapshot(inside.config), source, label);
  }

  // The guards of a zip hold for this source too: an item that is no folder, a temp folder inside it, a dated folder that is there.
  const notAFolder = path.join(w.dir, 'file.txt');
  fs.writeFileSync(notAFolder, 'x');
  const noFolder = w.call(sessionArgs(notAFolder));
  refusedWith(noFolder, 2, 'no folder');
  assert.ok(noFolder.stderr.includes(`${notAFolder} is not a folder`), noFolder.stderr);
  const temp = path.join(w.item, 'work');
  fs.mkdirSync(temp);
  const held = snapshot(w.item);
  const inner = w.L.call([], sessionArgs(w.item), { CLAUDE_CONFIG_DIR: w.config, HOME: w.dir, USERPROFILE: w.dir, TEMP: temp, TMP: temp, TMPDIR: temp });
  refusedWith(inner, 2, 'temp inside the item');
  assert.ok(inner.stderr.includes('is the item folder or inside it'), inner.stderr);
  assert.deepEqual(snapshot(w.item), held);
  fs.mkdirSync(w.folder);
  fs.writeFileSync(path.join(w.folder, 'keep.txt'), 'old\n');
  const taken = snapshot(w.item);
  const again = w.call();
  refusedWith(again, 2, 'a dated folder that is there');
  assert.ok(again.stderr.includes(`${w.folder} already exists`), again.stderr);
  assert.deepEqual(snapshot(w.item), taken);
});

test('from session: a secret the second scan still finds exits 1, keeps and names the staging folder and leaves nothing in the item', (t) => {
  const w = sessionWorld(t);
  projectFiles(w.config, { [MAIN]: turn(`key ${ANT}`) });
  const before = snapshot(w.item);
  const r = w.call(sessionArgs(w.item), [{ fn: 'writeFileSync', match: MAIN, action: 'noop' }]);
  refusedWith(r, 1, 'second scan');
  const left = w.L.stagingLeft();
  assert.equal(left.length, 1, 'the staging folder is kept');
  assert.ok(r.stderr.includes(`staging folder kept: ${path.join(w.L.tmp, left[0], MAIN)}`), r.stderr);
  assert.deepEqual(snapshot(w.item), before);
  assert.equal(fs.readFileSync(indexOf(w.item), 'utf8'), SEED_INDEX);
  assert.deepEqual(holds(w.item, ANT), []);

  // The second scan reads names too, and the line it prints does not hold the secret of one.
  const planted = path.join(w.dir, 'planted');
  fs.mkdirSync(path.join(planted, MAIL), { recursive: true });
  fs.writeFileSync(path.join(planted, MAIL, 'a.txt'), 'ok\n');
  assert.deepEqual(verifyClean(planted), [path.join(planted, MAIL, 'a.txt')]);
  const named = sessionWorld(t);
  projectFiles(named.config, { [MAIN]: turn('x'), [path.join(SID, `a ${GHP}`, 'a.txt')]: 'ok\n' });
  const unmoved = snapshot(named.item);
  const kept = named.call(sessionArgs(named.item), [{ fn: 'renameSync', match: named.L.staged, action: 'noop' }]);
  refusedWith(kept, 1, 'a name the second scan finds');
  assert.ok(kept.stderr.includes('staging folder kept: '), kept.stderr);
  assert.ok(!kept.stderr.includes(GHP), kept.stderr);
  assert.equal(named.L.stagingLeft().length, 1);
  assert.deepEqual(snapshot(named.item), unmoved);
  assert.equal(fs.readFileSync(indexOf(named.item), 'utf8'), SEED_INDEX);

  // Two names that become one are not put into one file.
  const same = sessionWorld(t);
  projectFiles(same.config, { [MAIN]: turn('x'), [path.join(SID, `a ${GHP}`)]: '1', [path.join(SID, `a ${GHP}9`)]: '2' });
  const was = snapshot(same.item);
  const both = same.call();
  refusedWith(both, 1, 'two names');
  assert.ok(both.stderr.includes('have the same name after redaction') && !both.stderr.includes(GHP), both.stderr);
  nothingWritten(same, was, 'two names');
});

test('from session: a link in the session exits 1 and writes nothing; a linked project folder is not followed', (t) => {
  const outside = (w) => {
    const folder = path.join(w.dir, 'outside');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'private.txt'), 'not part of the session\n');
    return folder;
  };
  for (const [label, link] of [
    ['a link inside the session folder', path.join(SID, 'tool-results', 'linked')],
    ['the session folder is a link', SID],
    ['the transcript is a link', MAIN],
  ]) {
    const w = sessionWorld(t);
    const target = outside(w);
    const folder = projectFiles(w.config, link === MAIN ? {} : { [MAIN]: turn('x') });
    fs.mkdirSync(path.dirname(path.join(folder, link)), { recursive: true });
    fs.symlinkSync(target, path.join(folder, link), 'junction');
    const before = snapshot(w.item);
    const r = w.call();
    refusedWith(r, 1, label);
    // Windows copies a junction as a symbolic link, which needs a right of its own: with none the copy itself is refused.
    assert.ok(r.stderr.includes(`extracted link or path outside the folder: ${link}`) || (process.platform === 'win32' && /EPERM.*symlink/.test(r.stderr)), `${label}: ${r.stderr}`);
    nothingWritten(w, before, label);
    assert.deepEqual(fs.readdirSync(target), ['private.txt'], `${label}: the target of the link changed`);
  }

  const w = sessionWorld(t);
  const target = outside(w);
  fs.writeFileSync(path.join(target, MAIN), turn('through a link'));
  fs.mkdirSync(path.join(w.config, 'projects'));
  fs.symlinkSync(target, path.join(w.config, 'projects', 'C--linked'), 'junction');
  const alone = w.call();
  refusedWith(alone, 2, 'a linked project folder alone');
  assert.match(alone.stderr, /found 0 transcripts/);
  projectFiles(w.config, { [MAIN]: turn('the real one') });
  const r = w.call();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(w.folder, MAIN), 'utf8'), turn('the real one'));
});

test('from session: a copy into staging that fails and a projects folder that cannot be read exit 1, with no dated folder and no staging folder', (t) => {
  const w = sessionWorld(t);
  const folder = projectFiles(w.config, { [MAIN]: turn('x'), [RESULT]: 'ok\n' });
  const before = snapshot(w.item);
  const projects = path.dirname(folder);
  for (const [label, rule] of [
    ['the copy of the transcript', { fn: 'cpSync', endsWith: MAIN, match: projects, code: 'ENOSPC' }],
    ['the copy of the session folder', { fn: 'cpSync', endsWith: SID, match: projects, code: 'ENOSPC' }],
    ['the look at the session folder', { fn: 'lstatSync', endsWith: SID, match: projects, code: 'EACCES' }],
    ['the look for the transcript', { fn: 'lstatSync', endsWith: MAIN, match: projects, code: 'EACCES' }],
    ['the listing of projects', { fn: 'readdirSync', endsWith: 'projects', match: projects, code: 'EACCES' }],
  ]) {
    const r = w.call(sessionArgs(w.item), [rule]);
    refusedWith(r, 1, label);
    assert.ok(w.L.fired().length, `${label}: nothing was made to fail`);
    assert.ok(r.stderr.includes(rule.code), `${label}: ${r.stderr}`);
    nothingWritten(w, before, label);
  }
  // A projects that is no folder at all is not read as no projects.
  fs.rmSync(projects, { recursive: true });
  fs.writeFileSync(projects, '');
  const r = w.call();
  refusedWith(r, 1, 'projects is a file');
  nothingWritten(w, before, 'projects is a file');

  // The later steps: each one that fails is exit 1 too, and nothing stays.
  const source = { [MAIN]: turn(`key ${ANT}`), [path.join(SID, 'tool-results', `${GHP}.txt`)]: 'ok\n' };
  const later = sessionWorld(t);
  projectFiles(later.config, source);
  const held = snapshot(later.item);
  const { staged } = later.L;
  for (const [label, rule] of [
    ['the listing of the names', { fn: 'readdirSync', match: staged, endsWith: 'tool-results', code: 'ENOSPC', skip: 1 }],
    ['the rename of a name', { fn: 'renameSync', match: staged, code: 'ENOSPC' }],
    ['the look at the mode of a file', { fn: 'statSync', match: staged, endsWith: MAIN, code: 'ENOSPC' }],
    ['the change of the mode', { fn: 'chmodSync', match: staged, code: 'ENOSPC' }],
    ['the copy of the transcript into the item', { fn: 'cpSync', match: staged, endsWith: MAIN, code: 'ENOSPC' }],
    ['the rename of the transcript to its name', { fn: 'renameSync', match: DATED, endsWith: `${MAIN}.part`, code: 'ENOSPC' }],
  ]) {
    const failed = later.call(sessionArgs(later.item), [rule]);
    refusedWith(failed, 1, label);
    assert.ok(later.L.fired().length, `${label}: nothing was made to fail`);
    assert.ok(failed.stderr.includes('ENOSPC'), `${label}: ${failed.stderr}`);
    nothingWritten(later, held, label);
  }
  const unresolved = preloaded(later.dir, [
    'const native = fs.realpathSync.native;',
    "fs.realpathSync.native = (p, ...rest) => { if (String(p).endsWith('projects')) throw Object.assign(new Error('EACCES: held'), { code: 'EACCES' }); return native(p, ...rest); };",
  ], sessionArgs(later.item), { CLAUDE_CONFIG_DIR: later.config, HOME: later.dir, USERPROFILE: later.dir, TEMP: later.L.tmp, TMP: later.L.tmp, TMPDIR: later.L.tmp });
  refusedWith(unresolved, 1, 'the real path of projects');
  nothingWritten(later, held, 'the real path of projects');

  // A file held for a moment, or a step that took effect and still said so, is tried again and the run ends well.
  const moment = later.call(sessionArgs(later.item), [
    { fn: 'cpSync', match: path.join('projects', PROJECT), endsWith: MAIN, code: 'EBUSY', times: 1 },
    { fn: 'cpSync', match: path.join('projects', PROJECT), endsWith: SID, code: 'EBUSY', times: 1, when: 'after' },
    { fn: 'renameSync', match: staged, code: 'EBUSY', times: 1, when: 'after' },
    { fn: 'cpSync', match: staged, endsWith: MAIN, code: 'EBUSY', times: 1, when: 'after' },
    { fn: 'renameSync', match: DATED, endsWith: `${MAIN}.part`, code: 'EBUSY', times: 1, when: 'after' },
  ]);
  assert.equal(moment.status, 0, moment.stderr);
  assert.deepEqual(later.L.fired().sort((a, b) => a - b), [0, 1, 2, 3, 4]);
  assert.deepEqual(filesUnder(later.folder).sort(), [MAIN, path.join(SID, 'tool-results', 'gh' + 'p_[REDACTED].txt')].sort());

  // A run killed while it copies into the item leaves no file with the name of the transcript, which would count as archived.
  for (const [label, rule] of [
    ['once the rest is copied', (k) => ({ fn: 'cpSync', match: k.L.staged, action: 'exit', when: 'after' })],
    ['before the transcript has its name', () => ({ fn: 'renameSync', match: DATED, endsWith: `${MAIN}.part`, action: 'exit' })],
  ]) {
    const killed = sessionWorld(t);
    projectFiles(killed.config, { [MAIN]: turn('x'), [RESULT]: 'ok\n' });
    assert.equal(killed.call(sessionArgs(killed.item), [rule(killed)]).status, 9, label);
    assert.ok(fs.existsSync(path.join(killed.folder, RESULT)), label);
    assert.ok(!fs.existsSync(path.join(killed.folder, MAIN)), label);
  }
});

test('from session: a session with no folder of its own and a last line that is cut are archived as they are', (t) => {
  const w = sessionWorld(t);
  const body = `${turn('first')}{"type":"assistant","message":{"content":"cut in the mid`;
  projectFiles(w.config, { [MAIN]: body });
  const r = w.call();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `archived ${w.folder}: 1 files, 0 redactions, 0 binary skipped, index row added`);
  assert.deepEqual(fs.readdirSync(w.folder), [MAIN]);
  assert.equal(fs.readFileSync(path.join(w.folder, MAIN), 'utf8'), body);
  assert.equal(fs.readFileSync(indexOf(w.item), 'utf8'), `${SEED_INDEX}${SESSION_ROW}\r\n`);

  // With no CLAUDE_CONFIG_DIR the profile is .claude of the home.
  const home = sessionWorld(t);
  projectFiles(path.join(home.dir, '.claude'), { [MAIN]: body });
  const found = home.L.call([], sessionArgs(home.item), { CLAUDE_CONFIG_DIR: '', HOME: home.dir, USERPROFILE: home.dir });
  assert.equal(found.status, 0, found.stderr);
  assert.equal(fs.readFileSync(path.join(home.folder, MAIN), 'utf8'), body);
});
