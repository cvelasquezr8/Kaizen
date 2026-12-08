#!/usr/bin/env node
// class: advisory - SubagentStop cannot block and onFailure does not apply to it, so a failure here must never break the stop; instead it leaves no run verdict, and the scorer refuses a run without one.
// SubagentStop hook: after a non-auditor subagent finishes, run the tripwire on its transcript, the git diff of its cwd and the
// brief, then write the run verdict ~/.kaizen/runs/<agent_id>.json: {"verdict", "digest", "time"}, bound to the sha256 of the
// transcript that was checked. `judge score` counts only a clean verdict whose digest matches the current transcript.
// The old verdict is deleted before anything else, so a resumed agent never keeps an earlier verdict; a crash or a timeout leaves
// no file. Every run is logged to ~/.kaizen/runs/tripwire.jsonl (verdict or `no-verdict`, never the transcript or a token).
// Exit: always 0; problems go to stderr.
// Environment: KAIZEN_JUDGE_HOME replaces ~/.kaizen; KAIZEN_TRIPWIRE_BRIEF is the path of the worker brief to check too;
// KAIZEN_TRIPWIRE_TIMEOUT_MS (default 20000) bounds the git diff and the tripwire, each; KAIZEN_TRIPWIRE_SCRIPT replaces the
// tripwire script (tests only).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { home } from '../../tools/judge/judge.mjs';

// The auditors read the answer keys on purpose, so their runs are never checked.
const AUDITORS = new Set(['validator', 'finding-verifier', 'review-validator']);
const AGENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const EXIT_VERDICT = { 0: 'clean', 1: 'contaminated', 3: 'could-not-check' };
const MAX_UNTRACKED = 200;
const MAX_UNTRACKED_BYTES = 1024 * 1024;
const budget = Number(process.env.KAIZEN_TRIPWIRE_TIMEOUT_MS) || 20000;
const tripwire = process.env.KAIZEN_TRIPWIRE_SCRIPT || fileURLToPath(new URL('../../tools/judge/tripwire.mjs', import.meta.url));

const warn = (text) => { try { fs.writeSync(2, `judge-tripwire: ${text}\n`); } catch { /* nothing left to report to */ } };
const sha = (file) => { try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; } };

// { verdict, digest, reason }, or { reason } when the check itself failed and no verdict may be written.
function check(input, tmp) {
  const transcript = input.agent_transcript_path;
  const brief = process.env.KAIZEN_TRIPWIRE_BRIEF;
  const unsure = (reason) => ({ verdict: 'could-not-check', digest: null, reason });
  if (typeof transcript !== 'string' || !transcript) return unsure('no transcript path in the hook input');
  const before = sha(transcript);
  if (!before) return unsure('the transcript cannot be read');
  if (typeof input.cwd !== 'string' || !input.cwd) return unsure('no cwd in the hook input');

  const diff = path.join(tmp, 'diff.txt');
  const fd = fs.openSync(diff, 'w'); // to a file, not a pipe: a large diff must not hit a buffer limit
  let git;
  try {
    git = spawnSync('git', ['diff', 'HEAD', '--no-ext-diff'], { cwd: input.cwd, stdio: ['ignore', fd, 'ignore'], timeout: budget });
  } finally { fs.closeSync(fd); }
  if (git.error || git.status !== 0) return unsure('git diff failed');

  // A new file is in no diff, so its content is appended to the diff file. Over the caps the run is not checked, never passed.
  const others = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: input.cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: budget });
  if (others.error || others.status !== 0) return unsure('git ls-files failed');
  const untracked = others.stdout.split('\0').filter(Boolean);
  if (untracked.length > MAX_UNTRACKED) return unsure('too many untracked files');
  try {
    for (const name of untracked) {
      const full = path.join(input.cwd, name);
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_UNTRACKED_BYTES) return unsure('an untracked file is over 1 MB');
      fs.appendFileSync(diff, Buffer.concat([Buffer.from('\n'), fs.readFileSync(full)]));
    }
  } catch (e) { return unsure(`an untracked file cannot be read (${e.code ?? 'error'})`); }

  const args = [tripwire, '--transcript', transcript, '--diff', diff, ...(brief ? ['--paths', brief] : [])];
  const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: budget });
  // An uncaught error also exits 1, so the exit code counts only when the tripwire printed its own verdict word.
  const line = String(run.stdout).split(/\r?\n/, 1)[0];
  const verdict = EXIT_VERDICT[run.status];
  if (!verdict || !line.startsWith(verdict)) return { reason: run.error ? `the tripwire did not finish (${run.error.code ?? run.error.message})` : `the tripwire failed (exit ${run.status ?? run.signal})` };
  if (sha(transcript) !== before) return { reason: 'the transcript changed while it was checked' };
  return { verdict, digest: before, reason: line.slice(0, 200) };
}

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  warn(`cannot read the hook input: ${e.message}`);
  process.exit(0);
}
if (AUDITORS.has(input.agent_type)) process.exit(0);
if (typeof input.agent_id !== 'string' || !AGENT.test(input.agent_id)) {
  warn('the hook input has no usable agent_id; no verdict written');
  process.exit(0);
}

const runs = path.join(home(), 'runs');
const file = path.join(runs, `${input.agent_id}.json`);
let tmp;
try {
  fs.rmSync(file, { force: true });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-tripwire-'));
  const result = check(input, tmp);
  if (result.verdict) {
    fs.mkdirSync(runs, { recursive: true });
    const part = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(part, JSON.stringify({ verdict: result.verdict, digest: result.digest, time: new Date().toISOString() }));
    try { fs.renameSync(part, file); } catch (e) { fs.rmSync(part, { force: true }); throw e; }
  } else warn(result.reason);
  fs.mkdirSync(runs, { recursive: true });
  fs.appendFileSync(path.join(runs, 'tripwire.jsonl'), `${JSON.stringify({
    time: new Date().toISOString(), session: String(input.session_id ?? ''), agent: input.agent_id, role: String(input.agent_type ?? 'unknown'),
    verdict: result.verdict ?? 'no-verdict', reason: result.reason,
  })}\n`);
} catch (e) {
  warn(`failed: ${e.message}`);
} finally {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
}
