import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CONTEXT_LIMIT, WINDOWS } from './usage-limits.mjs';

test('handoff: the limits of the code are the ones method/runtime.md states', () => {
  const method = fs.readFileSync(new URL('../../method/runtime.md', import.meta.url), 'utf8');
  const context = method.match(/^Context limit: (\d+)k tokens/m);
  assert.equal(CONTEXT_LIMIT, Number(context?.[1]) * 1000);
  const quota = method.split(/^## /m).find((part) => part.startsWith('Quota'));
  const [, fiveHour, weekly] = quota.match(/stops at (\d+)% of the 5-hour quota or (\d+)% of the weekly quota/) ?? [];
  assert.deepEqual(WINDOWS.map((w) => [w.key, w.limit]), [['five_hour', Number(fiveHour)], ['seven_day', Number(weekly)]]);
});
