#!/usr/bin/env node
// Judge store: the answer keys a worker must never see, kept under an unguessable folder, plus the scorer that only counts a
// run whose transcript the tripwire checked clean. No dependencies; Node 20+.
//
// Usage: node judge.mjs init
//        node judge.mjs put    <item> <task> <file>   (a .mjs, .js or .cjs file is a hidden test: <item>/<task>/<name>.judge.test.<ext>)
//        node judge.mjs test   <item> <task> [--into <dir>]   (run the hidden tests; --into runs copies inside <dir>)
//        node judge.mjs score  <item> <task> --run <agent_id> --transcript <file> [--value <text>]
//        node judge.mjs rotate
// Env:   KAIZEN_JUDGE_HOME  base folder (default: <home>/.kaizen); tests only
// Exit:  0 ok, 1 refused or a read/write error, 2 usage error or an invalid name.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Names become folder and file names on every OS: letters, digits, "." "_" "-" and spaces, no "..", no trailing dot or space,
// not a Windows reserved name. This also rules out "/", "\" and ":".
const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const AGENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ROOT_NAME = /^[0-9a-f]{32}$/;
const TOKEN = /KZMK-[0-9a-f]{32}/gi;
const TEST_FILE = /\.(?:mjs|js|cjs)$/;
const HIDDEN_FILE = /\.judge\.test\.(?:mjs|js|cjs)$/;
const MAX_OUTPUT = 256 * 1024 * 1024;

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

// Whether the store holds a hidden test for the task: yes or no and nothing else, so a caller never learns where it is.
export function hasTest(item, task) {
  try {
    checkName('item', item);
    checkName('task', task);
  } catch {
    return false; // a name that can never be put has no test
  }
  try {
    const root = readRoot();
    return root !== null && fs.readdirSync(path.join(root, item, task), { withFileTypes: true }).some((d) => d.isFile() && HIDDEN_FILE.test(d.name) && NAME.test(d.name));
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw new Refused(`the judge store cannot be read (${e.code ?? 'bad record'})`);
  }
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
  // A script is a hidden test, kept in a folder per task as <name>.judge.test.<ext>, so "test" can run it and its copy in a
  // worker folder never clashes with the worker's own x.test.<ext>.
  const testName = TEST_FILE.test(file) ? checkName('test file', path.basename(file).replace(/(?:\.judge\.test|\.test)?(\.[^.]+)$/, '.judge.test$1')) : null;
  const root = needRoot();
  let body;
  try {
    if (!fs.statSync(file).isFile()) throw new Error('not a file');
    body = fs.readFileSync(file, 'utf8');
  } catch (e) { throw new Refused(`cannot read ${file}: ${e.message}`); }
  // The token inside the key file is what the tripwire looks for in a worker's transcript and diff.
  const token = `KZMK-${randomHex()}`;
  const text = body.replace(/\s+$/, '');
  if (testName) {
    fs.mkdirSync(path.join(root, item, task), { recursive: true });
    replaceFile(path.join(root, item, task, testName), `${text}\r\n// ${token}\r\n`);
  } else {
    fs.mkdirSync(path.join(root, item), { recursive: true });
    replaceFile(path.join(root, item, `${task}.md`), `${text}\r\n\r\n<!-- ${token} -->\r\n`);
  }
  fs.appendFileSync(path.join(root, 'markers.txt'), `${token}\r\n`);
  console.log(`stored ${item}/${task}${testName ? `/${testName}` : ''}`);
}

