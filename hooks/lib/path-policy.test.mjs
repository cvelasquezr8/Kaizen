import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pathPolicy from './path-policy.mjs';
import { normalizePath, isInside, sensitiveKind } from './path-policy.mjs';

// Set by the 'path matrix with the cache on' test, which runs this file again in a child process.
const CACHE_ON = process.env.PATH_POLICY_TEST_CACHE === '1';
if (CACHE_ON) pathPolicy.enablePathCache();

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

test('the dot-prefixed login file and .key files are sensitive at any depth, their look-alikes are not', () => {
  for (const p of ['.credentials.json', 'home/.claude/.credentials.json', '~/.claude/.credentials.json', 'a/b/.Credentials.JSON']) {
    assert.equal(sensitiveKind(p, win), 'credentials', p);
    assert.equal(sensitiveKind(p, posix), 'credentials', p);
  }
  for (const p of ['.credentials.json.', '.credentials.json ']) assert.equal(sensitiveKind(p, win), 'credentials', `Windows drops the trailing character: ${JSON.stringify(p)}`);
  assert.equal(sensitiveKind('.credentials.json.', posix), null, 'only Windows ignores trailing dots');
  for (const p of ['server.key', 'certs/TLS.KEY']) assert.equal(sensitiveKind(p, win), 'private-key', p);
  for (const p of ['credentials.json.md', 'my.credentials.json.txt', 'credentials.jsonc', '.credentials.json.md', '.credentials.jsonc', 'keyboard.key.md', 'my.credentials.json', 'xcredentials.json', '.credentialsxjson', '.credentials']) {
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

// ---- the opt-in realpath cache (enablePathCache) ----
// The cache is module-level state, so each case runs in a fresh node process and prints its result as JSON.
const policyUrl = new URL('./path-policy.mjs', import.meta.url).href;
let childN = 0;
const child = (body, ...args) => {
  const file = path.join(root, `child-${++childN}.mjs`);
  fs.writeFileSync(file, body);
  const r = spawnSync(process.execPath, [file, policyUrl, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
// argv: policy url, 'on' | 'off', two paths. Prints every string handed to fs.realpathSync.native.
const COUNT_REALPATH = `
import fs from 'node:fs';
const calls = [];
const native = fs.realpathSync.native;
fs.realpathSync.native = (p, ...rest) => { calls.push(p); return native(p, ...rest); };
const policy = await import(process.argv[2]);
if (typeof policy.enablePathCache !== 'function') throw new Error('enablePathCache is not exported');
if (process.argv[3] === 'on') policy.enablePathCache();
policy.normalizePath(process.argv[4]);
policy.normalizePath(process.argv[5]);
fs.realpathSync.native = native;
console.log(JSON.stringify(calls));
`;
const twoFiles = () => {
  const dir = path.join(root, 'cached');
  fs.mkdirSync(dir, { recursive: true });
  const files = ['a.txt', 'b.txt'].map((f) => path.join(dir, f));
  for (const f of files) fs.writeFileSync(f, 'x');
  return files;
};

test('realpath cache: one disk resolve per prefix', { skip: CACHE_ON }, () => {
  const files = twoFiles();
  const on = child(COUNT_REALPATH, 'on', ...files);
  const off = child(COUNT_REALPATH, 'off', ...files);
  assert.equal(new Set(on).size, on.length, `a prefix was resolved twice: ${JSON.stringify(on)}`);
  assert.deepEqual(new Set(on), new Set(off), 'the cache resolves the same prefixes, only once each');
  assert.ok(on.length < off.length, `${on.length} resolves with the cache, ${off.length} without`);
});

test('realpath cache: off by default', { skip: CACHE_ON }, () => {
  const files = twoFiles();
  const segments = files[0].slice(path.parse(files[0]).root.length).split(path.sep).filter(Boolean).length;
  assert.equal(child(COUNT_REALPATH, 'off', ...files).length, 2 * segments, 'one resolve per existing segment per call');
});

// argv: policy url, 'on' | 'off', prefix, word 1 (missing, under the prefix), word 2 (through a junction under the prefix).
// The first realpath of the prefix fails once with EBUSY, like a file locked by another process for a moment.
const TRANSIENT_REALPATH = `
import fs from 'node:fs';
const [, , url, mode, prefix, word1, word2] = process.argv;
const same = (a, b) => a.replace(/\\\\/g, '/').toLowerCase() === b.replace(/\\\\/g, '/').toLowerCase();
const native = fs.realpathSync.native;
let thrown = false;
const missingCalls = [];
fs.realpathSync.native = (p, ...rest) => {
  if (same(p, word1)) missingCalls.push(p);
  if (!thrown && same(p, prefix)) { thrown = true; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }
  return native(p, ...rest);
};
const policy = await import(url);
if (mode === 'on') policy.enablePathCache();
const first = policy.sensitiveKind(word1);
const second = policy.sensitiveKind(word2);
policy.sensitiveKind(word1);
policy.sensitiveKind(word1);
fs.realpathSync.native = native;
console.log(JSON.stringify({ first, second, thrown, missingCalls: missingCalls.length }));
`;

test('realpath cache: a transient realpath error is not cached', { skip: CACHE_ON }, () => {
  const dir = path.join(root, 'transient');
  const prefix = path.join(dir, 'p');
  const secrets = path.join(dir, 'secrets');
  for (const d of [prefix, secrets]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(secrets, path.join(prefix, 'alias'), 'junction');
  const args = [prefix, path.join(prefix, 'a'), path.join(prefix, 'alias', 'x')];
  const off = child(TRANSIENT_REALPATH, 'off', ...args);
  const on = child(TRANSIENT_REALPATH, 'on', ...args);
  assert.ok(off.thrown && on.thrown, 'the injected error fired in both runs');
  assert.equal(off.second, 'secrets-folder', 'with the cache off the junction is followed');
  assert.equal(on.second, off.second, 'a transient error on the shared prefix must not stop later words from following links');
  assert.equal(on.missingCalls, 1, 'a missing path is cached after its first failed resolve');
});

test('path matrix with the cache on', { skip: CACHE_ON }, () => {
  // This file again, with the cache turned on at the top: every assertion above must hold the same as with the cache off.
  const env = { ...process.env, PATH_POLICY_TEST_CACHE: '1' };
  delete env.NODE_TEST_CONTEXT; // lets the child run the file as a plain script instead of as a nested test child
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /fail 0/);
});

test('realpath cache: a link swapped between two processes is seen', { skip: CACHE_ON }, () => {
  const dir = path.join(root, 'swap');
  fs.mkdirSync(path.join(dir, 'plain-dir'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'secret-dir', '.env'), { recursive: true });
  for (const f of ['plain.txt', '.env']) fs.writeFileSync(path.join(dir, f), 'x');
  const alias = path.join(dir, 'alias');
  // A file link needs a privilege on Windows; a folder junction does not, and a folder named .env is just as sensitive.
  const kinds = [
    { type: 'file', plain: path.join(dir, 'plain.txt'), secret: path.join(dir, '.env') },
    { type: 'junction', plain: path.join(dir, 'plain-dir'), secret: path.join(dir, 'secret-dir', '.env') },
  ];
  const errors = [];
  let link;
  for (const k of kinds) {
    try { fs.symlinkSync(k.plain, alias, k.type); link = k; break; } catch (e) { errors.push(`${k.type}: ${e.code}`); }
  }
  assert.ok(link, `neither a file link nor a folder junction can be created here (${errors.join(', ')}); this test cannot run`);
  const KIND = 'const policy = await import(process.argv[2]); policy.enablePathCache(); console.log(JSON.stringify(policy.sensitiveKind(process.argv[3])));';
  assert.equal(child(KIND, alias), null, 'process 1 sees the alias pointing at a plain file');
  fs.unlinkSync(alias);
  fs.symlinkSync(link.secret, alias, link.type);
  assert.equal(child(KIND, alias), 'env-file', 'process 2 sees the alias pointing at the sensitive file');
});
