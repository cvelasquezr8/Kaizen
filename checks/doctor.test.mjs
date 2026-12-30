// Runs checks/doctor.mjs against scratch profiles (healthy and broken). The real profile is never read or written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { enumerate } from './liveness.mjs';
import { stateDir, writeResult } from './schedule.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const DOCTOR = `${REPO}/checks/doctor.mjs`;
const S = '<!-- kaizen-core:start -->';
const E = '<!-- kaizen-core:end -->';
const EXE = process.platform === 'win32' ? '.cmd' : '';
// Mods in skills/ (a .claude-plugin folder, no SKILL.md) are installed beside the skills and skipped by the skill-dirs check.
const MODS = fs.readdirSync(`${REPO}/skills`).filter((n) => fs.existsSync(`${REPO}/skills/${n}/.claude-plugin`)).length;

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
// The liveness check runs from the clone and lists its components from the committed tree, so the copy carries the check
// files and one fixture commit (made once: git init is slow on Windows).
let committed;
function kaizenCopy() {
  if (!committed) {
    committed = tmp();
    for (const p of ['CORE.md', 'skills', 'agents', 'hooks', 'tools']) fs.cpSync(`${REPO}/${p}`, `${committed}/${p}`, { recursive: true });
    for (const f of ['liveness.mjs', 'liveness-scan.mjs', 'liveness-triggers.json', 'schedule.mjs', 'schedule.json']) fs.cpSync(`${REPO}/checks/${f}`, `${committed}/checks/${f}`);
    const git = (...a) => spawnSync('git', ['-C', committed, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });
    git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'fixture');
  }
  const k = tmp();
  fs.cpSync(committed, k, { recursive: true });
  return k;
}

// A healthy user-scope profile built from the given Kaizen clone: core block, skills, agents, the snippet hooks and the
// hook scripts installed under the Kaizen folder.
function profile(kaizen = REPO) {
  const home = tmp();
  const claude = `${home}/.claude`;
  w(`${claude}/CLAUDE.md`, `# My own notes\r\n\r\n${coreFile(kaizen)}`);
  fs.cpSync(`${kaizen}/skills`, `${claude}/skills`, { recursive: true });
  fs.cpSync(`${kaizen}/agents`, `${claude}/agents`, { recursive: true });
  const snippet = fs.readFileSync(`${kaizen}/hooks/settings.snippet.json`, 'utf8').split('<KAIZEN_HOME>').join(`${claude}/kaizen`);
  w(`${claude}/settings.json`, JSON.stringify(JSON.parse(snippet), null, 2));
  fs.cpSync(`${kaizen}/hooks`, `${claude}/kaizen/hooks`, { recursive: true });
  fs.cpSync(`${kaizen}/tools`, `${claude}/kaizen/tools`, { recursive: true });
  const p = { home, claude, kaizen, bin: tmp() };
  // The required external tools: claude on PATH (git comes from the real PATH in run()) and the engram MCP entry.
  w(`${p.bin}/claude${EXE}`, 'x');
  w(`${home}/.claude.json`, JSON.stringify({ mcpServers: { engram: GOOD_MCP } }));
  exceptAll(p);
  logInstructions(p, [{ session: SESSION, file: `${claude}/CLAUDE.md`, memoryType: 'User', loadReason: 'session_start' }]);
  writeSessions(p, 1, 1000);
  writeSchedule(p);
  return p;
}

// A fresh result for every built function of the clone's table, so that a healthy profile has nothing late.
const writeSchedule = (p) => {
  for (const [id, e] of Object.entries(JSON.parse(fs.readFileSync(`${p.kaizen}/checks/schedule.json`, 'utf8')))) {
    if (e.state === 'built') writeResult(p.home, { schema: 1, id, at: new Date().toISOString(), status: 'ok', summary: 'done', named: [], artifact: null });
  }
};

// Recent main transcripts, one per session, each with a first model call of the given input tokens.
const writeSessions = (p, count, tokens) => {
  for (let i = 0; i < count; i++) {
    w(`${p.claude}/projects/work/session-${i}.jsonl`, `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), entrypoint: 'cli', isSidechain: false, message: { role: 'assistant', content: [], usage: { input_tokens: tokens } } })}\n`);
  }
};

// A scratch home has no run evidence, so every component would be dormant. The fixture profile excepts them all (a quoted
// owner sentence and a far expiry); the liveness tests replace or drop this file.
const EXCEPTIONS = (p) => `${p.claude}/kaizen/liveness-exceptions.json`;
const exceptAll = (p, over = {}) => w(EXCEPTIONS(p), JSON.stringify(enumerate(p.kaizen, JSON.parse(fs.readFileSync(`${p.claude}/settings.json`, 'utf8')))
  .map((component) => ({ component, owner: 'fixture: "a scratch home is not a live machine"', expires: '2999-12-31', ...over }))));

// The instruction-load log the instructions-log hook writes: one JSON line per record (a string is written as it is).
const SESSION = 'a1b2c3d4-0000-4000-8000-000000000001';
const logInstructions = (p, records) => w(`${p.claude}/kaizen/logs/instructions.jsonl`, records.map((r) => `${typeof r === 'string' ? r : JSON.stringify({ time: '2026-12-11T00:00:00.000Z', ...r })}\n`).join(''));

// The folder of the git on the real PATH: the tripwire smoke needs git, and the scratch PATH has nothing else on it.
const gitDir = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)
  .find((d) => d && ['git', 'git.exe'].some((n) => fs.existsSync(path.join(d, n))));

