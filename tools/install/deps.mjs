#!/usr/bin/env node
// External tools layer: reads tools/install/deps.json and plans, installs and verifies the tools Kaizen needs, through their
// official channels (npm, a pinned GitHub release checked against its checksums, or a printed manual step). No dependencies.
//
// Usage: node tools/install/deps.mjs --rollback-plan <external-tools.json>   prints the undo commands of one install run; runs none.
//
// Nothing here runs unless the installer's gate opens it (layerFor): a test never reaches the real runner. Logins, tokens and
// secrets are never read or written: they stay printed manual steps. Nothing is elevated.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveBin } from '../codex-audit/codex-audit.mjs';

export const MANIFEST = fileURLToPath(new URL('./deps.json', import.meta.url));
const TIERS = ['required', 'recommended', 'optional'];
const CHANNELS = ['winget', 'npm', 'github-release', 'manual'];
const PLATFORMS = ['win32', 'linux'];
const TOKEN = /^[A-Za-z0-9@._:/=+{}-]+$/;
const FILE_NAME = /^[A-Za-z0-9._-]+$/;
const REPO_NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const TOOL_NAME = /^[a-z0-9-]+$/;
const XYZ = /^\d+\.\d+\.\d+$/;
const PIN = /^\d+\.\d+\.\d+(\.\d+)?$/;
const SECRET_KEY = /token|secret|passw|apikey|api_key|credential/i;
// A resolved path that reaches a command line must not carry a character a shell would act on.
const UNSAFE_PATH = /["%^&|<>]/;
const T = { check: 30000, download: 300000, install: 900000, mcp: 120000 };
const NPM_PACKAGE = /^(@[a-z0-9._-]+\/)?[a-z0-9._][a-z0-9._-]*$/;
const EMPTY_LOCAL = { add: [], skip: [], values: {} };

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isString = (v) => typeof v === 'string' && v !== '';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fwd = (p) => p.replace(/\\/g, '/');

// ---- versions ----
const parts = (v) => v.split('.').slice(0, 3).map(Number);
const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
export const versionOf = (text) => /\d+\.\d+\.\d+/.exec(text ?? '')?.[0] ?? null;
// True when a version satisfies a check: `min`, or `ranges` of [low, high) pairs (high null = open).
export function meets(check, version) {
  const v = parts(version);
  if (check.ranges) return check.ranges.some(([lo, hi]) => cmp(v, parts(lo)) >= 0 && (hi === null || cmp(v, parts(hi)) < 0));
  return cmp(v, parts(check.min)) >= 0;
}

// ---- manifest ----
const fail = (name, why) => { throw new Error(`deps.json: ${name ? `${name}: ` : ''}${why}`); };

function argvOk(name, argv, what, placeholders) {
  if (!Array.isArray(argv) || !argv.length || !argv.every(isString)) fail(name, `${what} must be a non-empty list of strings`);
  for (const t of argv) {
    if (!TOKEN.test(t)) fail(name, `${what} token "${t}" has a forbidden character`);
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) fail(name, `${what} token "${t}" is a url`);
    if (/[{}]/.test(t.replace(/\{(\w+)\}/g, (m, p) => (placeholders.includes(p) ? '' : m)))) fail(name, `${what} token "${t}" has an unknown placeholder`);
  }
}

// Any key that names a url, or any text that starts with a scheme, is a download source the manifest must not carry.
function noUrl(name, v) {
  if (isString(v) && /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) fail(name, `url field "${v}"`);
  if (Array.isArray(v)) v.forEach((x) => noUrl(name, x));
  else if (isObject(v)) for (const [k, x] of Object.entries(v)) { if (/url/i.test(k)) fail(name, `url field ${k}`); noUrl(name, x); }
}

function checkOk(name, c) {
  if (!isObject(c)) fail(name, 'missing field check');
  if (c.mcp !== undefined) { if (!isString(c.mcp)) fail(name, 'check mcp must be a name'); return; }
  argvOk(name, c.argv, 'check argv', []);
  if ((c.min === undefined) === (c.ranges === undefined)) fail(name, 'check needs exactly one of min or ranges');
  if (c.min !== undefined && !XYZ.test(c.min)) fail(name, 'check min is not x.y.z');
  if (c.ranges !== undefined && !(Array.isArray(c.ranges) && c.ranges.length && c.ranges.every((r) => Array.isArray(r) && r.length === 2 && XYZ.test(r[0]) && (r[1] === null || XYZ.test(r[1]))))) fail(name, 'check ranges must be [low, high) pairs');
}

function installOk(name, platform, e, pinned) {
  const at = `${name}: ${platform}`;
  if (!isObject(e)) fail(at, 'install entry must be an object');
  if (!CHANNELS.includes(e.channel)) fail(name, `unknown channel ${e.channel}`);
  const need = (k) => { if (!isString(e[k])) fail(at, `missing field ${k}`); };
  if (e.channel === 'manual') {
    if (!Array.isArray(e.steps) || !e.steps.length || !e.steps.every(isString)) fail(at, 'missing field steps');
    return;
  }
  if (e.channel === 'github-release') {
    for (const k of ['repo', 'tag', 'asset', 'checksums', 'bin', 'arch']) need(k);
    if (!REPO_NAME.test(e.repo)) fail(at, 'repo is not <owner>/<name>');
    for (const k of ['asset', 'checksums', 'bin']) if (!FILE_NAME.test(e[k])) fail(at, `${k} has a forbidden character`);
    if (e.tag !== `v${pinned}`) fail(at, `tag must be v${pinned}`);
    if (e.arch !== 'x64') fail(at, 'arch must be x64');
    return;
  }
  argvOk(at, e.argv, 'install argv', []);
  if (!e.argv.some((t) => t === pinned || t.endsWith(`@${pinned}`))) fail(at, `install argv does not carry the pin ${pinned}`);
  if (e.channel === 'winget' && !(e.argv.includes('--scope') && e.argv[e.argv.indexOf('--scope') + 1] === 'user')) fail(at, 'winget needs --scope user');
}

