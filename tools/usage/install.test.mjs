// Tests of the command that sets the usage recorder as the status line of a profile. Every profile and every Kaizen root is a
// scratch folder, so no real settings file is read or written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findBash } from '../audit-packet/audit-packet.mjs';
import { apply, check, remove } from './install.mjs';

const COMMAND = fileURLToPath(new URL('./install.mjs', import.meta.url));
const USAGE_LINE = 'install: usage: --apply|--remove|--check <config folder>...\n';
// Stands for the recorder in a scratch root: it prints the arguments the shell handed it.
const STUB = 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n';

function scratch(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-recorder-setup-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A scratch Kaizen root. The space in its name needs the quotes around the recorder path.
function kaizen(t) {
  const root = path.join(scratch(t), 'kaizen root');
  fs.mkdirSync(path.join(root, 'tools', 'usage'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, 'tools', 'usage', 'record-statusline.mjs'), STUB);
  return root;
}

const usual = (value) => `${JSON.stringify(value, null, 2)}\n`;

function profile(t, value = {}, text = usual(value)) {
  const dir = scratch(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), text);
  return dir;
}

const settingsFile = (dir) => path.join(dir, 'settings.json');
const savedFile = (dir) => path.join(dir, 'kaizen', 'state', 'statusline-before.json');
const bytesOf = (dir) => fs.readFileSync(settingsFile(dir));
const settingsOf = (dir) => JSON.parse(bytesOf(dir).toString('utf8').replace(/^\ufeff/, ''));
const savedOf = (dir) => JSON.parse(fs.readFileSync(savedFile(dir), 'utf8'));
const lineOf = (root) => `node "${root.split(path.sep).join('/')}/tools/usage/record-statusline.mjs"`;
const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

const done = (...lines) => ({ status: 0, stdout: lines.map((l) => `${l}\n`).join(''), stderr: '' });
const refused = (...lines) => ({ status: 1, stdout: '', stderr: lines.map((l) => `install: ${l}\n`).join('') });

// Runs a status line command the way Claude Code does, in a POSIX shell, and returns what the recorder received.
function argumentsOf(command) {
  const r = spawnSync(command, { shell: findBash() ?? true, timeout: 60000 });
  assert.equal(r.status, 0, r.stderr.toString());
  return JSON.parse(r.stdout.toString());
}

test('apply_wraps_the_earlier_status_line', (t) => {
  const root = kaizen(t);
  const command = `bash "/a b/line.sh" --label 'it''s' "$HOME" \\ \`x\``;
  const earlier = { type: 'command', command, padding: 0, extra: { keep: [1] } };
  const dir = profile(t, { env: { TOKEN: 'secret-value' }, statusLine: earlier, model: 'opus' });
  const r = apply({ root, folders: [dir] });
  assert.deepEqual(r, done(`applied ${dir} saved=${hashOf(earlier)}`));
  const settings = settingsOf(dir);
  assert.deepEqual(Object.keys(settings), ['env', 'statusLine', 'model']);
  assert.deepEqual(Object.keys(settings.statusLine), ['type', 'command', 'padding', 'extra']);
  assert.deepEqual({ ...settings.statusLine, command }, earlier);
  assert.ok(settings.statusLine.command.startsWith(`${lineOf(root)} -- '`), settings.statusLine.command);
  // The space in front keeps Git Bash from rewriting a command that starts with a path; a shell runs it the same.
  assert.deepEqual(argumentsOf(settings.statusLine.command), ['--', ` ${command}`]);
  // Nothing of the settings but the earlier status line is copied or printed.
  assert.deepEqual(savedOf(dir), { schema: 1, had: true, statusLine: earlier });
  assert.equal(fs.readFileSync(savedFile(dir), 'utf8').includes('secret-value'), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['kaizen', 'settings.json']);
  assert.deepEqual(fs.readdirSync(path.dirname(savedFile(dir))), ['statusline-before.json']);
});

