#!/usr/bin/env node
// Validator runner: reads a task row's validator command and its Expected literals from a task document, runs the command with a
// timeout, compares the output with the literals, records the run per row and exits 0 (pass), 1 (fail) or 3 (could not run).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { cells, findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { parsePlan } from '../plan-lint/plan-lint.mjs';
import { findBash } from '../audit-packet/audit-packet.mjs';

const USAGE = 'usage: node tools/run-validator/run-validator.mjs <plan.md> [<row>...] [--cwd <dir>] [--timeout <s>] [--out <dir>]\n       node tools/run-validator/run-validator.mjs <item-dir> <task-id> [<row>...] [--cwd <dir>] [--timeout <s>] [--out <dir>]';
const SKIP_DIRS = new Set(['archived-sessions', '.git', 'node_modules', 'audits', 'handoffs']);
const WORD = /[\p{L}\p{N}_]/u;
const HAS_ALNUM = /[\p{L}\p{N}]/u;

class UsageError extends Error {}

// ---- parsing a row ------------------------------------------------------------------------------------------------

// A run of N backticks up to the next run of N, so a span can hold a single backtick.
const spansOf = (text) => [...text.matchAll(/(`+)(.+?)\1/g)].map((m) => m[2].trim().replace(/\\\|/g, '|')).filter(Boolean);

// { command } for a Validator cell with exactly one backticked span, else { error }. Text outside the span is a note.
export function commandOf(cell) {
  // shortcut: copy of the span rule of plan-lint's gate (it does not export it), export it there and import it
  const spans = spansOf(cell);
  if (spans.length === 0) return { error: 'validator has no backticked command' };
  if (spans.length > 1) return { error: `validator has ${spans.length} commands; run one` };
  // The inner text must not end with a space, so a redirection such as `sort <in >out` is not a placeholder.
  const holder = spans[0].match(/<[A-Za-z](?:[A-Za-z0-9_ -]*[A-Za-z0-9_-])?>/);
  return holder ? { error: `placeholder ${holder[0]} is not filled` } : { command: spans[0] };
}

// Literals of an Expected text: every backticked span and every double-quoted string, in order of appearance.
export function literalsOf(text) {
  return [...text.matchAll(/(`+)(.+?)\1|"([^"]*)"/g)].map((m) => (m[2] ?? m[3]).trim().replace(/\\\|/g, '|')).filter(Boolean);
}

// The id of a task cell: its first word holding a letter or digit (a status marker in front does not count).
const idOf = (cell) => plain(cell).split(/\s+/).find((w) => HAS_ALNUM.test(w)) ?? '';

const isBlank = (cell) => /^(-|—|tbd)?$/i.test(plain(cell ?? ''));

