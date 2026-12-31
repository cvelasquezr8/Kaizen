// How a hook starts git in a folder it did not make: git runs no command that the repository configures.
// Every caller starts git its own way (natively, inside WSL, with its own time limit) and takes the words and the variables from here.
// An option turns most of those commands off. None turns a filter off: git runs the clean or process filter of each file it reads
// from the work tree. So before it compares files, git is asked which filters there are, and each one that the repository itself
// defines is emptied by its name. Those of the user or of the system (Git LFS) stay, and so does one that the repository repeats word
// for word (`git lfs install --local`). Git LFS starts the programs that `lfs.extension.*` names: when the repository holds such a key
// every filter is emptied, as a filter does not say whether it ends in Git LFS. Inside WSL none of this was tried on a real
// distribution: that the name of a filter comes back from there, and goes out to it, as it was written is not proven.

// Windows looks for a program in the working folder of the child before PATH, so a git.exe in the folder would run. The process
// that starts it says not to: the environment of the child is not asked.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

// The words before the subcommand. A folder that only looks like a bare repository (a clone can carry one) is not read as one.
const words = (nowhere) => ['core.fsmonitor=false', `core.hooksPath=${nowhere}`, 'hook.post-index-change.enabled=false', 'log.showSignature=false',
  'safe.bareRepository=explicit'].flatMap((option) => ['-c', option]);
// The words for a git inside WSL, and for one that starts here. On Windows `/dev/null` is no device: git looks for a folder of that name on
// the drive, and Git LFS, which writes its hooks each time it runs, makes one in the work tree.
export const SAFE_LINUX = words('/dev/null');
export const SAFE = process.platform === 'win32' ? words('//./NUL') : SAFE_LINUX;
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
  why: 'filter-refused',
  status: 128,
  stdout: '',
  stderr: `fatal: the filter "${filter.slice('filter.'.length, 'filter.'.length + 60).replace(/\p{Cc}/gu, ' ')}" of this repository cannot be turned off (a "=", a quote or a "\\" in it, bytes not UTF-8, or too long): rename it`,
});

// { args, off } for git, the subcommand first (off: a filter is emptied, so the files are read as they are in the work tree), or { failed },
// the result to take for git's: of a git that could not say which filters there are, or a refusal (why: a fixed word for its cause).
// `start(args)` runs git in the folder.
export function safeArgs(args, start) {
  const [sub, ...rest] = args;
  if (!COMPARES.has(sub)) return { args };
  // A submodule is told by its two commits: to show its files git would start a diff inside it, with what its repository configures.
  const compare = [sub, '--ignore-submodules=dirty', ...(sub === 'diff' ? ['--no-ext-diff', '--no-textconv', '--submodule=short'] : []), ...rest];
  // A diff of the index alone reads no file of the work tree. After `--` a word is a path.
  const paths = rest.indexOf('--');
  if (sub === 'diff' && rest.slice(0, paths < 0 ? rest.length : paths).some((word) => word === '--cached' || word === '--staged')) return { args: compare };
  // The names are chosen here: on Linux the `.` of a pattern does not match a byte that is not UTF-8.
  const r = start(['config', '--null', '--show-scope', '--get-regexp', '^(filter|lfs)[.]']);
  if (r.error || (r.status !== 0 && r.status !== 1)) return { failed: r };
  const fields = r.stdout.split('\0');
  const own = new Set(); // each one `<key>\n<command>`
  const outer = new Set();
  let extended = false;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const mine = fields[i] === 'local' || fields[i] === 'worktree';
    const key = fields[i + 1].split('\n', 1)[0];
    if (/^filter\..*\.(?:clean|process)$/s.test(key)) (mine ? own : outer).add(fields[i + 1]);
    else if (mine && /^lfs\.extension\./i.test(key)) extended = true;
  }
  const emptied = extended ? [...own, ...outer] : [...own].filter((entry) => !outer.has(entry));
  const off = [];
  const filters = new Set(emptied.map((entry) => entry.split('\n', 1)[0].replace(/\.[a-z]+$/, '')));
  for (const filter of filters) {
    // `-c key=value` ends the key at the first `=`, a byte that is not UTF-8 is not given back as it was, and a quote or a backslash
    // may not come whole through the command line of wsl.exe.
    if (/[="\\\uFFFD]/.test(filter)) return { failed: refusal(filter) };
    off.push(...['clean=', 'process=', 'required=false'].flatMap((option) => ['-c', `${filter}.${option}`]));
    if (off.join(' ').length > ROOM) return { failed: refusal(filter) };
  }
  return { args: [...off, ...compare], off: off.length > 0 };
}