test('apply_on_a_profile_without_a_status_line_sets_the_recorder', (t) => {
  const root = kaizen(t);
  const dir = profile(t, { model: 'opus' });
  assert.deepEqual(apply({ root, folders: [dir] }), done(`applied ${dir} saved=none`));
  assert.equal(bytesOf(dir).toString(), usual({ model: 'opus', statusLine: { type: 'command', command: lineOf(root) } }));
  assert.deepEqual(savedOf(dir), { schema: 1, had: false, statusLine: null });
  assert.deepEqual(argumentsOf(settingsOf(dir).statusLine.command), []);
  // A status line with no command has nothing to wrap, and keeps its other keys.
  for (const earlier of [{ type: 'command', padding: 1 }, { type: 'command', command: '' }]) {
    const other = profile(t, { statusLine: earlier });
    assert.equal(apply({ root, folders: [other] }).status, 0);
    assert.deepEqual(settingsOf(other).statusLine, { ...earlier, command: lineOf(root) });
  }
});

test('apply_twice_changes_nothing_the_second_time', (t) => {
  const root = kaizen(t);
  const wrapped = profile(t, { statusLine: { type: 'command', command: 'echo one' } });
  const bare = profile(t);
  const folders = [wrapped, bare];
  assert.equal(apply({ root, folders }).status, 0);
  const before = folders.map((dir) => [bytesOf(dir), fs.readFileSync(savedFile(dir))]);
  assert.deepEqual(apply({ root, folders }), done(`unchanged ${wrapped}`, `unchanged ${bare}`));
  assert.deepEqual(folders.map((dir) => [bytesOf(dir), fs.readFileSync(savedFile(dir))]), before);
});

test('apply_then_remove_restores_the_file_byte_for_byte', (t) => {
  const root = kaizen(t);
  const value = { model: 'opus', statusLine: { type: 'command', command: "printf 'a b'", padding: 0 }, env: { NOTE: 'a\nb é' } };
  const bare = { model: 'opus', permissions: { allow: [] } };
  const texts = [value, bare].flatMap((v) => [
    usual(v),
    usual(v).replaceAll('\n', '\r\n'),
    JSON.stringify(v, null, 4),
    `${JSON.stringify(v, null, '\t')}\n`,
    JSON.stringify(v),
    `\ufeff${usual(v)}`,
  ]);
  texts.push('{}\n', usual({ statusLine: null }));
  for (const text of texts) {
    const dir = profile(t, undefined, text);
    const applied = apply({ root, folders: [dir] });
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(applied.stdout.includes('reformatted'), false, text);
    assert.notEqual(bytesOf(dir).toString(), text);
    assert.deepEqual(remove({ root, folders: [dir] }), done(`removed ${dir}`), text);
    assert.deepEqual(bytesOf(dir), Buffer.from(text), text);
    assert.equal(fs.existsSync(savedFile(dir)), false);
  }
});

test('remove_without_a_saved_value_is_refused', (t) => {
  const root = kaizen(t);
  const applied = profile(t, { statusLine: { type: 'command', command: 'echo one' } });
  apply({ root, folders: [applied] });
  const byHand = profile(t, { statusLine: { type: 'command', command: lineOf(root) } });
  const before = [bytesOf(applied), bytesOf(byHand)];
  assert.deepEqual(remove({ root, folders: [applied, byHand] }), refused(`${byHand}: no saved value`));
  // One refused folder leaves every folder as it was.
  assert.deepEqual([bytesOf(applied), bytesOf(byHand)], before);
  assert.equal(fs.existsSync(savedFile(applied)), true);
  // A saved file that does not hold a saved value counts as none.
  for (const text of ['not json', '{"schema":2,"had":false,"statusLine":null}', '{"schema":1,"had":true}']) {
    fs.writeFileSync(savedFile(applied), text);
    assert.deepEqual(remove({ root, folders: [applied] }), refused(`${applied}: no saved value`), text);
    assert.deepEqual(bytesOf(applied), before[0]);
  }
});

test('check_passes_on_two_applied_folders', (t) => {
  const root = kaizen(t);
  const folders = [profile(t, { statusLine: { type: 'command', command: 'echo one' } }), profile(t)];
  apply({ root, folders });
  const before = folders.map(bytesOf);
  assert.deepEqual(check({ root, folders }), done('USAGE RECORDER OK profiles=2'));
  assert.deepEqual(folders.map(bytesOf), before);
});

