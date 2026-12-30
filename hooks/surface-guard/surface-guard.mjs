// surface-guard: PreToolUse hook for the editor tools (Write, Edit, MultiEdit, NotebookEdit). It judges the calls of a
// `worker` subagent and, with two rules that record first, those of the main thread.
// A worker: the edited file must lie inside the `Surface:` lines its brief declares (the first user message of the
// worker's transcript) or inside the session scratch folder.
// An edit anywhere else is a deny finding (log mode by default, so it is only logged until the guard is
// switched to enforce); a brief it cannot read or judge is an info line, never a deny.
// The main thread: an edit in a repository or an item with no lane line, and an edit of code in the Item lane.
// It only reads the transcript and resolves paths; it never runs git or a command, and it does not judge shell writes or
// other agents.
// See README.md in this folder.
import fs from 'node:fs';
import path from 'node:path';
import { runGuard } from '../lib/guard-core.mjs';
import { pathKey, sameDir } from '../lib/written-repos.mjs';
import { workerPane } from '../lib/worker-role.mjs';
import { isWorkerBrief, outsidePath, readSession } from '../lib/lane.mjs';

const EDITORS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const ID = /^[A-Za-z0-9_-]+$/;
const BRIEF_MAX = 1048576; // only the first 1 MiB of the transcript is read
const DECLARATION = /^(?:[-*] )?Surface( root)?:[ \t]*(.*)$/;
const validId = (s) => typeof s === 'string' && ID.test(s);
// On Windows a Git Bash path /d/x names the folder x on drive D.
const gitBash = (v) => (process.platform === 'win32' ? v.replace(/^\/([A-Za-z])(\/.*)?$/, (_, d, rest) => `${d}:${rest ?? '/'}`) : v);

// The worker transcript that holds the brief: the agent transcript path when given, the transcript path when it is the
// agent file, else the agent file beside the main transcript. null = the ids are not safe path parts.
function briefFile(input) {
  const { agent_id: agent, session_id: session, transcript_path: main, agent_transcript_path: own } = input;
  if (!validId(agent) || !validId(session)) return null;
  if (typeof own === 'string' && own) return own;
  if (typeof main !== 'string' || !main) return null;
  return path.basename(main) === `agent-${agent}.jsonl` ? main : path.join(path.dirname(main), session, 'subagents', `agent-${agent}.jsonl`);
}

// The text of the first user row inside the first 1 MiB, or null (unreadable, no complete row, no user row).
function readBrief(file) {
  let lines;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(BRIEF_MAX);
      const n = fs.readSync(fd, buf, 0, BRIEF_MAX, 0);
      lines = buf.toString('utf8', 0, n).split('\n');
      if (n === BRIEF_MAX) lines.pop(); // the last line does not end inside the buffer
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.type !== 'user' && row?.message?.role !== 'user') continue;
    const content = row.message?.content;
    return typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
  }
  return null;
}

