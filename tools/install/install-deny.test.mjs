// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers the deny rules.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sensitiveKind } from '../../hooks/lib/path-policy.mjs';
import { atHome, REPO, read, write, json, fakeRoot, sharedRoot, profile, snap, SETTINGS, settingsText, yes, manifestOf, overlay, withOverlay, uninstallYes, fragment, settingsOf, makeStep, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);
const step = makeStep((url) => import(url));

// ---- deny rules ----
const SECRET_NAMES = ['.env', ...['local', 'development', 'production', 'test', 'staging'].map((n) => `.env.${n}`),
  ...['development', 'production', 'test', 'staging'].map((n) => `.env.${n}.local`),
  'auth.json', 'credentials.json', '.credentials.json', '.npmrc', '.netrc', '_netrc', '.git-credentials', '*.pem', '*.key', '*.pfx', '*.p12', 'id_rsa', 'id_ed25519'];
const RULES = [...SECRET_NAMES.map((n) => `//**/${n}`), '~/.ssh/**'].flatMap((p) => [`Read(${p})`, `Edit(${p})`]);
const denyOf = (target) => settingsOf(target).permissions?.deny ?? [];
const rulesFile = (root) => `${root}/tools/install/deny-rules.json`;
const denyLines = (out) => out.split('\n').filter((l) => /^(add|remove) deny /.test(l));
const PERMISSIONS = { allow: ['Bash(ls)'], deny: ['mcp__mine', RULES[0]], defaultMode: 'plan' };

test('[deny] deny-rules.json denies Read and Edit of every named secret file and matches no template file', () => {
  const rules = json(rulesFile(REPO));
  assert.deepEqual([...rules].sort(), [...RULES].sort());
  for (const rule of rules) {
    const name = /^(?:Read|Edit)\((?:\/\/\*\*|~\/\.ssh)\/([^/]+)\)$/.exec(rule)?.[1];
    assert.ok(name, rule);
    if (name === '**') continue;
    const re = new RegExp(`^${name.replace(/\./g, '\\.').replace(/\*/g, '[^/]*')}$`, 'i');
    for (const template of ['.env.example', '.env.sample', '.env.template']) assert.doesNotMatch(template, re, rule);
  }
});

test('[deny] a fresh install adds every rule and no other permissions key, and uninstall takes them out', async () => {
  const root = sharedRoot({ doctor: 'real' });
  const { target } = profile();
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(settingsOf(target).permissions, { deny: json(rulesFile(root)) });
  assert.deepEqual(manifestOf(target).deny, { kaizen: json(rulesFile(root)), overlay: [] });
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.ok(!fs.existsSync(`${target}/settings.json`));
});

test('[deny] rules already there keep their place, only the missing ones are added, and uninstall removes only those', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const original = { ...SETTINGS, permissions: PERMISSIONS };
  write(`${target}/settings.json`, settingsText(original));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const added = RULES.filter((x) => x !== RULES[0]);
  const general = json(rulesFile(root)).filter((x) => x !== RULES[0]);
  assert.deepEqual(settingsOf(target).permissions, { ...PERMISSIONS, deny: [...PERMISSIONS.deny, ...general] });
  assert.equal(new Set(denyOf(target)).size, denyOf(target).length);
  assert.deepEqual([...manifestOf(target).deny.kaizen].sort(), added.sort());
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(settingsOf(target), original);
  assert.deepEqual(denyLines(u.out), general.map((x) => `remove deny ${x}`));
});