function toolOk(t) {
  if (!isObject(t) || !isString(t.name) || !TOOL_NAME.test(t.name)) fail(null, 'every tool needs a name');
  const n = t.name;
  for (const k of ['tier', 'why', 'check', 'install']) if (t[k] === undefined) fail(n, `missing field ${k}`);
  if (!isString(t.why)) fail(n, 'missing field why');
  if (!TIERS.includes(t.tier)) fail(n, `unknown tier ${t.tier}`);
  if (t.tier !== 'required' && !isString(t.fallback)) fail(n, 'missing field fallback');
  if (t.tier === 'required' && t.fallback !== undefined) fail(n, 'a required tool has no fallback');
  noUrl(n, t);
  checkOk(n, t.check);
  if (!isObject(t.install) || !Object.keys(t.install).length || !Object.keys(t.install).every((k) => PLATFORMS.includes(k))) fail(n, 'install needs win32 and/or linux entries');
  const needsPin = Object.values(t.install).some((e) => e?.channel !== 'manual');
  if (needsPin && t.pinned === undefined) fail(n, 'missing field pinned');
  if (t.pinned !== undefined) {
    if (!PIN.test(t.pinned)) fail(n, `pinned "${t.pinned}" is not x.y.z or x.y.z.w`);
    if (t.check.mcp === undefined && !meets(t.check, t.pinned)) fail(n, `pinned ${t.pinned} is below the minimum`);
  }
  for (const [platform, e] of Object.entries(t.install)) installOk(n, platform, e, t.pinned);
  if (t.configure !== undefined) {
    const m = t.configure.mcp;
    if (!isObject(m) || !TOOL_NAME.test(m.name ?? '')) fail(n, 'configure needs mcp.name');
    argvOk(n, m.argv, 'configure argv', ['bin', 'npmroot']);
  }
  if (t.verify !== undefined) argvOk(n, t.verify.argv, 'verify argv', []);
  if (t.doctor !== undefined) {
    const d = t.doctor;
    if (!isObject(d) || !(isString(d.mcp) || isString(d.bin) || d.node === true)) fail(n, 'doctor must be {mcp}, {bin} or {node}');
  }
  if (t.manual !== undefined && !(Array.isArray(t.manual) && t.manual.every(isString))) fail(n, 'manual must be a list of steps');
}

// Throws an Error with the reason when the manifest is not usable; returns it otherwise.
export function validateManifest(m) {
  if (!isObject(m) || !Array.isArray(m.tools) || !m.tools.length) fail(null, 'tools must be a non-empty list');
  const seen = new Set();
  for (const t of m.tools) {
    toolOk(t);
    if (seen.has(t.name)) fail(null, `duplicate name ${t.name}`);
    seen.add(t.name);
  }
  if (m.tools.find((t) => t.name === 'engram')?.tier !== 'required') fail(null, 'engram must be a required tool');
  return m;
}

export function loadManifest(file = MANIFEST) {
  let m;
  try { m = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { throw new Error('deps.json cannot be read or parsed'); }
  return validateManifest(m);
}

// ---- overlay values (deps.local.json) ----
const bad = (why) => { throw new Error(`deps.local.json: ${why}`); };

// The owner's selection and values: `add` (optional tools to install too), `skip` (non-required tools to leave out) and `values`
// (strings that reach printed manual steps only). Throws before anything is written.
export function readLocal(dir, manifest) {
  const file = path.join(dir, 'deps.local.json');
  if (!fs.existsSync(file)) return clone(EMPTY_LOCAL);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { bad(`cannot be read (${e.code ?? 'error'})`); }
  let l;
  try { l = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { bad('is not valid JSON'); }
  if (!isObject(l) || !Object.keys(l).every((k) => ['add', 'skip', 'values'].includes(k))) bad('must be an object with add, skip and values only');
  const out = { add: l.add ?? [], skip: l.skip ?? [], values: l.values ?? {} };
  const known = (n) => manifest.tools.find((t) => t.name === n) ?? bad(`unknown tool name ${String(n).slice(0, 40)}`);
  for (const k of ['add', 'skip']) if (!Array.isArray(out[k]) || !out[k].every((n) => typeof n === 'string')) bad(`${k} must be a list of names`);
  for (const n of out.add) if (known(n).tier !== 'optional') bad(`add accepts optional tools only (${n})`);
  for (const n of out.skip) if (known(n).tier === 'required') bad(`a required tool cannot be skipped (${n})`);
  if (!isObject(out.values)) bad('values must be an object');
  for (const [n, v] of Object.entries(out.values)) {
    known(n);
    if (!isObject(v)) bad(`values.${n} must be an object`);
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) bad(`values.${n} has a key that looks like a secret`);
      if (typeof x !== 'string') bad(`values.${n}.${k} must be a string`);
    }
  }
  return out;
}
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---- physical containment: every write of this layer stays inside the real home ----
// The real path of the deepest existing ancestor (links and junctions resolved), with the missing tail appended.
function real(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...tail); } catch { /* not created yet, or a link that leads nowhere */ }
    // A path that exists but does not resolve (a dangling link or junction) is not "not created yet": a write could create what it points to.
    if (fs.lstatSync(cur, { throwIfNoEntry: false })) throw new Error(`${fwd(cur)} does not resolve, refused`);
    const up = path.dirname(cur);
    if (up === cur) return path.join(cur, ...tail);
    tail.unshift(path.basename(cur));
    cur = up;
  }
}
const within = (root, p) => {
  try { const r = path.relative(real(root), real(p)); return r === '' || !(r.startsWith('..') || path.isAbsolute(r)); } catch { return false; }
};

