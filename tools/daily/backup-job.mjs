#!/usr/bin/env node
// The daily backup of the Engram store: makes a backup with tools/engram-backup, proves it with a restore in a folder of its
// own, marks it, and removes the older backups this job made that no rule keeps. See README.md in this folder.
//
// Usage: node tools/daily/backup-job.mjs [--home <dir>]
//        node tools/daily/backup-job.mjs --check [--profiles] [--home <dir>]
// The job prints `RESULT {json}` and exits 0, failed or not. --check exits 0 when the backup folder can be used, 1 when it
// cannot. 2 usage error.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: node tools/daily/backup-job.mjs [--home <dir>] | --check [--profiles] [--home <dir>]';
const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'engram-backup', 'engram-backup.mjs');
const VARIABLE = 'KAIZEN_ENGRAM_BACKUP_DIR';
const BY = 'kaizen-daily';
const RESTORE = 'kaizen-daily-restore';
const PROVEN = '.proof.json';
const FAILED = '.failed.json';
const KEEP_NEWEST = 14;
const KEEP_MONTHS = 12;

// A failure of the job, with the words its result carries.
class Refused extends Error {}

const storeDir = (home) => path.resolve(process.env.ENGRAM_DATA_DIR?.trim() || path.join(home, '.engram'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

function lstatOrNull(file) {
  try { return fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

// A file itself, not a link to one.
const plain = (file) => lstatOrNull(file)?.isFile() === true;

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

// Whether child is parent or lies inside it, by real paths.
export function inside(child, parent) {
  const text = (p) => (process.platform === 'win32' ? realPath(p).toLowerCase() : realPath(p));
  const rel = path.relative(text(parent), text(child));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const same = (a, b) => inside(a, b) && inside(b, a);

// Why `value` cannot be the backup folder, or null. Nothing is created: a folder that is not there yet needs a nearest
// existing parent that is a folder this user may write to.
function folderProblem(value, store) {
  if (!value) return `${VARIABLE} is not set`;
  // A short name would be read from whatever folder the process is in.
  if (!path.isAbsolute(value)) return `${value} is not a full path`;
  try {
    if (inside(value, store)) return `${value} is inside the store`;
    let head = path.resolve(value);
    while (!lstatOrNull(head) && path.dirname(head) !== head) head = path.dirname(head);
    if (!fs.statSync(head).isDirectory()) return `${head} is not a folder`;
    fs.accessSync(head, fs.constants.W_OK);
  } catch (e) {
    return `${value} cannot be used: ${e.code ?? 'error'}`;
  }
  return null;
}

// What the marks in `dir` say, newest first. A mark counts only when it parses, is ours, names the file beside it and has the
// sha256 of that file's manifest, and when backup and mark are plain files. Everything else is not listed, so it is never
// touched. `halfRemoved` holds our marks whose backup is gone: a run stopped while removing it.
function marked(dir) {
  const lists = { [PROVEN]: [], [FAILED]: [], halfRemoved: [] };
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const name of names) {
    const kind = [PROVEN, FAILED].find((suffix) => name.endsWith(suffix));
    if (!kind) continue;
    const backup = name.slice(0, -kind.length);
    // A backup with a proof beside it is never removed as a failed one.
    if (kind === FAILED && names.includes(`${backup}${PROVEN}`)) continue;
    const file = path.join(dir, backup);
    const mark = path.join(dir, name);
    const manifestFile = `${file}.manifest.json`;
    try {
      if (!plain(mark)) continue;
      const said = readJson(mark);
      if (said.by !== BY || said.backup !== backup || typeof said.sha256 !== 'string') continue;
      const found = lstatOrNull(file);
      const manifest = plain(manifestFile) ? readJson(manifestFile) : null;
      if (manifest && manifest.sha256 !== said.sha256) continue;
      if (!found) {
        if (manifest || !lstatOrNull(manifestFile)) lists.halfRemoved.push({ file, mark });
        continue;
      }
      const createdAt = Date.parse(manifest?.createdAt);
      if (found.isFile() && Number.isFinite(createdAt)) lists[kind].push({ file, mark, createdAt, sha256: said.sha256 });
    } catch { /* what cannot be read does not count */ }
  }
  const newestFirst = (a, b) => b.createdAt - a.createdAt;
  return { proven: lists[PROVEN].sort(newestFirst), failed: lists[FAILED].sort(newestFirst), halfRemoved: lists.halfRemoved };
}

// The backups of `dir` that passed their proof, newest first: [{ file, mark, createdAt, sha256 }].
export const provenBackups = (dir) => marked(dir).proven;

// The proven backups that no rule keeps. Kept: the newest 14, and the oldest of each of this month and the 11 before, by the
// local time of this machine. A month ahead of `now` (a clock that was wrong) is kept too.
export function expired(backups, now) {
  const month = (at) => { const d = new Date(at); return d.getFullYear() * 12 + d.getMonth(); };
  const newestFirst = [...backups].sort((a, b) => b.createdAt - a.createdAt);
  const first = new Map(newestFirst.map((b) => [month(b.createdAt), b])); // the last one set is the oldest
  const oldestMonth = month(now) - (KEEP_MONTHS - 1);
  return newestFirst.slice(KEEP_NEWEST).filter((b) => month(b.createdAt) < oldestMonth || first.get(month(b.createdAt)) !== b);
}

// The backup first and its mark last: a run that stops in the middle leaves the mark, and a later run finishes. Returns the
// path that could not be removed, or null.
function remove({ file, mark }) {
  for (const target of [file, `${file}.manifest.json`, mark]) {
    try { fs.rmSync(target, { force: true }); } catch { return target; }
  }
  return null;
}

// After an ok run every rule applies; after a failed one no proven backup is removed. `made` is the backup of this run, which
// stays whatever its date says.
function prune(dir, ok, made, now) {
  const { proven, failed, halfRemoved } = marked(dir);
  const old = ok ? expired(proven, now).filter((b) => path.basename(b.file) !== path.basename(made)) : [];
  const stuck = [];
  let stays = proven.length;
  let removed = 0;
  for (const backup of [...old, ...failed.slice(1), ...halfRemoved]) {
    const target = remove(backup);
    if (target) stuck.push(target);
    else if (!halfRemoved.includes(backup)) {
      removed++;
      if (old.includes(backup)) stays--;
    }
  }
  return { stays, removed, stuck };
}

// Removes the restore folder, which holds a copy of private memory. A link in its place is not followed, and nothing is
// removed when one of `guarded` (the store, the backup folder) is in it. Returns why it is still there, or null.
function clearRestore(folder, guarded) {
  try {
    if (lstatOrNull(folder)?.isSymbolicLink()) return `${folder} is a link`;
    if (guarded.some((dir) => dir && inside(dir, folder))) return `${folder} holds the store or the backup folder`;
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    return `${folder} could not be removed (${e.code ?? 'error'})`;
  }
  return null;
}

// One command of the backup tool. Its stderr is passed on for a run by hand; it never goes into the result.
function tool(args, env) {
  const r = spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', env, windowsHide: true });
  if (r.stderr) process.stderr.write(r.stderr);
  return r;
}

const ending = (r) => r.error?.code ?? (r.signal ? `signal ${r.signal}` : `exit ${r.status}`);

// A new backup in `dir`, proven and marked: { file, size }. Throws Refused otherwise.
function backUp(dir, env, restore, now) {
  const made = tool(['backup', '--out', dir], env);
  if (made.status !== 0) throw new Refused(`the backup failed (${ending(made)})`);
  const file = /^backup: (.+?)\r?$/m.exec(made.stdout)?.[1];
  if (!file || !plain(file) || !same(path.dirname(file), dir)) throw new Refused('the backup tool named no new backup in the folder');
  const name = path.basename(file);
  let manifest;
  try { manifest = readJson(`${file}.manifest.json`); } catch { /* said below */ }
  if (typeof manifest?.sha256 !== 'string') throw new Refused(`the manifest of ${name} cannot be read`);
  const proof = tool(['verify', file, '--target', restore], env);
  const passed = proof.status === 0 && /^VERIFY OK\r?$/m.test(proof.stdout);
  const why = passed ? null : `the restore proof of ${name} failed (${ending(proof)})`;
  // A proof that did not end by itself says nothing about the backup: it gets no mark, so it is never removed.
  if (passed || proof.status > 0) {
    const mark = { by: BY, backup: name, sha256: manifest.sha256, at: new Date(now).toISOString() };
    try {
      fs.writeFileSync(`${file}${passed ? PROVEN : FAILED}`, `${JSON.stringify(mark)}\n`, { flag: 'wx' });
    } catch (e) {
      const lost = `could not be recorded (${e.code ?? 'error'})`;
      throw new Refused(why ? `${why}, and ${lost}` : `the proof of ${name} ${lost}`);
    }
  }
  if (why) throw new Refused(why);
  return { file, size: manifest.size };
}

// The fields of the result of one run.
function runJob(home, now = Date.now()) {
  const result = (status, summary, named = [], artifact = null) => ({ status, summary, named, artifact });
  const dir = process.env[VARIABLE]?.trim();
  const store = storeDir(home);
  const restore = path.join(os.tmpdir(), RESTORE);
  const why = [];
  let made;
  // Before anything else: a run that was killed can have left a copy of the memory there.
  const blocked = clearRestore(restore, [store, dir]);
  if (blocked) why.push(blocked);
  const problem = folderProblem(dir, store);
  if (problem) return result('failed', [problem, ...why].join('; '));
  if (!blocked) {
    try {
      made = backUp(dir, { ...process.env, ENGRAM_DATA_DIR: store }, restore, now);
    } catch (e) {
      why.push(e instanceof Refused ? e.message : `the job could not do its work (${e.code ?? 'error'})`);
    }
    const still = clearRestore(restore, [store, dir]);
    if (still) why.push(still);
  }
  let pruned;
  try {
    pruned = prune(dir, why.length === 0, made?.file, now);
  } catch (e) {
    why.push(`the old backups could not be listed (${e.code ?? 'error'})`);
  }
  const stuck = pruned?.stuck ?? [];
  if (stuck.length) why.push(`could not remove ${stuck.map((f) => path.basename(f)).join(', ')}`);
  if (why.length) return result('failed', why.join('; '), stuck, made?.file ?? null);
  return result('ok', `backup of ${made.size} bytes proven; ${pruned.stays} kept, ${pruned.removed} removed`, [], made.file);
}

// Whether the folder can be used: { code, lines }. With `profiles` the value is the one each profile gives its sessions, and
// nothing else of a settings file is printed.
function check(home, profiles) {
  const store = storeDir(home);
  const problems = [];
  let values = [process.env[VARIABLE]?.trim()];
  if (profiles) {
    values = [];
    for (const profile of ['.claude', '.claude-worker']) {
      const file = path.join(home, profile, 'settings.json');
      try {
        const value = readJson(file).env?.[VARIABLE];
        if (typeof value === 'string' && value.trim()) values.push(value.trim());
        else problems.push(`${file}: ${VARIABLE} is not set in its env block`);
      } catch (e) {
        // The parser message can quote the file.
        problems.push(`${file}: cannot be read (${e.code ?? 'invalid JSON'})`);
      }
    }
  }
  for (const value of new Set(values)) {
    const problem = folderProblem(value, store);
    if (problem) problems.push(problem);
  }
  if (!problems.length && values.length === 2 && !same(...values)) problems.push(`the two profiles name different folders: ${values.join(' and ')}`);
  return problems.length ? { code: 1, lines: problems } : { code: 0, lines: [`BACKUP DIR OK${profiles ? ' 2' : ''}`] };
}

function main(argv) {
  let home = os.homedir();
  let checking = false;
  let profiles = false;
  let bad = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--check') checking = true;
    else if (argv[i] === '--profiles') profiles = true;
    else if (argv[i] === '--home' && argv[i + 1] && !argv[i + 1].startsWith('--')) home = path.resolve(argv[++i]);
    else bad = true;
  }
  if (bad || (profiles && !checking)) {
    console.error(USAGE);
    process.exitCode = 2;
  } else if (checking) {
    const r = check(home, profiles);
    console.log(r.lines.join('\n'));
    process.exitCode = r.code;
  } else {
    console.log(`RESULT ${JSON.stringify(runJob(home))}`);
  }
}

if (path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1] || '').toLowerCase()) main(process.argv.slice(2));
