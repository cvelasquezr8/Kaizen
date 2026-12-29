#!/usr/bin/env node
// The restore drill: restores the newest proven backup of the daily job into a folder of its own, has Engram read the newest
// memory of that backup from there, and says DRILL OK. The live store is never opened. See README.md in this folder.
//
// Usage: node tools/daily/restore-drill.mjs --backup-dir <dir> [--target <dir>] [--home <dir>]
// Exit: 0 after DRILL OK, 1 with one `drill failed:` line on stderr for every other ending.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inside, provenBackups, toolCause } from './backup-job.mjs';

const USAGE = 'usage: node tools/daily/restore-drill.mjs --backup-dir <dir> [--target <dir>] [--home <dir>]';
const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'engram-backup', 'engram-backup.mjs');
const PREFIX = 'kaizen-restore-drill-';
const OPTIONS = new Map([['--backup-dir', 'backupDir'], ['--target', 'target'], ['--home', 'home']]);

// A failure of the drill, with the words its line carries.
class Refused extends Error {}

const reason = (e) => (e instanceof Refused ? e.message : `the drill could not do its work (${e.code ?? 'error'})`);
const ending = (r) => r.error?.code ?? (r.signal ? `signal ${r.signal}` : `exit ${r.status}`);
const fold = (text) => text.replace(/\s+/g, ' ').trim();

function newestBackup(dir) {
  let backups;
  try { backups = provenBackups(dir); } catch (e) {
    throw new Refused(e.mark ? `${e.mark} or its manifest cannot be read (${e.code})` : `${dir} cannot be listed (${e.code ?? 'error'})`);
  }
  if (!backups.length) throw new Refused(`no proven backup in ${dir}`);
  return backups[0].file;
}

// The restore and its proof (SHA-256, integrity, counts, Engram opening the copy) are those of the backup tool.
function restore(file, target, store) {
  const r = spawnSync(process.execPath, [TOOL, 'verify', file, '--target', target],
    { encoding: 'utf8', env: { ...process.env, ENGRAM_DATA_DIR: store }, windowsHide: true });
  if (r.status === 0 && /^VERIFY OK\r?$/m.test(r.stdout)) return;
  throw new Refused(`the restore of ${path.basename(file)} failed: ${toolCause(r)}`);
}

// The SHA-256 and the counts of the manifest. The drill reads them before the restore and again after the read-back: the
// counts it prints are the ones the restore proof compared only when nothing changed them in between.
function counted(file) {
  const name = path.basename(file);
  let sha256;
  let tables;
  try {
    ({ sha256, tables } = JSON.parse(fs.readFileSync(`${file}.manifest.json`, 'utf8')));
  } catch (e) {
    throw new Refused(`the manifest of ${name} cannot be read (${e.code ?? 'invalid JSON'})`);
  }
  if (!Number.isInteger(tables?.observations) || !Number.isInteger(tables?.sessions)) {
    throw new Refused(`the manifest of ${name} does not count observations and sessions`);
  }
  return { sha256, tables };
}

// The newest live memory of the backup file itself, so that the restored folder is asked for something it did not tell.
async function newestMemory(file) {
  let memory;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      memory = db.prepare('SELECT id, title FROM observations WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1').get();
    } finally {
      db.close();
    }
  } catch (e) {
    throw new Refused(`the newest memory of ${path.basename(file)} cannot be read (${e.code ?? 'error'})`);
  }
  if (!memory) throw new Refused('the backup holds no memory to read back');
  return memory;
}

// The binary named by KAIZEN_ENGRAM_BIN, else the first one in an absolute PATH folder, found as the backup tool finds it.
// The current folder is never searched, so a file planted there is not run.
function engramBinary() {
  const named = process.env.KAIZEN_ENGRAM_BIN;
  if (named && /[\\/]/.test(named)) return path.resolve(named);
  const name = named || 'engram';
  const bare = process.platform === 'win32' && !path.extname(name);
  const names = bare ? [`${name}.exe`, `${name}.com`, ...(named ? [named] : [])] : [name];
  const here = process.cwd();
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = entry.replaceAll('"', '');
    if (!path.isAbsolute(dir)) continue;
    try {
      if (inside(dir, here) && inside(here, dir)) continue;
      const found = names.map((n) => path.join(dir, n)).find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
      if (found) return found;
    } catch { /* an entry that cannot be examined, a share that is down, has no binary that could be run */ }
  }
  return null;
}

