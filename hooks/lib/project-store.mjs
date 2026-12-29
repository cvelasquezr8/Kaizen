// Reads the store of the hooks, scripts and skills that belong to one project of this machine, and answers which project a session is in.
// It only reads and starts no process: hooks call it on every tool call, and git refuses the repositories on the WSL share anyway.
// A wrong match would run the hook of another project, so whatever cannot be told for sure gives no project and no `ok`.
// How it reads: in the registry gitDirs are absolute, addedAt and quote are text, the digest is lowercase hex and timeoutS is any number
// from 1 to 25. A relative path in a git file starts at the folder of that file. A session folder that is not on disk is compared as named.
// An item file that cannot be read makes its item 'changed'.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderDigest } from '../../tools/skill-scan/skill-scan.mjs';
import { pathKey, wslPath } from './written-repos.mjs';

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const TYPES = ['hook', 'script', 'skill'];
const EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart', 'SubagentStart'];
const MAX_GIT_FILE = 4096; // the files that link a worktree hold one path each

// The file reads that find the project. A test passes a stand-in to run the share cases without a distribution.
const DISK = {
  real(p) {
    try { return fs.realpathSync.native(p); } catch { return p; } // not there: compared as named
  },
  kind(p) {
    try {
      const stat = fs.lstatSync(p, { throwIfNoEntry: false });
      if (!stat) return null;
      return stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file';
    } catch { return 'unreadable'; } // the walk stops here: a folder further up may be another repository
  },
  read(p) {
    try {
      const stat = fs.statSync(p);
      return stat.isFile() && stat.size <= MAX_GIT_FILE ? fs.readFileSync(p, 'utf8') : null;
    } catch { return null; }
  },
};

// One place for every profile and project-scope install of a user, so it depends on nothing but the home folder.
export const storeDir = (home = os.homedir()) => path.join(home, '.claude', 'kaizen', 'projects');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isName = (v) => typeof v === 'string' && NAME.test(v);
const isAbsolute = (v) => typeof v === 'string' && path.isAbsolute(v);
// A recorded file stays inside the folder of its item.
const isInner = (f) => typeof f === 'string' && f !== '' && !/^\/|^[a-z]:|\\/i.test(f) && !f.split('/').includes('..');

const KEYS = ['version', 'projects'];
const PROJECT_KEYS = ['id', 'roots', 'gitDirs', 'items'];
const ITEM_KEYS = ['name', 'type', 'digest', 'files', 'event', 'matcher', 'timeoutS', 'addedAt', 'quote'];
// A misspelt optional key would be dropped in silence, so a key outside the form rejects the file.
const extraKey = (object, keys) => Object.keys(object).find((k) => !keys.includes(k));
// The key is content of the file: kept to one short line.
const shown = (key) => key.replace(/[\s\p{C}]+/gu, ' ').slice(0, 40);

// The first field of an item that has another form, or null.
function itemProblem(item) {
  if (!isObject(item)) return 'item';
  const { name, type, digest, files, event, matcher, timeoutS, addedAt, quote } = item;
  if (!isName(name)) return 'name';
  if (!TYPES.includes(type)) return 'type';
  if (typeof digest !== 'string' || !DIGEST.test(digest)) return 'digest';
  if (!Array.isArray(files) || !files.length || !files.every(isInner)) return 'files';
  if (type === 'hook' ? !EVENTS.includes(event) : event !== undefined) return 'event';
  if (matcher !== undefined && typeof matcher !== 'string') return 'matcher';
  if (timeoutS !== undefined && !(typeof timeoutS === 'number' && timeoutS >= 1 && timeoutS <= 25)) return 'timeoutS';
  if (typeof addedAt !== 'string') return 'addedAt';
  if (typeof quote !== 'string') return 'quote';
  return null;
}

// What is wrong with the form of the registry, or null. It names fields and positions; of the content only an unknown key is shown.
function formProblem(data) {
  const other = (at) => `another form at ${at}`;
  const outside = (at, key) => `a key outside the form at ${at}: ${shown(key)}`;
  if (!isObject(data)) return other('version or projects');
  let key = extraKey(data, KEYS);
  if (key !== undefined) return outside('the top level', key);
  if (data.version !== 1 || !Array.isArray(data.projects)) return other('version or projects');
  const ids = new Set();
  for (const [i, project] of data.projects.entries()) {
    const at = `projects[${i}]`;
    if (!isObject(project)) return other(at);
    key = extraKey(project, PROJECT_KEYS);
    if (key !== undefined) return outside(at, key);
    const { id, roots, gitDirs, items } = project;
    if (!isName(id) || ids.has(id)) return other(`${at}.id`);
    ids.add(id);
    if (!Array.isArray(roots) || !roots.length || !roots.every(isAbsolute)) return other(`${at}.roots`);
    if (!Array.isArray(gitDirs) || !gitDirs.every(isAbsolute)) return other(`${at}.gitDirs`);
    if (!Array.isArray(items)) return other(`${at}.items`);
    const names = new Set();
    for (const [j, item] of items.entries()) {
      key = isObject(item) ? extraKey(item, ITEM_KEYS) : undefined;
      if (key !== undefined) return outside(`${at}.items[${j}]`, key);
      const field = itemProblem(item) ?? (names.has(item.name) ? 'name' : null);
      if (field) return other(`${at}.items[${j}].${field}`);
      names.add(item.name);
    }
  }
  return null;
}

