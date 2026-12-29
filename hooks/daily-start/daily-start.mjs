#!/usr/bin/env node
// class: advisory - it only reports and starts a background runner; a failure here must never block or disturb the start of a session.
// SessionStart hook: tells the model which scheduled functions are late, failed or found something and whether the installed
// copy is behind, then starts the daily runner in the background when a job is due. Plain text on stdout, exit 0 always.
// See README.md in this folder.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { logRun } from '../lib/guard-core.mjs';
import { behindLine } from './behind.mjs';

const BUDGET_MS = 1500; // from the start of the process; past it no more text is worked out
const LINE_MAX = 300;
const NAMES_MAX = 5;
const NO_ROOT = 'Kaizen: KAIZEN_ROOT is not set or has no checks/schedule.mjs, so the scheduled functions are not checked.';
const MARK = /^found-\d{4}-\d{2}-\d{2}-.+\.mark$/;

const spent = () => performance.now() >= BUDGET_MS;
const printable = (text) => text.replace(/\p{Cc}/gu, '?');
const cut = (line) => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 3)}...` : line);
const pad = (n) => String(n).padStart(2, '0');
const dayOf = (now) => { const d = new Date(now); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

// The schedule module of the checkout KAIZEN_ROOT names, or null. A relative path would depend on the folder of the session.
function scheduleModule(root) {
  if (!root || !path.isAbsolute(root)) return null;
  const file = path.join(root, 'checks', 'schedule.mjs');
  try { return fs.statSync(file).isFile() ? file : null; } catch { return null; }
}

function lateLine(items) {
  const late = items.filter((i) => ['NEVER', 'LATE', 'FAILED'].includes(i.status)).map((i) => {
    const head = [i.id, i.name].filter(Boolean).join(' ');
    // The reason is only in the printed line of the item, after its status, id and name.
    const detail = i.line.slice(`${i.status} ${head}: `.length);
    const why = i.status === 'NEVER' ? 'never ran' : i.status === 'LATE' ? `${detail} days old` : detail;
    return `${head} (${why})`;
  });
  return late.length ? cut(printable(`Kaizen, late or failed: ${late.join(', ')}`)) : null;
}

// True when this function with these names was not shown yet today. The mark is made with an exclusive create, so of two
// sessions at once only one gets true. A mark that cannot be made hides nothing.
function unseen(dir, day, { id, named }) {
  const key = crypto.createHash('sha256').update(JSON.stringify([...named].sort())).digest('hex').slice(0, 16);
  try { fs.writeFileSync(path.join(dir, `found-${day}-${id}-${key}.mark`), '', { flag: 'wx' }); } catch (e) { return e.code !== 'EEXIST'; }
  return true;
}

// A mark that cannot be removed now is tried again at a later start.
function dropOldMarks(dir, day) {
  let files = [];
  try { files = fs.readdirSync(dir); } catch { /* no folder, or it cannot be listed */ }
  for (const file of files) {
    if (!MARK.test(file) || file.startsWith(`found-${day}-`)) continue;
    try { fs.rmSync(path.join(dir, file), { force: true }); } catch { /* stays */ }
  }
}

function foundLine(items, dir, now) {
  const day = dayOf(now);
  dropOldMarks(dir, day);
  let line = 'Kaizen, found: ';
  let count = 0;
  for (const item of items.filter((i) => i.status === 'FOUND')) {
    const more = item.named.length - NAMES_MAX;
    const names = `${item.named.slice(0, NAMES_MAX).join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
    const text = printable(`${count ? ', ' : ''}${item.id} ${item.name}: ${names}`);
    // One that does not fit is left unmarked, so that a later session shows it.
    if (count && line.length + text.length > LINE_MAX) continue;
    if (!unseen(dir, day, item)) continue;
    line += text;
    count++;
  }
  return count ? cut(line) : null;
}

// Starts the runner when a built job is due, and does not wait for it: the lock of the runner keeps one of several.
// Returns { started, broken }; broken when a job is due and no runner could be started.
function startRunner({ checkout, home, table, now, isDue, readResult }) {
  const due = Object.entries(table).some(([id, e]) => e?.state === 'built' && e.kind === 'job' && isDue(e, readResult(home, id), now));
  if (!due) return { started: false, broken: false };
  const runner = path.join(checkout, 'tools', 'daily', 'daily.mjs');
  let child;
  try {
    if (fs.existsSync(runner)) {
      child = spawn(process.execPath, [runner, 'run'], { cwd: checkout, detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', () => {}); // without a listener a failed start would end the hook with an error
      child.unref();
    }
  } catch { /* said in the run line */ }
  const started = child?.pid !== undefined;
  return { started, broken: !started };
}

const record = { session: '', source: null, lines: 0, started: false, verdict: 'ok' };

function print(lines) {
  if (!lines.length) return;
  fs.writeSync(1, lines.map((l) => `${l}\n`).join(''));
  record.lines = lines.length;
}

async function main(now) {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
  record.session = input.session_id;
  record.source = typeof input.source === 'string' ? input.source : null;
  // A compaction is not a start the owner sees, so it gets no text; the runner is still started.
  const silent = record.source === 'compact';

  const checkout = process.env.KAIZEN_ROOT;
  const file = scheduleModule(checkout);
  if (!file) {
    record.verdict = 'no-root';
    print(silent ? [] : [NO_ROOT]);
    return;
  }
  const { loadTable, stateDir, readResult, isDue, schedule } = await import(pathToFileURL(file).href);
  const table = loadTable();
  const home = os.homedir();
  const lines = [];
  if (!silent && !spent()) {
    const { items } = schedule({ home, table, now });
    // An item with no id is the state folder itself: nothing it holds can be trusted or written.
    if (items.some((i) => i.id === null)) throw new Error('the state folder cannot be listed');
    const late = lateLine(items);
    if (late) lines.push(late);
    if (!spent()) {
      const found = foundLine(items, stateDir(home), now);
      if (found) lines.push(found);
    }
    if (!spent()) {
      const behind = behindLine(checkout, { left: () => BUDGET_MS - performance.now() });
      if (behind) lines.push(cut(printable(behind)));
    }
  }
  if (!silent && spent()) record.verdict = 'over-budget';

  const { started, broken } = startRunner({ checkout, home, table, now, isDue, readResult });
  record.started = started;
  if (broken) record.verdict = 'runner-not-started';
  print(lines);
}

try {
  await main(Date.now());
} catch {
  record.verdict = 'error'; // nothing is printed: a failure of this hook must not reach the session
}
logRun('daily-start', { ...record, ms: Math.round(performance.now()) });
