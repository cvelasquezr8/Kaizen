// A folder that tests change and that is then put back as it was, so the next test gets it without a new copy. An
// antivirus scans a file that is new on disk when it is first read, which costs far more than finding the few that changed.
import fs from 'node:fs';

// File times move in ticks: a write in the same tick as the record could leave size and times as they were. A file written
// this recently gets an older mtime, so a later write, which sets the mtime to the present, always shows.
const RECENT_MS = 10_000;
// A test can put the mtime back, and then only the change time shows its edit. A write in the tick of the record would
// keep that too, so a tick passes after a record before the caller goes on.
const TICK_MS = 20;
const letTickPass = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TICK_MS);

const statOf = (p) => fs.lstatSync(p, { bigint: true });
const kindOf = (stat) => (stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file');
const keyOf = (s) => `${s.size} ${s.mtimeNs} ${s.ctimeNs} ${s.ino}`;
const modeOf = (stat) => Number(stat.mode) & 0o777;

// Gives a folder back the permissions of its owner when it lost one, so that what it holds can be read and changed. One
// that is to end up read-only is opened too.
function open(p, stat, wanted = 0o700) {
  if ((wanted | 0o200) & ~modeOf(stat) & 0o700) fs.chmodSync(p, modeOf(stat) | 0o700);
}

// Calls fn(relative path, full path, stat) for every entry under a folder, a folder before what it holds. A link is one
// entry and is never entered. When fn returns false, nothing under that entry is visited.
function walk(root, fn, rel = '') {
  for (const name of fs.readdirSync(rel ? `${root}/${rel}` : root)) {
    const at = rel ? `${rel}/${name}` : name;
    const stat = statOf(`${root}/${at}`);
    if (fn(at, `${root}/${at}`, stat) !== false && stat.isDirectory()) walk(root, fn, at);
  }
}

// Removes a file, a link (not what it points at) or a folder with all it holds.
function remove(p) {
  const stat = statOf(p);
  if (!stat.isDirectory()) return fs.unlinkSync(p);
  open(p, stat);
  for (const name of fs.readdirSync(p)) remove(`${p}/${name}`);
  fs.rmdirSync(p);
}

// Remembers a folder as it is now. restore() brings it back to that state, touching only what differs from it; verify()
// compares by content and mode and returns the relative paths that differ, `.` for the folder itself.
export function remember(root) {
  const rootMode = modeOf(statOf(root));
  const recent = Date.now() - RECENT_MS;
  const pristine = new Map(); // relative path -> what was there, a folder before what it holds
  walk(root, (rel, p, stat) => {
    const kind = kindOf(stat);
    if (kind === 'dir') pristine.set(rel, { kind, mode: modeOf(stat) });
    else if (kind === 'link') pristine.set(rel, { kind, target: fs.readlinkSync(p), type: fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ? 'junction' : 'file' });
    else {
      if (Number(stat.mtimeMs) > recent) fs.utimesSync(p, new Date(), new Date(recent));
      const bytes = fs.readFileSync(p);
      const now = statOf(p);
      pristine.set(rel, { kind, bytes, mode: modeOf(now), mtime: new Date(Number(now.mtimeMs)), key: keyOf(now) });
    }
  });

  const put = (p, was) => {
    fs.writeFileSync(p, was.bytes);
    fs.chmodSync(p, was.mode);
    fs.utimesSync(p, new Date(), was.mtime);
    was.key = keyOf(statOf(p));
  };
  // The deepest first, so that the mode of a folder is set while the folders above it are still open.
  const folders = [...pristine].filter(([, was]) => was.kind === 'dir').reverse().map(([rel, was]) => [`${root}/${rel}`, was.mode]);
  folders.push([root, rootMode]);
  letTickPass();

  return {
    restore() {
      // The root is looked at without following it: a link or a file in its place is removed, never written into.
      if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() === false) fs.unlinkSync(root);
      fs.mkdirSync(root, { recursive: true });
      open(root, statOf(root), rootMode);
      let wrote = false;
      // First remove what was added, is of another kind or has changed; then create whatever is missing.
      const kept = new Set();
      walk(root, (rel, p, stat) => {
        const was = pristine.get(rel);
        if (was?.kind === kindOf(stat) && (was.kind !== 'link' || fs.readlinkSync(p) === was.target) && (was.kind !== 'file' || keyOf(stat) === was.key)) {
          kept.add(rel);
          if (was.kind === 'dir') open(p, stat, was.mode);
          return true;
        }
        wrote = true;
        remove(p);
        return false;
      });
      for (const [rel, was] of pristine) {
        if (kept.has(rel)) continue;
        wrote = true;
        const p = `${root}/${rel}`;
        if (was.kind === 'dir') fs.mkdirSync(p);
        else if (was.kind === 'link') fs.symlinkSync(was.target, p, was.type);
        else put(p, was);
      }
      // Modes come last, so that a folder that is to be read-only can be filled first.
      for (const [p, mode] of folders) if (modeOf(statOf(p)) !== mode) fs.chmodSync(p, mode);
      if (wrote) letTickPass();
    },
    verify() {
      const at = fs.lstatSync(root, { throwIfNoEntry: false });
      if (!at?.isDirectory() || rootMode & ~modeOf(at) & 0o500) return ['.'];
      const differs = modeOf(at) === rootMode ? [] : ['.'];
      const found = new Set();
      walk(root, (rel, p, stat) => {
        found.add(rel);
        const was = pristine.get(rel);
        if (was?.kind !== kindOf(stat) || (was.kind === 'link' ? fs.readlinkSync(p) !== was.target : modeOf(stat) !== was.mode) || (was.kind === 'file' && !fs.readFileSync(p).equals(was.bytes))) differs.push(rel);
        // A folder that may no longer be read or searched is not entered: what it holds counts as missing.
        return !(was?.kind === 'dir' && was.mode & ~modeOf(stat) & 0o500);
      });
      return [...differs, ...[...pristine.keys()].filter((rel) => !found.has(rel))].sort();
    },
  };
}
