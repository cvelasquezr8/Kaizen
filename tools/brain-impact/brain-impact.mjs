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
  + '[--repo [<project>=]<folder>]... | check <plan.md> --impact <file> [--project <name>] [--repo [<project>=]<folder>]... '
  + '| search <environment> <word>... | status';
const HINTS = 'These are hints: a call built at run time is not seen. The planner decides.';
const NOT_CONFIGURED = 'brain: not configured (KAIZEN_BRAIN); go on without it';
const NOT_COMPARED = 'brain: the commit was not compared with a working copy (no --repo)';
const MOST_TARGETS = 20;
const MOST_WORDS = 12;
const MOST_SHOWN = 200;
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
const TEST_FOLDERS = new Set(['test', 'tests', '__tests__']);
const TEST_NAME = /\.(test|spec)\.|^test_|_test\./;
// The order in which files that no task names are worth a look.
const ROLES = ['start', 'reached', 'through', 'depends'];
const CONFIDENCES = ['high', 'medium', 'low'];
// They would make git answer for another repository than the folder it is asked about.
const GIT_POINTERS = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)$/i;

class Usage extends Error {}
class Unread extends Error {}
class BadField extends Error {}

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// What is read of an answer, and so all that is saved of it: anything else it holds, a value among them, stays out. A shape
// is a check of one value, a list of one shape, or the fields of an object.
const valid = (is) => (value, at) => {
  if (!is(value)) throw new BadField(at);
  return value;
};
const TEXT = valid((value) => typeof value === 'string');
const NUMBER = valid((value) => Number.isFinite(value));
const maybe = (shape) => (value, at) => (value === undefined || value === null ? value : keep(value, shape, at));

function keep(value, shape, at) {
  if (typeof shape === 'function') return shape(value, at);
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) throw new BadField(at);
    return value.map((item) => keep(item, shape[0], `${at}[]`));
  }
  if (!isObject(value)) throw new BadField(at);
  const fields = Object.entries(shape).map(([name, inner]) => [name, keep(value[name], inner, at ? `${at}.${name}` : name)]);
  return Object.fromEntries(fields.filter(([, kept]) => kept !== undefined));
}

const PLACE = { project: TEXT, file: TEXT };
const USE = maybe({ how: maybe(TEXT), name: maybe(TEXT), line: maybe(NUMBER), from: maybe(TEXT) });
const END = maybe({ project: maybe(TEXT), file: maybe(TEXT), line: maybe(NUMBER) });
const ANSWER = {
  schema: NUMBER,
  environment: TEXT,
  freshness: {
    state: maybe(TEXT),
    checked: maybe(TEXT),
    projects: [{ project: TEXT, branch: TEXT, commit: maybe(TEXT), state: maybe(TEXT), reason: maybe(TEXT) }],
  },
  start: [{ ...PLACE, module: maybe(TEXT), line: NUMBER, symbol: maybe(TEXT), tests: maybe([PLACE]), moreTests: maybe(NUMBER) }],
  files: [{
    ...PLACE, module: maybe(TEXT), line: NUMBER, role: TEXT, depth: NUMBER, why: TEXT, use: USE, confidence: TEXT,
    tests: [PLACE], moreTests: maybe(NUMBER),
  }],
  links: maybe([{ kind: maybe(TEXT), name: maybe(TEXT), confidence: maybe(TEXT), from: END, to: END }]),
  services: [{ project: TEXT, module: maybe(TEXT), why: maybe(TEXT), use: USE }],
  variables: [{ name: TEXT, project: TEXT, file: TEXT, line: NUMBER }],
  untested: [PLACE],
  further: maybe(NUMBER),
  left: maybe(NUMBER),
};

// Gives {answer} with its known fields, or {why} it is not one: the name of the field, never what it holds.
function readAnswer(data) {
  if (data?.schema !== 1) return { why: 'the answer is of another schema (schema 1 is read)' };
  try {
    return { answer: keep(data, ANSWER, '') };
  } catch (e) {
    if (!(e instanceof BadField)) throw e;
    return { why: `the answer has a missing or wrong field: ${e.message}` };
  }
}

function impactOf(printed) {
  let data;
  try {
    data = JSON.parse(printed);
  } catch {
    return { why: 'the answer is not JSON' };
  }
  return readAnswer(data);
}

// A list as it is shown: the first ones, and how many more there are.
const capped = (list, most = MOST_LISTED) => (
  list.length > most ? [...list.slice(0, most), `and ${list.length - most} more`] : list);
const indented = (list) => capped(list).map((line) => `  ${line}`);
const nameOf = ({ project, file }) => `${project}/${file}`;
// Free text of an answer as it is printed: one line, and short. What is saved keeps it whole.
const shown = (text) => oneLine(text).slice(0, MOST_SHOWN);
// The map writes the name of an environment in small letters, whatever was typed.
const sameName = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
const short = (commit) => String(commit).slice(0, 8);
const codeRead = (answer) => capped(answer.freshness.projects
  .map((p) => `${p.project}@${p.branch} ${p.commit ? short(p.commit) : 'no commit'}`)).join(', ');
