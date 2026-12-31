#!/usr/bin/env node
// Computes the review risk tier of a change from a git diff.
//
// Usage: node risk-tier.mjs --repo <dir> --base <ref> [--head <ref>] [--raise <medium|high>] [--json]
// Output: `TIER <low|medium|high> candidate <id>`, then one `reason: <text>` line per hit.
//   <id> is the full sha of --head, or, without --head, the sha256 of `git diff --binary <base>` taken over the
//   working tree with every untracked file added to a temporary copy of the index (the real index is never changed).
// Exit: 0 printed, 1 git failure, 2 usage or input error, 3 sensitive untracked file.
//
// Tiers: high when a changed path or an added line matches the review patterns below, or a changed path is
// sensitive (its content is never read); low when every changed path is docs or config; medium otherwise.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sensitiveKind } from '../../hooks/lib/path-policy.mjs';
import { SAFE } from '../../hooks/lib/safe-git.mjs';

// The two high-risk patterns of the review: one tests a changed path, the other an added diff line.
export const HIGH_PATH_PATTERN = /(auth|login|billing|payment|invoice|migrat|\.github\/workflows|\.gitlab-ci|secret|credential|\.pem\b|\.key\b|\.env|\.npmrc|\.netrc|id_rsa|id_ed25519|id_ecdsa|\.pfx|\.p12|\.ssh\/|hooks\/|\.claude\/|settings[^/|]*\.json)/i;
export const HIGH_LINE_PATTERN = /^\+.*(password|secret|api[_-]?key|access[_-]?token|private key|alter table|drop table|child_process|exec\(|eval\()/i;

const DOC_EXTENSIONS = new Set(['.md', '.txt', '.json', '.jsonc', '.yml', '.yaml', '.toml', '.ini', '.csv']);
const TIERS = ['low', 'medium', 'high'];
const USAGE = 'usage: risk-tier --repo <dir> --base <ref> [--head <ref>] [--raise <medium|high>] [--json]';

class TierError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

// Pathspec and index variables of the caller must never change what a diff covers.
const STRIPPED_ENV = ['GIT_OPTIONAL_LOCKS', 'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS', 'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_NO_REPLACE_OBJECTS'];

function runGit(repo, args, { env = {}, input, plain = false } = {}) {
  // Windows looks for a program in the working folder of the child before PATH, so a git.exe in a repository would run. The
  // process that starts it says not to: the environment of the child is not asked.
  if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';
  // Names are matched without case: the Windows environment is case-insensitive, so `git_literal_pathspecs` counts too.
  const base = {};
  for (const [key, value] of Object.entries(process.env)) if (!STRIPPED_ENV.includes(key.toUpperCase())) base[key] = value;
  const r = spawnSync('git', [...SAFE, ...(plain ? [] : ['-c', 'core.quotepath=false']), '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.context=3', '-c', 'diff.interHunkContext=0', ...args], {
    cwd: repo,
    input,
    // Replace refs would let a repository show another commit than the one named, so they are never read.
    env: { ...base, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', ...env },
    maxBuffer: 1 << 30,
  });
  if (r.error) throw new TierError(`git failed: ${r.error.message}`, 1);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr.toString('utf8').trim() };
}

function git(repo, args, options) {
  const r = runGit(repo, args, options);
  if (r.status !== 0) throw new TierError(`git ${args[0]} failed: ${r.stderr}`, 1);
  return r.stdout;
}

// A path shown in a reason line: control characters are escaped so a name cannot forge another line.
const show = (p) => p.replace(/[\u0000-\u001f\u007f]/g, (c) => ({ '\n': '\\n', '\t': '\\t', '\r': '\\r' })[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

// Splits a NUL-separated path list. A path that is not valid UTF-8 would be decoded lossily and could slip past the
// sensitive-path check, so it stops the run before any content is read.
// A path with a control character (tab included), a byte order mark or a
// Unicode line or paragraph separator is refused too: such names can disguise an extension or a pattern.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const UNSAFE_PATH = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/;
function splitZ(buf) {
  const out = [];
  let from = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i < buf.length && buf[i] !== 0) continue;
    if (i > from) {
      let p;
      try { p = UTF8.decode(buf.subarray(from, i)); } catch { throw new TierError('path is not valid UTF-8', 2); }
      if (UNSAFE_PATH.test(p)) throw new TierError('path has a control or separator character', 2);
      out.push(p);
    }
    from = i + 1;
  }
  return out;
}
const isSensitive = (p) => sensitiveKind(p, { cwd: '/', real: false }) !== null;

export function isDocsOrConfig(p) {
  const name = p.split('/').pop().toLowerCase();
  if (name === 'package.json' || name === 'package-lock.json' || name.endsWith('.lock') || /^tsconfig.*\.json$/.test(name)) return false;
  return DOC_EXTENSIONS.has(path.extname(name));
}

function resolveCommit(repo, ref, label) {
  const r = runGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (r.status !== 0) throw new TierError(`unknown ${label}: ${ref}`, 2);
  return r.stdout.toString('utf8').trim();
}

// Pathspecs that keep sensitive paths out of every content diff.
function excludes(sensitivePaths) {
  return sensitivePaths.map((p) => `:(exclude,literal)${p}`);
}

// Line breaks that a regex dot does not cross, so text after one cannot hide from the line pattern.
const SOFT_BREAKS = /[\r\u2028\u2029]/;

const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

// Resolves the file name of a `+++` header: plain `b/<path>`, or git's C-quoted `"b/<path>"` (used when the name holds a
// quote, a backslash or a control character). A header it cannot resolve is kept raw: its lines are still scanned.
function headerFile(raw) {
  const text = raw.replace(/\t$/, '');
  if (text === '/dev/null') return null;
  let name = text;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    const bytes = [];
    const body = Buffer.from(text.slice(1, -1), 'utf8');
    for (let i = 0; i < body.length; i++) {
      if (body[i] !== 92) { bytes.push(body[i]); continue; }
      const next = String.fromCharCode(body[i + 1]);
      if (/[0-7]/.test(next)) {
        const oct = body.subarray(i + 1, i + 4).toString('latin1');
        const m = /^[0-7]{1,3}/.exec(oct)[0];
        bytes.push(parseInt(m, 8) & 255);
        i += m.length;
      } else if (next in C_ESCAPES) { bytes.push(C_ESCAPES[next]); i++; } else return text;
    }
    name = Buffer.from(bytes).toString('utf8');
  }
  return name.startsWith('b/') ? name.slice(2) : text;
}

// One hit per added line that matches the line pattern, as `<path>:<line>`, from a -U0 patch. Headers are told from
// content by position (a content line may itself start with "++").
function highLineHits(patch) {
  const hits = [];
  let file = null;
  let inHunk = false;
  let lineNo = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; file = null; continue; }
    if (!inHunk) {
      if (line.startsWith('+++ ')) file = headerFile(line.slice(4));
      else if (line.startsWith('@@')) {
        inHunk = true;
        lineNo = Number(/\+(\d+)/.exec(line)?.[1] ?? 0);
      }
      continue;
    }
    if (line.startsWith('@@')) { lineNo = Number(/\+(\d+)/.exec(line)?.[1] ?? 0); continue; }
    if (!line.startsWith('+')) continue;
    const parts = line.slice(1).split(SOFT_BREAKS);
    if (parts.some((part) => HIGH_LINE_PATTERN.test(`+${part}`))) hits.push(`${file ?? '(unknown file)'}:${lineNo}`);
    lineNo++;
  }
  return hits;
}

