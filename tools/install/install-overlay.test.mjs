// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers the private overlay and what uninstall restores after it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { coreUpdate } from './install.mjs';
import { atHome, S, E, BAD, tmp, sha, read, write, fakeRoot, sharedRoot, profile, cli, stamp, snap, without, yes, manifestOf, OWNER, overlay, withOverlay, uninstallYes, makeStep, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);
const step = makeStep((url) => import(url));

// ---- overlay ----
const OVERLAY_FILES = ['RTK.md', 'output-styles/terse.md', 'output-styles/deep/more.md'];
const coreOf = (root) => fs.readFileSync(`${root}/CORE.md`, 'latin1');

test('[overlay] a fresh install writes CLAUDE.md as the owner text plus the core block, and copies the overlay files', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const dir = overlay();
  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  const want = coreUpdate(OWNER, coreOf(root), root);
  assert.equal(want.status, 'appended');
  assert.deepEqual(fs.readFileSync(`${target}/CLAUDE.md`), Buffer.from(want.text, 'latin1'));
  assert.ok(read(`${target}/CLAUDE.md`).startsWith(`${OWNER}\r\n${S}\r\n`));
  for (const rel of OVERLAY_FILES) assert.deepEqual(fs.readFileSync(`${target}/${rel}`), fs.readFileSync(`${dir}/${rel}`), rel);
  const m = manifestOf(target);
  assert.deepEqual(m.core, { created: true, sep: want.sep, overlay: true });
  assert.equal(m.overlay, path.resolve(dir).replace(/\\/g, '/'));
  for (const rel of OVERLAY_FILES) assert.equal(m.files[rel], sha(fs.readFileSync(`${dir}/${rel}`)), rel);
  assert.ok(!('owner-rules.md' in m.files));
  assert.ok(!fs.existsSync(`${target}/owner-rules.md`));
  assert.deepEqual(m.backups, []);
});

test('[overlay] an owner-rules.md that already has the marker lines gets its block refreshed in place', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const dir = overlay({ 'owner-rules.md': `top\r\n${S}\r\nold\r\n${E}\r\nbottom\r\n` });
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  const claude = read(`${target}/CLAUDE.md`);
  assert.ok(claude.startsWith(`top\r\n${S}\r\n`) && claude.includes(`KAIZEN_ROOT=${root}\r\n`));
  assert.ok(claude.endsWith(`${E}\r\nbottom\r\n`));
  assert.equal(claude.split(S).length, 2);
});

test('[overlay] bad marker lines in owner-rules.md stop with exit 1 and write nothing', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const dir = overlay({ 'owner-rules.md': `${S}\r\nno end\r\n` });
  const r = cli(root, withOverlay(target, dir));
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(BAD));
  assert.deepEqual(snap(home), {});
});

test('[overlay] a rerun with the same overlay makes no write at all', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const dir = overlay();
  write(`${target}/CLAUDE.md`, 'pre-existing\r\n');
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  const before = snap(home, true);
  const r = await step(root, withOverlay(target, dir), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^core up to date$/m);
  assert.doesNotMatch(r.out, /^(write|replace|backup|remove) /m);
  assert.deepEqual(snap(home, true), before);
});

test('[overlay] an existing CLAUDE.md is backed up, and uninstall puts it back byte for byte and removes the overlay files', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const original = Buffer.from('caf\xe9 mine\nno trailing newline', 'latin1');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(`${target}/CLAUDE.md`, original);
  write(`${target}/RTK.md`, 'my own rtk\r\n');
  const pre = snap(home);
  const dir = overlay();

  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, new RegExp(`^backup CLAUDE\\.md -> kaizen/backups/${stamp(0)}/CLAUDE\\.md$`, 'm'));
  assert.deepEqual(fs.readFileSync(`${target}/kaizen/backups/${stamp(0)}/CLAUDE.md`), original);
  assert.deepEqual(manifestOf(target).core, { created: false, sep: '\r\n', overlay: true });
  assert.ok(manifestOf(target).backups.some((b) => b.path === 'CLAUDE.md' && b.backup === `kaizen/backups/${stamp(0)}/CLAUDE.md`));
  assert.ok(manifestOf(target).backups.some((b) => b.path === 'RTK.md'));

  // A later overlay change is another backup of the owned CLAUDE.md, but the first record stays the owner's original.
  write(`${dir}/owner-rules.md`, 'changed rules\r\n');
  assert.equal((await step(root, withOverlay(target, dir), 3)).code, 0);
  assert.ok(read(`${target}/CLAUDE.md`).startsWith('changed rules\r\n'));
  assert.equal(manifestOf(target).backups.filter((b) => b.path === 'CLAUDE.md').length, 1);

  const u = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(fs.readFileSync(`${target}/CLAUDE.md`), original);
  for (const rel of OVERLAY_FILES.slice(1)) assert.ok(!fs.existsSync(`${target}/${rel}`), rel);
  assert.equal(read(`${target}/RTK.md`), 'my own rtk\r\n');
  assert.ok(!fs.existsSync(`${target}/output-styles`));
  assert.deepEqual(without(snap(home), '.claude/kaizen'), pre);
});