// { projects }, { missing: true } with no registry, or { problem }. Never throws. One bad entry rejects the whole file:
// there is no telling which other part of it to trust.
export function readRegistry(store) {
  const file = path.join(store, 'registry.json');
  let text;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return { problem: 'registry.json is a link' };
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? { missing: true } : { problem: `registry.json cannot be read (${e.code})` };
  }
  let data;
  try { data = JSON.parse(text); } catch { return { problem: 'registry.json is not JSON' }; }
  const where = formProblem(data);
  return where ? { problem: `registry.json has ${where}` } : { projects: data.projects };
}

// A path read from a git file of `base`: relative to it, and on the WSL share a Linux path belongs to the share `base` was named with.
function fromGitFile(base, named) {
  const share = wslPath(base)?.share;
  return share && /^\/(?!\/)/.test(named) ? path.resolve(share + named.replaceAll('/', '\\')) : path.resolve(base, named);
}

// The common git folder behind the `.git` file of the folder `at`, or null. A linked worktree has such a file, its git folder names it
// back and lies in the `worktrees` folder of the common one. A folder can write the first two for itself and name any repository as the
// common one; the place cannot be had without writing inside that repository.
function linkedCommonDir(dotGit, at, io) {
  const named = /^gitdir: (.+?)\r?\n?$/.exec(io.read(dotGit) ?? '')?.[1];
  if (!named) return null;
  const gitDir = fromGitFile(at, named);
  const back = io.read(path.join(gitDir, 'gitdir'))?.trimEnd();
  if (!back) return null;
  const backFile = fromGitFile(gitDir, back);
  if (pathKey(path.join(io.real(path.dirname(backFile)), path.basename(backFile))) !== pathKey(dotGit)) return null;
  const common = io.read(path.join(gitDir, 'commondir'))?.trimEnd();
  if (!common) return null;
  const commonDir = fromGitFile(gitDir, common);
  return pathKey(path.dirname(io.real(gitDir))) === pathKey(io.real(path.join(commonDir, 'worktrees'))) ? commonDir : null;
}

// The common git folder of the repository that holds `dir`, shared by all its worktrees, or null. A `.git` that is a link could lead to any
// repository, so it gives null; the folders above are another repository and are not asked.
export function commonDirOf(dir, io = DISK) {
  if (!isAbsolute(dir)) return null;
  for (let at = path.resolve(io.real(dir)); ; at = path.dirname(at)) {
    const dotGit = path.join(at, '.git');
    const kind = io.kind(dotGit);
    if (kind === 'file') return linkedCommonDir(dotGit, at, io);
    if (kind) return kind === 'dir' ? dotGit : null;
    if (path.dirname(at) === at) return null;
  }
}

const only = (hits, by) => {
  if (hits.length > 1) return { project: null, ambiguous: hits.map((p) => p.id) };
  return hits.length ? { project: hits[0], by } : { project: null };
};

// The project of a session that started in `sessionDir`: { project, by: 'root' | 'git' }, or { project: null }, with `ambiguous` (the ids)
// when two projects match equally well. The most specific root wins; the common git folder counts only when no root matches.
export function projectOf(sessionDir, projects, io = DISK) {
  if (!isAbsolute(sessionDir)) return { project: null };
  const key = (p) => pathKey(path.resolve(io.real(p)));
  const here = key(sessionDir);
  const holds = (root) => here === root || here.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  // The length of the closest root of each project that holds the session folder, 0 for none.
  const depths = projects.map((p) => Math.max(0, ...p.roots.map(key).filter(holds).map((root) => root.length)));
  const deepest = Math.max(0, ...depths);
  if (deepest) return only(projects.filter((p, i) => depths[i] === deepest), 'root');
  const common = commonDirOf(sessionDir, io);
  if (!common) return { project: null };
  const wanted = key(common);
  return only(projects.filter((p) => p.gitDirs.some((d) => key(d) === wanted)), 'git');
}

export const itemDir = (store, projectId, item) => path.join(store, projectId, `${item.type}s`, item.name);

// Every entry under the folder, with its path relative to it with `/`. Links are listed, not followed.
function entriesIn(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const entry = { name: e.name, rel: `${prefix}${e.name}`, link: e.isSymbolicLink(), folder: e.isDirectory() };
    return entry.folder ? [entry, ...entriesIn(path.join(dir, e.name), `${entry.rel}/`)] : [entry];
  });
}

// Whether the folder of a recorded item still is what was recorded: 'ok', 'missing', 'changed' or 'link'. A link below the store could
// lead anywhere and change after this check, so it is never followed; the store itself may be reached through one.
export function itemState(store, projectId, item) {
  const dir = itemDir(store, projectId, item);
  try {
    let at = store;
    let stat;
    for (const part of path.relative(store, dir).split(path.sep)) {
      at = path.join(at, part);
      stat = fs.lstatSync(at);
      if (stat.isSymbolicLink()) return 'link';
    }
    if (!stat.isDirectory()) return 'missing';
    const entries = entriesIn(dir);
    // The digest leaves out whatever is named .git, so a folder that holds one is not covered by it.
    if (entries.some((e) => e.name.toLowerCase() === '.git')) return 'changed';
    if (entries.some((e) => e.link)) return 'link';
    const files = entries.filter((e) => !e.folder).map((e) => e.rel);
    // The list first: a file nobody recorded is not even read.
    if (files.sort().join('\0') !== [...item.files].sort().join('\0')) return 'changed';
    return folderDigest(dir) === item.digest ? 'ok' : 'changed';
  } catch (e) {
    return e.code === 'ENOENT' ? 'missing' : 'changed'; // what cannot be read is not what was recorded
  }
}
