// Every test makes its own guard home, user home and temp folder: nothing here reaches a real guard home.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readiness } from '../../hooks/lib/guard-report.mjs';
import { switchRule } from './switch-rule.mjs';

const SCRIPT = fileURLToPath(new URL('./switch-rule.mjs', import.meta.url));
const HOOKS = fileURLToPath(new URL('../../hooks/', import.meta.url));
const DEFAULTS = fs.readFileSync(path.join(HOOKS, 'guards.default.json'), 'utf8').replace(/\r\n/g, '\n');
const USAGE = /usage: node switch-rule\.mjs <guard>\/<rule> --home <guard home>/;

// the real path: the command prints the real folder of a home
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'switch-rule-test-')));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const folder = (name) => fs.mkdtempSync(path.join(root, name));

const json = (value, indent = 2, eol = '\n') => `${JSON.stringify(value, null, indent)}\n`.replace(/\n/g, eol);
const PLAIN = { guards: { 'danger-guard': { mode: 'log', rules: { 'recursive-delete': 'log', 'reset-hard': 'enforce' } } }, allow: [] };

// n would-deny lines of the rule, each judged: the last verdict word is the one of the newest case.
function cases(home, guard, rule, verdicts = Array(10).fill('right')) {
  const logs = path.join(home, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  verdicts.forEach((verdict, i) => {
    const time = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    fs.appendFileSync(path.join(logs, 'guards.jsonl'), `${JSON.stringify({ time, session: 's1', guard, rule, verdict: 'would-deny', reason: 'r' })}\n`);
    if (verdict) fs.appendFileSync(path.join(logs, 'guard-verdicts.jsonl'), `${JSON.stringify({ time, guard, rule, case: `${time}|s1`, verdict, why: 'w' })}\n`);
  });
}

// A guard home with that guards.json text and, when a rule is named, ten cases of it judged right.
function makeHome(text = json(PLAIN), ready = 'danger-guard/recursive-delete') {
  const home = folder('home-');
  if (text !== null) fs.writeFileSync(path.join(home, 'guards.json'), text);
  if (ready) cases(home, ...ready.split('/'));
  return home;
}

// The line that names the guard that was asked: the one of this checkout, unless the home has its own.
const asked = (guard, hooks = HOOKS) => `asked: ${path.join(hooks, guard, `${guard}.mjs`)}`;
const config = (home) => fs.readFileSync(path.join(home, 'guards.json'), 'utf8');
// Every name of the folder, with the bytes of each file and the target of each link: a refusal leaves all of it as it was.
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) return [name, `-> ${fs.readlinkSync(file)}`];
  return [name, stat.isFile() ? fs.readFileSync(file).toString('base64') : null];
});
const copies = (home) => fs.readdirSync(home).filter((name) => /^guards\..+\.json$/.test(name)).sort();

// The environment of a run: its own user home, temp folder and a decoy KAIZEN_GUARD_HOME that must never be used.
function isolated() {
  const user = folder('user-');
  const temp = folder('temp-');
  const decoy = makeHome('{"guards":{}}', null);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(KAIZEN_|NODE_TEST)/i.test(k)));
  Object.assign(env, { HOME: user, USERPROFILE: user, TEMP: temp, TMP: temp, TMPDIR: temp, KAIZEN_GUARD_HOME: decoy });
  return { env, temp, decoy };
}

// `how` gets the temp folder of the run and gives other variables, a working folder, options of node or a time limit.
function run(args, script = SCRIPT, how = () => ({})) {
  const { env, temp, decoy } = isolated();
  const before = snapshot(decoy);
  const { env: extra, cwd, node = [], timeout = 60000 } = how(temp);
  const r = spawnSync(process.execPath, [...node, script, ...args], { env: { ...env, ...extra }, cwd, encoding: 'utf8', timeout });
  assert.deepEqual(fs.readdirSync(temp), [], 'something was left in the temp folder');
  assert.deepEqual(snapshot(decoy), before, 'the guard home of the environment was touched');
  return r;
}

const switchIt = (home, name = 'danger-guard/recursive-delete', how) => run([name, '--home', home], SCRIPT, how);

// Exit 1, the reason on stderr, and the home byte for byte the same.
function refused(home, name, reason, how, script = SCRIPT) {
  const before = snapshot(home);
  const r = run([name, '--home', home], script, how);
  assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, reason, name);
  assert.deepEqual(snapshot(home), before, `${name} changed the home`);
  return r;
}

function switched(text, name, expected) {
  const home = makeHome(text, name);
  const r = switchIt(home, name);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(config(home), expected);
  return home;
}

test('a READY rule is switched, only its value changes, and the copy holds the old file', () => {
  const text = json(PLAIN, 4, '\r\n');
  const home = makeHome(text);
  const r = switchIt(home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(config(home), text.replace('"recursive-delete": "log"', '"recursive-delete": "enforce"'));
  const [copy, ...more] = copies(home);
  assert.deepEqual(more, []);
  assert.match(copy, /^guards\.\d{8}-\d{6}\.json$/);
  assert.equal(fs.readFileSync(path.join(home, copy), 'utf8'), text);
  assert.deepEqual(fs.readdirSync(home).sort(), [copy, 'guards.json', 'logs'].sort());
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], 'READY 10/10');
  assert.ok(lines.includes('mode of danger-guard/recursive-delete: enforce'), r.stdout);
  assert.ok(lines.includes(`copy: ${path.join(home, copy)}`), r.stdout);
  assert.ok(lines.includes(asked('danger-guard')), r.stdout);
  assert.ok(lines.some((l) => l.startsWith('way back: node -e "fs.copyFileSync(')), r.stdout);
});

