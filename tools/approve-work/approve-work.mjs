#!/usr/bin/env node
// Writes the approved-work list commit-guard reads, so a commit made under a plan the owner approved is not reported as
// unapproved work, and then, beside an approved plan file, the record of what was approved. A plan file is also asked for the
// proof of the step before its approval (plan-rules.mjs): a missing one is recorded, or refuses once its rule is in enforce.
// The list is
// <guard home>/state/approved-work.json: [{ repo, branch, plan, until, quote, added }]; the guard reads repo, branch and until,
// the rest says who approved what. The repository top and the branch come from git in the folder given, never from the
// caller, because the guard matches them exactly. See README.md.
// Run as a command, or imported: `add`, `checkWsl`, `checkMode` and `liveEntries` let another tool record or read an approval
// with the same rules, so the list has one writer and one reader.
// Test-only environment, the same seam as commit-guard: KAIZEN_GUARD_WSL=<node script> with KAIZEN_GUARD_TEST=1 replaces wsl.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { guardHome, hookRules, logDecision } from '../../hooks/lib/guard-core.mjs';
import { isInside } from '../../hooks/lib/path-policy.mjs';
import { shellWord } from '../compliance/compliance.mjs';
import { sleep, withLock } from '../memcheck/ramqueue.mjs';
import { planDigest } from '../plan-lint/digest.mjs';
import { estimateRows, uncommented } from '../plan-lint/gate.mjs';
import { checkText, planOf, scan } from '../plan-lint/plan-lint.mjs';
import { planWaves } from '../waves/waves.mjs';
import { MODES, activeRules, dueRules, missingRules, openRows, planFacts } from './plan-rules.mjs';

const USAGE = `usage: approve-work add --repo <dir> [--wsl <distro>] [--also <dir>]... --plan <path or title> --quote "<owner words>" [--days n] [--mode single|hub-worker|hub-paralelo|hub-orquestador]
       approve-work remove --repo <path> --branch <name>
       approve-work list [--records [<plan>]]`;
const OPTIONS = { add: ['repo', 'wsl', 'also', 'plan', 'quote', 'days', 'mode'], remove: ['repo', 'branch'], list: [] };
const PROTECTED_BRANCHES = new Set(['main', 'master', 'developer', 'develop']); // commit-guard's protected branches
// The protected name behind a branch: a branch literally named heads/main is a text git also prints for main itself.
const bareName = (branch) => branch.toLowerCase().replace(/^((refs\/)?heads\/)+/, '');
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;
const WSL_SHARE = /^\/\/wsl(\.localhost|\$)\//i;
// The list and the records have a lock each, so a record that is slow to write holds up no approval.
const LIST_LOCK = 'approve-work';
const RECORD_LOCK = 'approve-work-records';
const DIGEST = /^[0-9a-f]{64}$/;
const RENAME_RETRY_MS = [10, 20, 40, 80, 150, 200]; // Windows can refuse a rename over a file that is being read
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

class Refused extends Error {}
class Usage extends Error {}

// The profile's guard home. A tool run from a clone would otherwise always pick ~/.claude, whatever profile is running it.
const home = () => process.env.KAIZEN_GUARD_HOME || (process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, 'kaizen') : guardHome());
const listFile = () => path.join(home(), 'state', 'approved-work.json');
const slashed = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
const oneLineOf = (e) => String(e?.message ?? e).replace(/\s+/g, ' ');

// The core reads guards.json and writes the decision log in the home of the profile too; an importer gets its value back.
function inHome(work) {
  const before = process.env.KAIZEN_GUARD_HOME;
  process.env.KAIZEN_GUARD_HOME = home();
  try {
    return work();
  } finally {
    if (before === undefined) delete process.env.KAIZEN_GUARD_HOME;
    else process.env.KAIZEN_GUARD_HOME = before;
  }
}

