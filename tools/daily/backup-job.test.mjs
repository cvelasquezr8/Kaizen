// The daily backup job, on made-up stores and a fake engram binary. Every run gets a scratch home, store, backup folder and
// temp folder, so nothing of the real machine is read or written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadTable, writeResult } from '../../checks/schedule.mjs';
import { expired, inside, provenBackups, toolCause } from './backup-job.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JOB = path.join(HERE, 'backup-job.mjs');
const TOOL = path.join(HERE, '..', 'engram-backup', 'engram-backup.mjs');
const WINDOWS = process.platform === 'win32';
const VARIABLE = 'KAIZEN_ENGRAM_BACKUP_DIR';
const RESTORE = 'kaizen-daily-restore';
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-backup-job-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10 }));

const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
  return file;
};
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const link = (target, at) => fs.symlinkSync(target, at, WINDOWS ? 'junction' : 'dir');
const preload = (code) => ['--import', `data:text/javascript,${encodeURIComponent(code)}`];
// Makes one fs call of the job fail for the paths that end with `ends`, after letting `allowed` such calls through.
const breakFs = (call, ends, allowed = 0) => preload(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.${call}; let left = ${allowed};
fs.${call} = (p, ...rest) => { if (String(p).endsWith(${JSON.stringify(ends)}) && left-- <= 0) throw Object.assign(new Error('refused'), { code: 'EPERM' }); return real(p, ...rest); };
syncBuiltinESMExports();`);

const ENGRAM = put(path.join(ROOT, 'fake-engram.mjs'), `
if (process.env.FAKE_ENGRAM_FAIL) { console.error('secret-engram-text'); process.exit(3); }
`);

let worlds = 0;
function world() {
  const root = path.join(ROOT, `w${++worlds}`);
  const w = { root, home: path.join(root, 'home'), store: path.join(root, 'store'), dir: path.join(root, 'backups'), tmp: path.join(root, 'tmp') };
  for (const folder of [w.home, w.store, w.tmp]) fs.mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(path.join(w.store, 'engram.db'));
  db.exec(`CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT, content TEXT);
    INSERT INTO observations VALUES (1, 'alpha', 'one'), (2, 'beta', 'two');`);
  db.close();
  w.env = (over = {}) => {
    const base = { ...process.env };
    for (const key of Object.keys(base)) if (/^(ENGRAM_|KAIZEN_|FAKE_)/i.test(key)) delete base[key];
    return {
      ...base, HOME: w.home, USERPROFILE: w.home, TEMP: w.tmp, TMP: w.tmp, TMPDIR: w.tmp, ENGRAM_DATA_DIR: w.store,
      [VARIABLE]: w.dir, KAIZEN_ENGRAM_BIN: ENGRAM, KAIZEN_GUARD_HOME: path.join(root, 'guard'), ...over,
    };
  };
  w.run = (args = [], env = {}, nodeArgs = [], script = JOB) => spawnSync(process.execPath, [...nodeArgs, script, '--home', w.home, ...args],
    { encoding: 'utf8', timeout: 60000, cwd: root, env: w.env(env) });
  // Runs the job and returns what it said, after the runner's writer has accepted it.
  w.job = (env, nodeArgs, script) => {
    const r = w.run([], env, nodeArgs, script);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 1, r.stdout);
    const said = JSON.parse(/^RESULT (.*)$/.exec(lines[0])[1]);
    writeResult(w.home, { schema: 1, id: 'F63', at: new Date().toISOString(), ...said });
    return { ...said, stderr: r.stderr };
  };
  w.list = () => (fs.existsSync(w.dir) ? fs.readdirSync(w.dir).sort() : []);
  w.restore = path.join(w.tmp, RESTORE);
  return w;
}

// A backup as an earlier run left it: the file, its manifest and, unless `kind` is null, its mark.
function old(dir, createdAt, kind = 'proof') {
  const at = new Date(createdAt).toISOString();
  const name = `engram-${at.replace(/\D/g, '')}.db`;
  const content = `backup of ${at}`;
  put(path.join(dir, name), content);
  put(path.join(dir, `${name}.manifest.json`), { createdAt: at, size: content.length, sha256: sha(content) });
  if (kind) put(path.join(dir, `${name}.${kind}.json`), { by: 'kaizen-daily', backup: name, sha256: sha(content), at });
  return name;
}
const filesOf = (name, kind = 'proof') => [name, `${name}.manifest.json`, `${name}.${kind}.json`];
const left = (w, name, kind) => filesOf(name, kind).filter((f) => fs.existsSync(path.join(w.dir, f)));
const monthsAgo = (months, day, hour = 12, minute = 0) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth() - months, day, hour, minute).getTime();
};
const days = (count, months) => Array.from({ length: count }, (_, i) => monthsAgo(months, i + 1));
// Every file under a folder with its content, links named and not followed.
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .map((e) => [path.join(e.parentPath, e.name), e.isFile() ? fs.readFileSync(path.join(e.parentPath, e.name), 'utf8') : e.isDirectory() ? 'folder' : 'link']));

// ---- the table ----

test('the shipped table has the daily backup built, with its command', () => {
  assert.equal(loadTable().F63.state, 'built');
  assert.deepEqual(loadTable().F63.command, ['tools/daily/backup-job.mjs']);
});

// ---- what stays, over a made-up list ----

const NOW = new Date(2026, 5, 20, 12).getTime();
const at = (month, day, hour = 12, minute = 0) => ({ createdAt: new Date(2026, month, day, hour, minute).getTime() });
const gone = (list, now = NOW) => expired(list, now).map((b) => b.createdAt).sort((a, b) => a - b);
const stamps = (...list) => list.map((b) => b.createdAt).sort((a, b) => a - b);
const june = (count) => Array.from({ length: count }, (_, i) => at(5, i + 1));

test('with 14 proven backups nothing is removed, whatever their age', () => {
  assert.deepEqual(gone(Array.from({ length: 14 }, (_, i) => at(-30 + i, 3))), []);
  assert.deepEqual(gone(june(14)), []);
  assert.deepEqual(gone([]), []);
});

// The first of the month is kept beside the newest 14, so 15 of one month all stay and the 16th makes one go.
test('of one month, 15 all stay and with 16 the oldest that is not its first is removed, in any order', () => {
  assert.deepEqual(gone(june(15)), []);
  const list = june(16);
  assert.deepEqual(gone([...list].reverse()), stamps(list[1]));
  assert.deepEqual(gone([...list.slice(7), ...list.slice(0, 7)]), stamps(list[1]));
});

test('past the newest 14 the first of this month and of each of the 11 before stays, by local time', () => {
  const newest = june(14);
  const firsts = [at(4, 1, 0, 0), at(-6, 1)]; // May 2026, and July 2025: the oldest of the 12 months
  const others = [at(4, 31, 23, 59), at(-6, 1, 13)];
  const tooOld = [at(-7, 1), at(-7, 30)]; // June 2025: a year ago
  // The last minute of April is not May.
  const april = at(3, 30, 23, 59);
  assert.deepEqual(gone([...newest, ...firsts, ...others, ...tooOld, april]), stamps(...others, ...tooOld));
});

test('the first of a month that is ahead of the clock stays too', () => {
  const ahead = [at(11, 1), ...Array.from({ length: 14 }, (_, i) => at(11, i + 2))];
  assert.deepEqual(gone(ahead), []);
});

test('inside is by real path: the folder itself, what lies in it, a link into it, and on Windows any case', () => {
  const root = path.join(ROOT, 'inside');
  fs.mkdirSync(path.join(root, 'store', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(root, 'store-2'));
  link(path.join(root, 'store'), path.join(root, 'way'));
  const store = path.join(root, 'store');
  assert.equal(inside(store, store), true);
  assert.equal(inside(path.join(store, 'deep', 'not-yet'), store), true);
  assert.equal(inside(path.join(root, 'way', 'not-yet'), store), true);
  assert.equal(inside(path.join(store, 'deep'), path.join(root, 'way')), true);
  assert.equal(inside(path.join(root, 'store-2'), store), false);
  assert.equal(inside(root, store), false);
  assert.equal(inside(path.join(store, '..', 'other'), store), false);
  assert.equal(inside(path.join(root, 'STORE', 'x'), store), WINDOWS);
});

test('inside also knows a folder by its file identity, under another name for it', () => {
  const root = path.join(ROOT, 'identity');
  const store = path.join(root, 'store');
  const alias = path.join(root, 'alias');
  for (const folder of [store, alias]) fs.mkdirSync(folder, { recursive: true });
  const real = fs.statSync;
  const stat = mock.method(fs, 'statSync', (p, ...rest) => real(p === alias ? store : p, ...rest));
  try {
    assert.equal(inside(alias, store), true);
    assert.equal(inside(path.join(alias, 'not', 'yet'), store), true);
    assert.equal(inside(root, store), false);
  } finally {
    stat.mock.restore();
  }
  // A share name of a local folder is such a name, on the machines that have it.
  const share = WINDOWS && `\\\\localhost\\${store[0]}$${store.slice(2)}`;
  if (share && fs.existsSync(share)) {
    assert.equal(inside(path.join(share, 'b'), store), true);
    const w = world();
    const value = `\\\\localhost\\${w.store[0]}$${path.join(w.store, 'b').slice(2)}`;
    assert.deepEqual(checked(w, [], { [VARIABLE]: value }), { code: 1, out: `${value} is inside the store`, err: '' });
  }
});

test('a folder whose identity the system does not give cannot be approved', () => {
  const w = world();
  assert.deepEqual(checked(w, [], {}, breakFs('statSync', 'store')), { code: 1, out: `${w.dir} cannot be used: EPERM`, err: '' });
});

// ---- the cause of a failure ----

const PRIVATE = 'PRIVATE memory title';
const said = (message, status = 1) => toolCause({ status, signal: null, stderr: `(node:1) a warning\r\nengram-backup: ${message}\r\n` });
const KEPT = ` (restore folder kept: ${PRIVATE})`;
const READ_BACK = 'engram read-back failed: ';

test('each message of the backup tool has a cause in words of the job, with nothing of the message but a code', () => {
  for (const [message, cause] of [
    [`store not found: ${PRIVATE}`, 'the store was not found'],
    [`refused: the store file is empty: ${PRIVATE}`, 'the store file is empty'],
    [`refused: the store has no tables: ${PRIVATE}`, 'the store has no tables'],
    [`refused: ${PRIVATE} is inside the live store ${PRIVATE}`, 'the backup folder is inside the store'],
    [`refused: ${PRIVATE} is, contains or sits in the live store ${PRIVATE}`, 'the restore folder is, holds or sits in the live store'],
    [`refused: ${PRIVATE} is not a folder inside the temp folder ${PRIVATE}`, 'the restore folder is not inside the temp folder'],
    [`refused: target ${PRIVATE} is not empty`, 'the restore folder is not empty'],
    ['database is locked', 'the store is locked'],
    ['unable to open database file', 'the store or the backup folder cannot be opened'],
    ['disk I/O error', 'the store could not be read, another program may hold it'],
    ['file is not a database', 'the store file is not a database'],
    ['database disk image is malformed', 'the store file is damaged'],
    ['database or disk is full', 'the disk is full'],
    ['ENOSPC: no space left on device, write', 'the disk is full'],
    [`ENOSPC: no space left on device, copyfile '${PRIVATE}'${KEPT}`, 'the disk is full'],
    [`ENOTDIR: not a directory, mkdir '${PRIVATE}'`, 'a file operation failed (ENOTDIR)'],
    [`backup not found: ${PRIVATE}`, 'the backup was not found'],
    [`manifest missing or unreadable: ${PRIVATE}`, 'the manifest is missing or unreadable'],
    [`manifest is incomplete, it lacks sha256: ${PRIVATE}`, 'the manifest is incomplete'],
    [`SHA-256 of ${PRIVATE} does not match its manifest`, 'the SHA-256 does not match the manifest'],
    [`integrity check failed on ${PRIVATE}: ${PRIVATE}${KEPT}`, 'the integrity check of the restored copy failed'],
    [`restored copy is not readable: ${PRIVATE}: ${PRIVATE}${KEPT}`, 'the restored copy is not readable'],
    [`counts differ: ${PRIVATE}${KEPT}`, 'the counts differ from the manifest'],
    [`${READ_BACK}engram not found: ${PRIVATE} (set KAIZEN_ENGRAM_BIN)${KEPT}`, 'Engram was not found'],
    [`${READ_BACK}exit 3: ${PRIVATE}${KEPT}`, 'Engram could not read the restored copy (exit 3)'],
    [`${READ_BACK}exit 3`, 'Engram could not read the restored copy (exit 3)'],
    [`${READ_BACK}signal SIGSEGV: ${PRIVATE}`, 'Engram could not read the restored copy (signal SIGSEGV)'],
    [`${READ_BACK}spawnSync C:\\Program Files\\engram.exe ENOBUFS: ${PRIVATE}${KEPT}`, 'Engram did not end in time or printed too much (ENOBUFS)'],
    [`${READ_BACK}spawnSync /opt/engram ETIMEDOUT${KEPT}`, 'Engram did not end in time or printed too much (ETIMEDOUT)'],
    [`${READ_BACK}spawnSync /opt/engram EACCES: EPRIVATE ${PRIVATE}`, 'Engram could not be run (EACCES)'],
    ['this tool needs node:sqlite with backup(): Node 22.16.0 or later', 'this Node cannot run the backup tool'],
    ['usage: engram-backup.mjs backup [--out <dir>]', 'the backup tool did not accept its arguments'],
    ['no destination: pass --out <dir> or set KAIZEN_ENGRAM_BACKUP_DIR', 'the backup tool was given no folder'],
  ]) assert.equal(said(message), cause, message);
});

test('a message the list does not know, or none, gives the way the tool ended and nothing else', () => {
  assert.equal(said(PRIVATE, 7), 'the backup tool ended with exit 7');
  assert.equal(toolCause({ status: 1, signal: null, stderr: PRIVATE }), 'the backup tool ended with exit 1');
  assert.equal(toolCause({ status: 0, signal: null, stderr: '' }), 'the backup tool ended with exit 0');
  assert.equal(toolCause({ status: null, signal: 'SIGKILL', stderr: '' }), 'the backup tool ended with signal SIGKILL');
  assert.equal(toolCause({ status: null, signal: null, stderr: null, error: { code: 'EAGAIN' } }), 'the backup tool ended with EAGAIN');
});

// Each message is taken from the source of the tool, with its holes filled with private words, so a new one has no cause here.
test('every message the backup tool can give, read from its source, has a cause', () => {
  const source = fs.readFileSync(TOOL, 'utf8');
  const messages = [...source.matchAll(/new Failure\(/g)].map((call) => {
    let rest = source.slice(call.index + call[0].length);
    const constant = /^[A-Z_]+/.exec(rest)?.[0];
    if (constant) rest = source.slice(source.indexOf(`const ${constant} = `) + `const ${constant} = `.length);
    const quote = rest[0];
    assert.ok(quote === "'" || quote === '`', rest.slice(0, 60));
    let text = '';
    for (let i = 1, depth = 0; depth > 0 || rest[i] !== quote; i++) {
      if (depth) depth += rest[i] === '{' ? 1 : rest[i] === '}' ? -1 : 0;
      else if (quote === '`' && rest.startsWith('${', i)) { depth = 1; i++; text += PRIVATE; } else text += rest[i];
    }
    return text;
  });
  // One only adds where the restore folder is to another message.
  const wrapper = `${PRIVATE} (restore folder kept: ${PRIVATE})`;
  assert.ok(messages.includes(wrapper) && messages.length >= 18, messages.join('\n'));
  for (const message of messages.filter((m) => m !== wrapper)) assert.doesNotMatch(said(message), /ended with|PRIVATE/, message);
});