// A submodule is told by its two commits: to show its files git would start a diff inside it, with what its repository configures.
const DIFF_ARGS = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3'];

export function computeTier({ repo, base, head, raise } = {}) {
  if (!repo || !base) throw new TierError(USAGE, 2);
  if (raise !== undefined && raise !== 'medium' && raise !== 'high') throw new TierError(`${USAGE}\n--raise accepts medium or high`, 2);
  if (!fs.existsSync(repo)) throw new TierError(`repository not found: ${repo}`, 2);
  const top = runGit(repo, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new TierError(`not a git repository: ${repo}`, 2);
  const root = top.stdout.toString('utf8').trim();
  const baseSha = resolveCommit(root, base, 'base');
  let candidate;
  let tempDir = null;
  let env = {};
  try {
    if (head) {
      const headSha = resolveCommit(root, head, 'head');
      if (!/^[0-9a-f]{40}$/.test(headSha)) throw new TierError(`head id is not a 40-hex sha: ${headSha}`, 2);
      if (runGit(root, ['merge-base', '--is-ancestor', baseSha, headSha]).status !== 0) throw new TierError('base is not an ancestor of head', 2);
      candidate = headSha;
    } else {
      // Every path of both lists is validated before the first untracked file is added to the temporary index.
      splitZ(git(root, [...DIFF_ARGS, '--no-renames', '--name-only', '-z', baseSha]));
      const untracked = splitZ(git(root, ['ls-files', '--others', '--exclude-standard', '-z']));
      const bad = untracked.find(isSensitive);
      if (bad) throw new TierError(`sensitive untracked file ${bad}; commit or remove it first`, 3);
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-risk-tier-'));
      const realIndex = path.resolve(root, git(root, ['rev-parse', '--git-path', 'index']).toString('utf8').trim());
      const tempIndex = path.join(tempDir, 'index');
      if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, tempIndex);
      env = { GIT_INDEX_FILE: tempIndex };
      if (untracked.length) git(root, ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: untracked.join('\0') });
    }
    const range = head ? [baseSha, candidate] : [baseSha];
    const diffArgs = DIFF_ARGS;
    // Tracked and untracked changes together: untracked files sit in the temporary index.
    const files = splitZ(git(root, [...diffArgs, '--no-renames', '--name-only', '-z', ...range], { env }));
    if (files.length === 0) throw new TierError('nothing to judge', 2);
    const sensitive = files.filter(isSensitive);
    const pathSpec = ['--', '.', ...excludes(sensitive)];
    if (!head) candidate = crypto.createHash('sha256').update(git(root, [...diffArgs, '--binary', ...range, ...pathSpec], { env, plain: true })).digest('hex');
    const patch = git(root, [...diffArgs, '--no-renames', '-U0', ...range, ...pathSpec], { env }).toString('utf8');

    const reasons = [];
    let high = false;
    for (const p of sensitive) { reasons.push(`sensitive path ${show(p)}`); high = true; }
    for (const p of files) if (!isSensitive(p) && HIGH_PATH_PATTERN.test(p)) { reasons.push(`high-risk path ${show(p)}`); high = true; }
    for (const hit of highLineHits(patch)) { reasons.push(`high-risk added line in ${show(hit)}`); high = true; }
    const nonDocs = files.filter((p) => !isDocsOrConfig(p));
    let tier = high ? 'high' : nonDocs.length ? 'medium' : 'low';
    if (!high) {
      if (nonDocs.length) for (const p of nonDocs) reasons.push(`not docs or config: ${show(p)}`);
      else reasons.push('docs and config only');
    }
    if (raise && TIERS.indexOf(raise) > TIERS.indexOf(tier)) {
      tier = raise;
      reasons.push('raised by plan');
    }
    return { tier, candidate, reasons };
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = { json: false };
  const seen = new Set();
  const values = { '--repo': 'repo', '--base': 'base', '--head': 'head', '--raise': 'raise' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const key = a === '-h' ? '--help' : a; // the two spellings are one option
    if (seen.has(key)) throw new TierError(`${USAGE}\nrepeated option: ${a}`, 2);
    seen.add(key);
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (values[a]) {
      if (i + 1 >= argv.length) throw new TierError(`${USAGE}\nmissing value for ${a}`, 2);
      if (argv[i + 1] === '') throw new TierError(`${USAGE}\nempty value for ${a}`, 2);
      opts[values[a]] = argv[++i];
    } else throw new TierError(`${USAGE}\nunknown argument: ${a}`, 2);
  }
  return opts;
}

function main(argv) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      console.log(`${USAGE}\nPrints the review tier of a change: TIER <low|medium|high> candidate <id>, then reason lines.`);
      return 0;
    }
    if (!opts.repo || !opts.base) throw new TierError(USAGE, 2);
    const out = computeTier(opts);
    if (opts.json) console.log(JSON.stringify(out));
    else console.log([`TIER ${out.tier} candidate ${out.candidate}`, ...out.reasons.map((r) => `reason: ${r}`)].join('\n'));
    return 0;
  } catch (e) {
    if (!(e instanceof TierError)) throw e;
    console.error(e.message);
    return e.exitCode;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
