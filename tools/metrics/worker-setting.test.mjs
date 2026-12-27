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
