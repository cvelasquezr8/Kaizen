// The usage windows, the plan and the free reset credits of each account, for a home screen. A reader of this output never
// opens the home of an account. It opens no file of a login, writes nothing into a home and starts no model turn. For the
// reset credits it starts the local Codex server once per Codex home. No dependencies.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCredits } from '../codex-account/codex-account.mjs';
import { commandFor, readUsage, resolveBin } from '../codex-audit/codex-audit.mjs';
import { usageFile } from '../usage/usage-file.mjs';

// Every account is shown with these two windows. The Codex records name a window by its length in minutes.
const WINDOWS = [{ kind: 'five_hour', minutes: 300 }, { kind: 'seven_day', minutes: 10080 }];
const PRODUCTS = ['claude', 'codex'];
const LABELS = ['Personal', 'Trabajo'];
// The time an account has in all, and how much of it the plan call and the read of the reset credits may take.
const LIMITS = { accountMs: 6000, planMs: 4000, creditsMs: 3000 };
// How long a killed plan call, or a count that did not come, is waited for. Ending before its
// process tree is gone could leave a child of it running.
const KILL_MS = 1000;
const PLAN_WORD = /^[A-Za-z0-9_-]{1,32}$/;
// The words a read of the reset credits fails with. A cause of any other form could be free text, so it is not printed.
const CREDITS_CAUSE = /^(timeout|exit|error-answer|bad-output|not_found|bad_shim|bad_home|spawn_failed( code=[A-Z0-9_]+)?)$/;
const CREDITS_LATE = { cause: 'timeout' };
// The form the writers of the usage file store a time in.
const UTC_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$/;

// Also false for a number that no date can hold.
const isTime = (ms) => typeof ms === 'number' && !Number.isNaN(new Date(ms).getTime());
const iso = (ms) => new Date(ms).toISOString();
const isPercent = (value) => Number.isFinite(value) && value >= 0 && value <= 100;

// A time of the usage file in milliseconds, NaN for anything else. `Date.parse` alone takes far more forms, and moves a day
// that the calendar does not have into the next month.
function storedTime(value) {
  const match = typeof value === 'string' && UTC_TIME.exec(value);
  const ms = match ? Date.parse(value) : NaN;
  return isTime(ms) && iso(ms).startsWith(match[1]) ? ms : NaN;
}

// A source holds a window as { usedPercent, resetsAt, readAt }, its times in milliseconds and `resetsAt` null when it names
// no reset. These two give that form, or null when the source holds no figure.
function claudeFigure(window) {
  if (!window) return null;
  return { usedPercent: window.usedPercent, resetsAt: window.resetsAt === null ? null : storedTime(window.resetsAt), readAt: storedTime(window.readAt) };
}

function codexFigure(usage, minutes) {
  const window = usage?.windows.find((w) => w.window_minutes === minutes);
  if (!window) return null;
  const seconds = (value) => (typeof value === 'number' ? value * 1000 : NaN);
  return { usedPercent: window.used_percent, resetsAt: window.resets_at === null ? null : seconds(window.resets_at), readAt: usage.time };
}

// One window of the output. After its reset the old percent says nothing about the account, so it is not passed on.
function windowOf(kind, figure, now) {
  const { usedPercent, resetsAt, readAt } = figure ?? {};
  if (!isPercent(usedPercent) || !isTime(readAt) || !(resetsAt === null || isTime(resetsAt))) {
    return { kind, usedPercent: null, resetsAt: null, readAt: null, state: 'none' };
  }
  const passed = resetsAt !== null && resetsAt <= now;
  return {
    kind,
    usedPercent: passed ? null : usedPercent,
    resetsAt: resetsAt === null ? null : iso(resetsAt),
    readAt: iso(readAt),
    state: passed ? 'reset' : 'read',
  };
}

// The windows of the usage file of a Claude home, as stored; null when there is no file that can be used.
async function claudeWindows(home) {
  try {
    const file = usageFile(home);
    // A link could point at any file, a login file among them, so only a plain file is read.
    if (!(await fs.promises.lstat(file)).isFile()) return null;
    const stored = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return stored?.schema === 1 ? stored.windows : null;
  } catch {
    return null;
  }
}

// The only reader of what `claude auth status` prints. That text holds the mail address of the account, so nothing but the
// plan word leaves this function; the error of a failed parse, which quotes the text, is dropped with it.
function planWord(answer) {
  try {
    const plan = JSON.parse(answer)?.subscriptionType;
    return typeof plan === 'string' && PLAN_WORD.test(plan) ? plan : null;
  } catch {
    return null;
  }
}