// Engram may cut a long title, and marks the cut.
function cutTitle(shown, title) {
  const cut = /^(.*?) ?(?:\.\.\.|\u2026)$/.exec(shown)?.[1];
  return cut !== undefined && cut.length >= 40 && title.startsWith(cut);
}

// Engram reads the memory from the restored folder, with nothing that points it elsewhere. What it prints is private memory:
// it is compared here and never passed on.
function readBack(target, { id, title }) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^ENGRAM_/i.test(key)) delete env[key];
  env.ENGRAM_DATA_DIR = target;
  env.ENGRAM_NO_UPDATE_CHECK = '1';
  const bin = engramBinary();
  const args = ['timeline', String(id), '--before', '1', '--after', '1', '--all'];
  const script = /\.m?js$/.test(bin ?? '');
  const r = bin
    ? spawnSync(script ? process.execPath : bin, script ? [bin, ...args] : args,
      { encoding: 'utf8', env, timeout: 120000, maxBuffer: 16 << 20, windowsHide: true })
    : { error: { code: 'ENOENT' } };
  if (r.error || r.status !== 0) throw new Refused(`engram could not read memory #${id} from the restored folder (${ending(r)})`);
  // The line of the memory asked for starts with >>>. A title can span lines and hold <<< itself, so what follows the marker is
  // compared with the title we know; only a cut one has to be read up to the first <<< that ends a line.
  const marker = new RegExp(`^>>> #${id} \\[[^\\]\\r\\n]*\\] `, 'm').exec(r.stdout);
  const rest = marker ? r.stdout.slice(marker.index + marker[0].length) : '';
  const shown = /^([\s\S]*?) <<<\r?$/m.exec(rest)?.[1];
  if (!fold(rest).startsWith(fold(`${title} <<<`)) && (shown === undefined || !cutTitle(fold(shown), fold(title)))) {
    throw new Refused(`engram did not show memory #${id} with its title`);
  }
}

// The line of a drill that passed. Throws otherwise.
async function drill({ backupDir, target: named, home }) {
  const store = path.resolve(process.env.ENGRAM_DATA_DIR?.trim() || path.join(home, '.engram'));
  const temp = os.tmpdir();
  // A link that leads nowhere names no folder a target could be compared with.
  if (named && fs.lstatSync(store, { throwIfNoEntry: false })?.isSymbolicLink() && !fs.existsSync(store)) {
    throw new Refused(`the live store ${store} is a link to a folder that does not exist`);
  }
  // The drill's own folder is new, so it can only be in the store through the temp folder.
  if (named ? inside(named, store) || inside(store, named) : inside(temp, store)) {
    throw new Refused(`${named ?? temp} is, holds or sits in the live store ${store}`);
  }
  const file = newestBackup(backupDir);
  let target = named;
  if (!target) {
    try { target = fs.mkdtempSync(path.join(temp, PREFIX)); } catch (e) { throw new Refused(`no folder could be made in ${temp} (${e.code ?? 'error'})`); }
  }
  const why = [];
  let line;
  try {
    const before = counted(file);
    restore(file, target, store);
    const memory = await newestMemory(file);
    readBack(target, memory);
    if (JSON.stringify(counted(file)) !== JSON.stringify(before)) throw new Refused(`the manifest of ${path.basename(file)} changed while it was drilled`);
    const { tables } = before;
    line = `DRILL OK ${path.basename(file)}: ${tables.observations} observations, ${tables.sessions} sessions, newest #${memory.id}`;
  } catch (e) {
    why.push(reason(e));
  }
  // The folder the drill made holds a copy of private memory; a folder the caller named stays.
  if (!named) {
    try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { why.push(`${target} could not be removed (${e.code ?? 'error'})`); }
  }
  if (why.length) throw new Refused(why.join('; '));
  return line;
}

function parse(argv) {
  const options = { home: os.homedir() };
  for (let i = 0; i < argv.length; i += 2) {
    const key = OPTIONS.get(argv[i]);
    const value = argv[i + 1];
    if (!key || !value || value.startsWith('--')) throw new Refused(USAGE);
    options[key] = path.resolve(value);
  }
  if (!options.backupDir) throw new Refused(USAGE);
  return options;
}

try {
  console.log(await drill(parse(process.argv.slice(2))));
} catch (e) {
  console.error(`drill failed: ${reason(e).replace(/\s*[\r\n]\s*/g, ' ')}`);
  process.exitCode = 1;
}
