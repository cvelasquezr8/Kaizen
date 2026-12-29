// Reads the store of the hooks, scripts and skills that belong to one project of this machine, and answers which project a session is in.
// It only reads and starts no process: hooks call it on every tool call, and git refuses the repositories on the WSL share anyway.
// A wrong match would run the hook of another project, so whatever cannot be told for sure gives no project and no `ok`.
// How it reads: in the registry gitDirs are absolute, addedAt and quote are text, the digest is lowercase hex and timeoutS is any number
// from 1 to 25. A relative path in a git file starts at the folder of that file. An item file that cannot be read makes its item 'changed'.
// An absolute path has no NUL, and on Windows it names its drive, or a server and a share.
// Folders are compared by real path. On Windows only A to Z is folded; on the WSL share the two host names are one, the distribution folds
// A to Z and the Linux part keeps its case. A folder that is not there takes the real path of its nearest existing parent plus the rest. A
// name that is there and does not resolve, or any error other than not found, gives no project (a root or gitDir like that holds nothing).
// Whoever writes the registry records real paths. A root on another volume (drive, or share) than the session folder, as named and as real,
// is never touched, so one written through a link or another drive name may miss, and may also leave the session to the project of an outer
// folder. A gitDir on another volume is touched only when the session's own `.git` file names, as written, a folder directly in its
// `worktrees`.
// The back name read in a recorded repository is resolved wherever it points: a copied or forged `.git` file that names a recorded worktree
// kept on an absent share reaches for that share.
// A session in a bare repository that lies inside another repository belongs to the outer one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderDigest } from '../../tools/skill-scan/skill-scan.mjs';
import { wslPath } from './written-repos.mjs';

export const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DIGEST = /^[0-9a-f]{64}$/;
export const TYPES = ['hook', 'script', 'skill'];
export const EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart', 'SubagentStart'];
const MAX_GIT_FILE = 4096; // the files that link a worktree hold one path each

// A git file holds one short line. A size of 0 is also what a pipe on the share shows, and opening one blocks every session on the share.
const isGitFile = (stat) => stat.isFile() && stat.size >= 1 && stat.size <= MAX_GIT_FILE;

// The file reads that find the project. A test passes a stand-in to run the share cases without a distribution.
const DISK = {
  // The real folder; for one that is not there, below the real folder of the nearest parent that is. null when it cannot be told.
  real(p) {
    const rest = [];
    for (let at = path.resolve(p); ; at = path.dirname(at)) {
      try { return path.join(fs.realpathSync.native(at), ...rest); } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return null;
        try { if (fs.lstatSync(at, { throwIfNoEntry: false })) return null; } catch { return null; } // there, and leads nowhere
      }
      if (path.dirname(at) === at) return null;
      rest.unshift(path.basename(at));
    }
  },
  kind(p) {
    try {
      const stat = fs.lstatSync(p, { throwIfNoEntry: false });
      if (!stat) return null;
      return stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file';
    } catch { return 'unreadable'; } // the walk stops here: a folder further up may be another repository
  },
  read(p) {
    let fd;
    try {
      if (!isGitFile(fs.statSync(p))) return null; // decided before opening
      fd = fs.openSync(p, 'r');
      if (!isGitFile(fs.fstatSync(fd))) return null; // the file that was opened, which may not be the one that was asked about
      const buffer = Buffer.alloc(MAX_GIT_FILE);
      let length = 0;
      for (let got = 1; got && length < MAX_GIT_FILE; length += got) got = fs.readSync(fd, buffer, length, MAX_GIT_FILE - length, length);
      return buffer.toString('utf8', 0, length);
    } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
  },
};

// The real folder, also for one that is not there yet; whoever writes the registry records these.
export const realPath = DISK.real;

// One place for every profile and project-scope install of a user, so it depends on nothing but the home folder.
export const storeDir = (home = os.homedir()) => path.join(home, '.claude', 'kaizen', 'projects');

