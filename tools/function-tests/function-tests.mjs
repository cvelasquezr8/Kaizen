#!/usr/bin/env node
// Runs the three cases of a Kaizen function: due (the proof is there), quiet (it is not, and the decision is the declared one)
// and skipped (without the function's hook or rule there is no proof). A hook case starts, on a made-up input, the hooks that
// the wiring file names; a mod case runs the mod's own test host; a command case runs a script of tools/ or checks/.
// Everything a case starts gets scratch folders for its home, temp and guard home. No command of an input is run.
// See README.md in this folder.
// Exit: 0 every case passed, 1 a case failed or a chosen function has no cases, 2 usage, unknown name or unreadable setup.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WIN = process.platform === 'win32';
const USAGE = 'usage: node tools/function-tests/function-tests.mjs --set <name> | --wave <n> | --function <id>';
const KINDS = ['due', 'quiet', 'skipped'];
const CASE_VARS = ['KAIZEN_ITEMS_ROOT', 'KAIZEN_ROOT', 'KAIZEN_RAMQUEUE_USER_HOME', 'KAIZEN_RAMQUEUE_OWNER_PID', 'KAIZEN_WATCHDOG_STALL', 'KAIZEN_WATCHDOG_EVERY', 'KAIZEN_WATCHDOG_WAIT', 'KAIZEN_MEMCHECK_FAKE_FREE_GB', 'KAIZEN_MEMCHECK_EARLY_STOP_MS'];
const PATH_VARS = ['KAIZEN_ITEMS_ROOT', 'KAIZEN_ROOT', 'KAIZEN_RAMQUEUE_USER_HOME'];
// What the memory queue takes of each: a value of another shape it would pass over, or read as a word of its own.
const NUMBER_VARS = { KAIZEN_MEMCHECK_FAKE_FREE_GB: /^\d+(\.\d+)?$/, KAIZEN_MEMCHECK_EARLY_STOP_MS: /^\d+$/ };
const INPUT_PATHS = ['cwd', 'transcript_path', 'agent_transcript_path'];
const EXIT_2_IS_NO_DENY = ['PostToolUse', 'PostToolUseFailure', 'SessionEnd', 'InstructionsLoaded']; // events where exit 2 blocks nothing
// Variables of the caller that nothing a case starts gets: those of the tools listed, those whose name says it holds a
// secret or a password, and NODE_OPTIONS, which changes how Node runs and what it prints when it crashes.
const NOT_PASSED = /^(KAIZEN_|CLAUDE|GIT_|XDG_|ENGRAM_|CODEX_|ANTHROPIC_|ONEDRIVE)|PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL|^NODE_OPTIONS$/i;
const UNCAUGHT = /(?:^|\n)Node\.js v\d\S*\s*$/; // the line Node prints last after an error that nothing caught
const AT_ONCE = 4; // functions running at a time
const CASE_MS = 60_000;
const HELD_MS = 10_000; // how long the removal of a case folder is tried again

class Refused extends Error {} // what a case may not do
class SetupError extends Error {} // nothing can run

// Ends a process and every process it started, by its id: Windows by taskkill, elsewhere the process group it leads.
// Limit: a process whose parent already ended (Windows) or that left the group (POSIX) is not reached.
// shortcut: the kill of tools/suite/suite.mjs, which does not export it; export it there and import it
function killTree(child) {
  try {
    if (WIN) spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* already gone */ }
  child.kill('SIGKILL');
}

// Starts a program with an argument list, never through a shell. Resolves to { exit, signal, error, timedOut, stdout, stderr }.
function execute(program, args, { cwd, env, input, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, env, detached: !WIN, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout?.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.stderr?.setEncoding('utf8').on('data', (data) => { stderr += data; });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      child.stdout?.destroy(); // a process the kill cannot reach may still hold a pipe open
      child.stderr?.destroy();
    }, timeoutMs);
    const end = (how) => {
      clearTimeout(timer);
      // What the program left running in its group ends with it. Windows has no such group.
      if (!WIN) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* nothing left */ }
      resolve({ ...how, timedOut, stdout, stderr });
    };
    child.on('error', (e) => end({ exit: null, error: e.message }));
    child.on('close', (exit, signal) => end({ exit, signal }));
    child.stdin?.on('error', () => {}); // a program may end without reading its input
    child.stdin?.end(input ?? '');
  });
}

