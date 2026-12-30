// Runs the runner of the function cases on stand-in hooks, commands, wiring, contract and case files, each set in a folder of its own.
// Kaizen hooks run only in the tests of the shipped cases of cases/rare.mjs, and nothing outside those folders is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { main, runFunctions } from './function-tests.mjs';

const CLI = fileURLToPath(new URL('./function-tests.mjs', import.meta.url));
const WIN = process.platform === 'win32';
const WIDE_MS = 60_000;
// The file that refused writes ask for, two folders above a scratch home: in the shared temp folder, where a run without the
// refusal would leave it. The name is this file's own, so no other test takes it for theirs.
const ESCAPE = `kaizen-function-escape-${randomUUID()}.txt`;
const removeEscape = (t) => t.after(() => fs.rmSync(path.join(os.tmpdir(), ESCAPE), { force: true }));

const write = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const json = (value) => JSON.stringify(value);
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

// A folder that stands for a Kaizen checkout. hooks: name -> script body, run after the hook input is read into `input`.
// scripts: path of a command in the checkout -> script body, run after its arguments are read into `args`.
// events: event -> [{ matcher?, run: [hook name] }]. cases: set name -> { id: entry source }. contract: id -> what differs from
// { state: 'acts', wave: 1, components: ['hook:guard'] }.
function kit(t, { hooks = {}, scripts = {}, events = {}, cases = {}, contract = {} } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'function-tests-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const at = (rel) => path.join(root, rel);
  const source = (body) => (typeof body === 'function' ? body(at) : body);
  const script = (rel, first, body) => write(root, rel, `import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nimport { execFileSync, spawn } from 'node:child_process';\n${first}\n${source(body)}\n`);
  for (const [name, body] of Object.entries(hooks)) script(`hooks/${name}/${name}.mjs`, `const input = JSON.parse(fs.readFileSync(0, 'utf8'));`, body);
  for (const [rel, body] of Object.entries(scripts)) script(rel, 'const args = process.argv.slice(2);', body);
  const command = (name) => ({ type: 'command', command: `node "<KAIZEN_HOME>/hooks/${name}/${name}.mjs"`, timeout: 15 });
  const wiring = Object.fromEntries(Object.entries(events).map(([event, groups]) => [event, groups.map(({ matcher, run }) => ({ matcher, hooks: run.map(command) }))]));
  const functions = {};
  for (const [set, entries] of Object.entries(cases)) {
    const body = Object.entries(entries).map(([id, entry]) => `  ${id}: ${source(entry)},`).join('\n');
    write(root, `cases/${set}.mjs`, `import fs from 'node:fs';\nimport path from 'node:path';\nexport default {\n${body}\n};\n`);
    for (const id of Object.keys(entries)) functions[id] = {};
  }
  for (const [id, entry] of Object.entries(contract)) functions[id] = { ...functions[id], ...entry };
  for (const id of Object.keys(functions)) functions[id] = { state: 'acts', wave: 1, components: ['hook:guard'], ...functions[id] };
  write(root, 'hooks/settings.snippet.json', json({ hooks: wiring }));
  write(root, 'hooks/guards.default.json', json({ guards: { guard: { mode: 'enforce' } }, allow: [] }));
  write(root, 'checks/functions.json', json({ functions, support: {} }));
  const options = {
    casesDir: at('cases'),
    wiringFile: at('hooks/settings.snippet.json'),
    contractFile: at('checks/functions.json'),
    hooksRoot: at('hooks'),
    timeoutMs: WIDE_MS,
  };
  return { root, at, options };
}

// A guard that denies a command holding "boom", and the entry of a function that it serves.
const GUARD = `if (input.tool_input.command.includes('boom')) process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } }));`;
const ENTRY = (extra = '') => `{
    event: 'PreToolUse', tool: 'Bash', removes: 'guard', expect: { due: 'deny' },
    input: (kind) => ({ tool_input: { command: kind === 'due' ? 'boom' : 'ls' } }),
    proof: (r) => r.hooks.some((h) => h.stdout.includes('deny')),
    ${extra}
  }`;
const BASH = { PreToolUse: [{ matcher: 'Bash', run: ['guard'] }] };
// The contract of functions that other hooks or mods serve: id -> component.
const served = (components) => Object.fromEntries(Object.entries(components).map(([id, component]) => [id, { components: [component] }]));
const three = (id) => [`ok ${id} due`, `ok ${id} quiet`, `ok ${id} skipped`];

test('a function whose three cases pass prints one ok line per case and CASES 3/3', async (t) => {
  const k = kit(t, { hooks: { guard: GUARD }, events: BASH, cases: { one: { F01: ENTRY() } } });
  assert.deepEqual(await runFunctions(['F01'], k.options), { code: 0, passed: 3, total: 3, lines: [...three('F01'), 'CASES 3/3'] });
});

test('a function that waits is printed as waits and is not counted', async (t) => {
  const k = kit(t, { hooks: { guard: GUARD }, events: BASH, cases: { one: { F01: ENTRY() } }, contract: { F02: { state: 'waits', wave: 1 } } });
  assert.deepEqual(await runFunctions(['F01', 'F02'], k.options), { code: 0, passed: 3, total: 3, lines: [...three('F01'), 'waits F02', 'CASES 3/3'] });
});

test('a function that is covered is printed as covered, is not counted and its cases are not run', async (t) => {
  const k = kit(t, {
    hooks: { guard: GUARD },
    events: BASH,
    cases: { one: { F01: ENTRY(), F02: (at) => ENTRY(`files: () => fs.writeFileSync(${json(at('ran'))}, 'x'),`) } },
    contract: { F02: { state: 'covered' }, F03: { state: 'covered' } },
  });
  assert.deepEqual(await runFunctions(['F01', 'F02', 'F03'], k.options), { code: 0, passed: 3, total: 3, lines: [...three('F01'), 'covered F02', 'covered F03', 'CASES 3/3'] });
  assert.equal(fs.existsSync(k.at('ran')), false, 'a case of a covered function ran');
});

test('a wave whose only functions are covered or waiting passes with no case', async (t) => {
  const k = kit(t, { contract: { F01: { state: 'covered', wave: 4 }, F02: { state: 'waits', wave: 4 } } });
  assert.deepEqual(await main(['--wave', '4'], k.options), { code: 0, passed: 0, total: 0, lines: ['covered F01', 'waits F02', 'CASES 0/0'] });
});

test('a due case whose proof is missing names the function and exits 1, and no scratch folder stays', async (t) => {
  const k = kit(t, {
    hooks: { guard: '' },
    events: BASH,
    cases: { one: { F01: (at) => ENTRY(`files: (s) => { s.write('note.txt', 'x'); fs.appendFileSync(${json(at('seen'))}, s.home + '\\n'); },`) } },
  });
  const result = await runFunctions(['F01'], k.options);
  assert.deepEqual(result, { code: 1, passed: 2, total: 3, lines: ['FAIL F01 due: no proof (decision allow)', 'ok F01 quiet', 'ok F01 skipped', 'CASES 2/3'] });
  const homes = lines(k.at('seen'));
  assert.equal(new Set(homes).size, 3, 'one scratch folder per case');
  for (const home of homes) assert.equal(fs.existsSync(path.dirname(home)), false, `${home} stayed`);
});

test('a chosen function with no cases is named and exits 1', async (t) => {
  const k = kit(t, { cases: { one: { F01: ENTRY() } }, contract: { F03: { state: 'acts', wave: 1 } } });
  assert.deepEqual(await runFunctions(['F03'], k.options), { code: 1, passed: 0, total: 3, lines: ['FAIL F03: no cases', 'CASES 0/3'] });
});

test('a hook that crashes in the skipped case fails it, with its name and the first line of its stderr', async (t) => {
  const k = kit(t, {
    hooks: {
      guard: GUARD,
      bystander: (at) => `fs.appendFileSync(${json(at('count'))}, 'x\\n');
if (fs.readFileSync(${json(at('count'))}, 'utf8').split('\\n').length === 4) { process.stderr.write('bystander broke\\nsecond line\\n'); process.exit(1); }`,
    },
    events: { PreToolUse: [{ matcher: 'Bash', run: ['guard', 'bystander'] }] },
    cases: { one: { F01: ENTRY() } },
  });
  const result = await runFunctions(['F01'], k.options);
  assert.deepEqual(result.lines, ['ok F01 due', 'ok F01 quiet', 'FAIL F01 skipped: bystander: bystander broke', 'CASES 2/3']);
  assert.equal(result.code, 1);
});

// Sets variables of this process for one test, as a caller of the runner would have them.
function callerEnv(t, vars) {
  // Read through process.env, which on Windows takes a name in any casing.
  const before = Object.keys(vars).map((name) => [name, process.env[name]]);
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test('a hook sees no KAIZEN, CLAUDE, GIT, ENGRAM, CODEX, secret, cloud or Node option variable of the caller, only those the runner sets', async (t) => {
  // Names, and the values of the runner's own only: no value of this machine is written anywhere.
  const k = kit(t, {
    hooks: { guard: `const names = Object.keys(process.env).filter((name) => /^(KAIZEN_|CLAUDE|GIT_|ENGRAM_|CODEX_|ONEDRIVE|ANTHROPIC_|NODE_OPTIONS|STAND_)|PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL/i.test(name));
process.stdout.write(JSON.stringify(Object.fromEntries(names.map((name) => [name, /^KAIZEN_|^CLAUDE_PROJECT_DIR$/.test(name) ? process.env[name] : '']))));` },
    events: BASH,
    cases: { one: { F01: (at) => ENTRY(`proof: (r, s) => { if (r.hooks[0]) fs.appendFileSync(${json(at('env'))}, JSON.stringify({ seen: JSON.parse(r.hooks[0].stdout), repo: s.repo }) + '\\n'); return false; },`) } },
  });
  callerEnv(t, {
    KAIZEN_ITEMS_ROOT: k.at('items'), KAIZEN_ROLE: 'worker', kaizen_pane: 'p', KAIZEN_GUARD_FORCE_FAIL: 'guard',
    CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'caller', CLAUDE_PLUGIN_DATA: k.at('data'), GIT_DIR: k.at('no-repo'),
    CLAUDE_PROJECT_DIR: k.at('foreign'), ENGRAM_DATA_DIR: k.at('memory'), CODEX_HOME: k.at('codex'),
    STAND_PASSWORD: 'x', stand_pwd: 'x', STAND_SECRET_FILE: 'x', Stand_Token: 'x', STAND_API_KEY: 'x', STAND_CREDENTIALS: 'x',
    OneDriveStand: 'x', anthropic_stand: 'x', NODE_OPTIONS: '--no-warnings', STAND_KEPT: 'x',
  });
  await runFunctions(['F01'], k.options);
  const started = lines(k.at('env')).map((line) => JSON.parse(line));
  assert.equal(started.length, 2, 'the due and the quiet case');
  for (const { seen, repo } of started) {
    assert.deepEqual(Object.keys(seen).sort(), ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'KAIZEN_GUARD_HOME', 'KAIZEN_GUARD_TEST', 'KAIZEN_MEMCHECK_FAKE_FREE_GB', 'STAND_KEPT']);
    assert.equal(seen.CLAUDE_PROJECT_DIR, repo);
    assert.equal(seen.KAIZEN_GUARD_TEST, '1');
    assert.equal(seen.KAIZEN_MEMCHECK_FAKE_FREE_GB, '32');
  }
});

// Every folder and file under dir, with the bytes of each file.
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((rel) => {
  const file = path.join(dir, rel);
  return fs.statSync(file).isDirectory() ? `${rel}/` : `${rel} ${fs.readFileSync(file).toString('base64')}`;
});

// Script lines that write a file in every folder a program may take for the user's own, and in the folder it runs in.
const WRITES = `const folders = { home: os.homedir(), temp: os.tmpdir(), config: process.env.CLAUDE_CONFIG_DIR, guardHome: process.env.KAIZEN_GUARD_HOME, appData: process.env.APPDATA, localAppData: process.env.LOCALAPPDATA, repo: process.cwd() };
for (const dir of Object.values(folders)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'written-by-the-hook'), 'x'); }`;

