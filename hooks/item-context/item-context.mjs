#!/usr/bin/env node
// class: advisory - fails open by design: a failed context injection must never block a prompt.
// UserPromptSubmit hook: injects a small summary of any work item named in the prompt.
// Items are the direct child folders of KAIZEN_ITEMS_ROOT named `NNN - Name`; with the variable unset or the folder
// missing the hook stays silent. Any error goes to stderr and the exit code stays 0.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const root = process.env.KAIZEN_ITEMS_ROOT;
let rootReal;

const MARK = '…[truncated]';
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const STATE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

const splitLines = (text) => text.split(/\r\n|\r|\n/);
// At most `max` characters, the marker included.
const cut = (text, max) => (text.length > max ? text.slice(0, max - MARK.length) + MARK : text);
const warn = (msg) => process.stderr.write(`item-context: ${msg}\n`);
const rel = (p) => path.relative(root, p).split(path.sep).join('/');
const isInside = (real) => {
  const r = path.relative(rootReal, real);
  return !r.startsWith('..') && !path.isAbsolute(r);
};

// The real path of `p`, or null when it is missing (silent), outside the items root or unreadable (one stderr line).
// A missing folder is normal: an item may have no handoffs or tasks.
function resolve(p) {
  try {
    const real = fs.realpathSync(p);
    if (isInside(real)) return real;
    warn(`skipped ${rel(p)}: outside the items root`);
  } catch (err) {
    if (err.code !== 'ENOENT') warn(`cannot read ${rel(p)}: ${err.code}`);
  }
  return null;
}
function read(file) {
  const real = resolve(file);
  if (!real) return null;
  try {
    if (fs.statSync(real).size > MAX_FILE_BYTES) {
      warn(`skipped ${rel(file)}: larger than 5 MB`);
      return null;
    }
    return fs.readFileSync(real, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') warn(`cannot read ${rel(file)}: ${err.code}`);
    return null;
  }
}
function listDir(dir) {
  const real = resolve(dir);
  if (!real) return [];
  try {
    return fs.readdirSync(real, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') warn(`cannot read ${rel(dir)}: ${err.code}`);
    return [];
  }
}
const LOG_LINE = /^- \*\*L\d+/;
const STATE_HEADING = /^## (estado actual|current state|resume)\b/i;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Harness blocks quote other items (child reports, peer messages). Same list as skills/item-tasks/hooks/parse.ts.
// Each block becomes one NUL so the text around it never joins into an id, a name or a line start; an unclosed
// opening tag drops the rest of the prompt (fail closed).
const BLOCK_TAGS = ['system-reminder', 'side-sessions-event', 'cross-session-message', 'task-notification', 'teammate-message', 'ci-monitor-event', 'local-command-stdout'];
function stripBlocks(text) {
  const open = new RegExp(`<(${BLOCK_TAGS.join('|')})(?=[\\s>])`, 'g');
  let out = '';
  let last = 0;
  for (let m; (m = open.exec(text)); ) {
    out += text.slice(last, m.index);
    const end = text.indexOf(`</${m[1]}>`, m.index);
    if (end < 0) return out + '\0';
    out += '\0';
    last = open.lastIndex = end + m[1].length + 3;
  }
  return out + text.slice(last);
}

function findItems(prompt) {
  return listDir(root)
    .filter((e) => e.isDirectory())
    .map((e) => ({ dir: e.name, m: /^(\d{3}) - (.+)$/.exec(e.name) }))
    .filter((x) => x.m)
    .map((x) => ({ dir: x.dir, id: x.m[1], name: x.m[2] }))
    .filter(
      (i) =>
        new RegExp(`(?<!\\d)${i.id}(?!\\d)`).test(prompt) ||
        new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(i.name)}(?![\\p{L}\\p{N}])`, 'iu').test(prompt),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
}

function composeItem(item) {
  const folder = path.join(root, item.dir);
  const out = [
    `## Item ${item.id} - ${item.name} — auto context (item-context hook)`,
    `Source of truth: ${root.replaceAll(path.sep, '/').replace(/\/+$/, '')}/${item.dir}. Read the files below before acting; update them at every task close.`,
  ];

  const hubs = listDir(path.join(folder, 'handoffs'))
    .filter((e) => e.isFile() && /^HUB-.*\.md$/i.test(e.name))
    .map((e) => e.name)
    .sort();
  if (hubs.length) {
    const last = hubs[hubs.length - 1];
    const hub = read(path.join(folder, 'handoffs', last));
    if (hub !== null) out.push(`### Latest hub summary (${last})`, cut(hub.trim(), 4000));
  }

  const readme = read(path.join(folder, '00-README.md'));
  if (readme !== null) {
    const lines = splitLines(readme);
    const start = lines.findIndex((l) => STATE_HEADING.test(l));
    if (start >= 0) {
      let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
      if (end < 0) end = lines.length;
      out.push(cut(lines.slice(start, end).join('\n').trim(), 2000));
    }
  }

  let best = { file: '', logs: [] };
  for (const e of listDir(path.join(folder, 'odd', 'tasks'))) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue;
    const text = read(path.join(folder, 'odd', 'tasks', e.name));
    if (text === null) continue;
    const logs = splitLines(text).filter((l) => LOG_LINE.test(l));
    if (logs.length > best.logs.length) best = { file: e.name, logs };
  }
  if (best.logs.length) {
    out.push('### Last log entries', ...best.logs.slice(-5).map((l) => cut(l, 600)));
  }

  out.push(`For more: mem_search "${item.id}" in Engram, TODO.md, odd/tasks/${best.file || '<file>'}.`);
  return cut(out.join('\n'), 8000);
}

