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

test('a stopped worker returns a handoff block and the orchestrator relays it', () => {
  const worker = read('agents/worker.md');
  assert.match(worker, /^status: .*\bPARTIAL\b/m);
  assert.match(worker, /^handoff: none when the task is finished; else done .+; pending .+; checks .+\r?$/m);
  assert.match(worker, /^- Given a handoff block from an earlier run: rerun its checks first/m);
  assert.match(read('method/execution.md'), /A capped worker is relayed with its handoff block \(`executing-plans`, Turn-capped worker\)/);
  const skill = read('skills/executing-plans/SKILL.md');
  assert.match(skill, /^\*\*Turn-capped worker \(relay\)\.\*\*/m);
  assert.match(skill, /Route that block, or the block of any `PARTIAL` report: nothing pending and every check in the block passes -> handle it as `completed`; nothing pending but a check fails -> the `partial` row above; one step pending -> resume that agent with that step; more -> start a fresh worker/);
  assert.match(skill, /If that message fails or returns no handoff block, the fresh worker gets the brief, `git status --short` and `git diff --stat`/);
  assert.match(worker, /^PARTIAL means stopped before the task was finished .*Asked for the report after a turn cap: do no more work/m);
  assert.match(read('method/execution.md'), /A capped validator is rerun\./);
  assert.match(skill, /Never finish the work on the main thread\./);
});
