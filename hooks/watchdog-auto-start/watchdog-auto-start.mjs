#!/usr/bin/env node
// class: advisory - fails open by design: it only wakes the model on a stall, a missing transcript or pending background commands, so a failure of the hook must never block work.
// PostToolUse hook on Agent launches: when a subagent was started in the background, watch its transcript until it
// finishes or stalls. Register it with asyncRewake so it runs in the background and wakes the model only on exit 2.
// A background worker that hangs never reports by itself; this replaces starting a watchdog by hand.
// Exit: 0 worker finished with no background command left pending, or not a background launch, or the hook could not
// do its job (message on stderr).
// 2 worker stalled, or the transcript never appeared so the worker cannot be monitored (that case is worded
// "monitoring unavailable", never STALLED, because nothing is known about the worker), or the worker finished while a
// command it moved to the background never reported (nobody is woken when that command ends).
// KAIZEN_WATCHDOG_STALL, KAIZEN_WATCHDOG_EVERY and KAIZEN_WATCHDOG_WAIT (seconds) override the 300 s stall window,
// the 60 s check interval and the 60 s wait for the transcript; they exist for tests only.
// Once the input is read, every exit leaves one run line (logs/runs.jsonl under the guard home, through logRun) with the exit
// code and the agent id (null when the launch is not a background one or the id is unusable). A line that cannot be written
// is noted on stderr and changes neither the exit code nor the message.
// A launch that passes validation also leaves a start line (phase "start", no exit) before the watch begins.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logRun } from '../lib/guard-core.mjs';
import { watch } from '../../tools/watchdog/watchdog.mjs';

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  console.error(`watchdog-auto-start: cannot read the hook input: ${e.message}`);
  process.exit(0);
}

let agent = null;
process.on('exit', (exit) => logRun('watchdog-auto-start', { session: input.session_id, toolUseId: typeof input.tool_use_id === 'string' ? input.tool_use_id : null, ms: Math.round(performance.now()), agent, exit }));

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
agent = agentId;
// The exit line is written only when the hook ends, after the agent finishes: this one lets a liveness check made while the agent still works see the launch.
logRun('watchdog-auto-start', { session: input.session_id, toolUseId: typeof input.tool_use_id === 'string' ? input.tool_use_id : null, ms: Math.round(performance.now()), agent, phase: 'start' });
const file = path.resolve(path.dirname(input.transcript_path), input.session_id, 'subagents', `agent-${agentId}.jsonl`);
const manual = `node "${fileURLToPath(new URL('../../tools/watchdog/watchdog.mjs', import.meta.url))}" "${file}"`;

// Background commands the finished agent launched with no completion notification and no TaskStop anywhere in the
// transcript. A tool_result counts as a launch only when its output path is in this session's task folder
// (<...>/<session id>/tasks/<id>.output), so output that merely quotes an announcement is ignored. Fails open: an
// unreadable transcript counts as nothing pending.
const escape = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function pendingBackground(file, sessionId) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const launched = new Map();
    for (const line of text.split('\n')) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o?.type !== 'user' || !Array.isArray(o.message?.content)) continue;
      for (const item of o.message.content) {
        if (item?.type !== 'tool_result') continue;
        const body = Array.isArray(item.content) ? item.content.map((x) => x?.text ?? '').join('\n') : String(item.content ?? '');
        for (const m of body.matchAll(/moved to the background \(ID: ([\w-]+)\)|Command running in background with ID: ([\w-]+)/g)) {
          const id = m[1] ?? m[2];
          const out = body.match(new RegExp(`Output is being written to: (.+?[\\\\/]${escape(sessionId)}[\\\\/]tasks[\\\\/]${escape(id)}\\.output)(?=\\.?(?:\\s|$))`))?.[1];
          if (out) launched.set(id, out);
        }
      }
    }
    const closed = (id) => text.includes(`<task-id>${id}</task-id>`) || new RegExp(`Successfully stopped task: ${escape(id)}(?![\\w-])`).test(text);
    return [...launched].filter(([id]) => !closed(id));
  } catch (e) {
    console.error(`watchdog-auto-start: cannot scan ${file} for pending background commands: ${e.message}`);
    return [];
  }
}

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
const pending = fs.existsSync(file) ? pendingBackground(file, input.session_id) : [];
if (pending.length) {
  // Never stat a UNC path: it would reach out to the network.
  const size = (out) => { if (/^[\\/]{2}/.test(out)) return 'not checked'; try { return `${fs.statSync(out).size} bytes`; } catch { return 'missing'; } };
  console.error(`agent ${agentId} (${file}) finished with background command(s) still pending:\n${pending.map(([id, out]) => `- ${id}: ${out} (${size(out)})`).join('\n')}\nThe agent will not be woken when they end. Check each output file; if a command is hung or its work is not done, resume the agent telling it to rerun the command in the foreground (with an explicit timeout), or stop it and relaunch.`);
  process.exit(2);
}
process.exit(0);