// The guard's own matching: a WSL entry is compared as written, a Windows one as two paths that hold each other.
function sameRepo(a, b) {
  const [x, y] = [slashed(a), slashed(b)];
  if (WSL_SHARE.test(x) || WSL_SHARE.test(y)) return x === y;
  return isInside(x, y) && isInside(y, x);
}
const sameEntry = (e, repo, branch) => typeof e?.repo === 'string' && e.branch === branch && sameRepo(e.repo, repo);
// The guard's reading of `until`: a bare date lasts through that day; an unreadable one never approves anything.
const live = (until) => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T23:59:59.999` : until) > Date.now();

// An element with a repository, a branch and an until that is a date. Anything else is damaged: it cannot be called expired.
const readable = (e) => typeof e?.repo === 'string' && typeof e.branch === 'string'
  && (e.until === undefined || (typeof e.until === 'string' && /^\d{4}-\d{2}-\d{2}/.test(e.until) && !Number.isNaN(Date.parse(e.until)))); // no until: never approved

// The list, or null when there is none. A file that cannot be read as a list is never rewritten: it may hold approvals.
function readList() {
  const file = listFile();
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(list)) return list;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
  }
  throw new Refused(`the approved-work list cannot be read as a list, left as it is: ${file}`);
}

// Whether the lock still holds this writer's token. It is renewed first, so nobody breaks it as stale during the rename.
function holds(lock, token) {
  try {
    const now = new Date();
    fs.utimesSync(lock, now, now);
    return fs.readFileSync(lock, 'utf8') === token;
  } catch {
    return false; // taken or removed by another writer
  }
}

// A temporary file renamed over the list, so the guard never reads half a list. A writer stalled past the life of its lock
// may have lost it to another one, whose entry the list then holds: the lock is checked right before each rename.
function replace(file, data, lock, token) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data));
    for (let attempt = 0; ; attempt++) {
      if (!holds(lock, token)) throw new Refused('the lock passed to another writer while this one waited, nothing written: run it again');
      try {
        return fs.renameSync(tmp, file);
      } catch (e) {
        if (!BUSY_CODES.has(e.code) || attempt === RENAME_RETRY_MS.length) throw e;
        sleep(RENAME_RETRY_MS[attempt]);
      }
    }
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the write error is the one to report */ }
  }
}

// Runs work(save) under a lock of this tool; save(file, data) puts the data in place of the file, see replace.
function underLock(name, work) {
  const dir = path.join(home(), 'state', name);
  let token; // what this writer puts in the lock file
  const write = (fd, owner) => { token = owner; fs.writeSync(fd, owner); };
  try {
    withLock(dir, () => work((file, data) => replace(file, data, path.join(dir, 'queue.lock'), token)), { write });
  } catch (e) {
    if (e.message.startsWith('cannot lock')) throw new Error('another write holds its lock, try again'); // the lock is memcheck's, and so is its wording
    throw e;
  }
}

// Runs change(list) under the lock and writes what it returns, so two writers never lose each other's entry.
function update(change) {
  const file = listFile();
  try {
    underLock(LIST_LOCK, (save) => {
      const list = readList();
      const bad = (list ?? []).findIndex((e) => !readable(e));
      if (bad >= 0) throw new Refused(`element ${bad + 1} of the approved-work list cannot be read as an entry, left as it is: ${file}`);
      save(file, change(list));
    });
  } catch (e) {
    if (e instanceof Refused) throw e;
    throw new Refused(`cannot write the approved-work list: ${e.message.replace(/\s+/g, ' ')}`);
  }
}

// git in the folder, inside WSL for a Linux one. Variables that would point git at another repository are dropped.
function git(dir, wsl, args, okStatus) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR)$/i.test(k)));
  // warnAmbiguousRefs: git then lengthens a short branch name that any other ref shares.
  const argv = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'core.warnAmbiguousRefs=true', '-C', dir, ...args];
  const fake = process.env.KAIZEN_GUARD_TEST === '1' ? process.env.KAIZEN_GUARD_WSL : undefined;
  const [program, ...rest] = !wsl ? ['git', ...argv] : [...(fake ? [process.execPath, fake] : ['wsl']), '-d', wsl, '--exec', 'git', ...argv];
  const r = spawnSync(program, rest, { encoding: 'utf8', timeout: 20000, env }); // a cold WSL takes seconds to start
  if (!okStatus.includes(r.status)) throw new Refused(`git could not read ${dir}: ${(r.error?.message ?? r.stderr ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  return r;
}

// One value git printed, without its final newline. A control character left in it could pass for the end of the value.
function single(r, what) {
  const value = r.stdout.replace(/\n$/, '');
  if (/\p{Cc}/u.test(value)) throw new Refused(`the ${what} holds a newline or another control character: ${JSON.stringify(value)}`);
  return value;
}

// The repository top and branch, each asked for on its own. The branch is the ref HEAD names; the guard compares git's short
// name for it, so the two must be the same text.
function location(dir, wsl) {
  const top = single(git(dir, wsl, ['rev-parse', '--show-toplevel'], [0]), 'repository path').trim(); // as commit-guard reads it
  if (!top) throw new Refused(`git could not read ${dir}: it named no repository folder`);
  const head = git(dir, wsl, ['symbolic-ref', '-q', 'HEAD'], [0, 1]);
  if (head.status !== 0) throw new Refused(`HEAD is detached in ${top}: check out the branch of the task first`);
  const ref = single(head, 'branch name');
  if (!ref.startsWith('refs/heads/')) throw new Refused(`HEAD of ${top} is not on a branch, it names ${ref}`);
  const branch = ref.slice('refs/heads/'.length);
  let short = git(dir, wsl, ['rev-parse', '--abbrev-ref', 'HEAD'], [0, 128]); // 128: a branch with no commit yet
  if (short.status !== 0) short = git(dir, wsl, ['symbolic-ref', '--short', '-q', 'HEAD'], [0]);
  return { repo: wsl ? `//wsl.localhost/${wsl}/${slashed(top).replace(/^\/+/, '')}` : top, branch, short: single(short, 'branch name') };
}

// ---- the approval record ------------------------------------------------------------------------------------------

const statOf = (file) => {
  try { return fs.statSync(file); } catch { return undefined; }
};
const isFile = (file) => Boolean(statOf(file)?.isFile());
const recordFile = (plan) => `${plan.replace(/\.md$/i, '')}.approval.json`;

const fileName = (file) => path.posix.basename(slashed(file)).toLowerCase();
// A record says which plan it is of by its file name, not its path: a folder with its plans can be moved.
const isRecordOf = (record, plan) => DIGEST.test(record?.digest) && typeof record.approved === 'string' && !Number.isNaN(Date.parse(record.approved))
  && typeof record.plan === 'string' && fileName(record.plan) === fileName(plan);

// The record beside a plan: null when there is no file, false when the file there is something else. Throws when it cannot be read.
function readRecord(plan) {
  let text;
  try {
    text = fs.readFileSync(recordFile(plan), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  let record;
  try { record = JSON.parse(text); } catch { /* not JSON: no record */ }
  return isRecordOf(record, plan) ? record : false;
}

// The mode the record of the plan keeps for this same text; a record that cannot be read keeps none.
function keptMode(plan, digest) {
  try { const record = readRecord(plan); return record?.digest === digest ? record.mode : undefined; } catch { return undefined; }
}

// What the command `plan-lint --gate` answers, its first ten lines, over the folders that hold what a plan cites: the
// repository approved and the others given with it, those of the live approvals of the same plan, and the Kaizen folder.
function gateOf(text, plan, given) {
  const others = liveEntries().filter((e) => typeof e.plan === 'string' && path.isAbsolute(e.plan) && sameRepo(e.plan, plan)).map((e) => e.repo);
  const repos = [...new Set([...given, ...others, process.env.KAIZEN_ROOT])].filter(Boolean);
  const { status, lines } = checkText(text, plan, { repos, gate: true });
  return { status: status === 'PASS' ? 'PASS' : 'FAIL', findings: lines.slice(0, 10) };
}

// The Estimate: line above the first section and the minutes of the live rows, null when one of them has none.
function estimateOf(text) {
  const scanned = scan(text);
  const { fenced } = scanned;
  const lines = uncommented(scanned.lines, fenced);
  const section = lines.findIndex((l, i) => !fenced[i] && /^##\s/.test(l));
  const line = lines.slice(0, section < 0 ? lines.length : section).find((l, i) => !fenced[i] && l.startsWith('Estimate:'))?.trimEnd() ?? null;
  const rows = estimateRows(text);
  return { line, minutes: rows.some((r) => r.minutes === null) ? null : rows.reduce((sum, r) => sum + r.minutes, 0) };
}

// Which tasks can run together: asked only when two or more are still open.
function wavesOf(text) {
  return openRows(planOf(scan(text)).rows).length < 2 ? null : planWaves(text);
}

// A part that fails keeps its failure in its place, so the other parts are still recorded.
function part(take) {
  try {
    return take();
  } catch (e) {
    return { error: `could not run: ${String(e?.message ?? e).split(/\r?\n/)[0]}` };
  }
}

// What the record holds of the plan itself, taken once for the rules and for the record.
const partsOf = (text, plan, repos) => ({
  gate: part(() => gateOf(text, plan, repos)), estimate: part(() => estimateOf(text)), waves: part(() => wavesOf(text)),
});

// Writes the record of the plan beside it and returns where, or undefined when none was written: the approval itself never
// depends on it. The same plan approved again keeps what another version of this tool added to the record.
function recordPlan({ path: plan, digest, parts, failure }, { quote, approved, mode }, missing) {
  try {
    if (failure) throw failure;
    const names = missing.map((m) => m.rule.name);
    const record = { plan, digest, approved, quote, ...(mode && { mode }), ...parts };
    const file = recordFile(plan);
    let foreign = false;
    underLock(RECORD_LOCK, (save) => {
      const old = readRecord(plan);
      foreign = old === false;
      const same = old?.digest === digest;
      // A later approval that wrote its record first keeps it, and takes only the mode it lacks.
      const later = old && Date.parse(old.approved) > Date.parse(approved);
      if (foreign || (later && !(same && mode))) return;
      const next = later ? { mode, ...old } : { ...(same && old), ...record, missing: names };
      const kept = MODES.includes(next.mode) ? next.mode : undefined; // JSON leaves out what is undefined
      const left = next.missing?.filter((name) => !kept || name !== 'mode');
      save(file, { ...next, mode: kept, missing: left?.length ? left : undefined });
    });
    if (!foreign) return file;
    console.error(`approve-work: ${file} is no record of this plan, left as it is`);
    return undefined;
  } catch (e) {
    console.error(`approve-work: the record of the plan cannot be written: ${oneLineOf(e)}`);
    return undefined;
  }
}

// ---- the rules of a plan ----------------------------------------------------------------------------------------------

// The mode of each rule, from the entry approve-work of guards.json. When that cannot be used every rule only records, and
// problem is the line that says why.
function ruleModes() {
  let problem;
  try {
    const { modeOf, unknown } = hookRules('approve-work');
    if (!unknown.length) return { modeOf };
    problem = `guards.json names no rule of approve-work: ${shellWord(unknown.join(', '))}`;
  } catch (e) {
    problem = oneLineOf(e);
  }
  return { modeOf: () => 'log', problem: `approve-work: ${problem}; every rule of a plan only records` };
}

// How a line names the plan, never by a path: the number of its item, its file and the start of its digest.
const nameOf = ({ path: plan, item, digest }) => [item && path.basename(item).slice(0, 3), shellWord(path.basename(plan)), digest?.slice(0, 12)].filter(Boolean).join(' ');

// The lines of this tool in the decision log of the profile, none when there is no log to read.
function ownLines() {
  try {
    return fs.readFileSync(path.join(home(), 'logs', 'guards.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"guard":"approve-work"'));
  } catch {
    return [];
  }
}

// One decision line for each missing rule of a digest: the log is the memory of the lines already written. A line that cannot
// be written is said once and changes nothing else.
function decide(plan, missing, verdictOf) {
  try {
    const written = ownLines();
    const end = plan.digest && `${plan.digest.slice(0, 12)})"`; // how the line of this digest ends
    for (const { rule, words } of missing) {
      if (end && written.some((l) => l.includes(`"rule":"${rule.name}"`) && l.includes(end))) continue;
      logDecision({
        guard: 'approve-work', rule: rule.name, verdict: verdictOf(rule), session: process.env.CLAUDE_CODE_SESSION_ID,
        reason: `${rule.fn} ${words} (${nameOf(plan)})`,
      });
    }
  } catch (e) {
    console.error(`approve-work: a decision line cannot be written: ${oneLineOf(e)}`);
  }
}

// The approval of a plan file. Nothing of the plan delays the entry unless a rule it asks is in enforce: then the parts and
// the rules come first, and a missing proof writes nothing.
function approvePlan(file, approval, writeEntry) {
  const rules = activeRules();
  const { modeOf, problem } = ruleModes();
  const enforced = (rule) => modeOf(rule.name) === 'enforce';
  let facts; // not read yet; null is a note with no task table, which is asked nothing
  let missing;
  const verdictOf = (rule) => (enforced(rule) ? 'deny' : 'would-deny');
  const look = () => {
    if (problem) console.error(problem);
    if (facts.text !== null) facts.parts = partsOf(facts.text, file, approval.repos());
    facts.mode = () => approval.mode ?? keptMode(file, facts.digest); // the record is read only for a plan that is asked
    missing = missingRules(facts, rules);
  };
  // A rule that asks puts its question on stdout once, also while it only records; in enforce its refusal carries it.
  const ask = () => { for (const { rule } of missing) if (rule.asks && !enforced(rule)) console.log(rule.proof(facts)); };

  if (rules.some(enforced)) {
    readList(); // a damaged list is said as such, before a rule reads it
    facts = planFacts(file);
    if (facts?.text) facts.parts = { waves: part(() => wavesOf(facts.text)) }; // what tells whether `mode` is asked
    if (facts && dueRules(facts, rules).some(enforced)) {
      look();
      const stops = missing.filter((m) => enforced(m.rule));
      if (stops.length) {
        decide(facts, missing, verdictOf);
        ask();
        throw new Refused(stops.map(({ rule, words }) => `${rule.name} (${rule.fn}): ${words} (${nameOf(facts)}). ${rule.proof(facts)}`).join('\napprove-work: '));
      }
    }
  }
  writeEntry();
  if (facts === undefined) facts = planFacts(file);
  if (!facts) {
    console.error(`approve-work: ${file} has no task table: no record written`);
    return undefined;
  }
  if (!missing) look();
  const record = recordPlan(facts, approval, missing);
  missing = missing.filter(({ rule }) => !rule.asks || rule.missing(facts)); // another run may have kept the mode meanwhile
  decide(facts, missing, verdictOf);
  if (record) approval.written(record);
  ask();
  return record;
}

export function checkMode(mode) {
  if (mode !== undefined && !MODES.includes(mode)) throw new Usage(`--mode is one of ${MODES.join(', ')}`);
}
// A folder of --also that is not there is said, as given, and left out; with --wsl a Linux path is read by its share path.
const alsoFolders = (also, wsl) => also.flatMap((dir) => {
  const folder = wsl && /^\/(?!\/)/.test(dir) ? `//wsl.localhost/${wsl}${dir}` : dir;
  if (statOf(folder)?.isDirectory()) return [folder];
  console.error(`approve-work: --also ${dir.replace(/\p{Cc}/gu, ' ')} is no folder: the plan gate does not look in it`);
  return [];
});

// The usage rules of --wsl, apart from `add` so that a caller can refuse its own command line before it writes anything.
export function checkWsl(dir, wsl) {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(wsl)) throw new Usage('--wsl needs the name of a distro');
  if (!/^\/(?!\/)/.test(dir)) throw new Usage('with --wsl, --repo is an absolute Linux path (in Git Bash, set MSYS_NO_PATHCONV=1)');
}

export function add({ repo: dir, wsl, also = [], plan, quote, days: given, mode }, written = () => {}) {
  if (!dir || !plan?.trim() || !quote?.trim()) throw new Usage('add needs --repo, --plan and --quote with the owner words');
  // The command printed for a missing approval holds `<the words of the owner>`: run as it is, it would record words nobody said.
  if (/^<.*>$/s.test(quote.trim())) throw new Usage('--quote is still the placeholder: give the words of the owner');
  const days = Number(given ?? DEFAULT_DAYS);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Usage(`--days is a whole number from 1 to ${MAX_DAYS}`);
  checkMode(mode);
  if (wsl !== undefined) checkWsl(dir, wsl);
  else if (WSL_SHARE.test(slashed(dir))) throw new Usage('for a repository inside WSL, give --wsl <distro> and the Linux path');
  // A plan that names a file is that file: the entry keeps where it is, and the record of the approval goes beside it.
  const file = isFile(plan) ? slashed(path.resolve(plan)) : undefined;
  if (!file && mode !== undefined) throw new Usage('--mode needs a --plan that is a file: its record keeps the mode');
  const { repo, branch, short } = location(dir, wsl);
  if (PROTECTED_BRANCHES.has(bareName(branch))) throw new Refused(`no approval is recorded for ${branch}: commit on a feature branch`);
  if (short !== branch) throw new Refused(`the branch name ${branch} is ambiguous in ${repo}: git calls it ${short}; rename the branch or the ref that shares its name`);
  const added = new Date();
  const entry = { repo, branch, plan: file ?? plan, until: new Date(added.getTime() + days * DAY_MS).toISOString(), quote, added: added.toISOString() };
  const writeEntry = () => {
    // The newest approval wins: one that another run wrote while this one was on its way stays.
    update((list) => {
      const kept = (list ?? []).filter((e) => live(String(e?.until)));
      const newer = kept.some((e) => sameEntry(e, repo, branch) && Date.parse(e.added) > added.getTime());
      return newer ? kept : [...kept.filter((e) => !sameEntry(e, repo, branch)), entry];
    });
    // Said after the write, so that a refusal stays one line.
    if (!file && /\.md$/i.test(plan.trim())) console.error(`approve-work: ${plan} is no file: taken as a title, no record written`);
    console.log(`APPROVED ${branch} in ${repo} until ${entry.until}`);
  };
  // A title is asked nothing and gets no record.
  if (!file) return writeEntry();
  const approval = { repos: () => [repo, ...alsoFolders(also, wsl)], quote, approved: entry.added, mode, written };
  return inHome(() => approvePlan(file, approval, writeEntry));
}

// The entries that still approve. No list is no entry; a file that cannot be read as a list throws.
export const liveEntries = () => (readList() ?? []).filter((e) => readable(e) && live(String(e.until)));

// No git here: a landed worktree may be gone already, so the path is compared with the one the entry holds.
function remove({ repo: dir, branch }) {
  if (!dir || !branch) throw new Usage('remove needs --repo and --branch');
  const repo = WSL_SHARE.test(slashed(dir)) ? slashed(dir) : path.resolve(dir);
  const none = () => new Refused(`there is no entry for ${branch} in ${repo} (approve-work list shows them)`);
  if (readList() === null) throw none();
  update((list) => {
    const kept = (list ?? []).filter((e) => !sameEntry(e, repo, branch));
    if (kept.length === (list ?? []).length) throw none();
    return kept;
  });
  console.log(`REMOVED ${branch} in ${repo}`);
}

// For each plan file of the live entries, or the one given: whether its record is there and still says what the plan says.
// A plan with no task table gets no record; one that has a record and no table any more has changed. A title is no plan
// file: an entry names a file by its absolute path.
function listRecords(given) {
  const wanted = given === undefined ? undefined : slashed(path.resolve(given));
  const named = liveEntries().map((e) => e.plan).filter((plan) => typeof plan === 'string'
    && (wanted === undefined ? path.isAbsolute(plan) && (/\.md$/i.test(plan) || isFile(plan)) : sameRepo(plan, wanted))); // paths match as repositories do
  const plans = named.filter((plan, i) => named.findIndex((other) => sameRepo(other, plan)) === i);
  let missing = 0;
  let untabled = 0; // a plan with no task table gets no record, so none is missed
  for (const plan of plans) {
    let text;
    try { text = fs.readFileSync(plan, 'utf8'); } catch { /* a plan that is gone is not the one approved */ }
    let record;
    try { record = readRecord(plan); } catch { record = false; }
    const table = text !== undefined && planOf(scan(text)).table;
    if (!record) {
      if (text !== undefined && !table) {
        untabled++;
        console.log(`no task table: ${plan}`);
        continue;
      }
      missing++;
      console.log(`${record === null ? 'MISSING' : 'no'} record of ${plan}`);
      continue;
    }
    const same = table && planDigest(text) === record.digest;
    console.log(`record ${plan}: approved ${record.approved.slice(0, 10)}${same ? '' : ', changed since'}`);
  }
  const counted = plans.length - untabled;
  if (!plans.length) console.log(`RECORDS FAIL no live entry names ${given ?? 'a plan file'}`);
  else console.log(missing ? `RECORDS FAIL ${missing}/${counted}` : `RECORDS OK ${counted}`);
  if (missing || !plans.length) process.exitCode = 1;
}

function list({ records, plan }) {
  if (records) return listRecords(plan);
  const entries = readList() ?? [];
  if (!entries.length) console.log(`no entries: ${listFile()}`);
  const text = (v) => JSON.stringify(String(v ?? '')).slice(1, -1); // one line per entry, whatever the words hold
  for (const [i, e] of entries.entries()) {
    if (!readable(e)) console.log(`unreadable  element ${i + 1}  ${JSON.stringify(e)}`);
    else console.log(`${live(String(e?.until)) ? 'until' : 'expired'} ${text(e?.until)}  branch ${text(e?.branch)}  repo ${text(e?.repo)}  plan ${text(e?.plan)}  quote "${text(e?.quote)}"`);
  }
}

function main([command, ...args]) {
  if (!Object.hasOwn(OPTIONS, command ?? '')) throw new Usage('the command is add, remove or list');
  const listing = command === 'list';
  const options = Object.fromEntries(OPTIONS[command].map((n) => [n, { type: 'string', multiple: n === 'also' }]));
  if (listing) options.records = { type: 'boolean' };
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args, options, allowPositionals: listing }));
  } catch (e) {
    throw new Usage(e.message);
  }
  if (positionals.length > (values.records ? 1 : 0)) throw new Usage('list takes one plan, after --records');
  if (command === 'remove') return remove(values);
  if (listing) return list({ ...values, plan: positionals[0] });
  add(values, (record) => console.log(`record: ${record}`));
}

// Whether this file is the program that was started. The two paths are compared by where they lead: a link, a long-path
// prefix or a host name typed in another case spells the same file differently, and the command would then do nothing.
function isProgram(started) {
  if (!started) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync.native(started) === fs.realpathSync.native(self);
  } catch {
    return started === self;
  }
}

if (isProgram(process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof Usage) console.error(`approve-work: ${e.message}\n${USAGE}`);
    else console.error(`approve-work: ${e.message}`);
    process.exitCode = e instanceof Usage ? 2 : 1;
  }
}
