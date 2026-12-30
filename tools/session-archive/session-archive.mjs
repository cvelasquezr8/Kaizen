#!/usr/bin/env node
// Archives one exported session zip into an Item: extracts it into a staging folder under os.tmpdir() (never inside the
// item), redacts secrets in every text file and every name, rescans, copies the clean tree to <item-dir>/archived-sessions/<date>-<slug>/
// and appends one row to archived-sessions/INDEX.md. A file that is momentarily locked (EBUSY, EPERM, EACCES) is retried.
// An export holds the session transcript twice; only <session id>.jsonl, the name transcript readers go by, is kept.
// With --session there is no zip: the transcript and the folder beside it are copied from the running profile.
// `dedupe` removes the second copy from folders archived before that.
//
// Usage: node session-archive.mjs <zip> <item-dir> --slug <slug> --title <title> --id <session-id> --what <text> --outputs <text> [--date YYYY-MM-DD]
//        node session-archive.mjs --session <session id> <item-dir> --slug <slug> --title <title> --what <text> --outputs <text> [--date YYYY-MM-DD]
//        node session-archive.mjs dedupe <archived-sessions folder> [--apply]
// Exit: 0 archived or listed, 1 extraction, link, redaction or index failure (the dated folder is removed, except when the
// rescan still finds a secret: then the staging folder is kept for inspection; a folder that cannot be removed is named as
// LEFTOVER in the one stderr line) or a delete that failed in dedupe, 2 usage error (nothing written).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { configDir } from '../usage/usage-file.mjs';
import { redactCount } from './redact.mjs';

const USAGE = 'usage: node session-archive.mjs <zip> <item-dir> --slug <slug> --title <title> --id <session-id> --what <text> --outputs <text> [--date YYYY-MM-DD]';
const SESSION_USAGE = 'usage: node session-archive.mjs --session <session id> <item-dir> --slug <slug> --title <title> --what <text> --outputs <text> [--date YYYY-MM-DD]';
const DEDUPE_USAGE = 'usage: node session-archive.mjs dedupe <archived-sessions folder> [--apply]';
const REQUIRED = ['slug', 'title', 'id', 'what', 'outputs'];
const TRANSCRIPT_COPY = 'transcript.jsonl';
const BINARY_PROBE = 8192;
const MAX_PASSES = 5;
const CHANGED_WHILE_CHECKING = 'changed while checking';
const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RETRY_WAITS_MS = [100, 200, 400, 800, 1600];

class UsageError extends Error {}
class ArchiveError extends Error {}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const isRealDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;
const isFile = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
const isDir = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// An antivirus scan or indexer can hold a file for a moment (EBUSY, or EPERM/EACCES for the same cause): retry with a
// short wait, then fail with the last error. Every operation passed in must give the same end state when repeated.
function retry(op) {
  for (let i = 0; ; i++) {
    try {
      return op();
    } catch (e) {
      waitForLock(e, i);
    }
  }
}
// Waits before try i + 1 after a lock error; any other error, or a lock that outlasts the tries, is thrown.
function waitForLock(e, i) {
  if (!LOCK_CODES.has(e.code) || i >= RETRY_WAITS_MS.length) throw e;
  sleep(RETRY_WAITS_MS[i]);
}
const isOutside = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
// The file transcript.jsonl is a second copy of: the one other .jsonl beside it, or null when that is not clear.
const mainTranscript = (names) => {
  const others = names.filter((n) => n !== TRANSCRIPT_COPY);
  return names.includes(TRANSCRIPT_COPY) && others.length === 1 ? others[0] : null;
};

