// Path normalizer and sensitive-path policy for the guard hooks.
//
//   normalizePath(path, opts)  -> one canonical form: forward slashes, lowercase drive letter, UNC kept
//                                 (`//server/share/x`), quotes stripped, `~` `$HOME` `${HOME}` `%USERPROFILE%`
//                                 `$USERPROFILE` `${USERPROFILE}` `$env:USERPROFILE` expanded, MSYS and Cygwin drive prefixes turned into a drive
//                                 letter (win32 only), relative paths resolved against cwd, `.` and `..` resolved,
//                                 trailing dots and spaces of a segment dropped (win32 only: `.env.` is `.env`).
//   isInside(path, root, opts) -> true when path equals root or lies under it (root + '/' prefix, never a sibling that
//                                 shares the text prefix). Case-insensitive on win32 and darwin.
//   sensitiveKind(path, opts)  -> 'env-file' | 'ssh' | 'secrets-folder' | 'credentials' | 'private-key' | null
//   opts = { cwd, home, platform, real }  (defaults: process.cwd(), os.homedir(), process.platform, true)
//
// With real (the default) every existing part of the path is resolved on disk one segment at a time, so a link or a
// junction is followed and `..` after a link goes to the link target's parent, the way the file system does it. The
// part that does not exist yet stays as written. A UNC path is never resolved on disk (no network access).
//   enablePathCache()          -> opt in to a per-process memory cache of those disk resolves (off unless called); see below.
import fs from 'node:fs';
import os from 'node:os';

const ROOT = /^(?:\/\/[^/]+(?:\/[^/]+)?|[a-z]:\/|\/)/; // UNC share, drive, or posix root (UNC root has no trailing slash)
const HOME = /^(?:~|%(?:userprofile|home)%|\$(?:home|userprofile)|\$\{(?:home|userprofile)\}|\$env:(?:userprofile|home))(?=[\\/]|$)/i;
const joinPath = (a, b) => (a.endsWith('/') ? a + b : `${a}/${b}`);
const clean = (p) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, (d) => d.toLowerCase());

// Opt-in memory cache of disk resolves, keyed by the exact string handed to realpath. A path that does not exist (ENOENT, ENOTDIR)
// is cached as failed too, so it stays failed. Any other error (EBUSY, EPERM, EMFILE) may be transient and is never cached: it
// would otherwise make every later word under that prefix resolve as written, so links would not be followed. Never written to
// disk and never shared: it lives and dies with one process.
let cache = null;
const FAILED = Symbol('realpath failed');
export function enablePathCache() {
  cache ??= new Map();
}

function realpath(p) {
  const hit = cache?.get(p);
  if (hit === FAILED) throw new Error('realpath failed');
  if (hit !== undefined) return hit;
  try {
    const r = fs.realpathSync.native(p);
    cache?.set(p, r);
    return r;
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') cache?.set(p, FAILED);
    throw e;
  }
}

function resolvePath(p, real, win) {
  let cur = ROOT.exec(p)[0];
  let onDisk = real && !cur.startsWith('//');
  for (const raw of p.slice(cur.length).split('/')) {
    const seg = win && raw !== '.' && raw !== '..' ? raw.replace(/[. ]+$/, '') : raw; // the file system ignores them
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      const root = ROOT.exec(cur)[0];
      const i = cur.lastIndexOf('/');
      cur = cur.length <= root.length ? cur : i < root.length ? root : cur.slice(0, i);
      continue;
    }
    cur = joinPath(cur, seg);
    if (onDisk) {
      try { cur = clean(realpath(cur)); } catch { onDisk = false; }
    }
  }
  return cur;
}

export function normalizePath(input, opts = {}) {
  const { cwd = process.cwd(), home = os.homedir(), platform = process.platform, real = true } = opts;
  const absolute = (raw, base) => {
    let p = clean(String(raw).trim().replace(/^(["'])(.*)\1$/, '$2').replace(HOME, home));
    if (platform === 'win32') p = p.replace(/^\/(?:cygdrive\/)?([a-zA-Z])(?=\/|$)/, (_, d) => `${d.toLowerCase()}:`);
    p = p.replace(/^([a-z]):(?!\/)/, '$1:/');
    if (/^[a-z]:\/?$/.test(p)) p = `${p.slice(0, 2)}/`;
    return /^(?:\/|[a-z]:\/)/.test(p) ? p : joinPath(base ?? absolute(process.cwd()), p);
  };
  const win = platform === 'win32';
  return resolvePath(absolute(input, resolvePath(absolute(cwd), false, win)), real, win);
}

export function isInside(target, root, opts = {}) {
  const { platform = process.platform } = opts;
  const fold = (p) => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p);
  const t = fold(normalizePath(target, opts));
  const r = fold(normalizePath(root, opts));
  return t === r || t.startsWith(r.endsWith('/') ? r : `${r}/`);
}

export function sensitiveKind(input, opts = {}) {
  const segments = normalizePath(input, opts).toLowerCase().split('/').filter(Boolean);
  const name = segments.at(-1) ?? '';
  if (segments.includes('.ssh')) return 'ssh';
  if (segments.includes('secrets')) return 'secrets-folder';
  if (/^\.env(\..+)?$/.test(name) && !/^\.env\.(example|sample|template)$/.test(name)) return 'env-file';
  if (/^(auth\.json|credentials(\.json)?|\.credentials\.json|\.npmrc|\.netrc|_netrc|\.git-credentials)$/.test(name)) return 'credentials';
  if (/\.(pem|key|pfx|p12)$/.test(name) || name === 'id_rsa' || name === 'id_ed25519') return 'private-key';
  return null;
}