test('[deny] --plan prints one line per rule added or removed, and a second install prints and writes nothing', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/settings.json`, settingsText({ permissions: PERMISSIONS }));
  const before = snap(home, true);
  const general = json(rulesFile(root)).filter((x) => x !== RULES[0]);
  const plan = await step(root, ['--target', target, '--plan'], 0);
  assert.deepEqual(denyLines(plan.out), general.map((x) => `add deny ${x}`));
  assert.deepEqual(snap(home, true), before);
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const installed = snap(home, true);
  const again = await step(root, yes(target), 5);
  assert.equal(again.code, 0, again.out + again.err);
  assert.deepEqual(denyLines(again.out), []);
  assert.deepEqual(snap(home, true), installed);
});

test('[deny] a rule dropped from deny-rules.json is removed only when the manifest says the installer added it', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText({ permissions: { deny: ['Read(//**/mine)'] } }));
  write(rulesFile(root), JSON.stringify(['Read(//**/mine)', 'Read(//**/a)', 'Read(//**/b)']));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  write(rulesFile(root), JSON.stringify(['Read(//**/b)']));
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(denyLines(r.out), ['remove deny Read(//**/a)']);
  assert.deepEqual(denyOf(target), ['Read(//**/mine)', 'Read(//**/b)']);
  assert.deepEqual(manifestOf(target).deny, { kaizen: ['Read(//**/b)'], overlay: [] });
});

test('[deny] the overlay rules are added with the general ones, kept by a plain rerun and removed when the overlay drops them', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  atHome(home);
  write(rulesFile(root), JSON.stringify(['Read(//**/a)']));
  write(`${target}/settings.json`, settingsText({ permissions: { deny: ['mcp__mine'] } }));
  const own = (deny) => overlay(fragment({ permissions: { deny, allow: ['Bash(x)'] } }));
  const first = await step(root, withOverlay(target, own(['mcp__mine', 'mcp__browser', 'Read(//**/a)'])), 0);
  assert.equal(first.code, 0, first.out + first.err);
  assert.deepEqual(settingsOf(target).permissions, { deny: ['mcp__mine', 'Read(//**/a)', 'mcp__browser'] });
  assert.match(first.out, /^ignore settings key permissions\.allow$/m);
  assert.doesNotMatch(first.out, /^ignore settings key permissions$/m);
  assert.deepEqual(manifestOf(target).deny, { kaizen: [], overlay: ['mcp__browser', 'Read(//**/a)'] });

  const plain = await step(root, yes(target), 5);
  assert.equal(plain.code, 0, plain.out + plain.err);
  assert.deepEqual(denyLines(plain.out), []);
  assert.deepEqual(denyOf(target), ['mcp__mine', 'Read(//**/a)', 'mcp__browser']);

  const dropped = await step(root, withOverlay(target, own([])), 9);
  assert.equal(dropped.code, 0, dropped.out + dropped.err);
  assert.deepEqual(denyLines(dropped.out), ['remove deny mcp__browser']);
  assert.deepEqual(denyOf(target), ['mcp__mine', 'Read(//**/a)']);
  assert.deepEqual(manifestOf(target).deny, { kaizen: ['Read(//**/a)'], overlay: [] });
});

test('[deny] a manifest without the deny record still loads, and records nothing that was already there', async () => {
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const m = manifestOf(target);
  delete m.deny;
  write(`${target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(denyLines(r.out), []);
  assert.ok(!('deny' in manifestOf(target)));
  assert.equal((await step(root, uninstallYes(target), 9)).code, 0);
  assert.deepEqual(denyOf(target), json(rulesFile(root)));
});

test('[deny] a permissions value, deny list or deny record of the wrong shape stops with exit 1 and no write', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const good = read(`${target}/settings.json`);
  const stops = async (args, message, label) => {
    const before = snap(home, true);
    const r = await step(root, ['--target', target, ...args], 5);
    assert.equal(r.code, 1, `${label} ${args}`);
    assert.equal(r.out.trim(), message, `${label} ${args}`);
    assert.deepEqual(snap(home, true), before, label);
  };
  const bads = [[], 'text', null, { deny: 'x' }, { deny: null }, { deny: [1] }];
  for (const permissions of bads) {
    write(`${target}/settings.json`, settingsText({ permissions }));
    for (const args of [['--yes'], ['--plan'], ['--uninstall', '--yes']]) {
      await stops(args, 'settings.json permissions must be an object whose deny is an array of strings, stopped', JSON.stringify(permissions));
    }
  }
  write(`${target}/settings.json`, good);
  for (const permissions of bads) {
    await stops(['--overlay', overlay(fragment({ permissions })), '--yes'], 'overlay settings.json permissions must be an object whose deny is an array of strings, stopped', JSON.stringify(permissions));
  }
  const rules = read(rulesFile(root));
  for (const bad of ['{}', '[1]', 'not json']) {
    write(rulesFile(root), bad);
    await stops(['--yes'], 'tools/install/deny-rules.json must be an array of strings, stopped', bad);
  }
  write(rulesFile(root), rules);
  const manifest = manifestOf(target);
  for (const deny of [[], null, { kaizen: [] }, { kaizen: 'x', overlay: [] }, { kaizen: [], overlay: [1] }]) {
    write(`${target}/kaizen/manifest.json`, JSON.stringify({ ...manifest, deny }, null, 2));
    await stops(['--yes'], 'manifest is invalid, stopped', JSON.stringify(deny));
  }
});

