#!/usr/bin/env node
// Writes the store of the hooks, scripts and skills that belong to one project of this machine: the one way something enters or leaves it.
// hooks/lib/project-store.mjs reads what is written here. The store is in the user home, so nothing of it is in a repository, and `check`
// says whether a copy of a stored file got into one. What is stored runs as code of the user, so it is scanned first and recorded with its
// hash and with the words of the owner. The rules here hold with no hook installed. See README.md.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sensitiveKind } from '../../hooks/lib/path-policy.mjs';
import { EVENTS, NAME, TYPES, commonDirOf, folderKey, formProblem, gitAbove, itemDir, itemState, projectOf, readRegistry, realPath, storeDir } from '../../hooks/lib/project-store.mjs';
import { tokenClass } from '../../hooks/lib/token-shapes.mjs';
import { workerPane } from '../../hooks/lib/worker-role.mjs';
import { sleep, withLock, writeAtomic } from '../memcheck/ramqueue.mjs';
import { folderDigest, main as skillScan } from '../skill-scan/skill-scan.mjs';

const USAGE = `usage: project link --project <dir> --id <id>
       project add --project <dir> --type hook|script|skill --name <name> --from <file or folder> --quote "<owner words>"
                   [--event <event>] [--matcher <text>] [--timeout <seconds>]
       project remove --id <id> [--name <name>]
       project list [--id <id>]
       project check --repo <dir>`;
const OPTIONS = { link: ['project', 'id'], add: ['project', 'type', 'name', 'from', 'quote', 'event', 'matcher', 'timeout'], remove: ['id', 'name'], list: ['id'], check: ['repo'] };
const NAME_FORM = 'is 1 to 63 of a to z, 0 to 9 and "-", and does not start with "-"';
const MAX_FILES = 100;
const MAX_BYTES = 1024 * 1024; // the hash is taken again on every tool call, and the scanner reads no file over this
const GROUP_BYTES = 64 * 1024 * 1024; // what one `cat-file --batch` brings in: a large repository does not fit the buffer of one call
const ENV_FILE = /^\.env(?!\.(?:example|sample|template)$)/i; // also .envrc or .env-local, which the shared list leaves out
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const GIT_POINTERS = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)$/i; // they would point git at another repository

class Refused extends Error {}
class Usage extends Error {}

const self = fileURLToPath(import.meta.url);
const present = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const key = (p) => folderKey(path.resolve(p));
const trimmed = (p) => p.replace(/[\\/]+$/, '');
const same = (a, b) => key(a) === key(b);
const within = (p, folder) => same(p, folder) || key(p).startsWith(`${trimmed(key(folder))}${path.sep}`);
const volume = (p) => path.parse(key(p)).root;
// Whether a recorded folder is this one, a real path: as written, or where the recorded one leads (it was moved and left a link, or
// renamed). One on another drive or share is not resolved: a server that is not there would stall the call.
const isFolder = (known, folder) => same(known, folder) || (volume(known) === volume(folder) && same(realPath(known) ?? known, folder));

// ---- what every command reads ----

function projectsIn(store) {
  const { projects, problem } = readRegistry(store);
  if (problem) throw new Refused(`${problem}; it is left as it is: repair or move ${path.join(store, 'registry.json')} by hand`);
  return projects ?? [];
}

function folderAt(dir) {
  try {
    const real = fs.realpathSync.native(dir);
    if (fs.statSync(real).isDirectory()) return real;
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
  }
  throw new Refused(`there is no folder ${dir}; give a folder that exists`);
}

// The common git folder of the repository or worktree whose top is this folder, or null. A `.git` further up is another folder's: the
// subfolder of a repository never stands for the whole repository.
function gitFolderOf(folder) {
  if (!present(path.join(folder, '.git'))) return null;
  const common = commonDirOf(folder);
  return common && fs.realpathSync.native(common);
}

// ---- what every writing command refuses, and how it writes ----

