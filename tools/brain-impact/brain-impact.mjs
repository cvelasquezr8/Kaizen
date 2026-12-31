#!/usr/bin/env node
// Asks a code impact map (the program named by KAIZEN_BRAIN) what a change touches, saves the answer, and compares it with
// the task table of a plan. What it prints are hints: nothing here blocks, so a map that fails only says so.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { plain } from '../../hooks/lib/board-rows.mjs';
import { sleep } from '../memcheck/ramqueue.mjs';
import { planOf, scan, tablesIn } from '../plan-lint/plan-lint.mjs';
import { filesOf } from '../waves/waves.mjs';

const USAGE = 'usage: node tools/brain-impact/brain-impact.mjs ask <environment> <target>... --out <file> '
  + '[--repo [<project>=]<folder>]... | check <plan.md> --impact <file> [--project <name>] [--repo [<project>=]<folder>]...';
const HINTS = 'These are hints: a call built at run time is not seen. The planner decides.';
const MOST_TARGETS = 20;
const MOST_LISTED = 10;
const MOST_UNKNOWN = 5;
const MOST_ERROR = 300;
// How the map starts the lines it writes itself.
const OWN = 'agentic-brain: ';
const WAIT_MS = 60000;
const GIT_MS = 10000;
// Windows can refuse a rename over a file that is being read.
const RENAME_RETRY_MS = [10, 20, 40, 80, 150, 200];
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const LISTS = ['start', 'files', 'services', 'variables', 'untested'];
// The order in which files that no task names are worth a look.
const ROLES = ['start', 'reached', 'through', 'depends'];
const CONFIDENCES = ['high', 'medium', 'low'];
// They would make git answer for another repository than the folder it is asked about.
const GIT_POINTERS = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)$/i;

class Usage extends Error {}
class Unread extends Error {}

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isAnswer = (answer) => isObject(answer) && answer.schema === 1 && typeof answer.environment === 'string'
  && Array.isArray(answer.freshness?.projects) && answer.freshness.projects.every(isObject)
  && LISTS.every((list) => Array.isArray(answer[list]) && answer[list].every(isObject));
const nameOf = ({ project, file }) => `${project}/${file}`;
const short = (commit) => String(commit).slice(0, 8);
const codeRead = (answer) => answer.freshness.projects
  .map((p) => `${p.project}@${p.branch} ${p.commit ? short(p.commit) : 'no commit'}`).join(', ');
const oldLines = (answer) => answer.freshness.projects.filter((p) => p.state === 'old')
  .map((p) => `brain: ${p.project} is old${p.reason ? `: ${oneLine(p.reason)}` : ''}`);

// What an earlier ask saved in a file, or null when there is none or it is not valid.
function savedIn(file) {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObject(saved) && typeof saved.asked === 'string' && Array.isArray(saved.targets) && isAnswer(saved.answer) ? saved : null;
  } catch {
    return null;
  }
}

// Through a temporary file and a rename, so that a reader never sees half an answer. Indented: people read it too.
function save(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    for (let attempt = 0; ; attempt++) {
      try {
        return fs.renameSync(tmp, file);
      } catch (e) {
        if (!BUSY_CODES.has(e.code) || attempt === RENAME_RETRY_MS.length) throw e;
        sleep(RENAME_RETRY_MS[attempt]);
      }
    }
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the write error is the one to report */ }
  }
}

// The line of what the map wrote as errors that says why it failed: the last one of its own, else what Node names an error,
// else whatever came first.
function reasonIn(errors) {
  const said = errors.split('\n').map((line) => line.trim()).filter(Boolean);
  const own = said.findLast((line) => line.startsWith(OWN));
  return (own?.slice(OWN.length) ?? said.find((line) => line.includes('Error')) ?? said[0])?.slice(0, MOST_ERROR);
}

