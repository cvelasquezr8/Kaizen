#!/usr/bin/env node
// Archives one exported session zip into an Item: extracts it under <item-dir>/archived-sessions/<date>-<slug>/,
// redacts secrets in every text file, rescans, and appends one row to archived-sessions/INDEX.md.
//
// Usage: node session-archive.mjs <zip> <item-dir> --slug <slug> --title <title> --id <session-id> --what <text> --outputs <text> [--date YYYY-MM-DD]
// Exit: 0 archived, 1 extraction, link or redaction failure (the folder is removed, except when the rescan still finds
// a secret: then it is kept for inspection), 2 usage error (nothing written).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { redactCount } from './redact.mjs';

const USAGE = 'usage: node session-archive.mjs <zip> <item-dir> --slug <slug> --title <title> --id <session-id> --what <text> --outputs <text> [--date YYYY-MM-DD]';
const REQUIRED = ['slug', 'title', 'id', 'what', 'outputs'];
const BINARY_PROBE = 8192;
const MAX_PASSES = 5;

class UsageError extends Error {}
class ArchiveError extends Error {}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const isRealDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;
const isFile = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
const isDir = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;

function parseArgs(argv) {
  const o = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) { positional.push(argv[i]); continue; }
    const name = argv[i].slice(2);
    if (![...REQUIRED, 'date'].includes(name)) throw new UsageError(`unknown flag ${argv[i]}`);
    if (name in o) throw new UsageError(`${argv[i]} is repeated`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${argv[i - 1]} needs a value`);
    if (!value.trim()) throw new UsageError(`${argv[i - 1]} is empty`);
    o[name] = value;
  }
  if (positional.length !== 2) throw new UsageError('expected <zip> and <item-dir>');
  [o.zip, o.item] = positional;
  for (const f of REQUIRED) if (o[f] === undefined) throw new UsageError(`--${f} is required`);
  o.date ??= today();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(o.slug)) throw new UsageError('--slug must match ^[a-z0-9][a-z0-9-]*$');
  if (!/^[A-Za-z0-9_-]+$/.test(o.id)) throw new UsageError('--id must match ^[A-Za-z0-9_-]+$');
  if (!isRealDate(o.date)) throw new UsageError('--date must be a real YYYY-MM-DD date');
  if (!isFile(o.zip)) throw new UsageError(`${o.zip} is not a file`);
  if (!isDir(o.item)) throw new UsageError(`${o.item} is not a folder`);
  return o;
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

/** Text files under dir that still match a redaction rule. */
export const verifyClean = (dir) => walk(dir).filter((p) => {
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

// GNU tar (Git Bash) cannot read a zip: unzip is the fallback. Partial output of a failed try is cleared first.
function extract(zip, dir) {
  for (const [cmd, args] of [['tar', ['-xf', zip, '-C', dir]], ['unzip', ['-q', zip, '-d', dir]]]) {
    const r = spawnSync(cmd, args, { stdio: 'ignore' });
    if (!r.error && r.status === 0) return;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
  }
  throw new ArchiveError(`could not extract ${zip}: tar and unzip both failed`);
}

function appendIndexRow(file, heading, row) {
  if (!fs.existsSync(file)) {
    const head = [heading, '', 'One row per archived session of this item.', '',
      '| Date | Session title | Session id | What it did | Main outputs |', '| --- | --- | --- | --- | --- |'];
    fs.writeFileSync(file, `${head.join('\r\n')}\r\n${row}\r\n`);
    return;
  }
  const text = fs.readFileSync(file, 'utf8');
  const eol = /\n/.test(text) && !text.includes('\r\n') ? '\n' : '\r\n';
  fs.appendFileSync(file, `${text === '' || /\n$/.test(text) ? '' : eol}${row}${eol}`);
}

function archive(o) {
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
  const createdArchived = !fs.existsSync(archived);
  fs.mkdirSync(archived, { recursive: true });
  const folder = path.join(archived, `${o.date}-${o.slug}`);
  try {
    fs.mkdirSync(folder);
  } catch (e) {
    if (e.code === 'EEXIST') throw new UsageError(`${folder} already exists`);
    throw e;
  }
  const skipped = [];
  let files;
  try {
    checkZipEntries(o.zip);
    extract(o.zip, folder);
    const bad = escapes(folder);
    if (bad.length) throw new ArchiveError(`extracted link or path outside the folder: ${path.relative(folder, bad[0])}`);
    files = walk(folder);
    if (!files.length) throw new ArchiveError(`${o.zip} held no files`);
    for (const f of files) {
      const text = readText(f);
      if (text === null) { skipped.push(path.relative(folder, f)); continue; }
      const r = redactFixed(text);
      if (r.count) { fs.writeFileSync(f, r.text); redactions += r.count; }
    }
  } catch (e) {
    fs.rmSync(folder, { recursive: true, force: true });
    if (createdArchived && !fs.readdirSync(archived).length) fs.rmdirSync(archived);
    throw e;
  }
  const left = verifyClean(folder);
  if (left.length) throw new ArchiveError(`secret-shaped text remains after redaction, folder kept: ${left.join(', ')}`);
  appendIndexRow(index, redact(`# Archived sessions - ${path.basename(path.resolve(o.item))}`),
    redact(`| ${o.date} | ${title} | ${id} | ${what} | ${outputs}; \`${o.date}-${o.slug}/\` |`));
  return `${skipped.map((s) => `skipped binary: ${s}\n`).join('')}archived ${folder}: ${files.length} files, ${redactions} redactions, ${skipped.length} binary skipped, index row added`;
}

function main() {
  try {
    console.log(archive(parseArgs(process.argv.slice(2))));
  } catch (e) {
    const usage = e instanceof UsageError;
    console.error(`session-archive: ${e.message.split(/\r?\n/)[0]}${usage ? ` (${USAGE})` : ''}`);
    process.exitCode = usage ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