// The only way this layer writes: each call refuses a path whose real location is outside the home.
function writer(home) {
  const ok = (p) => { if (!within(home, p)) throw new Error(`${fwd(p)} is outside the home, refused`); return p; };
  return {
    mkdir: (p) => fs.mkdirSync(ok(p), { recursive: true }),
    write: (p, text) => { fs.mkdirSync(path.dirname(ok(p)), { recursive: true }); fs.writeFileSync(p, text); },
    append: (p, text) => fs.appendFileSync(ok(p), text),
    copy: (from, to) => fs.copyFileSync(from, ok(to)),
    rm: (p) => fs.rmSync(ok(p), { recursive: true, force: true }),
    ok,
  };
}

// ---- runners ----
// A runner answers `run(argv, { timeout, cwd }) -> { status, stdout, stderr }`; status 127 = could not start, 124 = timed out.
// Real: an .exe or POSIX binary is spawned without a shell; a Windows .cmd shim goes through the shell with every argument
// double-quoted, which the argv charset and the unsafe-path refusal make safe.
export function realRunner(home, env = process.env) {
  const localBin = path.join(home, '.local', 'bin');
  const runEnv = { ...env, PATH: [localBin, env.PATH ?? env.Path ?? ''].join(path.delimiter) };
  delete runEnv.Path;
  return (argv, { timeout = T.check, cwd } = {}) => {
    const [cmd, ...args] = argv;
    const bin = resolveBin(cmd, runEnv);
    if (!bin) return { status: 127, stdout: '', stderr: `${cmd} not found` };
    const shim = /\.(cmd|bat)$/i.test(bin);
    if (shim && args.some((a) => a.includes('"'))) return { status: 126, stdout: '', stderr: 'argument with a quote refused' };
    // cmd.exe expands %VAR% and acts on the other characters even inside the quotes around the shim path.
    if (shim && UNSAFE_PATH.test(bin)) return { status: 126, stdout: '', stderr: 'shim path with an unsafe character refused' };
    const r = spawnSync(shim ? `"${bin}"` : bin, shim ? args.map((a) => `"${a}"`) : args, { encoding: 'utf8', timeout, cwd, env: runEnv, shell: shim, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });
    if (r.error) return { status: r.error.code === 'ETIMEDOUT' ? 124 : 127, stdout: '', stderr: r.error.code ?? 'error' };
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
}

// Tests only: every command is answered from `fake.results` (argv joined by one space; a list answers in turn, the last one
// repeating; an unlisted argv answers 127). `write` creates files, always through the home guard.
export function fakeRunner(fake) {
  const turns = new Map();
  const io = writer(fake.home);
  const run = (argv) => {
    const key = argv.join(' ');
    run.calls.push(key);
    try { if (fake.log) io.append(fake.log, `${key}\n`); } catch (e) { return { status: 126, stdout: '', stderr: e.message }; }
    let r = fake.results[key];
    if (Array.isArray(r)) {
      const n = turns.get(key) ?? 0;
      turns.set(key, n + 1);
      r = r[Math.min(n, r.length - 1)];
    }
    if (!r) return { status: 127, stdout: '', stderr: 'not found' };
    try {
      for (const [rel, text] of Object.entries(r.write ?? {})) io.write(io.ok(path.resolve(fake.home, rel)), text);
    } catch (e) {
      return { status: 126, stdout: '', stderr: e.message };
    }
    return { status: r.status ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  run.calls = [];
  return run;
}

// ---- MCP entries of the user config ----
const claudeJson = (home) => path.join(home, '.claude.json');
// The mcpServers of <home>/.claude.json, read only; {} when the file does not exist.
function servers(home) {
  let text;
  try { text = fs.readFileSync(claudeJson(home), 'utf8').replace(/^\uFEFF/, ''); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error('cannot read .claude.json'); }
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('cannot read .claude.json: invalid JSON'); }
  return isObject(j?.mcpServers) ? j.mcpServers : {};
}
const entrySha = (home, name) => { const e = servers(home)[name]; return e === undefined ? null : sha256(JSON.stringify(e)); };

// ---- plan ----
const selected = (manifest, local) => manifest.tools.filter((t) => (t.tier !== 'optional' || local.add.includes(t.name)) && !(t.tier !== 'required' && local.skip.includes(t.name)));
const binDir = (home) => path.join(home, '.local', 'bin');
export const workDir = (home, name) => path.join(home, '.kaizen-deps', name);
const quote = (t) => (/\s/.test(t) ? `"${t}"` : t);
const cmdLine = (argv) => argv.map(quote).join(' ');
const releaseBase = (e) => `https://github.com/${e.repo}/releases/download/${e.tag}`;
// The curl calls of a release download; relative names, run inside the work folder.
const curlArgv = (file, base) => ['curl', '-fsSL', '--max-time', '300', '-o', file, `${base}/${file}`];
// The extractor of a release asset. From Git Bash the first `tar` on PATH is GNU tar, which cannot read a .zip, so Windows runs its
// own bsdtar by path (it reads both zip and tar.gz); elsewhere the PATH tar is fine.
const tarBin = (platform, env) => (platform === 'win32' ? path.win32.join(env?.SystemRoot ?? env?.SYSTEMROOT ?? 'C' + ':\\Windows', 'System32', 'tar.exe') : 'tar');
const extractArgv = (e, platform, env) => [tarBin(platform, env), '-xf', e.asset, '-C', 'x'];
const releaseCommand = (e, home, platform, env) => [cmdLine(curlArgv(e.asset, releaseBase(e))), cmdLine(curlArgv(e.checksums, releaseBase(e))), 'check sha256',
  cmdLine(extractArgv(e, platform, env)), `copy ${e.bin} to ${binDir(home)}`].join('; ');

// The manual steps of a tool: its install steps when it is missing and installed by hand, then its own manual steps. A step with
// {key} is printed only when the overlay gave that key.
function manualLines(tool, steps, values) {
  const own = values[tool.name] ?? {};
  return [...steps, ...(tool.manual ?? [])].flatMap((s) => {
    const keys = [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    return keys.every((k) => Object.hasOwn(own, k)) ? [`manual ${tool.name}: ${s.replace(/\{(\w+)\}/g, (_, k) => own[k])}`] : [];
  });
}

// Read-only: runs only the checks, `npm root -g` and nothing that writes. Returns { items, lines, manual }; `lines` ends with
// the manual lines.
export function planTools({ manifest, local = EMPTY_LOCAL, platform, arch, home, run, env = process.env }) {
  const localBin = binDir(home);
  const binEnv = { ...env, PATH: [localBin, env.PATH ?? env.Path ?? ''].join(path.delimiter) };
  let known;
  const entries = () => (known ??= servers(home));
  let npmRoot;
  const npmroot = () => {
    if (npmRoot === undefined) {
      const r = run(['npm', 'root', '-g'], { timeout: T.check });
      npmRoot = r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0] : '';
    }
    if (!npmRoot) throw new Error('npm root -g failed');
    return npmRoot;
  };

  const probe = (t) => {
    if (t.check.mcp) return { ok: Object.hasOwn(entries(), t.check.mcp), have: null };
    const r = run(t.check.argv, { timeout: T.check });
    const have = r.status === 0 ? versionOf(r.stdout) : null;
    return { ok: have !== null && meets(t.check, have), have };
  };

  // The binary {bin} stands for: where a release is about to land, else where the tool is found.
  const binaryOf = (t, item) => {
    const e = item.entry;
    const fresh = item.action === 'install' || item.action === 'upgrade';
    return e?.channel === 'github-release' && fresh ? path.join(localBin, e.bin)
      : resolveBin(e?.bin ?? t.check.argv?.[0] ?? t.name, binEnv) ?? path.join(localBin, e?.bin ?? t.name);
  };
  const fill = (token, binary) => token.replace(/\{(bin|npmroot)\}/g, (_, k) => (k === 'bin' ? binary() : npmroot()));

  // True when the user's entry is not what `claude mcp add` would store for this tool. A token built from a placeholder is a
  // path, and Windows names one file in any case and with either separator. The npm global root is asked for only when nothing
  // else already tells the entries apart; when it cannot be read, nothing is claimed.
  const differs = (entry, template, binary) => {
    if (!isObject(entry) || (entry.type ?? 'stdio') !== 'stdio' || Object.keys(entry.env ?? {}).length || !Array.isArray(entry.args ?? [])) return true;
    const have = [entry.command, ...(entry.args ?? [])];
    if (have.length !== template.length || !have.every(isString)) return true;
    const spell = (p) => (platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p);
    const same = (i, want) => (/\{\w+\}/.test(template[i]) ? spell(have[i]) === spell(want) : have[i] === want);
    const rooted = (x) => x.includes('{npmroot}');
    const known = template.every((x, i) => (rooted(x) ? spell(have[i]).endsWith(spell(x.replace('{npmroot}', ''))) : same(i, fill(x, binary))));
    if (!known) return true;
    try { return !template.every((x, i) => !rooted(x) || same(i, fill(x, binary))); } catch { return false; }
  };

  const items = [];
  const main = [];
  const manual = [];
  for (const t of selected(manifest, local)) {
    const item = { name: t.name, tier: t.tier, tool: t, action: 'present', have: null, entry: t.install[platform], configure: null, verify: null, lines: {}, work: false };
    items.push(item);
    const { ok, have } = probe(t);
    item.have = have;
    const e = item.entry;
    const wantsEntry = t.configure !== undefined && !Object.hasOwn(entries(), t.configure.mcp.name);
    if (ok) item.lines.head = `present ${t.name} ${have ?? 'mcp'}`;
    else if (e === undefined) Object.assign(item, { action: 'unsupported', reason: `no install entry for ${platform}` });
    else if (e.channel === 'github-release' && e.arch !== arch) Object.assign(item, { action: 'unsupported', reason: `no release for ${arch}` });
    else if (e.channel === 'manual') Object.assign(item, { action: 'manual' });
    else item.action = have === null ? 'install' : 'upgrade';

    if (item.action === 'install' || item.action === 'upgrade') {
      const how = e.channel === 'github-release' ? releaseCommand(e, home, platform, env) : cmdLine(e.argv);
      item.lines.head = item.action === 'install' ? `install ${t.name}: ${how}` : `upgrade ${t.name} ${have} -> ${t.pinned}: ${how}`;
    } else if (item.action === 'manual') item.lines.head = `install ${t.name}: manual (see the manual lines below)`;
    else if (item.action === 'unsupported') item.lines.head = `unsupported ${t.name}: ${item.reason}`;

    // Configure runs for a tool that is (or will be) installed and has no user-scope entry; an existing entry is the owner's and is never replaced.
    if (wantsEntry && ['present', 'install', 'upgrade'].includes(item.action)) {
      try {
        const binary = binaryOf(t, item);
        const safe = (p) => { if (UNSAFE_PATH.test(p)) throw new Error('a path has a forbidden character'); return p; };
        const argv = t.configure.mcp.argv.map((x) => x.replace(/\{(bin|npmroot)\}/g, (_, k) => safe(k === 'bin' ? binary : npmroot())));
        item.configure = ['claude', 'mcp', 'add', '-s', 'user', t.configure.mcp.name, '--', ...argv];
        item.lines.configure = `configure ${t.name}: ${cmdLine(item.configure)}`;
      } catch (err) {
        Object.assign(item, { action: 'unsupported', reason: err.message });
        item.lines.head = `unsupported ${t.name}: ${err.message}`;
      }
    }
    item.work = item.action !== 'present' || item.configure !== null;
    if (item.work && item.action !== 'unsupported' && item.action !== 'manual') {
      item.verify = t.verify?.argv ?? (t.check.argv ?? null);
      item.lines.verify = `verify ${t.name}: ${item.verify ? cmdLine(item.verify) : `${t.check.mcp} entry in .claude.json`}`;
    }
    main.push(...['head', 'configure', 'verify'].flatMap((k) => item.lines[k] ?? []));
    item.manual = manualLines(t, item.action === 'manual' ? e.steps : [], local.values);
    // The owner's entry is never replaced; a different one is only named, so no command, argument or environment is printed.
    if (t.configure !== undefined && !wantsEntry && ['present', 'install', 'upgrade'].includes(item.action)
      && differs(entries()[t.configure.mcp.name], t.configure.mcp.argv, () => binaryOf(t, item))) {
      item.manual.unshift(`manual ${t.name}: the MCP entry is not the one deps.json would write; it is kept as it is`);
    }
    manual.push(...item.manual);
  }
  return { items, lines: [...main, ...manual], manual };
}

// ---- user Path (Windows) ----
const REG_KEY = 'HKCU\\Environment';
// {raw, kind} of the Path value in `reg query` output (the raw text, `%VAR%` entries unexpanded), or null when it has none.
export function parsePathValue(stdout) {
  const m = /^\s+Path {4}(REG_SZ|REG_EXPAND_SZ)(?: {4}(.*))?$/im.exec(stdout ?? '');
  return m ? { raw: m[2] ?? '', kind: m[1].toUpperCase() } : null;
}
// `%NAME%` in a raw Path entry stands for that variable of the run's environment (the name is case-insensitive).
const expand = (text, env) => text.replace(/%([^%;]+)%/g, (m, name) => { const k = Object.keys(env).find((x) => x.toLowerCase() === name.toLowerCase()); return k === undefined ? m : env[k]; });
const sameDir = (a, b) => { const n = (p) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase(); return n(a) === n(b); };

// The user Path value as { raw, kind }, or null when there is none. A failed read stops: the value is never rewritten from a guess.
function readUserPath(run) {
  const q = run(['reg', 'query', REG_KEY, '/v', 'Path'], { timeout: T.check });
  if (q.status === 0) {
    const v = parsePathValue(q.stdout);
    if (!v) throw new Error('cannot read the user Path');
    return v;
  }
  // The message of a missing value depends on the language of Windows: absent means the key lists fine and holds no Path.
  const all = run(['reg', 'query', REG_KEY], { timeout: T.check });
  if (all.status !== 0 || parsePathValue(all.stdout)) throw new Error('cannot read the user Path');
  return null;
}

// Appends `folder` to the user Path when it is not there: the raw value is read from the registry, its kind (REG_SZ or
// REG_EXPAND_SZ) is kept, an absent value becomes REG_EXPAND_SZ, and the old raw value is saved in the backup folder first. Returns
// { before, after, backup } (before 'absent' when there was no value), or null when nothing changed.
export function ensureUserPath(ctx, folder) {
  const { run } = ctx;
  if (UNSAFE_PATH.test(folder) || folder.includes(';')) throw new Error('a path has a forbidden character');
  const before = readUserPath(run);
  if (before?.raw.split(';').some((e) => e && sameDir(expand(e, ctx.env ?? {}), folder))) return null;
  const raw = before === null || before.raw === '' ? folder : `${before.raw}${before.raw.endsWith(';') ? '' : ';'}${folder}`;
  const after = { raw, kind: before?.kind ?? 'REG_EXPAND_SZ' };
  const backup = path.join(ctx.backupDir, 'external', 'user-path.json');
  writer(ctx.home).write(backup, `${JSON.stringify({ before: before ?? 'absent' }, null, 2)}\n`);
  const w = run(['reg', 'add', REG_KEY, '/v', 'Path', '/t', after.kind, '/d', after.raw, '/f'], { timeout: T.check });
  if (w.status !== 0) throw new Error(`reg add failed (${why(w)})`);
  return { before: before ?? 'absent', after, backup: fwd(backup) };
}

// ---- apply ----
// The first file called `name` in a folder tree, or null.
const find = (dir, name) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const hit = e.isDirectory() ? find(p, name) : e.name === name ? p : null;
    if (hit) return hit;
  }
  return null;
};
const why = (r) => (r.status === 124 ? 'timed out' : r.status === 127 ? 'could not start' : `exit ${r.status}`);
// The version npm reports for a global package (read only), or null.
const npmVersion = (run, pkg) => {
  const r = run(['npm', 'ls', '-g', '--depth=0', '--json', pkg], { timeout: T.check });
  try { return r.status === 0 ? JSON.parse(r.stdout).dependencies?.[pkg]?.version ?? null : null; } catch { return null; }
};
// npm package name of an install argv: the token that carries the pin, without it.
const packageOf = (argv, pinned) => argv.find((t) => t.endsWith(`@${pinned}`))?.slice(0, -(pinned.length + 1)) ?? null;

