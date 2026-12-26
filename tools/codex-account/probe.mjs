// Asks a local `codex app-server` for the rate limits of the default Codex home and prints only what it found: the method
// that answered, the answer time, whether each window came and whether the count of reset credits is a number. It sends
// the initialisation and that one read, starts no model turn and prints no value from the answer. No dependencies; Node 20+.
//
// Usage: node tools/codex-account/probe.mjs   (KAIZEN_CODEX_BIN picks the codex binary, as in codex-audit)
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { commandFor, resolveBin } from '../codex-audit/codex-audit.mjs';

const METHOD = 'account/rateLimits/read';
// One limit for the whole run, from the start of the server.
const LIMIT_MS = 6000;
// The share of the limit the answer may take; the rest is for ending the server.
const ANSWER_SHARE = 5 / 6;

export const initializeMessage = () => ({ id: 1, method: 'initialize', params: { clientInfo: { name: 'kaizen-codex-account-probe', title: 'Kaizen Codex account probe', version: '1.0.0' } } });
export const initializedMessage = () => ({ method: 'initialized', params: {} });
export const rateLimitsMessage = () => ({ id: 2, method: METHOD });

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// Why a response cannot be used, or null when it can. Of an error only a whole-number code is kept: its text may name the
// account.
export function answerFailure(message) {
  if (message.error) return { cause: 'error-answer', ...(Number.isInteger(message.error.code) && { rpcCode: message.error.code }) };
  return isObject(message.result) ? null : { cause: 'bad-output' };
}

// The only reader of the answer: it keeps yes or no facts, so no value of the answer can reach the output.
// `message` is the response to the read, or undefined when none came.
export function readAnswer(message) {
  const result = message && !answerFailure(message) ? message.result : undefined;
  return {
    read: result ? 'ok' : message ? 'error' : 'none',
    windows: { primary: Boolean(result?.rateLimits?.primary), secondary: Boolean(result?.rateLimits?.secondary) },
    credits: Number.isFinite(result?.rateLimitResetCredits?.availableCount),
  };
}

// A window that did not come does not change the verdict.
const passed = (reading) => reading.read === 'ok' && reading.credits;

export const lastLine = (reading) => `CODEX ACCOUNT PROBE DONE ${passed(reading) ? 'verdict=ok read=ok credits=readable' : 'verdict=fail'} consume=not-called`;

// The second argument says how the run went: the method that answered, the answer time and, when the read gave no answer
// to use, the request that was waiting and the cause.
export function report(reading, { method, ms, stage, cause, exitCode, rpcCode }) {
  const yes = (b) => (b ? 'yes' : 'no');
  const code = (name, value) => (value === undefined ? '' : ` ${name}=${value}`);
  // Only a missing count fails an answer. When a window is missing from that answer too, that is the wider cause.
  const complete = reading.windows.primary && reading.windows.secondary;
  const failed = reading.read === 'ok'
    ? `reading=credits stage=read cause=${complete ? 'no-credits' : 'no-windows'}`
    : `reading=read stage=${stage} cause=${cause}${code('exit_code', exitCode)}${code('rpc_code', rpcCode)}`;
  return [
    `answered method=${method} ms=${ms}`,
    `credits number=${yes(reading.credits)}`,
    `windows primary=${yes(reading.windows.primary)} secondary=${yes(reading.windows.secondary)}`,
    ...(passed(reading) ? [] : [`failed ${failed}`]),
    lastLine(reading),
  ];
}

// Kills the server with all it started: the started program can be a script that runs the server as its own child.
function killTree(child) {
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    return;
  }
  // The helper is started by its full path, never by a bare name that the search path could give to another program.
  // Without the system folder there is no full path, so only the started process is killed.
  const system = process.env.SystemRoot || process.env.windir;
  if (!system) { child.kill(); return; }
  // Detached so that it finishes its work when the probe ends right after it.
  const taskkill = path.join(system, 'System32', 'taskkill.exe');
  spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', detached: true, windowsHide: true })
    .on('error', () => child.kill())
    .unref();
}

// Closes the server's input, waits half of the time left and then kills its process tree. Never waits past the deadline.
// 'yes' when it ended by itself, 'killed' when it ended after the kill, 'no' when it, or something that still holds its
// pipes, was left.
async function end(child, closed, deadline) {
  const within = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms), false);
    closed.then(() => { clearTimeout(timer); resolve(true); });
  });
  child.stdin.end();
  if (await within((deadline - Date.now()) / 2)) return 'yes';
  // A process that has exited is not killed: its id may be another process's by now.
  const running = child.exitCode === null && child.signalCode === null;
  if (running) killTree(child);
  if (await within(deadline - Date.now())) return running ? 'killed' : 'yes';
  child.stdout.destroy();
  child.unref();
  return 'no';
}

// Starts the server, sends the initialisation and the read, and ends the server, all within `limitMs`. Rejects only when
// it cannot be started. `env` is the environment of the server; without it the server gets that of this process.
export async function ask({ file, args }, limitMs = LIMIT_MS, { env } = {}) {
  const started = Date.now();
  // Its stderr is dropped: it may name the account. Outside Windows it leads its own group, so that all of it can be killed.
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32', env });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const answer = await new Promise((resolve, reject) => {
    let stage = 'initialize';
    const done = (method, failure, message) => { clearTimeout(timer); resolve({ method, message, ms: Date.now() - started, stage, ...failure }); };
    // No answer came: the server has ended, or it is still silent.
    const unanswered = () => done('none', child.exitCode === null && child.signalCode === null
      ? { cause: 'timeout' }
      : { cause: 'exit', exitCode: child.exitCode ?? 'signal' });
    const timer = setTimeout(unanswered, limitMs * ANSWER_SHARE);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.stdin.on('error', () => {});
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { /* left undefined, which is no response */ }
      if (!isObject(message)) return done('none', { cause: 'bad-output' });
      if (message.method) return; // a request or a notification of the server, not a response
      if (message.id === rateLimitsMessage().id) done(METHOD, answerFailure(message), message);
      else if (message.id === initializeMessage().id) {
        const failure = answerFailure(message);
        if (failure) done('initialize', failure, message);
        else { send(initializedMessage()); send(rateLimitsMessage()); stage = 'read'; }
      }
    });
    closed.then(unanswered);
    send(initializeMessage());
  });
  return { ...answer, pid: child.pid, ended: await end(child, closed, started + limitMs) };
}

// Of a failed start only the system code is kept: the text of the error can hold a local path.
export function spawnCause(error) {
  const code = error?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? `spawn_failed code=${code}` : 'spawn_failed';
}

export async function main(env = process.env) {
  const cannotRun = (cause) => { console.error(`codex-account probe: could not run: cause=${cause}`); return 1; };
  let cmd;
  try {
    const bin = resolveBin(env.KAIZEN_CODEX_BIN || 'codex', env);
    if (!bin) return cannotRun('not_found');
    cmd = commandFor(bin, ['app-server']);
  } catch {
    return cannotRun('bad_shim');
  }
  try {
    const outcome = await ask(cmd);
    console.log([`process pid=${outcome.pid} ended=${outcome.ended}`, ...report(readAnswer(outcome.message), outcome)].join('\n'));
    return 0;
  } catch (e) {
    return cannotRun(spawnCause(e));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  // Ends here, not when nothing is left to wait for: a process that was left, or one that holds its pipes, could keep the
  // probe alive. The empty writes return once the lines before them are out.
  process.stderr.write('', () => process.stdout.write('', () => process.exit(code)));
}
