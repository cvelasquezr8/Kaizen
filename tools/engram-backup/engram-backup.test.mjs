// Every test runs on a fake store and a fake engram binary under os.tmpdir(). The child process gets a scratch
// home and temp folder too, so a missing variable can never reach the real store and nothing is left behind.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'engram-backup.mjs');
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const oneLine = (text) => text.trim().split(/\r?\n/).length === 1;
// Code run inside the tool's process before it starts, to stand in for what a test cannot set up on disk.
const preload = (code) => ['--import', `data:text/javascript,${encodeURIComponent(code)}`];
const patchFs = (code) => preload(`import fs from 'node:fs'; ${code}`);
const FROZEN_CLOCK = preload('const D = Date; globalThis.Date = class extends D { constructor(...a) { super(...(a.length ? a : [1700000000000])); } };');
// Replaces node:sqlite for the tool only; the real DatabaseSync stays.
const fakeSqlite = (extra) => preload("import { registerHooks } from 'node:module'; const url = 'data:text/javascript,' + encodeURIComponent("
  + JSON.stringify("export const { DatabaseSync } = process.getBuiltinModule('node:sqlite');" + extra)
  + "); registerHooks({ resolve: (s, c, next) => (s === 'node:sqlite' ? { url, shortCircuit: true } : next(s, c)) });");
