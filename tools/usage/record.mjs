#!/usr/bin/env node
// Records the usage limits a session was shown, in the usage file of the profile. Where no status line runs, as in the desktop
// app, nothing else records them, so the session gives the figures it sees as arguments. They are the only input: no file of
// a login is read and no model turn is started.
//
// Usage: node record.mjs set --home <config folder> [--five-hour <percent> <reset time>] [--seven-day <percent> <reset time>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeUsage } from './usage-file.mjs';

const USAGE = 'usage: set --home <config folder> [--five-hour <percent> <reset time>] [--seven-day <percent> <reset time>]';
// The options of one window, each with the key setUsage takes and the name the usage file holds.
const WINDOWS = [
  { option: '--five-hour', key: 'fiveHour', name: 'five_hour' },
  { option: '--seven-day', key: 'sevenDay', name: 'seven_day' },
];
// Date and time with its zone. A date alone or a local time would be read in the zone of whatever machine runs this.
// The colon of the zone is written as a class: a digit class before a bare colon reads as a drive letter to a scan of paths.
const ISO_TIME = /^(\d{4})-(\d\d)-(\d\d)T(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d[:]\d\d)$/;

// An input that is turned down before anything is written. Its message is fixed text, so printing it leaks no path.
class Refusal extends Error {
  constructor(words) {
    super(`record: ${words}`);
  }
}

// The lookup of the settings file failed for another reason than a missing file, so what the folder is stays unknown.
class LookupFailure extends Error {
  constructor(error) {
    super('the lookup failed');
    this.code = error?.code;
  }
}

function isConfigFolder(home) {
  try {
    return fs.statSync(path.join(home, 'settings.json')).isFile();
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return false;
    throw new LookupFailure(e);
  }
}

// The bound is judged on the text: converted to a number, a percent just above 100 loses its last digits and reads as 100.
function percentOf(text) {
  const [, whole, fraction = ''] = /^(\d+)(?:\.(\d+))?$/.exec(text) ?? [];
  const over = Number(whole) > 100 || (Number(whole) === 100 && /[1-9]/.test(fraction));
  if (whole === undefined || over) throw new Refusal('bad percent');
  return Number(text);
}

// The reset time as ISO in UTC. A day its month does not have is refused, since Date would carry it into the next month. So is
// a time that has passed: a window that reset already has no reading to store, and the figure is a typing mistake.
function resetOf(text, now) {
  const [, year, month, day] = ISO_TIME.exec(text) ?? [];
  const time = Date.parse(text);
  const isDay = new Date(Date.UTC(year, month - 1, day)).getUTCDate() === Number(day);
  if (!isDay || !(time > now.getTime())) throw new Refusal('bad reset time');
  return new Date(time).toISOString();
}

// Records the windows given, each as { percent, reset } in the text of the command line, and returns their names. A window
// not given keeps its reading. Every input is checked before the write, so one bad window stores nothing.
export function setUsage({ home, fiveHour, sevenDay, now = new Date() }) {
  if (!isConfigFolder(home)) throw new Refusal('not a Claude config folder');
  const given = { fiveHour, sevenDay };
  const read = Object.fromEntries(
    WINDOWS.map(({ key, name }) => [name, given[key] ? { usedPercent: percentOf(given[key].percent), resetsAt: resetOf(given[key].reset, now) } : null]),
  );
  writeUsage(home, read, now);
  return WINDOWS.map(({ name }) => name).filter((name) => read[name]);
}

// The arguments of setUsage, or null when the command line is not the one of the usage text.
function parse([command, ...rest]) {
  if (command !== 'set') return null;
  const options = {};
  while (rest.length) {
    const option = rest.shift();
    const window = WINDOWS.find((w) => w.option === option);
    const key = window ? window.key : option === '--home' ? 'home' : null;
    if (!key || key in options) return null;
    const values = rest.splice(0, window ? 2 : 1);
    // A value that starts like an option means one was left out.
    if (values.length < (window ? 2 : 1) || values.some((v) => v.startsWith('--'))) return null;
    options[key] = window ? { percent: values[0], reset: values[1] } : values[0];
  }
  return options.home && WINDOWS.some(({ key }) => key in options) ? options : null;
}

function main(args) {
  const options = parse(args);
  try {
    if (!options) throw new Refusal(USAGE);
    process.stdout.write(`USAGE RECORDED windows=${setUsage(options).join(',')}\n`);
  } catch (e) {
    if (e instanceof Refusal) {
      process.stderr.write(`${e.message}\n`);
      process.exitCode = 2;
      return;
    }
    // The code of a system error tells the causes apart; its message is never printed, since it can hold the path.
    const step = e instanceof LookupFailure ? 'read' : 'write';
    process.stderr.write(`record: ${step} failed cause=${/^[A-Z0-9_]+$/.test(e?.code) ? e.code : 'other'}\n`);
    process.exitCode = 1;
  }
}

// Whether this file is the program that was started. The two paths are compared by where they lead: a link, a long-path prefix
// or a host name typed in another case spells the same file differently, and the command would then do nothing and exit 0.
function isProgram(started) {
  if (!started) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync.native(started) === fs.realpathSync.native(self);
  } catch {
    return started === self;
  }
}

if (isProgram(process.argv[1])) main(process.argv.slice(2));
