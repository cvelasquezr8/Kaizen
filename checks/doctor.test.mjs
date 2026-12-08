// Runs checks/doctor.mjs against scratch profiles (healthy and broken). The real profile is never read or written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const DOCTOR = `${REPO}/checks/doctor.mjs`;
const S = '<!-- kaizen-core:start -->';
const E = '<!-- kaizen-core:end -->';
const EXE = process.platform === 'win32' ? '.cmd' : '';

const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-doctor-')).replace(/\\/g, '/');
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const w = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const coreText = (kaizen) => fs.readFileSync(`${kaizen}/CORE.md`, 'utf8').replace(/\r\n/g, '\n').replace(/^KAIZEN_ROOT=[^\n]*/m, () => `KAIZEN_ROOT=${kaizen}`).replace(/\n?$/, '\n');
const coreFile = (kaizen, nl = '\r\n', mutate = (t) => t) => `${S}\n${mutate(coreText(kaizen))}${E}\n`.replace(/\n/g, nl);

// A Kaizen clone that holds only what the doctor reads, so a test can break one part of it.
function kaizenCopy() {
  const k = tmp();
  for (const p of ['CORE.md', 'skills', 'agents', 'hooks/settings.snippet.json', 'tools']) {
    fs.cpSync(`${REPO}/${p}`, `${k}/${p}`, { recursive: true });
  }
  return k;
}

// A healthy user-scope profile built from the given Kaizen clone: core block, skills, agents and the three hooks.
function profile(kaizen = REPO) {
  const home = tmp();
  const claude = `${home}/.claude`;
  w(`${claude}/CLAUDE.md`, `# My own notes\r\n\r\n${coreFile(kaizen)}`);
  fs.cpSync(`${kaizen}/skills`, `${claude}/skills`, { recursive: true });
  fs.cpSync(`${kaizen}/agents`, `${claude}/agents`, { recursive: true });
  const snippet = fs.readFileSync(`${kaizen}/hooks/settings.snippet.json`, 'utf8').split('<KAIZEN_HOME>').join(`${claude}/kaizen`);
  w(`${claude}/settings.json`, JSON.stringify(JSON.parse(snippet), null, 2));
  return { home, claude, kaizen, bin: tmp() };
}

function run(p, extra = [], { pathDir = p.bin } = {}) {
  const env = { ...process.env };
  delete env.PATH; delete env.Path;
  env.PATH = pathDir;
  const args = [DOCTOR, '--home', p.home, ...(p.kaizen === REPO ? [] : ['--kaizen', p.kaizen]), ...extra];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', env });
  return { out: r.stdout, err: r.stderr, code: r.status, lines: r.stdout.split(/\r?\n/).filter(Boolean) };
}
const line = (r, item) => r.lines.find((l) => new RegExp(`^(OK|BROKEN|UNKNOWN|MISSING) ${item}:`).test(l));

// Hash of every file under a folder, to prove a run wrote nothing.
function snapshot(dir) {
  const h = crypto.createHash('sha1');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).forEach((e) => {
    const f = `${d}/${e.name}`;
    if (e.isDirectory()) { h.update(`D${f}`); walk(f); } else h.update(`F${f}`).update(fs.readFileSync(f));
  });
  walk(dir);
  return h.digest('hex');
}

const healthyHooks = (p) => JSON.parse(fs.readFileSync(`${p.claude}/settings.json`, 'utf8'));
const saveSettings = (p, s) => w(`${p.claude}/settings.json`, JSON.stringify(s, null, 2));

test('a healthy profile exits 0 with an OK line per item', () => {
  const p = profile();
  const r = run(p);
  assert.equal(r.code, 0, r.out + r.err);
  for (const item of ['core', 'skills', 'agents', 'hooks', 'tools']) assert.match(line(r, item) ?? '', /^OK /, `${item}: ${r.out}`);
  assert.ok(!r.lines.some((l) => l.startsWith('BROKEN') || l.startsWith('UNKNOWN')), r.out);
});

test('a healthy profile with every adapter present reports no MISSING', () => {
  const p = profile();
  w(`${p.home}/.claude.json`, JSON.stringify({ mcpServers: { engram: {}, context7: {}, 'chrome-qa': {} } }));
  w(`${p.claude}/skill-router/router.mjs`, '// router\n');
  const s = healthyHooks(p);
  s.enabledPlugins = { 'ponytail@ponytail': true };
  saveSettings(p, s);
  w(`${p.bin}/codex${EXE}`, 'x');
  w(`${p.bin}/rtk${EXE}`, 'x');
  const r = run(p);
  assert.equal(r.code, 0, r.out + r.err);
  for (const item of ['engram', 'codex', 'rtk', 'skill-router', 'context7', 'chrome-qa', 'ponytail']) assert.match(line(r, item) ?? '', /^OK /, `${item}: ${r.out}`);
  assert.ok(!r.lines.some((l) => l.startsWith('MISSING')), r.out);
});