// Runs the map and gives {answer}, {why} it failed, or {slow} when it did not finish in time. A slow one is left running:
// ended in the middle of an update, it would start from zero each time. So it is detached, and it writes to files, which
// hold an answer of any size and keep no pipe of this command open.
function runBrain(program, args, waitMs) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-impact-'));
  const [out, err] = ['out', 'err'].map((name) => path.join(folder, name));
  const handles = [out, err].map((file) => fs.openSync(file, 'w'));
  let child;
  try {
    child = spawn(process.execPath, [program, ...args], { stdio: ['ignore', ...handles], detached: true, windowsHide: true });
  } finally {
    for (const handle of handles) fs.closeSync(handle);
  }
  const result = (code, signal) => {
    if (code === 0) {
      try {
        const answer = JSON.parse(fs.readFileSync(out, 'utf8'));
        if (isAnswer(answer)) return { answer };
      } catch { /* not an answer: told below */ }
    }
    return { why: reasonIn(fs.readFileSync(err, 'utf8')) ?? (signal ? `ended by ${signal}` : `exit code ${code}`) };
  };
  return new Promise((resolve) => {
    // The folder of a run that is still going is in use, so it stays.
    const timer = setTimeout(() => {
      child.unref();
      resolve({ slow: true });
    }, waitMs);
    const done = (made) => {
      clearTimeout(timer);
      fs.rmSync(folder, { recursive: true, force: true });
      resolve(made);
    };
    child.on('error', (error) => done({ why: error.message }));
    child.on('exit', (code, signal) => done(result(code, signal)));
  });
}