// The Claude Code version is injected (version: null reads `claude --version` from PATH instead). git is on PATH unless
// withGit is false.
function run(p, extra = [], { pathDir = p.bin, version = '2.1.337', env: more = {}, withGit = true } = {}) {
  const env = { ...process.env };
  delete env.PATH; delete env.Path; delete env.KAIZEN_CLAUDE_VERSION; delete env.KAIZEN_GUARD_HOME; delete env.KAIZEN_ITEMS_ROOT;
  env.PATH = withGit && gitDir ? [pathDir, gitDir].join(path.delimiter) : pathDir;
  if (version !== null) env.KAIZEN_CLAUDE_VERSION = version;
  Object.assign(env, more);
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

// A valid MCP server entry: a command that exists as an absolute path.
const GOOD_MCP = { command: process.execPath, args: [] };
// A healthy profile has the required engram entry; a test that needs it absent passes `engram: undefined` (JSON drops it).
const saveMcp = (p, servers) => w(`${p.home}/.claude.json`, JSON.stringify({ mcpServers: { engram: GOOD_MCP, ...servers } }));
const utf16 = (text, be = false) => {
  const le = Buffer.from(text, 'utf16le');
  return be ? Buffer.concat([Buffer.from([0xFE, 0xFF]), Buffer.from(le).swap16()]) : Buffer.concat([Buffer.from([0xFF, 0xFE]), le]);
};
const skillText = (name, nl = '\n') => `---${nl}name: ${name}${nl}description: A test skill.${nl}---${nl}Body${nl}`;
const healthyHooks = (p) => JSON.parse(fs.readFileSync(`${p.claude}/settings.json`, 'utf8'));
const saveSettings = (p, s) => w(`${p.claude}/settings.json`, JSON.stringify(s, null, 2));

test('a healthy profile exits 0 with an OK line per item', () => {
  const p = profile();
  const r = run(p);
  assert.equal(r.code, 0, r.out + r.err);
  for (const item of ['core', 'skills', 'agents', 'hooks', 'tools', 'skill-dirs']) assert.match(line(r, item) ?? '', /^OK /, `${item}: ${r.out}`);
  assert.ok(!r.lines.some((l) => l.startsWith('BROKEN') || l.startsWith('UNKNOWN')), r.out);
});

test('a healthy profile with every adapter present reports no MISSING', () => {
  const p = profile();
  saveMcp(p, { engram: GOOD_MCP, context7: { url: 'https://example.invalid/mcp' }, 'chrome-qa': GOOD_MCP });
  fs.mkdirSync(`${p.home}/.pi`);
  w(`${p.claude}/skill-router/router.mjs`, '// router\n');
  const s = healthyHooks(p);
  s.enabledPlugins = { 'ponytail@ponytail': true };
  saveSettings(p, s);
  w(`${p.bin}/codex${EXE}`, 'x');
  w(`${p.bin}/rtk${EXE}`, 'x');
  w(`${p.bin}/gh${EXE}`, 'x');
  w(`${p.bin}/ccstatusline${EXE}`, 'x');
  const r = run(p);
  assert.equal(r.code, 0, r.out + r.err);
  for (const item of ['engram', 'codex', 'rtk', 'gh', 'ccstatusline', 'context7', 'chrome-qa', 'ponytail', 'pi']) assert.match(line(r, item) ?? '', /^OK /, `${item}: ${r.out}`);
  // The skill router is retired: a file left from it gets no line.
  assert.equal(line(r, 'skill-router'), undefined, r.out);
  assert.match(line(r, 'ponytail') ?? '', /^OK ponytail: plugin enabled$/);
  assert.ok(!r.lines.some((l) => l.startsWith('MISSING')), r.out);
});

test('missing adapters print MISSING with the fallback that applies and still exit 0', () => {
  const p = profile();
  const r = run(p);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(line(r, 'engram') ?? '', /^OK engram:/);
  assert.match(line(r, 'codex') ?? '', /^MISSING codex: .*critic/);
  assert.match(line(r, 'rtk') ?? '', /^MISSING rtk: .*none needed/);
  assert.match(line(r, 'gh') ?? '', /^MISSING gh: .*none needed/);
  assert.match(line(r, 'ccstatusline') ?? '', /^MISSING ccstatusline: .*optional/);
  assert.equal(line(r, 'skill-router'), undefined, r.out);
  assert.match(line(r, 'context7') ?? '', /^MISSING context7: .*optional/);
  assert.match(line(r, 'chrome-qa') ?? '', /^MISSING chrome-qa: .*optional/);
  assert.match(line(r, 'ponytail') ?? '', /^MISSING ponytail: .*smallest-change/);
  assert.match(line(r, 'pi') ?? '', /^MISSING pi: .*optional/);
});

test('ponytail counts the plugin only when it is enabled', () => {
  const p = profile();
  const s = healthyHooks(p);
  s.enabledPlugins = { 'ponytail@ponytail': false };
  saveSettings(p, s);
  assert.match(line(run(p), 'ponytail') ?? '', /^MISSING ponytail:/);
  s.enabledPlugins = { 'ponytail@ponytail': true };
  saveSettings(p, s);
  assert.match(line(run(p), 'ponytail') ?? '', /^OK ponytail: plugin enabled$/);
});

test('skills: a missing skill is BROKEN whatever settings.json holds', () => {
  const p = profile();
  assert.match(line(run(p), 'skills') ?? '', /^OK skills: \d+ skills match Kaizen$/);
  const good = healthyHooks(p);
  const other = fs.readdirSync(`${REPO}/skills`).find((n) => fs.existsSync(`${REPO}/skills/${n}/SKILL.md`));
  fs.rmSync(`${p.claude}/skills/${other}`, { recursive: true });
  w(`${p.claude}/settings.json`, '{ not json');
  const r = run(p);
  assert.match(line(r, 'skills') ?? '', new RegExp(`^BROKEN skills: .*${other} \\(missing\\)`));
  assert.equal(r.code, 1, r.out);
  saveSettings(p, good);
  assert.match(line(run(p), 'skills') ?? '', new RegExp(`^BROKEN skills: .*${other} \\(missing\\)`));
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
  w(`${p.claude}/skills/my-own-skill/SKILL.md`, skillText('my-own-skill'));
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

test('hooks accept extra arguments and unrelated settings', () => {
  const p = profile();
  const s = healthyHooks(p);
  s.hooks.PreToolUse[0].hooks[0].command += ' --need 4';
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
  saveMcp(p, { engram: GOOD_MCP });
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

test('an unparsable JSON file never leaks the parser message or the file text', () => {
  const token = 'SECRET' + 'TOKENVALUE123';
  const p = profile();
  w(`${p.claude}/settings.json`, `{ "theme": ${token} }`);
  w(`${p.home}/.claude.json`, `{ "mcpServers": ${token} }`);
  const r = run(p);
  assert.equal(r.code, 3, r.out);
  assert.ok(!r.out.includes('SECRET') && !r.out.includes('TOKEN') && !r.out.includes('Unexpected') && !r.out.includes('is not valid'), r.out);
  assert.match(line(r, 'hooks') ?? '', /^UNKNOWN hooks: .*invalid JSON/);
  assert.match(line(r, 'engram') ?? '', /^UNKNOWN engram: .*invalid JSON/);
});

test('an invalid JSON file is reported as "invalid JSON at position N" only', () => {
  const p = profile();
  w(`${p.claude}/settings.json`, '{ not json');
  const r = run(p);
  assert.match(line(r, 'hooks') ?? '', /^UNKNOWN hooks: cannot read settings\.json: invalid JSON at position 2$/);
});

test('hooks that only echo are BROKEN and name every script', () => {
  const p = profile();
  const s = healthyHooks(p);
  for (const groups of Object.values(s.hooks)) for (const g of groups) for (const h of g.hooks) h.command = 'echo done';
  saveSettings(p, s);
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  const l = line(r, 'hooks') ?? '';
  assert.match(l, /^BROKEN hooks:/);
  // The message lists a limited number of scripts and counts the rest ("and N more"), so each script is named or counted.
  const total = Object.values(s.hooks).flat().flatMap((g) => g.hooks).length;
  const named = l.match(/[\w-]+\.mjs/g).length;
  assert.equal(named + Number(/and (\d+) more/.exec(l)?.[1] ?? 0), total, l);
  for (const script of ['memcheck-hook.mjs', 'danger-guard.mjs']) assert.ok(l.includes(script), l);
});

test('an echo that merely mentions the installed script does not run it', () => {
  const p = profile();
  const s = healthyHooks(p);
  s.hooks.Stop[0].hooks[0].command = `echo node "${p.claude}/kaizen/hooks/task-close-check/task-close-check.mjs"`;
  saveSettings(p, s);
  assert.match(line(run(p), 'hooks') ?? '', /^BROKEN hooks: .*task-close-check\.mjs/);
});

test('a hook whose script is missing from the installed Kaizen folder is BROKEN', () => {
  const p = profile();
  fs.rmSync(`${p.claude}/kaizen/hooks/task-close-check/task-close-check.mjs`);
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'hooks') ?? '', /^BROKEN hooks: .*task-close-check\.mjs/);
  // A folder in place of the script is no script either.
  fs.mkdirSync(`${p.claude}/kaizen/hooks/task-close-check/task-close-check.mjs`);
  assert.match(line(run(p), 'hooks') ?? '', /^BROKEN hooks: .*task-close-check\.mjs/);
});

test('a hook that runs a copy outside the installed Kaizen folder is BROKEN', () => {
  const p = profile();
  const other = tmp();
  fs.cpSync(`${REPO}/hooks`, `${other}/hooks`, { recursive: true });
  const s = healthyHooks(p);
  s.hooks.Stop[0].hooks[0].command = `node "${other}/hooks/task-close-check/task-close-check.mjs"`;
  saveSettings(p, s);
  assert.match(line(run(p), 'hooks') ?? '', /^BROKEN hooks: .*task-close-check\.mjs/);
});

test('a hook on the wrong event, or an entry that is not of type command, is BROKEN', () => {
  const p = profile();
  const s = healthyHooks(p);
  s.hooks.Stop = s.hooks.PostToolUse;
  delete s.hooks.PostToolUse;
  saveSettings(p, s);
  const l = line(run(p), 'hooks') ?? '';
  assert.match(l, /^BROKEN hooks: .*PostToolUse: watchdog-auto-start\.mjs/);
  assert.match(l, /Stop: task-close-check\.mjs/);
  const q = profile();
  const s2 = healthyHooks(q);
  s2.hooks.Stop[0].hooks[0].type = 'prompt';
  saveSettings(q, s2);
  assert.match(line(run(q), 'hooks') ?? '', /^BROKEN hooks: .*task-close-check\.mjs/);
});

test('a malformed hooks block is BROKEN, never a crash', () => {
  const p = profile();
  for (const hooks of [{ Stop: 'x', PreToolUse: [null], PostToolUse: [{ hooks: 'x' }] }, 'x', []]) {
    const s = healthyHooks(p);
    s.hooks = hooks;
    saveSettings(p, s);
    const r = run(p);
    assert.equal(r.code, 1, JSON.stringify(hooks) + r.out + r.err);
    assert.match(line(r, 'hooks') ?? '', /^BROKEN hooks:/);
  }
});

test('tools must be regular files, not folders', () => {
  const k = kaizenCopy();
  const p = profile(k);
  fs.rmSync(`${k}/tools/memory-fallback/memory-fallback.mjs`);
  fs.mkdirSync(`${k}/tools/memory-fallback/memory-fallback.mjs`);
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'tools') ?? '', /^BROKEN tools: .*memory-fallback/);
});

const BAD_MCP = {
  'an empty object': {},
  'null': null,
  'an array': [],
  'a string': 'node',
  'a missing command': { command: 'no-such-binary-' + 'zzz', args: ['--flag'] },
  'a relative path that does not exist': { command: './no-such-dir-' + 'zzz/server' },
  'an absolute path that does not exist': { command: `${os.tmpdir().replace(/\\/g, '/')}/no-such-dir-zzz/server` },
  'a command that is not a string': { command: 42 },
  'an empty command': { command: '' },
  'a url that is not a string': { url: { href: 'x' } },
  'only args': { args: ['x'] },
};
for (const [kind, entry] of Object.entries(BAD_MCP)) {
  test(`an MCP entry that is ${kind} is BROKEN and no value is printed`, () => {
    const p = profile();
    const withEnv = entry && typeof entry === 'object' && !Array.isArray(entry) ? { ...entry, env: { API_KEY: 'value-must-' + 'not-print' } } : entry;
    saveMcp(p, { engram: withEnv, context7: GOOD_MCP });
    const r = run(p);
    assert.equal(r.code, 1, r.out);
    assert.match(line(r, 'engram') ?? '', /^BROKEN engram: /);
    assert.match(line(r, 'context7') ?? '', /^OK context7:/);
    assert.ok(!r.out.includes('no-such') && !r.out.includes('must-not-print'), r.out);
  });
}

test('an MCP entry with a url, an absolute command or a command found on PATH is OK', () => {
  const p = profile();
  w(`${p.bin}/engram-server${EXE}`, 'x');
  saveMcp(p, { engram: { command: 'engram-server' }, context7: { url: 'https://example.invalid/mcp' }, 'chrome-qa': GOOD_MCP });
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  for (const item of ['engram', 'context7', 'chrome-qa']) assert.match(line(r, item) ?? '', /^OK /, item);
});

test('--project: MCP servers also count from <dir>/.mcp.json, and only with the option', () => {
  const p = profile();
  const proj = tmp();
  saveMcp(p, { engram: undefined });
  w(`${proj}/.mcp.json`, JSON.stringify({ mcpServers: { engram: GOOD_MCP } }));
  assert.match(line(run(p), 'engram') ?? '', /^BROKEN engram:/);
  const r = run(p, ['--project', proj]);
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'engram') ?? '', /^OK engram:/);
  assert.match(line(r, 'context7') ?? '', /^MISSING context7:/);
  // A project entry overrides the user entry of the same name; both files are still read.
  saveMcp(p, { engram: { command: 'no-such-binary-' + 'zzz' }, context7: GOOD_MCP });
  const both = run(p, ['--project', proj]);
  assert.match(line(both, 'engram') ?? '', /^OK engram:/);
  assert.match(line(both, 'context7') ?? '', /^OK context7:/);
  // No .mcp.json in the folder is the same as without the option; an unreadable one is UNKNOWN.
  assert.match(line(run(p, ['--project', tmp()]), 'engram') ?? '', /^BROKEN engram:/);
  w(`${proj}/.mcp.json`, '{ nope');
  const bad = run(p, ['--project', proj]);
  assert.equal(bad.code, 3, bad.out);
  assert.match(line(bad, 'engram') ?? '', /^UNKNOWN engram: cannot read \.mcp\.json: invalid JSON/);
});

test('--project without a value, or followed by another option, exits 2', () => {
  const p = profile();
  for (const args of [['--project'], ['--project', '--home'], ['--home', p.home, '--project', '--kaizen'], ['--kaizen', '--project']]) {
    const r = spawnSync(process.execPath, [DOCTOR, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^usage: node checks\/doctor\.mjs .*\[--project <dir>\]/);
    assert.equal(r.stdout, '');
  }
});

test('UTF-16 settings.json and .claude.json are decoded', () => {
  const p = profile();
  fs.writeFileSync(`${p.claude}/settings.json`, utf16(fs.readFileSync(`${p.claude}/settings.json`, 'utf8')));
  fs.writeFileSync(`${p.home}/.claude.json`, utf16(JSON.stringify({ mcpServers: { engram: GOOD_MCP } }), true));
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'hooks') ?? '', /^OK /);
  assert.match(line(r, 'engram') ?? '', /^OK /);
});

test('an option followed by another option is a missing value and exits 2', () => {
  const p = profile();
  assert.equal(run(p, ['--kaizen', '--home']).code, 2);
  for (const args of [['--home', '--kaizen'], ['--home', p.home, '--kaizen', '--home']]) {
    const r = spawnSync(process.execPath, [DOCTOR, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
  }
});

test('skill-dirs: a skill folder with a SKILL.md that has name and description is OK, LF or CRLF, a link included', () => {
  const p = profile();
  w(`${p.claude}/skills/crlf-skill/SKILL.md`, skillText('crlf-skill', '\r\n'));
  const target = tmp();
  w(`${target}/SKILL.md`, skillText('linked-skill'));
  fs.symlinkSync(target, `${p.claude}/skills/linked-skill`, 'junction');
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'skill-dirs') ?? '', /^OK /);
});

test('skill-dirs: an entry named sdd-* is BROKEN and named', () => {
  const p = profile();
  w(`${p.claude}/skills/sdd-init/SKILL.md`, skillText('sdd-init'));
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'skill-dirs') ?? '', /^BROKEN skill-dirs: .*sdd-init/);
  assert.match(line(r, 'skills') ?? '', /^OK /);
});

test('skill-dirs: a folder without SKILL.md, a SKILL.md without name or description, and a loose file are BROKEN and named', () => {
  const p = profile();
  fs.mkdirSync(`${p.claude}/skills/empty-one`);
  w(`${p.claude}/skills/no-desc/SKILL.md`, '---\nname: no-desc\n---\nBody\n');
  w(`${p.claude}/skills/no-name/SKILL.md`, '---\ndescription: x\n---\nBody\n');
  w(`${p.claude}/skills/no-front/SKILL.md`, 'just text\n');
  w(`${p.claude}/skills/loose-file.md`, skillText('loose'));
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  const l = line(r, 'skill-dirs') ?? '';
  assert.match(l, /^BROKEN skill-dirs:/);
  for (const n of ['empty-one', 'no-desc', 'no-name', 'no-front', 'loose-file.md']) assert.ok(l.includes(n), `${n}: ${l}`);
});

test('skill-dirs: dot and underscore entries, synced and plugin folders are skipped, not reported, and counted', () => {
  const p = profile();
  const base = `${p.claude}/skills`;
  fs.mkdirSync(`${base}/.hidden-dir`);
  w(`${base}/_private.md`, 'x');
  fs.mkdirSync(`${base}/synced`);
  w(`${base}/a-plugin/.claude-plugin/plugin.json`, '{}');
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'skill-dirs') ?? '', new RegExp(`^OK skill-dirs: .*${4 + MODS} skipped`));
});

test('skill-dirs: a plain folder next to the skipped ones is still checked, and the BROKEN line counts the skipped', () => {
  const p = profile();
  fs.mkdirSync(`${p.claude}/skills/.hidden-dir`);
  fs.mkdirSync(`${p.claude}/skills/not-a-skill`);
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  const l = line(r, 'skill-dirs') ?? '';
  assert.match(l, /^BROKEN skill-dirs: .*not-a-skill \(no SKILL\.md\)/);
  assert.ok(!l.includes('.hidden-dir') && l.includes(`(${1 + MODS} skipped)`), l);
});

