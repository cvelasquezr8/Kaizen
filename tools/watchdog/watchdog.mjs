#!/usr/bin/env node
// Worker stall watchdog. A background worker that hangs never reports by itself, so watch its transcript instead of
// polling with the model (every poll rereads the whole context). This process costs no tokens while it waits and
// exits only when the worker finished or showed no activity for the stall window.
//
// Usage: node watchdog.mjs <transcript.jsonl> [--stall <seconds>=300] [--every <seconds>=60] [--wait <seconds>=60] [extra paths...]
// Activity = the transcript or any file under an extra path (file or folder, searched recursively) modified within
// the stall window. Extra paths stop false alarms while a long foreground command keeps the transcript quiet but
// writes its own outputs.
// Exit: 0 worker finished (sibling <name>.meta.json has finished:true), silent. 2 STALLED, with the last two
// transcript lines on stderr. 4 MISSING transcript after the wait (a worker that finishes before its transcript
// appears still exits 0). 1 bad arguments.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

function newestMtime(p) {
  let newest = 0;
  const walk = (x) => {
    let st;
    try { st = fs.statSync(x); } catch { return; }
    if (st.isDirectory()) for (const e of fs.readdirSync(x)) walk(path.join(x, e));
    else newest = Math.max(newest, st.mtimeMs);
  };
  walk(p);
  return newest;
}

function isFinished(file) {
  try {
    return JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '') + '.meta.json', 'utf8')).finished === true;
  } catch {
    return false;
  }
}

// Last two complete lines of the transcript, each cut to 300 characters. Reads backward from the end in growing
// chunks (up to 256 KB) so a large file is not loaded and a long final line does not hide the one before it.
function tailLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const cap = Math.min(size, 256 * 1024);
    for (let len = Math.min(cap, 4096); ; len = Math.min(cap, len * 4)) {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let parts = buf.toString('utf8').split('\n');
      if (len < size) parts = parts.slice(1); // the first part may start mid-line
      const lines = parts.map((l) => l.replace(/\r$/, '')).filter(Boolean);
      if (lines.length >= 2 || len === cap) return lines.slice(-2).map((l) => l.slice(0, 300));
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Resolves to { status: 'finished' | 'stalled' | 'missing', message }.
export async function watch(file, { stallSec = 300, everySec = 60, waitSec = 60, extra = [] } = {}) {
  for (let waited = 0; !fs.existsSync(file); waited += 0.25) {
    if (isFinished(file)) return { status: 'finished', message: '' };
    if (waited >= waitSec) return { status: 'missing', message: `MISSING ${file}` };
    await sleep(0.25);
  }
  for (;;) {
    if (isFinished(file)) return { status: 'finished', message: '' };
    const newest = Math.max(...[file, ...extra].map(newestMtime));
    if (Date.now() - newest > stallSec * 1000) {
      const head = `STALLED: no write in ${stallSec} s under ${file}${extra.length ? ` and ${extra.join(' ')}` : ''}`;
      return { status: 'stalled', message: [head, ...tailLines(file)].join('\n') };
    }
    await sleep(everySec);
  }
}

function parseArgs(argv) {
  const opts = { stallSec: 300, everySec: 60, waitSec: 60, extra: [] };
  const names = { '--stall': 'stallSec', '--every': 'everySec', '--wait': 'waitSec' };
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (names[argv[i]]) {
      if (!/^\d+(\.\d+)?$/.test(argv[i + 1] ?? '')) return null;
      opts[names[argv[i]]] = Number(argv[++i]);
    } else if (argv[i].startsWith('--')) return null;
    else files.push(argv[i]);
  }
  if (!files.length || opts.stallSec <= 0 || opts.everySec <= 0) return null;
  opts.extra = files.slice(1);
  return { file: files[0], opts };
}

const EXIT = { finished: 0, stalled: 2, missing: 4 };

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error('usage: node watchdog.mjs <transcript.jsonl> [--stall <seconds>] [--every <seconds>] [--wait <seconds>] [extra paths...]');
    process.exit(1);
  }
  const r = await watch(parsed.file, parsed.opts);
  if (r.message) console.error(r.message);
  process.exit(EXIT[r.status]);
}
