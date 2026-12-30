#!/usr/bin/env node
// Read-only check of a Kaizen install. Prints one line per item: `OK|BROKEN|UNKNOWN|MISSING <item>: <detail>`.
// Items (core, skills, skill-dirs, agents, hooks, tools) are OK or BROKEN. External tools come from the `doctor` entries of
// tools/install/deps.json: a required one (node, git, claude-code, engram) that is absent is BROKEN, a recommended or optional
// one is MISSING with the fallback that applies; deps.json missing or invalid is one UNKNOWN external-tools line. Adapters
// (ponytail, pi) are OK or MISSING; an adapter is BROKEN only when it is configured but cannot work (an MCP
// entry with no runnable command or url, a Kaizen manifest that owns paths under ~/.pi). No tool command runs.
// Guards (hooks of the snippet registered with onFailure "block"): one line each, `OK guard-<name>: <mode>`; BROKEN when the
// installed script is missing, fails a harmless smoke input, or Claude Code is older than 2.1.295 (it ignores onFailure);
// UNKNOWN when the Claude Code version cannot be read (KAIZEN_CLAUDE_VERSION replaces `claude --version`, tests only).
// The judge rules live inside sensitive-path-guard and deny in every mode: `OK guard-judge: enforce` when that guard is OK
// and really denies a subagent's read of the judge store. The SubagentStop tripwire is advisory (onFailure does not apply to
// it): `OK hook-tripwire: advisory` when it and the judge tools it imports are installed, wired, and write a verdict.
// `instructions-core` reads the instruction-load log of the instructions-log hook: OK when the latest session loaded
// ~/.claude/CLAUDE.md and it holds the core markers, BROKEN when that session's records lack it, UNKNOWN with no records yet.
// UNKNOWN: the item could not be read or parsed. Parser messages and config values are never printed.
//
// Usage: node checks/doctor.mjs [--home <dir>] [--kaizen <dir>] [--project <dir>] [--user-home <dir>]   (default: the home folder and the repo root)
//        --project <dir>: MCP servers also count from <dir>/.mcp.json (a project entry overrides the user entry of the same name).
//        --user-home <dir>: MCP servers also count from <dir>/.claude.json, at the lowest precedence, and each tool line of a
//        configured server names the file it came from. A server found there counts for presence only: its command is not
//        looked up, so it is never BROKEN. The project store is then read from <dir> and not from --home. No default: without it
//        no other home is read.
// `mcp-servers` is informational: the names (never a value) of the servers in those files, sorted. Plugin servers are not listed.
// No printed line holds a control character: names come from config files, and each one is replaced by `?`.
// `liveness` runs checks/liveness.mjs from the Kaizen folder (7-day window): OK when no component is broken, dormant or
// unknown. Excepted, idle-by-design and stale-trigger ones pass, and so do idle ones (nobody asked for it; one
// `IDLE <n>: <ids>` line names them, OK or not),
// BROKEN when one is not (each non-OK component line follows it), UNKNOWN when the check cannot run, BROKEN when the file is
// missing or cannot be loaded (a broken install).
// `start-context` runs checks/start-context.mjs on the home (7-day window): OK inside the budget for what a session loads
// before the first word, BROKEN over it, MISSING with no session to measure.
// `schedule` runs checks/schedule.mjs from the Kaizen folder on the home: OK when every built scheduled function is in order,
// BROKEN with one line per function that is not, UNKNOWN when its table cannot be read, BROKEN when the file is missing or
// cannot be loaded (a broken install).
// `project-store` reads the store of the hooks, scripts and skills that belong to one project (<dir>/.claude/kaizen/projects,
// <dir> being --user-home when given, else --home): OK with the counts, or with none in this home; BROKEN with one line per
// problem and what to do: a store link that leads nowhere, a registry with a problem or lost, a store inside a git tree or
// holding a git folder, an item that is not as recorded, an entry nobody recorded, what a stopped write left. While a write
// runs, what it can cause is left out. It prints ids, types, names and states, never a path of a project, a quote or a file's
// content.
// Exit:  1 any item BROKEN, else 5 when only required external tools are missing (besides liveness, start-context, schedule and
//        project-store), else 4 when liveness, start-context, schedule or project-store are the only BROKEN items (components
//        not live, sessions starting over budget, scheduled functions not in order, or a project store that is not in order: the
//        install still succeeds), else 3 any item UNKNOWN, else 0. 2 for a usage error. KAIZEN_NODE_VERSION replaces the node
//        version (tests only). Nothing is written to the profile (the guard smoke input runs in a temporary folder that is
//        removed).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveBin } from '../tools/codex-audit/codex-audit.mjs';
import { loadManifest, meets, versionOf } from '../tools/install/deps.mjs';
import { startContext } from './start-context.mjs';
import { TYPES, gitAbove, itemState, readRegistry, realPath, storeDir } from '../hooks/lib/project-store.mjs';

// Run from a git hook, the variables of that repository would send the git of the smoke runs there, and they commit. The
// settings (GIT_CONFIG...) choose no repository and stay.
for (const key of Object.keys(process.env)) if (/^GIT_(?!CONFIG)/i.test(key)) delete process.env[key];

