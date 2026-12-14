import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizePath, isInside, sensitiveKind } from './path-policy.mjs';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-path-policy-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
// Drive letters are written as <C> and turned into `C:` here, so no test line carries a literal drive path.
const fix = (s) => s.replace(/<([A-Za-z])>/g, '$1:');
const fwd = (p) => p.replace(/\\/g, '/').replace(/^[A-Z]:/, (d) => d.toLowerCase());

// Pure lexical cases: the folders do not exist, so nothing is resolved on disk.
const win = { platform: 'win32', real: false, home: fix('<C>\\home\\Dev'), cwd: fix('<C>\\proj') };
const posix = { platform: 'linux', real: false, home: '/home/dev', cwd: '/proj' };

test('sensitive names are classified, allowed look-alikes are not', () => {
  const sensitive = [
    '.env', '.env.local', '.env.production', 'app/.env', '.ssh/id_rsa', '.ssh/config', 'home/.ssh/known_hosts/x', 'auth.json',
    'credentials', 'credentials.json', 'cert.pem', 'sub/server.key', 'id_rsa', 'id_ed25519', 'secrets/db.txt', 'a/secrets/b/c', '.ssh', 'secrets',
    'x/.ENV', 'X/Credentials.JSON', 'CERT.PEM',
  ];
  for (const p of sensitive) assert.ok(sensitiveKind(p, { ...win }), `should be sensitive: ${p}`);
  const allowed = [
    '.env.example', '.env.sample', '.env.template', 'key.ts', 'monkey.pem.md', 'docs/credentials-howto.md', 'src/environment.ts',
    'id_rsa.pub', 'my-secrets.md', 'auth.json.md', 'README.md', 'ssh/config',
  ];
  for (const p of allowed) assert.equal(sensitiveKind(p, { ...win }), null, `should be allowed: ${p}`);
});

test('sensitiveKind names the kind of secret', () => {
  assert.equal(sensitiveKind('.env.local', win), 'env-file');
  assert.equal(sensitiveKind('a/.ssh/x', win), 'ssh');
  assert.equal(sensitiveKind('secrets/x', win), 'secrets-folder');
  assert.equal(sensitiveKind('credentials.json', win), 'credentials');
  assert.equal(sensitiveKind('auth.json', win), 'credentials');
  assert.equal(sensitiveKind('a.pem', win), 'private-key');
  assert.equal(sensitiveKind('id_ed25519', win), 'private-key');
});

test('package-registry, netrc, git credential and PKCS#12 files are sensitive, by base name at any depth', () => {
  assert.equal(sensitiveKind('.npmrc', win), 'credentials');
  assert.equal(sensitiveKind('a/b/.NPMRC', win), 'credentials');
  assert.equal(sensitiveKind('.netrc', win), 'credentials');
  assert.equal(sensitiveKind('home/_netrc', win), 'credentials');
  assert.equal(sensitiveKind('.git-credentials', win), 'credentials');
  assert.equal(sensitiveKind('sub/.Git-Credentials', win), 'credentials');
  assert.equal(sensitiveKind('client.pfx', win), 'private-key');
  assert.equal(sensitiveKind('certs/CLIENT.P12', win), 'private-key');
  assert.equal(sensitiveKind('.npmrc.', win), 'credentials', 'Windows drops the trailing dot');
  // Same rule as .pem and .key: an exact name or an extension at the end of the base name; look-alikes stay allowed.
  for (const p of ['npmrc.md', 'my.netrc.txt', 'netrc', 'cert.pfx.md', 'cert.p12.md', 'pfx', 'p12', '.npmrc.example', '.git-credentials.md', 'git-credentials', 'docs/.npmrc/readme.md/x.md']) {
    assert.equal(sensitiveKind(p, win), null, `should be allowed: ${p}`);
  }
});

test('relative paths are resolved against cwd before they are classified', () => {
  assert.equal(sensitiveKind('config', { ...win, cwd: fix('<C>\\home\\Dev\\.ssh') }), 'ssh');
  assert.equal(sensitiveKind('../.env', { ...win, cwd: fix('<C>\\proj\\sub') }), 'env-file');
  assert.equal(sensitiveKind('x', { ...win, cwd: fix('<C>\\proj') }), null);
});

test('the normalizer unifies separators, drive letters, MSYS, home, UNC, quotes and traversal', () => {
  const cases = [
    ['<C>\\home\\Dev\\a', '<c>/home/Dev/a'],
    ['<C>/x', '<c>/x'],
    ['<c>/x', '<c>/x'],
    ['/c/home/x', '<c>/home/x'],
    ['/C/', '<c>/'],
    ['/cygdrive/d/x', '<d>/x'],
    ['~', '<c>/home/Dev'],
    ['~/x', '<c>/home/Dev/x'],
    ['~\\x', '<c>/home/Dev/x'],
    ['%USERPROFILE%\\.ssh\\id_rsa', '<c>/home/Dev/.ssh/id_rsa'],
    ['%userprofile%/x', '<c>/home/Dev/x'],
    ['$HOME/x', '<c>/home/Dev/x'],
    ['${HOME}/x', '<c>/home/Dev/x'],
    ['$env:USERPROFILE\\x', '<c>/home/Dev/x'],
    ['$USERPROFILE/x', '<c>/home/Dev/x'],
    ['${USERPROFILE}\\x', '<c>/home/Dev/x'],
    ['$userprofile', '<c>/home/Dev'],
    ['\\\\server\\share\\a\\..\\b', '//server/share/b'],
    ['//server/share', '//server/share'],
    ['//server/share/../../x', '//server/share/x'],
    ['"<C>\\Program Files\\x"', '<c>/Program Files/x'],
    ["'~/x'", '<c>/home/Dev/x'],
    ['<C>/a/b/../../c', '<c>/c'],
    ['<c>/a/../../..', '<c>/'],
    ['<C>/a/./b//c/', '<c>/a/b/c'],
    ['x/../y', '<c>/proj/y'],
    ['./a', '<c>/proj/a'],
  ];
  for (const [input, expected] of cases) assert.equal(normalizePath(fix(input), win), fix(expected), input);
  assert.equal(normalizePath('/home/dev/../v//w', posix), '/home/v/w');
  assert.equal(normalizePath('/c/x', posix), '/c/x', 'MSYS drives only apply on Windows');
  assert.equal(normalizePath('~/x', posix), '/home/dev/x');
  assert.equal(normalizePath('../../../..', posix), '/');
});

