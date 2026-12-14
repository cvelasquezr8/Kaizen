import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ap from './audit-packet.mjs';
import { runCommand } from './audit-packet.mjs';

const script = fileURLToPath(new URL('./audit-packet.mjs', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-audit-packet-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
let counter = 0;
const tmp = (label) => {
  const dir = path.join(scratch, `${label}-${counter++}`);
  fs.mkdirSync(dir);
  return dir;
};
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};

// A repo with one commit; the identity lives only in this temp repo.
function makeRepo() {
  const dir = tmp('repo');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'tester');
  git(dir, 'config', 'core.autocrlf', 'false');
  write(dir, 'app.js', 'one\ntwo\nthree\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

const SPEC = '# Plan\n\n## Goal\nGoal text.\n\n## Specs\n- S1 First rule.\n- S2 Second rule.\n- S3 Third rule.\n\n## Tasks\nTask table.\n';
function makeSpec(text = SPEC) {
  const file = path.join(tmp('spec'), 'plan.md');
  fs.writeFileSync(file, text);
  return file;
}

function packet(repo, extra = [], spec = makeSpec()) {
  const out = path.join(tmp('out'), 'packet.md');
  const r = spawnSync(process.execPath, [script, '--repo', repo, '--base', 'HEAD', '--spec', spec, '--out', out, ...extra], { encoding: 'utf8' });
  return { ...r, out, text: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null };
}

test('a tracked change and an untracked file both appear in the diff', () => {
  const repo = makeRepo();
  write(repo, 'app.js', 'one\nTWO\nthree\n');
  write(repo, 'src/new.js', 'export const added = 1;\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /^-two\r?$/m);
  assert.match(r.text, /^\+TWO\r?$/m);
  assert.match(r.text, /^\+\+\+ b\/src\/new\.js\r?$/m);
  assert.match(r.text, /^\+export const added = 1;\r?$/m);
  assert.match(r.text, /\| app\.js \| \+1 \| -1 \|/);
  assert.match(r.text, /\| src\/new\.js \| \+1 \| -0 \|/);
  assert.match(r.text, /- Files: 2\b/);
});

test('a sensitive file is skipped and its content never appears', () => {
  const repo = makeRepo();
  write(repo, '.env', 'API_TOKEN=super-secret-value\n');
  write(repo, 'certs/server.key', 'PRIVATE-KEY-BODY\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /skipped \(sensitive\): \.env/);
  assert.match(r.text, /skipped \(sensitive\): certs\/server\.key/);
  assert.ok(!r.text.includes('super-secret-value'));
  assert.ok(!r.text.includes('PRIVATE-KEY-BODY'));
});

test('a tracked sensitive file that changed is skipped too', () => {
  const repo = makeRepo();
  write(repo, '.env', 'OLD=old-secret\n');
  git(repo, 'add', '-f', '.env');
  git(repo, 'commit', '-q', '-m', 'add env');
  write(repo, '.env', 'NEW=new-secret\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /skipped \(sensitive\): \.env/);
  assert.ok(!r.text.includes('old-secret') && !r.text.includes('new-secret'));
});

test('registry, netrc and PKCS#12 files are skipped, untracked or tracked and changed', () => {
  const repo = makeRepo();
  write(repo, 'client.p12', 'OLD-P12-BODY\n');
  git(repo, 'add', '-f', 'client.p12');
  git(repo, 'commit', '-q', '-m', 'add p12');
  write(repo, 'client.p12', 'NEW-P12-BODY\n');
  write(repo, '.npmrc', '//registry.example.com/:_authToken=NPMRC-TOKEN-BODY\n');
  write(repo, 'deploy/.git-credentials', 'protocol=https password=GITCRED-BODY\n');
  write(repo, 'home/.netrc', 'password NETRC-BODY\n');
  write(repo, 'store.pfx', 'PFX-BODY\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  for (const f of ['client\\.p12', '\\.npmrc', 'deploy\\/\\.git-credentials', 'home\\/\\.netrc', 'store\\.pfx']) assert.match(r.text, new RegExp(`skipped \\(sensitive\\): ${f}`));
  for (const body of ['OLD-P12-BODY', 'NEW-P12-BODY', 'NPMRC-TOKEN-BODY', 'GITCRED-BODY', 'NETRC-BODY', 'PFX-BODY']) assert.ok(!r.text.includes(body), body);
});

test('a binary file is one line, not content', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'logo.bin'), Buffer.from([1, 2, 0, 3, 4]));
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /^binary: logo\.bin\r?$/m);
});

test('--sections picks exactly the named specs', () => {
  const r = packet(makeRepo(), ['--sections', 'S1,S3']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /- S1 First rule\./);
  assert.match(r.text, /- S3 Third rule\./);
  assert.ok(!r.text.includes('S2 Second rule'));
  assert.ok(!r.text.includes('Task table.'));
});

test('without --sections the whole Specs section is verbatim and stops at the next heading', () => {
  const r = packet(makeRepo());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /- S1 First rule\.\r\n- S2 Second rule\.\r\n- S3 Third rule\./);
  assert.ok(!r.text.includes('Goal text.') && !r.text.includes('Task table.'));
});

test('an unknown section exits 2 with a message and writes nothing', () => {
  const r = packet(makeRepo(), ['--sections', 'S1,S9']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown section S9/);
  assert.equal(r.text, null);
});

test('a spec file without a Specs heading exits 2', () => {
  const r = packet(makeRepo(), [], makeSpec('# Plan\n\n## Goal\nNothing here.\n'));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Specs/);
});

