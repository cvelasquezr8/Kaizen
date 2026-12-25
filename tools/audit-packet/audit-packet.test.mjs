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

// Project policy section: --policy (repeatable) or the repo's .kaizen/overrides.md, quoted between Specs and Validators.
const NONE_LINE = 'None: no --policy given and no .kaizen/overrides.md in the repo.';
const slash = (p) => p.replace(/\\/g, '/');
const lineAt = (text, heading) => text.split('\r\n').filter((l) => l === heading).length;

// Runs the packet with a --run command that would create a flag file, so a refusal can prove it ran nothing.
function policyRun(policyArgs, repo = makeRepo()) {
  const flag = path.join(tmp('ran'), 'ran.flag');
  return { flag, r: packet(repo, [...policyArgs, '--run', `touch "${slash(flag)}"`]) };
}

function assertRefused({ r, flag }, message, marker) {
  assert.equal(r.status, 2, r.stderr);
  const lines = r.stderr.split(/\r?\n/);
  assert.equal(lines[0], message);
  assert.ok(lines[1].startsWith('usage: '), lines[1]);
  assert.equal(r.text, null, 'an --out file was written');
  assert.ok(!fs.existsSync(flag), 'a --run command ran');
  if (marker) assert.ok(!r.stdout.includes(marker) && !r.stderr.includes(marker), 'the refused content leaked');
}

test('the --run flag file is created when nothing refuses (control for the refusal tests)', () => {
  const { flag, r } = policyRun([]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(flag));
});

test('the default .kaizen/overrides.md is quoted between Specs and Validators', () => {
  const repo = makeRepo();
  write(repo, '.kaizen/overrides.md', '## Rules\nNever log a card number.\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.text.includes('\r\n## Project policy\r\n### .kaizen/overrides.md\r\n```\r\n## Rules\r\nNever log a card number.\r\n```\r\n\r\n## Validators\r\n'), r.text);
  const at = ['# Audit packet', '## Specs', '## Project policy', '## Validators', '## Changed files', '## Diff'].map((h) => r.text.indexOf(h));
  assert.ok(at.every((n) => n >= 0), String(at));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  assert.ok(!r.text.includes(NONE_LINE));
});

test('two --policy files are quoted in the order given and replace the default', () => {
  const repo = makeRepo();
  write(repo, '.kaizen/overrides.md', 'DEFAULT-POLICY-TEXT\n');
  const dir = tmp('policies');
  const b = path.join(dir, 'b.md');
  const a = path.join(dir, 'a.md');
  fs.writeFileSync(b, 'second-by-name first-given\n');
  fs.writeFileSync(a, 'first-by-name second-given\n');
  const r = packet(repo, ['--policy', b, '--policy', a]);
  assert.equal(r.status, 0, r.stderr);
  const [ib, ia] = [`### ${b}\r\n`, `### ${a}\r\n`].map((h) => r.text.indexOf(h));
  assert.ok(ib > 0 && ia > ib, `${ib} ${ia}`);
  assert.ok(r.text.includes('first-given') && r.text.includes('second-given'));
  assert.ok(r.text.indexOf('first-given') < r.text.indexOf('second-given'));
  // The untracked default file still shows in the diff; only the policy section must leave it out.
  const section = r.text.slice(r.text.indexOf('## Project policy'), r.text.indexOf('## Validators'));
  assert.ok(!section.includes('DEFAULT-POLICY-TEXT') && !section.includes('### .kaizen/overrides.md'));
});

test('policy text with a longer fence and a Validators heading stays inside its fence', () => {
  const repo = makeRepo();
  const text = 'Intro\n```js\ncode\n```\n## Validators\nfake validators\n## Diff\nfake diff\n';
  write(repo, '.kaizen/overrides.md', text);
  const r = packet(repo, ['--run', 'node -e "console.log(1)"']);
  assert.equal(r.status, 0, r.stderr);
  const fenced = `\`\`\`\`\r\n${text.replace(/\n$/, '').replace(/\n/g, '\r\n')}\r\n\`\`\`\``;
  const open = r.text.indexOf(fenced);
  assert.ok(open > 0, 'policy not quoted verbatim in a 4-backtick fence');
  const realValidators = r.text.lastIndexOf('\r\n## Validators\r\n');
  assert.ok(realValidators >= open + fenced.length, 'the real Validators heading is not after the fence');
  assert.equal(lineAt(r.text, '## Project policy'), 1);
  assert.equal(lineAt(r.text, '## Changed files'), 1);
  assert.ok(r.text.indexOf('\r\n## Changed files\r\n') > realValidators);
});

test('with no policy source the section is the fixed None line', () => {
  const r = packet(makeRepo());
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.text.includes(`\r\n## Project policy\r\n${NONE_LINE}\r\n\r\n## Validators\r\n`), r.text);
});

test('a .kaizen/overrides.md that is a folder is no source: the None line', () => {
  const repo = makeRepo();
  write(repo, '.kaizen/overrides.md/note.txt', 'inside a folder\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.text.includes(`## Project policy\r\n${NONE_LINE}\r\n`));
  assert.ok(!r.text.includes('### .kaizen/overrides.md'));
});

test('a sensitive --policy file exits 2, writes nothing, runs nothing and never shows its content', () => {
  const file = path.join(tmp('pol'), '.env');
  fs.writeFileSync(file, 'API_TOKEN=POLICY-ENV-MARKER\n');
  assertRefused(policyRun(['--policy', file]), `policy path is sensitive: ${file}`, 'POLICY-ENV-MARKER');
});

test('the sensitive check runs before any stat: a FOLDER called .env says sensitive, not not found', () => {
  const dir = path.join(tmp('pol'), '.env');
  fs.mkdirSync(dir);
  assertRefused(policyRun(['--policy', dir]), `policy path is sensitive: ${dir}`);
});

test('a --policy path through a junction into a .ssh folder is sensitive', () => {
  const real = path.join(tmp('holder'), '.ssh');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'policy.md'), 'JUNCTION-SSH-MARKER\n');
  const link = path.join(tmp('links'), 'jl');
  fs.symlinkSync(real, link, 'junction');
  const given = `${link}/policy.md`;
  assertRefused(policyRun(['--policy', given]), `policy path is sensitive: ${given}`, 'JUNCTION-SSH-MARKER');
});

