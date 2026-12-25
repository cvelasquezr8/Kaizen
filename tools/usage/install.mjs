#!/usr/bin/env node
// Sets the usage recorder as the status line of Claude Code profiles, and undoes it. The status line a profile had is saved
// beside its usage file, wrapped by the recorder so it looks as before, and restored on removal. The settings file of a
// profile can hold secrets in its other keys, so nothing but that one value is copied, and no value of it is printed.
//
// Usage: node install.mjs --apply|--remove|--check <config folder>...
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const USAGE = 'usage: --apply|--remove|--check <config folder>...';
const RECORDER = 'tools/usage/record-statusline.mjs';
// A status line command this file wrote, whatever Kaizen root it names.
const ANY_RECORDER = /^node "[^"]*\/tools\/usage\/record-statusline\.mjs"(?: |$)/;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// A folder that is turned down. Its message is fixed text, so printing it leaks no path and no value of a file.
class Refusal extends Error {}

// A read or a write that failed. The code of a system error tells the causes apart; its message is never printed, since it
// can hold the path.
class Failure extends Refusal {
  constructor(step, error) {
    super(`${step} failed cause=${causeOf(error)}`);
  }
}

const causeOf = (e) => (/^[A-Z0-9_]+$/.test(e?.code) ? e.code : 'other');
const isMissing = (e) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const forward = (file) => file.split(path.sep).join('/');
const recorderCommand = (root) => `node "${forward(root)}/${RECORDER}"`;
// The root is written inside double quotes, where the shell reads these instead of keeping them. A backslash that is left
// after the separators are turned is part of a name.
const cannotCarry = (root) => /["$`\\\r\n]/.test(forward(root));
// Whether a status line command is the recorder of this command line: it alone, or with a command to wrap. A longer name
// that only starts the same is another file.
const runs = (current, command) => current === command || current.startsWith(`${command} -- `);
const commandOf = (statusLine) => (typeof statusLine?.command === 'string' ? statusLine.command : '');
// One word of a POSIX shell, so the recorder receives the earlier command as the single argument it was.
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const savedFile = (folder) => path.join(folder, 'kaizen', 'state', 'statusline-before.json');

// Where the saved file of a folder really is, or will be: the real path of the nearest parent that exists, then the rest.
// Two folders that lead to one place would save over each other, and the status line of one would be lost.
function savedPlace(folder) {
  const file = path.resolve(savedFile(folder));
  const rest = [path.basename(file)];
  for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
    try {
      return path.join(fs.realpathSync.native(parent), ...rest);
    } catch {
      // Not there, or not readable: the planner of the folder reports a read that fails.
      if (parent === path.dirname(parent)) return file;
      rest.unshift(path.basename(parent));
    }
  }
}

function isRegularFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// The object a JSON file holds, or null. The decoder takes off a byte order mark. Bytes that are not UTF-8 are turned down,
// since writing the object back would turn them into other characters.
function parseObject(bytes) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

// How a settings file is laid out, so that rewriting it changes nothing but the status line.
function formOf(bytes) {
  const text = bytes.toString('utf8');
  return {
    bom: bytes.subarray(0, BOM.length).equals(BOM),
    eol: text.includes('\r\n') ? '\r\n' : '\n',
    indent: /\n([ \t]+)/.exec(text)?.[1] ?? '',
    closing: text.endsWith('\n'),
  };
}

function render(data, { bom, eol, indent, closing }) {
  const text = JSON.stringify(data, null, indent).replaceAll('\n', eol) + (closing ? eol : '');
  return Buffer.concat([bom ? BOM : Buffer.alloc(0), Buffer.from(text)]);
}

