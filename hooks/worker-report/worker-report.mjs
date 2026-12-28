#!/usr/bin/env node
// class: advisory - it blocks a failing report once per agent, then lets the stop through; an internal error, a slow git or a spent budget never holds a stop.
// SubagentStop hook for the `worker` subagent: checks the final reply against the contract of agents/worker.md (Report): the
// worker-report fence is there and parses (parse-report.mjs), and files_changed matches the git delta of the repos the worker wrote.
// - Pass: nothing on stdout, exit 0.
// - First failure of an agent: stdout {"decision":"block","reason":...}, exit 0, so the worker gets the exact errors and fixes only its report.
// - Second failure of the same agent, stop_hook_active, or a session that already blocked 5 reports: no block, a systemMessage for the user.
// - Any internal error: a stderr note, nothing on stdout, exit 0 (it fails open).
// Attest: W = files the worker wrote with an editing tool (written-repos.mjs), R = the repos of the cwd and of W's folders, D = the paths `git status`
// shows changed in R. A claim in files_changed that git shows unchanged (a folder claim needs a change under it) is an error, and so is a file in W and D
// that no claim names exactly and no scratch entry names. Only W and D together are attributed to the worker: D also holds other sessions' changes.
// Shell writes (`>`, `>>`, `tee`) are only guessed from the command text, so they are never charged: a file changed that way and left out of
// files_changed passes. When git or the transcript cannot be read, or the time budget is spent, the attest is skipped (could-not-check) and the parse
// verdict is still answered.
// Counters live in the guard state of the session (withState), keys `worker-report:*` only. One run line (logs/runs.jsonl) per call, on exit:
// verdict, attest, errors (a count). It never holds report text or paths.
// Environment: KAIZEN_WORKER_REPORT_BUDGET_MS replaces the 45 s budget (tests); KAIZEN_WORKER_REPORT_GIT, a JSON argv that replaces `git`, is read
// only when KAIZEN_GUARD_TEST=1 (tests).
import fs from 'node:fs';
import path from 'node:path';
import { logRun, withState } from '../lib/guard-core.mjs';
import { git, pathKey, repoOf, sameDir, writtenFiles } from '../lib/written-repos.mjs';
import { parseReport, readSpan } from './parse-report.mjs';

const BUDGET_MS = 45000; // under the 60 s timeout of the snippet entry
const GIT_MS = 20000; // the most one git call may take
const MIN_LEFT_MS = 500; // less time than this left: no new git call
const MAX_BLOCKS = 5; // blocks per session
const MAX_LISTED = 10;
const MAX_ERROR_CHARS = 300;
const SYSTEM_ERRORS = 3;
const BLOCKS = 'worker-report:blocks';
const agentKey = (id) => `worker-report:agent:${id}`;

const deadline = Math.floor(Date.now() - performance.now()) + (Number(process.env.KAIZEN_WORKER_REPORT_BUDGET_MS) || BUDGET_MS);
let input;
let verdict = 'error';
let attest = 'not-run';
let errorCount = 0;
process.on('exit', () => logRun('worker-report', { session: input?.session_id, toolUseId: null, ms: Math.round(performance.now()), verdict, attest, errors: errorCount }));

class CouldNotCheck extends Error {}
const slash = (p) => p.replaceAll('\\', '/');
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);

function gitBin() {
  if (process.env.KAIZEN_GUARD_TEST !== '1' || !process.env.KAIZEN_WORKER_REPORT_GIT) return undefined;
  try {
    const argv = JSON.parse(process.env.KAIZEN_WORKER_REPORT_GIT);
    return Array.isArray(argv) && argv.length && argv.every((a) => typeof a === 'string') ? argv : undefined;
  } catch { return undefined; }
}

// The options of the next git call: the time left, never more than GIT_MS. No call starts when little is left.
function gitOptions(bin) {
  const left = deadline - Date.now();
  if (left < MIN_LEFT_MS) throw new CouldNotCheck('time budget spent');
  return { timeout: Math.min(GIT_MS, left), bin };
}