// The store, or a refusal. Asked before anything is created.
function writableStore() {
  if (workerPane()) throw new Refused('a worker pane does not change the project store; ask for it in the main session');
  const store = storeDir();
  if (!realPath(store)) throw new Refused(`the store ${store} cannot be resolved; repair the link on the way to it`);
  const at = gitAbove(store);
  if (at) throw new Refused(`the store ${store} cannot be used while its folder is inside a git tree (${at} holds a .git), where it could be uploaded`);
  return store;
}

// Whether the lock still holds this writer's token. It is renewed first, so nobody breaks it as stale during the write.
function holds(lock, token) {
  try {
    const now = new Date();
    fs.utimesSync(lock, now, now);
    return fs.readFileSync(lock, 'utf8') === token;
  } catch {
    return false; // taken or removed by another writer
  }
}

// Runs `change` alone among the writers and hands it `save`, the one way it writes the registry. The lock counts as stale after 10 s,
// so copies and scans happen before it is taken. A writer paused for longer may have lost it to another one, whose change the registry
// then holds: so the lock is looked at again right before the write.
function locked(store, change) {
  const dir = path.join(store, '.work');
  let token; // what this writer puts in the lock file
  const write = (fd, owner) => { token = owner; fs.writeSync(fd, owner); };
  const save = (projects) => {
    if (!holds(path.join(dir, 'queue.lock'), token)) throw new Refused('the lock passed to another writer while this one waited, so the registry was not written; run it again');
    writeRegistry(store, projects);
  };
  try {
    return withLock(dir, () => change(save), { write });
  } catch (e) {
    if (!e.message.startsWith('cannot lock')) throw e;
    // The lock reads a refused right to create it as a lock that is taken.
    throw new Refused(`another write holds the lock of the store, or there is no right to write in ${dir}; run it again, and if it stays, look at the rights of that folder`);
  }
}

export function writeRegistry(store, projects) {
  const data = { version: 1, projects };
  const where = formProblem(data);
  if (where) throw new Refused(`the new registry would have ${where}, so nothing was written; report this`);
  writeAtomic(path.join(store, 'registry.json'), data);
}

// One look at the folders of the store that a write uses, before anything is written there: a link could lead anywhere, and a `.git`
// would make what is stored there one commit away from an upload.
function checkFolders(store, id, type) {
  for (const part of ['.work', id, type && path.join(id, `${type}s`)].filter(Boolean)) {
    const at = path.join(store, part);
    if (present(at)?.isSymbolicLink()) throw new Refused(`${at} is a link, and nothing is written or deleted through one; remove the link by hand`);
    if (present(path.join(at, '.git'))) throw new Refused(`${at} holds a .git, so what is stored there could be uploaded; take that .git away first`);
  }
}

// Windows can refuse to rename a folder that is still being read, by a virus scanner for one.
function move(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (!BUSY_CODES.has(e.code) || attempt === 5) throw e;
      sleep(20 * 2 ** attempt);
    }
  }
}

// ---- link ----

// Why a folder cannot be a root of a project, or null. The three paths are real ones.
export function rootRefusal(folder, home, store) {
  if (trimmed(folder).toLowerCase() === trimmed(path.parse(folder).root).toLowerCase()) return 'is the root of a drive or share';
  if (within(folder, store)) return 'is in the store';
  if (within(home, folder)) return 'holds the user home';
  return within(store, folder) ? 'holds the store' : null;
}

