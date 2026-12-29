// The restore drill, on made-up stores and a fake engram binary. Every run gets a scratch home, store, backup folder and temp
// folder, so nothing of the real machine is read or written. The backups are made by the daily backup job.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { provenBackups } from './backup-job.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRILL = path.join(HERE, 'restore-drill.mjs');
const JOB = path.join(HERE, 'backup-job.mjs');
const TOOL = path.join(HERE, '..', 'engram-backup', 'engram-backup.mjs');
const WINDOWS = process.platform === 'win32';
const PREFIX = 'kaizen-restore-drill-';
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-drill-test-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10 }));

const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const link = (target, at) => fs.symlinkSync(target, at, WINDOWS ? 'junction' : 'dir');
const preload = (code) => ['--import', `data:text/javascript,${encodeURIComponent(code)}`];
// Changes one fs function inside the drill process only.
const patchFs = (code) => preload(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';\n${code}\nsyncBuiltinESMExports();`);
// Makes one fs call fail for the paths that hold `part`, after letting `allowed` such calls through.
const breakFs = (call, part, allowed = 0) => patchFs(`const real = fs.${call}; let left = ${allowed};
fs.${call} = (p, ...rest) => { if (String(p).includes(${JSON.stringify(part)}) && left-- <= 0) throw Object.assign(new Error('refused'), { code: 'EPERM' }); return real(p, ...rest); };`);
// Answers the child call that has `argument` with `result` instead of running it.
const breakSpawn = (argument, result) => preload(`import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (bin, args, options) => (args.includes(${JSON.stringify(argument)}) ? ${JSON.stringify(result)} : real(bin, args, options));
syncBuiltinESMExports();`);

// Stands in for `engram projects list` and `engram timeline <id>`, with the line engram 3.7.2 prints for the memory asked for.
const ENGRAM = put(path.join(ROOT, 'fake-engram.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const args = process.argv.slice(2);
const dir = process.env.ENGRAM_DATA_DIR;
const own = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^ENGRAM_/i.test(key)));
if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ args, env: own }) + '\\n');
if (args[0] === process.env.FAKE_ENGRAM_FAIL) { console.error('PRIVATE-engram-words'); process.exit(3); }
if (args[0] !== 'timeline') process.exit(0);
if (process.env.FAKE_SHOW !== undefined) { process.stdout.write(process.env.FAKE_SHOW); process.exit(0); }
const db = new DatabaseSync(path.join(dir, 'engram.db'), { readOnly: true });
const memory = db.prepare('SELECT id, title, content FROM observations WHERE id = ?').get(Number(args[1]));
db.close();
console.log('Session: made-up\\n' + 'x'.repeat(Number(process.env.FAKE_PAD ?? 0)) + '\\n>>> #' + memory.id + ' [decision] ' + memory.title + ' <<<\\n    ' + memory.content);
`);

const SCHEMA = `CREATE TABLE sessions (id TEXT PRIMARY KEY, project TEXT);
  CREATE TABLE observations (id INTEGER PRIMARY KEY, session_id TEXT, title TEXT, content TEXT, project TEXT, deleted_at TEXT);
  INSERT INTO sessions VALUES ('s1', 'alpha'), ('s2', 'beta');
  INSERT INTO observations VALUES (1, 's1', 'PRIVATE-title-1', 'PRIVATE-content-1', 'alpha', NULL),
    (2, 's1', 'PRIVATE-title-2', 'PRIVATE-content-2', 'alpha', NULL), (3, 's2', 'PRIVATE-title-3', 'PRIVATE-content-3', 'beta', NULL),
    (4, 's2', 'PRIVATE-title-4', 'PRIVATE-content-4', 'beta', '2026-01-01 00:00:00');`;

// Every file under a folder with its bytes, links named and not followed.
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .map((e) => [path.join(e.parentPath, e.name), e.isFile() ? fs.readFileSync(path.join(e.parentPath, e.name), 'base64') : e.isDirectory() ? 'folder' : 'link']));

let worlds = 0;
function world(schema = SCHEMA) {
  const root = path.join(ROOT, `w${++worlds}`);
  const w = {
    root, home: path.join(root, 'home'), store: path.join(root, 'store'), dir: path.join(root, 'backups'), tmp: path.join(root, 'tmp'),
    calls: path.join(root, 'calls.jsonl'),
  };
  for (const folder of [w.home, w.store, w.tmp]) fs.mkdirSync(folder, { recursive: true });
  w.sql = (statement, ...values) => {
    const db = new DatabaseSync(path.join(w.store, 'engram.db'));
    try {
      if (values.length) db.prepare(statement).run(...values); else db.exec(statement);
    } finally {
      db.close();
    }
  };
  w.sql(schema);
  w.env = (over = {}) => {
    const base = { ...process.env };
    for (const key of Object.keys(base)) if (/^(ENGRAM_|KAIZEN_|FAKE_)/i.test(key)) delete base[key];
    // Windows names it Path: two spellings of one variable must not reach the child.
    if ('PATH' in over) for (const key of Object.keys(base)) if (/^path$/i.test(key)) delete base[key];
    return {
      ...base, HOME: w.home, USERPROFILE: w.home, TEMP: w.tmp, TMP: w.tmp, TMPDIR: w.tmp, ENGRAM_DATA_DIR: w.store,
      KAIZEN_ENGRAM_BACKUP_DIR: w.dir, KAIZEN_ENGRAM_BIN: ENGRAM, KAIZEN_GUARD_HOME: path.join(root, 'guard'), ...over,
    };
  };
  const node = (args, env, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, ...args], { encoding: 'utf8', timeout: 60000, cwd: root, env: w.env(env) });
  // A proven backup of the store as it is now, and its file.
  w.backUp = () => {
    const r = node([JOB, '--home', w.home]);
    const said = JSON.parse(r.stdout.slice('RESULT '.length));
    assert.equal(said.status, 'ok', said.summary);
    return said.artifact;
  };
  // A backup made by hand: no mark.
  w.backUpByHand = () => {
    const r = node([TOOL, 'backup', '--out', w.dir]);
    assert.equal(r.status, 0, r.stderr);
    return /^backup: (.+?)\r?$/m.exec(r.stdout)[1];
  };
  w.run = (args, env = {}, nodeArgs = []) => node([DRILL, ...args], { FAKE_CALLS: w.calls, ...env }, nodeArgs);
  w.drill = (env, nodeArgs, extra = []) => w.run(['--backup-dir', w.dir, ...extra], env, nodeArgs);
  w.asked = () => (fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  w.drillFolders = () => fs.readdirSync(w.tmp).filter((name) => name.startsWith(PREFIX));
  return w;
}

// What a passing run says, and nothing else.
function passed(r, file, observations, sessions, newest) {
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, `DRILL OK ${path.basename(file)}: ${observations} observations, ${sessions} sessions, newest #${newest}\n`);
  assert.equal(r.status, 0);
}

