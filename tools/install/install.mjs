#!/usr/bin/env node
// One-command installer for the Kaizen core, skills, agents, hooks and tools. No dependencies; Node 20+.
//
// Usage: node tools/install/install.mjs [--target <dir>] [--overlay <dir> | --no-overlay] [--plan] [--yes] [--uninstall] [--no-tools]
// Default target: <home>/.claude. Without --yes and without --plan the plan is printed and nothing is written (exit 2).
// Exit: 0 done, 1 stopped (message printed, nothing written: the whole plan is built and checked before the first write),
// 2 usage error or --yes missing, 5 a required external tool could not be installed (the Kaizen install is kept).
// External tools (tools/install/deps.json): on <home>/.claude the plan also lists them and --yes installs the missing ones after
// the Kaizen files; see tools/install/deps.mjs. A scratch or project target never runs the tool layer, and neither does
// --no-tools (a Kaizen-only run: no tool is checked, planned or installed, and a missing one does not fail the run).
// Owned paths (all relative to the target): the core block in CLAUDE.md, skills/<name>/**, agents/*, kaizen/hooks/**,
// kaizen/tools/**, the Kaizen hook entries of settings.json, the permissions.deny rules it added there and
// kaizen/manifest.json. Nothing else is ever touched, with one addition: an install on <home>/.claude writes the result of the
// daily doctor (under kaizen/state/schedule) from the doctor run it ends with.
// With --overlay <dir> (a private folder with owner-rules.md, RTK.md, output-styles/*.md and accounts.json) CLAUDE.md is the
// owner text plus the core block, and the other overlay files are owned files too (accounts.json as kaizen/accounts.json).
// The overlay can also name an output style
// (the outputStyle of a settings.json fragment, or the name: of its only output-styles/*.md): it is set in settings.json,
// and add its own deny rules (the permissions.deny of that fragment) to the ones in deny-rules.json.
// The manifest records the folder: an install with no --overlay on a target directly in the user home uses it again (any other
// target with a recorded folder stops and asks), and --no-overlay forgets it and leaves what it placed as the owner's own.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { layerFor } from './deps.mjs';
import { readRegistry } from '../../hooks/lib/project-store.mjs';

const START = '<!-- kaizen-core:start -->';
const END = '<!-- kaizen-core:end -->';
const BAD_MARKERS = 'core markers must be one start line followed by one end line, stopped';
const BAD_HOOKS = 'settings.json hooks must be an object of arrays, stopped';
const BAD_ENV = 'settings.json env must be an object of strings, stopped';
const BAD_MANIFEST = 'manifest is invalid, stopped';
// A vendored skill that an enabled plugin also provides is not written: two copies would load side by side. Same pairing
// as the doctor's.
const PLUGIN_OF = { ponytail: 'ponytail@ponytail' };
const GUARDS_FILE = 'kaizen/guards.json';
const RETIRED = ['gentle-ai-explore.md', 'qa-runner-haiku.md'];
const USAGE = 'usage: node tools/install/install.mjs [--target <dir>] [--overlay <dir> | --no-overlay] [--plan] [--yes] [--uninstall] [--no-tools]';
const NO_RULES = 'overlay has no owner-rules.md, stopped';
const BAD_FRAGMENT = 'overlay settings.json must be an object whose outputStyle is a non-empty string, stopped';
const BAD_PERMISSIONS = 'settings.json permissions must be an object whose deny is an array of strings, stopped';
const BAD_OVERLAY_PERMISSIONS = `overlay ${BAD_PERMISSIONS}`;
const BAD_DENY_RULES = 'tools/install/deny-rules.json must be an array of strings, stopped';
const UNASKED = 'the manifest of this target records an overlay folder, and a recorded folder is used by itself only for a target directly in the user home, stopped; pass --overlay <dir> to name the folder, or --no-overlay to install without it';
// The folders of Kaizen every install copies whole.
const COPIED = ['tools', 'hooks', 'skills', 'agents'];
const PACKAGED = 'must not sit inside tools/, hooks/, skills/ or agents/ of Kaizen, which every install copies; move the folder out of the checkout';
// The result of the daily doctor, below <home>/.claude (stateDir of checks/schedule.mjs). Written out because it has to be
// removed also when that module cannot be loaded.
const DAILY_RESULT = 'kaizen/state/schedule/F67.json';
// The account map of the overlay is its one file that installs under kaizen/.
const ACCOUNTS = 'kaizen/accounts.json';
// A recorded path outside the Kaizen folders was placed by an overlay, also under a name an older version copied.
const fromAnOverlay = (rel) => !/^(skills|agents|kaizen)\//i.test(rel) || rel.toLowerCase() === ACCOUNTS;
const KAIZEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/');