// ---- the job ----

test('a run that passes leaves the backup with its proof mark, says its size and removes the restore folder', () => {
  const w = world();
  const said = w.job();
  const [db] = w.list();
  assert.match(db, /^engram-\d{8}-\d{6}\.db$/);
  assert.deepEqual(w.list(), filesOf(db).sort());
  const file = path.join(w.dir, db);
  const manifest = JSON.parse(fs.readFileSync(`${file}.manifest.json`, 'utf8'));
  const mark = JSON.parse(fs.readFileSync(`${file}.proof.json`, 'utf8'));
  assert.deepEqual({ ...mark, at: 'x' }, { by: 'kaizen-daily', backup: db, sha256: manifest.sha256, at: 'x' });
  assert.ok(Number.isFinite(Date.parse(mark.at)));
  assert.deepEqual({ ...said, stderr: '' }, {
    status: 'ok', summary: `backup of ${manifest.size} bytes proven; 1 kept, 0 removed`, named: [], artifact: file, stderr: '',
  });
  assert.equal(fs.existsSync(w.restore), false);
  assert.deepEqual(provenBackups(w.dir).map((b) => [b.file, b.sha256]), [[file, manifest.sha256]]);
});

test('with ENGRAM_DATA_DIR not set the store is .engram of the given home', () => {
  const w = world();
  fs.cpSync(w.store, path.join(w.home, '.engram'), { recursive: true });
  fs.rmSync(w.store, { recursive: true });
  const other = path.join(w.root, 'other');
  fs.mkdirSync(other);
  const said = w.job({ ENGRAM_DATA_DIR: undefined, HOME: other, USERPROFILE: other });
  assert.equal(said.status, 'ok', said.summary);
  assert.equal(w.list().length, 3);
});