// Every other ending: one line on stderr, nothing on stdout, exit 1, and no drill folder left in the temp folder.
function failed(w, r, why) {
  assert.equal(r.stdout, '');
  if (why instanceof RegExp) assert.match(r.stderr, why);
  else assert.equal(r.stderr, `drill failed: ${why}\n`);
  assert.equal(r.stderr.trimEnd().split('\n').length, 1, r.stderr);
  assert.equal(r.status, 1);
  assert.deepEqual(w.drillFolders(), []);
}

// ---- a drill that passes ----

test('the newest proven backup is restored into a folder of its own, read back by Engram and removed; nothing else changes', () => {
  const w = world();
  const file = w.backUp();
  const before = [w.store, w.dir, w.home].map(snapshot);
  const r = w.drill({ ENGRAM_URL: 'http://127.0.0.1:9', ENGRAM_CLOUD_TOKEN: 'made-up' });
  passed(r, file, 4, 2, 3);
  assert.deepEqual([w.store, w.dir, w.home].map(snapshot), before);
  assert.deepEqual(w.drillFolders(), []);
  assert.deepEqual(fs.readdirSync(w.tmp), []);
  const [list, timeline] = w.asked().slice(-2);
  assert.deepEqual(list.args, ['projects', 'list']);
  assert.deepEqual(timeline.args, ['timeline', '3', '--before', '1', '--after', '1', '--all']);
  const folder = timeline.env.ENGRAM_DATA_DIR;
  assert.equal(path.dirname(folder), w.tmp);
  assert.ok(path.basename(folder).startsWith(PREFIX), folder);
  assert.deepEqual(timeline.env, { ENGRAM_DATA_DIR: folder, ENGRAM_NO_UPDATE_CHECK: '1' });
});

test('of several backups the newest proven one is drilled, not a later one without a proof', () => {
  const w = world();
  w.backUp();
  w.sql("INSERT INTO observations VALUES (7, 's1', 'PRIVATE-title-7', 'x', 'alpha', NULL)");
  const second = w.backUp();
  w.sql("INSERT INTO observations VALUES (9, 's1', 'PRIVATE-title-9', 'x', 'alpha', NULL)");
  w.backUpByHand();
  assert.equal(provenBackups(w.dir).length, 2);
  passed(w.drill(), second, 5, 2, 7);
});

