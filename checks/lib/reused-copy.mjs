// A folder that tests change and that is then put back as it was, so the next test gets it without a new copy. An
// antivirus scans a file that is new on disk when it is first read, which costs far more than finding the few that changed.
import fs from 'node:fs';

// File times move in ticks: a write in the same tick as the record could leave size and times as they were. A file written
// this recently gets an older mtime, so a later write, which sets the mtime to the present, always shows.
const RECENT_MS = 10_000;

const statOf = (p) => fs.lstatSync(p, { bigint: true });
const kindOf = (stat) => (stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file');
const keyOf = (s) => `${s.size} ${s.mtimeNs} ${s.ctimeNs} ${s.ino}`;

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
  if (!statOf(p).isDirectory()) return fs.unlinkSync(p);
  for (const name of fs.readdirSync(p)) remove(`${p}/${name}`);
  fs.rmdirSync(p);
}

// Remembers a folder as it is now. restore() brings it back to that state, touching only what differs from it; verify()
// compares by content and returns the relative paths that differ.
export function remember(root) {
  const recent = Date.now() - RECENT_MS;
  const pristine = new Map(); // relative path -> what was there, a folder before what it holds
  walk(root, (rel, p, stat) => {
    const kind = kindOf(stat);
    if (kind === 'dir') pristine.set(rel, { kind });
    else if (kind === 'link') pristine.set(rel, { kind, target: fs.readlinkSync(p), type: fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ? 'junction' : 'file' });
    else {
      if (Number(stat.mtimeMs) > recent) fs.utimesSync(p, new Date(), new Date(recent));
      const bytes = fs.readFileSync(p);
      const now = statOf(p);
      pristine.set(rel, { kind, bytes, mode: Number(now.mode) & 0o777, mtime: new Date(Number(now.mtimeMs)), key: keyOf(now) });
    }
  });

  const put = (p, was) => {
    fs.writeFileSync(p, was.bytes);
    fs.chmodSync(p, was.mode);
    fs.utimesSync(p, new Date(), was.mtime);
    was.key = keyOf(statOf(p));
  };

  return {
    restore() {
      fs.mkdirSync(root, { recursive: true });
      // First remove what was added, is of another kind or has changed; then create whatever is missing.
      const kept = new Set();
      walk(root, (rel, p, stat) => {
        const was = pristine.get(rel);
        if (was?.kind === kindOf(stat) && (was.kind !== 'link' || fs.readlinkSync(p) === was.target) && (was.kind !== 'file' || keyOf(stat) === was.key)) {
          kept.add(rel);
          return true;
        }
        remove(p);
        return false;
      });
      for (const [rel, was] of pristine) {
        if (kept.has(rel)) continue;
        const p = `${root}/${rel}`;
        if (was.kind === 'dir') fs.mkdirSync(p);
        else if (was.kind === 'link') fs.symlinkSync(was.target, p, was.type);
        else put(p, was);
      }
    },
    verify() {
      const differs = [];
      const found = new Set();
      walk(root, (rel, p, stat) => {
        found.add(rel);
        const was = pristine.get(rel);
        if (was?.kind !== kindOf(stat) || (was.kind === 'link' && fs.readlinkSync(p) !== was.target) || (was.kind === 'file' && !fs.readFileSync(p).equals(was.bytes))) differs.push(rel);
      });
      return [...differs, ...[...pristine.keys()].filter((rel) => !found.has(rel))].sort();
    },
  };
}