// True when a folder is the other one or lies inside it (links resolved, case-insensitive on Windows).
const within = (child, parent) => {
  const norm = (p) => {
    let r = path.resolve(p);
    try { r = fs.realpathSync(r); } catch { /* not created yet: the resolved path is enough */ }
    r = r.replace(/\\/g, '/').replace(/\/$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const [x, y] = [norm(child), norm(parent)];
  return x === y || x.startsWith(`${y}/`);
};
// True when one folder is the other or holds it.
const nested = (a, b) => within(a, b) || within(b, a);

// True when both name one folder (links resolved, case-insensitive on Windows).
const sameFolder = (a, b) => {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return path.relative(real(a), real(b)) === '';
};

// What the doctor reads beyond the home of a project target (`<project>/.claude`): the user's MCP config, whose servers the
// project sessions load too; the doctor counts them as present and looks up no command of theirs. The project's own
// `.mcp.json` is not passed: a repository's file must not decide what an install looks up or how it exits. Not for the user
// target, when the tools layer ran, or under `node --test` (the gate the tools layer uses: a test never reads the real
// profile).
function doctorScopes(project, tools) {
  if (tools || process.env.NODE_TEST_CONTEXT || sameFolder(project, os.homedir())) return [];
  return ['--user-home', os.homedir()];
}

// A planned stop: the message is printed and the exit code is 1.
class Stop extends Error {}

// ---- core block (same algorithm as the README "Core" step; text is latin1, so bytes outside the block never change) ----
const markerAt = (text, m) => [...text.matchAll(new RegExp(`(?<![^\\n])${m}(?=\\r?(?:\\n|$))`, 'g'))].map((x) => x.index);
const markers = (text) => [markerAt(text, START), markerAt(text, END)];
const validMarkers = (s, e) => s.length === 1 && e.length === 1 && e[0] > s[0];

// An appended block also returns `sep`, the exact text the append put before the start line, so uninstall can take it out.
export function coreUpdate(old, core, root) {
  const text = core.replace(/^KAIZEN_ROOT=[^\r\n]*/m, () => `KAIZEN_ROOT=${Buffer.from(root, 'utf8').toString('latin1')}`);
  const [s, e] = markers(old);
  const nl = (old === '' ? text : old).includes('\r\n') ? '\r\n' : '\n';
  const body = text.replace(/\r\n/g, '\n').replace(/\n?$/, '\n').replace(/\n/g, nl);
  if (s.length + e.length === 0) {
    const sep = old === '' ? '' : (old.endsWith('\n') ? '' : nl) + nl;
    return { status: 'appended', text: old + sep + START + nl + body + END + nl, sep };
  }
  if (!validMarkers(s, e)) return { status: 'invalid', text: old };
  const next = old.slice(0, s[0] + START.length) + nl + body + old.slice(e[0]);
  return next === old ? { status: 'up to date', text: old } : { status: 'refreshed', text: next };
}

// Removes the marker lines, the text between them and the recorded separator before them; nothing else.
export function coreStrip(old, sep = '') {
  const [s, e] = markers(old);
  if (s.length + e.length === 0) return { status: 'absent', text: old };
  if (!validMarkers(s, e)) return { status: 'invalid', text: old };
  let before = old.slice(0, s[0]);
  if (sep !== '' && before.endsWith(sep)) before = before.slice(0, -sep.length);
  return { status: 'removed', text: before + old.slice(e[0] + END.length).replace(/^\r?\n/, '') };
}

// ---- helpers ----
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
// A source of the plan is the path of a file of the checkout, or the bytes already read from the overlay.
const bytesOf = (from) => (Buffer.isBuffer(from) ? from : fs.readFileSync(from));
const pad = (n) => String(n).padStart(2, '0');
const stampOf = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const walk = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`])).sort();
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isString = (v) => typeof v === 'string';
const isStrings = (v) => Array.isArray(v) && v.every(isString);
const isPermissions = (v) => isObject(v) && (v.deny === undefined || isStrings(v.deny));

// Everything Kaizen owns in a target: relative path -> source file.
function ownedFiles(root) {
  const m = new Map();
  for (const n of fs.readdirSync(`${root}/skills`, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
    for (const f of walk(`${root}/skills/${n}`)) m.set(`skills/${n}/${f}`, `${root}/skills/${n}/${f}`);
  }
  for (const [dir, to] of [['agents', 'agents/'], ['hooks', 'kaizen/hooks/'], ['tools', 'kaizen/tools/']]) {
    for (const f of walk(`${root}/${dir}`)) m.set(`${to}${f}`, `${root}/${dir}/${f}`);
  }
  return m;
}

// Why a folder cannot be the overlay of a target, or null when it can.
function overlayProblem(dir, t) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return 'must be an existing folder, not a link';
  if (nested(dir, t)) return 'must not be the target, contain it or sit inside it';
  return COPIED.some((d) => within(dir, `${KAIZEN}/${d}`)) ? PACKAGED : null;
}

// A file that cannot be read says so with its code: "invalid" is for what it holds.
function readText(file, name) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { throw new Stop(`cannot read ${name} (${e.code ?? 'error'}), stopped`); }
}

// The stop for a folder the last install recorded: nothing was typed, so it names the folder and both ways out. A folder every
// install copies has one only: without an overlay the install would copy it just the same.
const unusableOverlay = (dir, why) => new Stop(`remembered overlay ${dir} cannot be used (${why.replace(/, stopped$/, '')}), stopped; ${why === PACKAGED ? 'then pass --overlay <dir> with its new place' : 'pass --overlay <dir> to name the folder, or --no-overlay to install without it'}`);

// The recorded folder, checked like a typed one and read. Every failure is a stop: it is never read as no overlay.
function readRemembered(dir, t) {
  try {
    const problem = overlayProblem(dir, t);
    if (problem) throw new Stop(problem);
    const overlay = readOverlay(dir);
    const [s, e] = markers(overlay.rules);
    if (s.length + e.length && !validMarkers(s, e)) throw new Stop(BAD_MARKERS);
    return overlay;
  } catch (e) { throw unusableOverlay(dir, e.message); }
}

// The overlay files to copy (target-relative path -> their bytes) and the owner text. Stops at any link inside the overlay.
function readOverlay(dir) {
  const all = [];
  const scan = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = `${rel}${e.name}`;
      if (e.isSymbolicLink()) throw new Stop(`${r} is a link, stopped`);
      if (e.isDirectory()) scan(`${r}/`); else all.push(r);
    }
  };
  scan('');
  if (!all.includes('owner-rules.md')) throw new Stop(NO_RULES);
  // RTK.md and accounts.json are found without letter case, the exact name first: a rename of only the case keeps the file.
  const found = (name) => (all.includes(name) ? name : all.find((r) => r.toLowerCase() === name.toLowerCase()));
  const [rtk, accounts] = [found('RTK.md'), found('accounts.json')];
  const files = new Map(all.filter((r) => r === rtk || (r.startsWith('output-styles/') && r.endsWith('.md'))).map((r) => [r === rtk ? 'RTK.md' : r, `${dir}/${r}`]));
  if (accounts) files.set(ACCOUNTS, `${dir}/${accounts}`);

  // The output style the overlay names: the outputStyle of its settings.json fragment, else the name: of its only
  // output-styles/*.md. The fragment's outputStyle and permissions.deny are the only keys honored, the others are reported.
  let fragment = {};
  if (all.includes('settings.json')) {
    const text = readText(`${dir}/settings.json`, 'overlay settings.json');
    try { fragment = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { fragment = null; }
    if (!isObject(fragment) || (fragment.outputStyle !== undefined && !(isString(fragment.outputStyle) && fragment.outputStyle.trim()))) throw new Stop(BAD_FRAGMENT);
    if (fragment.permissions !== undefined && !isPermissions(fragment.permissions)) throw new Stop(BAD_OVERLAY_PERMISSIONS);
  }
  // Each file is read once, here, before anything is written: the same bytes are compared, hashed and written, so a folder that
  // changes or goes away in the middle of a run cannot leave a copy its record does not match.
  for (const [rel, from] of files) files.set(rel, fs.readFileSync(from));
  const styles = [...files.keys()].filter((r) => /^output-styles\/[^/]+\.md$/.test(r));
  // Like Claude Code: the name: line (same line, without a ` #comment` or quotes), else the file name without .md.
  const styleFile = fragment.outputStyle === undefined && styles.length === 1 ? styles[0] : undefined;
  let name;
  if (styleFile) {
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(files.get(styleFile).toString('utf8'))?.[1] ?? '';
    const raw = (/^name:[ \t]*(.*)$/m.exec(front)?.[1] ?? '').replace(/(^|\s+)#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    name = raw || path.posix.basename(styleFile, '.md');
  }
  const ignored = [...Object.keys(fragment).filter((k) => k !== 'outputStyle' && k !== 'permissions'),
    ...Object.keys(fragment.permissions ?? {}).filter((k) => k !== 'deny').map((k) => `permissions.${k}`)];
  return { rules: fs.readFileSync(`${dir}/owner-rules.md`, 'latin1'), files, style: fragment.outputStyle ?? name, styleFile, deny: fragment.permissions?.deny ?? [], ignored };
}

// Kaizen's own deny rules. A clone without the file fails the run: read as empty it would take the added rules out again.
function readDenyRules(root) {
  const text = fs.readFileSync(`${root}/tools/install/deny-rules.json`, 'utf8').replace(/^\uFEFF/, '');
  let rules = null;
  try { rules = JSON.parse(text); } catch { /* reported below */ }
  if (!isStrings(rules)) throw new Stop(BAD_DENY_RULES);
  return rules;
}

// Writes permissions.deny; an empty list, and then an empty permissions object, are removed.
function setDeny(settings, rules) {
  const permissions = (settings.permissions ??= {});
  if (rules.length) permissions.deny = rules; else delete permissions.deny;
  if (!Object.keys(permissions).length) delete settings.permissions;
}

function version(root) {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : 'unknown';
}

// The path of a target path in the Kaizen repo, or null when the clone keeps no history for it (overlay files, guard config).
const repoPath = (rel) => (/^(skills|agents)\//.test(rel) ? rel : /^kaizen\/(hooks|tools)\//.test(rel) ? rel.slice(7) : null);
const blobId = (b) => crypto.createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
// The git blob ids a copy can stand for: its bytes, and with every CRLF turned into LF (a clone that checks out CRLF).
const blobIds = (b) => [blobId(b), ...(b.includes('\r\n') ? [blobId(Buffer.from(b.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'))] : [])];

// Of the installed copies the recorded hash does not match, those whose bytes are a version the clone's history held at the same
// path: Kaizen's own older copies, not owner edits. One git call; any failure (no git, no repo, timeout) finds none, so the
// recorded-hash rule decides. A path git quotes (non-ASCII) never matches.
function olderCopies(kaizen, abs, rels) {
  const want = rels.map((rel) => [rel, repoPath(rel)]).filter(([, p]) => p !== null);
  const found = new Set();
  if (!want.length) return found;
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', kaizen, 'log', '--branches', '--tags', '--remotes', 'HEAD', '--full-history', '-m', '--format=', '--raw', '--no-abbrev', '--', ...want.map(([, p]) => p)],
    { encoding: 'utf8', timeout: 20000, maxBuffer: 1 << 26 });
  if (r.error || r.status !== 0) return found;
  const held = new Set();
  for (const line of r.stdout.split('\n')) {
    const [meta, ...paths] = line.trimEnd().split('\t');
    const f = meta.split(' ');
    if (f.length !== 5 || !f[0].startsWith(':') || !paths.length) continue;
    for (const [id, p] of [[f[2], paths[0]], [f[3], paths[paths.length - 1]]]) if (!/^0+$/.test(id)) held.add(`${p}\0${id}`);
  }
  for (const [rel, p] of want) if (blobIds(fs.readFileSync(abs(rel))).some((id) => held.has(`${p}\0${id}`))) found.add(rel);
  return found;
}

// The absolute path of a target-relative path. Stops when the path leaves the target or when any existing component below
// the target (up to the file) is a link or junction, so no write, move or remove can be redirected. The target itself may be a link.
function resolveIn(t, rel) {
  const p = path.resolve(t, rel);
  const r = path.relative(t, p);
  if (r === '' || r.startsWith('..') || path.isAbsolute(r)) throw new Stop(`${rel} is outside the target, stopped`);
  let cur = t;
  for (const part of r.split(path.sep)) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch { break; }
    if (st.isSymbolicLink()) throw new Stop(`${rel} is a link, stopped`);
  }
  return p;
}

// The kaizen/ path of the script a hook command runs (`node "<script>.mjs"`), or null for any other command.
function scriptRel(t, command) {
  const m = /^\s*node(?:\.exe)?\s+"([^"]+\.mjs)"/.exec(command);
  if (!m) return null;
  const r = path.relative(path.resolve(t, 'kaizen'), path.resolve(m[1]));
  return r === '' || r.startsWith('..') || path.isAbsolute(r) ? null : `kaizen/${r.split(path.sep).join('/')}`;
}

// One planning context per run: the actions (a printed line and an optional write that may return a replacement line).
function context(t, stamp) {
  const actions = [];
  const add = (line, run) => actions.push({ line, run });
  const abs = (rel) => resolveIn(t, rel);
  const shaOf = (rel) => {
    const p = abs(rel);
    if (!fs.existsSync(p)) return null;
    if (!fs.statSync(p).isFile()) throw new Stop(`${rel} is not a file, stopped`);
    return sha(fs.readFileSync(p));
  };
  // Where the plan writes, for the check of the folders above.
  const writes = [];
  const put = (from, to) => {
    writes.push(to);
    return () => { fs.mkdirSync(path.dirname(to), { recursive: true }); if (Buffer.isBuffer(from)) fs.writeFileSync(to, from); else fs.copyFileSync(from, to); };
  };
  // Moves (or copies) an existing file to kaizen/backups/<stamp>/<rel>; a backup is never overwritten.
  const backup = (rel, move) => {
    const dest = `kaizen/backups/${stamp}/${rel}`;
    const [from, to] = [abs(rel), abs(dest)];
    if (fs.existsSync(to)) throw new Stop(`backup ${dest} already exists, stopped`);
    writes.push(to);
    add(`backup ${rel} -> ${dest}`, () => {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      (move ? fs.renameSync : fs.copyFileSync)(from, to);
    });
    return dest;
  };
  // Removes the folders a file leaves empty, never the target itself.
  const prune = (p) => {
    for (let d = path.dirname(p); d !== t && d.startsWith(t); d = path.dirname(d)) {
      try { fs.rmdirSync(d); } catch { break; }
    }
  };
  // Removes a file and the folders it leaves empty.
  const drop = (rel) => {
    const p = abs(rel);
    return () => { fs.rmSync(p); prune(p); };
  };
  // For a file a backup already moved away: only the folders it left empty go.
  const dropMoved = (rel) => {
    const p = abs(rel);
    return () => prune(p);
  };
  return { actions, add, abs, shaOf, put, backup, drop, dropMoved, writes };
}

// Stops when a file stands where a folder above dest is needed: the run would fail there, half done.
function needsFolders(t, dest) {
  const named = (p) => path.relative(t, p).replace(/\\/g, '/');
  let cur = t;
  for (const part of ['', ...path.relative(t, path.dirname(dest)).split(path.sep)]) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.statSync(cur); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (!st.isDirectory()) throw new Stop(`${named(cur) || 'the target'} is a file, so ${named(dest)} cannot be written, stopped`);
  }
}

const HEX = /^[0-9a-f]{64}$/;
// A matcher of plain tool names joined by | is the only shape the installer merges; anything else stays as the owner wrote it.
const PLAIN_MATCHER = /^[A-Za-z0-9_]+(\|[A-Za-z0-9_]+)*$/;
function readManifest(t) {
  const file = resolveIn(t, 'kaizen/manifest.json');
  if (!fs.existsSync(file)) return null;
  const text = readText(file, 'kaizen/manifest.json');
  let m = null;
  try { m = JSON.parse(text); } catch { /* reported below */ }
  const ok = isObject(m)
    && isObject(m.files) && Object.values(m.files).every((h) => isString(h) && HEX.test(h))
    && Array.isArray(m.hooks) && m.hooks.every((h) => isObject(h) && isString(h.event) && isString(h.command))
    && Array.isArray(m.backups) && m.backups.every((b) => isObject(b) && isString(b.path) && isString(b.backup))
    && (m.core === undefined || (isObject(m.core) && typeof m.core.created === 'boolean' && isString(m.core.sep) && (m.core.overlay === undefined || typeof m.core.overlay === 'boolean')))
    && (m.overlay === undefined || isString(m.overlay))
    && (m.replaced === undefined || (Array.isArray(m.replaced) && m.replaced.every((r) => isObject(r) && isString(r.event) && Number.isInteger(r.at) && isObject(r.group) && Array.isArray(r.group.hooks))))
    && (m.settings === undefined || (isObject(m.settings) && typeof m.settings.created === 'boolean'))
    && (m.env === undefined || (isObject(m.env) && Object.values(m.env).every(isString)))
    && (m.deny === undefined || (isObject(m.deny) && isStrings(m.deny.kaizen) && isStrings(m.deny.overlay)))
    && (m.outputStyle === undefined || (isObject(m.outputStyle) && isString(m.outputStyle.value) && (m.outputStyle.hadPrevious === undefined
      ? m.outputStyle.previous === null || isString(m.outputStyle.previous)
      : typeof m.outputStyle.hadPrevious === 'boolean' && (!m.outputStyle.hadPrevious || Object.hasOwn(m.outputStyle, 'previous')))));
  if (!ok) throw new Stop(BAD_MANIFEST);
  return { ...m, core: m.core ?? { created: false, sep: '' }, settings: m.settings ?? { created: false }, replaced: m.replaced ?? [] };
}

function readSettings(t) {
  const file = resolveIn(t, 'settings.json');
  if (!fs.existsSync(file)) return null;
  const text = readText(file, 'settings.json');
  let s;
  try { s = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Stop('cannot parse settings.json, stopped'); }
  if (!isObject(s) || (s.hooks !== undefined && !(isObject(s.hooks) && Object.values(s.hooks).every(Array.isArray)))) throw new Stop(BAD_HOOKS);
  if (s.env !== undefined && !(isObject(s.env) && (s.env.KAIZEN_ROOT === undefined || isString(s.env.KAIZEN_ROOT)))) throw new Stop(BAD_ENV);
  if (s.permissions !== undefined && !isPermissions(s.permissions)) throw new Stop(BAD_PERMISSIONS);
  return s;
}
const writeSettings = (t, s) => () => {
  fs.mkdirSync(t, { recursive: true });
  fs.writeFileSync(path.join(t, 'settings.json'), `${JSON.stringify(s, null, 2)}\n`);
};

// Removes every settings entry that runs one of the commands; returns one record per removed entry. Groups left with no
// hook are dropped, and so are an event and the `hooks` key left empty.
function stripHooks(settings, entries) {
  const out = [];
  for (const { event, command } of entries) {
    const groups = settings.hooks?.[event];
    if (!groups) continue;
    const before = out.length;
    const keep = [];
    for (const g of groups) {
      const list = Array.isArray(g?.hooks) ? g.hooks : null;
      const rest = list?.filter((h) => h?.command !== command);
      if (rest && rest.length !== list.length) {
        out.push({ event, matcher: g.matcher || '*', command });
        if (rest.length) keep.push({ ...g, hooks: rest });
      } else keep.push(g);
    }
    if (out.length === before) continue;
    if (keep.length) settings.hooks[event] = keep; else delete settings.hooks[event];
  }
  if (out.length && !Object.keys(settings.hooks).length) delete settings.hooks;
  return out;
}

// The script name of a hook entry that runs `.../hooks/<name>/<name>.mjs` (any folder, any slash, path quoted or not),
// lower-cased, or null.
const hookName = (command) => {
  const m = /^\s*node(?:\.exe)?\s+(?:"([^"]+)"|(\S+))/.exec(String(command));
  return m ? /(?:^|[\\/])hooks[\\/]([^\\/]+)[\\/]\1\.mjs$/i.exec(m[1] ?? m[2])?.[1].toLowerCase() ?? null : null;
};

// Removes the entries that run a wanted Kaizen hook of the same event from another path (a clone, an older install). With
// `adopt` (no earlier manifest, so nothing records who wrote them) the entries that already run a wanted command count too.
// Returns one record per touched group, its place and the removed hooks, so uninstall can put them back. A group left with no
// hook goes.
function takeForeign(settings, wanted, adopt) {
  const out = [];
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    const mine = wanted.filter((w) => w.event === event);
    const names = new Set(mine.map((w) => hookName(w.command)).filter(Boolean));
    const before = out.length;
    const keep = [];
    groups.forEach((g, at) => {
      const list = Array.isArray(g?.hooks) ? g.hooks : [];
      const gone = list.filter((h) => names.has(hookName(h?.command)) && (adopt || !mine.some((w) => w.command === h.command)));
      if (!gone.length) { keep.push(g); return; }
      out.push({ event, at, group: { ...g, hooks: gone } });
      if (gone.length < list.length) keep.push({ ...g, hooks: list.filter((h) => !gone.includes(h)) });
    });
    if (out.length === before) continue;
    if (keep.length) settings.hooks[event] = keep; else delete settings.hooks[event];
  }
  return out;
}

// Puts the groups takeForeign removed back at their old place, unless the event already runs every one of their commands.
function restoreForeign(settings, records) {
  const out = [];
  for (const { event, at, group } of records) {
    const groups = ((settings.hooks ??= {})[event] ??= []);
    const have = new Set(groups.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks.map((h) => h?.command) : [])));
    if (group.hooks.every((h) => have.has(h?.command))) continue;
    groups.splice(Math.min(at, groups.length), 0, group);
    out.push(...group.hooks.map((h) => `restore hook ${event} ${h.command}`));
  }
  return out;
}

