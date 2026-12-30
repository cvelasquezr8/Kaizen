// Tests of the external tools layer. Every command runs through a fake runner and every home is a scratch folder: no package
// manager, download, registry write or MCP command can start, and the real home is never read or written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as deps from './deps.mjs';
import * as installer from './install.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/');
const MANIFEST = `${REPO}/tools/install/deps.json`;

const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-deps-')).replace(/\\/g, '/');
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const write = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const read = (p) => fs.readFileSync(p, 'utf8');
const clone = (v) => JSON.parse(JSON.stringify(v));
const committed = () => JSON.parse(read(MANIFEST));
const tool = (m, name) => m.tools.find((t) => t.name === name);

// ---- manifest loader ----
test('manifest the committed deps.json loads', () => {
  const m = deps.loadManifest(MANIFEST);
  assert.deepEqual(m.tools.map((t) => t.name), ['node', 'git', 'claude-code', 'engram', 'codex', 'rtk', 'gh', 'chrome-qa', 'context7', 'ccstatusline']);
  assert.equal(tool(m, 'engram').tier, 'required');
});

const rejects = (mutate, reason) => {
  const m = committed();
  mutate(m);
  assert.throws(() => deps.validateManifest(m), reason);
};

test('manifest a missing field is rejected', () => rejects((m) => { delete tool(m, 'gh').why; }, /gh: missing field why/));
test('manifest a duplicate name is rejected', () => rejects((m) => { m.tools.push(clone(tool(m, 'gh'))); }, /duplicate name gh/));
test('manifest a pinned version below its min is rejected', () => rejects((m) => { tool(m, 'claude-code').pinned = '2.1.100'; }, /claude-code: pinned 2\.1\.100 is below the minimum/));
test('manifest a pinned version that is not x.y.z or x.y.z.w is rejected', () => rejects((m) => { tool(m, 'gh').pinned = 'v2.103'; }, /gh: pinned "v2\.103" is not x\.y\.z/));
test('manifest an unknown channel is rejected', () => rejects((m) => { tool(m, 'gh').install.win32.channel = 'brew'; }, /gh: unknown channel brew/));
test('manifest engram that is not required is rejected', () => rejects((m) => { tool(m, 'engram').tier = 'recommended'; tool(m, 'engram').fallback = 'none'; }, /engram must be a required tool/));
test('manifest a token with a forbidden character is rejected', () => {
  for (const bad of ['a b', 'a"b', 'a&b', 'a|b', 'a;b', 'a%b']) {
    rejects((m) => { tool(m, 'codex').install.win32.argv.push(bad); }, /codex: win32: install argv token ".*" has a forbidden character/);
  }
});
test('manifest a url field is rejected', () => {
  rejects((m) => { tool(m, 'gh').install.win32.url = 'https://example.invalid/gh.zip'; }, /gh: url field/);
  rejects((m) => { tool(m, 'gh').install.win32.asset = 'https://example.invalid/gh.zip'; }, /gh: .*(url|forbidden)/);
});
test('manifest a github-release entry without checksums is rejected', () => rejects((m) => { delete tool(m, 'gh').install.linux.checksums; }, /gh: linux: missing field checksums/));
test('manifest an install argv without its pin is rejected', () => rejects((m) => { tool(m, 'codex').install.linux.argv = ['npm', 'install', '-g', '@openai/codex']; }, /codex: linux: install argv does not carry the pin 0\.174\.0/));

// ---- shared fixtures for the planner, the applier and the installer ----
const manifest = deps.loadManifest(MANIFEST);
const ok = (stdout = '') => ({ status: 0, stdout });
// What the version checks print on a machine that has every tool (the outputs of the real tools).
const PRESENT = {
  'node --version': ok('v22.22.0\n'),
  'git --version': ok('git version 2.56.1.windows.2\n'),
  'claude --version': ok('2.1.348 (Claude Code)\n'),
  'engram version': ok('engram 3.7.2\n'),
  'codex --version': ok('codex-cli 0.174.0\n'),
  'rtk --version': ok('rtk 1.1.0\n'),
  'gh --version': ok('gh version 2.103.3 (2026-10-26)\nhttps://github.com/cli/cli/releases/tag/v2.103.3\n'),
  'npm ls -g --depth=0 --json ccstatusline': ok('{"name":"lib","dependencies":{"ccstatusline":{"version":"2.2.33"}}}\n'),
};
const mcpFile = (home, names) => write(`${home}/.claude.json`, JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) => [n, { command: 'x' }])) }));
// A scratch home, a fake and its runner. `results` replaces or removes (undefined) entries of PRESENT.
function world(results = {}, { platform = 'win32', arch = 'x64', mcp = ['engram', 'chrome-qa', 'context7'], home = tmp() } = {}) {
  const merged = { ...PRESENT, ...results };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  const fake = { platform, arch, home, results: merged };
  mcpFile(home, mcp);
  return { home, fake, platform, arch, run: deps.fakeRunner(fake), local: undefined };
}
const planOf = (w, local) => deps.planTools({ manifest, local, platform: w.platform, arch: w.arch, home: w.home, run: w.run, env: {} });
const BIN = (w, name) => path.join(w.home, '.local', 'bin', name);
// The Windows extractor, named by path because the first tar on PATH may be GNU tar, which cannot read a zip.
const SYS_TAR = 'C' + ':\\Windows\\System32\\tar.exe';
// A call to tar however it is named: bare or by path.
const TAR_CALL = /(^|[\\/])tar(\.exe)? /;

// ---- planner ----
test('plan present tool prints present line', () => {
  const w = world();
  const p = planOf(w);
  assert.deepEqual(p.lines.filter((l) => !l.startsWith('manual ')), ['present node 22.22.0', 'present git 2.56.1', 'present claude-code 2.1.348', 'present engram 3.7.2', 'present codex 0.174.0', 'present rtk 1.1.0', 'present gh 2.103.3', 'present chrome-qa mcp']);
  assert.ok(!p.lines.some((l) => /^(install|upgrade|configure|verify|unsupported) /.test(l)));
});

test('plan missing tool prints exact install command', () => {
  const w = world({ 'gh --version': { status: 127 }, 'codex --version': { status: 127 } });
  const p = planOf(w);
  const ghBase = 'https://github.com/cli/cli/releases/download/v2.103.3';
  assert.ok(p.lines.includes('install codex: npm install -g @openai/codex@0.174.0'), p.lines.join('\n'));
  assert.ok(p.lines.includes(`install gh: curl -fsSL --max-time 300 -o gh_2.103.3_windows_amd64.zip ${ghBase}/gh_2.103.3_windows_amd64.zip; curl -fsSL --max-time 300 -o gh_2.103.3_checksums.txt ${ghBase}/gh_2.103.3_checksums.txt; check sha256; ${SYS_TAR} -xf gh_2.103.3_windows_amd64.zip -C x; copy gh.exe to ${path.join(w.home, '.local', 'bin')}`), p.lines.join('\n'));
  assert.ok(!p.lines.some((l) => l.startsWith('install engram')));
});

test('plan older tool prints upgrade', () => {
  const w = world({ 'codex --version': ok('codex-cli 0.100.0\n') });
  assert.ok(planOf(w).lines.includes('upgrade codex 0.100.0 -> 0.174.0: npm install -g @openai/codex@0.174.0'));
});

test('plan configure only when entry absent', () => {
  const absent = world({}, { mcp: ['chrome-qa'] });
  const p = planOf(absent);
  const at = p.lines.indexOf('present engram 3.7.2');
  assert.equal(p.lines[at + 1], `configure engram: claude mcp add -s user engram -- ${BIN(absent, 'engram.exe')} mcp --tools=agent`);
  assert.equal(p.lines[at + 2], 'verify engram: claude mcp get engram');
  assert.ok(!p.lines.some((l) => l.startsWith('install engram')), 'no reinstall of a present binary');
  const here = planOf(world());
  assert.ok(!here.lines.some((l) => l.startsWith('configure ')));
  // An MCP-only tool whose entry is absent is installed and then registered at the npm global root.
  const mcpOnly = world({ 'npm root -g': ok('/opt/node/lib/node_modules\n') }, { mcp: ['engram'] });
  const q = planOf(mcpOnly).lines;
  assert.ok(q.includes('install chrome-qa: npm install -g chrome-devtools-mcp@1.10.1'));
  assert.ok(q.includes('configure chrome-qa: claude mcp add -s user chrome-qa -- node /opt/node/lib/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js --browser-url=http://127.0.0.1:9222'), q.join('\n'));
  assert.ok(q.includes('verify chrome-qa: claude mcp get chrome-qa'));
});

test('plan manual lines last and key needs overlay value', () => {
  const w = world();
  const without = planOf(w).lines;
  const first = without.findIndex((l) => l.startsWith('manual '));
  assert.ok(first > 0 && without.slice(first).every((l) => l.startsWith('manual ')), without.join('\n'));
  assert.ok(without.includes('manual gh: run gh auth login'));
  assert.ok(!without.some((l) => l.includes('CODEX_HOME')), 'a step with {secondHome} needs the overlay value');
  const withValue = planOf(w, { add: [], skip: [], values: { codex: { secondHome: '~/.codex-second' } } }).lines;
  assert.ok(withValue.includes('manual codex: run CODEX_HOME=~/.codex-second codex login for the second account'));
  assert.ok(withValue.slice(withValue.findIndex((l) => l.startsWith('manual '))).every((l) => l.startsWith('manual ')));
});

test('plan unsupported platform or arch', () => {
  const arm = world({ 'engram version': { status: 127 } }, { arch: 'arm64' });
  assert.ok(planOf(arm).lines.includes('unsupported engram: no release for arm64'));
  const mac = world({ 'gh --version': { status: 127 } }, { platform: 'darwin' });
  assert.ok(planOf(mac).lines.includes('unsupported gh: no install entry for darwin'));
});

test('plan check that cannot start or times out counts as missing', () => {
  const w = world({ 'gh --version': { status: 127 }, 'rtk --version': { status: 124 }, 'codex --version': ok('no version here\n') });
  const lines = planOf(w).lines;
  for (const n of ['gh', 'rtk', 'codex']) assert.ok(lines.some((l) => l.startsWith(`install ${n}: `)), `${n}: ${lines.join('\n')}`);
  assert.ok(!lines.some((l) => l.startsWith('upgrade ')));
});

