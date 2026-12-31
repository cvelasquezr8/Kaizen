// How a hook starts git in a folder it did not make: git runs no command that the repository configures.
// Every caller starts git its own way (natively, inside WSL, with its own time limit) and takes the words and the variables from here.
// An option turns most of those commands off. None turns a filter off: git runs the clean or process filter of each file it reads
// from the work tree. So before it compares files, git is asked which filters there are, and each one that the repository itself
// defines is emptied by its name. Those of the user or of the system (Git LFS) stay.

// Windows looks for a program in the working folder of the child before PATH, so a git.exe in the folder would run. The process
// that starts it says not to: the environment of the child is not asked.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

// The words before the subcommand. A folder that only looks like a bare repository (a clone can carry one) is not read as one.
export const SAFE = ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'hook.post-index-change.enabled=false', 'log.showSignature=false',
  'safe.bareRepository=explicit'].flatMap((option) => ['-c', option]);
// A fetch runs what the repository configures.
export const SAFE_ENV = { GIT_NO_LAZY_FETCH: '1' };

// The WSLENV that takes those variables into WSL: a variable of a Windows process reaches Linux only when it is named there. The names
// it held stay; each of these is named once and with no flag, as a flag may keep it on this side.
export const wslEnv = (held) => [...(held ?? '').split(':').filter((name) => name && !Object.hasOwn(SAFE_ENV, name.split('/')[0])), ...Object.keys(SAFE_ENV)].join(':');

const COMPARES = new Set(['diff', 'status']); // they read the files of the work tree, through the filters, and look into submodules
// The `-c` words that still leave room for the rest of a command line of Windows (32767 characters).
const ROOM = 30000;

// The answer in the place of a git that is not started. Its readers cut the text at 200 characters.
const refusal = (filter) => ({
  status: 128,
  stdout: '',
  stderr: `fatal: the filter "${filter.slice('filter.'.length, 'filter.'.length + 60).replace(/\p{Cc}/gu, ' ')}" of this repository cannot be turned off (a "=", bytes not UTF-8, or too long): rename it`,
});

// { args } for git, the subcommand first, or { failed }, the result to take for git's: of a git that could not say which filters
// there are, or a refusal. `start(args)` runs git in the folder.
export function safeArgs(args, start) {
  const [sub, ...rest] = args;
  if (!COMPARES.has(sub)) return { args };
  // A submodule is told by its two commits: to show its files git would start a diff inside it, with what its repository configures.
  const words = [sub, '--ignore-submodules=dirty', ...(sub === 'diff' ? ['--no-ext-diff', '--no-textconv', '--submodule=short'] : []), ...rest];
  // A diff of the index alone reads no file of the work tree. After `--` a word is a path.
  const paths = rest.indexOf('--');
  if (sub === 'diff' && rest.slice(0, paths < 0 ? rest.length : paths).some((word) => word === '--cached' || word === '--staged')) return { args: words };
  const r = start(['config', '--null', '--show-scope', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$']);
  if (r.error || (r.status !== 0 && r.status !== 1)) return { failed: r };
  const fields = r.stdout.split('\0');
  const own = new Set();
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === 'local' || fields[i] === 'worktree') own.add(fields[i + 1].slice(0, fields[i + 1].lastIndexOf('.')));
  const off = [];
  for (const filter of own) {
    // `-c key=value` ends the key at the first `=`, and a byte that is not UTF-8 is not given back as it was.
    if (filter.includes('=') || filter.includes('\uFFFD')) return { failed: refusal(filter) };
    off.push(...['clean=', 'process=', 'required=false'].flatMap((option) => ['-c', `${filter}.${option}`]));
    if (off.join(' ').length > ROOM) return { failed: refusal(filter) };
  }
  return { args: [...off, ...words] };
}