test('containment: equal to the root counts, a sibling that shares the prefix does not', () => {
  assert.ok(isInside(fix('<c>/scratch'), fix('<c>/scratch'), win));
  assert.ok(isInside(fix('<c>/scratch/a/b'), fix('<c>/scratch'), win));
  assert.ok(isInside(fix('<C>\\Scratch\\a'), fix('<c>/scratch/'), win));
  assert.ok(isInside(fix('<c>/x'), fix('<c>/'), win));
  assert.ok(!isInside(fix('<c>/scratch-x/a'), fix('<c>/scratch'), win));
  assert.ok(!isInside(fix('<c>/scratch-x'), fix('<c>/scratch'), win));
  assert.ok(!isInside(fix('<c>/scratch/../etc'), fix('<c>/scratch'), win));
  assert.ok(!isInside(fix('<c>/scratc'), fix('<c>/scratch'), win));
  assert.ok(isInside('/A/b', '/a', { ...posix, platform: 'darwin' }));
  assert.ok(!isInside('/A/b', '/a', posix), 'case matters on Linux');
  assert.ok(isInside('//server/share/a', '//server/share', win));
  assert.ok(!isInside('//server/share2/a', '//server/share', win));
});

test('a junction out of a folder is seen through: containment and sensitivity use the real path', () => {
  const scratch = path.join(root, 'scratch');
  const outside = path.join(root, 'outside');
  const ssh = path.join(root, 'home', '.ssh');
  for (const d of [scratch, outside, ssh]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(ssh, 'id_x'), 'fake');
  fs.writeFileSync(path.join(outside, 'f.txt'), 'fake');
  fs.symlinkSync(outside, path.join(scratch, 'link'), 'junction');
  fs.symlinkSync(ssh, path.join(scratch, 'sshlink'), 'junction');

  assert.ok(!isInside(path.join(scratch, 'link', 'f.txt'), scratch));
  assert.ok(!isInside(path.join(scratch, 'link', 'not-yet-there.txt'), scratch), 'a file that does not exist yet under the link');
  assert.ok(isInside(path.join(scratch, 'plain', 'new.txt'), scratch), 'a path that does not exist at all stays lexical');
  const viaDotDot = `${fwd(scratch)}/link/../esc.txt`;
  assert.equal(normalizePath(viaDotDot), fwd(path.join(root, 'esc.txt')), '`..` after a link is the link target\'s parent');
  assert.ok(!isInside(viaDotDot, scratch));
  assert.equal(normalizePath(path.join(scratch, 'link', 'f.txt')), fwd(path.join(outside, 'f.txt')));
  assert.equal(sensitiveKind(path.join(scratch, 'sshlink', 'id_x')), 'ssh');
  assert.equal(sensitiveKind(path.join(scratch, 'sshlink', 'missing')), 'ssh');
  assert.equal(sensitiveKind(path.join(scratch, 'link', 'f.txt')), null);
  assert.equal(sensitiveKind('sshlink/id_x', { cwd: scratch }), 'ssh');
});

test('realpath resolves on disk by default; a UNC path is never resolved on disk', () => {
  const dir = path.join(root, 'real');
  fs.mkdirSync(dir);
  assert.equal(normalizePath(dir), fwd(dir));
  assert.equal(normalizePath('//no-such-host.invalid/share/a'), '//no-such-host.invalid/share/a');
});

test('on Windows trailing dots and spaces of a segment are dropped, as the file system does', () => {
  const sensitive = ['.env.', '.env..', '.env ', '".env "', '.env. .', 'a/.env./', '.ssh./id_rsa', '.ssh /x', 'secrets./x', 'id_rsa.', 'cert.pem ', 'credentials.json.'];
  for (const p of sensitive) assert.ok(sensitiveKind(p, { ...win }), `should be sensitive: ${JSON.stringify(p)}`);
  assert.equal(normalizePath(fix('<C>/a./b /c.'), win), fix('<c>/a/b/c'));
  assert.equal(normalizePath('x/../y', win), fix('<c>/proj/y'), '`.` and `..` segments are traversal, not trailing dots');
  assert.equal(normalizePath('./a/.', win), fix('<c>/proj/a'));
  assert.ok(isInside(fix('<c>/scratch./x'), fix('<c>/scratch'), win));
  assert.equal(sensitiveKind('.env.', { ...posix }), null, 'only Windows ignores trailing dots');
  assert.equal(normalizePath('/a./b', posix), '/a./b');
  assert.equal(sensitiveKind('.env.example', { ...win }), null);
});