test('missing adapters print MISSING with the fallback that applies and still exit 0', () => {
  const p = profile();
  const r = run(p);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(line(r, 'engram') ?? '', /^MISSING engram: .*tools\/memory-fallback/);
  assert.match(line(r, 'codex') ?? '', /^MISSING codex: .*validator/);
  assert.match(line(r, 'rtk') ?? '', /^MISSING rtk: .*none needed/);
  assert.match(line(r, 'skill-router') ?? '', /^MISSING skill-router: .*catalog/);
  assert.match(line(r, 'context7') ?? '', /^MISSING context7: .*optional/);
  assert.match(line(r, 'chrome-qa') ?? '', /^MISSING chrome-qa: .*optional/);
  assert.match(line(r, 'ponytail') ?? '', /^MISSING ponytail: .*smallest-change/);
});

test('ponytail counts only when the plugin is enabled', () => {
  const p = profile();
  const s = healthyHooks(p);
  s.enabledPlugins = { 'ponytail@ponytail': false };
  saveSettings(p, s);
  assert.match(line(run(p), 'ponytail') ?? '', /^MISSING ponytail:/);
});

test('a stale core block is BROKEN and exits 1', () => {
  const p = profile();
  w(`${p.claude}/CLAUDE.md`, coreFile(REPO, '\r\n', (t) => t.replace(/\n/, '\nA stale extra line\n')));
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'core') ?? '', /^BROKEN core:/);
  assert.match(line(r, 'skills') ?? '', /^OK /);
});

test('the core block is current whatever the line endings and the text around it', () => {
  const p = profile();
  w(`${p.claude}/CLAUDE.md`, `before\n\n${coreFile(REPO, '\n')}\nafter\n`);
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'core') ?? '', /^OK /);
});

test('a core block that names another Kaizen clone is BROKEN', () => {
  const p = profile();
  const other = kaizenCopy();
  w(`${p.claude}/CLAUDE.md`, coreFile(other));
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'core') ?? '', /^BROKEN core: .*KAIZEN_ROOT/);
});

test('a missing CLAUDE.md, no block, two blocks or a lone marker are BROKEN', () => {
  const p = profile();
  fs.rmSync(`${p.claude}/CLAUDE.md`);
  assert.match(line(run(p), 'core') ?? '', /^BROKEN core:/);
  for (const text of ['just notes\n', `${coreFile(REPO)}${coreFile(REPO)}`, `${S}\nno end\n`, `${E}\n${S}\n`]) {
    w(`${p.claude}/CLAUDE.md`, text);
    const r = run(p);
    assert.equal(r.code, 1, text);
    assert.match(line(r, 'core') ?? '', /^BROKEN core:/, text);
  }
});

test('a marker inside a longer line is plain text, not a block', () => {
  const p = profile();
  w(`${p.claude}/CLAUDE.md`, `see ${S} here and ${E} there\n`);
  assert.match(line(run(p), 'core') ?? '', /^BROKEN core:/);
});

test('a differing skill file is BROKEN and names the skill and file', () => {
  const p = profile();
  const skill = fs.readdirSync(`${REPO}/skills`)[0];
  fs.appendFileSync(`${p.claude}/skills/${skill}/SKILL.md`, 'drift\n');
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'skills') ?? '', new RegExp(`^BROKEN skills: .*${skill}.*SKILL\\.md`));
});

test('a missing skill folder and an extra file in a skill are BROKEN', () => {
  const p = profile();
  const [a, b] = fs.readdirSync(`${REPO}/skills`);
  fs.rmSync(`${p.claude}/skills/${a}`, { recursive: true });
  w(`${p.claude}/skills/${b}/extra-file.md`, 'x');
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  const l = line(r, 'skills') ?? '';
  assert.match(l, /^BROKEN skills:/);
  assert.ok(l.includes(a) && l.includes(b), l);
});

test('a skill of the user that Kaizen does not ship is ignored', () => {
  const p = profile();
  w(`${p.claude}/skills/my-own-skill/SKILL.md`, 'mine');
  assert.equal(run(p).code, 0);
});