function parseArgs(argv) {
  const o = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) { positional.push(argv[i]); continue; }
    const name = argv[i].slice(2);
    if (![...REQUIRED, 'date', 'session'].includes(name)) throw new UsageError(`unknown flag ${argv[i]}`);
    if (name in o) throw new UsageError(`${argv[i]} is repeated`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${argv[i - 1]} needs a value`);
    if (!value.trim()) throw new UsageError(`${argv[i - 1]} is empty`);
    o[name] = value;
  }
  const fromSession = o.session !== undefined;
  if (fromSession) {
    if (o.id !== undefined) throw new UsageError('--id is not taken with --session');
    if (positional.length !== 1) throw new UsageError('expected <item-dir>');
    [o.item] = positional;
    o.id = o.session;
  } else {
    if (positional.length !== 2) throw new UsageError('expected <zip> and <item-dir>');
    [o.zip, o.item] = positional;
  }
  for (const f of REQUIRED) if (o[f] === undefined) throw new UsageError(`--${f} is required`);
  o.date ??= today();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(o.slug)) throw new UsageError('--slug must match ^[a-z0-9][a-z0-9-]*$');
  if (!/^[A-Za-z0-9_-]+$/.test(o.id)) throw new UsageError(`${fromSession ? '--session' : '--id'} must match ^[A-Za-z0-9_-]+$`);
  if (!isRealDate(o.date)) throw new UsageError('--date must be a real YYYY-MM-DD date');
  if (redactFixed(`${o.date}-${o.slug}`).count) throw new UsageError('--slug would be changed by redaction: choose a slug that matches no secret pattern');
  if (!fromSession && !isFile(o.zip)) throw new UsageError(`${o.zip} is not a file`);
  if (!isDir(o.item)) throw new UsageError(`${o.item} is not a folder`);
  if (fromSession) o.transcript = findTranscript(o.id);
  return o;
}

// The one <session id>.jsonl in the folders directly under projects of the running profile. A linked folder is not followed;
// a transcript that is itself a link is found, and refused later as every link.
function findTranscript(id) {
  const projects = path.join(configDir(), 'projects');
  let folders = [];
  try {
    folders = fs.readdirSync(projects, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const found = folders.map((e) => path.join(projects, e.name, `${id}.jsonl`)).filter((p) => {
    const entry = fs.lstatSync(p, { throwIfNoEntry: false });
    return entry?.isFile() || entry?.isSymbolicLink();
  });
  if (found.length !== 1) throw new UsageError(`found ${found.length} transcripts ${id}.jsonl in the folders of ${projects}, expected 1`);
  return found[0];
}

// Fills the staging folder as an export would: the transcript and, when there is one, the folder of the session beside it.
// The source is only read. A link is copied as a link, for escapes to refuse: that needs the filter, as without one cpSync
// may copy in its place what a link inside the folder points to.
function copySession(transcript, dir) {
  const beside = transcript.slice(0, -'.jsonl'.length);
  const entry = fs.lstatSync(beside, { throwIfNoEntry: false });
  for (const from of entry?.isDirectory() || entry?.isSymbolicLink() ? [transcript, beside] : [transcript]) {
    retry(() => fs.cpSync(from, path.join(dir, path.basename(from)), { recursive: true, filter: () => true }));
  }
}

// Regular files and links under dir; a link is listed, never followed.
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

// null for a binary file (a NUL byte in the first 8 KiB).
function readText(file) {
  const buf = fs.readFileSync(file);
  return buf.subarray(0, BINARY_PROBE).includes(0) ? null : buf.toString('utf8');
}

/** Files under dir that are a link or junction, or whose real path is outside dir. */
export function escapes(dir) {
  const root = fs.realpathSync.native(dir);
  return walk(dir).filter((p) => {
    if (fs.lstatSync(p).isSymbolicLink()) return true;
    const rel = path.relative(root, fs.realpathSync.native(p));
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  });
}

/** Files under dir whose name or text still matches a redaction rule. */
export const verifyClean = (dir) => walk(dir).filter((p) => {
  if (path.relative(dir, p).split(path.sep).some((name) => redactCount(name).count)) return true;
  const text = readText(p);
  return text !== null && redactCount(text).count > 0;
});

// A replacement can create a new match (a glued neighbour gains a word boundary), so redact until a pass counts 0.
function redactFixed(text) {
  let count = 0;
  for (let i = 0; i < MAX_PASSES; i++) {
    const r = redactCount(text);
    if (!r.count) break;
    text = r.text;
    count += r.count;
  }
  return { text, count };
}

// A secret in the name of a file or folder is redacted as it is in the text that names it, so that both stay the same.
// What a folder holds is renamed before the folder.
function redactNames(dir) {
  let count = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const from = path.join(dir, e.name);
    if (e.isDirectory()) count += redactNames(from);
    const r = redactFixed(e.name);
    if (!r.count) continue;
    const to = path.join(dir, r.text);
    if (fs.existsSync(to)) throw new ArchiveError(`two files or folders have the same name after redaction: ${r.text}`);
    // A rename that took effect and still reported a lock is not run again.
    retry(() => { if (!fs.existsSync(to)) fs.renameSync(from, to); });
    count += r.count;
  }
  return count;
}

// Reads the zip central directory and refuses a symlink entry or a name that is absolute or climbs out (`..`).
// shortcut: a zip64 or truncated directory is not pre-checked, the escapes() scan after extraction still applies.
function checkZipEntries(zip) {
  const fd = fs.openSync(zip, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 22 + 0xffff));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0 || eocd + 22 > tail.length) return;
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset + cdSize > size) return;
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50;) {
      const nameLen = cd.readUInt16LE(p + 28);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      if (((cd.readUInt32LE(p + 38) >>> 16) & 0o170000) === 0o120000) throw new ArchiveError(`zip entry is a symbolic link: ${name}`);
      if (/^[\\/]|^[A-Za-z]:|(^|[\\/])\.\.([\\/]|$)/.test(name)) throw new ArchiveError(`zip entry path leaves the folder: ${name}`);
      p += 46 + nameLen + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
    }
  } finally {
    fs.closeSync(fd);
  }
}

// GNU tar (Git Bash) cannot read a zip, so Windows tries its own bsdtar by path first (it reads zips), then the PATH tar, then unzip.
// Partial output of a failed try is cleared first.
const winTar = () => path.win32.join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C' + ':\\Windows', 'System32', 'tar.exe');
function extract(zip, dir) {
  const tars = process.platform === 'win32' ? [winTar(), 'tar'] : ['tar'];
  for (const [cmd, args] of [...tars.map((t) => [t, ['-xf', zip, '-C', dir]]), ['unzip', ['-q', zip, '-d', dir]]]) {
    const r = spawnSync(cmd, args, { stdio: 'ignore' });
    if (!r.error && r.status === 0) return;
    for (const name of fs.readdirSync(dir)) retry(() => fs.rmSync(path.join(dir, name), { recursive: true, force: true }));
  }
  throw new ArchiveError(`could not extract ${zip}: tar and unzip both failed`);
}

const leftover = (p, e) => `LEFTOVER ${p} could not be removed (${e.code}): remove it by hand before any commit`;

// Publishes the row under <archived>/.index.lock so two runs never overwrite each other: the new text (old bytes plus the
// row, or the header plus the row) is written to a file inside the lock folder and moved onto INDEX.md in one step, so
// INDEX.md holds either the old bytes or the new ones, never a partial row. Each try re-reads INDEX.md and counts the
// rows whose last cell is this run's (the folder tag at the end of the row): one means it is already there (an earlier try
// or an earlier run did it), so a repeated try adds nothing. A lock this run did not take is never removed: the release
// first moves the lock folder to a name of its own and then only that name is retried, so a later lock is never touched.
function publishIndexRow(archived, heading, row) {
  const suffix = row.slice(row.lastIndexOf('; `') + 2);
  const index = path.join(archived, 'INDEX.md');
  const lock = path.join(archived, '.index.lock');
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (i >= RETRY_WAITS_MS.length) throw new ArchiveError(`${lock} is held: another archive is running, or it is a stale lock to remove by hand when none is running`);
      sleep(RETRY_WAITS_MS[i]);
    }
  }
  const trash = `${lock}.${process.pid}.${Date.now()}`;
  let detached = false;
  const release = () => retry(() => {
    if (!detached && !fs.existsSync(trash)) {
      try {
        fs.renameSync(lock, trash);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        detached = true;
        return;
      }
    }
    detached = true;
    fs.rmSync(trash, { recursive: true, force: true });
  });
  const stuck = () => (fs.existsSync(trash) ? trash : lock);
  const publish = () => {
    let old = null;
    try {
      old = fs.readFileSync(index);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const text = old?.toString('utf8') ?? '';
    const found = text.split(/\r?\n/).filter((l) => l.startsWith('| ') && l.endsWith(suffix)).length;
    if (found > 1) throw new ArchiveError(`${index} already holds ${found} rows ending in ${suffix}`);
    if (found === 1) return;
    const eol = /\n/.test(text) && !text.includes('\r\n') ? '\n' : '\r\n';
    const head = [heading, '', 'One row per archived session of this item.', '',
      '| Date | Session title | Session id | What it did | Main outputs |', '| --- | --- | --- | --- | --- |'];
    const add = old === null ? `${head.join('\r\n')}\r\n${row}\r\n` : `${text === '' || /\n$/.test(text) ? '' : eol}${row}${eol}`;
    const next = path.join(lock, 'INDEX.md.tmp');
    fs.writeFileSync(next, Buffer.concat([old ?? Buffer.alloc(0), Buffer.from(add)]));
    fs.renameSync(next, index);
  };
  try {
    retry(publish);
  } catch (e) {
    try { release(); } catch (err) { e.leftovers = [leftover(stuck(), err)]; }
    throw e;
  }
  try {
    release();
  } catch (e) {
    console.error(`session-archive: warning: lock folder ${stuck()} could not be removed (${e.code})`);
  }
}