test('the rule of one guard is switched, not the same rule of another guard nor the whole guard', () => {
  const home = switched(DEFAULTS, 'sensitive-path-guard/secret-token',
    DEFAULTS.replace('"sensitive-path-guard": {\n      "mode": "log"\n', '"sensitive-path-guard": {\n      "mode": "log",\n      "rules": {\n        "secret-token": "enforce"\n      }\n'));
  const now = JSON.parse(config(home));
  const was = JSON.parse(DEFAULTS);
  assert.deepEqual(now.guards['sensitive-path-guard'], { mode: 'log', rules: { 'secret-token': 'enforce' } });
  delete now.guards['sensitive-path-guard'];
  delete was.guards['sensitive-path-guard'];
  assert.deepEqual(now, was);
});

test('a rule with no entry is added to the rules of its guard, in the style of the file', () => {
  for (const [indent, eol] of [[2, '\r\n'], [4, '\n'], ['\t', '\r\n']]) {
    const unit = typeof indent === 'number' ? ' '.repeat(indent) : indent;
    const text = json({ guards: { 'danger-guard': { mode: 'log', rules: { 'reset-hard': 'enforce' } } }, allow: [] }, indent, eol);
    const at = `"reset-hard": "enforce"`;
    switched(text, 'danger-guard/recursive-delete', text.replace(at, `${at},${eol}${unit.repeat(4)}"recursive-delete": "enforce"`));
  }
});

test('a guard with no entry gets one in log mode with only that rule in enforce', () => {
  for (const [indent, eol] of [[2, '\r\n'], [4, '\n']]) {
    const expected = { ...PLAIN, guards: { ...PLAIN.guards, 'surface-guard': { mode: 'log', rules: { 'outside-surface': 'enforce' } } } };
    switched(json(PLAIN, indent, eol), 'surface-guard/outside-surface', json(expected, indent, eol));
  }
});

test('an empty, missing or null guards object, and one-line files, keep their style', () => {
  const entry = { 'surface-guard': { mode: 'log', rules: { 'outside-surface': 'enforce' } } };
  const inline = '{ "mode": "log", "rules": { "outside-surface": "enforce" } }';
  const name = 'surface-guard/outside-surface';
  switched('{\n  "guards": {},\n  "allow": []\n}\n', name, json({ guards: entry, allow: [] }));
  switched('{\n  "allow": []\n}\n', name, json({ allow: [], guards: entry }));
  switched('{}', name, `{ "guards": { "surface-guard": ${inline} } }`);
  switched('{"guards":null}', name, `{"guards":${JSON.stringify(entry)}}`);
  switched('{"guards":{"surface-guard":{"mode":"log"}}}', name, JSON.stringify({ guards: entry }));
  switched('{\n  "guards": {\n    "surface-guard": { "mode": "log" }\n  }\n}\n', name, `{\n  "guards": {\n    "surface-guard": ${inline}\n  }\n}\n`);
  switched('{\n  "guards": {\n    "surface-guard": { "mode": "log", "rules": {} }\n  }\n}\n', name, `{\n  "guards": {\n    "surface-guard": ${inline}\n  }\n}\n`);
});

test('other keys, their order, escapes and text that is not ASCII stay byte for byte', () => {
  const text = '{\r\n  "note": "se\u00f1al \\u00e9 {\\"guards\\": 1}",\r\n  "guards": {\r\n    "memcheck-hook": { "mode": "log", "need": [{ "match": "a}b", "gb": 2 }] },\r\n'
    + '    "danger-guard": {\r\n      "rules": { "recursive-delete" : "log" },\r\n      "mode": "log"\r\n    }\r\n  }\r\n}';
  switched(text, 'danger-guard/recursive-delete', text.replace('"recursive-delete" : "log"', '"recursive-delete" : "enforce"'));
});

test('a repeated key is changed where it counts: the last one', () => {
  const text = '{"guards":{"danger-guard":{"mode":"log","rules":{"recursive-delete":"enforce","recursive-delete":"log"}}}}';
  switched(text, 'danger-guard/recursive-delete', text.replace('"recursive-delete":"log"', '"recursive-delete":"enforce"'));
});

test('a rule that is not READY is refused, with the lines of the count', () => {
  for (const [verdicts, count] of [[Array(9).fill('right'), 9], [[...Array(10).fill('right'), 'wrong'], 0], [[...Array(10).fill('right'), null], 0], [[], 0]]) {
    const home = makeHome(json(PLAIN), null);
    cases(home, 'danger-guard', 'recursive-delete', verdicts);
    const r = refused(home, 'danger-guard/recursive-delete', /danger-guard\/recursive-delete is not ready/);
    assert.equal(r.stdout, `${[...readiness(home, 'danger-guard', 'recursive-delete').lines, asked('danger-guard')].join('\n')}\n`);
    assert.equal(r.stdout.split('\n')[0], `NOT READY ${count}/10`);
  }
});

