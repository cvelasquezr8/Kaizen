// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers the overlay output style and the migration of a hand-built profile.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { atHome, write, json, fakeRoot, sharedRoot, profile, cli, stamp, snap, without, SKILL, SETTINGS, settingsText, yes, manifestOf, snippetHooks, overlay, withOverlay, uninstallYes, fragment, settingsOf, OTHER, tailOf, commandsOf, makeStep, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);
const step = makeStep((url) => import(url));

// ---- overlay output style ----
const styleFile = (name) => `---\r\nname: ${name}\r\ndescription: a style\r\n---\r\nbody\r\n`;
const onlyStyle = (name) => ({ 'output-styles/terse.md': styleFile(name), 'output-styles/deep/more.md': null });

test('[style] the overlay settings.json fragment names the style; any other key is reported and ignored', async () => {
  const root = sharedRoot({ doctor: 'real' });
  const { target } = profile();
  write(`${target}/settings.json`, settingsText({ theme: 'dark' }));
  const dir = overlay(fragment({ outputStyle: 'Fancy', theme: 'light', model: 'x' }));
  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(settingsOf(target).outputStyle, 'Fancy');
  assert.equal(settingsOf(target).theme, 'dark');
  assert.ok(!('model' in settingsOf(target)));
  assert.match(r.out, /^ignore settings key theme$/m);
  assert.match(r.out, /^ignore settings key model$/m);
  assert.doesNotMatch(r.out, /ignore settings key outputStyle/);
  assert.match(r.out, new RegExp(`^backup settings\\.json -> kaizen/backups/${stamp(0)}/settings\\.json$`, 'm'));
  assert.deepEqual(manifestOf(target).outputStyle, { value: 'Fancy', hadPrevious: false, previous: null });
  assert.ok(!('settings.json' in manifestOf(target).files));
});

test('[style] without a fragment, the name: of the only output-styles/*.md names the style; the fragment wins', async () => {
  for (const [extra, want] of [[onlyStyle('Terse'), 'Terse'], [{ ...onlyStyle('Terse'), ...fragment({ outputStyle: 'Fancy' }) }, 'Fancy'],
    [{ ...onlyStyle('Terse'), 'output-styles/deep/more.md': styleFile('Deep') }, 'Terse']]) {
    const root = sharedRoot();
    const { target } = profile();
    assert.equal((await step(root, withOverlay(target, overlay(extra)), 0)).code, 0);
    assert.equal(settingsOf(target).outputStyle, want);
    assert.equal(manifestOf(target).outputStyle.value, want);
  }
  // Two styles side by side and no style file: no style is named.
  for (const extra of [{ 'output-styles/other.md': styleFile('Other'), 'output-styles/terse.md': styleFile('Terse'), 'output-styles/deep/more.md': null }, { 'output-styles/terse.md': null, 'output-styles/deep/more.md': null }]) {
    const root = sharedRoot();
    const { target } = profile();
    assert.equal((await step(root, withOverlay(target, overlay(extra)), 0)).code, 0);
    assert.ok(!('outputStyle' in settingsOf(target)) && !('outputStyle' in manifestOf(target)), JSON.stringify(Object.keys(extra)));
  }
});

test('[style] uninstall restores the previous value, or deletes the key and the settings.json the install created', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/settings.json`, settingsText({ ...SETTINGS, outputStyle: 'Mine' }));
  const pre = snap(home);
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  assert.deepEqual(manifestOf(target).outputStyle, { value: 'Terse', hadPrevious: true, previous: 'Mine' });
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(settingsOf(target), { ...SETTINGS, outputStyle: 'Mine' });
  assert.deepEqual(without(snap(home), '.claude/kaizen'), pre);

  const fresh = profile();
  assert.equal((await step(root, withOverlay(fresh.target, dir), 0)).code, 0);
  assert.equal((await step(root, uninstallYes(fresh.target), 5)).code, 0);
  assert.ok(!fs.existsSync(`${fresh.target}/settings.json`));
  const other = profile();
  write(`${other.target}/settings.json`, settingsText({ theme: 'dark' }));
  assert.equal((await step(root, withOverlay(other.target, dir), 0)).code, 0);
  assert.equal((await step(root, uninstallYes(other.target), 5)).code, 0);
  assert.deepEqual(settingsOf(other.target), { theme: 'dark' });
});

test('[style] a rerun with no change makes no write, and a plain rerun keeps the style and its record', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  atHome(home);
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  const record = manifestOf(target).outputStyle;
  const before = snap(home, true);
  const again = await step(root, withOverlay(target, dir), 5);
  assert.equal(again.code, 0, again.out + again.err);
  assert.doesNotMatch(again.out, /^(write|replace|backup|remove|set) /m);
  assert.deepEqual(snap(home, true), before);
  const plain = await step(root, yes(target), 9);
  assert.equal(plain.code, 0, plain.out + plain.err);
  assert.equal(settingsOf(target).outputStyle, 'Terse');
  assert.deepEqual(manifestOf(target).outputStyle, record);
  assert.deepEqual(snap(home, true), before);
});

test('[style] a changed overlay style replaces ours but keeps the first previous value; one already set is not recorded', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText({ outputStyle: 'Mine' }));
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${dir}/output-styles/terse.md`, styleFile('Terser'));
  assert.equal((await step(root, withOverlay(target, dir), 3)).code, 0);
  assert.equal(settingsOf(target).outputStyle, 'Terser');
  assert.deepEqual(manifestOf(target).outputStyle, { value: 'Terser', hadPrevious: true, previous: 'Mine' });

  const same = profile();
  write(`${same.target}/settings.json`, settingsText({ outputStyle: 'Terse' }));
  const r = await step(root, withOverlay(same.target, overlay(onlyStyle('Terse'))), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /^set outputStyle/m);
  assert.ok(!('outputStyle' in manifestOf(same.target)));
});

