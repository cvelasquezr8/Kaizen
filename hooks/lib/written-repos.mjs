// Finds the git repos a subagent wrote in, from its transcript, for the SubagentStop hooks (judge-tripwire, worker-report).
// Every function that runs git takes { timeout, bin } from the caller: the timeout is the caller's own time budget (there is no
// default here), and bin is the command that replaces `git` (default ["git"]; a test passes a stand-in).
// A folder on the WSL share is the exception: Windows git refuses the repos there (dubious ownership), so git runs inside that
// distribution, `wsl -d <distro> --exec git -C <Linux folder> ...`, and no git configuration is changed. A given bin runs as given.
// KAIZEN_GUARD_WSL=<node script> (tests only, read only with KAIZEN_GUARD_TEST=1) runs `node <script> <same wsl arguments>` instead of wsl.
// Git is started so that it runs nothing the repo configures (safe-git.mjs); inside WSL too.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SAFE, SAFE_ENV, SAFE_LINUX, safeArgs, wslEnv } from './safe-git.mjs';

const WRITERS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// A repo that is not the agent's own must not get a file-system monitor daemon started in it: it would outlive the check and lock the folder.
// Nor may git run anything else the repo configures (safe-git.mjs).
export const NO_DAEMON = SAFE;
export const sameDir = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

// What a folder on the WSL share (`\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...`, either slash, also behind `\\?\UNC\`) is to Linux.
// null: not on the share. { unmapped: true }: on the share, but with no distribution or no Linux folder to name, or with a `..` that
// only Linux could resolve. { distro, dir, share }: dir is the Linux folder (letter case kept), share the `\\host\distro` it was named with.
export function wslPath(p, platform = process.platform) {
  if (platform !== 'win32') return null;
  const m = /^\\\\(?:\?\\UNC\\)?(wsl\.localhost|wsl\$)(?:\\(.*))?$/is.exec(p.replaceAll('/', '\\'));
  if (!m) return null;
  const [distro, ...rest] = (m[2] ?? '').split('\\');
  const names = rest.filter(Boolean);
  if (!distro || !names.length || [distro, ...names].includes('..')) return { unmapped: true };
  return { distro, dir: `/${names.join('/')}`, share: `\\\\${m[1]}\\${distro}` };
}

// The key two names of one file compare equal under. On the share the two host names are one place and the distribution's name has no
// case, but the Linux path does: `/x/Repo` and `/x/repo` are two folders.
export function pathKey(p) {
  const wsl = wslPath(p);
  return wsl?.dir ? `\\\\wsl.localhost\\${wsl.distro.toLowerCase()}${wsl.dir.replaceAll('/', '\\')}` : sameDir(p);
}

// The one place that decides how git is started for a folder.
export function git(cwd, args, options = {}) {
  // The question about the filters gives its answer here, whatever the caller does with that of its own command. Both share its time.
  const end = Date.now() + options.timeout;
  const { failed, args: safe } = safeArgs(args, (ask) => start(cwd, ask, { ...options, stdio: undefined, encoding: 'utf8' }));
  return failed ?? start(cwd, safe, options.timeout ? { ...options, timeout: Math.max(1, end - Date.now()) } : options);
}
function start(cwd, args, { timeout, bin, ...extra } = {}) {
  const wsl = bin ? null : wslPath(cwd);
  const env = extra.env ?? process.env;
  const options = { encoding: 'utf8', timeout, ...extra, env: { ...env, ...SAFE_ENV } };
  if (!wsl) {
    const [program, ...first] = bin ?? ['git'];
    return spawnSync(program, [...first, ...NO_DAEMON, ...args], { cwd, ...options });
  }
  if (wsl.unmapped) return { error: new Error('no Linux folder for this share path'), status: null, stdout: '', stderr: '' };
  const script = process.env.KAIZEN_GUARD_TEST === '1' ? process.env.KAIZEN_GUARD_WSL : undefined;
  options.env.WSLENV = wslEnv(env.WSLENV); // named there, and not in the words given to wsl, which stay as they are
  const r = spawnSync(script ? process.execPath : 'wsl', [...(script ? [script] : []), '-d', wsl.distro, '--exec', 'git', '-C', wsl.dir, ...SAFE_LINUX, ...args], options);
  // A Linux program exits with 0 to 255; wsl's own failure (-1, read as 4294967295) is no answer from git.
  if (!r.error && r.status > 255) r.error = new Error('wsl failed');
  return r;
}

