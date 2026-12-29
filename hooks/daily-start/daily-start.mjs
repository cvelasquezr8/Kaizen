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

// A session started from a git hook carries the variables of that repository: they would send the git of this process, and of
// the runner it starts, there. The settings (GIT_CONFIG...) choose no repository and stay.
for (const key of Object.keys(process.env)) if (/^GIT_(?!CONFIG)/i.test(key)) delete process.env[key];

const BUDGET_MS = 1500; // from the start of the process; past it no more text is worked out
const LINE_MAX = 300;
const NAMES_MAX = 5;
const LATE = 'Kaizen, late or failed: ';
const NO_ROOT = 'Kaizen: KAIZEN_ROOT is not set or has no checks/schedule.mjs, so the scheduled functions are not checked.';
const MARK = /^found-\d{4}-\d{2}-\d{2}-.+\.mark$/;

const spent = () => performance.now() >= BUDGET_MS;
// Control and format characters and the two separators could hide text, turn it round or start a new line, and the other
// characters that show nothing could hide it too.
const printable = (text) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, '?');
const cut = (line) => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 3)}...` : line);
const pad = (n) => String(n).padStart(2, '0');
const dayOf = (now) => { const d = new Date(now); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

// One place from whatever folder: on Windows a path with no drive or share is one on the drive of the session.
const rooted = (p) => path.isAbsolute(p) && (process.platform !== 'win32' || /^([a-z]:|[\\/]{2}[^\\/])/i.test(p));

// The schedule module of the checkout KAIZEN_ROOT names, or null. Any other path would depend on the folder of the session.
function scheduleModule(root) {
  if (!root || !rooted(root)) return null;
  const file = path.join(root, 'checks', 'schedule.mjs');
  try { return fs.statSync(file).isFile() ? file : null; } catch { return null; }
}

// Each reason gets an equal share of `room`; one that needs less leaves the rest to the longer ones.
function shares(reasons, room) {
  const out = [...reasons];
  const shortestFirst = reasons.map((_, i) => i).sort((a, b) => reasons[a].length - reasons[b].length);
  let left = room;
  shortestFirst.forEach((i, n) => {
    const share = Math.floor(left / (shortestFirst.length - n));
    if (out[i].length > share) out[i] = `${out[i].slice(0, share - 3)}...`;
    left -= out[i].length;
  });
  return out;
}

// `), ` ends an item, also for the proof of a start: nothing inside an item may look like that.
const inItem = (text) => printable(text).replaceAll('), ', '); ');

// Every function that is late or failed is named: the reasons are what gets shorter.
function lateLine(items) {
  const late = items.filter((i) => ['NEVER', 'LATE', 'FAILED'].includes(i.status)).map((i) => {
    const head = [i.id, i.name].filter(Boolean).join(' ');
    // The reason is only in the printed line of the item, after its status, id and name.
    const detail = i.line.slice(`${i.status} ${head}: `.length);
    const why = i.status === 'NEVER' ? 'never ran' : i.status === 'LATE' ? `${detail} days old` : detail;
    return { head: inItem(head), why: inItem(why) };
  });
  if (!late.length) return null;
  // As many as fit with at least `...` for each reason, and the first one whatever its length.
  for (let shown = late.length; ; shown--) {
    const part = late.slice(0, shown);
    const more = shown < late.length ? `, and ${late.length - shown} more` : '';
    // What the names, their ` ()`, the commas and the end of the line leave for the reasons.
    const room = LINE_MAX - LATE.length - more.length - part.reduce((n, i) => n + i.head.length + 5, -2);
    if (shown > 1 && room < part.reduce((n, i) => n + Math.min(i.why.length, 3), 0)) continue;
    if (shown === 1) {
      // Alone, the first one shares the line between its name and its reason: a name too long for it still leaves the reason
      // and the count their place.
      const [head, why] = shares([part[0].head, part[0].why], room + part[0].head.length);
      return `${LATE}${head} (${why})${more}`;
    }
    const reasons = shares(part.map((i) => i.why), room);
    return `${LATE}${part.map((i, n) => `${i.head} (${reasons[n]})`).join(', ')}${more}`;
  }
}

// True when this function with these names was not shown yet today. The mark is made with an exclusive create, so of two
// sessions at once only one gets true. A mark that cannot be made hides nothing.
function unseen(dir, day, { id, named }) {
  const key = crypto.createHash('sha256').update(JSON.stringify([...named].sort())).digest('hex').slice(0, 16);
  try { fs.writeFileSync(path.join(dir, `found-${day}-${id}-${key}.mark`), '', { flag: 'wx' }); } catch (e) { return e.code !== 'EEXIST'; }
  return true;
}

// Only marks of an earlier day: a start that began before midnight must not remove those of the new one. A mark that cannot
// be removed now is tried again at a later start.
function dropOldMarks(dir, day) {
  let files = [];
  try { files = fs.readdirSync(dir); } catch { /* no folder, or it cannot be listed */ }
  for (const file of files) {
    if (!MARK.test(file) || file.slice('found-'.length, 'found-'.length + day.length) >= day) continue;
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
// Returns { started, why }; `why` when a job is due and no runner could be started.
async function startRunner({ checkout, home, table, now, isDue, readResult, usableEntry }) {
  // An entry the check calls bad is not asked for its due time: the due rule cannot take every value.
  const due = Object.entries(table).some(([id, e]) => usableEntry(id, e) && e?.state === 'built' && e.kind === 'job' && isDue(e, readResult(home, id), now));
  if (!due) return { started: false };
  const runner = path.join(checkout, 'tools', 'daily', 'daily.mjs');
  try {
    if (!fs.existsSync(runner)) return { started: false, why: 'no script' };
    const child = spawn(process.execPath, [runner, 'run'], { cwd: checkout, detached: true, stdio: 'ignore', windowsHide: true });
    // A start that fails says so in an event on the next turn; without a listener it would end the hook with an error.
    const failure = new Promise((resolve) => { child.on('error', resolve); setImmediate(resolve); });
    child.unref();
    if (child.pid !== undefined) return { started: true };
    return { started: false, why: (await failure)?.code ?? 'no code' };
  } catch (e) {
    return { started: false, why: e.code ?? 'no code' };
  }
}

const record = { session: '', source: null, lines: 0, started: false, verdict: 'ok' };
let step = 'input'; // what the hook is doing, for the run line of a failure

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
  step = 'module';
  const file = scheduleModule(checkout);
  if (!file) {
    record.verdict = 'no-root';
    step = 'output';
    print(silent ? [] : [NO_ROOT]);
    return;
  }
  // A checkout whose module has no check of an entry is taken as it was: every entry is asked.
  const { loadTable, stateDir, readResult, isDue, schedule, usableEntry = () => true } = await import(pathToFileURL(file).href);
  step = 'table';
  const table = loadTable();
  step = 'state';
  const home = os.homedir();
  const lines = [];
  const inTime = !silent && !spent();
  // Read for every source and also past the budget: with a state folder that cannot be listed no runner may start.
  const { items } = schedule({ home, table, now });
  // An item with no id is the state folder itself: nothing it holds can be trusted or written.
  if (items.some((i) => i.id === null)) throw new Error('the state folder cannot be listed');
  if (inTime) {
    const late = lateLine(items);
    if (late) lines.push(late);
    if (!spent()) {
      const found = foundLine(items, stateDir(home), now);
      if (found) lines.push(found);
    }
    if (!spent()) {
      // Loaded here, so that a copy with a file missing still says the other lines.
      try {
        const { behindLine } = await import('./behind.mjs');
        const behind = behindLine(checkout, { left: () => BUDGET_MS - performance.now(), failed: (why) => { record.compare = why; } });
        // Never cut: a command that is cut is of no use.
        if (behind) lines.push(printable(behind));
      } catch {
        record.compare = 'behind.mjs cannot be loaded';
      }
    }
  }
  if (!silent && spent()) record.verdict = 'over-budget';

  const { started, why } = await startRunner({ checkout, home, table, now, isDue, readResult, usableEntry });
  record.started = started;
  if (why) Object.assign(record, { verdict: 'runner-not-started', why });
  step = 'output';
  print(lines);
}

try {
  await main(Date.now());
} catch (e) {
  record.verdict = 'error'; // nothing is printed: a failure of this hook must not reach the session
  // Never the message: it can quote a file or name a path.
  record.why = typeof e?.code === 'string' ? `${step} ${e.code}` : step;
}
try {
  const { logRun } = await import('../lib/guard-core.mjs');
  logRun('daily-start', { ...record, ms: Math.round(performance.now()) });
} catch { /* without the library there is no run log to say it in */ }
