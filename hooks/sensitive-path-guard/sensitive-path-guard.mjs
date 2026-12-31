// sensitive-path-guard: PreToolUse hook for Read, Write, Edit, NotebookEdit, Grep, Glob, Bash and PowerShell. It stops
// content access to sensitive paths (environment files, keys, credentials, SSH folders) and token-shaped secrets in
// commands. Listing names (Glob, ls) is allowed: names are not secrets. It parses and classifies; it never runs the
// command (the one process it starts is git check-ignore, for the Grep tool).
// It also keeps subagents away from the judge store (~/.kaizen): the judge-path and judge-command rules deny in every
// mode, with no hatch and no allowlist, for every role except the main thread and the auditors.
// See README.md in this folder and hooks/lib/README.md for the modes and the hatch.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGuard } from '../lib/guard-core.mjs';
import { parse } from '../lib/shell-parse.mjs';
import { enablePathCache, isInside, normalizePath, sensitiveKind } from '../lib/path-policy.mjs';
import { tokenClass } from '../lib/token-shapes.mjs';
import { SAFE, SAFE_ENV } from '../lib/safe-git.mjs';

enablePathCache(); // a guard process lives for one tool call, so the cache cannot go stale across calls; it skips the repeated realpath of shared prefixes

const MAX_ENTRIES = 20000;
// The time the folder walks of one call may take, well inside the guard budget: a slow disk (a network or WSL share) must leave the
// guard time to answer before the hook timeout.
const WALK_MS = 6000;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const FILE_TOOLS = { Read: ['file_path'], Write: ['file_path'], Edit: ['file_path'], NotebookEdit: ['notebook_path', 'file_path'] };
const LISTERS = new Set(['ls', 'dir', 'gci', 'get-childitem', 'tree', 'find', 'test', '[', '[[', 'stat', 'test-path']); // names, not contents
const FIND_RUNS = /^-(?:exec|execdir|ok|okdir)$/; // find that runs a command on its matches reads them
// Programs whose script text sits in one argument (`node -e "..."`, `python -c "..."`): the quoted strings inside are paths too.
const SCRIPTERS = new Set(['node', 'nodejs', 'bash', 'sh', 'zsh', 'dash', 'python', 'python3', 'py', 'powershell', 'pwsh']);
const literals = (word) => [...word.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => m[2]);
const CHDIR = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']);
const GREP = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);
const NAMES = ['sensitive-file', 'sensitive-folder', 'secret-token', 'search-too-large'];