test('a default .kaizen junction into a secrets folder is sensitive', () => {
  const real = path.join(tmp('holder'), 'secrets');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'overrides.md'), 'JUNCTION-SECRETS-MARKER\n');
  const repo = makeRepo();
  fs.symlinkSync(real, path.join(repo, '.kaizen'), 'junction');
  assertRefused(policyRun([], repo), 'policy path is sensitive: .kaizen/overrides.md', 'JUNCTION-SECRETS-MARKER');
});

test('a file symlink to a sensitive file is sensitive (skipped where the OS refuses symlinks)', (t) => {
  const real = path.join(tmp('holder'), '.ssh');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'policy.md'), 'SYMLINK-MARKER\n');
  const link = path.join(tmp('links'), 'policy.md');
  try { fs.symlinkSync(path.join(real, 'policy.md'), link, 'file'); } catch (e) { t.skip(`file symlink not allowed here: ${e.code}`); return; }
  assertRefused(policyRun(['--policy', link]), `policy path is sensitive: ${link}`, 'SYMLINK-MARKER');
});

test('a missing --policy file exits 2 with policy file not found', () => {
  const file = path.join(tmp('pol'), 'nope.md');
  assertRefused(policyRun(['--policy', file]), `policy file not found: ${file}`);
});

test('a --policy path that is a plain folder exits 2 with policy file not found', () => {
  const dir = tmp('pol');
  assertRefused(policyRun(['--policy', dir]), `policy file not found: ${dir}`);
});

test('the second of two --policy files is checked too: nothing is written when it is missing', () => {
  const dir = tmp('pol');
  const good = path.join(dir, 'good.md');
  fs.writeFileSync(good, 'fine\n');
  const missing = path.join(dir, 'gone.md');
  assertRefused(policyRun(['--policy', good, '--policy', missing]), `policy file not found: ${missing}`);
});

test('--policy without a value exits 2 with needs a value', () => {
  const r = packet(makeRepo(), ['--policy']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr.split(/\r?\n/)[0], '--policy needs a value');
  assert.equal(r.text, null);
});

test('the usage printed on a usage error shows [--policy <file>]...', () => {
  const r = spawnSync(process.execPath, [script, '--bogus', 'x'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('[--policy <file>]...'), r.stderr);
});

// A repo that lives under a folder called secrets must not refuse every packet: the default file is judged on its
// repo-relative path.
function makeRepoUnderSecrets() {
  const dir = path.join(tmp('holder'), 'secrets', 'repo');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'tester');
  git(dir, 'config', 'core.autocrlf', 'false');
  write(dir, 'app.js', 'one\ntwo\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

test('a repo under a secrets folder with no overrides file still gets a packet with the None line', () => {
  const r = packet(makeRepoUnderSecrets());
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.text.includes(`## Project policy\r\n${NONE_LINE}\r\n`));
});

test('a repo under a secrets folder quotes its own .kaizen/overrides.md', () => {
  const repo = makeRepoUnderSecrets();
  write(repo, '.kaizen/overrides.md', 'Rule inside a secrets-named parent.\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.text.includes('## Project policy\r\n### .kaizen/overrides.md\r\n```\r\nRule inside a secrets-named parent.\r\n```\r\n'));
});

// Correction batch: an unreadable policy file is an I/O error (exit 1), never "no policy"; and a refused file is
// observed to get no fs call at all.
import { pathToFileURL } from 'node:url';

// Preload that makes fs.statSync or fs.realpathSync.native fail with EACCES for paths ending in overrides.md.
const DENY_PRELOAD = String.raw`import fs from 'node:fs';
const deny = (p) => String(p).replace(/\\/g, '/').endsWith('overrides.md');
const boom = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
const stat = fs.statSync;
const real = fs.realpathSync.native;
if (process.env.DENY_MODE === 'stat') fs.statSync = (p, ...a) => (deny(p) ? boom() : stat(p, ...a));
if (process.env.DENY_MODE === 'realpath') fs.realpathSync.native = (p, ...a) => (deny(p) ? boom() : real(p, ...a));
`;

function policyDenied(mode, policyArgs, repo) {
  const preload = path.join(tmp('deny'), 'deny.mjs');
  fs.writeFileSync(preload, DENY_PRELOAD);
  const flag = path.join(tmp('ran'), 'ran.flag');
  const out = path.join(tmp('out'), 'packet.md');
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, '--repo', repo, '--base', 'HEAD', '--spec', makeSpec(), '--out', out, ...policyArgs, '--run', `touch "${slash(flag)}"`],
    { encoding: 'utf8', env: { ...process.env, DENY_MODE: mode } });
  return { r, flag, out };
}

function assertUnreadable({ r, flag, out }, message) {
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr.split(/\r?\n/)[0], message);
  assert.ok(!fs.existsSync(out), 'an --out file was written');
  assert.ok(!fs.existsSync(flag), 'a --run command ran');
}

for (const mode of ['stat', 'realpath']) {
  test(`an existing default overrides file behind an access error (${mode}) exits 1, never the None line`, () => {
    const repo = makeRepo();
    write(repo, '.kaizen/overrides.md', 'Rule that must not vanish.\n');
    assertUnreadable(policyDenied(mode, [], repo), 'policy file unreadable: .kaizen/overrides.md (EACCES)');
  });
}

