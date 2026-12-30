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
const BRIEF_BYTES = 65_536; // how much of a brief file is searched for the path of a packet
const MAX_PATHS = 200; // a text with more paths than this is not judged: each one costs a look at the disk
const MAX_PARTS = 5_000; // nor one with more parts that may be a path, repeats included: each one costs time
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
    if (!/[\w./-]/.test(text[at - 1] ?? '')) yield text.slice(at + needle.length, at + needle.length + MAX_PATH_TEXT);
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
  if (errors.some((e) => !e.kind || e.kind === 'task')) throw Object.assign(new Error('damaged ledger line'), { code: 'DAMAGED_LINE' });
  return {
    verdict: 'deny',
    reason: `The item ledger has no task row with minutes for ${tag}: the estimate of this task is not recorded.`,
    recover: `record it with node <KAIZEN_ROOT>/tools/metrics/ledger.mjs <item folder> task task=${tag} type=<type> minutes=<n> (and backfilled=yes when the task has a row without minutes), then launch again.`,
  };
}

// The .md files of the item that the brief names. A name may hold spaces: a path runs to its first `.md`. One that goes up
// a folder may leave the item, so it is no file of it.
function namedDocs(brief, item) {
  const docs = [...under(slashed(brief), item)].map((rest) => /^[^\r\n`"<>|*?:]*?\.md(?![\w-]|\.\w)/i.exec(rest)?.[0]);
  return [...new Set(docs.filter((doc) => doc && !doc.includes('../')).map((doc) => `${item}/${doc}`))];
}

// The task ids a text may hold: its words, with no mark before or after them.
const idsIn = (text) => text.match(/\w(?:[\w.-]*\w)?/g) ?? [];

// The verdict of a record: the one of its last line that says verdict and names one. A heading that ends in the word
// verdict takes the next line that holds text.
function lastVerdict(text) {
  const line = text.replace(/^(#.*\bverdict[^\w\r\n]*)\r?\n\s*/gim, '$1 ').split(/\r?\n/).findLast((l) => /\bverdict\b/i.test(l) && VERDICT.test(l));
  return line && VERDICT.exec(line)[1];
}

async function challenge({ tag, description, brief }) {
  const item = itemOf(brief);
  if (!item) return null; // said by the rule of the task row
  const { findColumns, plain } = await import('../lib/board-rows.mjs');
  const read = (file) => (fileThere(file) ? fs.readFileSync(file, 'utf8') : null);
  // the task rows of a board or a plan: the id is the first word of the Task cell
  const rowsOf = (file) => {
    const columns = findColumns(read(file) ?? '');
    return (columns?.rows ?? []).map((cells) => ({ id: idsIn(plain(cells[columns.task] ?? ''))[0], cells }));
  };
  const boardFile = `${item}/STATUS.md`;
  // a plan that cannot be read ends here: a row of the board or of another plan may be of another task
  const plans = namedDocs(brief, item).filter((doc) => sameCase(doc) !== sameCase(boardFile)).flatMap(rowsOf);
  const find = (rows, ids) => ids.map((id) => rows.find((r) => r.id === id)).find(Boolean);
  const tags = [tag, tag.split('-').pop()];
  // the board is the large file: it is opened only when no named plan has the row
  const row = find(plans, [...tags, ...idsIn(description.replace(/^\[[^\]]*\]/, ''))]) ?? find(rowsOf(boardFile), tags);
  if (!row) return null;

  const said = (pattern) => row.cells.map((c) => pattern.exec(c)).find(Boolean);
  const risk = said(/risk high:([^;]*)/i)?.[1];
  if (!risk || !IRREVERSIBLE.test(risk) || said(/\bchallenge:\s*none\s*,\s*[^\s;,`]/i)) return null;
  const named = said(/\bchallenge:\s*(?:`([^`]+\.md)`|([^\s;,()`]+\.md))/i);
  const record = path.resolve(item, named ? named[1] ?? named[2] : `audits/${tag}-decision-challenge.md`);
  const inside = path.relative(item, record);
  const text = inside.startsWith('..') || path.isAbsolute(inside) ? null : read(record);
  if (text !== null && lastVerdict(text) === 'PROCEED') return null;
  return {
    verdict: 'deny',
    reason: `The task ${tag} names a risk that asks for a decision challenge, and ${text !== null ? 'its record does not end in PROCEED' : 'its record is missing'}.`,
    recover: `run the decision challenge, save its record as audits/${tag}-decision-challenge.md in the item (or name it in the Detail as challenge: <file>), then launch again.`,
  };
}