function oldLines(answer) {
  const old = answer.freshness.projects.filter((p) => p.state === 'old');
  const lines = old.slice(0, MOST_LISTED).map((p) => `brain: ${p.project} is old${p.reason ? `: ${shown(p.reason)}` : ''}`);
  return old.length > MOST_LISTED ? [...lines, `brain: and ${old.length - MOST_LISTED} more projects are old`] : lines;
}

// What an earlier ask saved in a file, or null when there is none or it is not valid.
function savedIn(file) {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { answer } = readAnswer(saved.answer);
    const asked = typeof saved.asked === 'string' && Array.isArray(saved.targets) && saved.targets.every((t) => typeof t === 'string');
    return answer && asked && typeof saved.environment === 'string' && sameName(saved.environment, answer.environment)
      ? { ...saved, answer } : null;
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

// Runs the map and gives what `read` makes of what it printed, {why} it failed, or {slow} when it did not finish in time. A
// slow one is left running: ended in the middle of an update, it would start from zero each time. So it is detached, and it
// writes to files, which hold an answer of any size and keep no pipe of this command open.
function runBrain(program, args, waitMs, read) {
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
    if (code === 0) return read(fs.readFileSync(out, 'utf8'));
    return { why: reasonIn(fs.readFileSync(err, 'utf8')) ?? (signal ? `ended by ${signal}` : `exit code ${code}`) };
  };
  return new Promise((resolve) => {
    let settled = false;
    // The folder of a run that is still going is in use, so it stays.
    const timer = setTimeout(() => {
      settled = true;
      child.unref();
      resolve({ slow: true });
    }, waitMs);
    // What is thrown inside an event of the process would reach nobody, so it is told as why the run failed. A folder
    // that cannot be removed only stays in the temp folder.
    const done = (make) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let made;
      try {
        made = make();
      } catch (e) {
        made = { why: e.message };
      }
      try { fs.rmSync(folder, { recursive: true, force: true }); } catch { /* left behind */ }
      resolve(made);
    };
    child.on('error', (error) => done(() => ({ why: error.message })));
    child.on('exit', (code, signal) => done(() => result(code, signal)));
  });
}

const isFile = (name) => fs.statSync(name, { throwIfNoEntry: false })?.isFile();
const noProgram = (env) => `KAIZEN_BRAIN names no file: ${env.KAIZEN_BRAIN}`;
const waitOf = (env) => (Number(env.KAIZEN_BRAIN_WAIT_MS) > 0 ? Number(env.KAIZEN_BRAIN_WAIT_MS) : WAIT_MS);
const slowLine = (env) => `brain: no answer in ${waitOf(env) / 1000} s; it goes on by itself, ask again later; go on without it`;
const failedLine = (why) => `brain: failed: ${oneLine(why)}; go on without it`;

// A command of the map whose text is all there is to it: shown as printed, and nothing is saved.
async function relay(args, env) {
  if (!env.KAIZEN_BRAIN) {
    console.log(NOT_CONFIGURED);
    return 0;
  }
  try {
    if (!isFile(env.KAIZEN_BRAIN)) {
      console.log(failedLine(noProgram(env)));
      return 0;
    }
    const { printed, why, slow } = await runBrain(env.KAIZEN_BRAIN, [...args, '--lang', 'en'], waitOf(env), (text) => ({ printed: text }));
    if (slow) console.log(slowLine(env));
    else if (why !== undefined) console.log(failedLine(why));
    else process.stdout.write(printed);
  } catch (e) {
    console.log(failedLine(e.message));
  }
  return 0;
}

function search(values, args, env) {
  if (args.length < 2) throw new Usage('an environment and at least one word are needed');
  if (args.length > MOST_WORDS + 1) throw new Usage(`at most ${MOST_WORDS} words`);
  return relay(['search', ...args], env);
}

function status(values, args, env) {
  if (args.length) throw new Usage('status takes no argument');
  return relay(['status'], env);
}