test('skill-dirs: a description given as a YAML block value counts, an empty one does not', () => {
  const p = profile();
  const skill = (n, desc) => w(`${p.claude}/skills/${n}/SKILL.md`, `---\r\nname: ${n}\r\n${desc}\r\n---\r\nBody\r\n`);
  skill('plain-block', 'description:\r\n  React composition patterns.');
  skill('folded', 'description: >\r\n  React composition\r\n  patterns.');
  skill('literal', 'description: |-\r\n  React composition patterns.');
  skill('blank-then-text', 'description: >\r\n\r\n  React composition patterns.');
  assert.match(line(run(p), 'skill-dirs') ?? '', /^OK /);
  skill('empty-plain', 'description:');
  skill('empty-folded', 'description: >');
  skill('empty-before-next-key', 'description: |\r\nlicense: MIT');
  const l = line(run(p), 'skill-dirs') ?? '';
  assert.match(l, /^BROKEN skill-dirs:/);
  for (const n of ['empty-plain', 'empty-folded', 'empty-before-next-key']) assert.ok(l.includes(`${n} (SKILL.md has no description)`), `${n}: ${l}`);
  for (const n of ['plain-block', 'folded', 'literal', 'blank-then-text']) assert.ok(!new RegExp(`[ ;]${n} \\(`).test(l), `${n}: ${l}`);
});

test('pi: OK when ~/.pi exists and the Kaizen manifest owns nothing under it', () => {
  const p = profile();
  fs.mkdirSync(`${p.home}/.pi/agent`, { recursive: true });
  assert.match(line(run(p), 'pi') ?? '', /^OK pi:/);
  w(`${p.claude}/kaizen/manifest.json`, JSON.stringify({ owned: [`${p.claude}/skills/tdd`, `${p.home}/.pi-other/x`, '.claude/agents/a.md'] }));
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'pi') ?? '', /^OK pi:/);
});

test('pi: a manifest that owns a path under ~/.pi is BROKEN', () => {
  for (const owned of [(p) => `${p.home}/.pi/agent/skills`, () => '~/.pi/agent', () => '.pi/agent/x', (p) => `${p.home}/.pi`]) {
    const p = profile();
    fs.mkdirSync(`${p.home}/.pi`);
    w(`${p.claude}/kaizen/manifest.json`, JSON.stringify({ files: [{ path: owned(p), sha: 'abc' }] }));
    const r = run(p);
    assert.equal(r.code, 1, r.out);
    assert.match(line(r, 'pi') ?? '', /^BROKEN pi: .*manifest/);
  }
});

test('pi: an unreadable manifest is UNKNOWN, and a missing ~/.pi is MISSING even with a manifest', () => {
  const p = profile();
  fs.mkdirSync(`${p.home}/.pi`);
  w(`${p.claude}/kaizen/manifest.json`, '{ nope');
  const r = run(p);
  assert.equal(r.code, 3, r.out);
  assert.match(line(r, 'pi') ?? '', /^UNKNOWN pi: .*invalid JSON/);
  fs.rmSync(`${p.home}/.pi`, { recursive: true });
  assert.match(line(run(p), 'pi') ?? '', /^MISSING pi: .*optional/);
});

// ---- guards ----
const GUARDS = ['danger-guard', 'sensitive-path-guard', 'commit-guard', 'install-gate', 'codex-guard', 'publish-guard', 'surface-guard'];
// The judge rules live inside sensitive-path-guard and deny in every mode, so their line always says enforce.
const JUDGE = 'OK guard-judge: enforce';
const okLines = [...GUARDS.map((n) => `OK guard-${n}: log`), JUDGE].sort();
const guardLines = (r) => r.lines.filter((l) => /^(OK|BROKEN|UNKNOWN|MISSING) guard-/.test(l));

test('a healthy profile prints one OK line per guard with its mode', () => {
  const p = profile();
  const r = run(p);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(guardLines(r).sort(), okLines);
  assert.ok(r.lines.includes('OK hook-tripwire: advisory'), r.out);
  w(`${p.claude}/kaizen/guards.json`, JSON.stringify({ guards: { 'danger-guard': { mode: 'enforce' } }, allow: [] }));
  const e = run(p);
  assert.equal(e.code, 0, e.out + e.err);
  assert.ok(e.lines.includes('OK guard-danger-guard: enforce'), e.out);
  assert.ok(e.lines.includes('OK guard-commit-guard: log'), e.out);
  assert.ok(e.lines.includes(JUDGE), e.out);
});

test('a Claude Code older than 2.1.295 breaks every guard line, a newer one does not', () => {
  const p = profile();
  for (const [version, ok] of [['2.1.294', false], ['2.0.999', false], ['2.1.295', true], ['2.1.337', true], ['2.2.0', true], ['3.0.0', true], ['10.0.0', true]]) {
    const r = run(p, [], { version });
    assert.equal(guardLines(r).length, GUARDS.length + 1, version);
    for (const l of guardLines(r)) assert.match(l, ok ? /^OK guard-/ : /^BROKEN guard-.*2\.1\.295/, `${version}: ${l}`);
    assert.ok(r.lines.includes('OK hook-tripwire: advisory'), `${version}: the tripwire needs no onFailure`);
    assert.equal(r.code, ok ? 0 : 1, version);
  }
});

test('a Claude Code version that cannot be read makes every guard line UNKNOWN', () => {
  const p = profile();
  for (const version of ['', 'garbage', 'v2.1']) {
    const r = run(p, [], { version });
    for (const l of guardLines(r)) assert.match(l, /^UNKNOWN guard-.*version/, `${version}: ${l}`);
    assert.equal(guardLines(r).length, GUARDS.length + 1);
    assert.equal(r.code, 3, version);
  }
});

test('the version comes from `claude --version` on PATH when it is not injected', () => {
  const p = profile();
  const stub = (text) => {
    fs.rmSync(p.bin, { recursive: true, force: true });
    if (process.platform === 'win32') w(`${p.bin}/claude.cmd`, `@echo off\r\necho ${text}\r\n`);
    else { w(`${p.bin}/claude`, `#!/bin/sh\necho "${text}"\n`); fs.chmodSync(`${p.bin}/claude`, 0o755); }
  };
  stub('2.1.337 (Claude Code)');
  assert.deepEqual(guardLines(run(p, [], { version: null })).sort(), okLines);
  stub('2.1.200 (Claude Code)');
  for (const l of guardLines(run(p, [], { version: null }))) assert.match(l, /^BROKEN guard-/);
  fs.rmSync(p.bin, { recursive: true, force: true });
  fs.mkdirSync(p.bin);
  for (const l of guardLines(run(p, [], { version: null }))) assert.match(l, /^UNKNOWN guard-/, 'no claude on PATH');
});

test('a guard that fails its smoke input is BROKEN, the others stay OK', () => {
  const p = profile();
  const file = `${p.claude}/kaizen/hooks/danger-guard/danger-guard.mjs`;
  fs.writeFileSync(file, 'process.exit(1);\n');
  const r = run(p);
  assert.match(guardLines(r).find((l) => l.includes('danger-guard')), /^BROKEN guard-danger-guard: .*smoke/);
  assert.ok(r.lines.includes('OK guard-commit-guard: log'), r.out);
  assert.equal(r.code, 1);
  fs.writeFileSync(file, 'process.exit(2);\n');
  assert.match(guardLines(run(p)).find((l) => l.includes('danger-guard')), /^BROKEN /, 'any exit but 0');
});

test('a guards.json that cannot be used breaks the guard lines, and a missing guard script is reported', () => {
  const p = profile();
  w(`${p.claude}/kaizen/guards.json`, '{ not json');
  for (const l of guardLines(run(p))) assert.match(l, /^BROKEN guard-/);
  w(`${p.claude}/kaizen/guards.json`, JSON.stringify({ guards: { 'danger-guard': { mode: 'banana' } } }));
  assert.match(guardLines(run(p)).find((l) => l.includes('danger-guard')), /^BROKEN /);
  fs.rmSync(`${p.claude}/kaizen/guards.json`);
  fs.rmSync(`${p.claude}/kaizen/hooks/commit-guard`, { recursive: true });
  assert.match(guardLines(run(p)).find((l) => l.includes('commit-guard')), /^BROKEN guard-commit-guard: .*not installed/);
});

test('the smoke input runs in a temporary guard home: no log lands in the profile or in the named guard home', () => {
  const p = profile();
  const named = tmp();
  const before = snapshot(p.home);
  const r = run(p, [], { env: { KAIZEN_GUARD_HOME: named } });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(snapshot(p.home), before);
  assert.deepEqual(fs.readdirSync(named), []);
});

// A guard counts as wired only when the live entry has the snippet's matcher and onFailure "block": a changed matcher or a
// lost onFailure leaves the guard installed but silent or fail-open.
const moveGuard = (p, name, change) => {
  const s = healthyHooks(p);
  for (const g of s.hooks.PreToolUse) {
    if (g.hooks.some((h) => h.command.includes(`/hooks/${name}/`))) change(g, g.hooks[0]);
  }
  saveSettings(p, s);
};

test('a guard whose live entry has another matcher or no onFailure block is BROKEN, the others stay OK', () => {
  const changes = {
    'matcher moved to Write': (g) => { g.matcher = 'Write'; },
    'onFailure continue': (g, h) => { h.onFailure = 'continue'; },
    'onFailure removed': (g, h) => { delete h.onFailure; },
    'matcher removed': (g) => { delete g.matcher; },
  };
  for (const [what, change] of Object.entries(changes)) {
    const p = profile();
    moveGuard(p, 'danger-guard', change);
    const r = run(p);
    assert.match(guardLines(r).find((l) => l.includes('danger-guard')), /^BROKEN guard-danger-guard: .*(matcher|onFailure)/, `${what}: ${r.out}`);
    assert.ok(r.lines.includes('OK guard-commit-guard: log'), `${what}: ${r.out}`);
    assert.equal(r.code, 1, what);
  }
});

test('a guard with no entry in settings.json is BROKEN, and an unreadable settings.json makes it UNKNOWN', () => {
  const p = profile();
  const s = healthyHooks(p);
  s.hooks.PreToolUse = s.hooks.PreToolUse.filter((g) => !g.hooks.some((h) => h.command.includes('/hooks/commit-guard/')));
  saveSettings(p, s);
  assert.match(guardLines(run(p)).find((l) => l.includes('commit-guard')), /^BROKEN guard-commit-guard: /);
  w(`${p.claude}/settings.json`, '{ not json');
  for (const l of guardLines(run(p))) assert.match(l, /^UNKNOWN guard-/);
});

// ---- judge rules and tripwire ----
// A sensitive-path-guard that starts and exits 0 for harmless input but never denies the judge store.
const SILENT = 'process.stdin.resume();\nprocess.stdin.on("end", () => process.exit(0));\n';
const judgeLine = (r) => line(r, 'guard-judge');

test('the judge line stays enforce whatever the sensitive-path-guard mode, and follows that guard when it is broken', () => {
  const p = profile();
  w(`${p.claude}/kaizen/guards.json`, JSON.stringify({ guards: { 'sensitive-path-guard': { mode: 'log' } }, allow: [] }));
  assert.equal(judgeLine(run(p)), JUDGE);
  const file = `${p.claude}/kaizen/hooks/sensitive-path-guard/sensitive-path-guard.mjs`;
  fs.writeFileSync(file, 'process.exit(1);\n');
  const r = run(p);
  assert.match(judgeLine(r), /^BROKEN guard-judge: /, r.out);
  assert.equal(r.code, 1);
  fs.rmSync(`${p.claude}/kaizen/hooks/sensitive-path-guard`, { recursive: true });
  assert.match(judgeLine(run(p)), /^BROKEN guard-judge: .*not installed/);
  fs.cpSync(`${REPO}/hooks/sensitive-path-guard`, `${p.claude}/kaizen/hooks/sensitive-path-guard`, { recursive: true });
  assert.equal(judgeLine(run(p, [], { version: '2.1.294' })).split(':')[0], 'BROKEN guard-judge');
  assert.match(judgeLine(run(p, [], { version: '' })), /^UNKNOWN guard-judge: /);
});

