import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./codex-audit.mjs', import.meta.url));
const promptPath = fileURLToPath(new URL('./auditor-prompt.md', import.meta.url));

// The fake codex is a Node script. The wrapper runs a .js/.mjs KAIZEN_CODEX_BIN with the current node, so the same
// fake works on Windows and macOS without a .cmd shim. It appends one JSON line per call (CODEX_HOME and argv) to
// FAKE_LOG and behaves by mode: FAKE_DEFAULT when CODEX_HOME is unset, FAKE_SECOND when it is set.
const FAKE = [
  "import fs from 'node:fs';",
  "const mode = process.env.CODEX_HOME ? process.env.FAKE_SECOND : process.env.FAKE_DEFAULT;",
  "fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ home: process.env.CODEX_HOME ?? null, argv: process.argv.slice(2) }) + '\\n');",
  "if (mode === 'ok') { console.log('fake out'); console.error('fake err'); process.exit(0); }",
  "if (mode === 'quota') { console.error(\"ERROR: You've hit your usage limit.\"); process.exit(1); }",
  "if (mode === 'echo') { console.log('user: audit how we handle the usage limit error'); console.error('ERROR: network down'); process.exit(1); }",
  "console.error('ERROR: network down'); process.exit(7);",
].join('\n');

let tmp;
let fake;
let log;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-audit-test-'));
  fake = path.join(tmp, 'fake-codex.mjs');
  log = path.join(tmp, 'calls.jsonl');
  fs.writeFileSync(fake, FAKE);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const secondHome = () => path.join(tmp, 'second-home');

// Runs the wrapper with the fake codex. Never inherits a real CODEX_HOME or second-home setting.
function run({ first, second, secondHome: sh, bin = fake, args = ['-s', 'read-only', 'brief text'] }) {
  fs.writeFileSync(log, '');
  const env = { ...process.env, KAIZEN_CODEX_BIN: bin, FAKE_LOG: log, FAKE_DEFAULT: first, FAKE_SECOND: second ?? 'ok' };
  delete env.CODEX_HOME;
  delete env.KAIZEN_CODEX_SECOND_HOME;
  if (sh) env.KAIZEN_CODEX_SECOND_HOME = sh;
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const lines = r.stderr.split(/\r?\n/).filter(Boolean);
  return { r, calls, lines, last: lines.at(-1), fallbackLines: lines.filter((l) => l.startsWith('codex-audit: FALLBACK')) };
}

test('first account succeeds: exit 0, account=default, one call on the default home, output streamed', () => {
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=default');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(r.stdout.trim(), 'fake out');
  assert.match(r.stderr, /fake err/);
});

test('first out of quota, second configured and succeeds: account=second on the second home', () => {
  const { r, calls, last, fallbackLines } = run({ first: 'quota', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=second');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].home, null);
  assert.equal(calls[1].home, secondHome());
  assert.deepEqual(fallbackLines, []);
});

test('first out of quota and no second home: exit 3, FALLBACK claude-validator quota-exhausted, prompt path printed', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'quota' });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK claude-validator quota-exhausted']);
  assert.ok(lines.some((l) => l.includes(promptPath)), r.stderr);
  assert.ok(fs.existsSync(promptPath));
  assert.doesNotMatch(r.stderr, /account=/);
});

test('both accounts out of quota: exit 3, quota-exhausted, exactly two calls', () => {
  const { r, calls, fallbackLines } = run({ first: 'quota', second: 'quota', secondHome: secondHome() });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].home, secondHome());
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK claude-validator quota-exhausted']);
});

test('codex missing: exit 3, FALLBACK claude-validator codex-missing, no call', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'ok', bin: path.join(tmp, 'does-not-exist', 'codex') });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 0);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK claude-validator codex-missing']);
  assert.ok(lines.some((l) => l.includes(promptPath)), r.stderr);
});

test('non-quota failure on the first account: its exit code passes through, no second call, no fallback', () => {
  const { r, calls, fallbackLines } = run({ first: 'err', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, []);
  assert.doesNotMatch(r.stderr, /account=/);
});

test('quota words echoed outside an ERROR line do not trigger the second account', () => {
  const { r, calls, fallbackLines } = run({ first: 'echo', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, []);
});

test('non-quota failure on the second account passes its exit code through', () => {
  const { r, calls, fallbackLines } = run({ first: 'quota', second: 'err', secondHome: secondHome() });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(calls.length, 2);
  assert.deepEqual(fallbackLines, []);
});

test('arguments reach codex unchanged, including a quoted brief with spaces', () => {
  const args = ['-s', 'read-only', '-C', 'work space/repo', '--skip-git-repo-check', '-o', 'rep.md', 'audit "this" diff; it has  two  spaces & more'];
  const { r, calls } = run({ first: 'ok', args });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls[0].argv, ['exec', ...args]);
});

test('no arguments: exit 2 with usage, codex never called', () => {
  const { r, calls } = run({ first: 'ok', args: [] });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: node codex-audit\.mjs/);
  assert.equal(calls.length, 0);
});
