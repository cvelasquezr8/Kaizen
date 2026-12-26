// Reads from a local `codex app-server` how many free reset credits one Codex home has. It sends the initialisation and the
// one read of the rate limits, starts no model turn and spends nothing. Of the answer it keeps only that count and whether
// each window came: no other value can reach a caller. No dependencies; Node 20+.
//
// Usage: node tools/codex-account/codex-account.mjs read --home <dir>   (KAIZEN_CODEX_BIN picks the codex binary)
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { commandFor, resolveBin } from '../codex-audit/codex-audit.mjs';
import { ask, readAnswer, spawnCause } from './probe.mjs';

// One limit for the whole run, from the start of the server.
const LIMIT_MS = 3000;

// A failed read. `cause` is a fixed word and the codes are whole numbers, so nothing of the server can travel with it.
const failure = ({ cause, exitCode, rpcCode }) => Object.assign(new Error('codex read failed'), { cause, exitCode, rpcCode });

// The environment of the server: that of the caller with the home it has to read. On Windows a name is one whatever its
// case, so another spelling is dropped too: the server would get either of the two.
function serverEnv(env, home) {
  const name = (key) => (process.platform === 'win32' ? key.toUpperCase() : key);
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => name(key) !== 'CODEX_HOME')), CODEX_HOME: home };
}

function serverCommand(env) {
  let bin;
  try {
    bin = resolveBin(env.KAIZEN_CODEX_BIN || 'codex', env);
    if (bin) return commandFor(bin, ['app-server']);
  } catch {
    throw failure({ cause: 'bad_shim' });
  }
  throw failure({ cause: 'not_found' });
}

/**
 * The reset credits of the Codex home `home`, as { windows: { primary, secondary }, resetCredits }: `windows` says whether
 * each window came, `resetCredits` is a whole number of 0 or more, or null when the answer names none. Rejects with an
 * error whose `cause` is the word of what went wrong. A home that is no folder starts nothing and is not created.
 */
export async function readCredits(home, { limitMs = LIMIT_MS, env = process.env } = {}) {
  const isFolder = await fs.promises.stat(home).then((stats) => stats.isDirectory(), () => false);
  if (!isFolder) throw failure({ cause: 'bad_home' });
  const command = serverCommand(env);
  let outcome;
  try {
    outcome = await ask(command, limitMs, { env: serverEnv(env, home) });
  } catch (e) {
    throw failure({ cause: spawnCause(e) });
  }
  if (outcome.cause) throw failure(outcome);
  const count = outcome.message.result.rateLimitResetCredits?.availableCount;
  return { windows: readAnswer(outcome.message).windows, resetCredits: Number.isInteger(count) && count >= 0 ? count : null };
}

// The home of the command line, or the fixed words for what is wrong with it. What was typed is never repeated.
function parse([command, option, home, ...rest]) {
  if (command === undefined) return { wrong: 'no command given' };
  if (command !== 'read') return { wrong: 'unknown command' };
  if (option === undefined) return { wrong: 'no home given' };
  if (option !== '--home' || rest.length) return { wrong: 'unknown option' };
  return home ? { home } : { wrong: 'no value for --home' };
}

async function main(argv) {
  const { home, wrong } = parse(argv);
  if (wrong) {
    process.stderr.write(`codex-account: ${wrong}\n`);
    return 1;
  }
  try {
    process.stdout.write(`${JSON.stringify({ schema: 1, ...await readCredits(home) })}\n`);
    return 0;
  } catch ({ cause, exitCode, rpcCode }) {
    const code = (name, value) => (value === undefined ? '' : ` ${name}=${value}`);
    process.stderr.write(`codex-account: read failed cause=${cause}${code('exit_code', exitCode)}${code('rpc_code', rpcCode)}\n`);
    return 1;
  }
}

// Whether this file is the program that was started. The two paths are compared by where they lead: a link, a long-path
// prefix or a host name typed in another case spells the same file differently, and the command would then do nothing.
function isProgram(started) {
  if (!started) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync.native(started) === fs.realpathSync.native(self);
  } catch {
    return started === self;
  }
}

if (isProgram(process.argv[1])) {
  const code = await main(process.argv.slice(2));
  // Ends here, not when nothing is left to wait for: a process that was left, or one that holds its pipes, could keep the
  // command alive. The empty writes return once the text before them is out.
  process.stderr.write('', () => process.stdout.write('', () => process.exit(code)));
}