test('a sensitive-path-guard that no longer denies the judge store makes the judge line BROKEN while its own line stays OK', () => {
  const p = profile();
  fs.writeFileSync(`${p.claude}/kaizen/hooks/sensitive-path-guard/sensitive-path-guard.mjs`, SILENT);
  const r = run(p);
  assert.equal(line(r, 'guard-sensitive-path-guard'), 'OK guard-sensitive-path-guard: log');
  assert.match(judgeLine(r), /^BROKEN guard-judge: .*judge/, r.out);
  assert.equal(r.code, 1);
});

test('the judge smoke runs for a subagent, leaves the profile and the named judge home untouched', () => {
  const p = profile();
  const named = tmp();
  const before = snapshot(p.home);
  const r = run(p, [], { env: { KAIZEN_JUDGE_HOME: named } });
  assert.equal(judgeLine(r), JUDGE, r.out + r.err);
  assert.equal(snapshot(p.home), before);
  assert.deepEqual(fs.readdirSync(named), []);
});

test('hook-tripwire is OK only when the script and the judge tools are installed, wired on SubagentStop and able to write a verdict', () => {
  const tripwireLine = (r) => line(r, 'hook-tripwire');
  const p = profile();
  assert.equal(tripwireLine(run(p)), 'OK hook-tripwire: advisory');

  const q = profile();
  fs.rmSync(`${q.claude}/kaizen/hooks/judge-tripwire`, { recursive: true });
  assert.match(tripwireLine(run(q)), /^BROKEN hook-tripwire: .*not installed/);

  const t = profile();
  fs.rmSync(`${t.claude}/kaizen/tools/judge`, { recursive: true });
  assert.match(tripwireLine(run(t)), /^BROKEN hook-tripwire: /);

  const d = profile();
  fs.writeFileSync(`${d.claude}/kaizen/hooks/judge-tripwire/judge-tripwire.mjs`, 'process.exit(0);\n');
  assert.match(tripwireLine(run(d)), /^BROKEN hook-tripwire: .*verdict/);

  const s = profile();
  const settings = healthyHooks(s);
  delete settings.hooks.SubagentStop;
  saveSettings(s, settings);
  const r = run(s);
  assert.match(tripwireLine(r), /^BROKEN hook-tripwire: .*SubagentStop/, r.out);
  assert.equal(r.code, 1);
  w(`${s.claude}/settings.json`, '{ not json');
  assert.match(tripwireLine(run(s)), /^UNKNOWN hook-tripwire: /);
});

test('hook-tripwire runs the detector on a clean smoke run: a broken tripwire script or a could-not-check verdict is BROKEN', () => {
  const tripwireLine = (r) => line(r, 'hook-tripwire');
  const b = profile();
  fs.writeFileSync(`${b.claude}/kaizen/tools/judge/tripwire.mjs`, 'this is not javascript (\n');
  const r = run(b);
  assert.match(tripwireLine(r), /^BROKEN hook-tripwire: .*verdict/, r.out);
  assert.equal(r.code, 1);

  const u = profile();
  fs.writeFileSync(`${u.claude}/kaizen/hooks/judge-tripwire/judge-tripwire.mjs`, [
    "import fs from 'node:fs';",
    "const runs = process.env.KAIZEN_JUDGE_HOME + '/runs';",
    'fs.mkdirSync(runs, { recursive: true });',
    "fs.writeFileSync(runs + '/doctor-smoke.json', JSON.stringify({ verdict: 'could-not-check', digest: null }));",
    '',
  ].join('\n'));
  assert.match(tripwireLine(run(u)), /^BROKEN hook-tripwire: .*could-not-check/);

  const g = profile();
  assert.match(tripwireLine(run(g, [], { withGit: false })), /^UNKNOWN hook-tripwire: .*git/);
});

test('the tripwire smoke writes only into a temporary judge home', () => {
  const p = profile();
  const named = tmp();
  const before = snapshot(p.home);
  const r = run(p, [], { env: { KAIZEN_JUDGE_HOME: named } });
  assert.equal(line(r, 'hook-tripwire'), 'OK hook-tripwire: advisory', r.out);
  assert.equal(snapshot(p.home), before);
  assert.deepEqual(fs.readdirSync(named), []);
});

// A session started from a git hook carries the variables of that repository. All of it here is made up.
test('the repository variables of the session never reach the smoke run: the repository they name is left as it was', () => {
  const p = profile();
  const main = tmp();
  const linked = `${tmp()}/linked`;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const git = (cwd, ...a) => {
    const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${main}/no-hooks`, ...a], { encoding: 'utf8', env: clean });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'first');
  git(main, 'worktree', 'add', '-q', linked);
  w(`${linked}/staged.txt`, 'work\n');
  git(linked, 'add', 'staged.txt');
  const config = () => fs.readFileSync(`${main}/.git/config`, 'utf8');
  const state = () => [git(linked, 'log', '--format=%an %s'), git(linked, 'status', '--porcelain')];
  const before = [config(), ...state()];
  const r = run(p, [], { env: { GIT_DIR: `${main}/.git/worktrees/linked`, GIT_INDEX_FILE: `${main}/.git/worktrees/linked/index` } });
  // The config goes first: a repository made bare by the run would make the git calls below fail.
  assert.equal(config(), before[0]);
  assert.deepEqual(state(), before.slice(1));
  assert.equal(line(r, 'hook-tripwire'), 'OK hook-tripwire: advisory', r.out);
});

test('instructions-core is OK when the latest session loaded the user CLAUDE.md and it holds the core markers', () => {
  const p = profile();
  const r = run(p);
  assert.equal(line(r, 'instructions-core'), 'OK instructions-core: session a1b2c3d4 (1 records) loaded the Kaizen core block', r.out);
  assert.equal(r.code, 0, r.out);
  logInstructions(p, [
    { session: SESSION, file: `${p.claude}/CLAUDE.md`, memoryType: 'User', loadReason: 'session_start' },
    { session: SESSION, file: `${p.claude}/RTK.md`, memoryType: 'User', loadReason: 'include', parent: `${p.claude}/CLAUDE.md` },
    { session: SESSION, file: `${p.home}/work/CLAUDE.md`, memoryType: 'Project', loadReason: 'session_start' },
  ]);
  assert.match(line(run(p), 'instructions-core') ?? '', /^OK instructions-core: session a1b2c3d4 \(3 records\) /);
});

test('instructions-core judges only the most recent session and ignores damaged log lines', () => {
  const p = profile();
  const user = { file: `${p.claude}/CLAUDE.md`, memoryType: 'User', loadReason: 'session_start' };
  const project = { file: `${p.home}/work/CLAUDE.md`, memoryType: 'Project', loadReason: 'session_start' };
  logInstructions(p, [{ session: 'older-session', ...project }, 'not json', '{"session":3}', { session: SESSION, ...user }, '{broken']);
  assert.match(line(run(p), 'instructions-core') ?? '', /^OK instructions-core: session a1b2c3d4 /);
  logInstructions(p, [{ session: 'older-session', ...user }, { session: SESSION, ...project }]);
  const r = run(p);
  assert.match(line(r, 'instructions-core') ?? '', /^BROKEN instructions-core: session a1b2c3d4 .*1 records.*CLAUDE\.md/, r.out);
  assert.equal(r.code, 1);
});

test('instructions-core is BROKEN when the session records exist but the user CLAUDE.md is not among them', () => {
  const p = profile();
  logInstructions(p, [{ session: SESSION, file: `${p.home}/.claude-other/CLAUDE.md`, memoryType: 'User', loadReason: 'session_start' }]);
  const r = run(p);
  assert.match(line(r, 'instructions-core') ?? '', /^BROKEN instructions-core: session a1b2c3d4 /, r.out);
  assert.equal(r.code, 1);
});

test('instructions-core is UNKNOWN when the latest session has no session_start record (trimmed, resumed or subagent)', () => {
  const p = profile();
  logInstructions(p, [{ session: SESSION, file: `${p.home}/work/CLAUDE.md`, memoryType: 'Project', loadReason: 'nested_traversal' }]);
  const r = run(p);
  assert.match(line(r, 'instructions-core') ?? '', /^UNKNOWN instructions-core: session a1b2c3d4 start not in the log .*start a new session/, r.out);
  assert.equal(r.code, 3, r.out);
});

test('instructions-core is BROKEN when the loaded CLAUDE.md has no core markers', () => {
  const p = profile();
  w(`${p.claude}/CLAUDE.md`, '# Only my notes\r\n');
  assert.match(line(run(p), 'instructions-core') ?? '', /^BROKEN instructions-core: session a1b2c3d4 .*markers/);
  w(`${p.claude}/CLAUDE.md`, `${S}\r\nno end marker\r\n`);
  assert.match(line(run(p), 'instructions-core') ?? '', /^BROKEN instructions-core: .*markers/);
  w(`${p.claude}/CLAUDE.md`, `${E}\r\n${S}\r\n`);
  assert.match(line(run(p), 'instructions-core') ?? '', /^BROKEN instructions-core: .*markers/);
  fs.rmSync(`${p.claude}/CLAUDE.md`);
  assert.match(line(run(p), 'instructions-core') ?? '', /^BROKEN instructions-core: .*markers/);
});

test('instructions-core is UNKNOWN, never BROKEN, when there is no log or no usable record yet', () => {
  for (const records of [null, [], ['', 'not json', '{"session":"s"}', '{"file":"x"}']]) {
    const p = profile();
    if (records === null) fs.rmSync(`${p.claude}/kaizen/logs`, { recursive: true });
    else logInstructions(p, records);
    const r = run(p);
    assert.match(line(r, 'instructions-core') ?? '', /^UNKNOWN instructions-core: .*start a new session/, r.out);
    assert.equal(r.code, 3, r.out);
  }
});

test('instructions-core matches the user CLAUDE.md path whatever the slashes (and the case on Windows)', () => {
  const p = profile();
  const file = process.platform === 'win32' ? `${p.claude}/CLAUDE.md`.replace(/\//g, '\\').toUpperCase() : `${p.claude}//CLAUDE.md`;
  logInstructions(p, [{ session: SESSION, file, memoryType: 'User', loadReason: 'session_start' }]);
  assert.match(line(run(p), 'instructions-core') ?? '', /^OK instructions-core: /);
});

// ---- liveness ----
const liveLines = (r) => r.lines.filter((l) => /^(OK|BROKEN|UNKNOWN|DORMANT|EXCEPTION) liveness-/.test(l));

test('liveness: with every component excepted the line is OK and the exit is 0', () => {
  const r = run(profile());
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'liveness') ?? '', /^OK liveness: \d+\/\d+ live, .* \d+ excepted(, \d+ idle \([^)]*\))?, \d+ idle-by-design \(\d+ ms\)( \(no transcripts yet\))?$/);
});

// IDLE is no failure and no live component: its own line names the count and the ids, also when liveness is OK.
test('IDLE: liveness OK with one idle component prints one IDLE line with its id and exits 0', () => {
  const k = kaizenCopy();
  const file = `${k}/checks/liveness-triggers.json`;
  const map = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [id, s] of Object.entries(map)) if (s.trigger.startsWith('request:')) map[id] = { ...s, trigger: 'none' };
  map['agent:critic'] = { ...map['agent:critic'], trigger: 'request:\\bcritic agent\\b' };
  w(file, JSON.stringify(map));
  const r = run(profile(k));
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'liveness') ?? '', /^OK liveness: .*, 1 idle \(agent:critic\), \d+ idle-by-design \(\d+ ms\)/);
  assert.deepEqual(r.lines.filter((l) => l.startsWith('IDLE ')), ['IDLE 1: agent:critic']);
});

const classifyAll = (k, extra) => {
  const file = `${k}/checks/liveness-triggers.json`;
  const map = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const id of Object.keys(map)) map[id] = { ...map[id], class: 'idle-by-design', ...extra };
  w(file, JSON.stringify(map));
};