// The Expected text of a plan row: its cell, else the text after the first `Expected:` found outside backticks in a cell of the
// raw row other than the Validator cell (a command may echo that word), up to the end of that cell.
function expectedOf(row, lines) {
  if (!isBlank(row.expected)) return row.expected.trim();
  const all = cells(lines[row.line - 1] ?? '');
  const skip = row.validator.trim() ? all.indexOf(row.validator.trim()) : -1;
  for (const [i, cell] of all.entries()) {
    if (i === skip) continue;
    // Backticked spans are blanked to the same length so the offsets still fit the cell.
    const at = cell.replace(/(`+)(.+?)\1/g, (m) => '\0'.repeat(m.length)).search(/Expected:/i);
    if (at >= 0) return cell.slice(at + 'Expected:'.length).trim();
  }
  return '';
}

// ---- comparing ----------------------------------------------------------------------------------------------------

// A literal counts when it occurs in the text and, where it starts or ends with a word character, the neighbour on that side is not one
// (so exit=1 does not match exit=10).
function occurs(text, literal) {
  const first = [...literal][0];
  const last = [...literal].at(-1);
  for (let i = text.indexOf(literal); i >= 0; i = text.indexOf(literal, i + 1)) {
    const before = text.slice(0, i).match(/.$/su)?.[0];
    const after = text.slice(i + literal.length).match(/^./su)?.[0];
    if (!(WORD.test(first) && before && WORD.test(before)) && !(WORD.test(last) && after && WORD.test(after))) return true;
  }
  return false;
}

// { verdict, found, missing, reason }. Exits 126, 127 and above 127 mean the command did not run to an answer.
export function compare(output, exit, literals) {
  const text = output.replace(/\r\n/g, '\n');
  const found = [];
  const missing = [];
  for (const literal of literals) (occurs(text, literal.replace(/\r\n/g, '\n')) ? found : missing).push(literal);
  if (exit === 126) return { verdict: 'COULD NOT RUN', found, missing, reason: 'not runnable (exit 126)' };
  if (exit === 127) return { verdict: 'COULD NOT RUN', found, missing, reason: 'command not found (exit 127)' };
  if (exit > 127) return { verdict: 'COULD NOT RUN', found, missing, reason: `exit ${exit} (a signal or a fatal error)` };
  return { verdict: exit === 0 && missing.length === 0 ? 'PASS' : 'FAIL', found, missing };
}

// ---- running ------------------------------------------------------------------------------------------------------

// Kills the child and its descendants. Returns '' or why the Windows tree kill failed (the child alone is killed then).
function killTree(child) {
  if (!child.pid) return '';
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already gone */ }
    return '';
  }
  // Absolute path: System32 may be missing from PATH. Exit 128 means the process is already gone; 255 is a partial success
  // (part of the tree had already exited).
  const exe = path.join(process.env.SystemRoot || `${process.env.SystemDrive || 'C:'}\\Windows`, 'System32', 'taskkill.exe');
  const r = spawnSync(exe, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
  child.kill(); // harmless when the child is already dead
  return !r.error && [0, 128, 255].includes(r.status) ? '' : r.error ? r.error.message : `exit ${r.status}`;
}

// Runs `bash -c <command>` with stdout and stderr merged in arrival order. Never throws: { code, signal, output, seconds } or
// { error, output, seconds } for a spawn failure or a timeout.
// shortcut: own spawn until audit-packet's runCommand kills the tree; then import it
// Limit: a descendant whose parent already exited (Windows) or that left the process group (POSIX) is not reached by the kill.
function execute(shell, command, cwd, timeoutS) {
  return new Promise((resolve) => {
    const start = Date.now();
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    let output = '';
    let done = false;
    let timer;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      output += decoders.map((d) => d.end()).join('');
      resolve({ output, seconds: (Date.now() - start) / 1000, ...r });
    };
    let child;
    try {
      child = spawn(shell, ['-c', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch (e) {
      finish({ error: `spawn error: ${e.message}` });
      return;
    }
    [child.stdout, child.stderr].forEach((stream, i) => stream.on('data', (d) => { output += decoders[i].write(d); }));
    child.on('error', (e) => finish({ error: `spawn error: ${e.message}` }));
    child.on('close', (code, signal) => finish({ code, signal }));
    // A descendant can hold the pipes open past the kill, so the run ends here without waiting for 'close'.
    timer = setTimeout(() => {
      const killFailed = killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ error: `timeout after ${timeoutS} s${killFailed ? ` (tree kill failed: ${killFailed})` : ''}` });
    }, timeoutS * 1000);
  });
}

// ---- record -------------------------------------------------------------------------------------------------------

// Every byte outside [A-Za-z0-9._-] becomes %XX, so ids that differ only by punctuation never share a file.
const encode = (id) => [...Buffer.from(id, 'utf8')].map((b) => (/[A-Za-z0-9._-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');

function headOf(cwd) {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', windowsHide: true });
  return !r.error && r.status === 0 ? r.stdout.trim() : 'none';
}

function writeRecord(file, r) {
  const lines = [
    `run-validator: ${r.plan} ${r.id}`,
    `time: ${new Date().toISOString()}`,
    `cwd: ${r.cwd}`,
    `head: ${headOf(r.cwd)}`,
    `command: ${r.command ?? 'none'}`,
    `expected: ${r.expected || 'none'}`,
    ...r.found.map((l) => `found: ${l}`),
    ...r.missing.map((l) => `missing: ${l}`),
    `exit: ${r.exit}`,
    `seconds: ${r.seconds.toFixed(1)}`,
    `verdict: ${r.verdict}${r.verdict === 'COULD NOT RUN' ? ` (${r.reason})` : ''}`,
    '--- output',
    r.output,
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write beside the record and rename over it: a link already sitting at the record path is replaced, never written through.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, lines.join('\n'));
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// ---- one row ------------------------------------------------------------------------------------------------------

async function runRow(row, ctx) {
  const base = { plan: ctx.planFile, id: row.rid, cwd: ctx.cwd, command: null, expected: '', found: [], missing: [], exit: 'none', seconds: 0, output: '' };
  const stop = (reason) => ({ ...base, verdict: 'COULD NOT RUN', reason });
  let result;
  const cmd = row.dropped ? { error: `row ${row.rid} is dropped` } : commandOf(row.validator);
  base.expected = expectedOf(row, ctx.lines);
  const literals = literalsOf(base.expected);
  if (cmd.error) result = stop(cmd.error);
  else {
    base.command = cmd.command;
    if (literals.length === 0) result = stop('Expected has no literal to compare');
    else if (!ctx.shell) result = stop('bash not found');
    else {
      const r = await execute(ctx.shell, cmd.command, ctx.cwd, ctx.timeout);
      const timing = { seconds: r.seconds, output: r.output };
      // On a timeout or a signal the output so far still says which literals were seen; the verdict stays COULD NOT RUN.
      const { found, missing } = compare(r.output, 0, literals);
      if (r.error) result = { ...base, ...timing, found, missing, exit: r.error, verdict: 'COULD NOT RUN', reason: r.error };
      else if (r.signal) result = { ...base, ...timing, found, missing, exit: `signal ${r.signal}`, verdict: 'COULD NOT RUN', reason: `ended by signal ${r.signal}` };
      else result = { ...base, ...timing, exit: r.code, ...compare(r.output, r.code, literals) };
    }
  }
  const file = path.join(ctx.out, `${ctx.base}.${encode(row.rid)}.txt`);
  let where = file;
  try { writeRecord(file, result); } catch (e) {
    // A lost record never changes a FAIL; it turns a PASS into COULD NOT RUN, because the run left no evidence.
    where = `not written: ${e.message}`;
    if (result.verdict === 'PASS') result = { ...result, verdict: 'COULD NOT RUN', reason: `record not written: ${e.message}` };
    else if (result.verdict === 'COULD NOT RUN') result = { ...result, reason: `${result.reason}; record not written: ${e.message}` };
  }
  console.log(`${row.rid}: ${result.verdict}${result.verdict === 'COULD NOT RUN' ? ` (${result.reason})` : ''} -> ${where}`);
  if (result.verdict === 'FAIL') for (const l of result.missing) console.log(`  missing: ${l}`);
  return result.verdict;
}

// ---- selecting rows -----------------------------------------------------------------------------------------------

// The rows to run, as { row } or { message } for a name that cannot be run. Ids match exactly; two ids equal when case is ignored
// would share a record name on a case-insensitive disk, so they are ambiguous.
function select(rows, names) {
  const folded = (id) => rows.filter((r) => r.rid.toLowerCase() === id.toLowerCase()).length;
  if (names.length === 0) {
    const live = rows.filter((r) => !r.dropped);
    if (live.length === 0) return [{ message: 'no rows to run' }];
    return live.map((row) => (folded(row.rid) > 1 ? { message: `row ${row.rid} is ambiguous` } : { row }));
  }
  return names.map((name) => {
    const exact = rows.filter((r) => r.rid === name);
    if (exact.length === 0) return { message: `no row ${name}` };
    if (exact.length > 1 || folded(name) > 1) return { message: `row ${name} is ambiguous` };
    return { row: exact[0] };
  });
}

// The plans of each id: the .md files under dir whose name holds it and that have a task table. One walk for all the ids.
export function findPlans(dir, ids) {
  const wanted = ids.map((id) => ({ id, at: new RegExp(`(?<![\\p{L}\\p{N}])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu'), found: [] }));
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); continue; }
      const named = /\.md$/i.test(e.name) ? wanted.filter((w) => w.at.test(e.name)) : [];
      if (named.length && parsePlan(fs.readFileSync(p, 'utf8')).table) for (const w of named) w.found.push(p);
    }
  };
  walk(dir);
  return new Map(wanted.map((w) => [w.id, w.found]));
}