test('a missing agent and a changed agent are BROKEN and named', () => {
  const p = profile();
  const [a, b] = fs.readdirSync(`${REPO}/agents`).filter((f) => f.endsWith('.md'));
  fs.rmSync(`${p.claude}/agents/${a}`);
  fs.appendFileSync(`${p.claude}/agents/${b}`, 'drift\n');
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  const l = line(r, 'agents') ?? '';
  assert.match(l, /^BROKEN agents:/);
  assert.ok(l.includes(a) && l.includes(b), l);
});

test('a missing hook is BROKEN and names the script', () => {
  const p = profile();
  const s = healthyHooks(p);
  delete s.hooks.Stop;
  saveSettings(p, s);
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'hooks') ?? '', /^BROKEN hooks: .*task-close-check\.mjs/);
});

test('hooks match by script file name, whatever the path', () => {
  const p = profile();
  const s = healthyHooks(p);
  s.hooks.PreToolUse[0].hooks[0].command = 'node "/somewhere/else/memcheck-hook/memcheck-hook.mjs"';
  s.theme = 'dark';
  saveSettings(p, s);
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'hooks') ?? '', /^OK /);
});

test('a missing settings.json is BROKEN for hooks', () => {
  const p = profile();
  fs.rmSync(`${p.claude}/settings.json`);
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'hooks') ?? '', /^BROKEN hooks:/);
});

test('an invalid settings.json is UNKNOWN and exits 3 when nothing else is broken', () => {
  const p = profile();
  w(`${p.claude}/settings.json`, '{ not json');
  const r = run(p);
  assert.equal(r.code, 3, r.out);
  assert.match(line(r, 'hooks') ?? '', /^UNKNOWN hooks:/);
  assert.match(line(r, 'ponytail') ?? '', /^UNKNOWN ponytail:/);
  assert.match(line(r, 'core') ?? '', /^OK /);
});

test('an unreadable settings.json is UNKNOWN too', () => {
  const p = profile();
  fs.rmSync(`${p.claude}/settings.json`);
  fs.mkdirSync(`${p.claude}/settings.json`);
  const r = run(p);
  assert.equal(r.code, 3, r.out);
  assert.match(line(r, 'hooks') ?? '', /^UNKNOWN hooks:/);
});

test('an invalid .claude.json makes the MCP adapters UNKNOWN and exits 3', () => {
  const p = profile();
  w(`${p.home}/.claude.json`, 'nope');
  const r = run(p);
  assert.equal(r.code, 3, r.out);
  for (const item of ['engram', 'context7', 'chrome-qa']) assert.match(line(r, item) ?? '', /^UNKNOWN /, item);
});

test('BROKEN wins over UNKNOWN in the exit code', () => {
  const p = profile();
  w(`${p.claude}/settings.json`, '{ not json');
  fs.rmSync(`${p.claude}/agents`, { recursive: true });
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'agents') ?? '', /^BROKEN /);
  assert.match(line(r, 'hooks') ?? '', /^UNKNOWN /);
});

test('a missing tool in the Kaizen clone is BROKEN and named', () => {
  const k = kaizenCopy();
  const p = profile(k);
  assert.equal(run(p).code, 0);
  fs.rmSync(`${k}/tools/memory-fallback`, { recursive: true });
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'tools') ?? '', /^BROKEN tools: .*memory-fallback/);
});

test('a Kaizen clone without CORE.md cannot be checked: core is UNKNOWN', () => {
  const k = kaizenCopy();
  const p = profile(k);
  fs.rmSync(`${k}/CORE.md`);
  const r = run(p);
  assert.equal(r.code, 3, r.out);
  assert.match(line(r, 'core') ?? '', /^UNKNOWN core:/);
});

test('the doctor writes nothing, healthy or broken', () => {
  const p = profile();
  w(`${p.home}/.claude.json`, JSON.stringify({ mcpServers: { engram: {} } }));
  const healthy = snapshot(p.home);
  run(p);
  assert.equal(snapshot(p.home), healthy);
  fs.appendFileSync(`${p.claude}/agents/${fs.readdirSync(`${REPO}/agents`)[0]}`, 'drift\n');
  const broken = snapshot(p.home);
  assert.equal(run(p).code, 1);
  assert.equal(snapshot(p.home), broken);
});

test('an unknown argument or a missing value exits 2', () => {
  const p = profile();
  assert.equal(run(p, ['--bogus']).code, 2);
  const r = spawnSync(process.execPath, [DOCTOR, '--home'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});