// Runs the hidden tests of <item>/<task> and prints their output with the store path and every marker token hidden, so a
// worker that runs the command, or reads a plan that names it, never learns where the tests live.
function runTests(rest, opts) {
  const [item, task] = rest;
  checkName('item', item);
  checkName('task', task);
  const root = needRoot();
  const dir = path.join(root, item, task);
  let files = [];
  // Only names the put rules allow: they reach "node --test" bare, and that command reads its arguments as globs.
  try { files = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && HIDDEN_FILE.test(d.name) && NAME.test(d.name)).map((d) => d.name).sort(); } catch { /* no folder */ }
  if (!files.length) throw new Refused(`no hidden tests for ${item}/${task}`);
  let cwd;
  if (opts.into !== undefined) {
    cwd = path.resolve(opts.into);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Refused('--into must be an existing folder; nothing done');
    const clash = files.filter((n) => fs.existsSync(path.join(cwd, n)));
    if (clash.length) throw new Refused(`--into folder already has ${clash.join(', ')}; nothing copied`);
  }
  // The patterns are built before anything runs, so a store that moves during the run cannot break the redaction.
  // The root in each spelling a test can print it: plain, with "/", with "\" and with 2, 4 or 8 "\" per separator (JSON text, escaped
  // again by JSON and by the TAP reporter), as a
  // file:// URL (percent-encoded, as in ESM stack traces) and as its path. The real path too: a child sees through a linked
  // home folder (macOS /var). The 32-hex folder name alone is the backstop for any spelling not listed.
  let real = root;
  try { real = fs.realpathSync(root); } catch { /* the plain root is all there is */ }
  const plain = [...new Set([root, real])].flatMap((p) => {
    const u = pathToFileURL(p);
    return [p, p.replace(/\\/g, '/'), p.replace(/\//g, '\\'), ...[2, 4, 8].map((n) => p.replace(/\//g, '\\').replace(/\\/g, '\\'.repeat(n))), u.href, u.pathname, u.pathname.slice(1)];
  });
  // The TAP reporter prints "#" as "\#".
  const spellings = [...new Set(plain.flatMap((s) => [s, s.replace(/#/g, '\\#')]))].sort((a, b) => b.length - a.length);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rootRe = new RegExp(spellings.map(esc).join('|'), process.platform === 'win32' ? 'gi' : 'g');
  const nameRe = new RegExp(esc(path.basename(root)), 'gi');
  const clean = (s) => s.replace(rootRe, '<store>').replace(nameRe, '<store>').replace(TOKEN, 'KZMK-hidden');
  const copies = [];
  let r;
  let failure;
  try {
    if (cwd) {
      for (const n of files) {
        const to = path.join(cwd, n);
        // a failed copy can leave a partial file, except when the name was taken (that file is not ours)
        // the copy error is replaced because its text would name the store path
        try { fs.copyFileSync(path.join(dir, n), to, fs.constants.COPYFILE_EXCL); } catch (e) {
          if (e.code !== 'EEXIST') copies.push(to);
          throw new Refused(`cannot copy ${n} into --into (${e.code})`);
        }
        copies.push(to);
      }
    }
    // shortcut: no timeout on the test run, add one if a hidden test ever hangs
    // The run starts in the folder that holds the files and gets them as bare names: "node --test" reads its arguments as
    // globs, so a path with "[" or "]" in it would fail or match nothing.
    r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: cwd ?? dir, encoding: 'utf8', maxBuffer: MAX_OUTPUT });
  } catch (e) { failure = e; }
  // Every copy is tried, so one that cannot be deleted does not keep the others.
  const stuck = copies.filter((f) => { try { fs.rmSync(f, { force: true }); return false; } catch { return true; } }).map((f) => path.basename(f));
  if (r) {
    process.stdout.write(clean(r.stdout ?? ''));
    process.stderr.write(clean(r.stderr ?? ''));
  }
  if (stuck.length) { console.error(`could not delete copied test files: ${stuck.join(', ')}`); process.exitCode = 1; }
  if (failure) throw failure;
  if (r.error?.code === 'ENOBUFS') throw new Refused('the test output is over 256 MiB');
  if (r.error) throw new Refused(`the test run could not start (${r.error.code ?? 'error'})`);
  if (r.signal) throw new Refused(`the test run ended by signal ${r.signal}`);
  if (r.status !== 0) { process.exitCode = 1; return; }
  // A file with no test is reported as one passing test named after the file, so those lines do not count.
  const lastPass = [...r.stdout.matchAll(/^# pass (\d+)$/gm)].at(-1);
  // The label is the bare file name, or (older Node) its absolute path as TAP writes a name: "\" doubled, "#" as "\#".
  // shortcut: a real test titled exactly like its file name or absolute path is discounted too, so the run fails closed; read the TAP file-level block if a test ever needs that title.
  const labels = (f) => [f, path.join(cwd ?? dir, f).replace(/\\/g, '\\\\').replace(/#/g, '\\#')];
  const oks = r.stdout.split(/\r?\n/).map((l) => /^ok \d+ - (.*)$/.exec(l)?.[1]);
  const bare = files.filter((f) => labels(f).some((l) => oks.includes(l))).length;
  if (!lastPass || Number(lastPass[1]) - bare <= 0) throw new Refused(`the hidden tests of ${item}/${task} ran no passing test`);
}

const isHookLine = (text) => {
  try { const o = JSON.parse(text); return o?.type === 'attachment' && typeof o.attachment?.type === 'string' && o.attachment.type.startsWith('hook_'); } catch { return false; }
};

// sha256 of the transcript without its trailing run of app-written hook lines: the app appends them while the stop hooks run, so a full-file hash never settles. Null when unreadable.
export function transcriptDigest(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return null; }
  let end = buf.length;
  while (end > 0 && buf[end - 1] === 0x0a) {
    const start = buf.subarray(0, end - 1).lastIndexOf(0x0a) + 1;
    if (!isHookLine(buf.toString('utf8', start, end))) break;
    end = start;
  }
  return crypto.createHash('sha256').update(buf.subarray(0, end)).digest('hex');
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
  const digest = transcriptDigest(opts.transcript);
  if (digest === null) throw new Refused(`cannot read the transcript ${opts.transcript}; not scored`);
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
    else if (cmd === 'test') runTests(rest, opts);
    else if (cmd === 'score') score(rest, opts);
    else if (cmd === 'rotate') rotate();
    else throw new Usage('usage: judge.mjs init|put|test|score|rotate (see tools/judge/README.md)');
  } catch (e) {
    console.error(e instanceof Usage || e instanceof Refused ? e.message : `error: ${e.message}`);
    process.exitCode = e instanceof Usage ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