// Runs the plan: per tool, in manifest order and independently, install (binary missing or older), configure (MCP entry absent)
// and verify (after either). A failed recommended or optional tool is reported and the run goes on; a failed required tool stops
// the remaining tools. Returns { lines, manual, failed, requiredFailed, record }; the record (what this run changed, with
// fingerprints) is written to ctx.recordFile when anything changed.
export function applyTools(plan, ctx) {
  const { run, home, platform } = ctx;
  const io = writer(home);
  const lines = [];
  const failed = [];
  const record = { format: 1, stamp: ctx.stamp, platform, home: fwd(home), tools: [], userPath: null };
  let requiredFailed = false;
  const manual = [...plan.manual];

  // The folder the release binaries land in must be on the user's Path: appended once on Windows, a manual line elsewhere.
  let pathDone = false;
  const userPath = () => {
    if (pathDone) return null;
    const folder = binDir(home);
    if (platform === 'win32') {
      try {
        const r = ensureUserPath(ctx, folder);
        if (r) {
          record.userPath = r;
          manual.push(`manual PATH: ${folder} was added to your user Path; open a new terminal (or sign out and in) to use it`);
        }
      } catch (err) {
        return `user Path update failed (${err.message})`;
      }
    } else if (!(ctx.env?.PATH ?? '').split(path.delimiter).some((d) => d && sameDir(d, folder))) manual.push(`manual PATH: add ${folder} to the PATH of your shell profile`);
    pathDone = true;
    return null;
  };

  const verify = (item) => {
    if (item.verify === null) return Object.hasOwn(servers(home), item.tool.check.mcp) ? null : 'the MCP entry is missing';
    const r = run(item.verify, { timeout: T.mcp });
    if (r.status !== 0) return why(r);
    const status = /^\s*Status:\s*(.*)$/m.exec(r.stdout)?.[1];
    if (status !== undefined) {
      if (/Not checked/i.test(status)) { lines.push(`unchecked ${item.name}: restart Claude Code, then /mcp shows the server`); return null; }
      return /Failed/i.test(status) ? 'the server did not connect' : null;
    }
    const v = item.tool.verify === undefined ? versionOf(r.stdout) : 'any';
    return v && (v === 'any' || meets(item.tool.check, v)) ? null : `version ${v ?? 'unknown'} is below the minimum`;
  };

  // Downloads the asset and its checksums, compares the sha256 before extracting, and copies the binary into <home>/.local/bin
  // (an existing file there is backed up first and put back when the copy fails). Returns the reason it failed, or null.
  const release = (item, rec, keep) => {
    const e = item.entry;
    const work = workDir(home, item.name);
    const step = (argv, timeout) => run(argv, { timeout, cwd: work });
    try {
      io.rm(work);
      io.mkdir(work);
      for (const file of [e.asset, e.checksums]) {
        const r = step(curlArgv(file, releaseBase(e)), T.download);
        if (r.status !== 0) return `download failed (${why(r)})`;
      }
      const line = fs.readFileSync(path.join(work, e.checksums), 'utf8').split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((f) => f.length === 2 && f[1].replace(/^\*/, '') === e.asset);
      if (!line) return `no checksum line for ${e.asset}`;
      if (line[0].toLowerCase() !== sha256(fs.readFileSync(path.join(work, e.asset)))) return 'checksum mismatch';
      io.mkdir(path.join(work, 'x'));
      const t = step(extractArgv(e, platform, ctx.env), T.download);
      if (t.status !== 0) return `extract failed (${why(t)})`;
      const from = find(path.join(work, 'x'), e.bin);
      if (!from) return `${e.bin} not found in the archive`;
      const dest = path.join(binDir(home), e.bin);
      io.mkdir(binDir(home));
      let saved = null;
      const there = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (there?.isSymbolicLink()) return `${fwd(dest)} is a link, refused`;
      if (there) {
        if (!there.isFile()) return `${fwd(dest)} is not a file`;
        // A copy onto a hard link writes into every name of that file, also one outside the home.
        if (there.nlink > 1) return `${fwd(dest)} is a hard link, refused`;
        saved = path.join(ctx.backupDir, 'external', item.name, e.bin);
        if (fs.existsSync(saved)) return `backup ${fwd(saved)} already exists`;
        io.mkdir(path.dirname(saved));
        io.copy(dest, saved);
      }
      try {
        io.ok(dest);
        (ctx.copyFile ?? fs.copyFileSync)(from, dest);
      } catch (err) {
        if (saved) io.copy(saved, dest); else io.rm(dest);
        return `copy failed (${err.message})`;
      }
      rec.binary = { path: fwd(dest), sha256: sha256(fs.readFileSync(dest)), backup: saved && fwd(saved) };
      keep();
      return userPath();
    } catch (err) {
      return err.message;
    } finally {
      // A throw here would replace the reason above and lose the run record.
      try {
        io.rm(work);
        try { fs.rmdirSync(path.dirname(work)); } catch { /* not empty or already gone */ }
      } catch (err) {
        lines.push(`cleanup failed ${item.name}: ${err.message}`);
      }
    }
  };

  const tool = (item, rec, keep) => {
    lines.push(item.lines.head);
    if (item.action === 'unsupported') return item.reason;
    if (item.action === 'manual') return 'not installed; follow the manual step';
    if (item.action === 'install' || item.action === 'upgrade') {
      const e = item.entry;
      if (e.channel === 'github-release') {
        const problem = release(item, rec, keep);
        if (problem) return problem;
      } else {
        const r = run(e.argv, { timeout: T.install });
        if (r.status !== 0) return `${e.channel} install failed (${why(r)})`;
      }
      keep();
      const pkg = e.channel === 'npm' ? packageOf(e.argv, item.tool.pinned) : null;
      // A tool checked through its MCP entry has no version command: its fingerprint is what npm reports after the install.
      Object.assign(rec, { package: pkg, version: item.tool.check.argv ? parts(item.tool.pinned).join('.') : pkg && npmVersion(run, pkg) });
    }
    if (item.configure) {
      lines.push(item.lines.configure);
      const r = run(item.configure, { timeout: T.mcp });
      if (r.status !== 0) return `claude mcp add failed (${why(r)})`;
      keep();
      rec.mcp = { name: item.tool.configure.mcp.name, sha256: entrySha(home, item.tool.configure.mcp.name) };
    }
    if (item.work) {
      lines.push(item.lines.verify);
      const problem = verify(item);
      if (problem) return `verify failed: ${problem}`;
    }
    return null;
  };

  const items = plan.items;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item.work) { lines.push(item.lines.head); continue; }
    const rec = { name: item.name, action: item.action === 'install' ? 'installed' : item.action === 'upgrade' ? 'upgraded' : 'configured', previous: item.have, channel: item.entry?.channel ?? null, package: null, check: item.tool.check.argv ?? null, version: null, binary: null, mcp: null };
    let kept = false;
    const reason = tool(item, rec, () => { if (!kept) record.tools.push(rec); kept = true; });
    if (!reason) continue;
    lines.push(`failed ${item.name}: ${reason}`);
    failed.push({ name: item.name, tier: item.tier, reason });
    if (item.tier === 'required') {
      requiredFailed = true;
      const rest = items.slice(i + 1).filter((x) => x.work).map((x) => x.name);
      if (rest.length) lines.push(`not attempted: ${rest.join(', ')}`);
      break;
    }
    // An entry this run added for a tool that then failed goes again; an entry that was already there is never touched.
    if (rec.mcp && run(['claude', 'mcp', 'remove', '-s', 'user', rec.mcp.name], { timeout: T.mcp }).status === 0) rec.mcp = null;
  }

  if (record.tools.length || record.userPath) {
    try { io.write(ctx.recordFile, `${JSON.stringify(record, null, 2)}\n`); } catch (e) { lines.push(`record not written: ${e.message}`); }
  }
  return { lines, manual, failed, requiredFailed, record };
}