test('[overlay] uninstall deletes a CLAUDE.md the install created, and keeps an edited copy in the backups', async () => {
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, withOverlay(target, overlay()), 0)).code, 0);
  write(`${target}/CLAUDE.md`, `${read(`${target}/CLAUDE.md`)}added by the owner\r\n`);
  const u = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`));
  assert.ok(read(`${target}/kaizen/backups/${stamp(5)}/CLAUDE.md`).endsWith('added by the owner\r\n'));
});

test('[overlay] a rerun without --overlay of an unchanged overlay writes only CLAUDE.md for a new core and keeps the overlay files and their records', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  atHome(home);
  const dir = overlay();
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  const abs = manifestOf(target).overlay;

  const same = await step(root, yes(target), 3);
  assert.equal(same.code, 0, same.out + same.err);
  assert.match(same.out, /^core up to date$/m);
  const before = snap(home, true);
  assert.doesNotMatch(same.out, /^(write|replace|backup|remove) /m);
  assert.deepEqual(snap(home, true), before);

  write(`${root}/CORE.md`, `${read(`${root}/CORE.md`)}extra core line\r\n`);
  const r = await step(root, yes(target), 6);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^core from overlay$/m);
  assert.doesNotMatch(r.out, /^remove /m);
  const claude = read(`${target}/CLAUDE.md`);
  assert.ok(claude.startsWith(`${OWNER}\r\n${S}`) && claude.includes('extra core line'));
  for (const rel of OVERLAY_FILES) assert.ok(fs.existsSync(`${target}/${rel}`) && rel in manifestOf(target).files, rel);
  assert.equal(manifestOf(target).overlay, abs);
  assert.deepEqual(manifestOf(target).core, { created: true, sep: coreUpdate(OWNER, coreOf(root), root).sep, overlay: true });

  // The uninstall still removes the whole file and the overlay files.
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 9)).code, 0);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`) && !fs.existsSync(`${target}/RTK.md`));
});

test('[overlay] a later run with an overlay that lost a file removes it when unchanged', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const dir = overlay();
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  fs.rmSync(`${dir}/RTK.md`);
  const r = await step(root, withOverlay(target, dir), 3);
  assert.match(r.out, /^remove RTK\.md$/m);
  assert.ok(!fs.existsSync(`${target}/RTK.md`) && fs.existsSync(`${target}/output-styles/terse.md`));
});

test('[overlay] only the files that exist are copied, and only .md files under output-styles', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const dir = overlay({ 'RTK.md': null, 'output-styles/deep/more.md': null, 'output-styles/notes.txt': 'not a style\r\n' });
  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!fs.existsSync(`${target}/RTK.md`) && !fs.existsSync(`${target}/output-styles/notes.txt`));
  assert.equal(read(`${target}/output-styles/terse.md`), 'terse style\r\n');
});

test('[overlay] an about-me.md in the overlay folder is not an overlay file: it is not copied or recorded', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const dir = overlay({ 'about-me.md': 'about me\r\n' });
  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!fs.existsSync(`${target}/about-me.md`));
  assert.ok(!('about-me.md' in manifestOf(target).files));
  assert.doesNotMatch(r.out, /about-me/);
});

