#!/usr/bin/env node
// class: advisory - fails open by design: it only wakes the model on a stall, so a failure of the hook must never block work.
// PostToolUse hook on Agent launches: when a subagent was started in the background, watch its transcript until it
// finishes or stalls. Register it with asyncRewake so it runs in the background and wakes the model only on exit 2.
// A background worker that hangs never reports by itself; this replaces starting a watchdog by hand.
// Exit: 0 worker finished, or not a background launch, or the hook could not do its job (message on stderr).
// 2 worker stalled, or the transcript never appeared so the worker cannot be monitored (that case is worded
// "monitoring unavailable", never STALLED, because nothing is known about the worker).
// KAIZEN_WATCHDOG_STALL, KAIZEN_WATCHDOG_EVERY and KAIZEN_WATCHDOG_WAIT (seconds) override the 300 s stall window,
// the 60 s check interval and the 60 s wait for the transcript; they exist for tests only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { watch } from '../../tools/watchdog/watchdog.mjs';

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  console.error(`watchdog-auto-start: cannot read the hook input: ${e.message}`);
  process.exit(0);
}

let response = input.tool_response;
if (typeof response === 'string') {
  try { response = JSON.parse(response); } catch { response = null; }
}
if (response?.status !== 'async_launched') process.exit(0);

// The id comes from tool output: accept only plain id characters so it cannot point outside the subagents folder.
const { agentId } = response;
if (!/^[\w-]+$/.test(agentId ?? '') || !input.transcript_path || !input.session_id) {
  console.error('watchdog-auto-start: launch response has no usable agent id, session id or transcript path');
  process.exit(0);
}
const file = path.resolve(path.dirname(input.transcript_path), input.session_id, 'subagents', `agent-${agentId}.jsonl`);
const manual = `node "${fileURLToPath(new URL('../../tools/watchdog/watchdog.mjs', import.meta.url))}" "${file}"`;

const seconds = (name, fallback) => (/^\d+(\.\d+)?$/.test(process.env[name] ?? '') ? Number(process.env[name]) : fallback);
const r = await watch(file, {
  stallSec: seconds('KAIZEN_WATCHDOG_STALL', 300),
  everySec: seconds('KAIZEN_WATCHDOG_EVERY', 60),
  waitSec: seconds('KAIZEN_WATCHDOG_WAIT', 60),
});

if (r.status === 'stalled') {
  console.error(`${r.message}\nagent ${agentId} (${file}) looks stalled. Do one status check; if it advanced, start the watchdog again as a background job: ${manual}; if it did not advance, stop the agent and relaunch it telling it to resume from files already written.`);
  process.exit(2);
}
if (r.status === 'missing') {
  console.error(`monitoring unavailable for agent ${agentId}: ${file} not found. Start the watchdog by hand as a background job: ${manual}, or do one status check.`);
  process.exit(2);
}
process.exit(0);
