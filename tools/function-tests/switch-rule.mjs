#!/usr/bin/env node
// Switches one rule of one guard home from log to enforce, and only when its count says READY: a wrong rule that blocks
// stops valid work in every session of that home. It changes the one value in guards.json and nothing else, keeps a copy
// of the old file beside it and prints the command that puts the copy back. A hook that is no guard is named by its entry
// of guards.json, and lib/hook-rules.json lists the rules of each such entry.
// Usage: node switch-rule.mjs <guard>/<rule> --home <guard home>
// Exit: 0 switched; 1 refused, and guards.json is as it was (the reason is printed; a missing or unreadable one, or a
//       link, is a refusal too); 2 wrong options, or a --home that is no folder; 3 guards.json was replaced and could not
//       be read back: the way back is printed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { loadConfig } from '../../hooks/lib/guard-core.mjs';
import { readiness } from '../../hooks/lib/guard-report.mjs';

const HOOKS = fileURLToPath(new URL('../../hooks/', import.meta.url));
const USAGE = 'usage: node switch-rule.mjs <guard>/<rule> --home <guard home>';
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// Nothing printed may move the cursor, start a new line or turn the direction of the text.
const clean = (line) => String(line).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ');

// The path without links and junctions.
const real = (file) => fs.realpathSync.native(file);

class Refused extends Error {
  constructor(message, lines = [], exit = 1) {
    super(message);
    this.lines = lines;
    this.exit = exit;
  }
}

// loadConfig reads the guard home of the environment, so the home asked for is put there for the call.
function configOf(home) {
  const was = process.env.KAIZEN_GUARD_HOME;
  process.env.KAIZEN_GUARD_HOME = home;
  try {
    return loadConfig();
  } finally {
    if (was === undefined) delete process.env.KAIZEN_GUARD_HOME; else process.env.KAIZEN_GUARD_HOME = was;
  }
}