test('after a pass the newest 14 and the first of each month stay, and the others this job proved are removed', () => {
  const w = world();
  const month = days(15, 3).map((t) => old(w.dir, t));
  const yearAgo = old(w.dir, monthsAgo(14, 5));
  const said = w.job();
  assert.equal(said.status, 'ok', said.summary);
  assert.match(said.summary, /; 15 kept, 2 removed$/);
  assert.deepEqual(left(w, month[1]), []);
  assert.deepEqual(left(w, yearAgo), []);
  for (const name of month.filter((_, i) => i !== 1)) assert.deepEqual(left(w, name), filesOf(name), name);
  assert.equal(provenBackups(w.dir).length, 15);
  assert.equal(provenBackups(w.dir)[0].file, said.artifact);
});

test('the backup of this run stays even when 14 older ones are dated ahead of it', () => {
  const w = world();
  old(w.dir, monthsAgo(0, 1, 0));
  for (let i = 1; i <= 14; i++) old(w.dir, monthsAgo(-2, i));
  const said = w.job();
  assert.equal(said.status, 'ok', said.summary);
  assert.equal(fs.existsSync(said.artifact), true);
});

// Proven backups of which one would go after a pass, so that a test can see that nothing went.
const removable = (w) => days(15, 3).map((t) => old(w.dir, t));
const allThere = (w, names, kind) => { for (const name of names) assert.deepEqual(left(w, name, kind), filesOf(name, kind), name); };