// Plan file for item mode, or { message }. plansOf: the plans of an id, for a caller that finds those of several tasks at once.
export function planOfItem(item, id, plansOf = (one) => findPlans(item, [one]).get(one)) {
  let board;
  try { board = findColumns(fs.readFileSync(path.join(item, 'STATUS.md'), 'utf8')); } catch { board = null; }
  const row = board?.rows.find((r) => idOf(r[board.task] ?? '') === id);
  if (!row) return { message: `no task row ${id} in STATUS.md` };
  if (/^dropped/i.test(plain(row[board.state] ?? ''))) return { message: `task ${id} is dropped` };
  const plans = plansOf(id);
  if (plans.length === 0) return { message: `no plan for ${id}` };
  if (plans.length > 1) return { message: `${plans.length} plans for ${id}: ${plans.join(', ')}` };
  return { file: plans[0] };
}

// ---- command line -------------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const o = { positional: [], cwd: null, timeout: 600, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o.positional.push(a); continue; }
    if (!['--cwd', '--timeout', '--out'].includes(a)) throw new UsageError(`unknown option ${a}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${a} needs a value`);
    if (a === '--timeout') {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 86400) throw new UsageError('--timeout is a whole number of seconds from 1 to 86400');
      o.timeout = Number(value);
    } else o[a.slice(2)] = value;
  }
  if (o.positional.length === 0) throw new UsageError('no plan or item folder given');
  o.item = fs.existsSync(o.positional[0]) && fs.statSync(o.positional[0]).isDirectory();
  if (o.item && o.positional.length < 2) throw new UsageError('an item folder needs a task id');
  return o;
}