test('check_fails_naming_the_folder_that_is_not_applied', (t) => {
  const root = kaizen(t);
  const good = profile(t);
  apply({ root, folders: [good] });
  const plain = profile(t, { statusLine: { type: 'command', command: 'echo one' } });
  const broken = profile(t, undefined, '{');
  const missing = path.join(good, 'missing');
  assert.deepEqual(check({ root, folders: [good, plain] }), refused(`${plain}: not applied`));
  assert.deepEqual(
    check({ root, folders: [plain, good, broken, missing] }),
    refused(`${plain}: not applied`, `${broken}: not applied`, `${missing}: not applied`),
  );
  // A status line that names a recorder which is not there records nothing.
  fs.rmSync(path.join(root, 'tools', 'usage', 'record-statusline.mjs'));
  assert.deepEqual(check({ root, folders: [good] }), refused(`${good}: not applied`));
});

test('a_broken_settings_file_is_refused_and_left_as_it_was', (t) => {
  const root = kaizen(t);
  const good = profile(t);
  const goodBytes = bytesOf(good);
  const texts = ['{ "statusLine": ', '', '[]', '"text"', 'null', '{"a":1,}', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])];
  for (const text of texts) {
    const dir = profile(t, undefined, text);
    for (const run of [apply, remove]) {
      const r = run({ root, folders: [dir] });
      assert.deepEqual(r, refused(`${dir}: settings.json is not valid JSON`), String(text));
    }
    assert.deepEqual(apply({ root, folders: [good, dir] }), refused(`${dir}: settings.json is not valid JSON`));
    assert.deepEqual(bytesOf(dir), Buffer.from(text));
    assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  }
  const empty = scratch(t);
  const nested = scratch(t);
  fs.mkdirSync(settingsFile(nested));
  const missing = path.join(empty, 'missing');
  const folders = [good, empty, nested, missing, settingsFile(good)];
  const none = folders.slice(1).map((dir) => `${dir}: no settings file`);
  assert.deepEqual(apply({ root, folders }), refused(...none));
  assert.deepEqual(remove({ root, folders: folders.slice(1) }), refused(...none));
  assert.equal(fs.existsSync(missing), false);
  assert.deepEqual(bytesOf(good), goodBytes);
  assert.deepEqual(fs.readdirSync(good), ['settings.json']);
});

test('apply_is_refused_from_a_linked_worktree', (t) => {
  const root = kaizen(t);
  const dir = profile(t);
  apply({ root, folders: [dir] });
  const other = profile(t);
  const bytes = bytesOf(other);
  fs.rmSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: elsewhere\n');
  assert.deepEqual(apply({ root, folders: [other] }), refused('run --apply from the main checkout'));
  assert.deepEqual(bytesOf(other), bytes);
  assert.deepEqual(fs.readdirSync(other), ['settings.json']);
  // Looking and undoing are safe from any root.
  assert.deepEqual(check({ root, folders: [dir] }), done('USAGE RECORDER OK profiles=1'));
  assert.deepEqual(remove({ root, folders: [dir] }), done(`removed ${dir}`));
  fs.rmSync(path.join(root, '.git'));
  assert.equal(apply({ root, folders: [other] }).status, 0);
});

test('a_recorder_of_another_root_is_not_wrapped_again_and_can_be_removed', (t) => {
  const first = kaizen(t);
  const second = kaizen(t);
  const text = usual({ statusLine: { type: 'command', command: 'echo one' } });
  const dir = profile(t, undefined, text);
  apply({ root: first, folders: [dir] });
  const before = bytesOf(dir);
  assert.deepEqual(apply({ root: second, folders: [dir] }), refused(`${dir}: wrapped by another root, run --remove first`));
  assert.deepEqual(check({ root: second, folders: [dir] }), refused(`${dir}: not applied`));
  assert.deepEqual(bytesOf(dir), before);
  assert.deepEqual(remove({ root: second, folders: [dir] }), done(`removed ${dir}`));
  assert.equal(bytesOf(dir).toString(), text);
});

