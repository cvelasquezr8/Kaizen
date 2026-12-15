import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
