// A stand-in for `codex app-server`, so that no test of the probe starts the real program. It plays one scripted
// behaviour on its standard input and output.
//
// Usage: node fake-app-server.mjs <behaviour> [folder]   With a folder it writes there the lines it received, its process
// id, the id of the child it started and the home it was pointed at with the mark of its environment.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const [behaviour, folder] = process.argv.slice(2);
// Every process here ends by itself after this long, so that a broken run leaves nothing behind.
const LIFE_MS = 20000;
// A server text that no line of the probe may repeat.
const SERVER_TEXT = `refused for ${['someone', 'example.invalid'].join('@')}`;

const keep = (name, text) => { if (folder) fs.appendFileSync(path.join(folder, name), text); };
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const limits = { rateLimits: { primary: { usedPercent: 1 }, secondary: { usedPercent: 2 } }, rateLimitResetCredits: { availableCount: 3 } };
// Answers that differ from the usual one only in what they say of the reset credits.
const answers = {
  'two-credits': { ...limits, rateLimitResetCredits: { availableCount: 2 } },
  'no-credits-left': { ...limits, rateLimitResetCredits: { availableCount: 0 } },
  'odd-credits': { ...limits, rateLimitResetCredits: { availableCount: '2' } },
  'negative-credits': { ...limits, rateLimitResetCredits: { availableCount: -1 } },
  'fraction-credits': { ...limits, rateLimitResetCredits: { availableCount: 1.5 } },
  'no-credits-object': { rateLimits: { primary: limits.rateLimits.primary } },
};
const stay = () => setTimeout(() => {}, LIFE_MS);
// A child that holds the pipes of this server open.
const startHolder = (detached) => {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${LIFE_MS})`], { stdio: ['inherit', 'inherit', 'ignore'], detached, windowsHide: true });
  keep('holder.pid', String(child.pid));
  child.unref();
};

if (behaviour !== 'start-holder') {
  keep('server.pid', String(process.pid));
  keep('environment.json', JSON.stringify({ codexHome: process.env.CODEX_HOME, mark: process.env.STAND_IN_MARK }));
}
if (['silent', 'good-then-stays', 'good-then-stays-with-child', 'leaves-holder'].includes(behaviour)) stay();
// On Windows the child is found through its parent while that one runs, and has to be detached to outlive it. Elsewhere
// it has to stay in the group of its parent to be part of the same tree.
if (behaviour === 'good-then-stays-with-child') startHolder(process.platform === 'win32');
// A server that never reads, and whose pipes are also held by a process that a kill of its tree cannot find, because the
// process that started that one has ended.
if (behaviour === 'leaves-holder') spawn(process.execPath, [fileURLToPath(import.meta.url), 'start-holder', folder], { stdio: 'inherit', windowsHide: true });
if (behaviour === 'start-holder') { startHolder(true); process.exit(0); }

if (behaviour !== 'leaves-holder') readline.createInterface({ input: process.stdin }).on('line', (line) => {
  keep('received.jsonl', `${line}\n`);
  const { id, method } = JSON.parse(line);
  if (behaviour === 'silent' || method === 'initialized') return;
  if (method === 'initialize') {
    if (behaviour === 'exit-at-initialize') process.exit(2);
    if (behaviour === 'not-json') process.stdout.write(`${SERVER_TEXT}\n`);
    else send({ id, result: {} });
    return;
  }
  if (behaviour === 'exit-at-read') process.exit(1);
  if (behaviour === 'error-at-read') send({ id, error: { code: -32601, message: SERVER_TEXT, data: SERVER_TEXT } });
  else send({ id, result: answers[behaviour] ?? limits });
});
