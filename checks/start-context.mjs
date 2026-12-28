#!/usr/bin/env node
// Size budget for what a session loads before the first word (core, owner text, MCP instructions, tool descriptions, skills
// list): the input tokens of the first model call of each main session of the last 7 days, as a median per surface. CORE.md
// and the skill descriptions have their own limits; this one limits the total. Read-only: it reads transcripts and writes
// nothing.
// A session started from another one (its measured row has `entrypointInherited`) is left out: it carries the other's
// surface but starts almost empty, so many of them pull the median down and hide an excess.
//
// Usage: node checks/start-context.mjs [--home <dir>]   (default: the home folder)
// Exit:  0 inside the budget or nothing to judge, 1 over budget, 2 usage error or a transcripts folder that cannot be listed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WINDOW_DAYS = 7;
// Tokens. The desktop app loads its own tools, so it has its own number; `other` is every other surface.
const BUDGET = { 'claude-desktop': 90000, other: 75000 };
// A surface with fewer sessions is shown, not judged: one forked or resumed session starts with a whole conversation.
const MIN_SESSIONS = 5;
const CHUNK = 64 * 1024;
const INPUT = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

// The lines of an open file, read in chunks so the caller can stop early: transcripts can be tens of MB.
function* lines(fd) {
  const chunk = Buffer.alloc(CHUNK);
  let pieces = [];
  for (let n; (n = fs.readSync(fd, chunk, 0, CHUNK, null)) > 0;) {
    const data = chunk.subarray(0, n);
    let from = 0;
    for (let at; (at = data.indexOf(10, from)) >= 0; from = at + 1) {
      yield Buffer.concat([...pieces, data.subarray(from, at)]).toString('utf8');
      pieces = [];
    }
    // Copied: the next read reuses the chunk.
    pieces.push(Buffer.from(data.subarray(from)));
  }
  yield Buffer.concat(pieces).toString('utf8');
}

// The first model call of the main conversation in a transcript, or null when it has none, the session is left out or the
// file cannot be opened or read.
function firstCall(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    let surface = 'unknown';
    for (const line of lines(fd)) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (typeof row?.entrypoint === 'string') surface = row.entrypoint;
      if (row?.type !== 'assistant' || row.isSidechain === true) continue;
      const tokens = INPUT.reduce((sum, key) => sum + (Number(row.message?.usage?.[key]) || 0), 0);
      if (tokens > 0) return row.entrypointInherited === true ? null : { surface, tokens, time: Date.parse(row.timestamp) };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// When a file was last modified, NaN when it cannot be told (removed meanwhile, or stat fails).
function modified(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return NaN; }
}

// The entries of a folder, none when it does not exist. Any other error (it cannot be listed) throws.
function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

// { sessions, over, text }: the sessions counted, whether a judged surface is over its budget, and one line of text.
export function startContext({ home, now = Date.now() }) {
  const since = now - WINDOW_DAYS * 86400000;
  const root = path.join(home, '.claude', 'projects');
  const totals = new Map();
  let sessions = 0;
  // Top level of each project folder only: subagent transcripts sit deeper.
  for (const folder of entries(root).filter((e) => e.isDirectory())) {
    for (const e of entries(path.join(root, folder.name))) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const file = path.join(root, folder.name, e.name);
      // The age of the file first: it spares reading the old ones.
      if (!(modified(file) >= since)) continue;
      const call = firstCall(file);
      if (!(call?.time >= since)) continue;
      if (!totals.has(call.surface)) totals.set(call.surface, []);
      totals.get(call.surface).push(call.tokens);
      sessions++;
    }
  }
  let over = false;
  const parts = [...totals.keys()].sort().map((surface) => {
    const sorted = totals.get(surface).sort((a, b) => a - b);
    const count = sorted.length;
    // The upper median of an even count.
    const median = sorted[Math.floor(count / 2)];
    const n = `${count} session${count === 1 ? '' : 's'}`;
    if (count < MIN_SESSIONS) return `${surface} median ${median} (${n}, not judged)`;
    const budget = Object.hasOwn(BUDGET, surface) ? BUDGET[surface] : BUDGET.other;
    over ||= median > budget;
    return `${surface} median ${median} of ${budget} tokens (${n})`;
  });
  return { sessions, over, text: parts.join('; ') || `no session in the last ${WINDOW_DAYS} days to measure` };
}

function main(argv) {
  if (argv.length && !(argv.length === 2 && argv[0] === '--home' && argv[1] && !argv[1].startsWith('--'))) {
    console.error('usage: node checks/start-context.mjs [--home <dir>]');
    process.exitCode = 2;
    return;
  }
  let result;
  try {
    result = startContext({ home: path.resolve(argv[1] ?? os.homedir()) });
  } catch (e) {
    // Not exit 1: that means over the budget.
    console.error(`start-context: cannot check: ${e.message}`);
    process.exitCode = 2;
    return;
  }
  console.log(`START-CONTEXT ${result.over ? 'OVER' : 'OK'}: ${result.text}`);
  process.exitCode = result.over ? 1 : 0;
}

if (path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1] || '').toLowerCase()) main(process.argv.slice(2));
