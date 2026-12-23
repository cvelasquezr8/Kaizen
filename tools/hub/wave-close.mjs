// Wave close: lists every worktree and local branch of one repository and, with --apply, removes the worktrees and branches whose
// work is already in the target branch. Work lands by squash, so "landed" is not only ancestry: a branch counts too when the target
// holds, for every path the branch changed, exactly what the branch holds. Whatever cannot be shown to be safe is kept and says why.
// No remote is read or changed. Node built-ins only.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRecords, classify, withLock, withDefaults, canonPath, defaultHubDir } from './records.mjs';

const USAGE = 'usage: wave-close.mjs --repo <dir> [--target <branch>] [--apply] [--include-empty] [--keep <worktree>]...';
const VALUES = ['--repo', '--target', '--keep'];
const FLAGS = ['--apply', '--include-empty'];
const DAY_MS = 86_400_000;
const GIT_LIMIT_MS = 30_000;
// How many entries of one worktree are looked at in search of another repository.
const WALK_CAP = 200_000;
// Variables that would point git at another repository than the folder it is run in.
const GIT_LOCATION = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];
// No optional locks (a status would otherwise rewrite the index), no fetch of an object a partial clone left out, and no
// replacement objects (a replaced commit would be judged by content that is not its own).
const GIT_ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
// Where the folders that a failed removal left behind are recorded, in the repository's common git folder.
const LEFTOVERS = 'wave-close-leftovers.json';

// The time limit of one git call, and whether a call of this run passed it.
const limit = { ms: GIT_LIMIT_MS, passed: false };

