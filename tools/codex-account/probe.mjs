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
const LIMIT_MS = 6000;
// How long the server has to end after its input closes, and again after it is killed.
const END_MS = 2000;

export const initializeMessage = () => ({ id: 1, method: 'initialize', params: { clientInfo: { name: 'kaizen-codex-account-probe', title: 'Kaizen Codex account probe', version: '1.0.0' } } });
export const initializedMessage = () => ({ method: 'initialized', params: {} });
export const rateLimitsMessage = () => ({ id: 2, method: METHOD });

// The only reader of the answer: it keeps yes or no facts, so no value of the answer can reach the output.
// `message` is the response to the read, or undefined when none came.
export function readAnswer(message) {
  const result = message?.result;
  return {
    read: result ? 'ok' : message ? 'error' : 'none',
    windows: { primary: Boolean(result?.rateLimits?.primary), secondary: Boolean(result?.rateLimits?.secondary) },
    credits: Number.isFinite(result?.rateLimitResetCredits?.availableCount),
  };
}

// A window that did not come does not change the verdict.
const passed = (reading) => reading.read === 'ok' && reading.credits;

export const lastLine = (reading) => `CODEX ACCOUNT PROBE DONE ${passed(reading) ? 'verdict=ok read=ok credits=readable' : 'verdict=fail'} consume=not-called`;

export function report(reading, { method, ms }) {
  const yes = (b) => (b ? 'yes' : 'no');
  const failed = reading.read === 'ok' ? 'reading=credits reason=not-a-number' : `reading=read reason=${reading.read === 'error' ? 'error-answer' : 'no-answer'}`;
  return [
    `answered method=${method} ms=${ms}`,
    `credits number=${yes(reading.credits)}`,
    `windows primary=${yes(reading.windows.primary)} secondary=${yes(reading.windows.secondary)}`,
    ...(passed(reading) ? [] : [`failed ${failed}`]),
    lastLine(reading),
  ];
}

// Closes the server's input, then kills the started process by its own handle if it stays. True once it has exited and
// its output is closed, which also means that nothing it started still holds that output.
async function end(child, closed) {
  const within = () => new Promise((resolve) => {
    const timer = setTimeout(resolve, END_MS, false);
    closed.then(() => { clearTimeout(timer); resolve(true); });
  });
  child.stdin.end();
  if (await within()) return true;
  child.kill();
  if (await within()) return true;
  child.stdout.destroy();
  child.unref();
  return false;
}

// Starts the server, sends the initialisation and the read, and ends the server. Rejects only when it cannot be started.
async function ask(cmd) {
  const started = Date.now();
  // Its stderr is dropped: it may name the account.
  const child = spawn(cmd.file, cmd.args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const answer = await new Promise((resolve, reject) => {
    const done = (method, message) => { clearTimeout(timer); resolve({ method, message, ms: Date.now() - started }); };
    const timer = setTimeout(done, LIMIT_MS, 'none');
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.stdin.on('error', () => {});
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message || message.method) return; // a request or a notification of the server, not a response
      if (message.id === rateLimitsMessage().id) done(METHOD, message);
      else if (message.id === initializeMessage().id) {
        if (message.error) done('initialize', message);
        else { send(initializedMessage()); send(rateLimitsMessage()); }
      }
    });
    closed.then(() => done('none'));
    send(initializeMessage());
  });
  return { ...answer, pid: child.pid, ended: await end(child, closed) };
}

export async function main(env = process.env) {
  try {
    const bin = resolveBin(env.KAIZEN_CODEX_BIN || 'codex', env);
    if (!bin) throw new Error('codex not found');
    const { method, message, ms, pid, ended } = await ask(commandFor(bin, ['app-server']));
    console.log([`process pid=${pid} ended=${ended ? 'yes' : 'no'}`, ...report(readAnswer(message), { method, ms })].join('\n'));
    return 0;
  } catch (e) {
    console.error(`codex-account probe: could not run: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