const named = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /\.db$|\.manifest\.json$/.test(n)) : []);
const rewrite = (file, change) => {
  const m = manifestOf(file);
  change(m);
  fs.writeFileSync(`${file}.manifest.json`, JSON.stringify(m));
};

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-engram-backup-'));
  const store = path.join(root, 'store');
  const out = path.join(root, 'out');
  const calls = path.join(root, 'calls.json');
  const bin = path.join(root, 'fake-engram.mjs');
  fs.mkdirSync(store);
  fs.writeFileSync(bin, `import fs from 'node:fs';
const file = ${JSON.stringify(calls)};
fs.writeFileSync(file, JSON.stringify({ args: process.argv.slice(2), dir: process.env.ENGRAM_DATA_DIR,
  url: process.env.ENGRAM_URL ?? null, noUpdate: process.env.ENGRAM_NO_UPDATE_CHECK ?? null, files: fs.readdirSync(process.env.ENGRAM_DATA_DIR) }));
if (process.env.FAKE_ENGRAM_FAIL) { console.error('cannot open the store'); process.exit(3); }
if (process.env.FAKE_ENGRAM_SILENT) process.exit(7);
if (process.env.FAKE_ENGRAM_BLANK_LINES) { console.error('\\n\\n  the real cause'); process.exit(4); }
if (process.env.FAKE_ENGRAM_SIGNAL) process.kill(process.pid, 'SIGKILL');
`);
  const db = path.join(store, 'engram.db');
  const writer = new DatabaseSync(db);
  writer.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project TEXT);
    CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT, content TEXT);
    CREATE TABLE observation_versions (observation_id INTEGER, content TEXT);
    CREATE VIRTUAL TABLE observations_fts USING fts5(content);
    INSERT INTO sessions VALUES ('s1', 'alpha'), ('s2', 'beta');
    INSERT INTO observations VALUES (1, 'alpha', 'one'), (2, 'alpha', 'two'), (3, 'beta', 'three'), (4, NULL, 'four');
    INSERT INTO observation_versions VALUES (1, 'old one');`);
  let open = true;
  const close = () => { if (open) { open = false; writer.close(); } };
  // The store is closed first: Windows cannot remove an open file.
  t.after(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
  const run = (args, env = {}, nodeArgs = [], cwd = undefined) => {
    const base = { ...process.env };
    for (const key of Object.keys(base)) if (/^(ENGRAM_|KAIZEN_ENGRAM|FAKE_ENGRAM)/i.test(key)) delete base[key];
    if ('PATH' in env) for (const key of Object.keys(base)) if (/^path$/i.test(key)) delete base[key];
    return spawnSync(process.execPath, [...nodeArgs, tool, ...args], {
      encoding: 'utf8',
      timeout: 60000,
      cwd,
      env: { ...base, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root, ENGRAM_DATA_DIR: store, KAIZEN_ENGRAM_BIN: bin, ...env },
    });
  };
  return { root, store, out, db, writer, close, run, calls };
}

function backupOf(w) {
  const r = w.run(['backup', '--out', w.out]);
  assert.equal(r.status, 0, r.stderr);
  return /^backup: (.*)$/m.exec(r.stdout)[1];
}

const manifestOf = (file) => JSON.parse(fs.readFileSync(`${file}.manifest.json`, 'utf8'));

test('backup writes a dated snapshot with a manifest and prints its path, size and SHA-256', (t) => {
  const w = world(t);
  const r = w.run(['backup', '--out', w.out]);
  assert.equal(r.status, 0, r.stderr);
  const file = /^backup: (.*)$/m.exec(r.stdout)[1];
  assert.match(path.basename(file), /^engram-\d{8}-\d{6}(-\d+)?\.db$/);
  assert.match(r.stdout, new RegExp(`^size: ${fs.statSync(file).size} bytes$`, 'm'));
  assert.match(r.stdout, new RegExp(`^sha256: ${sha(file)}$`, 'm'));
  const m = manifestOf(file);
  assert.equal(m.sha256, sha(file));
  assert.deepEqual(m.tables, { observation_versions: 1, observations: 4, sessions: 2 });
  assert.deepEqual(m.projects.observations, { '': 1, alpha: 2, beta: 1 });
});

test('backup leaves the store file bytes and mtime unchanged and holds rows that are only in the WAL', (t) => {
  const w = world(t);
  assert.ok(fs.statSync(`${w.db}-wal`).size > 0);
  const before = [sha(w.db), sha(`${w.db}-wal`), fs.statSync(w.db).mtimeMs, fs.readdirSync(w.store).sort()];
  const file = backupOf(w);
  assert.deepEqual([sha(w.db), sha(`${w.db}-wal`), fs.statSync(w.db).mtimeMs, fs.readdirSync(w.store).sort()], before);
  assert.equal(manifestOf(file).tables.observations, 4);
});

test('backup of a store nobody has open leaves the database file unchanged', (t) => {
  const w = world(t);
  w.close();
  const before = [sha(w.db), fs.statSync(w.db).mtimeMs];
  backupOf(w);
  assert.deepEqual([sha(w.db), fs.statSync(w.db).mtimeMs], before);
});

test('backup taken during an open write transaction holds only committed rows', (t) => {
  const w = world(t);
  w.writer.exec("BEGIN IMMEDIATE; INSERT INTO observations VALUES (5, 'alpha', 'uncommitted')");
  const file = backupOf(w);
  w.writer.exec('ROLLBACK');
  assert.equal(manifestOf(file).tables.observations, 4);
});

test('a second backup in the same second gets another name and leaves the first as it was', (t) => {
  const w = world(t);
  const run = () => {
    const r = w.run(['backup', '--out', w.out], {}, FROZEN_CLOCK);
    assert.equal(r.status, 0, r.stderr);
    return /^backup: (.*)$/m.exec(r.stdout)[1];
  };
  const first = run();
  const hash = sha(first);
  const second = run();
  assert.equal(second, first.replace(/\.db$/, '-2.db'));
  assert.equal(sha(first), hash);
  assert.equal(manifestOf(first).sha256, hash);
  assert.equal(sha(second), manifestOf(second).sha256);
});

test('the backup is one file: reading it creates nothing beside it', (t) => {
  const w = world(t);
  const file = backupOf(w);
  assert.equal(w.run(['verify', file]).status, 0);
  assert.deepEqual(fs.readdirSync(w.out).sort(), [path.basename(file), `${path.basename(file)}.manifest.json`]);
});

test('verify restores into a new scratch folder, has engram read it back and prints per-project counts', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const r = w.run(['verify', file], { ENGRAM_URL: 'http://127.0.0.1:1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^project alpha: observations 2, sessions 1$/m);
  assert.match(r.stdout, /^project beta: observations 1, sessions 1$/m);
  assert.match(r.stdout, /^project \(none\): observations 1$/m);
  assert.match(r.stdout, /^VERIFY OK$/m);
  const call = JSON.parse(fs.readFileSync(w.calls, 'utf8'));
  assert.deepEqual(call.args, ['projects', 'list']);
  assert.equal(call.url, null);
  assert.equal(call.noUpdate, '1', 'no release check, so no network');
  assert.match(r.stdout, /^counts: match the manifest$/m);
  assert.match(r.stdout, /^engram read-back: ok$/m);
  assert.ok(call.files.includes('engram.db'));
  assert.notEqual(path.resolve(call.dir), path.resolve(w.store));
  assert.equal(fs.existsSync(call.dir), false, 'the scratch copy it made is removed after success');
});

test('verify keeps a target the caller named', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const target = path.join(w.root, 'restore');
  assert.equal(w.run(['verify', file, '--target', target]).status, 0);
  assert.equal(fs.existsSync(path.join(target, 'engram.db')), true);
});

test('verify fails when the counts differ from the manifest and keeps the scratch copy', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const m = manifestOf(file);
  m.projects.observations.alpha = 3;
  fs.writeFileSync(`${file}.manifest.json`, JSON.stringify(m));
  const target = path.join(w.root, 'restore');
  const r = w.run(['verify', file, '--target', target]);
  assert.equal(r.status, 1);
  assert.ok(oneLine(r.stderr), r.stderr);
  assert.match(r.stderr, /counts differ.*observations/);
  assert.equal(fs.existsSync(path.join(target, 'engram.db')), true);
});

test('verify fails on a changed backup file and on a missing manifest', (t) => {
  const w = world(t);
  const file = backupOf(w);
  fs.appendFileSync(file, 'x');
  const changed = w.run(['verify', file]);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /SHA-256/);
  fs.rmSync(`${file}.manifest.json`);
  const missing = w.run(['verify', file]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /manifest/);
});

test('verify fails when the restored copy does not pass the integrity check', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const bytes = fs.readFileSync(file);
  bytes.fill(0xff, 4096);
  fs.writeFileSync(file, bytes);
  const m = manifestOf(file);
  m.sha256 = sha(file);
  fs.writeFileSync(`${file}.manifest.json`, JSON.stringify(m));
  const r = w.run(['verify', file]);
  assert.equal(r.status, 1);
  assert.ok(oneLine(r.stderr), r.stderr);
});

test('verify refuses a target that is, contains or sits in the live store, before any write', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const before = fs.readdirSync(w.store).sort();
  for (const target of [w.store, w.root, path.join(w.store, 'inside')]) {
    const r = w.run(['verify', file, '--target', target]);
    assert.equal(r.status, 1, target);
    assert.match(r.stderr, /live store/, target);
  }
  assert.deepEqual(fs.readdirSync(w.store).sort(), before);
  assert.equal(fs.existsSync(path.join(w.root, 'engram.db')), false);
});

test('verify refuses a link that leads to the live store', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const link = path.join(w.root, 'link');
  fs.symlinkSync(w.store, link, 'junction');
  const r = w.run(['verify', file, '--target', link]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /live store/);
});

test('verify refuses a target that is not empty or not under the temp folder', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const full = path.join(w.root, 'full');
  fs.mkdirSync(full);
  fs.writeFileSync(path.join(full, 'keep.txt'), 'keep');
  const r = w.run(['verify', file, '--target', full]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not empty/);
  assert.deepEqual(fs.readdirSync(full), ['keep.txt']);
  // The child's temp folder is the test root, so a sibling of the root is outside it.
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-engram-backup-outside-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  const outside = path.join(other, 'never-created');
  const o = w.run(['verify', file, '--target', outside]);
  assert.equal(o.status, 1);
  assert.match(o.stderr, /temp folder/);
  assert.equal(fs.existsSync(outside), false);
});

test('backup refuses to write inside the live store and reports a missing store', (t) => {
  const w = world(t);
  const inside = w.run(['backup', '--out', path.join(w.store, 'backups')]);
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /live store/);
  assert.equal(fs.existsSync(path.join(w.store, 'backups')), false);
  const missing = w.run(['backup', '--out', w.out], { ENGRAM_DATA_DIR: path.join(w.root, 'none') });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /store not found/);
});

test('backup of a locked store fails with one line and writes nothing', (t) => {
  const w = world(t);
  w.writer.exec("PRAGMA locking_mode=EXCLUSIVE; INSERT INTO sessions VALUES ('s3', 'alpha')");
  const r = w.run(['backup', '--out', w.out]);
  assert.equal(r.status, 1);
  assert.ok(oneLine(r.stderr), r.stderr);
  assert.match(r.stderr, /locked/);
  assert.equal(fs.existsSync(w.out) && fs.readdirSync(w.out).length > 0, false);
});

test('engram missing or failing on the restored copy exits non-zero with one line', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const none = w.run(['verify', file], { KAIZEN_ENGRAM_BIN: path.join(w.root, 'no-such-engram') });
  assert.equal(none.status, 1);
  assert.ok(oneLine(none.stderr), none.stderr);
  assert.match(none.stderr, /engram not found/);
  const failing = w.run(['verify', file], { FAKE_ENGRAM_FAIL: '1' });
  assert.equal(failing.status, 1);
  assert.ok(oneLine(failing.stderr), failing.stderr);
  assert.match(failing.stderr, /cannot open the store/);
  for (const r of [none, failing]) {
    assert.match(r.stdout, /^project alpha: observations 2, sessions 1$/m, 'the counts result still shows');
    assert.match(r.stdout, /^counts: match the manifest$/m);
    assert.match(r.stderr, /engram read-back failed/);
    assert.doesNotMatch(r.stdout, /VERIFY OK/);
  }
});

test('a Node without node:sqlite exits non-zero and names the version needed', (t) => {
  const w = world(t);
  const r = w.run(['backup', '--out', w.out], {}, ['--no-experimental-sqlite']);
  assert.equal(r.status, 1);
  assert.ok(oneLine(r.stderr), r.stderr);
  assert.match(r.stderr, /Node 22\.16\.0/);
  assert.equal(fs.existsSync(w.out), false);
});

test('the destination comes from KAIZEN_ENGRAM_BACKUP_DIR without --out, and --out wins over it', (t) => {
  const w = world(t);
  const fromEnv = path.join(w.root, 'from-env', 'deeper');
  const r = w.run(['backup'], { KAIZEN_ENGRAM_BACKUP_DIR: fromEnv });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readdirSync(fromEnv).length, 2);
  assert.equal(w.run(['backup', '--out', w.out], { KAIZEN_ENGRAM_BACKUP_DIR: fromEnv }).status, 0);
  assert.equal(fs.readdirSync(w.out).length, 2);
  assert.equal(fs.readdirSync(fromEnv).length, 2);
});

test('backup without --out or KAIZEN_ENGRAM_BACKUP_DIR exits non-zero with one line naming both', (t) => {
  const w = world(t);
  for (const env of [{}, { KAIZEN_ENGRAM_BACKUP_DIR: '  ' }]) {
    const r = w.run(['backup'], env);
    assert.equal(r.status, 2);
    assert.ok(oneLine(r.stderr), r.stderr);
    assert.match(r.stderr, /no destination.*--out.*KAIZEN_ENGRAM_BACKUP_DIR/);
  }
});

test('U1 a folder that is the store under another path text is refused by file identity', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const link = path.join(w.root, 'alias');
  fs.symlinkSync(w.store, link, 'junction');
  const before = fs.readdirSync(w.store).sort();
  // With links left unresolved the path text never matches the store, as with a network-share alias of it.
  for (const nodeArgs of [[], patchFs('fs.realpathSync.native = (p) => p;')]) {
    for (const args of [['backup', '--out', link], ['backup', '--out', path.join(link, 'x')], ['verify', file, '--target', link]]) {
      const r = w.run(args, {}, nodeArgs);
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, /live store/, args.join(' '));
    }
  }
  assert.deepEqual(fs.readdirSync(w.store).sort(), before);
});

test('U1 a UNC alias of the store is refused', (t) => {
  const w = world(t);
  const unc = w.store.replace(/^([A-Za-z]):/, '\\\\localhost\\$1$$');
  if (process.platform !== 'win32' || !fs.existsSync(unc)) return t.skip('no local administrative share');
  const before = fs.readdirSync(w.store).sort();
  const r = w.run(['backup', '--out', path.join(unc, 'x')]);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /live store/);
  assert.deepEqual(fs.readdirSync(w.store).sort(), before);
});

for (const key of ['sha256', 'tables', 'projects']) {
  test(`U4 verify fails with one line when the manifest has no ${key}`, (t) => {
    const w = world(t);
    w.writer.exec('DELETE FROM sessions; DELETE FROM observations; DELETE FROM observation_versions');
    const file = backupOf(w);
    rewrite(file, (m) => { delete m[key]; });
    const r = w.run(['verify', file]);
    assert.equal(r.status, 1, r.stdout);
    assert.ok(oneLine(r.stderr), r.stderr);
    assert.match(r.stderr, new RegExp(`manifest is incomplete.*${key}`));
  });
}

test('U5 a cleanup that fails after a good verify keeps VERIFY OK and names the folder', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const r = w.run(['verify', file], {}, patchFs("fs.rmSync = () => { throw Object.assign(new Error('held'), { code: 'EPERM' }); };"));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^VERIFY OK$/m);
  const left = /^left behind: (.*) \(EPERM\)$/m.exec(r.stdout)[1];
  assert.equal(fs.existsSync(path.join(left, 'engram.db')), true);
});

test('U8 every verify failure after the restore names the folder that was kept', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const cases = [{ FAKE_ENGRAM_FAIL: '1' }, { KAIZEN_ENGRAM_BIN: path.join(w.root, 'none') }];
  const check = (r) => {
    assert.equal(r.status, 1, r.stdout);
    assert.ok(oneLine(r.stderr), r.stderr);
    const kept = /\(restore folder kept: (.*)\)\s*$/.exec(r.stderr)?.[1];
    assert.ok(kept && fs.existsSync(path.join(kept, 'engram.db')), r.stderr);
  };
  for (const env of cases) check(w.run(['verify', file], env));
  rewrite(file, (m) => { m.tables.sessions = 9; });
  check(w.run(['verify', file]));
});

test('U9 backup refuses a store file that is empty or has no tables, and writes nothing', (t) => {
  const w = world(t);
  const empty = path.join(w.root, 'empty');
  const bare = path.join(w.root, 'bare');
  fs.mkdirSync(empty);
  fs.mkdirSync(bare);
  fs.writeFileSync(path.join(empty, 'engram.db'), '');
  const db = new DatabaseSync(path.join(bare, 'engram.db'));
  db.exec('CREATE TABLE gone (x); DROP TABLE gone');
  db.close();
  for (const dir of [empty, bare]) {
    const r = w.run(['backup', '--out', w.out], { ENGRAM_DATA_DIR: dir });
    assert.equal(r.status, 1, r.stdout);
    assert.ok(oneLine(r.stderr), r.stderr);
    assert.match(r.stderr, /no tables|is empty/);
  }
  assert.equal(fs.existsSync(w.out), false);
});

test('U10 a run that fails or is killed leaves nothing with a final name', (t) => {
  const w = world(t);
  const failed = w.run(['backup', '--out', w.out], {}, fakeSqlite("export const backup = () => Promise.reject(new Error('snapshot failed'));"));
  assert.equal(failed.status, 1);
  assert.deepEqual(named(w.out), []);
  const killed = w.run(['backup', '--out', w.out], {},
    patchFs("const write = fs.writeFileSync; fs.writeFileSync = (p, ...a) => (String(p).includes('manifest') ? process.exit(9) : write(p, ...a));"));
  assert.equal(killed.status, 9, killed.stderr);
  assert.deepEqual(named(w.out), []);
  const file = backupOf(w);
  assert.deepEqual(named(w.out).sort(), [path.basename(file), `${path.basename(file)}.manifest.json`]);
});

test('U10 the hash reads the database in pieces, so its size has no 2 GiB limit', (t) => {
  const w = world(t);
  const whole = patchFs("const read = fs.readFileSync; fs.readFileSync = (p, ...a) => { if (/\\.(db|partial)$/.test(String(p))) throw new Error('greater than 2 GiB'); return read(p, ...a); };");
  const r = w.run(['backup', '--out', w.out], {}, whole);
  assert.equal(r.status, 0, r.stderr);
  const file = /^backup: (.*)$/m.exec(r.stdout)[1];
  assert.equal(manifestOf(file).sha256, sha(file));
  const v = w.run(['verify', file], {}, whole);
  assert.equal(v.status, 0, v.stderr);
});

test('U11 an engram in the current folder is never run; one on PATH is run by its absolute path', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const exe = process.platform === 'win32' ? 'engram.exe' : 'engram';
  const here = path.join(w.root, 'here');
  const onPath = path.join(w.root, 'bin');
  for (const dir of [here, onPath]) {
    fs.mkdirSync(dir);
    fs.copyFileSync(process.execPath, path.join(dir, exe));
    fs.chmodSync(path.join(dir, exe), 0o755);
  }
  const verify = (PATH) => w.run(['verify', file], { KAIZEN_ENGRAM_BIN: '', PATH }, [], here);
  for (const PATH of ['', '.', here, ['.', '', here].join(path.delimiter)]) {
    const r = verify(PATH);
    assert.equal(r.status, 1, PATH);
    assert.match(r.stderr, /engram not found/, PATH);
  }
  // The copy of node found on PATH runs and fails on the arguments, which shows it was the one started.
  const found = verify(onPath);
  assert.equal(found.status, 1);
  assert.match(found.stderr, /engram read-back failed: exit 1/);
});

test('N1 a bare KAIZEN_ENGRAM_BIN is found on PATH with its executable extension, never in the current folder', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const exe = process.platform === 'win32' ? 'engram.exe' : 'engram';
  const here = path.join(w.root, 'here');
  const onPath = path.join(w.root, 'bin');
  for (const dir of [here, onPath]) {
    fs.mkdirSync(dir);
    fs.copyFileSync(process.execPath, path.join(dir, exe));
    fs.chmodSync(path.join(dir, exe), 0o755);
  }
  const verify = (PATH) => w.run(['verify', file], { KAIZEN_ENGRAM_BIN: 'engram', PATH }, [], here);
  assert.match(verify(['.', here].join(path.delimiter)).stderr, /engram not found/);
  // The copy of node fails on the arguments, which shows it was started.
  assert.match(verify(onPath).stderr, /engram read-back failed: exit 1/);
});

test('U12 a failed read-back names the exit code or signal and the first non-empty stderr line', (t) => {
  const w = world(t);
  const file = backupOf(w);
  assert.match(w.run(['verify', file], { FAKE_ENGRAM_SILENT: '1' }).stderr, /engram read-back failed: exit 7 /);
  assert.match(w.run(['verify', file], { FAKE_ENGRAM_BLANK_LINES: '1' }).stderr, /exit 4: the real cause/);
  if (process.platform !== 'win32') assert.match(w.run(['verify', file], { FAKE_ENGRAM_SIGNAL: '1' }).stderr, /signal SIGKILL/);
});

test('X1 backup never opens the store read-write: a WAL left by a stopped writer stays as it is', (t) => {
  const w = world(t);
  const left = path.join(w.root, 'left');
  fs.mkdirSync(left);
  for (const end of ['', '-wal']) fs.copyFileSync(`${w.db}${end}`, path.join(left, `engram.db${end}`));
  const db = path.join(left, 'engram.db');
  const before = [sha(db), sha(`${db}-wal`), fs.statSync(db).mtimeMs];
  const r = w.run(['backup', '--out', w.out], { ENGRAM_DATA_DIR: left });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(`${db}-wal`), 'the WAL is still there');
  assert.deepEqual([sha(db), sha(`${db}-wal`), fs.statSync(db).mtimeMs], before);
});

test('X3 verify fails on a damaged index even when every count still matches', (t) => {
  const w = world(t);
  const file = backupOf(w);
  const db = new DatabaseSync(file, { readOnly: true });
  const page = db.prepare("SELECT rootpage AS p FROM sqlite_master WHERE name = 'sqlite_autoindex_sessions_1'").get().p;
  const size = db.prepare('PRAGMA page_size').get().page_size;
  db.close();
  const bytes = fs.readFileSync(file);
  const at = bytes.indexOf('s2', (page - 1) * size);
  assert.ok(at > 0 && at < page * size);
  bytes.write('s9', at);
  fs.writeFileSync(file, bytes);
  rewrite(file, (m) => { m.sha256 = sha(file); });
  const r = w.run(['verify', file]);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /integrity check failed/);
});

for (const [name, change] of [
  ['fewer rows recorded than restored', (m) => { m.projects.observations.alpha = 1; }],
  ['a table without a project column', (m) => { m.tables.observation_versions = 2; }],
]) {
  test(`X4 verify fails when the counts differ: ${name}`, (t) => {
    const w = world(t);
    const file = backupOf(w);
    rewrite(file, change);
    const r = w.run(['verify', file]);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /counts differ/);
  });
}

test('X5 a Node whose node:sqlite has no backup() exits non-zero and names the version needed', (t) => {
  const w = world(t);
  const r = w.run(['backup', '--out', w.out], {}, fakeSqlite(''));
  assert.equal(r.status, 1);
  assert.ok(oneLine(r.stderr), r.stderr);
  assert.match(r.stderr, /Node 22\.16\.0/);
  assert.equal(fs.existsSync(w.out), false);
});

test('X6 a failed verify keeps the scratch folder it made', (t) => {
  const w = world(t);
  const file = backupOf(w);
  assert.equal(w.run(['verify', file], { FAKE_ENGRAM_FAIL: '1' }).status, 1);
  assert.equal(fs.readdirSync(w.root).filter((n) => n.startsWith('engram-restore-')).length, 1);
});

test('X7 verify prints the row count of every table', (t) => {
  const w = world(t);
  const r = w.run(['verify', backupOf(w)]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^tables: observation_versions 1, observations 4, sessions 2$/m);
});

test('X8 a failed snapshot fails the backup: no plain file copy takes its place', (t) => {
  const w = world(t);
  const r = w.run(['backup', '--out', w.out], {}, fakeSqlite("export const backup = () => Promise.reject(new Error('snapshot failed'));"));
  assert.equal(r.status, 1, r.stdout);
  assert.ok(oneLine(r.stderr), r.stderr);
  assert.match(r.stderr, /snapshot failed/);
  assert.doesNotMatch(r.stdout, /^backup:/m);
});

test('bad usage exits 2', (t) => {
  const w = world(t);
  for (const args of [[], ['restore'], ['backup'], ['verify'], ['backup', '--out']]) {
    assert.equal(w.run(args).status, 2, args.join(' '));
  }
});