test('usage errors exit 2', () => {
  for (const args of [[], ['--repo', '.'], ['--bogus', 'x'], ['--repo']]) {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /usage: node audit-packet\.mjs/);
  }
});

test('a git error exits 1 with the git message', () => {
  const r = packet(tmp('not-a-repo'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a git repository/i);
});

test('--run records a failing exit code and the packet is still written', () => {
  const repo = makeRepo();
  const r = packet(repo, ['--run', 'node -e "console.log(\'hello out\'); console.error(\'hello err\'); process.exit(3)"', '--run', 'node -e "console.log(\'second ok\')"']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /### node -e "console\.log\('hello out'\)[^\r\n]*\r\nexit 3, [\d.]+ s/);
  assert.match(r.text, /hello out/);
  assert.match(r.text, /hello err/);
  assert.match(r.text, /exit 0, [\d.]+ s/);
  assert.match(r.text, /second ok/);
});

test('command output is capped at 20000 chars with a cut line', () => {
  const r = packet(makeRepo(), ['--run', 'node -e "process.stdout.write(\'x\'.repeat(30000))"']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /\.\.\. cut 10000 chars/);
  assert.ok(r.text.length < 25000);
});

test('runCommand reports a timeout instead of hanging', async () => {
  const r = await runCommand('node -e "setTimeout(() => {}, 4000)"', process.cwd(), 300);
  assert.match(String(r.exit), /^timeout after/);
});

test('over --max-bytes the packet is still written, with a warning and exit 0', () => {
  const repo = makeRepo();
  write(repo, 'big.txt', 'line of text\n'.repeat(500));
  const r = packet(repo, ['--max-bytes', '2000']);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /audit-packet: \d+ bytes, over the 2000 cap: narrow --sections or split the task/);
  assert.match(r.text, /^\+line of text\r?$/m);
});

test('under the cap there is no warning', () => {
  const r = packet(makeRepo());
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

test('sections come in the fixed order and the output is CRLF only', () => {
  const repo = makeRepo();
  write(repo, 'app.js', 'one\nTWO\nthree\n');
  const r = packet(repo, ['--run', 'node -e "console.log(1)"']);
  const at = ['# Audit packet', '## Specs', '## Validators', '## Changed files', '## Diff'].map((h) => r.text.indexOf(h));
  assert.ok(at.every((n) => n >= 0), String(at));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  assert.ok(!/(?<!\r)\n/.test(r.text), 'a bare LF is left');
});

test('--context sets the lines around a hunk', () => {
  const repo = makeRepo();
  write(repo, 'long.txt', Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n') + '\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'long');
  write(repo, 'long.txt', Array.from({ length: 20 }, (_, i) => (i === 10 ? 'CHANGED' : `l${i}`)).join('\n') + '\n');
  const wide = packet(repo, ['--context', '5']);
  const narrow = packet(repo, ['--context', '0']);
  assert.match(wide.text, /^ l5\r?$/m);
  assert.ok(!/^ l9\r?$/m.test(narrow.text));
});

test('the packet file written by a previous run is not packed into the next one', () => {
  const repo = makeRepo();
  const out = path.join(repo, 'packet.md');
  const args = [script, '--repo', repo, '--base', 'HEAD', '--spec', makeSpec(), '--out', out];
  assert.equal(spawnSync(process.execPath, args, { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, args, { encoding: 'utf8' }).status, 0);
  assert.ok(!fs.readFileSync(out, 'utf8').includes('+++ b/packet.md'));
});

// Round 2: shell, pathspecs, renames, spec path, continuation lines, labels, bytes.
const READ = (out) => fs.readFileSync(out, 'utf8');
const SECRET_FILE = 'TOKEN=alpha-secret\nline2\nline3\nline4\nline5\nline6\n';

test('--run executes POSIX-style commands faithfully', () => {
  const r = packet(makeRepo(), ['--run', "node -e 'console.log(42)'; exit 3"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /exit 3, [\d.]+ s/);
  assert.match(r.text, /^42\r?$/m);
});

test('findBash skips the System32 launcher and keeps PATH order', () => {
  const sys = tmp('Windows');
  const sys32 = path.join(sys, 'System32');
  const good = tmp('gitbin');
  const later = tmp('later');
  for (const d of [sys32, good, later]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'bash.exe'), ''); }
  const list = [sys32, good, later].join(path.delimiter);
  assert.equal(path.resolve(ap.findBash(list, 'win32')), path.join(good, 'bash.exe'));
  assert.equal(ap.findBash(sys32, 'win32'), null);
  assert.equal(ap.findBash(tmp('empty'), 'win32'), null);
});

test('a missing shell is recorded as n/a and the packet is still written', async () => {
  const r = await runCommand('echo hi', process.cwd(), 1000, null);
  assert.equal(r.exit, 'n/a');
  assert.match(r.output, /shell not found: bash/);
  const repo = makeRepo();
  const out = path.join(tmp('out'), 'packet.md');
  const text = await ap.buildPacket({ repo, base: 'HEAD', spec: makeSpec(), out, run: ['echo hi'], context: 3, shell: null });
  assert.match(text, /### echo hi\r\nexit n\/a, [\d.]+ s/);
  assert.match(text, /shell not found: bash/);
});

test('split UTF-8 output stays intact', async () => {
  const r = await runCommand("node -e 'process.stdout.write(Buffer.from([0xe2,0x82])); setTimeout(() => process.stdout.write(Buffer.from([0xac])), 300)'", process.cwd(), 10000);
  assert.equal(r.output, '\u20ac');
});

test('a glob-looking path is matched literally, never widened to a sensitive file', () => {
  const repo = makeRepo();
  write(repo, '.env', 'OLD=old-secret\n');
  write(repo, '.en[v]', 'old-plain\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'two files');
  write(repo, '.env', 'NEW=new-secret\n');
  write(repo, '.en[v]', 'new-plain\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /^\+new-plain\r?$/m);
  assert.match(r.text, /skipped \(sensitive\): \.env\r?$/m);
  assert.ok(!r.text.includes('old-secret') && !r.text.includes('new-secret'));
});

for (const [label, edit] of [['unchanged', false], ['edited', true]]) {
  test(`a renamed sensitive file is one skipped line, ${label}`, () => {
    const repo = makeRepo();
    write(repo, '.env', SECRET_FILE);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'env');
    git(repo, 'mv', '.env', 'config.txt');
    if (edit) write(repo, 'config.txt', SECRET_FILE.replace('line3', 'edited-line'));
    const r = packet(repo);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.text, /skipped \(sensitive\): \.env -> config\.txt\r?$/m);
    assert.ok(!r.text.includes('alpha-secret') && !r.text.includes('edited-line') && !r.text.includes('line2'));
  });
}

test('a renamed ordinary file shows as a rename, not as binary', () => {
  const repo = makeRepo();
  git(repo, 'mv', 'app.js', 'main.js');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /^rename from app\.js\r?$/m);
  assert.match(r.text, /^rename to main\.js\r?$/m);
  assert.ok(!r.text.includes('binary:'));
});

test('a sensitive --spec path exits 2 and writes nothing', () => {
  const dir = tmp('spec');
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, SPEC);
  const r = packet(makeRepo(), [], file);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /spec path is sensitive/);
  assert.equal(r.text, null);
});

test('--sections keeps continuation lines of a spec bullet', () => {
  const spec = makeSpec('## Specs\n- S1 First rule,\n  continued here.\n\n  Second paragraph.\n- S2 Second rule.\n- S3 Third rule.\n### Notes\nnot a spec\n');
  const r = packet(makeRepo(), ['--sections', 'S1'], spec);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /- S1 First rule,\r\n {2}continued here\.\r\n\r\n {2}Second paragraph\./);
  assert.ok(!r.text.includes('S2 Second rule'));
  const last = packet(makeRepo(), ['--sections', 'S3'], spec);
  assert.ok(last.text.includes('- S3 Third rule.') && !last.text.includes('not a spec'));
});

