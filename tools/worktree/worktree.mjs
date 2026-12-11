#!/usr/bin/env node
// Create and remove a git worktree under an owner-set root, with the repo's .worktreeinclude files copied in and
// dependencies installed. Native `claude --worktree` always puts the worktree inside the repo and installs nothing.
//
// Usage: node worktree.mjs create <name> [--root <dir>] [--base <ref>] [--branch <b>] [--no-install]
//        node worktree.mjs remove <name> [--root <dir>] [--force]
// Root: --root, else env KAIZEN_WORKTREE_ROOT. Target: <root>/<repo folder name>/<name>.
// Exit: 0 ok, 1 refused or failed (one stderr line), 2 usage.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: worktree.mjs create <name> [--root <dir>] [--base <ref>] [--branch <b>] [--no-install] | remove <name> [--root <dir>] [--force]';
const WIN = process.platform === 'win32';

class Fail extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

const oneLine = (s) => String(s).trim().split(/\r?\n/).filter(Boolean).pop() ?? '';

function git(cwd, args, input) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input });
  if (r.error) throw new Fail(`cannot run git: ${r.error.message}`);
  return r;
}
const gitOk = (cwd, args, input) => {
  const r = git(cwd, args, input);
  if (r.status !== 0) throw new Fail(`git ${args[0]} failed: ${oneLine(r.stderr)}`);
  return r.stdout;
};

// The package manager's install command from the lockfile in dir, or null when there is none.
export function installCommand(dir) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  if (has('package-lock.json')) return { cmd: 'npm', args: ['ci'] };
  if (has('pnpm-lock.yaml')) return { cmd: 'pnpm', args: ['install', '--frozen-lockfile'] };
  if (has('yarn.lock')) return { cmd: 'yarn', args: ['install', has('.yarnrc.yml') ? '--immutable' : '--frozen-lockfile'] };
  if (has('bun.lockb') || has('bun.lock')) return { cmd: 'bun', args: ['install', '--frozen-lockfile'] };
  return null;
}

// Files in dir that the include file lists and that are untracked and gitignored: the same rule native worktrees use.
function includedFiles(dir, include) {
  if (!fs.existsSync(include)) return null;
  const listed = gitOk(dir, ['ls-files', '--others', '--ignored', `--exclude-from=${include}`, '-z']);
  if (!listed) return [];
  // check-ignore exits 1 when nothing is ignored; that is an empty list, not a failure.
  const r = git(dir, ['check-ignore', '-z', '--stdin'], listed);
  if (r.status > 1) throw new Fail(`git check-ignore failed: ${oneLine(r.stderr)}`);
  return r.stdout.split('\0').filter(Boolean);
}