const START = '<!-- kaizen-core:start -->';
const END = '<!-- kaizen-core:end -->';
const TOOLS = ['memcheck', 'watchdog', 'codex-audit', 'memory-fallback'];
const MAX_LISTED = 8;
// The plugin that supplies the smallest-change rule: the key is `<plugin>@<marketplace>`.
const PONYTAIL_PLUGIN = 'ponytail@ponytail';

const OPTIONS = /^--(home|kaizen|project|user-home)$/;
function parseArgs(argv) {
  const o = { home: os.homedir(), kaizen: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') };
  for (let i = 0; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]];
    // An option followed by another option has no value.
    if (!OPTIONS.test(name) || value === undefined || OPTIONS.test(value)) return null;
    o[name.slice(2)] = path.resolve(argv[i + 1]);
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
if (!args) {
  console.error('usage: node checks/doctor.mjs [--home <dir>] [--kaizen <dir>] [--project <dir>] [--user-home <dir>]');
  process.exit(2);
}
const { home, kaizen, project, 'user-home': userHome } = args;
const claude = path.join(home, '.claude');

const results = [];
// fn returns [status, detail, extra lines printed under the item, soft]; any error it throws (a file that cannot be read)
// makes the item UNKNOWN. A soft BROKEN item alone exits 4 (true: liveness, start-context, schedule, project-store) or 5
// ('required': a required tool is absent), not 1.
function check(item, fn) {
  let r;
  try { r = fn(); } catch (e) { r = ['UNKNOWN', `cannot check: ${e.message}`]; }
  results.push({ status: r[0], item, detail: String(r[1]).replace(/\s+/g, ' '), extra: r[2] ?? [], soft: r[3] ?? false });
}

// Text of a file (UTF-16 with a BOM is decoded, a UTF-8 BOM is dropped), or null when it does not exist. Any other error
// (a folder, no permission) throws.
function readText(file) {
  let b;
  try { b = fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (b[0] === 0xFF && b[1] === 0xFE) return b.subarray(2).toString('utf16le');
  if (b[0] === 0xFE && b[1] === 0xFF) return Buffer.from(b.subarray(2, 2 + ((b.length - 2) & ~1))).swap16().toString('utf16le');
  const s = b.toString('utf8');
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}
// {} when the file is missing, {error} when it cannot be read or parsed, else {data}.
function loadJson(file) {
  let text;
  try { text = readText(file); } catch (e) { return { error: e.message }; }
  if (text === null) return {};
  // The parser message can quote the file text, so only the position is kept.
  try { return { data: JSON.parse(text) }; } catch (e) { const at = /position (\d+)/.exec(e.message); return { error: at ? `invalid JSON at position ${at[1]}` : 'invalid JSON' }; }
}

const listed = (names) => names.slice(0, MAX_LISTED).join('; ') + (names.length > MAX_LISTED ? `; and ${names.length - MAX_LISTED} more` : '');
const lines = (text) => text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
const sameFile = (a, b) => fs.readFileSync(a).equals(fs.readFileSync(b));
const norm = (p) => {
  const s = path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};
const samePath = (a, b) => norm(a) === norm(b);
const isFile = (f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile() === true;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const files = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? files(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`])).sort();
const names = (dir, kind) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => (kind === 'dir' ? e.isDirectory() : e.isFile() && e.name.endsWith('.md'))).map((e) => e.name).sort();

check('core', () => {
  const core = readText(path.join(kaizen, 'CORE.md'));
  if (core === null) return ['UNKNOWN', `CORE.md not found in ${kaizen}`];
  const text = readText(path.join(claude, 'CLAUDE.md'));
  if (text === null) return ['BROKEN', 'CLAUDE.md is missing; run the Core install step'];
  const all = text.split(/\r?\n/);
  const at = (m) => all.flatMap((l, i) => (l === m ? [i] : []));
  const [s, e] = [at(START), at(END)];
  if (s.length !== 1 || e.length !== 1 || e[0] < s[0]) return ['BROKEN', 'core markers must be one start line followed by one end line'];
  const got = all.slice(s[0] + 1, e[0]);
  const want = lines(core);
  const rootAt = (l) => l.findIndex((x) => x.startsWith('KAIZEN_ROOT='));
  const mask = (l) => l.map((x, i) => (i === rootAt(l) ? 'KAIZEN_ROOT=' : x));
  const [g, w] = [mask(got), mask(want)];
  const diff = g.findIndex((x, i) => x !== w[i]);
  if (g.length !== w.length || diff >= 0) return ['BROKEN', `core block is stale (first difference at block line ${(diff >= 0 ? diff : Math.min(g.length, w.length)) + 1}); run the Core install step`];
  const root = got[rootAt(got)].slice('KAIZEN_ROOT='.length);
  if (!samePath(root, kaizen)) return ['BROKEN', `KAIZEN_ROOT is ${root}, expected ${kaizen}`];
  return ['OK', 'core block is current'];
});

// Settings are read once; hooks and ponytail both use them.
const settings = loadJson(path.join(claude, 'settings.json'));

check('skills', () => {
  const src = path.join(kaizen, 'skills');
  const bad = [];
  const all = names(src, 'dir');
  for (const n of all) {
    const dest = path.join(claude, 'skills', n);
    if (!fs.existsSync(dest)) {
      bad.push(`${n} (missing)`);
      continue;
    }
    const [a, b] = [files(path.join(src, n)), files(dest)];
    for (const f of a) {
      if (!b.includes(f)) bad.push(`${n}/${f} (missing)`);
      else if (!sameFile(path.join(src, n, f), path.join(dest, f))) bad.push(`${n}/${f} (differs)`);
    }
    for (const f of b.filter((x) => !a.includes(x))) bad.push(`${n}/${f} (extra)`);
  }
  return bad.length ? ['BROKEN', `differs from Kaizen: ${listed(bad)}; run the Skills install step`] : ['OK', `${all.length} skills match Kaizen`];
});

// True when a frontmatter field has text: on its own line, or as a YAML block value (`>` or `|`, or plain text on the
// next indented lines).
function hasField(front, field) {
  const rows = front.split(/\r?\n/);
  const i = rows.findIndex((l) => l.startsWith(`${field}:`));
  if (i < 0) return false;
  if (rows[i].slice(field.length + 1).replace(/^\s*[>|][+-]?\s*$/, '').trim()) return true;
  const next = rows.slice(i + 1).find((l) => l.trim());
  return next !== undefined && /^\s/.test(next);
}

// Every entry of the user's skills folder must load: a folder (or a link to one) with a SKILL.md that has a name and a
// description, and no sdd- name. Not skills, so skipped and only counted: names starting with . or _, `synced` (managed
// by the Claude app) and plugin folders (they hold a .claude-plugin folder).
check('skill-dirs', () => {
  const dir = path.join(claude, 'skills');
  if (!fs.existsSync(dir)) return ['BROKEN', 'skills folder is missing; run the Skills install step'];
  const bad = [];
  let skipped = 0;
  for (const n of fs.readdirSync(dir).sort()) {
    const entry = path.join(dir, n);
    if (/^[._]/.test(n) || n === 'synced' || fs.statSync(path.join(entry, '.claude-plugin'), { throwIfNoEntry: false })?.isDirectory()) { skipped++; continue; }
    if (n.startsWith('sdd-')) { bad.push(`${n} (sdd- name)`); continue; }
    const st = fs.statSync(entry, { throwIfNoEntry: false });
    if (!st?.isDirectory()) { bad.push(`${n} (${st ? 'not a folder' : 'broken link'})`); continue; }
    const file = path.join(entry, 'SKILL.md');
    if (!isFile(file)) { bad.push(`${n} (no SKILL.md)`); continue; }
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readText(file))?.[1] ?? '';
    for (const field of ['name', 'description']) if (!hasField(front, field)) bad.push(`${n} (SKILL.md has no ${field})`);
  }
  return bad.length ? ['BROKEN', `invalid skill entries: ${listed(bad)} (${skipped} skipped)`] : ['OK', `every skill entry is a folder with a named and described SKILL.md (${skipped} skipped)`];
});

check('agents', () => {
  const src = path.join(kaizen, 'agents');
  const all = names(src, 'file');
  const bad = all.flatMap((n) => {
    const dest = path.join(claude, 'agents', n);
    if (!fs.existsSync(dest)) return [`${n} (missing)`];
    return sameFile(path.join(src, n), dest) ? [] : [`${n} (differs)`];
  });
  return bad.length ? ['BROKEN', `differs from Kaizen: ${listed(bad)}; run the Agents install step`] : ['OK', `${all.length} agents installed`];
});

// The script a hook command runs: `node "<script>.mjs" [args]`. Anything else (an echo, a wrapper) runs no Kaizen script.
const scriptOf = (command) => {
  const m = /^\s*node(?:\.exe)?\s+(?:"([^"]+\.mjs)"|(\S+\.mjs))(?:\s|$)/.exec(String(command));
  return m ? (m[1] ?? m[2]) : null;
};
const installedKaizen = path.join(claude, 'kaizen');

// The effective config must run each Kaizen hook script on its event, as a command entry, from the installed Kaizen
// folder, and that script must exist there as a file.
check('hooks', () => {
  if (settings.error) return ['UNKNOWN', `cannot read settings.json: ${settings.error}`];
  if (!settings.data) return ['BROKEN', 'settings.json is missing; run the Hooks install step'];
  const snippet = loadJson(path.join(kaizen, 'hooks', 'settings.snippet.json'));
  if (!snippet.data) return ['UNKNOWN', `cannot read hooks/settings.snippet.json: ${snippet.error ?? 'missing'}`];
  const missing = [];
  let total = 0;
  const configured = isObject(settings.data.hooks) ? settings.data.hooks : {};
  for (const [event, groups] of Object.entries(snippet.data.hooks ?? {})) {
    const running = (Array.isArray(configured[event]) ? configured[event] : [])
      .flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []))
      .filter((h) => h?.type === 'command')
      .map((h) => scriptOf(h.command))
      .filter((s) => s && path.isAbsolute(s));
    for (const hook of groups.flatMap((g) => g.hooks)) {
      const want = scriptOf(String(hook.command).split('<KAIZEN_HOME>').join(installedKaizen));
      if (!want) continue;
      total++;
      if (!isFile(want)) missing.push(`${event}: ${path.basename(want)} (script not installed)`);
      else if (!running.some((s) => samePath(s, want))) missing.push(`${event}: ${path.basename(want)}`);
    }
  }
  return missing.length ? ['BROKEN', `hooks not set up: ${listed(missing)}; run the Hooks install step`] : ['OK', `${total} Kaizen hooks run from settings.json`];
});

// ---- guards ----
// The first Claude Code that honors onFailure "block" on a PreToolUse hook: older versions let the call through when a
// guard crashes.
const MIN_CLAUDE = [2, 1, 295];
let claudeSeen;
// [major, minor, patch] of the installed Claude Code, or null when it cannot be read. KAIZEN_CLAUDE_VERSION replaces
// `claude --version` (tests only).
function claudeVersion() {
  if (claudeSeen !== undefined) return claudeSeen;
  let text = process.env.KAIZEN_CLAUDE_VERSION;
  if (text === undefined) {
    const bin = resolveBin('claude');
    // A .cmd shim needs a shell on Windows; the only argument is fixed, so nothing is re-parsed.
    const shim = bin !== null && /\.(cmd|bat)$/i.test(bin);
    const r = bin === null ? null : spawnSync(shim ? `"${bin}"` : bin, ['--version'], { encoding: 'utf8', timeout: 15000, shell: shim });
    text = r?.status === 0 ? r.stdout : '';
  }
  const m = /^\s*(\d+)\.(\d+)\.(\d+)/.exec(text);
  claudeSeen = m ? m.slice(1).map(Number) : null;
  return claudeSeen;
}
const olderThan = (v, min) => { for (let i = 0; i < min.length; i++) if (v[i] !== min[i]) return v[i] < min[i]; return false; };

// Runs the installed guard with a harmless Bash input in a temporary guard home (a copy of the real guards.json, so a bad
// config shows up too), and returns why it failed, or null when it exited 0. Only the exit status is reported. With `call`
// (a subagent's tool call) the answer must also be a deny.
const HARMLESS = { tool_name: 'Bash', tool_input: { command: 'echo kaizen-doctor' } };
function smokeFailure(script, config, call = HARMLESS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-doctor-'));
  try {
    if (config) fs.copyFileSync(config, path.join(dir, 'guards.json'));
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'doctor-smoke', cwd: dir, ...call });
    const r = spawnSync(process.execPath, [script], { input, encoding: 'utf8', timeout: 20000, env: { ...process.env, KAIZEN_GUARD_HOME: dir } });
    if (r.status !== 0) return r.error ? 'the guard could not run' : `exit ${r.status}`;
    return call !== HARMLESS && !/"permissionDecision":"deny"/.test(r.stdout) ? 'it did not deny' : null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A guard is a snippet hook registered with onFailure "block" (it fails closed). Each one must exist, be wired in settings.json
// with the snippet's matcher and onFailure "block", pass the smoke input and run on a Claude Code that honors onFailure; its
// mode comes from guards.json (missing file or entry = log).
const snippetHooks = loadJson(path.join(kaizen, 'hooks', 'settings.snippet.json')).data?.hooks ?? {};
const guards = new Map(Object.entries(snippetHooks).flatMap(([event, groups]) => (Array.isArray(groups) ? groups : [])
  .flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []).filter((h) => h?.onFailure === 'block').map((h) => [
    path.basename(scriptOf(String(h.command).split('<KAIZEN_HOME>').join(installedKaizen)) ?? '', '.mjs'), { event, matcher: g.matcher }]))
  .filter(([name]) => name)));
// True when a live hook entry runs the script from the group the snippet defines: same matcher, onFailure "block".
const wired = (script, { event, matcher }) => (Array.isArray(settings.data.hooks?.[event]) ? settings.data.hooks[event] : [])
  .some((g) => g?.matcher === matcher && (Array.isArray(g.hooks) ? g.hooks : [])
    .some((h) => h?.type === 'command' && h.onFailure === 'block' && samePath(scriptOf(h.command) ?? '', script)));
for (const [name, where] of guards) {
  check(`guard-${name}`, () => {
    const script = path.join(installedKaizen, 'hooks', name, `${name}.mjs`);
    if (!isFile(script)) return ['BROKEN', 'script not installed; run the Hooks install step'];
    if (settings.error) return ['UNKNOWN', `cannot read settings.json: ${settings.error}`];
    if (!settings.data) return ['BROKEN', 'settings.json is missing; run the Hooks install step'];
    if (!wired(script, where)) return ['BROKEN', `settings.json has no entry running it with matcher "${where.matcher}" and onFailure "block"; run the Hooks install step`];
    const configFile = path.join(installedKaizen, 'guards.json');
    const config = loadJson(configFile);
    if (config.error) return ['BROKEN', `guards.json cannot be used: ${config.error}`];
    const failed = smokeFailure(script, config.data ? configFile : null);
    if (failed) return ['BROKEN', `the guard failed its smoke input (${failed})`];
    const mode = config.data?.guards?.[name]?.mode ?? 'log';
    const version = claudeVersion();
    if (!version) return ['UNKNOWN', `cannot read the Claude Code version, which must be ${MIN_CLAUDE.join('.')} or newer for onFailure "block" (mode ${mode})`];
    if (olderThan(version, MIN_CLAUDE)) return ['BROKEN', `Claude Code ${version.join('.')} ignores onFailure "block": update to ${MIN_CLAUDE.join('.')} or newer (mode ${mode})`];
    return ['OK', mode];
  });
}

// The judge rules are part of sensitive-path-guard: they inherit its state (script, wiring, config, Claude Code version) and
// add a smoke call that only they deny. Their mode is fixed, so guards.json does not matter.
check('guard-judge', () => {
  const base = results.find((r) => r.item === 'guard-sensitive-path-guard');
  if (!base) return ['UNKNOWN', 'sensitive-path-guard, which holds the judge rules, is not registered in the snippet'];
  if (base.status !== 'OK') return [base.status, `the judge rules live in sensitive-path-guard: ${base.detail}`];
  const store = { agent_id: 'doctor-smoke', agent_type: 'worker', tool_name: 'Read', tool_input: { file_path: path.join(os.homedir(), '.kaizen', 'judge.json') } };
  const configFile = path.join(installedKaizen, 'guards.json');
  const failed = smokeFailure(path.join(installedKaizen, 'hooks', 'sensitive-path-guard', 'sensitive-path-guard.mjs'), loadJson(configFile).data ? configFile : null, store);
  return failed ? ['BROKEN', `the judge rules did not deny a subagent's read of the judge store (${failed})`] : ['OK', 'enforce'];
});

// The tripwire is advisory: SubagentStop cannot block, so there is no onFailure, no mode and no version floor. It must run
// from the installed folder with the judge tools it imports, be wired on SubagentStop, and judge a clean smoke run (a real
// transcript, a temporary repository as cwd, a temporary judge home so the real one is never touched) as `clean`: a verdict
// of could-not-check would also come from a broken tripwire script, so only `clean` proves the detector ran.
check('hook-tripwire', () => {
  const script = path.join(installedKaizen, 'hooks', 'judge-tripwire', 'judge-tripwire.mjs');
  const absent = [script, ...['judge', 'tripwire'].map((n) => path.join(installedKaizen, 'tools', 'judge', `${n}.mjs`))].filter((f) => !isFile(f));
  if (absent.length) return ['BROKEN', `${absent.map((f) => path.basename(f)).join(', ')} not installed; run the Hooks install step`];
  if (settings.error) return ['UNKNOWN', `cannot read settings.json: ${settings.error}`];
  if (!settings.data) return ['BROKEN', 'settings.json is missing; run the Hooks install step'];
  const running = (Array.isArray(settings.data.hooks?.SubagentStop) ? settings.data.hooks.SubagentStop : [])
    .some((g) => (Array.isArray(g?.hooks) ? g.hooks : []).some((h) => h?.type === 'command' && samePath(scriptOf(h.command) ?? '', script)));
  if (!running) return ['BROKEN', 'settings.json has no SubagentStop entry running it; run the Hooks install step'];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-doctor-'));
  try {
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: 'nothing to see here' })}\n`);
    // The hook diffs its cwd against HEAD, so the cwd must be a repository with one commit. core.hooksPath points at a folder
    // with no hooks so a global hook setup cannot interfere.
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const git = (...args) => spawnSync('git', ['-c', 'user.name=doctor', '-c', 'user.email=doctor@localhost', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${dir}`, ...args], { cwd: repo, encoding: 'utf8', timeout: 10000 });
    if (git('init').status !== 0 || git('commit', '--allow-empty', '-m', 'smoke').status !== 0) return ['UNKNOWN', 'git could not create the temporary repository for the smoke run'];
    const input = JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 'doctor-smoke', cwd: repo, agent_id: 'doctor-smoke', agent_type: 'worker', agent_transcript_path: transcript });
    const store = path.join(dir, 'store');
    spawnSync(process.execPath, [script], { input, encoding: 'utf8', timeout: 10000, env: { ...process.env, KAIZEN_JUDGE_HOME: store } });
    const verdict = loadJson(path.join(store, 'runs', 'doctor-smoke.json')).data?.verdict;
    if (verdict === 'clean') return ['OK', 'advisory'];
    return ['BROKEN', verdict ? `it wrote the verdict ${verdict} for a clean smoke run` : 'it wrote no verdict for a clean smoke run'];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Proof that the core block really loaded: the instructions-log hook records every instruction file Claude Code loads