test('an unknown rule is refused, also when its count says READY', () => {
  // secret-token is a rule of other guards; constructor is a name every object has
  for (const name of ['danger-guard/no-such-rule', 'danger-guard/secret-token', 'danger-guard/constructor', 'surface-guard/recursive-delete']) {
    const [guard, rule] = name.split('/');
    refused(makeHome(json(PLAIN), name), name, new RegExp(`unknown rule: ${guard} has no rule ${rule}`));
  }
  // a guard in enforce mode: an unknown rule is not taken for a rule that is already enforce
  refused(makeHome(json({ guards: { 'codex-guard': { mode: 'enforce' } } }), null), 'codex-guard/no-such-rule', /unknown rule: codex-guard has no rule no-such-rule/);
});

test('an unknown guard, or a hook that has no rules, is refused', () => {
  // memcheck-hook would wait for free memory if it were started
  for (const guard of ['no-such-guard', 'lib', 'memcheck-hook', 'item-context', 'constructor', '..', 'Danger-Guard']) {
    refused(makeHome(json(PLAIN), null), `${guard}/recursive-delete`, /unknown guard/);
  }
});

test('a damaged guards.json is refused as the guards refuse it', () => {
  const bom = `\ufeff${json(PLAIN)}`;
  const bad = ['{', '', '[]', json({ guards: [] }), json({ guards: { 'danger-guard': { mode: 'loud' } } }),
    json({ guards: { 'danger-guard': { mode: 'log', rules: null } } }), json({ guards: {}, allow: {} }), bom];
  for (const text of bad) refused(makeHome(text), 'danger-guard/recursive-delete', /guards\.json is not valid/);
});

test('a file the guard itself does not accept is not written', () => {
  const text = json({ guards: { 'danger-guard': { mode: 'log', rules: { 'a-typo': 'log' } } } });
  refused(makeHome(text), 'danger-guard/recursive-delete', /does not accept .*unknown rule a-typo/);
});

test('a rule already in enforce is refused: nothing to switch', () => {
  refused(makeHome(json(PLAIN), 'danger-guard/reset-hard'), 'danger-guard/reset-hard', /already enforce: nothing to switch/);
  refused(makeHome(json({ guards: { 'codex-guard': { mode: 'enforce' } } }), null), 'codex-guard/codex-direct', /already enforce: nothing to switch/);
});

test('a rule in log inside a guard in enforce mode can be switched', () => {
  const text = json({ guards: { 'publish-guard': { mode: 'enforce', rules: { 'local-merge': 'log' } } } });
  switched(text, 'publish-guard/local-merge', text.replace('"local-merge": "log"', '"local-merge": "enforce"'));
});

test('wrong options say which one is wrong, print the usage and exit 2', () => {
  const home = makeHome();
  const name = 'danger-guard/recursive-delete';
  const before = snapshot(home);
  for (const [args, reason] of [
    [[], /missing <guard>\/<rule>/],
    [[name], /missing option --home/],
    [['--home', home], /missing <guard>\/<rule>/],
    [[name, '--home'], /missing value of --home/],
    [[name, '--home', ''], /missing value of --home/],
    [['--home', '--force', name], /missing value of --home/],
    [[name, '--home', home, '--home', home], /repeated option --home/],
    [[name, '--home', home, '--force'], /unknown option --force/],
    [[name, `--home=${home}`], /unknown option --home=/],
    [[name, 'danger-guard/push', '--home', home], /unknown argument danger-guard\/push/],
    [['recursive-delete', '--home', home], /not <guard>\/<rule>/],
    [['a/b/c', '--home', home], /not <guard>\/<rule>/],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, reason);
    assert.match(r.stderr, USAGE);
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(snapshot(home), before);
});

test('a home that is no folder prints the usage, exits 2 and creates nothing', () => {
  for (const home of [path.join(root, 'no-such-home'), path.join(makeHome(), 'guards.json')]) {
    const r = switchIt(home);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--home is not a folder/);
    assert.match(r.stderr, USAGE);
  }
  assert.equal(fs.existsSync(path.join(root, 'no-such-home')), false);
});

test('a guards.json that is missing or cannot be read is refused with exit 1', () => {
  const none = makeHome(null);
  const folderConfig = makeHome(null);
  fs.mkdirSync(path.join(folderConfig, 'guards.json'));
  refused(none, 'danger-guard/recursive-delete', /no readable guards\.json \(ENOENT\)/);
  refused(folderConfig, 'danger-guard/recursive-delete', /no readable guards\.json \(EISDIR\)/);
});

test('a guards.json that is a link is refused, and the link and its target stay', (t) => {
  const target = path.join(folder('elsewhere-'), 'guards.json');
  fs.writeFileSync(target, json(PLAIN));
  for (const to of [target, `${target}.gone`]) {
    const home = makeHome(null);
    try {
      fs.symlinkSync(to, path.join(home, 'guards.json'), 'file');
    } catch (e) {
      if (e.code === 'EPERM') return t.skip('this system does not allow a link to a file');
      throw e;
    }
    refused(home, 'danger-guard/recursive-delete', /guards\.json is a link/);
    assert.equal(fs.lstatSync(path.join(home, 'guards.json')).isSymbolicLink(), true);
  }
  assert.equal(fs.readFileSync(target, 'utf8'), json(PLAIN));
});