test('a backup folder and a target given by a short name are read from the current folder', () => {
  const w = world();
  const file = w.backUp();
  passed(w.run(['--backup-dir', 'backups', '--target', path.join('tmp', 'mine')]), file, 4, 2, 3);
  assert.ok(fs.existsSync(path.join(w.tmp, 'mine', 'engram.db')));
});

test('a target the caller names, absent or empty, is used and left in place', () => {
  for (const made of [false, true]) {
    const w = world();
    const file = w.backUp();
    const target = path.join(w.tmp, 'mine');
    if (made) fs.mkdirSync(target);
    passed(w.drill({}, [], ['--target', target]), file, 4, 2, 3);
    assert.ok(fs.existsSync(path.join(target, 'engram.db')));
    assert.equal(w.asked().at(-1).env.ENGRAM_DATA_DIR, target);
    assert.deepEqual(w.drillFolders(), []);
  }
});

test('the title is compared with white space folded, also one that spans lines', () => {
  const w = world();
  w.sql('UPDATE observations SET title = ? WHERE id = 3', 'PRIVATE two\nlines   and\tgaps');
  const file = w.backUp();
  passed(w.drill(), file, 4, 2, 3);
  passed(w.drill({ FAKE_SHOW: '>>> #3 [bugfix] PRIVATE two lines and gaps <<<\r\n' }), file, 4, 2, 3);
});

test('a long title that is cut and marked passes; a short cut, an unmarked one and another text do not', () => {
  const w = world();
  const title = `PRIVATE ${'abcdefghij '.repeat(30)}`;
  w.sql('UPDATE observations SET title = ? WHERE id = 3', title);
  const file = w.backUp();
  const shown = (text) => w.drill({ FAKE_SHOW: `>>> #3 [decision] ${text} <<<\n` });
  passed(shown(`${title.slice(0, 100)}...`), file, 4, 2, 3);
  passed(shown(`${title.slice(0, 41)}…`), file, 4, 2, 3);
  for (const text of [`${title.slice(0, 30)}...`, title.slice(0, 100), `PRIVATE ${'z'.repeat(80)}...`, '...', '']) {
    failed(w, shown(text), 'engram did not show memory #3 with its title');
  }
});

test('a read-back that prints more than a megabyte, long memories around the newest, is still read', () => {
  const w = world();
  const file = w.backUp();
  passed(w.drill({ FAKE_PAD: String(2 << 20) }), file, 4, 2, 3);
});

// ---- the newest memory is not there ----

test('a memory Engram does not show, by that id and with that title, fails the drill', () => {
  const w = world();
  w.backUp();
  for (const shown of [
    '',
    '>>> #2 [decision] PRIVATE-title-3 <<<\n',
    '>>> #33 [decision] PRIVATE-title-3 <<<\n',
    '>>> #3 [decision] PRIVATE-other <<<\n',
    '  #3 [decision] PRIVATE-title-3 \u2014 PRIVATE-content-3\n',
    '    quoted: >>> #3 [decision] PRIVATE-title-3 <<<\n',
  ]) failed(w, w.drill({ FAKE_SHOW: shown }), 'engram did not show memory #3 with its title');
});

test('an Engram that cannot read the memory fails the drill, and what it said is not printed', () => {
  const w = world();
  w.backUp();
  failed(w, w.drill({ FAKE_ENGRAM_FAIL: 'timeline' }), 'engram could not read memory #3 from the restored folder (exit 3)');
  failed(w, w.drill({}, breakSpawn('timeline', { status: null, error: { code: 'ETIMEDOUT' } })),
    'engram could not read memory #3 from the restored folder (ETIMEDOUT)');
});

test('with no engram to be found for the read-back the drill fails', () => {
  const w = world();
  w.backUp();
  // The restore proof is answered for, so only the read-back looks for the binary.
  const r = w.drill({ KAIZEN_ENGRAM_BIN: undefined, PATH: path.join(w.root, 'no-such-folder') }, preload(`
import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (bin, args, options) => (args.includes('verify') ? { status: 0, stdout: 'VERIFY OK\\n', stderr: '' } : real(bin, args, options));
syncBuiltinESMExports();`));
  failed(w, r, 'engram could not read memory #3 from the restored folder (ENOENT)');
});

