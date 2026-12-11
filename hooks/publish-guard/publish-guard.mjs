// publish-guard: PreToolUse hook for Bash and PowerShell. What gets published is the owner's decision, so a `git push`,
// `gh pr create` (alias `gh pr new`), `gh pr merge`, `gh release create` and `gh repo create --push` / `gh repo sync` are
// denied unless the main thread starts the command with the hatch line `# kaizen-allow <rule>: "<the owner's words>"`
// (the quote is required, and a force push needs the words to say force; a subagent never has a hatch). The rules are
// not critical: the mode in guards.json applies. It only parses the command; it never runs it. See README.md in this folder.
import { runGuard, ownerQuote } from '../lib/guard-core.mjs';
import { parse, gitArgs } from '../lib/shell-parse.mjs';

const REASONS = {
  push: 'A git push publishes work to a remote, and only the owner decides what is published.',
  'force-push': 'A force push rewrites the history of a remote, and only the owner decides that.',
  'pr-create': 'Opening a pull request publishes work, and only the owner decides that.',
  'pr-merge': 'Merging a pull request changes a shared branch, and only the owner decides that.',
  'release-create': 'Creating a release publishes work, and only the owner decides that.',
  'repo-push': 'Pushing or syncing a repository through gh publishes work, and only the owner decides that.',
  unreadable: 'The git or gh subcommand is spelled in a way this guard cannot read, so it cannot tell whether the command publishes.',
};
// A force push needs the owner's quoted words to say force (force, forced, forzar).
const HATCH = { 'force-push': (reason) => ownerQuote(reason) && /["\u201c][^"\u201d]*for[cz][^"\u201d]*["\u201d]/i.test(reason) };
// The words of a gh command, in this order, that publish (the unreadable-command check only; the readable one parses them).
const GH = [['pr', 'create'], ['pr', 'new'], ['pr', 'merge'], ['release', 'create'], ['repo', 'sync'], ['repo', 'create', '--push']];
const FORCE = /^(?:-[a-zA-Z]*f[a-zA-Z]*|--forc.*|\+.+)$/; // -f (alone or bundled), --force, --force-with-lease, --force-if-includes, +refspec

// Indexes in argv of the first two words after `gh`, skipping options and the value of -R/--repo.
function ghWords(argv) {
  const at = [];
  for (let i = 1; i < argv.length && at.length < 2; i++) {
    if (argv[i] === '-R' || argv[i] === '--repo') i++;
    else if (!argv[i].startsWith('-')) at.push(i);
  }
  return at;
}

const base = (w) => w.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
const inOrder = (words, seq) => { let k = 0; for (const w of words) if (w === seq[k] && ++k === seq.length) return true; return false; };

// A command the parser could not read (env --, sudo, ssh, xargs ...) fails closed when its own words run git or gh to publish.
function mentions(argv) {
  const words = argv.flatMap((a) => a.split(/\s+/)).filter(Boolean);
  return words.some((w, i) => {
    const rest = words.slice(i + 1);
    const prog = base(w);
    return (prog === 'git' && rest.some((x) => x === 'push' || /^alias\.[^=]*=.*push/i.test(x)))
      || (prog === 'gh' && GH.some((seq) => inOrder(rest, seq)))
      || (prog === 'xargs' && rest.some((x) => ['git', 'gh'].includes(base(x))));
  });
}

// argv[i] is plain text the shell runs as it stands: no variable or substitution, and in PowerShell not a ( ) expression.
const readable = (c, i) => c.literal[i] && !(c.shell === 'powershell' && c.argv[i].startsWith('('));

function gitHits(c, hits) {
  const { sub, rest } = gitArgs(c.argv);
  if (sub === undefined) return;
  const at = c.argv.length - rest.length - 1;
  if (!readable(c, at)) return void hits.add('unreadable');
  // `-c alias.<x>=<value naming push>` turns any later word into a push
  const aliases = [];
  for (let i = 1; i < at; i++) if (c.argv[i] === '-c' && /^alias\.[^=]*=.*push/i.test(c.argv[i + 1] ?? '')) aliases.push(c.argv[i + 1].replace(/^[^=]*=/, ''));
  if (sub === 'push' || (sub === 'subtree' && rest[0] === 'push') || aliases.length) {
    hits.add(rest.concat(aliases.flatMap((a) => a.split(/\s+/))).some((a) => FORCE.test(a)) ? 'force-push' : 'push');
  }
}

function ghHits(c, hits) {
  const [gi, ai] = ghWords(c.argv);
  if (gi === undefined) return;
  const group = c.argv[gi];
  const action = c.argv[ai];
  if (!readable(c, gi) || (['pr', 'repo', 'release'].includes(group) && ai !== undefined && !readable(c, ai))) return void hits.add('unreadable');
  if (group === 'pr' && (action === 'create' || action === 'new')) hits.add('pr-create');
  if (group === 'pr' && action === 'merge') hits.add('pr-merge');
  if (group === 'release' && action === 'create') hits.add('release-create');
  if (group === 'repo' && (action === 'sync' || (action === 'create' && c.argv.some((a) => a === '--push' || a.startsWith('--push='))))) hits.add('repo-push');
}

// shortcut: `--help` is not treated as safe (an option value could be spelled --help); upgrade if agents need `gh pr create --help`.
// `gh help pr create` and `git help push` are not publishing commands and pass.
function publishing(command, shell) {
  const parsed = parse(command, shell);
  const hits = new Set();
  for (const c of parsed.commands) {
    if (c.name === 'git') gitHits(c, hits);
    if (c.name === 'gh') ghHits(c, hits);
    if (c.unreadable && mentions(c.argv)) hits.add('unreadable');
  }
  return hits;
}

const memo = new WeakMap();
const rules = Object.entries(REASONS).map(([name, reason]) => ({
  name,
  hatchValid: HATCH[name] ?? ownerQuote,
  check: (ctx) => {
    if (!memo.has(ctx)) memo.set(ctx, publishing(typeof ctx.input.tool_input?.command === 'string' ? ctx.input.tool_input.command : '', ctx.input.tool_name === 'PowerShell' ? 'powershell' : 'sh'));
    if (!memo.get(ctx).has(name)) return null;
    return {
      verdict: 'deny',
      reason,
      recover: ctx.isMain
        ? `ask the owner; with their agreement the main thread may start the command with the line # kaizen-allow ${name}: "<the owner's words>", their own words in quotes${name === 'force-push' ? ', and the words must say force' : ''}.`
        : 'a subagent never publishes: ask the orchestrator, who asks the owner.',
    };
  },
}));

runGuard({ name: 'publish-guard', rules });
