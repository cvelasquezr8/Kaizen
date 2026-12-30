#!/usr/bin/env node
// File-based memory for when the Engram MCP server is missing or fails. One markdown file per memory, with the same
// project and topic keys Engram uses. No dependencies; Node 20+.
//
// Usage: node memory-fallback.mjs save   --project <p> --title <t> --type <type> [--topic-key <k>] (--content-file <path> | --content <text>)
//        node memory-fallback.mjs search --project <p> <query>
//        node memory-fallback.mjs get    --project <p> (--topic-key <k> | --id <file id>)
//        node memory-fallback.mjs pending [--project <p>]
//        node memory-fallback.mjs carried <id> --project <p> --version <version> --as <memory id>
// Env:   KAIZEN_MEMORY_DIR  root folder (default: <home>/.kaizen/memory)
// Exit:  0 ok, 1 not found, a note at another version or a read/write error, 2 usage error, invalid name or secret-shaped content
//        (nothing written).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Canonical project id: lowercase letters, digits and "-" only, so it is a safe folder name on every OS.
const PROJECT = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const KEY = /^[a-z0-9._-]+(\/[a-z0-9._-]+)*$/;
const ID = /^[a-z0-9][a-z0-9._-]*$/;
const TYPE = /^[A-Za-z0-9_-]+$/;
const MEMORY_ID = /^[A-Za-z0-9_-]+$/;