test('[deny] a rule added to the same overlay folder after the install is recorded, and --plan prints the removal of a dropped one', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const dir = overlay(fragment({ permissions: { deny: ['mcp__one'] } }));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${dir}/settings.json`, JSON.stringify({ permissions: { deny: ['mcp__two'] } }));
  const before = snap(home, true);
  const plan = await step(root, ['--target', target, '--overlay', dir, '--plan'], 5);
  assert.deepEqual(denyLines(plan.out), ['remove deny mcp__one', 'add deny mcp__two']);
  assert.deepEqual(snap(home, true), before);
  assert.equal((await step(root, withOverlay(target, dir), 5)).code, 0);
  assert.deepEqual(manifestOf(target).deny.overlay, ['mcp__two']);
});

test('[deny] the other permissions keys survive install and uninstall when the owner has no deny list', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const original = { permissions: { allow: ['Bash(ls)'], defaultMode: 'plan' } };
  write(`${target}/settings.json`, settingsText(original));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  assert.deepEqual(settingsOf(target).permissions, { ...original.permissions, deny: json(rulesFile(root)) });
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.deepEqual(settingsOf(target).permissions, original.permissions);
});

test('[deny] a missing deny-rules.json fails the run and writes nothing', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  fs.rmSync(rulesFile(root));
  const before = snap(home, true);
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 1);
  assert.match(r.err, /deny-rules\.json/);
  assert.deepEqual(snap(home, true), before);
});

test('[deny] permissions.deny of the overlay is not reported as an ignored key', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const r = await step(root, ['--target', target, '--overlay', overlay(fragment({ permissions: { deny: ['mcp__x'] } })), '--plan'], 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /^ignore settings key/m);
});

test('[deny] a recorded rule the owner already took out prints no removal, on a rerun and on uninstall', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(rulesFile(root), JSON.stringify(['Read(//**/a)', 'Read(//**/b)', 'Read(//**/c)']));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const takeOut = (x) => write(`${target}/settings.json`, settingsText({ ...settingsOf(target), permissions: { deny: denyOf(target).filter((r) => r !== x) } }));
  takeOut('Read(//**/a)');
  write(rulesFile(root), JSON.stringify(['Read(//**/b)', 'Read(//**/c)']));
  assert.deepEqual(denyLines((await step(root, yes(target), 5)).out), []);
  takeOut('Read(//**/b)');
  assert.deepEqual(denyLines((await step(root, uninstallYes(target), 9)).out), ['remove deny Read(//**/c)']);
});

test('[deny] uninstall after plain, overlay and plain runs removes the rules of both lists and keeps the owner ones', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  atHome(home);
  const original = { permissions: { deny: ['mcp__mine', RULES[1]], ask: ['Bash(rm *)'] } };
  write(`${target}/settings.json`, settingsText(original));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const dir = overlay(fragment({ permissions: { deny: ['mcp__mine', 'mcp__browser', RULES[0]] } }));
  const o = await step(root, withOverlay(target, dir), 5);
  assert.deepEqual(denyLines(o.out), ['add deny mcp__browser']);
  const again = await step(root, yes(target), 9);
  assert.equal(again.code, 0, again.out + again.err);
  assert.deepEqual(denyLines(again.out), []);
  assert.equal((await step(root, uninstallYes(target), 13)).code, 0);
  assert.deepEqual(settingsOf(target), original);
});

test('[deny] a rule keeps its owner while it moves between the overlay and the general list', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  atHome(home);
  const own = (deny) => overlay(fragment({ permissions: { deny } }));
  write(rulesFile(root), '["Read(//**/a)"]');
  write(`${target}/settings.json`, settingsText({ permissions: { deny: ['mine'] } }));
  assert.equal((await step(root, withOverlay(target, own(['x'])), 0)).code, 0);
  write(rulesFile(root), '["Read(//**/a)","x"]');
  assert.equal((await step(root, yes(target), 5)).code, 0);
  assert.deepEqual(manifestOf(target).deny, { kaizen: ['Read(//**/a)'], overlay: ['x'] });
  assert.equal((await step(root, withOverlay(target, own([])), 10)).code, 0);
  assert.deepEqual(manifestOf(target).deny, { kaizen: ['Read(//**/a)', 'x'], overlay: [] });
  write(rulesFile(root), '["Read(//**/a)"]');
  assert.deepEqual(denyLines((await step(root, yes(target), 15)).out), ['remove deny x']);
  assert.equal((await step(root, uninstallYes(target), 20)).code, 0);
  assert.deepEqual(denyOf(target), ['mine']);
});

test('[deny] an overlay rule the owner took out is not claimed again when the owner adds it back', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(rulesFile(root), '[]');
  write(`${target}/settings.json`, settingsText({ theme: 'dark' }));
  assert.equal((await step(root, withOverlay(target, overlay(fragment({ permissions: { deny: ['mine'] } }))), 0)).code, 0);
  const s = settingsOf(target);
  write(`${target}/settings.json`, settingsText({ ...s, permissions: undefined }));
  const plain = await step(root, [...yes(target), '--no-overlay'], 5);
  assert.equal(plain.code, 0, plain.out + plain.err);
  assert.deepEqual(denyLines(plain.out), []);
  write(`${target}/settings.json`, settingsText({ ...settingsOf(target), permissions: { deny: ['mine'] } }));
  const u = await step(root, uninstallYes(target), 10);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(denyLines(u.out), []);
  assert.deepEqual(denyOf(target), ['mine']);
});

test('[deny] every name the deny rules cover is sensitive for the path policy too', () => {
  const names = json(rulesFile(REPO)).map((r) => /^(?:Read|Edit)\(\/\/\*\*\/(.+)\)$/.exec(r)?.[1]).filter(Boolean);
  for (const n of names) assert.ok(sensitiveKind(`/w/${n.replace('*', 'x')}`, { real: false, platform: 'linux', home: '/h' }), n);
});
