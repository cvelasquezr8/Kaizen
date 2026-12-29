// Rules of a launch, run by quota-guard. A launch of some kinds of agent should carry the proof of the step before it: the
// recorded estimate of its task, the verdict of a decision challenge, an audit packet. Each rule records the launch that
// lacks it, and stops it only once guards.json sets that rule to enforce. They read the call and plain files, and load
// the readers of those files only for a launch that has a task tag. See README.md in this folder.
import fs from 'node:fs';
import path from 'node:path';

const AUDITORS = ['validator', 'critic', 'review-validator', 'finding-verifier'];
const JUDGED = ['worker', ...AUDITORS]; // the agents at least one rule looks at
const PLANNING = /\b(plan|challenge)\b/i; // the judge of a plan and a challenger read no packet
const IRREVERSIBLE = /\b(irreversible|migration|enforce switch|publishing)\b/i;
const VERDICT = /\b(PROCEED|HOLD|REDESIGN)\b/;
const PACKET_HEAD = '# Audit packet';
const HEAD_BYTES = 200;
const MAX_PATH_TEXT = 500; // how far past its start a path in a brief is looked for
// Where an absolute path may start: a drive, a share (never a pipe or a device) or, outside Windows, the root.
const PATH_START = new RegExp([
  String.raw`(?<![A-Za-z0-9])[A-Za-z]:[\\/]`,
  String.raw`(?<![\w:./\\-])[\\/]{2}(?![.?][\\/])(?=[\w.$-]+[\\/])`,
  ...(process.platform === 'win32' ? [] : [String.raw`(?<![\w:./\\-])/(?![\\/])`]),
].join('|'), 'g');

const slashed = (text) => text.replaceAll('\\', '/');
const sameCase = (text) => (process.platform === 'win32' ? text.toLowerCase() : text);

// Every position of a path under dir in the text (both with forward slashes), and what follows `dir/` there.
function* under(text, dir) {
  const hay = sameCase(text);
  const needle = sameCase(`${dir}/`);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    if (!/[\w./-]/.test(text[at - 1] ?? '')) yield text.slice(at + needle.length);
  }
}

// The item folders of a root, as paths from it. The longest comes first, so a name that begins another never takes its path.
function itemFolders(root) {
  return ['', 'items-resolved/'].flatMap((sub) => {
    let entries;
    try { entries = fs.readdirSync(`${root}/${sub}`, { withFileTypes: true }); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    return entries.filter((e) => e.isDirectory() && /^\d{3} - /.test(e.name)).map((e) => `${sub}${e.name}`);
  }).sort((a, b) => b.length - a.length);
}

// The item folder of the first path of the brief that lies under KAIZEN_ITEMS_ROOT or its items-resolved folder, else null.
// A folder name may hold spaces, so where it ends is known from the folders that are there, not from the text.
function itemOf(brief) {
  const root = slashed(process.env.KAIZEN_ITEMS_ROOT ?? '').replace(/\/+$/, '');
  if (!root) return null;
  let folders;
  for (const rest of under(slashed(brief), root)) {
    folders ??= itemFolders(root);
    const found = folders.find((f) => sameCase(rest).startsWith(sameCase(f)) && !/^[\w-]/.test(rest.slice(f.length)));
    if (found) return `${root}/${found}`;
  }
  return null;
}

// Whether a file is there. It is looked at before it is opened, and only a regular file is opened: opening a pipe would
// hang the launch.
function fileThere(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (e) {
    if (['ENOENT', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG'].includes(e.code)) return false;
    throw e;
  }
  if (!stat.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTFILE' });
  return true;
}

const unreadable = (what) => ({ verdict: 'info', reason: `${what} of this task could not be read, so this launch is not judged.` });

async function taskRow({ type, tag, brief }) {
  const item = itemOf(brief);
  if (!item) return { verdict: 'info', reason: 'The brief names no item of KAIZEN_ITEMS_ROOT: the rules that read an item do not judge this launch.' };
  if (type !== 'worker') return null;
  fileThere(path.join(item, 'metrics', 'ledger.jsonl'));
  const { readLedger } = await import('../../tools/metrics/ledger.mjs');
  const { rows, errors } = readLedger(item, { strict: true });
  const estimated = (r) => r.kind === 'task' && r.estimate?.wallMs > 0 && (r.task === tag || r.task.startsWith(`${tag}-`));
  if (rows.some(estimated)) return null;
  // a line that did not read back may be the row
  if (errors.some((e) => !e.kind || e.kind === 'task')) return unreadable('The ledger');
  return {
    verdict: 'deny',
    reason: `The item ledger has no task row with minutes for ${tag}: the estimate of this task is not recorded.`,
    recover: `record it with node <KAIZEN_ROOT>/tools/metrics/ledger.mjs <item folder> task task=${tag} type=<type> minutes=<n>, then launch again.`,
  };
}

// The .md files of the item that the brief names. A name may hold spaces: a path runs to its first `.md`.
function namedDocs(brief, item) {
  const docs = [...under(slashed(brief), item)].map((rest) => /^[^\r\n`"<>|*?:]*?\.md(?![\w-])/i.exec(rest)?.[0]);
  return [...new Set(docs.filter(Boolean).map((doc) => `${item}/${doc}`))];
}

// The verdict of a record: the one of its last line that says verdict and names one.
function lastVerdict(text) {
  const line = text.split(/\r?\n/).findLast((l) => /\bverdict\b/i.test(l) && VERDICT.test(l));
  return line && VERDICT.exec(line)[1];
}

async function challenge({ tag, description, brief }) {
  const item = itemOf(brief);
  if (!item) return null; // said by the rule of the task row
  const { findColumns, plain } = await import('../lib/board-rows.mjs');
  let failed = false;
  const read = (file) => {
    try { return fileThere(file) ? fs.readFileSync(file, 'utf8') : null; } catch { failed = true; return null; }
  };
  // the task rows of a board or a plan: the id is the first word of the Task cell
  const rowsOf = (file) => {
    const columns = findColumns(read(file) ?? '');
    return (columns?.rows ?? []).map((cells) => ({ id: plain(cells[columns.task] ?? '').split(/\s+/)[0], cells }));
  };
  const boardFile = `${item}/STATUS.md`;
  const plans = namedDocs(brief, item).filter((doc) => sameCase(doc) !== sameCase(boardFile)).flatMap(rowsOf);
  const words = description.replace(/^\[[^\]]*\]/, '').split(/\s+/).map((w) => w.replace(/^\W+|\W+$/g, '')).filter(Boolean);
  const find = (rows, ids) => ids.map((id) => rows.find((r) => r.id === id)).find(Boolean);
  const tags = [tag, tag.split('-').pop()];
  // the board is the large file: it is opened only when no named plan has the row
  const row = find(plans, [...words, ...tags]) ?? find(rowsOf(boardFile), tags);
  if (!row) return failed ? unreadable('The board or a plan') : null;

  const said = (pattern) => row.cells.map((c) => pattern.exec(c)).find(Boolean);
  const risk = said(/risk high:([^;]*)/i)?.[1];
  if (!risk || !IRREVERSIBLE.test(risk) || said(/\bchallenge:\s*none\s*,\s*[^\s;,`]/i)) return null;
  const named = said(/\bchallenge:\s*(?:`([^`]+\.md)`|([^\s;,()`]+\.md))/i);
  const record = path.resolve(item, named ? named[1] ?? named[2] : `audits/${tag}-decision-challenge.md`);
  const inside = path.relative(item, record);
  let there = false;
  try { there = !inside.startsWith('..') && !path.isAbsolute(inside) && fileThere(record); } catch { return unreadable('The challenge record'); }
  const text = there ? read(record) : '';
  if (text === null) return unreadable('The challenge record');
  if (lastVerdict(text) === 'PROCEED') return null;
  return {
    verdict: 'deny',
    reason: `The task ${tag} names a risk that asks for a decision challenge, and ${there ? 'its record does not end in PROCEED' : 'its record is missing'}.`,
    recover: `run the decision challenge, save its record as audits/${tag}-decision-challenge.md in the item (or name it in the Detail as challenge: <file>), then launch again.`,
  };
}