test('a --policy file behind an access error exits 1 with policy file unreadable', () => {
  const file = path.join(tmp('pol'), 'overrides.md');
  fs.writeFileSync(file, 'rules\n');
  assertUnreadable(policyDenied('stat', ['--policy', file], makeRepo()), `policy file unreadable: ${file} (EACCES)`);
});

// Logs every path-taking fs call (sync, callback and promises forms) whose path contains TRACE_MARK; the filter's own
// link resolution, fs.realpathSync.native, is left unlogged.
function runTraced(mark, policyArgs, repo = makeRepo()) {
  const dir = tmp('trace');
  const tracer = path.join(dir, 'tracer.cjs');
  fs.writeFileSync(tracer, [
    "const fs = require('node:fs'); const mark = process.env.TRACE_MARK; const log = process.env.TRACE_LOG; const append = fs.appendFileSync; let busy = false;",
    "const hit = (n, a) => { if (busy) return; busy = true; try { if (typeof a[0] === 'string' && a[0].replace(/\\\\/g, '/').toLowerCase().includes(mark)) append(log, n + '\\n'); } finally { busy = false; } };",
    "for (const [o, p] of [[fs, 'fs.'], [fs.promises, 'promises.']]) for (const k of Object.keys(o)) { const f = o[k]; if (typeof f !== 'function' || /^[A-Z]/.test(k)) continue;",
    "  const w = function (...a) { hit(p + k, a); return f.apply(this, a); }; Object.assign(w, f); if (f.native) w.native = (...a) => f.native(...a); o[k] = w; }",
  ].join('\n'));
  const log = path.join(dir, 'trace.log');
  fs.writeFileSync(log, '');
  const out = path.join(tmp('out'), 'packet.md');
  const r = spawnSync(process.execPath, ['--require', tracer, script, '--repo', repo, '--base', 'HEAD', '--spec', makeSpec(), '--out', out, ...policyArgs],
    { encoding: 'utf8', env: { ...process.env, TRACE_MARK: mark, TRACE_LOG: log } });
  return { r, out, trace: fs.readFileSync(log, 'utf8') };
}

test('tracer control: an allowed --policy file does show up in the trace', () => {
  const dir = tmp('trace-ok');
  const good = path.join(dir, 'good.md');
  fs.writeFileSync(good, 'fine\n');
  const { r, trace } = runTraced(`${slash(dir).toLowerCase()}/good.md`, ['--policy', good]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(trace.includes('fs.statSync') && trace.includes('fs.readFileSync'), trace);
});

test('a refused --policy file gets no fs call but realpathSync.native (tracer)', () => {
  const dir = tmp('trace');
  const good = path.join(dir, 'good.md'); fs.writeFileSync(good, 'fine\n');
  const bad = path.join(dir, 'tracedir', '.env'); write(dir, 'tracedir/.env', 'X=TRACE-MARKER\n');
  const { r, out, trace } = runTraced('tracedir/.env', ['--policy', good, '--policy', bad]);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr.split(/\r?\n/)[0], `policy path is sensitive: ${bad}`);
  assert.ok(!fs.existsSync(out));
  assert.equal(trace, '', 'the refused file was touched');
});

test('a refused default file behind a .kaizen junction gets no fs call on its target (tracer)', () => {
  const real = path.join(tmp('holder'), 'secrets');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'overrides.md'), 'JUNCTION-TRACE-MARKER\n');
  const repo = makeRepo();
  fs.symlinkSync(real, path.join(repo, '.kaizen'), 'junction');
  // '/overrides.md' matches both the link path and the target path.
  const { r, out, trace } = runTraced('/overrides.md', [], repo);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr.split(/\r?\n/)[0], 'policy path is sensitive: .kaizen/overrides.md');
  assert.ok(!fs.existsSync(out));
  assert.equal(trace, '', 'the junction target was touched');
});

test('an NTFS stream suffix on a sensitive --policy path is still refused', { skip: process.platform !== 'win32' }, () => {
  const dir = tmp('ads'); write(dir, '.env', 'X=ADS-MARKER\n');
  const given = `${path.join(dir, '.env')}::$DATA`;
  assertRefused(policyRun(['--policy', given]), `policy path is sensitive: ${given}`, 'ADS-MARKER');
});