async function archive(o) {
  let redactions = 0;
  const redact = (s) => {
    const r = redactFixed(s);
    redactions += r.count;
    return r.text;
  };
  const cell = (s) => redact(s).replace(/\r\n|\r|\n/g, ' ').replace(/\|/g, '\\|');
  const [title, id, what, outputs] = [o.title, o.id, o.what, o.outputs].map(cell);
  const archived = path.join(o.item, 'archived-sessions');
  const index = path.join(archived, 'INDEX.md');
  for (const p of [archived, index]) if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw new UsageError(`${p} is a link`);
  // The raw transcript is only ever written to the staging folder: refuse a temp root that is, or lies inside, the item.
  const itemReal = fs.realpathSync.native(o.item);
  const tmpReal = fs.realpathSync.native(os.tmpdir());
  const rel = path.relative(itemReal, tmpReal);
  if (rel === '' || !isOutside(rel)) throw new UsageError(`the temp folder ${tmpReal} is the item folder or inside it`);
  // The source is only read, so the item may not lie in it.
  if (o.session && !isOutside(path.relative(fs.realpathSync.native(path.join(configDir(), 'projects')), itemReal))) {
    throw new UsageError(`the item folder ${itemReal} is inside the projects folder of the profile`);
  }
  const createdArchived = !fs.existsSync(archived);
  retry(() => fs.mkdirSync(archived, { recursive: true }));
  const folder = path.join(archived, `${o.date}-${o.slug}`);
  try {
    fs.mkdirSync(folder);
  } catch (e) {
    if (e.code === 'EEXIST') throw new UsageError(`${folder} already exists`);
    throw e;
  }
  const skipped = [];
  let files;
  let stored;
  let staging;
  let keepStaging = false;
  try {
    if (!o.session) checkZipEntries(o.zip);
    staging = fs.mkdtempSync(path.join(os.tmpdir(), 'session-archive-'));
    if (o.session) copySession(o.transcript, staging);
    else extract(o.zip, staging);
    const bad = escapes(staging);
    if (bad.length) throw new ArchiveError(`extracted link or path outside the folder: ${path.relative(staging, bad[0])}`);
    redactions += redactNames(staging);
    files = walk(staging);
    if (!files.length) throw new ArchiveError(`${o.zip} held no files`);
    for (const f of files) {
      const text = readText(f);
      if (text === null) { skipped.push(path.relative(staging, f)); continue; }
      const r = redactFixed(text);
      if (!r.count) continue;
      // The copy of a read-only file is read-only too.
      retry(() => {
        fs.chmodSync(f, fs.statSync(f).mode | 0o200);
        fs.writeFileSync(f, r.text);
      });
      redactions += r.count;
    }
    const left = verifyClean(staging);
    if (left.length) {
      keepStaging = true;
      // A name that is left holds the secret, so the printed path is redacted too.
      throw new ArchiveError(`secret-shaped text remains after redaction, staging folder kept: ${left.map((p) => redactFixed(p).text).join(', ')}`);
    }
    stored = files.length;
    const main = mainTranscript(fs.readdirSync(staging, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.jsonl')).map((e) => e.name));
    const copy = path.join(staging, TRANSCRIPT_COPY);
    if (main && (await digest(copy)).sha256 === (await digest(path.join(staging, main))).sha256) {
      retry(() => fs.rmSync(copy, { force: true }));
      stored--;
    }
    // The transcript is what counts as archived, so it gets its name last: a run killed while it copies leaves none.
    const proof = `${o.id}.jsonl`;
    retry(() => fs.cpSync(staging, folder, { recursive: true, force: true, filter: (from) => path.relative(staging, from) !== proof }));
    if (fs.existsSync(path.join(staging, proof))) {
      const part = path.join(folder, `${proof}.part`);
      retry(() => fs.cpSync(path.join(staging, proof), part));
      retry(() => { if (fs.existsSync(part)) fs.renameSync(part, path.join(folder, proof)); });
    }
    publishIndexRow(archived, redact(`# Archived sessions - ${path.basename(path.resolve(o.item))}`),
      redact(`| ${o.date} | ${title} | ${id} | ${what} | ${outputs}; \`${o.date}-${o.slug}/\` |`));
  } catch (e) {
    const stuck = [];
    const remove = (p, op) => {
      try { retry(op); } catch (err) { stuck.push(leftover(p, err)); }
    };
    remove(folder, () => fs.rmSync(folder, { recursive: true, force: true }));
    if (createdArchived) remove(archived, () => { if (fs.existsSync(archived) && !fs.readdirSync(archived).length) fs.rmdirSync(archived); });
    if (staging && !keepStaging) remove(staging, () => fs.rmSync(staging, { recursive: true, force: true }));
    stuck.push(...(e.leftovers ?? []));
    if (stuck.length) e.message = `${e.message.split(/\r?\n/)[0]}; ${stuck.join('; ')}`;
    throw e;
  }
  try {
    retry(() => fs.rmSync(staging, { recursive: true, force: true }));
  } catch (e) {
    console.error(`session-archive: warning: staging folder ${staging} could not be removed (${e.code})`);
  }
  return `${skipped.map((s) => `skipped binary: ${s}\n`).join('')}archived ${folder}: ${stored} files, ${redactions} redactions, ${skipped.length} binary skipped, index row added`;
}

function parseDedupeArgs(argv) {
  const flags = argv.filter((a) => a.startsWith('--'));
  const folders = argv.filter((a) => !a.startsWith('--'));
  const unknown = flags.find((f) => f !== '--apply');
  if (unknown) throw new UsageError(`unknown flag ${unknown}`);
  if (flags.length > 1) throw new UsageError('--apply is repeated');
  if (folders.length !== 1) throw new UsageError('expected one folder');
  // An unset variable arrives as an empty argument, which would resolve to the current folder.
  if (!folders[0].trim()) throw new UsageError('the folder argument is empty');
  const root = path.resolve(folders[0]);
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) throw new UsageError(`${root} is a link`);
  if (!isDir(root)) throw new UsageError(`${root} is not a folder`);
  return { root, apply: flags.length === 1 };
}

// Read as a stream: a transcript can be large.
async function digest(file) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest('hex') };
}