test('plan parses real version outputs', () => {
  const lines = planOf(world()).lines;
  for (const l of ['present engram 3.7.2', 'present rtk 1.1.0', 'present gh 2.103.3', 'present claude-code 2.1.348', 'present git 2.56.1', 'present node 22.22.0']) assert.ok(lines.includes(l), l);
});

test('plan prints verify lines', () => {
  const w = world({ 'gh --version': { status: 127 }, 'codex --version': ok('codex-cli 0.100.0\n') }, { mcp: ['chrome-qa'] });
  const lines = planOf(w).lines;
  for (const l of ['verify gh: gh --version', 'verify codex: codex --version', 'verify engram: claude mcp get engram']) assert.ok(lines.includes(l), `${l}\n${lines.join('\n')}`);
  assert.ok(!lines.some((l) => l.startsWith('verify rtk') || l.startsWith('verify git')), 'a present tool has no verify line');
});

test('plan node ranges accept and reject boundaries', () => {
  const check = tool(manifest, 'node').check;
  for (const [v, want] of [['20.18.9', false], ['20.19.0', true], ['21.0.0', false], ['22.11.0', false], ['22.12.0', true], ['23.0.0', true]]) assert.equal(deps.meets(check, v), want, v);
  const w = world({ 'node --version': ok('v20.18.9\n') });
  const lines = planOf(w).lines;
  assert.ok(lines.includes('install node: manual (see the manual lines below)'), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('manual node: install Node.js')));
});

// ---- overlay file ----
function overlayDir(content) {
  const d = tmp();
  if (content !== undefined) write(`${d}/deps.local.json`, typeof content === 'string' ? content : JSON.stringify(content));
  return d;
}
const stops = (content, reason) => assert.throws(() => deps.readLocal(overlayDir(content), manifest), reason);

test('overlay accepts add skip and values, and no file means the default selection', () => {
  const local = { add: ['context7'], skip: ['codex'], values: { codex: { secondHome: '~/.codex-second' } } };
  assert.deepEqual(deps.readLocal(overlayDir(local), manifest), local);
  assert.deepEqual(deps.readLocal(overlayDir(), manifest), { add: [], skip: [], values: {} });
});
test('overlay a deps.local.json that cannot be read says so with its code', () => {
  const dir = overlayDir({ skip: [] });
  const real = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (path.resolve(String(file)) === path.resolve(dir, 'deps.local.json')) throw Object.assign(new Error('injected'), { code: 'EACCES' });
    return real(file, ...rest);
  };
  try {
    assert.throws(() => deps.readLocal(dir, manifest), /^Error: deps\.local\.json: cannot be read \(EACCES\)$/);
  } finally { fs.readFileSync = real; }
});
test('overlay an unknown tool name stops', () => {
  stops({ add: ['nope'] }, /unknown tool name nope/);
  stops({ values: { nope: { a: 'b' } } }, /unknown tool name nope/);
});
test('overlay skip of a required tool stops', () => stops({ skip: ['engram'] }, /a required tool cannot be skipped \(engram\)/));
test('overlay add of a non-optional tool stops', () => stops({ add: ['gh'] }, /add accepts optional tools only \(gh\)/));
test('overlay a non-string value stops', () => stops({ values: { codex: { secondHome: 7 } } }, /values\.codex\.secondHome must be a string/));
test('overlay a secret-like key stops and is not printed', () => {
  for (const key of ['apiToken', 'client_secret', 'password', 'API_KEY', 'credentials']) {
    try {
      deps.readLocal(overlayDir({ values: { codex: { [key]: 'test-value-0' } } }), manifest);
      assert.fail(`${key} was accepted`);
    } catch (e) {
      assert.match(e.message, /values\.codex has a key that looks like a secret/);
      assert.ok(!e.message.includes(key) && !e.message.includes('test-value-0'), e.message);
    }
  }
});

// ---- apply ----
const GET = (name) => `claude mcp get ${name}`;
const CONNECTED = ok('chrome-qa:\n  Status: \u2714 Connected\n  Command: node\n');
const NOT_CHECKED = ok('chrome-qa:\n  Status: - Not checked (folder not trusted; run `claude` here)\n  Command: node\n');
const FAILED_GET = ok('chrome-qa:\n  Status: \u2718 Failed to connect\n  Command: node\n');
const CHROME_ADD = () => `claude mcp add -s user chrome-qa -- node /opt/node/lib/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js --browser-url=http://127.0.0.1:9222`;
// A world where chrome-qa is missing (npm package and entry) and every other tool is present; `add` writes its entry.
const withChrome = (results = {}) => {
  const w = world({ 'npm root -g': ok('/opt/node/lib/node_modules\n'), 'npm install -g chrome-devtools-mcp@1.10.1': ok(), [GET('chrome-qa')]: CONNECTED, ...results }, { mcp: ['engram'] });
  w.fake.results[CHROME_ADD()] = { status: 0, write: { '.claude.json': JSON.stringify({ mcpServers: { engram: { command: 'x' }, 'chrome-qa': { command: 'node' } } }) } };
  return w;
};
const ctxOf = (w, extra = {}) => ({ run: w.run, home: w.home, platform: w.platform, arch: w.arch, env: {}, stamp: '20260101-000000', backupDir: `${w.home}/.claude/kaizen/backups/20260101-000000`, recordFile: `${w.home}/.claude/kaizen/backups/20260101-000000/external-tools.json`, ...extra });
const applyOf = (w, local, extra) => deps.applyTools(planOf(w, local), ctxOf(w, extra));
const WRITES = /^(npm install|npm uninstall|claude mcp add|claude mcp remove|curl|(?:\S*[\\/])?tar|reg add|winget)/;

test('apply runs install then configure then verify', () => {
  const w = withChrome();
  const a = applyOf(w);
  const at = (needle) => w.run.calls.findIndex((c) => c.startsWith(needle));
  assert.ok(at('npm install -g chrome-devtools-mcp') > 0 && at('claude mcp add') > at('npm install') && at(GET('chrome-qa')) > at('claude mcp add'), w.run.calls.join('\n'));
  assert.deepEqual(a.lines.filter((l) => /chrome-qa/.test(l)).map((l) => l.split(':')[0]), ['install chrome-qa', 'configure chrome-qa', 'verify chrome-qa']);
  assert.equal(a.requiredFailed, false);
  assert.deepEqual(a.failed, []);
});

test('apply configures an installed binary without entry once', () => {
  const w = world({}, { mcp: ['chrome-qa'] });
  const add = `claude mcp add -s user engram -- ${BIN(w, 'engram.exe')} mcp --tools=agent`;
  w.fake.results[add] = ok();
  w.fake.results[GET('engram')] = CONNECTED;
  const a = applyOf(w);
  assert.equal(w.run.calls.filter((c) => c === add).length, 1);
  assert.ok(!w.run.calls.some((c) => /^(curl|(?:\S*[\\/])?tar|npm install)/.test(c)), 'no reinstall');
  assert.ok(a.lines.includes('present engram 3.7.2'));
  assert.equal(a.failed.length, 0);
});

test('apply rerun runs only checks', () => {
  const w = world();
  const a = applyOf(w);
  assert.ok(!w.run.calls.some((c) => WRITES.test(c) || c.startsWith('claude mcp get')), w.run.calls.join('\n'));
  assert.ok(w.run.calls.every((c) => Object.hasOwn(PRESENT, c)), w.run.calls.join('\n'));
  assert.equal(a.record.tools.length, 0);
  assert.ok(!fs.existsSync(ctxOf(w).recordFile), 'no mutation, no record');
});

test('apply verify connected unchecked failed', () => {
  const connected = applyOf(withChrome());
  assert.ok(!connected.lines.some((l) => /^(unchecked|failed) /.test(l)), connected.lines.join('\n'));
  const unchecked = applyOf(withChrome({ [GET('chrome-qa')]: NOT_CHECKED }));
  assert.ok(unchecked.lines.includes('unchecked chrome-qa: restart Claude Code, then /mcp shows the server'), unchecked.lines.join('\n'));
  assert.deepEqual(unchecked.failed, []);
  for (const answer of [FAILED_GET, { status: 1, stdout: '' }]) {
    const w = withChrome({ [GET('chrome-qa')]: answer });
    const failed = applyOf(w);
    assert.ok(failed.lines.some((l) => l.startsWith('failed chrome-qa: ')), failed.lines.join('\n'));
    assert.deepEqual(failed.failed.map((f) => f.name), ['chrome-qa']);
  }
});

test('apply plan mode runs only read-only commands', () => {
  const w = withChrome({ 'gh --version': { status: 127 }, 'codex --version': ok('codex-cli 0.100.0\n') });
  planOf(w);
  assert.ok(w.run.calls.length > 0);
  assert.ok(!w.run.calls.some((c) => WRITES.test(c) || c.startsWith('claude mcp get')), w.run.calls.join('\n'));
  assert.ok(w.run.calls.every((c) => Object.hasOwn(PRESENT, c) || c === 'npm root -g'), w.run.calls.join('\n'));
});

test('apply recommended failure continues and removes its new entry', () => {
  const w = withChrome({ [GET('chrome-qa')]: FAILED_GET, 'npm ls -g --depth=0 --json ccstatusline': [{ status: 1, stdout: '{}' }, PRESENT['npm ls -g --depth=0 --json ccstatusline']], 'npm install -g ccstatusline@2.2.33': ok() });
  w.fake.results['claude mcp remove -s user chrome-qa'] = ok();
  const a = applyOf(w, { add: ['ccstatusline'], skip: [], values: {} });
  assert.ok(w.run.calls.includes('claude mcp remove -s user chrome-qa'));
  assert.deepEqual(a.failed.map((f) => f.name), ['chrome-qa']);
  assert.equal(a.requiredFailed, false);
  assert.ok(w.run.calls.includes('npm install -g ccstatusline@2.2.33'), 'the next tool still runs');
  assert.equal(a.record.tools.find((t) => t.name === 'chrome-qa').mcp, null, 'the removed entry is not recorded');
});