test('a failed proof marks the new backup failed, removes no proven one and says why in fixed words', () => {
  const w = world();
  const proven = removable(w);
  const said = w.job({ FAKE_ENGRAM_FAIL: '1' });
  const db = w.list().find((f) => f.endsWith('.failed.json')).replace('.failed.json', '');
  assert.equal(said.status, 'failed');
  assert.equal(said.summary, `the restore proof of ${db} failed: Engram could not read the restored copy (exit 3)`);
  assert.deepEqual(said.named, []);
  assert.equal(said.artifact, null);
  assert.doesNotMatch(JSON.stringify([said.summary, said.named]), /secret-engram-text/);
  assert.equal(said.stderr, '');
  const mark = JSON.parse(fs.readFileSync(path.join(w.dir, `${db}.failed.json`), 'utf8'));
  assert.deepEqual([mark.by, mark.backup], ['kaizen-daily', db]);
  assert.equal(fs.existsSync(path.join(w.dir, `${db}.proof.json`)), false);
  allThere(w, proven);
  assert.equal(fs.existsSync(w.restore), false);
});

test('14 failed proofs and then a pass leave every proven backup and one failed copy at most', () => {
  const w = world();
  const proven = days(10, 2).map((t) => old(w.dir, t));
  const failed = days(14, 1).map((t) => old(w.dir, t, 'failed'));
  const said = w.job();
  assert.equal(said.status, 'ok', said.summary);
  assert.match(said.summary, /; 11 kept, 13 removed$/);
  allThere(w, proven);
  allThere(w, [failed[13]], 'failed');
  for (const name of failed.slice(0, 13)) assert.deepEqual(left(w, name, 'failed'), [], name);
});

test('a backup that fails removes no proven one, and of the failed proofs only the newest stays', () => {
  const w = world();
  const proven = removable(w);
  const failed = days(3, 1).map((t) => old(w.dir, t, 'failed'));
  fs.rmSync(path.join(w.store, 'engram.db'));
  const said = w.job();
  assert.equal(said.status, 'failed');
  assert.equal(said.summary, 'the backup failed: the store was not found');
  assert.equal(said.stderr, '');
  allThere(w, proven);
  allThere(w, [failed[2]], 'failed');
  assert.deepEqual([left(w, failed[0], 'failed'), left(w, failed[1], 'failed')], [[], []]);
});

test('the result of a failed backup or proof tells its causes apart', () => {
  const missing = world();
  fs.rmSync(path.join(missing.store, 'engram.db'));
  const corrupt = world();
  fs.writeFileSync(path.join(corrupt.store, 'engram.db'), 'garbage '.repeat(900));
  assert.notEqual(missing.job().summary, corrupt.job().summary);
  const cause = (env) => world().job(env).summary.replace(/engram-[\d-]+\.db/, '<db>');
  const noEngram = cause({ KAIZEN_ENGRAM_BIN: path.join(ROOT, 'none', 'engram.exe') });
  const engramFails = cause({ FAKE_ENGRAM_FAIL: '1' });
  assert.notEqual(noEngram, engramFails);
  assert.doesNotMatch(engramFails, /secret-engram-text/);
});

test('a folder with no drive is refused on Windows, and a drive is no full path elsewhere', () => {
  const w = world();
  for (const value of WINDOWS ? ['/c/Backups', '\\Backups'] : ['C:\\Backups']) {
    const r = w.run(['--check'], { [VARIABLE]: value });
    assert.equal(r.status, 1, value);
    assert.equal(r.stdout, `${value} is not a full path\n`);
  }
});

test('with no folder, a folder given by a short name, or one in the store, the job fails and writes nothing', () => {
  const w = world();
  link(w.store, path.join(w.root, 'way'));
  const before = snapshot(w.root);
  for (const [value, why] of [
    [undefined, `${VARIABLE} is not set`],
    ['  ', `${VARIABLE} is not set`],
    ['backups', 'backups is not a full path'],
    [path.join(w.store, 'b'), `${path.join(w.store, 'b')} is inside the store`],
    [path.join(w.root, 'way', 'b'), `${path.join(w.root, 'way', 'b')} is inside the store`],
  ]) {
    const r = w.run([], { [VARIABLE]: value });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.slice('RESULT '.length)), { status: 'failed', summary: why, named: [], artifact: null });
  }
  assert.deepEqual(snapshot(w.root), before);
});