test('a relative --policy is resolved from the cwd and labelled as given; CRLF text keeps the packet CRLF only', () => {
  const dir = tmp('rel'); write(dir, 'pol.md', 'Rule A\r\nRule B');
  const out = path.join(tmp('out'), 'packet.md');
  const r = spawnSync(process.execPath, [script, '--repo', makeRepo(), '--base', 'HEAD', '--spec', makeSpec(), '--out', out, '--policy', 'pol.md'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(out, 'utf8');
  assert.ok(text.includes('## Project policy\r\n### pol.md\r\n```\r\nRule A\r\nRule B\r\n```\r\n\r\n## Validators\r\n'), text);
  assert.equal((text.match(/(?<!\r)\n/g) || []).length, 0);
});

test('a --policy file whose link resolution fails with an access error exits 1 with policy file unreadable', () => {
  const file = path.join(tmp('pol'), 'overrides.md');
  fs.writeFileSync(file, 'rules\n');
  assertUnreadable(policyDenied('realpath', ['--policy', file], makeRepo()), `policy file unreadable: ${file} (EACCES)`);
});

// Production declaration: the packet always ends with a `## Production and logs` section.
const FAIL_TABLE = '| Failure point | Event | Level | Ids | Cause | Decision | Upstream status |\n| --- | --- | --- | --- | --- | --- | --- |\n| rating call | rate_failed | error | account_id, request_id | carrier timeout | retry once | 504 |';
const prodPlan = (header, tail = '') => `# Plan\n\n${header}\n\n## Goal\nGoal text.\n\n## Specs\n- S1 First rule.\n\n## Tasks\nTask table.\n${tail}`;
const prodSection = (text) => text.slice(text.indexOf('## Production and logs'));
const nl = (s) => s.replace(/\r\n/g, '\n');

test('production: yes plan copies the line and the table', () => {
  const repo = makeRepo();
  const r = packet(repo, [], makeSpec(prodPlan('Production code: yes', `\n## Failure and logs\n${FAIL_TABLE}\n\n## Log\nlater text\n`)));
  assert.equal(r.status, 0, r.stderr);
  const section = nl(prodSection(r.text));
  assert.ok(section.startsWith('## Production and logs\nProduction code: yes\nFailure and logs:\n'), section);
  assert.ok(section.includes(FAIL_TABLE), section);
  assert.ok(!section.includes('later text'), 'the section stops at the next heading');
  assert.ok(!section.includes('Failure and logs: missing'));
  assert.equal(r.text.split('## Production and logs').length, 2);
});

test('production: no plan copies the line only', () => {
  const repo = makeRepo();
  const r = packet(repo, [], makeSpec(prodPlan('Production code: no', `\n## Failure and logs\n${FAIL_TABLE}\n`)));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(nl(prodSection(r.text)), '## Production and logs\nProduction code: no\n');
  assert.ok(!r.text.includes('rate_failed'));
  assert.ok(!r.text.includes('Failure and logs'));
});

test('production: missing line is unknown', () => {
  const repo = makeRepo();
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(nl(prodSection(r.text)).startsWith('## Production and logs\nProduction code: unknown\n'), prodSection(r.text));
  assert.ok(!r.text.includes('Failure and logs'));
  // Only the header counts: a line after the first `##` heading, inside a code fence, or one that disagrees with another is not a declaration.
  const late = packet(repo, [], makeSpec('# Plan\n\n## Goal\nProduction code: yes\n\n## Specs\n- S1 First rule.\n'));
  assert.ok(late.text.includes('Production code: unknown'));
  const fenced = packet(repo, [], makeSpec('# Plan\n\n```\nProduction code: yes\n```\n\n## Specs\n- S1 First rule.\n'));
  assert.ok(fenced.text.includes('Production code: unknown'));
  const split = packet(repo, [], makeSpec('# Plan\n\nProduction code: yes\nProduction code: no\n\n## Specs\n- S1 First rule.\n'));
  assert.ok(split.text.includes('Production code: unknown'));
  const word = packet(repo, [], makeSpec('# Plan\n\nProduction code: maybe\n\n## Specs\n- S1 First rule.\n'));
  assert.ok(word.text.includes('Production code: unknown'));
});

test('production: yes plan without the section says missing', () => {
  const repo = makeRepo();
  const r = packet(repo, [], makeSpec(prodPlan('Production code: yes', '\n## Failure and logs\n\n## Log\nlater\n')));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(nl(prodSection(r.text)).startsWith('## Production and logs\nProduction code: yes\nFailure and logs: missing\n'), prodSection(r.text));
  const none = packet(repo, [], makeSpec(prodPlan('Production code: yes')));
  assert.ok(nl(prodSection(none.text)).startsWith('## Production and logs\nProduction code: yes\nFailure and logs: missing\n'), prodSection(none.text));
});

test('production: option overrides the plan for a change', () => {
  const repo = makeRepo();
  const flag = packet(repo, ['--production', 'yes', '--failure-logs', 'rate call | rate_failed | error | account_id, request_id | timeout | retry | 504'], makeSpec(prodPlan('Production code: no')));
  assert.equal(flag.status, 0, flag.stderr);
  const section = nl(prodSection(flag.text));
  assert.ok(section.startsWith('## Production and logs\nProduction code: yes\nFailure and logs:\n'), section);
  assert.ok(section.includes('rate call | rate_failed | error | account_id, request_id | timeout | retry | 504'));
  assert.ok(!section.includes('Production code: no'));
  // The option text replaces the plan's own table.
  const over = packet(repo, ['--failure-logs', 'only this line'], makeSpec(prodPlan('Production code: yes', `\n## Failure and logs\n${FAIL_TABLE}\n`)));
  assert.equal(over.status, 0, over.stderr);
  assert.ok(over.text.includes('only this line') && !over.text.includes('rate_failed'));
  assert.ok(over.text.includes('Production code: yes'));
  // --production no wins over a yes plan and drops its table.
  const off = packet(repo, ['--production', 'no'], makeSpec(prodPlan('Production code: yes', `\n## Failure and logs\n${FAIL_TABLE}\n`)));
  assert.equal(off.status, 0, off.stderr);
  assert.ok(nl(prodSection(off.text)).startsWith('## Production and logs\nProduction code: no\n'));
  assert.ok(!off.text.includes('rate_failed'));
});

test('production: bad option value exits 2', () => {
  const repo = makeRepo();
  for (const bad of ['maybe', 'YES', 'true', '']) {
    const r = packet(repo, ['--production', bad]);
    assert.equal(r.status, 2, `${bad}: ${r.stderr}`);
    assert.match(r.stderr, /--production needs yes or no/);
    assert.equal(r.text, null);
  }
  const missing = packet(repo, ['--production']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--production needs a value/);
});

test('production: failure logs with no exits 2', () => {
  const repo = makeRepo();
  const r = packet(repo, ['--production', 'no', '--failure-logs', 'a row']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--failure-logs cannot go with --production no/);
  assert.equal(r.text, null);
  // The same holds when the plan header is what says no.
  const viaPlan = packet(repo, ['--failure-logs', 'a row'], makeSpec(prodPlan('Production code: no')));
  assert.equal(viaPlan.status, 2, viaPlan.stderr);
  assert.equal(viaPlan.text, null);
});

test('production: yes option without logs says missing', () => {
  const repo = makeRepo();
  const r = packet(repo, ['--production', 'yes']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(nl(prodSection(r.text)).startsWith('## Production and logs\nProduction code: yes\nFailure and logs: missing\n'), prodSection(r.text));
  const blank = packet(repo, ['--production', 'yes', '--failure-logs', '  '], makeSpec(prodPlan('Production code: no')));
  assert.ok(nl(prodSection(blank.text)).startsWith('## Production and logs\nProduction code: yes\nFailure and logs: missing\n'), prodSection(blank.text));
});

test('production: the section is appended and the earlier sections stay as they were', () => {
  const repo = makeRepo();
  write(repo, 'app.js', 'one\nTWO\nthree\n');
  const r = packet(repo);
  assert.equal(r.status, 0, r.stderr);
  const heads = r.text.match(/^## .*$/gm).map((h) => h.trim());
  assert.deepEqual(heads, ['## Specs', '## Project policy', '## Validators', '## Changed files', '## Diff', '## Production and logs']);
  assert.equal((r.text.match(/(?<!\r)\n/g) || []).length, 0);
  assert.ok(r.text.endsWith('\r\n'));
});

const SKILL_SENTENCE = 'For a Change, whose short plan lives in chat, save the short plan as a scratch file with a `## Specs` heading, pass it as `--spec`, and pass `--production yes|no` and, when it is yes, `--failure-logs` with the plan\'s Failure and logs line.';
test('production: skill tells the change lane to pass the option', () => {
  const skill = fs.readFileSync(fileURLToPath(new URL('../../skills/requesting-code-review/SKILL.md', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(skill.includes(SKILL_SENTENCE), 'requesting-code-review lost the Change-lane sentence');
});

test('production: a fenced block inside Failure and logs keeps its ## lines and the table is fenced', () => {
  const repo = makeRepo();
  const tail = `\n## Failure and logs\n${FAIL_TABLE}\n\`\`\`\n## not a heading\n\`\`\`\nstill inside\n\n## Log\nlater text\n`;
  const r = packet(repo, [], makeSpec(prodPlan('Production code: yes', tail)));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(nl(prodSection(r.text)), `## Production and logs\nProduction code: yes\nFailure and logs:\n\`\`\`\`\n${FAIL_TABLE}\n\`\`\`\n## not a heading\n\`\`\`\nstill inside\n\`\`\`\`\n`);
});

test('production: a Failure and logs heading inside a fence is not the section', () => {
  const repo = makeRepo();
  const r = packet(repo, [], makeSpec(prodPlan('Production code: yes', '\n```\n## Failure and logs\nfake row\n```\n')));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(nl(prodSection(r.text)).startsWith('## Production and logs\nProduction code: yes\nFailure and logs: missing\n'), prodSection(r.text));
});

test('production: only an exact header line counts', () => {
  const repo = makeRepo();
  const declared = (header) => {
    const r = packet(repo, [], makeSpec(`# Plan\n\n${header}\n\n## Specs\n- S1 First rule.\n`));
    assert.equal(r.status, 0, r.stderr);
    return r.text.match(/^Production code: (\w+)\r?$/m)[1];
  };
  for (const header of ['Production code: yes (api)', '    Production code: yes', '\tProduction code: yes', '<!-- Production code: yes -->', '<!--\nProduction code: yes\n-->', '~~~\n```\nProduction code: yes\n```\n', 'Production code: yes\nproduction code: NO', 'Production code:']) {
    assert.equal(declared(header), 'unknown', header);
  }
  for (const header of ['production code: YES', '  Production code: yes', 'Production code: Yes  ', '<!-- note -->\nProduction code: no']) {
    assert.notEqual(declared(header), 'unknown', header);
  }
  assert.equal(declared('production code: YES'), 'yes');
  assert.equal(declared('<!-- note -->\nProduction code: no'), 'no');
});

test('production: a no plan line with --failure-logs runs no --run command', () => {
  const repo = makeRepo();
  const flag = path.join(tmp('flag'), 'ran');
  const r = packet(repo, ['--failure-logs', 'a row', '--run', `touch "${slash(flag)}"`], makeSpec(prodPlan('Production code: no')));
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.text, null);
  assert.ok(!fs.existsSync(flag), 'a refused packet ran a validator');
  assert.match(r.stderr, /--failure-logs cannot go with a plan that is not production code \(Production code: no\)/);
  assert.ok(!r.stderr.includes('--production no'), 'the message names an option the user did not pass');
});

// The text of the packet's own Specs section, with LF line ends.
const quotedSpecs = (spec, extra = []) => {
  const r = packet(makeRepo(), extra, makeSpec(spec));
  assert.equal(r.status, 0, r.stderr);
  const head = '\r\n## Specs\r\n';
  return r.text.slice(r.text.indexOf(head) + head.length, r.text.indexOf('\r\n\r\n## Project policy')).replaceAll('\r\n', '\n');
};

test('rulings: --sections still carries every level 3 to 6 heading of Specs that ends with "rulings"', () => {
  const spec = [
    '## Specs', '- S1 First rule.', '- S2 Second rule.', '',
    '### Owner rulings', '- ruling one', '#### Detail', 'kept with its parent', '#### Later rulings', 'nested, once', '',
    '### Notes', 'not a ruling', '### Overrulings', 'not the word', '### Rulings pending', 'not at the end', '',
    '###### SECOND RULINGS', 'level six', '##### Higher level ends it', 'out', '',
    '## Log', '### Old rulings', 'outside Specs', '',
  ].join('\n');
  assert.equal(quotedSpecs(spec, ['--sections', 'S1']), [
    '- S1 First rule.', '',
    '### Owner rulings', '- ruling one', '#### Detail', 'kept with its parent', '#### Later rulings', 'nested, once', '',
    '###### SECOND RULINGS', 'level six',
  ].join('\n'));
});

test('rulings: a level 2 rulings section is quoted after the specs, with or without --sections, in file order', () => {
  const spec = [
    '## RULINGS', 'written before the specs', '### Sub', 'still inside', '',
    '## Specs', '- S1 First rule.', '- S2 Second rule.', '',
    '## Rulingset', 'another word', '## Owner rulings', 'does not start with it', '# Rulings', 'level one', '',
    '## rulings', 'last one', '# Appendix', 'out', '',
  ].join('\n');
  const rulings = ['### RULINGS', 'written before the specs', '### Sub', 'still inside', '', '### rulings', 'last one'];
  assert.equal(quotedSpecs(spec, ['--sections', 'S2']), ['- S2 Second rule.', '', ...rulings].join('\n'));
  assert.equal(quotedSpecs(spec), ['- S1 First rule.', '- S2 Second rule.', '', ...rulings].join('\n'));
});

test('rulings: without --sections a heading inside Specs is not repeated', () => {
  const spec = '## Specs\n- S1 First rule.\n\n### Rulings\nonly once\n\n## Rulings\nown section\n';
  assert.equal(quotedSpecs(spec), '- S1 First rule.\n\n### Rulings\nonly once\n\n### Rulings\nown section');
});

test('rulings: a heading inside a code fence or an HTML comment is not one', () => {
  const spec = '## Specs\n- S1 First rule.\n### Example\n```\n### Fenced rulings\n## Rulings\n```\n<!--\n### Hidden rulings\n-->\n';
  assert.equal(quotedSpecs(spec, ['--sections', 'S1']), '- S1 First rule.');
});

test('rulings: a fenced heading does not end a ruling, inside Specs or in its own section', () => {
  const block = ['### Rulings', 'quoted:', '```', '## Fenced', '```', 'after the fence'];
  const own = ['## Rulings', '~~~', '## Fenced too', '~~~', 'the end'];
  const spec = ['## Specs', '- S1 First rule.', '', ...block, '', ...own, ''].join('\n');
  const want = ['- S1 First rule.', '', ...block, '', '### Rulings', ...own.slice(1)].join('\n');
  assert.equal(quotedSpecs(spec, ['--sections', 'S1']), want);
  assert.equal(quotedSpecs(spec), want);
});

test('rulings: a fenced "## " line before a ruling does not take it out of Specs', () => {
  const spec = '## Specs\n- S1 First rule.\n```\n## Fenced\n```\n### Rulings\nstill carried\n';
  assert.equal(quotedSpecs(spec), '- S1 First rule.\n```\n\n### Rulings\nstill carried');
});

// Both modes must give the same text when S1 is the only spec bullet.
const bothModes = (lines, want) => {
  const spec = `${lines.join('\n')}\n`;
  assert.equal(quotedSpecs(spec, ['--sections', 'S1']), want.join('\n'));
  assert.equal(quotedSpecs(spec), want.join('\n'));
};

test('rulings: a level 2 title that goes on after the word "Rulings" counts, its heading written at level 3', () => {
  const title = 'Rulings already made by the orchestrator (orders, not findings)';
  bothModes(
    ['## Specs', '- S1 First rule.', '', `## ${title}`, '- one order', '', '## Rulings and notes', 'kept', '', '## Log', 'out'],
    ['- S1 First rule.', '', `### ${title}`, '- one order', '', '### Rulings and notes', 'kept'],
  );
});

test('rulings: a comment opener quoted in a line does not hide a later ruling', () => {
  const lines = ['## Specs', '- S1 Lines after `<!--` are ignored.', '', '### Owner rulings', 'kept', '', '## Rulings', 'own'];
  bothModes(lines, ['- S1 Lines after `<!--` are ignored.', '', '### Owner rulings', 'kept', '', '### Rulings', 'own']);
});

test('rulings: a comment opener quoted inside a ruling does not extend it', () => {
  const ruling = ['### Owner rulings', 'Keep `<!--` as text.'];
  bothModes(['## Specs', '- S1 One.', '', ...ruling, '', '## Log', 'private'], ['- S1 One.', '', ...ruling]);
});

test('rulings: a line that starts with inline triple backticks opens no fence', () => {
  const lines = ['## Specs', '- S1 One.', '```code``` is quoted', '', '### Owner rulings', 'kept', '', '## Log', 'private'];
  bothModes(lines, ['- S1 One.', '```code``` is quoted', '', '### Owner rulings', 'kept']);
});

test('rulings: a fence run followed by a language word does not close the fence', () => {
  const ruling = ['### Rulings', '```', '```js', '## Fenced', '```', 'after the fence'];
  bothModes(['## Specs', '- S1 One.', '', ...ruling, '', '## Log', 'private'], ['- S1 One.', '', ...ruling]);
});

test('rulings: only rulings titles and headings inside Specs count, in file order and verbatim', () => {
  const spec = [
    '### Early rulings', 'before Specs', '# Rulings', 'level one', '## Rulings', 'first', '',
    '## Specs', '- S1 First rule.', '',
    '### Notes', '````', '```', '### Quoted rulings', '```', '````', '```', '~~~', '### Quoted rulings', '~~~', '```', '',
    '   <!--', '### Hidden rulings', '-->', '',
    '### Owner rulings', '- item', '', '  indented line', '',
    '# Appendix', '### Appendix rulings', 'out', '## Owner rulings', 'does not start with the word', '',
  ].join('\n');
  assert.equal(quotedSpecs(spec, ['--sections', 'S1']),
    ['- S1 First rule.', '', '### Rulings', 'first', '', '### Owner rulings', '- item', '', '  indented line'].join('\n'));
});

test('production: a comment opener quoted in a header line does not hide the declaration', () => {
  const r = packet(makeRepo(), [], makeSpec(prodPlan('The `<!--` marker is text.\nProduction code: yes')));
  assert.match(r.text, /^Production code: yes\r?$/m);
});

// A block left open hides every later heading, so the ruling that holds it would carry the sections after it.
const AFTER_RULINGS = ['', '## Log', 'PRIVATE-LOG-LINE', ''];
for (const [label, lines, heading, line] of [
  ['a backtick fence', ['## Specs', '- S1 One.', '', '### Rulings', '```', 'quoted'], '### Rulings', 5],
  ['a tilde fence in a level 2 section', ['## Specs', '- S1 One.', '', '## Rulings', '~~~js', 'quoted'], '## Rulings', 5],
  ['an HTML comment', ['## Specs', '- S1 One.', '', '### Owner rulings', 'kept', '<!-- left open'], '### Owner rulings', 6],
  ['a fence after a closed fence and a closed comment', ['## Specs', '- S1 One.', '', '### Rulings', '```', 'a', '```', '<!--', 'b', '-->', '````', '```'], '### Rulings', 11],
  ['a comment under a nested heading of the second ruling', ['## Specs', '- S1 One.', '', '### First rulings', 'ok', '### Later rulings', '#### Detail', '   <!--'], '### Later rulings', 8],
  ['a fence in a ruling written before the specs', ['## Rulings', '```', '## Specs', '- S1 One.'], '## Rulings', 2],
]) {
  test(`rulings: ${label} left open is refused and nothing is written`, () => {
    for (const extra of [[], ['--sections', 'S1']]) {
      const spec = makeSpec([...lines, ...AFTER_RULINGS].join('\n'));
      const flag = path.join(tmp('ran'), 'ran.flag');
      const r = packet(makeRepo(), [...extra, '--run', `touch "${slash(flag)}"`], spec);
      assertRefused({ r, flag }, `${spec}: the ruling "${heading}" ends with a fence or comment still open, opened on line ${line}`, 'PRIVATE-LOG-LINE');
    }
  });
}

test('rulings: closed fences and comments are carried, and an open one after the rulings refuses nothing', () => {
  const ruling = ['### Rulings', '<!-- one line -->', '<!--', 'hidden', '-->', '~~~', 'quoted', '~~~', 'the end'];
  bothModes(['## Specs', '- S1 One.', '', ...ruling, '', '## Log', '```', 'left open'], ['- S1 One.', '', ...ruling]);
});

// The same holds for every section the packet carries, and an open block must not make a ruling vanish either.
const ENDS = (what) => `${what} ends with a fence or comment still open`;
const HIDDEN = (what) => `${what} is hidden by a fence or comment still open`;
// A later pair of fences (or of comment marks) closes the open block and opens another one further down.
const FENCE_PAIR = ['', '## Log', '```', 'PRIVATE-LOG-LINE', '```', 'tail'];
const COMMENT_PAIR = ['', '## Log', 'PRIVATE-LOG-LINE -->', '<!-- reopened'];
// The same pair around text with a heading of its own: test output, or one more section.
const OUTPUT_PAIR = ['', '## Log', 'PRIVATE-LOG-LINE', '```', '# tests 113', '```', 'tail'];
const SECTION_PAIR = ['', '## Log', 'PRIVATE-LOG-LINE', '```', '## Notes', '```', 'tail'];
// A closed block with a shell comment, which reads like a level 1 heading.
const SHELL = ['```bash', '# install first', '```'];
const FAILURE = ['Production code: yes', '', '## Specs', '- S1 One.', '', '## Failure and logs', 'a row'];
for (const [label, lines, problem, line, tail = AFTER_RULINGS] of [
  ['a fence left open in the Specs section', ['## Specs', '- S1 One.', '```', 'left open'], ENDS('the section "## Specs"'), 3],
  ['a comment left open in the specs before a ruling', ['## Specs', '- S1 One.', '<!-- left open', '', '### Rulings', 'R1'], ENDS('the section "## Specs"'), 3],
  ['a fence left open in the specs before a level 2 ruling', ['## Specs', '- S1 One.', '~~~', '', '## Rulings', 'R1'], ENDS('the section "## Specs"'), 3],
  ['a fence left open above the specs before a level 2 ruling', ['## Goal', '```', '## Specs', '- S1 One.', '', '## Rulings', 'R1'], HIDDEN('the ruling "## Rulings"'), 2],
  ['a fence left open under a "# " heading the specs still quote', ['## Specs', '- S1 One.', '', '# Appendix', '```', 'left open'], ENDS('the section "## Specs"'), 5],
  ['a fence left open in Failure and logs', [...FAILURE, '```', 'left open'], ENDS('the section "## Failure and logs"'), 8],
  ['a comment left open in Failure and logs', [...FAILURE, '<!-- left open'], ENDS('the section "## Failure and logs"'), 8],
  ['a fence left open before a level 2 ruling', ['## Specs', '- S1 One.', '', '## Tasks', '```', '', '## Rulings', 'R1'], HIDDEN('the ruling "## Rulings"'), 5],
  ['a second open fence behind the first one', ['## Specs', '- S1 One.', '', '## Tasks', '```', '```js', '## Rulings', 'R1'], HIDDEN('the ruling "## Rulings"'), 5],
  ['a ruling reopened by a later fence pair', ['## Specs', '- S1 One.', '', '### Rulings', '```', 'quoted'], ENDS('the ruling "### Rulings"'), 5, FENCE_PAIR],
  ['a ruling reopened by a later comment pair', ['## Specs', '- S1 One.', '', '### Rulings', '<!--', 'quoted'], ENDS('the ruling "### Rulings"'), 5, COMMENT_PAIR],
  ['a Specs section reopened by a later fence pair', ['## Specs', '- S1 One.', '```', 'quoted'], ENDS('the section "## Specs"'), 3, FENCE_PAIR],
  ['a Failure and logs section reopened by a later fence pair', [...FAILURE, '```', 'quoted'], ENDS('the section "## Failure and logs"'), 8, FENCE_PAIR],
  ['a comment that holds a fence run', ['## Specs', '- S1 One.', '<!--', '```', 'left open'], ENDS('the section "## Specs"'), 3],
  ['a fence that holds a comment opener', [...FAILURE, '```', '<!--', 'left open'], ENDS('the section "## Failure and logs"'), 8],
  ['a ruling left open after a closed fence with a shell comment', ['## Specs', '- S1 One.', '', '### Rulings', ...SHELL, '```js', 'left open'], ENDS('the ruling "### Rulings"'), 8],
  ['a level 2 ruling left open after a closed fence with a shell comment', ['## Specs', '- S1 One.', '', '## Rulings', ...SHELL, '<!-- left open'], ENDS('the ruling "## Rulings"'), 8],
  ['a ruling behind a fence that a later pair closes', ['## Specs', '- S1 One.', '', '## Tasks', '```', '', '## Rulings', 'R1'], HIDDEN('the ruling "## Rulings"'), 5, FENCE_PAIR],
  ['a ruling behind a comment that a later pair closes', ['## Specs', '- S1 One.', '', '## Tasks', '<!--', '', '## Rulings', 'R1'], HIDDEN('the ruling "## Rulings"'), 5, COMMENT_PAIR],
  ['a ruling reopened by a pair around test output', ['## Specs', '- S1 One.', '', '### Rulings', '```', 'quoted'], ENDS('the ruling "### Rulings"'), 5, OUTPUT_PAIR],
  ['a level 2 ruling reopened by a pair around test output', ['## Specs', '- S1 One.', '', '## Rulings', '```', 'quoted'], ENDS('the ruling "## Rulings"'), 5, OUTPUT_PAIR],
  ['a Specs section reopened by a pair around test output', ['## Specs', '- S1 One.', '```', 'quoted', '', '## Rulings', 'R1'], ENDS('the section "## Specs"'), 3, OUTPUT_PAIR],
  ['a ruling reopened by a pair around one more section', ['## Specs', '- S1 One.', '', '### Rulings', '```', 'quoted'], ENDS('the ruling "### Rulings"'), 5, SECTION_PAIR],
  ['a level 2 ruling hidden by a fence above the specs that a later pair closes', ['## Goal', '```', '## Specs', '- S1 One.', '', '## Rulings', 'R1'], HIDDEN('the ruling "## Rulings"'), 2, FENCE_PAIR],
  ['a ruling inside Specs hidden by a fence above them that a later pair closes', ['## Goal', '```', '## Specs', '- S1 One.', '', '### Rulings', 'R1'], HIDDEN('the ruling "### Rulings"'), 2, FENCE_PAIR],
]) {
  test(`open blocks: ${label} is refused and nothing is written`, () => {
    for (const extra of [[], ['--sections', 'S1']]) {
      const spec = makeSpec([...lines, ...tail].join('\n'));
      const flag = path.join(tmp('ran'), 'ran.flag');
      const r = packet(makeRepo(), [...extra, '--run', `touch "${slash(flag)}"`], spec);
      assertRefused({ r, flag }, `${spec}: ${problem}, opened on line ${line}`, 'PRIVATE-LOG-LINE');
    }
  });
}

test('open blocks: a fenced "## " line of the specs does not hide a fence left open after it', () => {
  const lines = ['## Specs', '- S1 One.', '```', '## Quoted', '```', '', '```', 'left open'];
  const r = packet(makeRepo(), [], makeSpec(lines.join('\n')));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /the section "## Specs" ends with a fence or comment still open/);
  assert.equal(r.text, null);
});

test('open blocks: a Failure and logs section the packet does not carry refuses nothing', () => {
  const open = ['## Specs', '- S1 One.', '', '## Failure and logs', '```', 'left open', '', '## Log', 'PRIVATE-LOG-LINE'];
  for (const [header, extra] of [['Production code: no', []], ['Production code: yes', ['--production', 'no']], ['Production code: yes', ['--failure-logs', 'from the option']]]) {
    const r = packet(makeRepo(), extra, makeSpec([header, '', ...open].join('\n')));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.text.includes('PRIVATE-LOG-LINE'), r.text);
  }
});

test('open blocks: one that opens after every carried section and hides no ruling refuses nothing', () => {
  const lines = ['## Specs', '- S1 One.', '', '## Failure and logs', 'a row', '', '## Tasks', '```', '### Rulings', 'outside Specs', '## Rulingset'];
  const r = packet(makeRepo(), ['--production', 'yes'], makeSpec(lines.join('\n')));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.text.includes('outside Specs'), r.text);
});

test('open blocks: one above the specs that a later pair closes refuses nothing when it hides no ruling', () => {
  for (const extra of [[], ['--sections', 'S1']]) {
    const r = packet(makeRepo(), extra, makeSpec(['## Goal', '```', '## Specs', '- S1 One.', ...FENCE_PAIR].join('\n')));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.text.includes('- S1 One.') && !r.text.includes('PRIVATE-LOG-LINE'), r.text);
  }
});

test('open blocks: a real "# " heading ends a ruling, so a fence left open under it refuses nothing', () => {
  const r = packet(makeRepo(), [], makeSpec(['## Specs', '- S1 One.', '', '## Rulings', 'R1', '', '# Appendix', '```', 'left open'].join('\n')));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.text.includes('R1') && !r.text.includes('left open'), r.text);
});

test('open blocks: a "### " ruling quoted inside Specs is not a hidden one when a later block is left open', () => {
  const r = packet(makeRepo(), [], makeSpec(['## Specs', '- S1 One.', '```', '### Old rulings', '```', '', '## Log', '```', 'left open'].join('\n')));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.text.includes('left open'), r.text);
});