test('apply required failure stops with not attempted', () => {
  const w = world({ 'claude --version': { status: 127 }, 'engram version': { status: 127 }, 'codex --version': { status: 127 }, 'npm install -g @anthropic-ai/claude-code@2.1.348': { status: 1 } });
  const a = applyOf(w);
  assert.ok(a.lines.includes('failed claude-code: npm install failed (exit 1)'), a.lines.join('\n'));
  assert.ok(a.lines.includes('not attempted: engram, codex'), a.lines.join('\n'));
  assert.equal(a.requiredFailed, true);
  assert.ok(!w.run.calls.some((c) => /^npm install -g @openai/.test(c) || c.startsWith('curl')), 'nothing after the failure runs');
});

test('apply required manual tool missing fails', () => {
  const w = world({ 'git --version': { status: 127 } });
  const a = applyOf(w);
  assert.ok(a.lines.some((l) => l.startsWith('failed git: ')), a.lines.join('\n'));
  assert.equal(a.requiredFailed, true);
  assert.ok(a.lines.some((l) => l.startsWith('install git: manual')));
});

test('apply failed verify is a failure', () => {
  const w = world({ 'codex --version': [ok('codex-cli 0.100.0\n'), ok('codex-cli 0.100.0\n')], 'npm install -g @openai/codex@0.174.0': ok() });
  const a = applyOf(w);
  assert.ok(a.lines.some((l) => /^failed codex: .*below the minimum/.test(l)), a.lines.join('\n'));
  assert.deepEqual(a.failed.map((f) => f.name), ['codex']);
  assert.equal(a.requiredFailed, false);
});

test('apply timeout is a failure', () => {
  const w = world({ 'codex --version': { status: 127 }, 'npm install -g @openai/codex@0.174.0': { status: 124 } });
  const a = applyOf(w);
  assert.ok(a.lines.includes('failed codex: npm install failed (timed out)'), a.lines.join('\n'));
});

test('apply writes the run record', () => {
  const w = withChrome({ 'codex --version': [{ status: 127 }, ok('codex-cli 0.174.0\n')], 'npm install -g @openai/codex@0.174.0': ok() });
  const a = applyOf(w);
  const file = ctxOf(w).recordFile;
  const rec = JSON.parse(read(file));
  assert.deepEqual(rec, JSON.parse(JSON.stringify(a.record)));
  const codex = rec.tools.find((t) => t.name === 'codex');
  assert.deepEqual({ action: codex.action, previous: codex.previous, channel: codex.channel, package: codex.package, version: codex.version }, { action: 'installed', previous: null, channel: 'npm', package: '@openai/codex', version: '0.174.0' });
  const chrome = rec.tools.find((t) => t.name === 'chrome-qa');
  assert.equal(chrome.mcp.name, 'chrome-qa');
  assert.equal(chrome.mcp.sha256, sha(JSON.stringify({ command: 'node' })));
  assert.equal(rec.format, 1);
  assert.equal(rec.userPath, null);
});

// ---- release channel ----
const ENGRAM_ASSET = 'engram_3.7.2_windows_amd64.zip';
const ENGRAM_URL = `https://github.com/Gentleman-Programming/engram/releases/download/v3.7.2/${ENGRAM_ASSET}`;
const CURL = (file, url) => `curl -fsSL --max-time 300 -o ${file} ${url}`;
// engram is missing (or older when `have` is set); the fake curl and tar write the asset, the checksums and the extracted tree
// into the scratch work folder, as the real ones would.
function releaseWorld({ have = null, sums = (digest) => `${digest}  ${ENGRAM_ASSET}\n`, extracted = true, platform = 'win32', arch = 'x64', home } = {}) {
  const w = world({ 'engram version': [have ? ok(`engram ${have}\n`) : { status: 127 }, ok('engram 3.7.2\n')], [GET('engram')]: CONNECTED }, { platform, arch, mcp: ['engram', 'chrome-qa'], home });
  const dir = '.kaizen-deps/engram';
  Object.assign(w.fake.results, {
    [CURL(ENGRAM_ASSET, ENGRAM_URL)]: { status: 0, write: { [`${dir}/${ENGRAM_ASSET}`]: 'ZIPDATA' } },
    [CURL('checksums.txt', 'https://github.com/Gentleman-Programming/engram/releases/download/v3.7.2/checksums.txt')]: { status: 0, write: { [`${dir}/checksums.txt`]: sums(sha('ZIPDATA')) } },
    [`${SYS_TAR} -xf ${ENGRAM_ASSET} -C x`]: { status: 0, write: extracted ? { [`${dir}/x/engram_3.7.2_windows_amd64/engram.exe`]: 'BINARY' } : {} },
  });
  // The registry has no Path value yet.
  if (platform === 'win32') Object.assign(w.fake.results, { [REG_Q]: { status: 1 }, [REG_ALL]: ok('\r\nHKEY_CURRENT_USER\\Environment\r\n    TEMP    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Temp\r\n\r\n'), [regAdd('REG_EXPAND_SZ', path.join(w.home, '.local', 'bin'))]: ok() });
  return w;
}
const workDirOf = (w) => deps.workDir(w.home, 'engram');
const placed = (w) => BIN(w, 'engram.exe');
const backupOf = (w) => `${ctxOf(w).backupDir}/external/engram/engram.exe`;

// A link whose target is gone: a junction needs no privilege on Windows, elsewhere it is a plain symlink.
const dangling = (at) => {
  const gone = `${tmp()}/gone`;
  fs.mkdirSync(gone);
  fs.symlinkSync(gone, at, 'junction');
  fs.rmdirSync(gone);
  return gone;
};
const unlink = (at) => (process.platform === 'win32' ? fs.rmdirSync(at) : fs.unlinkSync(at));

test('release checksum mismatch stops before extract', () => {
  const w = releaseWorld({ sums: () => `${'0'.repeat(64)}  ${ENGRAM_ASSET}\n` });
  const a = applyOf(w);
  assert.ok(a.lines.includes('failed engram: checksum mismatch'), a.lines.join('\n'));
  assert.ok(!w.run.calls.some((c) => TAR_CALL.test(c)), 'nothing is extracted');
  assert.ok(!fs.existsSync(placed(w)) && !fs.existsSync(`${w.home}/.local`), 'nothing lands in .local/bin');
  assert.equal(a.requiredFailed, true);
  assert.ok(!fs.existsSync(workDirOf(w)), 'the work folder is removed');
});

test('release missing checksum line stops', () => {
  const w = releaseWorld({ sums: (d) => `${d}  some-other-asset.zip\n` });
  const a = applyOf(w);
  assert.ok(a.lines.includes(`failed engram: no checksum line for ${ENGRAM_ASSET}`), a.lines.join('\n'));
  assert.ok(!w.run.calls.some((c) => TAR_CALL.test(c)));
  assert.ok(!fs.existsSync(placed(w)));
});

test('release copies bin and backs up an existing one', () => {
  const w = releaseWorld({ have: '3.0.0' });
  write(placed(w), 'OLD');
  const a = applyOf(w);
  assert.deepEqual(a.failed, [], a.lines.join('\n'));
  assert.equal(read(placed(w)), 'BINARY');
  assert.equal(read(backupOf(w)), 'OLD');
  const rec = a.record.tools.find((t) => t.name === 'engram');
  assert.deepEqual({ action: rec.action, previous: rec.previous, channel: rec.channel, version: rec.version, sha: rec.binary.sha256, backup: rec.binary.backup, at: rec.binary.path }, { action: 'upgraded', previous: '3.0.0', channel: 'github-release', version: '3.7.2', sha: sha('BINARY'), backup: backupOf(w), at: placed(w).replace(/\\/g, '/') });
  assert.ok(!fs.existsSync(workDirOf(w)), 'the work folder is removed');
  // A first install has no backup.
  const fresh = releaseWorld();
  const b = applyOf(fresh);
  assert.equal(read(placed(fresh)), 'BINARY');
  assert.equal(b.record.tools[0].binary.backup, null);
});

test('release failed copy restores the backup', () => {
  const w = releaseWorld({ have: '3.0.0' });
  write(placed(w), 'OLD');
  const a = applyOf(w, undefined, { copyFile: (from, to) => { fs.writeFileSync(to, 'PART'); throw new Error('disk full'); } });
  assert.ok(a.lines.some((l) => l.startsWith('failed engram: copy failed')), a.lines.join('\n'));
  assert.equal(read(placed(w)), 'OLD');
  const fresh = releaseWorld();
  applyOf(fresh, undefined, { copyFile: (from, to) => { fs.writeFileSync(to, 'PART'); throw new Error('disk full'); } });
  assert.ok(!fs.existsSync(placed(fresh)), 'a partial new file is removed');
});

test('release destination link is refused and nothing is restored through it', () => {
  const w = releaseWorld({ have: '3.0.0' });
  const outside = tmp();
  write(`${outside}/sentinel.txt`, 'same');
  fs.mkdirSync(path.dirname(placed(w)), { recursive: true });
  fs.symlinkSync(outside, placed(w), 'junction');
  try {
    const a = applyOf(w);
    assert.ok(a.lines.some((l) => /^failed engram: .* is a link/.test(l)), a.lines.join('\n'));
    assert.deepEqual(listing(outside), ['sentinel.txt']);
    assert.equal(read(`${outside}/sentinel.txt`), 'same');
    assert.ok(!fs.existsSync(path.dirname(backupOf(w))), 'no backup is taken of a link');
  } finally {
    unlink(placed(w));
  }
});

test('release unsupported arch', () => {
  const w = releaseWorld({ arch: 'arm64' });
  const a = applyOf(w);
  assert.ok(a.lines.includes('unsupported engram: no release for arm64'));
  assert.ok(a.lines.includes('failed engram: no release for arm64'), a.lines.join('\n'));
  assert.ok(!w.run.calls.some((c) => /^(curl|(?:\S*[\\/])?tar)/.test(c)));
});

test('release placeholder path with forbidden character fails', () => {
  const home = `${tmp()}/h%x`;
  const w = world({}, { mcp: ['chrome-qa'], home });
  const a = applyOf(w);
  assert.ok(a.lines.includes('failed engram: a path has a forbidden character'), a.lines.join('\n'));
  assert.ok(!w.run.calls.some((c) => c.startsWith('claude mcp add')), 'no command carries the path');
  assert.equal(a.requiredFailed, true);
});