function link({ project: dir, id }) {
  if (!dir || !id) throw new Usage('link needs --project and --id');
  if (!NAME.test(id)) throw new Usage(`--id ${NAME_FORM}`);
  const store = writableStore();
  projectsIn(store);
  const folder = folderAt(dir);
  const why = rootRefusal(folder, folderAt(os.homedir()), realPath(store));
  if (why) throw new Refused(`${folder} ${why}; link the folder of the project itself`);
  const gitDir = gitFolderOf(folder);
  const note = !gitDir && present(path.join(folder, '.git')) ? ', no git folder recorded (a submodule or a damaged .git), so its worktrees are not part of the project' : '';
  checkFolders(store);
  locked(store, (save) => {
    const projects = projectsIn(store);
    // Two projects that record one folder both match it, and then neither is used.
    const other = projects.find((p) => p.id !== id && [...p.roots, ...p.gitDirs].some((known) => isFolder(known, folder) || (gitDir && isFolder(known, gitDir))));
    if (other) throw new Refused(`${folder} or its git folder is recorded for project ${other.id}; use --id ${other.id}, or remove that project first`);
    let project = projects.find((p) => p.id === id);
    const newRoot = !project?.roots.some((root) => isFolder(root, folder));
    const newGitDir = gitDir && !project?.gitDirs.some((known) => isFolder(known, gitDir)); // also a repository made since the first link
    if (!newRoot && !newGitDir) return console.log(`ALREADY LINKED ${id}: ${folder}${note}`);
    if (!project) projects.push(project = { id, roots: [], gitDirs: [], items: [] });
    if (newRoot) project.roots.push(folder);
    if (newGitDir) project.gitDirs.push(gitDir);
    save(projects);
    console.log(`LINKED ${id}: ${folder}${gitDir ? `, git folder ${gitDir}` : note}`);
  });
}

// ---- add ----

// The line that registers a folder, for a refusal to print.
const linkLine = (folder, id) => `node "${self.replace(/\\/g, '/')}" link --project "${folder}" --id ${id}`;

// The project `add` may write to: this folder is one of its roots, or has its common git folder. Being inside a root is not enough, and
// a session in the folder must get that same project.
function projectAt(projects, folder) {
  const gitDir = gitFolderOf(folder);
  let hits = projects.filter((p) => p.roots.some((root) => isFolder(root, folder)));
  if (!hits.length && gitDir) hits = projects.filter((p) => p.gitDirs.some((known) => isFolder(known, gitDir)));
  if (hits.length > 1) throw new Refused(`${folder} is recorded for projects ${hits.map((p) => p.id).join(' and ')}; remove all but one`);
  const reader = projectOf(folder, projects).project;
  if (!hits.length) {
    const inside = reader ? ` (it lies inside project ${reader.id}, which takes nothing from here by itself)` : '';
    throw new Refused(`${folder} is not a folder of a project${inside}; link it first: ${linkLine(folder, reader?.id ?? '<id>')}`);
  }
  const [project] = hits;
  if (reader && reader.id !== project.id) {
    throw new Refused(`a session in ${folder} gets project ${reader.id}, not ${project.id}, so what is added would not apply there; link the folder itself: ${linkLine(folder, project.id)}`);
  }
  return project;
}

// The kind of a .env file by its base name, or null: asked beside the shared list, in `add` and in `check`.
const envKind = (file) => (ENV_FILE.test(path.basename(file)) ? 'env-file' : null);

// Why a source file may hold secrets, or null: by its name, and by where it lies once the links above it are followed. The file
// itself is not touched.
const secretKind = (file) => sensitiveKind(file, { real: false })
  ?? sensitiveKind(path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)), { real: false })
  ?? envKind(file);

