// Command line of the worker launcher: open, close, list, repair and accounts over launch.mjs, records.mjs and close.mjs.
// `run(argv, deps)` returns `{ code, lines }` and touches the machine only through `deps` (the same ones records.mjs and close.mjs
// take, plus `accounts()`), so tests and the layout probe drive it without a terminal. Run as a script it prints the lines and
// sets the exit code: 0 done, 2 queued or refused (the state is kept, try again later or by hand), 1 error. Node built-ins only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { placement, buildLaunch } from './launch.mjs';
import { openTransaction, readRecords, classify, withDefaults, canonPath, defaultHubDir, scriptFile } from './records.mjs';
import { close, list, repair } from './close.mjs';
import { accounts as checkAccounts, fixedReason } from './accounts.mjs';
import { verifyProbe, reportPatternError } from './verify-probe.mjs';

const TASK_ID = /^[A-Za-z0-9_-]+$/;
const NAME = /^[A-Za-z0-9_-]+$/; // run ids
// Only the real window and probe windows: wt.exe gives special meaning to names like `last`, `0` or `new`.
const WINDOW = /^(?:workers|workers-probe[A-Za-z0-9_-]*)$/;
const IMAGE_NAME = /^[A-Za-z0-9_.-]+$/;
const PROBE_WINDOW = 'workers-probe';
// A double quote or a control character in a value would change what wt.exe or PowerShell receives.
const UNSAFE_VALUE = /["\u0000-\u001f\u007f]/;

const USAGE = [
  'usage: open-worker.mjs open --task <id> --cwd <dir> --item <dir> --brief <file> [--config-dir <dir>] [--window <name>] [--run <id>] [--full-tools] [--no-connectors] [--dry-run]',
  '       open-worker.mjs close --task <id> --item <dir> [--run <id>]',
  '       open-worker.mjs list [--item <dir>]',
  '       open-worker.mjs repair --task <id>',
  '       --window is workers or a name starting with workers-probe; --claude-exe, --claude-name and --hub are layout-probe flags',
  '       open-worker.mjs accounts',
  '       open-worker.mjs verify-probe --item <dir> --run latest|<id> --banner <file> --report <pattern>',
];

// Per command: flags that take a value, boolean flags, and the ones that must be present. The probe flags are listed in PROBE_FLAGS.
const COMMANDS = {
  open: { values: ['task', 'cwd', 'item', 'brief', 'config-dir', 'window', 'run', 'claude-exe', 'claude-name'], bools: ['dry-run', 'full-tools', 'no-connectors'], required: ['task', 'cwd', 'item', 'brief'] },
  close: { values: ['task', 'item', 'run', 'window', 'claude-name', 'hub'], bools: [], required: ['task', 'item'] },
  list: { values: ['item', 'window', 'claude-name', 'hub'], bools: [], required: [] },
  repair: { values: ['task', 'window', 'claude-name', 'hub'], bools: [], required: ['task'] },
  accounts: { values: [], bools: [], required: [] },
  'verify-probe': { values: ['item', 'run', 'banner', 'report'], bools: [], required: ['item', 'run', 'banner', 'report'] },
};
const PROBE_FLAGS = ['claude-exe', 'claude-name'];

const done = (lines, code = 0) => ({ code, lines: [].concat(lines) });
const usageError = (reason) => done([`ERROR usage: ${reason}`, ...USAGE], 1);

function parse(argv) {
  const [command, ...rest] = argv;
  const spec = COMMANDS[command];
  if (!spec) return { error: usageError(command === undefined ? 'a command is required' : `unknown command ${JSON.stringify(command)}`) };
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const name = arg.startsWith('--') ? arg.slice(2) : null;
    if (name === null || !(spec.values.includes(name) || spec.bools.includes(name))) return { error: usageError(`unknown argument ${JSON.stringify(arg)} for ${command}`) };
    if (Object.hasOwn(flags, name)) return { error: usageError(`--${name} given twice`) };
    if (spec.bools.includes(name)) { flags[name] = true; continue; }
    const value = rest[i + 1];
    if (value === undefined || (value.startsWith('--') && value.length > 2)) return { error: usageError(`--${name} needs a value`) };
    flags[name] = value;
    i += 1;
  }
  if (flags.window !== undefined && !WINDOW.test(flags.window)) return { error: usageError('--window must be workers or a name starting with workers-probe') };
  const missing = spec.required.filter((n) => flags[n] === undefined);
  if (missing.length > 0) return { error: usageError(`${command} needs ${missing.map((n) => `--${n}`).join(', ')}`) };
  return { command, flags };
}