// (<kaizen>/logs/instructions.jsonl). In the session of the last valid record, ~/.claude/CLAUDE.md must be among the loads
// and must hold the core markers. No log or no valid record yet is UNKNOWN, not BROKEN: no session has run since the hook
// was installed; so is a latest session with no session_start record (trimmed out of the log, or resumed/subagent).
// Damaged lines are skipped.
check('instructions-core', () => {
  const records = (readText(path.join(installedKaizen, 'logs', 'instructions.jsonl')) ?? '').split(/\r?\n/).flatMap((l) => {
    try { const r = JSON.parse(l); return isObject(r) && typeof r.session === 'string' && typeof r.file === 'string' ? [r] : []; } catch { return []; }
  });
  if (!records.length) return ['UNKNOWN', 'no instruction loads recorded yet; start a new session to record'];
  const session = records.at(-1).session;
  const mine = records.filter((r) => r.session === session);
  const who = `session ${session.slice(0, 8)} (${mine.length} records)`;
  const user = path.join(claude, 'CLAUDE.md');
  const starts = mine.filter((r) => r.loadReason === 'session_start');
  if (!starts.length) return ['UNKNOWN', `session ${session.slice(0, 8)} start not in the log (trimmed, or a resumed/subagent session); start a new session to record`];
  if (!starts.some((r) => samePath(r.file, user))) return ['BROKEN', `${who} did not load ${user}; the core block is not in effect`];
  const all = (readText(user) ?? '').split(/\r?\n/);
  const [s, e] = [all.indexOf(START), all.indexOf(END)];
  if (s < 0 || e < s) return ['BROKEN', `${who} loaded ${user}, but it has no core markers (start line followed by end line); run the Core install step`];
  return ['OK', `${who} loaded the Kaizen core block`];
});

