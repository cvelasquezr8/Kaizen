// Finds the git repos a subagent wrote in, from its transcript, for the SubagentStop hooks (judge-tripwire, worker-report).
// Every function that runs git takes { timeout, bin } from the caller: the timeout is the caller's own time budget (there is no
// default here), and bin is the command that replaces `git` (default ["git"]; a test passes a stand-in).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const WRITERS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// A repo that is not the agent's own must not get a file-system monitor daemon started in it: it would outlive the check and lock the folder.
export const NO_DAEMON = ['-c', 'core.fsmonitor=false'];
export const git = (cwd, args, { timeout, bin = ['git'], ...extra } = {}) => spawnSync(bin[0], [...bin.slice(1), ...NO_DAEMON, ...args], { cwd, encoding: 'utf8', timeout, ...extra });
export const sameDir = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

// { top } for the repo that holds the folder, { none } when no repo does, { failed } when git could not tell.
export function repoOf(dir, opts) {
  const r = git(dir, ['rev-parse', '--show-toplevel'], opts);
  if (!r.error && r.status === 0 && r.stdout.trim()) return { top: path.resolve(r.stdout.trim()) };
  if (r.error) return { failed: true };
  // Git's message depends on the language, so a `.git` entry in an ancestor folder is the sign that a repo is there and git failed on it.
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return { failed: true };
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
export function shellTargets(command) {
  const out = [];
  const tokens = [...command.matchAll(REDIRECT)].map((m) => m[1]);
  for (const m of command.matchAll(TEE)) tokens.push(...m[1].match(new RegExp(TOKEN, 'g')).filter((o) => !o.startsWith('-')));
  for (const raw of tokens) {
    const token = raw.replace(/^["']|["']$/g, '');
    if (token && !/[$`*?~&]/.test(token) && token !== '/dev/null') out.push(token);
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
        files.add(sameDir(real));
        if (!editor) continue;
        edited.add(sameDir(real));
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
