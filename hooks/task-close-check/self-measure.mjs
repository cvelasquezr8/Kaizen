#!/usr/bin/env node
// Measures closed tasks after the Stop that asked for it, as a measure can take longer than the Stop hook may. The close hook
// takes one marker for each task and stale measure row, so that no two sessions measure the same one, and starts this script
// detached with the job as its one argument. It runs `metrics measure` for each task in turn, once more when the ledger changed
// meanwhile, ends a run that goes over the limit, and says in the marker how each one ended; a failure is also one line of the
// compliance log.
// job: { log, mode, tool, limitMs?, tasks: [{ item, dir, id, marker }] }: the compliance log, the mode of the metrics rule, the
// metrics tool, and for each task the name and folder of its item, its id and its marker.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIMIT_MS = 5 * 60 * 1000;
const script = fileURLToPath(import.meta.url);

export const markerFile = (home, dir, id, key) => path.join(home, 'state', 'self-measure', crypto.createHash('sha256').update(JSON.stringify([fs.realpathSync(dir), id, ...key])).digest('hex'));

const startLine = () => `${JSON.stringify({ started: new Date().toISOString() })}\n`;

// Takes the marker of a measure about to start: its first line says when. False when it is there, as another Stop holds it or
// has held it; any other failure to make it or its folder is thrown.
export function takeMarker(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, startLine(), { flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  return true;
}

// Added as a line, so that a Stop reading meanwhile never finds the start gone.
export const endMarker = (file, end) => fs.appendFileSync(file, `${JSON.stringify({ end, ended: new Date().toISOString() })}\n`);

// Whether a time is within the limit of now. One far ahead, as after a clock set back, counts no more than one long past.
const recent = (time) => Math.abs(Date.now() - time) < LIMIT_MS;

// Whether a marker keeps its row from being refused: a measure still inside its limit, or one that ended well after readAt,
// when the ledger was read. A marker that cannot be read keeps nothing.
export function holds(file, readAt) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    // Made and not yet written: its age is that of the file.
    if (!text) return recent(fs.statSync(file).mtimeMs);
    const { started, end, ended } = Object.assign({}, ...text.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    if (end) return end === 'done' && Date.parse(ended) > readAt;
    return recent(Date.parse(started));
  } catch {
    return false;
  }
}

// Starts this script on the job and does not wait for it. undefined when the process started, else the code the system gave.
export async function startMeasures(job, cwd) {
  try {
    const child = spawn(process.execPath, [script, JSON.stringify(job)], { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    let code;
    // Without a listener the event of a failed start would crash the caller.
    child.on('error', (err) => { code = err.code ?? err.name; });
    child.unref();
    // Some failures, as a missing program or no resources, arrive as that event and not as an exception.
    await new Promise((resolve) => setImmediate(resolve));
    return code ?? (child.pid === undefined ? 'no process id' : undefined);
  } catch (err) {
    return err.code ?? err.name;
  }
}

// The job of the argument, or undefined when it cannot be read.
function readJob(text) {
  try {
    const job = JSON.parse(text);
    const strings = (...values) => values.every((v) => typeof v === 'string');
    if (strings(job.log, job.tool) && job.tasks.every((t) => strings(t.dir, t.id, t.marker))) return job;
  } catch { /* not a job */ }
  return undefined;
}

// What the tool says when another session wrote a row it counts while it measured.
const CHANGED = /^measure: the ledger changed while measuring /m;

// One run of the metrics tool for a task, ended by its own process id when it goes over the time given.
const measure = (tool, dir, id, timeout) => spawnSync(process.execPath, [tool, 'measure', dir, '--task', id], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout, killSignal: 'SIGKILL', windowsHide: true });

function measureAll({ log, mode, tool, limitMs = LIMIT_MS, tasks }) {
  for (const { item, dir, id, marker } of tasks) {
    // The limit of a task counts from the start of its own measure, not from the Stop that took its marker.
    try { fs.appendFileSync(marker, startLine()); } catch { /* the first start stands */ }
    const began = Date.now();
    let run = measure(tool, dir, id, limitMs);
    const left = limitMs - (Date.now() - began);
    if (left > 0 && CHANGED.test(run.stderr)) run = measure(tool, dir, id, left);
    const failed = run.status !== 0;
    if (failed) {
      const lines = String(run.stderr || run.error?.message || `ended with ${run.status ?? run.signal}`).trim().split(/\r?\n/);
      // Warnings come first: the error is the last line that the tool signs or that names one.
      const said = lines.findLast((l) => /^(measure: |\w*Error\b)/.test(l)) ?? lines[0];
      const detail = run.error?.code === 'ETIMEDOUT' ? `ran over the limit of ${limitMs / 1000} s and was ended` : said.replace(/\s+/g, ' ').slice(0, 300);
      try {
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.appendFileSync(log, `${JSON.stringify({ time: new Date().toISOString(), mode, item, task: id, check: 'self-measure', detail })}\n`);
      } catch { /* a log that cannot be written changes nothing */ }
    }
    // After the log line, so that a marker with an end has it.
    try { endMarker(marker, failed ? 'failed' : 'done'); } catch { /* the marker ages out instead */ }
  }
}

// Run as a script, not loaded by the hook; real paths, as a link may stand in the way.
const ran = () => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(script); } catch { return false; } };
if (ran()) {
  const job = readJob(process.argv[2]);
  if (job) measureAll(job);
}