// ---- Windows user Path ----
const REG_Q = 'reg query HKCU\\Environment /v Path';
const REG_ALL = 'reg query HKCU\\Environment';
const regOut = (kind, raw) => ok(`\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    ${kind}    ${raw}\r\n\r\n`);
const regAdd = (kind, raw) => `reg add HKCU\\Environment /v Path /t ${kind} /d ${raw} /f`;
const folderOf = (w) => path.join(w.home, '.local', 'bin');
// A world whose registry is the given query answer; `add` is the reg add argv the test expects, answered ok.
const regWorld = (query, add, { platform = 'win32' } = {}) => {
  const w = world({}, { platform });
  w.fake.results[REG_Q] = query;
  w.fake.results[REG_ALL] = ok('\r\nHKEY_CURRENT_USER\\Environment\r\n    TEMP    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Temp\r\n\r\n');
  if (add) w.fake.results[add] = ok();
  return w;
};

test('userpath REG_SZ stays REG_SZ', () => {
  const w = regWorld(regOut('REG_SZ', '%SystemRoot%\\a;%SystemRoot%\\b'));
  w.fake.results[regAdd('REG_SZ', `%SystemRoot%\\a;%SystemRoot%\\b;${folderOf(w)}`)] = ok();
  const r = deps.ensureUserPath(ctxOf(w), folderOf(w));
  assert.ok(w.run.calls.includes(regAdd('REG_SZ', `%SystemRoot%\\a;%SystemRoot%\\b;${folderOf(w)}`)), w.run.calls.join('\n'));
  assert.deepEqual(r.after, { raw: `%SystemRoot%\\a;%SystemRoot%\\b;${folderOf(w)}`, kind: 'REG_SZ' });
  assert.deepEqual(r.before, { raw: '%SystemRoot%\\a;%SystemRoot%\\b', kind: 'REG_SZ' });
});

test('userpath REG_EXPAND_SZ keeps percent entries', () => {
  const raw = '%USERPROFILE%\\bin;%SystemRoot%\\system32;';
  const w = regWorld(regOut('REG_EXPAND_SZ', raw));
  const want = regAdd('REG_EXPAND_SZ', `${raw}${folderOf(w)}`);
  w.fake.results[want] = ok();
  deps.ensureUserPath(ctxOf(w), folderOf(w));
  assert.ok(w.run.calls.includes(want), w.run.calls.join('\n'));
});

test('userpath absent becomes REG_EXPAND_SZ', () => {
  const w = regWorld({ status: 1, stderr: 'ERROR: not found in this language' });
  const want = regAdd('REG_EXPAND_SZ', folderOf(w));
  w.fake.results[want] = ok();
  const r = deps.ensureUserPath(ctxOf(w), folderOf(w));
  assert.ok(w.run.calls.includes(want));
  assert.equal(r.before, 'absent');
  // A failing query is only "absent" when the listing of the key works and has no Path value; anything else stops.
  const broken = regWorld({ status: 1 });
  broken.fake.results[REG_ALL] = { status: 1 };
  assert.throws(() => deps.ensureUserPath(ctxOf(broken), folderOf(broken)), /cannot read the user Path/);
  assert.ok(!broken.run.calls.some((c) => c.startsWith('reg add')));
});

test('userpath present folder is not added twice', () => {
  const w = regWorld(regOut('REG_SZ', 'x'));
  // The folder is there already, in another case and with a trailing separator.
  w.fake.results[REG_Q] = regOut('REG_SZ', `%SystemRoot%\\a;${folderOf(w).toUpperCase()}\\`);
  assert.equal(deps.ensureUserPath(ctxOf(w), folderOf(w)), null);
  assert.ok(!w.run.calls.some((c) => c.startsWith('reg add')));
});

test('userpath folder named through USERPROFILE is not added twice', () => {
  const w = regWorld(regOut('REG_EXPAND_SZ', '%USERPROFILE%\\.local\\bin;%SystemRoot%\\x'));
  assert.equal(deps.ensureUserPath(ctxOf(w, { env: { UserProfile: w.home } }), folderOf(w)), null);
  assert.ok(!w.run.calls.some((c) => c.startsWith('reg add')), w.run.calls.join('\n'));
});

test('userpath failed reg add fails the tool', () => {
  const w = releaseWorld();
  w.fake.results[REG_Q] = regOut('REG_SZ', '%SystemRoot%\\a');
  w.fake.results[regAdd('REG_SZ', `%SystemRoot%\\a;${folderOf(w)}`)] = { status: 1 };
  const a = applyOf(w);
  assert.ok(a.lines.some((l) => /^failed engram: user Path update failed \(reg add failed \(exit 1\)\)/.test(l)), a.lines.join('\n'));
  assert.equal(a.requiredFailed, true);
  assert.equal(a.record.userPath, null);
  assert.equal(read(placed(w)), 'BINARY', 'the placed binary stays and is in the record');
  assert.ok(a.record.tools[0].binary);
});

test('userpath old value backed up', () => {
  const w = releaseWorld();
  w.fake.results[REG_Q] = regOut('REG_EXPAND_SZ', '%USERPROFILE%\\bin');
  w.fake.results[regAdd('REG_EXPAND_SZ', `%USERPROFILE%\\bin;${folderOf(w)}`)] = ok();
  const a = applyOf(w);
  assert.deepEqual(a.failed, [], a.lines.join('\n'));
  const file = `${ctxOf(w).backupDir}/external/user-path.json`;
  assert.deepEqual(JSON.parse(read(file)), { before: { raw: '%USERPROFILE%\\bin', kind: 'REG_EXPAND_SZ' } });
  assert.deepEqual(a.record.userPath, { before: { raw: '%USERPROFILE%\\bin', kind: 'REG_EXPAND_SZ' }, after: { raw: `%USERPROFILE%\\bin;${folderOf(w)}`, kind: 'REG_EXPAND_SZ' }, backup: file });
  assert.ok(a.manual.some((l) => l.startsWith('manual PATH: ') && l.includes('new terminal')));
  assert.equal(a.record.tools[0].binary.path, placed(w).replace(/\\/g, '/'));
});

// The linux release: the same fake curl and tar, other asset names.
function linuxWorld() {
  const w = releaseWorld({ platform: 'linux' });
  const asset = 'engram_3.7.2_linux_amd64.tar.gz';
  const base = 'https://github.com/Gentleman-Programming/engram/releases/download/v3.7.2';
  Object.assign(w.fake.results, {
    [CURL(asset, `${base}/${asset}`)]: { status: 0, write: { [`.kaizen-deps/engram/${asset}`]: 'ZIPDATA' } },
    [CURL('checksums.txt', `${base}/checksums.txt`)]: { status: 0, write: { '.kaizen-deps/engram/checksums.txt': `${sha('ZIPDATA')}  ${asset}\n` } },
    [`tar -xf ${asset} -C x`]: { status: 0, write: { '.kaizen-deps/engram/x/engram': 'BINARY' } },
  });
  return w;
}

test('userpath linux prints manual line', () => {
  const off = linuxWorld();
  const a = applyOf(off, undefined, { env: { PATH: '/usr/bin' } });
  assert.deepEqual(a.failed, [], a.lines.join('\n'));
  assert.ok(a.manual.includes(`manual PATH: add ${folderOf(off)} to the PATH of your shell profile`), a.manual.join('\n'));
  assert.ok(!off.run.calls.some((c) => c.startsWith('reg ')), 'no registry call off Windows');
  assert.equal(read(BIN(off, 'engram')), 'BINARY');
  const on = linuxWorld();
  const b = applyOf(on, undefined, { env: { PATH: `/usr/bin${path.delimiter}${folderOf(on)}` } });
  assert.ok(!b.manual.some((l) => l.startsWith('manual PATH:')), b.manual.join('\n'));
});

// The extract step: on Windows the run and the printed plan name the system bsdtar by path; elsewhere the plain `tar` stays.
test('release extract on win32 runs the system tar and the plan prints the same command', () => {
  const w = releaseWorld();
  const key = `${SYS_TAR} -xf ${ENGRAM_ASSET} -C x`;
  const plan = planOf(w);
  assert.ok(plan.lines.some((l) => l.startsWith('install engram: ') && l.includes(`check sha256; ${key}; copy engram.exe to `)), plan.lines.join('\n'));
  const a = deps.applyTools(plan, ctxOf(w));
  assert.deepEqual(a.failed, [], a.lines.join('\n'));
  assert.ok(w.run.calls.includes(key), w.run.calls.join('\n'));
  assert.ok(!w.run.calls.includes(`tar -xf ${ENGRAM_ASSET} -C x`), 'the PATH tar is not used');
  assert.equal(read(placed(w)), 'BINARY');
});

test('release extract on win32 takes the system folder from the environment', () => {
  const env = { SystemRoot: 'D' + ':\\Win' };
  const w = releaseWorld();
  const key = `D${':'}\\Win\\System32\\tar.exe -xf ${ENGRAM_ASSET} -C x`;
  w.fake.results[key] = w.fake.results[`${SYS_TAR} -xf ${ENGRAM_ASSET} -C x`];
  const plan = deps.planTools({ manifest, local: undefined, platform: w.platform, arch: w.arch, home: w.home, run: w.run, env });
  assert.ok(plan.lines.some((l) => l.includes(`check sha256; ${key}; copy`)), plan.lines.join('\n'));
  const a = deps.applyTools(plan, ctxOf(w, { env }));
  assert.deepEqual(a.failed, [], a.lines.join('\n'));
  assert.ok(w.run.calls.includes(key), w.run.calls.join('\n'));
});

test('release extract on linux keeps the plain tar', () => {
  const w = linuxWorld();
  const plan = planOf(w);
  assert.ok(plan.lines.some((l) => l.startsWith('install engram: ') && l.includes('check sha256; tar -xf engram_3.7.2_linux_amd64.tar.gz -C x; copy engram to ')), plan.lines.join('\n'));
  const a = deps.applyTools(plan, ctxOf(w, { env: { PATH: '/usr/bin' } }));
  assert.deepEqual(a.failed, [], a.lines.join('\n'));
  assert.ok(w.run.calls.includes('tar -xf engram_3.7.2_linux_amd64.tar.gz -C x'), w.run.calls.join('\n'));
});