// The hook of a guard with rules, or undefined. Another hook is never started: some wait for memory or write state.
function guardScript(hooks, guard) {
  const script = path.join(hooks, guard, `${guard}.mjs`);
  return NAME.test(guard) && fs.existsSync(script) && /^(await )?runGuard\(/m.test(fs.readFileSync(script, 'utf8')) ? script : undefined;
}

// The rule names of each hook that is no guard, or undefined with no list file: a copy installed before there was one.
// Anything else that is no list is refused, also for a guard: it cannot say which names are such entries.
function ruleLists(file) {
  let lists;
  try {
    lists = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // a link to a file that is gone reads as missing too, and it is a list that cannot be read
    if (e.code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
    throw new Refused(`cannot read the list of rules (${e.message}): ${file}`);
  }
  const names = (list) => Array.isArray(list) && list.every((name) => typeof name === 'string');
  if (lists === null || typeof lists !== 'object' || Array.isArray(lists) || !Object.values(lists).every(names)) {
    throw new Refused(`the list of rules is not an object of lists of names: ${file}`);
  }
  // entry or rule: with a name the command cannot take, nobody could switch it
  const wrong = Object.entries(lists).flat(2).find((name) => !NAME.test(name));
  if (wrong !== undefined) throw new Refused(`the list of rules has a name the command cannot take, ${JSON.stringify(wrong)}: ${file}`);
  return lists;
}

const unknownRule = (guard, rule, where) => new Refused(`unknown rule: ${guard} has no rule ${rule} (its rules are in ${where})`);

// Runs `use` on a scratch guard home that holds the new guards.json, and removes it.
function onScratch(next, use) {
  // absolute, also with a relative TEMP: a guard runs inside it, and a relative guard home would be looked for elsewhere
  const dir = fs.mkdtempSync(path.resolve(os.tmpdir(), 'kaizen-switch-'));
  try {
    fs.writeFileSync(path.join(dir, 'guards.json'), next);
    return use(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

// The guard itself says which rules it has: it fails closed on a rule name it does not know. It runs here on the new
// file, in a scratch guard home and on an empty input, so the file is also proven to load before it replaces the old one.
// Its run log is the proof that it judged: an exit 0 alone could come from a hook that read nothing of this guard.
function tryOn(script, guard, rule, next) {
  onScratch(next, (dir) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^KAIZEN_/i.test(key)));
    for (const key of ['KAIZEN_GUARD_HOME', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'TEMP', 'TMP', 'TMPDIR']) env[key] = dir;
    const r = spawnSync(process.execPath, [script], { cwd: dir, env, input: '{}', encoding: 'utf8', timeout: 30000 });
    if (r.status === 0) {
      const log = path.join(dir, 'logs', 'runs.jsonl');
      if (fs.existsSync(log) && fs.readFileSync(log, 'utf8').split('\n').some((line) => line && JSON.parse(line).component === guard)) return;
      throw new Refused(`the guard did not record a run of ${guard}, so nothing shows that it judged the new guards.json`);
    }
    // Node prints a warning, or the place of an error, before the line that says what is wrong.
    const lines = (r.stderr ?? '').split('\n').map((line) => line.trimEnd()).filter(Boolean);
    const said = lines.find((line) => line.startsWith(`${guard}: `) || /^\w*Error\b/.test(line)) ?? lines[0] ?? r.error?.message ?? '';
    if (said.includes(`unknown rule ${rule})`)) throw unknownRule(guard, rule, script);
    const ended = r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
    throw new Refused(`${guard} does not accept the new guards.json, tried on a scratch copy: ${said} (${ended})`);
  });
}

// Where each value of a JSON text that already parsed starts and ends. An object also has its members, where the last
// key wins as in JSON.parse, and where its last member (key and value) is written.
function scan(s, i) {
  const skip = (at) => { while (' \t\r\n'.includes(s[at] ?? '.')) at++; return at; };
  const node = { start: skip(i) };
  i = node.start;
  if (s[i] === '{' || s[i] === '[') {
    const object = s[i] === '{';
    if (object) node.members = new Map();
    for (i = skip(i + 1); s[i] !== '}' && s[i] !== ']';) {
      let key;
      if (object) {
        const name = scan(s, i);
        key = JSON.parse(Buffer.from(s.slice(name.start, name.end), 'latin1').toString());
        node.lastKey = name.start;
        i = skip(name.end) + 1; // the colon
      }
      const value = scan(s, i);
      if (object) node.members.set(key, value);
      node.tail = value.end;
      i = skip(value.end);
      if (s[i] === ',') i = skip(i + 1);
    }
    node.end = i + 1;
  } else if (s[i] === '"') {
    for (i++; s[i] !== '"'; i++) if (s[i] === '\\') i++;
    node.end = i + 1;
  } else {
    while (i < s.length && !',]} \t\r\n'.includes(s[i])) i++;
    node.end = i;
  }
  return node;
}

const splice = (s, start, end, text) => s.slice(0, start) + text + s.slice(end);

// An object written on one line, spaced as the file spaces its colons.
const oneLine = (value, gap) => (typeof value === 'object'
  ? `{${gap}${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}:${gap}${oneLine(v, gap)}`).join(`,${gap}`)}${gap}}`
  : JSON.stringify(value));

// The space after a colon in a one-line object: as the file writes it, one when it shows none.
const gapOf = (s) => (/":[ \t]/.test(s) || !s.includes('":') ? ' ' : '');

// Adds one member after the last one of an object, in the layout of that object. An empty object takes the layout of the
// object it is in.
function insert(s, node, parent, key, value) {
  const gap = gapOf(s);
  const empty = !node.members.size;
  const lines = (empty ? s.slice(parent.start, parent.end) : s.slice(node.start, node.end)).includes('\n');
  if (!lines) {
    const member = `${JSON.stringify(key)}:${gap}${oneLine(value, gap)}`;
    return empty ? splice(s, node.start, node.end, `{${gap}${member}${gap}}`) : splice(s, node.tail, node.tail, `,${gap}${member}`);
  }
  const eol = s.includes('\r\n') ? '\r\n' : '\n';
  const unit = /\n([ \t]+)/.exec(s)?.[1] ?? '  ';
  const at = empty ? node.start : node.lastKey;
  const base = /^[ \t]*/.exec(s.slice(s.lastIndexOf('\n', at) + 1))[0];
  const indent = empty ? base + unit : base;
  const member = `${JSON.stringify(key)}: ${JSON.stringify(value, null, unit).replace(/\n/g, `${eol}${indent}`)}`;
  return empty ? splice(s, node.start, node.end, `{${eol}${indent}${member}${eol}${base}}`) : splice(s, node.tail, node.tail, `,${eol}${indent}${member}`);
}

// The bytes of guards.json with that one rule in enforce. It works on latin1 text, one character for each byte, so every
// byte outside the change is written back as it was. A guard with no entry gets one in log mode.
function withRule(bytes, guard, rule) {
  const s = bytes.toString('latin1');
  const keys = ['guards', guard, 'rules', rule];
  let want = { guards: { [guard]: { mode: 'log', rules: { [rule]: 'enforce' } } } };
  let node = scan(s, 0);
  let parent = node;
  for (const [i, key] of keys.entries()) {
    const next = node.members.get(key);
    if (!next) return Buffer.from(insert(s, node, parent, key, want[key]), 'latin1');
    want = want[key];
    [parent, node] = [node, next];
    // only "guards" can be null in a file the guards accept
    if (i < keys.length - 1 && !node.members) return Buffer.from(splice(s, node.start, node.end, oneLine(want, gapOf(s))), 'latin1');
  }
  return Buffer.from(splice(s, node.start, node.end, '"enforce"'), 'latin1');
}

// Writes a file that must not exist yet, with the mode of the file it stands for, and records it so that a refusal can
// remove it.
function create(file, bytes, mode, made) {
  const fd = fs.openSync(file, 'wx', mode);
  made.push(file);
  try {
    fs.fchmodSync(fd, mode); // the umask may have cut the mode of the open
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function keepCopy(dir, bytes, mode, made) {
  const now = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  for (let i = 1; ; i++) {
    const copy = path.join(dir, `guards.${stamp}${i > 1 ? `-${i}` : ''}.json`);
    try {
      create(copy, bytes, mode, made);
      return copy;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
}

// One command for PowerShell and for bash: the paths are JavaScript strings with every character that a shell could
// read written as an escape, inside double quotes.
function wayBack(copy, file) {
  const quoted = (p) => `'${(process.platform === 'win32' ? p.replace(/\\/g, '/') : p)
    .replace(/[^A-Za-z0-9 _.:/~-]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}'`;
  return `node -e "fs.copyFileSync(${quoted(copy)}, ${quoted(file)})"`;
}