// git may have started git again (the launcher Git for Windows installs) and hooks or filters below it, and all of them have to be
// stopped: a child left running would go on changing the repository after the call was given up.
function stopTree(child) {
  if (process.platform === 'win32' && process.env.SystemRoot) spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
  else if (process.platform === 'win32') try { child.kill(); } catch { /* already gone */ }
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

// No file system monitor (its daemon holds folders open), and a time limit, since the caller may hold the hub lock.
function git(dir, args) {
  const base = { ...process.env };
  for (const name of GIT_LOCATION) delete base[name];
  return new Promise((resolve, reject) => {
    // Away from Windows the call gets its own process group, which is what is stopped.
    const child = spawn('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { env: { ...base, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let out = '';
    let err = '';
    let late = false;
    child.stdout.setEncoding('utf8').on('data', (text) => { out += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { err += text; });
    const timer = setTimeout(() => {
      // A call that has already ended is not late, even if something it started still holds its output open.
      late = child.exitCode === null && child.signalCode === null;
      if (late) stopTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
    }, limit.ms);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (status) => {
      clearTimeout(timer);
      const said = err.trim().split(/\r?\n/)[0];
      if (!late) return resolve({ status, out, said, why: said || `git ${args[0]} exited ${status}` });
      limit.passed = true;
      return reject(Object.assign(new Error(`git ${args[0]} passed the ${limit.ms / 1000} s time limit`), { code: 'GIT_TIMEOUT' }));
    });
  });
}
async function read(dir, ...args) {
  const r = await git(dir, args);
  if (r.status !== 0) throw new Error(r.why);
  return r.out;
}

/** The worktrees git knows, the main one first. */
const worktrees = async (dir) => (await read(dir, 'worktree', 'list', '--porcelain', '-z')).split('\0\0').filter(Boolean).map((block) => {
  const fields = Object.fromEntries(block.split('\0').filter(Boolean).map((line) => {
    const space = line.indexOf(' ');
    return space < 0 ? [line, true] : [line.slice(0, space), line.slice(space + 1)];
  }));
  return { path: fields.worktree, head: fields.HEAD, ref: fields.branch, branch: fields.branch?.replace(/^refs\/heads\//, ''), locked: 'locked' in fields, bare: 'bare' in fields };
});

/** The local branches as git lists them under refs/heads. */
const localRefs = async (dir) => (await read(dir, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)', 'refs/heads')).split('\n').filter(Boolean).map((line) => {
  const [ref, tip, date, symref] = line.split('\0');
  return { ref, name: ref.slice('refs/heads/'.length), tip, date, symref };
});

// The target is a listed branch named exactly: not a revision, a tag, a remote name or a symbolic ref.
function targetRef(refs, name, same) {
  const wanted = `refs/heads/${name}`;
  const alike = refs.filter((r) => same(r.ref, wanted));
  const found = refs.find((r) => r.ref === wanted) ?? (alike.length === 1 ? alike[0] : undefined);
  return found?.symref === '' ? found : undefined;
}

// A folder as one comparable string, links and short names resolved. A folder that is gone compares as written.
function folder(p) {
  let real = p;
  try { real = fs.realpathSync.native(p); } catch { /* as written */ }
  return canonPath(real) ?? path.resolve(real);
}
const within = (child, parent) => {
  const rel = path.relative(parent, child);
  return !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
};
// The text of a file, or `missing` when there is none. Any other failure is thrown: what cannot be read proves nothing.
function textOf(file, missing = '') {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return missing;
    throw e;
  }
}
const entriesOf = (dir) => {
  try { return fs.readdirSync(dir); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  }
};

// Another repository inside a worktree can hold commits and stashes that exist nowhere else, and git neither reports its `.git`
// in a tracked folder nor keeps it on removal. Every entry is looked at, links are not followed. Returns why the worktree stays.
function otherRepository(root, skip, cap) {
  const folders = [root];
  let seen = 0;
  while (folders.length > 0) {
    const dir = folders.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      seen += 1;
      if (seen > cap) return 'too large to check';
      if (entry.name.toLowerCase() === '.git') {
        // A linked worktree has a file of its own at its root; a folder there is another repository.
        if (dir !== root || entry.isDirectory()) return 'nested repository';
      } else if (entry.isDirectory() && !skip.has(path.join(dir, entry.name))) folders.push(path.join(dir, entry.name));
    }
  }
  return undefined;
}

// Changed, untracked and ignored files of a worktree, the submodule folders and whether one is checked out, and what git warned
// about: a status that could not look everywhere proves nothing. A file marked assume-unchanged or skip-worktree is hidden from
// status, so its content is compared with the index here.
async function fileCounts(dir) {
  const status = await git(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none']);
  if (status.status !== 0) throw new Error(status.why);
  const fields = status.out.split('\0').filter(Boolean);
  let changed = 0;
  let ignored = 0;
  let submodule = false;
  const links = new Set();
  for (let i = 0; i < fields.length; i += 1) {
    const state = fields[i].slice(0, 2);
    if (state === '!!') ignored += 1;
    else changed += 1;
    if (/[RC]/.test(state)) i += 1; // a rename or copy is followed by the old name
  }
  for (const entry of (await read(dir, 'ls-files', '-v', '-s', '-z')).split('\0')) {
    const link = /^\S 160000 [0-9a-f]+ \d\t([^]*)$/.exec(entry);
    if (link) links.add(path.join(dir, link[1]));
    if (link && entriesOf(path.join(dir, link[1])).length > 0) submodule = true;
    const hidden = /^(?:[a-z]|S) \d+ ([0-9a-f]+) \d\t([^]*)$/.exec(entry);
    if (!hidden || !fs.existsSync(path.join(dir, hidden[2]))) continue;
    const now = await git(dir, ['hash-object', '--', hidden[2]]);
    if (now.status !== 0 || now.out.trim() !== hidden[1]) changed += 1;
  }
  return { changed, ignored, submodule, links, warning: status.said };
}

// A stopped rebase, bisect, merge, cherry-pick or revert keeps state in the worktree's git folder, which stays when the checkout
// is gone. A rebase or a bisect also holds branches that the worktree list does not show.
function operation(gitDir) {
  const text = (name) => textOf(path.join(gitDir, name));
  const held = [text('rebase-merge/head-name'), text('rebase-apply/head-name'), text('BISECT_START'),
    ...text('rebase-merge/update-refs').split('\n').filter((line) => line.startsWith('refs/'))]
    .map((line) => line.trim()).filter(Boolean).map((name) => (name.startsWith('refs/') ? name : `refs/heads/${name}`));
  const busy = ['rebase-merge', 'rebase-apply', 'BISECT_LOG', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer'].some((name) => fs.existsSync(path.join(gitDir, name)));
  return { busy, held };
}

/** The operation state of every worktree, read from the repository's own git folder; `at` is the worktree it belongs to. */
function operations(common, main) {
  const linked = entriesOf(path.join(common, 'worktrees')).map((id) => {
    const gitDir = path.join(common, 'worktrees', id);
    const link = textOf(path.join(gitDir, 'gitdir')).trim();
    return { gitDir, at: link ? folder(path.dirname(path.resolve(gitDir, link))) : undefined };
  });
  return [{ gitDir: common, at: folder(main) }, ...linked].map((w) => ({ ...w, ...operation(w.gitDir) }));
}

// Landed: the tip is an ancestor of the target, or the branch changed something and the target holds, for every path it changed,
// exactly what the tip holds (a squash landing). Only trees are compared, so no merge driver or attribute takes part. What cannot
// be told is not landed. `empty` is a branch whose commits leave nothing changed.
async function landing(repo, tip, target) {
  if ((await git(repo, ['merge-base', '--is-ancestor', tip, target.tip])).status === 0) return { landed: true, ancestor: true };
  const bases = await git(repo, ['merge-base', '--all', target.tip, tip]);
  if (bases.status !== 0) return { landed: false, why: bases.status === 1 ? 'unrelated histories' : bases.why };
  const differing = async (from) => (await read(repo, 'diff-tree', '-r', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', from, tip)).split('\0').filter(Boolean);
  const touched = [];
  for (const from of bases.out.split('\n').filter(Boolean)) touched.push(...await differing(from));
  if (touched.length === 0) return { landed: false, empty: true };
  const missing = new Set(await differing(target.tip));
  return { landed: touched.every((file) => !missing.has(file)) };
}

// The folders that failed removals left behind, each with the branch that was checked out there.
const leftovers = (common) => JSON.parse(textOf(path.join(common, LEFTOVERS), '[]'));
function recordLeftover(common, ref, at) {
  const file = path.join(common, LEFTOVERS);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify([...leftovers(common), { ref, path: at }]));
  fs.renameSync(`${file}.tmp`, file);
}

// The pane records, read the way `open-worker.mjs list` reads them: every record that is not dead keeps its folder. `blocked` says
// why no worktree at all may be removed: a broken record names no folder, so it could be any of them.
async function paneRecords(hub, deps) {
  let entries;
  try { entries = readRecords(hub); } catch (e) { return { panes: [], blocked: [`pane records unreadable ${hub} (${e.code ?? e.message})`] }; }
  const panes = [];
  const blocked = [];
  for (const entry of entries) {
    if (!entry.record) { blocked.push(`broken pane record ${entry.file}`); continue; }
    let kind = 'live';
    try { kind = await classify(entry, deps); } catch { /* a process query that fails keeps the folder */ }
    if (kind !== 'dead') panes.push({ task: entry.record.task, at: folder(entry.record.cwd) });
  }
  return { panes, blocked };
}

/** Every worktree and local branch with the reasons that keep it; an empty list of reasons means --apply removes it. */
async function survey({ repo, main, common, target, same, includeEmpty, refs, current, cwd, keep, panes, blocked, now, walkCap }, list) {
  const days = (seconds) => Math.max(0, Math.floor((now - Number(seconds) * 1000) / DAY_MS));
  const protections = (ref) => [
    ...(same(ref, target.ref) ? ['target branch'] : []),
    ...(same(ref, current) ? ['current branch'] : []),
    ...(/^refs\/heads\/backup\//i.test(ref ?? '') ? ['backup branch'] : []),
  ];
  const repoAt = folder(repo);
  const places = list.map((w) => folder(w.path));
  const states = operations(common, main);
  const left = leftovers(common);
  const tested = new Map();
  const landingOf = async (tip) => {
    if (!tested.has(tip)) {
      try { tested.set(tip, await landing(repo, tip, target)); } catch (e) { tested.set(tip, { landed: false, why: e.message }); }
    }
    return tested.get(tip);
  };

  const trees = [];
  for (const [i, w] of list.entries()) {
    const at = places[i];
    const isMain = i === 0;
    const reasons = [
      ...(isMain ? ['main checkout'] : []),
      ...(!isMain && within(repoAt, at) ? ['repository folder'] : []),
      ...(!isMain && within(cwd, at) ? ['running folder'] : []),
      ...(isMain ? [] : panes.filter((p) => within(p.at, at)).map((p) => `live pane record ${p.task}`)),
      ...(keep.has(at) ? ['kept by --keep'] : []),
      ...blocked,
      ...protections(w.ref),
      ...(w.locked ? ['locked'] : []),
    ];
    const state = isMain ? states[0] : states.find((s) => s.at === at);
    if (!state) reasons.push('operation state unknown');
    else if (state.busy) reasons.push('operation in progress');
    let counts;
    let age = '?';
    let land = { landed: false };
    try {
      land = await landingOf(w.head);
      age = days((await read(repo, 'log', '-1', '--format=%ct', w.head)).trim());
      if (!fs.existsSync(w.path)) reasons.push('folder missing');
      else {
        counts = await fileCounts(w.path);
        // A submodule's git folder can hold commits that exist nowhere else, also after the submodule is taken out.
        if (!isMain && (counts.submodule || (state && fs.existsSync(path.join(state.gitDir, 'modules'))))) reasons.push('submodule');
        if (counts.warning) reasons.push(`status not clean: ${counts.warning}`);
        const other = isMain ? undefined : otherRepository(w.path, new Set(), walkCap);
        if (other) reasons.push(other);
      }
    } catch (e) {
      reasons.push(`status unreadable: ${e.message}`);
    }
    if (!isMain && places.some((other, j) => j !== i && within(other, at))) reasons.push('contains another worktree');
    if (!land.landed && !land.empty) reasons.push(land.why ? `not landed: ${land.why}` : 'not landed');
    else if ((land.ancestor || land.empty) && !includeEmpty) reasons.push('no commit of its own');
    if (counts?.changed) reasons.push(`uncommitted files: ${counts.changed}`);
    if (counts?.ignored && !isMain) reasons.push(`ignored files: ${counts.ignored}`);
    trees.push({ path: w.path, head: w.head, ref: w.ref, branch: w.branch, held: state?.held ?? [], landed: land.landed, days: age, uncommitted: counts?.changed ?? '?', reasons });
  }

  const branches = [];
  for (const { ref, name, tip, date, symref } of refs) {
    const holds = (held) => held.some((other) => same(other, ref));
    const holders = trees.filter((t) => same(t.ref, ref) || holds(t.held));
    const land = await landingOf(tip);
    const reasons = [
      ...protections(ref),
      // What it points to is another name's business, and the command that restores it would make a plain branch.
      ...(symref ? ['symbolic ref'] : []),
      ...(land.landed || land.empty ? [] : [land.why ? `not landed: ${land.why}` : 'not landed']),
      ...(land.empty && !includeEmpty ? ['no commit of its own'] : []),
      // A git folder that no listed worktree answers to still holds its branches.
      ...(holders.some((t) => t.reasons.length > 0) || states.some((s) => !places.includes(s.at) && holds(s.held)) ? ['worktree kept'] : []),
      ...(left.some((l) => same(l.ref, ref) && fs.existsSync(l.path) && !places.includes(folder(l.path))) ? ['leftover folder'] : []),
    ];
    const uncommitted = holders.reduce((sum, t) => (sum === '?' || t.uncommitted === '?' ? '?' : sum + t.uncommitted), 0);
    branches.push({ ref, name, tip, landed: land.landed, days: days(date), uncommitted, holders, reasons });
  }
  return { trees, branches };
}

const listing = (label, x) => `${label} landed=${x.landed ? 'yes' : 'no'} days=${x.days} uncommitted=${x.uncommitted}${x.reasons.length > 0 ? ` keep: ${x.reasons.join('; ')}` : ''}`;

// Each restore command is printed for both kinds of shell. Inside single quotes PowerShell doubles a quote, the typographic ones
// included, while a POSIX shell closes the string, escapes the quote and opens it again; a bare backslash is an escape there too.
const SHELLS = [
  { name: 'PowerShell', bare: /^[A-Za-z0-9_./:\\-]+$/, quoted: (s) => `'${s.replace(/['\u2018-\u201B]/g, '$&$&')}'` },
  { name: 'POSIX', bare: /^[A-Za-z0-9_./:-]+$/, quoted: (s) => `'${s.replace(/'/g, "'\\''")}'` },
];
// Writes back the tracked files that are gone and leaves a changed one as it is. git runs it with its own shell, so it is the
// same from either shell.
const PUT_BACK = 'alias.put-back=!git ls-files -d -z | git checkout-index -z --stdin';
const restoreLines = (commands) => commands.flatMap((words) => SHELLS.map(({ name, bare, quoted }) => `restore (${name}): git ${words.map((w) => (bare.test(w) ? w : quoted(w))).join(' ')}`));

// `git branch` and `git worktree add -b` take no name that starts with a dash, nor HEAD.
const oddName = (name) => name.startsWith('-') || name === 'HEAD';
// The commands that add a worktree for a branch that exists by the time they are run.
const addFor = (main, where, name, ref, head, force = ['--force']) => (oddName(name)
  ? [['-C', main, 'worktree', 'add', ...force, '--detach', '--', where, head], ['-C', where, 'symbolic-ref', 'HEAD', ref]]
  : [['-C', main, 'worktree', 'add', ...force, '--', where, name]]);

// The listing is old by the time of a removal: the target is read again and the landed test run against what it holds now.
async function targetMoved({ repo, target, same, includeEmpty }, tip) {
  const now = targetRef(await localRefs(repo), target.name, same);
  if (now?.tip !== target.tip) return true;
  const land = await landing(repo, tip, now);
  return !(land.landed || (land.empty && includeEmpty));
}

// The listing is not proof by the time of the removal: the worktree is looked at again, and git is never forced. `asked` says that
// git was told to remove it, so the failure may have left it half removed, and `late` that git was stopped at the time limit.
async function removeWorktree(wave, tree) {
  let asked = false;
  try {
    if ((await read(tree.path, 'rev-parse', 'HEAD')).trim() !== tree.head) return { why: 'HEAD moved since it was listed' };
    const counts = await fileCounts(tree.path);
    if (counts.changed || counts.ignored) return { why: 'files changed since it was listed' };
    if (counts.warning) return { why: `status not clean: ${counts.warning}` };
    // Submodules are left out: git itself refuses to remove a worktree that has one checked out.
    const other = otherRepository(tree.path, counts.links, wave.walkCap);
    if (other) return { why: other };
    if (await targetMoved(wave, tree.head)) return { why: 'target moved' };
    asked = true;
    const at = folder(tree.path);
    await read(wave.main, 'worktree', 'remove', tree.path);
    // git can report success and still leave the folder, so success is checked like a failure.
    if (fs.existsSync(tree.path) || (await worktrees(wave.main)).some((w) => folder(w.path) === at)) return { why: 'git reported the removal as done but did not finish it', asked };
    return {};
  } catch (e) {
    return { why: e.message, asked, late: e.code === 'GIT_TIMEOUT' };
  }
}

// The lock files git may leave when it is stopped. They are named, never deleted.
const locksIn = (dir) => entriesOf(dir).filter((name) => name.endsWith('.lock')).map((name) => path.join(dir, name));
const lockNote = (files) => {
  const left = files.filter((file) => fs.existsSync(file)).map((file) => file.replace(/\\/g, '/'));
  return left.length > 0 ? `; lock file left: ${left.join(', ')}` : '';
};

// git may delete files and unregister a worktree before it fails, so what is left is looked at, and the command that restores it
// is chosen to work from there. A folder left behind is recorded, so that a later run keeps its branch.
async function leftBehind({ main, common, same }, tree, branchName) {
  const at = folder(tree.path);
  const exists = fs.existsSync(tree.path);
  if (exists && tree.ref) recordLeftover(common, tree.ref, tree.path);
  let list;
  try { list = await worktrees(main); } catch { list = undefined; }
  const registered = list?.some((w) => folder(w.path) === at);
  const word = (flag) => (flag === undefined ? 'unknown' : flag ? 'yes' : 'no');
  const state = `still registered=${word(registered)}, folder still there=${word(exists)}`;
  const linked = fs.existsSync(path.join(tree.path, '.git'));
  // Still a worktree: the files that are gone are written again where they were.
  if (registered && exists && linked) return { registered, exists, linked, state, commands: [['-C', tree.path, '-c', PUT_BACK, 'put-back']] };
  // git adds no worktree over a folder with files, so the new one goes beside it.
  let where = tree.path;
  if (exists) for (let n = 1; fs.existsSync(where); n += 1) where = `${tree.path}-restored${n > 1 ? `-${n}` : ''}`;
  const force = registered !== false || list.some((w) => same(w.ref, tree.ref)) ? ['--force'] : [];
  const commands = tree.ref === undefined
    ? [['-C', main, 'worktree', 'add', ...force, '--detach', '--', where, tree.head]]
    : addFor(main, where, branchName, tree.ref, tree.head, force);
  return { registered, exists, linked, state, commands };
}

// What a removal stopped at the time limit really did: `removed`, `not removed` or `state unknown` with what is left.
async function worktreeFound(tree, left) {
  if (left.registered === false && !left.exists) return 'removed';
  if (!(left.registered && left.exists && left.linked)) return `state unknown: ${left.state}`;
  try {
    const { changed, warning } = await fileCounts(tree.path);
    if (warning) return `state unknown: ${left.state}, ${warning}`;
    return changed === 0 ? 'not removed' : `state unknown: ${left.state}, files changed or missing: ${changed}`;
  } catch (e) {
    return `state unknown: ${left.state}, ${e.message}`;
  }
}
async function branchFound(wave, branch) {
  try {
    const now = (await localRefs(wave.repo)).find((r) => r.ref === branch.ref);
    if (!now) return 'removed';
    return now.tip === branch.tip ? 'not removed' : `state unknown: the branch is now at ${now.tip}`;
  } catch (e) {
    return `state unknown: ${e.message}`;
  }
}

// The ref is deleted only while it still points at the printed commit (`update-ref` compares and deletes in one step) and while
// nothing holds it.
async function deleteBranch(wave, branch) {
  const { main, common, same } = wave;
  let asked = false;
  try {
    const holder = (await worktrees(main)).find((w) => same(w.ref, branch.ref));
    if (holder) return { why: `checked out at ${holder.path}` };
    if (operations(common, main).some((s) => s.held.some((ref) => same(ref, branch.ref)))) return { why: 'held by a rebase or a bisect' };
    if ((await localRefs(main)).find((r) => r.ref === branch.ref)?.symref) return { why: 'symbolic ref' };
    if (await targetMoved(wave, branch.tip)) return { why: 'target moved' };
    asked = true;
    await read(main, 'update-ref', '--no-deref', '-d', branch.ref, branch.tip);
    return {};
  } catch (e) {
    return { why: e.message, late: asked && e.code === 'GIT_TIMEOUT' };
  }
}

/** Removes what has no reason to stay. Every line is printed before its removal. Returns true when a removal failed. */
async function removeAll(wave, { trees, branches }, emit) {
  const { main, common, same } = wave;
  let failed = false;
  const fail = (what, why) => { failed = true; emit(`FAILED ${what}: ${why}`); };
  const restore = (commands) => restoreLines(commands).forEach(emit);
  // A git stopped at the time limit may have done its work: what is found is reported. True when the thing is still there.
  const result = (what, found, why, locks) => {
    emit(`RESULT ${what}: ${found}; ${why}${lockNote(locks)}`);
    if (found === 'removed') return false;
    failed = true;
    return true;
  };
  const gone = new Set();
  // The worktrees removed of each branch whose ref a printed `worktree add -b` makes again.
  const made = new Map();
  // Such a branch that outlives its worktrees can no longer be made: the commands that work then are printed.
  const relink = (branch) => restore((made.get(branch) ?? []).flatMap((tree) => addFor(main, tree.path, branch.name, branch.ref, tree.head)));
  const dropBranch = async (branch) => {
    emit(`DELETE branch ${branch.name} at ${branch.tip}`);
    // After a command that made the branch again, or for a name porcelain refuses, only the ref itself is written.
    restore([made.has(branch) || oddName(branch.name) ? ['-C', main, 'update-ref', branch.ref, branch.tip] : ['-C', main, 'branch', '--', branch.name, branch.tip]]);
    const { why, late } = await deleteBranch(wave, branch);
    if (!why) return false;
    if (late) return result(`branch ${branch.name}`, await branchFound(wave, branch), why, [path.join(common, `${branch.ref}.lock`), path.join(common, 'packed-refs.lock')]);
    fail(`branch ${branch.name}`, why);
    return true;
  };
  for (const tree of trees.filter((t) => t.reasons.length === 0)) {
    const branch = branches.find((b) => b.ref === tree.ref) ?? branches.find((b) => same(b.ref, tree.ref));
    // A branch with no reason to stay is deleted once every worktree that holds it is gone.
    const drops = branch !== undefined && branch.reasons.length === 0;
    const name = branch?.name ?? tree.branch;
    // The first command of a branch that is to be deleted makes it again; the later ones, run after it, find it there.
    const makes = drops && !made.has(branch) && !oddName(name);
    let add;
    if (tree.ref === undefined) add = [['-C', main, 'worktree', 'add', '--detach', '--', tree.path, tree.head]];
    else if (makes) add = [['-C', main, 'worktree', 'add', '-b', name, '--', tree.path, tree.head]];
    else add = addFor(main, tree.path, name, tree.ref, tree.head);
    if (drops && oddName(name)) add = [['-C', main, 'update-ref', branch.ref, tree.head], ...add];
    if (makes) made.set(branch, []);
    emit(`REMOVE worktree ${tree.path} at ${tree.head}`);
    restore(add);
    // Read before the removal: the git folder of the worktree is gone after it.
    const gitDir = operations(common, main).find((s) => s.at === folder(tree.path))?.gitDir;
    const { why, asked, late } = await removeWorktree(wave, tree);
    if (why) {
      if (!asked) { fail(`worktree ${tree.path}`, why); continue; }
      const left = await leftBehind(wave, tree, name);
      if (!late) {
        fail(`worktree ${tree.path}`, `${why}; state: ${left.state}`);
        restore(left.commands);
        continue;
      }
      const found = await worktreeFound(tree, left);
      const locks = [...(gitDir ? locksIn(gitDir) : []), path.join(common, 'packed-refs.lock')];
      if (result(`worktree ${tree.path}`, found, why, locks)) {
        if (found !== 'not removed') restore(left.commands);
        continue;
      }
    }
    gone.add(tree);
    made.get(branch)?.push(tree);
    if (drops && branch.holders.every((t) => gone.has(t)) && await dropBranch(branch)) relink(branch);
  }
  for (const branch of made.keys()) if (!branch.holders.every((t) => gone.has(t))) relink(branch);
  for (const branch of branches) if (branch.reasons.length === 0 && branch.holders.length === 0) await dropBranch(branch);
  return failed;
}

function parse(argv) {
  const options = { target: 'main', keep: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (FLAGS.includes(arg)) { options[arg.slice(2)] = true; continue; }
    if (!VALUES.includes(arg)) return { error: `unknown argument ${JSON.stringify(arg)}` };
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value` };
    if (arg === '--keep') options.keep.push(value);
    else options[arg.slice(2)] = value;
    i += 1;
  }
  return options.repo === undefined ? { error: '--repo is required' } : { options };
}

async function waveClose(options, deps, emit) {
  limit.ms = deps.gitTimeoutMs ?? GIT_LIMIT_MS;
  limit.passed = false;
  const cwd = deps.cwd ?? process.cwd();
  const repo = path.resolve(cwd, options.repo);
  const list = (await worktrees(repo)).filter((w) => !w.bare);
  const main = list[0]?.path ?? repo;
  const common = (await read(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim();
  // A file system that does not tell letter case apart finds HEAD under any spelling; branch names are then compared the same way.
  // Both cases are compared: a Greek capital sigma, for one, lowers to two different letters.
  const folds = fs.existsSync(path.join(common, 'head'));
  const eitherCase = (a, b) => a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase();
  const same = (a, b) => a !== undefined && b !== undefined && (a === b || (folds && eitherCase(a.normalize(), b.normalize())));
  const refuse = () => { emit(`ERROR --target ${options.target} is not a local branch`); return 2; };
  if (!targetRef(await localRefs(repo), options.target, same)) return refuse();
  const head = await git(repo, ['symbolic-ref', '-q', 'HEAD']);
  const current = head.status === 0 ? head.out.trim() : undefined;

  const places = new Set(list.map((w) => folder(w.path)));
  const keep = new Set();
  for (const given of options.keep) {
    const at = folder(path.resolve(cwd, given));
    if (!places.has(at)) { emit(`ERROR --keep ${given} names no worktree`); return 1; }
    keep.add(at);
  }

  const full = withDefaults(deps);
  const hub = deps.hubDir ?? defaultHubDir();

  const pass = async (apply) => {
    const { panes, blocked } = await paneRecords(hub, full);
    // The target, the branches and the worktrees are listed here, under the lock when one is held.
    const refs = await localRefs(repo);
    const target = targetRef(refs, options.target, same);
    if (!target) return refuse();
    const wave = { repo, main, common, target, same, includeEmpty: options['include-empty'] === true, walkCap: deps.walkCap ?? WALK_CAP };
    const listed = (await worktrees(repo)).filter((w) => !w.bare);
    const found = await survey({ ...wave, refs, current, cwd: folder(cwd), keep, panes, blocked, now: full.now() }, listed);
    for (const t of found.trees) emit(listing(`worktree ${t.path} branch=${t.branch ?? '(detached)'}`, t));
    for (const b of found.branches) emit(listing(`branch ${b.name}`, b));
    const failed = apply && await removeAll(wave, found, emit);
    return failed || limit.passed ? 1 : 0;
  };

  if (!options.apply) return pass(false);
  // Under the hub lock no pane can open while things are removed. Where no lock can be taken, nothing at all is removed.
  let locked = false;
  try {
    return await withLock(hub, full, () => {
      locked = true;
      return pass(true);
    });
  } catch (e) {
    if (locked) throw e;
    await pass(false);
    emit(`ERROR no hub lock, nothing removed: ${e.message}`);
    return 1;
  }
}

/**
 * Runs one command line and returns `{ code, lines }`: 0 done; 1 a usage error, a removal that failed, no hub lock for --apply or a
 * git call past its time limit; 2 a `--target` that is not a local branch. `deps.out` receives each line as it is made, so a
 * removal is on screen before it happens. `deps` also takes `cwd` (default: the process folder), `hubDir` (the pane records),
 * `gitTimeoutMs`, `walkCap` and the process query deps of records.mjs.
 */
export async function run(argv, deps = {}) {
  const lines = [];
  const emit = (line) => { lines.push(line); deps.out?.(line); };
  const { error, options } = parse(argv);
  if (error) {
    emit(`ERROR usage: ${error}`);
    emit(USAGE);
    return { code: 1, lines };
  }
  try {
    return { code: await waveClose(options, deps, emit), lines };
  } catch (e) {
    emit(`ERROR ${e.message}`);
    return { code: 1, lines };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { code } = await run(process.argv.slice(2), { out: (line) => console.log(line) });
  process.exitCode = code;
}