// ---- rollback plan ----
const RB_HOME = '/scratch-home';
const RB_BIN = `${RB_HOME}/.local/bin`;
const rbRecord = () => ({
  format: 1, stamp: '20260101-000000', platform: 'win32', home: RB_HOME,
  tools: [
    { name: 'claude-code', action: 'installed', previous: null, channel: 'npm', package: '@anthropic-ai/claude-code', check: ['claude', '--version'], version: '2.1.348', binary: null, mcp: null },
    { name: 'codex', action: 'upgraded', previous: '0.100.0', channel: 'npm', package: '@openai/codex', check: ['codex', '--version'], version: '0.174.0', binary: null, mcp: null },
    { name: 'engram', action: 'installed', previous: null, channel: 'github-release', package: null, check: ['engram', 'version'], version: '3.7.2', binary: { path: `${RB_BIN}/engram.exe`, sha256: 'a1', backup: null }, mcp: { name: 'engram', sha256: 'b1' } },
    { name: 'rtk', action: 'upgraded', previous: '1.0.0', channel: 'github-release', package: null, check: ['rtk', '--version'], version: '1.1.0', binary: { path: `${RB_BIN}/rtk.exe`, sha256: 'a2', backup: `${RB_HOME}/.claude/kaizen/backups/s/external/rtk/rtk.exe` }, mcp: null },
    { name: 'chrome-qa', action: 'installed', previous: null, channel: 'npm', package: 'chrome-devtools-mcp', check: null, version: '1.10.1', binary: null, mcp: { name: 'chrome-qa', sha256: 'b2' } },
    { name: 'context7', action: 'installed', previous: null, channel: 'npm', package: '@upstash/context7-mcp', check: null, version: '2.2.5', binary: null, mcp: null },
  ],
  userPath: { before: { raw: '%USERPROFILE%\\bin', kind: 'REG_EXPAND_SZ' }, after: { raw: `%USERPROFILE%\\bin;${RB_BIN}`, kind: 'REG_EXPAND_SZ' }, backup: `${RB_HOME}/.claude/kaizen/backups/s/external/user-path.json` },
});
// What the machine looks like when nothing changed since the run.
const rbNow = (r) => ({
  versions: Object.fromEntries(r.tools.filter((t) => t.version).map((t) => [t.name, t.version])),
  binaries: Object.fromEntries(r.tools.filter((t) => t.binary).map((t) => [t.binary.path, t.binary.sha256])),
  mcp: Object.fromEntries(r.tools.filter((t) => t.mcp).map((t) => [t.mcp.name, t.mcp.sha256])),
  userPath: r.userPath ? { ...r.userPath.after } : 'absent',
});
const steps = (r, now = rbNow(r)) => deps.rollbackSteps(r, now);

test('rollback new install is uninstalled', () => {
  const lines = steps(rbRecord());
  assert.ok(lines.includes('undo claude-code: npm uninstall -g @anthropic-ai/claude-code'), lines.join('\n'));
  assert.ok(lines.includes('undo chrome-qa: npm uninstall -g chrome-devtools-mcp'));
  // The printer reads the machine (read-only) and prints; it never runs an undo.
  const w = world({ 'claude --version': ok('2.1.348 (Claude Code)\n') });
  const file = `${w.home}/record.json`;
  write(file, JSON.stringify({ ...rbRecord(), home: w.home, tools: rbRecord().tools.slice(0, 1), userPath: null }));
  const printed = deps.rollbackPlan(file, { run: w.run });
  assert.deepEqual(printed, ['undo claude-code: npm uninstall -g @anthropic-ai/claude-code']);
  assert.deepEqual(w.run.calls, ['claude --version']);
});

test('rollback upgrade reinstalls previous version', () => {
  assert.ok(steps(rbRecord()).includes('undo codex: npm install -g @openai/codex@0.100.0'));
});

test('rollback release restores backup or deletes new binary', () => {
  const lines = steps(rbRecord());
  assert.ok(lines.includes(`undo rtk: restore ${RB_HOME}/.claude/kaizen/backups/s/external/rtk/rtk.exe -> ${RB_BIN}/rtk.exe`), lines.join('\n'));
  assert.ok(lines.includes(`undo engram: delete ${RB_BIN}/engram.exe`), lines.join('\n'));
});

test('rollback removes only added mcp entries', () => {
  const r = rbRecord();
  const lines = steps(r);
  const removed = lines.filter((l) => l.includes('claude mcp remove'));
  assert.deepEqual(removed.sort(), ['undo chrome-qa: claude mcp remove -s user chrome-qa', 'undo engram: claude mcp remove -s user engram']);
  assert.ok(!lines.some((l) => /^undo (gh|git|node)/.test(l)), 'a tool that was present is not in the record');
});

test('rollback user path restored while unchanged', () => {
  const r = rbRecord();
  assert.ok(steps(r).includes('undo user Path: reg add HKCU\\Environment /v Path /t REG_EXPAND_SZ /d %USERPROFILE%\\bin /f'), steps(r).join('\n'));
});

test('rollback user path kept when changed since', () => {
  const r = rbRecord();
  const now = rbNow(r);
  now.userPath = { raw: `${r.userPath.after.raw};%SystemRoot%\\other`, kind: 'REG_EXPAND_SZ' };
  const lines = steps(r, now);
  assert.ok(lines.some((l) => l.startsWith('keep user Path: changed since the install')), lines.join('\n'));
  assert.ok(!lines.some((l) => l.startsWith('undo user Path')));
});

test('rollback user path absent before is deleted', () => {
  const r = rbRecord();
  r.userPath.before = 'absent';
  assert.ok(steps(r).includes('undo user Path: reg delete HKCU\\Environment /v Path /f'));
});

test('rollback user path kind changed is kept', () => {
  const r = rbRecord();
  const now = rbNow(r);
  now.userPath = { raw: r.userPath.after.raw, kind: 'REG_SZ' };
  const lines = steps(r, now);
  assert.ok(lines.some((l) => l.startsWith('keep user Path: changed since the install')), lines.join('\n'));
});

test('rollback mcp entry changed since is kept', () => {
  const r = rbRecord();
  const now = rbNow(r);
  now.mcp.engram = 'edited';
  const lines = steps(r, now);
  assert.ok(lines.some((l) => l.startsWith('keep engram mcp entry: changed since the install')), lines.join('\n'));
  assert.ok(!lines.includes('undo engram: claude mcp remove -s user engram'));
  assert.ok(lines.includes('undo chrome-qa: claude mcp remove -s user chrome-qa'), 'the other entries are still undone');
});

test('rollback release binary changed since is kept', () => {
  const r = rbRecord();
  const now = rbNow(r);
  now.binaries[`${RB_BIN}/engram.exe`] = 'someone-else';
  const lines = steps(r, now);
  assert.ok(lines.some((l) => l.startsWith('keep engram binary: changed since the install')), lines.join('\n'));
  assert.ok(!lines.includes(`undo engram: delete ${RB_BIN}/engram.exe`));
});

test('rollback version changed since is kept', () => {
  const r = rbRecord();
  const now = rbNow(r);
  now.versions['claude-code'] = '2.2.0';
  const lines = steps(r, now);
  assert.ok(lines.some((l) => l.startsWith('keep claude-code: changed since the install')), lines.join('\n'));
  assert.ok(!lines.includes('undo claude-code: npm uninstall -g @anthropic-ai/claude-code'));
  // A tool that vanished counts as changed too.
  delete now.versions.codex;
  assert.ok(steps(r, now).some((l) => l.startsWith('keep codex: changed since the install')));
});

const NPM_LS = 'npm ls -g --depth=0 --json chrome-devtools-mcp';
const lsOut = (v) => ok(JSON.stringify({ dependencies: { 'chrome-devtools-mcp': { version: v } } }));

test('rollback npm mcp-only install changed since is kept', () => {
  const w = withChrome({ [NPM_LS]: lsOut('1.10.1') });
  const a = applyOf(w);
  assert.equal(a.record.tools.find((t) => t.name === 'chrome-qa').version, '1.10.1', 'the installed version is recorded');
  const file = ctxOf(w).recordFile;
  assert.ok(deps.rollbackPlan(file, { run: w.run }).includes('undo chrome-qa: npm uninstall -g chrome-devtools-mcp'));
  w.fake.results[NPM_LS] = lsOut('1.11.0');
  const lines = deps.rollbackPlan(file, { run: w.run });
  assert.ok(lines.some((l) => l.startsWith('keep chrome-qa: changed since the install')), lines.join('\n'));
  assert.ok(!lines.includes('undo chrome-qa: npm uninstall -g chrome-devtools-mcp'));
});

test('rollback null version is kept', () => {
  const r = rbRecord();
  r.tools.find((t) => t.name === 'chrome-qa').version = null;
  delete r.tools.find((t) => t.name === 'context7').version;
  const lines = steps(r);
  for (const n of ['chrome-qa', 'context7']) {
    assert.ok(lines.includes(`keep ${n}: no version recorded`), lines.join('\n'));
    assert.ok(!lines.some((l) => l.startsWith(`undo ${n}: npm uninstall`)), lines.join('\n'));
  }
});

test('rollback a record with a foreign check runs nothing', () => {
  const w = world();
  const [first] = rbRecord().tools;
  const file = `${w.home}/record.json`;
  write(file, JSON.stringify({ ...rbRecord(), home: w.home, userPath: null, tools: [{ ...first, check: ['calc', '--version'] }] }));
  const lines = deps.rollbackPlan(file, { run: w.run });
  assert.deepEqual(w.run.calls, []);
  assert.deepEqual(lines, ['keep claude-code: recorded check differs from deps.json']);
});

// A record is data on disk: a null check or a package it names never widens what the plan runs.
const rollbackOf = (tools) => {
  const w = world();
  const file = `${w.home}/record.json`;
  write(file, JSON.stringify({ ...rbRecord(), home: w.home, userPath: null, tools }));
  return { lines: deps.rollbackPlan(file, { run: w.run }), calls: w.run.calls };
};
const recorded = (name) => rbRecord().tools.find((t) => t.name === name);

test('rollback a null check record runs nothing', () => {
  const { lines, calls } = rollbackOf([{ ...recorded('claude-code'), check: null }, { ...recorded('chrome-qa'), name: 'not-in-the-manifest' }]);
  assert.deepEqual(calls, []);
  assert.deepEqual(lines, ['keep claude-code: recorded check differs from deps.json', 'keep not-in-the-manifest: recorded check differs from deps.json']);
});

test('rollback a foreign npm package runs nothing', () => {
  const { lines, calls } = rollbackOf([{ ...recorded('chrome-qa'), package: 'not-the-manifest-package' }]);
  assert.deepEqual(calls, []);
  assert.deepEqual(lines, ['keep chrome-qa: recorded check differs from deps.json']);
});