// The settings of a profile: its values, its layout, and whether rewriting would change more than what was asked. `target`
// is where a linked settings file leads, so that writing keeps the link.
function readSettings(folder) {
  const file = path.join(folder, 'settings.json');
  let stats, target, bytes;
  try {
    stats = fs.statSync(file);
    if (!stats.isFile()) throw new Refusal('no settings file');
    target = fs.realpathSync(file);
    bytes = fs.readFileSync(file);
  } catch (e) {
    if (e instanceof Refusal) throw e;
    throw isMissing(e) ? new Refusal('no settings file') : new Failure('read', e);
  }
  const data = parseObject(bytes);
  if (!data) throw new Refusal('settings.json is not valid JSON');
  const form = formOf(bytes);
  return { target, mode: stats.mode & 0o777, data, form, note: render(data, form).equals(bytes) ? '' : ' reformatted' };
}

function readSaved(folder) {
  let bytes;
  try {
    bytes = fs.readFileSync(savedFile(folder));
  } catch (e) {
    throw isMissing(e) ? new Refusal('no saved value') : new Failure('read', e);
  }
  const saved = parseObject(bytes);
  // A value that contradicts itself is no value: acting on it would delete the one copy of an earlier status line.
  const complete =
    saved?.schema === 1 && ((saved.had === true && 'statusLine' in saved) || (saved.had === false && saved.statusLine === null));
  if (!complete) throw new Refusal('no saved value');
  return saved;
}