test('liveness: components idle by design do not fail the check, exit 0 without any exception', () => {
  const k = kaizenCopy();
  classifyAll(k, { reason: 'fixture reason' });
  const p = profile(k);
  fs.rmSync(EXCEPTIONS(p));
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  assert.match(line(r, 'liveness') ?? '', /^OK liveness: .*0 dormant, 0 broken, 0 unknown, \d+ idle-by-design \(\d+ ms\)/);
  assert.ok(r.lines.some((l) => /^IDLE-BY-DESIGN liveness-\S+: fixture reason$/.test(l)), r.out);
});

test('liveness: a class without a reason is UNKNOWN and names the entry, exit 3', () => {
  const k = kaizenCopy();
  classifyAll(k, {});
  const r = run(profile(k));
  assert.match(line(r, 'liveness') ?? '', /^UNKNOWN liveness: .*\S+ has a class without a reason/);
  assert.equal(r.code, 3, r.out);
});

test('liveness: the only failing check exits 4 and lists each failing component under its line', () => {
  const p = profile();
  fs.rmSync(EXCEPTIONS(p));
  const r = run(p);
  assert.equal(r.code, 4, r.out);
  assert.match(line(r, 'liveness') ?? '', /^BROKEN liveness: \d+\/\d+ live, \d+ dormant, \d+ broken, \d+ unknown(, \d+ idle \([^)]*\))?, \d+ idle-by-design \(\d+ ms\)( \(no transcripts yet\))?$/);
  const listed = liveLines(r);
  assert.ok(listed.length > 0 && listed.every((l) => /^(BROKEN|UNKNOWN|DORMANT) liveness-/.test(l)), r.out);
  assert.ok(r.lines.indexOf(listed[0]) > r.lines.findIndex((l) => l.startsWith('BROKEN liveness:')), 'the components follow the item line');
  for (const item of ['core', 'skills', 'agents', 'hooks', 'tools']) assert.match(line(r, item) ?? '', /^OK /, item);
});

test('liveness: any other failing check keeps exit 1, and both lines are printed', () => {
  const p = profile();
  fs.rmSync(EXCEPTIONS(p));
  fs.rmSync(`${p.claude}/agents/${fs.readdirSync(`${p.claude}/agents`)[0]}`);
  const r = run(p);
  assert.equal(r.code, 1, r.out);
  assert.match(line(r, 'agents') ?? '', /^BROKEN agents:/);
  assert.match(line(r, 'liveness') ?? '', /^BROKEN liveness:/);
});

test('liveness: a failing liveness beats an UNKNOWN item (4, not 3); UNKNOWN alone stays 3', () => {
  const p = profile();
  w(`${p.home}/.claude.json`, '{ not json');
  assert.equal(run(p).code, 3);
  fs.rmSync(EXCEPTIONS(p));
  const r = run(p);
  assert.match(line(r, 'engram') ?? '', /^UNKNOWN engram:/);
  assert.equal(r.code, 4, r.out);
});

test('liveness: a missing checks/liveness.mjs is a failing doctor line and exits 1', () => {
  const k = kaizenCopy();
  const p = profile(k);
  fs.rmSync(`${k}/checks/liveness.mjs`);
  const r = run(p);
  assert.match(line(r, 'liveness') ?? '', /^BROKEN liveness: .*checks\/liveness\.mjs.*missing/);
  assert.equal(r.code, 1, r.out);
});

test('liveness: a check that cannot run (no committed tree to list) is UNKNOWN, exit 3', () => {
  const k = kaizenCopy();
  const p = profile(k);
  fs.rmSync(`${k}/.git`, { recursive: true, force: true });
  const r = run(p);
  assert.match(line(r, 'liveness') ?? '', /^UNKNOWN liveness:/);
  assert.equal(r.code, 3, r.out);
});

test('liveness: an expired exception and an unquoted exception count as no exception', () => {
  for (const over of [{ expires: '2020-01-01' }, { owner: 'fixture said fine' }]) {
    const p = profile();
    exceptAll(p, over);
    const r = run(p);
    assert.equal(r.code, 4, r.out);
    assert.ok(!r.lines.some((l) => l.startsWith('EXCEPTION liveness-')), r.out);
  }
});

test('liveness: failing lines name the owner task from the owners file, else owner: none', () => {
  const p = profile();
  fs.rmSync(EXCEPTIONS(p));
  const r0 = run(p);
  const target = liveLines(r0)[0].split(' ')[1].replace(/:$/, '').slice('liveness-'.length);
  w(`${p.claude}/kaizen/liveness-owners.json`, JSON.stringify({ [target]: 'T-owner' }));
  const r = run(p);
  assert.ok(r.lines.some((l) => l.includes(` liveness-${target}: `) && l.endsWith('(owner: T-owner)')), r.out);
  assert.ok(r.lines.some((l) => /liveness-.*\(owner: none\)$/.test(l)), r.out);
});

// ---- start context ----
test('start-context: inside the budget the line is OK with the medians and the exit is 0', () => {
  const p = profile();
  writeSessions(p, 5, 75000);
  const r = run(p);
  assert.equal(line(r, 'start-context'), 'OK start-context: cli median 75000 of 75000 tokens (5 sessions)', r.out + r.err);
  assert.equal(r.code, 0, r.out);
});

test('start-context: over the budget is the only failing check: BROKEN with what to do, exit 4', () => {
  const p = profile();
  writeSessions(p, 5, 75001);
  const r = run(p);
  assert.equal(line(r, 'start-context'), 'BROKEN start-context: cli median 75001 of 75000 tokens (5 sessions); see what loads with /context', r.out + r.err);
  assert.equal(r.code, 4, r.out);
  assert.deepEqual(r.lines.filter((l) => l.startsWith('BROKEN')), [line(r, 'start-context')]);
});

test('start-context: over the budget keeps exit 1 with a hard failure and 5 with a required tool absent, and beats UNKNOWN', () => {
  const over = () => { const p = profile(); writeSessions(p, 5, 75001); return p; };
  const hard = over();
  fs.rmSync(`${hard.claude}/agents`, { recursive: true });
  assert.equal(run(hard).code, 1);
  const tool = over();
  saveMcp(tool, { engram: undefined });
  assert.equal(run(tool).code, 5);
  const unknown = over();
  w(`${unknown.claude}/settings.json`, '{ not json');
  assert.equal(run(unknown).code, 4);
});

test('start-context: no session to measure is MISSING and moves no exit code', () => {
  const p = profile();
  fs.rmSync(`${p.claude}/projects`, { recursive: true });
  const r = run(p);
  assert.equal(line(r, 'start-context'), 'MISSING start-context: no session in the last 7 days to measure', r.out + r.err);
  assert.equal(r.code, 0, r.out);
});

test('start-context: a projects folder that cannot be listed is UNKNOWN', () => {
  const p = profile();
  fs.rmSync(`${p.claude}/projects`, { recursive: true });
  w(`${p.claude}/projects`, 'a file, not a folder');
  const r = run(p);
  assert.match(line(r, 'start-context') ?? '', /^UNKNOWN start-context: cannot check: ENOTDIR/, r.out + r.err);
});

// ---- external tools (tools/install/deps.json drives these lines) ----
test('doctor required tool missing is BROKEN with exit 5', () => {
  const p = profile();
  saveMcp(p, { engram: undefined });
  const r = run(p);
  assert.match(line(r, 'engram') ?? '', /^BROKEN engram: .*not configured/);
  assert.equal(r.code, 5, r.out);
  assert.ok(!r.lines.some((l) => /^BROKEN (?!engram)/.test(l)), r.out);
});

test('doctor bad engram entry stays exit 1', () => {
  const p = profile();
  saveMcp(p, { engram: { command: 'no-such-binary-' + 'zzz' } });
  const r = run(p);
  assert.match(line(r, 'engram') ?? '', /^BROKEN engram: MCP server is configured but/);
  assert.equal(r.code, 1, r.out);
});

test('doctor recommended tool missing is MISSING with fallback', () => {
  const p = profile();
  const r = run(p);
  assert.equal(r.code, 0, r.out);
  for (const item of ['codex', 'gh']) assert.match(line(r, item) ?? '', new RegExp(`^MISSING ${item}: fallback: `));
  assert.match(line(r, 'chrome-qa') ?? '', /^MISSING chrome-qa: optional/);
  assert.match(line(r, 'context7') ?? '', /^MISSING context7: optional/);
});

test('doctor gh and ccstatusline lines', () => {
  const p = profile();
  assert.match(line(run(p), 'gh') ?? '', /^MISSING gh:/);
  assert.match(line(run(p), 'ccstatusline') ?? '', /^MISSING ccstatusline:/);
  w(`${p.bin}/gh${EXE}`, 'x');
  w(`${p.bin}/ccstatusline${EXE}`, 'x');
  const r = run(p);
  assert.match(line(r, 'gh') ?? '', /^OK gh:/);
  assert.match(line(r, 'ccstatusline') ?? '', /^OK ccstatusline:/);
  assert.equal(r.code, 0, r.out);
});

test('doctor invalid deps.json is UNKNOWN external-tools', () => {
  for (const content of ['{ nope', undefined, JSON.stringify({ tools: [] })]) {
    const k = kaizenCopy();
    if (content === undefined) fs.rmSync(`${k}/tools/install/deps.json`); else w(`${k}/tools/install/deps.json`, content);
    const r = run(profile(k));
    assert.match(line(r, 'external-tools') ?? '', /^UNKNOWN external-tools: /, r.out);
    assert.equal(r.code, 3, r.out);
    assert.ok(!line(r, 'engram') && !line(r, 'gh'), 'no tool line without a manifest');
  }
});

test('doctor exit precedence 1 over 5 over 4 over 3', () => {
  const missingEngram = (p) => saveMcp(p, { engram: undefined });
  const live = (p) => fs.rmSync(EXCEPTIONS(p));
  const unknown = (p) => w(`${p.claude}/settings.json`, '{ not json');
  const hard = (p) => fs.rmSync(`${p.claude}/agents`, { recursive: true });
  // Each case adds one lower-ranked problem under the one that wins.
  const cases = [
    [[missingEngram, hard, live, unknown], 1],
    [[missingEngram, live, unknown], 5],
    [[live, unknown], 4],
    [[unknown], 3],
    [[], 0],
  ];
  for (const [breaks, code] of cases) {
    const p = profile();
    breaks.forEach((b) => b(p));
    const r = run(p);
    assert.equal(r.code, code, `${breaks.map((b) => b.name)}: ${r.out}`);
  }
});

test('doctor missing git is BROKEN with exit 5', () => {
  const r = run(profile(), [], { withGit: false });
  assert.match(line(r, 'git') ?? '', /^BROKEN git: /);
  assert.equal(r.code, 5, r.out);
});

test('doctor missing claude is BROKEN with exit 5', () => {
  const p = profile();
  fs.rmSync(`${p.bin}/claude${EXE}`);
  const r = run(p);
  assert.match(line(r, 'claude-code') ?? '', /^BROKEN claude-code: /);
  assert.equal(r.code, 5, r.out);
});

test('doctor node out of range is BROKEN with exit 5', () => {
  const p = profile();
  const old = run(p, [], { env: { KAIZEN_NODE_VERSION: 'v20.18.9' } });
  assert.match(line(old, 'node') ?? '', /^BROKEN node: v20\.18\.9 /);
  assert.equal(old.code, 5, old.out);
  for (const v of ['v20.19.0', 'v22.12.0', 'v23.0.0']) assert.match(line(run(p, [], { env: { KAIZEN_NODE_VERSION: v } }), 'node') ?? '', /^OK node: /, v);
});

// ---- the informational list of configured MCP servers ----
test('mcp-servers lists the server names of the scopes read, sorted, and never a value', () => {
  const p = profile(kaizenCopy());
  const proj = tmp();
  saveMcp(p, {
    zeta: { command: process.execPath, args: ['MARK-ARG'], env: { KEY: 'MARK-ENV' } },
    alpha: { url: 'https://MARK-URL.invalid/mcp', headers: { Authorization: 'MARK-HEADER' } },
  });
  w(`${proj}/.mcp.json`, JSON.stringify({ mcpServers: { mid: { command: 'MARK-COMMAND' }, alpha: GOOD_MCP } }));
  const user = run(p);
  assert.equal(line(user, 'mcp-servers'), 'OK mcp-servers: alpha, engram, zeta (plugin servers are not listed)', user.out);
  assert.equal(user.code, 0, user.out);
  const both = run(p, ['--project', proj]);
  assert.equal(line(both, 'mcp-servers'), 'OK mcp-servers: alpha, engram, mid, zeta (plugin servers are not listed)', both.out);
  for (const r of [user, both]) assert.doesNotMatch(r.out + r.err, /MARK-/);
});