test('an empty new file is labelled empty, tracked or untracked, never binary', () => {
  const repo = makeRepo();
  write(repo, 'staged-empty.txt', '');
  git(repo, 'add', 'staged-empty.txt');
  write(repo, 'loose-empty.txt', '');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /^empty: staged-empty\.txt\r?$/m);
  assert.match(r.text, /^empty: loose-empty\.txt\r?$/m);
  assert.ok(!r.text.includes('binary:'));
});

test('a mode-only change prints the old and new mode', () => {
  const repo = makeRepo();
  git(repo, 'update-index', '--chmod=+x', 'app.js');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.text, /^mode: app\.js 100644 -> 100755\r?$/m);
  assert.ok(!r.text.includes('binary:'));
});

test('a changed binary file is labelled binary because git says so', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'logo.bin'), Buffer.from([1, 2, 0, 3]));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'bin');
  fs.writeFileSync(path.join(repo, 'logo.bin'), Buffer.from([9, 2, 0, 3]));
  const r = packet(repo);
  assert.match(r.text, /^binary: logo\.bin\r?$/m);
});

test('an untracked file without a final newline gets the marker', () => {
  const repo = makeRepo();
  write(repo, 'tail.txt', 'first\nlast');
  const r = packet(repo);
  assert.match(r.text, /^\+last\r\n\\ No newline at end of file\r\n/m);
  write(repo, 'tail.txt', 'first\nlast\n');
  assert.ok(!packet(repo).text.includes('No newline'));
});

test('the written packet has CRLF at every line end, checked on the bytes', () => {
  const repo = makeRepo();
  write(repo, 'app.js', 'one\nTWO\nthree\n');
  write(repo, 'extra.txt', 'a\nb');
  const r = packet(repo, ['--run', 'node -e "console.log(1)"']);
  const bytes = fs.readFileSync(r.out);
  let lone = 0;
  let crlf = 0;
  bytes.forEach((b, i) => { if (b === 0x0a) { if (bytes[i - 1] === 0x0d) crlf++; else lone++; } });
  assert.equal(lone, 0);
  assert.ok(crlf > 10);
});
