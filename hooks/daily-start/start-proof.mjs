#!/usr/bin/env node
// Proof that a real start of a session told the model that a function is late. It takes the newest start the daily-start hook
// left in the run log of either profile, then reads the transcript of that session: only the output of this hook recorded at
// that start counts, never a text that quotes it. Read-only.
//
// Usage: node hooks/daily-start/start-proof.mjs --expect-late <id> [--home <dir>]
// Exit: 0 START LINE OK <id>, 1 not proven (with the reason), 2 usage error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const USAGE = 'usage: node hooks/daily-start/start-proof.mjs --expect-late <id> [--home <dir>]';
const PROFILES = ['.claude', '.claude-worker'];
const HOOK = 'hooks/daily-start/daily-start.mjs';
const NODE_SCRIPT = /^\s*node(?:\.exe)?\s+(?:"([^"]+)"|(\S+))/; // the first argument of node
const CLOCK_SLACK_MS = 5000;
const RECORDED_WITHIN_MS = 60000; // after the run line: a later entry is of a start that left no run line

// The non-empty lines of a file that hold `marker`, parsed. A missing file holds none; any other read error is thrown.
function records(file, marker) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return text.split('\n').filter((l) => l.includes(marker)).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; } // a half-written line
  });
}

// The newest run line of the hook at a start that was not a compaction, with the profile whose log holds it and `before`, the
// time of the run line before it in the same session.
function newestStart(home) {
  const runs = PROFILES.flatMap((profile) => ['runs.1.jsonl', 'runs.jsonl'].flatMap((name) =>
    records(path.join(home, profile, 'kaizen', 'logs', name), 'daily-start')
      .filter((run) => run?.component === 'daily-start' && Number.isFinite(Date.parse(run.time)))
      .map((run) => ({ ...run, profile }))));
  let newest = null;
  for (const run of runs) {
    if (run.source !== 'compact' && (!newest || Date.parse(run.time) >= Date.parse(newest.time))) newest = run;
  }
  if (!newest) return null;
  const earlier = runs.filter((r) => r !== newest && r.session === newest.session).map((r) => Date.parse(r.time)).filter((t) => t <= Date.parse(newest.time));
  return { ...newest, before: earlier.reduce((a, b) => Math.max(a, b), -Infinity) };
}

// The transcript entries of the session, or null when the profile holds no transcript of it.
function transcriptOf(home, { profile, session }) {
  if (!/^[\w-]+$/.test(session)) return null;
  const projects = path.join(home, profile, 'projects');
  let folders;
  try { folders = fs.readdirSync(projects); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const files = folders.map((f) => path.join(projects, f, `${session}.jsonl`)).filter((f) => fs.existsSync(f));
  return files.length ? files.flatMap((f) => records(f, 'hook_success')) : null;
}

const runsHook = (command) => {
  const m = NODE_SCRIPT.exec(String(command));
  return m !== null && (m[1] ?? m[2]).replace(/\\/g, '/').endsWith(`/${HOOK}`);
};

// What the model got from this hook at that start: the text of its newest entry, or null. An entry older than the run of the
// hook, or than the run line before it in the session, belongs to an earlier start, and one long after its run line to a
// later one.
function textOf(entries, run) {
  const since = Math.max(Date.parse(run.time) - (Number(run.ms) || 0) - CLOCK_SLACK_MS, run.before);
  const until = Date.parse(run.time) + RECORDED_WITHIN_MS;
  let newest = null;
  for (const e of entries) {
    const a = e?.attachment;
    const own = e?.type === 'attachment' && e.isSidechain !== true && e.sessionId === run.session && Date.parse(e.timestamp) >= since && Date.parse(e.timestamp) <= until
      && a?.type === 'hook_success' && a.hookEvent === 'SessionStart' && a.hookName === `SessionStart:${run.source}` && runsHook(a.command);
    if (own && (!newest || Date.parse(e.timestamp) >= Date.parse(newest.timestamp))) newest = e;
  }
  return typeof newest?.attachment.content === 'string' ? newest.attachment.content : null;
}

// The id opens one of the items of the late line: a mention inside a name or a reason is not one.
const namesLate = (text, id) => {
  const item = new RegExp(`^Kaizen, late or failed: (?:.*\\), )?${id} `);
  return text.split(/\r?\n/).some((line) => item.test(line));
};

// Why the start is not proof, or null when it is.
function whyNot(home, id) {
  const run = newestStart(home);
  if (!run) return 'no start of the daily-start hook in the run log';
  if (!(run.lines > 0)) return 'the hook printed nothing at the newest start';
  const entries = transcriptOf(home, run);
  if (!entries) return 'no transcript of that session';
  const text = textOf(entries, run);
  if (text === null) return 'the transcript has no text of this hook at that start';
  return namesLate(text, id) ? null : 'the text of that start does not name it as late or failed';
}

function main(argv) {
  let id = null;
  let home = os.homedir();
  let bad = false;
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (argv[i] === '--expect-late' && /^F\d+$/.test(value)) id = value;
    else if (argv[i] === '--home' && value && !value.startsWith('--')) home = path.resolve(value);
    else bad = true;
  }
  if (bad || !id) {
    console.error(USAGE);
    return 2;
  }
  let why;
  try { why = whyNot(home, id); } catch (e) { why = `cannot read the logs (${e.code ?? 'error'})`; }
  console.log(why ? `START LINE NOT PROVEN ${id}: ${why}` : `START LINE OK ${id}`);
  return why ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