// The entry itself, never a link's target; bigint, so that two file ids never round to the same number.
const look = (p) => fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino;

// Why dir may not be used: null while it is still the real folder that was listed.
function folderProblem(dir, listed) {
  try {
    const now = look(dir);
    if (!now?.isDirectory() || !listed || !sameEntry(now, listed)) return 'the folder is a link or was replaced after it was listed';
    return now.ino ? null : 'no file identity, the folder cannot be checked';
  } catch (e) {
    return `cannot read the folder (${e.code})`;
  }
}

// The .jsonl files at the top of one session folder with size and hash, and why the folder is left alone (null when it
// holds a readable pair). A link is never followed. Each file is looked at before the hashing and again after it:
// moved says that one of them changed in between, so the hashes may not describe what is there now.
async function inspect(dir, listed) {
  const files = [];
  let moved = false;
  let reason = folderProblem(dir, listed);
  if (reason) return { files, reason, equal: false, moved };
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort();
  } catch (e) {
    return { files, reason: `cannot read the folder (${e.code})`, equal: false, moved };
  }
  const before = new Map();
  for (const name of names) {
    try {
      const entry = look(path.join(dir, name));
      if (!entry?.isFile()) reason ??= `${name} is a link or not a file`;
      else before.set(name, entry);
    } catch (e) {
      reason ??= `cannot read ${name} (${e.code})`;
    }
  }
  for (const name of before.keys()) {
    try {
      files.push({ name, ...(await digest(path.join(dir, name))) });
    } catch (e) {
      reason ??= `cannot read ${name} (${e.code})`;
    }
  }
  // Nothing is awaited from here on, so a delete follows these looks at once.
  for (const [name, was] of before) {
    try {
      const now = look(path.join(dir, name));
      if (now && !now.isFile()) reason ??= `${name} is a link or not a file`;
      else if (!now || !sameEntry(was, now) || was.size !== now.size || was.mtimeNs !== now.mtimeNs) moved = true;
    } catch (e) {
      reason ??= `cannot read ${name} (${e.code})`;
    }
  }
  reason ??= folderProblem(dir, listed);
  if (!mainTranscript(names)) {
    if (!names.length) reason ??= 'no transcript file';
    else if (names.length === 1) reason ??= `only one transcript file (${names[0]})`;
    else reason ??= `more than one other .jsonl file (${names.filter((n) => n !== TRANSCRIPT_COPY).join(', ')})`;
  }
  const equal = !reason && files[0].sha256 === files[1].sha256;
  // Hard links: both names lead to the same bytes on disk, so removing one frees nothing.
  const oneFile = equal && sameEntry(before.get(names[0]), before.get(names[1]));
  return { files, reason, equal, moved, oneFile };
}

