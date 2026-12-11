#!/usr/bin/env node
// class: advisory - fails open by design: InstructionsLoaded is observe-only (exit code and output are ignored), so a failed log write must never disturb a session.
// InstructionsLoaded hook: appends one JSONL record per loaded instruction file to <kaizen home>/logs/instructions.jsonl,
// so the doctor can prove the Kaizen core block (~/.claude/CLAUDE.md) really loaded in a session.
// Record: { time, session, file, memoryType, loadReason, parent? }. File contents are never read or logged.
// The log is bounded: when it grows past MAX_BYTES it is rewritten (temp file, then rename) with its newest KEEP_LINES lines,
// under a lock file shared with the append so no record is lost; a hook that cannot take the lock only appends.
// Any error prints one stderr line and exits 0.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { guardHome } from '../lib/guard-core.mjs';

const MAX_BYTES = 128 * 1024;
const KEEP_LINES = 200;
const LOCK_WAIT_MS = 1500;
const LOCK_STALE_MS = 10000;

// Exclusive lock file: it serializes the append with the read-trim-rename, so no append lands between a trim's read and its rename.
// Returns false when the lock cannot be taken in time; the caller then appends without trimming, so the hook never blocks.
// shortcut: two hooks that both find a stale lock can remove each other's fresh lock, which only lets one extra trim overlap; upgrade if the log ever becomes more than advisory.
function takeLock(lock) {
  const giveUp = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      return true;
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) return false;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true }); } catch { /* released meanwhile */ }
      if (Date.now() > giveUp) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.floor(Math.random() * 15));
    }
  }
}

try {
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { throw new Error('input is not valid JSON'); }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
  if (typeof input.file_path !== 'string' || !input.file_path) throw new Error('no file_path in the hook input');
  const record = {
    time: new Date().toISOString(),
    session: input.session_id,
    file: input.file_path,
    memoryType: input.memory_type,
    loadReason: input.load_reason,
    ...(typeof input.parent_file_path === 'string' && { parent: input.parent_file_path }),
  };
  const file = path.join(guardHome(), 'logs', 'instructions.jsonl');
  const lock = path.join(path.dirname(file), 'instructions.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const locked = takeLock(lock);
  try {
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
    if (locked && fs.statSync(file).size > MAX_BYTES) {
      const kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-KEEP_LINES);
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmp, `${kept.join('\n')}\n`);
        fs.renameSync(tmp, file);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        console.error(`instructions-log: could not trim the log (${e.code ?? 'error'})`);
      }
    }
  } finally {
    if (locked) fs.rmSync(lock, { force: true });
  }
} catch (e) {
  console.error(`instructions-log: ${e.code ? `could not write the log (${e.code})` : e.message}`); // fs messages carry paths, so only the code is printed
}