const tooManyPaths = () => Object.assign(new Error('too many paths'), { code: 'TOO_MANY_PATHS' });
const trimmed = (text) => text.replace(/[\s.,;:)\]']+$/, '');

// Every part of the brief that may be an absolute path of a file: from each start of a path to each extension on its line,
// so a folder name may hold spaces. For a file with no extension: to the first space, and to the closing tick or quote or
// the end of the line. A network path counts only on the share of KAIZEN_ITEMS_ROOT: a look at any other one asks its host,
// and a pipe has such a name too. Each part is held against the share, since one cut at a space may name another. On Windows
// a colon after the drive names a stream of a file, under a name no list of sensitive files holds: such a part is no path.
// Every part is counted in `tally`, also one that is left out.
function* absolutePaths(brief, tally) {
  const share = /^\/\/[^/]+\/[^/]+\//.exec(sameCase(`${slashed(process.env.KAIZEN_ITEMS_ROOT ?? '')}/`))?.[0];
  const stream = (file) => process.platform === 'win32' && file.includes(':', 2);
  const reachable = (file) => !stream(file) && (!/^[\\/]{2}/.test(file) || Boolean(share && sameCase(slashed(file)).startsWith(share)));
  for (const line of brief.split(/\r?\n/)) {
    for (const { index } of line.matchAll(PATH_START)) {
      const rest = line.slice(index, index + MAX_PATH_TEXT).split(/[`"<>|*?]/)[0];
      const ends = [...rest.matchAll(/\.[A-Za-z0-9]{1,8}(?![\w\\/-]|\.\w)/g)].map((end) => rest.slice(0, end.index + end[0].length));
      const parts = [...ends, trimmed(rest.split(/\s/)[0]), trimmed(rest)];
      if ((tally.parts += parts.length) > MAX_PARTS) throw tooManyPaths();
      yield* parts.filter(reachable);
    }
  }
}

// The start of a regular file, or '' when there is none.
function startOf(file, bytes) {
  try { if (!fileThere(file)) return ''; } catch (e) {
    if (e.code === 'ENOTFILE') return '';
    throw e;
  }
  const fd = fs.openSync(file, 'r');
  try {
    const start = Buffer.alloc(bytes);
    return start.toString('utf8', 0, fs.readSync(fd, start, 0, bytes, 0)).replace(/^\uFEFF/, '');
  } finally {
    fs.closeSync(fd);
  }
}

async function packet({ type, tag, description, brief }) {
  // the verifier of what a plan judge found reads none either: its tag ends in -judge
  if (!AUDITORS.includes(type) || PLANNING.test(description) || /-judge$/i.test(tag)) return null;
  const { sensitiveKind } = await import('../lib/path-policy.mjs');
  const seen = new Set();
  const briefs = [];
  const tally = { parts: 0 }; // over the prompt and its brief files together
  let failure;
  const namesPacket = (text, bytes) => {
    for (const file of absolutePaths(text, tally)) {
      if (seen.has(file)) continue;
      if (seen.size >= MAX_PATHS) throw tooManyPaths();
      seen.add(file);
      if (sensitiveKind(file, { real: false })) continue;
      try {
        const start = startOf(file, bytes);
        if (start.startsWith(PACKET_HEAD)) return true;
        if (/\.(md|txt)$/i.test(file)) briefs.push(start);
      } catch (e) { failure = e; }
    }
    return false;
  };
  // the prompt names the packet, or a brief file that does: one step, so what that file names is not searched in turn
  if (namesPacket(brief, BRIEF_BYTES) || briefs.some((text) => namesPacket(text, HEAD_BYTES))) return null;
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
      if (!types.includes(type) || typeof description !== 'string' || !description.startsWith('[')) return null;
      let tag;
      try {
        const { parseTag } = await import('../../tools/metrics/session.mjs');
        tag = parseTag(description).task;
        if (tag === 'untagged') return null;
        const found = await judge({ type, tag, description, brief: String(prompt ?? '') });
        return found?.verdict === 'deny' ? { ...found, once: tag } : found;
      } catch (e) {
        return { verdict: 'info', reason: `The rule ${name} could not check this launch of ${tag} (${e.code ?? e.name}).` };
      }
    },
  };
}

export const launchRules = [
  launchRule('task-row', JUDGED, taskRow),
  launchRule('challenge', ['worker'], challenge),
  launchRule('packet', AUDITORS, packet),
];