test('rollback package starting with a dash is refused', () => {
  const w = world();
  const now = deps.observeCurrent({ home: w.home, tools: [{ ...recorded('chrome-qa'), package: '--json' }] }, w.run);
  assert.deepEqual(w.run.calls, []);
  assert.deepEqual(now.versions, {});
});

test('rollback plan runner ignores the record home', () => {
  const recordHome = tmp();
  const ownHome = tmp();
  const marker = `${tmp()}/ran.txt`;
  const win = process.platform === 'win32';
  write(`${recordHome}/.local/bin/claude${win ? '.cmd' : ''}`, win ? `@echo off\r\necho ran> "${marker.replace(/\//g, '\\')}"\r\n` : `#!/bin/sh\necho ran > "${marker}"\n`);
  if (!win) fs.chmodSync(`${recordHome}/.local/bin/claude`, 0o755);
  const file = `${tmp()}/record.json`;
  write(file, JSON.stringify({ ...rbRecord(), home: recordHome, userPath: null, tools: [recorded('claude-code')] }));
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  Object.assign(process.env, { USERPROFILE: ownHome, HOME: ownHome });
  try {
    const r = deps.main(['--rollback-plan', file], { PATH: '', PATHEXT: '.CMD' });
    assert.equal(r.code, 0, r.err);
    assert.ok(!fs.existsSync(marker), 'a tool from the record home was run');
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

// ---- installer wiring ----
// The installer runs in this process against the real Kaizen clone and a scratch target; the layer answers from a fake file.
const FAKE_ENV = 'KAIZEN_DEPS_FAKE';
const NOW = new Date(2026, 0, 1, 0, 0, 0);
const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).sort() : null);
function fakeFile(w, over = {}) {
  const dir = tmp();
  write(`${dir}/fake.json`, JSON.stringify({ ...w.fake, log: `${w.home}/calls.log`, ...over }));
  return `${dir}/fake.json`;
}
// The commands the layer ran, in order, from the fake's log.
const callsOf = (file) => { const log = JSON.parse(read(file)).log; return fs.existsSync(log) ? read(log).split('\n').filter(Boolean) : []; };
// Runs fn with the fake file active, and always clears the variable again.
function withFake(file, fn) {
  process.env[FAKE_ENV] = file;
  try { return fn(); } finally { delete process.env[FAKE_ENV]; }
}
const install = (args) => { const r = installer.execute(args, NOW); return { ...r, text: r.out.join('\n') }; };
// A fake world plus its target. `.claude` makes the installer run the doctor afterwards; `profile` does not.
const target = (w, name = 'profile') => `${w.home}/${name}`;
const TOOL_LINE = /^(present|install|upgrade|configure|verify|unsupported|failed|manual|not attempted|unchecked) /m;

test('installer plan lists tool lines after kaizen lines', () => {
  const w = world({ 'codex --version': { status: 127 } });
  const plain = install(['--plan', '--target', target(w)]);
  assert.ok(!TOOL_LINE.test(plain.text), 'no tool line without the layer');
  const file = fakeFile(w);
  const withTools = withFake(file, () => install(['--plan', '--target', target(w)]));
  assert.equal(withTools.code, 0, withTools.text);
  assert.deepEqual(withTools.out.slice(0, plain.out.length), plain.out, 'the kaizen lines come first and are unchanged');
  const tail = withTools.out.slice(plain.out.length);
  assert.ok(tail[0].startsWith('present node'), tail.join('\n'));
  assert.ok(tail.includes('install codex: npm install -g @openai/codex@0.174.0'));
  assert.ok(!fs.existsSync(target(w)), 'a plan writes nothing');
  assert.ok(callsOf(file).length > 0 && !callsOf(file).some((c) => WRITES.test(c)), 'the plan ran only read-only commands');
});

test('installer bad overlay deps file stops before any write', () => {
  const w = world();
  const overlay = tmp();
  write(`${overlay}/owner-rules.md`, '# rules\n');
  write(`${overlay}/deps.local.json`, JSON.stringify({ skip: ['engram'] }));
  const r = withFake(fakeFile(w), () => install(['--yes', '--target', target(w), '--overlay', overlay]));
  assert.equal(r.code, 1);
  assert.match(r.text, /a required tool cannot be skipped \(engram\)/);
  assert.ok(!fs.existsSync(target(w)), 'the target is unchanged');
});

test('installer yes exits 5 on required failure', () => {
  const w = world({ 'claude --version': { status: 127 }, 'npm install -g @anthropic-ai/claude-code@2.1.348': { status: 1 }, 'engram version': { status: 127 } });
  const r = withFake(fakeFile(w), () => install(['--yes', '--target', target(w)]));
  assert.equal(r.code, 5, r.text);
  assert.match(r.text, /^failed claude-code: npm install failed \(exit 1\)$/m);
  assert.match(r.text, /^not attempted: engram$/m);
  assert.ok(fs.existsSync(`${target(w)}/kaizen/manifest.json`), 'the Kaizen install stays');
});

test('installer recommended failure keeps exit 0', () => {
  const w = world({ 'codex --version': { status: 127 }, 'npm install -g @openai/codex@0.174.0': { status: 1 } });
  const r = withFake(fakeFile(w), () => install(['--yes', '--target', target(w)]));
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /^failed codex: /m);
  // The order of a --yes run: kaizen actions, tools, manual lines last.
  const at = (re) => r.out.findIndex((l) => re.test(l));
  assert.ok(at(/^write kaizen\/manifest\.json/) < at(/^present node/) && at(/^present node/) < at(/^manual /), r.text);
  assert.equal(r.out.at(-1).startsWith('doctor skipped'), true);
});

test('installer skips a non user target without fake', () => {
  const home = tmp();
  assert.equal(deps.layerFor(`${home}/.claude`, {}), null);
  assert.equal(deps.layerFor(`${home}/anything`, {}), null);
  const r = install(['--plan', '--target', `${home}/.claude`]);
  assert.ok(!TOOL_LINE.test(r.text), r.text);
});

test('installer skips under node test without fake', () => {
  const real = path.join(os.homedir(), '.claude');
  assert.equal(deps.layerFor(real, { NODE_TEST_CONTEXT: 'child-v8' }), null);
  assert.equal(deps.layerFor(real, process.env), null, 'this process runs under node --test');
  assert.equal(deps.layerFor(real, { KAIZEN_GUARD_TEST: '1' }), null, 'what a function case starts takes its scratch home for the real one');
  assert.notEqual(deps.layerFor(real, {}), null, 'without the test context the real profile opens the layer');
});

test('installer fake mode writes only under the scratch home', () => {
  const bystander = tmp();
  write(`${bystander}/sentinel.txt`, 'same');
  const realBin = listing(path.join(os.homedir(), '.local', 'bin'));
  const w = releaseWorld();
  const r = withFake(fakeFile(w), () => install(['--yes', '--target', target(w)]));
  assert.equal(r.code, 0, r.text);
  assert.equal(read(BIN(w, 'engram.exe')), 'BINARY');
  assert.ok(fs.readdirSync(`${target(w)}/kaizen/backups/20260101-000000`).includes('external-tools.json'), 'the run record is written');
  assert.equal(read(`${bystander}/sentinel.txt`), 'same');
  assert.deepEqual(listing(path.join(os.homedir(), '.local', 'bin')), realBin, 'the real ~/.local/bin is untouched');
  assert.ok(!fs.existsSync(path.join(os.homedir(), '.kaizen-deps')));
});

test('installer fake home outside tmp or equal to the real home stops before any write', () => {
  const w = world();
  const scratchTarget = `${tmp()}/profile`;
  const root = path.parse(os.tmpdir()).root;
  const outside = withFake(fakeFile(w, { home: path.join(root, 'kaizen-outside-tmp-probe') }), () => install(['--yes', '--target', scratchTarget]));
  assert.equal(outside.code, 1);
  assert.match(outside.text, /fake home must sit under the temp folder/);
  const same = withFake(fakeFile(w, { home: os.homedir() }), () => install(['--yes', '--target', scratchTarget]));
  assert.equal(same.code, 1);
  assert.match(same.text, /fake home must sit under the temp folder/);
  // A home that is another folder than the target's parent stops too, and so does a link that leads out of the temp folder.
  const other = withFake(fakeFile(w), () => install(['--yes', '--target', scratchTarget]));
  assert.equal(other.code, 1);
  assert.match(other.text, /parent folder of the target/);
  const out = `${tmp()}/to-clone`;
  // The drive root is outside the temp folder wherever the clone lives (a clone can sit inside the temp folder).
  fs.symlinkSync(root, out, 'junction');
  try {
    const viaLink = withFake(fakeFile(w, { home: out }), () => install(['--plan', '--target', `${out}/profile`]));
    assert.equal(viaLink.code, 1, viaLink.text);
    assert.match(viaLink.text, /fake home must sit under the temp folder/);
  } finally {
    fs.rmdirSync(out);
  }
  assert.ok(!fs.existsSync(scratchTarget) && !fs.existsSync(path.join(root, 'kaizen-outside-tmp-probe')));
});

test('installer fake target link is refused and the linked folder is unchanged', () => {
  const w = world();
  const elsewhere = tmp();
  write(`${elsewhere}/sentinel.txt`, 'same');
  const before = listing(elsewhere);
  fs.symlinkSync(elsewhere, `${w.home}/.claude`, 'junction');
  try {
    const r = withFake(fakeFile(w), () => install(['--yes', '--target', `${w.home}/.claude`]));
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /target is a link/);
  } finally {
    fs.rmdirSync(`${w.home}/.claude`);
  }
  assert.deepEqual(listing(elsewhere), before);
  assert.equal(read(`${elsewhere}/sentinel.txt`), 'same');
});

test('installer fake write outside the home is refused', () => {
  const outer = tmp();
  const w = withChrome({ 'npm install -g chrome-devtools-mcp@1.10.1': { status: 0, write: { '../escape.txt': 'x', [`${outer}/absolute.txt`]: 'x' } } });
  const r = withFake(fakeFile(w), () => install(['--yes', '--target', target(w)]));
  assert.match(r.text, /^failed chrome-qa: npm install failed \(exit 126\)$/m, r.text);
  assert.ok(!fs.existsSync(`${path.dirname(w.home)}/escape.txt`), 'a ../ write is refused');
  assert.ok(!fs.existsSync(`${outer}/absolute.txt`), 'an absolute path outside the home is refused');
});