test('[style] an outputStyle the owner changed is kept by a rerun and by uninstall, and reported', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${target}/settings.json`, settingsText({ ...settingsOf(target), outputStyle: 'Owner' }));
  const r = await step(root, withOverlay(target, dir), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^keep owner-edited outputStyle$/m);
  assert.equal(settingsOf(target).outputStyle, 'Owner');
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.match(u.out, /^keep owner-edited outputStyle$/m);
  assert.deepEqual(settingsOf(target), { outputStyle: 'Owner' });
});

test('[style] an overlay run that names no style puts the old value back and drops the record, or keeps what the owner changed', async () => {
  const root = sharedRoot();
  const named = overlay(onlyStyle('Terse'));
  for (const [owner, want, line] of [[null, 'Mine', /^restore outputStyle Mine$/m], ['Owner', 'Owner', /^keep owner-edited outputStyle$/m]]) {
    const { target } = profile();
    write(`${target}/settings.json`, settingsText({ outputStyle: 'Mine' }));
    assert.equal((await step(root, withOverlay(target, named), 0)).code, 0);
    if (owner) write(`${target}/settings.json`, settingsText({ ...settingsOf(target), outputStyle: owner }));
    fs.rmSync(`${named}/output-styles/terse.md`);
    const r = await step(root, withOverlay(target, named), 3);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, line);
    assert.equal(settingsOf(target).outputStyle, want);
    assert.ok(!('outputStyle' in manifestOf(target)));
    write(`${named}/output-styles/terse.md`, styleFile('Terse'));
  }
  // No overlay without a style and no record: nothing to revert; a plain run keeps the record (tested above).
  const { target } = profile();
  const bare = { 'output-styles/terse.md': null, 'output-styles/deep/more.md': null };
  assert.equal((await step(root, withOverlay(target, overlay(bare)), 0)).code, 0);
  assert.doesNotMatch((await step(root, withOverlay(target, overlay(bare)), 3)).out, /outputStyle/);
});

test('[style C1] a previous outputStyle that is not a string comes back exactly after uninstall', async () => {
  const root = sharedRoot();
  const dir = overlay(onlyStyle('Terse'));
  for (const previous of [null, 5, {}, ['a'], false]) {
    const { target } = profile();
    const original = { outputStyle: previous, theme: 'dark' };
    write(`${target}/settings.json`, settingsText(original));
    assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
    assert.deepEqual(manifestOf(target).outputStyle, { value: 'Terse', hadPrevious: true, previous });
    assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
    assert.deepEqual(settingsOf(target), original, JSON.stringify(previous));
  }
  // An old record (previous without hadPrevious) is read as before: null means there was none.
  const { target } = profile();
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${target}/kaizen/manifest.json`, `${JSON.stringify({ ...manifestOf(target), outputStyle: { value: 'Terse', previous: null } }, null, 2)}\n`);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.ok(!fs.existsSync(`${target}/settings.json`));
});

