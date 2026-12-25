// Tests of the pure parts of the probe: no test starts a process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { initializeMessage, initializedMessage, lastLine, rateLimitsMessage, readAnswer, report } from './probe.mjs';

const OK_LINE = 'CODEX ACCOUNT PROBE DONE verdict=ok read=ok credits=readable consume=not-called';
const FAIL_LINE = 'CODEX ACCOUNT PROBE DONE verdict=fail consume=not-called';
const METHOD = 'account/rateLimits/read';

// An answer in the shape of the vendor source, with values that must never reach the output.
const PRIVATE = { accountId: 'acct-private-7f3a', email: 'someone@example.invalid', planType: 'plan-private-9c' };
const answer = (result = {}) => ({
  id: 2,
  result: {
    ...PRIVATE,
    rateLimits: { primary: { usedPercent: 41.25, windowDurationMins: 300, resetsAt: 1893456000 }, secondary: { usedPercent: 63.5, windowDurationMins: 10080, resetsAt: 1893999000 }, ...PRIVATE },
    rateLimitResetCredits: { availableCount: 37 },
    ...result,
  },
});

test('a reading with both windows and the count ends with the ok line', () => {
  const reading = readAnswer(answer());
  assert.deepEqual(reading, { read: 'ok', windows: { primary: true, secondary: true }, credits: true });
  assert.equal(lastLine(reading), OK_LINE);
  assert.deepEqual(report(reading, { method: METHOD, ms: 812 }), [
    `answered method=${METHOD} ms=812`,
    'credits number=yes',
    'windows primary=yes secondary=yes',
    OK_LINE,
  ]);
});

test('no answer or an error answer ends with the fail line, after the reading that failed', () => {
  for (const [message, method, reason] of [
    [undefined, 'none', 'no-answer'],
    [{ id: 2, error: { code: -32600, message: `refused for ${PRIVATE.email}` } }, METHOD, 'error-answer'],
  ]) {
    const reading = readAnswer(message);
    assert.equal(lastLine(reading), FAIL_LINE);
    assert.deepEqual(report(reading, { method, ms: 6004 }), [
      `answered method=${method} ms=6004`,
      'credits number=no',
      'windows primary=no secondary=no',
      `failed reading=read reason=${reason}`,
      FAIL_LINE,
    ]);
  }
});

test('a window that did not come is named and does not change the verdict', () => {
  const reading = readAnswer(answer({ rateLimits: { primary: { usedPercent: 0 }, secondary: null } }));
  assert.deepEqual(reading, { read: 'ok', windows: { primary: true, secondary: false }, credits: true });
  assert.deepEqual(report(reading, { method: METHOD, ms: 1 }).slice(-2), ['windows primary=yes secondary=no', OK_LINE]);
});

test('a reading without the credits count fails on the credits', () => {
  for (const rateLimitResetCredits of [undefined, null, {}, { availableCount: null }, { availableCount: '37' }]) {
    const reading = readAnswer(answer({ rateLimitResetCredits }));
    assert.deepEqual(reading, { read: 'ok', windows: { primary: true, secondary: true }, credits: false });
    assert.deepEqual(report(reading, { method: METHOD, ms: 90 }), [
      `answered method=${METHOD} ms=90`,
      'credits number=no',
      'windows primary=yes secondary=yes',
      'failed reading=credits reason=not-a-number',
      FAIL_LINE,
    ]);
  }
});

test('no_message_names_the_spend_call', () => {
  // Joined from parts so that this file does not name the call either. The plural, the field of the answer, is allowed.
  const spend = new RegExp(`${['rateLimitReset', 'Credit'].join('')}(?!s)`, 'i');
  const messages = [initializeMessage(), initializedMessage(), rateLimitsMessage()];
  assert.deepEqual(messages.map((m) => m?.method), ['initialize', 'initialized', METHOD]);
  assert.doesNotMatch(JSON.stringify(messages), spend);
  const folder = new URL('./', import.meta.url);
  const files = fs.readdirSync(folder);
  assert.ok(files.includes('probe.mjs'));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(new URL(file, folder), 'utf8'), spend, file);
});