// Writes through a temporary file in the same folder, renamed in place only once it reads back as the object meant. The mode
// is set on the temporary file, so a private file does not become readable by others.
function writeJson(file, bytes, data, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { mode });
    fs.chmodSync(tmp, mode);
    if (!isDeepStrictEqual(parseObject(fs.readFileSync(tmp)), data)) throw new Refusal('write failed cause=readback');
    fs.renameSync(tmp, file);
  } catch (e) {
    throw e instanceof Refusal ? e : new Failure('write', e);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const writeSettings = ({ target, data, form, mode }) => writeJson(target, render(data, form), data, mode);

function writeSaved(folder, saved) {
  const file = savedFile(folder);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (e) {
    throw new Failure('write', e);
  }
  writeJson(file, Buffer.from(JSON.stringify(saved)), saved, 0o600);
}

// The two planners read and judge one folder, and return the step that changes it and gives its line of output.
function planApply(folder, command) {
  const settings = readSettings(folder);
  const had = Object.hasOwn(settings.data, 'statusLine');
  const earlier = had ? settings.data.statusLine : null;
  // Claude Code runs a status line of type command only, and another type is a choice this command does not overrule.
  if (isObject(earlier) && Object.hasOwn(earlier, 'type') && earlier.type !== 'command') {
    throw new Refusal('the status line is not of type command');
  }
  const current = commandOf(earlier);
  if (runs(current, command)) return () => `unchanged ${folder}`;
  // Wrapping a recorder would leave two of them, and the outer one would save the inner one as the value to go back to.
  if (current.includes(path.posix.basename(RECORDER))) throw new Refusal('wrapped by another root, run --remove first');
  // Git Bash rewrites an argument that starts with a path before a Windows program such as node receives it. The space in
  // front keeps it as typed, and the shell that runs the command skips it.
  const wrapping = current ? `${command} -- ${quoted(` ${current}`)}` : command;
  // A status line that names no type gets one.
  const statusLine = { type: 'command', ...(isObject(earlier) ? earlier : {}), command: wrapping };
  const hash = had ? createHash('sha256').update(JSON.stringify(earlier)).digest('hex').slice(0, 16) : 'none';
  return () => {
    // Saved first: a failure between the two writes leaves the settings as they were.
    writeSaved(folder, { schema: 1, had, statusLine: earlier });
    writeSettings({ ...settings, data: { ...settings.data, statusLine } });
    return `applied ${folder} saved=${hash}${settings.note}`;
  };
}

function planRemove(folder) {
  const settings = readSettings(folder);
  const saved = readSaved(folder);
  // A status line set after the recorder is the newer choice of the user, so it stays, and so does the saved value.
  if (!ANY_RECORDER.test(commandOf(settings.data.statusLine))) throw new Refusal('the status line is not the recorder');
  return () => {
    const data = { ...settings.data };
    if (saved.had) data.statusLine = saved.statusLine;
    else delete data.statusLine;
    writeSettings({ ...settings, data });
    try {
      fs.rmSync(savedFile(folder), { force: true });
    } catch (e) {
      // The status line is already back, so this must not read as a restore that failed.
      throw new Refusal(`restored, the saved file could not be deleted cause=${causeOf(e)}`);
    }
    return `removed ${folder}${settings.note}`;
  };
}

const textOf = (lines) => lines.map((line) => `${line}\n`).join('');
const outcome = (status, out = [], err = []) => ({ status, stdout: textOf(out), stderr: textOf(err) });

function refusalOf(folder, e) {
  if (!(e instanceof Refusal)) throw e;
  return `install: ${folder}: ${e.message}`;
}

// Every folder is read and judged before any is written, so one refused folder leaves all of them as they were.
function change(folders, plan) {
  const steps = [];
  const refused = [];
  const places = folders.map(savedPlace);
  folders.forEach((folder, i) => {
    try {
      const step = plan(folder);
      if (places.indexOf(places[i]) !== places.lastIndexOf(places[i])) throw new Refusal('shares its saved file with another folder');
      steps.push({ folder, step });
    } catch (e) {
      refused.push(refusalOf(folder, e));
    }
  });
  if (refused.length) return outcome(1, [], refused);
  const lines = [];
  for (const { folder, step } of steps) {
    try {
      lines.push(step());
    } catch (e) {
      return outcome(1, lines, [refusalOf(folder, e)]);
    }
  }
  return outcome(0, lines);
}

// In a linked worktree `.git` is a file. Such a worktree is removed once its work is done, and the status line of every
// session would then name a file that is gone.
const isLinkedWorktree = (root) => fs.statSync(path.join(root, '.git'), { throwIfNoEntry: false })?.isFile() === true;

// Each of the three takes the Kaizen root the recorder is named in, and returns { status, stdout, stderr }.
export function apply({ root, folders }) {
  const refuse = (words) => outcome(1, [], [`install: ${words}`]);
  if (cannotCarry(root)) return refuse('the path of the checkout holds a character a status line cannot carry');
  if (isLinkedWorktree(root)) return refuse('run --apply from the main checkout');
  if (!isRegularFile(path.join(root, RECORDER))) return refuse('the recorder file is missing');
  const command = recorderCommand(root);
  return change(folders, (folder) => planApply(folder, command));
}

export const remove = ({ folders }) => change(folders, planRemove);

export function check({ root, folders }) {
  const command = recorderCommand(root);
  const installed = isRegularFile(path.join(root, RECORDER));
  const failing = [];
  const notApplied = (folder) => `install: ${folder}: not applied`;
  for (const folder of folders) {
    try {
      const { statusLine } = readSettings(folder).data;
      const applied = statusLine?.type === 'command' && runs(commandOf(statusLine), command);
      if (!applied || !installed) failing.push(notApplied(folder));
    } catch (e) {
      // A folder with no usable settings file runs no recorder; a read that failed says so, since the folder may be fine.
      const line = refusalOf(folder, e);
      failing.push(e instanceof Failure ? line : notApplied(folder));
    }
  }
  return failing.length ? outcome(1, [], failing) : outcome(0, [`USAGE RECORDER OK profiles=${folders.length}`]);
}

const MODES = { '--apply': apply, '--remove': remove, '--check': check };

function main([mode, ...folders]) {
  const run = Object.hasOwn(MODES, mode) ? MODES[mode] : null;
  if (!run || !folders.length || folders.some((folder) => !folder || folder.startsWith('--'))) {
    process.stderr.write(`install: ${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    // The real path gives one spelling of the root, however the path of the program was typed.
    const root = fs.realpathSync.native(fileURLToPath(new URL('../..', import.meta.url)));
    const { status, stdout, stderr } = run({ root: path.resolve(root), folders });
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    process.exitCode = status;
  } catch (e) {
    // The message of an unforeseen error can hold a path or a value of the settings, so only its code is printed.
    process.stderr.write(`install: failed cause=${causeOf(e)}\n`);
    process.exitCode = 1;
  }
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

if (isProgram(process.argv[1])) main(process.argv.slice(2));