// Package managers on Windows are .cmd shims, which spawn only through a shell; the arguments are fixed strings.
// NoDefaultCurrentDirectoryInExePath stops cmd from running a tracked npm.cmd found in the worktree itself.
export const pmOptions = (cwd, stdio) => ({ cwd, stdio, shell: WIN, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
const runPm = ({ cmd, args }, cwd, stdio) => spawnSync(cmd, args, pmOptions(cwd, stdio));

const inside = (p, base) => {
  const rel = path.relative(base, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
// Real path of p, or of its nearest existing ancestor when p does not exist yet.
function realExisting(p) {
  let q = p;
  while (!fs.lstatSync(q, { throwIfNoEntry: false })) q = path.dirname(q);
  return fs.realpathSync.native(q);
}
// True when a component of rel that exists under base is a link (symlink or junction).
function hasLink(base, rel) {
  let p = base;
  for (const part of rel.split(/[\\/]/)) {
    p = path.join(p, part);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

// Copy files (relative paths) from repo into target. Links are never followed and an existing file is never overwritten.
export function copyIncluded(repo, target, files) {
  const done = { copied: 0, links: 0, kept: 0 };
  for (const f of files) {
    if (hasLink(repo, f)) { done.links++; continue; }
    if (hasLink(target, path.dirname(f))) throw new Fail(`${f} would be written outside the worktree through a link`);
    fs.mkdirSync(path.dirname(path.join(target, f)), { recursive: true });
    try {
      fs.copyFileSync(path.join(repo, f), path.join(target, f), fs.constants.COPYFILE_EXCL);
      done.copied++;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      done.kept++;
    }
  }
  return done;
}

function parse(argv) {
  const [command, ...rest] = argv;
  const valued = new Set(command === 'create' ? ['--root', '--base', '--branch'] : ['--root']);
  const flags = new Set(command === 'create' ? ['--no-install'] : command === 'remove' ? ['--force'] : []);
  const opts = {};
  let name;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (valued.has(a)) {
      if (!rest[i + 1] || rest[i + 1].startsWith('-')) throw new Fail(`${a} needs a value that does not start with a dash. ${USAGE}`, 2);
      opts[a.slice(2)] = rest[++i];
    } else if (flags.has(a)) opts[a.slice(2)] = true;
    else if (a.startsWith('-') || name !== undefined) throw new Fail(`unexpected argument ${a}. ${USAGE}`, 2);
    else name = a;
  }
  if (!['create', 'remove'].includes(command)) throw new Fail(USAGE, 2);
  if (!name) throw new Fail(`missing <name>. ${USAGE}`, 2);
  if (!/^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9_-])?$/.test(name)) throw new Fail(`invalid name ${name}: use letters, digits, dot, dash, underscore; no trailing dot`, 2);
  const root = opts.root ?? process.env.KAIZEN_WORKTREE_ROOT;
  if (!root) throw new Fail('no root: pass --root <dir> or set KAIZEN_WORKTREE_ROOT', 2);
  return { command, name, opts, root: path.resolve(root) };
}

function create({ name, opts }, repo, target) {
  if (fs.existsSync(target)) throw new Fail(`target exists: ${target}`);
  const files = includedFiles(repo, path.join(repo, '.worktreeinclude'));
  const branch = opts.branch ?? `worktree-${name}`;
  gitOk(repo, ['worktree', 'add', '-b', branch, '--end-of-options', target, opts.base ?? 'HEAD']);
  if (files === null) console.log('no .worktreeinclude in the repo: copied nothing');
  else {
    let done;
    try {
      done = copyIncluded(repo, target, files);
    } catch (e) {
      throw new Fail(`${e instanceof Fail ? e.message : `copy failed: ${e.code ?? e.message}`}; worktree kept at ${target}`);
    }
    console.log(`copied ${done.copied} file(s) from .worktreeinclude`);
    if (done.kept) console.log(`kept ${done.kept} file(s) the base tracks`);
    if (done.links) console.error(`WARN skipped ${done.links} path(s) behind a link: links are never followed`);
  }
  const install = opts['no-install'] ? null : installCommand(target);
  if (install) {
    const probe = runPm({ cmd: install.cmd, args: ['--version'] }, target, 'ignore');
    if (probe.status !== 0) throw new Fail(`${install.cmd} is not on PATH; worktree kept at ${target}`);
    console.log(`installing: ${install.cmd} ${install.args.join(' ')}`);
    // Child output goes to stderr so stdout keeps only this tool's lines, ending with the path.
    if (runPm(install, target, ['ignore', process.stderr, process.stderr]).status !== 0) throw new Fail(`${install.cmd} install failed; worktree kept at ${target}`);
  }
  console.log(target);
}

function remove({ opts }, repo, target) {
  if (!fs.existsSync(target)) throw new Fail(`no such worktree: ${target}`);
  const status = git(target, ['status', '--porcelain']);
  if (status.status !== 0) throw new Fail(`not a worktree: ${target}`);
  if (status.stdout.trim() && !opts.force) throw new Fail('uncommitted changes; commit them or pass --force');
  const lost = includedFiles(target, path.join(repo, '.worktreeinclude')) ?? [];
  gitOk(repo, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), '--end-of-options', target]);
  if (lost.length) console.error(`WARN ignored files that matched .worktreeinclude were lost on remove: ${lost.join(', ')}`);
  console.log(`removed ${target}; the branch was kept, delete it yourself when it is no longer needed`);
}

function main(argv) {
  const args = parse(argv);
  const top = git(process.cwd(), ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new Fail('not inside a git repository');
  const repo = path.resolve(top.stdout.trim());
  // The main repo folder, also when run from inside a linked worktree.
  const common = git(process.cwd(), ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const folder = common.status === 0 ? path.basename(path.dirname(path.resolve(common.stdout.trim()))) : path.basename(repo);
  const target = path.join(args.root, folder, args.name);
  if (!inside(realExisting(target), realExisting(args.root))) throw new Fail(`${target} resolves outside the root ${args.root}`);
  (args.command === 'create' ? create : remove)(args, repo, target);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Fail ? e.message : `unexpected error: ${oneLine(e.message ?? e)}`);
    process.exit(e instanceof Fail ? e.code : 1);
  }
}