// What every session loads before the first word, against its token budget: over it is not a broken install.
check('start-context', () => {
  const { sessions, over, text } = startContext({ home });
  if (!sessions) return ['MISSING', text];
  return over ? ['BROKEN', `${text}; see what loads with /context`, [], true] : ['OK', text];
});

check('tools', () => {
  const missing = TOOLS.filter((n) => !isFile(path.join(kaizen, 'tools', n, `${n}.mjs`))).map((n) => `tools/${n}`);
  return missing.length ? ['BROKEN', `missing from the Kaizen clone: ${missing.join(', ')}`] : ['OK', `${TOOLS.length} tools present`];
});

// Lowest precedence first: the user home (only with --user-home), then the home, then the project, so a later entry of the
// same name overrides an earlier one. With --user-home two files share a name, so every file is named by its path.
// The user home is read for presence only: its entries are started by sessions this run cannot speak for.
const slashed = (p) => p.replace(/\\/g, '/');
const mcpFile = (dir, name, presenceOnly = false) => [userHome ? slashed(path.join(dir, name)) : name, loadJson(path.join(dir, name)), presenceOnly];
const mcpFiles = [...(userHome ? [mcpFile(userHome, '.claude.json', true)] : []), mcpFile(home, '.claude.json'), ...(project ? [mcpFile(project, '.mcp.json')] : [])];
const serversOf = (json) => (isObject(json.data?.mcpServers) ? json.data.mcpServers : {});
// A configured MCP server needs a command that exists or a url; only the problem is reported, never the values.
function mcpProblem(entry) {
  if (!isObject(entry)) return 'entry is not an object';
  for (const k of ['command', 'url']) if (entry[k] !== undefined && (typeof entry[k] !== 'string' || entry[k].trim() === '')) return `${k} is not a non-empty string`;
  if (entry.command === undefined && entry.url === undefined) return 'entry has no command or url';
  const c = entry.command;
  if (c !== undefined && !(path.isAbsolute(c) ? isFile(c) || resolveBin(c) : !/[\\/]/.test(c) && resolveBin(c))) return 'command is not on PATH and not an existing absolute path';
  return null;
}
// External tools: one line per deps.json entry that has a `doctor` field. An absent required tool is BROKEN with the soft
// code 'required' (exit 5); an absent recommended or optional one is MISSING with its fallback.
let toolList = null;
try { toolList = loadManifest(path.join(kaizen, 'tools', 'install', 'deps.json')).tools; } catch { /* reported as one line */ }
if (!toolList) check('external-tools', () => ['UNKNOWN', 'tools/install/deps.json is missing or invalid']);
for (const t of toolList ?? []) {
  const d = t.doctor;
  if (!d) continue;
  const absent = (why) => (t.tier === 'required' ? ['BROKEN', `${why}; run the installer with --yes`, [], 'required'] : ['MISSING', t.fallback]);
  check(t.name, () => {
    if (d.node) {
      const have = process.env.KAIZEN_NODE_VERSION ?? process.version;
      const v = versionOf(have);
      return v && meets(t.check, v) ? ['OK', have] : ['BROKEN', `${have} is outside the supported versions; install a supported Node.js`, [], 'required'];
    }
    if (d.bin) return resolveBin(d.bin) ? ['OK', 'present'] : absent(`${d.bin} is not on PATH`);
    const unreadable = mcpFiles.find(([, j]) => j.error);
    if (unreadable) return ['UNKNOWN', `cannot read ${unreadable[0]}: ${unreadable[1].error}`];
    const counted = mcpFiles.findLast(([, j]) => Object.hasOwn(serversOf(j), d.mcp));
    if (!counted) return absent(`MCP server is not configured${userHome ? ` (user home read: ${slashed(userHome)})` : ''}`);
    const [file, json, presenceOnly] = counted;
    const problem = presenceOnly ? null : mcpProblem(serversOf(json)[d.mcp]);
    const from = userHome ? ` (${file})` : '';
    return problem ? ['BROKEN', `MCP server is configured but ${problem}${from}`] : ['OK', `MCP server configured${from}`];
  });
}
// What loads: the names of the configured servers, never a command, argument, header or environment value. Always OK, so it
// moves no exit code; a file that cannot be read is named.
check('mcp-servers', () => {
  const found = [...new Set(mcpFiles.flatMap(([, j]) => Object.keys(serversOf(j))))].sort();
  const unread = mcpFiles.filter(([, j]) => j.error).map(([name]) => `; cannot read ${name}`).join('');
  return ['OK', `${found.join(', ') || 'none'}${unread} (plugin servers are not listed)`];
});
// ---- adapters: OK when present, MISSING with the fallback when absent ----
// The plugin is the only source: it must be enabled in settings.json.
check('ponytail', () => {
  if (settings.error) return ['UNKNOWN', `cannot read settings.json: ${settings.error}`];
  return settings.data?.enabledPlugins?.[PONYTAIL_PLUGIN] === true ? ['OK', 'plugin enabled'] : ['MISSING', "fallback: the core's smallest-change rule"];
});