const foldAZ = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
// The text under which two names of one folder compare equal. A wider fold than A to Z joins folders that the disk keeps apart (the Kelvin
// sign and k), and the real path already gives every other letter its case.
export function folderKey(p) {
  if (process.platform !== 'win32') return p;
  const plain = p.replace(/^\\\\\?\\(UNC\\)?/i, (prefix, unc) => (unc ? '\\\\' : ''));
  const share = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(.*)$/is.exec(plain);
  return share ? `\\\\wsl.localhost\\${foldAZ(share[1])}${share[2]}` : foldAZ(plain);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isName = (v) => typeof v === 'string' && NAME.test(v);
// On Windows `\x` and `/x` would be read on the drive of the process, and `\\x` names no share.
const isAbsolute = (v) => typeof v === 'string' && !v.includes('\0') && (process.platform === 'win32' ? /^([a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/i.test(v) : path.isAbsolute(v));
// A recorded file stays inside the folder of its item.
const isInner = (f) => typeof f === 'string' && f !== '' && !/^\/|^[a-z]:|\\|\0/i.test(f) && !f.split('/').includes('..');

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
// Whoever writes the registry asks it first, so nothing is written that would then be refused.
export function formProblem(data) {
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
  let text;
  try {
    const file = path.join(store, 'registry.json');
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

// { common, named } behind the `.git` file of the folder `at`, or null; `named` are the recorded gitDirs whose `worktrees` holds the folder
// that the file names. The common git folder is what that folder leads to. A linked worktree has such a file, its git folder names it
// back and lies in the `worktrees` folder of the common one. A folder can write the first two for itself and name any repository as the
// common one; the place cannot be had without writing inside that repository.
function linkedCommonDir(dotGit, at, io, gitDirs) {
  const line = /^gitdir: (.+?)\r?\n?$/.exec(io.read(dotGit) ?? '')?.[1];
  if (!line) return null;
  const gitDir = fromGitFile(at, line);
  // The line can name any server or pipe: with the recorded repositories known, nothing is touched unless it lies in one of them.
  const named = gitDirs?.filter((d) => folderKey(path.dirname(gitDir)) === folderKey(path.resolve(d, 'worktrees'))) ?? [];
  if (gitDirs && !named.length) return null;
  const back = io.read(path.join(gitDir, 'gitdir'))?.trimEnd();
  if (!back) return null;
  const backFile = fromGitFile(gitDir, back);
  if (folderKey(path.join(io.real(path.dirname(backFile)) ?? '', path.basename(backFile))) !== folderKey(dotGit)) return null;
  const common = io.read(path.join(gitDir, 'commondir'))?.trimEnd();
  if (!common) return null;
  const commonDir = fromGitFile(gitDir, common);
  const [held, worktrees] = [io.real(gitDir), io.real(path.join(commonDir, 'worktrees'))];
  return held && worktrees && folderKey(path.dirname(held)) === folderKey(worktrees) ? { common: commonDir, named } : null;
}

// The first `.git` at `dir` or above it, as { common, named }, or null.
function findCommonDir(dir, io, gitDirs) {
  if (!isAbsolute(dir)) return null;
  const start = io.real(dir);
  if (!start) return null;
  for (let at = path.resolve(start); ; at = path.dirname(at)) {
    const dotGit = path.join(at, '.git');
    const kind = io.kind(dotGit);
    if (kind === 'file') return linkedCommonDir(dotGit, at, io, gitDirs);
    if (kind) return kind === 'dir' ? { common: dotGit, named: [] } : null;
    if (path.dirname(at) === at) return null;
  }
}

// The common git folder of the repository that holds `dir`, shared by all its worktrees, or null. A `.git` that is a link could lead to any
// repository, so it gives null; the folders above are another repository and are not asked.
// With `gitDirs`, the recorded ones, a `.git` file is followed only into the `worktrees` folder of one of them, as written. Without them it
// is followed wherever it leads: for one command a person runs, never for a hook.
export const commonDirOf = (dir, io = DISK, gitDirs = null) => findCommonDir(dir, io, gitDirs)?.common ?? null;

const only = (hits, by) => {
  if (hits.length > 1) return { project: null, ambiguous: hits.map((p) => p.id) };
  return hits.length ? { project: hits[0], by } : { project: null };
};

// The project of a session that started in `sessionDir`: { project, by: 'root' | 'git' }, or { project: null }, with `ambiguous` (the ids)
// when two projects match equally well. The most specific root wins; the common git folder counts only when no root matches.
export function projectOf(sessionDir, projects, io = DISK) {
  if (!isAbsolute(sessionDir)) return { project: null };
  const real = io.real(sessionDir);
  if (!real) return { project: null };
  const volume = (p) => path.parse(folderKey(path.resolve(p))).root;
  const volumes = [volume(sessionDir), volume(real)];
  // A folder on another volume cannot hold the session, and reaching for it can stall: an absent server, a hung share.
  const isNear = (p) => volumes.includes(volume(p));
  const resolved = (p) => {
    const found = io.real(p);
    return found && folderKey(path.resolve(found));
  };
  const keyOf = (p) => (isNear(p) ? resolved(p) : null);
  const here = folderKey(path.resolve(real));
  const holds = (root) => here === root || here.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  // The length of the closest root of each project that holds the session folder, 0 for none. No spread: the lists come from the file.
  const depths = projects.map((p) => p.roots.reduce((depth, named) => {
    const root = keyOf(named);
    return root && holds(root) ? Math.max(depth, root.length) : depth;
  }, 0));
  const deepest = depths.reduce((a, b) => Math.max(a, b), 0);
  if (deepest) return only(projects.filter((p, i) => depths[i] === deepest), 'root');
  // The common git folder is in the session's own tree, or in a recorded repository that its .git file names: that one may be far.
  const found = findCommonDir(sessionDir, io, projects.flatMap((p) => p.gitDirs));
  const wanted = found && resolved(found.common);
  if (!wanted) return { project: null };
  const keyOfGitDir = (d) => (isNear(d) || found.named.includes(d) ? resolved(d) : null);
  return only(projects.filter((p) => p.gitDirs.some((d) => keyOfGitDir(d) === wanted)), 'git');
}

export const itemDir = (store, projectId, item) => path.join(store, projectId, `${item.type}s`, item.name);

// The first folder, at the store or above it, that holds a `.git`, or null: what is stored there could be uploaded. The path is walked as
// named and as it really lies: git takes a folder reached through a link for part of the tree around the link. Throws when a folder
// cannot be looked at.
export function gitAbove(store) {
  for (const start of [path.resolve(store), realPath(store)].filter(Boolean)) {
    for (let at = start; ; at = path.dirname(at)) {
      if (fs.lstatSync(path.join(at, '.git'), { throwIfNoEntry: false })) return at;
      if (path.dirname(at) === at) break;
    }
  }
  return null;
}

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
    const recorded = item.files.slice().sort();
    if (files.length !== recorded.length || files.sort().some((file, i) => file !== recorded[i])) return 'changed';
    return folderDigest(dir) === item.digest ? 'ok' : 'changed';
  } catch (e) {
    return e.code === 'ENOENT' ? 'missing' : 'changed'; // what cannot be read is not what was recorded
  }
}