// ---- rollback ----
// The undo commands of one run record, as printed lines; nothing is run. `current` is what the machine looks like now
// ({ versions: {name: version}, binaries: {path: sha256}, mcp: {name: sha256}, userPath: {raw, kind} | 'absent' }): an item is
// undone only while it still matches the fingerprint the run left, else it is kept with the command to run by hand.
export function rollbackSteps(record, current = {}) {
  const out = [];
  const step = (label, who, cmd, same) => out.push(same ? `undo ${who}: ${cmd}` : `keep ${label}: changed since the install; undo by hand if still wanted: ${cmd}`);
  const u = record.userPath;
  if (u) {
    const now = current.userPath;
    const cmd = u.before === 'absent' ? `reg delete ${REG_KEY} /v Path /f` : `reg add ${REG_KEY} /v Path /t ${u.before.kind} /d ${u.before.raw} /f`;
    step('user Path', 'user Path', cmd, isObject(now) && now.raw === u.after.raw && now.kind === u.after.kind);
  }
  for (const t of [...record.tools].reverse()) {
    if (t.mcp) step(`${t.name} mcp entry`, t.name, `claude mcp remove -s user ${t.mcp.name}`, t.mcp.sha256 !== null && current.mcp?.[t.mcp.name] === t.mcp.sha256);
    const noVersion = t.version === null || t.version === undefined;
    const sameVersion = noVersion || current.versions?.[t.name] === t.version;
    if (t.binary) {
      const sameBinary = current.binaries?.[t.binary.path] === t.binary.sha256;
      step(sameBinary ? t.name : `${t.name} binary`, t.name, t.binary.backup ? `restore ${t.binary.backup} -> ${t.binary.path}` : `delete ${t.binary.path}`, sameBinary && sameVersion);
    } else if (t.channel === 'npm' && noVersion) out.push(`keep ${t.name}: no version recorded`);
    else if (t.channel === 'npm') {
      step(t.name, t.name, t.action === 'upgraded' ? `npm install -g ${t.package}@${t.previous}` : `npm uninstall -g ${t.package}`, sameVersion);
    } else if (t.channel === 'winget') out.push(`keep ${t.name}: no automatic undo for the winget channel; uninstall it by hand`);
  }
  return out;
}

