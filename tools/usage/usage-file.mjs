// The usage file of one Claude Code profile: the last known limits of its account, `<config folder>/kaizen/state/usage-claude.json`.
// Every writer goes through writeUsage, so the file always has one form and a window nobody reports keeps its last reading.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WINDOWS = ['five_hour', 'seven_day'];

export const configDir = (env = process.env, home = os.homedir()) => env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');

export const usageFile = (dir) => path.join(dir, 'kaizen', 'state', 'usage-claude.json');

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
  if (!fs.statSync(dir).isDirectory()) throw new Error('the config folder is not a folder');
  const file = usageFile(dir);
  const old = storedWindows(file);
  const windows = Object.fromEntries(WINDOWS.map((name) => [name, read[name] ? { ...read[name], readAt: now.toISOString() } : kept(old[name], now)]));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, windows }));
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