// The files of a source, [{ full, rel }]; the source itself has the rel ''. Links, anything named .git, files that may hold secrets and
// empty files are refused, and count and size are judged before a byte is read, so a huge tree is never read. A named pipe on the WSL
// share shows as a plain file of size 0, and opening one stops the share for every session: so no file of size 0 is ever opened.
function sourceFiles(from, store) {
  if (!present(from)) throw new Refused(`there is no ${from}; give the file or folder to store`);
  const files = [];
  let bytes = 0;
  const visit = (full, rel) => {
    const stat = fs.lstatSync(full);
    if (path.basename(full).toLowerCase() === '.git') throw new Refused(`${full} is named .git; take it out of the source`);
    if (stat.isSymbolicLink()) throw new Refused(`${full} is a link; put the file or folder itself there`);
    if (stat.isDirectory()) return fs.readdirSync(full).forEach((name) => visit(path.join(full, name), rel ? `${rel}/${name}` : name));
    if (!stat.isFile()) throw new Refused(`${full} is not a plain file; take it out of the source`);
    const kind = secretKind(full);
    if (kind) throw new Refused(`${full} may hold secrets (${kind}); it is not read or stored, take it out of the source`);
    if (!stat.size) throw new Refused(`${full} is empty; an empty file is never opened, take it out of the source`);
    files.push({ full, rel });
    bytes += stat.size;
    if (files.length > MAX_FILES) throw new Refused(`${from} holds more than ${MAX_FILES} files; store less`);
    if (bytes > MAX_BYTES) throw new Refused(`${from} holds more than 1 MB; store less`);
  };
  visit(from, '');
  if (within(fs.realpathSync.native(from), realPath(store))) throw new Refused(`${from} lies in the store; give a source outside it`);
  if (!files.length) throw new Refused(`${from} holds no file; give what has to be stored`);
  return files;
}

// Gives every file its place in the item folder. The entry file has a fixed name, so the record needs no field for it.
function arrange(type, name, from, files) {
  if (files[0].rel === '') { // the source is one file
    if (type === 'skill') throw new Refused(`a skill is a folder with a SKILL.md at its top; give the folder, not ${from}`);
    const extension = path.extname(from);
    if (type === 'hook' && extension !== '.mjs') throw new Refused(`a hook is a .mjs file; ${from} is not one`);
    return [{ full: files[0].full, rel: `${name}${extension}` }];
  }
  const top = files.filter((f) => !f.rel.includes('/'));
  if (type === 'hook' && !top.some((f) => f.rel === `${name}.mjs`)) throw new Refused(`a hook is run from ${name}.mjs at its top, and ${from} has none; add that file`);
  if (type === 'script') {
    const entries = top.filter((f) => path.parse(f.rel).name === name).length;
    if (entries !== 1) throw new Refused(`a script folder holds one file named ${name} at its top, with any extension; ${from} holds ${entries}`);
  }
  if (type === 'skill' && !top.some((f) => f.rel === 'SKILL.md')) throw new Refused(`a skill is a folder with a SKILL.md at its top, and ${from} has none; add that file`);
  return files;
}

const described = (text) => {
  const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  return ['name', 'description'].every((field) => new RegExp(`^${field}:[ \\t]*(?:\\r?\\n[ \\t]+)?(?!#|""|'')\\S`, 'm').test(head));
};

// Removes a working folder. A failure gets a line of its own and never takes the place of the error that led here.
function cleanUp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    console.error(`project: ${dir} could not be removed (${e.code ?? e.message}); delete it by hand`);
  }
}

// The scanner keeps a receipt under the guard home, which with a project-scope install is inside the repository of that project. For
// this one call it gets a guard home of its own, `home`, removed with the receipt.
export function scanUnder(home, folder) {
  const before = process.env.KAIZEN_GUARD_HOME;
  process.env.KAIZEN_GUARD_HOME = home;
  try {
    return skillScan(['scan', folder]);
  } finally {
    if (before === undefined) delete process.env.KAIZEN_GUARD_HOME;
    else process.env.KAIZEN_GUARD_HOME = before;
    cleanUp(home);
  }
}