// Surface and Surface root lines, outside fenced blocks. A value is its first backtick span (a note may follow) or the rest of the line.
function declared(brief) {
  const surfaces = [];
  const roots = [];
  let fenced = false;
  for (const line of brief.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    const m = fenced ? null : DECLARATION.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (v.startsWith('`')) v = /^`([^`]*)`/.exec(v)?.[1].trim() ?? v;
    if (m[1]) roots.push(gitBash(v));
    else if (v) surfaces.push(v);
  }
  return { surfaces, roots };
}

const resolveFrom = (base, p) => {
  if (path.isAbsolute(p)) return path.resolve(p);
  if (typeof base !== 'string' || !path.isAbsolute(base)) throw new Error('no base folder');
  return path.resolve(base, p);
};

// A link on the path that cannot be followed (hop limit, loop, unreadable): the edit is judged outside, never inside.
class Unresolved extends Error {}
const MAX_HOPS = 40;

// Real path of the path itself when it exists (links and junctions followed), else of its nearest existing folder plus the rest.
// A missing component that is a dangling link is read and its target resolved in turn, so it cannot hide a path outside.
function realPath(p, hops = 0) {
  const rest = [];
  for (let d = p; ; d = path.dirname(d)) {
    try { return path.join(fs.realpathSync.native(d), ...rest); } catch (e) {
      if (e.code === 'ELOOP') throw new Unresolved(d);
      if (!['ENOENT', 'ENOTDIR'].includes(e.code) || path.dirname(d) === d) throw e;
      if (isLink(d)) {
        if (hops >= MAX_HOPS) throw new Unresolved(d);
        let target;
        try { target = fs.readlinkSync(d); } catch { throw new Unresolved(d); }
        return realPath(path.join(path.resolve(realPath(path.dirname(d), hops + 1), target), ...rest), hops + 1);
      }
      rest.unshift(path.basename(d));
    }
  }
}

function isLink(d) {
  try { return fs.lstatSync(d).isSymbolicLink(); } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes(e.code)) return false;
    throw new Unresolved(d);
  }
}

// The folder names between the base folder and the file (none when the file is not under the base or the base cannot be resolved).
function foldersBelow(base, file) {
  try {
    if (typeof base !== 'string' || !path.isAbsolute(base)) return [];
    const rel = path.relative(realPath(path.resolve(gitBash(base))), file);
    return !rel || path.isAbsolute(rel) || /^\.\.(?:[\\/]|$)/.test(rel) ? [] : rel.split(/[\\/]/).slice(0, -1);
  } catch { return []; }
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The session scratch folder (scratchpad_dir of the hook input) is inside too. It exempts only when it is an absolute,
// existing folder that is no filesystem root and holds neither the cwd nor the Surface root; any doubt means no exemption.
function inScratch(input, root, target) {
  try {
    const real = (p) => realPath(resolveFrom(null, gitBash(p)));
    const scratch = real(input.scratchpad_dir);
    if (!isDir(scratch) || scratch === path.parse(scratch).root) return false;
    const under = sameDir(scratch) + path.sep;
    if ([input.cwd, root ?? input.cwd].some((p) => (sameDir(real(p)) + path.sep).startsWith(under))) return false;
    return target.startsWith(under);
  } catch { return false; }
}

// One judgement per process, shared by both rules: { info: reason } | { deny: resolved path } | {} (inside).
let judged;
function judge(input) {
  judged ??= decide(input);
  return judged;
}

function decide(input) {
  try {
    // Test hook (tests only): an internal error inside the judgement must end as info, never as a deny or a crash.
    if (process.env.KAIZEN_GUARD_TEST === '1' && process.env.KAIZEN_SURFACE_GUARD_FAIL === '1') throw new Error('forced failure (tests only)');
    const file = briefFile(input);
    const brief = file === null ? null : readBrief(file);
    if (brief === null) return { info: 'brief not found' };
    const { surfaces, roots } = declared(brief);
    if (!surfaces.length) return { info: 'no Surface line in the brief' };
    if (roots.length > 1 || (roots.length && !path.isAbsolute(roots[0]))) return { info: 'ambiguous Surface root' };
    const given = input.tool_name === 'NotebookEdit' ? input.tool_input?.notebook_path : input.tool_input?.file_path;
    if (typeof given !== 'string' || !given) return { info: 'could not check' };
    const real = realPath(resolveFrom(input.cwd, given));
    const target = sameDir(real);
    const inside = surfaces.some((v) => {
      let entry;
      try { entry = realPath(resolveFrom(roots[0] ?? input.cwd, gitBash(v))); } catch { return false; } // an entry that cannot be resolved matches nothing
      const e = sameDir(entry);
      return target === e || ((/[\\/]$/.test(v) || isDir(entry)) && target.startsWith(e.endsWith(path.sep) ? e : e + path.sep));
    });
    return inside || inScratch(input, roots[0], target) ? {} : { deny: real, below: foldersBelow(roots[0] ?? input.cwd, real) };
  } catch (e) {
    return e instanceof Unresolved ? { deny: e.message } : { info: 'could not check' };
  }
}

// A test file by name (*.test.<ext>, *.spec.<ext>, *_test.<ext>, test_*.py), or by a folder named test, tests or __tests__ below the base folder.
const TEST_NAME = /\.(?:test|spec)\.[^.]+$|_test\.[^.]+$|^test_.*\.py$/i;
const TEST_DIR = /^(?:tests?|__tests__)$/i;
const isTestFile = (p, below = []) => TEST_NAME.test(p.split(/[\\/]/).pop()) || below.some((d) => TEST_DIR.test(d));

// ---- the main thread ----

const READ_LIMIT_MS = 2000;
const editedPath = (name, toolInput) => (name === 'NotebookEdit' ? toolInput?.notebook_path : toolInput?.file_path);

// A `.git` folder or file in a folder above the file: it lies in a repository or in a linked worktree.
function inRepository(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

// By the text of both paths: nothing is opened, so a folder on a share that does not answer stops no edit.
function inside(file, folder) {
  return typeof folder === 'string' && folder !== '' && pathKey(path.resolve(file)).startsWith(pathKey(path.resolve(gitBash(folder))) + path.sep);
}

// What the two rules of the main thread find for one edit: { info }, or { file, lane, mainCode } with the lane reason and
// whether this is code of an Item. The message that names a lane can reach the transcript after this hook runs, so both ask
// only once an earlier edit of the session, made after the last lane line, has succeeded outside the scratch folder. The
// earlier edits are judged by the text of their path: there can be many, on a slow share or on another host.
async function decideMain({ input, isMain, deadline }) {
  let step = 'path'; // what the info line names when something fails
  try {
    if (!isMain || !EDITORS.has(input.tool_name) || workerPane()) return {};
    const given = editedPath(input.tool_name, input.tool_input);
    if (typeof given !== 'string' || !given || !input.transcript_path) return {};
    const named = resolveFrom(input.cwd, given);
    if ([named, input.cwd, input.scratchpad_dir].some((p) => typeof p === 'string' && p !== '' && outsidePath(p))) throw new Error('not a path of this machine');
    const file = realPath(named);
    const items = process.env.KAIZEN_ITEMS_ROOT;
    if (inScratch(input, undefined, sameDir(file)) || !(inside(named, items) || inside(file, items) || inRepository(file))) return {};
    step = 'transcript';
    // the read ends a second before the budget at the latest: a rule that only records must not turn into a budget deny
    const { lane, first, calls } = readSession(input.transcript_path, { session: input.session_id, deadline: Math.min(Date.now() + READ_LIMIT_MS, deadline - 1000) });
    const edits = calls.filter((c) => EDITORS.has(c.name)).map((c) => editedPath(c.name, c.input)).filter((p) => typeof p === 'string' && p && !inside(p, input.scratchpad_dir));
    if (!edits.length || isWorkerBrief(first)) return {};
    if (lane !== 'Item') {
      return { file, lane: lane === null ? 'This session named no lane line.' : lane === 'Answer' ? 'The last lane line of this session says Answer.' : null };
    }
    step = 'risk tier';
    const { isDocsOrConfig } = await import('../../tools/risk-tier/risk-tier.mjs');
    const isCode = (p) => !isDocsOrConfig(p.replaceAll('\\', '/'));
    return { file, mainCode: isCode(file) && edits.some(isCode) };
  } catch (e) {
    return { info: `the rules of an edit of the main thread do not judge this one: ${e.code === 'ETIME' ? 'time' : step}` };
  }
}

// One judgement per process, shared by both rules, so the transcript is read once.
let judgedMain;
const judgeMain = (ctx) => (judgedMain ??= decideMain(ctx));

// Only a worker's editor call is judged by the surface rules, and no file is read before this holds.
const inScope = (input) => input.agent_type === 'worker' && typeof input.agent_id === 'string' && input.agent_id !== '' && EDITORS.has(input.tool_name);

runGuard({
  name: 'surface-guard',
  rules: [{
    name: 'outside-surface',
    check: ({ input }) => {
      if (!inScope(input)) return null;
      const j = judge(input);
      if (j.deny === undefined) return null;
      const test = isTestFile(j.deny, j.below);
      return {
        verdict: 'deny',
        reason: test ? 'This edit changes a test file outside the Surface lines of your brief; never edit, skip or loosen a test to make it pass.' : 'This edit is outside the Surface lines of your brief.',
        recover: test ? 'stop and send the exact question to the orchestrator (agents/worker.md, While working).' : 'stop and report the candidate path to the orchestrator (agents/worker.md, Before writing).',
        subject: j.deny,
      };
    },
  }, {
    name: 'no-surface',
    check: ({ input }) => {
      if (!inScope(input)) return null;
      const j = judge(input);
      return j.info === undefined ? null : { verdict: 'info', reason: j.info };
    },
  }, {
    name: 'lane',
    recordsFirst: true,
    check: async (ctx) => {
      const j = await judgeMain(ctx);
      if (j.info) return { verdict: 'info', reason: j.info };
      return j.lane ? { verdict: 'deny', reason: j.lane, recover: 'say `Kaizen: Change` or `Kaizen: Item` before the edit. Say it in a message before the one that edits, since the text of the same message can arrive late.', subject: j.file, once: 'lane' } : null;
    },
  }, {
    name: 'main-code',
    recordsFirst: true,
    check: async (ctx) => {
      const j = await judgeMain(ctx);
      return j.mainCode ? { verdict: 'deny', reason: 'The main thread edits code in the Item lane, where a worker writes the code.', recover: 'brief a worker for this edit (agents/worker.md).', subject: j.file, once: 'main-code' } : null;
    },
  }],
});