test('remove_keeps_a_status_line_changed_since_apply', (t) => {
  const root = kaizen(t);
  for (const changed of [{ type: 'command', command: 'echo mine' }, { type: 'command' }, undefined]) {
    const dir = profile(t, { statusLine: { type: 'command', command: 'echo one' } });
    apply({ root, folders: [dir] });
    const saved = fs.readFileSync(savedFile(dir));
    fs.writeFileSync(settingsFile(dir), usual({ statusLine: changed }));
    const bytes = bytesOf(dir);
    assert.deepEqual(remove({ root, folders: [dir] }), refused(`${dir}: the status line is not the recorder`));
    assert.deepEqual(bytesOf(dir), bytes);
    assert.deepEqual(fs.readFileSync(savedFile(dir)), saved);
  }
});

test('an_unusual_form_is_rewritten_and_said_so', (t) => {
  const root = kaizen(t);
  const dir = profile(t, undefined, '{ "model": "opus" }\n');
  assert.deepEqual(apply({ root, folders: [dir] }), done(`applied ${dir} saved=none reformatted`));
  assert.equal(settingsOf(dir).model, 'opus');
  assert.deepEqual(remove({ root, folders: [dir] }), done(`removed ${dir}`));
  assert.deepEqual(settingsOf(dir), { model: 'opus' });
  // The same is said when the file takes an unusual form between the two commands.
  apply({ root, folders: [dir] });
  fs.writeFileSync(settingsFile(dir), `${JSON.stringify(settingsOf(dir), null, 2)}\n\n`);
  assert.deepEqual(remove({ root, folders: [dir] }), done(`removed ${dir} reformatted`));
});

test('a_failed_read_or_write_leaves_the_settings_as_they_were', (t) => {
  const root = kaizen(t);
  const dir = profile(t, { statusLine: { type: 'command', command: 'echo one' } });
  const bytes = bytesOf(dir);
  const { readFileSync, renameSync } = fs;
  const failure = (code) => Object.assign(new Error(`failed on ${dir}`), { code });
  const intact = () => {
    assert.deepEqual(readFileSync(settingsFile(dir)), bytes);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name !== 'kaizen'), ['settings.json']);
  };
  const attempt = (method, fake) => {
    const mock = t.mock.method(fs, method, fake);
    try {
      return apply({ root, folders: [dir] });
    } finally {
      mock.mock.restore();
    }
  };
  for (const [code, cause] of [['EACCES', 'EACCES'], ['bad code', 'other'], [dir, 'other']]) {
    const read = attempt('readFileSync', (file, ...rest) => {
      if (String(file).endsWith('settings.json')) throw failure(code);
      return readFileSync(file, ...rest);
    });
    assert.deepEqual(read, refused(`${dir}: read failed cause=${cause}`));
    intact();
    const written = attempt('renameSync', (from, to) => {
      if (String(to).endsWith('settings.json')) throw failure(code);
      return renameSync(from, to);
    });
    assert.deepEqual(written, refused(`${dir}: write failed cause=${cause}`));
    intact();
  }
  // A temporary file that does not read back as what was meant never takes the place of the file.
  for (const name of ['settings.json', 'statusline-before.json']) {
    fs.rmSync(path.join(dir, 'kaizen'), { recursive: true, force: true });
    const r = attempt('readFileSync', (file, ...rest) => {
      const tmp = String(file).endsWith('.tmp') && path.basename(String(file)).startsWith(name);
      return tmp ? Buffer.from('{"half":') : readFileSync(file, ...rest);
    });
    assert.deepEqual(r, refused(`${dir}: write failed cause=readback`));
    intact();
    assert.deepEqual(fs.readdirSync(path.dirname(savedFile(dir))).filter((f) => f.endsWith('.tmp')), []);
  }
  // A file where the folder of the saved value goes.
  fs.rmSync(path.join(dir, 'kaizen'), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, 'kaizen'), 'a file where the folder goes');
  const blocked = apply({ root, folders: [dir] });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /^install: .+: write failed cause=[A-Z0-9_]+\n$/);
  assert.deepEqual(bytesOf(dir), bytes);
});