// A home with its own copy of the hooks, as the installer leaves it, holding one stand-in guard with one rule. The
// manifest makes that home the guard home of the copy, so a run that did not set a scratch one would write in it.
function install(home, guard, rule, runs = guard) {
  const lib = path.join(home, 'hooks', 'lib');
  fs.mkdirSync(lib, { recursive: true });
  for (const name of ['guard-core.mjs', 'token-shapes.mjs']) fs.copyFileSync(path.join(HOOKS, 'lib', name), path.join(lib, name));
  fs.mkdirSync(path.join(home, 'hooks', guard));
  fs.writeFileSync(path.join(home, 'hooks', guard, `${guard}.mjs`),
    `import { runGuard } from '../lib/guard-core.mjs';\nrunGuard({ name: '${runs}', rules: [{ name: '${rule}', check: () => null }] });\n`);
  fs.writeFileSync(path.join(home, 'manifest.json'), '{}');
  return path.join(home, 'hooks');
}

test('a rule the installed guard of the home does not have is refused, although the checkout has it', () => {
  const home = makeHome();
  const hooks = install(home, 'danger-guard', 'another-rule');
  const r = refused(home, 'danger-guard/recursive-delete', /unknown rule: danger-guard has no rule recursive-delete/);
  assert.ok(r.stdout.split('\n').includes(asked('danger-guard', hooks)), r.stdout);
});

test('a rule the installed guard has is switched: that guard decides alone', () => {
  // the file names no rule the stand-in lacks: it would not load
  const home = makeHome(json({ guards: { 'danger-guard': { mode: 'log' } } }), 'danger-guard/installed-only');
  const hooks = install(home, 'danger-guard', 'installed-only');
  const installed = snapshot(hooks);
  const r = switchIt(home, 'danger-guard/installed-only');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.split('\n').includes(asked('danger-guard', hooks)), r.stdout);
  assert.equal(JSON.parse(config(home)).guards['danger-guard'].rules['installed-only'], 'enforce');
  assert.deepEqual(snapshot(hooks), installed);
  assert.equal(fs.existsSync(path.join(home, 'logs', 'runs.jsonl')), false);
});

// The guard that accepts the file is the run that would write: the home, hooks included, must not show it.
test('a refusal after the installed guard ran leaves the whole home as it was', () => {
  const home = makeHome(json({ guards: { 'danger-guard': { mode: 'log' } } }), null);
  install(home, 'danger-guard', 'installed-only');
  refused(home, 'danger-guard/installed-only', /danger-guard\/installed-only is not ready/);
});

test('a guard the installed hooks of the home do not have is refused by name', () => {
  const home = makeHome(json(PLAIN), 'surface-guard/outside-surface');
  install(home, 'danger-guard', 'recursive-delete');
  const r = refused(home, 'surface-guard/outside-surface', /unknown guard: surface-guard \(/);
  assert.ok(r.stderr.includes(path.join(home, 'hooks')), r.stderr);
});

test('control characters of the command line are not printed', () => {
  const home = makeHome();
  for (const args of [['a\u001b[2J/b', '--home', home], ['x/y', '--home', home, '--\u001b]0;t\u0007'], ['x/y', '--home', `${home}\u001b\u202e`]]) {
    const r = run(args);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stderr.replace(/\n/g, ''), /[\u0000-\u001f\u007f-\u009f\u202e]/);
  }
});

const stamp = (d) => {
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
};

test('the copy never overwrites a file: it takes -2, then -3', () => {
  for (const [taken, suffix] of [[[''], '-2'], [['', '-2'], '-3']]) {
    const home = makeHome();
    const now = Date.now();
    const old = [];
    for (let s = -5; s < 90; s++) for (const t of taken) old.push(`guards.${stamp(new Date(now + s * 1000))}${t}.json`);
    for (const name of old) fs.writeFileSync(path.join(home, name), 'keep');
    const r = switchIt(home);
    assert.equal(r.status, 0, r.stderr);
    for (const name of old) assert.equal(fs.readFileSync(path.join(home, name), 'utf8'), 'keep', name);
    const made = copies(home).filter((name) => !old.includes(name));
    assert.equal(made.length, 1);
    assert.match(made[0], new RegExp(`^guards\\.\\d{8}-\\d{6}${suffix}\\.json$`));
    assert.equal(fs.readFileSync(path.join(home, made[0]), 'utf8'), json(PLAIN));
  }
});