// A folder that stands for the real home, which the variables of the caller name.
function realHome(t, k) {
  const real = k.at('real-home');
  write(real, '.gitconfig', '[user]\n\tname = Stand In Owner\n');
  write(real, '.claude/settings.json', '{}');
  write(real, '.claude/kaizen/guards.json', '{}');
  write(real, 'AppData/Roaming/app.json', '{}');
  write(real, 'AppData/Local/app.json', '{}');
  callerEnv(t, {
    HOME: real, USERPROFILE: real, CLAUDE_CONFIG_DIR: path.join(real, '.claude'), KAIZEN_GUARD_HOME: path.join(real, '.claude', 'kaizen'),
    APPDATA: path.join(real, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(real, 'AppData', 'Local'),
  });
  return real;
}

test('a hook runs in scratch folders and a scratch repository, and the folder that stands for the real home does not change', async (t) => {
  const k = kit(t, {
    hooks: {
      guard: `const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
${WRITES}
const { HOME, USERPROFILE, TEMP, TMP } = process.env;
process.stdout.write(JSON.stringify({ folders, HOME, USERPROFILE, TEMP, TMP, config: git('config', '--list', '--show-origin'), remote: git('remote'), top: git('rev-parse', '--show-toplevel').trim(), guards: fs.readFileSync(path.join(folders.guardHome, 'guards.json'), 'utf8') }));`,
    },
    events: BASH,
    cases: { one: { F01: (at) => ENTRY(`proof: (r, s) => { if (r.hooks[0]) fs.writeFileSync(${json(at('report'))}, JSON.stringify({ hook: JSON.parse(r.hooks[0].stdout), s: { home: s.home, temp: s.temp, guardHome: s.guardHome, repo: s.repo } })); return false; },`) } },
  });
  const real = realHome(t, k);
  const before = snapshot(real);
  await runFunctions(['F01'], k.options);
  assert.deepEqual(snapshot(real), before);

  const { hook, s } = JSON.parse(fs.readFileSync(k.at('report'), 'utf8'));
  assert.equal(hook.folders.home, s.home);
  assert.equal(hook.HOME, s.home);
  assert.equal(hook.USERPROFILE, s.home);
  assert.equal(hook.folders.temp, s.temp);
  assert.equal(hook.TEMP, s.temp);
  assert.equal(hook.TMP, s.temp);
  assert.equal(hook.folders.guardHome, s.guardHome);
  assert.equal(fs.realpathSync.native(path.dirname(path.dirname(s.repo))), fs.realpathSync.native(os.tmpdir()));
  assert.equal(path.resolve(hook.folders.repo), s.repo);
  assert.equal(path.resolve(hook.top), s.repo);
  for (const dir of [hook.folders.config, hook.folders.appData, hook.folders.localAppData]) assert.ok(dir.startsWith(s.home + path.sep), dir);
  assert.equal(hook.remote, '');
  const entries = hook.config.split(/\r?\n/).filter(Boolean);
  assert.ok(entries.length && entries.every((line) => line.startsWith('file:.git/config\t')), hook.config);
  assert.equal(hook.guards, fs.readFileSync(k.at('hooks/guards.default.json'), 'utf8'));
});

test('a case that sets a variable outside the list, a path or a logs folder outside its scratch folder or a guard mode is refused before any hook starts', async (t) => {
  removeEscape(t);
  const link = (at) => `files: (s) => fs.symlinkSync(${json(at('outside'))}, path.join(s.home, 'link'), 'junction'),`;
  const inHome = (name, value) => `env: (s) => ({ ${name}: ${value} }),`;
  const drive = WIN ? `${os.tmpdir().toUpperCase().startsWith('Q') ? 'R' : 'Q'}:\\items` : '/somewhere/else';
  const mode = json(json({ guards: { guard: { mode: 'log' } }, allow: [] }));
  const logLink = (at, name) => `files: (s) => { fs.mkdirSync(path.join(s.guardHome, 'logs')); fs.symlinkSync(${json(at('outside'))}, path.join(s.guardHome, 'logs', '${name}'), 'junction'); },`;
  const outsideInput = (at, key) => `input: () => ({ ${key}: ${json(at('outside'))}, tool_input: { command: 'ls' } }),`;
  const refused = {
    F01: [() => `env: () => ({ KAIZEN_ROLE: 'worker' }),`, /a case may not set KAIZEN_ROLE/],
    F02: [() => inHome('KAIZEN_ITEMS_ROOT', `s.home + '/../../elsewhere'`), /KAIZEN_ITEMS_ROOT/],
    F03: [() => inHome('KAIZEN_ITEMS_ROOT', json(drive)), /KAIZEN_ITEMS_ROOT/],
    F04: [() => inHome('KAIZEN_ITEMS_ROOT', json('\\\\server\\share\\items')), /KAIZEN_ITEMS_ROOT/],
    F05: [(at) => `${link(at)}\n    ${inHome('KAIZEN_RAMQUEUE_USER_HOME', `path.join(s.home, 'link', 'sub')`)}`, /KAIZEN_RAMQUEUE_USER_HOME/],
    F06: [() => `files: (s) => s.write('../../${ESCAPE}', 'x'),`, /write outside the scratch folder/],
    F07: [(at) => `files: (s) => { fs.symlinkSync(${json(at('outside'))}, path.join(s.home, 'link'), 'junction'); s.write('link/escape.txt', 'x'); },`, /write outside the scratch folder/],
    F08: [() => `files: (s) => s.write(path.join(s.guardHome, 'guards.json'), ${mode}),`, /guard mode/],
    F09: [() => `files: (s) => fs.writeFileSync(path.join(s.guardHome, 'guards.json'), ${mode}),`, /guard mode/],
    F10: [(at) => `files: (s) => fs.symlinkSync(${json(at('outside'))}, path.join(s.guardHome, 'logs'), 'junction'),`, /logs folder/],
    F11: [(at) => outsideInput(at, 'cwd'), /input's cwd/],
    F12: [(at) => outsideInput(at, 'transcript_path'), /input's transcript_path/],
    F13: [(at) => outsideInput(at, 'agent_transcript_path'), /input's agent_transcript_path/],
    F14: [(at) => logLink(at, 'guards.jsonl'), /logs folder/],
    F15: [(at) => logLink(at, 'runs.jsonl'), /logs folder/],
  };
  const k = kit(t, {
    hooks: { guard: (at) => `fs.writeFileSync(${json(at('started'))}, 'x');` },
    events: BASH,
    cases: { one: Object.fromEntries(Object.entries(refused).map(([id, [extra]]) => [id, (at) => ENTRY(extra(at))])) },
  });
  write(k.root, 'outside/keep.txt', 'keep');
  const ids = Object.keys(refused);
  const result = await runFunctions(ids, k.options);
  assert.equal(result.code, 1);
  assert.equal(result.lines.at(-1), `CASES 0/${ids.length * 3}`);
  for (const [i, id] of ids.entries()) {
    for (const [j, kind] of ['due', 'quiet', 'skipped'].entries()) {
      const line = result.lines[i * 3 + j];
      assert.ok(line.startsWith(`FAIL ${id} ${kind}: refused: `), line);
      assert.match(line, refused[id][1]);
    }
  }
  assert.equal(fs.existsSync(k.at('started')), false, 'a hook started');
  // The link led out of the scratch folder: neither a write nor the removal of the folder went through it.
  assert.deepEqual(fs.readdirSync(k.at('outside')), ['keep.txt']);
  assert.equal(fs.readFileSync(k.at('outside/keep.txt'), 'utf8'), 'keep');
});

test('a case may set the listed variables and name paths inside its scratch folder, and its tool input is not judged', async (t) => {
  const k = kit(t, {
    hooks: { guard: `${GUARD}\nif (process.env.KAIZEN_WATCHDOG_STALL !== '1' || !fs.existsSync(path.join(process.env.KAIZEN_ITEMS_ROOT, '001 - x', 'STATUS.md'))) process.exit(1);` },
    events: BASH,
    cases: { one: { F01: ENTRY(`files: (s) => s.write('items/001 - x/STATUS.md', 'x'),
    env: (s) => ({ KAIZEN_ITEMS_ROOT: path.join(s.home, 'items'), KAIZEN_WATCHDOG_STALL: '1', KAIZEN_RAMQUEUE_OWNER_PID: 'none' }),
    input: (kind, s) => ({ cwd: s.repo, transcript_path: path.join(s.home, 't.jsonl'), agent_transcript_path: path.join(s.temp, 'a.jsonl'), tool_input: { command: kind === 'due' ? 'boom' : 'ls', file_path: '/outside/file' } }),`) } },
  });
  // The skipped case starts no hook, so only the first two cases prove that the variables arrived.
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
});

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
async function eventually(ok) {
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    if (ok()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return ok();
}

test('a hook that never ends is ended at the limit, and neither it nor its child stays alive', async (t) => {
  const k = kit(t, {
    hooks: {
      // Detached on Windows: a child that is not gets ended with its parent by Node itself, and would prove nothing about the
      // runner. Elsewhere it stays in the hook's process group, which is what the runner ends.
      guard: (at) => `if (!fs.existsSync(${json(at('pids'))})) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
  fs.writeFileSync(${json(at('pids'))}, JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
}`,
    },
    events: BASH,
    cases: { one: { F01: ENTRY() } },
  });
  const started = () => (fs.existsSync(k.at('pids')) ? JSON.parse(fs.readFileSync(k.at('pids'), 'utf8')) : []);
  try {
    const result = await runFunctions(['F01'], { ...k.options, timeoutMs: 10_000 });
    assert.deepEqual(result.lines, ['FAIL F01 due: guard: timeout after 10 s', 'ok F01 quiet', 'ok F01 skipped', 'CASES 2/3']);
    assert.equal(result.code, 1);
    const pids = started();
    assert.equal(pids.length, 2);
    assert.ok(await eventually(() => !pids.some(alive)), `alive: ${pids.filter(alive)}`);
  } finally {
    // Here, not in t.after: by then the folder that holds the ids is gone, and a failure would leave the processes running.
    started().filter(alive).forEach((pid) => process.kill(pid));
  }
});

test('the skipped case fails when the hook it removes was not in the wiring from the start', async (t) => {
  const k = kit(t, { hooks: { other: '' }, events: { PreToolUse: [{ matcher: 'Bash', run: ['other'] }] }, cases: { one: { F01: ENTRY() } } });
  const result = await runFunctions(['F01'], k.options);
  assert.equal(result.lines[2], 'FAIL F01 skipped: removes guard, which the wiring does not start for this call');
  assert.equal(result.code, 1);
});

test('the decision of a case is read from the answers, the PreToolUse exit code and the guard log', async (t) => {
  const boom = `input.tool_input.command === 'boom'`;
  const log = `const logs = path.join(process.env.KAIZEN_GUARD_HOME, 'logs'); fs.mkdirSync(logs, { recursive: true });`;
  const entry = (hook, due, proof, extra = '', event = 'PreToolUse', tool = hook) => `{
    event: '${event}', tool: '${tool}', removes: '${hook}', expect: { due: '${due}' },
    input: (kind) => ({ tool_input: { command: kind === 'due' ? 'boom' : 'ls' } }),
    proof: (r) => ${proof},
    ${extra}
  }`;
  const k = kit(t, {
    hooks: {
      records: `${log}\nif (${boom}) { fs.appendFileSync(path.join(logs, 'guards.jsonl'), '{"verdict":"would-deny"}\\n'); fs.appendFileSync(path.join(logs, 'runs.jsonl'), '{"component":"records"}\\n'); }`,
      blocks: `if (${boom}) process.exit(2);`,
      wakes: `if (${boom}) process.exit(2);`,
      denies: `process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } }));`,
      marks: `process.stdout.write('mark');`,
    },
    events: {
      PreToolUse: ['records', 'blocks', 'denies', 'marks'].map((name) => ({ matcher: name, run: [name] })),
      PostToolUse: [{ matcher: 'wakes', run: ['wakes'] }],
    },
    cases: {
      one: {
        F01: entry('records', 'would-deny', `r.guardLog.some((l) => l.verdict === 'would-deny') && r.runLog.some((l) => l.component === 'records')`),
        F02: entry('blocks', 'deny', `r.hooks.some((h) => h.name === 'blocks' && h.exit === 2)`),
        F03: entry('wakes', 'allow', `r.hooks.some((h) => h.exit === 2)`, '', 'PostToolUse'),
        F04: entry('marks', 'deny', `r.hooks.length > 0`),
        F05: entry('denies', 'deny', `false`),
        F06: entry('denies', 'deny', `false`, `expect: { due: 'deny', quiet: 'deny' },`),
      },
    },
    contract: served({ F01: 'hook:records', F02: 'hook:blocks', F03: 'hook:wakes', F04: 'hook:marks', F05: 'hook:denies', F06: 'hook:denies' }),
  });
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F03', 'F04', 'F05', 'F06'], k.options)).lines, [
    ...three('F01'),
    ...three('F02'),
    ...three('F03'),
    'FAIL F04 due: decision allow, expected deny', 'FAIL F04 quiet: the proof is there (decision allow)', 'ok F04 skipped',
    'FAIL F05 due: no proof (decision deny)', 'FAIL F05 quiet: decision deny, expected allow', 'ok F05 skipped',
    'FAIL F06 due: no proof (decision deny)', 'ok F06 quiet', 'ok F06 skipped',
    'CASES 13/18',
  ]);
});

test('a matcher takes the whole name, and for SubagentStop the name is the agent type', async (t) => {
  const record = (at, id) => `proof: (r) => { fs.appendFileSync(${json(at('started'))}, '${id} ' + r.hooks.map((h) => h.name).join(' ') + '\\n'); return false; },`;
  const entry = (at, id, event, tool, removes) => `{
    event: '${event}', tool: ${json(tool)}, removes: '${removes}',
    input: (kind) => ({ agent_type: kind === 'due' ? 'worker' : 'critic' }),
    ${record(at, id)}
  }`;
  const names = ['narrow', 'star', 'bare', 'other', 'report', 'tripwire'];
  const k = kit(t, {
    hooks: Object.fromEntries(names.map((name) => [name, ''])),
    events: {
      PreToolUse: [{ matcher: 'Bash|Read', run: ['narrow'] }, { matcher: '*', run: ['star'] }, { run: ['bare'] }, { matcher: 'Write', run: ['other'] }],
      SubagentStop: [{ matcher: 'worker', run: ['report'] }, { run: ['tripwire'] }],
    },
    cases: {
      one: {
        F01: (at) => entry(at, 'F01', 'PreToolUse', 'Bash', 'narrow'),
        F02: (at) => entry(at, 'F02', 'PreToolUse', 'BashOutput', 'star'),
        F03: (at) => entry(at, 'F03', 'SubagentStop', undefined, 'report'),
      },
    },
    contract: served({ F01: 'hook:narrow', F02: 'hook:star', F03: 'hook:report' }),
  });
  await runFunctions(['F01', 'F02', 'F03'], k.options);
  const started = (id) => lines(k.at('started')).filter((line) => line.startsWith(id));
  assert.deepEqual(started('F01'), ['F01 narrow star bare', 'F01 narrow star bare', 'F01 star bare']);
  assert.deepEqual(started('F02'), ['F02 star bare', 'F02 star bare', 'F02 bare']);
  assert.deepEqual(started('F03'), ['F03 report tripwire', 'F03 tripwire', 'F03 tripwire']);
});

// Script lines that wait until ok is true, so that a test asserts an order without timing it.
const UNTIL = `const until = (ok) => { for (const end = Date.now() + 40000; !ok();) { if (Date.now() > end) { console.error('waited too long'); process.exit(1); } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } };`;

test('the hooks of one event start together', async (t) => {
  // Each of the two waits for the other, so a runner that started them one after the other would end neither.
  const meet = (own, other) => `${UNTIL}\nfs.writeFileSync('../${own}', 'x');\nuntil(() => fs.existsSync('../${other}'));`;
  const k = kit(t, {
    hooks: { first: meet('first', 'second'), second: meet('second', 'first'), guard: GUARD },
    events: { PreToolUse: [{ matcher: 'Bash', run: ['first', 'guard', 'second'] }] },
    cases: { one: { F01: ENTRY() } },
  });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
});

test('at most four functions run at a time, the cases of one in order, and the lines come out in the order of the ids', async (t) => {
  const ids = ['F01', 'F02', 'F03', 'F04', 'F05', 'F06'];
  const k = kit(t, {
    // The due case waits until four functions have reached it, and that of F01 until F02 has finished.
    hooks: {
      guard: (at) => `${UNTIL}
if (input.tool_input.command === 'boom') {
  fs.mkdirSync(${json(at('met'))}, { recursive: true });
  fs.writeFileSync(path.join(${json(at('met'))}, input.id), 'x');
  until(() => fs.readdirSync(${json(at('met'))}).length >= 4);
  if (input.id === 'F01') until(() => fs.existsSync(${json(at('done-F02'))}));
}
${GUARD}`,
    },
    events: BASH,
    cases: {
      one: Object.fromEntries(ids.map((id) => [id, (at) => `(() => {
    let begun = 0, ended = 0;
    const note = (text) => fs.appendFileSync(${json(at('log'))}, text + '\\n');
    return ${ENTRY(`files: () => { if (++begun === 1) note('start ${id}'); },
    input: (kind) => { note('input ${id} ' + kind); return { id: '${id}', tool_input: { command: kind === 'due' ? 'boom' : 'ls' } }; },
    proof: (r) => { if (++ended === 3) { note('end ${id}'); fs.writeFileSync(${json(at('done-'))} + '${id}', 'x'); } return r.hooks.some((h) => h.stdout.includes('deny')); },`)};
  })()`])),
    },
  });
  const result = await runFunctions([...ids].reverse(), k.options);
  assert.deepEqual(result.lines, [...ids.flatMap(three), 'CASES 18/18']);
  const log = lines(k.at('log'));
  let running = 0;
  let most = 0;
  for (const line of log) {
    if (line.startsWith('start ')) most = Math.max(most, ++running);
    if (line.startsWith('end ')) running -= 1;
  }
  assert.equal(most, 4);
  for (const id of ids) assert.deepEqual(log.filter((line) => line.startsWith(`input ${id} `)).map((line) => line.split(' ')[2]), ['due', 'quiet', 'due']);
});

test('two case files with the same id are an error', async (t) => {
  const k = kit(t, { cases: { first: { F01: ENTRY() }, second: { F01: ENTRY() } } });
  assert.deepEqual(await runFunctions(['F01'], k.options), { code: 2, passed: 0, total: 0, lines: ['F01 is in two case files: first.mjs and second.mjs'] });
});

test('a set, a wave or a function chooses what runs, and an unknown one exits 2 with its name', async (t) => {
  const k = kit(t, {
    hooks: { guard: GUARD },
    events: BASH,
    cases: { first: { F01: ENTRY() }, second: { F02: ENTRY() } },
    contract: { F02: { state: 'acts', wave: 2 }, F03: { state: 'waits', wave: 2 } },
  });
  assert.deepEqual((await main(['--set', 'first'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
  assert.deepEqual((await main(['--wave', '2'], k.options)).lines, [...three('F02'), 'waits F03', 'CASES 3/3']);
  assert.deepEqual((await main(['--function', 'F02'], k.options)).lines, [...three('F02'), 'CASES 3/3']);
  for (const [flag, name, what] of [['--set', 'third', 'set'], ['--wave', '7', 'wave'], ['--function', 'F09', 'function']]) {
    assert.deepEqual(await main([flag, name], k.options), { code: 2, passed: 0, total: 0, lines: [`unknown ${what} ${name}`] });
  }
  assert.deepEqual((await runFunctions(['F09'], k.options)).lines, ['unknown function F09']);
});

test('the command line takes exactly one of --set, --wave and --function', () => {
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  for (const args of [[], ['--set'], ['--set', 'a', '--wave', '1'], ['--function', 'F01', 'F02'], ['--all', 'x']]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^usage: /);
    assert.equal(r.stdout, '');
  }
  for (const [flag, name, what] of [['--set', 'no-such-set', 'set'], ['--wave', '99', 'wave'], ['--function', 'F99', 'function']]) {
    const r = run(flag, name);
    assert.equal(r.status, 2);
    assert.equal(r.stderr.trim(), `unknown ${what} ${name}`);
  }
});

test('a case gets the scratch environment as s.env for what it starts itself, and changing it changes nothing for the hooks', async (t) => {
  const k = kit(t, {
    hooks: { guard: `if (process.env.KAIZEN_ROLE) process.exit(1);\n${GUARD}` },
    events: BASH,
    cases: {
      one: {
        F01: (at) => ENTRY(`files: async (s) => {
      const { execFileSync } = await import('node:child_process');
      const run = (program, ...args) => execFileSync(program, args, { cwd: s.repo, env: s.env, encoding: 'utf8' }).trim();
      run('git', '-c', 'user.name=case', '-c', 'user.email=case@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'x');
      const seen = { gitDir: run('git', 'rev-parse', '--git-dir'), home: run(process.execPath, '-p', 'os.homedir()'), own: s.home };
      fs.writeFileSync(${json(at('seen'))}, JSON.stringify(seen));
      s.env.KAIZEN_ROLE = 'worker';
    },`),
      },
    },
  });
  callerEnv(t, { GIT_DIR: k.at('no-repo') });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
  const seen = JSON.parse(fs.readFileSync(k.at('seen'), 'utf8'));
  assert.equal(seen.gitDir, '.git');
  assert.equal(seen.home, seen.own);
});

test('a child that a hook leaves behind is ended with it, or the case says that a process still holds its scratch folder', async (t) => {
  // Where there are process groups the child is in the hook's and ends with it. Windows has none: a child detached there
  // lives on and keeps the folder it runs in.
  const k = kit(t, {
    hooks: {
      guard: (at) => `if (!fs.existsSync(${json(at('left'))})) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: ${WIN} });
  child.unref();
  fs.writeFileSync(${json(at('left'))}, JSON.stringify({ pid: child.pid, root: path.dirname(process.cwd()) }));
}
${GUARD}`,
    },
    events: BASH,
    cases: { one: { F01: ENTRY() } },
  });
  const left = () => (fs.existsSync(k.at('left')) ? JSON.parse(fs.readFileSync(k.at('left'), 'utf8')) : undefined);
  try {
    const result = await runFunctions(['F01'], k.options);
    const { pid, root } = left();
    if (WIN) {
      assert.match(result.lines[0], /^FAIL F01 due: a process still holds the scratch folder \(\w+\): /);
      assert.ok(result.lines[0].endsWith(root), result.lines[0]);
      assert.deepEqual(result.lines.slice(1), ['ok F01 quiet', 'ok F01 skipped', 'CASES 2/3']);
    } else {
      assert.deepEqual(result.lines, [...three('F01'), 'CASES 3/3']);
      assert.ok(await eventually(() => !alive(pid)), `alive: ${pid}`);
    }
  } finally {
    const child = left();
    if (child) {
      if (alive(child.pid)) process.kill(child.pid);
      await eventually(() => !alive(child.pid));
      fs.rmSync(child.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test('one limit covers a whole case: a callback that never settles, or waits that add up, fail it with timeout', { timeout: 120_000 }, async (t) => {
  // Each function hangs or waits only in its first case, so only that case may fail.
  const first = (extra) => `(() => { let n = 0; return ${extra}; })()`;
  const never = 'new Promise(() => {})';
  const sleep = (ms) => `new Promise((resolve) => setTimeout(resolve, ${ms}))`;
  const slow = `if (input.tool_input.command.includes('boom')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7500);\n${GUARD}`;
  const k = kit(t, {
    hooks: { guard: GUARD, slow },
    events: { PreToolUse: [{ matcher: 'Bash', run: ['guard'] }, { matcher: 'Slow', run: ['slow'] }] },
    cases: {
      one: {
        // This one goes on after its case has ended, and then tries to write.
        F01: (at) => first(ENTRY(`files: async (s) => {
      if (++n > 1) return;
      for (const end = Date.now() + 40000; fs.existsSync(s.home) && Date.now() < end;) await ${sleep(20)};
      let outcome = 'wrote';
      try { s.write('late.txt', 'x'); } catch { outcome = 'refused'; }
      fs.writeFileSync(${json(at('late'))}, outcome + ' ' + fs.existsSync(s.home));
    },`)),
        F02: first(ENTRY(`env: () => (++n === 1 ? ${never} : {}),`)),
        F03: first(ENTRY(`input: (kind) => (++n === 1 ? ${never} : { tool_input: { command: kind === 'due' ? 'boom' : 'ls' } }),`)),
        F04: first(ENTRY(`proof: (r) => (++n === 1 ? ${never} : r.hooks.some((h) => h.stdout.includes('deny'))),`)),
        F05: first(ENTRY(`tool: 'Slow', removes: 'slow', files: () => (++n === 1 ? ${sleep(6000)} : undefined),`)),
      },
    },
    contract: served({ F05: 'hook:slow' }),
  });
  const result = await runFunctions(['F01', 'F02', 'F03', 'F04', 'F05'], { ...k.options, timeoutMs: 10_000 });
  const failed = (id, why) => [`FAIL ${id} due: ${why}`, `ok ${id} quiet`, `ok ${id} skipped`];
  assert.deepEqual(result.lines, [
    ...failed('F01', 'timeout after 10 s in files'),
    ...failed('F02', 'timeout after 10 s in env'),
    ...failed('F03', 'timeout after 10 s in input'),
    ...failed('F04', 'timeout after 10 s in proof'),
    ...failed('F05', 'slow: timeout after 10 s'),
    'CASES 10/15',
  ]);
  assert.ok(await eventually(() => fs.existsSync(k.at('late'))), 'the late callback did not end');
  assert.equal(fs.readFileSync(k.at('late'), 'utf8'), 'refused false');
});

test('a case about another hook or mod than the contract gives its function is refused, and both are named', async (t) => {
  const k = kit(t, {
    hooks: { guard: (at) => `fs.writeFileSync(${json(at('started'))}, 'x');\n${GUARD}` },
    events: BASH,
    cases: {
      one: {
        F01: ENTRY(),
        F02: ENTRY(),
        F03: json({ mod: 'skills/other-mod', due: 'a', quiet: 'b' }),
        F04: ENTRY(),
        F05: ENTRY('mod: true,'),
        F06: json({ mod: 5, due: 'a', quiet: 'b' }),
        F07: json({ mod: {}, due: 'a', quiet: 'b' }),
      },
    },
    contract: {
      F01: { components: ['tool:x', 'hook:publisher', 'hook:guard'] },
      F02: { components: ['tool:x'] },
      F03: { components: ['mod:stand-mod'] },
      F04: { components: ['mod:guard'] },
    },
  });
  const result = await runFunctions(['F01', 'F02', 'F03', 'F04', 'F05', 'F06', 'F07'], k.options);
  const refused = (id, why) => ['due', 'quiet', 'skipped'].map((kind) => `FAIL ${id} ${kind}: refused: ${why}`);
  assert.deepEqual(result.lines, [
    ...refused('F01', 'the case is about hook:guard, but the contract gives F01 hook:publisher'),
    ...refused('F02', 'the case is about hook:guard, but the contract gives F02 no hook and no mod'),
    ...refused('F03', 'the case is about mod:other-mod, but the contract gives F03 mod:stand-mod'),
    ...refused('F04', 'the case is about hook:guard, but the contract gives F04 mod:guard'),
    ...refused('F05', 'mod is not a text: true'),
    ...refused('F06', 'mod is not a text: 5'),
    ...refused('F07', 'mod is not a text: {}'),
    'CASES 0/21',
  ]);
  assert.equal(fs.existsSync(k.at('started')), false, 'a hook started');
});

test('the first hook or mod of the entry is the one a case is about', async (t) => {
  const k = kit(t, { hooks: { guard: GUARD }, events: BASH, cases: { one: { F01: ENTRY() } }, contract: { F01: { components: ['tool:x', 'hook:guard', 'hook:other'] } } });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
});

test('the decision is deny, ask, would-deny, would-ask or allow, in that order', async (t) => {
  const boom = `input.tool_input.command === 'boom'`;
  const answer = (permissionDecision) => `JSON.stringify({ hookSpecificOutput: { permissionDecision: '${permissionDecision}' } })`;
  const logged = (verdict) => `const logs = path.join(process.env.KAIZEN_GUARD_HOME, 'logs'); fs.mkdirSync(logs, { recursive: true }); fs.appendFileSync(path.join(logs, 'guards.jsonl'), '{"verdict":"${verdict}"}\\n');`;
  const hooks = {
    denies: `if (${boom}) process.stdout.write(${answer('deny')});`,
    asks: `if (${boom}) process.stdout.write(${answer('ask')});`,
    asksAlways: `process.stdout.write(${answer('ask')});`,
    blocks: `if (${boom}) process.stdout.write('{"decision":"block","reason":"x"}');`,
    exits: `if (${boom}) process.exit(2);`,
    wouldDeny: `if (${boom}) { ${logged('would-deny')} }`,
    wouldAsk: `if (${boom}) { ${logged('would-ask')} }`,
  };
  const entry = (event, run, due) => `{
    event: '${event}', tool: '${run.join('_')}', removes: '${run[0]}', expect: { due: '${due}' },
    input: (kind) => ({ tool_input: { command: kind === 'due' ? 'boom' : 'ls' } }),
    proof: (r) => r.hooks.length === ${run.length},
  }`;
  // id -> [event, hooks of the call, expected decision of the due case]
  const table = {
    F01: ['PreToolUse', ['asks'], 'ask'],
    F02: ['PreToolUse', ['asks', 'denies'], 'deny'],
    F03: ['PreToolUse', ['wouldDeny', 'asks'], 'ask'],
    F04: ['PreToolUse', ['wouldAsk', 'wouldDeny'], 'would-deny'],
    F05: ['PreToolUse', ['wouldAsk'], 'would-ask'],
    F06: ['UserPromptSubmit', ['blocks'], 'deny'],
    F07: ['UserPromptSubmit', ['exits'], 'deny'],
    F08: ['Stop', ['exits'], 'deny'],
    F09: ['PostToolUse', ['exits'], 'allow'],
    F10: ['PostToolUseFailure', ['exits'], 'allow'],
    F11: ['SessionEnd', ['exits'], 'allow'],
    F12: ['PreToolUse', ['asksAlways'], 'ask'],
  };
  const events = {};
  for (const [event, run] of Object.values(table)) {
    const matcher = event === 'PreToolUse' || event.startsWith('Post') ? run.join('_') : run[0];
    events[event] ??= [];
    if (!events[event].some((group) => group.matcher === matcher)) events[event].push({ matcher, run });
  }
  const k = kit(t, {
    hooks,
    events,
    cases: { one: Object.fromEntries(Object.entries(table).map(([id, [event, run, due]]) => [id, entry(event, run, due)])) },
    contract: served(Object.fromEntries(Object.entries(table).map(([id, [, run]]) => [id, `hook:${run[0]}`]))),
  });
  const result = await runFunctions(Object.keys(table), k.options);
  // The proof only counts the hooks started, so every quiet case has it too and its line shows the decision read there.
  const quiet = (id) => `FAIL ${id} quiet: the proof is there (decision ${id === 'F12' ? 'ask' : 'allow'})`;
  assert.deepEqual(result.lines.filter((line) => line.includes(' due') || line.includes(' quiet')), Object.keys(table).flatMap((id) => [`ok ${id} due`, quiet(id)]));
});

test('a quiet case fails when the hook asks, or records a finding that its proof then takes out of the log', async (t) => {
  const k = kit(t, {
    hooks: {
      guard: `process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: input.tool_input.command === 'boom' ? 'deny' : 'ask' } }));`,
      records: logged('would-deny'),
    },
    events: { PreToolUse: [{ matcher: 'Bash', run: ['guard'] }, { matcher: 'Read', run: ['records'] }] },
    cases: { one: { F01: ENTRY(), F02: ENTRY(`tool: 'Read', removes: 'records', expect: {}, proof: (r) => { r.guardLog.splice(0); return false; },`) } },
    contract: served({ F02: 'hook:records' }),
  });
  const result = await runFunctions(['F01', 'F02'], k.options);
  assert.equal(result.lines[1], 'FAIL F01 quiet: decision ask, expected allow');
  assert.deepEqual(result.lines.slice(3, 5), ['FAIL F02 due: no proof (decision would-deny)', 'FAIL F02 quiet: decision would-deny, expected allow']);
});

test('anything a callback throws fails its case, whatever it says', async (t) => {
  const thrown = { F01: 'new Error()', F02: "''", F03: 'null', F04: 'undefined' };
  const k = kit(t, {
    hooks: { guard: GUARD },
    events: BASH,
    cases: { one: Object.fromEntries(Object.entries(thrown).map(([id, value]) => [id, ENTRY(`proof: () => { throw ${value}; },`)])) },
  });
  const result = await runFunctions(Object.keys(thrown), k.options);
  const failed = (id, why) => ['due', 'quiet', 'skipped'].map((kind) => `FAIL ${id} ${kind}: ${why}`);
  assert.deepEqual(result.lines, [...failed('F01', 'Error'), ...failed('F02', "thrown ''"), ...failed('F03', 'thrown null'), ...failed('F04', 'thrown undefined'), 'CASES 0/12']);
  assert.equal(result.code, 1);
});

test('a case file that throws anything while it loads is named', async (t) => {
  const k = kit(t, { cases: { one: { F01: ENTRY() } } });
  write(k.root, 'cases/broken.mjs', 'throw null;\n');
  assert.deepEqual(await runFunctions(['F01'], k.options), { code: 2, passed: 0, total: 0, lines: ['cannot load the case file broken.mjs: thrown null'] });
});

test('the reason of a crashed hook is its error, not the place Node prints first', async (t) => {
  const k = kit(t, {
    hooks: { guard: `throw new Error('the guard broke');` },
    events: { PreToolUse: [{ matcher: 'Bash', run: ['guard'] }, { matcher: 'Read', run: ['gone'] }] },
    cases: { one: { F01: ENTRY(), F02: ENTRY(`tool: 'Read', removes: 'gone',`) } },
    contract: served({ F02: 'hook:gone' }),
  });
  const result = await runFunctions(['F01', 'F02'], k.options);
  assert.equal(result.lines[0], 'FAIL F01 due: guard: Error: the guard broke');
  assert.match(result.lines[3], /^FAIL F02 due: gone: Error: Cannot find module /);
});

test('the skipped case fails when another hook leaves the same proof', async (t) => {
  const k = kit(t, { hooks: { guard: GUARD, echo: GUARD }, events: { PreToolUse: [{ matcher: 'Bash', run: ['guard', 'echo'] }] }, cases: { one: { F01: ENTRY() } } });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, ['ok F01 due', 'ok F01 quiet', 'FAIL F01 skipped: the proof is there without guard', 'CASES 2/3']);
});

// Puts a stand-in `claude` first on the PATH: a copy of Node under that name, given a script that makes it a host of mod
// tests which answers from the answer.json of the folder it is given, one part for the mod and one for its copy. The script
// goes in as an argument added to the start of `claude`: a case starts it without the variable that could preload one.
function standInHost(t, k) {
  const program = write(k.root, `bin/claude${WIN ? '.exe' : ''}`, '');
  fs.copyFileSync(process.execPath, program);
  fs.chmodSync(program, 0o755);
  const script = write(k.root, 'host.cjs', `const fs = require('node:fs');
const path = require('node:path');
{
  const folder = process.argv.at(-1);
  const copy = !fs.readFileSync(path.join(folder, 'hooks', 'hooks.json'), 'utf8').includes('register');
  const answer = JSON.parse(fs.readFileSync(path.join(folder, 'answer.json'), 'utf8'))[copy ? 'copy' : 'mod'];
  fs.writeSync(1, answer.stdout ?? '');
  fs.writeSync(2, answer.stderr ?? '');
  // Leaves a child in the folder the host runs in, and writes its id where the test can end it.
  if (answer.leave) {
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
    child.unref();
    fs.writeFileSync(answer.leave, JSON.stringify({ pid: child.pid, root: path.dirname(process.cwd()) }));
  }
  // Waits to be ended; the second limit only keeps a failed kill from leaving it for good.
  if (answer.hang) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
  process.exit(answer.exit);
}
`);
  callerEnv(t, { PATH: `${path.dirname(program)}${path.delimiter}${process.env.PATH}` });
  const { spawn } = childProcess;
  childProcess.spawn = (name, args, options) => spawn(name, name === 'claude' ? [script, ...args] : args, options);
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
}

const MODULES = json({ modules: ['./register.ts'] });
const PASSES = { stdout: '(pass) a [1ms]\n(pass) b [1ms]\n', exit: 0 };
const REFUSES = { stderr: 'no hooks module to load; hooks/hooks.json names none in "modules" (hook-load-failed)\n', exit: 1 };
const standInMod = (root, folder, answer) => {
  write(root, `${folder}/answer.json`, json({ mod: PASSES, copy: REFUSES, ...answer }));
  write(root, `${folder}/hooks/hooks.json`, MODULES);
};
const modEntry = (name) => json({ mod: `skills/${name}`, due: 'a', quiet: 'b' });

test('a mod host that ends with another code than 0 or 1 fails the named tests, and one that loads the copy fails the skipped case', async (t) => {
  const answers = {
    F01: ['dies', { mod: { ...PASSES, exit: 3 } }],
    F02: ['loads', { copy: { exit: 0 } }],
    F03: ['refuses-otherwise', { copy: { stderr: 'another failure\n', exit: 1 } }],
    F04: ['fine', {}],
  };
  const k = kit(t, {
    cases: { one: Object.fromEntries(Object.entries(answers).map(([id, [name]]) => [id, modEntry(name)])) },
    contract: served(Object.fromEntries(Object.entries(answers).map(([id, [name]]) => [id, `mod:${name}`]))),
  });
  for (const [name, answer] of Object.values(answers)) standInMod(k.root, `skills/${name}`, answer);
  standInHost(t, k);
  assert.deepEqual((await runFunctions(Object.keys(answers), k.options)).lines, [
    'FAIL F01 due: ended with 3', 'FAIL F01 quiet: ended with 3', 'ok F01 skipped',
    'ok F02 due', 'ok F02 quiet', 'FAIL F02 skipped: the mod with no module: ended with 0',
    'ok F03 due', 'ok F03 quiet', 'FAIL F03 skipped: the mod with no module: another failure',
    ...three('F04'),
    'CASES 8/12',
  ]);
});

test('the copy of a mod that is or holds a link is its own: the source stays as it was', async (t) => {
  const k = kit(t, {
    cases: { one: { F01: modEntry('linked'), F02: modEntry('linked-hooks') } },
    contract: served({ F01: 'mod:linked', F02: 'mod:linked-hooks' }),
  });
  standInMod(k.root, 'sources/linked', {});
  standInMod(k.root, 'sources/linked-hooks', {});
  fs.mkdirSync(k.at('skills/linked-hooks'), { recursive: true });
  fs.symlinkSync(k.at('sources/linked'), k.at('skills/linked'), 'junction');
  fs.symlinkSync(k.at('sources/linked-hooks/hooks'), k.at('skills/linked-hooks/hooks'), 'junction');
  fs.copyFileSync(k.at('sources/linked-hooks/answer.json'), k.at('skills/linked-hooks/answer.json'));
  standInHost(t, k);
  assert.deepEqual((await runFunctions(['F01', 'F02'], k.options)).lines, [...three('F01'), ...three('F02'), 'CASES 6/6']);
  for (const name of ['linked', 'linked-hooks']) assert.equal(fs.readFileSync(k.at(`sources/${name}/hooks/hooks.json`), 'utf8'), MODULES);
});

test('the command runs when it is started through a junction', (t) => {
  const k = kit(t);
  fs.mkdirSync(k.at('tool'));
  fs.copyFileSync(CLI, k.at('tool/function-tests.mjs'));
  fs.symlinkSync(k.at('tool'), k.at('link'), 'junction');
  const r = spawnSync(process.execPath, [k.at('link/function-tests.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: /);
});

test('a contract with no functions object or a wiring with no hooks object exits 2 with the file named', async (t) => {
  const k = kit(t, { cases: { one: { F01: ENTRY() } } });
  for (const [rel, key] of [['checks/functions.json', 'functions'], ['hooks/settings.snippet.json', 'hooks']]) {
    const good = fs.readFileSync(k.at(rel), 'utf8');
    for (const text of ['{}', 'null', json({ [key]: [] })]) {
      write(k.root, rel, text);
      assert.deepEqual(await runFunctions(['F01'], k.options), { code: 2, passed: 0, total: 0, lines: [`${k.at(rel)} has no "${key}" object`] }, text);
    }
    write(k.root, rel, good);
  }
});

// A mod with two passing tests and two failing ones, run by the real host of mod tests (`claude plugin test`).
test('a mod function passes by the named tests of its host, and its skipped case by a copy that names no module', async (t) => {
  const entry = (mod, due, quiet) => json({ mod, due, quiet });
  const k = kit(t, {
    cases: {
      one: {
        F01: entry('skills/stand-mod', 'speaks when due', 'stays quiet'),
        F02: entry('skills/stand-mod', 'no such test', 'is broken'),
        F03: entry('skills/stand-mod', 'is long', 'stays quiet'),
      },
    },
    contract: served({ F01: 'mod:stand-mod', F02: 'mod:stand-mod', F03: 'mod:stand-mod' }),
  });
  write(k.root, 'skills/stand-mod/.claude-plugin/plugin.json', json({ name: 'stand-mod', version: '1.0.0', description: 'stand-in' }));
  const modules = write(k.root, 'skills/stand-mod/hooks/hooks.json', json({ modules: ['./register.ts'] }));
  write(k.root, 'skills/stand-mod/hooks/register.ts', `import type { On } from 'claude-code'\nexport default function register(_on: On) {}\n`);
  write(k.root, 'skills/stand-mod/hooks/register.test.ts', `import { expect, test } from 'claude-code/testing'
test('speaks when due', async () => { expect(1).toBe(1) })
test('stays quiet', async () => { expect(1).toBe(1) })
test('is broken', async () => { expect(1).toBe(2) })
test('is long', async () => { expect('a'.repeat(1000)).toBe('b') })
`);
  const result = await runFunctions(['F01', 'F02', 'F03'], k.options);
  const long = result.lines.splice(6, 1)[0];
  assert.deepEqual(result.lines, [
    ...three('F01'),
    'FAIL F02 due: test "no such test" did not run',
    'FAIL F02 quiet: test "is broken" failed: AssertionError: expect(received).toBe() Expected: 2 Received: 1', 'ok F02 skipped',
    'ok F03 quiet', 'ok F03 skipped',
    'CASES 6/9',
  ]);
  const start = 'FAIL F03 due: test "is long" failed: ';
  assert.ok(long.startsWith(`${start}AssertionError`), long);
  assert.equal(long.length, start.length + 300);
  assert.equal(result.code, 1);
  assert.equal(fs.readFileSync(modules, 'utf8'), json({ modules: ['./register.ts'] }));
});

// Script lines that start a child in the folder they run in, and write to `file` what a test needs to end and remove both.
const leave = (file) => `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: ${WIN} });
  child.unref();
  fs.writeFileSync(${file}, JSON.stringify({ pid: child.pid, root: path.dirname(process.cwd()) }));`;

// The lines of a function whose three cases fail for one reason.
const failed = (id, why) => ['due', 'quiet', 'skipped'].map((kind) => `FAIL ${id} ${kind}: ${why}`);

test('the hooks are those of the tool the input names, not of the tool of the case', async (t) => {
  const k = kit(t, {
    hooks: { guard: GUARD, other: '' },
    events: { PreToolUse: [{ matcher: 'Bash', run: ['guard'] }, { matcher: 'Agent', run: ['other'] }] },
    cases: {
      one: {
        F01: ENTRY(`tool: 'Agent',
    input: (kind) => ({ tool_name: 'Bash', hook_event_name: 'PreToolUse', session_id: 'abc-1_2', tool_input: { command: kind === 'due' ? 'boom' : 'ls' } }),`),
      },
    },
  });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
});

test('an input about another event than the case, or whose session id is not a plain id, is refused before any hook starts', async (t) => {
  const input = (extra) => `input: () => ({ ...${json(extra)}, tool_input: { command: 'ls' } }),`;
  const sessions = { F02: '..\\..\\x', F03: '../x', F04: '', F05: 'a b' };
  const cases = { F01: ENTRY(input({ hook_event_name: 'PostToolUse' })), ...Object.fromEntries(Object.entries(sessions).map(([id, session]) => [id, ENTRY(input({ session_id: session }))])) };
  const k = kit(t, { hooks: { guard: (at) => `fs.writeFileSync(${json(at('started'))}, 'x');` }, events: BASH, cases: { one: cases } });
  assert.deepEqual((await runFunctions(Object.keys(cases), k.options)).lines, [
    ...failed('F01', "refused: the input's hook_event_name is PostToolUse, but the case's event is PreToolUse"),
    ...Object.keys(sessions).flatMap((id) => failed(id, "refused: the input's session_id is not a plain id")),
    'CASES 0/15',
  ]);
  assert.equal(fs.existsSync(k.at('started')), false, 'a hook started');
});

test('an empty cwd, transcript_path or agent_transcript_path counts as absent', async (t) => {
  const k = kit(t, {
    hooks: { guard: GUARD },
    events: BASH,
    cases: { one: { F01: ENTRY(`input: (kind) => ({ cwd: '', transcript_path: '', agent_transcript_path: '', tool_input: { command: kind === 'due' ? 'boom' : 'ls' } }),`) } },
  });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
});

test('exit 2 on InstructionsLoaded is no deny', async (t) => {
  const k = kit(t, {
    hooks: { guard: `if (input.tool_input.command === 'boom') process.exit(2);` },
    events: { InstructionsLoaded: [{ run: ['guard'] }] },
    cases: { one: { F01: ENTRY(`event: 'InstructionsLoaded', expect: { due: 'allow' }, proof: (r) => r.hooks.some((h) => h.exit === 2),`) } },
  });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
});

test('a callback that returns after the limit fails its case with the timeout text', async (t) => {
  // The callback moves the clock past the limit before it returns, so no speed of the machine decides.
  const now = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => now() + ahead);
  globalThis.pastTheLimit = () => { ahead += 2 * WIDE_MS; };
  t.after(() => delete globalThis.pastTheLimit);
  const callbacks = {
    F01: ['files', 'files: () => globalThis.pastTheLimit(),'],
    F02: ['env', 'env: () => { globalThis.pastTheLimit(); return {}; },'],
    F03: ['input', "input: () => { globalThis.pastTheLimit(); return { tool_input: { command: 'ls' } }; },"],
    F04: ['proof', 'proof: () => { globalThis.pastTheLimit(); return true; },'],
  };
  const k = kit(t, { hooks: { guard: GUARD }, events: BASH, cases: { one: Object.fromEntries(Object.entries(callbacks).map(([id, [, source]]) => [id, ENTRY(source)])) } });
  // One function at a time: they share the clock.
  for (const [id, [name]] of Object.entries(callbacks)) {
    assert.deepEqual((await runFunctions([id], k.options)).lines, [...failed(id, `timeout after 60 s in ${name}`), 'CASES 0/3']);
  }
});

test('run as a command, a plain git of a callback works in its own folder, not where the git variables of the caller point', (t) => {
  // A copy of the command inside the stand-in checkout reads the cases, contract and wiring of that checkout.
  const k = kit(t, { hooks: { guard: GUARD }, events: BASH, contract: { F01: {} } });
  fs.mkdirSync(k.at('tools/function-tests'), { recursive: true });
  fs.copyFileSync(CLI, k.at('tools/function-tests/function-tests.mjs'));
  const files = `files: (s) => {
      execFileSync('git', ['config', 'case.written', 'yes'], { cwd: s.repo });
      fs.writeFileSync(${json(k.at('seen'))}, execFileSync('git', ['config', '--local', '--get', 'case.written'], { cwd: s.repo, env: s.env, encoding: 'utf8' }));
    },`;
  write(k.root, 'tools/function-tests/cases/one.mjs', `import fs from 'node:fs';\nimport { execFileSync } from 'node:child_process';\nexport default { F01: ${ENTRY(files)} };\n`);
  const home = k.at('caller-home');
  fs.mkdirSync(home);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const env = { ...clean, HOME: home, USERPROFILE: home };
  assert.equal(spawnSync('git', ['init', '--quiet', k.at('caller-repo')], { env }).status, 0);
  const config = k.at('caller-repo/.git/config');
  const before = fs.readFileSync(config, 'utf8');
  const r = spawnSync(process.execPath, [k.at('tools/function-tests/function-tests.mjs'), '--function', 'F01'], { encoding: 'utf8', env: { ...env, GIT_DIR: k.at('caller-repo/.git') } });
  assert.equal(fs.readFileSync(config, 'utf8'), before, "the caller's repository changed");
  assert.equal(r.stdout, [...three('F01'), 'CASES 3/3', ''].join('\n'));
  assert.equal(fs.readFileSync(k.at('seen'), 'utf8'), 'yes\n');
});

test('a folder that stays adds its reason after the one the case already had', async (t) => {
  removeEscape(t);
  // A child left in the folder keeps it on Windows; elsewhere the folder goes and the first reason stands alone.
  const input = (id) => `input: (kind) => ({ id: '${id}', tool_input: { command: kind === 'due' ? 'boom' : 'ls' } }),`;
  const ids = ['F01', 'F02', 'F03'];
  const k = kit(t, {
    hooks: { guard: (at) => `const left = path.join(${json(at('left'))}, input.id);\nif (!fs.existsSync(left)) {\n  ${leave('left')}\n}\n${GUARD}` },
    events: BASH,
    cases: {
      one: {
        F01: ENTRY(`${input('F01')} proof: () => false,`),
        F02: ENTRY(`${input('F02')} proof: (r, s) => s.write('../../${ESCAPE}', 'x'),`),
        F03: modEntry('leaves'),
      },
    },
    contract: served({ F03: 'mod:leaves' }),
  });
  fs.mkdirSync(k.at('left'));
  standInMod(k.root, 'skills/leaves', { mod: { ...PASSES, exit: 3, leave: k.at('left/F03') } });
  standInHost(t, k);
  const left = () => ids.map((id) => k.at(`left/${id}`)).filter((file) => fs.existsSync(file)).map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
  try {
    const result = await runFunctions(ids, k.options);
    const got = result.lines.map((line) => line.replace(/; a process still holds the scratch folder \(\w+\): .*$/, '; HELD'));
    const held = WIN ? '; HELD' : '';
    const outside = `refused: write outside the scratch folder: ../../${ESCAPE}`;
    assert.deepEqual(got, [
      `FAIL F01 due: no proof (decision deny)${held}`, 'ok F01 quiet', 'ok F01 skipped',
      `FAIL F02 due: ${outside}${held}`, `FAIL F02 quiet: ${outside}`, `FAIL F02 skipped: ${outside}`,
      `FAIL F03 due: ended with 3${held}`, `FAIL F03 quiet: ended with 3${held}`, 'ok F03 skipped',
      'CASES 3/9',
    ]);
  } finally {
    for (const { pid, root } of left()) {
      if (alive(pid)) process.kill(pid);
      await eventually(() => !alive(pid));
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test('the mod of a case is skills/<name> of this checkout, written with either slash', async (t) => {
  const mods = { F01: (at) => at('elsewhere/skills/fine'), F02: () => 'skills/../elsewhere/skills/fine', F03: () => 'elsewhere/skills/fine', F04: () => 'skills\\fine' };
  const k = kit(t, {
    cases: { one: Object.fromEntries(Object.entries(mods).map(([id, mod]) => [id, (at) => json({ mod: mod(at), due: 'a', quiet: 'b' })])) },
    contract: served(Object.fromEntries(Object.keys(mods).map((id) => [id, 'mod:fine']))),
  });
  standInMod(k.root, 'skills/fine', {});
  standInMod(k.root, 'elsewhere/skills/fine', {});
  standInHost(t, k);
  const refused = (id) => failed(id, `refused: the mod of ${id} is skills/fine, not ${mods[id](k.at)}`);
  assert.deepEqual((await runFunctions(Object.keys(mods), k.options)).lines, [...refused('F01'), ...refused('F02'), ...refused('F03'), ...three('F04'), 'CASES 3/12']);
});

const CLOSED = 'Ran 2 tests across 1 file. [0.10s]\n';

test('a test name with any failed line fails, with the detail of that line', async (t) => {
  const k = kit(t, { cases: { one: { F01: modEntry('twice') } }, contract: served({ F01: 'mod:twice' }) });
  standInMod(k.root, 'skills/twice', { mod: { stdout: `(pass) a [1ms]\n(fail) a [2ms]\n  the second broke\n(pass) b [1ms]\n${CLOSED}`, exit: 1 } });
  standInHost(t, k);
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, ['FAIL F01 due: test "a" failed: the second broke', 'ok F01 quiet', 'ok F01 skipped', 'CASES 2/3']);
});

test('exit 1 of a mod host counts only with a failed test line or the closing line of a whole run', async (t) => {
  const answers = {
    F01: ['killed', { ...PASSES, exit: 1 }],
    F02: ['threw', { ...PASSES, stderr: 'Error: the host broke\n', exit: 1 }],
    F03: ['closed', { stdout: PASSES.stdout + CLOSED, exit: 1 }],
    F04: ['closed-one', { stdout: '(pass) a [1ms]\nRan 1 test across 1 file. [0.10s]\n', exit: 1 }],
    F05: ['failed-other', { stdout: `${PASSES.stdout}(fail) c [1ms]\n`, exit: 1 }],
  };
  const k = kit(t, {
    cases: { one: Object.fromEntries(Object.entries(answers).map(([id, [name]]) => [id, modEntry(name)])) },
    contract: served(Object.fromEntries(Object.entries(answers).map(([id, [name]]) => [id, `mod:${name}`]))),
  });
  for (const [name, mod] of Object.values(answers)) standInMod(k.root, `skills/${name}`, { mod });
  standInHost(t, k);
  assert.deepEqual((await runFunctions(Object.keys(answers), k.options)).lines, [
    'FAIL F01 due: ended with 1', 'FAIL F01 quiet: ended with 1', 'ok F01 skipped',
    'FAIL F02 due: Error: the host broke', 'FAIL F02 quiet: Error: the host broke', 'ok F02 skipped',
    ...three('F03'),
    'ok F04 due', 'FAIL F04 quiet: test "b" did not run', 'ok F04 skipped',
    ...three('F05'),
    'CASES 10/15',
  ]);
});

test('the skipped case of a mod fails when the host did not end by the limit', async (t) => {
  const k = kit(t, { cases: { one: { F01: modEntry('hangs') } }, contract: served({ F01: 'mod:hangs' }) });
  standInMod(k.root, 'skills/hangs', { copy: { ...REFUSES, hang: true } });
  standInHost(t, k);
  const result = await runFunctions(['F01'], { ...k.options, timeoutMs: 10_000 });
  // Only the skipped line is the point: the host of its copy never ends, so how fast it starts changes nothing.
  assert.equal(result.lines[2], 'FAIL F01 skipped: the mod with no module: timeout after 10 s');
});

// Script lines that add one line of a verdict to the scratch guard log, as a guard does.
const logged = (verdict) => `const logs = path.join(process.env.KAIZEN_GUARD_HOME, 'logs'); fs.mkdirSync(logs, { recursive: true }); fs.appendFileSync(path.join(logs, 'guards.jsonl'), '{"verdict":"${verdict}"}\\n');`;
const SCRIPT = 'tools/stand/run.mjs';
// The rule a stand-in command is told to leave out: read only under the test switch, as a command has to.
const SKIPPED = `(process.env.KAIZEN_GUARD_TEST === '1' ? process.env.KAIZEN_TEST_SKIP_RULE : undefined)`;
// The stand-in command: on the argument `boom` it records its finding, unless its rule is left out.
const RULE = `if (args.includes('boom') && ${SKIPPED} !== 'stand-rule') { ${logged('would-deny')} }`;
// The entry of a function that a stand-in command serves. What extra names again takes the place of the line above it.
const CALL = (extra = '', command = SCRIPT) => `{
    command: ${json(command)}, args: (kind) => [kind === 'due' ? 'boom' : 'ls'], skips: 'stand-rule', expect: { due: 'would-deny' },
    proof: (r) => r.guardLog.some((l) => l.verdict === 'would-deny'),
    ${extra}
  }`;
const called = (...ids) => served(Object.fromEntries(ids.map((id) => [id, 'tool:stand'])));

test('command cases: a command whose three cases pass prints one ok line per case, about any tool or check its function lists', async (t) => {
  const k = kit(t, {
    scripts: {
      [SCRIPT]: `if (!fs.existsSync(path.join(process.env.KAIZEN_ITEMS_ROOT, 'note.md'))) process.exit(3);\n${RULE}`,
      // Ends with 1 when it records a finding, and says so on both outputs and in the run log.
      'checks/verify.mjs': `if (args[0] === 'boom' && ${SKIPPED} !== 'stand-rule') { ${logged('would-deny')} fs.appendFileSync(path.join(logs, 'runs.jsonl'), '{"component":"verify"}\\n'); process.stdout.write('found'); process.stderr.write('refused'); process.exitCode = 1; }`,
    },
    cases: {
      one: {
        F01: CALL(`files: (s) => s.write('items/note.md', 'x'), env: (s) => ({ KAIZEN_ITEMS_ROOT: path.join(s.home, 'items') }),`),
        F02: CALL(`exit: { due: 1 }, proof: (r) => r.command.exit === 1 && r.command.stdout === 'found' && r.command.stderr === 'refused' && r.runLog.some((l) => l.component === 'verify'),`, 'checks/verify.mjs'),
      },
    },
    contract: { F01: { components: ['hook:guard', 'tool:stand'] }, F02: { components: ['tool:other', 'check:verify'] } },
  });
  assert.deepEqual(await runFunctions(['F01', 'F02'], k.options), { code: 0, passed: 6, total: 6, lines: [...three('F01'), ...three('F02'), 'CASES 6/6'] });
});

test('command cases: a due with no proof fails and names the function, and the decision is that of the guard log alone', async (t) => {
  const k = kit(t, {
    scripts: {
      [SCRIPT]: `process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } }));`,
      'tools/stand/asks.mjs': logged('would-ask'),
      'tools/stand/denies.mjs': `{ ${logged('ask')} } { ${logged('deny')} }`,
      'tools/stand/stops.mjs': `{ ${logged('would-deny')} } { ${logged('ask')} }`,
    },
    cases: {
      one: {
        F01: CALL(),
        F02: CALL(`expect: { due: 'would-ask' }, proof: (r) => r.command.stdout.includes('deny'),`),
        F03: CALL(`proof: () => false,`, 'tools/stand/asks.mjs'),
        F04: CALL(`proof: () => false,`, 'tools/stand/denies.mjs'),
        F05: CALL(`proof: () => false,`, 'tools/stand/stops.mjs'),
        // The decision is read before the proof, which takes its lines out of the log.
        F06: CALL(`proof: (r) => { r.guardLog.splice(0); return false; },`, 'tools/stand/asks.mjs'),
      },
    },
    contract: called('F01', 'F02', 'F03', 'F04', 'F05', 'F06'),
  });
  assert.deepEqual(await runFunctions(['F01', 'F02', 'F03', 'F04', 'F05', 'F06'], k.options), {
    code: 1,
    passed: 6,
    total: 18,
    lines: [
      'FAIL F01 due: no proof (decision allow)', 'ok F01 quiet', 'ok F01 skipped',
      'FAIL F02 due: decision allow, expected would-ask', 'FAIL F02 quiet: the proof is there (decision allow)', 'FAIL F02 skipped: the proof is there without stand-rule',
      'FAIL F03 due: no proof (decision would-ask)', 'FAIL F03 quiet: decision would-ask, expected allow', 'ok F03 skipped',
      'FAIL F04 due: no proof (decision deny)', 'FAIL F04 quiet: decision deny, expected allow', 'ok F04 skipped',
      'FAIL F05 due: no proof (decision ask)', 'FAIL F05 quiet: decision ask, expected allow', 'ok F05 skipped',
      'FAIL F06 due: no proof (decision would-ask)', 'FAIL F06 quiet: decision would-ask, expected allow', 'ok F06 skipped',
      'CASES 6/18',
    ],
  });
});

test('command cases: only the skipped case gets KAIZEN_TEST_SKIP_RULE, and a case may not set it or a guard mode', async (t) => {
  const k = kit(t, {
    scripts: { [SCRIPT]: (at) => `fs.appendFileSync(${json(at('seen'))}, (process.env.KAIZEN_TEST_SKIP_RULE ?? 'unset') + '\\n');\n${RULE}` },
    cases: {
      one: {
        F01: CALL(),
        F02: CALL(`env: () => ({ KAIZEN_TEST_SKIP_RULE: 'stand-rule' }),`),
        F03: CALL(`files: (s) => s.write(path.join(s.guardHome, 'guards.json'), '{}'),`),
        F04: (at) => CALL(`files: (s) => { fs.mkdirSync(path.join(s.guardHome, 'logs')); fs.symlinkSync(${json(at('outside'))}, path.join(s.guardHome, 'logs', 'guards.jsonl'), 'junction'); },`),
      },
    },
    contract: called('F01', 'F02', 'F03', 'F04'),
  });
  fs.mkdirSync(k.at('outside'));
  callerEnv(t, { KAIZEN_TEST_SKIP_RULE: 'of-the-caller' });
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F03', 'F04'], k.options)).lines, [
    ...three('F01'),
    ...failed('F02', 'refused: a case may not set KAIZEN_TEST_SKIP_RULE'),
    ...failed('F03', 'refused: sets a guard mode: guards.json of the scratch guard home is not the shipped one'),
    ...failed('F04', 'refused: the logs folder of the scratch guard home leads outside the scratch folder'),
    'CASES 3/12',
  ]);
  assert.deepEqual(lines(k.at('seen')), ['unset', 'unset', 'stand-rule']);
});

test('command cases: the skipped case fails when the proof stays, and a case whose folder a child keeps fails', async (t) => {
  const k = kit(t, {
    scripts: {
      [SCRIPT]: `if (args.includes('boom')) { ${logged('would-deny')} }`,
      // The child is left by the first case that runs, the due one.
      'tools/stand/leaves.mjs': (at) => `if (!fs.existsSync(${json(at('left'))})) {\n  ${leave(json(at('left')))}\n}\n${RULE}`,
    },
    cases: { one: { F01: CALL(), F02: CALL('', 'tools/stand/leaves.mjs') } },
    contract: called('F01', 'F02'),
  });
  const left = () => (fs.existsSync(k.at('left')) ? JSON.parse(fs.readFileSync(k.at('left'), 'utf8')) : undefined);
  try {
    const got = (await runFunctions(['F01', 'F02'], k.options)).lines;
    assert.deepEqual(got.slice(0, 3), ['ok F01 due', 'ok F01 quiet', 'FAIL F01 skipped: the proof is there without stand-rule']);
    // Elsewhere than on Windows the folder goes although a process runs in it.
    if (WIN) assert.match(got[3], /^FAIL F02 due: a process still holds the scratch folder \(\w+\): /);
    else assert.equal(got[3], 'ok F02 due');
    assert.deepEqual(got.slice(4), ['ok F02 quiet', 'ok F02 skipped', `CASES ${WIN ? 4 : 5}/6`]);
  } finally {
    const child = left();
    if (child) {
      if (alive(child.pid)) process.kill(child.pid);
      await eventually(() => !alive(child.pid));
      fs.rmSync(child.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test('command cases: a command that ends with another code than the case declares, or not by the limit, fails with its name', async (t) => {
  const k = kit(t, {
    scripts: {
      // Crashes when its rule is left out: the proof is absent then, and that must not pass.
      [SCRIPT]: `if (${SKIPPED}) throw new Error('broke without the rule');\n${RULE}`,
      'tools/stand/silent.mjs': RULE,
      'tools/stand/stops.mjs': `${RULE}\nif (args.includes('boom')) process.exit(2);`,
      'tools/stand/hangs.mjs': `${RULE}\nif (args.includes('boom') && !${SKIPPED}) setInterval(() => {}, 1000);`,
      // Ends with 1 whenever it has nothing to say.
      'tools/stand/says.mjs': `${RULE}\nif (!args.includes('boom') || ${SKIPPED}) process.exitCode = 1;`,
      // Node ends an uncaught error with 1, the code these two cases declare for some of theirs.
      'tools/stand/crashes.mjs': `${RULE}\nif (!args.includes('boom') || ${SKIPPED}) throw new TypeError('broke when quiet');`,
      'tools/stand/breaks.mjs': `${RULE}\nif (args.includes('boom') && !${SKIPPED}) throw new Error('broke after the proof');`,
      'tools/stand/notes.mjs': `${RULE}\nif (args.includes('boom') && !${SKIPPED}) { process.stderr.write('note: 3 files read\\n'); process.exitCode = 1; }`,
      // What a crashed child printed, before the script's own last line.
      'tools/stand/relays.mjs': `process.stderr.write('Error: the child broke\\n\\nNode.js v1.2.3\\nthe child failed, going on\\n');\n${RULE}`,
    },
    cases: {
      one: {
        F01: CALL(),
        F02: CALL('exit: { due: 1 },', 'tools/stand/silent.mjs'),
        F03: CALL('', 'tools/stand/stops.mjs'),
        F04: CALL('', 'tools/stand/hangs.mjs'),
        F05: CALL('exit: { quiet: 1 },', 'tools/stand/says.mjs'),
        F06: CALL('exit: { quiet: 1 },', 'tools/stand/crashes.mjs'),
        F07: CALL('exit: { due: 1 },', 'tools/stand/breaks.mjs'),
        F08: CALL('', 'tools/stand/notes.mjs'),
        F09: CALL('', 'tools/stand/relays.mjs'),
      },
    },
    contract: called('F01', 'F02', 'F03', 'F04', 'F05', 'F06', 'F07', 'F08', 'F09'),
  });
  // An option of the caller that hides the line Node prints after an uncaught error.
  callerEnv(t, { NODE_OPTIONS: '--no-extra-info-on-fatal-exception' });
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F03', 'F04', 'F05', 'F06', 'F07', 'F08', 'F09'], { ...k.options, timeoutMs: 20_000 })).lines, [
    'ok F01 due', 'ok F01 quiet', 'FAIL F01 skipped: run: Error: broke without the rule',
    'FAIL F02 due: silent: ended with 0, expected 1', 'ok F02 quiet', 'ok F02 skipped',
    'FAIL F03 due: stops: ended with 2, expected 0', 'ok F03 quiet', 'FAIL F03 skipped: stops: ended with 2, expected 0',
    'FAIL F04 due: hangs: timeout after 20 s', 'ok F04 quiet', 'ok F04 skipped',
    ...three('F05'),
    'ok F06 due', 'FAIL F06 quiet: crashes: TypeError: broke when quiet', 'FAIL F06 skipped: crashes: TypeError: broke when quiet',
    'FAIL F07 due: breaks: Error: broke after the proof', 'ok F07 quiet', 'ok F07 skipped',
    'FAIL F08 due: notes: ended with 1, expected 0: note: 3 files read', 'ok F08 quiet', 'ok F08 skipped',
    ...three('F09'),
    'CASES 18/27',
  ]);
});

test('command cases: a script that is not a .mjs file of tools/ or checks/, also by .. or through a link, is refused and not started', async (t) => {
  const starts = (at) => `fs.writeFileSync(${json(at('started'))}, 'x');`;
  const commands = (at) => ({
    F01: 'outside/run.mjs', F02: 'tools/../outside/run.mjs', F03: 'tools/stand/../stand/run.mjs', F04: 'tools/link/run.mjs',
    F05: at(SCRIPT), F06: 'tools\\stand\\run.mjs', F07: 'tools/stand/gone.mjs', F08: 'tools/stand/run.txt',
  });
  const ids = Object.keys(commands(String));
  const k = kit(t, {
    scripts: { [SCRIPT]: starts, 'outside/run.mjs': starts },
    cases: { one: Object.fromEntries(ids.map((id) => [id, (at) => CALL('', commands(at)[id])])) },
    contract: called(...ids),
  });
  write(k.root, 'tools/stand/run.txt', '');
  fs.symlinkSync(k.at('outside'), k.at('tools/link'), 'junction');
  assert.deepEqual((await runFunctions(ids, k.options)).lines, [
    ...ids.flatMap((id) => failed(id, `refused: the script ${commands(k.at)[id]} is not a .mjs file of tools/ or checks/`)),
    'CASES 0/24',
  ]);
  assert.equal(fs.existsSync(k.at('started')), false, 'a command started');
});

test('command cases: an argument that is an absolute path outside the scratch folder, or has a .. part, is refused and nothing is started', async (t) => {
  const outside = /points outside the scratch folder$/;
  const up = /has a \.\. part$/;
  // id -> [source of the argument, the reason of its refusal]
  const refused = (at) => ({
    F01: [json(at('outside')), outside], F02: [json(`--out=${at('outside')}`), outside], F03: [json('\\\\server\\share\\x'), outside],
    F04: [json('//server/share/x'), outside], F05: [json('/somewhere/else'), outside], F06: [json('C:\\somewhere'), outside],
    F07: [json('--set=key=/somewhere'), outside], F08: [`s.home + '/../../x'`, up], F09: [json('a/../b'), up], F10: [json('..'), up],
    F11: [json('--dir=..'), up], F12: ['5', /args did not give a list of strings$/],
    F13: [json('a\\..\\b'), up], F14: [json('Z:evil'), outside], F15: [json('--out=z:evil'), outside],
  });
  const ids = Object.keys(refused(String));
  const call = (value) => CALL(`args: (kind, s) => [kind === 'due' ? 'boom' : 'ls', ${value}],`);
  const k = kit(t, {
    scripts: { [SCRIPT]: (at) => `fs.appendFileSync(${json(at('started'))}, 'x\\n');\n${RULE}` },
    cases: {
      one: {
        ...Object.fromEntries(ids.map((id) => [id, (at) => call(refused(at)[id][0])])),
        // Paths inside the scratch folder, a range of git and plain text are passed on.
        F20: call(`s.home, '--in=' + s.temp + '/x', path.join(s.repo, 'f'), 'origin/main..HEAD', 'wait... what', 'docs/x.md'`),
      },
    },
    contract: called(...ids, 'F20'),
  });
  const result = await runFunctions([...ids, 'F20'], k.options);
  assert.deepEqual(result.lines.slice(ids.length * 3), [...three('F20'), `CASES 3/${(ids.length + 1) * 3}`]);
  for (const [i, id] of ids.entries()) {
    for (const [j, kind] of ['due', 'quiet', 'skipped'].entries()) {
      const line = result.lines[i * 3 + j];
      assert.ok(line.startsWith(`FAIL ${id} ${kind}: refused: `), line);
      assert.match(line, refused(k.at)[id][1]);
    }
  }
  assert.equal(lines(k.at('started')).length, 3, 'only the three cases whose arguments are allowed started');
});

test('command cases: a component the function does not list is refused, also behind a link, and so is an entry that is also a hook or mod case or names no rule', async (t) => {
  const starts = (at) => `fs.writeFileSync(${json(at('started'))}, 'x');`;
  const k = kit(t, {
    // The one that is allowed to run writes the path it was started by.
    scripts: { [SCRIPT]: starts, 'checks/verify.mjs': starts, 'tools/other/run.mjs': (at) => `fs.appendFileSync(${json(at('ran'))}, process.argv[1] + '\\n');\n${RULE}` },
    cases: {
      one: {
        F01: CALL(),
        F02: CALL(),
        F03: CALL('', 'checks/verify.mjs'),
        F04: CALL(`event: 'PreToolUse',`),
        F05: CALL(`removes: 'guard',`),
        F06: CALL(`mod: 'skills/fine',`),
        // A link inside a tool folder, a tool folder that is a link, and that one again for the function of the real tool.
        F07: CALL('', 'tools/stand/bin/run.mjs'),
        F08: CALL('', 'tools/alias/run.mjs'),
        F09: CALL('', 'tools/alias/run.mjs'),
        // No text to name the rule that the skipped case leaves out, and a mod that is no text.
        F10: CALL('skips: undefined,'),
        F11: CALL(`skips: '',`),
        F12: CALL(`skips: '  ',`),
        F13: CALL('skips: 5,'),
        F14: CALL('mod: true,'),
      },
    },
    contract: {
      F02: { components: ['tool:other', 'check:run'] }, F03: { components: ['tool:verify'] }, ...called('F04', 'F05', 'F06', 'F07'),
      F08: { components: ['tool:alias'] }, F09: { components: ['tool:other'] }, ...called('F10', 'F11', 'F12', 'F13', 'F14'),
    },
  });
  fs.symlinkSync(k.at('tools/other'), k.at('tools/stand/bin'), 'junction');
  fs.symlinkSync(k.at('tools/other'), k.at('tools/alias'), 'junction');
  const unnamed = 'refused: a command case needs skips, the name of the rule its skipped case leaves out';
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F03', 'F04', 'F05', 'F06', 'F07', 'F08', 'F09', 'F10', 'F11', 'F12', 'F13', 'F14'], k.options)).lines, [
    ...failed('F01', 'refused: the case is about tool:stand, but the contract gives F01 no tool and no check'),
    ...failed('F02', 'refused: the case is about tool:stand, but the contract gives F02 tool:other, check:run'),
    ...failed('F03', 'refused: the case is about check:verify, but the contract gives F03 tool:verify'),
    ...failed('F04', 'refused: a command case takes no event'),
    ...failed('F05', 'refused: a command case takes no removes'),
    ...failed('F06', 'refused: a command case takes no mod'),
    ...failed('F07', 'refused: the case is about tool:other, but the contract gives F07 tool:stand'),
    ...failed('F08', 'refused: the case is about tool:other, but the contract gives F08 tool:alias'),
    ...three('F09'),
    ...['F10', 'F11', 'F12', 'F13'].flatMap((id) => failed(id, unnamed)),
    ...failed('F14', 'refused: a command case takes no mod'),
    'CASES 3/42',
  ]);
  assert.equal(fs.existsSync(k.at('started')), false, 'a command started');
  const real = k.at('tools/other/run.mjs');
  assert.deepEqual(lines(k.at('ran')), [real, real, real]);
});

test('command cases: a set of both forms runs, and the folder that stands for the real home does not change', async (t) => {
  const k = kit(t, {
    hooks: { guard: `${WRITES}\n${GUARD}` },
    events: BASH,
    scripts: { [SCRIPT]: (at) => `${WRITES}\nfs.writeFileSync(${json(at('seen'))}, JSON.stringify({ folders, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }));\n${RULE}` },
    cases: { both: { F01: ENTRY(), F02: (at) => CALL(`files: (s) => fs.writeFileSync(${json(at('scratch'))}, JSON.stringify({ home: s.home, temp: s.temp, guardHome: s.guardHome, repo: s.repo })),`) } },
    contract: called('F02'),
  });
  const real = realHome(t, k);
  const before = snapshot(real);
  assert.deepEqual((await main(['--set', 'both'], k.options)).lines, [...three('F01'), ...three('F02'), 'CASES 6/6']);
  assert.deepEqual(snapshot(real), before);

  // Both files are those of the last case of the command.
  const seen = JSON.parse(fs.readFileSync(k.at('seen'), 'utf8'));
  const s = JSON.parse(fs.readFileSync(k.at('scratch'), 'utf8'));
  assert.equal(seen.folders.home, s.home);
  assert.equal(seen.HOME, s.home);
  assert.equal(seen.USERPROFILE, s.home);
  assert.equal(seen.folders.temp, s.temp);
  assert.equal(seen.folders.guardHome, s.guardHome);
  assert.equal(path.resolve(seen.folders.repo), s.repo);
  for (const dir of [seen.folders.config, seen.folders.appData, seen.folders.localAppData]) assert.ok(dir.startsWith(s.home + path.sep), dir);
});

test('a case adds keys of its own to s, and cannot write its folders again', async (t) => {
  const folders = ['root', 'home', 'temp', 'guardHome', 'repo'];
  const moved = Object.fromEntries(folders.map((key, i) => [`F0${i + 2}`, ENTRY(`files: (s) => { s.${key} = 'elsewhere'; },`)]));
  const k = kit(t, {
    hooks: { guard: GUARD },
    events: BASH,
    cases: {
      one: {
        F01: ENTRY(`files: (s) => { s.note = 'own'; }, proof: (r, s) => s.note === 'own' && r.hooks.some((h) => h.stdout.includes('deny')),`),
        ...moved,
        F07: ENTRY(`files: (s) => { delete s.repo; s.repo = 'elsewhere'; },`),
      },
    },
  });
  const ids = ['F01', ...Object.keys(moved), 'F07'];
  assert.deepEqual((await runFunctions(ids, k.options)).lines, [
    ...three('F01'),
    ...folders.flatMap((key, i) => failed(`F0${i + 2}`, `Cannot assign to read only property '${key}' of object '#<Object>'`)),
    ...failed('F07', "Cannot delete property 'repo' of #<Object>"),
    'CASES 3/21',
  ]);
});

// Script lines that add to the scratch guard log one line of a rule, with the fields that tell it from the others.
const ruleLine = (guard, rule, reason, verdict = 'would-deny') => `{ const logs = path.join(process.env.KAIZEN_GUARD_HOME, 'logs'); fs.mkdirSync(logs, { recursive: true }); fs.appendFileSync(path.join(logs, 'guards.jsonl'), ${json(`${json({ guard, rule, verdict, reason })}\n`)}); }`;
const BOOM = `input.tool_input.command === 'boom'`;
// The line of the rule a stand-in case names, and that of another rule of the same entry.
const own = (verdict) => ruleLine('close-check', 'stand-rule', 'stand-rule missing: a row', verdict);
const another = (verdict) => ruleLine('close-check', 'other-rule', 'other-rule missing: a file', verdict);
const REFUSAL = 'task-close-check: stand-rule missing: a row: run it';
// The rule lists of a stand-in checkout, beside its wiring.
const RULE_LISTS = 'hooks/lib/hook-rules.json';
const ruleLists = (k) => write(k.root, RULE_LISTS, json({ 'close-check': ['stand-rule', 'other-rule'], 'worker-report': [] }));
// The entry of a function that the stand-in hook of that name serves and that names the stand-in rule. What extra names again
// takes the place of the line above it.
const NAMES = (hook, proof, extra = '') => ENTRY(`tool: '${hook}', removes: '${hook}', expect: {}, rule: 'close-check/stand-rule', proof: ${proof}, ${extra}`);
// Each stand-in hook on the tool of its own name.
const oneEach = (...names) => ({ PreToolUse: names.map((name) => ({ matcher: name, run: [name] })) });
const WOULD_DENY = `(r) => r.guardLog.some((l) => l.verdict === 'would-deny')`;
// A stand-in that refuses on the due input: it logs each [rule, reason] and prints the lines given.
const refusing = (logged, printed) => `if (${BOOM}) { ${logged.map(([rule, reason]) => ruleLine('close-check', rule, reason, 'deny')).join(' ')} process.stderr.write(${json(printed.map((line) => `${line}\n`).join(''))}); process.exit(2); }`;
// What a refusing stand-in prints for a reason and a command.
const refusal = (reason, command) => `task-close-check: ${reason}: ${command}`;

test('one rule: a case whose proof is the line of its rule passes, in log mode and as a refusal, and is asked again without it', async (t) => {
  // Each call of proof adds what it was given to the file of its function.
  const asked = (file, found) => `(r) => { fs.appendFileSync(${json(file)}, JSON.stringify({ rules: r.guardLog.map((l) => l.rule), stderr: r.hooks.map((h) => h.stderr) }) + '\\n'); return ${found}; }`;
  const k = kit(t, {
    hooks: {
      logs: `if (${BOOM}) { ${own()} ${another()} }\nprocess.stderr.write('a note\\n');`,
      refuses: `if (${BOOM}) { ${own('deny')} process.stderr.write('${REFUSAL}\\na note\\n'); process.exit(2); }`,
      // Two tasks refused by the named rule.
      twice: refusing([['stand-rule', 'a row missing'], ['stand-rule', 'a note missing']], [refusal('a row missing', 'run it'), refusal('a note missing', 'run it')]),
      // The reason of the named rule begins with that of another one.
      longer: refusing([['stand-rule', 'a row missing: more'], ['other-rule', 'a row missing']], [refusal('a row missing: more', 'run a'), refusal('a row missing', 'run b')]),
    },
    events: oneEach('logs', 'refuses', 'twice', 'longer'),
    cases: {
      one: {
        F01: (at) => NAMES('logs', asked(at('F01'), `r.guardLog.some((l) => l.rule === 'stand-rule')`), `expect: { due: 'would-deny' },`),
        F02: (at) => NAMES('refuses', asked(at('F02'), `r.hooks.some((h) => h.stderr.includes('stand-rule missing'))`), `expect: { due: 'deny' },`),
        F03: NAMES('twice', `(r) => r.hooks.some((h) => h.stderr.includes('missing'))`),
        F04: NAMES('longer', `(r) => r.hooks.some((h) => h.stderr.includes('run a'))`),
      },
    },
    contract: served({ F01: 'hook:logs', F02: 'hook:refuses', F03: 'hook:twice', F04: 'hook:longer' }),
  });
  ruleLists(k);
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F03', 'F04'], k.options)).lines, [...three('F01'), ...three('F02'), ...three('F03'), ...three('F04'), 'CASES 12/12']);
  const given = (id) => lines(k.at(id)).map((line) => JSON.parse(line));
  const saw = (rules, ...stderr) => ({ rules, stderr });
  // The due input twice, then the quiet one and the skipped one, which starts no hook.
  assert.deepEqual(given('F01'), [saw(['stand-rule', 'other-rule'], 'a note\n'), saw(['other-rule'], 'a note\n'), saw([], 'a note\n'), saw([])]);
  assert.deepEqual(given('F02'), [saw(['stand-rule'], `${REFUSAL}\na note\n`), saw([], 'a note\n'), saw([], ''), saw([])]);
});

test('one rule: a case whose proof stays without its own rule fails, also when proof changes what it was given', async (t) => {
  const other = 'task-close-check: other-rule missing: a file: run it';
  // id -> [reason of the named rule, that of another one, what is printed]: the line with `run b` may be of the other rule.
  const named = 'a report missing';
  const unsure = {
    F08: ['', named, [refusal(named, 'run b')]],
    F09: [named, `${named} attachment`, [refusal(named, 'run a'), refusal(`${named} attachment`, 'run b')]],
    F10: [named, `${named}: more`, [refusal(named, 'run a'), refusal(`${named}: more`, 'run b')]],
    F11: [named, named, [refusal(named, 'run a'), refusal(named, 'run b')]],
    F12: [named, 'a log missing', [refusal('a log missing', `run b "${named}: again"`)]],
    // A line that does not say which hook printed it.
    F13: [named, 'a log missing', [`${named}: run b`]],
    // A refusal that left no line in the log.
    F14: [named, 'a log missing', [refusal(named, 'run a'), refusal(`${named} attachment`, 'run b')]],
  };
  const k = kit(t, {
    hooks: {
      ...Object.fromEntries(Object.entries(unsure).map(([id, [mine, theirs, printed]]) => [`unsure${id}`, refusing([['stand-rule', mine], ['other-rule', theirs]], printed)])),
      both: `if (${BOOM}) { ${own()} ${another()} }`,
      own: `if (${BOOM}) { ${own()} }`,
      // Another hook with a rule of the same name.
      other: `if (${BOOM}) { ${ruleLine('other-guard', 'stand-rule', 'said by another hook')} }`,
      refusals: `if (${BOOM}) { ${own('deny')} ${another('deny')} process.stderr.write('${REFUSAL}\\n${other}\\n'); process.exit(2); }`,
    },
    events: { PreToolUse: [...oneEach('both', 'refusals', 'own', ...Object.keys(unsure).map((id) => `unsure${id}`)).PreToolUse, { matcher: 'pair', run: ['own', 'other'] }] },
    cases: {
      one: {
        F01: NAMES('both', WOULD_DENY),
        F02: NAMES('own', WOULD_DENY, `tool: 'pair',`),
        F03: NAMES('both', `(r) => { const found = r.guardLog.some((l) => l.verdict === 'would-deny'); r.guardLog.forEach((l) => { l.verdict = 'read'; }); r.guardLog.splice(0); return found; }`),
        F04: NAMES('refusals', `(r) => { const found = r.hooks.some((h) => h.stderr.includes('task-close-check:')); r.hooks.forEach((h) => { h.stderr = ''; }); return found; }`),
        // Its second look never answers.
        F05: NAMES('both', `(r, s) => { if (s.asked) return new Promise(() => {}); s.asked = true; return r.guardLog.length > 0; }`),
        // Both declare another decision than the one they get.
        F06: NAMES('both', WOULD_DENY, `expect: { due: 'deny' },`),
        F07: NAMES('own', WOULD_DENY, `expect: { due: 'deny' },`),
        ...Object.fromEntries(Object.keys(unsure).map((id) => [id, NAMES(`unsure${id}`, `(r) => r.hooks.some((h) => h.stderr.includes('run b'))`)])),
      },
    },
    contract: served({ F01: 'hook:both', F02: 'hook:own', F03: 'hook:both', F04: 'hook:refusals', F05: 'hook:both', F06: 'hook:both', F07: 'hook:own', ...Object.fromEntries(Object.keys(unsure).map((id) => [id, `hook:unsure${id}`])) }),
  });
  ruleLists(k);
  const stays = (id) => `FAIL ${id} due: the proof stays without close-check/stand-rule`;
  const wrong = 'decision would-deny, expected deny';
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F03', 'F04', 'F06', 'F07', ...Object.keys(unsure)], k.options)).lines, [
    stays('F01'), 'ok F01 quiet', 'ok F01 skipped',
    stays('F02'), 'ok F02 quiet', 'FAIL F02 skipped: the proof is there without own',
    stays('F03'), 'ok F03 quiet', 'ok F03 skipped',
    stays('F04'), 'ok F04 quiet', 'ok F04 skipped',
    `FAIL F06 due: ${wrong}; the proof stays without close-check/stand-rule`, 'ok F06 quiet', 'ok F06 skipped',
    `FAIL F07 due: ${wrong}`, 'ok F07 quiet', 'ok F07 skipped',
    ...Object.keys(unsure).flatMap((id) => [stays(id), `ok ${id} quiet`, `ok ${id} skipped`]),
    'CASES 25/39',
  ]);
  assert.deepEqual((await runFunctions(['F05'], { ...k.options, timeoutMs: 10_000 })).lines, [
    'FAIL F05 due: timeout after 10 s in proof', 'ok F05 quiet', 'ok F05 skipped', 'CASES 2/3',
  ]);
});

test('one rule: a rule in no list, or on a command or mod case, is refused before anything starts, and a rule that left no line fails', async (t) => {
  const starts = (at) => `fs.appendFileSync(${json(at('started'))}, 'x\\n');`;
  const unknown = { F01: 'close-check/absent', F02: 'absent/stand-rule', F03: 'constructor/name', F04: 'close-check/constructor', F05: 'stand-rule' };
  const k = kit(t, {
    hooks: {
      guard: starts,
      // Lines of another rule of the entry, and of a rule of that name of another entry.
      silent: `if (${BOOM}) { ${another()} ${ruleLine('worker-report', 'stand-rule', 'of another entry')} }`,
    },
    scripts: { [SCRIPT]: starts },
    events: { PreToolUse: [...BASH.PreToolUse, ...oneEach('silent').PreToolUse] },
    cases: {
      one: {
        ...Object.fromEntries(Object.entries(unknown).map(([id, rule]) => [id, ENTRY(`rule: '${rule}',`)])),
        F06: CALL(`rule: 'close-check/stand-rule',`),
        F07: json({ mod: 'skills/fine', due: 'a', quiet: 'b', rule: 'close-check/stand-rule' }),
        F08: NAMES('silent', WOULD_DENY),
      },
    },
    contract: { ...called('F06'), ...served({ F07: 'mod:fine', F08: 'hook:silent' }) },
  });
  ruleLists(k);
  standInMod(k.root, 'skills/fine', {});
  standInHost(t, k);
  const noList = (id) => failed(id, `refused: no list of ${k.at(RULE_LISTS)} holds the rule ${unknown[id]}`);
  assert.deepEqual((await runFunctions([...Object.keys(unknown), 'F06', 'F07'], k.options)).lines, [
    ...Object.keys(unknown).flatMap(noList),
    ...failed('F06', 'refused: a command case takes no rule'),
    ...failed('F07', 'refused: a mod case takes no rule'),
    'CASES 0/21',
  ]);
  assert.equal(fs.existsSync(k.at('started')), false, 'something started');
  assert.deepEqual((await runFunctions(['F08'], k.options)).lines, [
    'FAIL F08 due: close-check/stand-rule left no line', 'ok F08 quiet', 'ok F08 skipped', 'CASES 2/3',
  ]);
  // A file of lists that is missing or is not JSON holds no rule, and its cause is said.
  const unread = (cause) => [...failed('F01', `refused: no list holds the rule close-check/absent: cannot read ${k.at(RULE_LISTS)}: ${cause}`), 'CASES 0/3'];
  fs.rmSync(k.at(RULE_LISTS));
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, unread('ENOENT'));
  write(k.root, RULE_LISTS, '{');
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, unread('not JSON'));
});

test('one rule: a KAIZEN_ROOT inside the scratch folder reaches the hook, one that leads out is refused, and with none the hook sees none', async (t) => {
  const root = (value) => `env: (s) => ({ KAIZEN_ROOT: ${value} }),`;
  const refused = (at) => ({
    F03: root(`s.home + '/../../elsewhere'`),
    F04: root(`'../../elsewhere'`),
    F05: `files: (s) => fs.symlinkSync(${json(at('outside'))}, path.join(s.home, 'link'), 'junction'), ${root(`path.join(s.home, 'link', 'sub')`)}`,
    F06: root(json(at('outside'))),
    // With its `..` taken out of the text first, the path goes through the second link; link by link it stays inside.
    F07: `files: (s) => { fs.symlinkSync(s.repo, path.join(s.home, 'alias'), 'junction'); fs.symlinkSync(${json(at('outside'))}, path.join(s.home, 'outside'), 'junction'); }, ${root(`s.home + '/alias/../outside'`)}`,
  });
  const ids = Object.keys(refused(String));
  const k = kit(t, {
    // On the due input the hook says what it was given.
    hooks: { guard: (at) => `fs.appendFileSync(${json(at('started'))}, 'x\\n');\nif (${BOOM}) process.stdout.write(process.env.KAIZEN_ROOT ?? 'none');` },
    events: BASH,
    cases: {
      one: {
        F01: ENTRY(`${root(`path.join(s.home, 'kaizen')`)} expect: {}, proof: (r, s) => r.hooks[0]?.stdout === path.join(s.home, 'kaizen'),`),
        F02: ENTRY(`expect: {}, proof: (r) => r.hooks[0]?.stdout === 'none',`),
        ...Object.fromEntries(ids.map((id) => [id, (at) => ENTRY(refused(at)[id])])),
        // Its value is another, outside, from the second time it is read.
        F08: (at) => ENTRY(`env: (s) => { let reads = 0; return { get KAIZEN_ROOT() { return reads++ ? ${json(at('outside'))} : path.join(s.home, 'kaizen'); } }; }, expect: {}, proof: (r, s) => r.hooks[0]?.stdout === path.join(s.home, 'kaizen'),`),
      },
    },
  });
  fs.mkdirSync(k.at('outside'));
  callerEnv(t, { KAIZEN_ROOT: k.at('caller') });
  assert.deepEqual((await runFunctions(ids, k.options)).lines, [
    ...ids.flatMap((id) => failed(id, 'refused: KAIZEN_ROOT points outside the scratch folder')),
    'CASES 0/15',
  ]);
  assert.equal(fs.existsSync(k.at('started')), false, 'a hook started');
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F08'], k.options)).lines, [...three('F01'), ...three('F02'), ...three('F08'), 'CASES 9/9']);
});

test('one rule: a case with no rule is asked once a case, and the folder that stands for the real home does not change with a case that sets KAIZEN_ROOT and names a rule', async (t) => {
  const counted = (file, found) => `(r) => { fs.appendFileSync(${json(file)}, 'x\\n'); return ${found}; }`;
  const k = kit(t, {
    hooks: {
      guard: GUARD,
      logs: `${WRITES}
const root = process.env.KAIZEN_ROOT;
fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'written-by-the-hook'), 'x');
if (${BOOM}) { ${own()} }`,
    },
    events: { PreToolUse: [...BASH.PreToolUse, ...oneEach('logs').PreToolUse] },
    cases: {
      one: {
        F01: (at) => ENTRY(`proof: ${counted(at('F01'), `r.hooks.some((h) => h.stdout.includes('deny'))`)},`),
        F02: (at) => NAMES('logs', counted(at('F02'), `r.guardLog.some((l) => l.rule === 'stand-rule')`), `expect: { due: 'would-deny' }, env: (s) => ({ KAIZEN_ROOT: path.join(s.home, 'kaizen') }),`),
      },
    },
    contract: served({ F02: 'hook:logs' }),
  });
  ruleLists(k);
  const real = realHome(t, k);
  callerEnv(t, { KAIZEN_ROOT: path.join(real, '.claude', 'kaizen') });
  const before = snapshot(real);
  assert.deepEqual((await runFunctions(['F01', 'F02'], k.options)).lines, [...three('F01'), ...three('F02'), 'CASES 6/6']);
  assert.deepEqual(snapshot(real), before);
  assert.equal(lines(k.at('F01')).length, 3);
  assert.equal(lines(k.at('F02')).length, 4, 'the due case of a named rule is asked twice');
});

const REPO = fileURLToPath(new URL('../../', import.meta.url));

test('rare: a case sets the free memory and the early stop time of the memory queue, and its hooks get them', async (t) => {
  const k = kit(t, {
    hooks: { guard: `if (${BOOM}) process.stdout.write(process.env.KAIZEN_MEMCHECK_FAKE_FREE_GB + ' ' + process.env.KAIZEN_MEMCHECK_EARLY_STOP_MS);` },
    events: BASH,
    cases: { one: { F01: ENTRY(`env: () => ({ KAIZEN_MEMCHECK_FAKE_FREE_GB: '1.5', KAIZEN_MEMCHECK_EARLY_STOP_MS: 0 }), expect: {}, proof: (r) => r.hooks[0]?.stdout === '1.5 0',`) } },
  });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
});

test('rare: a value of the free memory or the early stop time that is no plain number is refused before any hook starts, and named', async (t) => {
  const FREE = 'KAIZEN_MEMCHECK_FAKE_FREE_GB';
  const STOP = 'KAIZEN_MEMCHECK_EARLY_STOP_MS';
  // `error` is a word the queue itself takes. It reads whole milliseconds, and would silently wait its own 120 s for the others.
  const refused = {
    F01: [FREE, 'error'], F02: [FREE, '-1'], F03: [FREE, 'C:/free.txt'], F04: [FREE, ''],
    F05: [STOP, '1.5'], F06: [STOP, '1e3'], F07: [STOP, '0\n'],
  };
  const ids = Object.keys(refused);
  const k = kit(t, {
    hooks: { guard: (at) => `fs.writeFileSync(${json(at('started'))}, 'x');` },
    events: BASH,
    cases: { one: Object.fromEntries(ids.map((id) => [id, ENTRY(`env: () => (${json({ [refused[id][0]]: refused[id][1] })}),`)])) },
  });
  assert.deepEqual((await runFunctions(ids, k.options)).lines, [
    ...ids.flatMap((id) => failed(id, `refused: ${refused[id][0]} is not a plain number`)),
    `CASES 0/${ids.length * 3}`,
  ]);
  assert.equal(fs.existsSync(k.at('started')), false, 'a hook started');
});

test('rare: a hook gets the text of a variable that was checked, also of an object whose text changes', async (t) => {
  const k = kit(t, {
    hooks: { guard: `if (${BOOM}) process.stdout.write(process.env.KAIZEN_MEMCHECK_FAKE_FREE_GB);` },
    events: BASH,
    cases: { one: { F01: ENTRY(`env: () => { let asked = 0; return { KAIZEN_MEMCHECK_FAKE_FREE_GB: { toString: () => (asked++ ? 'error' : '1') } }; }, expect: {}, proof: (r) => r.hooks[0]?.stdout === '1',`) } },
  });
  assert.deepEqual((await runFunctions(['F01'], k.options)).lines, [...three('F01'), 'CASES 3/3']);
});

test('rare: a case may declare a list of decisions, and a decision outside the list fails with all of them named', async (t) => {
  const listed = (hook, decisions) => ENTRY(`tool: '${hook}', removes: '${hook}', expect: { due: ${json(decisions)} }, proof: (r) => r.guardLog.length > 0 || r.hooks.some((h) => h.stdout.includes('deny')),`);
  const k = kit(t, {
    hooks: { logs: `if (${BOOM}) { ${own()} }`, denies: GUARD },
    events: oneEach('logs', 'denies'),
    cases: { one: { F01: listed('logs', ['would-deny', 'deny']), F02: listed('denies', ['would-deny', 'deny']), F03: listed('denies', ['ask', 'would-ask']) } },
    contract: served({ F01: 'hook:logs', F02: 'hook:denies', F03: 'hook:denies' }),
  });
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F03'], k.options)).lines, [
    ...three('F01'), ...three('F02'),
    'FAIL F03 due: decision deny, expected ask or would-ask', 'ok F03 quiet', 'ok F03 skipped',
    'CASES 8/9',
  ]);
});

test('rare: the shipped set passes its cases on the shipped hooks, and the folder that stands for the real home does not change', async (t) => {
  const real = realHome(t, kit(t));
  const before = snapshot(real);
  assert.deepEqual((await main(['--set', 'rare'])).lines, [...['F04', 'F07', 'F56', 'F61', 'F62', 'F64'].flatMap(three), 'CASES 18/18']);
  assert.deepEqual(snapshot(real), before);
});

// A copy of the shipped hooks and of the tools they load, for a test that changes one of them.
function checkoutCopy(t) {
  const k = kit(t);
  for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(REPO, folder), k.at(folder), { recursive: true });
  return k;
}

test('rare: env is handed the kind of the case as input is, and a case whose env takes one argument runs as before', async (t) => {
  const noted = (file) => `env: (s, kind) => { fs.appendFileSync(${json(file)}, kind + '\\n'); return {}; },`;
  const k = kit(t, {
    hooks: { guard: GUARD },
    scripts: { [SCRIPT]: RULE },
    events: BASH,
    cases: {
      one: {
        F01: (at) => ENTRY(noted(at('hook-kinds'))),
        F02: (at) => CALL(noted(at('command-kinds'))),
        F03: ENTRY(`env: (s) => ({ KAIZEN_ITEMS_ROOT: s.repo }),`),
      },
    },
    contract: called('F02'),
  });
  assert.deepEqual((await runFunctions(['F01', 'F02', 'F03'], k.options)).lines, [...three('F01'), ...three('F02'), ...three('F03'), 'CASES 9/9']);
  // The skipped case runs the due input, and so its variables.
  assert.deepEqual(lines(k.at('hook-kinds')), ['due', 'quiet', 'due']);
  assert.deepEqual(lines(k.at('command-kinds')), ['due', 'quiet', 'due']);
});

test('rare: F56 with no wait order asked fails', async (t) => {
  const k = checkoutCopy(t);
  const hook = k.at('hooks/memcheck-hook/memcheck-hook.mjs');
  const source = fs.readFileSync(hook, 'utf8');
  const order = 'run the \\`coordinador\\` skill now, without asking the owner';
  assert.ok(source.includes(order), 'the hook no longer words the order so');
  fs.writeFileSync(hook, source.replace(order, 'tell the owner'));
  assert.deepEqual((await runFunctions(['F56'], { hooksRoot: k.at('hooks') })).lines, ['FAIL F56 due: no proof (decision deny)', 'ok F56 quiet', 'ok F56 skipped', 'CASES 2/3']);
});

test('rare: F56 with the wait order outside the reason of the refusal fails', async (t) => {
  const k = checkoutCopy(t);
  const hook = k.at('hooks/memcheck-hook/memcheck-hook.mjs');
  const source = fs.readFileSync(hook, 'utf8');
  const reason = "permissionDecision: 'deny', permissionDecisionReason } }";
  assert.ok(source.includes(reason), 'the hook no longer writes its refusal so');
  fs.writeFileSync(hook, source.replace(reason, "permissionDecision: 'deny' }, message: permissionDecisionReason }"));
  assert.deepEqual((await runFunctions(['F56'], { hooksRoot: k.at('hooks') })).lines, ['FAIL F56 due: no proof (decision deny)', 'ok F56 quiet', 'ok F56 skipped', 'CASES 2/3']);
});

test('rare: the cases of the handoff and of the archive pass unchanged once their rules are in enforce mode', async (t) => {
  // Those two rules switched.
  const k = checkoutCopy(t);
  const guards = k.at('hooks/guards.default.json');
  const config = JSON.parse(fs.readFileSync(guards, 'utf8'));
  for (const rule of ['handoff', 'archive']) config.guards['session-check'].rules[rule] = 'enforce';
  fs.writeFileSync(guards, json(config));
  const both = [...three('F61'), ...three('F62'), 'CASES 6/6'];
  assert.deepEqual((await runFunctions(['F61', 'F62'], { hooksRoot: k.at('hooks') })).lines, both);
  // The same cases asking for a refusal only: the rules of the copy do refuse, so the run above was not one in log mode.
  const shipped = json(new URL('./cases/rare.mjs', import.meta.url).href);
  write(k.root, 'refuses/only.mjs', `import rare from ${shipped};\nexport default Object.fromEntries(['F61', 'F62'].map((id) => [id, { ...rare[id], expect: { due: 'deny' } }]));\n`);
  assert.deepEqual((await runFunctions(['F61', 'F62'], { hooksRoot: k.at('hooks'), casesDir: k.at('refuses') })).lines, both);
});