const isProbeWindow = (window) => typeof window === 'string' && window.startsWith(PROBE_WINDOW);

// The probe flags are accepted only with a probe window: they swap the claude executable and the process name close looks for.
function probeFlagError(flags, who) {
  if (PROBE_FLAGS.every((n) => flags[n] === undefined)) return null;
  if (!isProbeWindow(flags.window)) return `${who}: --claude-exe and --claude-name are probe flags and need --window ${PROBE_WINDOW}`;
  return null;
}

// `--hub` points the probe's recovery commands at the probe's temporary hub: a `kaizen-probe-*` folder directly under the OS temp
// folder, the hub folder inside it, and only together with a probe window. Nothing else can be selected this way.
function hubFlagError(flags) {
  if (flags.hub === undefined) return null;
  if (!isProbeWindow(flags.window)) return `--hub needs --window ${PROBE_WINDOW}`;
  const hub = canonPath(flags.hub);
  const tmp = canonPath(os.tmpdir());
  const probeRoot = hub === null ? null : path.win32.dirname(hub);
  if (hub === null || tmp === null || UNSAFE_VALUE.test(flags.hub) || path.win32.basename(hub) !== 'hub' || path.win32.dirname(probeRoot) !== tmp || !path.win32.basename(probeRoot).startsWith('kaizen-probe-')) {
    return '--hub must be the hub folder of a kaizen-probe-* folder directly under the temp folder';
  }
  return null;
}

// The accounts check as the open and the command see it: a stub or the real check, never throwing, and with only the fixed reason
// words passing through (an unknown reason or an exception message could carry an identity).
function accountsCheck(deps, workerDir) {
  const check = deps.accounts ?? (() => checkAccounts({ workerDir, deps }));
  return async () => {
    try {
      const answer = await check();
      return answer?.ok === true ? answer : { ok: false, reason: fixedReason(answer?.reason) };
    } catch {
      return { ok: false, reason: 'bad output' };
    }
  };
}

const asLine = (who, reason) => `ERROR ${who}: ${reason}`;
const display = (arg) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);

// Everything an event needs from a record (a record that is gone leaves the fields out).
const eventFields = (rec) => ({ col: rec?.col ?? null, row: rec?.row ?? null, shellPid: rec?.shellPid ?? null, claudePid: rec?.claudePid ?? null });

// Why a pane failed, when its record holds it. Only the fail event carries it: a later close of that record is an ordinary event.
const causeFields = (event, rec) => (event === 'fail' && rec?.cause !== undefined ? { exitCode: rec.exitCode, cause: rec.cause } : {});

/**
 * Appends `{ time, run, event, task, col, row, shellPid, claudePid }` (plus `exitCode` and `cause` on a fail event whose record
 * has them) to `<item>/hub/events.jsonl`; with a run id the manifest
 * `<item>/hub/runs/<run>.json` (`{ run, start }`) is created on the first event and kept after that. Returns a warning line when
 * the files cannot be written (the pane itself is already open or closed by then), else null.
 */