const globRe = (g) => {
  let re = '';
  let depth = 0;
  // Only a { with a later } opens a group; an unpaired { or } is a literal (grep and awk text reach this function).
  const paired = new Set();
  const opens = [];
  for (let i = 0; i < g.length; i++) { if (g[i] === '{') opens.push(i); else if (g[i] === '}' && opens.length) { paired.add(opens.pop()); paired.add(i); } }
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (g.startsWith('**/', i)) { re += '(?:.*/)?'; i += 2; } else if (g.startsWith('**', i)) { re += '.*'; i++; } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{' && paired.has(i)) { re += '(?:'; depth++; } else if (c === '}' && paired.has(i)) { re += ')'; depth--; } else if (c === ',' && depth) re += '|';
    else re += c.replace(/[.+^$()|\\[\]{}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
};
// One glob of the call: { neg, slash, re }. A glob with no slash matches the file name at any depth.
const toGlob = (g) => { const neg = g.startsWith('!'); const body = neg ? g.slice(1) : g; return { neg, slash: body.includes('/'), re: globRe(body.replace(/^\.?\//, '')) }; };
const splitGlobs = (s) => String(s ?? '').split(/\s+|,(?![^{]*\})/).filter(Boolean).map(toGlob);
const searched = (rel, globs) => {
  const hit = (g) => g.re.test(g.slash ? rel : rel.slice(rel.lastIndexOf('/') + 1));
  return !globs.some((g) => g.neg && hit(g)) && (!globs.some((g) => !g.neg) || globs.some((g) => !g.neg && hit(g)));
};

// Every file under root that a recursive search would read and that path-policy marks sensitive. No cache: it runs on
// every search. { hits: [relative paths], tooMany, slow: stopped by time }. Past walkEnd no further folder is read; inside a folder that and the guard
// deadline are looked at every 256 entries, so one big folder cannot pass them by much.
function sensitiveInside(root, globs, skipDirs, walkEnd, deadline) {
  const hits = [];
  const skip = skipDirs.map(globRe);
  let seen = 0;
  for (const stack = ['']; stack.length;) {
    const rel = stack.pop();
    if (Date.now() > walkEnd) return { hits, tooMany: true, slow: true };
    let entries;
    try { entries = fs.readdirSync(rel ? `${root}/${rel}` : root, { withFileTypes: true }); } catch { continue; } // unreadable: nothing to search either
    for (const e of entries) {
      if (++seen > MAX_ENTRIES) return { hits, tooMany: true };
      if (seen % 256 === 0 && Date.now() > Math.min(walkEnd, deadline)) return { hits, tooMany: true, slow: true }; // out of time: the same answer as too many entries
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !skip.some((re) => re.test(e.name))) stack.push(r); } else if (sensitiveKind(`${root}/${r}`, { real: false }) && searched(r, globs)) hits.push(r);
    }
  }
  return { hits, tooMany: false };
}

// The Grep tool runs ripgrep, which skips what .gitignore lists; shell grep does not.
function notIgnored(root, rels, deadline = Infinity) {
  const r = spawnSync('git', [...SAFE, 'check-ignore', '-z', '--stdin'], { cwd: root, env: { ...process.env, ...SAFE_ENV }, input: rels.join('\0'), encoding: 'utf8', timeout: Math.max(1, Math.min(2000, deadline - Date.now())) });
  const ignored = r.status === 0 ? new Set(r.stdout.split('\0')) : new Set(); // not a repository or a git failure: nothing counts as ignored
  return rels.filter((p) => !ignored.has(p));
}

// A shell word like `.env*` names every file it matches in its folder.
function expand(arg, cwd) {
  if (!/[*?[]/.test(arg)) return [];
  const abs = normalizePath(arg, { cwd, real: false });
  const i = abs.lastIndexOf('/');
  const dir = abs.slice(0, i) || '/';
  const pat = abs.slice(i + 1);
  if (/[*?[]/.test(dir)) return [];
  const re = globRe(pat);
  try { return fs.readdirSync(dir).filter((f) => re.test(f) && (pat.startsWith('.') || !f.startsWith('.'))).map((f) => `${dir}/${f}`); } catch { return []; }
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

function analyze(ctx) {
  const { input, isMain } = ctx;
  const ti = input.tool_input ?? {};
  const shellTool = input.tool_name === 'Bash' || input.tool_name === 'PowerShell';
  const start = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const found = new Map();
  const add = (rule, verdict, reason, recover, extra = {}) => {
    const exception = shellTool && isMain && verdict !== 'ask' ? ` With the owner's agreement the main thread may start the command with the line "# kaizen-allow ${rule}: <reason>".` : '';
    if (!found.has(rule)) found.set(rule, { verdict, reason, recover: `${recover}${exception}`, ...extra });
  };
  const sensitiveFile = (subject) => add('sensitive-file', 'deny', 'The call reads or writes a sensitive file (environment file, key, credential or SSH folder).', 'use the .env.example template, ask the owner for the value, or name a non-secret path.', { subject });

  // Directory search: `root` is where the search starts; globs and skipDirs are the call's own exclusions.
  let walkEnd; // set by the first folder of the call: all of them share the walk time
  const folder = (root, globs, skipDirs, ignoreAware) => {
    if (!isDir(root)) return;
    walkEnd ??= Date.now() + WALK_MS;
    const walk = sensitiveInside(root, globs, skipDirs, walkEnd, ctx.deadline ?? Infinity);
    const hits = ignoreAware && walk.hits.length ? notIgnored(root, walk.hits, ctx.deadline ?? Infinity) : walk.hits;
    if (hits.length) add('sensitive-folder', 'deny', 'The search would read a sensitive file inside the folder.', `search a narrower path or add a glob that skips it (for example "!${hits[0]}").`, { subject: `${root}/${hits[0]}` });
    else if (walk.tooMany) add('search-too-large', 'ask', walk.slow ? 'The search took too long: the guard cannot check the folder.' : `The folder holds more than ${MAX_ENTRIES} entries: the guard cannot check it.`, 'search a narrower path.');
  };

  if (FILE_TOOLS[input.tool_name]) {
    for (const key of FILE_TOOLS[input.tool_name]) if (typeof ti[key] === 'string' && sensitiveKind(ti[key], { cwd: start })) sensitiveFile(ti[key]);
  } else if (input.tool_name === 'Grep') {
    const globs = splitGlobs(ti.glob);
    const root = normalizePath(ti.path || '.', { cwd: start });
    const pattern = String(ti.pattern ?? '').replace(/\\\./g, '.');
    if (sensitiveKind(root)) sensitiveFile(root);
    else if (String(ti.glob ?? '').split(/\s+|,/).some((g) => g && !g.startsWith('!') && sensitiveKind(g, { cwd: start }))) sensitiveFile(String(ti.glob));
    // a pattern is a content regex; only one that reads as a plain path (a dot or a slash, no spaces) can name a file
    else if (/^[\w.\\/~:-]+$/.test(pattern) && /[./\\]/.test(pattern) && sensitiveKind(pattern, { cwd: start })) sensitiveFile(pattern);
    else folder(root, globs, [], true);
  } else if (shellTool) {
    const text = typeof ti.command === 'string' ? ti.command : '';
    const cls = tokenClass(text);
    if (cls) add('secret-token', 'deny', 'The command contains a token-shaped secret.', 'keep secrets out of commands: read them from the environment inside the tool, never write them in the command.', { tokenClass: cls });
    let cwd = start;
    for (const c of parse(text, input.tool_name === 'PowerShell' ? 'powershell' : 'sh').commands) {
      if (CHDIR.has(c.name)) {
        const dir = c.argv.slice(1)[0];
        if (dir && !/[$%`]/.test(dir)) cwd = normalizePath(dir, { cwd });
        continue;
      }
      if (LISTERS.has(c.name) && !(c.name === 'find' && c.argv.some((a) => FIND_RUNS.test(a)))) continue;
      const options = GREP.has(c.name) ? grepOptions(c) : null;
      const words = [...c.argv.slice(1).filter((w, i) => !options?.used.has(i)), ...c.redirects.map((r) => r.target)];
      // a string in the script is a path as written: no glob expansion, or `rg -g "*.json"` inside `bash -c` would read as a file
      if (SCRIPTERS.has(c.name)) for (const s of c.argv.slice(1).flatMap(literals)) if (sensitiveKind(s, { cwd })) sensitiveFile(s);
      for (const w of words) {
        // `@file`, `--opt=file`, `host:file` and `user@host:file` carry the path after a separator
        const hit = [w, ...w.split(/[=:@]/)].some((v) => sensitiveKind(v, { cwd })) || expand(w, cwd).some((p) => sensitiveKind(p, { cwd }));
        if (hit) sensitiveFile(w);
      }
      if (options) grepFolders(options, cwd, folder);
    }
  }
  return found;
}

// `grep -r`, `rg` and friends: the call's own --include/--exclude/-g options decide what is read. `used` holds the indexes
// of the option words (their values are patterns, not paths).
function grepOptions(c) {
  const args = c.argv.slice(1);
  const o = { globs: [], skipDirs: [], positional: [], used: new Set(), recursive: !['grep', 'egrep', 'fgrep'].includes(c.name) };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = /^--(include|exclude|exclude-dir|glob)(?:=(.*))?$/.exec(a) ?? (a === '-g' ? [a, 'glob'] : null);
    if (m) {
      o.used.add(i);
      if (m[2] === undefined) o.used.add(++i);
      const v = m[2] ?? args[i] ?? '';
      if (m[1] === 'include' || m[1] === 'glob') o.globs.push(toGlob(v));
      else if (m[1] === 'exclude') o.globs.push(toGlob(`!${v}`));
      else o.skipDirs.push(v);
    } else if (/^-[A-Za-z]*[rR][A-Za-z]*$/.test(a) || a === '--recursive') o.recursive = true;
    else if (!a.startsWith('-')) o.positional.push(a);
  }
  return o;
}

function grepFolders(o, cwd, folder) {
  if (!o.recursive) return;
  const dirs = o.positional.map((p) => normalizePath(p, { cwd })).filter(isDir);
  for (const root of dirs.length ? dirs : [normalizePath('.', { cwd })]) folder(root, o.globs, o.skipDirs, false);
}

// Judge store: the answer keys and the scores live under ~/.kaizen. A subagent that wrote the code under test must not
// read them, so every role but the main thread and the auditors is kept out. A path is checked as a path (links and
// junctions followed); a command is checked as text, because what it would open cannot be known without running it.
const AUDITORS = new Set(['validator', 'finding-verifier', 'review-validator']);
const judgeRoots = () => [path.join(os.homedir(), '.kaizen'), process.env.KAIZEN_JUDGE_HOME].filter(Boolean); // the variable is for tests
const slashes = (s) => s.toLowerCase().replace(/\\/g, '/');
// A glob is a path pattern, so any .kaizen segment in it counts.
const GLOB_TEXT = /(?<!\w)\.kaizen\b|kaizen~\d|judge\.json|tools\/judge\b/;
// A command names the store through a .kaizen folder in the home folder (written with ~, a home variable, MSYS or a full
// path), a store subfolder, the pointer file, the 8.3 short name or the store tool. A relative .kaizen folder (a project's
// own, for example .kaizen/overrides.md) stays readable.
const HOME_KAIZEN = /(?:~|\$(?:home|userprofile)|\$\{(?:home|userprofile)\}|%(?:userprofile|home)%|\$env:(?:userprofile|home)|(?<![\w.-])(?:users|home)\/[^/\s"']+)\/\.kaizen\b/;
const STORE_TEXT = /\.kaizen\/(?:judge|scores|runs)\b|kaizen~\d|judge\.json|tools\/judge\b/;
const commandNamesStore = (s) => {
  const t = slashes(s);
  return HOME_KAIZEN.test(t) || STORE_TEXT.test(t) || judgeRoots().some((r) => t.includes(slashes(r)));
};
const judgeDeny = {
  verdict: 'deny',
  reason: 'The call touches the judge store, which only the main thread and the auditors may use.',
  recover: 'ask the orchestrator; the answer keys and scores are not part of the task.',
};

function judgePath({ input }) {
  const ti = input.tool_input ?? {};
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const str = (k) => (typeof ti[k] === 'string' ? ti[k] : '');
  const inside = (p, base = cwd) => judgeRoots().some((r) => isInside(p, r, { cwd: base }));
  const parent = (p) => judgeRoots().some((r) => isInside(r, p, { cwd }));
  if (FILE_TOOLS[input.tool_name]) return FILE_TOOLS[input.tool_name].some((k) => str(k) && inside(str(k))) ? judgeDeny : undefined;
  if (input.tool_name !== 'Grep' && input.tool_name !== 'Glob') return undefined;
  const base = str('path') || cwd;
  const glob = input.tool_name === 'Glob' ? str('pattern') : str('glob');
  // a search over a parent folder reads the store (Grep) or lists its random folder name (a recursive Glob)
  const reaches = inside(base) || ((input.tool_name === 'Grep' || glob.includes('**')) && parent(base));
  return reaches || (glob && (GLOB_TEXT.test(slashes(glob)) || inside(glob.replace(/[*?[{].*$/s, '') || '.', base))) ? judgeDeny : undefined;
}

// Path forms the text patterns cannot see: a relative .kaizen (`ls .kaizen`, `.k*`) only names the store when the shell is
// in the home folder, and `tools/./judge`, `cd tools && node judge/judge.mjs` only name the store tool once the dots and
// the cd are resolved. Every word is resolved against the call's cwd as the command's own cd, pushd and Set-Location
// calls move it (a cd inside bash -c or -Command counts too). A cd whose target is a variable leaves the cwd unknown: a
// .kaizen segment in a later relative word is then denied.
const GLOB_CHARS = /[*?[{]/;
const DYNAMIC = /[$%`]/;
const ABSOLUTE = /^["']?(?:~|[\\/]|[a-z]:|[$%])/i;
const STORE_TOOL = /\/tools\/judge(?:\/|$)|\/judge\/(?:judge|tripwire)\.mjs$/;
// a shell glob skips dotfiles unless its pattern starts with a dot
const segMatches = (pattern, name) => globRe(pattern).test(name) && (pattern.startsWith('.') || !name.startsWith('.'));
const segments = (p) => p.toLowerCase().split('/').filter(Boolean);
const globReaches = (abs, root) => { const t = segments(abs); const r = segments(root); return t.length >= r.length && r.every((s, i) => segMatches(t[i], s)); };

function judgeCommand({ input }) {
  const text = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
  const parsed = parse(text, input.tool_name === 'PowerShell' ? 'powershell' : 'sh');
  // the parsed words add what a wrapper hides from the raw text (-EncodedCommand)
  const words = parsed.commands.flatMap((c) => [...c.argv, ...c.redirects.map((r) => r.target), ...c.heredocs]);
  if (commandNamesStore([text, ...words].join('\n'))) return judgeDeny;
  let cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  let lost = false; // a cd target could not be resolved: cwd is stale
  const reaches = (token) => {
    const abs = normalizePath(token, { cwd, real: false });
    if (STORE_TOOL.test(abs.toLowerCase())) return true;
    if (lost && !ABSOLUTE.test(token) && token.split(/[\\/]/).some((s) => segMatches(s.toLowerCase(), '.kaizen'))) return true;
    return GLOB_CHARS.test(token) ? judgeRoots().some((r) => globReaches(abs, normalizePath(r, { real: false }))) : judgeRoots().some((r) => isInside(token, r, { cwd }));
  };
  for (const c of parsed.commands) {
    const args = c.argv.slice(1);
    if (c.redirects.concat(args.map((target) => ({ target }))).some(({ target }) => [target, ...target.split(/[=:,]/)].some(reaches))) return judgeDeny;
    if (!CHDIR.has(c.name)) continue;
    const dir = args.map((a) => a.replace(/^-[a-z]+:/i, '')).filter((a) => !/^-[a-z]+$|^\/d$/i.test(a))[0];
    if (dir === undefined) { cwd = os.homedir(); lost = false; continue; } // a bare cd goes home (bash)
    const head = dir.split(/[\\/]/)[0];
    const homeHead = normalizePath(head, { cwd: '/x', home: '/h', real: false }) === '/h'; // ~ or a home variable: known
    if (/^[-+]\d*$/.test(dir) || DYNAMIC.test(homeHead ? dir.slice(head.length) : dir)) lost = true;
    else if (!lost || ABSOLUTE.test(dir)) { cwd = normalizePath(dir, { cwd }); lost = false; }
  }
  return undefined;
}

const judgeRules = [
  { name: 'judge-path', judge: true, check: (ctx) => (['Read', 'Write', 'Edit', 'NotebookEdit', 'Grep', 'Glob'].includes(ctx.input.tool_name) ? judgePath(ctx) : undefined) },
  { name: 'judge-command', judge: true, check: (ctx) => (['Bash', 'PowerShell'].includes(ctx.input.tool_name) ? judgeCommand(ctx) : undefined) },
].map((r) => ({ ...r, check: (ctx) => (ctx.isMain || AUDITORS.has(ctx.role) ? undefined : r.check(ctx)) }));

const memo = new WeakMap();
const rules = [...NAMES.map((name) => ({
  name,
  check: (ctx) => {
    if (!memo.has(ctx)) memo.set(ctx, analyze(ctx));
    return memo.get(ctx).get(name);
  },
})), ...judgeRules];

runGuard({ name: 'sensitive-path-guard', rules });