// Best effort: state files of old sessions are never read again.
function pruneState(dir, keep) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.json') || e.name === keep) continue;
    try {
      const file = path.join(dir, e.name);
      if (Date.now() - fs.statSync(file).mtimeMs > STATE_MAX_AGE_MS) fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

// First prompt of a session naming an item: one `session` row in its ledger. A repeat is the normal case and stays silent.
// A line `Kaizen task: <item id> <task>` in the prompt also records one `tag` row for the session, so metrics count its
// main thread toward that task. Imported on demand so a broken tools folder is one stderr line here, not a dead hook.
async function captureSession(item, sid, prompt) {
  try {
    const { recordInItem } = await import('../lib/item-ledger.mjs');
    await recordInItem(path.join(root, item.dir), 'session', { id: sid }, 'id');
  } catch (err) {
    warn(`session capture failed: ${err.message.replace(/\s+/g, ' ')}`);
  }
  const task = new RegExp(`^Kaizen task: ${item.id} ([A-Za-z0-9][A-Za-z0-9._-]*)[ \\t]*\\r?$`, 'm').exec(prompt)?.[1];
  if (!task) return;
  try {
    const { recordInItem } = await import('../lib/item-ledger.mjs');
    await recordInItem(path.join(root, item.dir), 'tag', { agent: sid, task, round: 1 }, 'agent');
  } catch (err) {
    warn(`task capture failed: ${err.message.replace(/\s+/g, ' ')}`);
  }
}

async function main() {
  const { session_id: sid, prompt } = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (typeof prompt !== 'string' || !root) return;
  try {
    rootReal = fs.realpathSync(root);
    if (!fs.statSync(rootReal).isDirectory()) return;
  } catch {
    return;
  }

  const statePath = sid
    ? path.join(os.tmpdir(), 'claude-item-context', String(sid).replace(/[^\w-]/g, '_') + '.json')
    : null;
  let state = {};
  if (statePath) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch {
      // no state yet
    }
  }

  const clean = stripBlocks(prompt);
  const named = findItems(clean);
  // The first valid marker line for an existing item makes it the only item the prompt names: a brief may cite others.
  const markerIds = [...clean.matchAll(/^Kaizen task: (\d{3}) [A-Za-z0-9][A-Za-z0-9._-]*[ \t]*\r?$/gm)].map((m) => m[1]);
  const marked = markerIds.map((id) => named.find((i) => i.id === id)).find(Boolean);
  const texts = [];
  for (const item of marked ? [marked] : named) {
    if (typeof sid === 'string' && sid) await captureSession(item, sid, clean);
    const text = composeItem(item);
    const hash = crypto.createHash('sha256').update(text).digest('hex');
    if (state[item.id] === hash) continue;
    texts.push(state[item.id] ? '(updated since last injection) ' + text : text);
    state[item.id] = hash;
  }
  if (!texts.length) return;

  if (statePath) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state));
    pruneState(path.dirname(statePath), path.basename(statePath));
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: texts.join('\n\n') },
    }),
  );
}

try {
  await main();
} catch (err) {
  warn(err.message);
}
