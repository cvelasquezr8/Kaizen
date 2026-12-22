#!/usr/bin/env node
// Backs up the Engram store as a SQLite snapshot and drills the restore. The live store is opened read-only;
// a backup is never overwritten and nothing is deleted when a step fails.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const USAGE = 'usage: engram-backup.mjs backup [--out <dir>] | verify <backup> [--target <dir>]';
const NEEDS = 'this tool needs node:sqlite with backup(): Node 22.16.0 or 23.8.0 or later';
const DB = 'engram.db';
const LOCK_WAIT_MS = 5000;
// backup() takes a positive page count; the largest one copies the whole database in a single step.
const ALL_PAGES = 2147483647;

class Failure extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

async function loadSqlite() {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite?.DatabaseSync || !sqlite.backup) throw new Failure(NEEDS);
  return sqlite;
}

const storeDir = () => path.resolve(process.env.ENGRAM_DATA_DIR?.trim() || path.join(os.homedir(), '.engram'));

// The real path of a folder that may not exist yet: links are resolved on the part that does.
function realPath(p) {
  let head = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(head) && path.dirname(head) !== head) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  return path.join(fs.existsSync(head) ? fs.realpathSync.native(head) : head, ...tail);
}

function identity(p) {
  try {
    const s = fs.statSync(p, { bigint: true });
    return s.ino === 0n ? null : `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

// Whether child is parent or lies inside it: by path text, and by the file identity of each folder above child,
// which also catches another name for the same folder (a network share of a local drive, a mount).
function within(child, parent) {
  const text = (p) => (process.platform === 'win32' ? realPath(p).toLowerCase() : realPath(p));
  const rel = path.relative(text(parent), text(child));
  if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return true;
  const wanted = identity(parent);
  if (wanted === null) return false;
  for (let head = realPath(child); ; head = path.dirname(head)) {
    if (identity(head) === wanted) return true;
    if (path.dirname(head) === head) return false;
  }
}

// Read in pieces: a whole-file read stops at 2 GiB.
function sha256(file) {
  const hash = crypto.createHash('sha256');
  const piece = Buffer.alloc(1 << 20);
  const fd = fs.openSync(file, 'r');
  try {
    for (let n = fs.readSync(fd, piece); n > 0; n = fs.readSync(fd, piece)) hash.update(piece.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

// Row counts per table, and per project for every table that has one. Full-text index tables are derived data.
function countRows(db) {
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all();
  const virtual = tables.filter((t) => /^CREATE VIRTUAL/i.test(t.sql)).map((t) => t.name);
  const counts = { tables: {}, projects: {} };
  for (const { name } of tables) {
    if (virtual.some((v) => name === v || name.startsWith(`${v}_`))) continue;
    const id = `"${name.replaceAll('"', '""')}"`;
    counts.tables[name] = db.prepare(`SELECT count(*) AS n FROM ${id}`).get().n;
    if (!db.prepare(`PRAGMA table_info(${id})`).all().some((c) => c.name === 'project')) continue;
    const rows = db.prepare(`SELECT coalesce(project, '') AS p, count(*) AS n FROM ${id} GROUP BY 1 ORDER BY 1`).all();
    counts.projects[name] = Object.fromEntries(rows.map((r) => [r.p, r.n]));
  }
  return counts;
}

// Gives a finished backup its final name, made of the current date and time; a taken name gets a number. A claim
// file keeps two runs from taking the same name. The database is renamed last: its name marks a complete backup.
function publish(dir, partial, partialManifest) {
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  for (let i = 1; ; i++) {
    const file = path.join(dir, `engram-${stamp}${i > 1 ? `-${i}` : ''}.db`);
    const claim = `${file}.claim`;
    try {
      fs.closeSync(fs.openSync(claim, 'wx'));
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      throw e;
    }
    try {
      if (fs.existsSync(file) || fs.existsSync(`${file}.manifest.json`)) continue;
      fs.renameSync(partialManifest, `${file}.manifest.json`);
      fs.renameSync(partial, file);
      return file;
    } finally {
      try {
        fs.unlinkSync(claim);
      } catch {
        // A claim left behind only makes a later run in the same second take the next number.
      }
    }
  }
}