// Puts outputStyle back to exactly what it was (any JSON value), or removes the key when there was none; returns the plan line.
// An old record has no hadPrevious: a null previous meant there was none.
function revertStyle(settings, rec) {
  if (!(rec.hadPrevious ?? rec.previous !== null)) {
    delete settings.outputStyle;
    return 'restore outputStyle (none)';
  }
  settings.outputStyle = rec.previous;
  return `restore outputStyle ${isString(rec.previous) ? rec.previous : JSON.stringify(rec.previous)}`;
}

// ---- install ----
function planInstall(t, kaizen, stamp, now, overlay) {
  const { actions, add, abs, shaOf, put, backup, drop, dropMoved, writes } = context(t, stamp);
  const prev = readManifest(t);
  const was = prev?.files ?? {};
  // Names that differ only in case are the same file on Windows and macOS.
  const wasByLower = new Map(Object.keys(was).map((k) => [k.toLowerCase(), k]));
  const files = {};
  let backups = [...(prev?.backups ?? [])];
  const settings = readSettings(t);
  let core = prev?.core ?? { created: false, sep: '' };
  // Only --no-overlay gets here with an overlay on record and none to read: what it placed stays, as the owner's own.
  const forgets = !overlay && prev?.overlay !== undefined;

  const cfile = abs('CLAUDE.md');
  const hadCore = fs.existsSync(cfile);
  if (forgets) {
    if (core.overlay && hadCore) add('keep as yours: owner text of CLAUDE.md (overlay forgotten)');
    core = { created: core.created, sep: core.sep };
  }
  const old = hadCore ? fs.readFileSync(cfile, 'latin1') : '';
  const coreText = fs.readFileSync(`${kaizen}/CORE.md`, 'latin1');
  // With an overlay the wanted file is the owner text plus the block; without one it is the file as it is, block refreshed.
  const c = coreUpdate(overlay ? overlay.rules : old, coreText, kaizen);
  if (c.status === 'invalid') throw new Stop(BAD_MARKERS);
  const writeCore = () => { fs.mkdirSync(t, { recursive: true }); fs.writeFileSync(cfile, Buffer.from(c.text, 'latin1')); };
  if (overlay) {
    const owned = prev?.core.overlay === true;
    // Equal text is left alone only when an earlier overlay install owns the file; else it is backed up so uninstall can restore it.
    if (hadCore && c.text === old && owned) add('core up to date');
    else {
      let created = owned ? prev.core.created : !hadCore;
      if (hadCore) {
        const dest = backup('CLAUDE.md', false);
        if (!owned && !backups.some((b) => b.path === 'CLAUDE.md')) {
          if (!prev) backups.push({ path: 'CLAUDE.md', backup: dest });
          else {
            // Switching from a plain install: the owner's text is the file without the Kaizen block, never the raw file.
            const own = coreStrip(old, prev.core.sep);
            if (own.status === 'invalid') throw new Stop(BAD_MARKERS);
            if (own.text !== '' || !prev.core.created) {
              const keep = `kaizen/backups/${stamp}/owner/CLAUDE.md`;
              if (fs.existsSync(abs(keep))) throw new Stop(`backup ${keep} already exists, stopped`);
              writes.push(abs(keep));
              add(`backup CLAUDE.md (owner text) -> ${keep}`, () => { fs.mkdirSync(path.dirname(abs(keep)), { recursive: true }); fs.writeFileSync(abs(keep), Buffer.from(own.text, 'latin1')); });
              backups.push({ path: 'CLAUDE.md', backup: keep });
            } else created = true;
          }
        }
      }
      core = { created, sep: c.sep ?? '', overlay: true };
      add('core from overlay', writeCore);
    }
  } else if (c.status === 'up to date') add('core up to date');
  else {
    if (hadCore) backup('CLAUDE.md', false);
    if (c.status === 'appended') core = { created: !hadCore, sep: c.sep };
    add(`core ${c.status}`, writeCore);
  }

  const src = ownedFiles(kaizen);
  for (const [name, plugin] of Object.entries(PLUGIN_OF)) {
    const mine = [...src.keys()].filter((k) => k.startsWith(`skills/${name}/`));
    if (settings?.enabledPlugins?.[plugin] !== true || !mine.length) continue;
    mine.forEach((k) => src.delete(k));
    add(`skip skills/${name}: provided by plugin ${plugin}`);
  }
  for (const [rel, from] of overlay?.files ?? []) {
    // An account map no install recorded was put there by hand: with other bytes it is the owner's, never moved away.
    if (rel === ACCOUNTS && !wasByLower.has(rel) && shaOf(rel) !== null && shaOf(rel) !== sha(from)) add(`keep existing ${rel}`);
    else src.set(rel, from);
  }
  // The guard config is the owner's once it exists: a file the manifest does not own is kept, never replaced. The clone's
  // private terms file (git-ignored, so absent on a fresh clone) is copied for commit-guard.
  if (shaOf(GUARDS_FILE) !== null && !wasByLower.has(GUARDS_FILE)) add(`keep existing ${GUARDS_FILE}`);
  else src.set(GUARDS_FILE, `${kaizen}/hooks/guards.default.json`);
  if (fs.existsSync(`${kaizen}/checks/private-terms.local.txt`)) src.set('kaizen/private-terms.txt', `${kaizen}/checks/private-terms.local.txt`);
  const srcLower = new Set([...src.keys()].map((k) => k.toLowerCase()));
  const retiring = RETIRED.map((n) => `agents/${n}`).filter((rel) => shaOf(rel) !== null);
  const keptEdited = new Set();
  const keptSource = new Set();
  const hashes = new Map([...src].map(([rel, from]) => [rel, sha(bytesOf(from))]));
  // The copies the recorded-hash rule would keep: installed, recorded, and equal to neither the new source nor the recorded hash.
  const differing = [];
  for (const rel of src.keys()) {
    const key = wasByLower.get(rel.toLowerCase());
    const have = key === undefined ? null : shaOf(rel);
    if (have !== null && have !== hashes.get(rel) && have !== was[key]) differing.push(rel);
  }
  for (const [rel, h] of Object.entries(was)) {
    if (srcLower.has(rel.toLowerCase()) || retiring.includes(rel) || (forgets && fromAnOverlay(rel))) continue;
    const have = shaOf(rel);
    if (have !== null && have !== h) differing.push(rel);
  }
  const older = olderCopies(kaizen, abs, differing);
  for (const [rel, from] of src) {
    const next = hashes.get(rel);
    const have = shaOf(rel);
    const key = wasByLower.get(rel.toLowerCase());
    files[rel] = next;
    if (have === null) add(`write ${rel}`, put(from, abs(rel)));
    else if (key === undefined) {
      // Owner content, even when its bytes match: it is not in the manifest, so uninstall must give it back.
      backups.push({ path: rel, backup: backup(rel, true) });
      add(`write ${rel}`, put(from, abs(rel)));
    } else if (have === next) continue;
    else if (have === was[key]) add(`replace ${rel}`, put(from, abs(rel)));
    else if (older.has(rel)) { backup(rel, false); add(`replace ${rel}`, put(from, abs(rel))); }
    else { files[rel] = was[key]; keptSource.add(rel); add(`keep owner-edited ${rel}`); }
  }
  for (const rel of retiring) backups.push({ path: rel, backup: backup(rel, true) });
  // Files Kaizen no longer ships leave the manifest; the file goes too unless the owner changed it or the retire step took it.
  for (const [rel, h] of Object.entries(was)) {
    if (srcLower.has(rel.toLowerCase()) || retiring.includes(rel)) continue;
    const have = shaOf(rel);
    if (forgets && fromAnOverlay(rel)) {
      if (have !== null) add(`keep as yours: ${rel} (overlay forgotten)`);
      continue;
    }
    if (have === h) add(`remove ${rel}`, drop(rel));
    else if (older.has(rel)) { backup(rel, true); add(`remove ${rel}`, dropMoved(rel)); }
    else if (have !== null) { keptEdited.add(rel); add(`keep owner-edited ${rel}`); }
  }

  // No earlier backup goes back over what stays: its record leaves with it. An original whose place is empty still returns.
  if (forgets) backups = backups.filter((b) => !(b.path === 'CLAUDE.md' || (fromAnOverlay(b.path) && shaOf(b.path) !== null)));

  // Hooks: every snippet command stays in settings.json and in the manifest. A recorded command that left the snippet is
  // removed too, unless its script was kept because the owner edited it.
  const home = path.resolve(t, 'kaizen').replace(/\\/g, '/');
  const snippet = JSON.parse(fs.readFileSync(`${kaizen}/hooks/settings.snippet.json`, 'utf8').split('<KAIZEN_HOME>').join(home));
  const wanted = Object.entries(snippet.hooks).flatMap(([event, groups]) => groups.map((group) => ({ event, group, command: group.hooks[0].command })));
  const inSnippet = (h) => wanted.some((w) => w.event === h.event && w.command === h.command);
  const left = (prev?.hooks ?? []).filter((h) => !inSnippet(h));
  const stale = left.filter((h) => !keptEdited.has(scriptRel(t, h.command)));
  const hooks = [...wanted.map(({ event, command }) => ({ event, command })), ...left.filter((h) => !stale.includes(h))];
  const next = settings ?? {};
  const removed = stripHooks(next, stale);
  const foreign = takeForeign(next, wanted, !prev);
  const replaced = [...(prev?.replaced ?? []), ...foreign];
  const added = [];
  const updated = [];
  next.hooks = next.hooks || {};
  for (const { event, group, command } of wanted) {
    const list = next.hooks[event] = next.hooks[event] || [];
    const live = list.flatMap((x) => (Array.isArray(x?.hooks) ? x.hooks : [])).filter((h) => h?.command === command);
    if (live.length) {
      // A guard's timeout is part of its fail-closed contract, so an earlier install follows the snippet value exactly. Any other
      // Kaizen hook is only raised: a timeout below the snippet value kills the hook before its own budget ends, while a higher
      // one never does and stays as the owner set it. The matcher gains the snippet alternatives it lacks and keeps the owner's
      // extra ones; a group that holds a guard, or a hook Kaizen does not register on this event, is never widened.
      const want = group.hooks[0];
      for (const h of live) {
        const behind = want.onFailure === 'block' ? h.timeout !== want.timeout : typeof h.timeout !== 'number' || h.timeout < want.timeout;
        if (behind) { updated.push({ event, command, from: h.timeout ?? 'none', to: want.timeout }); h.timeout = want.timeout; }
      }
      if (typeof group.matcher !== 'string') continue;
      for (const g of list) {
        // An omitted, empty or wildcard matcher already covers every tool.
        if (!Array.isArray(g?.hooks) || !g.hooks.some((h) => h?.command === command) || typeof g.matcher !== 'string' || !g.matcher || g.matcher === '*') continue;
        if (!PLAIN_MATCHER.test(g.matcher)) { add(`hook matcher kept ${event} ${command}: not a plain tool list`); continue; }
        const wantNames = group.matcher.split('|');
        const have = g.matcher.split('|');
        if (!wantNames.some((m) => !have.includes(m))) continue;
        // Ownership is the command on this event: the same script the owner registered on another event is theirs. A guard keeps
        // the exact matcher the doctor checks, so a group that holds one is never widened.
        const owned = g.hooks.map((h) => wanted.find((w) => w.event === event && w.command === h?.command));
        if (owned.some((w) => !w)) { add(`hook matcher kept ${event} ${command}: group shared with a non-Kaizen hook`); continue; }
        if (owned.some((w) => w.group.hooks[0].onFailure === 'block')) { add(`hook matcher kept ${event} ${command}: group holds a guard`); continue; }
        const merged = [...wantNames, ...have.filter((m) => !wantNames.includes(m))].join('|');
        updated.push({ event, command, what: 'matcher', from: g.matcher, to: merged });
        g.matcher = merged;
      }
      continue;
    }
    list.push(group);
    added.push({ event, command });
  }
  const lines = [...removed.map((h) => `remove hook ${h.event} ${h.matcher} ${h.command}`),
    ...foreign.flatMap((f) => f.group.hooks.map((h) => `remove hook ${f.event} ${f.group.matcher || '*'} ${h.command}`)), ...added.map((h) => `hook add ${h.event} ${h.command}`), ...updated.map((h) => `hook update ${h.event} ${h.command} ${h.what ?? 'timeout'} ${h.from} -> ${h.to}`)];

  // Output style: set only when the overlay names one and the owner has not changed what we set; the manifest keeps the old
  // value so uninstall can put it back. A run that names none leaves the setting alone; --no-overlay drops its record too.
  let outputStyle = forgets ? undefined : prev?.outputStyle;
  for (const k of overlay?.ignored ?? []) add(`ignore settings key ${k}`);
  if (overlay?.style !== undefined) {
    // Never name a style that no installed file defines: the file that would define it is the owner's edited copy.
    if (overlay.styleFile && keptSource.has(overlay.styleFile)) add(`keep outputStyle ${next.outputStyle ?? '(none)'} (style file owner-edited)`);
    else if (outputStyle && next.outputStyle !== outputStyle.value) add('keep owner-edited outputStyle');
    else if (next.outputStyle !== overlay.style) {
      const had = outputStyle ? (outputStyle.hadPrevious ?? outputStyle.previous !== null) : Object.hasOwn(next, 'outputStyle');
      outputStyle = { value: overlay.style, hadPrevious: had, previous: outputStyle ? outputStyle.previous : (had ? next.outputStyle : null) };
      next.outputStyle = overlay.style;
      lines.push(`set outputStyle ${overlay.style}`);
    }
  } else if (overlay && outputStyle) {
    // An overlay that no longer names a style gives back what we set, or leaves what the owner changed; either way the record goes.
    if (next.outputStyle === outputStyle.value) lines.push(revertStyle(next, outputStyle)); else add('keep owner-edited outputStyle');
    outputStyle = undefined;
  }

  // KAIZEN_ROOT: the hooks find the clone through it. Set only when absent and recorded, so a value the owner chose or changed is
  // never replaced; a recorded value that is still ours follows the clone when it moves.
  let env = prev?.env;
  const root = next.env?.KAIZEN_ROOT;
  if (env && root !== env.KAIZEN_ROOT) {
    add('keep owner-edited env KAIZEN_ROOT');
    env = undefined;
  } else if (root === undefined || (env && root !== kaizen)) {
    (next.env ??= {}).KAIZEN_ROOT = kaizen;
    lines.push(`set env KAIZEN_ROOT ${kaizen}`);
    env = { KAIZEN_ROOT: kaizen };
  } else if (root !== kaizen) add('keep existing env KAIZEN_ROOT');

  // Deny rules: the missing ones are appended, and only a rule this installer added is ever taken out again. The record
  // keeps the overlay's apart: a run without an overlay claims none of them, so --no-overlay leaves them to the owner.
  const general = readDenyRules(kaizen);
  const recorded = [...(prev?.deny?.kaizen ?? []), ...(overlay ? prev?.deny?.overlay ?? [] : [])];
  const haveDeny = next.permissions?.deny ?? [];
  const wantedDeny = [...new Set([...general, ...(overlay?.deny ?? [])])];
  const dropping = new Set(recorded.filter((r) => !wantedDeny.includes(r)));
  const fresh = wantedDeny.filter((r) => !haveDeny.includes(r));
  const ours = new Set([...recorded, ...fresh]);
  const fromOverlay = overlay ? [...new Set(overlay.deny)].filter((r) => ours.has(r)) : [];
  const fromKaizen = [...new Set(general)].filter((r) => ours.has(r) && !fromOverlay.includes(r));
  const dropped = [...new Set(haveDeny.filter((r) => dropping.has(r)))];
  if (fresh.length || dropped.length) {
    setDeny(next, [...haveDeny.filter((r) => !dropping.has(r)), ...fresh]);
    lines.push(...dropped.map((r) => `remove deny ${r}`), ...fresh.map((r) => `add deny ${r}`));
  }
  const deny = fromKaizen.length || fromOverlay.length ? { kaizen: fromKaizen, overlay: fromOverlay } : undefined;
  if (forgets) {
    const stays = [
      ...(prev.outputStyle && next.outputStyle === prev.outputStyle.value ? [`outputStyle ${prev.outputStyle.value}`] : []),
      ...(prev.deny?.overlay ?? []).filter((r) => haveDeny.includes(r)).map((r) => `deny ${r}`),
    ];
    if (stays.length) add(`keep as yours: settings.json ${stays.join(', ')} (overlay forgotten)`);
  }

  if (lines.length) {
    if (settings) backup('settings.json', false);
    lines.forEach((line, i) => add(line, i === 0 ? writeSettings(t, next) : undefined));
  }
  const created = settings === null ? lines.length > 0 || (prev?.settings.created ?? false) : prev?.settings.created ?? false;

  const overlayPath = overlay?.dir;
  const manifest = { version: version(kaizen), installedAt: now.toISOString(), files: Object.fromEntries(Object.entries(files).sort()), hooks, backups, core, settings: { created }, ...(replaced.length ? { replaced } : {}), ...(overlayPath ? { overlay: overlayPath } : {}), ...(outputStyle ? { outputStyle } : {}), ...(env ? { env } : {}), ...(deny ? { deny } : {}) };
  const same = (m) => JSON.stringify([m.version, m.files, m.hooks, m.backups, m.core, m.settings, m.overlay, m.outputStyle, m.replaced ?? [], m.env, m.deny]);
  if (!prev || same(prev) !== same(manifest)) {
    const file = abs('kaizen/manifest.json');
    add(`${prev ? 'replace' : 'write'} kaizen/manifest.json`, () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    });
  }
  // Only here: an uninstall removes, and a file in the way of nothing it writes must not block it.
  for (const dest of [abs('kaizen/manifest.json'), ...writes]) needsFolders(t, dest);
  return actions;
}