// Kills the program with all it started: it can be a script or a launcher that runs the work in a child. On Windows that
// holds only while the program itself still runs: a worker left by a launcher that has already ended is not found.
function killTree(child) {
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    return;
  }
  // A process that has exited is not killed: its id may be another process's by now.
  if (child.exitCode !== null || child.signalCode !== null) return;
  // The helper is started by its full path, never by a bare name that the search path could give to another program.
  const system = process.env.SystemRoot || process.env.windir;
  if (!system) { child.kill(); return; }
  // Detached so that it finishes its work when the command ends right after it.
  spawn(path.join(system, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', detached: true, windowsHide: true })
    .on('error', () => child.kill())
    .unref();
}

// The plan of the account of a Claude home, or null. The program is killed after `limitMs`, or when `signal` aborts.
function planOf(home, limitMs, env, signal) {
  return new Promise((resolve) => {
    let child;
    try {
      const bin = resolveBin('claude', env);
      if (!bin) return resolve(null);
      const { file, args } = commandFor(bin, ['auth', 'status']);
      // Its standard error is dropped: it may name the account. Outside Windows it leads its own group, so that all of it
      // can be killed.
      child = spawn(file, args, {
        env: { ...env, CLAUDE_CONFIG_DIR: home },
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch {
      return resolve(null);
    }
    let answer = '';
    let stopped = false;
    let giveUp;
    const settle = (plan) => {
      clearTimeout(timer);
      clearTimeout(giveUp);
      resolve(plan);
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      killTree(child);
      // Something that outlived the kill can still hold the output open: it is not waited for.
      giveUp = setTimeout(() => {
        child.stdout.destroy();
        child.unref();
        settle(null);
      }, KILL_MS);
    };
    const timer = setTimeout(stop, limitMs);
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8').on('data', (text) => { answer += text; });
    child.on('error', () => settle(null));
    child.on('close', (code) => settle(code === 0 && !stopped ? planWord(answer) : null));
  });
}

// Settles with `promise`, or with `late` once `ms` have passed.
function within(promise, ms, late) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, ms, late); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// The read of the reset credits of a Codex home: `{ count }` with what the source gave, `{ failure }` when it failed or did
// not come in its time (then with the call that is still `pending`), and nothing when the home is no folder. It gives the
// first of the two that settles, so that nothing a late source does can reach the account.
async function creditsOf(home, { creditsMs, deadline, signal }, source) {
  const stats = fs.promises.stat(home).then((found) => found.isDirectory(), () => false);
  const isFolder = await within(stats, deadline - Date.now(), null);
  if (isFolder === false) return {};
  // Counted from here, not from the start of the account: what ran before, as the blocking read of the records, does not
  // take the time of this call.
  const limitMs = Math.min(creditsMs, deadline - Date.now());
  if (!isFolder || limitMs <= 0) return { failure: CREDITS_LATE };
  const call = Promise.resolve()
    .then(() => source(home, limitMs, signal))
    .then((count) => ({ count }), (error) => ({ failure: error ?? {} }));
  return within(call, limitMs, { failure: CREDITS_LATE, pending: call });
}

// Why a count could not be read, in words that hold no free text.
function creditsNote(label, { cause, exitCode, rpcCode }) {
  const word = typeof cause === 'string' && CREDITS_CAUSE.test(cause) ? cause : 'failed';
  const exit = Number.isInteger(exitCode) || exitCode === 'signal' ? ` exit_code=${exitCode}` : '';
  const rpc = Number.isInteger(rpcCode) ? ` rpc_code=${rpcCode}` : '';
  return `credits not read label=${label} cause=${word}${exit}${rpc}`;
}

// One account within `limits.accountMs`: what has not come by then stays empty, and the account says so.
async function readAccount({ product, label, home }, { now, limits, readers, notes }) {
  const deadline = Date.now() + limits.accountMs;
  const ended = new AbortController();
  // A source that fails holds no figure. Its error is dropped: the text could name a path or the account.
  const attempt = (source) => Promise.resolve().then(source).catch(() => {});
  let figures = [];
  let plan = null;
  const windows = attempt(async () => {
    if (product === 'codex') {
      const usage = await readers.codexUsage(home);
      figures = WINDOWS.map(({ minutes }) => codexFigure(usage, minutes));
    } else {
      const stored = await readers.claudeWindows(home);
      figures = WINDOWS.map(({ kind }) => claudeFigure(stored?.[kind]));
    }
  });
  const planCall = product === 'claude' && attempt(async () => {
    if (!(await fs.promises.stat(home)).isDirectory() || ended.signal.aborted) return;
    plan = await readers.claudePlan(home, Math.max(0, Math.min(limits.planMs, deadline - Date.now())), ended.signal);
  });
  // The count has its own limit, never past that of the account, and is not part of what can leave the account unanswered:
  // without it the account is shown as it is.
  const credits = product === 'codex'
    ? creditsOf(home, { creditsMs: limits.creditsMs, deadline, signal: ended.signal }, readers.codexCredits)
    : {};
  const answered = await within(Promise.all([windows, planCall]).then(() => true), limits.accountMs, false);
  // Built at the limit, so that nothing that comes later changes it.
  const shown = WINDOWS.map(({ kind }, i) => windowOf(kind, figures[i], now));
  const account = {
    product,
    label,
    plan,
    readAt: shown.map((w) => w.readAt).filter(Boolean).sort().at(-1) ?? null,
    windows: shown,
    resetCredits: null,
    error: answered ? null : 'timeout',
  };
  const { count, failure, pending } = await credits;
  if (Number.isInteger(count) && count >= 0) account.resetCredits = count;
  if (failure) notes?.push(creditsNote(label, failure));
  if (!answered || pending) {
    ended.abort();
    await within(Promise.all([planCall, pending]), KILL_MS);
  }
  return account;
}

/**
 * The usage windows, the plan and the reset credits of each of `accounts` ({ product, label, home }), in their order, all read
 * side by side.
 * `limits` are the times an account, its plan call and its read of the credits have; `readers` replaces the sources. A list
 * given as `notes` gets a line for each count that could not be read; this function writes nothing itself.
 */
export async function accounts({ accounts: list, now = Date.now(), env = process.env, limits, readers, notes }) {
  const context = {
    now,
    notes,
    limits: { ...LIMITS, ...limits },
    readers: {
      claudeWindows,
      codexUsage: readUsage,
      claudePlan: (home, limitMs, signal) => planOf(home, limitMs, env, signal),
      // The read ends its server by its own limit, which is never past that of the account.
      codexCredits: async (home, limitMs) => (await readCredits(home, { limitMs, env })).resetCredits,
      ...readers,
    },
  };
  return { schema: 1, readAt: iso(now), accounts: await Promise.all(list.map((account) => readAccount(account, context))) };
}

// The words for a refused value, which name it as typed, short and without control characters. One with an at sign can be a
// mail address typed by mistake, so it is not repeated.
function refused(what, value) {
  if (value.includes('@')) return `bad ${what}`;
  return `bad ${what} ${Array.from(value.replace(/\p{Cc}/gu, '')).slice(0, 40).join('')}`;
}

// The accounts of the command line, or the fixed words for what is wrong with it. A home is never part of them.
function parse(argv) {
  const list = [];
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] !== '--account') return { wrong: 'unknown option' };
    // Only the first two signs separate: a home may hold more.
    const [product, label, ...rest] = (argv[i + 1] ?? '').split('=');
    const home = rest.join('=');
    if (!home) return { wrong: 'bad account' };
    if (!PRODUCTS.includes(product)) return { wrong: refused('product', product) };
    if (!LABELS.includes(label)) return { wrong: refused('label', label) };
    list.push({ product, label, home });
  }
  return list.length ? { list } : { wrong: 'no account given' };
}

async function main(argv) {
  const { list, wrong } = parse(argv);
  if (wrong) {
    process.stderr.write(`accounts: ${wrong}\n`);
    return 1;
  }
  const notes = [];
  const result = await accounts({ accounts: list, notes });
  // On standard error, so that a caller that reads the object is not touched.
  for (const note of notes) process.stderr.write(`accounts: ${note}\n`);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

// Whether this file is the program that was started. The two paths are compared by where they lead: a link, a long-path prefix
// or a host name typed in another case spells the same file differently, and the command would then do nothing and exit 0.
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
  const code = await main(process.argv.slice(2));
  // Ends here, not when nothing is left to wait for: a call that never settled, or a process that was left, could keep the
  // command alive. A read that hangs, as of a usage file on a path that does not answer, is not covered: the command may
  // then stay until its caller ends it. The empty writes return once the text before them is out.
  process.stderr.write('', () => process.stdout.write('', () => process.exit(code)));
}