test('[overlay] an about-me.md recorded by an earlier install is handled like any owned file that left the package', async () => {
  for (const edited of [false, true]) {
    const root = sharedRoot();
    const { target } = profile();
    const dir = overlay();
    assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
    // An earlier install recorded about-me.md as an overlay file.
    const text = 'about me from an earlier install\r\n';
    write(`${target}/about-me.md`, text);
    const m = manifestOf(target);
    m.files['about-me.md'] = sha(Buffer.from(text, 'latin1'));
    write(`${target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));
    if (edited) write(`${target}/about-me.md`, `${text}owner edit\r\n`);

    const r = await step(root, withOverlay(target, dir), 3);
    assert.equal(r.code, 0, r.out + r.err);
    if (edited) {
      assert.match(r.out, /^keep owner-edited about-me\.md$/m);
      assert.equal(read(`${target}/about-me.md`), `${text}owner edit\r\n`);
    } else {
      assert.match(r.out, /^remove about-me\.md$/m);
      assert.ok(!fs.existsSync(`${target}/about-me.md`));
    }
    assert.ok(!('about-me.md' in manifestOf(target).files));
  }
});

test('[overlay] an about-me.md recorded by an earlier overlay install is handled on a rerun without --overlay', async () => {
  for (const edited of [false, true]) {
    const root = sharedRoot();
    const { home, target } = profile();
    atHome(home);
    assert.equal((await step(root, withOverlay(target, overlay()), 0)).code, 0);
    const text = 'about me from an earlier install\r\n';
    write(`${target}/about-me.md`, text);
    const m = manifestOf(target);
    m.files['about-me.md'] = sha(Buffer.from(text, 'latin1'));
    write(`${target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));
    if (edited) write(`${target}/about-me.md`, `${text}owner edit\r\n`);

    const r = await step(root, yes(target), 3);
    assert.equal(r.code, 0, r.out + r.err);
    if (edited) {
      assert.match(r.out, /^keep owner-edited about-me\.md$/m);
      assert.equal(read(`${target}/about-me.md`), `${text}owner edit\r\n`);
    } else {
      assert.match(r.out, /^remove about-me\.md$/m);
      assert.ok(!fs.existsSync(`${target}/about-me.md`));
    }
    assert.ok(!('about-me.md' in manifestOf(target).files));
    for (const rel of OVERLAY_FILES) assert.ok(fs.existsSync(`${target}/${rel}`) && rel in manifestOf(target).files, rel);
  }
});

test('[overlay] an overlay without owner-rules.md stops with exit 1 and writes nothing', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const dir = overlay({ 'owner-rules.md': null });
  for (const mode of ['--yes', '--plan']) {
    const r = cli(root, ['--target', target, '--overlay', dir, mode]);
    assert.equal(r.code, 1, mode);
    assert.match(r.out, /^overlay has no owner-rules\.md, stopped$/m);
  }
  assert.deepEqual(snap(home), {});
});

test('[overlay] --overlay with an empty value, a missing folder or a link is a usage error', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const dir = overlay();
  const link = `${tmp()}/link`;
  let linked = true;
  try { fs.symlinkSync(dir, link, 'junction'); } catch { linked = false; }
  const cases = [['--overlay'], ['--overlay', ''], ['--overlay', '--yes'], ['--overlay', `${dir}/nope`], ['--overlay', `${dir}/owner-rules.md`], ['--uninstall', '--overlay', dir]];
  if (linked) cases.push(['--overlay', link]);
  for (const extra of cases) {
    const r = cli(root, ['--target', target, '--yes', ...extra]);
    assert.equal(r.code, 2, extra.join(' '));
    assert.match(r.err, /^usage: node tools\/install\/install\.mjs/);
  }
  assert.deepEqual(snap(home), {});
});

test('[overlay] a link inside the overlay stops with exit 1 and writes nothing', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const dir = overlay();
  const outside = tmp();
  write(`${outside}/x.md`, 'x\r\n');
  fs.symlinkSync(outside, `${dir}/output-styles/linked`, 'junction');
  const r = cli(root, withOverlay(target, dir));
  assert.equal(r.code, 1);
  assert.match(r.out, /output-styles\/linked is a link, stopped/);
  assert.deepEqual(snap(home), {});
});

test('[overlay] a manifest with a wrong overlay or core.overlay type stops with exit 1', () => {
  const root = sharedRoot();
  for (const patch of [{ overlay: 5 }, { core: { created: true, sep: '', overlay: 'yes' } }]) {
    const { target } = profile();
    assert.equal(cli(root, yes(target)).code, 0);
    write(`${target}/kaizen/manifest.json`, `${JSON.stringify({ ...manifestOf(target), ...patch }, null, 2)}\n`);
    const r = cli(root, yes(target));
    assert.equal(r.code, 1);
    assert.match(r.out, /^manifest is invalid, stopped$/m);
  }
});

// ---- overlay correction batch ----