test('a_linked_settings_file_stays_a_link', (t) => {
  const root = kaizen(t);
  const text = usual({ model: 'opus' });
  const target = path.join(scratch(t), 'shared.json');
  fs.writeFileSync(target, text);
  const dir = scratch(t);
  try {
    fs.symlinkSync(target, settingsFile(dir), 'file');
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    t.skip('this account cannot create a file link');
    return;
  }
  assert.equal(apply({ root, folders: [dir] }).status, 0);
  assert.equal(fs.lstatSync(settingsFile(dir)).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).statusLine.command, lineOf(root));
  assert.equal(remove({ root, folders: [dir] }).status, 0);
  assert.equal(fs.lstatSync(settingsFile(dir)).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, 'utf8'), text);
});

test('apply_adds_the_type_a_status_line_lacks', (t) => {
  const root = kaizen(t);
  for (const earlier of [{ command: 'echo one', padding: 2 }, { padding: 1 }, {}]) {
    const text = usual({ statusLine: earlier });
    const dir = profile(t, undefined, text);
    assert.deepEqual(apply({ root, folders: [dir] }), done(`applied ${dir} saved=${hashOf(earlier)}`));
    assert.equal(settingsOf(dir).statusLine.type, 'command', text);
    assert.deepEqual(check({ root, folders: [dir] }), done('USAGE RECORDER OK profiles=1'));
    // The saved value is the earlier one, without the type it did not have.
    assert.deepEqual(savedOf(dir).statusLine, earlier);
    assert.deepEqual(remove({ root, folders: [dir] }), done(`removed ${dir}`));
    assert.equal(bytesOf(dir).toString(), text);
  }
});

test('check_fails_a_status_line_whose_type_is_not_command', (t) => {
  const root = kaizen(t);
  const dir = profile(t);
  apply({ root, folders: [dir] });
  const { command } = settingsOf(dir).statusLine;
  for (const statusLine of [{ command }, { type: 'static', command }, { type: null, command }]) {
    fs.writeFileSync(settingsFile(dir), usual({ statusLine }));
    assert.deepEqual(check({ root, folders: [dir] }), refused(`${dir}: not applied`), String(statusLine.type));
  }
  fs.writeFileSync(settingsFile(dir), usual({ statusLine: { type: 'command', command } }));
  assert.deepEqual(check({ root, folders: [dir] }), done('USAGE RECORDER OK profiles=1'));
});

const NO_GIT_BASH = process.platform !== 'win32' ? 'Git Bash rewrites arguments on Windows only' : !findBash() && 'no Git Bash found';

