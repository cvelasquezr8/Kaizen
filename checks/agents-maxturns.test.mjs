import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The caps in the agent files and the numbers method/execution.md states must not drift apart.
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const turns = (p) => {
  const fm = read(p).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)[1];
  const m = fm.match(/^maxTurns:[ \t]+(\d+)[ \t]*\r?$/m);
  assert.ok(m, `${p}: maxTurns missing or not an integer`);
  return Number(m[1]);
};

test('worker and validator declare integer maxTurns matching method/execution.md and the catalog', () => {
  const w = turns('agents/worker.md');
  const v = turns('agents/validator.md');
  assert.ok(w > 0 && v > 0);
  assert.match(read('method/execution.md'), new RegExp(`\`worker\` ${w}, \`validator\` ${v}`));
  const catalog = read('catalog/agents.md');
  assert.match(catalog, new RegExp(`subagent_type \`worker\` \\([^)]*maxTurns ${w}[;)]`));
  assert.match(catalog, new RegExp(`subagent_type \`validator\` \\([^)]*maxTurns ${v}[;)]`));
});
