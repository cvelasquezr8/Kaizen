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

// Lock injection through a preload that patches fs.<fn> on the node:fs default export (the same seam as SA.l).
// LOCK_PLAN is a JSON list of rules: fn ('a|b'), match (substring of the first path argument), code (error code),
// times (default: every call), when ('after': throw once the real call took effect), nonEmpty (only when the folder
// holds entries), endsWith (the path must end with it), retake (after the real call, create the folder again with a marker
// file in it, as another run taking a lock would; a string is a regex removed from the path first), action ('noop' skips the real call, 'remove' deletes the path first, 'partial' writes half of the data and throws, 'spawn' first runs
// a second CLI run with LOCK_SPAWN_ARGS and records its result in LOCK_SPAWN_OUT).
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
      left[i]--;
      if (process.env.LOCK_LOG) realAppend(process.env.LOCK_LOG, i + '\\n');
      const err = Object.assign(new Error(r.code + ' injected'), { code: r.code });
      if (r.action === 'noop') return undefined;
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
