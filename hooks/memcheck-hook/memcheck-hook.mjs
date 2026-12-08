#!/usr/bin/env node
// class: advisory - fails open by design: a failed memory check must never block work.
// PreToolUse hook: check free memory before heavy work (a subagent launch, a test run, a build) and deny the call
// when memory is low, so the machine is not pushed over its limit. Leftover orphan processes are cleaned first.
// Usage (hook command): node memcheck-hook.mjs [--need <GB>]   (default 6)
// Any failure of the hook itself (bad input, a measurement error, running out of time) exits 0 with a message on
// stderr: it never blocks work on its own error. The whole run is one 25 s budget: every command gets
// min(10 s, time left), and a step that would start with no time left fails open.
// KAIZEN_MEMCHECK_DEADLINE_MS overrides the 25 s budget; it exists for tests only.
import fs from 'node:fs';
import { measure, killOrphans } from '../../tools/memcheck/memcheck.mjs';

const HEAVY = [
  /\b(jest|vitest|tsc|playwright)\b/,
  /\b(npm|pnpm|yarn)\s+(run\s+)?(test|build)\b/,
  /\bnode\s+--test\b/,
];
const deadline = Date.now() + (/^\d+$/.test(process.env.KAIZEN_MEMCHECK_DEADLINE_MS ?? '') ? Number(process.env.KAIZEN_MEMCHECK_DEADLINE_MS) : 25000);

const need = process.argv[2] === '--need' ? process.argv[3] : '6';
if (!/^\d+(\.\d+)?$/.test(need ?? '')) {
  console.error('memcheck-hook: usage: memcheck-hook.mjs [--need <GB>]');
  process.exit(0);
}

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  console.error(`memcheck-hook: cannot read the hook input: ${e.message}`);
  process.exit(0);
}

const isHeavy = input.tool_name === 'Agent' || input.tool_name === 'Task'
  || (input.tool_name === 'Bash' && HEAVY.some((re) => re.test(String(input.tool_input?.command ?? ''))));
if (!isHeavy) process.exit(0);

try {
  const needGb = Number(need);
  let r = measure(needGb, deadline);
  if (!r.ok) {
    if (r.orphans.length) await killOrphans(r.orphans, deadline);
    if (Date.now() >= deadline) {
      console.error('memcheck-hook: out of time for a second measurement, not blocking');
      process.exit(0);
    }
    r = measure(needGb, deadline);
  }
  if (r.ok) process.exit(0);
  const top = r.top.slice(0, 5).map((p) => `${p.name} (pid ${p.pid}, ${p.mb} MB)`).join(', ');
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Memory is low: ${r.freeGb} GB free (${r.measure}), this work needs ${needGb} GB. Heaviest processes: ${top}. Do not start it. Tell the owner the free memory and the heaviest processes, and wait; do not kill anything that is not an orphan.`,
    },
  }));
} catch (e) {
  console.error(`memcheck-hook: measurement failed, not blocking: ${e.message}`);
}
