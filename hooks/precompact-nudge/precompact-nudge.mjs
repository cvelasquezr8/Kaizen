#!/usr/bin/env node
// class: advisory - it only reminds; a failed or slow reminder must never block compaction or the end of a session.
// PreCompact and SessionEnd hook: when this session's transcript shows edits to board or plan files (STATUS.md, AUDIT.md,
// TODO.md, any *-PLAN.md, a .md under odd/tasks) after the last memory save, remind to save memory and log the next step.
// - PreCompact: exit 0 and plain text on stdout, which the runner uses as instructions for the compaction summary. It never
//   starts with `{` (a JSON object could be read as a decision) and never exits 2 (that would block the compaction).
// - SessionEnd: nothing can reach the model at that point, so the reminder goes to the user on stderr with exit 2 (it cannot
//   block the end of the session). This is the only exit-2 path.
// - Any other event is not scanned. Saved, no edits or any error: exit 0 with empty stdout (stderr only for errors).
// Every call leaves one run line (logs/runs.jsonl under the guard home, through logRun) when the process ends: event is the
// hook event name (null when the input is unreadable), unsaved is true (nudged), false (nothing unsaved) or null (unknown).
// The transcript is read once and lines without a tool call are skipped before parsing, to stay fast on very large files.
import fs from 'node:fs';
import { logRun } from '../lib/guard-core.mjs';

const SAVE_TOOLS = ['mcp__engram__mem_save', 'mcp__engram__mem_session_summary'];
const EDIT_TOOLS = ['Edit', 'MultiEdit', 'Write'];
const BOARD_FILES = ['STATUS.md', 'AUDIT.md', 'TODO.md'];
const MAX_LISTED = 10;
const MAX_PATH = 120;

let input;
let event = null;
let unsaved = null;
process.on('exit', () => logRun('precompact-nudge', { session: input?.session_id, toolUseId: null, ms: Math.round(performance.now()), event, unsaved }));

// A Bash call that runs the memory fallback with `save` as the subcommand, the first word after the script (search and get are not saves).
const isFallbackSave = (item) => item.name === 'Bash' && /memory-fallback\.mjs["']?\s+save(\s|$)/.test(String(item.input?.command));

function isTracked(file) {
  const base = file.split(/[\\/]/).pop();
  return BOARD_FILES.includes(base) || base.endsWith('-PLAN.md') || (base.endsWith('.md') && /(^|[\\/])odd[\\/]tasks[\\/]/.test(file));
}

// Files edited after the last save, in order of first edit (a save clears the set).
function pendingFiles(transcriptPath) {
  const pending = new Set();
  for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    let content;
    try { content = JSON.parse(line)?.message?.content; } catch { continue; }
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (item?.type !== 'tool_use') continue;
      const file = item.input?.file_path;
      if (SAVE_TOOLS.includes(item.name) || isFallbackSave(item)) pending.clear();
      else if (EDIT_TOOLS.includes(item.name) && typeof file === 'string' && isTracked(file)) pending.add(file);
    }
  }
  return [...pending];
}

function reminder(files) {
  const shown = files.slice(0, MAX_LISTED).map((f) => (f.length > MAX_PATH ? `...${f.slice(-MAX_PATH)}` : f));
  const list = shown.join(', ') + (files.length > MAX_LISTED ? `, and ${files.length - MAX_LISTED} more` : '');
  return `Kaizen reminder: board or plan files were edited after the last memory save: ${list}. The first step is a memory save (mem_save), then log the next step in the item's TODO.md Log.`;
}

try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
  if (typeof input.hook_event_name === 'string') event = input.hook_event_name;
  if (event === 'PreCompact' || event === 'SessionEnd') {
    const files = pendingFiles(input.transcript_path);
    unsaved = files.length > 0;
    if (unsaved) {
      const text = reminder(files);
      if (event === 'PreCompact') {
        process.stdout.write(`${text} Start the compaction summary by stating this.\n`);
      } else {
        process.stderr.write(`${text}\n`);
        process.exitCode = 2;
      }
    }
  }
} catch (e) {
  unsaved = null;
  process.exitCode = 0;
  console.error(`precompact-nudge: cannot check the transcript: ${e.message}`);
}