// { top } for the repo that holds the folder, { none } when no repo does, { failed, why } when git could not tell: why is the code of
// the error or the exit of git, never its text, which may name an address of the repo.
export function repoOf(dir, opts) {
  const r = git(dir, ['rev-parse', '--show-toplevel'], opts);
  const wsl = opts.bin ? null : wslPath(dir);
  const failed = { failed: true, why: r.error ? r.error.code ?? r.error.message : `exit ${r.status}` };
  if (!r.error && r.status === 0 && r.stdout.trim()) {
    if (!wsl) return { top: path.resolve(r.stdout.trim()) };
    const top = r.stdout.replace(/\r?\n$/, ''); // a Linux path: back to the share the folder was named with
    return top.startsWith('/') ? { top: path.resolve(wsl.share + top.replaceAll('/', '\\')) } : failed;
  }
  // Inside WSL only git's own fatal exit says "no repository here": any other status may be wsl, or a git that is not installed.
  if (r.error || (wsl && r.status !== 128)) return failed;
  // Git's message depends on the language, so a `.git` entry in an ancestor folder is the sign that a repo is there and git failed on it.
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return failed;
    if (path.dirname(d) === d) return { none: true };
  }
}

// The target of a shell `>`, `>>` or `tee`: a plain path token only. A variable, a substitution, a glob, `~` or a file descriptor cannot be
// resolved from the text, so it is skipped rather than guessed.
// A `>` needs no space before it (`cmd>out`, `cmd 2>err`); `>&2` and `2>&1` name a descriptor, and `&` cannot start a path token, so they match nothing.
// Every operand of `tee` is a target, up to the next `;`, `&`, `|`, `)` or redirect. A quoted `>` in a string may add a file: that only inspects one more.
const TOKEN = String.raw`"[^"]+"|'[^']+'|[^\s;&|<>()"'` + '`' + ']+';
const REDIRECT = new RegExp(String.raw`>>?\s*(${TOKEN})`, 'g');
const TEE = new RegExp(String.raw`\btee((?:\s+(?!\d+>)(?:${TOKEN}))+)`, 'g');
// Inside double quotes Bash takes out a `\` that stands before `\`, `$`, a backtick or `"`. Only a share path is read that way: written so,
// it names nothing until it is unescaped, while a local one resolves the same with its backslashes doubled.
const ESCAPED_SHARE = /^"\\{4}wsl(?:\.localhost|\\?\$)\\/i;
// The `$` of the share host `//wsl$/` starts no variable.
const SHARE_DOLLAR = /^([\\/]{2}wsl)\$(?=[\\/])/i;
export function shellTargets(command) {
  const out = [];
  const tokens = [...command.matchAll(REDIRECT)].map((m) => m[1]);
  for (const m of command.matchAll(TEE)) tokens.push(...m[1].match(new RegExp(TOKEN, 'g')).filter((o) => !o.startsWith('-')));
  for (const raw of tokens) {
    let token = raw.replace(/^["']|["']$/g, '');
    if (ESCAPED_SHARE.test(raw)) token = token.replace(/\\([\\$`"])/g, '$1');
    if (token && !/[$`*?~&]/.test(token.replace(SHARE_DOLLAR, '$1')) && token !== '/dev/null') out.push(token);
  }
  return out;
}

// The real paths of the files the agent wrote: an editing tool's file, or a shell redirect target. Some of them may not exist (a new file may be gone again).
// `edited` is the part of `files` that an editing tool wrote: a shell target is only a guess from the command text, so a caller that must not charge a guess uses `edited`.
export function writtenFiles(transcript, cwd) {
  const files = new Set();
  const edited = new Set();
  const dirs = new Set();
  for (const line of fs.readFileSync(transcript, 'utf8').split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const blocks = row?.message?.content ?? row?.content;
    if (!Array.isArray(blocks)) continue;
    for (const b of blocks) {
      if (b?.type !== 'tool_use') continue;
      // A shell target names a file to inspect, never a repo to diff: its folder may be anything the command was run against.
      const targets = WRITERS.has(b.name) ? [[b.input?.file_path ?? b.input?.notebook_path, true]]
        : b.name === 'Bash' && typeof b.input?.command === 'string' ? shellTargets(b.input.command).map((t) => [t, false]) : [];
      for (const [file, editor] of targets) {
        if (typeof file !== 'string' || !file) continue;
        // A link must lead to the repo of the real file, not the one that holds the link.
        let real = path.resolve(cwd, file);
        try { real = fs.realpathSync(real); } catch { /* a new file: only its folder exists */ }
        files.add(pathKey(real));
        if (!editor) continue;
        edited.add(pathKey(real));
        let dir = path.dirname(real);
        // The file may be new, or its folder gone: use the nearest folder that exists.
        while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
        try { dir = fs.realpathSync(dir); } catch { /* keep the folder as named */ }
        dirs.add(dir);
      }
    }
  }
  return { files, edited, dirs: [...dirs] };
}