test('an engram of the current folder is not run', () => {
  const w = world();
  w.backUp();
  put(path.join(w.root, WINDOWS ? 'engram.exe' : 'engram'), 'planted');
  const r = w.drill({ KAIZEN_ENGRAM_BIN: undefined, PATH: w.root }, preload(`
import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (bin, args, options) => (args.includes('verify') ? { status: 0, stdout: 'VERIFY OK\\n', stderr: '' } : real(bin, args, options));
syncBuiltinESMExports();`));
  failed(w, r, 'engram could not read memory #3 from the restored folder (ENOENT)');
});

test('an entry of PATH that cannot be examined is skipped, and Engram is found after it', () => {
  const w = world();
  const file = w.backUp();
  const entries = [path.join(w.root, 'unreachable'), path.dirname(ENGRAM)].join(path.delimiter);
  passed(w.drill({ KAIZEN_ENGRAM_BIN: path.basename(ENGRAM), PATH: entries }, breakFs('statSync', 'unreachable')), file, 4, 2, 3);
});

test('a title whose inner line ends like the marker is compared whole, and a part of it does not pass', () => {
  for (const eol of ['\n', '\r\n']) {
    const w = world();
    w.sql('UPDATE observations SET title = ? WHERE id = 3', `PRIVATE first <<<${eol}PRIVATE second`);
    const file = w.backUp();
    passed(w.drill(), file, 4, 2, 3);
    failed(w, w.drill({ FAKE_SHOW: '>>> #3 [decision] PRIVATE first <<<\n    PRIVATE content\n' }), 'engram did not show memory #3 with its title');
  }
});

test('a backup with no live memory has nothing to read back', () => {
  const w = world();
  w.sql("UPDATE observations SET deleted_at = '2026-01-01'");
  w.backUp();
  failed(w, w.drill(), 'the backup holds no memory to read back');
});

test('a backup whose memories cannot be read fails the drill', () => {
  const w = world('CREATE TABLE sessions (id TEXT); CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT)');
  const file = w.backUp();
  failed(w, w.drill(), `the newest memory of ${path.basename(file)} cannot be read (ERR_SQLITE_ERROR)`);
});

test('a manifest that cannot be read, or that does not count both tables, fails the drill', () => {
  const w = world();
  const file = w.backUp();
  // The first read picks the proven backup, the second is before the restore and the third after the read-back.
  for (const allowed of [1, 2]) {
    failed(w, w.drill({}, breakFs('readFileSync', '.manifest.json', allowed)), `the manifest of ${path.basename(file)} cannot be read (EPERM)`);
  }
  const bare = world('CREATE TABLE observations (id INTEGER PRIMARY KEY, title TEXT, project TEXT, deleted_at TEXT)');
  const other = bare.backUp();
  failed(bare, bare.drill(), `the manifest of ${path.basename(other)} does not count observations and sessions`);
});

// ---- the restore proof ----

test('a count that differs from the manifest fails the drill', () => {
  const w = world();
  const file = w.backUp();
  const manifest = JSON.parse(fs.readFileSync(`${file}.manifest.json`, 'utf8'));
  manifest.tables.observations = 5;
  fs.writeFileSync(`${file}.manifest.json`, JSON.stringify(manifest));
  failed(w, w.drill(), `the restore of ${path.basename(file)} failed: the counts differ from the manifest`);
});

test('a manifest that changes while the backup is drilled fails the drill', () => {
  for (const [step, change] of [
    ['verify', 'manifest.tables.observations = 999'], ['timeline', 'manifest.tables.sessions = 999'],
    ['verify', "manifest.sha256 = 'b'.repeat(64)"],
  ]) {
    const w = world();
    const file = w.backUp();
    const at = JSON.stringify(`${file}.manifest.json`);
    const r = w.drill({}, preload(`import cp from 'node:child_process'; import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (bin, args, options) => {
  const r = real(bin, args, options);
  if (args.includes('${step}')) { const manifest = JSON.parse(fs.readFileSync(${at}, 'utf8')); ${change}; fs.writeFileSync(${at}, JSON.stringify(manifest)); }
  return r;
};
syncBuiltinESMExports();`));
    failed(w, r, `the manifest of ${path.basename(file)} changed while it was drilled`);
  }
});

test('a backup that was changed after its proof fails the drill', () => {
  const w = world();
  const file = w.backUp();
  fs.appendFileSync(file, 'changed');
  failed(w, w.drill(), `the restore of ${path.basename(file)} failed: the SHA-256 does not match the manifest`);
});