// ---- uninstall ----
function planUninstall(t, stamp) {
  const { actions, add, abs, shaOf, put, backup, drop } = context(t, stamp);
  const m = readManifest(t);
  if (!m) throw new Stop(`no Kaizen manifest in ${t.replace(/\\/g, '/')}, nothing to uninstall`);
  // Lower-cased: a restore target can differ in case from the recorded name on Windows and macOS.
  const removed = new Set();
  for (const [rel, h] of Object.entries(m.files)) {
    const have = shaOf(rel);
    if (have === h) { removed.add(rel.toLowerCase()); add(`remove ${rel}`, drop(rel)); }
    else if (have !== null) add(`keep owner-edited ${rel}`);
  }

  const cfile = abs('CLAUDE.md');
  if (m.core.overlay) {
    // The install wrote the whole file; the recorded backup, if any, is restored below. An edited copy stays in the backups.
    if (fs.existsSync(cfile)) {
      backup('CLAUDE.md', false);
      removed.add('claude.md');
      add('core removed', () => fs.rmSync(cfile));
    }
  } else if (fs.existsSync(cfile)) {
    const c = coreStrip(fs.readFileSync(cfile, 'latin1'), m.core.sep);
    if (c.status === 'invalid') throw new Stop(BAD_MARKERS);
    if (c.status === 'removed') {
      backup('CLAUDE.md', false);
      add('core removed', () => (c.text === '' && m.core.created ? fs.rmSync(cfile) : fs.writeFileSync(cfile, Buffer.from(c.text, 'latin1'))));
    }
  }

  // A hook whose script was removed is dead, so every entry that runs it goes, whatever its matcher.
  const settings = readSettings(t);
  const gone = settings ? stripHooks(settings, m.hooks.filter((h) => removed.has(scriptRel(t, h.command)?.toLowerCase()))) : [];
  // The output style goes back to the recorded previous value unless the owner changed it since.
  const ours = m.outputStyle && settings?.outputStyle === m.outputStyle.value;
  const lines = [...gone.map((h) => `remove hook ${h.event} ${h.matcher} ${h.command}`), ...(settings ? restoreForeign(settings, m.replaced) : [])];
  if (ours) lines.push(revertStyle(settings, m.outputStyle));
  // The KAIZEN_ROOT the install wrote goes unless the owner changed it since.
  const recorded = m.env?.KAIZEN_ROOT;
  const ownsRoot = isString(recorded) && settings?.env?.KAIZEN_ROOT === recorded;
  if (ownsRoot) {
    delete settings.env.KAIZEN_ROOT;
    if (!Object.keys(settings.env).length) delete settings.env;
    lines.push('remove env KAIZEN_ROOT');
  }
  // Only the deny rules the install recorded as its own go.
  const addedDeny = new Set([...(m.deny?.kaizen ?? []), ...(m.deny?.overlay ?? [])]);
  const liveDeny = settings?.permissions?.deny ?? [];
  const goneDeny = [...new Set(liveDeny.filter((r) => addedDeny.has(r)))];
  if (goneDeny.length) {
    setDeny(settings, liveDeny.filter((r) => !addedDeny.has(r)));
    lines.push(...goneDeny.map((r) => `remove deny ${r}`));
  }
  if (lines.length) {
    backup('settings.json', false);
    const save = Object.keys(settings).length === 0 && m.settings.created ? () => fs.rmSync(abs('settings.json')) : writeSettings(t, settings);
    lines.forEach((line, i) => add(line, i === 0 ? save : undefined));
  }
  if (m.outputStyle && !ours) add(settings ? 'keep owner-edited outputStyle' : 'outputStyle not restored: settings.json missing');
  if (isString(recorded) && !ownsRoot) add('keep owner-edited env KAIZEN_ROOT');

  // The first backup of a path is the owner's original; a path already in use, or restored by an earlier entry, is skipped.
  const claimed = new Set();
  for (const b of m.backups) {
    const [from, to] = [abs(b.backup), abs(b.path)];
    const skipped = `restore skipped, ${b.path} in use`;
    if (!fs.existsSync(from)) add(`skip restore ${b.path}: backup ${b.backup} is missing`);
    else if (claimed.has(b.path.toLowerCase()) || (fs.existsSync(to) && !removed.has(b.path.toLowerCase()))) add(skipped);
    else {
      claimed.add(b.path.toLowerCase());
      add(`restore ${b.backup} -> ${b.path}`, () => (fs.existsSync(to) ? skipped : put(from, to)()));
    }
  }
  // The store of the hooks, scripts and skills of one project is the owner's and has no copy elsewhere: it stays, and is named so
  // that nobody deletes the kaizen folder without knowing what is in it.
  const store = path.join(t, 'kaizen', 'projects');
  if (fs.lstatSync(store, { throwIfNoEntry: false })) {
    const { projects } = readRegistry(store);
    add(`keep kaizen/projects${projects ? ` (${projects.length} projects)` : ''}`);
  }
  add('remove kaizen/manifest.json', drop('kaizen/manifest.json'));
  return actions;
}