// What the machine looks like now, for the items of a record. Read-only; anything that cannot be read is left out, which
// counts as changed.
export function observeCurrent(record, run) {
  const now = { versions: {}, binaries: {}, mcp: {} };
  for (const t of record.tools) {
    if (t.version && t.check) {
      const r = run(t.check, { timeout: T.check });
      const v = r.status === 0 ? versionOf(r.stdout) : null;
      if (v) now.versions[t.name] = v;
    } else if (t.version && NPM_PACKAGE.test(t.package ?? '')) {
      const v = npmVersion(run, t.package);
      if (v) now.versions[t.name] = v;
    }
    try { if (t.binary) now.binaries[t.binary.path] = sha256(fs.readFileSync(t.binary.path)); } catch { /* gone: counts as changed */ }
    try { const h = t.mcp && entrySha(record.home, t.mcp.name); if (h) now.mcp[t.mcp.name] = h; } catch { /* unreadable: counts as changed */ }
  }
  if (record.userPath) { try { now.userPath = readUserPath(run) ?? 'absent'; } catch { /* unreadable: counts as changed */ } }
  return now;
}

export function rollbackPlan(file, { run, manifest = loadManifest() }) {
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('the record cannot be read'); }
  if (record?.format !== 1 || !Array.isArray(record.tools) || !isString(record.home)) throw new Error('not a run record');
  // A record is data on disk: it never decides which command runs. A tool whose recorded check (null included) or npm package
  // is not the manifest's runs nothing.
  const packagesOf = (m) => Object.values(m.install ?? {}).map((e) => (e.channel === 'npm' ? packageOf(e.argv, m.pinned) : null));
  const foreign = record.tools.filter((t) => {
    const m = manifest.tools.find((x) => x.name === t.name);
    return !m || JSON.stringify(t.check ?? null) !== JSON.stringify(m.check.argv ?? null) || !(m.install ? packagesOf(m) : [null]).includes(t.package ?? null);
  });
  const trusted = { ...record, tools: record.tools.filter((t) => !foreign.includes(t)) };
  return [...foreign.map((t) => `keep ${t.name}: recorded check differs from deps.json`), ...rollbackSteps(trusted, observeCurrent(trusted, run))];
}