// The line of a stderr that says what went wrong: Node prints the place first, and the error further down.
function reasonIn(stderr) {
  const lines = stderr.trim().split(/\r?\n/);
  const named = /:\d+(:\d+)?$/.test(lines[0]) ? lines.find((line) => /^\w*Error\b/.test(line)) : undefined;
  return named ?? lines[0];
}
const overTime = (cfg) => `timeout after ${cfg.timeoutMs / 1000} s`;
// Why a run that did not end as it should, ended.
const ending = (r, cfg) => (r.timedOut ? overTime(cfg) : r.error ?? (reasonIn(r.stderr) || `ended with ${r.exit ?? r.signal}`));
// The text of anything thrown.
const thrown = (e) => (e instanceof Error ? e.message || e.name : `thrown ${inspect(e)}`);

// Waits for a callback of a case no longer than the time the case has left. One that blocks is not stopped, and fails when it
// returns after that time: its timer had no turn to fire.
function inTime(cfg, left, name, call) {
  let timer;
  const timeout = () => new Error(`${overTime(cfg)} in ${name}`);
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(timeout()), left()); });
  const answer = (async () => {
    const value = await call();
    if (!left()) throw timeout();
    return value;
  })();
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

// True when value names a place in root (a real path). Its text must begin in root, so nothing elsewhere (another drive, a
// server) is ever looked up; then neither `..` nor a link on the way may lead out. A program may follow the links of the path
// as written or take its `..` out of the text first, so both are walked.
function inside(root, value) {
  const fold = (p) => (WIN ? p.replaceAll('/', '\\').toLowerCase() : p);
  const within = (p) => fold(p) === fold(root) || fold(p).startsWith(fold(root) + path.sep);
  if (!within(value) || !within(path.resolve(value))) return false;
  try {
    for (const text of [value, path.resolve(value)]) {
      let at = root;
      for (const part of text.slice(root.length).split(WIN ? /[\\/]/ : '/')) {
        at = path.join(at, part);
        if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) at = fs.realpathSync.native(at);
        if (!within(at)) return false;
      }
    }
  } catch {
    return false; // a link that leads nowhere, or a path that cannot be read
  }
  return true;
}

// The environment of what a case starts: the caller's without the variables of NOT_PASSED, and with every folder a program
// may take for the user's own inside the scratch folder. The project is the scratch repository.
function scratchEnv(s, gitConfig) {
  const set = {
    HOME: s.home,
    USERPROFILE: s.home,
    // Windows passes these two on from the parent when they are left out, so they are set too.
    ...(WIN ? { HOMEDRIVE: s.home.slice(0, 2), HOMEPATH: s.home.slice(2) } : {}),
    APPDATA: path.join(s.home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(s.home, 'AppData', 'Local'),
    TEMP: s.temp,
    TMP: s.temp,
    TMPDIR: s.temp,
    CLAUDE_CONFIG_DIR: path.join(s.home, '.claude'),
    CLAUDE_PROJECT_DIR: s.repo, // the folder a real session started in
    KAIZEN_GUARD_HOME: s.guardHome,
    KAIZEN_GUARD_TEST: '1',
    KAIZEN_MEMCHECK_FAKE_FREE_GB: '32',
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_SYSTEM: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: s.root,
  };
  const kept = Object.entries(process.env).filter(([name]) => !NOT_PASSED.test(name) && !Object.hasOwn(set, name.toUpperCase()));
  return { ...Object.fromEntries(kept), ...set };
}

// Removes a case folder, trying again for HELD_MS; returns the error that still stops it, if one does.
async function removal(dir) {
  for (const end = Date.now() + HELD_MS; ;) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return undefined;
    } catch (e) {
      if (Date.now() >= end) return e;
      await sleep(200);
    }
  }
}

