#!/usr/bin/env node
// Status line command that keeps the usage limits of the account. Claude Code hands the status line the limits it just got
// from the model, at no extra cost; this writes them to the usage file of the profile and then runs the status line command
// it wraps, so the status line looks as before. It sits in front of every session, so it never fails on its own.
//
// Usage: node record-statusline.mjs [-- <status line command>]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { findBash } from '../audit-packet/audit-packet.mjs';
import { configDir, sessionMarker, storeMarker, usageFile, writeUsage } from './usage-file.mjs';

// One value of a log line: on one line, quoted when it holds a space, a quote or a backslash.
function field(value) {
  const text = value.replace(/[\x00-\x1f\x7f]/g, ' ');
  return /[\s"\\]/.test(text) ? `"${text.replace(/[\\"]/g, '\\$&')}"` : text;
}

// Claude Code sends the reset time in epoch seconds; a date string is read too.
function isoTime(value) {
  const date = new Date(typeof value === 'number' ? value * 1000 : typeof value === 'string' ? value : NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const windowOf = (w) => (Number.isFinite(w?.used_percentage) ? { usedPercent: w.used_percentage, resetsAt: isoTime(w.resets_at) } : null);

// The code of a system error tells the causes apart; its message is never printed, since it can hold the path.
const causeOf = (e) => (/^[A-Z0-9_]+$/.test(e?.code) ? e.code : 'other');

function record(input) {
  let data;
  try {
    data = JSON.parse(input.toString('utf8'));
  } catch {
    process.stderr.write('record-statusline: input is not JSON\n');
    return;
  }
  const limits = data?.rate_limits;
  if (!limits) return; // no model response in this session yet: the file keeps what it has
  const dir = configDir();
  // The status line also runs with no new model response, and then repeats figures that may be older than the stored ones.
  // The time the session has waited on the API moves with a response, so an unchanged one brings no new reading.
  const marker = data.cost?.total_api_duration_ms;
  const marked = typeof data.session_id === 'string' && Number.isFinite(marker);
  if (marked && sessionMarker(dir, data.session_id) === marker) return;
  try {
    writeUsage(dir, { five_hour: windowOf(limits.five_hour), seven_day: windowOf(limits.seven_day) });
  } catch (e) {
    // The path may name the user, so the line carries its hash only.
    const session = typeof data.session_id === 'string' ? data.session_id : 'unknown';
    const hash = createHash('sha256').update(usageFile(dir)).digest('hex').slice(0, 16);
    process.stderr.write(`ts=${new Date().toISOString()} level=warn event=usage_write_failed session_id=${field(session)} path_hash=${hash} cause=${causeOf(e)}\n`);
    return;
  }
  if (marked) storeMarker(dir, data.session_id, marker);
}

// The command runs in the shell Claude Code starts a status line in: on Windows Git Bash, else PowerShell, so a .cmd or
// shell script installed by Node starts as it did without the recorder.
function runWrapped(command, input) {
  const shell = process.platform === 'win32' ? findBash() ?? 'powershell.exe' : true;
  const run = spawnSync(command, { shell, input, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
  // A command that exits without reading its input leaves a pipe error beside its exit code: the code is what counts.
  if (run.status !== null) return run.status;
  if (run.signal) return 1;
  process.stderr.write('record-statusline: the wrapped command did not start\n');
  return 0;
}

const chunks = [];
try {
  for await (const chunk of process.stdin) chunks.push(chunk);
} catch {
  // what arrived is still passed on
}
const input = Buffer.concat(chunks);
record(input);
const args = process.argv.slice(2);
const command = args.includes('--') ? args.slice(args.indexOf('--') + 1).join(' ') : '';
if (command) process.exitCode = runWrapped(command, input);