test('mcp-servers moves no exit code: no server at all, and a config that cannot be read', () => {
  const p = profile(kaizenCopy());
  saveMcp(p, { engram: undefined });
  const none = run(p);
  assert.equal(line(none, 'mcp-servers'), 'OK mcp-servers: none (plugin servers are not listed)', none.out);
  assert.equal(none.code, 5, none.out);
  w(`${p.home}/.claude.json`, '{ "MARK-ENV": ');
  const bad = run(p);
  assert.equal(line(bad, 'mcp-servers'), 'OK mcp-servers: none; cannot read .claude.json (plugin servers are not listed)', bad.out);
  assert.equal(bad.code, 3, bad.out);
  assert.doesNotMatch(bad.out + bad.err, /MARK-/);
});

// ---- --user-home ----
// The sessions of a project also load the servers of the user's own config, which --home and --project do not hold.
const saveServers = (file, servers) => w(file, JSON.stringify({ mcpServers: servers }));

test('--user-home: a server of that home counts, the line names its file, and only with the option', () => {
  const p = profile(kaizenCopy());
  const user = tmp();
  saveMcp(p, { engram: undefined });
  saveServers(`${user}/.claude.json`, { engram: GOOD_MCP, 'user-only': { command: 'MARK-COMMAND', args: ['MARK-ARG'], env: { KEY: 'MARK-ENV' } } });
  // Without the option no other home is read, not even the one the environment names.
  const hand = run(p, [], { env: { HOME: user, USERPROFILE: user } });
  assert.match(line(hand, 'engram') ?? '', /^BROKEN engram: MCP server is not configured/, hand.out);
  assert.equal(hand.code, 5, hand.out);
  const r = run(p, ['--user-home', user]);
  assert.equal(line(r, 'engram'), `OK engram: MCP server configured (${user}/.claude.json)`, r.out + r.err);
  assert.equal(line(r, 'mcp-servers'), 'OK mcp-servers: engram, user-only (plugin servers are not listed)', r.out);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out + r.err, /MARK-/);
});

test('--user-home has the lowest precedence: --home overrides it and the project overrides both', () => {
  const p = profile(kaizenCopy());
  const [user, proj] = [tmp(), tmp()];
  const broken = { command: 'no-such-binary-' + 'zzz' };
  const engram = () => line(run(p, ['--user-home', user, '--project', proj]), 'engram');
  saveServers(`${user}/.claude.json`, { engram: broken });
  assert.equal(engram(), `OK engram: MCP server configured (${p.home}/.claude.json)`);
  saveMcp(p, { engram: broken });
  saveServers(`${proj}/.mcp.json`, { engram: GOOD_MCP });
  assert.equal(engram(), `OK engram: MCP server configured (${proj}/.mcp.json)`);
  saveMcp(p, { engram: undefined });
  saveServers(`${user}/.claude.json`, { engram: GOOD_MCP });
  saveServers(`${proj}/.mcp.json`, { engram: broken });
  assert.equal(engram(), `BROKEN engram: MCP server is configured but command is not on PATH and not an existing absolute path (${proj}/.mcp.json)`);
});

test('--user-home: a user config that cannot be read is UNKNOWN and named by its path, with no value of it', () => {
  const p = profile(kaizenCopy());
  const user = tmp();
  w(`${user}/.claude.json`, '{ "MARK-ENV": ');
  const r = run(p, ['--user-home', user]);
  assert.ok((line(r, 'engram') ?? '').startsWith(`UNKNOWN engram: cannot read ${user}/.claude.json: invalid JSON`), r.out);
  assert.equal(line(r, 'mcp-servers'), `OK mcp-servers: engram; cannot read ${user}/.claude.json (plugin servers are not listed)`, r.out);
  assert.equal(r.code, 3, r.out);
  assert.doesNotMatch(r.out + r.err, /MARK-/);
});

test('--user-home without a value, or followed by another option, exits 2', () => {
  const home = tmp();
  for (const args of [['--user-home'], ['--user-home', '--project'], ['--project', '--user-home']]) {
    const r = spawnSync(process.execPath, [DOCTOR, '--home', home, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^usage: node checks\/doctor\.mjs .*\[--user-home <dir>\]/);
    assert.equal(r.stdout, '');
  }
});

test('--user-home: a server of that home counts for presence only, with no command lookup and never BROKEN', () => {
  const p = profile(kaizenCopy());
  const user = tmp();
  saveMcp(p, { engram: undefined });
  saveServers(`${user}/.claude.json`, { engram: { command: `${user}/USER-COMMAND/engram` }, context7: { command: 'no-such-binary-' + 'zzz' }, 'chrome-qa': {} });
  // Loaded into the doctor: records each file test on a path that holds the marker.
  const spy = `${tmp()}/spy.cjs`;
  const log = `${spy}.log`;
  w(spy, [
    "const fs = require('node:fs');",
    "for (const name of ['statSync', 'lstatSync', 'existsSync', 'accessSync']) {",
    '  const real = fs[name];',
    '  fs[name] = (p, ...rest) => {',
    `    if (String(p).includes('USER-COMMAND')) fs.appendFileSync(${JSON.stringify(log)}, name + ' ' + p + '\\n');`,
    '    return real(p, ...rest);',
    '  };',
    '}',
  ].join('\n'));
  const env = { NODE_OPTIONS: `--require "${spy}"` };
  const r = run(p, ['--user-home', user], { env });
  for (const name of ['engram', 'chrome-qa', 'context7']) assert.equal(line(r, name), `OK ${name}: MCP server configured (${user}/.claude.json)`, r.out + r.err);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(log), 'no command of the user home was looked up');
  // The spy does see a lookup: the same entry in the home that is checked is looked up.
  saveMcp(p, { engram: { command: `${user}/USER-COMMAND/engram` } });
  run(p, ['--user-home', user], { env });
  assert.ok(fs.existsSync(log), 'the spy records the lookup of a --home entry');
});

test('--user-home: a required server in no file names the user home that was read', () => {
  const p = profile(kaizenCopy());
  const user = tmp();
  saveMcp(p, { engram: undefined });
  const r = run(p, ['--user-home', user]);
  assert.equal(line(r, 'engram'), `BROKEN engram: MCP server is not configured (user home read: ${user}); run the installer with --yes`, r.out);
  assert.equal(r.code, 5, r.out);
  assert.equal(line(run(p), 'engram'), 'BROKEN engram: MCP server is not configured; run the installer with --yes');
});

test('a name read from a config file is printed with each control character replaced', () => {
  const p = profile(kaizenCopy());
  fs.rmSync(EXCEPTIONS(p));
  saveMcp(p, { 'esc\u001b[2Jbel\u0007': GOOD_MCP, 'del\u007fcsi\u009b': GOOD_MCP, 'line\nOK forged: yes': GOOD_MCP });
  const target = liveLines(run(p))[0].split(' ')[1].replace(/:$/, '').slice('liveness-'.length);
  w(`${p.claude}/kaizen/liveness-owners.json`, JSON.stringify({ [target]: 'T\u001b[31mowner\nOK forged: yes' }));
  const r = run(p);
  assert.doesNotMatch(r.out, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  assert.equal(line(r, 'mcp-servers'), 'OK mcp-servers: del?csi?, engram, esc?[2Jbel?, line OK forged: yes (plugin servers are not listed)', r.out);
  assert.ok(liveLines(r).some((l) => l.includes(` liveness-${target}: `) && l.endsWith('(owner: T?[31mowner?OK forged: yes)')), r.out);
  assert.ok(!r.lines.some((l) => l.startsWith('OK forged')), r.out);
});

// ---- schedule ----
// A clone whose table holds one built function and one that waits, so the line is tried whatever the shipped table holds.
function scheduledCopy() {
  const k = kaizenCopy();
  w(`${k}/checks/schedule.json`, JSON.stringify({
    F63: { name: 'daily memory backup', every: 'day', graceHours: 48, limitSeconds: 60, kind: 'job', state: 'built', command: ['tools/daily/backup-job.mjs'] },
    F13: { name: 'weekly report', every: 'week', graceHours: 24, kind: 'report', state: 'waits' },
  }));
  return k;
}
const newHome = (p) => fs.rmSync(stateDir(p.home), { recursive: true });

test('schedule: with every built function in order the line is OK with the summary and the exit is 0', () => {
  const r = run(profile(scheduledCopy()));
  assert.equal(line(r, 'schedule'), 'OK schedule: SCHEDULE OK 1', r.out + r.err);
  assert.ok(!r.lines.some((l) => /^(NEVER|WAITS) /.test(l)), r.out);
  assert.equal(r.code, 0, r.out);
  assert.match(line(run(profile()), 'schedule') ?? '', /^OK schedule: SCHEDULE OK \d+$/);
});

test('schedule: a new home is the only failing check: BROKEN with the summary and the open lines, exit 4', () => {
  const p = profile(scheduledCopy());
  newHome(p);
  const r = run(p);
  assert.equal(line(r, 'schedule'), 'BROKEN schedule: SCHEDULE OPEN 1', r.out + r.err);
  assert.equal(r.lines[r.lines.indexOf(line(r, 'schedule')) + 1], 'NEVER F63 daily memory backup', r.out);
  assert.ok(!r.lines.some((l) => l.startsWith('WAITS ')), r.out);
  assert.deepEqual(r.lines.filter((l) => l.startsWith('BROKEN')), [line(r, 'schedule')]);
  assert.equal(r.code, 4, r.out);
});

test('schedule: an open function keeps exit 1 when another check fails hard', () => {
  const p = profile(scheduledCopy());
  newHome(p);
  fs.rmSync(`${p.claude}/agents`, { recursive: true });
  const r = run(p);
  assert.match(line(r, 'schedule') ?? '', /^BROKEN schedule: /, r.out);
  assert.equal(r.code, 1, r.out);
});

test('schedule: a missing checks/schedule.mjs, or one that cannot be loaded, is a failing doctor line and exits 1', () => {
  const k = scheduledCopy();
  const p = profile(k);
  fs.rmSync(`${k}/checks/schedule.mjs`);
  let r = run(p);
  assert.equal(line(r, 'schedule'), 'BROKEN schedule: checks/schedule.mjs is missing from the Kaizen clone', r.out + r.err);
  assert.equal(r.code, 1, r.out);
  w(`${k}/checks/schedule.mjs`, 'not a module {');
  r = run(p);
  assert.equal(line(r, 'schedule'), 'BROKEN schedule: checks/schedule.mjs cannot be loaded', r.out + r.err);
  assert.equal(r.code, 1, r.out);
});

test('schedule: a table that cannot be read is UNKNOWN, exit 3, and none of its text is printed', () => {
  const k = scheduledCopy();
  const p = profile(k);
  w(`${k}/checks/schedule.json`, '{ "secret-word": ');
  const r = run(p);
  assert.match(line(r, 'schedule') ?? '', /^UNKNOWN schedule: cannot check: cannot read the schedule table /, r.out + r.err);
  assert.ok(!r.out.includes('secret-word'), r.out);
  assert.equal(r.code, 3, r.out);
});

// ---- project store ----
const PROJECT_TOOL = `${REPO}/tools/project/project.mjs`;
const QUOTE = 'the owner asked for it in this test';
// The command refuses a worker pane, and the session that runs the tests may be one.
const HOST_SESSION = /^(KAIZEN_ROLE|KAIZEN_PANE|CLAUDE_CONFIG_DIR|GIT_\w+)$/i;
const storeOf = (home) => `${home}/.claude/kaizen/projects`;
function projectCommand(home, ...args) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !HOST_SESSION.test(k))), HOME: home, USERPROFILE: home };
  const r = spawnSync(process.execPath, [PROJECT_TOOL, ...args], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
}

