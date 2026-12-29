// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers the account map of the
// overlay: accounts.json installs as kaizen/accounts.json. The maps here are made up.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmp, sha, read, write, sharedRoot, profile, snap, manifestOf, overlay, withOverlay, uninstallYes, yes, atHome, makeStep, registerCleanup } from './install-fixture.mjs';

// A run that lost its --target must land in a scratch folder too.
const scratchHome = tmp();
atHome(scratchHome);

registerCleanup(after);
const load = makeStep((url) => import(url));

// No run may print anything a map says.
const SAYS = 'zzz-map-content';
const map = (v) => `{ "${SAYS}": "${v}" }\r\n`;
async function step(root, args, second) {
  const r = await load(root, args, second);
  assert.ok(!`${r.out}${r.err}`.includes(SAYS), `a run printed what the map says:\n${r.out}\n${r.err}`);
  return r;
}

const REL = 'kaizen/accounts.json';
const COPY = (target) => `${target}/${REL}`;
const lines = (out) => out.split('\n');
const naming = (out) => lines(out).filter((l) => l.includes('accounts.json'));
const withMap = (text = map('one')) => overlay({ 'accounts.json': text });

async function installed(dir = withMap(), before) {
  const root = sharedRoot();
  const p = profile();
  atHome(p.home);
  if (before !== undefined) write(COPY(p.target), before);
  const r = await step(root, withOverlay(p.target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  return { ...p, root, dir, first: r };
}

test('[accounts] the overlay accounts.json is planned, copied byte for byte and recorded', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const dir = withMap();
  const p = await step(root, ['--target', target, '--overlay', dir, '--plan'], 0);
  assert.equal(p.code, 0, p.out + p.err);
  assert.deepEqual(naming(p.out), [`write ${REL}`]);
  assert.deepEqual(snap(home), {});

  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(fs.readFileSync(COPY(target)), fs.readFileSync(`${dir}/accounts.json`));
  assert.equal(manifestOf(target).files[REL], sha(fs.readFileSync(`${dir}/accounts.json`)));
  assert.ok(!fs.existsSync(`${target}/accounts.json`));
});

test('[accounts] a map that is not valid JSON is copied as it is: the installer does not read what it says', async () => {
  const c = await installed(withMap(`${SAYS} { not json`));
  assert.equal(read(COPY(c.target)), `${SAYS} { not json`);
});

test('[accounts] an overlay without accounts.json changes nothing', async () => {
  const c = await installed(overlay(), map('by hand'));
  assert.deepEqual(naming(c.first.out), []);
  assert.equal(read(COPY(c.target)), map('by hand'));
  assert.ok(!(REL in manifestOf(c.target).files));
  assert.deepEqual(manifestOf(c.target).backups, []);

  const none = await installed(overlay());
  assert.deepEqual(naming(none.first.out), []);
  assert.ok(!fs.existsSync(COPY(none.target)));
});

test('[accounts] a changed source replaces the copy, also when the run has no --overlay, and uninstall removes it', async () => {
  const c = await installed();
  write(`${c.dir}/accounts.json`, map('two'));
  const typed = await step(c.root, withOverlay(c.target, c.dir), 3);
  assert.deepEqual(naming(typed.out), [`replace ${REL}`]);
  assert.equal(read(COPY(c.target)), map('two'));

  write(`${c.dir}/accounts.json`, map('three'));
  const remembered = await step(c.root, yes(c.target), 6);
  assert.deepEqual(naming(remembered.out), [`replace ${REL}`]);
  assert.equal(read(COPY(c.target)), map('three'));

  const u = await step(c.root, uninstallYes(c.target), 9);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(naming(u.out), [`remove ${REL}`]);
  assert.ok(!fs.existsSync(COPY(c.target)));
});

test('[accounts] a copy the owner edited is kept and named by install and uninstall', async () => {
  const c = await installed();
  write(COPY(c.target), map('edited'));
  write(`${c.dir}/accounts.json`, map('two'));
  const r = await step(c.root, withOverlay(c.target, c.dir), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(naming(r.out), [`keep owner-edited ${REL}`]);
  assert.equal(read(COPY(c.target)), map('edited'));
  assert.equal(manifestOf(c.target).files[REL], sha(Buffer.from(map('one'), 'latin1')));

  const u = await step(c.root, uninstallYes(c.target), 6);
  assert.deepEqual(naming(u.out), [`keep owner-edited ${REL}`]);
  assert.equal(read(COPY(c.target)), map('edited'));
});

test('[accounts] a copy made by hand with the same bytes is taken over, and uninstall gives it back', async () => {
  const c = await installed(withMap(), map('one'));
  const [backup, written] = naming(c.first.out);
  assert.match(backup, /^backup kaizen\/accounts\.json -> kaizen\/backups\/[0-9-]+\/kaizen\/accounts\.json$/);
  assert.equal(written, `write ${REL}`);
  assert.ok(REL in manifestOf(c.target).files);
  assert.ok(manifestOf(c.target).backups.some((b) => b.path === REL));

  const u = await step(c.root, uninstallYes(c.target), 3);
  assert.equal(u.code, 0, u.out + u.err);
  assert.equal(read(COPY(c.target)), map('one'));
});

test('[accounts] a copy made by hand with other bytes is kept, named, not recorded and never moved', async () => {
  const c = await installed(withMap(), map('by hand'));
  assert.deepEqual(naming(c.first.out), [`keep existing ${REL}`]);
  for (const second of [3, 6]) {
    const r = await step(c.root, yes(c.target), second);
    assert.deepEqual(naming(r.out), [`keep existing ${REL}`]);
  }
  assert.equal(read(COPY(c.target)), map('by hand'));
  assert.ok(!(REL in manifestOf(c.target).files));
  assert.deepEqual(manifestOf(c.target).backups, []);
  assert.ok(!fs.readdirSync(`${c.target}/kaizen`, { recursive: true }).some((f) => /backups.*accounts\.json/.test(f.replace(/\\/g, '/'))));

  const u = await step(c.root, uninstallYes(c.target), 9);
  assert.deepEqual(naming(u.out), []);
  assert.equal(read(COPY(c.target)), map('by hand'));
});

test('[accounts] an overlay that drops the map removes an unchanged copy and keeps an edited one', async () => {
  for (const edited of [false, true]) {
    const c = await installed();
    if (edited) write(COPY(c.target), map('edited'));
    fs.rmSync(`${c.dir}/accounts.json`);
    const r = await step(c.root, withOverlay(c.target, c.dir), 3);
    assert.deepEqual(naming(r.out), [edited ? `keep owner-edited ${REL}` : `remove ${REL}`]);
    assert.equal(fs.existsSync(COPY(c.target)), edited);
    assert.ok(!(REL in manifestOf(c.target).files));
  }
});

test('[accounts] --no-overlay leaves the map as the owner\'s, and no earlier backup goes over it', async () => {
  const c = await installed(withMap(), map('one'));
  const r = await step(c.root, ['--target', c.target, '--no-overlay', '--yes'], 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(naming(r.out), [`keep as yours: ${REL} (overlay forgotten)`]);
  assert.equal(read(COPY(c.target)), map('one'));
  const m = manifestOf(c.target);
  assert.ok(!(REL in m.files));
  assert.ok(!m.backups.some((b) => b.path === REL));

  write(COPY(c.target), map('later'));
  const u = await step(c.root, uninstallYes(c.target), 6);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(naming(u.out), []);
  assert.equal(read(COPY(c.target)), map('later'));
});

// Runs fn with reads failing for the one path `file`.
async function failingRead(file, fn) {
  const real = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (String(p).replace(/\\/g, '/') === file) throw Object.assign(new Error('EACCES: injected read'), { code: 'EACCES' });
    return real(p, ...rest);
  };
  try { return await fn(); } finally { fs.readFileSync = real; }
}

test('[accounts] a failed read of the source or of a copy made by hand stops before any write', async () => {
  const root = sharedRoot();
  for (const pick of [(dir) => `${dir}/accounts.json`, (dir, target) => COPY(target)]) {
    const { home, target } = profile();
    const dir = withMap();
    write(COPY(target), map('by hand'));
    const before = snap(home, true);
    const r = await failingRead(pick(dir.replace(/\\/g, '/'), target), () => step(root, withOverlay(target, dir), 0));
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(`${r.out}${r.err}`, /EACCES: injected read/);
    assert.deepEqual(snap(home, true), before);
  }
});

test('[accounts] a link or a folder where the copy goes stops before any write', async () => {
  const root = sharedRoot();
  const cases = [
    [(target) => { fs.mkdirSync(`${target}/kaizen`, { recursive: true }); fs.symlinkSync(tmp(), COPY(target), 'junction'); }, `${REL} is a link, stopped`],
    [(target) => fs.mkdirSync(COPY(target), { recursive: true }), `${REL} is not a file, stopped`],
  ];
  for (const [make, message] of cases) {
    const { home, target } = profile();
    make(target);
    const before = snap(home);
    const r = await step(root, withOverlay(target, withMap()), 0);
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(r.out, message);
    assert.deepEqual(snap(home), before);
  }
});

test('[accounts] a map renamed only in letter case stays the same map', async () => {
  const c = await installed();
  fs.renameSync(`${c.dir}/accounts.json`, `${c.dir}/Accounts.json`);
  write(`${c.dir}/Accounts.json`, map('two'));
  const r = await step(c.root, withOverlay(c.target, c.dir), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(naming(r.out).filter((l) => !l.startsWith('backup ')), [`replace ${REL}`]);
  assert.equal(read(COPY(c.target)), map('two'));

  const fresh = await installed(overlay({ 'ACCOUNTS.JSON': map('one') }));
  assert.deepEqual(naming(fresh.first.out), [`write ${REL}`]);
  assert.ok(REL in manifestOf(fresh.target).files);
});
