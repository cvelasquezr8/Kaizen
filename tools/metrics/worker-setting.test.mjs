import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkerSetting } from './worker-setting.mjs';

test('boundary: relaunch chain parses', () => {
  const ok = (...settings) => ({ ok: true, settings });
  assert.deepEqual(parseWorkerSetting('S1; worker sonnet/low; depends on M1'), ok('sonnet/low'));
  assert.deepEqual(parseWorkerSetting('S1; worker sonnet/low -> sonnet/high (worker-failed); risk high'), ok('sonnet/low', 'sonnet/high'));
  assert.deepEqual(parseWorkerSetting('`worker haiku/medium -> sonnet/xhigh (stalled) -> opus/max (timeout)`.'), ok('haiku/medium', 'sonnet/xhigh', 'opus/max'));
  assert.deepEqual(parseWorkerSetting('S1; worker fable/high.'), ok('fable/high'));
  // No token at all is not the same as a bad one.
  assert.equal(parseWorkerSetting('S1; worker; depends on M1'), null);
  assert.equal(parseWorkerSetting(''), null);
});

test('negative: unknown effort does not parse', () => {
  for (const detail of [
    'worker sonnet/ultra',
    'worker gpt/high',
    'worker sonnet/low -> sonnet/ultra (worker-failed)',
    // A relaunch with no event is not a link, and the chain must not be read without it.
    'worker sonnet/low -> sonnet/high',
  ]) assert.deepEqual(parseWorkerSetting(detail), { ok: false }, detail);
});

test('boundary: only the word worker with a known model or effort is the token, and a second one makes it unreadable', () => {
  const low = { ok: true, settings: ['sonnet/low'] };
  assert.deepEqual(parseWorkerSetting('edits worker tools/metrics; worker sonnet/low'), low);
  assert.deepEqual(parseWorkerSetting('worker sonnet/low; edits worker tools/metrics'), low);
  assert.deepEqual(parseWorkerSetting('non-worker sonnet/high; worker sonnet/low'), low);
  assert.equal(parseWorkerSetting('non-worker sonnet/low'), null);
  for (const detail of [
    'not worker sonnet/low but worker sonnet/high',
    'worker sonnet/low -> sonnet/high (worker-failed); worker sonnet/high',
    'worker sonnet/ultra; worker sonnet/low',
    'worker gpt/ultra',
  ]) assert.deepEqual(parseWorkerSetting(detail), { ok: false }, detail);
});

test('negative: a tail on the effort or an empty event does not parse', () => {
  for (const detail of [
    'worker sonnet/high.extra',
    'worker sonnet/high/low',
    'worker sonnet/low/high',
    'worker sonnet/low -> sonnet/high ()',
    'worker sonnet/low -> sonnet/high (  )',
  ]) assert.deepEqual(parseWorkerSetting(detail), { ok: false }, detail);
  // A sentence dot after the effort is not a tail.
  assert.deepEqual(parseWorkerSetting('worker sonnet/high.'), { ok: true, settings: ['sonnet/high'] });
});