// The commit a folder is at, or null when it is no repository with one.
function headOf(folder, env) {
  try {
    return execFileSync('git', ['-C', folder, 'rev-parse', '--verify', 'HEAD^{commit}'], {
      encoding: 'utf8',
      env: Object.fromEntries(Object.entries(env).filter(([name]) => !GIT_POINTERS.test(name))),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_MS,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

// What to say about one working copy, or null when it is at the commit the map read.
function repoLine(given, answer, env) {
  const named = given.match(/^([^=\\/:]+)=(.+)$/);
  const [name, folder] = named ? named.slice(1) : [path.basename(path.resolve(given)), given];
  const head = headOf(folder, env);
  if (!head) return `brain: ${folder} is not a git repository with a commit; not compared`;
  const project = answer.freshness.projects.find((p) => p.project === name);
  if (!project) return `brain: ${name} is not a project of the answer; ${folder} is not compared`;
  if (!project.commit || project.commit === head) return null;
  return `brain: ${name} reads ${project.branch} ${short(project.commit)}, but ${folder} is at ${short(head)}: `
    + 'what is not on that branch is not seen';
}

const repoLines = (repo, answer, env) => repo.map((given) => repoLine(given, answer, env)).filter(Boolean);

async function ask({ out, repo = [] }, [environment, ...targets], env) {
  if (!targets.length) throw new Usage('an environment and at least one target are needed');
  if (targets.length > MOST_TARGETS) throw new Usage(`at most ${MOST_TARGETS} targets`);
  if (!out) throw new Usage('--out is missing');
  if (repo.includes('')) throw new Usage('--repo names no folder');
  if (!env.KAIZEN_BRAIN) {
    console.log('brain: not configured (KAIZEN_BRAIN); go on without it');
    return 0;
  }
  const failed = (why) => {
    const earlier = savedIn(out);
    console.log(`brain: failed: ${oneLine(why)}; go on without it${earlier ? `; the earlier answer of ${earlier.asked} is kept` : ''}`);
    return 0;
  };
  try {
    if (!fs.statSync(env.KAIZEN_BRAIN, { throwIfNoEntry: false })?.isFile()) {
      return failed(`KAIZEN_BRAIN names no file: ${env.KAIZEN_BRAIN}`);
    }
    const folder = path.dirname(path.resolve(out));
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return failed(`the folder of --out does not exist: ${folder}`);
    const waitMs = Number(env.KAIZEN_BRAIN_WAIT_MS) > 0 ? Number(env.KAIZEN_BRAIN_WAIT_MS) : WAIT_MS;
    const asked = new Date().toISOString();
    const { answer, why, slow } = await runBrain(env.KAIZEN_BRAIN, ['impact', environment, ...targets, '--json', '--lang', 'en'], waitMs);
    if (slow) {
      console.log(`brain: no answer in ${waitMs / 1000} s; it goes on by itself, ask again later; go on without it`);
      return 0;
    }
    if (!answer) return failed(why);
    save(out, { asked, environment, targets, answer });
    console.log(`brain: used, ${environment}: ${codeRead(answer)}; ${answer.files.length} files, `
      + `${answer.services.length} services; saved in ${out}`);
    for (const line of [...oldLines(answer), ...repoLines(repo, answer, env)]) console.log(line);
    return 0;
  } catch (e) {
    return failed(e.message);
  }
}

// The files named by the tasks of the plan, dropped ones aside, and a line for each cell that cannot be read. Null when
// the plan has no task table with that column.
function namedIn(text) {
  const s = scan(text);
  const { rows } = planOf(s);
  const table = rows.length ? tablesIn(s, 0, s.lines.length).find((t) => t.rows[0]?.line === rows[0].line) : null;
  const at = table?.names.indexOf('files') ?? -1;
  if (at < 0) return null;
  const entries = new Set();
  const refused = [];
  const refuse = (why) => { throw new Unread(why); };
  rows.forEach((row, i) => {
    if (row.dropped) return;
    try {
      for (const entry of filesOf(table.rows[i].cells[at] ?? '', refuse)) entries.add(entry);
    } catch (e) {
      if (!(e instanceof Unread)) throw e;
      refused.push(`${plain(row.id) || `line ${row.line}`}: ${oneLine(e.message)}; its task is skipped`);
    }
  });
  return { entries: [...entries], refused };
}

// Which of the files of the answer the entries name. An entry is a path of a project, written with it or alone, and also
// stands for what is under it. A path alone is one of `own`, or else of the only project that has it.
function cover(entries, held, own) {
  const covered = new Set();
  const ambiguous = [];
  const unknown = [];
  const holds = (entry, name) => entry === '.' || name === entry || name.startsWith(`${entry}/`);
  for (const entry of entries) {
    let found = entry === '.' ? [] : held.filter((f) => holds(entry, nameOf(f)));
    if (!found.length) {
      found = held.filter((f) => holds(entry, f.file) && (!own || f.project === own));
      const projects = [...new Set(found.map((f) => f.project))].sort();
      if (projects.length > 1) {
        ambiguous.push(`ambiguous: ${entry} is in ${projects.join(', ')}; write project/path or pass --project`);
        continue;
      }
    }
    if (!found.length) unknown.push(entry);
    for (const f of found) covered.add(nameOf(f));
  }
  return { covered, ambiguous, unknown };
}

const rankIn = (list, value) => (list.includes(value) ? list.indexOf(value) : list.length);
const byWorth = (a, b) => rankIn(ROLES, a.role) - rankIn(ROLES, b.role) || a.depth - b.depth
  || rankIn(CONFIDENCES, a.confidence) - rankIn(CONFIDENCES, b.confidence);

// What the plan and the answer have to say to each other.
function compare({ entries, refused }, answer, file, own) {
  const { covered, ambiguous, unknown } = cover(entries, [...answer.files, ...answer.untested, ...answer.start], own);
  const unnamed = answer.files.filter((f) => !covered.has(nameOf(f))).sort(byWorth);
  const rest = [
    unnamed.length > MOST_LISTED && `${unnamed.length - MOST_LISTED} more; the whole list is in ${file}`,
    answer.left > 0 && `the brain left ${answer.left} out of its list`,
    answer.further > 0 && `${answer.further} more one step further are only counted`,
  ].filter(Boolean).join('; ');
  const untested = answer.untested.filter((f) => covered.has(nameOf(f)));
  const services = answer.services.map((s) => (s.module ? `${s.project}/${s.module}` : s.project));
  const variables = [...new Set(answer.variables.map((v) => v.name))];
  const more = unknown.length - MOST_UNKNOWN;
  const lines = [
    ...refused,
    ...ambiguous,
    ...(unnamed.length ? [`To check, no task names them (${unnamed.length}):`] : []),
    ...unnamed.slice(0, MOST_LISTED).map((f) => `  ${nameOf(f)}:${f.line}  ${oneLine(f.why)}`),
    ...(rest ? [rest] : []),
    ...(untested.length ? [`No test covers (${untested.length}):`, ...untested.map((f) => `  ${nameOf(f)}`)] : []),
    ...(unknown.length
      ? [`not in the answer, so not known: ${unknown.slice(0, MOST_UNKNOWN).join(', ')}${more > 0 ? `, and ${more} more` : ''}`] : []),
    ...(services.length ? [`Services to check: ${services.join(', ')}`] : []),
    ...(variables.length ? [`Environment variables: ${variables.join(', ')}`] : []),
  ];
  return lines.length ? lines : ['every file of the answer is in a task and has a test'];
}

// A name that the answer does not have would leave every path written alone without its file, and say nothing of why.
function unknownProject(name, answer) {
  const projects = answer.freshness.projects.map((p) => p.project);
  if (!name || projects.includes(name)) return [];
  return [`brain: ${name} is not a project of the answer (${projects.join(', ')}): no path written alone is read as its file`];
}

function check({ impact, project, repo = [] }, plans, env) {
  if (plans.length !== 1) throw new Usage('one plan is needed');
  if (!impact) throw new Usage('--impact is missing');
  if (project === '') throw new Usage('--project names no project');
  if (repo.includes('')) throw new Usage('--repo names no folder');
  let text;
  try {
    text = fs.readFileSync(plans[0], 'utf8');
  } catch (e) {
    console.error(`brain: cannot read ${plans[0]} (${e.code ?? e.message})`);
    return 2;
  }
  const saved = savedIn(impact);
  if (!saved) {
    console.log(`brain: no answer saved at ${impact}; plan as without a brain`);
    return 0;
  }
  const { asked, targets, answer } = saved;
  const named = namedIn(text);
  console.log([
    `brain: answer of ${asked} for ${targets.join(', ')}, ${answer.environment}: ${codeRead(answer)}`,
    ...oldLines(answer),
    ...repoLines(repo, answer, env),
    ...unknownProject(project, answer),
    ...(named ? compare(named, answer, impact, project) : ['No task table with a Files column under "## Tasks": nothing is compared.']),
    HINTS,
  ].join('\n'));
  return 0;
}

const COMMANDS = {
  ask: { run: ask, options: { out: { type: 'string' }, repo: { type: 'string', multiple: true } } },
  check: { run: check, options: { impact: { type: 'string' }, project: { type: 'string' }, repo: { type: 'string', multiple: true } } },
};

export async function main(argv, env = process.env) {
  const [name, ...args] = argv;
  try {
    if (!Object.hasOwn(COMMANDS, name ?? '')) throw new Usage(name ? `unknown command ${name}` : 'no command');
    const { run, options } = COMMANDS[name];
    let parsed;
    try {
      parsed = parseArgs({ args, options, allowPositionals: true });
    } catch (e) {
      throw new Usage(e.message);
    }
    return await run(parsed.values, parsed.positionals, env);
  } catch (e) {
    if (!(e instanceof Usage)) throw e;
    console.error(`brain: ${oneLine(e.message)}; ${USAGE}`);
    return 2;
  }
}

// Real paths are compared, so that a start through a folder junction or a link still runs.
function startedDirectly() {
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedDirectly()) process.exitCode = await main(process.argv.slice(2));