async function runBackup(out) {
  const { DatabaseSync, backup } = await loadSqlite();
  const store = storeDir();
  const source = path.join(store, DB);
  if (!fs.existsSync(source)) throw new Failure(`store not found: ${source}`);
  if (fs.statSync(source).size === 0) throw new Failure(`refused: the store file is empty: ${source}`);
  const dir = path.resolve(out);
  if (within(dir, store)) throw new Failure(`refused: ${out} is inside the live store ${store}`);
  const live = new DatabaseSync(source, { readOnly: true, timeout: LOCK_WAIT_MS });
  const partial = path.join(dir, `.engram-${crypto.randomUUID()}.partial`);
  try {
    // The read transaction pins one snapshot for the whole copy while other sessions keep writing. Taking it first
    // also reports a locked store here: backup() itself retries a locked source without end.
    live.exec('BEGIN');
    if (live.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get().n === 0) {
      throw new Failure(`refused: the store has no tables: ${source}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    await backup(live, partial, { rate: ALL_PAGES });
  } finally {
    live.close();
  }
  // The copy keeps the source's WAL mode; in rollback mode it is one self-contained file that reads without sidecars.
  const copy = new DatabaseSync(partial);
  let counts;
  try {
    copy.exec('PRAGMA journal_mode = DELETE');
    counts = countRows(copy);
  } finally {
    copy.close();
  }
  const manifest = { createdAt: new Date().toISOString(), size: fs.statSync(partial).size, sha256: sha256(partial), ...counts };
  fs.writeFileSync(`${partial}-manifest`, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  const file = publish(dir, partial, `${partial}-manifest`);
  console.log(`backup: ${file}\nsize: ${manifest.size} bytes\nsha256: ${manifest.sha256}`);
}

function checkTarget(target) {
  const store = storeDir();
  if (within(target, store) || within(store, target)) {
    throw new Failure(`refused: ${target} is, contains or sits in the live store ${store}`);
  }
  const temp = os.tmpdir();
  if (!within(target, temp) || within(temp, target)) throw new Failure(`refused: ${target} is not a folder inside the temp folder ${temp}`);
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) throw new Failure(`refused: target ${target} is not empty`);
}

function compare(expected, actual) {
  const differ = [];
  for (const part of ['tables', 'projects']) {
    for (const name of new Set([...Object.keys(expected[part] ?? {}), ...Object.keys(actual[part])])) {
      const want = JSON.stringify(expected[part]?.[name]);
      const got = JSON.stringify(actual[part][name]);
      if (want !== got) differ.push(`${name}${part === 'projects' ? ' per project' : ''} recorded ${want}, restored ${got}`);
    }
  }
  if (differ.length > 0) throw new Failure(`counts differ: ${differ.join('; ')}`);
}

// The binary named by KAIZEN_ENGRAM_BIN, else the first one in an absolute PATH folder. The current folder is never
// searched, so a file planted there is not run.
function engramBinary() {
  const named = process.env.KAIZEN_ENGRAM_BIN;
  if (named && /[\\/]/.test(named)) return path.resolve(named);
  const name = named || 'engram';
  // Windows runs a file by its extension, so a name without one is searched with the executable extensions first.
  const bare = process.platform === 'win32' && !path.extname(name);
  const names = bare ? [`${name}.exe`, `${name}.com`, ...(named ? [named] : [])] : [name];
  const here = identity(process.cwd());
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = entry.replaceAll('"', '');
    if (!path.isAbsolute(dir) || identity(dir) === here) continue;
    for (const name of names) {
      const file = path.join(dir, name);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    }
  }
  return null;
}

// Engram must open the restored copy. It runs on the scratch folder only, with nothing that points it elsewhere
// and with its release check off, so no network is needed.
function engramReads(dir) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^ENGRAM_/i.test(key)) delete env[key];
  env.ENGRAM_DATA_DIR = dir;
  env.ENGRAM_NO_UPDATE_CHECK = '1';
  const bin = engramBinary();
  const script = /\.m?js$/.test(bin ?? '');
  const args = ['projects', 'list'];
  const r = bin && spawnSync(script ? process.execPath : bin, script ? [bin, ...args] : args, { encoding: 'utf8', env, timeout: 120000 });
  if (!bin || r.error?.code === 'ENOENT') {
    throw new Failure(`engram read-back failed: engram not found: ${bin ?? 'not on PATH'} (set KAIZEN_ENGRAM_BIN)`);
  }
  if (r.error || r.status !== 0) {
    const cause = r.error ? r.error.message : r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
    const said = (r.stderr ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    throw new Failure(`engram read-back failed: ${cause}${said ? `: ${said}` : ''}`);
  }
}

function report(counts) {
  console.log(`tables: ${Object.entries(counts.tables).map(([t, n]) => `${t} ${n}`).join(', ')}`);
  const projects = new Set(Object.values(counts.projects).flatMap((p) => Object.keys(p)));
  for (const project of [...projects].sort()) {
    const rows = Object.entries(counts.projects).filter(([, p]) => Object.hasOwn(p, project)).map(([t, p]) => `${t} ${p[project]}`);
    console.log(`project ${project || '(none)'}: ${rows.join(', ')}`);
  }
}

function readManifest(file) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(`${file}.manifest.json`, 'utf8'));
  } catch {
    throw new Failure(`manifest missing or unreadable: ${file}.manifest.json`);
  }
  const section = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const lacking = ['tables', 'projects'].filter((key) => !section(manifest?.[key]));
  if (typeof manifest?.sha256 !== 'string') lacking.unshift('sha256');
  if (lacking.length > 0) throw new Failure(`manifest is incomplete, it lacks ${lacking.join(', ')}: ${file}.manifest.json`);
  return manifest;
}

// Checks the restored copy against the manifest and has Engram open it.
function checkRestored(DatabaseSync, manifest, file, target) {
  const restored = path.join(target, DB);
  fs.copyFileSync(file, restored, fs.constants.COPYFILE_EXCL);
  let counts;
  try {
    const copy = new DatabaseSync(restored, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check);
      if (check.join() !== 'ok') throw new Failure(`integrity check failed on ${restored}: ${check[0].split('\n')[0]}`);
      counts = countRows(copy);
    } finally {
      copy.close();
    }
  } catch (e) {
    if (e instanceof Failure) throw e;
    throw new Failure(`restored copy is not readable: ${restored}: ${e.message}`);
  }
  compare(manifest, counts);
  // The counts result is printed first, so a failed read-back never hides it.
  report(counts);
  console.log('counts: match the manifest');
  engramReads(target);
  console.log('engram read-back: ok');
}

async function runVerify(file, named) {
  const { DatabaseSync } = await loadSqlite();
  if (!fs.existsSync(file)) throw new Failure(`backup not found: ${file}`);
  const manifest = readManifest(file);
  if (sha256(file) !== manifest.sha256) throw new Failure(`SHA-256 of ${file} does not match its manifest`);
  const target = path.resolve(named ?? path.join(os.tmpdir(), `engram-restore-${crypto.randomUUID()}`));
  checkTarget(target);
  fs.mkdirSync(target, { recursive: true });
  try {
    checkRestored(DatabaseSync, manifest, file, target);
  } catch (e) {
    throw new Failure(`${e.message} (restore folder kept: ${target})`);
  }
  // Every check has passed: a folder that cannot be removed is reported and does not change the result.
  let removed = false;
  let left = '';
  if (named === undefined) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed = true;
    } catch (e) {
      left = `\nleft behind: ${target} (${e.code ?? e.message})`;
    }
  }
  console.log(`restored in: ${target}${removed ? ' (removed)' : ''}\nVERIFY OK${left}`);
}

function parse(argv) {
  const [command, ...rest] = argv;
  const usage = () => new Failure(USAGE, 2);
  if (command === 'backup' && rest.length === 2 && rest[0] === '--out') return () => runBackup(rest[1]);
  if (command === 'backup' && rest.length === 0) {
    const dir = process.env.KAIZEN_ENGRAM_BACKUP_DIR?.trim();
    if (!dir) throw new Failure('no destination: pass --out <dir> or set KAIZEN_ENGRAM_BACKUP_DIR', 2);
    return () => runBackup(dir);
  }
  if (command === 'verify' && rest.length === 1) return () => runVerify(rest[0]);
  if (command === 'verify' && rest.length === 3 && rest[1] === '--target') return () => runVerify(rest[0], rest[2]);
  throw usage();
}

try {
  await parse(process.argv.slice(2))();
} catch (e) {
  console.error(`engram-backup: ${String(e.message).replace(/\s*\r?\n\s*/g, ' ')}`);
  process.exitCode = e instanceof Failure ? e.code : 1;
}