test('a file this job did not make is never touched', () => {
  const w = world();
  const proven = removable(w);
  const ours = (name, over) => ({ by: 'kaizen-daily', backup: name, sha256: sha(`backup of ${new Date(monthsAgo(20, 1)).toISOString()}`), at: 'x', ...over });
  // Each is older than every rule keeps, so only its mark protects it.
  let i = 0;
  const other = (kind = null) => old(w.dir, monthsAgo(20 + i++, 1), kind);
  const unmarked = other(); // as a backup made by hand
  const marks = [
    (name) => '{ half',
    (name) => 'null',
    (name) => ours(name, { by: 'someone', sha256: JSON.parse(fs.readFileSync(path.join(w.dir, `${name}.manifest.json`))).sha256 }),
    (name) => ours('engram-other.db', { sha256: JSON.parse(fs.readFileSync(path.join(w.dir, `${name}.manifest.json`))).sha256 }),
    (name) => ours(name, { sha256: sha('something else') }),
  ];
  const wrong = marks.flatMap((mark) => ['proof', 'failed'].map((kind) => {
    const name = other();
    put(path.join(w.dir, `${name}.${kind}.json`), mark(name));
    return name;
  }));
  const noManifest = other('proof');
  fs.rmSync(path.join(w.dir, `${noManifest}.manifest.json`));
  // A backup that is a link, and a mark that is a folder.
  const linked = other('proof');
  fs.rmSync(path.join(w.dir, linked));
  link(w.store, path.join(w.dir, linked));
  const folderMark = other();
  fs.mkdirSync(path.join(w.dir, `${folderMark}.proof.json`));
  // Two marks: the proof wins over the failure.
  const both = old(w.dir, monthsAgo(1, 1), 'failed');
  put(path.join(w.dir, `${both}.proof.json`), '{ half');
  old(w.dir, monthsAgo(1, 2), 'failed');
  // Gone backup, but the manifest is not the one the mark names.
  const stranger = other('proof');
  fs.rmSync(path.join(w.dir, stranger));
  put(path.join(w.dir, `${stranger}.manifest.json`), { sha256: sha('another') });
  put(path.join(w.dir, '.engram-1234.partial'), 'half a backup');
  put(path.join(w.dir, 'notes.txt'), 'mine');
  put(path.join(w.dir, 'deeper', 'engram-1.db.proof.json'), { by: 'kaizen-daily', backup: 'engram-1.db' });
  const names = new Set([unmarked, ...wrong, noManifest, linked, folderMark, both, stranger, '.engram-1234.partial', 'notes.txt', 'deeper']);
  const untouched = () => Object.fromEntries(Object.entries(snapshot(w.dir))
    .filter(([file]) => [...names].some((n) => path.relative(w.dir, file).startsWith(n))));
  const before = untouched();
  assert.deepEqual(provenBackups(w.dir).map((b) => path.basename(b.file)).sort(), [...proven].sort());
  const said = w.job();
  assert.equal(said.status, 'ok', said.summary);
  assert.match(said.summary, /; 15 kept, 1 removed$/);
  assert.deepEqual(untouched(), before);
});

test('a failed mark whose name differs from the proof only in case removes no proven backup', () => {
  const w = world();
  const proven = old(w.dir, monthsAgo(3, 1));
  const upper = proven.toUpperCase();
  const { sha256 } = JSON.parse(fs.readFileSync(path.join(w.dir, `${proven}.manifest.json`), 'utf8'));
  put(path.join(w.dir, `${upper}.failed.json`), { by: 'kaizen-daily', backup: upper, sha256, at: 'x' });
  // A newer failed one, so the older of the two is the one that goes.
  old(w.dir, monthsAgo(1, 1), 'failed');
  fs.rmSync(path.join(w.store, 'engram.db'));
  w.job();
  assert.deepEqual(left(w, proven), filesOf(proven));
});

test('a mark counts only with a SHA-256 of 64 hexadecimal digits, the one of the manifest', () => {
  const w = world();
  const proven = removable(w);
  // Each is older than every rule keeps, and its mark and manifest agree.
  const forged = ['', 'abc', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)].map((sha256, i) => {
    const name = old(w.dir, monthsAgo(20 + i, 1));
    for (const suffix of ['.manifest.json', '.proof.json']) {
      const file = path.join(w.dir, `${name}${suffix}`);
      put(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), sha256 });
    }
    return name;
  });
  assert.deepEqual(provenBackups(w.dir).map((b) => path.basename(b.file)).sort(), [...proven].sort());
  assert.equal(w.job().status, 'ok');
  for (const name of forged) assert.deepEqual(left(w, name), filesOf(name), name);
});

test('the proven backups are not listed when the system does not let a mark or manifest be read', () => {
  const w = world();
  const [first, second] = [1, 2].map((day) => old(w.dir, monthsAgo(1, day)));
  const real = fs.readFileSync;
  for (const [suffix, code] of [['.proof.json', 'EPERM'], ['.manifest.json', 'EIO'], ['.proof.json', 'ENOENT'], ['.manifest.json', 'ENOTDIR']]) {
    const read = mock.method(fs, 'readFileSync', (p, ...rest) => {
      if (String(p).endsWith(`${second}${suffix}`)) throw Object.assign(new Error('refused'), { code });
      return real(p, ...rest);
    });
    try {
      // A file that is not there is no failure of the system: its backup is just not proven.
      if (code === 'ENOENT' || code === 'ENOTDIR') assert.deepEqual(provenBackups(w.dir).map((b) => path.basename(b.file)), [first]);
      else assert.throws(() => provenBackups(w.dir), (e) => e.code === code && e.mark === `${second}.proof.json`);
    } finally {
      read.mock.restore();
    }
  }
});

test('a restore folder left by a killed run is removed and the run passes', () => {
  const w = world();
  put(path.join(w.restore, 'engram.db'), 'a copy of private memory');
  const said = w.job();
  assert.equal(said.status, 'ok', said.summary);
  assert.equal(fs.existsSync(w.restore), false);
});