test('a restore proof whose Engram read-back fails says so without the words of Engram', () => {
  const w = world();
  const name = path.basename(w.backUp());
  failed(w, w.drill({ FAKE_ENGRAM_FAIL: 'projects' }), `the restore of ${name} failed: Engram could not read the restored copy (exit 3)`);
});

test('a restore proof that does not run, or ends without its verdict, fails the drill', () => {
  const w = world();
  const file = w.backUp();
  const name = path.basename(file);
  const ended = (how) => `the restore of ${name} failed: the backup tool ended with ${how}`;
  failed(w, w.drill({}, breakSpawn('verify', { status: null, stdout: null, stderr: null, error: { code: 'EAGAIN' } })), ended('EAGAIN'));
  failed(w, w.drill({}, breakSpawn('verify', { status: 0, stdout: '', stderr: '' })), ended('exit 0'));
  failed(w, w.drill({}, breakSpawn('verify', { status: 1, stdout: 'VERIFY OK\n', stderr: '' })), ended('exit 1'));
});

// The real message of a read-back that could not be run holds what Engram wrote, which can quote a memory.
test('the words of Engram are not printed when it prints too much, nor any path of a message that is not known', () => {
  const w = world();
  const name = path.basename(w.backUp());
  const printed = (message, cause) => failed(w, w.drill({}, breakSpawn('verify', { status: 1, stdout: '', stderr: `engram-backup: ${message}\n` })),
    `the restore of ${name} failed: ${cause}`);
  printed('engram read-back failed: spawnSync C:\\engram.exe ENOBUFS: PRIVATE-title-1 (restore folder kept: x)',
    'Engram did not end in time or printed too much (ENOBUFS)');
  printed('PRIVATE-title-1', 'the backup tool ended with exit 1');
});

// ---- no backup ----

test('with no proven backup, an absent folder, an empty one or one with unproven backups, the drill fails', () => {
  const w = world();
  const check = () => failed(w, w.drill(), `no proven backup in ${w.dir}`);
  check();
  fs.mkdirSync(w.dir);
  check();
  w.backUpByHand();
  check();
  assert.deepEqual(w.asked(), []);
});

test('a mark or manifest of the newest backup that cannot be read fails the drill, never an older backup', () => {
  const w = world();
  const first = w.backUp();
  w.sql("INSERT INTO observations VALUES (7, 's1', 'PRIVATE-title-7', 'x', 'alpha', NULL)");
  const second = path.basename(w.backUp());
  for (const suffix of ['.proof.json', '.manifest.json']) {
    failed(w, w.drill({}, breakFs('readFileSync', `${second}${suffix}`)), `${second}.proof.json or its manifest cannot be read (EPERM)`);
  }
  // A mark the system does not even let be looked at.
  failed(w, w.drill({}, breakFs('lstatSync', `${second}.proof.json`)), `${second}.proof.json or its manifest cannot be read (EPERM)`);
  // A mark that is gone is not a failure of the system: the backup it proved is just not proven.
  const gone = patchFs(`const real = fs.readFileSync;
fs.readFileSync = (p, ...rest) => { if (String(p).endsWith(${JSON.stringify(`${second}.proof.json`)})) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return real(p, ...rest); };`);
  passed(w.drill({}, gone), first, 4, 2, 3);
});

test('a backup folder that cannot be listed fails the drill', () => {
  const w = world();
  put(w.dir, 'a file, not a folder');
  failed(w, w.drill(), `${w.dir} cannot be listed (ENOTDIR)`);
});

// ---- the target and the live store ----

const refusedLive = (w, r, target, store = w.store) => failed(w, r, `${target} is, holds or sits in the live store ${store}`);

test('a target that is, holds or sits in the live store is refused, also through a link, and nothing is written', () => {
  const w = world();
  w.backUp();
  fs.rmSync(w.calls, { force: true });
  link(w.store, path.join(w.root, 'way'));
  const before = snapshot(w.root);
  for (const target of [w.store, path.join(w.store, 'new'), w.root, path.join(w.root, 'way'), path.join(w.root, 'way', 'new')]) {
    refusedLive(w, w.drill({}, [], ['--target', target]), target);
  }
  assert.deepEqual(snapshot(w.root), before);
  assert.deepEqual(w.asked(), []);
});