test('a_wrapped_command_reaches_its_shell_unchanged_through_git_bash', { skip: NO_GIT_BASH }, (t) => {
  // The real recorder of this checkout, behind a scratch root: apply would refuse the checkout itself when it is a worktree.
  const root = kaizen(t);
  const real = new URL('./record-statusline.mjs', import.meta.url).href;
  fs.writeFileSync(path.join(root, 'tools', 'usage', 'record-statusline.mjs'), `await import(${JSON.stringify(real)});\n`);
  const input = JSON.stringify({ session_id: 'abc', rate_limits: { five_hour: { used_percentage: 1, resets_at: 4070908800 } } });
  for (const command of [
    '/usr/bin/env bash ~/line.sh a b',
    '/usr/bin/env echo --x=/usr/y',
    '/usr/bin/env echo /a:/b',
    'PATH=/usr/bin:/bin echo ok',
  ]) {
    const dir = profile(t, { statusLine: { type: 'command', command } });
    fs.writeFileSync(path.join(dir, 'line.sh'), 'echo "LINE:$#:$*"\n');
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir };
    // Either of these would switch the rewriting off and prove nothing.
    delete env.MSYS_NO_PATHCONV;
    delete env.MSYS2_ARG_CONV_EXCL;
    const run = (line) => {
      const r = spawnSync(line, { shell: findBash(), input, env, timeout: 60000 });
      return { status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const direct = run(command);
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(apply({ root, folders: [dir] }).status, 0);
    assert.deepEqual(run(settingsOf(dir).statusLine.command), direct, command);
    assert.deepEqual(check({ root, folders: [dir] }), done('USAGE RECORDER OK profiles=1'));
    assert.equal(fs.existsSync(path.join(dir, 'kaizen', 'state', 'usage-claude.json')), true);
  }
});

// Makes one folder of a profile lead to a folder another profile leads to as well.
function share(folders, ...parts) {
  const shared = path.join(path.dirname(folders[0]), `${path.basename(folders[0])}-shared`);
  fs.mkdirSync(shared);
  for (const dir of folders) {
    fs.mkdirSync(path.dirname(path.join(dir, ...parts)), { recursive: true });
    fs.symlinkSync(shared, path.join(dir, ...parts), 'junction');
  }
  return shared;
}

test('folders_that_share_a_saved_file_are_refused', (t) => {
  const root = kaizen(t);
  const shares = (dir) => `${dir}: shares its saved file with another folder`;
  // The whole state folder is shared, or a folder above it where the state folder is still to be made.
  for (const parts of [['kaizen', 'state'], ['kaizen']]) {
    const folders = ['echo A', 'echo B'].map((command) => profile(t, { statusLine: { type: 'command', command } }));
    const shared = share(folders, ...parts);
    t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
    const before = folders.map(bytesOf);
    assert.deepEqual(apply({ root, folders }), refused(...folders.map(shares)));
    assert.deepEqual(folders.map(bytesOf), before);
    assert.deepEqual(fs.readdirSync(shared), []);
    for (const dir of folders) assert.equal(apply({ root, folders: [dir] }).status, 0);
    const applied = folders.map(bytesOf);
    assert.deepEqual(remove({ root, folders }), refused(...folders.map(shares)));
    assert.deepEqual(folders.map(bytesOf), applied);
  }
  const twice = profile(t);
  assert.deepEqual(apply({ root, folders: [twice, `${twice}${path.sep}.`] }), refused(shares(twice), shares(`${twice}${path.sep}.`)));
  assert.deepEqual(fs.readdirSync(twice), ['settings.json']);
});

test('a_saved_file_that_contradicts_itself_counts_as_none', (t) => {
  const root = kaizen(t);
  const dir = profile(t, { statusLine: { type: 'command', command: 'echo one' } });
  apply({ root, folders: [dir] });
  const bytes = bytesOf(dir);
  const value = '{"type":"command","command":"echo one"}';
  for (const text of [`{"schema":1,"had":false,"statusLine":${value}}`, '{"schema":1,"had":false}', '{"schema":1,"had":true}']) {
    fs.writeFileSync(savedFile(dir), text);
    assert.deepEqual(remove({ root, folders: [dir] }), refused(`${dir}: no saved value`), text);
    assert.deepEqual(bytesOf(dir), bytes);
    assert.equal(fs.readFileSync(savedFile(dir), 'utf8'), text);
  }
});

test('a_root_a_status_line_cannot_carry_is_refused_before_any_folder_is_read', (t) => {
  const base = scratch(t);
  const names = ['a"b', 'a$b', 'a`b', 'a\nb', 'a\rb'];
  // Where a backslash separates folders it is no part of a name.
  if (path.sep === '/') names.push('a\\b');
  const missing = path.join(base, 'missing');
  for (const name of names) {
    assert.deepEqual(
      apply({ root: path.join(base, name), folders: [missing] }),
      refused('the path of the checkout holds a character a status line cannot carry'),
      JSON.stringify(name),
    );
  }
});

test('a_saved_file_that_cannot_be_deleted_is_not_told_as_a_failed_restore', (t) => {
  const root = kaizen(t);
  const text = usual({ statusLine: { type: 'command', command: 'echo one' } });
  const dir = profile(t, undefined, text);
  apply({ root, folders: [dir] });
  const { rmSync } = fs;
  const mock = t.mock.method(fs, 'rmSync', (file, ...rest) => {
    if (String(file) === savedFile(dir)) throw Object.assign(new Error(`locked ${file}`), { code: 'EPERM' });
    return rmSync(file, ...rest);
  });
  const r = remove({ root, folders: [dir] });
  mock.mock.restore();
  assert.deepEqual(r, refused(`${dir}: restored, the saved file could not be deleted cause=EPERM`));
  assert.equal(bytesOf(dir).toString(), text);
  assert.equal(fs.existsSync(savedFile(dir)), true);
});

test('a_status_line_of_another_type_is_refused', (t) => {
  const root = kaizen(t);
  const good = profile(t);
  const goodBytes = bytesOf(good);
  for (const type of ['static', null, '']) {
    const dir = profile(t, { statusLine: { type, command: 'echo one' } });
    const bytes = bytesOf(dir);
    assert.deepEqual(apply({ root, folders: [good, dir] }), refused(`${dir}: the status line is not of type command`), String(type));
    assert.deepEqual(bytesOf(dir), bytes);
    assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  }
  assert.deepEqual(bytesOf(good), goodBytes);
});

test('a_command_that_only_starts_like_the_recorder_is_not_applied', (t) => {
  const root = kaizen(t);
  const recorder = lineOf(root);
  for (const command of [`${recorder}.old`, `${recorder} extra`, `${recorder} --`, `${recorder}|cat`]) {
    const dir = profile(t, { statusLine: { type: 'command', command } });
    const bytes = bytesOf(dir);
    assert.deepEqual(check({ root, folders: [dir] }), refused(`${dir}: not applied`), command);
    assert.deepEqual(apply({ root, folders: [dir] }), refused(`${dir}: wrapped by another root, run --remove first`), command);
    assert.deepEqual(bytesOf(dir), bytes);
  }
  for (const command of [recorder, `${recorder} -- ' echo one'`]) {
    const dir = profile(t, { statusLine: { type: 'command', command } });
    assert.deepEqual(check({ root, folders: [dir] }), done('USAGE RECORDER OK profiles=1'), command);
    assert.deepEqual(apply({ root, folders: [dir] }), done(`unchanged ${dir}`), command);
  }
});

test('a_recorder_that_is_no_file_fails_apply_and_check', (t) => {
  const root = kaizen(t);
  const recorder = path.join(root, 'tools', 'usage', 'record-statusline.mjs');
  const applied = profile(t);
  apply({ root, folders: [applied] });
  const missing = path.join(applied, 'missing');
  for (const make of [() => {}, () => fs.mkdirSync(recorder)]) {
    fs.rmSync(recorder, { recursive: true, force: true });
    make();
    assert.deepEqual(apply({ root, folders: [missing] }), refused('the recorder file is missing'));
    assert.deepEqual(check({ root, folders: [applied] }), refused(`${applied}: not applied`));
  }
});

test('the_program_names_the_root_it_runs_from', (t) => {
  const root = kaizen(t);
  const script = path.join(root, 'tools', 'usage', 'install.mjs');
  fs.copyFileSync(COMMAND, script);
  const dir = profile(t);
  const run = (args, started = script) => {
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir };
    const r = spawnSync(process.execPath, [started, ...args], { cwd: path.dirname(dir), env, timeout: 60000 });
    return { status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };
  for (const args of [[], ['--apply'], [dir], ['--set', dir], ['--apply', dir, '--check'], ['--check', '']]) {
    assert.deepEqual(run(args), { status: 2, stdout: '', stderr: USAGE_LINE }, args.join(' '));
  }
  // Folders are named in the messages as they were typed.
  const typed = path.basename(dir);
  assert.deepEqual(run(['--apply', typed]), done(`applied ${typed} saved=none`));
  assert.equal(settingsOf(dir).statusLine.command, lineOf(root));
  // Another spelling of the path of the program starts it and names the same root.
  const link = path.join(scratch(t), 'link');
  fs.symlinkSync(path.join(root, 'tools'), link, 'junction');
  const linked = path.join(link, 'usage', 'install.mjs');
  assert.deepEqual(run(['--check', dir], linked), done('USAGE RECORDER OK profiles=1'));
  assert.deepEqual(run(['--remove', dir]), done(`removed ${dir}`));
  assert.deepEqual(run(['--check', dir]), refused(`${dir}: not applied`));
});