// Copies the source into `stage` as bytes, one file at a time (a file copy would carry alternate streams), and judges the copy: that is
// what would run. Returns the digest of the copy.
function copyIn(store, stage, type, from, files) {
  let total = 0;
  for (const { full, rel } of files) {
    const bytes = fs.readFileSync(full);
    total += bytes.length; // judged again on what was read: a file can grow after its size was looked at
    if (total > MAX_BYTES) throw new Refused(`${from} holds more than 1 MB; store less`);
    if (bytes.includes(0)) throw new Refused(`${full} holds a NUL byte (UTF-16 or binary), which the scanner cannot read; save it as UTF-8 or take it out`);
    fs.mkdirSync(path.dirname(path.join(stage, rel)), { recursive: true });
    fs.writeFileSync(path.join(stage, rel), bytes);
  }
  const digest = folderDigest(stage);
  // The comparison reads the whole source again, so its files are judged again first: one that appeared meanwhile is never opened.
  const listed = (found) => found.map((f) => f.full).join('\n');
  if (listed(sourceFiles(from, store)) !== listed(files)) throw new Refused(`the files of ${from} changed while it was copied; run it again`);
  // Also catches a file that changed meanwhile, and two names that Windows joins.
  const matches = fs.statSync(from).isDirectory() ? folderDigest(from) === digest : fs.readFileSync(from).equals(fs.readFileSync(path.join(stage, files[0].rel)));
  if (!matches) throw new Refused(`the copy does not match the source ${from}; run it again, and look for two names that differ only in letter case`);
  if (type === 'skill' && !described(fs.readFileSync(path.join(stage, 'SKILL.md'), 'utf8'))) throw new Refused(`${from}/SKILL.md needs a name and a description between its --- lines; add them`);
  if (scanUnder(`${stage}.scan`, stage) === 1) throw new Refused('the scan has a critical finding (listed above), so nothing was stored; take it out of the source');
  return digest;
}

// Swaps the staged folder in and records it. A write that fails puts back what was there.
function install(store, save, projects, project, record, stage) {
  const known = project.items.findIndex((item) => item.name === record.name);
  if (known >= 0 && project.items[known].type !== record.type) throw new Refused(`project ${project.id} has a ${project.items[known].type} named ${record.name}; remove it first`);
  const target = itemDir(store, project.id, record);
  checkFolders(store, project.id, record.type);
  const missing = [];
  for (let at = path.dirname(target); !present(at); at = path.dirname(at)) missing.push(at);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const old = `${stage}.old`;
  const replaced = Boolean(present(target));
  if (replaced) move(target, old);
  try {
    move(stage, target);
    if (known >= 0) project.items[known] = record;
    else project.items.push(record);
    save(projects);
  } catch (e) {
    try {
      if (!present(stage)) move(target, stage);
      if (replaced) move(old, target);
      missing.forEach((at) => fs.rmdirSync(at));
    } catch (undo) {
      const kept = replaced && present(old) ? `; the old version is in ${old}, move it back to ${target} by hand` : '';
      throw new Refused(`${e.message}; undoing it failed too (${undo.message})${kept}`);
    }
    throw e;
  }
  console.log(`${known >= 0 ? `REPLACED ${record.type} ${record.name} of` : `ADDED ${record.type} ${record.name} to`} project ${project.id}: ${target}`);
  fs.rmSync(old, { recursive: true, force: true }); // after the line above: the item is recorded even when this fails
}

function isMatcher(text) {
  if (text === '*') return true;
  try { return Boolean(new RegExp(text)); } catch { return false; }
}