// The bytes of guards.json. A link is refused: the rename would put a plain file where the link is.
function readConfig(file) {
  let link;
  try {
    link = fs.lstatSync(file).isSymbolicLink();
    if (!link) return fs.readFileSync(file);
  } catch (e) {
    throw new Refused(`no readable guards.json (${e.code}): ${file}`);
  }
  throw new Refused(`guards.json is a link, and replacing it would put a plain file in its place: ${file}`);
}

function change(home, guard, rule, count, asked) {
  const name = `${guard}/${rule}`;
  const file = path.resolve(home, 'guards.json');
  const before = readConfig(file);
  const mode = fs.statSync(file).mode & 0o777;
  const config = configOf(home);
  // A home with its own hooks runs those in its sessions, so only they can say which rules will load there.
  const installed = path.resolve(home, 'hooks');
  const hooks = fs.lstatSync(installed, { throwIfNoEntry: false }) ? installed : HOOKS;
  const list = path.join(hooks, 'lib', 'hook-rules.json');
  const lists = ruleLists(list);
  // an own key only: every object has a constructor
  const listed = lists !== undefined && Object.hasOwn(lists, guard);
  const source = listed ? list : guardScript(hooks, guard);
  if (!source) {
    const why = !lists && hooks === installed ? `the installed copy has no ${list} and must be installed first` : `${list} lists no such entry`;
    throw new Refused(`unknown guard: ${guard} (a guard is a <name>/<name>.mjs with rules in ${hooks}; ${why})`);
  }
  if (!NAME.test(rule)) throw new Refused(`unknown rule: ${guard} has no rule ${rule}`);

  // Parsed first: the bytes may be a file caught half written, and the scanner of withRule only ends on a text that parses.
  const wanted = JSON.parse(before);
  // what the change must be, whatever the layout of the file: the one value, and the entry it needs
  wanted.guards ??= {};
  // an own entry: every object has a constructor, and a write on that one would be a write on a shared object
  if (!Object.hasOwn(wanted.guards, guard)) wanted.guards[guard] = { mode: 'log' };
  (wanted.guards[guard].rules ??= {})[rule] = 'enforce';
  const next = withRule(before, guard, rule);
  if (!isDeepStrictEqual(JSON.parse(next), wanted)) throw new Refused(`cannot change only ${name} in ${file}`);
  asked.push(`asked: ${source}`);
  if (!listed) tryOn(source, guard, rule, next);
  else if (!lists[guard].includes(rule)) throw unknownRule(guard, rule, source);
  // no hook to start: the new file is only proven to load. A file that is gone loads as an empty one, so the rule is looked for.
  else if (onScratch(next, configOf).guards[guard]?.rules?.[rule] !== 'enforce') {
    throw new Refused(`the new guards.json was not proven to load: ${name} is not in enforce in the scratch copy`);
  }
  const entry = config.guards[guard];
  if ((entry?.rules && Object.hasOwn(entry.rules, rule) ? entry.rules[rule] : entry?.mode) === 'enforce') {
    throw new Refused(`${name} is already enforce: nothing to switch`);
  }

  const counted = () => {
    const answer = count(home, guard, rule);
    if (answer.ready !== true) throw new Refused(`${name} is not ready to be switched`, answer.lines);
    return answer.lines;
  };
  const lines = counted();
  const made = [];
  let copy;
  try {
    copy = keepCopy(path.dirname(file), before, mode, made);
    const fresh = `${file}.${process.pid}-${Date.now()}.new`;
    create(fresh, next, mode, made);
    // again, right before the file is replaced: a new case of the rule, or another writer of guards.json, may have come
    counted();
    if (!readConfig(file).equals(before)) throw new Refused('guards.json changed while switching: it was left as it is, run the command again');
    fs.renameSync(fresh, file);
  } catch (e) {
    for (const own of made) fs.rmSync(own, { force: true });
    throw e;
  }

  const done = [...lines, `switched: ${name} is enforce`, `copy: ${copy}`, `way back: ${wayBack(copy, file)}`];
  try {
    done.push(`mode of ${name}: ${configOf(home).guards[guard].rules[rule]}`);
  } catch (e) {
    throw new Refused(`guards.json was replaced and cannot be read back, use the way back: ${e.message}`, done, 3);
  }
  return done;
}