test('[overlay F1] plain install, then overlay install, then uninstall gives back the owner text exactly', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/CLAUDE.md`, 'mine\r\n');
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const r = await step(root, withOverlay(target, overlay()), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(manifestOf(target).core.created, false);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.equal(read(`${target}/CLAUDE.md`), 'mine\r\n');
});

test('[overlay F2] text the owner added to a Kaizen-created CLAUDE.md survives plain, overlay and uninstall without markers', async () => {
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  write(`${target}/CLAUDE.md`, `MY NOTES\r\n${read(`${target}/CLAUDE.md`)}`);
  assert.equal((await step(root, withOverlay(target, overlay()), 3)).code, 0);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  const back = read(`${target}/CLAUDE.md`);
  assert.ok(back.startsWith('MY NOTES\r\n'));
  assert.ok(!back.includes('kaizen-core'), back);
});

test('[overlay F2] a CLAUDE.md that plain created and nobody touched is deleted after overlay and uninstall', async () => {
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  assert.equal((await step(root, withOverlay(target, overlay()), 3)).code, 0);
  assert.deepEqual(manifestOf(target).core.created, true);
  assert.ok(!manifestOf(target).backups.some((b) => b.path === 'CLAUDE.md'));
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`));
});

test('[overlay F3] a plain rerun keeps the overlay record when the owner deleted the core block', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  atHome(home);
  write(`${target}/CLAUDE.md`, 'ORIGINAL\r\n');
  assert.equal((await step(root, withOverlay(target, overlay()), 0)).code, 0);
  const text = read(`${target}/CLAUDE.md`);
  write(`${target}/CLAUDE.md`, text.slice(0, text.indexOf(S)));
  assert.equal((await step(root, yes(target), 3)).code, 0);
  assert.equal(manifestOf(target).core.overlay, true);
  assert.equal(manifestOf(target).core.created, false);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.equal(read(`${target}/CLAUDE.md`), 'ORIGINAL\r\n');
});

test('[overlay F3] a plain rerun keeps the overlay record when the owner deleted CLAUDE.md', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  atHome(home);
  write(`${target}/CLAUDE.md`, 'ORIGINAL\r\n');
  assert.equal((await step(root, withOverlay(target, overlay()), 0)).code, 0);
  fs.rmSync(`${target}/CLAUDE.md`);
  assert.equal((await step(root, yes(target), 3)).code, 0);
  assert.equal(manifestOf(target).core.overlay, true);
  assert.equal(manifestOf(target).core.created, false);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.equal(read(`${target}/CLAUDE.md`), 'ORIGINAL\r\n');
});

test('[overlay F4] an overlay equal to, containing or inside the target is a usage error with no write', () => {
  const root = sharedRoot();
  const equal = tmp();
  write(`${equal}/owner-rules.md`, OWNER);
  const outer = tmp();
  write(`${outer}/owner-rules.md`, OWNER);
  const inner = tmp();
  write(`${inner}/ov/owner-rules.md`, OWNER);
  const cases = [[equal, equal], [outer, `${outer}/sub/.claude`], [`${inner}/ov`, inner]];
  if (process.platform === 'win32') cases.push([equal, equal.toUpperCase()]);
  for (const [dir, target] of cases) {
    const before = [snap(equal), snap(outer), snap(inner)];
    for (const mode of ['--yes', '--plan']) {
      const r = cli(root, ['--target', target, '--overlay', dir, mode]);
      assert.equal(r.code, 2, `${dir} ${target} ${mode}`);
      assert.match(r.err, /^usage: node tools\/install\/install\.mjs/);
    }
    assert.deepEqual([snap(equal), snap(outer), snap(inner)], before);
  }
});

// ---- restore check and overlay output style ----
const probe = tmp();
write(`${probe}/a.txt`, 'x');
const caseSensitive = !fs.existsSync(`${probe}/A.TXT`);

test('[overlay] uninstall restores an owner file after the overlay renamed its own copy to another case', { skip: caseSensitive && 'needs a case-insensitive file system' }, async () => {
  const root = sharedRoot();
  const { target } = profile();
  const dir = overlay({ 'output-styles/STYLE.md': 'overlay style\r\n' });
  write(`${target}/output-styles/STYLE.md`, 'owner style\r\n');
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  fs.renameSync(`${dir}/output-styles/STYLE.md`, `${dir}/output-styles/style.md`);
  assert.equal((await step(root, withOverlay(target, dir), 3)).code, 0);
  assert.ok('output-styles/style.md' in manifestOf(target).files);
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.doesNotMatch(u.out, /restore skipped/);
  assert.equal(read(`${target}/output-styles/STYLE.md`), 'owner style\r\n');
});