function add({ project: dir, type, name, from, quote, event, matcher, timeout }) {
  if (!dir || !type || !name || !from) throw new Usage('add needs --project, --type, --name, --from and --quote');
  if (!TYPES.includes(type)) throw new Usage(`--type is one of ${TYPES.join(', ')}`);
  if (!NAME.test(name)) throw new Usage(`--name ${NAME_FORM}`);
  if (!quote?.trim()) throw new Usage('add needs --quote with the words of the owner');
  // A printed command holds `<the words of the owner>`: run as it is, it would record words nobody said.
  if (/^<.*>$/s.test(quote.trim())) throw new Usage('--quote is still the placeholder: give the words of the owner');
  if (type === 'hook' && !EVENTS.includes(event)) throw new Usage(`a hook needs --event, one of ${EVENTS.join(', ')}`);
  if (type !== 'hook' && [event, matcher, timeout].some((v) => v !== undefined)) throw new Usage('--event, --matcher and --timeout are only for a hook');
  if (matcher !== undefined && !isMatcher(matcher)) throw new Usage('--matcher is *, empty or a regular expression');
  const timeoutS = timeout === undefined ? undefined : Number(timeout);
  if (timeoutS !== undefined && !(timeoutS >= 1 && timeoutS <= 25)) throw new Usage('--timeout is a number of seconds from 1 to 25');

  const store = writableStore();
  const projects = projectsIn(store);
  const folder = folderAt(dir);
  checkFolders(store, projectAt(projects, folder).id, type); // before anything is created
  const source = path.resolve(from);
  // On Windows a ':' after the drive names an alternate stream of a file, which the scan would not read.
  if (process.platform === 'win32' && source.slice(path.parse(source).root.length).includes(':')) {
    throw new Refused(`${from} names an alternate stream (a ":" after the drive); give the file or folder itself`);
  }
  const files = arrange(type, name, source, sourceFiles(source, store));

  const work = path.join(store, '.work');
  fs.mkdirSync(work, { recursive: true });
  const stage = fs.mkdtempSync(path.join(work, 'add-'));
  try {
    const digest = copyIn(store, stage, type, source, files);
    const record = {
      name, type, digest, files: files.map((f) => f.rel), ...(event && { event }), ...(matcher !== undefined && { matcher }),
      ...(timeoutS !== undefined && { timeoutS }), addedAt: new Date().toISOString(), quote,
    };
    locked(store, (save) => {
      const now = projectsIn(store); // read again: another writer may have been here
      install(store, save, now, projectAt(now, folder), record, stage);
    });
  } finally {
    cleanUp(stage);
  }
}

// ---- remove, list, check ----

// A folder that a removal leaves empty goes too, as nothing records it any more. A plain rmdir of a real folder: one that holds
// something, is a link or cannot go stays, and nothing is said.
function dropEmpty(...folders) {
  for (const folder of folders) {
    try { if (fs.lstatSync(folder).isDirectory()) fs.rmdirSync(folder); } catch { /* not empty, not there or in use */ }
  }
}

function remove({ id, name }) {
  if (!id) throw new Usage('remove needs --id');
  const store = writableStore();
  const find = () => {
    const projects = projectsIn(store);
    const project = projects.find((p) => p.id === id);
    if (!project) throw new Refused(`there is no project ${id}; list shows them`);
    return { projects, project };
  };
  find(); // before the lock, which would create the store
  checkFolders(store);
  locked(store, (save) => {
    const { projects, project } = find();
    if (name === undefined) {
      if (project.items.length) throw new Refused(`project ${id} still has items; remove each one with --name first (list shows them)`);
      save(projects.filter((p) => p !== project));
      dropEmpty(path.join(store, id));
      return console.log(`REMOVED project ${id}`);
    }
    const item = project.items.find((i) => i.name === name);
    if (!item) throw new Refused(`project ${id} has no item ${name}; list shows them`);
    checkFolders(store, id, item.type);
    const dir = itemDir(store, id, item);
    project.items = project.items.filter((i) => i !== item);
    save(projects); // the record first: what is not recorded never runs
    try {
      fs.rmSync(dir, { recursive: true, force: true }); // a link inside it is removed, never followed
    } catch (e) {
      throw new Refused(`the record is out, but the folder could not be deleted (${e.code ?? e.message}); delete ${dir} by hand`);
    }
    dropEmpty(path.dirname(dir), path.join(store, id));
    console.log(`REMOVED ${item.type} ${name} of project ${id}`);
  });
}