// Gives fn a new folder with a home, a temp folder, a guard home holding the shipped guard config and an empty repository
// with no remote, the environment to use there and the time left of the case. The folder is removed whatever happens; links
// in it are not followed. Returns { result, held }: what fn answered and, when the folder stays, why, which fails the case.
// What fn throws is thrown on, with that reason added after its own.
async function inScratch(cfg, fn) {
  const deadline = Date.now() + cfg.timeoutMs;
  const left = () => Math.max(0, deadline - Date.now());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-function-')));
  let over = false;
  const release = async () => {
    over = true;
    const stays = await removal(root);
    return stays && `a process still holds the scratch folder (${stays.code}): ${root}`;
  };
  try {
    const s = { root, home: path.join(root, 'home'), temp: path.join(root, 'temp'), guardHome: path.join(root, 'guardHome'), repo: path.join(root, 'repo') };
    // A callback may add keys of its own, but not move a folder that the checks and the start folder are read from.
    for (const key of Object.keys(s)) Object.defineProperty(s, key, { writable: false, configurable: false });
    s.write = (rel, text) => {
      // A callback that lost against the limit may still run: it must not make the removed folder again.
      if (over) throw new Refused(`write after the end of the case: ${rel}`);
      const file = path.isAbsolute(rel) ? rel : `${s.home}${path.sep}${rel}`;
      if (!inside(root, file)) throw new Refused(`write outside the scratch folder: ${rel}`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const gitConfig = path.join(root, 'gitconfig');
    fs.writeFileSync(gitConfig, '');
    const env = scratchEnv(s, gitConfig);
    for (const dir of [s.home, s.temp, s.guardHome, env.APPDATA, env.LOCALAPPDATA, env.CLAUDE_CONFIG_DIR]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(s.guardHome, 'guards.json'), cfg.guards);
    s.env = { ...env }; // a copy: what a case changes there never reaches its hooks
    const git = await execute('git', ['init', '--quiet', s.repo], { cwd: root, env, timeoutMs: left() });
    if (git.exit !== 0) throw new Error(`git init: ${ending(git, cfg)}`);
    const result = await fn(s, env, left);
    return { result, held: await release() };
  } catch (e) {
    const held = await release();
    if (!held) throw e;
    throw new (e instanceof Refused ? Refused : Error)(`${thrown(e)}; ${held}`);
  }
}

// Two reasons a case may fail for, joined; the one there is when there is one, and null when there is neither.
const withHeld = (why, held) => [why, held].filter(Boolean).join('; ') || null;

// The hooks the wiring starts for a call: every group whose matcher takes the whole name; no matcher, or `*`, takes all.
function wired(cfg, event, name) {
  return (cfg.wiring[event] ?? [])
    .filter(({ matcher }) => !matcher || matcher === '*' || new RegExp(`^(?:${matcher})$`).test(name ?? ''))
    .flatMap((group) => group.hooks)
    .filter((hook) => hook.type === 'command')
    .map(({ command }) => {
      const [program, ...args] = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((word) => (word[1] ?? word[2]).replaceAll('<KAIZEN_HOME>', () => cfg.home));
      if (program !== 'node') throw new Error(`the wiring starts "${program}", and a case starts only node`);
      return { name: path.basename(args[0] ?? '', '.mjs'), args };
    });
}

function answerOf(stdout) {
  try { return JSON.parse(stdout); } catch { return undefined; }
}

// deny, ask, would-deny, would-ask or allow: the first of these that a hook answered or the guard log holds.
function decision(event, hooks, guardLog) {
  const said = hooks.map((h) => ({ exit: h.exit, answer: answerOf(h.stdout) }));
  const asked = (verdict) => said.some((h) => h.answer?.hookSpecificOutput?.permissionDecision === verdict);
  const blocked = said.some((h) => (h.exit === 0 && h.answer?.decision === 'block') || (h.exit === 2 && !EXIT_2_IS_NO_DENY.includes(event)));
  const logged = (verdict) => guardLog.some((line) => line.verdict === verdict);
  if (blocked || asked('deny')) return 'deny';
  if (asked('ask')) return 'ask';
  if (logged('would-deny')) return 'would-deny';
  return logged('would-ask') ? 'would-ask' : 'allow';
}

const jsonLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

// Why the case may not start its hooks, or undefined. A case may not choose the mode of a guard or a rule, nor lead a hook
// out of its scratch folder by a variable, a path of the input, the folder of the logs or a link at one of them. tool_input is
// not judged.
function refusal(cfg, s, event, vars, input) {
  for (const [name, value] of Object.entries(vars)) {
    if (!CASE_VARS.includes(name)) return `a case may not set ${name}`;
    if (PATH_VARS.includes(name) && !inside(s.root, String(value))) return `${name} points outside the scratch folder`;
    if (Object.hasOwn(NUMBER_VARS, name) && !NUMBER_VARS[name].test(String(value))) return `${name} is not a plain number`;
  }
  if (input?.hook_event_name !== undefined && input.hook_event_name !== event) return `the input's hook_event_name is ${input.hook_event_name}, but the case's event is ${event}`;
  // A hook may join the session id to a path.
  if (input?.session_id !== undefined && !/^[\w-]+$/.test(input.session_id)) return "the input's session_id is not a plain id";
  for (const key of INPUT_PATHS) {
    if (input?.[key] != null && input[key] !== '' && !inside(s.root, String(input[key]))) return `the input's ${key} points outside the scratch folder`;
  }
  if (['', 'guards.jsonl', 'runs.jsonl'].some((file) => !inside(s.root, path.join(s.guardHome, 'logs', file)))) return 'the logs folder of the scratch guard home leads outside the scratch folder';
  const guards = path.join(s.guardHome, 'guards.json');
  if (!fs.existsSync(guards) || fs.readFileSync(guards, 'utf8') !== cfg.guards) return 'sets a guard mode: guards.json of the scratch guard home is not the shipped one';
  return undefined;
}

// Lets a case make its files, and returns the variables it sets, in a copy: each is read and made a text once, so what is
// checked is what is passed on.
async function prepared(cfg, entry, s, kind, left) {
  await inTime(cfg, left, 'files', () => entry.files?.(s));
  const vars = Object.entries((await inTime(cfg, left, 'env', () => entry.env?.(s, kind))) ?? {});
  return Object.fromEntries(vars.map(([name, value]) => [name, value === undefined ? value : String(value)]));
}

const logs = (s) => ({
  guardLog: jsonLines(path.join(s.guardHome, 'logs', 'guards.jsonl')),
  runLog: jsonLines(path.join(s.guardHome, 'logs', 'runs.jsonl')),
});

// A copy of what a hook case saw without what a rule, `<entry>/<rule>`, left: its lines of the guard log and its refusals on
// stderr, lines of the form `<hook>: <reason>: <command>` with the reason of a line of the log. Such a line goes only when the
// longest logged reason it begins with is one of that rule alone: a line two rules could have written stays, so the case fails
// and never passes by mistake. undefined when the rule left no line, so that nothing could be taken out.
function withoutRule(seen, named) {
  const own = (line) => `${line.guard}/${line.rule}` === named;
  const mine = seen.guardLog.filter(own);
  if (!mine.length) return undefined;
  const copy = structuredClone(seen);
  copy.guardLog = copy.guardLog.filter((line) => !own(line));
  // The text of a stderr line after the name of the hook that says it; nothing for a line that names none.
  const said = (line) => /^[\w-]+: (.*)/.exec(line)?.[1] ?? '';
  const longest = (lines, text) => Math.max(0, ...lines.map((line) => line.reason).filter((reason) => reason && text.startsWith(`${reason}: `)).map((reason) => reason.length));
  const its = (line) => longest(mine, said(line)) > longest(copy.guardLog, said(line));
  for (const hook of copy.hooks) hook.stderr = hook.stderr.split('\n').filter((line) => !its(line)).join('\n');
  return copy;
}

// Why what a case saw does not pass, or null: the proof is there when due and only then, with the declared decision, and not
// when `without` (a hook or a rule) is left out. A due case that names a rule is also looked at without what that rule left,
// also when its decision is wrong, and then both are said.
async function judged(cfg, left, s, entry, kind, seen, without, decided) {
  const got = decided(); // before proof, which is handed the same lines and may take one out
  const named = kind === 'due' ? entry.rule : undefined;
  const rest = named && withoutRule(seen, named); // before proof too, which may change what it is given
  const found = async (given) => Boolean(await inTime(cfg, left, 'proof', () => entry.proof(given, s)));
  const proven = await found(seen);
  if (kind === 'skipped') return proven ? `the proof is there without ${without}` : null;
  if (proven !== (kind === 'due')) return `${proven ? 'the proof is there' : 'no proof'} (decision ${got})`;
  const want = kind === 'quiet' ? entry.expect?.quiet ?? 'allow' : entry.expect?.due;
  // A list stands for any one of its decisions.
  const off = want && ![want].flat().includes(got) ? `decision ${got}, expected ${[want].flat().join(' or ')}` : null;
  if (!named) return off;
  if (!rest) return withHeld(off, `${named} left no line`);
  return withHeld(off, (await found(rest)) ? `the proof stays without ${named}` : null);
}

// One case of a hook function: null when it passes, else why it failed.
async function hookCase(cfg, entry, kind) {
  const { result, held } = await inScratch(cfg, async (s, env, left) => {
    const given = kind === 'skipped' ? 'due' : kind; // what the callbacks are told: the skipped case runs the due one
    const vars = await prepared(cfg, entry, s, given, left);
    const input = await inTime(cfg, left, 'input', () => entry.input(given, s));
    const why = refusal(cfg, s, entry.event, vars, input);
    if (why) throw new Refused(why);
    let hooks = wired(cfg, entry.event, entry.event === 'SubagentStop' ? input.agent_type : input?.tool_name ?? entry.tool);
    if (kind === 'skipped') {
      if (!hooks.some((h) => h.name === entry.removes)) return `removes ${entry.removes}, which the wiring does not start for this call`;
      hooks = hooks.filter((h) => h.name !== entry.removes);
    }
    const options = { cwd: s.repo, env: { ...env, ...vars }, input: JSON.stringify(input) };
    const results = await Promise.all(hooks.map(async ({ name, args }) => ({ name, ...(await execute(process.execPath, args, { ...options, timeoutMs: left() })) })));
    // Exit 2 is how a hook blocks or wakes; any other failure is a crash.
    const broken = results.find((r) => r.timedOut || r.error || (r.exit !== 0 && r.exit !== 2));
    if (broken) return `${broken.name}: ${ending(broken, cfg)}`;
    const seen = { hooks: results.map(({ name, exit, stdout, stderr }) => ({ name, exit, stdout, stderr })), ...logs(s) };
    return judged(cfg, left, s, entry, kind, seen, entry.removes, () => decision(entry.event, seen.hooks, seen.guardLog));
  });
  return withHeld(result, held);
}

// Why the script of a command case may not be started, or undefined: only a .mjs file of tools/ or checks/ of this checkout,
// named by a relative path, that no `..` or link leads out of its folder.
function scriptRefusal(cfg, command) {
  const parts = typeof command === 'string' && !command.includes('\\') ? command.split('/') : [];
  if (['tools', 'checks'].includes(parts[0]) && !parts.includes('..') && command.endsWith('.mjs')) {
    const home = fs.realpathSync.native(cfg.home);
    const file = path.join(home, command);
    if (inside(path.join(home, parts[0]), file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  }
  return `the script ${command} is not a .mjs file of tools/ or checks/`;
}

const realScript = (cfg, command) => fs.realpathSync.native(path.join(cfg.home, command));

// Why the arguments of a command case may not be passed on, or undefined. Only paths are judged: an absolute one, also after
// `=`, must stay inside the scratch folder, and none may step up with `..`.
function argumentRefusal(s, args) {
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) return 'args did not give a list of strings';
  for (const arg of args) {
    if (arg.split(/[\\/=]/).includes('..')) return `the argument ${arg} has a .. part`;
    const values = [arg, ...[...arg.matchAll(/=/g)].map((found) => arg.slice(found.index + 1))];
    // One letter and a colon names a drive, also with no separator after it.
    const absolute = (value) => /^[a-z]:/i.test(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value);
    if (values.some((value) => absolute(value) && !inside(s.root, value))) return `the argument ${arg} points outside the scratch folder`;
  }
  return undefined;
}

// One case of a command function: null when it passes, else why it failed. The script runs in the scratch repository and has
// to end with the declared code. An uncaught error fails it whatever that code is: it is seen by the last line Node prints on
// stderr. So a script that relays the stderr of a crashed child as its last output is failed too, and one that catches its own
// error and ends with the declared code is not. A crash goes unseen when the case declares code 1 and another process that
// still holds the stderr prints after that line.
// The skipped case is the due one with one rule left out; the command then has nothing to say, and ends as when quiet.
async function commandCase(cfg, entry, kind) {
  const { result, held } = await inScratch(cfg, async (s, env, left) => {
    const given = kind === 'skipped' ? 'due' : kind;
    const vars = await prepared(cfg, entry, s, given, left);
    const args = await inTime(cfg, left, 'args', () => entry.args?.(given, s));
    const why = refusal(cfg, s, undefined, vars) ?? argumentRefusal(s, args);
    if (why) throw new Refused(why);
    const skip = kind === 'skipped' ? { KAIZEN_TEST_SKIP_RULE: entry.skips } : {};
    const r = await execute(process.execPath, [realScript(cfg, entry.command), ...args], { cwd: s.repo, env: { ...env, ...vars, ...skip }, timeoutMs: left() });
    const exit = entry.exit?.[kind === 'skipped' ? 'quiet' : kind] ?? 0;
    const name = path.posix.basename(entry.command, '.mjs');
    // Node ends an uncaught error with 1, a code a case may declare, so it is looked for before the code.
    if (r.timedOut || r.error || r.exit === null || UNCAUGHT.test(r.stderr)) return `${name}: ${ending(r, cfg)}`;
    if (r.exit !== exit) return `${name}: ${[`ended with ${r.exit}, expected ${exit}`, reasonIn(r.stderr)].filter(Boolean).join(': ')}`;
    const seen = { command: { exit: r.exit, stdout: r.stdout, stderr: r.stderr }, ...logs(s) };
    // A command answers nothing that could be read: a rule that denied or asked shows only in the guard log.
    const stopped = ['deny', 'ask'].find((verdict) => seen.guardLog.some((line) => line.verdict === verdict));
    return judged(cfg, left, s, entry, kind, seen, entry.skips, () => stopped ?? decision(undefined, [], seen.guardLog));
  });
  return withHeld(result, held);
}

const RESULT = /^\((pass|fail)\) (.*?)(?: \[[\d.]+\s?\w*\])?$/; // a test line of the host of mod tests
const CLOSING = /^Ran \d+ tests? across \d+ files?\./; // the line that ends a whole run of that host

// What the host printed about a failed test, the indented lines after its own, on one line.
function detailAfter(lines) {
  const end = lines.findIndex((line) => !/^\s/.test(line));
  return lines.slice(0, end < 0 ? lines.length : end).map((line) => line.trim()).filter(Boolean).join(' ').slice(0, 300);
}

// Why the named test of a run of the host does not pass, or null.
function testReason(cfg, r, name) {
  const lines = r.stdout.split(/\r?\n/);
  const said = lines.map((line) => RESULT.exec(line));
  // 1 is a run with a failed test, but also a host that broke off: a failed test line or the closing line tells them apart.
  const ran = r.exit === 0 || (r.exit === 1 && lines.some((line, i) => said[i]?.[1] === 'fail' || CLOSING.test(line)));
  if (r.timedOut || r.error || !ran) return ending(r, cfg);
  const failed = said.findIndex((test) => test?.[1] === 'fail' && test[2] === name);
  if (failed >= 0) {
    const detail = detailAfter(lines.slice(failed + 1));
    return `test "${name}" failed${detail ? `: ${detail}` : ''}`;
  }
  if (said.some((test) => test?.[2] === name)) return null;
  return `test "${name}" did not run${r.stderr.trim() ? `: ${reasonIn(r.stderr)}` : ''}`;
}

const slashed = (file) => file.replaceAll('\\', '/');

// The cases of a mod function, as a function of the kind: two named tests of the mod's host, and for skipped a copy of the
// mod that names no module, which its host must refuse.
function modCases(cfg, entry) {
  const mod = path.resolve(cfg.home, slashed(entry.mod));
  const host = (folder) => inScratch(cfg, (s, env, left) => execute('claude', ['plugin', 'test', folder(s)], { cwd: s.repo, env, timeoutMs: left() }));
  let tests; // one run of the host answers for both named tests
  return async (kind) => {
    if (kind === 'skipped') {
      const { result: r, held } = await host((s) => {
        const copy = path.join(s.root, 'mod');
        // Links are followed: a copied link would let the write below reach the source.
        fs.cpSync(mod, copy, { recursive: true, dereference: true });
        fs.writeFileSync(path.join(copy, 'hooks', 'hooks.json'), '{ "modules": [] }\n');
        return copy;
      });
      const refused = !r.timedOut && r.exit === 1 && r.stderr.includes('names none in "modules"');
      return withHeld(refused ? null : `the mod with no module: ${ending(r, cfg)}`, held);
    }
    const { result: r, held } = await (tests ??= host(() => mod));
    return withHeld(testReason(cfg, r, entry[kind]), held);
  };
}

// Why the rule a case names is refused: no list of the checkout under test holds it under its entry. A file of lists that
// cannot be read, or is not JSON, holds none, and its cause is said.
function unlisted(cfg, named) {
  let lists;
  try { lists = JSON.parse(fs.readFileSync(cfg.ruleLists, 'utf8')); } catch (e) {
    return `no list holds the rule ${String(named)}: cannot read ${cfg.ruleLists}: ${e.code ?? 'not JSON'}`;
  }
  const [entry, ...rule] = typeof named === 'string' ? named.split('/') : [];
  const list = lists && Object.hasOwn(lists, entry) ? lists[entry] : undefined;
  return Array.isArray(list) && list.includes(rule.join('/')) ? undefined : `no list of ${cfg.ruleLists} holds the rule ${String(named)}`;
}

// Why the case is about another hook or mod than the one that serves the function: the first its contract entry lists. A mod
// is only that folder of this checkout: the tests of another one say nothing about the shipped mod. A command case is about
// the tool or check of its script, taken from the real path of the script, in any place of the entry. Also why the rule a
// case names is refused: only a hook case takes one.
function mismatch(cfg, id, entry) {
  const components = [cfg.functions[id].components].flat();
  if (entry.command !== undefined) {
    const other = ['event', 'removes', 'mod', 'rule'].find((key) => entry[key] !== undefined);
    if (other) return `a command case takes no ${other}`;
    if (typeof entry.skips !== 'string' || !entry.skips.trim()) return 'a command case needs skips, the name of the rule its skipped case leaves out';
    const wrong = scriptRefusal(cfg, entry.command);
    if (wrong) return wrong;
    // By the real path: a link must not let a case about one tool start the script of another.
    const [top, ...rest] = path.relative(fs.realpathSync.native(cfg.home), realScript(cfg, entry.command)).split(path.sep);
    const about = top === 'checks' ? `check:${path.basename(rest.at(-1), '.mjs')}` : `tool:${rest[0]}`;
    if (components.includes(about)) return undefined;
    const listed = components.filter((component) => /^(tool|check):/.test(component)).join(', ');
    return `the case is about ${about}, but the contract gives ${id} ${listed || 'no tool and no check'}`;
  }
  if (entry.mod !== undefined && typeof entry.mod !== 'string') return `mod is not a text: ${inspect(entry.mod)}`;
  if (entry.mod !== undefined && entry.rule !== undefined) return 'a mod case takes no rule';
  const mod = entry.mod && slashed(entry.mod);
  const about = mod ? `mod:${path.posix.basename(mod)}` : `hook:${entry.removes}`;
  const listed = components.find((component) => /^(hook|mod):/.test(component));
  if (about !== listed) return `the case is about ${about}, but the contract gives ${id} ${listed ?? 'no hook and no mod'}`;
  const folder = `skills/${listed.slice(listed.indexOf(':') + 1)}`;
  if (mod && mod !== folder) return `the mod of ${id} is ${folder}, not ${entry.mod}`;
  return entry.rule === undefined ? undefined : unlisted(cfg, entry.rule);
}

async function runOne(cfg, id) {
  const { state } = cfg.functions[id];
  if (state === 'waits' || state === 'covered') return { lines: [`${state} ${id}`], passed: 0, total: 0 };
  const entry = cfg.entries.get(id);
  if (!entry) return { lines: [`FAIL ${id}: no cases`], passed: 0, total: KINDS.length };
  const wrong = mismatch(cfg, id, entry);
  const one = entry.command === undefined ? hookCase : commandCase;
  const refused = () => { throw new Refused(wrong); };
  // A refused entry is not read further.
  const run = wrong ? refused : entry.mod ? modCases(cfg, entry) : (kind) => one(cfg, entry, kind);
  const out = { lines: [], passed: 0, total: KINDS.length };
  for (const kind of KINDS) {
    let passed = false;
    let why;
    try {
      why = await run(kind);
      passed = why === null;
    } catch (e) {
      why = `${e instanceof Refused ? 'refused: ' : ''}${thrown(e)}`;
    }
    if (passed) out.passed += 1;
    out.lines.push(passed ? `ok ${id} ${kind}` : `FAIL ${id} ${kind}: ${why.replace(/[\r\n]+/g, ' ')}`);
  }
  return out;
}

// What a run reads before any case: the contract, the wiring, the shipped guard config and every case file.
async function load(options) {
  const hooksRoot = path.resolve(options.hooksRoot ?? path.join(REPO, 'hooks'));
  const casesDir = path.resolve(options.casesDir ?? path.join(HERE, 'cases'));
  const read = (file) => {
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { throw new SetupError(`cannot read ${file}: ${e.code}`); }
  };
  const parse = (file) => {
    const text = read(file);
    try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new SetupError(`${file} is not JSON`); }
  };
  const part = (file, key) => {
    const value = parse(file)?.[key];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new SetupError(`${file} has no "${key}" object`);
    return value;
  };
  const cfg = {
    home: path.dirname(hooksRoot),
    functions: part(options.contractFile ?? path.join(REPO, 'checks', 'functions.json'), 'functions'),
    wiring: part(options.wiringFile ?? path.join(hooksRoot, 'settings.snippet.json'), 'hooks'),
    guards: read(path.join(hooksRoot, 'guards.default.json')),
    ruleLists: path.join(hooksRoot, 'lib', 'hook-rules.json'), // read only for a case that names a rule
    timeoutMs: options.timeoutMs ?? CASE_MS,
    entries: new Map(),
    sets: new Map(),
  };
  const fileOf = new Map();
  const files = fs.existsSync(casesDir) ? fs.readdirSync(casesDir).filter((name) => name.endsWith('.mjs')).sort() : [];
  for (const file of files) {
    let entries;
    try {
      entries = Object.entries((await import(pathToFileURL(path.join(casesDir, file)).href)).default);
    } catch (e) {
      throw new SetupError(`cannot load the case file ${file}: ${thrown(e)}`);
    }
    for (const [id, entry] of entries) {
      if (fileOf.has(id)) throw new SetupError(`${id} is in two case files: ${fileOf.get(id)} and ${file}`);
      if (!Object.hasOwn(cfg.functions, id)) throw new SetupError(`unknown function ${id}`);
      fileOf.set(id, file);
      cfg.entries.set(id, entry);
    }
    cfg.sets.set(file.slice(0, -'.mjs'.length), entries.map(([id]) => id));
  }
  return cfg;
}

const stopped = (line) => ({ code: 2, passed: 0, total: 0, lines: [line] });

// The cases of the functions of ids, run at most AT_ONCE functions at a time, with the lines in the order of the ids.
// options, for tests: casesDir, wiringFile, contractFile, hooksRoot, timeoutMs. Returns { code, passed, total, lines }.
export async function runFunctions(ids, options = {}) {
  let cfg;
  try { cfg = await load(options); } catch (e) {
    if (e instanceof SetupError) return stopped(e.message);
    throw e;
  }
  const chosen = [...new Set(ids)].sort();
  const unknown = chosen.find((id) => !Object.hasOwn(cfg.functions, id));
  if (unknown) return stopped(`unknown function ${unknown}`);
  const done = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, chosen.length) }, async () => {
    for (let i = next++; i < chosen.length; i = next++) done[i] = await runOne(cfg, chosen[i]);
  }));
  const passed = done.reduce((sum, one) => sum + one.passed, 0);
  const total = done.reduce((sum, one) => sum + one.total, 0);
  return { code: passed === total ? 0 : 1, passed, total, lines: [...done.flatMap((one) => one.lines), `CASES ${passed}/${total}`] };
}

// The command line: one of --set, --wave or --function, with its value.
export async function main(argv, options = {}) {
  const [flag, value, ...rest] = argv;
  if (!['--set', '--wave', '--function'].includes(flag) || value === undefined || rest.length) return stopped(USAGE);
  if (flag === '--function') return runFunctions([value], options);
  let cfg;
  try { cfg = await load(options); } catch (e) {
    if (e instanceof SetupError) return stopped(e.message);
    throw e;
  }
  const ids = flag === '--set' ? cfg.sets.get(value) : Object.keys(cfg.functions).filter((id) => String(cfg.functions[id].wave) === value);
  return ids?.length ? runFunctions(ids, options) : stopped(`unknown ${flag.slice(2)} ${value}`);
}

// Node loads a script by its real path, so the path it was started by is resolved too: it may go through a junction or a link.
const real = (file) => fs.realpathSync.native(file);
if (process.argv[1] && fs.existsSync(process.argv[1]) && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  // Callbacks of the cases run in this process: with the caller's git variables, a plain git there would work on the repository
  // they name, not on the folder it is given.
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
  const { code, lines } = await main(process.argv.slice(2));
  (code === 2 ? console.error : console.log)(lines.join('\n'));
  process.exitCode = code;
}