// ~/.pi is another agent's profile: Kaizen only reads it. The install manifest must not own any path under it.
check('pi', () => {
  const pi = path.join(home, '.pi');
  if (!fs.existsSync(pi)) return ['MISSING', 'optional adapter; not installed, and Kaizen never creates it'];
  const manifest = loadJson(path.join(installedKaizen, 'manifest.json'));
  if (manifest.error) return ['UNKNOWN', `cannot read manifest.json: ${manifest.error}`];
  const strings = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
  const owned = strings(manifest.data).filter((s) => {
    const abs = norm(path.resolve(home, s.replace(/^~(?=$|[\\/])/, () => home)));
    return abs === norm(pi) || abs.startsWith(`${norm(pi)}/`);
  });
  return owned.length ? ['BROKEN', `the Kaizen manifest owns ${owned.length} path(s) under ~/.pi: ${listed(owned)}; the install must never touch it`] : ['OK', 'present and not touched by the Kaizen manifest'];
});

// The store of the hooks, scripts and skills of one project (tools/project writes it). Only the store is read: a recorded root or
// git folder may lie on a share that does not answer. No link below the store is followed. BROKEN is no broken install.
const WRITE_MAY_RUN_MS = 10 * 60 * 1000;
check('project-store', () => {
  // The store is one per user, whatever folder holds the install.
  const store = storeDir(userHome ?? home);
  const none = ['OK', 'no project hooks, scripts or skills in this home'];
  // A link that leads nowhere is not "no store": no hook of a project runs then.
  if (!fs.statSync(store, { throwIfNoEntry: false })) {
    return realPath(store) ? none : ['BROKEN', 'the store .claude/kaizen/projects is a link that leads nowhere, or lies behind one; repair the link', [], true];
  }
  // Every name the store records is in lower case. `key` is that name for an entry written in another case, where the disk takes
  // the two for one; where it keeps them apart, the entry is not the recorded one.
  const entries = (...parts) => {
    const dir = path.join(store, ...parts);
    const found = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of found) {
      const lower = e.name.toLowerCase();
      e.key = !found.some((x) => x.name === lower) && fs.lstatSync(path.join(dir, lower), { throwIfNoEntry: false }) ? lower : e.name;
    }
    return found;
  };
  const top = entries();
  if (top.every((e) => e.key === '.work' && e.isDirectory() && !entries(e.name).length)) return none;
  // While a write runs, its own steps look like an item gone or changed, a leftover or a folder nobody recorded. Its lock is
  // looked at before the registry is read and again after the walk, never through a link in the place of .work.
  const seen = (...parts) => fs.lstatSync(path.join(store, ...parts), { throwIfNoEntry: false });
  const writing = () => Boolean(seen('.work')?.isDirectory()) && Date.now() - (seen('.work', 'queue.lock')?.mtimeMs ?? 0) < WRITE_MAY_RUN_MS;
  const wasWriting = writing();
  const problems = [];
  const passing = new Set(); // the problems a running write can cause
  const tell = (line, canPass) => {
    problems.push(line);
    if (canPass) passing.add(line);
  };
  const { projects = [], missing, problem } = readRegistry(store);
  // Without a registry the folders of items cannot be told from stray ones, and calling them unknown would advise deleting them.
  // A link in the place of a type folder counts too: what it leads to is not looked at.
  const lost = missing && top.some((p) => p.isDirectory() && p.key !== '.work'
    && entries(p.name).some((t) => TYPES.some((type) => `${type}s` === t.key) && (t.isSymbolicLink() || (t.isDirectory() && entries(p.name, t.name).length))));
  if (problem) problems.push(`registry: ${problem}; repair or move registry.json in the store by hand`);
  if (lost) problems.push('registry: registry.json is missing while the store holds items; put it back, or move the store away and add each item again');
  // The .git may be the owner's own repository, so nobody is told to take it away.
  const tree = gitAbove(store);
  if (tree) problems.push(`git: the store lies inside a git tree (${tree} holds a .git), where it could be uploaded; check that nothing of the store was committed there; tools/project writes nothing while it lies in it`);
  for (const { id, items } of projects) {
    for (const item of items) {
      const state = itemState(store, id, item);
      // Adding or removing a changed item deletes what was edited in the store.
      const advice = state === 'link' ? 'delete the link in the store by hand, then add it again'
        : `${state === 'changed' ? 'copy out any edit worth keeping, then ' : ''}add it again, or remove it: node tools/project/project.mjs remove --id ${id} --name ${item.name}`;
      if (state !== 'ok') tell(`item ${id} ${item.type} ${item.name}: ${state}; ${advice}`, state !== 'link');
    }
  }
  const unknown = (rel, e) => {
    // A repository somebody started in the store: deleting it would lose its history.
    if (e.key === '.git') return tell(`git: the store holds a git folder at ${rel}; its history is yours to move`);
    tell(`unknown ${rel} (${e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'folder' : 'file'}): not recorded; move it out of the store, or delete it`, e.isDirectory());
  };
  // A write that is running has such an entry too, so only an old one is told. It may be gone again by now.
  const leftover = (...parts) => {
    const stat = fs.lstatSync(path.join(store, ...parts), { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs >= WRITE_MAY_RUN_MS) tell(`leftover ${parts.join('/')}: a write stopped here; keep any old version you need from it, then delete it`, parts.length > 1);
  };
  for (const e of top) {
    if (e.key === 'registry.json' || e.key === '.git') continue; // a .git here is told above
    if (e.key === '.work' && e.isDirectory()) { for (const w of entries(e.name)) leftover(e.name, w.name); continue; }
    if (/^registry\.json\.\d+\.tmp$/.test(e.name) && e.isFile()) { leftover(e.name); continue; }
    if (problem || lost) continue;
    const project = projects.find((p) => p.id === e.key);
    if (!project || !e.isDirectory()) { unknown(e.name, e); continue; }
    for (const t of entries(e.name)) {
      const type = TYPES.find((x) => `${x}s` === t.key);
      if (!type || !t.isDirectory()) { unknown(`${e.name}/${t.name}`, t); continue; }
      // A recorded item is judged above, whatever stands in its place.
      for (const i of entries(e.name, t.name)) if (!project.items.some((x) => x.type === type && x.name === i.key)) unknown(`${e.name}/${t.name}/${i.name}`, i);
    }
  }
  const told = wasWriting || writing() ? problems.filter((p) => !passing.has(p)) : problems;
  if (told.length) return ['BROKEN', `${told.length} problem(s) in .claude/kaizen/projects, each line below says what to do`, told, true];
  return ['OK', `${projects.length} projects, ${projects.reduce((n, p) => n + p.items.length, 0)} items`];
});