// The shells a person would paste the command into. Git Bash is found beside git: a bare `bash` on Windows may be WSL.
function shells() {
  if (process.platform !== 'win32') return [['/bin/sh', ['-c']]];
  const core = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  return [[path.resolve(core, '../../../bin/bash.exe'), ['-c']], ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command']]];
}

test('the printed command puts the old file back, in every shell, also from a folder with odd characters', () => {
  for (const [shell, flags] of shells()) {
    for (const name of ['plain', "it's a $HOME `x` & (y) ! \u00f1 \u2019 %PATH%"]) {
      const home = path.join(folder('way-'), name);
      fs.mkdirSync(home);
      const text = json(PLAIN, 4, '\r\n');
      fs.writeFileSync(path.join(home, 'guards.json'), text);
      cases(home, 'danger-guard', 'recursive-delete');
      const r = switchIt(home);
      assert.equal(r.status, 0, r.stderr);
      const command = /^way back: (.+)$/m.exec(r.stdout)[1];
      const { env } = isolated();
      const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
      env[key] = `${path.dirname(process.execPath)}${path.delimiter}${env[key]}`;
      const back = spawnSync(shell, [...flags, command], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
      assert.equal(back.status, 0, `${shell}: ${command}\n${back.stderr}${back.error ?? ''}`);
      assert.equal(config(home), text, `${shell}: ${name}`);
    }
  }
});

test('it runs through a junction or a link to its folder', () => {
  const copy = folder('copy-');
  fs.cpSync(HOOKS, path.join(copy, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(copy, 'tools', 'function-tests'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(copy, 'tools', 'function-tests', 'switch-rule.mjs'));
  const link = path.join(root, 'link');
  fs.symlinkSync(copy, link, 'junction');
  try {
    const home = makeHome();
    const r = run(['danger-guard/recursive-delete', '--home', home], path.join(link, 'tools', 'function-tests', 'switch-rule.mjs'));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(config(home)).guards['danger-guard'].rules['recursive-delete'], 'enforce');
  } finally {
    fs.unlinkSync(link);
  }
});

// A module loaded before the command, to change what node:fs does in its process only.
function preload(code) {
  const file = path.join(folder('preload-'), 'preload.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';\n${code}`);
  return pathToFileURL(file).href;
}

test('a relative temp folder does not let an unknown rule through', () => {
  const home = makeHome(json(PLAIN), 'danger-guard/no-such-rule');
  refused(home, 'danger-guard/no-such-rule', /unknown rule: danger-guard has no rule no-such-rule/, (temp) => {
    const relative = path.basename(temp);
    return { cwd: path.dirname(temp), env: { TEMP: relative, TMP: relative, TMPDIR: relative } };
  });
});

test('a home given through a junction or a link is printed and changed as the real folder', () => {
  const home = makeHome();
  const link = path.join(folder('via-'), 'home');
  fs.symlinkSync(home, link, 'junction');
  try {
    const r = switchIt(link);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.split('\n').includes(`copy: ${path.join(home, copies(home)[0])}`), r.stdout);
    assert.doesNotMatch(r.stdout, /via-/);
    assert.equal(JSON.parse(config(home)).guards['danger-guard'].rules['recursive-delete'], 'enforce');
  } finally {
    fs.unlinkSync(link);
  }
});

test('a guard that does not record its run under the asked name has not judged the file', () => {
  const home = makeHome();
  install(home, 'danger-guard', 'another-rule', 'other-guard');
  refused(home, 'danger-guard/recursive-delete', /did not record a run of danger-guard/);
});

test('a guard that does not start is refused with the line that says why and how it ended', () => {
  const stand = (body) => {
    const home = makeHome();
    install(home, 'danger-guard', 'another-rule');
    const script = path.join(home, 'hooks', 'danger-guard', 'danger-guard.mjs');
    fs.writeFileSync(script, `${body}\n${fs.readFileSync(script, 'utf8')}`);
    return home;
  };
  refused(stand("import '../lib/gone.mjs';"), 'danger-guard/recursive-delete',
    /does not accept .*: Error \[ERR_MODULE_NOT_FOUND\].*gone\.mjs.* \(exit 1\)/);
  refused(stand("console.error('a warning first');\nconsole.error('and more');\nprocess.exit(7);"), 'danger-guard/recursive-delete',
    /does not accept .*: a warning first \(exit 7\)/);
});

test('a warning printed before the unknown-rule line does not hide it', () => {
  const home = makeHome();
  install(home, 'danger-guard', 'another-rule');
  const script = path.join(home, 'hooks', 'danger-guard', 'danger-guard.mjs');
  fs.writeFileSync(script, `console.error('(node:1) Warning: made up');\n${fs.readFileSync(script, 'utf8')}`);
  refused(home, 'danger-guard/recursive-delete', /unknown rule: danger-guard has no rule recursive-delete/);
});

test('the mode of the old file holds: POSIX gives it to the new file and the copy, Windows refuses a read-only file and leaves nothing', () => {
  if (process.platform === 'win32') {
    const home = makeHome();
    const file = path.join(home, 'guards.json');
    fs.chmodSync(file, 0o444);
    try {
      // the new file and the copy are read-only too, and still have to go
      refused(home, 'danger-guard/recursive-delete', /EPERM/);
    } finally {
      fs.chmodSync(file, 0o666);
    }
    return;
  }
  const was = process.umask(0o022);
  try {
    // one narrower than a new file gets, one wider than the umask leaves
    for (const mode of [0o600, 0o666]) {
      const home = makeHome();
      fs.chmodSync(path.join(home, 'guards.json'), mode);
      const r = switchIt(home);
      assert.equal(r.status, 0, r.stderr);
      for (const name of ['guards.json', ...copies(home)]) assert.equal(fs.statSync(path.join(home, name)).mode & 0o777, mode, name);
    }
  } finally {
    process.umask(was);
  }
});

test('a first read that gets a file cut inside a string is refused, not scanned for ever', () => {
  const cut = preload(`const read = fs.readFileSync;
let first = true;
fs.readFileSync = (file, ...rest) => {
  const got = read(file, ...rest);
  if (!first || !String(file).endsWith('guards.json')) return got;
  first = false;
  return got.subarray(0, got.indexOf('recursive') + 3);
};
`);
  refused(makeHome(), 'danger-guard/recursive-delete', /Unterminated string/, () => ({ node: ['--import', cut], timeout: 20000 }));
});

test('a guards.json that was replaced and cannot be read back exits 3 and prints the way back', () => {
  const damage = preload(`const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  fs.writeFileSync(to, '{');
};
`);
  const home = makeHome();
  const r = switchIt(home, undefined, () => ({ node: ['--import', damage] }));
  assert.equal(r.status, 3, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /guards\.json was replaced and cannot be read back/);
  assert.match(r.stdout, /^way back: node -e "/m);
  assert.equal(fs.readFileSync(path.join(home, copies(home)[0]), 'utf8'), json(PLAIN));
});

test('the old file is replaced by a rename, never written in place', () => {
  const home = makeHome();
  const held = path.join(folder('held-'), 'guards.json');
  fs.linkSync(path.join(home, 'guards.json'), held);
  const r = switchIt(home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(held, 'utf8'), json(PLAIN));
  assert.notEqual(config(home), json(PLAIN));
});

// The count is the one input that can be made to change the world between the first read and the write.
const counting = (second) => {
  let calls = 0;
  return (...args) => (++calls === 1 ? readiness(...args) : second(...args));
};

test('a guards.json that changes before the rename is left as the other writer made it', () => {
  const home = makeHome();
  const other = json({ guards: { 'quota-guard': { mode: 'enforce' } } });
  const count = counting((...args) => {
    fs.writeFileSync(path.join(home, 'guards.json'), other);
    return readiness(...args);
  });
  const r = switchRule(home, 'danger-guard', 'recursive-delete', { count });
  assert.equal(r.code, 1);
  assert.match(r.err, /guards\.json changed while switching/);
  assert.equal(config(home), other);
  assert.deepEqual(fs.readdirSync(home).sort(), ['guards.json', 'logs']);
});

test('a count that is no longer READY before the rename refuses the switch', () => {
  const home = makeHome();
  const before = snapshot(home);
  const r = switchRule(home, 'danger-guard', 'recursive-delete', { count: counting(() => ({ ready: false, count: 0, lines: ['NOT READY 0/10'] })) });
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, ['NOT READY 0/10', asked('danger-guard')]);
  assert.match(r.err, /not ready/);
  assert.deepEqual(snapshot(home), before);
});

test('a count that throws is a refusal, at the first count and at the second', () => {
  const boom = () => { throw new Error('boom'); };
  for (const count of [boom, counting(boom)]) {
    const home = makeHome();
    const before = snapshot(home);
    const r = switchRule(home, 'danger-guard', 'recursive-delete', { count });
    assert.equal(r.code, 1);
    assert.match(r.err, /boom/);
    assert.deepEqual(snapshot(home), before);
  }
});

// Hooks that are no guards have their rules in lib/hook-rules.json. The shipped lists are empty, so each test brings its own.
const LISTS = { 'alpha-close': ['first-rule', 'second-rule'], 'beta-report': ['line-rule'] };

// The list of the hooks folder of a home, or of a checkout: an object, or the text of a damaged file.
function installLists(dir, lists) {
  const lib = path.join(dir, 'hooks', 'lib');
  fs.mkdirSync(lib, { recursive: true });
  const file = path.join(lib, 'hook-rules.json');
  fs.writeFileSync(file, typeof lists === 'string' ? lists : json(lists));
  return file;
}

// The command of a checkout of its own, whose list of rules is the one given.
function checkout(lists) {
  const copy = folder('checkout-');
  fs.cpSync(HOOKS, path.join(copy, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(copy, 'tools', 'function-tests'), { recursive: true });
  const script = path.join(copy, 'tools', 'function-tests', 'switch-rule.mjs');
  fs.copyFileSync(SCRIPT, script);
  return { script, list: installLists(copy, lists) };
}

// Any process the command starts throws, so a switch that succeeds with this started no hook.
const noProcess = () => ({
  node: ['--import', preload(`import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
childProcess.spawnSync = () => { throw new Error('a process was started'); };
syncBuiltinESMExports();
`)],
});

// Runs the printed way back in one shell; the test above covers every shell and odd folder names.
function goBack(stdout) {
  const command = /^way back: (.+)$/m.exec(stdout)[1];
  const { env } = isolated();
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  env[key] = `${path.dirname(process.execPath)}${path.delimiter}${env[key]}`;
  const [shell, flags] = shells()[0];
  const r = spawnSync(shell, [...flags, command], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `${shell}: ${command}\n${r.stderr}${r.error ?? ''}`);
}

test('hook rules: a READY rule of a listed entry is switched, only its value changes, the way back works and no hook runs', () => {
  const text = json({ guards: { 'alpha-close': { mode: 'log', rules: { 'first-rule': 'log', 'second-rule': 'log' } } }, allow: [] }, 4, '\r\n');
  const home = makeHome(text, 'alpha-close/first-rule');
  const list = installLists(home, LISTS);
  const r = switchIt(home, 'alpha-close/first-rule', noProcess);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(r.stderr, '');
  assert.equal(config(home), text.replace('"first-rule": "log"', '"first-rule": "enforce"'));
  const [copy, ...more] = copies(home);
  assert.deepEqual(more, []);
  assert.equal(fs.readFileSync(path.join(home, copy), 'utf8'), text);
  assert.deepEqual(fs.readdirSync(home).sort(), [copy, 'guards.json', 'hooks', 'logs'].sort());
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], 'READY 10/10');
  assert.ok(lines.includes(`asked: ${list}`), r.stdout);
  assert.ok(lines.includes('mode of alpha-close/first-rule: enforce'), r.stdout);
  assert.ok(lines.includes(`copy: ${path.join(home, copy)}`), r.stdout);
  assert.equal(fs.existsSync(path.join(home, 'logs', 'runs.jsonl')), false);
  goBack(r.stdout);
  assert.equal(config(home), text);
  // an entry named like a member every object has, with no line yet in guards.json: it is made as an entry of its own
  const own = makeHome('{"guards":{}}', 'constructor/first-rule');
  installLists(own, { constructor: ['first-rule'] });
  const done = switchRule(own, 'constructor', 'first-rule');
  assert.equal(done.code, 0, done.err);
  assert.equal(Object.rules, undefined, 'something was written on the object every object shares');
  assert.deepEqual(JSON.parse(config(own)).guards, { constructor: { mode: 'log', rules: { 'first-rule': 'enforce' } } });
});

test('hook rules: a listed rule is refused when its count is not READY and when it is already in enforce', () => {
  const home = makeHome(json(PLAIN), null);
  const list = installLists(home, LISTS);
  cases(home, 'alpha-close', 'first-rule', Array(9).fill('right'));
  const r = refused(home, 'alpha-close/first-rule', /alpha-close\/first-rule is not ready/);
  assert.equal(r.stdout, `${[...readiness(home, 'alpha-close', 'first-rule').lines, `asked: ${list}`].join('\n')}\n`);
  assert.equal(r.stdout.split('\n')[0], 'NOT READY 9/10');
  // by a line of its own, and by the mode of its entry
  for (const entry of [{ mode: 'log', rules: { 'first-rule': 'enforce' } }, { mode: 'enforce' }]) {
    const on = makeHome(json({ guards: { 'alpha-close': entry } }), 'alpha-close/first-rule');
    installLists(on, LISTS);
    refused(on, 'alpha-close/first-rule', /alpha-close\/first-rule is already enforce: nothing to switch/);
  }
});

test('hook rules: a rule outside the list, and an entry that is in neither place, are refused and the home is unchanged', () => {
  // second-rule is listed, but for the other entry; constructor is a name every object has
  for (const name of ['alpha-close/no-such-rule', 'beta-report/second-rule', 'alpha-close/constructor']) {
    const [entry, rule] = name.split('/');
    const home = makeHome(json(PLAIN), name);
    const list = installLists(home, LISTS);
    const r = refused(home, name, new RegExp(`unknown rule: ${entry} has no rule ${rule}`));
    assert.ok(r.stderr.includes(list), r.stderr);
  }
  // in enforce mode: an unknown rule is not taken for a rule that is already enforce
  const on = makeHome(json({ guards: { 'alpha-close': { mode: 'enforce' } } }), null);
  installLists(on, LISTS);
  refused(on, 'alpha-close/no-such-rule', /unknown rule: alpha-close has no rule no-such-rule/);
  for (const entry of ['no-such-entry', 'constructor']) {
    const home = makeHome(json(PLAIN), `${entry}/first-rule`);
    installLists(home, LISTS);
    refused(home, `${entry}/first-rule`, new RegExp(`unknown guard: ${entry} \\(`));
  }
  // the new file is proven to load before it replaces the old one: here it is damaged on its way to the scratch home
  const damaged = () => ({
    node: ['--import', preload(`const write = fs.writeFileSync;
fs.writeFileSync = (file, data, ...rest) => write(file, String(file).includes('kaizen-switch-') ? '{' : data, ...rest);
`)],
  });
  const home = makeHome(json(PLAIN), 'alpha-close/first-rule');
  installLists(home, LISTS);
  refused(home, 'alpha-close/first-rule', /guards\.json is not valid/, damaged);
  // and one that is gone loads as an empty configuration, so the rule has to be seen in enforce there
  const gone = () => ({
    node: ['--import', preload(`const write = fs.writeFileSync;
fs.writeFileSync = (file, ...rest) => {
  write(file, ...rest);
  if (String(file).includes('kaizen-switch-')) fs.rmSync(file);
};
`)],
  });
  refused(home, 'alpha-close/first-rule', /the new guards\.json was not proven to load/, gone);
});

test('hook rules: the installed copy decides alone, and one with no list file or a damaged one is refused by name', (t) => {
  const own = checkout({ 'alpha-close': ['checkout-only'] });
  const text = json({ guards: { 'alpha-close': { mode: 'log' } } });
  const home = makeHome(text, 'alpha-close/checkout-only');
  const list = installLists(home, { 'alpha-close': ['installed-only'] });
  const r = refused(home, 'alpha-close/checkout-only', /unknown rule: alpha-close has no rule checkout-only/, undefined, own.script);
  assert.ok(r.stderr.includes(list), r.stderr);
  cases(home, 'alpha-close', 'installed-only');
  const done = run(['alpha-close/installed-only', '--home', home], own.script);
  assert.equal(done.status, 0, `${done.stdout}${done.stderr}`);
  assert.ok(done.stdout.split('\n').includes(`asked: ${list}`), done.stdout);
  assert.equal(JSON.parse(config(home)).guards['alpha-close'].rules['installed-only'], 'enforce');
  // a home with no hooks folder runs the hooks of the checkout, so that list is the one
  const bare = makeHome(text, 'alpha-close/checkout-only');
  const plain = run(['alpha-close/checkout-only', '--home', bare], own.script);
  assert.equal(plain.status, 0, `${plain.stdout}${plain.stderr}`);
  assert.ok(plain.stdout.split('\n').includes(`asked: ${own.list}`), plain.stdout);

  // a copy installed before the list file existed: its guards are asked as before, no other entry can be switched
  const old = makeHome(json({ guards: { 'danger-guard': { mode: 'log' } } }), 'alpha-close/checkout-only');
  const hooks = install(old, 'danger-guard', 'recursive-delete');
  const none = refused(old, 'alpha-close/checkout-only', /the installed copy has no .*hook-rules\.json and must be installed first/, undefined, own.script);
  assert.ok(none.stderr.includes(path.join(hooks, 'lib', 'hook-rules.json')), none.stderr);
  cases(old, 'danger-guard', 'recursive-delete');
  const guard = run(['danger-guard/recursive-delete', '--home', old], own.script);
  assert.equal(guard.status, 0, `${guard.stdout}${guard.stderr}`);
  assert.ok(guard.stdout.split('\n').includes(asked('danger-guard', hooks)), guard.stdout);

  const unreadable = /cannot read the list of rules/;
  const shape = /the list of rules is not an object of lists of names/;
  for (const [bad, reason] of [['{', unreadable], [null, unreadable], ['null', shape], ['[]', shape],
    ['{"alpha-close":"installed-only"}', shape], ['{"alpha-close":["installed-only",1]}', shape]]) {
    // also for a guard: a damaged list cannot say which names are entries
    for (const name of ['alpha-close/installed-only', 'danger-guard/recursive-delete']) {
      const broken = makeHome(json(PLAIN), name);
      install(broken, 'danger-guard', 'recursive-delete');
      const file = path.join(broken, 'hooks', 'lib', 'hook-rules.json');
      if (bad === null) fs.mkdirSync(file); // a folder where the file should be
      else installLists(broken, bad);
      const said = refused(broken, name, reason);
      assert.ok(said.stderr.includes(file), said.stderr);
      assert.doesNotMatch(said.stderr, /\n\s+at /);
    }
  }

  // a link to a file that is gone is there and cannot be read: it is no copy that never had a list
  for (const name of ['danger-guard/recursive-delete', 'alpha-close/installed-only']) {
    const broken = makeHome(json({ guards: { 'danger-guard': { mode: 'log' } } }), name);
    install(broken, 'danger-guard', 'recursive-delete');
    const file = path.join(broken, 'hooks', 'lib', 'hook-rules.json');
    try {
      fs.symlinkSync(`${file}.gone`, file, 'file');
    } catch (e) {
      if (e.code !== 'EPERM') throw e;
      t.diagnostic('this system does not allow a link to a file');
      break;
    }
    const said = refused(broken, name, /cannot read the list of rules \(ENOENT/);
    assert.ok(said.stderr.includes(file), said.stderr);
  }

  // a name the command cannot take is a rule nobody could switch: the first switch finds it, whatever it asks for
  for (const [bad, name] of [[{ 'alpha-close': ['first_rule'] }, 'first_rule'], [{ 'alpha-close': [''] }, ''],
    [{ Alpha_close: ['first-rule'] }, 'Alpha_close']]) {
    const broken = makeHome(json({ guards: { 'danger-guard': { mode: 'log' } } }));
    install(broken, 'danger-guard', 'recursive-delete');
    const file = installLists(broken, bad);
    const said = refused(broken, 'danger-guard/recursive-delete', /the list of rules has a name the command cannot take/);
    assert.ok(said.stderr.includes(`"${name}"`) && said.stderr.includes(file), said.stderr);
  }
});

test('hook rules: a guard is asked as today, also in a home whose list holds other entries', () => {
  const text = json({ guards: { 'danger-guard': { mode: 'log' } } });
  const home = makeHome(text);
  const hooks = install(home, 'danger-guard', 'recursive-delete');
  installLists(home, LISTS);
  // it is still started to be asked
  refused(home, 'danger-guard/recursive-delete', /a process was started/, noProcess);
  const r = switchIt(home);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.ok(r.stdout.split('\n').includes(asked('danger-guard', hooks)), r.stdout);
  assert.equal(JSON.parse(config(home)).guards['danger-guard'].rules['recursive-delete'], 'enforce');
  // and the guard, not the list, still says which rules it has
  const other = makeHome(text, 'danger-guard/first-rule');
  install(other, 'danger-guard', 'recursive-delete');
  installLists(other, LISTS);
  refused(other, 'danger-guard/first-rule', /unknown rule: danger-guard has no rule first-rule/);
  // an entry the list holds wins over a guard folder of the same name: the list answers and no guard is started
  const same = makeHome(text, 'danger-guard/first-rule');
  install(same, 'danger-guard', 'recursive-delete');
  const list = installLists(same, { 'danger-guard': ['first-rule'] });
  const listed = switchIt(same, 'danger-guard/first-rule', noProcess);
  assert.equal(listed.status, 0, `${listed.stdout}${listed.stderr}`);
  assert.ok(listed.stdout.split('\n').includes(`asked: ${list}`), listed.stdout);
});
