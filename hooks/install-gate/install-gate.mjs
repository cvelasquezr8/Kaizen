// install-gate: PreToolUse hook for Bash and PowerShell. Nothing third-party is installed before it was scanned, reviewed
// by someone who did not fetch it, and checked against what is already installed.
// - `claude plugin marketplace add` only clones the marketplace; nothing is enabled, so it is allowed.
// - `claude plugin install <plugin>@<marketplace>` is allowed when the plugin folder inside that marketplace clone has a
//   scan receipt for its current content, a validator review and an inventory entry with the decision install. PASS
//   installs; WARN also needs the main thread's `install-warn` hatch quoting the owner; CRITICAL is never installed.
// - `npx skills add`, `git clone` into a skills or agents folder and cp/Copy-Item/mv into one are denied: skills and
//   agents go through quarantine, scan, review and tools/skill-scan/promote.mjs.
// - The store of project hooks, scripts and skills is written on the main thread only: link, add and remove of
//   tools/project/project.mjs are denied to a subagent and a worker pane, in every mode and with no hatch.
// It only parses and classifies the command and reads receipts; it never runs the command. See README.md in this folder.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuard, guardHome, ownerQuote } from '../lib/guard-core.mjs';
import { parse, isParam } from '../lib/shell-parse.mjs';
import { normalizePath, isInside, enablePathCache } from '../lib/path-policy.mjs';
import { workerPane } from '../lib/worker-role.mjs';

enablePathCache(); // a guard process lives for one tool call, so the cache cannot go stale across calls; it skips the repeated realpath of shared prefixes

const NAMES = ['install-critical', 'install-unscanned', 'install-no-inventory', 'install-no-review', 'install-warn', 'skill-install-direct', 'project-write'];
const CRITICAL = new Set(['install-critical', 'project-write']);
const HATCHABLE = new Set(['install-warn', 'skill-install-direct']); // a missing scan, review or inventory step has no hatch
const fwd = (p) => p.replace(/\\/g, '/');
const TOOLS = fwd(fileURLToPath(new URL('../../tools/skill-scan/', import.meta.url)));
const SCAN = `node ${TOOLS}skill-scan.mjs`;
const PROMOTE = `node ${TOOLS}promote.mjs`;
const UNRESOLVED = /[$%`]/; // a variable left in a path: the target is unknown
const CHDIR = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl', 'push-location']);
const RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const SKILLS_PKG = /^(?:@[\w.-]+\/)?skills(?:@[^/]+)?$/;
const SKILLS_ADD = new Set(['add', 'a', 'install', 'i', 'update']);
const COPIERS = new Set(['cp', 'copy', 'xcopy', 'robocopy', 'rsync', 'mv', 'move', 'copy-item', 'cpi', 'ci', 'move-item', 'mi']);
const PS_COPIERS = new Set(['cp', 'copy', 'mv', 'move', 'copy-item', 'cpi', 'ci', 'move-item', 'mi']);
const PS_VALUE_PARAMS = ['path', 'literalpath', 'filter', 'include', 'exclude', 'credential', 'tosession', 'fromsession'];
const CLONE_VALUE_OPTS = new Set(['-b', '--branch', '--depth', '-o', '--origin', '-c', '--config', '--reference', '--reference-if-able', '--template', '-j', '--jobs', '--filter', '-u', '--upload-pack', '--separate-git-dir', '--server-option', '--shallow-since', '--shallow-exclude', '--revision', '--bundle-uri', '--ref-format']);
const INSTALL_VALUE_OPTS = new Set(['--accept-command', '--config', '--marketplace', '-s', '--scope']);
const PROJECT_TOOL = /(?:^|\/)tools\/project\/project\.mjs$/i;
const PROJECT_WRITES = new Set(['link', 'add', 'remove']);
const BUILT_AT_RUN_TIME = /[$`%*?[\]{}]/; // a subcommand like this can turn into a write
const JS_RUNTIME = /(?:^|[\\/])(?:node|nodejs|bun|deno)(?:\.exe)?$/i;