function recordEvent(item, run, event, task, rec, now) {
  try {
    const dir = path.join(item, 'hub');
    fs.mkdirSync(dir, { recursive: true });
    const time = new Date(now()).toISOString();
    if (run) {
      fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
      try { fs.writeFileSync(path.join(dir, 'runs', `${run}.json`), JSON.stringify({ run, start: time }), { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ time, run: run ?? null, event, task, ...eventFields(rec), ...causeFields(event, rec) })}\n`);
    return null;
  } catch (e) {
    return `WARN events not written: ${e.message}`;
  }
}

async function openCommand(flags, deps, hub) {
  const task = flags.task;
  const who = task;
  if (!TASK_ID.test(task)) return done(asLine(task, `bad task id ${JSON.stringify(task)}`), 1);
  const probe = probeFlagError(flags, who);
  if (probe) return done(asLine(who, probe), 1);
  const window = flags.window ?? 'workers';
  if (!NAME.test(window)) return done(asLine(who, `bad window name ${JSON.stringify(window)}`), 1);
  const run = flags.run;
  if (run !== undefined && !NAME.test(run)) return done(asLine(who, `bad run id ${JSON.stringify(run)}`), 1);

  const configDir = flags['config-dir'] ?? path.join(deps.homeDir ?? os.homedir(), '.claude-worker');
  for (const [flag, value] of [['--cwd', flags.cwd], ['--item', flags.item], ['--brief', flags.brief], ['--config-dir', configDir]]) {
    if (UNSAFE_VALUE.test(value)) return done(asLine(who, `${flag} holds a quote or a control character`), 1);
    if (canonPath(value) === null) return done(asLine(who, `${flag} must be a drive or UNC path, got ${JSON.stringify(value)}`), 1);
  }
  let briefOk = false;
  try { briefOk = fs.statSync(flags.brief).isFile(); } catch { /* reported below */ }
  if (!briefOk) return done(asLine(who, `brief file not found: ${flags.brief}`), 1);

  let claudeExe;
  let claudeArgs;
  if (flags['claude-exe'] !== undefined) {
    const stub = flags['claude-exe'];
    if (UNSAFE_VALUE.test(stub) || !/\.mjs$/i.test(stub) || canonPath(stub) === null) return done(asLine(who, '--claude-exe must be a fully qualified .mjs path'), 1);
    claudeExe = process.execPath;
    claudeArgs = [stub];
  }
  if (flags['claude-name'] !== undefined && !IMAGE_NAME.test(flags['claude-name'])) return done(asLine(who, '--claude-name must be an image name'), 1);
  // Without a stubbed `accounts` dependency every open runs the real check against the config dir of this very open.
  const given = withNames({ ...deps, accounts: accountsCheck(deps, configDir) }, flags);

  if (flags['dry-run']) return dryRun({ task, window, cwd: flags.cwd, hub, deps: given });

  const result = await openTransaction({
    item: flags.item, task, cwd: flags.cwd, briefFile: flags.brief, configDir, window, claudeExe, claudeArgs,
    paneTag: run ? `${run}-${task}` : undefined, fullTools: flags['full-tools'], noConnectors: flags['no-connectors'], hubDir: hub, deps: given,
  });
  const now = deps.now ?? Date.now;
  const trustLines = (result.warnings ?? []).map((w) => `WARN ${w}`);
  if (result.status === 'opened') {
    const rec = result.record;
    const warn = recordEvent(flags.item, run, 'open', task, rec, now);
    return done([`OPENED ${task} col=${rec.col} row=${rec.row} shell=${rec.shellPid} claude=${rec.claudePid} tools=${rec.tools} connectors=${rec.connectors}`, ...trustLines, ...(warn ? [warn] : [])], 0);
  }
  if (result.status === 'queued') return done(`QUEUED ${task}: ${result.reason}`, 2);
  const warn = result.status === 'failed' ? recordEvent(flags.item, run, 'fail', task, result.record, now) : null;
  // The first line stays as it is (other tools compare it); the cause goes on its own line under it.
  const { cause, exitCode } = result.record ?? {};
  const causeLines = cause === undefined ? [] : [`CAUSE ${task}: exit ${exitCode ?? 'unknown'}${cause ? `: ${cause}` : ''}`];
  return done([asLine(task, result.reason), ...causeLines, ...trustLines, ...(warn ? [warn] : [])], 1);
}

// Prints the wt.exe command that `open` would run for the live records now, changing nothing: no lock, no record, no script file, no
// pane, and no accounts or memory check either (a real open runs them first).
async function dryRun({ task, window, cwd, hub, deps }) {
  const full = withDefaults(deps);
  const live = [];
  for (const entry of readRecords(hub)) if ((await classify(entry, full)) === 'live') live.push({ col: entry.record.col, row: entry.record.row });
  const place = placement(live);
  if (!place.steps) return done(`QUEUED ${task}: cap 4 reached`, 2);
  const call = buildLaunch({ window, task, cwd, scriptFile: scriptFile(hub, task), steps: place.steps });
  return done([`DRY RUN ${task} col=${place.col} row=${place.row} (no pane opened, no record written, accounts and memory not checked)`, [call.file, ...call.args].map(display).join(' ')], 0);
}

const MESSAGE_EXIT = { closed: 0, 'not-live': 0, repaired: 0, refused: 2, none: 1, error: 1 };

async function closeCommand(flags, deps, hub) {
  const task = flags.task;
  if (!TASK_ID.test(task)) return done(asLine(task, `bad task id ${JSON.stringify(task)}`), 1);
  const probe = probeFlagError(flags, task);
  if (probe) return done(asLine(task, probe), 1);
  if (flags['claude-name'] !== undefined && !IMAGE_NAME.test(flags['claude-name'])) return done(asLine(task, '--claude-name must be an image name'), 1);
  if (flags.run !== undefined && !NAME.test(flags.run)) return done(asLine(task, `bad run id ${JSON.stringify(flags.run)}`), 1);
  if (UNSAFE_VALUE.test(flags.item) || canonPath(flags.item) === null) return done(asLine(task, `--item must be a drive or UNC path, got ${JSON.stringify(flags.item)}`), 1);
  const given = withNames(deps, flags);

  // The record comes back from the locked close itself (nothing is read before the lock), and the event goes to the item it holds.
  const seen = {};
  const result = await close({ task, item: flags.item, hubDir: hub, deps: given, seen });
  const lines = [result.message];
  if (result.status === 'closed' || result.status === 'not-live') {
    const warn = recordEvent(seen.record?.item ?? flags.item, flags.run, 'close', task, seen.record, deps.now ?? Date.now);
    if (warn) lines.push(warn);
  }
  return done(lines, MESSAGE_EXIT[result.status] ?? 1);
}

function withNames(deps, flags) {
  if (flags['claude-name'] === undefined) return deps;
  return { ...deps, names: { ...(deps.names ?? { shell: 'powershell.exe' }), claude: flags['claude-name'] } };
}

/**
 * Runs one command line (`argv` without the node and script words) and returns `{ code, lines }`.
 * `deps` are the ones of records.mjs and close.mjs (`processInfo`, `children`, `memcheck`, `spawn`, `kill`, `names`, `now`, `sleep`, ...)
 * plus `hubDir` (the machine-wide records folder, default `<home>/.claude/kaizen/hub`), `homeDir` (where the default worker config
 * folder lives) and `accounts()` -> `{ ok, reason }`, a stub that replaces the real check of accounts.mjs (the layout probe passes one;
 * without it every open and the `accounts` command run `claude auth status` through `deps.run`, `deps.env` and `deps.homeDir`).
 * `verifyProbe` holds the injected dependencies of verify-probe.mjs (`alive`, `records`, `hashes`, `guardLog`, ...).
 */
export async function run(argv, deps = {}) {
  const parsed = parse(argv);
  if (parsed.error) return parsed.error;
  const { command, flags } = parsed;
  const hubProblem = hubFlagError(flags);
  if (hubProblem) return usageError(hubProblem);
  const hub = flags.hub ?? deps.hubDir ?? defaultHubDir();
  try {
    if (command === 'accounts') {
      const answer = await accountsCheck(deps, path.join(deps.homeDir ?? os.homedir(), '.claude-worker'))();
      if (answer.ok !== true) return done(`ACCOUNTS FAIL ${answer.reason}`, 2);
      return done(deps.accounts ? 'ACCOUNTS OK (stub)' : answer.line, 0);
    }
    if (command === 'verify-probe') {
      const bad = reportPatternError(flags.report);
      if (bad) return usageError(bad);
      const { code, lines } = await verifyProbe({ item: flags.item, run: flags.run, banner: flags.banner, report: flags.report, deps: { hubDir: hub, ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }), ...deps.verifyProbe } });
      return done(lines, code);
    }
    if (command === 'open') return await openCommand(flags, deps, hub);
    if (command === 'close') return await closeCommand(flags, deps, hub);
    if (command === 'repair') {
      if (!TASK_ID.test(flags.task)) return done(asLine(flags.task, `bad task id ${JSON.stringify(flags.task)}`), 1);
      const probe = probeFlagError(flags, flags.task);
      if (probe) return done(asLine(flags.task, probe), 1);
      const result = await repair({ task: flags.task, hubDir: hub, deps: withNames(deps, flags) });
      return done(result.message, MESSAGE_EXIT[result.status] ?? 1);
    }
    const probe = probeFlagError(flags, 'list');
    if (probe) return done(asLine('list', probe), 1);
    const result = await list({ hubDir: hub, deps: withNames(deps, flags) });
    return done(result.lines, 0);
  } catch (e) {
    return done(asLine(flags.task ?? command, e.message), 1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { code, lines } = await run(process.argv.slice(2));
  for (const line of lines) console.log(line);
  process.exitCode = code;
}
