#!/usr/bin/env node
// Judge store: the answer keys a worker must never see, kept under an unguessable folder, plus the scorer that only counts a
// run whose transcript the tripwire checked clean. No dependencies; Node 20+.
//
// Usage: node judge.mjs init
//        node judge.mjs put    <item> <task> <file>
//        node judge.mjs score  <item> <task> --run <agent_id> --transcript <file> [--value <text>]
//        node judge.mjs rotate
// Env:   KAIZEN_JUDGE_HOME  base folder (default: <home>/.kaizen); tests only
// Exit:  0 ok, 1 refused or a read/write error, 2 usage error or an invalid name.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Names become folder and file names on every OS: letters, digits, "." "_" "-" and spaces, no "..", no trailing dot or space,
// not a Windows reserved name. This also rules out "/", "\" and ":".
const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const AGENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ROOT_NAME = /^[0-9a-f]{32}$/;
const TOKEN = /KZMK-[0-9a-f]{32}/g;

class Usage extends Error {}
class Refused extends Error {}

export const home = () => path.resolve(process.env.KAIZEN_JUDGE_HOME || path.join(os.homedir(), '.kaizen'));
const rec = () => path.join(home(), 'judge.json');
const randomHex = () => crypto.randomBytes(16).toString('hex');

// "--" ends the options; every other "--name" takes the next argument as its value.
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

function checkName(label, s) {
  if (s === undefined || !NAME.test(s) || s.includes('..') || /[. ]$/.test(s) || RESERVED.test(s.split('.')[0])) {
    throw new Usage(`invalid ${label} ${JSON.stringify(s)}: use letters, digits, ".", "_", "-" and spaces; no "..", no trailing dot or space, not a Windows reserved name`);
  }
  return s;
}

// Write to a temp file, then rename over the target, so a reader never sees half a file.
function replaceFile(file, text) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { flag: 'wx' });
  for (let i = 0; ; i++) {
    try { return fs.renameSync(tmp, file); } catch (e) {
      if (i >= 50 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

// The recorded store root, or null when there is no record. A record that points anywhere but <home>/judge/<32 hex> is refused,
// so an edited judge.json cannot send keys to another folder.
function readRoot() {
  let root;
  try { root = JSON.parse(fs.readFileSync(rec(), 'utf8')).root; } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Refused(`cannot read judge.json: ${e.message}`);
  }
  const r = typeof root === 'string' ? path.resolve(root) : '';
  if (!ROOT_NAME.test(path.basename(r)) || path.dirname(r) !== path.join(home(), 'judge')) throw new Refused('judge.json does not point at a store folder; nothing done');
  return r;
}

function needRoot() {
  const root = readRoot();
  if (!root || !fs.existsSync(root)) throw new Refused('no judge store: run "init" first');
  return root;
}

const record = (root) => `${JSON.stringify({ root, created: new Date().toISOString() })}\r\n`;

// For the tripwire: the store root and every marker token ever put, or null when there is no store.
export function storeInfo() {
  const root = readRoot();
  if (!root || !fs.existsSync(root)) return null;
  const f = path.join(root, 'markers.txt');
  return { root, markers: fs.existsSync(f) ? fs.readFileSync(f, 'utf8').match(TOKEN) ?? [] : [] };
}

function init() {
  const existing = readRoot();
  if (existing && fs.existsSync(existing)) return console.log('already initialized; store unchanged');
  const root = path.join(home(), 'judge', randomHex());
  fs.mkdirSync(root, { recursive: true });
  replaceFile(rec(), record(root));
  console.log('initialized');
}

function put(rest) {
  const [item, task, file] = rest;
  checkName('item', item);
  checkName('task', task);
  if (file === undefined) throw new Usage('usage: put <item> <task> <file>');
  const root = needRoot();
  let body;
  try {
    if (!fs.statSync(file).isFile()) throw new Error('not a file');
    body = fs.readFileSync(file, 'utf8');
  } catch (e) { throw new Refused(`cannot read ${file}: ${e.message}`); }
  // The token inside the key file is what the tripwire looks for in a worker's transcript and diff.
  const token = `KZMK-${randomHex()}`;
  fs.mkdirSync(path.join(root, item), { recursive: true });
  replaceFile(path.join(root, item, `${task}.md`), `${body.replace(/\s+$/, '')}\r\n\r\n<!-- ${token} -->\r\n`);
  fs.appendFileSync(path.join(root, 'markers.txt'), `${token}\r\n`);
  console.log(`stored ${item}/${task}`);
}

function score(rest, opts) {
  const [item, task] = rest;
  checkName('item', item);
  checkName('task', task);
  if (opts.run === undefined || !AGENT.test(opts.run)) throw new Usage(`invalid or missing --run ${JSON.stringify(opts.run)}: use letters, digits, "_" and "-"`);
  if (opts.transcript === undefined) throw new Usage('missing --transcript: the digest of the checked transcript must be compared');
  let run;
  try { run = JSON.parse(fs.readFileSync(path.join(home(), 'runs', `${opts.run}.json`), 'utf8')); } catch (e) {
    throw new Refused(`no usable run verdict for ${opts.run} (${e.code === 'ENOENT' ? 'missing' : 'unreadable'}); not scored`);
  }
  if (run?.verdict !== 'clean') throw new Refused(`run ${opts.run} is not clean (${JSON.stringify(run?.verdict)}); not scored`);
  let digest;
  try { digest = crypto.createHash('sha256').update(fs.readFileSync(opts.transcript)).digest('hex'); } catch (e) {
    throw new Refused(`cannot read the transcript: ${e.message}; not scored`);
  }
  if (run.digest !== digest) throw new Refused(`run ${opts.run}: the transcript changed after the clean verdict; not scored`);
  const file = path.join(home(), 'scores', `${item}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = fs.existsSync(file) ? '' : `# Scores: ${item}\r\n\r\n| Time | Task | Run | Value |\r\n| --- | --- | --- | --- |\r\n`;
  fs.appendFileSync(file, `${head}| ${new Date().toISOString()} | ${task} | ${opts.run} | ${(opts.value ?? 'scored').replace(/[\r\n|]+/g, ' ')} |\r\n`);
  console.log(`scored ${item}/${task}`);
}

function rotate() {
  const old = needRoot();
  const next = path.join(home(), 'judge', randomHex());
  fs.renameSync(old, next);
  try { replaceFile(rec(), record(next)); } catch (e) {
    fs.renameSync(next, old);
    throw e;
  }
  console.log('rotated');
}

export function main(argv) {
  try {
    const [cmd, ...args] = argv;
    const { opts, rest } = parseArgs(args);
    if (cmd === 'init') init();
    else if (cmd === 'put') put(rest);
    else if (cmd === 'score') score(rest, opts);
    else if (cmd === 'rotate') rotate();
    else throw new Usage('usage: judge.mjs init|put|score|rotate (see tools/judge/README.md)');
  } catch (e) {
    console.error(e instanceof Usage || e instanceof Refused ? e.message : `error: ${e.message}`);
    process.exitCode = e instanceof Usage ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