export async function main(argv) {
  let o;
  try { o = parseArgs(argv); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${USAGE}\nrun-validator: ${e.message}`);
    return 2;
  }
  const verdicts = [];
  const fail = (message) => {
    console.log(`run-validator: ${message}`);
    verdicts.push('COULD NOT RUN');
  };
  try {
    let planFile = o.positional[0];
    let names = o.positional.slice(1);
    if (o.item) {
      const found = planOfItem(planFile, names[0]);
      names = names.slice(1);
      if (found.message) fail(found.message); else planFile = found.file;
    }
    if (!verdicts.length) {
      const text = fs.readFileSync(planFile, 'utf8');
      const plan = parsePlan(text);
      if (!plan.table) fail(`no task table in ${planFile}`);
      else {
        const ctx = {
          planFile,
          lines: text.split(/\r?\n/),
          cwd: path.resolve(o.cwd ?? process.cwd()),
          out: path.resolve(o.out ?? path.join(path.dirname(planFile), 'validator-runs')),
          base: path.basename(planFile).replace(/\.md$/i, ''),
          timeout: o.timeout,
          shell: findBash(),
        };
        const rows = plan.rows.map((r) => ({ ...r, rid: idOf(r.id) || `line${r.line}` }));
        for (const pick of select(rows, names)) {
          if (pick.message) fail(pick.message); else verdicts.push(await runRow(pick.row, ctx));
        }
      }
    }
  } catch (e) {
    fail(e.code === 'ENOENT' ? `cannot read ${e.path ?? o.positional[0]}` : e.message);
  }
  const total = verdicts.includes('FAIL') ? 'FAIL' : verdicts.includes('COULD NOT RUN') ? 'COULD NOT RUN' : 'PASS';
  console.log(`run-validator: ${total}`);
  return { PASS: 0, FAIL: 1, 'COULD NOT RUN': 3 }[total];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exit(await main(process.argv.slice(2)));