test('installer fake log outside the home is refused', () => {
  const w = world();
  const outside = `${tmp()}/calls.log`;
  const r = withFake(fakeFile(w, { log: outside }), () => install(['--yes', '--target', target(w)]));
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /fake log must sit inside the fake home/);
  assert.ok(!fs.existsSync(outside), 'nothing is logged outside the home');
  assert.ok(!fs.existsSync(target(w)));
});

test('installer fake write through a dangling junction is refused', () => {
  const w = world();
  w.fake.results['npm install -g foo'] = { status: 0, write: { '.local/escape.txt': 'x' } };
  const gone = dangling(`${w.home}/.local`);
  try {
    const r = w.run(['npm', 'install', '-g', 'foo']);
    assert.equal(r.status, 126);
    assert.match(r.stderr, /outside the home, refused/);
    // The release copy goes through the same guard.
    const rw = releaseWorld();
    const gone2 = dangling(`${rw.home}/.local`);
    try {
      const a = applyOf(rw);
      assert.ok(a.lines.some((l) => /^failed engram: .*outside the home, refused/.test(l)), a.lines.join('\n'));
      assert.ok(!fs.existsSync(gone2), 'nothing is created behind the link');
    } finally {
      unlink(`${rw.home}/.local`);
    }
    assert.ok(!fs.existsSync(gone), 'nothing is created behind the link');
  } finally {
    unlink(`${w.home}/.local`);
  }
});

test('installer shim path with a percent sign is refused', { skip: process.platform !== 'win32' }, () => {
  const dir = `${tmp()}/a%KZV%b`;
  const marker = `${tmp()}/ran.txt`;
  write(`${dir}/tool.cmd`, `@echo off\r\necho ran> "${marker.replace(/\//g, '\\')}"\r\n`);
  const r = deps.realRunner(tmp(), { PATH: dir, PATHEXT: '.CMD', KZV: 'zzz' })(['tool', '--version']);
  assert.equal(r.status, 126);
  assert.match(r.stderr, /shim path with an unsafe character refused/);
  assert.ok(!fs.existsSync(marker), 'the shim did not run');
});

test('installer keeps legacy exit codes', () => {
  const home = tmp();
  const r = install(['--yes', '--target', `${home}/.claude`]);
  assert.equal(r.code, 0, r.text);
  assert.ok(!TOOL_LINE.test(r.out.slice(0, -1).join('\n')), 'no tool line');
  assert.match(r.text, /^BROKEN engram: /m, 'the doctor ran and reports engram, whose exit 5 is mapped to 0 when the layer did not run');
  const noArgs = install(['--bogus']);
  assert.equal(noArgs.code, 2);
});

// ---- the catalog page lists exactly the manifest's tools ----
test('catalog lists every deps.json tool', () => {
  const rows = read(`${REPO}/catalog/external-tools.md`).split(/\r?\n/).filter((l) => /^\|\s*`/.test(l))
    .map((l) => l.split('|').slice(1, 3).map((c) => c.trim().replace(/`/g, '')));
  assert.deepEqual(rows, manifest.tools.map((t) => [t.name, t.tier]));
});

// ---- an MCP entry that is not the one deps.json would write ----
const DIFFERS = (name) => `manual ${name}: the MCP entry is not the one deps.json would write; it is kept as it is`;
const NPM_ROOT = '/opt/node/lib/node_modules';
const CHROME_JS = `${NPM_ROOT}/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js`;
// Entries in the shape `claude mcp add` stores them.
const stdio = (command, args, env = {}) => ({ type: 'stdio', command, args, env });
const engramEntry = (w, over = {}) => ({ ...stdio(BIN(w, 'engram.exe'), ['mcp', '--tools=agent']), ...over });
const chromeEntry = (over = {}) => ({ ...stdio('node', [CHROME_JS, '--browser-url=http://127.0.0.1:9222']), ...over });
// A world with every tool present and these two user-scope entries; an override is (w) => entry.
function entryWorld({ engram = engramEntry, chrome = () => chromeEntry(), results = {}, platform } = {}) {
  const w = world({ 'npm root -g': ok(`${NPM_ROOT}\n`), ...results }, { platform });
  write(`${w.home}/.claude.json`, JSON.stringify({ mcpServers: { engram: engram(w), 'chrome-qa': chrome(w) } }));
  return w;
}
const differing = (w) => planOf(w).lines.filter((l) => l.includes('is not the one deps.json would write'));
const PRIVATE = /made-up|MADE_UP|other-program|example\.invalid/i;

test('plan reports a differing MCP entry by tool name only and changes nothing', () => {
  const w = entryWorld({ engram: () => stdio('other-program', ['--made-up-flag'], { MADE_UP: 'made-up-value' }) });
  const before = read(`${w.home}/.claude.json`);
  const p = planOf(w);
  assert.deepEqual(p.lines.filter((l) => l.includes('deps.json would write')), [DIFFERS('engram')]);
  assert.ok(!p.lines.some((l) => l.startsWith('configure ')), p.lines.join('\n'));
  assert.ok(!PRIVATE.test(p.lines.join('\n')), p.lines.join('\n'));
  const a = deps.applyTools(p, ctxOf(w));
  assert.ok(a.manual.includes(DIFFERS('engram')), a.manual.join('\n'));
  assert.ok(!PRIVATE.test([...a.lines, ...a.manual].join('\n')));
  assert.ok(!w.run.calls.some((c) => c.startsWith('claude mcp ')), w.run.calls.join('\n'));
  assert.equal(read(`${w.home}/.claude.json`), before, 'the entry stays as the owner left it');
});

test('plan reports every way an entry can differ', () => {
  const cases = [
    ['engram', { engram: (w) => engramEntry(w, { command: 'other-program' }) }],
    ['engram', { engram: (w) => engramEntry(w, { args: ['mcp'] }) }],
    ['engram', { engram: (w) => engramEntry(w, { args: ['mcp', '--tools=agent', '--made-up-flag'] }) }],
    ['engram', { engram: (w) => engramEntry(w, { env: { MADE_UP: 'made-up-value' } }) }],
    ['engram', { engram: () => ({ type: 'http', url: 'https://example.invalid/mcp' }) }],
    ['engram', { engram: (w) => engramEntry(w, { type: 'sse' }) }],
    ['engram', { engram: () => null }],
    ['engram', { engram: (w) => engramEntry(w, { args: 5 }) }],
    ['engram', { engram: (w) => engramEntry(w, { args: 'mcp' }) }],
    ['chrome-qa', { chrome: () => chromeEntry({ args: [`/elsewhere${CHROME_JS}`, '--browser-url=http://127.0.0.1:9222'] }) }],
    ['chrome-qa', { chrome: () => chromeEntry({ args: [CHROME_JS, '--browser-url=http://127.0.0.1:9333'] }) }],
  ];
  for (const [name, over] of cases) assert.deepEqual(differing(entryWorld(over)), [DIFFERS(name)], JSON.stringify(Object.values(over).map(String)));
  // Off Windows a path is compared as written.
  const linux = entryWorld({ platform: 'linux', engram: (w) => stdio(path.join(w.home, '.local', 'bin', 'ENGRAM'), ['mcp', '--tools=agent']) });
  assert.ok(differing(linux).includes(DIFFERS('engram')), planOf(linux).lines.join('\n'));
});