// The scanner and the receipt reader, loaded on demand: only a `claude plugin install` needs them, and every other command would pay for
// reading and compiling them. Set by the rule check before the synchronous analysis runs.
let scanner;
const loadScanner = async () => {
  const [{ folderDigest }, { loadReceipt, receiptProblem }] = await Promise.all([import('../../tools/skill-scan/skill-scan.mjs'), import('../../tools/skill-scan/promote.mjs')]);
  return { folderDigest, loadReceipt, receiptProblem };
};
const isInstall = (c) => c.name === 'claude' && /^plugins?$/.test(c.argv[1] ?? '') && /^(?:install|i)$/.test(c.argv[2] ?? '');

const profile = () => fwd(path.dirname(guardHome()));

// A path with a .claude or .agents segment followed by skills or agents: the folders an agent loads from, wherever they are.
const dotted = (p) => {
  const segs = p.toLowerCase().split('/');
  return segs.some((s, i) => (s === '.claude' || s === '.agents') && (segs[i + 1] === 'skills' || segs[i + 1] === 'agents'));
};

// A skills or agents folder an agent loads from: <profile>/skills|agents, or .claude|.agents followed by skills|agents.
function inLoadedFolder(p) {
  return dotted(p) || ['skills', 'agents'].some((d) => isInside(p, `${profile()}/${d}`));
}