const copySize = (found) => (found.oneFile ? 0 : found.files.find((f) => f.name === TRANSCRIPT_COPY).size);

// Deletes the second copy of the pair in dir. Every try, the first and each one after a lock, follows the whole check
// again, so that an identical copy has just been seen to remain. Returns why nothing was deleted (kept) or the bytes
// freed; a delete that fails for good throws.
async function deleteCopy(dir, listed) {
  for (let i = 0; ; i++) {
    const now = await inspect(dir, listed);
    const kept = now.reason ?? (!now.equal ? 'changed before the delete' : now.moved ? CHANGED_WHILE_CHECKING : null);
    if (kept) return { kept };
    try {
      fs.unlinkSync(path.join(dir, TRANSCRIPT_COPY));
      return { freed: copySize(now) };
    } catch (e) {
      waitForLock(e, i);
    }
  }
}

// Prints one block per session folder and a total; true when a delete failed.
async function dedupe({ root, apply }) {
  const folders = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  // What each folder is now, before any is read: the one later checked and deleted from must be this same one.
  const listed = new Map(folders.map((e) => [e.name, look(path.join(root, e.name))]));
  let pairs = 0;
  let bytes = 0;
  let failed = false;
  for (const e of folders) {
    const dir = path.join(root, e.name);
    const found = e.isSymbolicLink() ? { files: [], reason: 'a link, not followed', equal: false } : await inspect(dir, listed.get(e.name));
    const unsure = found.reason ?? (found.moved ? CHANGED_WHILE_CHECKING : null);
    let status = unsure ? `left untouched: ${unsure}` : !found.equal ? 'not equal, left untouched' : found.oneFile ? 'equal, one file under two names' : 'equal';
    let freed = !unsure && found.equal ? copySize(found) : null;
    if (apply && freed !== null) {
      try {
        const done = await deleteCopy(dir, listed.get(e.name));
        status = done.kept ? `left untouched: ${done.kept}` : `${status}, deleted ${TRANSCRIPT_COPY}`;
        freed = done.kept ? null : done.freed;
      } catch (err) {
        status = `${status}, delete failed (${err.code})`;
        freed = null;
        failed = true;
      }
    }
    if (freed !== null) {
      pairs++;
      bytes += freed;
    }
    console.log([`${e.name}: ${status}`, ...found.files.map((f) => `  ${f.name}  ${f.size} bytes  sha256 ${f.sha256}`)].join('\n'));
  }
  console.log(`${folders.length} session folders, ${pairs} ${apply ? 'deleted' : 'with an equal pair'}, ${bytes} bytes ${apply ? 'freed' : 'would be freed'}`);
  return failed;
}

async function main() {
  const [first, ...rest] = process.argv.slice(2);
  const deduping = first === 'dedupe';
  const usageLine = () => (deduping ? DEDUPE_USAGE : process.argv.includes('--session') ? SESSION_USAGE : USAGE);
  try {
    if (!deduping) console.log(await archive(parseArgs(process.argv.slice(2))));
    else if (await dedupe(parseDedupeArgs(rest))) process.exitCode = 1;
  } catch (e) {
    const usage = e instanceof UsageError;
    console.error(`session-archive: ${e.message.split(/\r?\n/)[0]}${usage ? ` (${usageLine()})` : ''}`);
    process.exitCode = usage ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