test('a restore folder left by a killed run is removed even when the job cannot start', () => {
  const w = world();
  put(path.join(w.restore, 'engram.db'), 'a copy of private memory');
  assert.equal(w.job({ [VARIABLE]: undefined }).summary, `${VARIABLE} is not set`);
  assert.equal(fs.existsSync(w.restore), false);
});

test('a store or a backup folder inside the restore folder is refused, and nothing of it is removed', () => {
  for (const variable of ['ENGRAM_DATA_DIR', VARIABLE]) {
    const w = world();
    const held = path.join(w.restore, 'held');
    put(path.join(held, 'engram.db'), 'the only copy');
    const before = snapshot(w.restore);
    const said = w.job({ [variable]: held });
    assert.equal(said.status, 'failed', variable);
    assert.equal(said.summary, `${w.restore} holds the store or the backup folder`);
    assert.deepEqual(snapshot(w.restore), before);
  }
});

test('a link in the place of the restore folder is not followed: failed, and no backup is made', () => {
  const w = world();
  const elsewhere = path.join(w.root, 'elsewhere');
  put(path.join(elsewhere, 'keep.txt'), 'mine');
  link(elsewhere, w.restore);
  const said = w.job();
  assert.equal(said.status, 'failed');
  assert.equal(said.summary, `${w.restore} is a link`);
  assert.deepEqual(fs.readdirSync(elsewhere), ['keep.txt']);
  assert.equal(fs.lstatSync(w.restore).isSymbolicLink(), true);
  assert.deepEqual(w.list(), []);
});

test('a store or a backup folder that cannot be examined does not stop the removal of the restore folder, and is still refused', () => {
  for (const name of ['backups', 'store']) {
    const w = world();
    put(path.join(w.restore, 'engram.db'), 'a copy of private memory');
    const why = `${w.dir} cannot be used: EPERM`;
    assert.equal(w.job({}, breakFs('statSync', name)).summary, why, name);
    assert.equal(fs.existsSync(w.restore), false, name);
    assert.deepEqual(checked(w, [], {}, breakFs('statSync', name)), { code: 1, out: why, err: '' }, name);
  }
});

test('what cannot be examined and lies in the restore folder by its path is still not removed', () => {
  const w = world();
  const held = path.join(w.restore, 'held');
  put(path.join(held, 'engram.db'), 'the only copy');
  const before = snapshot(w.restore);
  // Not even its real path can be told.
  const said = w.job({ [VARIABLE]: held }, preload(`import fs from 'node:fs';
const real = fs.realpathSync.native;
fs.realpathSync.native = (p) => { if (String(p).endsWith('held')) throw Object.assign(new Error('refused'), { code: 'EPERM' }); return real(p); };`));
  assert.equal(said.status, 'failed');
  assert.ok(said.summary.includes(`${w.restore} holds the store or the backup folder`), said.summary);
  assert.deepEqual(snapshot(w.restore), before);
});

test('a restore folder that cannot be removed is a failure that names it, at the start and at the end', () => {
  for (const [allowed, backups] of [[0, 0], [1, 1]]) {
    const w = world();
    const proven = removable(w);
    const said = w.job({}, breakFs('rmSync', RESTORE, allowed));
    assert.equal(said.status, 'failed');
    assert.equal(said.summary, `${w.restore} could not be removed (EPERM)`);
    assert.equal(w.list().length, (15 + backups) * 3);
    allThere(w, proven);
  }
});

test('a removal that fails is a failure that names the file, and the backup keeps its manifest and mark', () => {
  const w = world();
  const proven = removable(w);
  const said = w.job({}, breakFs('rmSync', proven[1]));
  assert.equal(said.status, 'failed');
  assert.equal(said.summary, `could not remove ${proven[1]}`);
  assert.deepEqual(said.named, [path.join(w.dir, proven[1])]);
  assert.equal(fs.existsSync(said.artifact), true);
  allThere(w, proven);
});

test('a removal that stops half way is finished by the next run', () => {
  const w = world();
  const proven = removable(w);
  const said = w.job({}, breakFs('rmSync', `${proven[1]}.manifest.json`));
  assert.equal(said.status, 'failed');
  assert.equal(said.summary, `could not remove ${proven[1]}.manifest.json`);
  assert.deepEqual(left(w, proven[1]), filesOf(proven[1]).slice(1));
  const only = old(w.dir, monthsAgo(4, 1));
  fs.rmSync(path.join(w.dir, only));
  fs.rmSync(path.join(w.dir, `${only}.manifest.json`));
  assert.equal(w.job().status, 'ok');
  assert.deepEqual([left(w, proven[1]), left(w, only)], [[], []]);
});

test('what finishes a half-done removal takes the manifest and the mark, never a file that is now at the name of the backup', () => {
  const w = world();
  const name = old(w.dir, monthsAgo(4, 1));
  const file = path.join(w.dir, name);
  fs.rmSync(file);
  // The file comes back right after the listing saw that it was not there.
  const said = w.job({}, preload(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.lstatSync; let done = false;
fs.lstatSync = (p, ...rest) => {
  if (!done && String(p).endsWith(${JSON.stringify(`${name}.manifest.json`)})) { done = true; fs.writeFileSync(${JSON.stringify(file)}, 'moved back'); }
  return real(p, ...rest);
};
syncBuiltinESMExports();`));
  assert.equal(said.status, 'ok', said.summary);
  assert.equal(fs.readFileSync(file, 'utf8'), 'moved back');
  assert.deepEqual(left(w, name), [name]);
});

for (const [suffix, code] of [['.proof.json', 'EBUSY'], ['.manifest.json', 'EPERM']]) {
  test(`a new backup whose ${suffix} cannot be read after its proof (${code}) is failed, says so and keeps its path`, () => {
    const w = world();
    const proven = removable(w);
    // Refused only from the moment the proof is recorded, so the listing after it is the first to meet it.
    const said = w.job({}, preload(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const write = fs.writeFileSync; const read = fs.readFileSync; let held;
fs.writeFileSync = (p, ...rest) => {
  write(p, ...rest);
  if (String(p).endsWith('.proof.json')) held = String(p).slice(0, -'.proof.json'.length) + '${suffix}';
};
fs.readFileSync = (p, ...rest) => { if (String(p) === held) throw Object.assign(new Error('refused'), { code: '${code}' }); return read(p, ...rest); };
syncBuiltinESMExports();`));
    assert.equal(said.status, 'failed', suffix);
    assert.equal(said.summary, `the new backup could not be read after its proof (${code})`, suffix);
    const made = w.list().filter((f) => f.endsWith('.db') && !proven.includes(f));
    assert.equal(made.length, 1, suffix);
    assert.equal(said.artifact, path.join(w.dir, made[0]), suffix);
    allThere(w, [...proven, made[0]]);
  });
}

