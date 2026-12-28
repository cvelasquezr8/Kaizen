// What the deeper look hands its auditor. The auditor works in a read-only sandbox that may not be able to open the item
// (a WSL share, for one), and evidence it cannot open reads like evidence that is missing. So it is given a copy of the
// item's evidence and of the board's history, and told what was left out. See README.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sensitiveKind } from '../../hooks/lib/path-policy.mjs';
import { Unreadable } from './sample.mjs';

export const MAX_BYTES = 5 * 1024 * 1024;
export const HISTORY_FILE = 'STATUS-history.txt';
const ITEM_FILES = ['STATUS.md', 'TODO.md', 'AUDIT.md', 'LESSONS.md', 'FOLLOWUPS.md', 'METRICS-REPORT.md', 'metrics/ledger.jsonl', 'archived-sessions/INDEX.md'];
const PLAN_OR_REPORT = /(?:plan|report)[^/]*$/i;
// sensitiveKind on a path taken as written (nothing on disk is asked) and on one that is already resolved.
const AS_WRITTEN = { cwd: '/', real: false };
const RESOLVED = { real: false };
const UNRESOLVED = 'link that cannot be resolved';
const NEVER = 'never copied: node_modules, .git or an archived session';
const EARLIER_AUDIT = /^audits\/surprise\//i;

// The task id and not a longer one: T12 is neither T12-2 nor T12.5, and still ends a sentence.
const wholeWord = (word) => new RegExp(`(?<![A-Za-z0-9_])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_]|[.-]\\d)`);
// Both paths are resolved, so they are compared as written: a case-sensitive volume holds folders that differ only in case.
const within = (root, real) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const slashed = (p) => p.split(path.sep).join('/');
const isText = (bytes) => !bytes.includes(0);

// Dependencies, git's own folder and the archived sessions, but for their index, are never evidence, whatever names them.
function barred(rel) {
  const parts = rel.toLowerCase().split('/');
  return parts.includes('node_modules') || parts.includes('.git') || (parts[0] === 'archived-sessions' && parts.length > 1 && parts.join('/') !== 'archived-sessions/index.md');
}

// The item-relative paths a board row or a Log line writes, those that stay inside the item: every backticked span that
// exists, spaces and all, and in the rest of the line the words with a slash or an extension.
function writtenPaths(itemDir, line) {
  const found = new Set();
  const trimmed = (piece) => piece.replace(/(\.[A-Za-z0-9]+)[:#].*$/, '$1').replace(/[.:!]+$/, '');
  const inside = (written) => {
    if (/^(?:[\\/]|[A-Za-z]:)/.test(written)) return null;
    const rel = path.relative(itemDir, path.resolve(itemDir, written.replace(/\\/g, '/')));
    return rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..' ? slashed(rel) : null;
  };
  const rest = line.replace(/`([^`]+)`/g, (span, text) => {
    const rel = inside(trimmed(text.trim()));
    if (!rel || !fs.existsSync(path.join(itemDir, rel))) return span;
    found.add(rel);
    return ' ';
  });
  for (const word of rest.match(/[^\s`"'|()[\]{}<>*?,;]+/g) ?? []) {
    const written = trimmed(word);
    const rel = /[\\/]|\.[A-Za-z0-9]+$/.test(written) && inside(written);
    if (rel) found.add(rel);
  }
  return [...found];
}

// What is at an item-relative path, asked of the disk now: null when nothing is there, { dir, real } for what can be
// copied, { dir, why } for what never is. Throws when it cannot be looked at.
function lookAt(itemDir, root, rel) {
  const abs = path.join(itemDir, rel);
  let stat;
  let real;
  try {
    stat = fs.lstatSync(abs);
    const link = stat.isSymbolicLink();
    try {
      real = fs.realpathSync.native(abs);
      if (link) stat = fs.statSync(abs);
    } catch (e) {
      // A target that is gone or loops. Any other failure leaves unknown what the link leads to.
      if (!link || !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code)) throw e;
      return { why: UNRESOLVED };
    }
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    // Windows answers this for a symlink of a WSL share, which it cannot even describe.
    if (e.code === 'EISDIR') return { why: UNRESOLVED };
    throw e;
  }
  const dir = stat.isDirectory();
  const kind = sensitiveKind(rel, AS_WRITTEN) ?? sensitiveKind(real, RESOLVED);
  if (kind) return { dir, why: `sensitive path (${kind})` };
  if (!within(root, real)) return { dir, why: 'link that leaves the item' };
  if (barred(slashed(path.relative(root, real)))) return { dir, why: NEVER };
  if (!dir && stat.size > MAX_BYTES) return { dir, why: 'over 5 MB' };
  return { dir, real };
}