const trimmed = (text) => text.replace(/[\s.,;:)\]']+$/, '');

// Every part of the brief that may be an absolute path of a file: from each start of a path to each extension on its line,
// so a folder name may hold spaces. For a file with no extension: to the first space, and to the closing tick or quote or
// the end of the line.
function* absolutePaths(brief) {
  for (const line of brief.split(/\r?\n/)) {
    for (const { index } of line.matchAll(PATH_START)) {
      const rest = line.slice(index, index + MAX_PATH_TEXT).split(/[`"<>|*?]/)[0];
      for (const end of rest.matchAll(/\.[A-Za-z0-9]{1,8}(?![\w-])/g)) yield rest.slice(0, end.index + end[0].length);
      yield trimmed(rest.split(/\s/)[0]);
      yield trimmed(rest);
    }
  }
}

function isPacket(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { return false; } // the text was no path, or nothing is there
  if (!stat.isFile()) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const length = fs.readSync(fd, head, 0, HEAD_BYTES, 0);
    return head.toString('utf8', 0, length).replace(/^\uFEFF/, '').startsWith(PACKET_HEAD);
  } finally {
    fs.closeSync(fd);
  }
}

function packet({ type, tag, description, brief }) {
  if (!AUDITORS.includes(type) || PLANNING.test(description)) return null;
  let failure;
  for (const file of absolutePaths(brief)) {
    try { if (isPacket(file)) return null; } catch (e) { failure = e; }
  }
  if (failure) throw failure; // the file that could not be opened may be the packet
  return {
    verdict: 'deny',
    reason: `The brief of this ${type} of ${tag} names no audit packet.`,
    recover: 'build one with node <KAIZEN_ROOT>/tools/audit-packet/audit-packet.mjs, name its absolute path in the brief, then launch again.',
  };
}

// A rule over the launches of some types of agent with a task tag. A finding that would stop one is recorded once per
// session and tag, and no error of a rule leaves it.
function launchRule(name, types, judge) {
  return {
    name,
    recordsFirst: true,
    check: async ({ input }) => {
      const { subagent_type: type, description, prompt } = input.tool_input ?? {};
      if (!types.includes(type) || !String(description ?? '').startsWith('[')) return null;
      try {
        const { parseTag } = await import('../../tools/metrics/session.mjs');
        const tag = parseTag(description).task;
        if (tag === 'untagged') return null;
        const found = await judge({ type, tag, description: String(description), brief: String(prompt ?? '') });
        return found?.verdict === 'deny' ? { ...found, once: tag } : found;
      } catch (e) {
        return { verdict: 'info', reason: `The rule ${name} could not check this launch (${e.code ?? e.name}).` };
      }
    },
  };
}

export const launchRules = [
  launchRule('task-row', JUDGED, taskRow),
  launchRule('challenge', ['worker'], challenge),
  launchRule('packet', AUDITORS, packet),
];