// Returns the exit code, the lines for stdout and the reason for stderr; anything thrown is a refusal. Once a guard or
// the list of rules was asked, the last line names it. `count` is the readiness count of the guard report, replaced only by tests.
export function switchRule(home, guard, rule, { count = readiness } = {}) {
  const asked = [];
  try {
    const out = change(home, guard, rule, count, asked);
    return { code: 0, out: [...out, ...asked].map(clean), err: '' };
  } catch (e) {
    return { code: e instanceof Refused ? e.exit : 1, out: [...(e.lines ?? []), ...asked].map(clean), err: clean(`switch-rule: ${e.message}`) };
  }
}

// The rule and the home asked for, or what is wrong with the command line.
function options(args) {
  let name;
  let home;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--home') {
      if (home !== undefined) return 'repeated option --home';
      home = args[++i];
      if (!home || home.startsWith('--')) return 'missing value of --home';
    } else if (args[i].startsWith('-')) {
      return `unknown option ${args[i]}`;
    } else if (name !== undefined) {
      return `unknown argument ${args[i]}: one rule at a time`;
    } else {
      name = args[i];
    }
  }
  if (name === undefined) return 'missing <guard>/<rule>';
  if (home === undefined) return 'missing option --home';
  const parts = /^([^/]+)\/([^/]+)$/.exec(name);
  if (!parts) return `the rule is not <guard>/<rule>: ${name}`;
  // the real folder, so what is printed and changed is named as it is, however it was reached
  let folder;
  try {
    folder = real(home);
  } catch { /* no such path: not a folder either */ }
  if (!folder || !fs.statSync(folder).isDirectory()) return `--home is not a folder: ${home}`;
  return { home: folder, guard: parts[1], rule: parts[2] };
}

function main(args) {
  const asked = options(args);
  if (typeof asked === 'string') {
    console.error(`${clean(`switch-rule: ${asked}`)}\n${USAGE}`);
    return 2;
  }
  const { code, out, err } = switchRule(asked.home, asked.guard, asked.rule);
  if (out.length) console.log(out.join('\n'));
  if (err) console.error(err);
  return code;
}

// Node loads a script by its real path, so the path it was started by is resolved too: it may go through a junction or a link.
if (process.argv[1] && fs.existsSync(process.argv[1]) && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
