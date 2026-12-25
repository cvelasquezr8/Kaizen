#!/usr/bin/env node
// Builds one markdown file for an audit: the quoted specs, the captured validator output, the changed files and the
// diff (untracked files included). Auditors read this file first and open another file only to prove a named suspicion.
//
// Usage: node audit-packet.mjs --repo <dir> --base <rev> --spec <file> [--sections S1,S3] [--run "<command>"]...
//          [--policy <file>]... [--production yes|no] [--failure-logs <text>] --out <file> [--context <n>=3]
//          [--max-bytes <n>=150000]
// Exit: 0 packet written (over --max-bytes it is still written, with a warning on stderr), 1 git or I/O error,
// 2 usage error (including a spec file without a `## Specs` heading, a carried section or ruling that leaves a code
// fence or comment open, an open block that hides a rulings heading, an unknown --sections id, a --production value
// other than yes or no, and --failure-logs on a plan that is no).
// The last section, ## Production and logs, holds the spec file's `Production code:` header line and its
// `## Failure and logs` section; --production and --failure-logs replace them (a Change keeps its plan in chat).
// A path that sensitiveKind flags (.env files, keys, credentials, ...) is never read: the packet only names it.
// ## Project policy quotes each --policy file, or else <git top>/.kaizen/overrides.md; a sensitive or missing --policy
// file exits 2 before any --run command and before the write.
// --run commands are POSIX shell: they run under the first bash on PATH that is not the Windows System32 launcher.
// Line endings: every line of the packet ends in CRLF, so a line-ending-only change is not visible in the diff.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { sensitiveKind } from '../../hooks/lib/path-policy.mjs';

const USAGE = 'usage: node audit-packet.mjs --repo <dir> --base <rev> --spec <file> [--sections S1,S3] [--run "<command>"]... [--policy <file>]... [--production yes|no] [--failure-logs <text>] --out <file> [--context <n>] [--max-bytes <n>]';
const DEFAULT_POLICY = '.kaizen/overrides.md';
const NO_POLICY = `None: no --policy given and no ${DEFAULT_POLICY} in the repo.`;
const RUN_TIMEOUT_MS = 600000;
const OUTPUT_CAP = 20000;

class UsageError extends Error {}
class GitError extends Error {}

function parseArgs(argv) {
  const o = { run: [], policy: [], context: 3, maxBytes: 150000 };
  const value = (i) => {
    if (i + 1 >= argv.length) throw new UsageError(`${argv[i]} needs a value`);
    return argv[i + 1];
  };
  const count = (i, min) => {
    const v = value(i);
    if (!/^\d+$/.test(v) || Number(v) < min) throw new UsageError(`${argv[i]} needs an integer >= ${min}`);
    return Number(v);
  };
  for (let i = 0; i < argv.length; i += 2) {
    switch (argv[i]) {
      case '--repo': o.repo = value(i); break;
      case '--base': o.base = value(i); break;
      case '--spec': o.spec = value(i); break;
      case '--sections': o.sections = value(i); break;
      case '--run': o.run.push(value(i)); break;
      case '--policy': o.policy.push(value(i)); break;
      case '--production':
        o.production = value(i);
        if (!['yes', 'no'].includes(o.production)) throw new UsageError('--production needs yes or no');
        break;
      case '--failure-logs': o.failureLogs = value(i); break;
      case '--out': o.out = value(i); break;
      case '--context': o.context = count(i, 0); break;
      case '--max-bytes': o.maxBytes = count(i, 1); break;
      default: throw new UsageError(`unknown argument ${argv[i]}`);
    }
  }
  for (const k of ['repo', 'base', 'spec', 'out']) if (!o[k]) throw new UsageError(`--${k} is required`);
  if (o.base.startsWith('-')) throw new UsageError('--base must be a revision, not an option');
  if (o.production === 'no' && o.failureLogs !== undefined) throw new UsageError('--failure-logs cannot go with --production no');
  return o;
}