// The commit a folder is at, or {why} git did not say it.
function headOf(folder, env) {
  try {
    return { head: execFileSync('git', ['-C', folder, 'rev-parse', '--verify', 'HEAD^{commit}'], {
      encoding: 'utf8',
      env: Object.fromEntries(Object.entries(env).filter(([name]) => !GIT_POINTERS.test(name))),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_MS,
      windowsHide: true,
    }).trim() };
  } catch (e) {
    if (e.code === 'ENOENT') return { why: 'git was not found' };
    if (e.code === 'ETIMEDOUT') return { why: `git gave no answer in ${GIT_MS / 1000} s` };
    const said = String(e.stderr ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
    return { why: (said.find((line) => /^(fatal|error):/.test(line)) ?? said[0] ?? e.message).slice(0, MOST_ERROR) };
  }
}

// What to say about one working copy, or null when it is at the commit the map read.
function repoLine(given, answer, env) {
  const named = given.match(/^([^=\\/:]+)=(.+)$/);
  const [name, folder] = named ? named.slice(1) : [path.basename(path.resolve(given)), given];
  const { head, why } = headOf(folder, env);
  if (why) return `brain: ${folder} is not compared: ${why}`;
  const project = answer.freshness.projects.find((p) => p.project === name);
  if (!project) return `brain: ${name} is not a project of the answer; ${folder} is not compared`;
  if (!project.commit || project.commit === head) return null;
  return `brain: ${name} reads ${project.branch} ${short(project.commit)}, but ${folder} is at ${short(head)}: `
    + 'what is not on that branch is not seen';
}

const repoLines = (repo, answer, env) => (
  repo.length ? capped(repo.map((given) => repoLine(given, answer, env)).filter(Boolean)) : [NOT_COMPARED]);

async function ask({ out, repo = [] }, [environment, ...targets], env) {
  if (!targets.length) throw new Usage('an environment and at least one target are needed');
  if (targets.length > MOST_TARGETS) throw new Usage(`at most ${MOST_TARGETS} targets`);
  if (!out) throw new Usage('--out is missing');
  if (repo.includes('')) throw new Usage('--repo names no folder');
  if (!env.KAIZEN_BRAIN) {
    console.log(NOT_CONFIGURED);
    return 0;
  }
  const failed = (why) => {
    const earlier = savedIn(out);
    console.log(`${failedLine(why)}${earlier ? `; the earlier answer of ${earlier.asked} is kept` : ''}`);
    return 0;
  };
  try {
    if (!isFile(env.KAIZEN_BRAIN)) return failed(noProgram(env));
    const folder = path.dirname(path.resolve(out));
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return failed(`the folder of --out does not exist: ${folder}`);
    const asked = new Date().toISOString();
    const { answer, why, slow } = await runBrain(env.KAIZEN_BRAIN, ['impact', environment, ...targets, '--json', '--lang', 'en'],
      waitOf(env), impactOf);
    if (slow) {
      console.log(slowLine(env));
      return 0;
    }
    if (!answer) return failed(why);
    if (!sameName(answer.environment, environment)) return failed('the answer has a missing or wrong field: environment');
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
  const tasks = [];
  const refused = [];
  const refuse = (why) => { throw new Unread(why); };
  rows.forEach((row, i) => {
    if (/^dropped/i.test(plain(row.state).replace(/_/g, ''))) return;
    try {
      tasks.push(filesOf(table.rows[i].cells[at] ?? '', refuse));
    } catch (e) {
      if (!(e instanceof Unread)) throw e;
      refused.push(`${plain(row.id) || `line ${row.line}`}: ${oneLine(e.message)}; its task is skipped`);
    }
  });
  return { tasks, refused };
}

// An entry names a file or a folder, so it also stands for what is under it.
const holds = (entry, name) => entry === '.' || name === entry || name.startsWith(`${entry}/`);

const isTestPath = (entry) => {
  const parts = entry.split('/');
  return parts.some((part) => TEST_FOLDERS.has(part)) || TEST_NAME.test(parts.at(-1));
};

// Which of the files of the answer each entry names. An entry is a path written with its project, or a path of a project
// alone: of `own`, or else of any that has it. When it reads both ways, the one inside the project wins if there is only one
// project it can be; otherwise neither is counted. Also gives each entry as the path inside its project, so that the name
// of a project is never read as a folder of it.
function cover(entries, held, own, projectNames) {
  const named = new Map();
  const within = new Map();
  const ambiguous = [];
  const unknown = [];
  const projectsOf = (files) => [...new Set(files.map((f) => f.project))].sort();
  const oneProject = own !== undefined || projectsOf(held).length === 1;
  for (const entry of entries) {
    const [first, ...others] = entry.split('/');
    within.set(entry, projectNames.includes(first) ? others.join('/') : entry);
    const full = entry === '.' ? [] : held.filter((f) => holds(entry, nameOf(f)));
    const inside = held.filter((f) => holds(entry, f.file) && (!own || f.project === own));
    let found = full;
    if (inside.length) {
      const projects = projectsOf(oneProject ? inside : [...full, ...inside]);
      if (!oneProject && (full.length || projects.length > 1)) {
        ambiguous.push(`ambiguous: ${entry} is in ${capped(projects).join(', ')}; write project/path or pass --project`);
        continue;
      }
      found = inside;
      within.set(entry, entry);
    }
    if (!found.length) unknown.push(entry);
    named.set(entry, found.map(nameOf));
  }
  return { named, within, ambiguous, unknown };
}

const rankIn = (list, value) => (list.includes(value) ? list.indexOf(value) : list.length);
const byWorth = (a, b) => rankIn(ROLES, a.role) - rankIn(ROLES, b.role) || a.depth - b.depth
  || rankIn(CONFIDENCES, a.confidence) - rankIn(CONFIDENCES, b.confidence);

// The targets that are no file of the answer, as tests are: each once, told as the answer tells a file.
function askedOnly(answer) {
  const listed = new Set(answer.files.map(nameOf));
  return new Map(answer.start.filter((s) => !listed.has(nameOf(s))).map((s) => [nameOf(s), {
    ...s, role: 'start', depth: 0, confidence: 'high', why: s.symbol ? `holds ${s.symbol}, line ${s.line}` : 'the file asked for',
  }]));
}

// What the plan and the answer have to say to each other.
function compare({ tasks, refused }, answer, file, own) {
  const entries = [...new Set(tasks.flat())];
  const { named, within, ambiguous, unknown } = cover(entries, [...answer.files, ...answer.untested, ...answer.start], own,
    answer.freshness.projects.map((p) => p.project));
  const filesOfEntries = (some) => some.flatMap((entry) => named.get(entry) ?? []);
  const covered = new Set(filesOfEntries(entries));
  // A task that names a test with a file says how it is checked, also when the map does not see it.
  const tested = new Set(filesOfEntries(tasks.filter((task) => task.some((entry) => isTestPath(within.get(entry)))).flat()));
  const starts = askedOnly(answer);
  const unnamed = [...answer.files, ...starts.values()].filter((f) => !covered.has(nameOf(f))).sort(byWorth);
  const rest = [
    unnamed.length > MOST_LISTED && `${unnamed.length - MOST_LISTED} more; the whole list is in ${file}`,
    answer.left > 0 && `the brain left ${answer.left} out of its list`,
    answer.further > 0 && `${answer.further} more one step further are only counted`,
  ].filter(Boolean).join('; ');
  // A file with no test of its own counts, also when the list of untested ones lacks it.
  const bare = [...answer.untested, ...answer.files.filter((f) => !f.tests.length)].map(nameOf);
  const untested = [...new Set(bare)].filter((name) => covered.has(name) && !tested.has(name));
  const tests = [...answer.files, ...answer.start].flatMap((f) => f.tests ?? []);
  const notKnown = unknown.filter((entry) => !tests.some((t) => holds(entry, nameOf(t))
    || (holds(entry, t.file) && (!own || t.project === own))));
  const services = answer.services.map((s) => (s.module ? `${s.project}/${s.module}` : s.project));
  const variables = [...new Set(answer.variables.map((v) => v.name))];
  const lines = [
    ...capped(refused),
    ...capped(ambiguous),
    ...(unnamed.length ? [`To check, no task names them (${unnamed.length}):`] : []),
    ...unnamed.slice(0, MOST_LISTED).map((f) => `  ${nameOf(f)}:${f.line}  ${shown(f.why)}`),
    ...(rest ? [rest] : []),
    ...(untested.length
      ? [`The brain found no test, one run as a command is not seen (${untested.length}):`, ...indented(untested)] : []),
    ...(notKnown.length ? [`not in the answer, so not known: ${capped(notKnown, MOST_UNKNOWN).join(', ')}`] : []),
    ...(services.length ? [`Services to check: ${capped(services).join(', ')}`] : []),
    ...(variables.length ? [`Environment variables: ${capped(variables).join(', ')}`] : []),
  ];
  // Of a target that is only in the start of the answer and has no test, nothing says that it is checked.
  const unsure = [...starts.values()].some((s) => !s.tests?.length);
  return lines.length || unsure ? lines : ['every file of the answer is in a task and has a test'];
}

// A name that the answer does not have would leave every path written alone without its file, and say nothing of why.
function unknownProject(name, answer) {
  const projects = answer.freshness.projects.map((p) => p.project);
  if (!name || projects.includes(name)) return [];
  return [`brain: ${name} is not a project of the answer (${capped(projects).join(', ')}): `
    + 'no path written alone is read as its file'];
}

function check({ impact, project, repo = [] }, plans, env) {
  if (plans.length !== 1) throw new Usage('one plan is needed');
  if (!impact) throw new Usage('--impact is missing');
  if (project === '') throw new Usage('--project names no project');
  if (repo.includes('')) throw new Usage('--repo names no folder');
  if (!env.KAIZEN_BRAIN) {
    console.log(NOT_CONFIGURED);
    return 0;
  }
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
    `brain: answer of ${asked} for ${capped(targets).join(', ')}, ${answer.environment}: ${codeRead(answer)}`,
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
  search: { run: search, options: {} },
  status: { run: status, options: {} },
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