test('with --target, a live store that is a link to a folder that is not there is refused; without it the drill runs', () => {
  const w = world();
  const file = w.backUp();
  const absent = path.join(w.tmp, 'absent');
  fs.rmSync(w.store, { recursive: true });
  link(absent, w.store);
  failed(w, w.drill({}, [], ['--target', absent]), `the live store ${w.store} is a link to a folder that does not exist`);
  assert.equal(fs.existsSync(absent), false);
  failed(w, w.drill({}, breakFs('lstatSync', 'store'), ['--target', absent]), 'the drill could not do its work (EPERM)');
  passed(w.drill(), file, 4, 2, 3);
  // A store that is simply not there is no link: a named target is still used.
  fs.rmSync(w.store, { recursive: true, force: true });
  passed(w.drill({}, [], ['--target', path.join(w.tmp, 'mine')]), file, 4, 2, 3);
});

test('with ENGRAM_DATA_DIR not set the live store is .engram of the given home', () => {
  const w = world();
  w.backUp();
  const store = path.join(w.home, '.engram');
  fs.cpSync(w.store, store, { recursive: true });
  const before = snapshot(store);
  const r = w.run(['--backup-dir', w.dir, '--target', store, '--home', w.home], { ENGRAM_DATA_DIR: undefined, HOME: w.tmp, USERPROFILE: w.tmp });
  refusedLive(w, r, store, store);
  assert.deepEqual(snapshot(store), before);
});

test('a temp folder inside the live store gets no drill folder', () => {
  const w = world();
  w.backUp();
  const tmp = path.join(w.store, 'tmp');
  fs.mkdirSync(tmp);
  refusedLive(w, w.drill({ TEMP: tmp, TMP: tmp, TMPDIR: tmp }), tmp);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('a target whose real path cannot be told is not used', () => {
  const w = world();
  w.backUp();
  const target = path.join(w.tmp, 'mine');
  const r = w.drill({}, patchFs("fs.realpathSync.native = () => { throw Object.assign(new Error('refused'), { code: 'EPERM' }); };"), ['--target', target]);
  failed(w, r, 'the drill could not do its work (EPERM)');
  assert.equal(fs.existsSync(target), false);
});

test('a target that is not empty is refused and left as it is', () => {
  const w = world();
  w.backUp();
  const target = path.join(w.tmp, 'mine');
  put(path.join(target, 'keep.txt'), 'mine');
  const before = snapshot(target);
  failed(w, w.drill({}, [], ['--target', target]), /^drill failed: the restore of engram-[\d-]+\.db failed: the restore folder is not empty\n$/);
  assert.deepEqual(snapshot(target), before);
});

test('a target the caller names stays after a failed drill too', () => {
  const w = world();
  w.backUp();
  const target = path.join(w.tmp, 'mine');
  failed(w, w.drill({ FAKE_ENGRAM_FAIL: 'timeline' }, [], ['--target', target]), /^drill failed: engram could not read memory #3 /);
  assert.ok(fs.existsSync(path.join(target, 'engram.db')));
});

// ---- the folder of the drill ----

test('a temp folder where no folder can be made fails the drill', () => {
  const w = world();
  w.backUp();
  const tmp = path.join(w.root, 'absent');
  failed(w, w.drill({ TEMP: tmp, TMP: tmp, TMPDIR: tmp }), `no folder could be made in ${tmp} (ENOENT)`);
});

test('a drill folder that cannot be removed is a failure that names it, alone or with what failed before', () => {
  for (const [env, before] of [[{}, ''], [{ FAKE_ENGRAM_FAIL: 'timeline' }, 'engram could not read memory #3 from the restored folder (exit 3); ']]) {
    const w = world();
    w.backUp();
    const r = w.drill(env, breakFs('rmSync', PREFIX));
    const [left] = w.drillFolders();
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `drill failed: ${before}${path.join(w.tmp, left)} could not be removed (EPERM)\n`);
    assert.equal(r.status, 1);
  }
});

// ---- usage ----

test('a wrong command line is one drill failed line with the usage, and nothing is made', () => {
  const w = world();
  w.backUp();
  const usage = 'usage: node tools/daily/restore-drill.mjs --backup-dir <dir> [--target <dir>] [--home <dir>]';
  for (const args of [[], ['--target', w.tmp], ['--backup-dir'], ['--backup-dir', ''], ['--backup-dir', w.dir, '--target'],
    ['--backup-dir', w.dir, '--home', '--target'], ['--backup-dir', w.dir, '--force', 'yes'], ['--backup-dir', w.dir, 'constructor', 'x']]) {
    failed(w, w.run(args), usage);
  }
  assert.deepEqual(fs.readdirSync(w.tmp), []);
});
