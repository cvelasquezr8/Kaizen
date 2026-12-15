#!/usr/bin/env node
// Worker stall watchdog. A background worker that hangs never reports by itself, so watch its transcript instead of
// polling with the model (every poll rereads the whole context). This process costs no tokens while it waits and
// exits only when the worker finished or showed no activity for the stall window.
//
// Usage: node watchdog.mjs <transcript.jsonl> [--stall <seconds>=300] [--every <seconds>=60] [--wait <seconds>=60] [extra paths...]
// Activity = the transcript, its sibling <name>.heartbeat (any process may write it as a liveness signal), or any
// file under an extra path (file or folder, searched recursively) modified within the stall window. Extra paths and
// the heartbeat stop false alarms while a long foreground command keeps the transcript quiet but writes its own outputs.
// Exit: 0 worker finished, silent: sibling <name>.meta.json has finished:true, or the worker was deliberately stopped
// (a confirmed TaskStop or a killed notification for its id is the latest event in the parent transcript; see
// stopReader). 2 STALLED, with the last two transcript lines on stderr. 4 MISSING transcript after the wait (a worker
// that finishes or is stopped before its transcript appears still exits 0). 1 bad arguments.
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

// A deliberately stopped agent never gets finished:true in its meta, so read its parent transcript
// <root>/<session>.jsonl (agent file: <root>/<session>/subagents/agent-<id>.jsonl). Latest event for the id, in file
// order: a TaskStop call confirmed by its own successful result, or a killed notification, means stopped; a later
// SendMessage to the id (resume) or a later notification with another status ends the stop. Results count only when
// their tool_use_id is a pending TaskStop call for the id, notifications only on queue-operation enqueue lines, so
// quoted text never counts. Incremental: each call reads only the bytes after the last offset; the bytes of an
// unfinished last line stay as a Buffer so a UTF-8 character split across two reads is safe. Never throws.
export function stopReader(agentFile, io = fs) {
  const name = /^agent-(.+)\.jsonl$/.exec(path.basename(agentFile));
  const sub = path.dirname(agentFile);
  if (!name || path.basename(sub) !== 'subagents') return { stopped: () => false, offset: 0 };
  const id = name[1];
  const parent = path.dirname(sub) + '.jsonl';
  let offset = 0;
  let rest = Buffer.alloc(0);
  let last = null;
  const pending = new Set();

  const confirms = (content) => {
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((x) => (typeof x?.text === 'string' ? x.text : '')).join('') : '';
    try {
      const r = JSON.parse(text);
      return r?.task_id === id && typeof r.message === 'string' && r.message.startsWith('Successfully stopped task: ');
    } catch {
      return false;
    }
  };
  const apply = (line) => {
    if (!line.includes(id) && ![...pending].some((p) => line.includes(p))) return;
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const items = Array.isArray(o?.message?.content) ? o.message.content : [];
    if (o?.type === 'assistant') {
      for (const x of items) {
        if (x?.type !== 'tool_use') continue;
        if (x.name === 'TaskStop' && x.input?.task_id === id) pending.add(x.id);
        else if (x.name === 'SendMessage' && x.input?.to === id) { last = 'resumed'; pending.clear(); }
      }
    } else if (o?.type === 'user') {
      for (const x of items) {
        if (x?.type !== 'tool_result' || !pending.delete(x.tool_use_id)) continue;
        if (!x.is_error && confirms(x.content)) last = 'stopped';
      }
    } else if (o?.type === 'queue-operation' && o.operation === 'enqueue' && typeof o.content === 'string' && o.content.startsWith('<task-notification>')) {
      if (/<task-id>([^<]*)<\/task-id>/.exec(o.content)?.[1] === id) last = /<status>([^<]*)<\/status>/.exec(o.content)?.[1] === 'killed' ? 'stopped' : 'resumed';
    }
  };
  const read = () => {
    const fd = io.openSync(parent, 'r');
    try {
      const st = io.fstatSync(fd);
      if (!st.isFile()) throw new Error('not a file');
      const size = st.size;
      if (size < offset) { offset = 0; rest = Buffer.alloc(0); last = null; pending.clear(); }
      const chunk = Buffer.alloc(size - offset);
      let got = 0;
      for (let n; got < chunk.length && (n = io.readSync(fd, chunk, got, chunk.length - got, offset + got)) > 0;) got += n;
      offset += got;
      const data = Buffer.concat([rest, chunk.subarray(0, got)]);
      const end = data.lastIndexOf(10) + 1;
      rest = data.subarray(end);
      for (const line of data.subarray(0, end).toString('utf8').split('\n')) apply(line.replace(/\r$/, ''));
    } finally {
      io.closeSync(fd);
    }
  };
  return {
    stopped() {
      try { read(); } catch { /* missing or unreadable parent: keep the last state */ }
      return last === 'stopped';
    },
    get offset() { return offset; },
  };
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
  const reader = stopReader(file);
  const done = () => isFinished(file) || reader.stopped();
  for (let waited = 0; !fs.existsSync(file); waited += 0.25) {
    if (done()) return { status: 'finished', message: '' };
    if (waited >= waitSec) return { status: 'missing', message: `MISSING ${file}` };
    await sleep(0.25);
  }
  for (;;) {
    if (done()) return { status: 'finished', message: '' };
    const newest = Math.max(...[file, file.replace(/\.jsonl$/, '') + '.heartbeat', ...extra].map(newestMtime));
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