function list({ id }) {
  const store = storeDir();
  if (readRegistry(store).missing) return console.log(`no project store yet: ${store}`);
  const all = projectsIn(store);
  const projects = id === undefined ? all : all.filter((p) => p.id === id);
  if (id !== undefined && !projects.length) throw new Refused(`there is no project ${id}; list without --id shows them`);
  if (!projects.length) console.log(`no project is recorded in ${store}`);
  for (const project of projects) {
    console.log(`project ${project.id}`);
    for (const root of project.roots) console.log(`  root ${root}`);
    for (const gitDir of project.gitDirs) console.log(`  git ${gitDir}`);
    for (const item of project.items) {
      console.log(`  ${item.type} ${item.name}${item.event ? ` ${item.event}` : ''} ${itemState(store, project.id, item)} ${itemDir(store, project.id, item)}`);
    }
  }
}

// The bytes of a file as text, with CRLF read as LF, so a copy saved with the other line ends compares equal.
const content = (bytes) => bytes.toString('latin1').replace(/\r\n/g, '\n');

// content -> the stored files that have it. A file with nothing but white space says nothing about where it came from.
function storedContents(store) {
  const stored = new Map();
  for (const project of projectsIn(store)) {
    for (const item of project.items) {
      // An item that is not as recorded no longer is what was taken out of it, so no comparison with it proves anything.
      const state = itemState(store, project.id, item);
      if (state !== 'ok') throw new Refused(`project ${project.id}: ${item.type} ${item.name} is ${state}, so nothing was compared; add it again or remove it`);
      for (const file of item.files) {
        const text = content(fs.readFileSync(path.join(itemDir(store, project.id, item), file)));
        if (!/^\s*$/.test(text)) stored.set(text, [...(stored.get(text) ?? []), `${project.id}: ${item.type} ${item.name}, file ${file}`]);
      }
      // Asked again: a writer may have replaced the item while its files were read, and then what was read is no version of it.
      if (itemState(store, project.id, item) !== 'ok') throw new Refused(`project ${project.id}: ${item.type} ${item.name} changed while it was read, so nothing was compared; run it again`);
    }
  }
  return stored;
}

function git(dir, args, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_POINTERS.test(k)));
  const r = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, ...args], { env, input, maxBuffer: 256 * 1024 * 1024, timeout: 60000 });
  if (r.status === 0) return r.stdout;
  const why = (r.error?.message ?? r.stderr?.toString() ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  throw new Refused(`git could not read ${dir}, so nothing was compared (${why}); give a folder of a repository this git can read`);
}

// The bytes of a tracked file in the working tree, or null when there is no plain file there. One of size 0 (it may be a pipe, as above)
// or longer than `limit` can match nothing and is not opened.
function diskBytes(file, limit) {
  let stat;
  try { stat = present(file); } catch (e) { if (e.code !== 'ENOTDIR') throw e; }
  if (!stat?.isFile()) return null;
  return !stat.size || stat.size > limit ? Buffer.alloc(0) : fs.readFileSync(file);
}

// Yields id -> bytes for the blobs no longer than `limit`, one map per `git cat-file --batch` of at most `most` bytes; a larger blob
// goes alone. Their sizes are asked first, so a large file of the repository is never brought in.
export function* blobsOf(dir, ids, limit, most = GROUP_BYTES) {
  if (!ids.length) return;
  const missing = (id) => new Refused(`git has no object ${id} in ${dir}, so nothing was compared; repair or fetch the repository`);
  const groups = [];
  let total = 0;
  for (const line of git(dir, ['cat-file', '--batch-check'], `${ids.join('\n')}\n`).toString().split('\n').filter(Boolean)) {
    const [id, , size] = line.split(' ');
    if (size === undefined) throw missing(id);
    if (Number(size) > limit) continue;
    if (!groups.length || total + Number(size) > most) {
      groups.push([]);
      total = 0;
    }
    groups.at(-1).push(id);
    total += Number(size);
  }
  for (const wanted of groups) {
    const out = git(dir, ['cat-file', '--batch'], `${wanted.join('\n')}\n`);
    const found = new Map();
    for (let at = 0; at < out.length;) {
      const end = out.indexOf('\n', at);
      const [id, , size] = out.toString('latin1', at, end).split(' ');
      if (size === undefined) throw missing(id);
      found.set(id, out.subarray(end + 1, end + 1 + Number(size)));
      at = end + Number(size) + 2;
    }
    yield found;
  }
}