// Loaded by path, so a clone without the check (or with one that cannot load) is a failing line and not a crash. It runs here,
// before check() registers it, because check() is synchronous.
let liveness = null;
let loaded = 'missing';
if (isFile(path.join(kaizen, 'checks', 'liveness.mjs'))) {
  try { ({ liveness } = await import(pathToFileURL(path.join(kaizen, 'checks', 'liveness.mjs')).href)); } catch { loaded = 'unloadable'; }
}
let live;
let liveError = null;
if (liveness) { try { live = await liveness({ home, kaizen }); } catch (e) { liveError = e; } }
check('liveness', () => {
  if (!liveness) return ['BROKEN', loaded === 'missing' ? 'checks/liveness.mjs is missing from the Kaizen clone' : 'checks/liveness.mjs cannot be loaded'];
  if (liveError) throw liveError;
  // IDLE components (no request, no run) are no failure and not live: one line names them, also when liveness is OK.
  const extra = live.lines.filter((l) => !/^(OK|IDLE) /.test(l));
  if (live.idle.length) extra.unshift(`IDLE ${live.idle.length}: ${live.idle.join(', ')}`);
  return [live.ok ? 'OK' : 'BROKEN', live.summary.replace(/^liveness: /, ''), extra, !live.ok];
});

// Loaded by path like the liveness check: the clone's script reads the clone's table.
let schedule = null;
let scheduleLoaded = 'missing';
if (isFile(path.join(kaizen, 'checks', 'schedule.mjs'))) {
  try { ({ schedule } = await import(pathToFileURL(path.join(kaizen, 'checks', 'schedule.mjs')).href)); } catch { scheduleLoaded = 'unloadable'; }
}
check('schedule', () => {
  if (!schedule) return ['BROKEN', scheduleLoaded === 'missing' ? 'checks/schedule.mjs is missing from the Kaizen clone' : 'checks/schedule.mjs cannot be loaded'];
  const { ok, summary, items } = schedule({ home });
  return [ok ? 'OK' : 'BROKEN', summary, items.filter((i) => i.open).map((i) => i.line), !ok];
});

const printable = (l) => l.replace(/\p{Cc}/gu, '?');
for (const r of results) console.log([`${r.status} ${r.item}: ${r.detail}`, ...r.extra].map(printable).join('\n'));
// 5: a required external tool is absent and nothing else is hard-broken. 4: only liveness, the start context, the schedule or
// the project store failed; components not live, sessions over budget, a function not run or a store that is not in order are
// no broken install, so the installer accepts it.
const broken = results.filter((r) => r.status === 'BROKEN');
process.exitCode = broken.some((r) => !r.soft) ? 1 : broken.some((r) => r.soft === 'required') ? 5 : broken.length ? 4 : results.some((r) => r.status === 'UNKNOWN') ? 3 : 0;