test('plan says nothing about the entry deps.json would write', () => {
  assert.deepEqual(differing(entryWorld()), []);
  // Windows names one file in any case and with either separator; an entry may also omit type and env.
  const spelled = entryWorld({ engram: (w) => ({ command: BIN(w, 'engram.exe').replace(/\\/g, '/').toUpperCase(), args: ['mcp', '--tools=agent'] }), chrome: () => chromeEntry({ args: [CHROME_JS.replace(/\//g, '\\'), '--browser-url=http://127.0.0.1:9222'] }) });
  assert.deepEqual(differing(spelled), []);
  // A binary that is about to be installed is compared with where it will land.
  assert.deepEqual(differing(entryWorld({ results: { 'engram version': { status: 127 } } })), []);
  // Without the npm global root the wanted path is unknown: nothing is claimed and the tool stays present.
  const noRoot = entryWorld({ results: { 'npm root -g': { status: 1 } } });
  assert.deepEqual(differing(noRoot), []);
  assert.ok(planOf(noRoot).lines.includes('present chrome-qa mcp'));
});

test('installer prints the differing entry line with and without --yes', () => {
  const w = entryWorld({ engram: () => stdio('other-program', ['--made-up-flag'], { MADE_UP: 'made-up-value' }) });
  const before = read(`${w.home}/.claude.json`);
  const file = fakeFile(w);
  for (const flag of ['--plan', '--yes']) {
    const r = withFake(file, () => install([flag, '--target', target(w)]));
    assert.equal(r.code, 0, r.text);
    assert.equal(r.out.filter((l) => l === DIFFERS('engram')).length, 1, r.text);
    assert.ok(!PRIVATE.test(r.text), r.text);
  }
  assert.equal(read(`${w.home}/.claude.json`), before);
  assert.ok(!callsOf(file).some((c) => c.startsWith('claude mcp ')));
});

// ---- a cleanup that fails ----
// claude-code is upgraded before engram, so the run has something to record.
function upgradedThenEngram() {
  const w = releaseWorld();
  Object.assign(w.fake.results, { 'claude --version': [ok('2.0.0 (Claude Code)\n'), ok('2.1.348 (Claude Code)\n')], 'npm install -g @anthropic-ai/claude-code@2.1.348': ok() });
  return w;
}
const outsideDir = () => {
  const d = tmp();
  write(`${d}/engram/sentinel.txt`, 'same');
  return d;
};

test('release cleanup failure keeps the failed line and the run record', () => {
  const w = upgradedThenEngram();
  const outside = outsideDir();
  const link = `${w.home}/.kaizen-deps`;
  fs.symlinkSync(outside, link, 'junction');
  try {
    const a = applyOf(w);
    assert.ok(a.lines.some((l) => /^failed engram: .* is outside the home, refused$/.test(l)), a.lines.join('\n'));
    assert.ok(a.lines.some((l) => /^cleanup failed engram: .* is outside the home, refused$/.test(l)), a.lines.join('\n'));
    assert.equal(a.requiredFailed, true);
    assert.deepEqual(JSON.parse(read(ctxOf(w).recordFile)).tools.map((t) => t.name), ['claude-code']);
    assert.deepEqual(listing(outside), ['engram', path.join('engram', 'sentinel.txt')]);
  } finally {
    unlink(link);
  }
});

test('release cleanup failure after the binary landed is only reported', () => {
  const w = releaseWorld();
  const outside = outsideDir();
  const link = `${w.home}/.kaizen-deps`;
  try {
    // The work folder becomes a link out of the home between the copy and the cleanup.
    const a = applyOf(w, undefined, { copyFile: (from, to) => { fs.copyFileSync(from, to); fs.renameSync(link, `${link}-moved`); fs.symlinkSync(outside, link, 'junction'); } });
    assert.deepEqual(a.failed, [], a.lines.join('\n'));
    assert.ok(a.lines.some((l) => /^cleanup failed engram: .* is outside the home, refused$/.test(l)), a.lines.join('\n'));
    assert.equal(JSON.parse(read(ctxOf(w).recordFile)).tools[0].binary.sha256, sha('BINARY'));
    assert.equal(read(`${outside}/engram/sentinel.txt`), 'same');
  } finally {
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlink(link);
  }
});

test('installer cleanup failure keeps the exit code of the failed tool', () => {
  const w = upgradedThenEngram();
  const link = `${w.home}/.kaizen-deps`;
  fs.symlinkSync(outsideDir(), link, 'junction');
  try {
    const r = withFake(fakeFile(w), () => install(['--yes', '--target', target(w)]));
    assert.equal(r.code, 5, `${r.text}\n${r.err}`);
    assert.match(r.text, /^failed engram: /m);
    assert.match(r.text, /^cleanup failed engram: /m);
    assert.ok(fs.existsSync(`${target(w)}/kaizen/backups/20260101-000000/external-tools.json`), 'the run record is saved');
  } finally {
    unlink(link);
  }
});

// ---- a hard link at the release destination ----
test('release destination hard link is refused and the other name keeps its content', () => {
  const w = releaseWorld({ have: '3.0.0' });
  const other = `${tmp()}/not-ours.exe`;
  write(other, 'OWNER');
  fs.mkdirSync(path.dirname(placed(w)), { recursive: true });
  fs.linkSync(other, placed(w));
  const a = applyOf(w);
  assert.ok(a.lines.includes(`failed engram: ${placed(w).replace(/\\/g, '/')} is a hard link, refused`), a.lines.join('\n'));
  assert.equal(read(other), 'OWNER');
  assert.equal(read(placed(w)), 'OWNER');
  assert.ok(!fs.existsSync(path.dirname(backupOf(w))), 'no backup is taken of a hard link');
});

// ---- what the installed scripts import ----
// The installer copies skills, agents, hooks and tools, so a script that imports from another folder of the repository starts
// there and not in an install.
// Copied, but they need the repository. week.mjs comes with the rest of tools/; the four daily scripts too, and they run from the
// checkout only, by design (the hook, the installer, the README and the guarded loads start them there), so what they load from
// checks/ is there. No installed script may import them, except the guarded loads below.
const REPO_ONLY = new Set(['kaizen/tools/metrics/week.mjs', 'kaizen/tools/daily/daily.mjs', 'kaizen/tools/daily/health-jobs.mjs', 'kaizen/tools/daily/report-results.mjs', 'kaizen/tools/daily/rule-review.mjs']);
// The `import()` loads let through, by caller and by target. Each caller loads them only when it can run them, or says that it
// cannot: metrics.mjs and surprise-audit.mjs check for checks/ first, and the installer reports the daily result it could not write.
const GUARDED = new Map([
  ['kaizen/tools/metrics/metrics.mjs', ['kaizen/tools/daily/report-results.mjs']],
  ['kaizen/tools/surprise-audit/surprise-audit.mjs', ['kaizen/tools/daily/report-results.mjs']],
  ['kaizen/tools/install/install.mjs', ['kaizen/tools/daily/health-jobs.mjs', 'kaizen/checks/schedule.mjs']],
]);
// The relative specifiers of a module: group 1 and 2 are static imports and re-exports, group 3 is `import()`.
const IMPORTS = /^[ \t]*(?:import|export)\b[^'"`;()=]*?\bfrom\s*['"](\.[^'"]+)['"]|^[ \t]*import\s*['"](\.[^'"]+)['"]|\bimport\s*\(\s*['"`](\.[^'"`]+)['"`]/gm;

function installedProfile() {
  const t = `${tmp()}/profile`;
  const r = install(['--yes', '--no-tools', '--target', t]);
  assert.equal(r.code, 0, r.text);
  return t;
}
const installedScripts = (t) => fs.readdirSync(t, { recursive: true }).map((f) => f.replace(/\\/g, '/')).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));

// Every installed script a hook, a skill or a printed command can start, then everything those load.
function walkImports(t) {
  const queue = installedScripts(t).filter((f) => !REPO_ONLY.has(f));
  const seen = new Set(queue);
  const missing = [];
  for (const from of queue) {
    for (const [, named, bare, dynamic] of read(`${t}/${from}`).matchAll(IMPORTS)) {
      const to = path.posix.join(path.posix.dirname(from), named ?? bare ?? dynamic);
      if (dynamic && GUARDED.get(from)?.includes(to)) continue;
      if (REPO_ONLY.has(to)) missing.push(`${from} imports ${to}, which runs from the checkout only`);
      else if (!fs.existsSync(`${t}/${to}`)) missing.push(`${from} imports ${to}`);
      else if (!seen.has(to)) { seen.add(to); queue.push(to); }
    }
  }
  return { seen, missing };
}

test('installed scripts import only files the installer copies', () => {
  const { seen, missing } = walkImports(installedProfile());
  assert.ok(seen.has('kaizen/tools/metrics/metrics.mjs') && seen.has('kaizen/hooks/lib/board-rows.mjs'), 'the walk saw the installed scripts');
  assert.deepEqual(missing, []);
});

// The walk above reads literal specifiers at the start of a line; a load it cannot read would pass unseen.
const UNREAD = /\bcreateRequire\b|\brequire\(|\bimport\s*\((?!\s*['"`])|;[ \t]*import\b[^;]*['"]\./;
// The computed loads let through, one occurrence in the file that has it; any other, there too, is named. The start hook reads
// checks/schedule.mjs of the checkout KAIZEN_ROOT names, and the runner of the function cases reads the case files of a folder,
// from the checkout only: neither path can be a literal.
const CHECKOUT_LOADS = {
  'kaizen/hooks/daily-start/daily-start.mjs': 'await import(pathToFileURL(file).href)',
  'kaizen/tools/function-tests/function-tests.mjs': 'await import(pathToFileURL(path.join(casesDir, file)).href)',
};
const unreadLoads = (t) => installedScripts(t).filter((f) => UNREAD.test(read(`${t}/${f}`).replace(CHECKOUT_LOADS[f] ?? '', ''))).sort();

test('installed scripts load files only in a form the import walk reads', () => {
  const t = installedProfile();
  assert.ok(installedScripts(t).length > 50, 'the installed scripts were read');
  assert.deepEqual(unreadLoads(t), []);
});

// Runs check with the line added to one installed script, then puts the script back.
function planted(t, file, line, check) {
  const before = read(`${t}/${file}`);
  write(`${t}/${file}`, `${before}\n${line}\n`);
  try { check(); } finally { write(`${t}/${file}`, before); }
}
const [START_HOOK, CASE_RUNNER] = Object.keys(CHECKOUT_LOADS);

test('installed scripts: the only computed loads let through are the one of the start hook and the one of the case runner', () => {
  const t = installedProfile();
  const cases = [
    [START_HOOK, 'await import(somewhere);'],
    [START_HOOK, 'await import(pathToFileURL(file).href);'],
    [START_HOOK, 'createRequire(import.meta.url);'],
    [CASE_RUNNER, 'await import(somewhere);'],
    [CASE_RUNNER, CHECKOUT_LOADS[CASE_RUNNER]],
    [CASE_RUNNER, CHECKOUT_LOADS[START_HOOK]],
    ['kaizen/tools/daily/backup-job.mjs', 'await import(pathToFileURL(file).href);'],
    ['kaizen/hooks/lib/board-rows.mjs', 'await import(somewhere);'],
  ];
  for (const [file, line] of cases) planted(t, file, line, () => assert.deepEqual(unreadLoads(t), [file], `${file}: ${line}`));
});

test('installed scripts: a guarded load is let through only as an import() by its own caller', () => {
  const t = installedProfile();
  const installer = 'kaizen/tools/install/install.mjs';
  const other = 'kaizen/tools/daily/backup-job.mjs';
  const only = ', which runs from the checkout only';
  const cases = [
    [installer, "import '../daily/health-jobs.mjs';", 'kaizen/tools/daily/health-jobs.mjs' + only],
    [installer, "await import('../daily/daily.mjs');", 'kaizen/tools/daily/daily.mjs' + only],
    [installer, "await import('../metrics/week.mjs');", 'kaizen/tools/metrics/week.mjs' + only],
    [installer, "import '../../checks/schedule.mjs';", 'kaizen/checks/schedule.mjs'],
    [installer, "await import('../../checks/doctor.mjs');", 'kaizen/checks/doctor.mjs'],
    [other, "await import('./health-jobs.mjs');", 'kaizen/tools/daily/health-jobs.mjs' + only],
    [other, "await import('../../checks/schedule.mjs');", 'kaizen/checks/schedule.mjs'],
    ['kaizen/tools/metrics/metrics.mjs', "await import('../daily/health-jobs.mjs');", 'kaizen/tools/daily/health-jobs.mjs' + only],
  ];
  for (const [from, line, named] of cases) planted(t, from, line, () => assert.deepEqual(walkImports(t).missing, [`${from} imports ${named}`], `${from}: ${line}`));
});

test('installed scripts: an import of a script that runs from the checkout only is named', () => {
  const t = installedProfile();
  const from = 'kaizen/tools/daily/backup-job.mjs';
  for (const to of ['daily.mjs', 'health-jobs.mjs']) {
    for (const line of [`import './${to}';`, `await import('./${to}');`]) {
      planted(t, from, line, () => assert.deepEqual(walkImports(t).missing, [`${from} imports kaizen/tools/daily/${to}, which runs from the checkout only`], line));
    }
  }
});