// { text of the first user message } of a transcript, or undefined when it cannot be read.
function firstUserMessage(file) {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.type !== 'user' && row?.message?.role !== 'user') continue;
      const content = row.message?.content ?? row.content;
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
    }
  } catch { /* an unreadable transcript: the brief is unknown */ }
  return undefined;
}

// The commands under `## Known environmental failures` in the brief ([] for none), or undefined when the brief has no such section.
function knownFailures(transcript) {
  const text = typeof transcript === 'string' ? firstUserMessage(transcript) : undefined;
  if (text === undefined) return undefined;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Known environmental failures\s*$/i.test(l));
  if (start < 0) return undefined;
  const commands = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^##\s/.test(line)) break;
    const item = /^\s*[-*]\s+(`.*)$/.exec(line);
    const span = item && readSpan(item[1]);
    if (span) commands.push(span.command);
  }
  return commands;
}

// Paths `git status` shows changed in a repo, as { absolute path (its pathKey) -> path relative to the repo top }.
function changedIn(top, bin) {
  const r = git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], gitOptions(bin));
  if (r.error || r.status !== 0) throw new CouldNotCheck('git status failed');
  const changed = new Map();
  const entries = r.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    changed.set(pathKey(path.resolve(top, entry.slice(3))), entry.slice(3));
    if ('RC'.includes(entry[0]) || 'RC'.includes(entry[1])) i++; // the next entry is where it came from
  }
  return changed;
}

// The real path a claim names, as written paths are: the path itself when it exists, else its nearest existing folder plus the rest.
function canonical(p) {
  let rest = '';
  for (let dir = p; ; dir = path.dirname(dir)) {
    try { return path.join(fs.realpathSync(dir), rest); } catch { /* not there: try the folder above */ }
    if (path.dirname(dir) === dir) return p;
    rest = path.join(path.basename(dir), rest);
  }
}

const mentions = (text, form) => new RegExp(`(?<![\\w./-])${form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);

// The errors of files_changed against git: { errors, state: 'ok' | 'failed' | 'could-not-check' }.
function attestFiles(report, cwd, transcript) {
  const bin = gitBin();
  try {
    if (typeof cwd !== 'string' || !cwd || typeof transcript !== 'string') throw new CouldNotCheck('no cwd or transcript in the input');
    let wrote;
    try { wrote = writtenFiles(transcript, cwd); } catch { throw new CouldNotCheck('the transcript cannot be read'); }
    const tops = new Map();
    for (const dir of new Map([cwd, ...wrote.dirs].map((d) => [pathKey(d), d])).values()) {
      const repo = repoOf(dir, gitOptions(bin));
      if (repo.failed) throw new CouldNotCheck('git repo discovery failed');
      if (repo.top) tops.set(pathKey(repo.top), repo.top);
    }
    const changed = new Map();
    const topOf = new Map();
    for (const top of tops.values()) {
      for (const [file, rel] of changedIn(top, bin)) { changed.set(file, rel); topOf.set(file, top); }
    }

    const errors = [];
    const listed = report.fields.files_changed.includes('none') ? [] : report.fields.files_changed;
    const pathsOf = (claim) => {
      const p = slash(claim);
      return (path.isAbsolute(p) ? [path.resolve(p)] : [path.resolve(cwd, p), ...[...tops.values()].map((top) => path.resolve(top, p))]).map(canonical).map(pathKey);
    };
    // A line is `<path> - <what changed>` and the path may hold " - " itself: the path is the longest leading part that names something git or
    // the transcript shows as changed, else the first part. A longer part with a `..` past the first one is not tried: it could climb to a folder.
    const shown = [...changed.keys(), ...wrote.files];
    const claimOf = (line) => {
      const parts = line.split(' - ');
      const lead = (n) => parts.slice(0, n).join(' - ').replaceAll('`', '').trim();
      for (let n = parts.length - 1; n > 1; n--) {
        if (slash(parts.slice(1, n).join(' - ')).split('/').includes('..')) continue;
        const claim = lead(n);
        const paths = pathsOf(claim);
        if (paths.some((p) => shown.some((c) => under(c, p)))) return { claim, paths };
      }
      const claim = lead(1);
      return { claim, paths: pathsOf(claim) };
    };
    const claims = listed.map(claimOf);
    const inRepo = (file) => [...tops.keys()].some((top) => under(file, top));
    for (const { claim, paths } of claims) {
      const inside = paths.filter(inRepo);
      if (inside.length && !inside.some((p) => [...changed.keys()].some((c) => under(c, p)))) errors.push(`files_changed lists ${claim} but git shows no change in it`);
    }
    const norm = (s) => sameDir(slash(s));
    const scratch = norm(String(report.fields.scratch ?? ''));
    for (const [file, rel] of changed) {
      if (!wrote.edited.has(file) || claims.some(({ paths }) => paths.includes(file))) continue;
      if (![rel, path.resolve(topOf.get(file), rel)].some((form) => mentions(scratch, norm(form)))) errors.push(`wrote ${slash(rel)} but files_changed does not list it`);
    }
    return { errors, state: errors.length ? 'failed' : 'ok' };
  } catch (e) {
    if (e instanceof CouldNotCheck) return { errors: [], state: 'could-not-check' };
    throw e;
  }
}

// block (the first failure of this agent), fail-after-retry (it already had its retry, or the stop is already a continuation) or ceiling (the session blocked MAX_BLOCKS).
function settle(session, agent, active) {
  return withState(session, (state) => {
    const mine = state.hits[agentKey(agent)] ?? 0;
    const blocks = state.hits[BLOCKS] ?? 0;
    if (active === true || mine > 0) return 'fail-after-retry';
    if (blocks >= MAX_BLOCKS) return 'ceiling';
    state.hits[agentKey(agent)] = mine + 1;
    state.hits[BLOCKS] = blocks + 1;
    return 'block';
  }, deadline);
}

const answer = (object) => fs.writeSync(1, JSON.stringify(object));

try {
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
  } catch (e) {
    input = undefined;
    verdict = 'bad-input';
    process.stderr.write(`worker-report: cannot read the hook input: ${e.message}\n`);
  }
  if (input) {
    if (input.agent_type !== 'worker') verdict = 'skipped';
    else if (typeof input.last_assistant_message !== 'string') verdict = 'no-text';
    else {
      const report = parseReport(input.last_assistant_message, { knownFailures: knownFailures(input.agent_transcript_path) });
      const errors = [...report.errors];
      if (report.ok) {
        const checked = attestFiles(report, input.cwd, input.agent_transcript_path);
        attest = checked.state;
        errors.push(...checked.errors);
      }
      errorCount = errors.length;
      verdict = 'pass';
      if (errors.length) {
        const agent = typeof input.agent_id === 'string' && input.agent_id ? input.agent_id : 'unknown';
        verdict = settle(input.session_id, agent, input.stop_hook_active);
        if (verdict === 'block') {
          const listed = errors.slice(0, MAX_LISTED).map((e, i) => `${i + 1}. ${e.slice(0, MAX_ERROR_CHARS)}`);
          answer({ decision: 'block', reason: ['worker-report: your report failed the contract in agents/worker.md (Report).', ...listed, 'Fix only the report: return the full worker-report fence again as the last thing in your reply, and do no other work. This is your only retry.'].join('\n') });
        } else {
          answer({ systemMessage: `worker-report: worker ${agent} report still fails: ${errors.slice(0, SYSTEM_ERRORS).join('; ')}` });
        }
      }
    }
  }
} catch (e) {
  verdict = 'error';
  process.stderr.write(`worker-report: ${e.message}\n`);
}