function git(root, args) {
  // Literal pathspecs: a file called .en[v] must never widen to a sensitive .env.
  const r = spawnSync('git', ['--literal-pathspecs', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.error) throw new GitError(r.error.message);
  if (r.status !== 0) throw new GitError((r.stderr || `git ${args[0]} failed`).trim());
  return r.stdout;
}

// True for each line outside code fences and HTML comments, so a quoted heading is never taken for a real one. Text that
// only quotes an opener must hide nothing: a comment opens only at the start of a line, a backtick fence line has no
// other backtick, and a fence closes only on a bare run. `unclosedAt` on the result is the index of the line that opened
// a fence or comment still open at the end, else -1.
function plainLines(lines) {
  let open = null;
  let comment = false;
  let openedAt = -1;
  const plain = lines.map((l, i) => {
    const m = /^\s*(`{3,}|~{3,})/.exec(l);
    const rest = m ? l.slice(m[0].length) : '';
    if (open) { if (m && m[1][0] === open[0] && m[1].length >= open.length && !rest.trim()) open = null; return false; }
    if (comment) { comment = !l.includes('-->'); return false; }
    if (/^ {0,3}<!--/.test(l)) { comment = !l.includes('-->'); openedAt = i; return false; }
    if (m && !(m[1][0] === '`' && rest.includes('`'))) { open = m[1]; openedAt = i; return false; }
    return true;
  });
  return Object.assign(plain, { unclosedAt: open || comment ? openedAt : -1 });
}

// The rulings of a spec file as [from, to) line ranges, in file order and never overlapping: every level 3 to 6 heading
// inside `## Specs` that ends with the word "rulings", and every level 2 section whose title starts with that word
// (real titles go on to say whose rulings they are). Each one runs to the next heading of the same or a higher level.
function rulingRanges(lines, specs) {
  const plain = plainLines(lines);
  const level = (i) => (plain[i] && /^(#{1,6})(\s|$)/.exec(lines[i])?.[1].length) || 0;
  const endOf = (from, max) => {
    let i = from + 1;
    while (i < lines.length && !(level(i) && level(i) <= max)) i++;
    return i;
  };
  const specsEnd = endOf(specs, 2);
  const ranges = [];
  let covered = 0;
  lines.forEach((l, i) => {
    if (i < covered) return;
    const n = level(i);
    const wanted = n === 2 ? /^##\s+rulings\b/i.test(l) :n > 2 && i > specs && i < specsEnd && /\brulings\s*$/i.test(l);
    if (wanted) ranges.push([i, covered = endOf(i, n)]);
  });
  return ranges;
}

// The line (counted from 1) that opened the block a section ends inside: the one open where the section's next heading
// is written. A later pair of fences can close that block and open another one, which is not the one to name.
function openerLine(lines, from, heading) {
  const next = lines.findIndex((l, i) => i > from && heading.test(l));
  return plainLines(next < 0 ? lines : lines.slice(0, next)).unclosedAt + 1;
}

const stillOpen = (file, problem, line) => new UsageError(`${file}: ${problem} a fence or comment still open, opened on line ${line}`);

// A block left open hides every later heading: a section the packet carries would take the rest of the file with it,
// and a rulings heading behind the block would be dropped without a word. Both are refused.
function refuseOpenBlocks(file, lines, specs, rulings) {
  const plain = plainLines(lines);
  if (plain.unclosedAt < 0) return;
  // A later pair of fences can close the open block and open another one, which moves where the headings seem to be.
  // So each carried section is judged at its next written heading, quoted or not. A `# ` line does not count as one:
  // inside a fence it is a shell comment.
  for (const [from, to] of rulings) {
    const level = /^#+/.exec(lines[from])[0].length;
    const line = openerLine(lines.slice(0, to), from, new RegExp(`^#{2,${level}}(\\s|$)`));
    if (line > from + 1) throw stillOpen(file, `the ruling "${lines[from].trim()}" ends with`, line);
  }
  // A block that opens above Specs is not part of what is quoted, and only matters if it hides a ruling.
  const line = openerLine(lines, specs, /^## /);
  if (line > specs + 1) throw stillOpen(file, 'the section "## Specs" ends with', line);
  // The rulings as written, every block ignored. A hidden `## ` one would be dropped. A deeper one is lost only when
  // `## Specs` is hidden too; otherwise it is quoted inside that section.
  const written = rulingRanges(lines.map((l) => (l.startsWith('#') ? l : '')), specs);
  const hidden = written.find(([from]) => !plain[from] && (/^##(?!#)/.test(lines[from]) || !plain[specs]));
  if (hidden) throw stillOpen(file, `the ruling "${lines[hidden[0]].trim()}" is hidden by`, plainLines(lines.slice(0, hidden[0])).unclosedAt + 1);
}

// The `## Specs` section verbatim, or only the bullets `- S<n> ...` of the named ids (in the order named), each with
// its continuation lines up to the next `- S<digit>` bullet, the next heading or the end of the section. The file's
// rulings follow in both cases: an audit that misses them judges the work against specs they have since changed.
export function readSpecs(file, sections) {
  if (sensitiveKind(file, { real: false }) || sensitiveKind(file, { real: true })) throw new UsageError('spec path is sensitive');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^## Specs\s*$/.test(l));
  if (start < 0) throw new UsageError(`${file} has no "## Specs" heading`);
  const next = lines.findIndex((l, i) => i > start && /^## /.test(l));
  const bodyEnd = next < 0 ? lines.length : next;
  const body = lines.slice(start + 1, bodyEnd);
  const rulings = rulingRanges(lines, start);
  refuseOpenBlocks(file, lines, start, rulings);
  // A level 2 heading would end the packet's own Specs section, so it is written one level down.
  const quote = ([from, to]) => lines.slice(from, to).join('\n').trimEnd().replace(/^##(?!#)/, '###');
  if (!sections) {
    // A ruling that starts in the body is already quoted; one that a fenced `## ` line cut short is completed.
    const inBody = ([from]) => from > start && from < bodyEnd;
    const stop = Math.max(bodyEnd, ...rulings.filter(inBody).map(([, to]) => to));
    const whole = lines.slice(start + 1, stop).join('\n').trim();
    return [whole, ...rulings.filter((r) => !inBody(r)).map(quote)].filter(Boolean).join('\n\n');
  }
  const picked = sections.split(',').map((x) => x.trim()).map((id) => {
    const at = body.findIndex((l) => l.startsWith(`- ${id} `));
    if (at < 0) throw new UsageError(`unknown section ${id} in ${file}`);
    let end = at + 1;
    while (end < body.length && !/^- S\d/.test(body[end]) && !/^#{1,6}\s/.test(body[end])) end++;
    return body.slice(at, end).join('\n').trimEnd();
  }).join('\n');
  return [picked, ...rulings.map(quote)].join('\n\n');
}

// The plan's production declaration: the `Production code: yes|no` line (key and value in any case, at most 3 leading
// spaces, nothing after the value; only in the header, before the first `##` heading, outside code fences and HTML
// comments; no line, or two lines that disagree, give 'unknown') and the body of its `## Failure and logs` section
// (null when missing or empty). `openLine` is set when that section ends inside a block the file never closes.
export function readProduction(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const plain = plainLines(lines);
  const heading = (i) => plain[i] && /^##(\s|$)/.test(lines[i]);
  const first = lines.findIndex((l, i) => heading(i));
  const declared = new Set(lines.slice(0, first < 0 ? lines.length : first)
    .map((l, i) => plain[i] && /^ {0,3}Production code:[ \t]*(yes|no)[ \t]*$/i.exec(l)?.[1].toLowerCase()).filter(Boolean));
  const start = lines.findIndex((l, i) => plain[i] && /^## Failure and logs\s*$/.test(l));
  let failureLogs = null;
  let openLine = null;
  if (start >= 0) {
    const next = lines.findIndex((l, i) => i > start && heading(i));
    if (next < 0 && plain.unclosedAt >= 0) openLine = openerLine(lines, start, /^##(\s|$)/);
    failureLogs = lines.slice(start + 1, next < 0 ? lines.length : next).join('\n').trim() || null;
  }
  return { production: declared.size === 1 ? [...declared][0] : 'unknown', failureLogs, openLine };
}

// The last packet section. The options replace what the file says; a no plan carries no table.
function productionSection(o, plan) {
  const production = o.production ?? plan.production;
  if (production === 'no' && o.failureLogs !== undefined) throw new UsageError('--failure-logs cannot go with a plan that is not production code (Production code: no)');
  // Only a section the packet would carry is refused: a no plan carries none, and --failure-logs replaces it.
  if (production !== 'no' && o.failureLogs === undefined && plan.openLine) throw stillOpen(o.spec, 'the section "## Failure and logs" ends with', plan.openLine);
  const logs = production === 'no' ? null : ((o.failureLogs ?? plan.failureLogs ?? '').trim() || null);
  const table = logs ? [`Failure and logs:\n${fence(logs)}`] : production === 'yes' ? ['Failure and logs: missing'] : [];
  return ['## Production and logs', `Production code: ${production}`, ...table];
}

const patchStats = (patch) => {
  let added = 0;
  let removed = 0;
  for (const l of patch.slice(patch.indexOf('\n@@')).split('\n').slice(1)) {
    if (l.startsWith('+')) added++;
    else if (l.startsWith('-')) removed++;
  }
  return { added, removed };
};

function untrackedEntry(root, p) {
  const abs = path.join(root, p);
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return { path: p, note: `symlink: ${p}` };
    if (!st.isFile()) return { path: p, note: `skipped (not a regular file): ${p}` };
    const buf = fs.readFileSync(abs);
    if (buf.subarray(0, 8000).includes(0)) return { path: p, note: `binary: ${p}` };
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    if (!lines.length) return { path: p, added: 0, removed: 0, patch: `empty: ${p}` };
    const head = `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${lines.length} @@`;
    const marker = buf.at(-1) === 0x0a ? '' : '\n\\ No newline at end of file';
    return { path: p, added: lines.length, removed: 0, patch: `${head}\n${lines.map((l) => `+${l}`).join('\n')}${marker}` };
  } catch {
    return { path: p, note: `skipped (unreadable): ${p}` };
  }
}

// Name-status output with -z: a rename or copy has two paths after its status, everything else one.
function parseNameStatus(out) {
  const t = out.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < t.length;) {
    const status = t[i++];
    entries.push(/^[RC]/.test(status) ? [t[i++], t[i++]] : [t[i++]]);
  }
  return entries;
}

// A patch with no hunk is named by what git says it is, never guessed as binary.
function describePatch(label, p, patch) {
  if (patch.includes('\n@@')) return { path: label, ...patchStats(patch), patch };
  if (/^Binary files .* differ$/m.test(patch)) return { path: label, note: `binary: ${p}` };
  const zero = (text) => ({ path: label, added: 0, removed: 0, patch: text });
  if (/^rename from /m.test(patch)) return zero(patch);
  const mode = /^old mode (\d+)\nnew mode (\d+)$/m.exec(patch);
  if (mode) return zero(`mode: ${p} ${mode[1]} -> ${mode[2]}`);
  if (/^(new|deleted) file mode /m.test(patch)) return zero(`empty: ${p}`);
  return zero(patch);
}

function collectFiles(root, base, context, outAbs) {
  const tracked = parseNameStatus(git(root, ['diff', base, '--name-status', '-z', '-M', '-C']));
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
    .filter((p) => path.resolve(root, p) !== outAbs);
  // Checked on the repo-relative path: a repo that lives under a folder called "secrets" must not hide everything.
  const sensitive = (p) => sensitiveKind(p, { cwd: '/', real: false });
  const files = [];
  for (const paths of tracked) {
    const label = paths.join(' -> ');
    if (paths.some(sensitive)) { files.push({ path: label, note: `skipped (sensitive): ${label}` }); continue; }
    const patch = git(root, ['diff', base, `-U${context}`, '--no-color', '--no-ext-diff', '--no-textconv', '-M', '-C', '--', ...paths]).replace(/\n$/, '');
    if (patch) files.push(describePatch(label, paths.at(-1), patch));
  }
  for (const rel of untracked) files.push(sensitive(rel) ? { path: rel, note: `skipped (sensitive): ${rel}` } : untrackedEntry(root, rel));
  return files;
}

// The first bash on PATH that is not in a System32 folder (there it is the WSL launcher, not a shell).
export function findBash(pathEnv = process.env.PATH ?? '', platform = process.platform) {
  const name = platform === 'win32' ? 'bash.exe' : 'bash';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir || /(^|\/)system32(\/|$)/i.test(dir.replace(/\\/g, '/'))) continue;
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// Runs a command under bash (-c) with stdout and stderr merged in arrival order. A missing shell or a timeout is
// reported, never thrown. Each stream has its own decoder so a multi-byte character split across chunks stays whole.
export function runCommand(command, cwd, timeoutMs = RUN_TIMEOUT_MS, shell = findBash()) {
  if (!shell) return Promise.resolve({ exit: 'n/a', output: 'shell not found: bash', seconds: '0.0' });
  return new Promise((resolve) => {
    const start = Date.now();
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    let output = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      output += decoders.map((d) => d.end()).join('');
      resolve({ output, seconds: ((Date.now() - start) / 1000).toFixed(1), ...r });
    };
    const child = spawn(shell, ['-c', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill();
      finish({ exit: `timeout after ${timeoutMs / 1000} s` });
    }, timeoutMs);
    [child.stdout, child.stderr].forEach((stream, i) => stream.on('data', (d) => { output += decoders[i].write(d); }));
    child.on('error', (e) => { output += `${e.message}\n`; finish({ exit: 'spawn error' }); });
    child.on('close', (code, signal) => finish({ exit: code ?? `signal ${signal}` }));
  });
}

const cap = (text) => {
  if (text.length <= OUTPUT_CAP) return text;
  const half = OUTPUT_CAP / 2;
  return `${text.slice(0, half)}\n... cut ${text.length - OUTPUT_CAP} chars\n${text.slice(-half)}`;
};

// A fence one backtick longer than any run inside the text, so quoted markdown cannot close it early.
const fence = (text, lang = '') => {
  const f = '`'.repeat(text.match(/`+/g)?.reduce((n, m) => Math.max(n, m.length + 1), 3) ?? 3);
  return `${f}${lang}\n${text}\n${f}`;
};

// Runs one fs call on a policy path: null when the path is missing (ENOENT, ENOTDIR), an I/O error for anything else,
// so an access error can never pass for "no policy".
const policyFs = (label, fn) => {
  try { return fn(); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new Error(`policy file unreadable: ${label} (${e.code})`);
  }
};
const isRegular = (file, label) => policyFs(label, () => fs.statSync(file).isFile()) === true;

// The default file after following links. Inside the repo it is judged on its repo-relative path (a repo that lives
// under a folder called "secrets" must not refuse every packet); outside the repo, on its absolute target.
function defaultPolicyIsSensitive(file, root) {
  const real = policyFs(DEFAULT_POLICY, () => fs.realpathSync.native(file));
  if (real === null) return false; // missing: no source
  const top = fs.realpathSync.native(root);
  const rel = path.relative(top, real);
  const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  return Boolean(inside ? sensitiveKind(rel.replace(/\\/g, '/'), { cwd: '/', real: false }) : sensitiveKind(real, { real: false }));
}

// The policy sources: each --policy file, else the repo's default file when it is a regular file. A path is vetted by
// the sensitive filter before it is stat'ed or read, so a refused file is never opened.
function readPolicy(o, root) {
  const given = o.policy ?? [];
  if (!given.length) {
    const file = path.join(root, DEFAULT_POLICY);
    if (defaultPolicyIsSensitive(file, root)) throw new UsageError(`policy path is sensitive: ${DEFAULT_POLICY}`);
    return isRegular(file, DEFAULT_POLICY) ? [{ label: DEFAULT_POLICY, text: fs.readFileSync(file, 'utf8') }] : [];
  }
  return given.map((file) => {
    // The same verdicts as --spec, but a link-resolution error is reported, not swallowed by sensitiveKind's real mode.
    const sensitive = () => new UsageError(`policy path is sensitive: ${file}`);
    if (sensitiveKind(file, { real: false })) throw sensitive();
    const real = policyFs(file, () => fs.realpathSync.native(file));
    if (real === null) throw new UsageError(`policy file not found: ${file}`);
    if (sensitiveKind(real, { real: false })) throw sensitive();
    if (!isRegular(file, file)) throw new UsageError(`policy file not found: ${file}`);
    return { label: file, text: fs.readFileSync(file, 'utf8') };
  });
}

export async function buildPacket(o) {
  const specs = readSpecs(o.spec, o.sections);
  const production = productionSection(o, readProduction(o.spec));
  const root = git(o.repo, ['rev-parse', '--show-toplevel']).trim();
  const policy = readPolicy(o, root);
  const baseHash = git(root, ['rev-parse', '--short', '--verify', `${o.base}^{commit}`]).trim();
  const head = git(root, ['rev-parse', '--short', 'HEAD']).trim();
  const files = collectFiles(root, o.base, o.context, path.resolve(o.out));
  const results = [];
  for (const command of o.run) results.push({ command, ...(await runCommand(command, o.repo, undefined, o.shell)) });

  const validators = results.length
    ? results.map((r) => `### ${r.command}\nexit ${r.exit}, ${r.seconds} s\n${fence(cap(r.output.replace(/\r\n/g, '\n').replace(/\n$/, '')))}`).join('\n\n')
    : 'No command was run.';
  const policyText = policy.length
    ? policy.map((s) => `### ${s.label}\n${fence(s.text.replace(/\r\n/g, '\n').replace(/\n$/, ''))}`).join('\n\n')
    : NO_POLICY;
  const table = files.map((f) => `| ${f.path} | ${f.note ? 'n/a' : `+${f.added}`} | ${f.note ? 'n/a' : `-${f.removed}`} |`);
  const diff = files.map((f) => f.patch ?? f.note).join('\n');
  const text = [
    '# Audit packet',
    `- Repo: ${path.resolve(o.repo)}`,
    `- Base: ${o.base} (${baseHash})`,
    `- HEAD: ${head}`,
    `- Generated (UTC): ${new Date().toISOString()}`,
    `- Files: ${files.length}`,
    '',
    '## Specs',
    specs,
    '',
    '## Project policy',
    policyText,
    '',
    '## Validators',
    validators,
    '',
    '## Changed files',
    ...(files.length ? ['| Path | Added | Removed |', '| --- | --- | --- |', ...table] : ['No changes.']),
    '',
    '## Diff',
    files.length ? fence(diff, 'diff') : 'No changes.',
    '',
    ...production,
    '',
  ].join('\n');
  return text.replace(/(?<!\r)\n/g, '\r\n');
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
    const packet = await buildPacket(o);
    fs.writeFileSync(o.out, packet);
    const bytes = Buffer.byteLength(packet);
    if (bytes > o.maxBytes) console.error(`audit-packet: ${bytes} bytes, over the ${o.maxBytes} cap: narrow --sections or split the task`);
  } catch (e) {
    if (e instanceof UsageError) { console.error(`${e.message}\n${USAGE}`); process.exitCode = 2; return; }
    console.error(e.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
