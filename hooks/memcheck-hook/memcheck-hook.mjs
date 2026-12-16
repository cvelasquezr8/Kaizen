#!/usr/bin/env node
// class: advisory - fails open by design: a failed memory check must never block work.
// PreToolUse hook: check free memory before heavy work (a subagent launch, a test run, a build) and deny the call
// when memory is low, so the machine is not pushed over its limit. It never kills anything: leftover orphan processes
// are listed (name, PID, MB) in the deny reason and the list is saved for `memcheck.mjs --kill`.
// Usage (hook command): node memcheck-hook.mjs [--need <GB>]   (default 6)
// Any failure of the hook itself (bad input, a measurement error, running out of time) exits 0 with a message on
// stderr: it never blocks work on its own error. The whole run is one 25 s budget: every command gets
// min(10 s, time left), and a step that would start with no time left fails open.
// Every call leaves one run line (logs/runs.jsonl under the guard home, through logRun) when the process ends, whatever the
// verdict, so a hook that stays silent still shows it ran. A line that cannot be written is noted on stderr and changes nothing.
// KAIZEN_MEMCHECK_DEADLINE_MS overrides the 25 s budget; it exists for tests only.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { logRun } from '../lib/guard-core.mjs';
import { measure, recordListing } from '../../tools/memcheck/memcheck.mjs';

const HEAVY = [
  /\b(jest|vitest|tsc|playwright)\b/,
  /\b(npm|pnpm|yarn)\s+(run\s+)?(test|build)\b/,
  /\bnode\s+--test\b/,
];
const deadline = Date.now() + (/^\d+$/.test(process.env.KAIZEN_MEMCHECK_DEADLINE_MS ?? '') ? Number(process.env.KAIZEN_MEMCHECK_DEADLINE_MS) : 25000);

let input;
process.on('exit', () => logRun('memcheck-hook', { session: input?.session_id, toolUseId: typeof input?.tool_use_id === 'string' ? input.tool_use_id : null, ms: Math.round(performance.now()) }));

const need = process.argv[2] === '--need' ? process.argv[3] : '6';
if (!/^\d+(\.\d+)?$/.test(need ?? '')) {
  console.error('memcheck-hook: usage: memcheck-hook.mjs [--need <GB>]');
  process.exit(0);
}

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
  const r = measure(needGb, deadline);
  if (r.ok) process.exit(0);
  const top = r.top.slice(0, 5).map((p) => `${p.name} (pid ${p.pid}, ${p.mb} MB)`).join(', ');
  let orphans = '';
  if (r.orphans.length) {
    try {
      recordListing(r.orphans);
      const list = r.orphans.slice(0, 10).map((p) => `${p.name} (pid ${p.pid}, ${p.mb} MB)`).join(', ');
      orphans = ` Orphan candidates (processes whose parent is gone; nothing was killed): ${list}. If you are sure they are leftovers of a dead session, run \`node ${fileURLToPath(new URL('../../tools/memcheck/memcheck.mjs', import.meta.url))} --kill <pid>,<pid>\`.`;
    } catch (e) {
      console.error(`memcheck-hook: cannot save the orphan listing: ${e.message}`);
    }
  }
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Memory is low: ${r.freeGb} GB free (${r.measure}), this work needs ${needGb} GB. Heaviest processes: ${top}.${orphans} Do not start it. Tell the owner the free memory and the heaviest processes, and wait; do not kill anything that is not a listed orphan.`,
    },
  }));
} catch (e) {
  console.error(`memcheck-hook: measurement failed, not blocking: ${e.message}`);
}
