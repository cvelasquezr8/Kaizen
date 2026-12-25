// The usage file of one Claude Code profile: the last known limits of its account, `<config folder>/kaizen/state/usage-claude.json`.
// Every writer goes through writeUsage, so the file always has one form and a window nobody reports keeps its last reading.
// Beside it, `usage-sessions.json` remembers the last model response recorded for each session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WINDOWS = ['five_hour', 'seven_day'];
const SESSIONS_KEPT = 32;

export const configDir = (env = process.env, home = os.homedir()) => env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');

export const usageFile = (dir) => path.join(dir, 'kaizen', 'state', 'usage-claude.json');

export const sessionsFile = (dir) => path.join(dir, 'kaizen', 'state', 'usage-sessions.json');

// Writes through a temporary file renamed in place, so a reader never sees half a file.
function replaceFile(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// The windows the file holds. No file, or one that is not JSON, holds none; any other read error is thrown, since writing
// over a file that could not be read would lose its readings.
function storedWindows(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))?.windows ?? {};
  } catch (e) {
    if (e.code === 'ENOENT' || e instanceof SyntaxError) return {};
    throw e;
  }
}

// A window that was not read now keeps its old reading, unless the limit has reset since.
const kept = (old, now) => (Number.isFinite(old?.usedPercent) && !(Date.parse(old.resetsAt) <= now.getTime()) ? old : null);

// Merges the windows read now ({ usedPercent, resetsAt } each) into the file and writes it through a temporary file renamed
// in place, so a reader never sees half a file. The config folder must exist. Throws when the file cannot be written.
export function writeUsage(dir, read, now = new Date()) {
  if (!fs.statSync(dir).isDirectory()) throw Object.assign(new Error('the config folder is not a folder'), { code: 'ENOTDIR' });
  const file = usageFile(dir);
  const old = storedWindows(file);
  const windows = Object.fromEntries(WINDOWS.map((name) => [name, read[name] ? { ...read[name], readAt: now.toISOString() } : kept(old[name], now)]));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFile(file, { schema: 1, windows });
}

// The sessions the markers file remembers. It only spares writes, so one that cannot be read counts as empty.
function storedSessions(dir) {
  try {
    return JSON.parse(fs.readFileSync(sessionsFile(dir), 'utf8'))?.sessions ?? {};
  } catch {
    return {};
  }
}

// The marker of the last response recorded for a session, undefined when none is remembered.
export const sessionMarker = (dir, session) => storedSessions(dir)[session]?.marker;

// Remembers the response just recorded for a session, keeping the sessions recorded last. Call it after writeUsage: the
// reading is already stored, so a markers file that cannot be written is no error.
export function storeMarker(dir, session, marker, now = new Date()) {
  const others = Object.entries(storedSessions(dir))
    .filter(([id]) => id !== session)
    .sort(([, a], [, b]) => (Date.parse(b?.at) || 0) - (Date.parse(a?.at) || 0));
  const sessions = Object.fromEntries([[session, { marker, at: now.toISOString() }], ...others.slice(0, SESSIONS_KEPT - 1)]);
  try {
    replaceFile(sessionsFile(dir), { schema: 1, sessions });
  } catch {
    // without its marker, the next run of this session is recorded even with no new response
  }
}