// The literals are split with character classes so this file itself never holds a secret-shaped string.
const KV_WORDS = '(?:password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|secret[_-]?key|access[_-]?token)';
const SECRETS = [
  ['private key block', /-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}/],
  ['secret-key token', /\bs[k]-[A-Za-z0-9_-]{16,}/],
  ['GitHub fine-grained token', /\bgithub_[p]at_[A-Za-z0-9_]{20,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['JWT', /\bey[J][A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/],
  ['Google API key', /\bAI[z]a[A-Za-z0-9_-]{30,}/],
  ['AWS key id', /\b(?:AKI[A]|ASI[A])[0-9A-Z]{16}/],
  ['AWS secret key', /aws[_-]?secret[_-]?(?:access[_-]?)?key["']?[ \t]*[=:][ \t]*["']?[A-Za-z0-9/+=]{40}/i],
  // key = value, key: value, "key": "value" (JSON) and key: "value" (YAML); the value stays on the same line.
  ['credential assignment (password, token or api key)', new RegExp(`${KV_WORDS}["']?[ \\t]*[=:][ \\t]*["']?[^\\s"']{4,}`, 'i')],
];

class Usage extends Error {}

const nl = (s) => s.replace(/\r\n/g, '\n');

// Text of the bytes of a file: UTF-16 (BOM) is decoded, a UTF-8 BOM is dropped.
function textOf(b) {
  if (b[0] === 0xFF && b[1] === 0xFE) return b.subarray(2).toString('utf16le');
  if (b[0] === 0xFE && b[1] === 0xFF) return Buffer.from(b.subarray(2, 2 + ((b.length - 2) & ~1))).swap16().toString('utf16le');
  const s = b.toString('utf8');
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}
const readText = (file) => textOf(fs.readFileSync(file));

// "--" ends the options; every other "--name" takes the next argument as its value, even when that starts with "--".
function parseArgs(argv) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') { rest.push(...argv.slice(i + 1)); break; }
    if (argv[i].startsWith('--')) {
      if (i + 1 >= argv.length) throw new Usage(`${argv[i]} needs a value`);
      opts[argv[i].slice(2)] = argv[++i];
    } else rest.push(argv[i]);
  }
  return { opts, rest };
}

function need(opts, name) {
  if (opts[name] === undefined) throw new Usage(`missing --${name}`);
  return opts[name];
}

const rootDir = () => process.env.KAIZEN_MEMORY_DIR || path.join(os.homedir(), '.kaizen', 'memory');

function projectDir(opts) {
  const p = need(opts, 'project');
  if (!PROJECT.test(p) || RESERVED.test(p)) throw new Usage(`invalid project ${JSON.stringify(p)}: use lowercase letters, digits and "-", starting with a letter or digit; not a Windows reserved name (con, prn, aux, nul, com1-9, lpt1-9)`);
  return path.join(rootDir(), p);
}

const isId = (id) => ID.test(id) && !id.includes('..');

function checkId(id) {
  if (!isId(id)) throw new Usage(`invalid id ${JSON.stringify(id)}`);
}

// The one validator for topic keys: save, get and search all go through it.
function checkKey(k) {
  if (!KEY.test(k) || k.includes('..') || k.includes('--')) throw new Usage(`invalid topic key ${JSON.stringify(k)}: use [a-z0-9._-] segments joined by "/", no ".." and no "--"`);
  return k;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'memory';

function parse(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(nl(text));
  const meta = {};
  for (const line of (m ? m[1] : '').split('\n')) {
    const kv = /^([a-z_]+):\s?(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2];
  }
  return { headed: Boolean(m), meta, body: m ? nl(text).slice(m[0].length) : nl(text) };
}

const mdFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : []);

// The file whose frontmatter holds exactly this topic key (the file name is only a storage detail).
function findByKey(dir, key) {
  return mdFiles(dir).find((f) => {
    try { return parse(readText(path.join(dir, f))).meta.topic_key === key; } catch { return false; }
  });
}

// Exclusive create: never overwrites a file another save made first. Returns the file name, or null when it exists.
function createFile(dir, name, text) {
  try { fs.writeFileSync(path.join(dir, name), text, { flag: 'wx' }); return name; } catch (e) { if (e.code === 'EEXIST') return null; throw e; }
}

// Write to a temp file, then rename over the target. Windows refuses a rename onto a file another process has open at that
// moment, so retry for about a second; the temp file never outlives a failure. With before, the bytes the new text was made
// from, each try looks at the file first: one that holds others by then stays as it is, and the answer is false.
function replaceFile(file, text, before) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try { fs.writeFileSync(tmp, text, { flag: 'wx' }); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  for (let i = 0; ; i++) {
    try {
      const same = !before || fs.readFileSync(file).equals(before);
      if (same) fs.renameSync(tmp, file); else fs.rmSync(tmp, { force: true });
      return same;
    } catch (e) {
      if (i >= 50 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function save(opts) {
  const dir = projectDir(opts);
  const title = need(opts, 'title');
  const type = need(opts, 'type');
  if (/[\r\n]/.test(title) || title.trim() === '') throw new Usage('--title must be one non-empty line');
  if (!TYPE.test(type)) throw new Usage(`invalid type ${JSON.stringify(type)}`);
  const key = opts['topic-key'] === undefined ? undefined : checkKey(opts['topic-key']);
  if ((opts.content === undefined) === (opts['content-file'] === undefined)) throw new Usage('give exactly one of --content or --content-file');
  let content;
  try { content = opts.content ?? readText(opts['content-file']); } catch (e) { throw new Error(`cannot read ${opts['content-file']}: ${e.message}`); }
  content = nl(content).replace(/\n+$/, '');

  const hit = SECRETS.find(([, re]) => re.test(`${title}\n${content}`));
  if (hit) throw new Usage(`refused: the memory looks like it holds a secret (${hit[0]}); nothing saved`);

  const head = ['---', `title: ${title}`, `type: ${type}`, ...(key ? [`topic_key: ${key}`] : []), `date: ${new Date().toISOString()}`, '---', '', content.replaceAll('\n', '\r\n'), ''];
  const text = head.join('\r\n');
  fs.mkdirSync(dir, { recursive: true });
  // A key maps to a file by its sha256 prefix, so keys that differ only in "/" or "-" never share a name; the exact key lives
  // in the frontmatter and decides which file an upsert or a get uses. Without a key the name is the title, a timestamp in ms
  // and a random suffix.
  const base = key ? `${slug(key)}-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}` : `${slug(title)}-${new Date().toISOString().replace(/\D/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  for (let n = 1; ; n++) {
    const existing = key && findByKey(dir, key);
    if (existing) { replaceFile(path.join(dir, existing), text); return console.log(`updated ${existing}`); }
    const name = createFile(dir, n === 1 ? `${base}.md` : `${base}-${n}.md`, text);
    if (name) return console.log(`created ${name}`);
  }
}

function search(opts, rest) {
  const dir = projectDir(opts);
  if (rest.length === 0) throw new Usage('missing query');
  const q = rest.join(' ').toLowerCase();
  const found = mdFiles(dir).map((f) => [f, parse(readText(path.join(dir, f)))]).filter(([, { meta, body }]) => [meta.title, meta.topic_key, body].some((s) => (s ?? '').toLowerCase().includes(q)));
  if (found.length === 0) return console.log('no matches');
  for (const [f, { meta }] of found) console.log(`${f}\t${meta.title ?? ''}`);
}

function get(opts) {
  const dir = projectDir(opts);
  if ((opts['topic-key'] === undefined) === (opts.id === undefined)) throw new Usage('give exactly one of --topic-key or --id');
  let id = opts.id;
  if (id === undefined) {
    const name = findByKey(dir, checkKey(opts['topic-key']));
    if (!name) { console.error(`not found: ${opts['topic-key']}`); process.exitCode = 1; return; }
    id = name.replace(/.md$/, '');
  } else checkId(id);
  const file = path.join(dir, `${id}.md`);
  if (!fs.existsSync(file)) { console.error(`not found: ${id}`); process.exitCode = 1; return; }
  process.stdout.write(nl(readText(file)));
}

// What a folder holds: nothing when it is not there; any other failure to list it is thrown, never read as no note.
function listing(dir) {
  try { return fs.readdirSync(dir).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

// A short name of what a note says: its text but for the line "carried" of its frontmatter. Another text has another one.
function versionOf(text) {
  const all = nl(text);
  const head = /^---\n[\s\S]*?\n---/.exec(all)?.[0] ?? '';
  return crypto.createHash('sha256').update(head.replace(/^carried:[^\n]*\n/m, '') + all.slice(head.length)).digest('hex').slice(0, 12);
}

// The notes of a project folder that were not carried to Engram and, with no version, each .md file that is no note: with no
// frontmatter, carried has no place for its line there.
function pendingIn(dir) {
  const project = path.basename(dir);
  return listing(dir).filter((f) => f.endsWith('.md')).flatMap((file) => {
    let text;
    try { text = readText(path.join(dir, file)); } catch (e) { throw new Error(`cannot read ${project}/${file}: ${e.message}`); }
    const { headed, meta } = parse(text);
    const id = file.slice(0, -3);
    if (!headed) return [{ project, id }];
    return meta.carried?.trim() ? [] : [{ project, id, version: versionOf(text), title: (meta.title ?? '').replace(/\p{Cc}+/gu, ' ') }];
  });
}

export const pendingNotes = (project) => pendingIn(projectDir({ project })).filter(({ version }) => version);

function pending(opts) {
  const root = rootDir();
  const found = opts.project !== undefined ? pendingIn(projectDir(opts))
    : listing(root).map((name) => path.join(root, name)).filter((dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()).flatMap(pendingIn);
  const notes = found.filter(({ version }) => version);
  // A name that is no plain id is written as a JSON string, so that it reads as one name.
  const shown = (id) => (isId(id) ? id : JSON.stringify(id));
  for (const { project, id, version, title } of notes) console.log(`${project}\t${shown(id)}\t${version}\t${title}`);
  for (const { id, version } of found) if (!version) console.log(`no note: ${shown(id)}`);
  console.log(notes.length ? `PENDING ${notes.length}` : 'no pending notes');
}

// Adds or replaces the line "carried" in the frontmatter of one note, when it still says what pending listed as that version: a
// text saved since is one that nobody carried. The other bytes stay: UTF-16 is read and written as such, and anything else
// byte for byte.
function carried(opts, rest) {
  const dir = projectDir(opts);
  if (rest.length !== 1) throw new Usage('give exactly one note id');
  const [id] = rest;
  // A note named by hand is one too: any name the folder holds is taken, as pending lists it.
  if (!listing(dir).includes(`${id}.md`)) checkId(id);
  const version = need(opts, 'version');
  const as = need(opts, 'as');
  if (!MEMORY_ID.test(as)) throw new Usage(`invalid memory id ${JSON.stringify(as)}: use letters, digits, "_" and "-"`);
  const file = path.join(dir, `${id}.md`);
  const fail = (why) => { console.error(why); process.exitCode = 1; };
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (e) {
    if (e.code === 'ENOENT') return fail(`not found: ${id}`);
    throw new Error(`cannot read ${path.basename(dir)}/${id}.md: ${e.message}`);
  }
  const start = bytes.subarray(0, 3).toString('hex');
  const big = start.startsWith('feff');
  const wide = big || start.startsWith('fffe');
  const mark = bytes.subarray(0, wide ? 2 : start === 'efbbbf' ? 3 : 0);
  const rem = bytes.subarray(mark.length);
  const encoding = wide ? 'utf16le' : 'latin1';
  const text = (big ? Buffer.from(rem).swap16() : rem).toString(encoding);
  // The frontmatter ends where parse ends it.
  const head = /^---(\r?\n)[\s\S]*?\r?\n---/.exec(text);
  if (!head) return fail(`no frontmatter: ${id}`);
  const changed = `not carried: ${id} is not at that version; list it again with pending`;
  if (versionOf(textOf(bytes)) !== version) return fail(changed);
  const [block, eol] = head;
  const line = `carried: ${as} ${new Date().toISOString()}`;
  const old = /^carried:[^\r\n]*/m;
  const next = Buffer.from((old.test(block) ? block.replace(old, line) : `${block.slice(0, -3)}${line}${eol}---`) + text.slice(block.length), encoding);
  if (!replaceFile(file, Buffer.concat([mark, big ? next.swap16() : next]), bytes)) return fail(changed);
  console.log(`carried ${id}`);
}

export function main(argv) {
  try {
    const [cmd, ...args] = argv;
    const { opts, rest } = parseArgs(args);
    if (cmd === 'save') save(opts);
    else if (cmd === 'search') search(opts, rest);
    else if (cmd === 'get') get(opts);
    else if (cmd === 'pending') pending(opts);
    else if (cmd === 'carried') carried(opts, rest);
    else throw new Usage('usage: memory-fallback.mjs save|search|get|pending|carried ... (see tools/memory-fallback/README.md)');
  } catch (e) {
    console.error(e instanceof Usage ? e.message : `error: ${e.message}`);
    process.exitCode = e instanceof Usage ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
