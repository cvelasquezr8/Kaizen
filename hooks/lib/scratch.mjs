// Scratch-folder and certain-folder helpers for the guard hooks. A guard may relax a rule only for a path or a folder it can
// prove from the command text alone; anything it would have to guess (a variable, a glob, a conditional `cd`) is not proven.
//
//   tempRoot()                  -> the system temp folder as a real path (KAIZEN_GUARD_TEMP_ROOT overrides it, for tests), or
//                                  null when it is a drive or file-system root, the home folder or an ancestor of home
//   inTemp(path)                -> true when the absolute path is strictly inside tempRoot() (links and `..` resolved on disk)
//   plainAbsolute(word, opts)   -> the normalized absolute path a word names with no shell expansion, or null
//                                  opts = { tool: 'Bash' | 'PowerShell', platform }
//   certainCommitDir(parsed, k, raw, tool) -> the folder git command k of `parsed` runs in, when the command text proves it, else null
//
// The hook input `cwd` is never used here: it is not known to be the folder the shell is in.
import fs from 'node:fs';
import os from 'node:os';
import { normalizePath, isInside } from './path-policy.mjs';

const ROOT = /^(?:[a-z]:\/|\/\/[^/]+(?:\/[^/]+)?|\/)$/; // a drive, a UNC share or the posix root, as normalizePath writes them
// Only these characters: letters, digits and . _ - / \ space, plus the colon of a drive letter. No shell would expand the word.
const PLAIN = /^(?:[A-Za-z]:)?[A-Za-z0-9._\-/\\ ]+$/;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const UNC_PATH = /^[\\/]{2}[^\\/]/;
// Commands that change the folder or the shell state, so what follows them cannot be read from the text.
const STATEFUL = new Set(['cd', 'chdir', 'pushd', 'popd', '.', 'source', 'eval', 'trap', 'alias', 'unalias', 'enable', 'builtin', 'command', 'exec', 'set', 'shopt',
  'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'hash', 'for', 'case', 'select', 'function']);
// A word a shell reads differently from how it is written (an escape, a quote, an expansion).
const ODD = /[\\"'`$]/;
// An assignment whose name is spelled with such a character (G\IT_DIR=x): the parser drops an assignment-only command, so only the text shows it.
const ODD_ASSIGN = /(?:^|[\s;&|(])[\w\\"'`$]*[\\"'`$][\w\\"'`$]*=/;
// git options that may come before the subcommand and leave the repository and its configuration alone
const GIT_GLOBAL = new Set(['--no-pager', '--paginate', '-P', '--no-optional-locks']);

export function tempRoot() {
  const root = normalizePath(process.env.KAIZEN_GUARD_TEMP_ROOT || os.tmpdir());
  return ROOT.test(root) || isInside(os.homedir(), root) ? null : root;
}

export function inTemp(p) {
  const root = tempRoot();
  if (!root || typeof p !== 'string' || !/^(?:[A-Za-z]:|[\\/])/.test(p)) return false; // a relative path is relative to an unknown folder
  return isInside(p, root) && !isInside(root, p);
}

export function plainAbsolute(word, { tool, platform = process.platform } = {}) {
  if (typeof word !== 'string' || word !== word.trim() || !PLAIN.test(word)) return null;
  if (DRIVE_PATH.test(word) || UNC_PATH.test(word)) return normalizePath(word, { platform });
  if (tool !== 'Bash' || !word.startsWith('/')) return null;
  if (platform === 'win32' && /^\/tmp(?=\/|$)/.test(word)) { // Git Bash mounts its /tmp on the user temp folder
    const root = tempRoot();
    return root ? normalizePath(`${root}${word.slice(4)}`, { platform }) : null;
  }
  return normalizePath(word, { platform });
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The folder of git command k, only for Bash and only when nothing in the text can move it: the line starts with `cd <plain absolute
// folder that exists>` run in the main shell, nothing before command k changes the folder or the shell state, command k is a plain
// command of the main shell, git is given no option that redirects the repository, no command up to git has an environment prefix or a
// redirect (a failed redirect stops the command, so a `cd` may not run), and no word before git is spelled with an escape, quote or expansion.
export function certainCommitDir(parsed, k, raw, tool) {
  const cmds = parsed?.commands ?? [];
  const git = cmds[k];
  if (tool !== 'Bash' || parsed.unknown || typeof raw !== 'string' || /GIT_/.test(raw) || ODD_ASSIGN.test(raw) || git?.name !== 'git') return null;
  if (cmds.slice(0, k + 1).some((c) => Object.keys(c.env).length) || cmds.slice(0, k).some((c) => c.redirects.length)) return null;
  if (cmds.slice(1, k).some((c) => c.argv.some((w) => ODD.test(w)))) return null;
  const first = cmds[0];
  const target = first.argv[0] === 'cd' && first.argv.length === 2 ? plainAbsolute(first.argv[1], { tool }) : null;
  if (!target || !isDir(target)) return null;
  const main = (c) => !c.sub && c.depth === 0 && !c.keywords.length;
  if (!main(first) || !['&&', ';', '\n'].includes(first.op) || !main(git)) return null;
  for (const c of cmds.slice(1, k)) {
    // a command ended by `&` puts the whole list in the background; one ended by `(` defines a function
    if (STATEFUL.has(c.name) || c.keywords.length || c.op === '&' || c.op === '(') return null;
  }
  let dir = target;
  for (let i = 1; i < git.argv.length && git.argv[i].startsWith('-'); i++) {
    const a = git.argv[i];
    if (a === '-C') {
      const value = git.argv[++i];
      const next = plainAbsolute(value, { tool }) ?? (PLAIN.test(value ?? '') && !DRIVE_PATH.test(value) && !value.startsWith('/') && !value.startsWith('\\') ? normalizePath(value, { cwd: dir }) : null);
      if (!next || !isDir(next)) return null;
      dir = next;
    } else if (!GIT_GLOBAL.has(a)) return null; // -c, --git-dir, --work-tree, --namespace, --config-env, --bare ...
  }
  return dir;
}