// ---- the gate: when the layer may act ----
const sameReal = (a, b) => {
  const n = (p) => (process.platform === 'win32' ? real(p).toLowerCase() : real(p));
  try { return n(a) === n(b); } catch { return false; }
};

// The fake file of the tests (KAIZEN_DEPS_FAKE): { platform, arch, home, results, log }. Its home must sit under the temp
// folder (links resolved) and differ from the real home folder, else nothing runs.
export function loadFake(file) {
  let fake;
  try { fake = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('the fake file cannot be read'); }
  if (!isObject(fake) || !PLATFORMS.includes(fake.platform) || !isString(fake.arch) || !isString(fake.home) || !isObject(fake.results)) throw new Error('the fake file needs platform, arch, home and results');
  if (!within(os.tmpdir(), fake.home) || sameReal(fake.home, os.homedir())) throw new Error('the fake home must sit under the temp folder and differ from the home folder');
  if (fake.log !== undefined && !(isString(fake.log) && within(fake.home, fake.log))) throw new Error('the fake log must sit inside the fake home');
  return fake;
}

// The layer for an install target, or null when the target gets no external tools: the layer acts only with a fake file (whose
// home must be the target's parent folder, and the target must not be a link), or on <home>/.claude outside a test: not under
// `node --test`, and not with KAIZEN_GUARD_TEST=1, under which a scratch folder may stand for the home.
export function layerFor(target, env = process.env) {
  const t = path.resolve(target);
  const open = (home, platform, arch, run, runEnv) => ({
    plan(overlayDir) {
      const manifest = loadManifest();
      return planTools({ manifest, local: overlayDir ? readLocal(overlayDir, manifest) : clone(EMPTY_LOCAL), platform, arch, home, run, env: runEnv });
    },
    apply: (plan, extra) => applyTools(plan, { run, home, platform, arch, env: runEnv, ...extra }),
  });
  if (env.KAIZEN_DEPS_FAKE) {
    const fake = loadFake(env.KAIZEN_DEPS_FAKE);
    if (!sameReal(fake.home, path.dirname(t))) throw new Error('the fake home must be the parent folder of the target');
    if (fs.lstatSync(t, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('the target is a link; refused');
    return open(fake.home, fake.platform, fake.arch, fakeRunner(fake), {});
  }
  if (env.NODE_TEST_CONTEXT || env.KAIZEN_GUARD_TEST === '1' || !sameReal(t, path.join(os.homedir(), '.claude'))) return null;
  return open(os.homedir(), process.platform, process.arch === 'x64' ? 'x64' : process.arch, realRunner(os.homedir(), env), env);
}

// ---- command line ----
export function main(argv, env = process.env) {
  if (argv.length !== 2 || argv[0] !== '--rollback-plan') return { code: 2, out: [], err: 'usage: node tools/install/deps.mjs --rollback-plan <external-tools.json>' };
  try {
    const run = env.KAIZEN_DEPS_FAKE ? fakeRunner(loadFake(env.KAIZEN_DEPS_FAKE)) : realRunner(os.homedir(), env);
    return { code: 0, out: rollbackPlan(argv[1], { run }) };
  } catch (e) {
    return { code: 1, out: [], err: e.message };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const r = main(process.argv.slice(2));
  if (r.out.length) console.log(r.out.join('\n'));
  if (r.err) console.error(r.err);
  process.exitCode = r.code;
}
