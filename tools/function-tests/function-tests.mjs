#!/usr/bin/env node
// Runs the three cases of a Kaizen function: due (the proof is there), quiet (it is not, and the decision is the declared one)
// and skipped (without the function's hook there is no proof). A hook case starts, on a made-up input, the hooks that the
// wiring file names; a mod case runs the mod's own test host. Everything a case starts gets scratch folders for its home,
// temp and guard home. No command of an input is run. See README.md in this folder.
// Exit: 0 every case passed, 1 a case failed or a chosen function has no cases, 2 usage, unknown name or unreadable setup.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WIN = process.platform === 'win32';
const USAGE = 'usage: node tools/function-tests/function-tests.mjs --set <name> | --wave <n> | --function <id>';
const KINDS = ['due', 'quiet', 'skipped'];
const CASE_VARS = ['KAIZEN_ITEMS_ROOT', 'KAIZEN_RAMQUEUE_USER_HOME', 'KAIZEN_RAMQUEUE_OWNER_PID', 'KAIZEN_WATCHDOG_STALL', 'KAIZEN_WATCHDOG_EVERY', 'KAIZEN_WATCHDOG_WAIT'];
const PATH_VARS = ['KAIZEN_ITEMS_ROOT', 'KAIZEN_RAMQUEUE_USER_HOME'];
const AT_ONCE = 4; // functions running at a time
const CASE_MS = 60_000;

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
      resolve({ ...how, timedOut, stdout, stderr });
    };
    child.on('error', (e) => end({ exit: null, error: e.message }));
    child.on('close', (exit, signal) => end({ exit, signal }));
    child.stdin?.on('error', () => {}); // a program may end without reading its input
    child.stdin?.end(input ?? '');
  });
}

const firstLine = (text) => text.trim().split(/\r?\n/)[0];
// Why a run that did not end as it should, ended.
const ending = (r, cfg) => (r.timedOut ? `timeout after ${cfg.timeoutMs / 1000} s` : r.error ?? (firstLine(r.stderr) || `ended with ${r.exit ?? r.signal}`));

// True when value names a place in root (a real path). Its text must begin in root, so nothing elsewhere (another drive, a
// server) is ever looked up; then neither `..` nor a link on the way may lead out.
function inside(root, value) {
  const fold = (p) => (WIN ? p.replaceAll('/', '\\').toLowerCase() : p);
  const within = (p) => fold(p) === fold(root) || fold(p).startsWith(fold(root) + path.sep);
  if (!within(value) || !within(path.resolve(value))) return false;
  let at = root;
  try {
    for (const part of value.slice(root.length).split(WIN ? /[\\/]/ : '/')) {
      at = path.join(at, part);
      if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) at = fs.realpathSync.native(at);
      if (!within(at)) return false;
    }
  } catch {
    return false; // a link that leads nowhere, or a path that cannot be read
  }
  return true;
}

// The environment of what a case starts: the caller's without its Kaizen, Claude Code, git and XDG variables, and with every
// folder a program may take for the user's own inside the scratch folder.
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
    KAIZEN_GUARD_HOME: s.guardHome,
    KAIZEN_GUARD_TEST: '1',
    KAIZEN_MEMCHECK_FAKE_FREE_GB: '32',
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_SYSTEM: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: s.root,
  };
  const kept = Object.entries(process.env).filter(([name]) => !/^(KAIZEN_|CLAUDE|GIT_|XDG_)/i.test(name) && !Object.hasOwn(set, name.toUpperCase()));
  return { ...Object.fromEntries(kept), ...set };
}

// Gives fn a new folder with a home, a temp folder, a guard home holding the shipped guard config and an empty repository
// with no remote, and the environment to use there. The folder is removed whatever happens; links in it are not followed.
async function inScratch(cfg, fn) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-function-')));
  try {
    const s = { root, home: path.join(root, 'home'), temp: path.join(root, 'temp'), guardHome: path.join(root, 'guardHome'), repo: path.join(root, 'repo') };
    s.write = (rel, text) => {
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
    const git = await execute('git', ['init', '--quiet', s.repo], { cwd: root, env, timeoutMs: cfg.timeoutMs });
    if (git.exit !== 0) throw new Error(`git init: ${ending(git, cfg)}`);
    return await fn(s, env);
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (e) {
      console.error(`function-tests: cannot remove ${root}: ${e.message}`);
    }
  }
}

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
  try { return JSON.parse(stdout)?.hookSpecificOutput?.permissionDecision; } catch { return undefined; }
}

function decision(event, hooks, guardLog) {
  if (hooks.some((h) => (event === 'PreToolUse' && h.exit === 2) || answerOf(h.stdout) === 'deny')) return 'deny';
  return guardLog.some((line) => line.verdict === 'would-deny') ? 'would-deny' : 'allow';
}

const jsonLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

// Why the case may not start its hooks, or undefined. A case may not choose the mode of a guard or a rule.
function refusal(cfg, s, vars) {
  for (const [name, value] of Object.entries(vars)) {
    if (!CASE_VARS.includes(name)) return `a case may not set ${name}`;
    if (PATH_VARS.includes(name) && !inside(s.root, String(value))) return `${name} points outside the scratch folder`;
  }
  const guards = path.join(s.guardHome, 'guards.json');
  if (!fs.existsSync(guards) || fs.readFileSync(guards, 'utf8') !== cfg.guards) return 'sets a guard mode: guards.json of the scratch guard home is not the shipped one';
  return undefined;
}

