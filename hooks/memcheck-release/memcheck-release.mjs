#!/usr/bin/env node
// class: advisory - fails open by design: ending a lease is bookkeeping, and an error here must never disturb a tool call.
// PostToolUse and PostToolUseFailure hook: when a heavy foreground command (or any call the memcheck-hook admitted) ends, release the
// lease of that tool call from the machine-wide RAM queue so the next waiter can be admitted. Subagent launches hold no lease (the
// memcheck-hook released them at admission), so for them this finds nothing. A background command keeps its lease until its owner
// process dies or its ttl runs out; it is never released here.
// Silent: no output on any path. Exit 0 always; a problem is one stderr line. Every call leaves a run line (logs/runs.jsonl) with how
// many tickets it released.
import fs from 'node:fs';
import { logRun } from '../lib/guard-core.mjs';
import { release } from '../../tools/memcheck/ramqueue.mjs';

let input;
let released = 0;
process.on('exit', () => logRun('memcheck-release', {
  session: input?.session_id,
  toolUseId: typeof input?.tool_use_id === 'string' ? input.tool_use_id : null,
  ms: Math.round(performance.now()),
  released,
}));

try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  console.error(`memcheck-release: cannot read the hook input: ${e.message}`);
  process.exit(0);
}

// The ticket knows whether it is a background one; the input says so too, so a background call is skipped even before the queue is read.
if (input.tool_input?.run_in_background === true || typeof input.tool_use_id !== 'string' || !input.tool_use_id) process.exit(0);

try {
  released = release(input.tool_use_id);
} catch (e) {
  console.error(`memcheck-release: RAM queue unavailable, nothing released: ${e.message}`);
}
process.exit(0);