// A store as the command leaves it: two projects, and in one of them a hook, a script and a skill. Made once, copied into each home.
let built;
function withStore(home = tmp()) {
  if (!built) {
    const first = tmp();
    const [alpha, beta, source] = [`${tmp()}/alpha-root`, `${tmp()}/beta-root`, tmp()];
    fs.mkdirSync(alpha);
    fs.mkdirSync(beta);
    w(`${source}/note.mjs`, 'process.exit(0);\n');
    w(`${source}/tidy.mjs`, 'process.exit(0);\n');
    w(`${source}/notes/SKILL.md`, skillText('notes'));
    projectCommand(first, 'link', '--project', alpha, '--id', 'alpha');
    projectCommand(first, 'link', '--project', beta, '--id', 'beta');
    const add = (type, name, from, ...more) => projectCommand(first, 'add', '--project', alpha, '--type', type, '--name', name, '--from', `${source}/${from}`, '--quote', QUOTE, ...more);
    add('hook', 'note', 'note.mjs', '--event', 'PreToolUse');
    add('script', 'tidy', 'tidy.mjs');
    add('skill', 'notes', 'notes');
    built = { store: storeOf(first), roots: [alpha, beta] };
  }
  fs.cpSync(built.store, storeOf(home), { recursive: true });
  return home;
}

// The doctor on a home, with the line of the store and the lines under it. A bare home is enough for that item, and much faster.
function doctorOn(p, extra = [], env = { HOME: p.home, USERPROFILE: p.home }) {
  const r = run(p, extra, { env });
  const at = r.lines.indexOf(line(r, 'project-store'));
  const rest = r.lines.slice(at + 1);
  const end = rest.findIndex((l) => /^(OK|BROKEN|UNKNOWN|MISSING) /.test(l));
  return { ...r, store: at < 0 ? [] : [r.lines[at], ...rest.slice(0, end)] };
}
const storeRun = (home) => doctorOn({ home, kaizen: REPO, bin: tmp() });
const NONE = ['OK project-store: no project hooks, scripts or skills in this home'];
const broken = (...lines) => [`BROKEN project-store: ${lines.length} problem(s) in .claude/kaizen/projects, each line below says what to do`, ...lines];
const UNKNOWN_ENTRY = (rel, kind) => `unknown ${rel} (${kind}): not recorded; move it out of the store, or delete it`;
const LEFTOVER = (rel) => `leftover ${rel}: a write stopped here; keep any old version you need from it, then delete it`;
const REDO = (id, name, state) => `item ${id} ${name.split(' ')[0]} ${name.split(' ')[1]}: ${state}; ${state === 'changed' ? 'copy out any edit worth keeping, then ' : ''}add it again, or remove it: node tools/project/project.mjs remove --id ${id} --name ${name.split(' ')[1]}`;
const minutesAgo = (file, minutes) => fs.utimesSync(file, new Date(), new Date(Date.now() - minutes * 60_000));
const junction = (target, at) => fs.symlinkSync(target, at, 'junction');

test('project-store: no store, an empty store and an empty working folder are all nothing on this machine', () => {
  const home = tmp();
  assert.deepEqual(storeRun(home).store, NONE);
  fs.mkdirSync(storeOf(home), { recursive: true });
  assert.deepEqual(storeRun(home).store, NONE);
  fs.mkdirSync(`${storeOf(home)}/.work`);
  assert.deepEqual(storeRun(home).store, NONE);
});

