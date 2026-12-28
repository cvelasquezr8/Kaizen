// What the deeper look hands its auditor. The auditor works in a read-only sandbox that may not be able to open the item
// (a WSL share, for one), and evidence it cannot open reads like evidence that is missing. So it is given a copy of the
// item's evidence and of the board's history, and told what was left out. See README.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isInside, sensitiveKind } from '../../hooks/lib/path-policy.mjs';
import { Unreadable } from './sample.mjs';

export const MAX_BYTES = 5 * 1024 * 1024;
export const HISTORY_FILE = 'STATUS-history.txt';
const ITEM_FILES = ['STATUS.md', 'TODO.md', 'AUDIT.md', 'LESSONS.md', 'FOLLOWUPS.md', 'METRICS-REPORT.md', 'metrics/ledger.jsonl', 'archived-sessions/INDEX.md'];
const PLAN_OR_REPORT = /(?:plan|report)[^/]*$/i;
// sensitiveKind on a path taken as written (nothing on disk is asked) and on one that is already resolved.
const AS_WRITTEN = { cwd: '/', real: false };
const RESOLVED = { real: false };

const wholeWord = (word) => new RegExp(`(?<![A-Za-z0-9_])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`);
const slashed = (p) => p.split(path.sep).join('/');
const isText = (bytes) => !bytes.includes(0);

// Dependencies, git's own folder and the archived sessions, but for their index, are never evidence, whatever names them.
function barred(rel) {
  const parts = rel.toLowerCase().split('/');
  return parts.includes('node_modules') || parts.includes('.git') || (parts[0] === 'archived-sessions' && parts.length > 1 && parts.join('/') !== 'archived-sessions/index.md');
}

// The item-relative paths a board row writes: words with a slash or an extension that stay inside the item.
function rowPaths(itemDir, row) {
  const found = new Set();
  for (const word of row.match(/[^\s`"'|()[\]{}<>*?,;]+/g) ?? []) {
    const written = word.replace(/(\.[A-Za-z0-9]+)[:#].*$/, '$1').replace(/[.:!]+$/, '');
    if (!/[\\/]|\.[A-Za-z0-9]+$/.test(written) || /^(?:[\\/]|[A-Za-z]:)/.test(written)) continue;
    const rel = path.relative(itemDir, path.resolve(itemDir, written.replace(/\\/g, '/')));
    if (rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..') found.add(slashed(rel));
  }
  return [...found];
}

// Lists what the copy of one task's evidence holds, by item-relative paths, without copying anything:
// files to copy, named (the plan and report files and the board row's paths), left out with the reason, and broken (what
// is there and cannot be looked at, which stops the run).
export function planEvidence(itemDir, task, row) {
  const root = fs.realpathSync.native(itemDir);
  const files = new Set();
  const named = new Set();
  const left = new Map();
  const broken = new Map();

  // What is at an item-relative path: null when nothing there is evidence, else whether it is a folder and where it
  // really lies. tell says whether leaving it out is worth a line in the brief.
  const look = (rel, tell = () => true) => {
    if (barred(rel)) return null;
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
        if (!link) throw e;
        left.set(rel, 'link that cannot be resolved');
        return null;
      }
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') broken.set(rel, e.code ?? e.message);
      return null;
    }
    const dir = stat.isDirectory();
    const out = (why) => { if (tell(rel, dir)) left.set(dir ? `${rel}/` : rel, why); return null; };
    const kind = sensitiveKind(rel, AS_WRITTEN) ?? sensitiveKind(real, RESOLVED);
    if (kind) return out(`sensitive path (${kind})`);
    if (!isInside(real, root, RESOLVED)) return out('link that leaves the item');
    if (barred(slashed(path.relative(root, real)))) return null;
    if (!dir && stat.size > MAX_BYTES) return out('over 5 MB');
    return { dir, real };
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
  const wanted = (entry, search) => !entry.isFile() || !search.name || search.name.test(entry.name);
  const walk = (rel, keep, search = {}, above = new Set([root])) => {
    const at = look(rel, search.tell);
    if (!at) return;
    if (!at.dir) keep(rel);
    else if (!above.has(at.real)) for (const e of list(rel)) if (wanted(e, search)) walk(`${rel}/${e.name}`, keep, search, new Set(above).add(at.real));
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
  if (look('audits')) for (const { name } of list('audits')) if (name.startsWith(`${task}-`)) walk(`audits/${name}`, addText);

  walk(task.toLowerCase(), add);

  const word = wholeWord(task);
  const addIfItNamesTheTask = (rel) => {
    if (!PLAN_OR_REPORT.test(rel)) return;
    let bytes;
    try { bytes = fs.readFileSync(path.join(itemDir, rel)); } catch (e) { broken.set(rel, e.code ?? e.message); return; }
    if (isText(bytes) && word.test(bytes.toString('utf8'))) addNamed(rel);
  };
  // The whole item is searched by name, so only what could have matched is listed as left out. The audit reports have
  // their own rule above.
  const search = { name: PLAN_OR_REPORT, tell: (rel, dir) => dir || PLAN_OR_REPORT.test(rel) };
  for (const e of list('')) if (e.name.toLowerCase() !== 'audits' && wanted(e, search)) walk(e.name, addIfItNamesTheTask, search);

  for (const rel of rowPaths(itemDir, row)) walk(rel, addNamed);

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
  fs.mkdirSync(dest, { recursive: true });
  for (const rel of plan.files) {
    try {
      const to = path.join(dest, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      // Read and written, not copied: the source's attributes must not make the copy hard to remove.
      fs.writeFileSync(to, fs.readFileSync(path.join(itemDir, rel)));
    } catch (e) { throw stop(rel, e.code ?? e.message); }
  }
}

// The commits that changed a line of STATUS.md naming the task, each with its hash, date, subject and those added and
// removed lines; nothing else of the repository's history. Null when there is none to show: no git, no repository, a
// failure or a time-out.
export function taskHistory(itemDir, task, { run = spawnSync } = {}) {
  const log = ['log', '-p', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-show-signature', '--date=short', '--format=commit %H %ad %s', '--', 'STATUS.md'];
  const options = { encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 * 1024, windowsHide: true };
  // A WSL share is read by the git of its distro, with an argument array so that no shell expands a path. -C rather than
  // a working folder: Windows looks for a program in the working folder first, and the item's files are only data.
  const wsl = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]+([^\\/]+)(.*)$/i.exec(itemDir);
  const r = wsl
    ? run('wsl', ['-d', wsl[1], '--exec', 'git', '-C', wsl[2].replace(/\\/g, '/') || '/', ...log], options)
    : run('git', ['-C', itemDir, ...log], options);
  if (r.error || r.status !== 0) return null;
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
  return kept.length ? `${kept.join('\n')}\n` : null;
}
