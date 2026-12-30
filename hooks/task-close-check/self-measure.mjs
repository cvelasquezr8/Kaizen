#!/usr/bin/env node
// Measures closed tasks after the Stop that asked for it, as a measure can take longer than the Stop hook may. The close hook
// takes one marker for each task and stale measure row, so that no two sessions measure the same one, and starts this script
// detached with the job as its one argument. It runs `metrics measure` for each task in turn, ends a run that goes over the
// limit, and says in the marker how each one ended; a failure is also one line of the compliance log.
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

// Takes the marker of a measure about to start: its first line says when. False when it is there, as another Stop holds it or
// has held it; any other failure to make it or its folder is thrown.
export function takeMarker(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, `${JSON.stringify({ started: new Date().toISOString() })}\n`, { flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  return true;
}

// Added as a line, so that a Stop reading meanwhile never finds the start gone.
export const endMarker = (file, end) => fs.appendFileSync(file, `${JSON.stringify({ end, ended: new Date().toISOString() })}\n`);

// Whether a marker keeps its row from being refused: a measure still inside its limit, or one that ended well after readAt,
// when the ledger was read. A marker that cannot be read keeps nothing.
export function holds(file, readAt) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    // Made and not yet written: its age is that of the file.
    if (!text) return Date.now() - fs.statSync(file).mtimeMs < LIMIT_MS;
    const { started, end, ended } = Object.assign({}, ...text.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    if (end) return end === 'done' && Date.parse(ended) > readAt;
    return Date.now() - Date.parse(started) < LIMIT_MS;
  } catch {
    return false;
  }
}

// Starts this script on the job and does not wait for it. False when the process did not start.
export function startMeasures(job, cwd) {
  try {
    const child = spawn(process.execPath, [script, JSON.stringify(job)], { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    // A failure to start is told by the missing pid; without a listener it would also crash the caller.
    child.on('error', () => {});
    child.unref();
    return child.pid !== undefined;
  } catch {
    return false;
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

function measureAll({ log, mode, tool, limitMs = LIMIT_MS, tasks }) {
  for (const { item, dir, id, marker } of tasks) {
    const run = spawnSync(process.execPath, [tool, 'measure', dir, '--task', id], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: limitMs, killSignal: 'SIGKILL', windowsHide: true });
    const failed = run.status !== 0;
    if (failed) {
      const said = String(run.stderr || run.error?.message || `ended with ${run.status ?? run.signal}`).trim().split(/\r?\n/)[0];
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
