#!/usr/bin/env node
// Which scheduled functions ran in time. checks/schedule.json holds one entry per function id; the last result of each is
// <home>/.claude/kaizen/state/schedule/<id>.json, one folder for the machine whatever the profile. An entry or a result that
// cannot be trusted is FAILED and never counts as OK. The one reader and writer of results and the one due rule live here.
//
// Usage: node checks/schedule.mjs [--home <dir>] [--ran]   (default: the home folder)
// Prints `<STATUS> <id> <name>[: detail]` per function: OK, FOUND <names>, FAILED <reason>, LATE <age in whole days>, NEVER,
// or WAITS (not built yet, not counted). Last line: SCHEDULE OK <built functions>, or SCHEDULE OPEN <not in order>. With
// --ran a function only has to have done its work in time (OK or FOUND), and the line is SCHEDULE RAN <built functions>.
// Exit: 0 all in order, 1 something open or the table cannot be read, 2 usage error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TABLE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schedule.json');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const PERIOD = { day: DAY, week: 7 * DAY, month: 31 * DAY };
// A result dated further ahead than this was not written by a clock that can be compared with this one.
export const FUTURE = 5 * 60000;
const RETRY = 6 * HOUR;
const DAILY_FAILURES = 3;
const RENAME_TRIES = 25;
export const FUNCTION_ID = /^F\d+$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The parser message can quote the file text, so only the kind of the failure is named.
export function loadTable(file = TABLE) {
  let table;
  let why = 'not an object';
  try { table = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { why = e.code ?? 'invalid JSON'; }
  if (!isObject(table)) throw new Error(`cannot read the schedule table ${file}: ${why}`);
  return table;
}

export const stateDir = (home) => path.join(home, '.claude', 'kaizen', 'state', 'schedule');
const resultFile = (home, id) => path.join(stateDir(home), `${id}.json`);

// Why the result of function `id` cannot be used, or null. Its time is judged apart: only the caller knows what time it is.
function problem(r, id) {
  if (!isObject(r)) return 'damaged file';
  if (r.id !== id) return 'the id in the file is not its name';
  if (!['ok', 'found', 'failed'].includes(r.status)) return 'unknown status';
  const whole = r.schema === 1 && typeof r.at === 'string' && Number.isFinite(Date.parse(r.at)) && typeof r.summary === 'string'
    && Array.isArray(r.named) && r.named.every((n) => typeof n === 'string')
    && (r.artifact === null || typeof r.artifact === 'string')
    && (r.failedToday === undefined || (Number.isInteger(r.failedToday) && r.failedToday > 0));
  if (!whole) return 'a field is missing or wrong';
  return r.status === 'found' && !r.named.some((n) => n.trim()) ? 'found with no name' : null;
}

const distrust = (r, now) => r.untrusted ?? (Date.parse(r.at) - now > FUTURE ? 'a time in the future' : null);

// The last result of a function: null when there is none, { untrusted: reason } when the file cannot be used.
export function readResult(home, id) {
  let text;
  try { text = fs.readFileSync(resultFile(home, id), 'utf8'); } catch (e) { return e.code === 'ENOENT' ? null : { untrusted: 'cannot be read' }; }
  let r;
  try { r = JSON.parse(text); } catch { return { untrusted: 'damaged file' }; }
  const why = problem(r, id);
  if (why) return { untrusted: why };
  // Only this reader says that a result cannot be used: a field of that name in the file says nothing.
  delete r.untrusted;
  return r;
}

// Renames a file over another. Windows refuses it for a moment while another process holds the target open, so it is tried
// again a few times.
export function renameOver(from, to) {
  for (let i = 1; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (i >= RENAME_TRIES || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

// Written beside the target and renamed over it, so a reader never sees half a result.
export function writeResult(home, result) {
  const why = FUNCTION_ID.test(result?.id) ? problem(result, result.id) : 'no function id';
  if (why) throw new Error(`invalid schedule result: ${why}`);
  const file = resultFile(home, result.id);
  const temp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(stateDir(home), { recursive: true });
  try {
    // Removed first and made anew, so a link left at the name is not written through.
    fs.rmSync(temp, { force: true });
    fs.writeFileSync(temp, `${JSON.stringify(result)}\n`, { flag: 'wx' });
    renameOver(temp, file);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
}

// Whether a function has to run now. A day is a local day of this machine. A failure is tried again after a few hours, a few
// times in its day, and on any later day, however long the period of the function is.
export function isDue(entry, result, now) {
  if (!result || distrust(result, now)) return true;
  const at = Date.parse(result.at);
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  if (result.status === 'failed') return !today || ((result.failedToday ?? 1) < DAILY_FAILURES && now - at >= RETRY);
  return entry.every === 'day' ? !today : now - at >= PERIOD[entry.every];
}

// Whether the key and the period of a table entry can be used at all: what the check names as bad the runner does not run. A
// list with one period in it would pass for that period where it is used as a key, so the period has to be a string.
export const usableEntry = (id, e) => FUNCTION_ID.test(id) && typeof e?.every === 'string' && Object.hasOwn(PERIOD, e.every);

// Why a table entry cannot be used, or null.
function badEntry(id, e) {
  const whole = isObject(e) && usableEntry(id, e) && typeof e.name === 'string' && e.name !== ''
    && Number.isFinite(e.graceHours) && e.graceHours >= 0 && ['job', 'report'].includes(e.kind) && ['built', 'waits'].includes(e.state)
    && (e.kind !== 'job' || (Number.isFinite(e.limitSeconds) && e.limitSeconds > 0));
  if (!whole) return 'a bad table entry';
  if (e.kind !== 'job' || e.state !== 'built') return null;
  const [script] = Array.isArray(e.command) && e.command.every((a) => typeof a === 'string') ? e.command : [];
  if (!script) return 'built with no command';
  return /^tools\/daily\/./.test(path.posix.normalize(script.replace(/\\/g, '/'))) ? null : 'command is not under tools/daily/';
}

// [status, detail, names] of a built function.
function judge(entry, result, now) {
  if (!result) return ['NEVER'];
  const why = distrust(result, now);
  if (why) return ['FAILED', why];
  if (result.status === 'failed') return ['FAILED', result.summary];
  const age = now - Date.parse(result.at);
  if (age > PERIOD[entry.every] + entry.graceHours * HOUR) return ['LATE', Math.floor(age / DAY)];
  return result.status === 'found' ? ['FOUND', result.named.join(', '), result.named] : ['OK'];
}

// { lines, summary, ok, items }: items holds { id, name, status, named, open, line } per function and per thing wrong.
export function schedule({ home, table = loadTable(), now = Date.now(), ran = false }) {
  const items = [];
  let built = 0;
  const add = (id, name, status, detail = '', named = []) => {
    const open = !['OK', 'WAITS', ...(ran ? ['FOUND'] : [])].includes(status);
    const line = `${status} ${[id, name].filter(Boolean).join(' ')}${detail === '' ? '' : `: ${detail}`}`.replace(/\p{Cc}/gu, '?');
    items.push({ id, name, status, named, open, line });
  };
  for (const [id, entry] of Object.entries(table)) {
    const name = typeof entry?.name === 'string' ? entry.name : '';
    const bad = badEntry(id, entry);
    if (bad) add(id, name, 'FAILED', bad);
    else if (entry.state === 'waits') add(id, name, 'WAITS');
    else {
      built++;
      add(id, name, ...judge(entry, readResult(home, id), now));
    }
  }
  let stored = [];
  try { stored = fs.readdirSync(stateDir(home)); } catch (e) { if (e.code !== 'ENOENT') add(null, 'state folder', 'FAILED', 'cannot be listed'); }
  for (const file of stored) {
    const id = /^(F\d+)\.json$/.exec(file)?.[1];
    if (id && !Object.hasOwn(table, id)) add(id, '', 'FAILED', 'not in the table');
  }
  const open = items.filter((i) => i.open).length;
  const summary = open ? `SCHEDULE OPEN ${open}` : `SCHEDULE ${ran ? 'RAN' : 'OK'} ${built}`;
  return { lines: [...items.map((i) => i.line), summary], summary, ok: open === 0, items };
}

function main(argv) {
  let home = os.homedir();
  let ran = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ran') ran = true;
    else if (argv[i] === '--home' && argv[i + 1] && !argv[i + 1].startsWith('--')) home = path.resolve(argv[++i]);
    else {
      console.error('usage: node checks/schedule.mjs [--home <dir>] [--ran]');
      process.exitCode = 2;
      return;
    }
  }
  try {
    const r = schedule({ home, ran });
    console.log(r.lines.join('\n'));
    process.exitCode = r.ok ? 0 : 1;
  } catch (e) {
    console.error(`schedule: ${e.message}`);
    process.exitCode = 1;
  }
}

if (path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1] || '').toLowerCase()) main(process.argv.slice(2));