// One case of a hook function: null when it passes, else why it failed.
function hookCase(cfg, entry, kind) {
  return inScratch(cfg, async (s, env) => {
    await entry.files?.(s);
    const vars = (await entry.env?.(s)) ?? {};
    const input = await entry.input(kind === 'skipped' ? 'due' : kind, s);
    const why = refusal(cfg, s, vars);
    if (why) throw new Refused(why);
    let hooks = wired(cfg, entry.event, entry.event === 'SubagentStop' ? input.agent_type : entry.tool);
    if (kind === 'skipped') {
      if (!hooks.some((h) => h.name === entry.removes)) return `removes ${entry.removes}, which the wiring does not start for this call`;
      hooks = hooks.filter((h) => h.name !== entry.removes);
    }
    const options = { cwd: s.repo, env: { ...env, ...vars }, input: JSON.stringify(input), timeoutMs: cfg.timeoutMs };
    const results = await Promise.all(hooks.map(async ({ name, args }) => ({ name, ...(await execute(process.execPath, args, options)) })));
    // Exit 2 is how a hook blocks or wakes; any other failure is a crash.
    const broken = results.find((r) => r.timedOut || r.error || (r.exit !== 0 && r.exit !== 2));
    if (broken) return `${broken.name}: ${ending(broken, cfg)}`;
    const seen = {
      hooks: results.map(({ name, exit, stdout, stderr }) => ({ name, exit, stdout, stderr })),
      guardLog: jsonLines(path.join(s.guardHome, 'logs', 'guards.jsonl')),
      runLog: jsonLines(path.join(s.guardHome, 'logs', 'runs.jsonl')),
    };
    const proven = Boolean(await entry.proof(seen, s));
    if (kind === 'skipped') return proven ? `the proof is there without ${entry.removes}` : null;
    const got = decision(entry.event, seen.hooks, seen.guardLog);
    if (proven !== (kind === 'due')) return `${proven ? 'the proof is there' : 'no proof'} (decision ${got})`;
    const want = kind === 'quiet' ? entry.expect?.quiet ?? 'allow' : entry.expect?.due;
    return want && got !== want ? `decision ${got}, expected ${want}` : null;
  });
}

// The cases of a mod function, as a function of the kind: two named tests of the mod's host, and for skipped a copy of the
// mod that names no module, which its host must refuse.
function modCases(cfg, entry) {
  const mod = path.resolve(cfg.home, entry.mod);
  const host = (folder) => inScratch(cfg, (s, env) => execute('claude', ['plugin', 'test', folder(s)], { cwd: s.repo, env, timeoutMs: cfg.timeoutMs }));
  let tests; // one run of the host answers for both named tests
  return async (kind) => {
    if (kind === 'skipped') {
      const r = await host((s) => {
        const copy = path.join(s.root, 'mod');
        fs.cpSync(mod, copy, { recursive: true });
        fs.writeFileSync(path.join(copy, 'hooks', 'hooks.json'), '{ "modules": [] }\n');
        return copy;
      });
      return r.exit === 1 && r.stderr.includes('names none in "modules"') ? null : `the mod with no module: ${ending(r, cfg)}`;
    }
    const r = await (tests ??= host(() => mod));
    if (r.timedOut || r.error) return ending(r, cfg);
    const name = entry[kind];
    const result = r.stdout.split(/\r?\n/).map((line) => /^\((pass|fail)\) (.*?)(?: \[[\d.]+\s?\w*\])?$/.exec(line)).find((m) => m?.[2] === name)?.[1];
    if (result === 'pass') return null;
    if (result === 'fail') return `test "${name}" failed`;
    return `test "${name}" did not run${r.stderr.trim() ? `: ${firstLine(r.stderr)}` : ''}`;
  };
}

async function runOne(cfg, id) {
  if (cfg.functions[id].state === 'waits') return { lines: [`waits ${id}`], passed: 0, total: 0 };
  const entry = cfg.entries.get(id);
  if (!entry) return { lines: [`FAIL ${id}: no cases`], passed: 0, total: KINDS.length };
  const run = entry.mod ? modCases(cfg, entry) : (kind) => hookCase(cfg, entry, kind);
  const out = { lines: [], passed: 0, total: KINDS.length };
  for (const kind of KINDS) {
    let why;
    try { why = await run(kind); } catch (e) { why = `${e instanceof Refused ? 'refused: ' : ''}${e.message}`; }
    if (!why) out.passed += 1;
    out.lines.push(why ? `FAIL ${id} ${kind}: ${why.replace(/[\r\n]+/g, ' ')}` : `ok ${id} ${kind}`);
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
  const cfg = {
    home: path.dirname(hooksRoot),
    functions: parse(options.contractFile ?? path.join(REPO, 'checks', 'functions.json')).functions,
    wiring: parse(options.wiringFile ?? path.join(hooksRoot, 'settings.snippet.json')).hooks,
    guards: read(path.join(hooksRoot, 'guards.default.json')),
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
      throw new SetupError(`cannot load the case file ${file}: ${e.message}`);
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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { code, lines } = await main(process.argv.slice(2));
  (code === 2 ? console.error : console.log)(lines.join('\n'));
  process.exitCode = code;
}