function check({ repo }) {
  if (!repo) throw new Usage('check needs --repo');
  const stored = storedContents(storeDir());
  const top = git(repo, ['rev-parse', '--show-toplevel']).toString().replace(/\n$/, '');
  const hits = new Set();
  const secret = new Set();
  const entries = [];
  const listed = stored.size ? git(top, ['ls-files', '-s', '-z']).toString().split('\0').filter(Boolean) : [];
  for (const entry of listed) {
    const tab = entry.indexOf('\t');
    const [mode, blob] = entry.slice(0, tab).split(' ');
    const tracked = entry.slice(tab + 1);
    if (mode === '160000') continue; // another repository, with no bytes of its own here
    // Judged by its path inside the repository, not by where the repository itself lies.
    if (sensitiveKind(tracked, { cwd: '/', real: false }) || envKind(tracked)) secret.add(tracked);
    else entries.push({ blob, tracked });
  }
  const limit = 2 * [...stored.keys()].reduce((longest, text) => Math.max(longest, text.length), 0); // CRLF at most doubles a file
  const storedAs = (bytes) => stored.get(content(bytes)) ?? [];
  // blob -> the stored files with its content. Only that is kept of a group, so a large repository is never held at once.
  const inGit = new Map();
  for (const blobs of blobsOf(top, [...new Set(entries.map((e) => e.blob))], limit)) {
    for (const [id, bytes] of blobs) inGit.set(id, storedAs(bytes));
  }
  const note = (items, tracked) => {
    for (const item of items) hits.add(`PROJECT STORE HIT ${item}, is tracked as ${tracked}; take it out of the repository`);
  };
  for (const { blob, tracked } of entries) {
    // What git holds is what a commit uploads; the file on disk is what the next `git add` would take.
    note(inGit.get(blob) ?? [], tracked);
    const disk = diskBytes(path.join(top, tracked), limit);
    if (disk) note(storedAs(disk), tracked);
  }
  if (secret.size) console.log(`not compared: ${secret.size} tracked file${secret.size === 1 ? '' : 's'} that may hold secrets`);
  console.log(hits.size ? [...hits].join('\n') : 'PROJECT STORE CLEAN');
  if (hits.size) process.exitCode = 1;
}

function main([command, ...args]) {
  if (!Object.hasOwn(OPTIONS, command ?? '')) throw new Usage('the command is link, add, remove, list or check');
  // Before anything reads or prints an argument: what looks like a token is never repeated, only the option it came with is named.
  const token = args.findIndex((arg) => tokenClass(arg));
  if (token >= 0) {
    const option = OPTIONS[command].find((n) => args[token - 1] === `--${n}` || args[token].startsWith(`--${n}=`));
    throw new Refused(`${option ? `--${option}` : 'an argument'} holds what looks like a token; run it again without it`);
  }
  let values;
  try {
    ({ values } = parseArgs({ args, options: Object.fromEntries(OPTIONS[command].map((n) => [n, { type: 'string' }])) }));
  } catch (e) {
    throw new Usage(e.message);
  }
  ({ link, add, remove, list, check })[command](values);
}

// Whether this file is the program that was started, compared by where the two paths lead: a link to it spells the same file differently,
// and the command would then do nothing.
function isProgram(started) {
  if (!started) return false;
  try {
    return fs.realpathSync.native(started) === fs.realpathSync.native(self);
  } catch {
    return started === self;
  }
}

if (isProgram(process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof Usage) console.error(`project: ${e.message}\n${USAGE}`);
    else console.error(`project: ${e.message.replace(/\s+/g, ' ')}${e instanceof Refused ? '' : '; look at the store and run it again'}`);
    process.exitCode = e instanceof Usage ? 2 : 1;
  }
}