test('[style C2] a style file kept as owner-edited leaves outputStyle unchanged, even when the overlay renames the style', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${target}/output-styles/terse.md`, `${styleFile('Terse')}owner edit\r\n`);
  write(`${dir}/output-styles/terse.md`, styleFile('Terser'));
  const r = await step(root, withOverlay(target, dir), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^keep owner-edited output-styles\/terse\.md$/m);
  assert.match(r.out, /^keep outputStyle Terse \(style file owner-edited\)$/m);
  assert.equal(settingsOf(target).outputStyle, 'Terse');
  assert.equal(manifestOf(target).outputStyle.value, 'Terse');
});

test('[style C3] the style name is read from the name: line only, without comment or quotes; no name falls back to the file name', async () => {
  const root = sharedRoot();
  for (const [text, want] of [
    ['---\r\nname: Terse # short\r\n---\r\nbody\r\n', 'Terse'],
    ['---\r\nname: "Terse"\r\n---\r\nbody\r\n', 'Terse'],
    ["---\r\nname: 'Terse' # c\r\n---\r\nbody\r\n", 'Terse'],
    ['---\r\nname:\r\ndescription: x\r\n---\r\nbody\r\n', 'terse'],
    ['---\r\ndescription: x\r\n---\r\nbody\r\n', 'terse'],
    ['no frontmatter\r\n', 'terse'],
  ]) {
    const { target } = profile();
    assert.equal((await step(root, withOverlay(target, overlay({ 'output-styles/terse.md': text, 'output-styles/deep/more.md': null })), 0)).code, 0);
    assert.equal(settingsOf(target).outputStyle, want, text);
  }
});

test('[style A10] uninstall with settings.json gone says the style was not restored, not that the owner edited it', async () => {
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, withOverlay(target, overlay(onlyStyle('Terse'))), 0)).code, 0);
  fs.rmSync(`${target}/settings.json`);
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.match(u.out, /^outputStyle not restored: settings\.json missing$/m);
  assert.doesNotMatch(u.out, /keep owner-edited outputStyle/);
});

test('[style] a fragment that is not an object, or has a bad outputStyle, or a bad manifest record stops with exit 1 and no write', () => {
  const root = sharedRoot();
  for (const text of ['[]', '{ nope', '{"outputStyle": 5}', '{"outputStyle": ""}']) {
    const { home, target } = profile();
    const r = cli(root, withOverlay(target, overlay({ 'settings.json': text })));
    assert.equal(r.code, 1, text);
    assert.match(r.out, /^overlay settings\.json must be an object whose outputStyle is a non-empty string, stopped$/m);
    assert.deepEqual(snap(home), {});
  }
  const { target } = profile();
  assert.equal(cli(root, yes(target)).code, 0);
  for (const bad of [{ value: 5, previous: null }, { value: 'x', previous: 5 }, 'x']) {
    write(`${target}/kaizen/manifest.json`, `${JSON.stringify({ ...manifestOf(target), outputStyle: bad }, null, 2)}\n`);
    assert.match(cli(root, yes(target)).out, /^manifest is invalid, stopped$/m);
  }
});

// ---- migration of a hand-built profile ----
// The plugin-provided skill exists only as a fixture folder in the temp clone.
const PLUGIN_SKILL = 'ponytail';
const withPlugin = (enabled) => settingsText({ theme: 'dark', enabledPlugins: { 'ponytail@ponytail': enabled } });

test('a skill that an enabled plugin provides is skipped, and written again once the plugin is disabled', async () => {
  const root = fakeRoot({ doctor: 'real' });
  write(`${root}/skills/${PLUGIN_SKILL}/SKILL.md`, SKILL(PLUGIN_SKILL));
  const { target } = profile();
  write(`${target}/settings.json`, withPlugin(true));
  const plan = await step(root, ['--target', target, '--plan'], 0);
  assert.match(plan.out, /^skip skills\/ponytail: provided by plugin ponytail@ponytail$/m);
  assert.doesNotMatch(plan.out, /^write skills\/ponytail\//m);

  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 1, 'the doctor compares every Kaizen skill and no longer excuses a skipped one');
  assert.match(r.out, /^skip skills\/ponytail: provided by plugin ponytail@ponytail$/m);
  assert.match(r.out, /^BROKEN skills: .*ponytail \(missing\)/m);
  assert.ok(!fs.existsSync(`${target}/skills/${PLUGIN_SKILL}`));
  assert.ok(!Object.keys(manifestOf(target).files).some((k) => k.startsWith(`skills/${PLUGIN_SKILL}/`)));
  assert.ok(fs.existsSync(`${target}/skills/tdd/SKILL.md`), 'the other skills are written');

  write(`${target}/settings.json`, withPlugin(false));
  const back = await step(root, yes(target), 5);
  assert.doesNotMatch(back.out, /^skip skills\/ponytail/m);
  assert.match(back.out, /^write skills\/ponytail\/SKILL\.md$/m);
  assert.deepEqual(fs.readFileSync(`${target}/skills/${PLUGIN_SKILL}/SKILL.md`), fs.readFileSync(`${root}/skills/${PLUGIN_SKILL}/SKILL.md`));
});

// Kaizen hook entries registered from a clone path, with other hooks and look-alikes around them.
const clonePath = (name) => `node "/srv/clone/hooks/${name}/${name}.mjs"`;
const cloneWin = (name) => `node.exe "..\\clone\\hooks\\${name}\\${name}.mjs"`;
const HAND_BUILT = {
  theme: 'dark',
  hooks: {
    PreToolUse: [{ matcher: 'Agent|Task|Bash', hooks: [{ type: 'command', command: clonePath('memcheck-hook'), timeout: 30 }] }, OTHER],
    PostToolUse: [{ matcher: 'Agent', hooks: [{ type: 'command', command: clonePath('watchdog-auto-start'), asyncRewake: true, timeout: 14400 }] }],
    Stop: [SETTINGS.hooks.Stop[0], { hooks: [{ type: 'command', command: cloneWin('task-close-check') }] }],
  },
};

test('Kaizen hook entries that run from another path are replaced by the installed ones, other hooks untouched', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(HAND_BUILT));
  const plan = await step(root, ['--target', target, '--plan'], 0);
  assert.match(plan.out, /^remove hook PreToolUse Agent\|Task\|Bash node "\/srv\/clone\/hooks\/memcheck-hook\/memcheck-hook\.mjs"$/m);

  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  const s = json(`${target}/settings.json`);
  const commands = commandsOf(s);
  for (const name of ['memcheck-hook', 'watchdog-auto-start', 'task-close-check']) {
    const mine = commands.filter((c) => tailOf(c) === name);
    assert.equal(mine.length, 1, name);
    assert.ok(mine[0].includes(`${target}/kaizen/hooks/${name}/`), mine[0]);
  }
  assert.ok(!commands.some((c) => c.includes('/srv/clone/hooks/memcheck-hook/memcheck-hook.mjs') || c.includes('..\\clone')));
  // Untouched entries: the whole group, with its look-alikes, and the owner's Stop group.
  assert.deepEqual(s.hooks.PreToolUse.find((g) => g.matcher === 'Edit'), OTHER);
  assert.deepEqual(s.hooks.Stop[0], SETTINGS.hooks.Stop[0]);
  assert.equal(s.theme, 'dark');
  assert.deepEqual(manifestOf(target).hooks.map((h) => h.command).sort(), snippetHooks(target).map((h) => h.command).sort());

  // A rerun finds nothing foreign and writes nothing.
  const before = snap(target, true);
  const again = await step(root, yes(target), 5);
  assert.doesNotMatch(again.out, /^(write|replace|backup|remove|hook add) /m);
  assert.deepEqual(snap(target, true), before);
});

test('uninstall puts the replaced hook entries back where they were', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(HAND_BUILT));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const plan = await step(root, ['--target', target, '--uninstall', '--plan'], 5);
  assert.match(plan.out, /^restore hook PreToolUse node "\/srv\/clone\/hooks\/memcheck-hook\/memcheck-hook\.mjs"$/m);
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(json(`${target}/settings.json`), HAND_BUILT);
});

test('a replaced hook entry that shared a group with another hook is restored without losing either', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const shared = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo first' }, { type: 'command', command: clonePath('memcheck-hook'), timeout: 30 }, { type: 'command', command: 'echo last' }] };
  write(`${target}/settings.json`, settingsText({ hooks: { PreToolUse: [shared] } }));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const s = json(`${target}/settings.json`);
  assert.deepEqual(s.hooks.PreToolUse[0], { matcher: 'Bash', hooks: [shared.hooks[0], shared.hooks[2]] });
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0);
  const groups = json(`${target}/settings.json`).hooks.PreToolUse;
  assert.deepEqual(groups.flatMap((g) => g.hooks).map((h) => h.command).sort(), shared.hooks.map((h) => h.command).sort());
});

test('a manifest whose replaced hooks have the wrong shape stops with exit 1 and no write', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/settings.json`, settingsText(HAND_BUILT));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  for (const bad of ['x', [{ event: 'Stop' }], [{ event: 'Stop', at: 'a', group: {} }], [{ event: 'Stop', at: 0, group: [] }]]) {
    write(`${target}/kaizen/manifest.json`, `${JSON.stringify({ ...manifestOf(target), replaced: bad }, null, 2)}\n`);
    const before = snap(home, true);
    for (const args of [['--yes'], ['--plan'], ['--uninstall', '--yes']]) {
      const r = await step(root, ['--target', target, ...args], 6);
      assert.equal(r.code, 1, JSON.stringify(bad));
      assert.equal(r.out.trim(), 'manifest is invalid, stopped');
      assert.deepEqual(snap(home, true), before);
    }
  }
});