// Lists what the copy of one task's evidence holds, by item-relative paths, without copying anything:
// files to copy, named (the plan and report files and the paths the board row and the Log write), left out with the
// reason, and broken (what is there and cannot be looked at, which stops the run).
export function planEvidence(itemDir, task, row) {
  const root = fs.realpathSync.native(itemDir);
  const files = new Set();
  const named = new Set();
  const left = new Map();
  const broken = new Map();

  // lookAt for the listing: what is left out is noted, and null is returned for whatever is not evidence. tell says whether
  // leaving it out is worth a line in the brief; a link nobody can follow always is. What is never copied is a line only
  // under a path that was asked for by name.
  const look = (rel, { tell = () => true, asked = false } = {}) => {
    if (barred(rel)) return null;
    let at;
    try { at = lookAt(itemDir, root, rel); } catch (e) { broken.set(rel, e.code ?? e.message); return null; }
    if (!at?.why) return at;
    if (at.why === UNRESOLVED) left.set(rel, at.why);
    else if ((at.why !== NEVER || asked) && tell(rel, at.dir)) left.set(at.dir ? `${rel}/` : rel, at.why);
    return null;
  };

  const list = (rel) => {
    try { return fs.readdirSync(path.join(itemDir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch (e) {
      if (e.code !== 'ENOENT') broken.set(rel, e.code ?? e.message);
      return [];
    }
  };

  // Every file at or under a path. Links are followed while they stay in the item; above holds the real folders of the
  // current branch, so a link that loops ends. A plain file the search does not want is not even looked at: on a network
  // share each look is slow.
  const wanted = (rel, entry, search) => !entry.isFile() || !search.name || search.name(rel);
  const walk = (rel, keep, search = {}, above = new Set([root])) => {
    const at = look(rel, search);
    if (!at) return;
    if (!at.dir) keep(rel);
    else if (!above.has(at.real)) for (const e of list(rel)) if (wanted(`${rel}/${e.name}`, e, search)) walk(`${rel}/${e.name}`, keep, search, new Set(above).add(at.real));
  };
  const add = (rel) => files.add(rel);
  const addNamed = (rel) => { files.add(rel); named.add(rel); };

  // A file that is read by name is taken as a file: a folder in its place cannot be copied and stops the run.
  for (const rel of ITEM_FILES) if (look(rel)) add(rel);
  if (look('handoffs')) for (const { name } of list('handoffs')) if (/\.md$/i.test(name) && look(`handoffs/${name}`)) add(`handoffs/${name}`);

  const addText = (rel) => {
    let bytes;
    // One that cannot be read is kept, so the copy fails on it and names it.
    try { bytes = fs.readFileSync(path.join(itemDir, rel)); } catch { add(rel); return; }
    if (isText(bytes)) add(rel);
    else left.set(rel, 'not a text file');
  };
  // The task's audit reports, and every plan file beside them: the judge of a plan that several tasks share may not name
  // this one.
  const addPlan = (rel) => { addText(rel); if (files.has(rel)) named.add(rel); };
  if (look('audits')) for (const { name } of list('audits')) {
    if (name.startsWith(`${task}-`)) walk(`audits/${name}`, addText);
    else if (/plan/i.test(name)) walk(`audits/${name}`, addPlan);
  }

  walk(task.toLowerCase(), add);

  const word = wholeWord(task);
  // Where a plan or a report of a task is written: a name that says so, the feature documents, the notes at the item root
  // and what is named after the task.
  const candidate = (rel) => PLAN_OR_REPORT.test(rel) || /^(?:odd\/.*|[^/]+)\.md$/i.test(rel) || path.posix.basename(rel).startsWith(`${task}-`);
  const addIfItNamesTheTask = (rel) => {
    // A file already held (the board, the log) is not one more plan of the task.
    if (!candidate(rel) || (files.has(rel) && !PLAN_OR_REPORT.test(rel))) return;
    let bytes;
    try { bytes = fs.readFileSync(path.join(itemDir, rel)); } catch (e) { broken.set(rel, e.code ?? e.message); return; }
    // No text, so whether it names the task cannot be told.
    if (!isText(bytes)) left.set(rel, 'not a text file');
    else if (word.test(bytes.toString('utf8'))) addNamed(rel);
  };
  // The whole item is searched by name, so only what could have matched is listed as left out. The audit reports have
  // their own rule above.
  const search = { name: candidate, tell: (rel, dir) => dir || candidate(rel) };
  for (const e of list('')) if (e.name.toLowerCase() !== 'audits' && wanted(e.name, e, search)) walk(e.name, addIfItNamesTheTask, search);

  // A path asked for by name: that it is not copied is said.
  const ask = (rel) => {
    if (barred(rel) && fs.existsSync(path.join(itemDir, rel))) left.set(rel, NEVER);
    walk(rel, addNamed, { asked: true });
  };
  for (const rel of writtenPaths(itemDir, row)) ask(rel);
  // The Log lines of the task cite evidence too, such as a report that several tasks share and that bears the name of one.
  // Files only: a line may name `audits/`, and that would copy all of it. A Log that cannot be read stops the copy, which
  // holds it. A report of an earlier audit is not evidence of the task, and the auditor must not start from its verdict.
  let log = '';
  if (files.has('TODO.md')) try { log = fs.readFileSync(path.join(itemDir, 'TODO.md'), 'utf8'); } catch { /* the copy stops on it */ }
  const isFolder = (rel) => { try { return fs.statSync(path.join(itemDir, rel)).isDirectory(); } catch { return false; } };
  for (const rel of new Set(log.split(/\r?\n/).filter((l) => word.test(l)).flatMap((l) => writtenPaths(itemDir, l)))) if (!EARLIER_AUDIT.test(rel) && !isFolder(rel)) ask(rel);
  // What one rule left out and another one copies is in the copy.
  for (const rel of files) left.delete(rel);

  return {
    files: [...files].sort(),
    named: [...named].sort(),
    left: [...left].map(([rel, why]) => ({ rel, why })),
    broken: [...broken].map(([rel, why]) => ({ rel, why })),
  };
}

// Writes the planned files under dest at their item-relative paths. Evidence that is there and cannot be copied stops the
// run: an auditor would take it for missing.
export function copyEvidence(itemDir, plan, dest) {
  const stop = (rel, why) => new Unreadable(`cannot copy evidence ${path.join(itemDir, rel)}: ${why}`);
  if (plan.broken.length) throw stop(plan.broken[0].rel, plan.broken[0].why);
  const root = fs.realpathSync.native(itemDir);
  fs.mkdirSync(dest, { recursive: true });
  for (const rel of plan.files) {
    try {
      // The listing is old by now: what the path leads to and how big it is are asked again right before the read.
      const at = lookAt(itemDir, root, rel);
      if (at?.why) throw stop(rel, at.why);
      const bytes = fs.readFileSync(path.join(itemDir, rel));
      if (bytes.length > MAX_BYTES) throw stop(rel, 'over 5 MB');
      const to = path.join(dest, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      // Read and written, not copied: the source's attributes must not make the copy hard to remove.
      fs.writeFileSync(to, bytes);
    } catch (e) { throw e instanceof Unreadable ? e : stop(rel, e.code ?? e.message); }
  }
}

// The commits that changed a line of STATUS.md naming the task, each with its hash, date, subject and those added and
// removed lines; nothing else of the repository's history. Null when there is none to show: a failed call (said on
// stderr), no commit that names the task, or more than the copy takes of one file (tooBig is called).
export function taskHistory(itemDir, task, { run = spawnSync, tooBig = () => {} } = {}) {
  const log = ['log', '-p', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-show-signature', '--date=short', '--format=commit %H %ad %s', '--', 'STATUS.md'];
  const options = { encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 * 1024, windowsHide: true };
  // A WSL share is read by the git of its distro, with an argument array so that no shell expands a path. -C rather than
  // a working folder: Windows looks for a program in the working folder first, and the item's files are only data.
  const wsl = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]+([^\\/]+)(.*)$/i.exec(itemDir);
  const r = wsl
    ? run('wsl', ['-d', wsl[1], '--exec', 'git', '-C', wsl[2].replace(/\\/g, '/') || '/', ...log], options)
    : run('git', ['-C', itemDir, ...log], options);
  if (r.error || r.status !== 0) {
    // wsl.exe writes its own messages in UTF-16.
    const first = String(r.stderr ?? '').replace(/\0/g, '').split(/\r?\n/).find(Boolean);
    const why = r.error ? r.error.code ?? r.error.message : `exit ${r.status}${first ? `: ${first}` : ''}`;
    console.error(`surprise-audit: no board history: ${wsl ? 'wsl' : 'git'} failed: ${why}`);
    return null;
  }
  const word = wholeWord(task);
  const kept = [];
  let commit = null;
  let hunk = false;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith('commit ')) { commit = line; hunk = false; } else if (line.startsWith('diff --git ')) hunk = false;
    else if (line.startsWith('@@')) hunk = true;
    else if (hunk && /^[+-]/.test(line) && word.test(line)) {
      if (commit) kept.push(commit);
      commit = null;
      kept.push(line);
    }
  }
  if (!kept.length) return null;
  const history = `${kept.join('\n')}\n`;
  if (Buffer.byteLength(history) <= MAX_BYTES) return history;
  tooBig();
  return null;
}