test('a new backup that is gone or cut short after its proof is failed, and no proven backup is removed', () => {
  for (const change of ['fs.rmSync(file)', 'fs.truncateSync(file, 1)']) {
    const w = world();
    const proven = removable(w);
    const said = w.job({}, preload(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.writeFileSync;
fs.writeFileSync = (p, ...rest) => {
  real(p, ...rest);
  if (String(p).endsWith('.proof.json')) { const file = String(p).slice(0, -'.proof.json'.length); ${change}; }
};
syncBuiltinESMExports();`));
    assert.equal(said.status, 'failed', change);
    assert.equal(said.summary, 'the new backup is not in the folder any more', change);
    assert.equal(said.artifact, null, change);
    allThere(w, proven);
  }
});

test('a mark that cannot be written is a failure and nothing is removed', () => {
  for (const [env, ends, why] of [
    [{}, '.proof.json', /^the proof of engram-[\d-]+\.db could not be recorded \(EPERM\)$/],
    [{ FAKE_ENGRAM_FAIL: '1' }, '.failed.json', /^the restore proof of engram-[\d-]+\.db failed: Engram could not read the restored copy \(exit 3\), and could not be recorded \(EPERM\)$/],
  ]) {
    const w = world();
    const proven = removable(w);
    const said = w.job(env, breakFs('writeFileSync', ends));
    assert.equal(said.status, 'failed');
    assert.match(said.summary, why);
    assert.equal(said.artifact, null);
    allThere(w, proven);
    assert.equal(w.list().length, 15 * 3 + 2);
  }
});

test('a folder that cannot be listed is a failure', () => {
  const w = world();
  const proven = removable(w);
  const said = w.job({}, breakFs('readdirSync', 'backups'));
  assert.equal(said.status, 'failed');
  assert.equal(said.summary, 'the old backups could not be listed (EPERM)');
  allThere(w, proven);
});

test('a mark or a manifest that cannot be read leaves its backup alone', () => {
  for (const suffix of ['.proof.json', '.manifest.json']) {
    const w = world();
    const proven = removable(w);
    const said = w.job({}, breakFs('readFileSync', `${proven[1]}${suffix}`));
    assert.equal(said.status, 'ok', said.summary);
    allThere(w, proven);
  }
});

test('the manifest of the new backup that cannot be read is a failure, and the backup gets no mark', () => {
  const w = world();
  const proven = removable(w);
  // Every manifest read of the job fails; the backup tool, a process of its own, reads as usual.
  const said = w.job({}, breakFs('readFileSync', '.manifest.json'));
  assert.equal(said.status, 'failed');
  assert.match(said.summary, /^the manifest of engram-[\d-]+\.db cannot be read$/);
  assert.equal(w.list().filter((f) => /\.(proof|failed)\.json$/.test(f)).length, 15);
  allThere(w, proven);
});

// The backup tool replaced by one that answers as told, beside a copy of the job.
const CHECKOUT = path.join(ROOT, 'checkout');
const ODD = put(path.join(CHECKOUT, 'tools', 'daily', 'backup-job.mjs'), fs.readFileSync(JOB, 'utf8'));
put(path.join(CHECKOUT, 'tools', 'engram-backup', 'engram-backup.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [command, a, b] = process.argv.slice(2);
const how = JSON.parse(process.env.FAKE_TOOL);
if (command === 'backup') {
  const file = path.join(how.outside ?? b, 'engram-20260101-000000.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  fs.writeFileSync(file + '.manifest.json', JSON.stringify({ createdAt: new Date().toISOString(), size: 1, sha256: 'a'.repeat(64) }));
  console.log(how.backup ?? 'backup: ' + file);
  process.exitCode = how.backupExit ?? 0;
} else {
  if (how.kill) process.kill(process.pid, 'SIGKILL');
  console.log(how.verify ?? 'VERIFY OK');
}
`);

test('a tool that names no new backup in the folder, or proves nothing, is never read as success', () => {
  const unnamed = /^the backup tool named no new backup in the folder$/;
  const outside = path.join(ROOT, 'outside');
  const cases = [
    [{ backup: 'done' }, unnamed, 0],
    [{ outside }, unnamed, 0],
    [{ backup: `backup: ${path.join(ROOT, 'nowhere', 'engram.db')}` }, unnamed, 0],
    [{ backupExit: 2 }, /^the backup failed: the backup tool ended with exit 2$/, 0],
    // A proof that ended by itself without its verdict is a failed one, whatever its exit.
    [{ verify: 'counts: match the manifest' }, /^the restore proof of engram-20260101-000000\.db failed: the backup tool ended with exit 0$/, 1],
    // A proof that did not end by itself says nothing about the backup: no mark, so it is never removed.
    [{ kill: true }, /^the restore proof of engram-20260101-000000\.db failed: the backup tool ended with (signal SIGKILL|exit 1)$/, WINDOWS ? 1 : 0],
  ];
  for (const [how, why, marks] of cases) {
    const w = world();
    const proven = removable(w);
    const said = w.job({ FAKE_TOOL: JSON.stringify(how) }, [], ODD);
    assert.equal(said.status, 'failed', JSON.stringify(how));
    assert.match(said.summary, why, JSON.stringify(how));
    assert.equal(w.list().filter((f) => f.endsWith('.failed.json')).length, marks, JSON.stringify(how));
    assert.equal(w.list().filter((f) => f.endsWith('.proof.json')).length, 15, JSON.stringify(how));
    allThere(w, proven);
  }
});

test('a tool that cannot be started is a failure', () => {
  const w = world();
  const proven = removable(w);
  const said = w.job({}, preload(`import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
cp.spawnSync = () => ({ error: Object.assign(new Error('secret-engram-text'), { code: 'ENOENT' }), status: null }); syncBuiltinESMExports();`));
  assert.equal(said.status, 'failed');
  assert.equal(said.summary, 'the backup failed: the backup tool ended with ENOENT');
  allThere(w, proven);
});

// ---- the check ----

const checked = (w, args = [], env = {}, nodeArgs = []) => {
  const r = w.run(['--check', ...args], env, nodeArgs);
  return { code: r.status, out: r.stdout.trimEnd(), err: r.stderr };
};

test('--check is OK for a folder that exists or can be made, and creates nothing', () => {
  const w = world();
  fs.mkdirSync(w.dir);
  const before = snapshot(w.root);
  for (const value of [w.dir, path.join(w.root, 'not', 'yet')]) {
    assert.deepEqual(checked(w, [], { [VARIABLE]: value }), { code: 0, out: 'BACKUP DIR OK', err: '' }, value);
  }
  assert.deepEqual(snapshot(w.root), before);
});

test('--check names what is wrong with the folder, one line, exit 1', () => {
  const w = world();
  const file = put(path.join(w.root, 'file'), 'x');
  link(w.store, path.join(w.root, 'way'));
  link(path.join(w.root, 'removed'), path.join(w.root, 'dangling'));
  const before = snapshot(w.root);
  for (const [value, line] of [
    [undefined, `${VARIABLE} is not set`],
    ['backups', 'backups is not a full path'],
    [w.store, `${w.store} is inside the store`],
    [path.join(w.root, 'way', 'new'), `${path.join(w.root, 'way', 'new')} is inside the store`],
    [path.join(file, 'new'), `${file} is not a folder`],
    [file, `${file} is not a folder`],
    [path.join(w.root, 'dangling'), `${path.join(w.root, 'dangling')} cannot be used: ENOENT`],
    [w.restore, `${w.restore} holds the store or the backup folder`],
    [path.join(w.restore, 'b'), `${w.restore} holds the store or the backup folder`],
  ]) {
    assert.deepEqual(checked(w, [], { [VARIABLE]: value }), { code: 1, out: line, err: '' }, String(value));
  }
  assert.deepEqual(checked(w, [], {}, breakFs('accessSync', 'w' + worlds)), { code: 1, out: `${w.dir} cannot be used: EPERM`, err: '' });
  assert.deepEqual(snapshot(w.root), before);
});

const settings = (w, profile, env) => put(path.join(w.home, profile, 'settings.json'), { env: { OTHER_TOKEN: 'secret-settings-value', ...env } });

test('--check --profiles is OK when both profiles name the same usable folder, and reads no environment value', () => {
  const w = world();
  settings(w, '.claude', { [VARIABLE]: w.dir });
  const worker = settings(w, '.claude-worker', { [VARIABLE]: `${w.dir}${path.sep}` });
  assert.deepEqual(checked(w, ['--profiles'], { [VARIABLE]: undefined }), { code: 0, out: 'BACKUP DIR OK 2', err: '' });
  fs.writeFileSync(worker, `\uFEFF${fs.readFileSync(worker, 'utf8')}`);
  assert.deepEqual(checked(w, ['--profiles'], { [VARIABLE]: w.store }), { code: 0, out: 'BACKUP DIR OK 2', err: '' });
});

test('--check --profiles names each problem and prints no other value of a settings file', () => {
  const w = world();
  const main = path.join(w.home, '.claude', 'settings.json');
  const worker = path.join(w.home, '.claude-worker', 'settings.json');
  const run = () => {
    const r = checked(w, ['--profiles']);
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.out + r.err, /secret|OTHER_TOKEN/);
    return r.out.split('\n');
  };
  assert.deepEqual(run(), [`${main}: cannot be read (ENOENT)`, `${worker}: cannot be read (ENOENT)`]);
  settings(w, '.claude', { [VARIABLE]: w.dir });
  put(worker, '{ "env": { "OTHER_TOKEN": "secret-settings-value", ');
  assert.deepEqual(run(), [`${worker}: cannot be read (invalid JSON)`]);
  for (const env of [{}, { [VARIABLE]: '' }, { [VARIABLE]: 12345 }]) {
    settings(w, '.claude-worker', env);
    assert.deepEqual(run(), [`${worker}: ${VARIABLE} is not set in its env block`], JSON.stringify(env));
  }
  settings(w, '.claude-worker', { [VARIABLE]: path.join(w.root, 'second') });
  assert.deepEqual(run(), [`the two profiles name different folders: ${w.dir} and ${path.join(w.root, 'second')}`]);
  for (const profile of ['.claude', '.claude-worker']) settings(w, profile, { [VARIABLE]: path.join(w.store, 'b') });
  assert.deepEqual(run(), [`${path.join(w.store, 'b')} is inside the store`]);
});

test('a wrong argument is a usage error, exit 2, and nothing runs', () => {
  const w = world();
  for (const args of [['--x'], ['--profiles'], ['--home'], ['--check', '--home', '--profiles'], ['run']]) {
    const r = w.run(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^usage: node tools\/daily\/backup-job\.mjs /);
  }
  assert.deepEqual(w.list(), []);
});
