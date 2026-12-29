// Runs the runner of the function cases on stand-in hooks, wiring, contract and case files, each set in a folder of its own.
// No Kaizen hook runs here, and nothing outside those folders is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main, runFunctions } from './function-tests.mjs';

const CLI = fileURLToPath(new URL('./function-tests.mjs', import.meta.url));
const WIN = process.platform === 'win32';
const WIDE_MS = 60_000;

const write = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const json = (value) => JSON.stringify(value);
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

// A folder that stands for a Kaizen checkout. hooks: name -> script body, run after the hook input is read into `input`.
// events: event -> [{ matcher?, run: [hook name] }]. cases: set name -> { id: entry source }. contract: id -> { state, wave }.
function kit(t, { hooks = {}, events = {}, cases = {}, contract = {} } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'function-tests-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const at = (rel) => path.join(root, rel);
  const source = (body) => (typeof body === 'function' ? body(at) : body);
  for (const [name, body] of Object.entries(hooks)) {
    write(root, `hooks/${name}/${name}.mjs`, `import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nimport { execFileSync, spawn } from 'node:child_process';\nconst input = JSON.parse(fs.readFileSync(0, 'utf8'));\n${source(body)}\n`);
  }
  const command = (name) => ({ type: 'command', command: `node "<KAIZEN_HOME>/hooks/${name}/${name}.mjs"`, timeout: 15 });
  const wiring = Object.fromEntries(Object.entries(events).map(([event, groups]) => [event, groups.map(({ matcher, run }) => ({ matcher, hooks: run.map(command) }))]));
  const functions = {};
  for (const [set, entries] of Object.entries(cases)) {
    const body = Object.entries(entries).map(([id, entry]) => `  ${id}: ${source(entry)},`).join('\n');
    write(root, `cases/${set}.mjs`, `import fs from 'node:fs';\nimport path from 'node:path';\nexport default {\n${body}\n};\n`);
    for (const id of Object.keys(entries)) functions[id] = { state: 'acts', wave: 1 };
  }
  write(root, 'hooks/settings.snippet.json', json({ hooks: wiring }));
  write(root, 'hooks/guards.default.json', json({ guards: { guard: { mode: 'enforce' } }, allow: [] }));
  write(root, 'checks/functions.json', json({ functions: { ...functions, ...contract }, support: {} }));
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
const three = (id) => [`ok ${id} due`, `ok ${id} quiet`, `ok ${id} skipped`];

test('a function whose three cases pass prints one ok line per case and CASES 3/3', async (t) => {
  const k = kit(t, { hooks: { guard: GUARD }, events: BASH, cases: { one: { F01: ENTRY() } } });
  assert.deepEqual(await runFunctions(['F01'], k.options), { code: 0, passed: 3, total: 3, lines: [...three('F01'), 'CASES 3/3'] });
});

test('a function that waits is printed as waits and is not counted', async (t) => {
  const k = kit(t, { hooks: { guard: GUARD }, events: BASH, cases: { one: { F01: ENTRY() } }, contract: { F02: { state: 'waits', wave: 1 } } });
  assert.deepEqual(await runFunctions(['F01', 'F02'], k.options), { code: 0, passed: 3, total: 3, lines: [...three('F01'), 'waits F02', 'CASES 3/3'] });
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

test('a hook sees no KAIZEN, CLAUDE or GIT variable of the caller, only those the runner sets', async (t) => {
  const k = kit(t, {
    hooks: { guard: `process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(KAIZEN_|CLAUDE|GIT_)/i.test(name)))));` },
    events: BASH,
    cases: { one: { F01: (at) => ENTRY(`proof: (r) => { if (r.hooks[0]) fs.writeFileSync(${json(at('env'))}, r.hooks[0].stdout); return false; },`) } },
  });
  callerEnv(t, {
    KAIZEN_ITEMS_ROOT: k.at('items'), KAIZEN_ROLE: 'worker', kaizen_pane: 'p', KAIZEN_GUARD_FORCE_FAIL: 'guard',
    CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'caller', CLAUDE_PLUGIN_DATA: k.at('data'), GIT_DIR: k.at('no-repo'),
  });
  await runFunctions(['F01'], k.options);
  const seen = JSON.parse(fs.readFileSync(k.at('env'), 'utf8'));
  assert.deepEqual(Object.keys(seen).sort(), ['CLAUDE_CONFIG_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'KAIZEN_GUARD_HOME', 'KAIZEN_GUARD_TEST', 'KAIZEN_MEMCHECK_FAKE_FREE_GB']);
  assert.equal(seen.KAIZEN_GUARD_TEST, '1');
  assert.equal(seen.KAIZEN_MEMCHECK_FAKE_FREE_GB, '32');
});

// Every folder and file under dir, with the bytes of each file.
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((rel) => {
  const file = path.join(dir, rel);
  return fs.statSync(file).isDirectory() ? `${rel}/` : `${rel} ${fs.readFileSync(file).toString('base64')}`;
});

test('a hook runs in scratch folders and a scratch repository, and the folder that stands for the real home does not change', async (t) => {
  const k = kit(t, {
    hooks: {
      guard: `const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const folders = { home: os.homedir(), temp: os.tmpdir(), config: process.env.CLAUDE_CONFIG_DIR, guardHome: process.env.KAIZEN_GUARD_HOME, appData: process.env.APPDATA, localAppData: process.env.LOCALAPPDATA, repo: process.cwd() };
for (const dir of Object.values(folders)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'written-by-the-hook'), 'x'); }
const { HOME, USERPROFILE, TEMP, TMP } = process.env;
process.stdout.write(JSON.stringify({ folders, HOME, USERPROFILE, TEMP, TMP, config: git('config', '--list', '--show-origin'), remote: git('remote'), top: git('rev-parse', '--show-toplevel').trim(), guards: fs.readFileSync(path.join(folders.guardHome, 'guards.json'), 'utf8') }));`,
    },
    events: BASH,
    cases: { one: { F01: (at) => ENTRY(`proof: (r, s) => { if (r.hooks[0]) fs.writeFileSync(${json(at('report'))}, JSON.stringify({ hook: JSON.parse(r.hooks[0].stdout), s: { home: s.home, temp: s.temp, guardHome: s.guardHome, repo: s.repo } })); return false; },`) } },
  });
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

test('a case that sets a variable outside the list, a path outside its scratch folder or a guard mode is refused before any hook starts', async (t) => {
  const link = (at) => `files: (s) => fs.symlinkSync(${json(at('outside'))}, path.join(s.home, 'link'), 'junction'),`;
  const inHome = (name, value) => `env: (s) => ({ ${name}: ${value} }),`;
  const drive = WIN ? `${os.tmpdir().toUpperCase().startsWith('Q') ? 'R' : 'Q'}:\\items` : '/somewhere/else';
  const mode = json(json({ guards: { guard: { mode: 'log' } }, allow: [] }));
  const refused = {
    F01: [() => `env: () => ({ KAIZEN_ROLE: 'worker' }),`, /a case may not set KAIZEN_ROLE/],
    F02: [() => inHome('KAIZEN_ITEMS_ROOT', `s.home + '/../../elsewhere'`), /KAIZEN_ITEMS_ROOT/],
    F03: [() => inHome('KAIZEN_ITEMS_ROOT', json(drive)), /KAIZEN_ITEMS_ROOT/],
    F04: [() => inHome('KAIZEN_ITEMS_ROOT', json('\\\\server\\share\\items')), /KAIZEN_ITEMS_ROOT/],
    F05: [(at) => `${link(at)}\n    ${inHome('KAIZEN_RAMQUEUE_USER_HOME', `path.join(s.home, 'link', 'sub')`)}`, /KAIZEN_RAMQUEUE_USER_HOME/],
    F06: [() => `files: (s) => s.write('../../escape.txt', 'x'),`, /write outside the scratch folder/],
    F07: [(at) => `files: (s) => { fs.symlinkSync(${json(at('outside'))}, path.join(s.home, 'link'), 'junction'); s.write('link/escape.txt', 'x'); },`, /write outside the scratch folder/],
    F08: [() => `files: (s) => s.write(path.join(s.guardHome, 'guards.json'), ${mode}),`, /guard mode/],
    F09: [() => `files: (s) => fs.writeFileSync(path.join(s.guardHome, 'guards.json'), ${mode}),`, /guard mode/],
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

test('a case may set the listed variables, with paths inside its scratch folder', async (t) => {
  const k = kit(t, {
    hooks: { guard: `${GUARD}\nif (process.env.KAIZEN_WATCHDOG_STALL !== '1' || !fs.existsSync(path.join(process.env.KAIZEN_ITEMS_ROOT, '001 - x', 'STATUS.md'))) process.exit(1);` },
    events: BASH,
    cases: { one: { F01: ENTRY(`files: (s) => s.write('items/001 - x/STATUS.md', 'x'),\n    env: (s) => ({ KAIZEN_ITEMS_ROOT: path.join(s.home, 'items'), KAIZEN_WATCHDOG_STALL: '1', KAIZEN_RAMQUEUE_OWNER_PID: 'none' }),`) } },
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

// A mod with two passing tests and a failing one, run by the real host of mod tests (`claude plugin test`).
test('a mod function passes by the named tests of its host, and its skipped case by a copy that names no module', async (t) => {
  const entry = (mod, due, quiet) => json({ mod, due, quiet });
  const k = kit(t, {
    cases: {
      one: {
        F01: entry('skills/stand-mod', 'speaks when due', 'stays quiet'),
        F02: entry('skills/stand-mod', 'no such test', 'is broken'),
      },
    },
  });
  write(k.root, 'skills/stand-mod/.claude-plugin/plugin.json', json({ name: 'stand-mod', version: '1.0.0', description: 'stand-in' }));
  const modules = write(k.root, 'skills/stand-mod/hooks/hooks.json', json({ modules: ['./register.ts'] }));
  write(k.root, 'skills/stand-mod/hooks/register.ts', `import type { On } from 'claude-code'\nexport default function register(_on: On) {}\n`);
  write(k.root, 'skills/stand-mod/hooks/register.test.ts', `import { expect, test } from 'claude-code/testing'
test('speaks when due', async () => { expect(1).toBe(1) })
test('stays quiet', async () => { expect(1).toBe(1) })
test('is broken', async () => { expect(1).toBe(2) })
`);
  const result = await runFunctions(['F01', 'F02'], k.options);
  assert.deepEqual(result.lines, [
    ...three('F01'),
    'FAIL F02 due: test "no such test" did not run', 'FAIL F02 quiet: test "is broken" failed', 'ok F02 skipped',
    'CASES 4/6',
  ]);
  assert.equal(result.code, 1);
  assert.equal(fs.readFileSync(modules, 'utf8'), json({ modules: ['./register.ts'] }));
});