// An unreadable command line is asked about only when its words or text show an install: the claude program, a skills package
// action, or a copy or clone next to a skills or agents folder. Backslashes read as `/` and quotes are dropped, so every spelling
// is one; the parsed words and the raw text are both read, since the parser may have split a quoted word or kept it whole.
// A line with an expansion ($var, a backtick, %VAR%) is never read this way: a variable can hold the skills folder or the package name,
// so any mention of claude, plugin, skills or agents asks.
const EXPANSION = /[$`]|%[^%\s]+%/;
const CLAUDE_BIN = /^claude(?:\.exe|\.cmd)?$/i;
const bare = (w) => w.replace(/\\/g, '/').replace(/["']/g, '');
function installShape(command, parsed) {
  const lists = [bare(command).split(/[\s;|&()<>,]+/).filter(Boolean), ...parsed.commands.map((c) => c.argv.map(bare))];
  return lists.some((words) => {
    const git = words.indexOf('git');
    const copies = (git >= 0 && words.indexOf('clone', git) >= 0) || words.some((t) => COPIERS.has(t.toLowerCase()));
    return words.some((t, i) => {
      const next = words[i + 1] ?? '';
      const name = t.split('/').pop();
      return (CLAUDE_BIN.test(name) && (name === t || /^plugins?$/i.test(next))) // the program itself, or a path to it followed by plugin(s)
        || (/^plugins?$/i.test(t) && /^(?:install|i|update)$/i.test(next))
        || (SKILLS_PKG.test(t) && SKILLS_ADD.has(next))
        || (/^(?:[A-Za-z]:\/|\/|~)/.test(t) ? inLoadedFolder(t) : dotted(t))
        || (copies && t.toLowerCase().split('/').some((s) => s === 'skills' || s === 'agents'));
    });
  });
}

// The plugin folder inside its marketplace clone, as { folder } or { problem }.
function locatePlugin(spec) {
  const at = spec.lastIndexOf('@');
  const plugin = spec.slice(0, at);
  const market = spec.slice(at + 1);
  if (at <= 0 || !/^[A-Za-z0-9][\w.-]*$/.test(market)) return { problem: 'The plugin must be named <plugin>@<marketplace> so its folder can be found.' };
  const clone = `${profile()}/plugins/marketplaces/${market}`;
  let listed;
  try {
    listed = JSON.parse(fs.readFileSync(`${clone}/.claude-plugin/marketplace.json`, 'utf8')).plugins;
    if (!Array.isArray(listed)) throw new Error('no plugins list');
  } catch {
    return { problem: 'The marketplace is not added yet, or its marketplace.json cannot be read.' };
  }
  const entry = listed.find((p) => p?.name === plugin);
  if (!entry) return { problem: 'The marketplace does not list that plugin.' };
  if (typeof entry.source !== 'string' || !entry.source.startsWith('./')) return { problem: 'The plugin source is not a folder inside the marketplace clone, so it cannot be checked.' };
  const folder = normalizePath(entry.source, { cwd: clone });
  if (!isInside(folder, clone) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return { problem: 'The plugin folder is missing from the marketplace clone.' };
  return { folder };
}

function analyze(ctx, command, parsed) {
  const { input, isMain } = ctx;
  const found = new Map();
  const add = (rule, reason, recover, verdict = 'deny') => {
    const hatch = isMain && HATCHABLE.has(rule) ? ` With the owner's agreement the main thread may start the command with the line "# kaizen-allow ${rule}: <reason quoting the owner>".` : '';
    if (!found.has(rule)) found.set(rule, { verdict, reason, recover: `${recover}${hatch}` });
  };

  const scanSteps = (folder, digest = '<digest>') => `scan the folder with ${SCAN} scan "${folder}", have a validator review it (${SCAN} review --digest ${digest} --reviewer validator --report <file>), record the decision after checking what is already installed (${SCAN} inventory --digest ${digest} --decision install --reason <text>), then run the install again.`;

  const install = (c) => {
    const args = c.argv.slice(3); // claude plugin install <args>
    const specs = [];
    let marketplaceFlag = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^--marketplace(=|$)/.test(a)) marketplaceFlag = true;
      if (INSTALL_VALUE_OPTS.has(a)) i++;
      else if (!a.startsWith('-')) specs.push(a);
    }
    if (marketplaceFlag) return add('install-unscanned', '--marketplace clones and installs in one step, before anything was scanned.', `add the marketplace first (claude plugin marketplace add <source>, an inert clone), then ${scanSteps('<plugin folder in the clone>')}`);
    if (!specs.length) return add('install-unscanned', 'The install names no plugin.', 'name the plugin as <plugin>@<marketplace>.');
    for (const spec of specs) {
      const where = locatePlugin(spec);
      if (where.problem) { add('install-unscanned', where.problem, `add the marketplace first (claude plugin marketplace add <source>, an inert clone), then ${scanSteps('<plugin folder in the clone>')}`); continue; }
      let digest;
      try { digest = scanner.folderDigest(where.folder); } catch { add('install-unscanned', 'The plugin folder cannot be read.', 'check that the marketplace clone is complete, then scan it again.'); continue; }
      const receipt = scanner.loadReceipt(digest);
      if (!receipt) { add('install-unscanned', 'The plugin has no scan receipt for its current content.', scanSteps(where.folder)); continue; }
      const p = scanner.receiptProblem(receipt);
      if (!p) continue;
      const recover = {
        'install-critical': 'this content is never installed; remove the marketplace or choose another plugin.',
        'install-no-inventory': `check the installed skills and plugins for the same purpose, then record the decision: ${SCAN} inventory --digest ${digest} --decision install --reason <text>.`,
        'install-no-review': `have a validator who did not fetch it review the scan: ${SCAN} review --digest ${digest} --reviewer validator --report <file>.`,
        'install-warn': 'the scan has warnings; ask the owner and quote the owner words in the hatch reason.',
      }[p.rule];
      add(p.rule, p.reason, recover);
    }
  };

  // An update pulls new code from the marketplace clone that no receipt has seen, so it is always held back: refresh the clone,
  // scan the plugin folder again, and install the new content like a first install.
  const update = (c) => {
    const spec = c.argv.slice(3).filter((a, i, all) => !a.startsWith('-') && !INSTALL_VALUE_OPTS.has(all[i - 1]))[0] ?? '';
    const at = spec.lastIndexOf('@');
    const market = at > 0 ? spec.slice(at + 1) : '<marketplace>';
    const target = at > 0 ? spec : '<plugin>@<marketplace>';
    add('install-unscanned', 'An update pulls new code that no scan receipt has seen.', `refresh the clone (claude plugin marketplace update ${market}), ${scanSteps('<plugin folder in the clone>').replace(/then run the install again.$/, `then claude plugin install ${target}.`)}`);
  };

  const direct = (why) => add('skill-install-direct', `Skills and agents are installed only through quarantine, scan and review (${why}).`, `git clone the source into ${fwd(guardHome())}/quarantine/<name>, scan it (${SCAN} scan <folder>), record a validator review and the inventory decision, then run ${PROMOTE} <folder> <target folder>.`);

  // shortcut: a `cd` moves the working folder of the main shell and, scoped to it, of each wrapper (bash -c, -Command, $( ));
  // one inside a ( ) group or a pipeline at the top level is not tracked. Upgrade when a corpus case needs it.
  const start = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  let cwd = start;
  let known = true;
  const toPath = (p, base = cwd) => {
    if (typeof p !== 'string' || !p || (!known && !/^(?:[A-Za-z]:|[\\/~$%])/.test(p))) return null;
    const n = normalizePath(p, { cwd: base });
    return UNRESOLVED.test(n) ? null : n;
  };
  const loaded = (p) => p !== null && inLoadedFolder(p);
  // A destination that cannot be resolved (a variable left in it, or an unknown working folder) still counts when a path
  // segment names a skills or agents folder.
  const SEGMENT = /(?:^|[\\/])(?:skills|agents)(?:[\\/]|$)/i;
  const loadedDest = (p, base) => {
    const n = toPath(p, base);
    return n === null ? typeof p === 'string' && SEGMENT.test(p) && (UNRESOLVED.test(p) || !known) : inLoadedFolder(n);
  };

  const clone = (c) => {
    let i = 1;
    let base = cwd;
    for (; i < c.argv.length && c.argv[i].startsWith('-'); i++) {
      if (c.argv[i] === '-C') base = toPath(c.argv[++i] ?? '.', base) ?? base;
      else if (c.argv[i] === '-c' || c.argv[i] === '--namespace') i++;
    }
    if (c.argv[i] !== 'clone') return;
    const pos = [];
    for (let k = i + 1; k < c.argv.length; k++) {
      const a = c.argv[k];
      if (CLONE_VALUE_OPTS.has(a)) k++;
      else if (!a.startsWith('-')) pos.push(a);
    }
    if (!pos.length) return;
    const name = pos[0].replace(/[/\\]+$/, '').replace(/\.git$/, '').split(/[/\\:]/).pop();
    if (pos[1] === undefined ? loaded(toPath(name, base)) : loadedDest(pos[1], base)) direct('git clone');
  };

  const destination = (c) => {
    const args = c.argv.slice(1);
    if (c.shell === 'powershell' && PS_COPIERS.has(c.name)) {
      let dest;
      let named = false;
      const pos = [];
      for (let i = 0; i < args.length; i++) {
        const [, flag, bound] = /^(-[^:]*):(.*)$/s.exec(args[i]) ?? [null, args[i]]; // -Destination:<value> binds its value in the same word
        const value = () => bound || args[++i];
        if (isParam(flag, 'destination', 1)) dest = value();
        else if (PS_VALUE_PARAMS.some((p) => isParam(flag, p, 1))) { named ||= isParam(flag, 'path', 1) || isParam(flag, 'literalpath', 1); value(); } else if (!flag.startsWith('-')) pos.push(flag);
      }
      return dest ?? pos[named ? 0 : 1];
    }
    const win = c.shell === 'cmd' || c.name === 'xcopy' || c.name === 'robocopy' || c.name === 'copy' || c.name === 'move';
    const pos = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-t' || a === '--target-directory') return args[i + 1];
      if (a.startsWith('--target-directory=')) return a.slice(19);
      if (win ? /^\/[A-Za-z?]+(?::.*)?$/.test(a) : a.startsWith('-')) continue;
      pos.push(a);
    }
    return pos.length < 2 ? undefined : c.name === 'robocopy' ? pos[1] : pos.at(-1);
  };

  const skillsCli = (c) => {
    const args = c.argv.slice(1);
    const via = RUNNERS.has(c.name) || (c.name === 'npm' && args[0] === 'exec') || (c.name === 'pnpm' && (args[0] === 'dlx' || args[0] === 'exec')) || (c.name === 'yarn' && args[0] === 'dlx');
    return via && args.some((a, i) => SKILLS_PKG.test(a) && SKILLS_ADD.has(args[i + 1]));
  };

  // The store of project hooks, scripts and skills. The command reads its subcommand from the first word after the file, so only
  // that word is judged; with another word, or none, the line reads or tests the file. A word built at run time counts only where
  // the file is run, so a glob after it in `cat` or `diff` is no subcommand. A path that cannot be resolved counts by the file
  // name alone. A script that imports the module is out of reach: this is a cooperative control.
  const restricted = !isMain || workerPane() !== null;
  const namesProjectTool = /project\.mjs/i.test(bare(command));
  const writesProject = (c) => c.argv.some((word, i) => {
    const next = c.argv[i + 1];
    if (next === undefined) return false;
    const writes = PROJECT_WRITES.has(next);
    const runs = i === 0 || !c.literal[0] || c.argv.slice(0, i).some((w) => JS_RUNTIME.test(w));
    if (!writes && !(runs && (!c.literal[i + 1] || BUILT_AT_RUN_TIME.test(next)))) return false;
    if (writes && !c.literal[i] && namesProjectTool) return true; // the path is in a variable
    const file = toPath(word);
    return file === null ? /(?:^|[\\/])project\.mjs$/i.test(word) : PROJECT_TOOL.test(file);
  });
  const projectWrite = () => add('project-write', 'Only the main thread changes the project store: a subagent or a worker pane may not run link, add or remove of tools/project/project.mjs.', 'stop and report what has to be added or removed; the main thread runs the command, with the words of the owner.');

  // Commands come depth first: a wrapper, then what it runs, then what follows it. A wrapper starts from the working folder
  // of its caller and leaves it unchanged for what follows.
  const saved = [];
  for (const c of parsed.commands) {
    for (; saved.length < c.depth;) saved.push({ cwd, known });
    for (; saved.length > c.depth;) ({ cwd, known } = saved.pop());
    if (CHDIR.has(c.name)) {
      const dir = c.argv.slice(1).find((a) => !/^\/d$/i.test(a));
      if (c.sub && c.depth === 0) continue;
      const to = dir && c.name !== 'popd' && !/^-+$/.test(dir) ? toPath(dir) : null;
      if (to) cwd = to; else known = false;
      continue;
    }
    if (restricted && writesProject(c)) projectWrite();
    if (isInstall(c)) install(c);
    else if (c.name === 'claude' && /^plugins?$/.test(c.argv[1] ?? '') && c.argv[2] === 'update') update(c);
    else if (c.name === 'git') clone(c);
    else if (skillsCli(c)) direct('npx skills');
    else if (COPIERS.has(c.name) && loadedDest(destination(c))) direct(c.name);
  }
  if (restricted && parsed.unknown && namesProjectTool) projectWrite();
  if (parsed.unknown && (EXPANSION.test(command) ? /claude|plugin|skills|agents/i.test(command) : installShape(command, parsed))) add('skill-install-direct', 'The command runs another command line this gate cannot read, and its words look like a plugin, skills or agents install.', `run the plain command without the wrapper, or ask the owner; skills and agents come in through the quarantine flow: git clone the source into ${fwd(guardHome())}/quarantine/<name>, scan it (${SCAN} scan <folder>), record a validator review and the inventory decision, then run ${PROMOTE} <folder> <target folder>.`, 'ask');
  return found;
}

const memo = new WeakMap();
const rules = NAMES.map((name) => ({
  name,
  critical: CRITICAL.has(name),
  hatchValid: HATCHABLE.has(name) ? ownerQuote : () => false,
  check: async (ctx) => {
    if (!memo.has(ctx)) {
      const command = typeof ctx.input.tool_input?.command === 'string' ? ctx.input.tool_input.command : '';
      const parsed = parse(command, ctx.input.tool_name === 'PowerShell' ? 'powershell' : 'sh');
      if (parsed.commands.some(isInstall)) scanner ??= await loadScanner(); // a failed import throws: the run ends as an infrastructure failure, never an allow
      memo.set(ctx, analyze(ctx, command, parsed));
    }
    return memo.get(ctx).get(name);
  },
}));

runGuard({ name: 'install-gate', rules });