// ---- the daily doctor's result ----
// Another process may hold the earlier result open for a moment: its removal is tried again, as a rename is.
function removeHeld(file) {
  for (let i = 1; ; i++) {
    try { fs.rmSync(file, { force: true }); return; } catch (e) {
      if (i >= 25 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

// The result (F67) of the doctor run an install on <home>/.claude ended with, so the daily job stays quiet that day. The two
// modules run from the checkout only (an installed copy has no checks/), so they are loaded here and not at the top. Returns
// the lines to add to the output: it never throws, and never changes the exit of the install.
export async function recordDoctor({ home, code, stdout, stderr }, now) {
  const profile = path.join(home, '.claude');
  try {
    // Checked like every path below a target: nothing is written or removed through a link or junction.
    resolveIn(profile, DAILY_RESULT);
    const { doctorResult, saveReport } = await import('../daily/health-jobs.mjs');
    const { writeResult } = await import('../../checks/schedule.mjs');
    const artifact = saveReport(home, 'doctor', `${stdout}${stderr}`, now);
    writeResult(home, { schema: 1, id: 'F67', at: new Date(now).toISOString(), ...doctorResult({ code, stdout }), artifact });
    return [];
  } catch (e) {
    // No result of this run: an earlier one would keep the daily job quiet about it, so it goes and the job stays due.
    let stays = '';
    try {
      const earlier = resolveIn(profile, DAILY_RESULT);
      try { removeHeld(earlier); } catch { stays = '; the earlier result stays'; }
    } catch { /* a link on the way: nothing is removed through it, and the line names it */ }
    return [`daily doctor result not written: ${String(e.message).split('\n')[0].replace(/, stopped$/, '')}${stays}`];
  }
}

// ---- command line ----
function parse(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target') {
      o.target = argv[++i];
      if (!o.target || o.target.startsWith('--')) return null;
    } else if (a === '--overlay') {
      o.overlay = argv[++i];
      if (!o.overlay || o.overlay.startsWith('--')) return null;
    } else if (a === '--plan' || a === '--yes' || a === '--uninstall' || a === '--no-tools' || a === '--no-overlay') o[a.slice(2)] = true;
    else return null;
  }
  const noOverlay = o['no-overlay'];
  return (o.plan && o.yes) || (o.uninstall && (o.overlay || noOverlay)) || (o.overlay && noOverlay) ? null : o;
}

// Returns { code, out: lines for stdout, err }, and `doctor` when its doctor run is the daily one of the user (recordDoctor
// takes it); the clock is a parameter so tests can tell two runs apart.
export function execute(argv, now = new Date()) {
  const out = [];
  const o = parse(argv);
  if (!o) return { code: 2, out, err: USAGE };
  const t = path.resolve(o.target ?? path.join(os.homedir(), '.claude'));
  const forward = (p) => path.resolve(p).replace(/\\/g, '/');
  const typed = o.overlay && forward(o.overlay);
  const problem = typed && overlayProblem(typed, t);
  if (problem) return { code: 2, out, err: `${USAGE}\n--overlay ${typed} ${problem}` };
  try {
    // With no --overlay the run is the one with the folder the last install recorded. An uninstall does not read it.
    const recorded = typed || o.uninstall || o['no-overlay'] ? undefined : readManifest(t)?.overlay;
    // The manifest of another target, of a cloned project for one, must not choose a folder that is read: it is not looked at.
    if (recorded !== undefined && !sameFolder(path.dirname(t), os.homedir())) throw new Stop(UNASKED);
    if (recorded === '') throw unusableOverlay('""', 'the manifest records an empty folder');
    const remembered = recorded === undefined ? undefined : forward(recorded);
    const dir = typed || remembered;
    const fromRecord = remembered ? { ...readRemembered(remembered, t), dir } : undefined;
    // The external tools layer is checked first, with the Kaizen plan, so a bad fake or overlay file stops the run before any write.
    let layer = null;
    let tools = null;
    const stamp = stampOf(now);
    try {
      layer = o.uninstall || o['no-tools'] ? null : layerFor(t);
      tools = layer?.plan(dir) ?? null;
    } catch (e) { throw remembered && e.message.startsWith('deps.local.json') ? unusableOverlay(dir, e.message) : new Stop(e.message); }
    const overlay = fromRecord ?? (typed ? { ...readOverlay(typed), dir } : undefined);
    const actions = o.uninstall ? planUninstall(t, stamp) : planInstall(t, KAIZEN, stamp, now, overlay);
    if (remembered) actions.unshift({ line: `overlay ${dir} (remembered from the last install; --no-overlay leaves it out)` });
    const lines = [...actions.map((a) => a.line), ...(tools?.lines ?? [])];
    if (o.plan) return { code: 0, out: lines };
    if (!o.yes) return { code: 2, out: [...lines, 'rerun with --yes to apply'] };
    for (const a of actions) {
      const r = a.run?.();
      out.push(typeof r === 'string' ? r : a.line);
    }
    if (o.uninstall) return { code: 0, out };
    let toolFailed = false;
    if (tools) {
      const backupDir = resolveIn(t, `kaizen/backups/${stamp}`);
      const r = layer.apply(tools, { stamp, backupDir, recordFile: path.join(backupDir, 'external-tools.json') });
      out.push(...r.lines, ...r.manual);
      toolFailed = r.requiredFailed;
    }
    // The doctor checks an install in <home>/.claude, so any other target folder is skipped.
    if (path.basename(t) !== '.claude') return { code: toolFailed ? 5 : 0, out: [...out, 'doctor skipped: target is not a .claude folder'] };
    // Exit 3 means some adapter is unknown, which is normal in a scratch target; exit 4 means only liveness, the start context,
    // the schedule or the project store failed (components not live yet, sessions that start over budget, a function not run, or
    // a store that is not in order), which the doctor lines report and a fresh install cannot fix. Exit 5 (a required external
    // tool is absent) is kept only when the tool layer ran; a scratch or project install cannot fix it.
    const d = spawnSync(process.execPath, [`${KAIZEN}/checks/doctor.mjs`, '--home', path.dirname(t), '--kaizen', KAIZEN, ...doctorScopes(path.dirname(t), tools)], { encoding: 'utf8' });
    // A doctor that could not start has no output and no status.
    const stdout = d.stdout ?? '';
    const stderr = d.stderr ?? '';
    out.push(stdout.trimEnd());
    // A doctor that was killed or said nothing would otherwise leave this exit with no reason.
    const silent = !stdout.trim() && !stderr.trim();
    if (silent || d.signal) {
      const how = d.signal ? `by signal ${d.signal}` : d.status === null ? `without starting (${d.error?.code ?? 'error'})` : `with exit ${d.status}`;
      out.push(`doctor ended ${how}${silent ? ', no output' : ''}`);
    }
    const code = d.status === 3 || d.status === 4 || (d.status === 5 && !tools) ? 0 : d.status ?? 1;
    // Only the profile of the user home has a daily doctor, and only when it is the target as named: through a link from
    // elsewhere the doctor checks that other place. A project, a worker profile or a scratch target records nothing.
    const daily = path.relative(path.join(os.homedir(), '.claude'), t) === '';
    return {
      code: code === 1 ? 1 : toolFailed ? 5 : code, out, err: d.error ? `${stderr}${d.error.message}` : stderr,
      ...(daily && { doctor: { home: os.homedir(), code: d.status, stdout, stderr } }),
    };
  } catch (e) {
    return e instanceof Stop ? { code: 1, out: [...out, e.message] } : { code: 1, out, err: e.message };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // A session or shell started from a git hook has GIT_DIR and its kind set, and git would then answer for that repository and
  // not for this clone: the manifest would record its commit. GIT_CONFIG* stays, it is how the user hands git its settings.
  for (const name of Object.keys(process.env)) if (/^GIT_(?!CONFIG)/i.test(name)) delete process.env[name];
  const r = execute(process.argv.slice(2));
  if (r.doctor) r.out.push(...await recordDoctor(r.doctor, new Date()));
  if (r.out.length) console.log(r.out.join('\n'));
  if (r.err) console.error(r.err);
  process.exitCode = r.code;
}