test('project-store: a store with a hook, a script and a skill is OK, is only read, and no path or quote of a project is printed', () => {
  const home = withStore();
  const before = snapshot(storeOf(home));
  const r = storeRun(home);
  assert.deepEqual(r.store, ['OK project-store: 2 projects, 3 items'], r.out + r.err);
  assert.equal(snapshot(storeOf(home)), before);
  // With a problem too, where the lines under it name things of the store.
  fs.appendFileSync(`${storeOf(home)}/alpha/hooks/note/note.mjs`, '// changed\n');
  const after = storeRun(home);
  assert.deepEqual(after.store, broken(REDO('alpha', 'hook note', 'changed')), after.out);
  for (const secret of [...built.roots, ...built.roots.map((p) => p.replace(/\//g, '\\')), 'alpha-root', 'beta-root', QUOTE]) assert.ok(!r.out.includes(secret) && !after.out.includes(secret), secret);
});

test('project-store: what the command leaves after removed items and a removed project is in order', () => {
  const home = withStore();
  projectCommand(home, 'remove', '--id', 'alpha', '--name', 'note');
  assert.deepEqual(storeRun(home).store, ['OK project-store: 2 projects, 2 items']);
  for (const name of ['tidy', 'notes']) projectCommand(home, 'remove', '--id', 'alpha', '--name', name);
  projectCommand(home, 'remove', '--id', 'alpha');
  assert.deepEqual(storeRun(home).store, ['OK project-store: 1 projects, 0 items']);
});

test('project-store: a store inside a git tree is named, as the store is named and through a junction, and no .git is to be deleted', () => {
  const inTree = (at) => `git: the store lies inside a git tree (${at} holds a .git), where it could be uploaded; check that nothing of the store was committed there; tools/project writes nothing while it lies in it`;
  const named = withStore();
  fs.mkdirSync(`${named}/.git`);
  const r = storeRun(named);
  assert.deepEqual(r.store, broken(inTree(path.resolve(named))), r.out + r.err);
  assert.doesNotMatch(r.store[1], /take that|away|delete|remove/);

  const tree = fs.realpathSync.native(tmp());
  fs.mkdirSync(`${tree}/.git`);
  const home = withStore();
  fs.renameSync(storeOf(home), `${tree}/kept`);
  junction(`${tree}/kept`, storeOf(home));
  assert.deepEqual(storeRun(home).store, broken(inTree(tree)));
});

test('project-store: a registry with a problem is named with its text, and the rest is not judged by it', () => {
  const home = withStore();
  const advice = '; repair or move registry.json in the store by hand';
  w(`${storeOf(home)}/registry.json`, 'not json');
  assert.deepEqual(storeRun(home).store, broken(`registry: registry.json is not JSON${advice}`));
  w(`${storeOf(home)}/registry.json`, JSON.stringify({ version: 1, projects: [{ id: 'Bad Id' }] }));
  assert.deepEqual(storeRun(home).store, broken(`registry: registry.json has another form at projects[0].id${advice}`));
});

test('project-store: a registry missing while the store holds items is one problem, and no item is called unknown', () => {
  const home = withStore();
  fs.rmSync(`${storeOf(home)}/registry.json`);
  assert.deepEqual(storeRun(home).store, broken('registry: registry.json is missing while the store holds items; put it back, or move the store away and add each item again'));
});

test('project-store: an item that is not ok is named with its project, type, name and state', () => {
  const changed = withStore();
  w(`${storeOf(changed)}/alpha/scripts/tidy/extra.txt`, 'x');
  assert.deepEqual(storeRun(changed).store, broken(REDO('alpha', 'script tidy', 'changed')));

  const missing = withStore();
  fs.rmSync(`${storeOf(missing)}/alpha/skills/notes`, { recursive: true });
  assert.deepEqual(storeRun(missing).store, broken(REDO('alpha', 'skill notes', 'missing')));

  const linked = withStore();
  const moved = `${tmp()}/moved`;
  fs.renameSync(`${storeOf(linked)}/alpha/hooks/note`, moved);
  junction(moved, `${storeOf(linked)}/alpha/hooks/note`);
  assert.deepEqual(storeRun(linked).store, broken('item alpha hook note: link; delete the link in the store by hand, then add it again'));
});

test('project-store: an entry that is not the registry, the working folder or a recorded folder is unknown', () => {
  const cases = [
    [(s) => w(`${s}/stray.txt`, 'x'), 'stray.txt', 'file'],
    [(s) => w(`${s}/gamma/hooks/x/x.mjs`, 'x'), 'gamma', 'folder'],
    [(s) => w(`${s}/alpha/notes.txt`, 'x'), 'alpha/notes.txt', 'file'],
    [(s) => w(`${s}/alpha/other/x`, 'x'), 'alpha/other', 'folder'],
    [(s) => w(`${s}/alpha/skills/extra/SKILL.md`, 'x'), 'alpha/skills/extra', 'folder'],
    [(s) => w(`${s}/beta/hooks/note/note.mjs`, 'x'), 'beta/hooks/note', 'folder'],
    [(s) => { fs.rmSync(`${s}/.work`, { recursive: true, force: true }); w(`${s}/.work`, 'x'); }, '.work', 'file'],
  ];
  for (const [make, rel, kind] of cases) {
    const home = withStore();
    make(storeOf(home));
    assert.deepEqual(storeRun(home).store, broken(UNKNOWN_ENTRY(rel, kind)), rel);
  }
});

test('project-store: a link in the store is named and not followed', () => {
  const outside = tmp();
  w(`${outside}/inside-the-target.txt`, 'x');
  const home = withStore();
  junction(outside, `${storeOf(home)}/alpha/hooks/away`);
  junction(outside, `${storeOf(home)}/elsewhere`);
  const r = storeRun(home);
  assert.deepEqual(r.store.slice().sort(), broken(UNKNOWN_ENTRY('alpha/hooks/away', 'link'), UNKNOWN_ENTRY('elsewhere', 'link')).sort(), r.out);
  assert.ok(!r.out.includes('inside-the-target'), r.out);
});

test('project-store: what a stopped write leaves is named after 10 minutes, and not while a write can be running', () => {
  const home = withStore();
  const left = ['.work/add-abc', 'registry.json.4242.tmp'];
  w(`${storeOf(home)}/.work/add-abc/note.mjs`, 'x');
  w(`${storeOf(home)}/registry.json.4242.tmp`, '{}');
  for (const rel of left) minutesAgo(`${storeOf(home)}/${rel}`, 9);
  assert.deepEqual(storeRun(home).store, ['OK project-store: 2 projects, 3 items']);
  for (const rel of left) minutesAgo(`${storeOf(home)}/${rel}`, 11);
  const r = storeRun(home);
  assert.deepEqual(r.store.slice().sort(), broken(...left.map(LEFTOVER)).sort(), r.out);
});

test('project-store: a store that cannot be read is UNKNOWN', () => {
  const home = tmp();
  w(storeOf(home), 'a file where the store folder is');
  const r = storeRun(home);
  assert.match(r.store[0] ?? '', /^UNKNOWN project-store: cannot check: ENOTDIR/, r.out + r.err);
});

test('project-store: BROKEN as the only problem of a healthy install is exit 4, and a hard failure keeps exit 1', () => {
  const p = profile();
  withStore(p.home);
  let r = doctorOn(p);
  assert.deepEqual(r.store, ['OK project-store: 2 projects, 3 items'], r.out + r.err);
  assert.equal(r.code, 0, r.out);
  w(`${storeOf(p.home)}/stray.txt`, 'x');
  r = doctorOn(p);
  assert.deepEqual(r.lines.filter((l) => l.startsWith('BROKEN')), [r.store[0]], r.out);
  assert.equal(r.code, 4, r.out);
  fs.rmSync(`${p.claude}/agents`, { recursive: true });
  assert.equal(doctorOn(p).code, 1);
});

const GIT_INSIDE = (rel) => `git: the store holds a git folder at ${rel}; its history is yours to move`;
const DEAD_LINK = ['BROKEN project-store: the store .claude/kaizen/projects is a link that leads nowhere, or lies behind one; repair the link'];
// Whether the disk takes two names that differ in letter case for one: asked in the folder itself, which may differ from its parent.
const foldsCase = (dir) => { w(`${dir}/probe-case`, 'x'); const folds = fs.existsSync(`${dir}/PROBE-CASE`); fs.rmSync(`${dir}/probe-case`); return folds; };
const rename = (from, to) => { fs.renameSync(from, `${from}-moving`); fs.renameSync(`${from}-moving`, to); };

test('project-store: a recorded name written in another case is that name where the disk takes the two for one', (t) => {
  if (!foldsCase(tmp())) return t.skip('this disk keeps the two names apart');
  for (const [dir, from, to] of [['', 'alpha', 'Alpha'], ['', 'registry.json', 'Registry.json'], ['alpha/', 'hooks', 'Hooks'], ['alpha/hooks/', 'note', 'Note'], ['', '.work', '.Work']]) {
    const home = withStore();
    fs.mkdirSync(`${storeOf(home)}/.work`, { recursive: true });
    rename(`${storeOf(home)}/${dir}${from}`, `${storeOf(home)}/${dir}${to}`);
    assert.deepEqual(storeRun(home).store, ['OK project-store: 2 projects, 3 items'], to);
  }
  const home = withStore();
  w(`${storeOf(home)}/Stray.TXT`, 'x');
  assert.deepEqual(storeRun(home).store, broken(UNKNOWN_ENTRY('Stray.TXT', 'file')), 'an unknown entry keeps its own name');
});

test('project-store: where the disk keeps two names apart, one in another case beside the recorded one is unknown', (t) => {
  const home = tmp();
  fs.mkdirSync(storeOf(home), { recursive: true });
  // NTFS takes this per folder, and only while it is empty.
  if (process.platform === 'win32') spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', path.resolve(storeOf(home)), 'enable']);
  if (foldsCase(storeOf(home))) return t.skip('no folder here keeps the two names apart');
  withStore(home);
  fs.mkdirSync(`${storeOf(home)}/Alpha`);
  w(`${storeOf(home)}/Registry.json`, 'x');
  assert.deepEqual(storeRun(home).store.slice().sort(), broken(UNKNOWN_ENTRY('Alpha', 'folder'), UNKNOWN_ENTRY('Registry.json', 'file')).sort());
});

test('project-store: a store link that leads nowhere, at the store or above it, is BROKEN and soft', () => {
  const at = tmp();
  fs.mkdirSync(`${at}/.claude/kaizen`, { recursive: true });
  junction(`${tmp()}/gone`, storeOf(at));
  assert.deepEqual(storeRun(at).store, DEAD_LINK);
  const above = tmp();
  fs.mkdirSync(`${above}/.claude`);
  junction(`${tmp()}/gone`, `${above}/.claude/kaizen`);
  assert.deepEqual(storeRun(above).store, DEAD_LINK);
  const p = profile();
  junction(`${tmp()}/gone`, storeOf(p.home));
  const r = doctorOn(p);
  assert.deepEqual(r.lines.filter((l) => l.startsWith('BROKEN')), DEAD_LINK, r.out);
  assert.equal(r.code, 4, r.out);
});

test('project-store: with --user-home the store of that folder is read, not the one of --home', () => {
  const user = withStore();
  fs.appendFileSync(`${storeOf(user)}/alpha/hooks/note/note.mjs`, '// changed\n');
  const project = { home: tmp(), kaizen: REPO, bin: tmp() };
  assert.deepEqual(doctorOn(project, ['--user-home', user]).store, broken(REDO('alpha', 'hook note', 'changed')));
  assert.deepEqual(doctorOn({ ...project, home: user }, ['--user-home', tmp()]).store, NONE);
});

test('the README gives the doctor of a project-scope install the user home, and the liveness check not', () => {
  const lines = fs.readFileSync(`${REPO}/README.md`, 'utf8').split(/\r?\n/).filter((l) => l.includes('--home "<project>"'));
  assert.equal(lines.length, 2);
  for (const l of lines) assert.match(l, /--user-home "\$HOME"/);
  assert.match(lines[0], /to the doctor command only/);
  assert.ok(!lines.some((l) => /liveness\.mjs[^\n]*--user-home/.test(l)));
});

test('project-store: a .git in a recorded project or type folder is told once, and nobody is told to delete it', () => {
  for (const rel of ['alpha/.git', 'alpha/hooks/.git', 'beta/.git']) {
    const home = withStore();
    fs.mkdirSync(`${storeOf(home)}/${rel}`, { recursive: true });
    assert.deepEqual(storeRun(home).store, broken(GIT_INSIDE(rel)), rel);
  }
  const top = withStore();
  fs.mkdirSync(`${storeOf(top)}/.git`);
  const { store } = storeRun(top);
  assert.equal(store.length, 2, store.join('\n'));
  assert.match(store[1], /^git: the store lies inside a git tree /);
});

// What a running write can leave for a moment: an item gone, one half changed, what was moved aside, a folder not recorded yet. The
// stray file is made by no write.
function inFlight(home = withStore()) {
  const s = storeOf(home);
  fs.rmSync(`${s}/alpha/skills/notes`, { recursive: true });
  w(`${s}/alpha/scripts/tidy/extra.txt`, 'x');
  w(`${s}/.work/add-abc.old/note.mjs`, 'x');
  minutesAgo(`${s}/.work/add-abc.old`, 11);
  w(`${s}/alpha/hooks/other/other.mjs`, 'x');
  w(`${s}/stray.txt`, 'x');
  return home;
}
const STAYS = UNKNOWN_ENTRY('stray.txt', 'file');
const ALL_IN_FLIGHT = [
  REDO('alpha', 'script tidy', 'changed'), REDO('alpha', 'skill notes', 'missing'), LEFTOVER('.work/add-abc.old'),
  UNKNOWN_ENTRY('alpha/hooks/other', 'folder'), STAYS,
];

test('project-store: while the lock of a write is under 10 minutes old, what that write can cause is left out', () => {
  const home = inFlight();
  const lock = `${storeOf(home)}/.work/queue.lock`;
  w(lock, 'x');
  minutesAgo(lock, 9);
  assert.deepEqual(storeRun(home).store, broken(STAYS));
  minutesAgo(lock, 11);
  assert.deepEqual(storeRun(home).store.slice().sort(), broken(...ALL_IN_FLIGHT, LEFTOVER('.work/queue.lock')).sort());
});

test('project-store: a write that ends or starts while the store is walked is seen', () => {
  // The lock goes, or comes, when the doctor reads the registry: between its two looks.
  const atRegistry = (act) => `--import data:text/javascript,${encodeURIComponent(`import fs from 'node:fs';
const real = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  if (process.argv[1].endsWith('doctor.mjs') && String(file).endsWith('registry.json')) ${act};
  return real(file, ...rest);
};`)}`;
  for (const [name, locked, act] of [['ends', true, 'fs.rmSync(process.env.LOCK, { force: true })'], ['starts', false, "fs.writeFileSync(process.env.LOCK, 'x')"]]) {
    const home = inFlight();
    const lock = `${storeOf(home)}/.work/queue.lock`;
    if (locked) w(lock, 'x');
    const r = run({ home, kaizen: REPO, bin: tmp() }, [], { env: { HOME: home, USERPROFILE: home, LOCK: lock, NODE_OPTIONS: atRegistry(act) } });
    assert.equal(fs.existsSync(lock), !locked, `${name}: the lock was not touched as meant`);
    assert.equal(line(r, 'project-store'), broken(STAYS)[0], `${name}: ${r.out}${r.err}`);
  }
});

test('project-store: a lock behind a link in the place of the working folder counts for nothing', () => {
  const outside = tmp();
  w(`${outside}/queue.lock`, 'x');
  const home = withStore();
  fs.rmSync(`${storeOf(home)}/alpha/skills/notes`, { recursive: true });
  fs.rmSync(`${storeOf(home)}/.work`, { recursive: true, force: true });
  junction(outside, `${storeOf(home)}/.work`);
  assert.deepEqual(storeRun(home).store.slice().sort(), broken(REDO('alpha', 'skill notes', 'missing'), UNKNOWN_ENTRY('.work', 'link')).sort());
});

test('project-store: a lost registry is named when a link stands for the only type folder', () => {
  const outside = tmp();
  w(`${outside}/note/note.mjs`, 'x');
  const home = tmp();
  fs.mkdirSync(`${storeOf(home)}/alpha`, { recursive: true });
  junction(outside, `${storeOf(home)}/alpha/hooks`);
  assert.deepEqual(storeRun(home).store, broken('registry: registry.json is missing while the store holds items; put it back, or move the store away and add each item again'));
});

test('project-store: a stray file with no registry, and a recorded name under another type, are unknown', () => {
  const bare = tmp();
  w(`${storeOf(bare)}/stray.txt`, 'x');
  assert.deepEqual(storeRun(bare).store, broken(UNKNOWN_ENTRY('stray.txt', 'file')));
  const home = withStore();
  w(`${storeOf(home)}/alpha/scripts/note/note.mjs`, 'x');
  assert.deepEqual(storeRun(home).store, broken(UNKNOWN_ENTRY('alpha/scripts/note', 'folder')));
});

test('project-store: a link in the place of a project, a type or the working folder is not followed', () => {
  for (const rel of ['beta', 'beta/hooks', '.work']) {
    const outside = tmp();
    w(`${outside}/inside.txt`, 'x');
    minutesAgo(`${outside}/inside.txt`, 11);
    const home = withStore();
    const at = `${storeOf(home)}/${rel}`;
    fs.rmSync(at, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(at), { recursive: true });
    junction(outside, at);
    assert.deepEqual(storeRun(home).store, broken(UNKNOWN_ENTRY(rel, 'link')), rel);
  }
});

test('project-store: a recorded root that is gone is not reported', () => {
  const home = withStore();
  const file = `${storeOf(home)}/registry.json`;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const p of data.projects) p.roots = [path.resolve(tmp(), 'gone')];
  w(file, JSON.stringify(data));
  assert.deepEqual(storeRun(home).store, ['OK project-store: 2 projects, 3 items']);
});

test('project-store: the store is the one of --home, not the one of the user who runs the doctor', () => {
  const host = withStore();
  assert.deepEqual(doctorOn({ home: tmp(), kaizen: REPO, bin: tmp() }, [], { HOME: host, USERPROFILE: host }).store, NONE);
});

test('project-store: a bad registry, a git tree and an old leftover are told together', () => {
  const home = withStore();
  w(`${storeOf(home)}/registry.json`, 'not json');
  fs.mkdirSync(`${home}/.git`);
  w(`${storeOf(home)}/.work/add-abc/x`, 'x');
  minutesAgo(`${storeOf(home)}/.work/add-abc`, 11);
  assert.deepEqual(storeRun(home).store.slice(1).map((l) => l.split(/[: ]/)[0]), ['registry', 'git', 'leftover']);
});

test('project-store: a registry lost beside nothing but a script is named', () => {
  const home = tmp();
  w(`${storeOf(home)}/alpha/scripts/tidy/tidy.mjs`, 'x');
  assert.match(storeRun(home).store[1] ?? '', /^registry: registry\.json is missing/);
});

test('the texts that say what exit 4 means name the project store', () => {
  const read = (file) => fs.readFileSync(`${REPO}/${file}`, 'utf8').replace(/\r\n/g, '\n');
  const sentence = (file, start) => read(file).split('\n').find((l) => l.startsWith(start)) ?? '';
  const comment = (file, from, to) => read(file).split('\n').filter((l) => /^\s*\/\//.test(l)).map((l) => l.replace(/^\s*\/\/\s*/, '')).join(' ').split(from)[1]?.split(to)[0] ?? '';
  assert.match(comment('checks/doctor.mjs', 'Exit:', 'usage error'), /else 4 when [^.]*project-store/);
  assert.match(comment('checks/doctor.mjs', '5: a required external tool is absent and nothing else', 'installer accepts it'), /4: only [^.]*project store/);
  assert.match(comment('tools/install/install.mjs', 'exit 4 means', 'Exit 5'), /the schedule or the project store/);
  assert.match(sentence('checks/README.md', '`doctor.mjs` runs `liveness.mjs`'), /exit 4 when only [^(]*project store/);
  assert.match(sentence('README.md', '- Doctor: healthy'), /Exit 4 means[^.]*`project-store`/);
  assert.match(sentence('README.md', 'One line per item:'), /`4` when[^,]*`project-store`/);
  assert.match(sentence('tools/install/README.md', 'The installer runs `checks/doctor.mjs`'), /4: only [^)]*the schedule or the project store/);
  assert.match(sentence('catalog/tools.md', '| `doctor` |'), /\b4 only start-context, liveness, schedule or project-store BROKEN, 5 only required external tools missing \(those four aside\)/);
});
